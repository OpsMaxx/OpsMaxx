import { getSecret, setSecret } from './secrets'
import { storedCredential } from './credentialLink'
import { getCachedServer } from './mcpDataCache'
import type { CredentialShape } from '../../shared/credentialShape'
import { vaultEntriesForResolve, vaultStatus } from './vault'
import { VpnError } from './vpn/errors'
import type { SshHop } from '../../shared/ssh'
import { VAULT_LOCKED } from '../../shared/vault'
import type { VaultEntry } from '../../shared/vault'
import type { VpnProfile, VpnSecretField, VpnSecretRef, VpnSpec } from '../../shared/vpn'
import type { ResolvedVpnSecrets } from './vpn/driver'
import { databaseFieldsNow, fieldsOf, heldFields, serverCredentialHeld, SyncHeldError } from './syncTrust'

export interface SecretBlob {
  // A reference to a vault entry, which is where a credential belongs: one
  // record, reusable across every server that authenticates with it, changed
  // in one place when it rotates. The fields below remain for servers saved
  // before the vault held credentials, and for anyone who would rather not
  // keep one.
  vaultEntryId?: string
  password?: string
  keyPath?: string
  passphrase?: string
  /** The certificate file for Certificate authentication. See SshHop.certificatePath. */
  certificatePath?: string
  /**
   * Where this server's SSH agent listens. Not a secret — a socket path is not
   * a credential — but it lives here because this is the per-server blob and it
   * belongs with the auth method it configures. It is deliberately NOT treated
   * as one by credentialSourceFor: a server that only knows an agent path has
   * no stored credential.
   */
  agentSocket?: string
  // Saved answer to a single keyboard-interactive prompt (a static second
  // password). One-time codes are never stored.
  kbAnswer?: string
}

export type CredentialSource = 'vault' | 'keychain' | 'inline' | 'none'

// Why a connection has no usable credential, when it names a vault entry it
// cannot read. Surfaced so the failure says "unlock the vault" rather than
// ssh2's "All configured authentication methods failed".
//
// The marker itself moved to shared/vault.ts, because main/services/vault now
// has refusals of its own to tag and cannot import this module without a cycle.
// Re-exported here so every existing importer keeps importing it from the
// module it has always imported it from.
export { VAULT_LOCKED }

export class VaultLockedError extends Error {
  // The subject is a parameter only so a VPN profile does not have to describe
  // itself as a server. The default is what every existing caller produces.
  constructor(subject = 'this server authenticates with a vault credential') {
    super(`${VAULT_LOCKED}: ${subject}, and the vault is locked.`)
    this.name = 'VaultLockedError'
  }
}

/** Recognises the locked-vault failure across a module boundary, so a caller
 *  can map it onto its own error vocabulary (the VPN layer turns it into
 *  `vault-locked`) instead of reporting it as an internal fault. */
export function isVaultLockedError(e: unknown): e is VaultLockedError {
  return e instanceof VaultLockedError || (e instanceof Error && e.message.includes(VAULT_LOCKED))
}

// `vaultEntriesForResolve`, never `vaultList`: this is the unattended read, and
// `vaultList` resets the idle timer. Resolving a credential on a background
// sweep is not a person using their vault, and treating it as one is what made
// the timeout measure uptime instead of idleness. It also works while the vault
// is `secured`, which is what keeps monitoring, CI polling, scheduled backups
// and reconnects running after the screen has been cleared.
function vaultEntry(id: string): VaultEntry | null {
  const entries = vaultEntriesForResolve()
  if (!entries) throw new VaultLockedError()
  return entries.find((e) => e.id === id) ?? null
}

// Copies a vault entry's material onto a connection. The entry is the single
// source of truth: a key stored as material travels with an encrypted backup
// and works on another machine, which a keyPath pointing at local plaintext
// never did.
function applyVaultEntry<T extends SshHop>(cfg: T, entry: VaultEntry): void {
  if (entry.privateKey) {
    cfg.privateKey = cfg.privateKey ?? entry.privateKey
    cfg.passphrase = cfg.passphrase ?? (entry.password || undefined)
  } else if (entry.password) {
    cfg.password = cfg.password ?? entry.password
  }
}

