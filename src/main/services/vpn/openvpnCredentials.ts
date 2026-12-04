// Storing the OpenVPN secrets a person types: username, password, and the
// passphrase of an encrypted private key.
//
// An `.ovpn` that needs any of them used to have nowhere to put them: the form
// had no fields, so every connect asked again — username and password in two
// prompts, then the passphrase — and asked again after every cancelled or
// timed-out attempt. Reported as "the tool keeps asking". The profile form and
// the connect prompt's "Save" box now write them here, by the same road every
// other piece of VPN key material takes — `stageImportedSecrets` — so the
// profile carries refs and never the secret itself.

import type { OpenVpnCredentialsRequest, OpenVpnCredentialsResult } from '../../../shared/vpn'
import { isVaultLockedError, readVpnSecretRef } from '../credentialResolver'
import { toVpnResult } from './errors'
import { deleteVpnSecrets, stageImportedSecrets } from './vaultBridge'

type Field = 'username' | 'password' | 'keyPassphrase'

export async function storeOpenVpnCredentials(
  req: OpenVpnCredentialsRequest
): Promise<OpenVpnCredentialsResult> {
  try {
    const value = (field: Field, typed: string | undefined): string | undefined => {
      // Only the username is trimmed: nobody's login ends in a space, but a
      // password or passphrase with one is still the password.
      const own = field === 'username' ? typed?.trim() : typed
      if (own) return own
      const kept = req.keep?.[field]
      return kept ? readVpnSecretRef(kept) : undefined
    }
    const username = value('username', req.username)
    const password = value('password', req.password)
    const keyPassphrase = value('keyPassphrase', req.keyPassphrase)
    if (!username && !password && !keyPassphrase) {
      return { ok: false, error: 'Nothing was supplied to save.', errorCode: 'internal' }
    }
    const name = req.profileName.trim() || 'OpenVPN'
    const staged = await stageImportedSecrets(name, req.workspaceId, 'openvpn', {
      username,
      password,
      keyPassphrase
    })
    // Only once the replacement is safely written. Releasing first would lose
    // the old credentials to a vault write that then failed.
    for (const id of new Set(req.replaces ?? [])) {
      if (id !== staged.vaultEntryId) await deleteVpnSecrets(id).catch(() => undefined)
    }
    return {
      ok: true,
      usernameRef: staged.refs.username,
      passwordRef: staged.refs.password,
      keyPassphraseRef: staged.refs.keyPassphrase,
      vaultEntryId: staged.vaultEntryId
    }
  } catch (e) {
    if (isVaultLockedError(e)) {
      return {
        ok: false,
        error: 'Unlock the vault before saving these credentials — this is where they will be stored.',
        errorCode: 'vault-locked'
      }
    }
    return toVpnResult(e)
  }
}
