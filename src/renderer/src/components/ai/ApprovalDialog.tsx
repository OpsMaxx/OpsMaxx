import { useEffect, useState } from 'react'
import { Clock, Octagon, ShieldAlert, X } from 'lucide-react'
import { AI_CAPABILITIES, sessionModeLabel, sessionModeOf } from '../../../../shared/mcp'
import type { ApprovalRequest, AuditEntry, ContentPreview, McpAgentSession, SessionMode } from '../../../../shared/mcp'
import {
  approvalTarget,
  approvalWhere,
  describeConsequence,
  describeDenial,
  explainRisk
} from '../../../../shared/approvalRisk'
import { clsx, duration } from '../../lib/format'
import { toast } from '../../store/toast'
import { ToastSlot } from '../common/Toasts'
import { ModePicker } from './ModePicker'
import { openAi, openAiSession } from '../../store/nav'
import { useArming } from '../../hooks/useArming'
import { t as tr, useT } from '../../lib/i18n'
import {
  KILL_SWITCH_FAILED_KEY,
  canExtendFuse,
  deferApproval,
  denyAndStopAllAi,
  extendApprovalFuse,
  respondToApproval,
  useApprovalFuse
} from '../../store/approvalQueue'

// The approval modal.
//
// WHAT THIS SCREEN IS. Everywhere else in OpsMaxx the person confirming an
// action is the person who started it, and the dialog only has to describe the
// blast radius. Here they did not start it, are probably part-way through
// something else, and have no idea what the agent is pursuing. Before this
// rewrite the modal showed four labelled facts — agent, workspace/server,
// action, and the bare word HIGH — which is less than the same app shows a
// human who cordons a node they asked to cordon themselves.
//
// So the order is deliberate and it is not the order the data arrives in:
// consequence in plain English first, the command underneath it as EVIDENCE
// rather than as the headline, then who is asking and how long they have been
// connected. An operator who reads only the first sentence should still have
// read the most important thing on the screen.
//
// THE BUTTON WEIGHTING IS INVERTED ON HIGH RISK, on purpose. The affirmative
// used to be the filled accent button in the macOS default position, so the
// tired Return-press approved. In a dialog where the safe answer is usually
// "no", the visual weight belongs on Deny; Approve stays a perfectly ordinary
// button, reachable and unhidden, because the goal is a considered yes and not
// a hard one.

const AUDIT_WINDOW = 500

interface Provenance {
  /** When the session connected, or null when nothing could say. */
  startedAt: string | null
  /** The access group named on the session, or null. */
  groupName: string | null
  /** False only while the fallback read is still in flight. */
  sessionRead: boolean
  /** Recorded actions this session has already taken, or null if unreadable. */
  actions: number | null
  /** True when the count came from a filled tail read, so it is a floor. */
  capped: boolean
}

/**
 * Who is asking, and how much they have already done.
 *
 * MAIN'S ANSWER FIRST. The request now carries the session's start, its access
 * group and an exact action count, because main holds the session record and
 * can read the whole audit log rather than a tail of it. When they are there,
 * both IPC round-trips below are skipped: they were two reads per modal for
 * facts the process raising the request already knew.
 *
 * THE READS STAY, as the fallback for a request that arrives without them —
 * and they stay honest. Both can fail, and when they do this reports null
 * rather than 0: "this session has taken no actions" and "OpsMaxx could not
 * find out" are opposite pieces of news, and rendering the second as the first
 * is exactly the failure this product's rules forbid. The tail read also
 * reports `capped`, so a number derived from a truncated window can never be
 * printed with the flat confidence of main's exact one.
 */
