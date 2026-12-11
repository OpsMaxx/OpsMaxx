import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { addyPairLink } from '../../../../shared/addyLink'
import { AlertTriangle, Check, Copy, Loader2, Smartphone, X } from 'lucide-react'
import { toast } from '../../store/toast'
import { useApp } from '../../store/app'
import { useNav } from '../../store/nav'
import { errorText } from '../../lib/connectionError'
import type { AddyPairingConfirmation } from '../../../../shared/addy'
import { t as tr, useT } from '../../lib/i18n'
import { Trans } from '../../lib/Trans'

/**
 * Adding a device to an account.
 *
 * TWO SCREENS AND ONE COMPARISON. The device that starts shows a code; the
 * device that joins types it; both then show seven emoji, and a person checks
 * they match. That check is the whole security of pairing -- everything else is
 * plumbing -- so it gets the whole screen when it arrives, and the answer is
 * two buttons rather than a dismissible notice.
 *
 * The emoji appear only after each device has proved to the other that it knows
 * the code. A list shown before that would be a list an attacker can influence,
 * and two matching lists would then be confirming the attacker's session.
 */

type Stage = 'choose' | 'showing' | 'joining' | 'compare' | 'done' | 'failed'

/**
 * `canShow` — whether this machine is able to BE the one holding the code.
 *
 * `beginPairing` loads the account's keys to mint a rendezvous, so a machine
 * with no account cannot do it and answers "no account is loaded". The button
 * was offered anyway, on the one screen where it is guaranteed to fail: the
 * setup screen of a machine that has nothing. Both halves of the exchange were
 * on offer and only one of them could ever work.
 */
/**
 * The two halves of a pairing, as one thing a person carries.
 *
 * The id addresses the mailbox and the code proves who may open it, so both
 * have to cross — but that is the protocol's concern. Two labelled fields meant
 * two chances to transpose a character and a decision about which box each went
 * in, on a screen where the other machine is waiting and the code expires with
 * the window.
 *
 * Joined by a dot, which appears in neither half: both are base64url, whose
 * alphabet is A-Z a-z 0-9 - _ and nothing else. Split on the LAST dot so a
 * future code containing one still parses.
 *
 * Tolerant on the way in, because this arrives via a chat window, a phone
 * camera or a person reading it aloud: surrounding whitespace, a wrapped
 * newline in the middle, and the old two-line form all resolve to the same
 * pair.
 */
export function splitTicket(raw: string): { code: string; pairingId: string } | null {
  const cleaned = raw.trim().replace(/\s+/g, cleanedSeparator)
  const at = cleaned.lastIndexOf('.')
  if (at <= 0 || at === cleaned.length - 1) return null
  const code = cleaned.slice(0, at)
  const pairingId = cleaned.slice(at + 1)
  if (!/^[A-Za-z0-9_-]{4,}$/.test(code) || !/^[A-Za-z0-9_-]{4,}$/.test(pairingId)) return null
  return { code, pairingId }
}

// A newline between the halves is the shape the previous version copied, and
// the shape a chat client produces when it wraps. It means the same thing.
const cleanedSeparator = '.'

/**
 * How long a code is good for: `RENDEZVOUS_TIMEOUT_MS` in
 * main/services/addy/pairing.ts, which this cannot import (it pulls the
 * sidecar into the renderer). The waiting screen used to say the code worked
 * "while this window is open", and it stopped working three minutes in.
 */
export const PAIRING_WINDOW_MS = 180_000

/**
 * Seconds until `deadline`, ticking once a second; `null` with no deadline.
 * `onExpire` runs from the tick that reaches 0:00, once.
 *
 * The expiry is decided in the tick rather than by an effect watching for a
 * zero, so the clock that is drawn and the clock that stops the exchange are
 * the same reading of the same tick.
 */
