import { create } from 'zustand'
import { useCallback, useState, useSyncExternalStore } from 'react'
import type { ApprovalRequest, ApprovalScope } from '../../../shared/mcp'
import { approvalTarget, resolveFuseDeadline, formatFuse } from '../../../shared/approvalRisk'
import { bridgeOn, bridgeHas } from '../lib/bridge'
import { toast } from './toast'
import { openAi } from './nav'
import { t } from '../lib/i18n'

// The pending-approval queue, held here rather than inside ApprovalWatcher.
//
// It moved out of that component for the reason nav.ts describes for tabs: a
// request an agent is blocked on was visible in exactly one place, the modal,
// and the modal is dismissable. Close it and the request became invisible while
// its fuse kept burning — the operator could not see that anything was waiting,
// could not tell whether their click had landed, and had no way back. A status
// bar chip is the way back, and a chip cannot read a component's useState.
//
// The second thing this file owns is ACKNOWLEDGEMENT. Every resolution — the
// operator's, the clock's, or the kill switch's — arrives here as one
// `resolved` event, and each gets its own sentence. Routing all three through
// one subscription is what makes it structurally impossible for a timeout to be
// announced as though a human had denied it: the copy is chosen from
// `request.status`, which main set, rather than from what this renderer thinks
// it just did.

interface ApprovalQueueState {
  pending: ApprovalRequest[]
  /**
   * Requests the operator pressed "Decide later" on. Deferring hides the modal
   * and nothing else — the fuse is main's timer and keeps running — so this is
   * a display concern only, and the chip stays up for exactly these.
   */
  deferred: string[]
  /**
   * The configured fuse in seconds, or null when it has not been read yet or
   * could not be. Null means NO COUNTDOWN ANYWHERE rather than an assumed two
   * minutes; see formatFuse in shared/approvalRisk.ts for why a wrong clock is
   * worse than no clock.
   */
  timeoutSeconds: number | null
  /** Guards against a second subscription if the watcher ever remounts. */
  started: boolean
}

export const useApprovalQueue = create<ApprovalQueueState>(() => ({
  pending: [],
  deferred: [],
  timeoutSeconds: null,
  started: false
}))

function announce(request: ApprovalRequest): void {
  const where = t('store.approvals.where', { action: request.action, target: approvalTarget(request) })
  const audit = { label: t('store.approvals.viewAudit'), run: () => openAi('audit') }

  if (request.status === 'approved') {
    // Said out loud when the yes reached further than this one action: that is
    // the half of the answer the operator will not see prompted again.
    const further =
      request.grantedScope === 'session'
        ? t('store.approvals.sessionScope', { target: approvalTarget(request) })
        : ''
    toast(t('store.approvals.approved', { where, agent: request.agentName, further }), 'info', audit)
    return
  }
  if (request.status === 'disconnected') {
    // Not the clock and not you: the agent went away (killed, or it cancelled
    // the call) while the question was on screen. Said as that, because "told
    // no by the clock" about an agent nobody was left to tell was false twice.
    toast(
      t('store.approvals.disconnected', { where }),
      'info',
      audit
    )
    return
  }
  if (request.status === 'timeout') {
    // Deliberately not the same sentence as a denial, and deliberately the
    // loud kind. Fail-closed on timeout is the right default, but an operator
    // who reads "denied" here will believe they denied it — and the next thing
    // they do is wonder why they do not remember doing so. The clock denied it;
    // the sentence says the clock did.
    toast(
      t('store.approvals.timeout', { where, agent: request.agentName }),
      'error',
      audit
    )
    return
  }
  toast(t('store.approvals.denied', { where, agent: request.agentName }), 'info', audit)
}

/**
 * Subscribe to the bridge. Called once, from the watcher mounted at the app
 * root, so the chip and the modal are two views of one subscription.
 */