// Merges stored credentials (never exposed outside main) unless the caller
// already supplied inline secrets. Shared by the IPC handlers in
// main/index.ts and the MCP bridge — the AI-facing path authenticates SSH
// exactly the same way a human-driven terminal/SFTP session does, so there is
// only one place that ever reads a server's stored secret.
export function resolveSecrets<T extends SshHop & { serverId?: string }>(cfg: T): T {
  /**
   * The saved record's method wins over the caller's for Certificate.
   *
   * A dozen renderer paths (the monitor panes, broadcast, jobs, Docker, cron,
   * the log tail...) build their own SSH config and fold every method that is
   * not password or agent into 'key'. For a certificate server that is a
   * connection presenting the bare key, which the server was never told about,
   * and it fails as a rejected credential. Every one of those paths comes
   * through here, and so does every jump hop, so this is the one place that
   * fixes all of them. Only ever promotes to certificate: a caller that says
   * 'certificate' for an unsaved server being tested is left alone.
   */
  if (cfg.serverId && cfg.auth !== 'certificate' && getCachedServer(cfg.serverId)?.auth === 'certificate') {
    cfg.auth = 'certificate'
  }
  if (cfg.serverId && !cfg.password && !cfg.privateKey && !cfg.keyPath) {
    const raw = storedCredential(cfg.serverId)
    /**
     * NOT ATTACHED TO AN ADDRESS THIS DEVICE NEVER CONFIRMED.
     *
     * The secret is found by id alone, and the address beside it is whatever
     * the record says — which another device can change through sync. Bound to
     * the host this device confirmed, a record redirected elsewhere dials with
     * no credential, and `connectClient` asks the person (or, for a background
     * caller, refuses) before anything is sent. See services/syncTrust.ts.
     */
    if (raw && !serverCredentialHeld(cfg.serverId, cfg.host)) {
      let blob: SecretBlob | null = null
      try {
        blob = JSON.parse(raw) as SecretBlob
      } catch {
        /* a corrupt blob is the same as no stored credential */
      }
      if (blob) {
        // A vault reference wins: it is the record the user maintains. A
        // VaultLockedError deliberately propagates rather than falling through
        // to the legacy fields — quietly authenticating with a stale copy of a
        // credential the user has since changed in the vault is worse than a
        // clear failure.
        if (blob.vaultEntryId) {
          const entry = vaultEntry(blob.vaultEntryId)
          if (entry) applyVaultEntry(cfg, entry)
        }
        cfg.password = cfg.password ?? blob.password
        cfg.keyPath = cfg.keyPath ?? blob.keyPath
        cfg.passphrase = cfg.passphrase ?? blob.passphrase
        cfg.certificatePath = cfg.certificatePath ?? blob.certificatePath
        cfg.agentSocket = cfg.agentSocket ?? blob.agentSocket
      }
    }
  }
  return cfg
}

/**
 * Whether this record's credential can be read right now.
 *
 * Per-record, because the boolean it replaces was per-APP: three background
 * services gated on a global `vaultStatus().unlocked`, so a server whose
 * password lives in the OS keychain stopped being sampled because some OTHER
 * server happened to reference a vault entry. The vault is where a credential
 * should live, so the old gate punished the recommended choice hardest — moving
 * a credential into the vault was how you stopped its server being checked.
 *
 * Takes an id, not a server: a database connection's blob lives in the same
 * keychain under its own id and carries `vaultEntryId` in the same slot, which
 * is all `credentialSourceFor` reads.
 *
 * A vault that does not exist is not a locked vault — those installs keep their
 * credentials in the OS keychain or inline and everything works. And `unlocked`
 * is true while `secured`, which is the point of the stage: a sweep does not
 * care whether a person is at the keyboard.
 */