function useSecondsLeft(deadline: number | null, onExpire: () => void): number | null {
  const [now, setNow] = useState(() => Date.now())
  const expire = useEffectEvent(onExpire)
  useEffect(() => {
    if (deadline === null) return undefined
    const id = setInterval(() => {
      const at = Date.now()
      setNow(at)
      if (at >= deadline) {
        clearInterval(id)
        expire()
      }
    }, 1000)
    return () => clearInterval(id)
  }, [deadline])
  if (deadline === null) return null
  // Clamped: until the first tick, `now` is still whenever the last deadline
  // stopped ticking. Every deadline is set to a full window from the moment
  // it is set, so the clamp reads exactly the full window until then, and a
  // stale `now` can only ever read later than the real one, never sooner.
  return Math.min(PAIRING_WINDOW_MS / 1000, Math.max(0, Math.ceil((deadline - now) / 1000)))
}

/**
 * WHAT A STOLEN CODE LOOKS LIKE FROM THE MACHINE THAT TYPED IT: a timeout.
 *
 * If someone else uses the code first and the machine showing it presses
 * They match, that someone is added and this machine is left waiting until the
 * clock runs out — or the relay says the pairing is over. Both read as "the
 * code expired", which is the one reading that hides what happened. So those
 * two endings say where to look.
 */
export function joinerFailure(text: string): string {
  if (!/did not answer in time|no longer open on the relay/.test(text)) return text
  return `${text.replace(/\.?$/, '.')} ${tr('addy.pairing.codeTakenHint')}`
}

/** The relay's host, for the joiner to see which account it is about to join.
 *  The field may hold anything while it is being typed, so never throws. */
