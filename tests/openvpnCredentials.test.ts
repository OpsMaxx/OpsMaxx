import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VaultEntry } from '../src/shared/vault'
import type { VpnProfile } from '../src/shared/vpn'

// The OpenVPN username and password the profile form collects.
//
// Reported: an `.ovpn` that needs a login had nowhere to enter one during
// setup, so every connect raised a username prompt and then a password prompt.
// The form now stores them once; this is the write behind it, over the real
// vaultBridge and resolver with only the vault store faked (see
// tests/frpSetupToken.test.ts for why the bridge is not stubbed).

let vaultEntries: VaultEntry[] = []
let vaultUnlocked = true

vi.mock('../src/main/services/secrets', () => ({
  getSecret: () => null,
  setSecret: () => undefined
}))

vi.mock('../src/main/services/vault', () => ({
  vaultStatus: () => ({
    exists: true,
    unlocked: vaultUnlocked,
    stage: vaultUnlocked ? 'open' : 'locked',
    entryCount: vaultEntries.length
  }),
  vaultEntriesForResolve: () => (vaultUnlocked ? vaultEntries : null),
  vaultList: () =>
    vaultUnlocked ? { ok: true, entries: vaultEntries } : { ok: false, error: 'Vault is locked.' },
  vaultSave: (entries: VaultEntry[]) => {
    if (!vaultUnlocked) return { ok: false, error: 'Vault is locked.' }
    vaultEntries = entries
    return { ok: true }
  }
}))

const { storeOpenVpnCredentials } = await import('../src/main/services/vpn/openvpnCredentials')
const { resolveVpnSecrets } = await import('../src/main/services/credentialResolver')

beforeEach(() => {
  vaultEntries = []
  vaultUnlocked = true
})

describe('storing OpenVPN credentials from the profile form', () => {
  it('returns refs, not the secrets, and the driver can resolve them', async () => {
    const r = await storeOpenVpnCredentials({
      profileName: 'Office',
      workspaceId: 'ws-1',
      username: ' alice ',
      password: ' p@ss '
    })

    expect(r.ok).toBe(true)
    expect(JSON.stringify(r)).not.toContain('p@ss')
    expect(vaultEntries).toHaveLength(1)
    expect(vaultEntries[0].tags).toEqual(['vpn', 'openvpn'])

    const profile = {
      id: 'p1',
      workspaceId: 'ws-1',
      name: 'Office',
      autoStart: false,
      spec: {
        kind: 'openvpn',
        authMode: 'userpass',
        configRef: { vaultEntryId: 'cfg', field: 'configBody' },
        usernameRef: r.usernameRef,
        passwordRef: r.passwordRef
      }
    } as unknown as VpnProfile
    vaultEntries.push({ ...vaultEntries[0], id: 'cfg', password: '', fields: [], privateKey: 'client\n' })
    const resolved = await resolveVpnSecrets(profile)
    // The username is trimmed; the password is not — a space in it is part of it.
    expect(resolved.username).toBe('alice')
    expect(resolved.password).toBe(' p@ss ')
  })

  it('refuses to store nothing at all', async () => {
    const r = await storeOpenVpnCredentials({ profileName: 'Office', workspaceId: 'ws-1', password: '' })
    expect(r.ok).toBe(false)
    expect(vaultEntries).toHaveLength(0)
  })

  it('releases the entry it replaces once the new one is written', async () => {
    const first = await storeOpenVpnCredentials({ profileName: 'Office', workspaceId: 'ws-1', password: 'a' })
    const second = await storeOpenVpnCredentials({
      profileName: 'Office',
      workspaceId: 'ws-1',
      password: 'b',
      replaces: [first.vaultEntryId!]
    })
    expect(vaultEntries.map((e) => e.id)).toEqual([second.vaultEntryId])
  })

  it('says to unlock the vault when it is locked', async () => {
    vaultUnlocked = false
    const r = await storeOpenVpnCredentials({ profileName: 'Office', workspaceId: 'ws-1', password: 'a' })
    expect(r).toMatchObject({ ok: false, errorCode: 'vault-locked' })
  })
})

describe('changing only the password', () => {
  // The form's earlier shape kept the old username ref while releasing the
  // entry it lived in, so the next connect failed with "no longer in the vault".
  it('carries the stored username into the new entry before releasing the old one', async () => {
    const first = await storeOpenVpnCredentials({
      profileName: 'Office',
      workspaceId: 'ws-1',
      username: 'alice',
      password: 'old'
    })
    const second = await storeOpenVpnCredentials({
      profileName: 'Office',
      workspaceId: 'ws-1',
      password: 'new',
      keep: { username: first.usernameRef },
      replaces: [first.vaultEntryId!]
    })
    expect(second.ok).toBe(true)
    expect(vaultEntries.map((e) => e.id)).toEqual([second.vaultEntryId])
    expect(second.usernameRef?.vaultEntryId).toBe(second.vaultEntryId)
    expect(vaultEntries[0].username).toBe('alice')
    expect(vaultEntries[0].password).toBe('new')
  })
})

describe('an encrypted private key', () => {
  it('stores its passphrase beside a login and carries both when one changes', async () => {
    const first = await storeOpenVpnCredentials({
      profileName: 'Office',
      workspaceId: 'ws-1',
      username: 'alice',
      password: 'pw',
      keyPassphrase: 'kp'
    })
    expect(first.keyPassphraseRef?.vaultEntryId).toBe(first.vaultEntryId)

    const second = await storeOpenVpnCredentials({
      profileName: 'Office',
      workspaceId: 'ws-1',
      keyPassphrase: 'kp2',
      keep: { username: first.usernameRef, password: first.passwordRef },
      replaces: [first.vaultEntryId!]
    })
    expect(vaultEntries.map((e) => e.id)).toEqual([second.vaultEntryId])
    const profile = {
      id: 'p1',
      workspaceId: 'ws-1',
      name: 'Office',
      autoStart: false,
      spec: {
        kind: 'openvpn',
        authMode: 'userpass',
        configRef: { vaultEntryId: 'cfg', field: 'configBody' },
        usernameRef: second.usernameRef,
        passwordRef: second.passwordRef,
        keyPassphraseRef: second.keyPassphraseRef
      }
    } as unknown as VpnProfile
    vaultEntries.push({ ...vaultEntries[0], id: 'cfg', password: '', username: '', fields: [], privateKey: 'client\n' })
    const resolved = await resolveVpnSecrets(profile)
    expect(resolved).toMatchObject({ username: 'alice', password: 'pw', keyPassphrase: 'kp2' })
  })
})
