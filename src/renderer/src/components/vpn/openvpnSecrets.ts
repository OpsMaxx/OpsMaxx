import type { OpenVpnSpec } from '../../../../shared/vpn'
import { withVaultUnlock } from '../../lib/withVaultUnlock'

/** What a person typed. A blank field means "leave what is stored alone". */
export interface TypedOpenVpnSecrets {
  username?: string
  password?: string
  keyPassphrase?: string
}

/** The vault entries holding this profile's typed-in secrets, excluding the one
 *  that holds the config body — an imported profile keeps inline credentials
 *  there, and releasing it would take the configuration with it. */
export function openVpnSecretEntries(spec: OpenVpnSpec): string[] {
  const config = spec.configRef?.vaultEntryId
  const ids = [spec.usernameRef, spec.passwordRef, spec.keyPassphraseRef].map((r) => r?.vaultEntryId)
  return [...new Set(ids.filter((id): id is string => !!id && id !== config))]
}

/**
 * Write typed OpenVPN secrets to the vault and return the spec carrying their
 * refs. Used by the profile form and by the connect prompt's "Save" box, so the
 * rules about which entry may be released live in one place.
 *
 * Every field not typed is carried into the new entry by main (`keep`), so the
 * old entries can all be released without leaving a ref behind them.
 */
export async function storeOpenVpnSecrets(
  name: string,
  workspaceId: string,
  spec: OpenVpnSpec,
  typed: TypedOpenVpnSecrets,
  unlockReason: string
): Promise<{ ok: true; spec: OpenVpnSpec } | { ok: false; error?: string }> {
  const res = await withVaultUnlock(unlockReason, () =>
    Promise.resolve(
      window.opsmaxx?.vpn.openvpnCredentials({
        profileName: name,
        workspaceId,
        username: typed.username || undefined,
        password: typed.password || undefined,
        keyPassphrase: typed.keyPassphrase || undefined,
        keep: {
          username: typed.username ? undefined : spec.usernameRef,
          password: typed.password ? undefined : spec.passwordRef,
          keyPassphrase: typed.keyPassphrase ? undefined : spec.keyPassphraseRef
        },
        replaces: openVpnSecretEntries(spec)
      })
    )
  )
  if (!res?.ok) return { ok: false, error: res?.error }
  return {
    ok: true,
    spec: {
      ...spec,
      usernameRef: res.usernameRef,
      passwordRef: res.passwordRef,
      keyPassphraseRef: res.keyPassphraseRef
    }
  }
}