export function credentialResolvable(id: string): boolean {
  const status = vaultStatus()
  if (!status.exists || status.unlocked) return true
  return credentialSourceFor(id).source !== 'vault'
}

// Which store a server's credential actually comes from, for the UI to show
// without ever reading the credential itself.
export function credentialSourceFor(serverId: string): { source: CredentialSource; vaultEntryId?: string } {
  const raw = storedCredential(serverId)
  if (!raw) return { source: 'none' }
  try {
    // `vaultUriEntryId` is the database URI shape, which lives in the same
    // keychain blob under its own id. It has to be recognised HERE as well as
    // in the resolver, because this is what `credentialResolvable` reads to
    // decide whether a target can be sampled — miss it and a URI-backed
    // database is sampled into a VaultLockedError every interval instead of
    // being skipped.
    const blob = JSON.parse(raw) as SecretBlob & { vaultUriEntryId?: string; uri?: string }
    const vaultEntryId = blob.vaultEntryId ?? blob.vaultUriEntryId
    if (vaultEntryId) return { source: 'vault', vaultEntryId }
    if (blob.password || blob.keyPath || blob.passphrase || blob.uri) return { source: 'keychain' }
    return { source: 'none' }
  } catch {
    return { source: 'none' }
  }
}

// Every jump hop authenticates independently, so each one needs its own
// credentials resolved — not just the final target.
export function resolveChainSecrets<T extends SshHop & { serverId?: string; hops?: SshHop[] }>(cfg: T): T {
  const resolved = resolveSecrets(cfg)
  if (Array.isArray(resolved.hops)) {
    resolved.hops = resolved.hops.map((h) => resolveSecrets({ ...h } as SshHop & { serverId?: string }))
  }
  return resolved
}

// Raw secret values known for a server, used only to redact them out of
// command/file output returned to an AI agent — never returned to a caller
// directly.
import { envSecretRefsForServer } from './envSecretRegistry'

/**
 * What credential a server has, with none of its value.
 *
 * Exists so a failed connection can say whether the app offered anything at
 * all. "All configured authentication methods failed" is the SERVER's
 * sentence, and it reads the same whether a key was rejected or no credential
 * was ever stored — which is how a missing credential gets reported as "the
 * private key mechanism is not working".
 *
 * Returns a shape, never a value: `keyPath` is already on screen in the
 * connection editor, and nothing else here could identify a secret.
 */
export function credentialShapeForServer(serverId: string): CredentialShape {
  const raw = storedCredential(serverId)
  if (!raw) return { kind: 'none' }
  let blob: SecretBlob | null = null
  try {
    blob = JSON.parse(raw) as SecretBlob
  } catch {
    // A corrupt blob is the same as no stored credential, which is what the
    // resolver does with it too.
    return { kind: 'none' }
  }
  if (!blob) return { kind: 'none' }

  // Carried on EVERY return below, `kind: 'none'` included. A blob holding
  // nothing but a remembered second factor is exactly the invisible case: no
  // credential to report, and an answer being replayed on every connect.
  const savedAnswer = !!blob.kbAnswer

  if (blob.vaultEntryId) {
    let locked = false
    try {
      // Asking whether it resolves is the only way to know, and a locked
      // vault is the answer worth reporting rather than an error to swallow.
      vaultEntry(blob.vaultEntryId)
    } catch (e) {
      locked = isVaultLockedError(e)
    }
    return {
      kind: 'vault',
      vaultLocked: locked,
      vaultEntryId: blob.vaultEntryId,
      certificatePath: blob.certificatePath,
      savedAnswer
    }
  }
  if (blob.agentSocket) return { kind: 'agent', savedAnswer }
  if (blob.keyPath) return { kind: 'key', keyPath: blob.keyPath, certificatePath: blob.certificatePath, savedAnswer }
  if (blob.password) return { kind: 'password', savedAnswer }
  return { kind: 'none', savedAnswer }
}