function useProvenance(request: ApprovalRequest): Provenance {
  const knownStart = request.sessionStartedAt ?? null
  const knownActions = request.actionsThisSession

  const initial = (): Provenance => ({
    startedAt: knownStart,
    groupName: request.sessionGroupName ?? null,
    sessionRead: knownStart !== null,
    actions: typeof knownActions === 'number' ? knownActions : null,
    capped: false
  })

  const [p, setP] = useState<Provenance>(initial)

  // A new request resets to what it carries, during render: reset inside the
  // effect, the first paint of a new request showed the previous one's
  // provenance.
  const resetKey = [request.id, request.sessionId, knownStart, knownActions, request.sessionGroupName] as const
  const [seenKey, setSeenKey] = useState(resetKey)
  if (resetKey.some((v, i) => v !== seenKey[i])) {
    setSeenKey(resetKey)
    setP(initial())
  }

  useEffect(() => {
    let live = true

    if (knownStart === null) {
      void window.opsmaxx?.aiMcp
        ?.listSessions?.()
        .then((all: McpAgentSession[] | undefined) => {
          if (!live) return
          const found = all?.find((s) => s.id === request.sessionId) ?? null
          setP((prev) => ({
            ...prev,
            startedAt: found?.createdAt ?? null,
            groupName: found?.groupName ?? null,
            sessionRead: true
          }))
        })
        .catch(() => live && setP((prev) => ({ ...prev, sessionRead: true })))
    }

    if (typeof knownActions !== 'number') {
      void window.opsmaxx?.aiMcp
        ?.listAudit?.(AUDIT_WINDOW)
        .then((entries: AuditEntry[] | undefined) => {
          if (!live || !entries) return
          setP((prev) => ({
            ...prev,
            actions: entries.filter((e) => e.sessionId === request.sessionId).length,
            // listAudit returns the tail of the file. A full window means older
            // entries exist that were not read, so the count is a floor and the
            // sentence has to say "at least" — a count presented as exact when it
            // is a tail read is a measured-looking number nobody measured.
            capped: entries.length >= AUDIT_WINDOW
          }))
        })
        .catch(() => {})
    }

    return () => {
      live = false
    }
  }, [request.id, request.sessionId, knownStart, knownActions, request.sessionGroupName])

  return p
}

function Row({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'baseline' }}>
      <div style={{ width: 132, flex: 'none', color: 'var(--text-faint)', fontSize: 'var(--fs-caption)' }}>{label}</div>
      <div style={{ color: 'var(--text-muted)', fontSize: 12, minWidth: 0 }}>{children}</div>
    </div>
  )
}

/** The capability's name as the Access screen prints it, or its id if none. */
export function capabilityLabel(capability: ApprovalRequest['capability']): string {
  return AI_CAPABILITIES.find((c) => c.id === capability)?.label ?? capability
}

/**
 * The second yes, in words that say exactly what it buys — or null, when main
 * did not offer one.
 *
 * The first yes used to be labelled "Approve once" and remembered for the rest
 * of the session anyway. A grant is only a grant if the person giving it can
 * read its extent off the button, so the extent is the label: which permission
 * (or, for a tool main narrowed the grant to, which tool), on which server, for
 * how long. Null for a per-call tool, which gets "Approve once" and nothing
 * else.
 */
export function sessionGrantLabel(request: ApprovalRequest): string | null {
  if (request.sessionGrant === 'tool' && request.toolName) {
    return tr('ai.approval.grantTool', { tool: request.toolName, target: approvalTarget(request) })
  }
  if (request.sessionGrant) {
    return tr('ai.approval.grantPermission', {
      permission: capabilityLabel(request.capability),
      target: approvalTarget(request)
    })
  }
  return null
}

/**
 * The same grant as the button's visible text: the unit a yes covers — one
 * tool, or a whole permission — without the server, which the Where row names.
 *
 * Not a generic "Allow for this session": that hid from a sighted operator
 * whether the yes reached one tool or every call under the permission, and
 * the rows above say neither. It is also the button's accessible name, so what
 * is read aloud is what is on screen (WCAG 2.5.3); the full sentence, server
 * included, is its tooltip.
 */
export function sessionGrantShortLabel(request: ApprovalRequest): string | null {
  if (request.sessionGrant === 'tool' && request.toolName) {
    return tr('ai.approval.grantToolShort', { tool: request.toolName })
  }
  if (request.sessionGrant) {
    return tr('ai.approval.grantPermissionShort', { permission: capabilityLabel(request.capability) })
  }
  return null
}

