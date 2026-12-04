import { useEffect, useRef, useState } from 'react'
import { KeyRound } from 'lucide-react'
import { Modal } from '../common/Modal'
import type { VpnPrompt } from '../../types'
import { bridgeOn } from '../../lib/bridge'
import { useT } from '../../lib/i18n'
import type { MessageKey } from '../../../../shared/i18n'
import { encodeVpnLogin } from '../../../../shared/vpn'
import { useApp } from '../../store/app'
import { toast } from '../../store/toast'
import { storeOpenVpnSecrets, type TypedOpenVpnSecrets } from './openvpnSecrets'

const FIELD_LABEL: Record<VpnPrompt['kind'], MessageKey> = {
  otp: 'vpn.prompt.fieldCode',
  password: 'vpn.prompt.fieldPassword',
  passphrase: 'vpn.prompt.fieldPassphrase',
  username: 'vpn.prompt.fieldUsername',
  // The second field of a `login` prompt; the username has its own label.
  login: 'vpn.prompt.fieldPassword'
}

/**
 * "Save to this profile", run after the answer has gone to the engine so the
 * connection is never held up by a vault write.
 *
 * Chained, because a profile can ask twice in a row (password, then key
 * passphrase) and each save reads the profile the previous one wrote. Run side
 * by side, the second would build on the old refs, release the entry the first
 * had just created, and leave the profile pointing at nothing.
 */
let saving: Promise<void> = Promise.resolve()

function saveAnswer(profileId: string, typed: TypedOpenVpnSecrets, reason: (name: string) => string): void {
  saving = saving.then(async () => {
    const profile = useApp.getState().vpns.find((v) => v.id === profileId)
    if (!profile || profile.spec.kind !== 'openvpn') return
    const res = await storeOpenVpnSecrets(profile.name, profile.workspaceId, profile.spec, typed, reason(profile.name))
    if (!res.ok) {
      toast(res.error ?? 'The credentials could not be saved to the vault.', 'error')
      return
    }
    useApp.getState().upsertVpnProfile({ ...profile, spec: res.spec })
  })
}