/**
 * Drop a remembered second-factor answer, leaving the credential alone.
 *
 * The only way out of a wrong one. A stored answer short-circuits the prompter
 * before any dialog is shown, so if a one-time code was remembered by mistake
 * the connection stops asking and starts failing, and nothing the user can
 * reach explains why. Returns whether there was one.
 */
export function forgetKbAnswer(serverId: string): boolean {
  const raw = getSecret(serverId)
  if (!raw) return false
  let blob: SecretBlob
  try {
    blob = JSON.parse(raw) as SecretBlob
  } catch {
    return false
  }
  if (!blob?.kbAnswer) return false
  delete blob.kbAnswer
  setSecret(serverId, JSON.stringify(blob))
  return true
}

export function knownSecretValuesForServer(serverId: string): string[] {
  const raw = storedCredential(serverId)
  if (!raw) return []
  try {
    const blob = JSON.parse(raw) as SecretBlob
    const values = [blob.password, blob.passphrase, blob.kbAnswer]
    // A vault-backed credential must be redacted from agent-visible output for
    // exactly the same reason a keychain one is.
    if (blob.vaultEntryId) {
      try {
        const entry = vaultEntry(blob.vaultEntryId)
        if (entry) values.push(entry.password, entry.privateKey)
      } catch {
        /* locked: nothing to redact, because nothing could be resolved either */
      }
    }
    return [...values, ...envSecretValuesForServer(serverId)].filter((v): v is string => !!v)
  } catch {
    return []
  }
}

/**
 * Values this app has WRITTEN into a file on that server, resolved now.
 *
 * A `.env` value comes from a vault entry the operator picked, which is
 * frequently not the entry the SSH connection uses, so it is not in the blob
 * above. Without this the app would put a secret on a host and then print it
 * back unredacted from that host's own output.
 *
 * Resolved at call time and never cached: a locked vault yields nothing to
 * redact, which is the same answer the block above gives and for the same
 * reason -- with the vault locked, nothing could have been written either.
 */
function envSecretValuesForServer(serverId: string): string[] {
  const out: string[] = []
  for (const ref of envSecretRefsForServer(serverId)) {
    try {
      const v = resolveVaultField(ref)
      if (v) out.push(v)
    } catch {
      /* locked, or the entry is gone: nothing to redact */
    }
  }
  return out
}


// ------------------------------------------------------- API credentials

/** One field of a vault entry, resolved for the API credential proxy
 *  (roadmap item 7).
 *
 *  Same contract as `resolveVpnSecrets` above and for the same reason:
 *  resolved at the moment of use and returned, never cached, so nothing holds
 *  a copy of an API key after the vault re-locks. A locked vault throws
 *  `VaultLockedError` rather than returning null — a null would be
 *  indistinguishable from "the entry is empty", and the proxy's answer to
 *  those two is different (park and say so, versus tell the user the rule
 *  points at nothing).
 *
 *  The ref is typed STRUCTURALLY rather than imported from
 *  `shared/credproxy`. This module is inside the MCP bridge's import closure
 *  and that one is deliberately outside it — see tests/jobsNotExposed.test.ts.
 *  Importing the type here would put the proxy's vocabulary one hop from the
 *  bridge for the sake of a name. */
export function resolveVaultField(ref: {
  vaultEntryId: string
  slot: 'password' | 'privateKey' | 'username' | 'field'
  fieldKey?: string
}): string | null {
  const entry = vaultEntry(ref.vaultEntryId)
  if (!entry) return null
  const value =
    ref.slot === 'field'
      ? entry.fields.find((f) => f.key === ref.fieldKey)?.value
      : entry[ref.slot]
  return typeof value === 'string' && value !== '' ? value : null
}