/**
 * What write_file will put on the server, as far as a dialog can show it.
 *
 * EVERY CHARACTER IN THIS FRAME WAS CHOSEN BY THE AGENT, so the frame is built
 * to be unmistakable for anything OpsMaxx says. It is monospace, bordered and
 * labelled as the agent's; it has a fixed maximum height and scrolls inside
 * itself, so a megabyte cannot push the answer buttons off the screen; and it
 * is one <pre> of text that React escapes, so nothing in it can become a row,
 * a button or markup. The text arrives from main already redacted, capped and
 * with every invisible or reordering character spelled out as ⟨U+XXXX⟩ -- a
 * bidi override that could flip what the operator reads is printed, never
 * obeyed. See contentPreview in shared/approvalRisk.ts.
 */
export function WritePreview({
  agentName,
  preview
}: {
  agentName: string
  preview: ContentPreview
}): React.JSX.Element {
  const t = useT()
  return (
    <div>
      <div style={{ color: 'var(--text-faint)', fontSize: 'var(--fs-caption)', marginBottom: 4 }}>
        {t('ai.approval.previewHeading', { agent: agentName })}
      </div>
      <pre
        className="mono"
        aria-label={t('ai.approval.previewLabel', { agent: agentName })}
        style={{
          margin: 0,
          padding: '8px 10px',
          maxHeight: 200,
          overflow: 'auto',
          background: 'var(--bg-input)',
          border: '1px dashed var(--border-strong)',
          borderRadius: 'var(--r-md)',
          color: 'var(--text-muted)',
          fontSize: 'var(--fs-caption)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all'
        }}
      >
        {preview.text}
      </pre>
      {preview.omittedChars > 0 && (
        <div style={{ color: 'var(--warn)', fontSize: 'var(--fs-caption)', marginTop: 4 }}>
          {preview.omittedLines > 0
            ? t('ai.approval.previewTruncatedLines', {
                chars: preview.omittedChars.toLocaleString(),
                lines: preview.omittedLines.toLocaleString()
              })
            : t('ai.approval.previewTruncated', { chars: preview.omittedChars.toLocaleString() })}
        </div>
      )}
    </div>
  )
}