export function startApprovalQueue(): () => void {
  if (useApprovalQueue.getState().started) return () => {}
  useApprovalQueue.setState({ started: true })

  void window.opsmaxx?.aiMcp
    ?.listApprovals?.()
    .then((a) => useApprovalQueue.setState({ pending: a ?? [] }))
    .catch(() => {})

  // Read the real configured timeout. It stays null on failure, which is what
  // switches the countdown off rather than making one up.
  void window.opsmaxx?.aiMcp
    ?.getConfig?.()
    .then((c) => {
      const s = c?.approvalTimeoutSeconds
      useApprovalQueue.setState({ timeoutSeconds: typeof s === 'number' && s > 0 ? s : null })
    })
    .catch(() => useApprovalQueue.setState({ timeoutSeconds: null }))

  const off = bridgeOn('aiMcp.onApprovalEvent', window.opsmaxx?.aiMcp?.onApprovalEvent, (e) => {
    if (e.type === 'created') {
      useApprovalQueue.setState((s) => ({ pending: [...s.pending, e.request] }))
      return
    }
    if (e.type === 'extended') {
      // REPLACE, never append, and never announce. An extension is one field
      // changing on a request the operator is already looking at; treating it
      // like a `created` would put a second copy of the same question in the
      // queue, and toasting it would interrupt the person who just asked for
      // quiet time to think. The only visible effect is the countdown, which
      // now reads main's new deadline instead of the old derived one.
      useApprovalQueue.setState((s) => ({
        pending: s.pending.map((r) => (r.id === e.request.id ? e.request : r))
      }))
      return
    }
    useApprovalQueue.setState((s) => ({
      pending: s.pending.filter((r) => r.id !== e.request.id),
      deferred: s.deferred.filter((id) => id !== e.request.id)
    }))
    announce(e.request)
  })

  return () => {
    off?.()
    useApprovalQueue.setState({ started: false })
  }
}

/**
 * The request the modal should be showing, or undefined.
 *
 * The head of the queue that has not been deferred — not simply the head. A
 * deferred request stays pending (its fuse is main's, and nothing here can stop
 * it); it is only this view of it that is put away.
 */
export function nextUndeferred(pending: ApprovalRequest[], deferred: string[]): ApprovalRequest | undefined {
  return pending.find((r) => !deferred.includes(r.id))
}

/** Put the current request away without answering it. See the modal's comment. */
export function deferApproval(id: string): void {
  useApprovalQueue.setState((s) => ({ deferred: [...new Set([...s.deferred, id])] }))
}

/** The status-bar chip's click: bring everything back. */
export function resumeApprovals(): void {
  useApprovalQueue.setState({ deferred: [] })
}

/**
 * Answer a request.
 *
 * Deliberately does NOT remove the request from `pending` or raise the toast
 * itself. Main emits `resolved` for its own decision, and that event is the
 * only thing this store treats as a resolution. Optimistically clearing here
 * would mean a respondApproval that main rejected — an id that had already
 * timed out a moment earlier — vanished from the UI as though it had been
 * answered, which is the precise confusion this whole feature exists to remove.
 */
export async function respondToApproval(
  id: string,
  decision: 'approved' | 'denied',
  scope?: ApprovalScope
): Promise<void> {
  const respond = window.opsmaxx?.aiMcp?.respondApproval
  await (scope ? respond?.(id, decision, scope) : respond?.(id, decision))
}

/**
 * What the kill switch reports when it did not work. Said in a toast AND in the
 * dialog's own footer: the dialog stays up when it fails, and a failure only a
 * toast reports is one an operator mid-panic can miss.
 */
export const KILL_SWITCH_FAILED_KEY = 'store.approvals.killSwitchFailed'

/**
 * The kill switch, reached from the modal rather than only from AI & MCP >
 * Security three screens away. Same IPC the Security page calls — the copy
 * there ("revokes every active session and denies every pending approval
 * request") is the contract, and reimplementing any part of it here would be a
 * second thing to keep in step with it.
 */
export async function denyAndStopAllAi(): Promise<boolean> {
  const result = await window.opsmaxx?.aiMcp?.killAllSessions?.()
  if (!result) {
    toast(t('store.approvals.killSwitchFailedToast', { failure: t(KILL_SWITCH_FAILED_KEY) }), 'error', {
      label: t('ai.agents.openSecurity'),
      run: () => openAi('security')
    })
    return false
  }
  toast(
    t('store.approvals.stoppedAll', { revoked: result.revoked, denied: result.denied }),
    'ok',
    { label: t('store.approvals.viewAudit'), run: () => openAi('audit') },
    // The one acknowledgement that outranks the nine-second window. Every other
    // agent in the workspace was just cut off; the operator who pressed the
    // button needs to read the counts, and anyone who pressed it and looked
    // away needs them still to be there.
    { sticky: true }
  )
  return true
}