// A database's stored credential, resolved the same way a server's is: keyed
// by id in the OS keychain, read only in main, never returned to a caller.
// The jump host's own credentials live in that same store under the server id.
export function resolveDbSecrets<T extends { id: string; password?: string; uri?: string; ssh?: unknown }>(
  cfg: T
): T {
  if (!cfg.password && !cfg.uri) {
    const raw = storedCredential(cfg.id)
    // Refused outright rather than left off, unlike a server's: a database
    // dialled with no password fails as "authentication failed", which sends
    // somebody to check a credential that is fine. Bound to the host and the
    // jump this device confirmed — see resolveSecrets and services/syncTrust.ts.
    if (raw && heldFields('database', cfg.id, databaseFieldsNow(cfg as never)).length > 0) {
      throw new SyncHeldError((cfg as { name?: string }).name || cfg.id)
    }
    if (raw) {
      try {
        const b = JSON.parse(raw) as {
          password?: string
          uri?: string
          vaultEntryId?: string
          vaultUriEntryId?: string
        }
        /**
         * A vault reference wins, exactly as it does for a server.
         *
         * Database passwords used to live only in the per-record keychain blob,
         * which made them the one credential class in the app that could not be
         * kept as a single vault record: the same database password used by
         * three connections was three copies, rotated in three places. It also
         * meant they could not travel — the keychain is machine-local, and
         * `backupExport` carries the vault but cannot carry the keychain.
         *
         * A VaultLockedError propagates rather than falling through to the
         * legacy field below, for the reason stated on the server path:
         * authenticating with a stale copy of a credential the user has since
         * changed in the vault is worse than a clear failure.
         *
         * `login` entries are what these reference — url, username, password is
         * already exactly a database credential's shape, so no new vault kind.
         */
        if (b.vaultEntryId) {
          const entry = vaultEntry(b.vaultEntryId)
          if (entry?.password) cfg.password = entry.password
        }
        /**
         * The URI shape, which is the same credential in one string.
         *
         * A SEPARATE field rather than a `slot` discriminator on the one
         * above, because the two are not alternatives to each other in the way
         * a discriminator implies: a record has a password or a URI, and the
         * blob has always said which by which field is present. A second id
         * keeps that, and leaves every blob written before this untouched.
         *
         * `key` is the kind these reference, not `login`. A connection string
         * is one opaque secret with a label — `{ url, secret }` — which is
         * exactly what the API-key kind is, and unlike `login` it has no
         * username slot to sit empty and invite someone to fill it in.
         *
         * This was the last credential class the vault could not hold: a URI
         * carries its own password inside it, so a connection kept this way was
         * machine-local and un-rotatable however much of the rest moved.
         */
        if (b.vaultUriEntryId) {
          const entry = vaultEntry(b.vaultUriEntryId)
          if (entry?.password) cfg.uri = entry.password
        }
        // `||` and not `??`: the renderer sends '' for "unchanged", and `??`
        // treats an empty string as a real value — which dropped the stored
        // password and then failed to authenticate with nothing.
        cfg.password = cfg.password || b.password
        cfg.uri = cfg.uri || b.uri
      } catch (e) {
        // A vault that is locked must not be mistaken for a corrupt blob.
        if (isVaultLockedError(e)) throw e
        /**
         * A legacy plain-password secret, which is what a blob that is not JSON
         * is — but ONLY if the parse is what failed.
         *
         * This used to run for any throw in the block above, including one from
         * `vaultEntry`, and then assigned `raw` as the password: for a
         * vault-backed record that meant sending the whole JSON blob, vault id
         * and all, to the database server as a password.
         */
        if (e instanceof SyntaxError) cfg.password = raw
        else throw e
      }
    }
  }
  if (cfg.ssh) {
    cfg.ssh = resolveChainSecrets({ ...(cfg.ssh as SshHop & { serverId?: string }) }) as T['ssh']
  }
  return cfg
}

// ---------------------------------------------------------------------- VPN