function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function mss(s: number | null): string {
  return s === null ? '' : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/**
 * Whether Sync & devices is the view in front.
 *
 * The panel is never unmounted when somebody goes elsewhere — FleetMonitor
 * keeps it, hidden — so "leaving the screen" has to be read from navigation.
 * Settings needs no rule: its copy unmounts when it is left, and unmounting
 * cancels.
 */
/**
 * What a joining machine already holds, said before it joins.
 *
 * Joining used to replace this machine's servers with the account's and set
 * its own aside as one whole copy in a chooser; nothing on this screen said
 * so. Lists now merge by id on the first sync, but the vault cannot — it is
 * ciphertext under this machine's master password — and a person deciding to
 * join should know which of their things will merge and which will be set
 * aside for them.
 */
function JoinKeeps(): React.JSX.Element | null {
  const t = useT()
  const servers = useApp((s) => s.servers.length)
  const [vault, setVault] = useState(false)
  useEffect(() => {
    let live = true
    void window.opsmaxx?.vault
      ?.status()
      .then((v) => live && setVault(v.exists))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [])
  if (servers === 0 && !vault) return null
  const has =
    servers === 0
      ? t('addy.pairing.keeps.vault')
      : vault
        ? t('addy.pairing.keeps.serversAndVault', { count: servers })
        : t('addy.pairing.keeps.servers', { count: servers })
  return (
    <div className="setting-desc pair-keeps" role="note">
      <p>{has}</p>
      {servers > 0 && <p>{t('addy.pairing.keeps.serversMerge')}</p>}
      {vault && <p>{t('addy.pairing.keeps.vaultAside')}</p>}
    </div>
  )
}

function useOnScreen(): boolean {
  const activity = useApp((s) => s.activity)
  const onPanel = useNav((s) => s.fleetRail === 'monitor' && s.monitorTab === 'addy')
  return activity === 'settings' || (activity === 'monitor' && onPanel)
}

export function PairingPanel({
  baseURL,
  canShow = true,
  ticket: linkedTicket,
  onHold
}: {
  baseURL: string
  canShow?: boolean
  /** A pairing code that arrived in a link, to fill in. Never joins by itself. */
  ticket?: string
  /** Told whether an exchange is in progress here, so the parent keeps this
   *  mounted until it settles. See AddySetup's `joinHeld`. */
  onHold?: (held: boolean) => void
}): React.JSX.Element {
  const t = useT()
  const [stage, setStage] = useState<Stage>('choose')
  const [code, setCode] = useState('')
  const [pairingId, setPairingId] = useState('')
  const [typedTicket, setTypedTicket] = useState('')
  // What the machine being added will be called, permanently.
  const [newLabel, setNewLabel] = useState('')
  // One string, split again by `splitTicket` on the other machine.
  const ticket = `${code}.${pairingId}`
  // GUARDED, and only built once there is a code. `baseURL` is whatever is in
  // the relay field, keystroke by keystroke, and `new URL('h')` throws — which
  // during render took the whole app down to the root error boundary the
  // moment somebody started typing an address.
  const pairLink = (() => {
    if (!code) return ''
    try {
      return addyPairLink(baseURL, code, pairingId)
    } catch {
      return ''
    }
  })()
  const [confirmation, setConfirmation] = useState<AddyPairingConfirmation | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The handoff is a round trip to the relay, so "They match" is not instant.
  // Without this the obvious thing to do while nothing happens is press it
  // again, and a second handoff against a session the first one consumed is a
  // failure on a pairing that actually worked.
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  /**
   * WHICH EXCHANGE IS CURRENT. Every start, join and cancel takes a new
   * number, and a result is used only if its number is still the current one.
   *
   * Without it a second Join reported the first one's cancellation as its own
   * failure: main cancels the previous session before starting the next, the
   * previous promise rejects with "the pairing was cancelled", and that landed
   * on the screen of the attempt that had just begun.
   */
  const attempt = useRef(0)
  /** When the code on screen, the one being joined, or the handover after
   *  "They match" stops being waited for. */
  const [deadline, setDeadline] = useState<number | null>(null)

  /** Stop, and say why. Main is told too, so nothing is left listening. */
  const stopWith = (why: string): void => {
    attempt.current++
    active.current = false
    setDeadline(null)
    setBusy(false)
    void window.opsmaxx?.addy.cancelPairing()
    setError(why)
    setStage('failed')
  }

  // THE CLOCK ON SCREEN IS THE CLOCK. Main's own deadline can run later than
  // this one — the joiner's second wait starts its own three minutes — so a
  // countdown left at 0:00 while main kept waiting was a countdown that lied.
  const secondsLeft = useSecondsLeft(deadline, () =>
    stopWith(
      stage === 'showing'
        ? t('addy.pairing.codeRanOut')
        : `${t('addy.pairing.joinTimedOut')} ${t('addy.pairing.codeTakenHint')}`
    )
  )
  const timeLeft = mss(secondsLeft)
  // The joiner is waiting from Join until the emoji arrive or it fails.
  const waiting = stage === 'joining' && deadline !== null

  // Cancelling on unmount is not tidiness: a pairing left in the sidecar is a
  // session an attacker can still send frames to, and the sidecar's map is the
  // only thing holding the shared secret.
  useEffect(() => {
    return () => {
      if (active.current) void window.opsmaxx?.addy.cancelPairing()
    }
  }, [])

  // Held from the moment there is something in flight until it has settled
  // and the person has read how it ended. `done` releases it: there is
  // nothing left to show that the next screen does not say better.
  const held = waiting || stage === 'compare' || stage === 'failed'
  useEffect(() => {
    onHold?.(held)
  }, [held, onHold])
  useEffect(() => () => onHold?.(false), [onHold])

  /** `joiner` — this machine typed the code, so a timeout may be a code
   *  somebody else used. See `joinerFailure`. */
  const fail = (err: unknown, joiner = false): void => {
    active.current = false
    setDeadline(null)
    setError(joiner ? joinerFailure(errorText(err)) : errorText(err))
    setStage('failed')
  }

  const start = async (): Promise<void> => {
    const mine = ++attempt.current
    setError(null)
    try {
      const handle = await window.opsmaxx!.addy.beginPairing(baseURL)
      if (mine !== attempt.current) return
      active.current = true
      setCode(handle.code)
      setPairingId(handle.pairingId)
      setDeadline(Date.now() + PAIRING_WINDOW_MS)
      setStage('showing')

      // Resolves when the other device answers, which may be a minute away.
      // The code is already on screen by then, which is the point of the
      // split.
      const confirmed = await window.opsmaxx!.addy.awaitPairing()
      if (mine !== attempt.current) return
      setDeadline(null)
      setConfirmation(confirmed)
      setStage('compare')
    } catch (err) {
      if (mine === attempt.current) fail(err)
    }
  }

  /** Stop waiting, here and in main. What was typed stays typed. */
  const cancel = (): void => {
    attempt.current++
    active.current = false
    setDeadline(null)
    setBusy(false)
    void window.opsmaxx?.addy.cancelPairing()
    setStage(stage === 'showing' ? 'choose' : 'joining')
  }

  // LEAVING THE SCREEN ENDS IT, as the screen says. The panel stays mounted
  // while hidden, so without this a code went on working behind another view
  // and the emoji could arrive on a screen nobody was looking at. Only a
  // change from on screen to off counts: a panel that was never in front has
  // started nothing.
  const onScreen = useOnScreen()
  const wasOnScreen = useRef(onScreen)
  useEffect(() => {
    const left = wasOnScreen.current && !onScreen
    wasOnScreen.current = onScreen
    if (left && (stage === 'showing' || waiting)) {
      stopWith(t('addy.pairing.leftScreen'))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onScreen])

  /** Back to the start, with nothing left over from the last exchange. A
   *  stale code in a field is a code somebody will try to use. */
  const reset = (): void => {
    setDeadline(null)
    setTypedTicket('')
    setNewLabel('')
    setConfirmation(null)
    setError(null)
    setStage('choose')
  }

  /**
   * A pairing code from a link, handed down by the setup screen that took it.
   *
   * It FILLS THE FIELD. It does not join. The person still presses Join and
   * still compares the seven emoji, because a link that joined on arrival
   * would be a link anybody could send you.
   */
  //
  // The fields are reset during render, so the screen never paints the old
  // exchange against the new code. Whatever was in flight is retired in a
  // layout effect: it runs in the same commit, before any pairing result can
  // land and be taken for the current exchange.
  const [filledTicket, setFilledTicket] = useState<string | undefined>(undefined)
  if (linkedTicket !== filledTicket) {
    setFilledTicket(linkedTicket)
    if (linkedTicket) {
      setDeadline(null)
      setTypedTicket(linkedTicket)
      setError(null)
      setStage('joining')
    }
  }
  useLayoutEffect(() => {
    if (linkedTicket) attempt.current++
  }, [linkedTicket])

  const join = async (): Promise<void> => {
    const parts = splitTicket(typedTicket)
    if (parts === null) {
      setError(t('addy.pairing.badCode'))
      setStage('failed')
      return
    }
    const mine = ++attempt.current
    setError(null)
    setStage('joining')
    setDeadline(Date.now() + PAIRING_WINDOW_MS)
    try {
      active.current = true
      const confirmed = await window.opsmaxx!.addy.joinPairing(baseURL, parts.code, parts.pairingId)
      if (mine !== attempt.current) return
      setDeadline(null)
      setConfirmation(confirmed)
      setStage('compare')
    } catch (err) {
      if (mine === attempt.current) fail(err, true)
    }
  }

  /**
   * "They match" — and it now does what it says.
   *
   * This used to call `cancelPairing()` and toast "Device added". Nothing was
   * added: no account key crossed, no roster entry was written, and the
   * account went on containing exactly one device. The emoji matched and the
   * app asserted something untrue about the user's data, which is worse than
   * any missing feature.
   *
   * `active.current` is cleared only once the work is done, not before it —
   * the pairing session holds the shared secret the handoff is bound to, and
   * forgetting it first would leave nothing to bind to.
   */
  const accept = async (): Promise<void> => {
    if (!confirmation) return
    const mine = ++attempt.current
    setBusy(true)
    const joining = !!confirmation.self
    // The joiner now waits for the other device's "They match", which can be
    // as long as the code itself — so it gets the same clock and a way out.
    if (joining) setDeadline(Date.now() + PAIRING_WINDOW_MS)
    try {
      if (joining) {
        // This device typed the code: take the key, store it, attach.
        await window.opsmaxx!.addy.finishJoin()
      } else {
        // This device showed the code: hand the key over, add them to the
        // roster.
        await window.opsmaxx!.addy.completePairing(confirmation, newLabel)
      }
      if (mine !== attempt.current) return
      active.current = false
      setDeadline(null)
      setStage('done')
      toast(joining ? t('addy.pairing.joined') : t('addy.pairing.added'), 'ok')
    } catch (err) {
      // Said plainly and left on this screen. A failure here means the two
      // devices agreed and the account does not know it, which is exactly the
      // state the old toast concealed.
      if (mine === attempt.current) fail(err, joining)
    } finally {
      if (mine === attempt.current) setBusy(false)
    }
  }

  const reject = (): void => {
    active.current = false
    // The same call as an ordinary completion: forgetting the session IS the
    // remedy, because the session is what holds the shared secret.
    void window.opsmaxx?.addy.cancelPairing()
    setError(t('addy.pairing.rejected'))
    setStage('failed')
  }

  if (stage === 'compare' && confirmation) {
    return (
      <div className="pair-compare">
        <h3>{t('addy.pairing.compare.title')}</h3>
        <div className="pair-emoji" aria-label={confirmation.sasWords}>
          {confirmation.sas.map((e, i) => (
            <span key={i}>{e}</span>
          ))}
        </div>
        {/* The words, because a phone call works as well as a photograph and
            some of these emoji render differently on different platforms. */}
        <p className="pair-words">{confirmation.sasWords}</p>
        {/* WHAT THE BUTTON DOES, SAID BEFORE IT IS PRESSED. On the machine
            showing the code one press is the whole decision: the other side
            pressing too only finishes its own half. And the tell for a code
            somebody else used is on the OTHER screen — still waiting, or
            different emoji — so that is where this sends the eye. */}
        {confirmation.self ? (
          <>
            <p className="fine">
              <Trans
                i18nKey="addy.pairing.compare.joinerHost"
                values={{ host: hostOf(baseURL) }}
                components={{ strong: <strong /> }}
              />
            </p>
            <p className="fine">{t('addy.pairing.compare.joinerCheck')}</p>
          </>
        ) : (
          <>
            <p className="fine">
              <Trans i18nKey="addy.pairing.compare.showerGives" components={{ strong: <strong /> }} />
            </p>
            <p className="fine">
              <Trans i18nKey="addy.pairing.compare.showerTaken" components={{ strong: <strong /> }} />
            </p>
          </>
        )}
        {/* NAMED HERE BECAUSE IT CANNOT BE NAMED LATER. The label is sealed
            into the roster entry that adds the device, and roster entries are
            immutable — this instant is the only chance. Shown only to the
            machine doing the adding: the joiner does not write the entry.

            Empty is allowed. The fallback is the first bytes of that device's
            own signing key, which is unique; what it must never be again is a
            constant, because two rows reading "a paired device" is two rows
            with the same name and one of them has a button that wipes a
            laptop. */}
        {!confirmation.self && (
          <label className="pair-field">
            <span>{t('addy.pairing.compare.nameLabel')}</span>
            <input
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              spellCheck={false}
              maxLength={60}
              placeholder={t('addy.pairing.compare.namePlaceholder')}
            />
          </label>
        )}
        <div className="pair-actions">
          {/* Refuse first and focused: the expensive mistake is confirming a
              pairing that is not the one you think it is, and it is not
              reversible. */}
          <button className="btn" autoFocus disabled={busy} onClick={reject}>
            <X size={14} /> {t('addy.pairing.compare.noMatch')}
          </button>
          <button className="btn" disabled={busy} onClick={() => void accept()}>
            {busy ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
            {' '}
            {busy
              ? confirmation.self
                ? t('addy.pairing.compare.joining')
                : t('addy.pairing.compare.adding')
              : t('addy.pairing.compare.match')}
          </button>
        </div>
        {busy && confirmation.self && deadline !== null && (
          <>
            <p className="fine">
              <Trans
                i18nKey="addy.pairing.compare.waitingForMatch"
                values={{ time: timeLeft }}
                components={{ strong: <strong /> }}
              />
            </p>
            <button className="btn" onClick={() => stopWith(t('addy.pairing.joinStopped'))}>
              {t('common.cancel')}
            </button>
          </>
        )}
      </div>
    )
  }

  return (
    <div className="pair-panel">
      {stage === 'choose' && (
        <>
          <div className="setting-desc">
            {canShow ? t('addy.pairing.choose.canShow') : t('addy.pairing.choose.cannotShow')}
          </div>
          <div className="pair-actions">
            {canShow && (
              <button className="btn" onClick={() => void start()}>
                <Smartphone size={14} /> {t('addy.pairing.choose.show')}
              </button>
            )}
            <button className={canShow ? 'btn' : 'btn primary'} onClick={() => setStage('joining')}>
              {t('addy.pairing.choose.type')}
            </button>
          </div>
        </>
      )}

      {stage === 'showing' && (
        <>
          <div className="setting-label">{t('addy.pairing.showing.label')}</div>
          {/* ONE THING TO CARRY, NOT TWO.
              The id addresses the mailbox and the code proves who may open it,
              so both have to cross — but that is the protocol's business, not
              the reader's. Two fields meant two chances to transpose a
              character and a person checking which box each one went in. They
              travel as one ticket and are split on arrival. */}
          <div className="pair-code">
            <code>{ticket}</code>
            <button
              className="btn"
              aria-label={t('addy.pairing.showing.copyCode')}
              onClick={() => {
                void navigator.clipboard.writeText(ticket)
                toast(t('addy.pairing.showing.codeCopied'))
              }}
            >
              <Copy size={14} />
            </button>
          </div>
          {/* Said where the code is, because this is where somebody is asked
              for it: a message, a call, a "support" chat. */}
          <p className="fine">
            <Trans i18nKey="addy.pairing.showing.never" components={{ strong: <strong /> }} />
          </p>
          {/* THE LINK NOBODY WAS EMITTING. `opsmaxx://` was registered, parsed
              and tested, and the only thing that ever produced one was the
              relay console's invite — so a person told "use the link" while
              PAIRING had nothing to use. It carries the relay address too,
              which is the other thing the second machine does not know.
              It fills the form on arrival; it never joins by itself. */}
          {pairLink && (
            <>
              <p className="fine">{t('addy.pairing.showing.orLink')}</p>
              <div className="pair-code">
                <code className="pair-link">{pairLink}</code>
                <button
                  className="btn"
                  aria-label={t('addy.pairing.showing.copyLink')}
                  onClick={() => {
                    void navigator.clipboard.writeText(pairLink)
                    toast(t('addy.pairing.showing.linkCopied'))
                  }}
                >
                  <Copy size={14} />
                </button>
              </div>
            </>
          )}
          {/* Not a live region: a countdown inside one is read aloud every
              second. The stage changes are what a screen reader hears — the
              failure below is an alert. */}
          <p className="fine">
            <Loader2 size={13} className="spin" /> {t('addy.pairing.showing.waiting', { time: timeLeft })}
          </p>
          <button className="btn" onClick={cancel}>
            {t('common.cancel')}
          </button>
        </>
      )}

      {stage === 'joining' && (
        <>
          <label className="pair-field">
            <span>{t('addy.pairing.joining.label')}</span>
            <input
              value={typedTicket}
              onChange={(e) => setTypedTicket(e.target.value)}
              spellCheck={false}
              autoFocus
              disabled={waiting}
              placeholder={t('addy.pairing.joining.placeholder')}
            />
          </label>
          {waiting ? (
            <>
              {/* WHAT A WRONG CODE LOOKS LIKE FROM HERE: nothing. The other
                  device is the one that finds out, and this side waits out the
                  clock — so the clock is on screen, and so is the way out. */}
              <p className="fine">
                <Loader2 size={13} className="spin" /> {t('addy.pairing.joining.waiting', { time: timeLeft })}
              </p>
              <button className="btn" onClick={cancel}>
                {t('common.cancel')}
              </button>
            </>
          ) : (
            <>
              <JoinKeeps />
              <button className="btn" disabled={splitTicket(typedTicket) === null} onClick={() => void join()}>
                {t('addy.pairing.joining.join')}
              </button>
            </>
          )}
        </>
      )}

      {stage === 'done' && (
        <>
          <div className="setting-desc">
            {confirmation?.self ? t('addy.pairing.done.self') : t('addy.pairing.done.other')}
          </div>
          {/* A TERMINAL STATE WITH NO WAY BACK MEANT NO THIRD DEVICE. After a
              successful pairing the panel sat here, and the only route to
              another one was restarting the app — on the very screen whose job
              is adding machines. Pairing is not a thing you do once. */}
          <button className="btn" onClick={() => reset()}>
            {t('addy.pairing.done.again')}
          </button>
        </>
      )}

      {stage === 'failed' && error && (
        <div className="pair-problem" role="alert">
          <AlertTriangle size={15} aria-hidden />
          <div>
            <span>{error}</span>
            <button className="btn" onClick={() => reset()}>
              {t('addy.pairing.startAgain')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