// Answers an engine's mid-connection challenge: an OpenVPN static challenge, a
// key passphrase, or a re-prompt after the server rejected a stored password.
//
// Mounted once at the app root rather than inside the VPN view, because the
// prompt channel is global — a profile started from the Tunnels view can ask
// for an OTP long after the user has switched to a terminal, and a prompt
// nobody can see is a connection that hangs for no visible reason.
export function VpnPromptModal(): React.JSX.Element | null {
  const t = useT()
  // A queue, not a single slot. Engines do not take turns: two profiles can be
  // starting at once, and `autoStart` makes that the ordinary case rather than
  // the odd one. Holding one request meant the second overwrote the first, the
  // first was never answered, and that connection hung until the engine gave
  // up on it.
  const [queue, setQueue] = useState<VpnPrompt[]>([])
  const [value, setValue] = useState('')
  // The first field of a `login` prompt.
  const [username, setUsername] = useState('')
  const [remember, setRemember] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const userField = useRef<HTMLInputElement>(null)
  const profileKind = useApp((s) => s.vpns.find((v) => v.id === queue[0]?.profileId)?.spec.kind)

  useEffect(() => {
    return bridgeOn('vpn.onPrompt', window.opsmaxx?.vpn?.onPrompt, (p) => {
      // Never prefilled and never carried over: `value` belongs to the request
      // at the head of the queue and is cleared as the queue advances. A
      // one-time code is worthless the moment it is reused, and a remembered
      // one silently turns two factors back into one.
      setQueue((q) => (q.some((x) => x.id === p.id) ? q : [...q, p]))
    })
  }, [])

  const request = queue[0] ?? null
  const requestId = request?.id
  const waiting = queue.length - 1

  // Keyed on the request id, not on mount: answering one prompt reveals the
  // next in the same input element, so an `autoFocus` attribute would only ever
  // fire for the first of them. This is the one field in the app where the user
  // is already waiting and starts typing before looking at the window.
  useEffect(() => {
    if (!requestId) return
    ;(queue[0]?.kind === 'login' ? userField : field).current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the request, see above
  }, [requestId])

  if (!request) return null

  // Advance rather than clear. Whatever else is queued is a different engine
  // still blocked on its own answer, so answering or declining one must never
  // take the rest of them down with it.
  const advance = (): void => {
    setQueue((q) => q.slice(1))
    setValue('')
    setUsername('')
    setRemember(false)
  }

  const isLogin = request.kind === 'login'
  const ready = !!value && (!isLogin || !!username.trim())
  // Never for a one-time code: it is worthless the moment it is used, and a
  // stored one would silently turn two factors back into one. Only OpenVPN
  // asks through this channel for anything worth keeping.
  const canRemember = request.kind !== 'otp' && profileKind === 'openvpn'

  const submit = (): void => {
    // Matches the disabled Continue button, so Enter and the button agree.
    if (!ready) return
    window.opsmaxx?.vpn.replyPrompt(request.id, isLogin ? encodeVpnLogin(username.trim(), value) : value)
    if (remember && canRemember) {
      const typed: TypedOpenVpnSecrets =
        request.kind === 'login'
          ? { username: username.trim(), password: value }
          : request.kind === 'username'
            ? { username: value }
            : request.kind === 'passphrase'
              ? { keyPassphrase: value }
              : { password: value }
      saveAnswer(request.profileId, typed, (name) => t('vpn.profileForm.credentialsUnlockReason', { name }))
    }
    advance()
  }

  // null, not an empty string: an empty answer is an answer, and the engine
  // would try it and fail. null means the user declined, and the driver aborts.
  const cancel = (): void => {
    window.opsmaxx?.vpn.replyPrompt(request.id, null)
    advance()
  }

  return (
    <Modal
      title={request.kind === 'otp' ? t('vpn.prompt.titleOtp') : t('vpn.prompt.titleAuth')}
      subtitle={request.profileName}
      // Escape and a click outside both land here, which is a decline, not a
      // dismissal: replying null lets the driver abort cleanly instead of
      // leaving the engine waiting on a prompt that is no longer on screen.
      onClose={cancel}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={cancel}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" disabled={!ready} onClick={submit}>
            {t('common.continue')}
          </button>
        </>
      }
    >
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="row" style={{ gap: 8 }}>
          <KeyRound size={16} className="faint" />
          {/* The engine's own wording, verbatim: the server chose it, and the
              user has probably seen it in another client already. */}
          <span className="muted" style={{ fontSize: 12 }}>
            {request.label.trim() || t('vpn.prompt.defaultLabel')}
          </span>
        </div>

        {isLogin && (
          <label className="field">
            <span className="field-label">{t('vpn.prompt.fieldUsername')}</span>
            <input
              ref={userField}
              className="input"
              autoComplete="off"
              spellCheck={false}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') field.current?.focus()
              }}
            />
          </label>
        )}

        <label className="field">
          <span className="field-label">{t(FIELD_LABEL[request.kind])}</span>
          <input
            ref={field}
            className="input"
            // echo:false is the engine saying "do not put this on screen".
            // A login prompt's echo flag is about the username; its second
            // field is a password whatever the engine said.
            type={request.echo && !isLogin ? 'text' : 'password'}
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit()
            }}
          />
        </label>

        {canRemember && (
          <label className="row" style={{ gap: 6, alignItems: 'center' }}>
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            <span className="faint" style={{ fontSize: 'var(--fs-caption)' }}>
              {t('vpn.prompt.remember')}
            </span>
          </label>
        )}

        {request.kind === 'otp' && (
          <span className="faint" style={{ fontSize: 11 }}>
            {t('vpn.prompt.otpNote')}
          </span>
        )}

        {waiting > 0 && (
          <span className="faint" style={{ fontSize: 11 }}>
            {waiting === 1
              ? t('vpn.prompt.waitingOne')
              : t('vpn.prompt.waitingMany', { count: waiting })}
          </span>
        )}
      </div>
    </Modal>
  )
}