export function ApprovalDialog({
  request,
  waiting
}: {
  request: ApprovalRequest
  waiting: number
}): React.JSX.Element {
  const subject = {
    capability: request.capability,
    action: request.action,
    risk: request.risk,
    serverName: request.serverName,
    workspaceName: request.workspaceName,
    structural: request.structural,
    // Main's own rule, when the gate() call site recorded one. explainRisk
    // prefers it over the derivation in approvalRisk.ts, which exists now only
    // for a call site that supplied none.
    riskReason: request.riskReason
  }
  const risk = explainRisk(subject)
  const consequence = describeConsequence(subject)
  const fuse = useApprovalFuse(request)
  const prov = useProvenance(request)
  const extendable = canExtendFuse()
  const grantLabel = sessionGrantLabel(request)
  const [stopFailed, setStopFailed] = useState(false)
  const t = useT()
  // The session's mode from here on. Changing it answers nothing: this request
  // was raised under the old mode and still waits on the buttons below.
  const [mode, setMode] = useState<SessionMode>(sessionModeOf({ mode: request.sessionMode }))
  // Was this asked under the Custom profile, i.e. does an access group decide?
  const askedCustom = sessionModeOf({ mode: request.sessionMode }) === 'custom'
  const changeMode = async (next: SessionMode): Promise<void> => {
    // Custom with no group would refuse everything; give it the widest one,
    // which Active Sessions then shows and can change.
    if (next === 'custom') {
      const all = await window.opsmaxx?.aiMcp?.listSessions?.().catch(() => undefined)
      if (!all?.find((x) => x.id === request.sessionId)?.groupId) {
        await window.opsmaxx?.aiMcp?.setSessionGroup?.(request.sessionId, 'grp-full', 'Full Access').catch(() => null)
      }
    }
    const updated = await window.opsmaxx?.aiMcp?.setSessionMode?.(request.sessionId, next).catch(() => null)
    if (!updated) {
      toast(t('ai.approval.modeNotChanged', { agent: request.agentName, profile: sessionModeLabel(mode) }), 'error')
      return
    }
    // Read only is the one change that answers: main denies every request this
    // session has waiting, this one included, and the dialog goes with it.
    if (next === 'readOnly') {
      toast(t('ai.approval.nowReadOnly', { agent: request.agentName }), 'ok')
      return
    }
    setMode(next)
    toast(t('ai.approval.modeChanged', { agent: request.agentName, profile: sessionModeLabel(next) }), 'ok')
  }

  // Leaving to change something is not an answer: the request is deferred, so
  // it stays waiting in the status bar with its fuse still burning.
  const openSession = (): void => {
    deferApproval(request.id)
    openAiSession(request.sessionId)
  }
  const openGroup = async (): Promise<void> => {
    const all = await window.opsmaxx?.aiMcp?.listSessions?.().catch(() => undefined)
    deferApproval(request.id)
    openAi('groups', all?.find((x) => x.id === request.sessionId)?.groupId ?? null)
  }
  const LEAVES = t('ai.approval.leaves')
  // `request.sessionMode` is the mode it was ASKED under; the mode may have
  // been changed elsewhere since. Picking the stale value would be a no-op, so
  // the live one is read on open and again whenever the picker opens.
  const readMode = (): void => {
    void window.opsmaxx?.aiMcp
      ?.listSessions?.()
      .then((all: McpAgentSession[] | undefined) => {
        const live = all?.find((x) => x.id === request.sessionId)
        if (live) setMode(sessionModeOf(live))
      })
      .catch(() => {})
  }
  useEffect(readMode, [request.id, request.sessionId])
  // The dialog is keyed on the request, so this re-arms for every new one.
  const { armed, allow, noteKey } = useArming(request.id)

  const toneText =
    risk.tone === 'danger' ? 'var(--danger)' : risk.tone === 'warn' ? 'var(--warn)' : 'var(--text-muted)'
  const toneFill =
    risk.tone === 'danger' ? 'var(--danger-soft)' : risk.tone === 'warn' ? 'var(--warn-soft)' : 'var(--bg-elevated)'
  const toneEdge = risk.tone === 'neutral' ? 'var(--border)' : toneText

  return (
    // No click-outside handler, and no bare ✕ — this is not the shared Modal
    // component for exactly that reason. A stray click on the scrim used to
    // dismiss this dialog, and a dismissed dialog left an agent blocked with a
    // burning fuse and nothing on screen to say so.
    <div className="scrim approval-scrim">
      <ToastSlot />
      <div className="modal" role="dialog" aria-modal aria-label={t('ai.approval.dialogLabel')}>
        <div className="modal-header">
          <div>
            <h2>
              <ShieldAlert size={15} style={{ verticalAlign: -2, marginRight: 6, color: toneText }} />
              {t('ai.approval.heading', { agent: request.agentName, target: approvalTarget(request) })}
            </h2>
            <div className="sub">
              {t('ai.approval.blocked')} {waiting > 1 ? t('ai.approval.moreBehind', { count: waiting - 1 }) : ''}
            </div>
            {(request.sessionMode || request.protectedTarget) && (
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                {request.sessionMode && (
                  <span
                    className={clsx('chip', request.sessionMode === 'bypass' && 'danger')}
                    data-testid="approval-mode"
                    title={t('ai.approval.askedUnderTitle')}
                  >
                    {t('ai.approval.askedUnder', {
                      profile: sessionModeLabel(sessionModeOf({ mode: request.sessionMode }), request.sessionGroupName)
                    })}
                  </span>
                )}
                {request.protectedTarget && (
                  <span
                    className="chip warn"
                    data-testid="approval-protected"
                    title={t('ai.approval.protectedTitle')}
                  >
                    {t('ai.approval.protected')}
                  </span>
                )}
              </div>
            )}
            {/* One call, several near-identical dialogs: say which this is, and
                that approving it alone returns nothing. */}
            {request.workspaceOf && (
              <div className="sub">
                {t('ai.approval.workspaceOf', { index: request.workspaceOf.index, total: request.workspaceOf.total })}
              </div>
            )}
          </div>
          <div style={{ marginLeft: 'auto', textAlign: 'right' }}>
            {/* The fuse, in the header, because it is a fact about the DIALOG
                and not about the action. Fail-closed on timeout is the right
                default; being fail-closed invisibly is not. Absent entirely
                when the configured timeout could not be read — a countdown is
                a promise about when this dies, and a wrong one is worse than
                none. */}
            {fuse.text !== null && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 5,
                  justifyContent: 'flex-end',
                  color: fuse.expired || (fuse.msLeft ?? 0) < 30_000 ? 'var(--danger)' : 'var(--text-muted)',
                  fontWeight: 600,
                  fontSize: 12
                }}
              >
                <Clock size={12} />
                {fuse.expired ? t('ai.approval.fuseExpired') : t('ai.approval.autoDenies', { time: fuse.text })}
              </div>
            )}
            {fuse.text !== null &&
              (extendable ? (
                <button
                  className="btn sm"
                  style={{ marginTop: 6 }}
                  onClick={() => void extendApprovalFuse(request.id, 300)}
                >
                  {t('ai.approval.moreTime')}
                </button>
              ) : (
                // The honest absence. The timer lives in main's approvals.ts
                // and no IPC reaches it, so a "Give me more time" button here
                // would be a control that looked like it worked and did not.
                <div style={{ marginTop: 4, fontSize: 'var(--fs-caption)', color: 'var(--text-faint)', maxWidth: 210 }}>
                  {t('ai.approval.cannotExtend')}
                </div>
              ))}
          </div>
        </div>

        <div className="modal-body">
          {/* 1. Risk, as a band with a scale and a reason. The old modal put
              the word HIGH in the fourth of four identical grey rows, which
              gave it the same weight as the workspace name. */}
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--r-md)',
              background: toneFill,
              border: `1px solid ${toneEdge}`
            }}
          >
            <div style={{ color: toneText, fontWeight: 700, fontSize: 12, letterSpacing: 0.3 }}>{risk.label}</div>
            <div style={{ color: 'var(--text)', fontSize: 12, marginTop: 4, lineHeight: 1.5 }}>{risk.sentence}</div>
            {/* WHICH RULE ASKED, not what the action is.
                An operator who has given a session Full Access and is still
                being prompted has no way to find out which layer asked -- the
                session's mode, a Protected target, the group's Confirm risky
                actions, or an assignment holding the target lower. The policy
                engine names the rule in one sentence and the card was the one
                place not showing it. */}
            {request.policyReason && (
              <div
                style={{
                  color: 'var(--text-muted)',
                  fontSize: 'var(--fs-caption)',
                  marginTop: 6,
                  lineHeight: 1.5
                }}
              >
                {t('ai.approvals.rule', { rule: request.policyReason })}
                <div className="row" style={{ gap: 12, marginTop: 4 }}>
                  <button className="linklike" title={LEAVES} onClick={openSession}>
                    {t('ai.approval.changeProfile')}
                  </button>
                  {/* Only a Custom group's switch can be changed; a predefined
                      profile's is part of what the profile means. */}
                  {askedCustom && /confirm risky actions/i.test(request.policyReason) && (
                    <button className="linklike" title={LEAVES} onClick={() => void openGroup()}>
                      {prov.groupName
                        ? t('ai.approval.changeConfirmRiskyOn', { group: prov.groupName })
                        : t('ai.approval.changeConfirmRisky')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 2. Consequence FIRST, in plain English. */}
          <div
            style={{
              borderLeft: `3px solid ${consequence.known ? 'var(--border-strong)' : 'var(--warn)'}`,
              paddingLeft: 12
            }}
          >
            <div style={{ fontSize: 14, lineHeight: 1.55, color: 'var(--text)' }}>{consequence.text}</div>
            {!consequence.known && (
              <div style={{ fontSize: 'var(--fs-caption)', color: 'var(--warn)', marginTop: 6 }}>
                {t('ai.approval.undescribed')}
              </div>
            )}
          </div>

          {/* 3. The command, as evidence — secondary to the sentence above it. */}
          <div>
            <div style={{ color: 'var(--text-faint)', fontSize: 'var(--fs-caption)', marginBottom: 4 }}>
              {t('ai.approval.commandHeading', { agent: request.agentName })}
            </div>
            <pre
              className="mono"
              style={{
                margin: 0,
                padding: '8px 10px',
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--r-md)',
                color: 'var(--text-muted)',
                fontSize: 12,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all'
              }}
            >
              {request.action}
            </pre>
          </div>

          {request.contentPreview && <WritePreview agentName={request.agentName} preview={request.contentPreview} />}

          {/* 4. Provenance. */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <Row label={t('ai.approval.rowAgent')}>
              {request.agentName}
              {askedCustom
                ? prov.groupName
                  ? t('ai.approval.agentGroup', { group: prov.groupName })
                  : ''
                : t('ai.approval.agentProfile', {
                    profile: sessionModeLabel(sessionModeOf({ mode: request.sessionMode }))
                  })}
              {(prov.groupName || !askedCustom) && (
                <button
                  className="linklike"
                  title={t('ai.approval.openSessionTitle', { agent: request.agentName, leaves: LEAVES })}
                  onClick={openSession}
                >
                  {t('ai.approval.change')}
                </button>
              )}
              {request.toolName ? (
                <span className="mono" style={{ color: 'var(--text-faint)' }}>
                  {t('ai.approval.calledTool', { tool: request.toolName })}
                </span>
              ) : (
                ''
              )}
            </Row>
            <Row label={t('ai.approval.rowWhere')}>{approvalWhere(request)}</Row>
            {/* Which permission a yes is spent on. The capability was the one
                fact on the request the dialog only used internally, and it is
                the unit a session grant is measured in. */}
            <Row label={t('ai.approval.rowPermission')}>
              {capabilityLabel(request.capability)}
              <span className="mono" style={{ color: 'var(--text-faint)' }}> · {request.capability}</span>
            </Row>
            <Row label={t('ai.approval.rowSession')}>
              {!prov.sessionRead ? (
                t('ai.approval.reading')
              ) : prov.startedAt ? (
                <>
                  {t('ai.approval.connectedAgo', { duration: duration(Date.parse(prov.startedAt)) })}
                  <span className="mono" style={{ color: 'var(--text-faint)' }}>
                    {' '}
                    ({request.sessionId})
                  </span>
                </>
              ) : (
                <span style={{ color: 'var(--warn)' }}>
                  {t('ai.approval.noSessionRecord', { session: request.sessionId })}
                </span>
              )}
            </Row>
            <Row label={t('ai.approval.rowActions')}>
              {prov.actions === null ? (
                <span style={{ color: 'var(--warn)' }}>{t('ai.approval.actionsUnreadable')}</span>
              ) : (
                // "at least" only for the renderer's own tail read. Main counts
                // the whole log or sends nothing, so a number that came from the
                // request is exact and says so by not hedging — and a hedged
                // number can never be mistaken for one.
                prov.capped
                  ? t('ai.approval.actionsAtLeast', { count: prov.actions })
                  : t('ai.approval.actionsExact', { count: prov.actions })
              )}
            </Row>
            <Row label={t('ai.approval.rowIntent')}>
              {/* THE ONE FIELD ON THIS SCREEN THE AGENT WROTE.
                  Rendered as an attributed quotation, in the agent's name, and
                  never as OpsMaxx's own voice — the party asking for
                  permission also writes this sentence, so it is evidence about
                  the agent and never evidence about the action. It arrives
                  already flattened, stripped and capped (sanitizeAgentIntent);
                  React escapes what is left; nothing here parses it.

                  Absent is still its own state, and the sentence still names
                  whose gap it is: the bridge offers every gated tool an
                  optional `intent`, so nothing arriving means the agent chose
                  not to say, which is a fact about the agent worth reading. */}
              {request.intent ? (
                <>
                  <span style={{ color: 'var(--text)' }}>{t('ai.approval.intentQuote', { intent: request.intent })}</span>
                  <div style={{ color: 'var(--text-faint)', fontSize: 'var(--fs-caption)', marginTop: 3 }}>
                    {t('ai.approval.intentAttribution', { agent: request.agentName })}
                  </div>
                </>
              ) : (
                <span style={{ color: 'var(--warn)' }}>{t('ai.approval.noIntent', { agent: request.agentName })}</span>
              )}
            </Row>
            <Row label={t('ai.approval.rowIfDenied')}>{describeDenial(subject)}</Row>
          </div>
        </div>

        {/* Its own full-width line, above the buttons and outside their row.
            Squeezed into the row it had to share the width with three
            buttons, and at a desktop width it wrapped to one word a line. */}
        {grantLabel && request.contentPreview && (
          <div
            data-testid="later-writes-note"
            className="approval-note approval-later-writes"
          >
            {t('ai.approval.laterWritesUnseen')}
          </div>
        )}
        {/* Future calls only, and said so: a mode change here is not an answer. */}
        <div className="approval-note approval-mode">
          <span>{t('ai.approval.changeProfile')}</span>
          <ModePicker
            value={mode}
            onChange={changeMode}
            protectedCount={request.protectedTarget ? 1 : 0}
            onOpen={readMode}
            size="sm"
            title={t('ai.approval.modePickerTitle')}
          />
        </div>
        {stopFailed && (
          <div className="approval-note approval-stop-failed state-alarm" role="alert">
            <span className="state-dot is-alarm" aria-hidden="true" />
            {t('ai.approval.stopFailed', { failure: t(KILL_SWITCH_FAILED_KEY) })}
          </div>
        )}
        {/* Two groups that wrap rather than one row that overflows. At 1440
            wide, with a session grant label, the single row was wider than the
            dialog and pushed the kill switch out past its left edge. */}
        <div className="modal-footer approval-footer">
          {/* The kill switch, brought to where the alarm is. Its own copy lives
              three screens away in AI & MCP > Security; this calls the same IPC
              rather than reimplementing any of it. */}
          <button
            className="btn sm approval-kill"
            style={{ color: 'var(--danger)', borderColor: 'transparent', background: 'transparent' }}
            onClick={() => void denyAndStopAllAi().then((ok) => setStopFailed(!ok))}
          >
            <Octagon size={13} /> {t('ai.approval.denyAndStop')}
          </button>
          <div className="approval-answers">
            {/* Labelled, not a bare ✕.
                The choice was between removing the dismiss control entirely and
                naming what it does, and naming it won. A modal with no way out
                traps the operator who wants to go and check something first —
                which is the careful behaviour, the one this dialog most wants —
                and a trapped operator clicks the affirmative to get their screen
                back. Deferring is safe precisely because the default is
                fail-closed: the fuse keeps burning, an unanswered request still
                ends in a denial, and the status-bar chip keeps it visible and
                clickable the whole time. A bare ✕ could not have been used for
                this, because a ✕ does not say whether it denies or defers. */}
            <button className="btn ghost" onClick={() => deferApproval(request.id)}>
              <X size={13} /> {t('ai.approval.decideLater')}
            </button>
            {/* Two yeses, and they say different things. "Approve once" is this
                call; the second button remembers the answer for the rest of the
                session, and its name is the grant's full extent. Absent for a
                per-call tool, where main would not honour it. Neither carries
                any weight: Deny keeps the fill and the focus. */}
            {/* Named by its unit, without the server (the Where row has it);
                the full sentence is the tooltip. It is the one answer that
                shrinks, wrapping inside itself, so a long permission name makes
                the button taller rather than pushing the footer to a third row
                — which, with toasts, put Deny off the window. */}
            {grantLabel && (
              <button
                className="btn approval-grant"
                title={grantLabel}
                aria-disabled={!armed}
                onKeyDown={noteKey}
                onClick={(e) => {
                if (allow(e)) void respondToApproval(request.id, 'approved', 'session')
              }}
              >
                {sessionGrantShortLabel(request)}
              </button>
            )}
            <button
              className="btn"
              aria-disabled={!armed}
              onKeyDown={noteKey}
              onClick={(e) => {
                if (allow(e)) void respondToApproval(request.id, 'approved', 'once')
              }}
            >
              {t('ai.approvals.approveOnce')}
            </button>
            <button
              className="btn"
              autoFocus
              style={{
                background: 'var(--danger-soft)',
                borderColor: 'var(--danger)',
                color: 'var(--danger)',
                fontWeight: 650
              }}
              onClick={() => void respondToApproval(request.id, 'denied')}
            >
              {t('ai.approvals.deny')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