// Which built-in slot of a `vpn` vault entry a given secret field lives in.
// `null` means the field has no built-in slot and is always carried in
// `fields[]`, keyed by the ref's `fieldKey`. VAULT_KIND_FIELDS in
// shared/vault.ts documents the layout from the entry's side.
export const VPN_VAULT_SLOT: Record<VpnSecretField, 'privateKey' | 'password' | 'username' | null> = {
  privateKey: 'privateKey',
  // The sanitised .ovpn body has the client key inlined in it, so it is key
  // material and belongs in the slot that holds key material.
  configBody: 'privateKey',
  password: 'password',
  token: 'password',
  username: 'username',
  keyPassphrase: null,
  presharedKey: null,
  proxySecretKey: null
}

function vpnVaultEntries(): Map<string, VaultEntry> {
  const entries = vaultEntriesForResolve()
  if (!entries) {
    throw new VaultLockedError('this VPN profile authenticates with a vault credential')
  }
  const byId = new Map<string, VaultEntry>()
  for (const e of entries) byId.set(e.id, e)
  return byId
}

/** One VPN secret by ref, for a write that has to carry a value it is not
 *  replacing into a new entry. Throws as a start would. */
export function readVpnSecretRef(ref: VpnSecretRef): string {
  return readVpnRef(ref, vpnVaultEntries())
}

function readVpnRef(ref: VpnSecretRef, entries: Map<string, VaultEntry>): string {
  const entry = entries.get(ref.vaultEntryId)
  if (!entry) {
    throw new VpnError(
      'config-invalid',
      `Its stored ${ref.field} is no longer in the vault. Import the profile again.`
    )
  }
  // A named custom field wins over the built-in slot. Staging falls back to a
  // custom field whenever the slot it wanted was already taken, and the ref is
  // the only record of where the value actually went.
  const slot = ref.fieldKey ? null : VPN_VAULT_SLOT[ref.field]
  const value = slot
    ? entry[slot]
    : entry.fields.find((f) => f.key === (ref.fieldKey ?? ref.field))?.value
  if (!value) {
    throw new VpnError(
      'config-invalid',
      `The vault entry "${entry.name}" has no ${ref.field} in it any more.`
    )
  }
  return value
}

// Every literal, longest first, for the log redactor.
//
// Longest first because redactKnownSecrets replaces in order: if a short secret
// happens to be a substring of a longer one, blanking the short one first
// leaves recognisable fragments of the long one behind.
//
// The username is in here even though it is not itself a secret — the contract
// on ResolvedVpnSecrets says every literal, and an account name disclosed to an
// AI agent through a log line is still a disclosure. The cost is that a log
// showing the username shows [REDACTED] instead; the profile model still has it
// for the UI.
function flattenVpnSecrets(s: ResolvedVpnSecrets): string[] {
  const seen = new Set<string>()
  const add = (v: string | undefined): void => {
    if (v) seen.add(v)
  }
  add(s.privateKey)
  add(s.username)
  add(s.password)
  add(s.keyPassphrase)
  add(s.token)
  // The config body is one large literal that no single log line will contain,
  // but a driver echoing the whole thing back is exactly the accident this is
  // here to catch. The key material inlined in it is also covered by the PEM
  // pattern rule in secretRedaction.ts.
  add(s.configBody)
  for (const v of Object.values(s.presharedKeys ?? {})) add(v)
  for (const v of Object.values(s.proxySecretKeys ?? {})) add(v)
  return [...seen].sort((a, b) => b.length - a.length)
}