/**
 * Whether this build's preload can extend a running fuse.
 *
 * Probed rather than assumed. The IPC exists in this build, but the modal is
 * also rendered by tests and by any harness that stubs the bridge, and a button
 * that calls a method which is not there would look like it worked and would
 * not. See useApprovalFuse.
 */
export function canExtendFuse(): boolean {
  return bridgeHas(window.opsmaxx?.aiMcp as Record<string, unknown> | undefined, 'extendApproval')
}

/**
 * Ask main for more time on a request.
 *
 * Only ever called when canExtendFuse() is true. The timer lives in main's
 * `pending` map (src/main/services/approvals.ts) and nothing in the renderer
 * can reach it, so when the method is absent the modal says so instead of
 * offering a button that would appear to work and would not.
 *
 * Nothing is updated here on the way back, on purpose. Main may grant less than
 * was asked for (the ceiling in approvals.ts) or nothing at all (the request
 * was answered a moment ago), and the only honest countdown is the one built
 * from the deadline main broadcasts on its `extended` event. Writing a locally
 * computed deadline here would be the renderer telling itself a time that main
 * never agreed to.
 */
export async function extendApprovalFuse(id: string, seconds: number): Promise<void> {
  const fn = (window.opsmaxx?.aiMcp as unknown as Record<string, unknown> | undefined)?.extendApproval
  if (typeof fn !== 'function') return
  await (fn as (id: string, seconds: number) => Promise<unknown>)(id, seconds)
}

export interface Fuse {
  /** Milliseconds until auto-denial, or null when there is no trustworthy clock. */
  msLeft: number | null
  /** "1:43", or null. Null means: render no countdown at all. */
  text: string | null
  /** True once the deadline has passed but main has not yet said so. */
  expired: boolean
}

/**
 * The time a fuse counts against: read when it is made, re-read the moment a
 * deadline starts being watched, then once a second until it stops.
 *
 * The re-read on watching is the point. Without it a countdown starts from
 * whenever the last one stopped — minutes ago, for the first request after an
 * idle spell — and shows that much extra time until its first tick. It is a
 * store rather than state so that read can happen where the watching starts.
 */
function secondClock(): { read: () => number; watch: (deadline: number | null, changed: () => void) => () => void } {
  let now = Date.now()
  return {
    read: () => now,
    watch: (deadline, changed) => {
      if (deadline === null) return () => {}
      const tick = (): void => {
        now = Date.now()
        changed()
      }
      tick()
      const t = setInterval(tick, 1000)
      return () => clearInterval(t)
    }
  }
}

/**
 * A once-a-second countdown for one request.
 *
 * Ticks only while there is something to count. The interval is torn down when
 * the request goes away or the timeout is unknown, so an app sitting idle with
 * no pending approval is not waking up every second to recompute nothing.
 *
 * The deadline is main's own whenever the request carries one, and the
 * created-at-plus-configured-timeout derivation only when it does not — see
 * resolveFuseDeadline. That also means an extension re-arms this effect for
 * free: `deadline` is the dependency, and the `extended` event changes it.
 */
export function useApprovalFuse(request: ApprovalRequest | undefined): Fuse {
  const timeoutSeconds = useApprovalQueue((s) => s.timeoutSeconds)
  const deadline = request ? resolveFuseDeadline(request.deadlineAt, request.createdAt, timeoutSeconds) : null
  const [clock] = useState(secondClock)
  const subscribe = useCallback((changed: () => void) => clock.watch(deadline, changed), [clock, deadline])
  const now = useSyncExternalStore(subscribe, clock.read)

  if (deadline === null) return { msLeft: null, text: null, expired: false }
  const msLeft = deadline - now
  return { msLeft, text: formatFuse(msLeft), expired: msLeft <= 0 }
}