function resolveVpnSpec(spec: VpnSpec, read: (ref: VpnSecretRef) => string): ResolvedVpnSecrets {
  const out: ResolvedVpnSecrets = { all: [] }
  if (spec.kind === 'wireguard') {
    out.privateKey = read(spec.privateKeyRef)
    for (const peer of spec.peers) {
      if (!peer.presharedKeyRef) continue
      out.presharedKeys = { ...out.presharedKeys, [peer.publicKey]: read(peer.presharedKeyRef) }
    }
  } else if (spec.kind === 'openvpn') {
    out.configBody = read(spec.configRef)
    if (spec.usernameRef) out.username = read(spec.usernameRef)
    if (spec.passwordRef) out.password = read(spec.passwordRef)
    if (spec.keyPassphraseRef) out.keyPassphrase = read(spec.keyPassphraseRef)
  } else if (spec.kind === 'ngrok') {
    // The authtoken takes the `token` slot, the same slot frp's token uses —
    // they are the same kind of thing and never both present on one spec.
    //
    // NOT an early return. Whatever follows this chain fills `out.all`, which
    // is the flattened list the log redactor matches against — returning here
    // left it empty, so the token would have been redacted from captured output
    // against nothing at all.
    if (spec.authtokenRef) out.token = read(spec.authtokenRef)
  } else if (spec.kind === 'tailscale') {
    // Nothing, deliberately. Tailscale authenticates in a browser and keeps its
    // own state in its own daemon; this app stores no credential for it, so
    // there is none to resolve and none to redact. An `else` that fell through
    // to the frp branch is what this replaces — it typechecked only while frp
    // was the last kind in the union.
    //
    // Falls through rather than returning, for the reason above: the tail of
    // this function is what populates `out.all`.
  } else {
    if (spec.auth.tokenRef) out.token = read(spec.auth.tokenRef)
    // ResolvedVpnSecrets has one free single-value slot left and frp has one
    // more single-value secret, so the OIDC client secret takes `password`.
    // `auth.method` is either token or oidc, never both, so nothing collides.
    if (spec.auth.oidc?.clientSecretRef) out.password = read(spec.auth.oidc.clientSecretRef)
    for (const p of spec.proxies) {
      if (p.secretKeyRef) {
        out.proxySecretKeys = { ...out.proxySecretKeys, [p.name]: read(p.secretKeyRef) }
      }
      // A plugin password is per-proxy too, so it rides in the same map under a
      // prefixed key rather than fighting for the one `password` slot.
      if (p.plugin?.passwordRef) {
        out.proxySecretKeys = {
          ...out.proxySecretKeys,
          [`plugin:${p.name}`]: read(p.plugin.passwordRef)
        }
      }
    }
    for (const v of spec.visitors) {
      if (!v.secretKeyRef) continue
      out.proxySecretKeys = { ...out.proxySecretKeys, [v.name]: read(v.secretKeyRef) }
    }
  }
  out.all = flattenVpnSecrets(out)
  return out
}

/** Resolves every secret a VPN profile references into plaintext, immediately
 *  before a start.
 *
 *  Returned, never cached: the plaintext lives as long as the caller's
 *  `VpnDriverContext` and no longer, so nothing here keeps a copy of a key
 *  after the vault re-locks.
 *
 *  Throws `VaultLockedError` when the vault is locked, which is what makes the
 *  renderer's existing `withVaultUnlock` flow prompt. There is deliberately no
 *  fallback to an unencrypted source: starting a tunnel with a stale copy of a
 *  key the user has since rotated is worse than a clear failure, the same
 *  reasoning `resolveSecrets` above applies to SSH. */
export async function resolveVpnSecrets(profile: VpnProfile): Promise<ResolvedVpnSecrets> {
  // A profile whose connection settings arrived or changed by sync is not
  // started on this device until confirmed here: an auto-start at login, an
  // agent's set_vpn and a server dialled through it all stop at this line. A
  // person pressing Start was asked first, in the vpn:start handler.
  const fields = fieldsOf('vpn', profile as never)
  if (fields && heldFields('vpn', profile.id, fields).length > 0) {
    throw new VpnError('config-invalid', new SyncHeldError(profile.name).message)
  }
  // Opened on first use so a profile that references nothing — an frp profile
  // with no token and no secret proxies — never raises an unlock prompt.
  let entries: Map<string, VaultEntry> | null = null
  return resolveVpnSpec(profile.spec, (ref) => {
    entries ??= vpnVaultEntries()
    return readVpnRef(ref, entries)
  })
}
