import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Plus,
  Trash2,
  Save,
  SlidersHorizontal,
  FolderTree,
  ChevronRight,
  TriangleAlert,
  X,
  ShieldAlert
} from 'lucide-react'
import { toast } from '../../store/toast'
import { useNav } from '../../store/nav'
import { AI_CAPABILITIES, RISKY_ACTIONS } from '../../../../shared/mcp'
import { clsx } from '../../lib/format'
import { Switch } from '../common/Switch'
import { summariseAccessGroup, summariseFilePolicies } from './accessGroupSummary'
import type { AccessGroupSummary } from './accessGroupSummary'
import type { MessageKey } from '../../../../shared/i18n'
import { useT } from '../../lib/i18n'
import { Trans } from '../../lib/Trans'
import type {
  AccessGroup,
  AiCapability,
  FilePathRule,
  PermissionValue,
  PolicyAssignment,
  PolicyScope
} from '../../../../shared/mcp'

const PERM_OPTIONS: PermissionValue[] = ['allow', 'ask', 'deny']
const PERM_BUTTON_KEYS: Record<PermissionValue, MessageKey> = {
  allow: 'ai.accessGroups.permButton.allow',
  ask: 'ai.accessGroups.permButton.ask',
  deny: 'ai.accessGroups.permButton.deny'
}
const PERM_WORD_KEYS: Record<PermissionValue, MessageKey> = {
  allow: 'ai.accessGroups.permWord.allow',
  ask: 'ai.accessGroups.permWord.ask',
  deny: 'ai.accessGroups.permWord.deny'
}

function PermSegment({
  value,
  onChange
}: {
  value: PermissionValue
  onChange: (v: PermissionValue) => void
}): React.JSX.Element {
  const t = useT()
  return (
    <div className="segment">
      {PERM_OPTIONS.map((p) => (
        <button
          key={p}
          className={`seg-btn ${value === p ? 'active' : ''}`}
          onClick={() => onChange(p)}
          type="button"
        >
          {t(PERM_BUTTON_KEYS[p])}
        </button>
      ))}
    </div>
  )
}

// Every capability in AI_CAPABILITIES is now gated by at least one tool —
// sshTunnel by list_tunnels/set_tunnel/create_tunnel/delete_tunnel,
// databaseAccess by query_database, manageServers by
// add_server/update_server/remove_server and the workspace and folder tools,
// vpnControl by list_vpns/set_vpn —
// so the grid no longer carries a
// "displayed but does nothing" tier. If one is ever added back, it needs a
// visible marker here rather than a silent row: a permission the user believes
// they have set is worse than one that does not exist.

// A dozen rows of ALLOW/ASK/DENY is the wrong first thing to read. The card is
// what a person meets first, and the sentence on it is generated from this
// group's own capabilities — edit the grid and the card stops describing a
// preset and starts describing what the group now actually does.
// The question the page exists to answer, which the cards alone could not.
//
// Five cards of prose, each opening with a near-identical sentence, with the
// differences buried mid-paragraph as single clauses — "asks you first before
// writing files" against "can write files without asking". Answering "which of
// these should I pick?" meant reading a few hundred words and diffing them
// mentally, and the naming does not help: `Sudo Access` sounds like the most
// dangerous option while `Full Access` sits above it and grants MORE while
// asking for LESS.
//
// Derived from the live capabilities for the same reason the cards are: a user
// who edits a group until it can write must see that here too. A hand-written
// comparison would keep describing the presets after somebody changed them,
// which is worse than having no comparison at all.
//
// Rendered as `allow` / `ask` / `deny` verbatim rather than as ticks and
// crosses: `ask` is the value that matters most on this screen and it has no
// natural glyph, and a two-symbol scheme would have to round it to one of the
// other two.
const PERM_TONE: Record<PermissionValue, string> = {
  allow: 'danger',
  ask: 'warn',
  deny: ''
}

function TierMatrix({ groups }: { groups: AccessGroup[] }): React.JSX.Element | null {
  // Two is the minimum at which a comparison says anything.
  const t = useT()
  if (groups.length < 2) return null
  return (
    <details className="settings-section" style={{ marginTop: 12 }}>
      <summary className="disclosure-head">
        {t('ai.accessGroups.compareAll', { count: groups.length })}
        <span className="s-desc" style={{ marginLeft: 8 }}>
          {t('ai.accessGroups.compareDesc')}
        </span>
      </summary>
      <div className="inv-scroll">
        <table className="table inv-table">
          <thead>
            <tr>
              <th>{t('ai.sessionAccess.colCapability')}</th>
              {groups.map((g) => (
                <th key={g.id}>{g.name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {AI_CAPABILITIES.map((c) => (
              <tr key={c.id}>
                {/* The detail, not just the label: "Server metrics" understated
                    its grant once already, and a comparison that repeats the
                    label teaches nothing the grid does not. */}
                <td title={c.detail}>{c.label}</td>
                {groups.map((g) => {
                  // An absent capability evaluates as DENY everywhere else in
                  // the app, so it is shown as deny here rather than blank —
                  // an empty cell reads as "not applicable", which is a
                  // different claim and not the one the policy makes.
                  const raw = g.capabilities[c.id] ?? 'deny'
                  const v = t(PERM_WORD_KEYS[raw])
                  return (
                    <td key={g.id}>
                      <span className={clsx('chip', PERM_TONE[raw])}>{v}</span>
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

function GroupCard({
  group,
  summary,
  selected,
  onSelect
}: {
  group: AccessGroup
  summary: AccessGroupSummary
  selected: boolean
  onSelect: () => void
}): React.JSX.Element {
  const t = useT()
  return (
    <button type="button" className={`ag-card ${selected ? 'selected' : ''}`} aria-pressed={selected} onClick={onSelect}>
      <div className="ag-card-head">
        <span className="ag-card-name">{group.name}</span>
        {group.builtIn && <span className="chip">{t('ai.accessGroups.builtIn')}</span>}
        {group.confirmRisky !== false && <span className="chip warn">{t('ai.accessGroups.confirmsRisky')}</span>}
        {summary.elevated.length > 0 && (
          <span className="chip danger">
            <TriangleAlert size={10} /> {t('ai.accessGroups.noPrompt')}
          </span>
        )}
      </div>
      {summary.clauses.map((clause) => (
        <span className="ag-card-line" key={clause}>
          {clause}
        </span>
      ))}
    </button>
  )
}

function GroupEditor({ group, summary, onChange, onSave, onDelete }: {
  group: AccessGroup
  summary: AccessGroupSummary
  onChange: (g: AccessGroup) => void
  onSave: () => void
  onDelete: () => void
}): React.JSX.Element {
  // Passing the capabilities in is what lets this header say which rules grant
  // MORE than the grid above does. evaluateFilePath returns the most specific
  // matching rule before it ever looks at the blanket capability, so that
  // number is not a footnote — it is the set of rules that outrank the grid.
  const files = summariseFilePolicies(group.filePolicies, group.capabilities)
  const t = useT()
  const setCap = (cap: AiCapability, value: PermissionValue): void => {
    onChange({ ...group, capabilities: { ...group.capabilities, [cap]: value } })
  }

  const setRule = (id: string, patch: Partial<FilePathRule>): void => {
    onChange({ ...group, filePolicies: group.filePolicies.map((r) => (r.id === id ? { ...r, ...patch } : r)) })
  }

  const addRule = (): void => {
    onChange({
      ...group,
      // Not Date.now(): two rules added inside the same millisecond shared an
      // id, and both setRule and removeRule match on it — so editing one
      // pattern rewrote the other, and deleting one deleted both. React keyed
      // the rows on it too, which is how it looked like a rendering glitch.
      filePolicies: [
        ...group.filePolicies,
        { id: `fp-${crypto.randomUUID()}`, pattern: '/path/**', write: 'ask' }
      ]
    })
  }

  const removeRule = (id: string): void => {
    onChange({ ...group, filePolicies: group.filePolicies.filter((r) => r.id !== id) })
  }

  return (
    <div>
      <div className="setting-row">
        <div className="s-info">
          <div className="s-title">{t('ai.accessGroups.name')}</div>
        </div>
        <input
          className="input"
          value={group.name}
          disabled={group.builtIn}
          onChange={(e) => onChange({ ...group, name: e.target.value })}
        />
      </div>

      {summary.elevated.length > 0 && (
        // An elevated capability at ALLOW is the one setting on this screen
        // that can be reached by accident and never announces itself again —
        // there is no prompt to notice, only a command that silently succeeds.
        <div className="setting-row" style={{ alignItems: 'flex-start' }}>
          <div className="s-info">
            <div className="s-title">
              <TriangleAlert size={13} /> {t('ai.accessGroups.elevatedTitle')}
            </div>
            <div className="s-desc">{t('ai.accessGroups.elevatedDesc')}</div>
          </div>
        </div>
      )}

      <div className="setting-row" style={{ alignItems: 'flex-start' }}>
        <div className="s-info">
          <div className="s-title">{t('ai.accessGroups.confirmRisky')}</div>
          <div className="s-desc">{t('ai.accessGroups.confirmRiskyDesc')}</div>
          <details className="disclosure" style={{ marginTop: 6 }}>
            <summary className="disclosure-head">
              <ChevronRight size={14} className="chev" />
              {t('ai.accessGroups.whatIsRisky')}
            </summary>
            <ul className="s-desc" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {RISKY_ACTIONS.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          </details>
        </div>
        <Switch
          checked={group.confirmRisky !== false}
          onChange={(confirmRisky) => onChange({ ...group, confirmRisky })}
          label={t('ai.accessGroups.confirmRisky')}
        />
      </div>

      <details className="disclosure" style={{ marginTop: 18 }}>
        <summary className="disclosure-head">
          <ChevronRight size={14} className="chev" />
          <SlidersHorizontal size={13} />
          {t('ai.accessGroups.capabilitiesHeading', { count: AI_CAPABILITIES.length })}
          <span className="ag-counts">
            {/* A zero is noise here: "0 ask" makes the reader look for
                something that is not there. */}
            {summary.counts.allow > 0 && (
              <span className="chip ok">{t('ai.accessGroups.countAllow', { count: summary.counts.allow })}</span>
            )}
            {summary.counts.ask > 0 && (
              <span className="chip warn">{t('ai.accessGroups.countAsk', { count: summary.counts.ask })}</span>
            )}
            {summary.counts.deny > 0 && (
              <span className="chip">{t('ai.accessGroups.countDeny', { count: summary.counts.deny })}</span>
            )}
          </span>
        </summary>
        <div className="disclosure-body" style={{ gap: 0 }}>
          {AI_CAPABILITIES.map(({ id, label, detail }) => (
            <div className="setting-row" key={id}>
              <div className="s-info">
                <div className="s-title">{label}</div>
                {/* The label alone is not enough to consent to. "Server metrics"
                    read as CPU and memory while the tool behind it also returned
                    the host's failed units and its whole listening-port table —
                    a grant nobody was asked about a second time, because the row
                    still said what it had always said. */}
                <div className="s-desc">{detail}</div>
              </div>
              {/* Absent means denied to the policy engine, so show DENY rather
                  than an empty segment on a group that predates a capability. */}
              <PermSegment value={group.capabilities[id] ?? 'deny'} onChange={(v) => setCap(id, v)} />
            </div>
          ))}
        </div>
      </details>

      <details className="disclosure" style={{ marginTop: 10 }}>
        <summary className="disclosure-head">
          <ChevronRight size={14} className="chev" />
          <FolderTree size={13} />
          {t('ai.accessGroups.fileRulesHeading', { summary: files.sentence })}
        </summary>
        <div className="disclosure-body" style={{ gap: 0 }}>
          <div className="s-desc">{t('ai.accessGroups.fileRulesDesc')}</div>
          {group.filePolicies.map((rule) => (
            <div className="setting-row" key={rule.id}>
              <input
                className="input mono"
                style={{ flex: 1 }}
                value={rule.pattern}
                aria-label={t('ai.accessGroups.pathPattern')}
                onChange={(e) => setRule(rule.id, { pattern: e.target.value })}
              />
              <select
                className="input"
                style={{ width: 110 }}
                aria-label={t('ai.accessGroups.readPermissionFor', { pattern: rule.pattern })}
                value={rule.read ?? ''}
                onChange={(e) => setRule(rule.id, { read: (e.target.value || undefined) as PermissionValue | undefined })}
              >
                <option value="">read: —</option>
                {PERM_OPTIONS.map((p) => (
                  <option key={p} value={p}>
                    read: {p}
                  </option>
                ))}
              </select>
              <select
                className="input"
                style={{ width: 110 }}
                aria-label={t('ai.accessGroups.writePermissionFor', { pattern: rule.pattern })}
                value={rule.write ?? ''}
                onChange={(e) => setRule(rule.id, { write: (e.target.value || undefined) as PermissionValue | undefined })}
              >
                <option value="">write: —</option>
                {PERM_OPTIONS.map((p) => (
                  <option key={p} value={p}>
                    write: {p}
                  </option>
                ))}
              </select>
              <button className="icon-btn" onClick={() => removeRule(rule.id)} aria-label={t('ai.accessGroups.removeRule')}>
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          <button className="btn sm" style={{ marginTop: 12, alignSelf: 'flex-start' }} onClick={addRule}>
            <Plus size={13} /> {t('ai.accessGroups.addPathRule')}
          </button>
        </div>
      </details>

      <div className="setting-row" style={{ marginTop: 18 }}>
        <button className="btn sm primary" onClick={onSave}>
          <Save size={13} /> {t('ai.accessGroups.saveGroup')}
        </button>
        {!group.builtIn && (
          <button className="btn sm danger" onClick={onDelete}>
            <Trash2 size={13} /> {t('ai.accessGroups.deleteGroup')}
          </button>
        )}
      </div>
    </div>
  )
}

interface WorkspaceOpt {
  id: string
  name: string
}
interface ServerOpt {
  id: string
  workspaceId: string
  name: string
}

function ServerAssignment({ groups }: { groups: AccessGroup[] }): React.JSX.Element {
  const [workspaces, setWorkspaces] = useState<WorkspaceOpt[]>([])
  const [servers, setServers] = useState<ServerOpt[]>([])
  const [assignments, setAssignments] = useState<PolicyAssignment[]>([])
  const [protectedScopes, setProtectedScopes] = useState<PolicyScope[]>([])
  const [activeWorkspaceId, setActiveWorkspaceId] = useState('')
  const t = useT()

  const load = (): void => {
    void window.opsmaxx?.aiPolicy.listWorkspaces().then((w) => {
      setWorkspaces(w ?? [])
      setActiveWorkspaceId((prev) => prev || w?.[0]?.id || '')
    })
    void window.opsmaxx?.aiPolicy.listServers().then((s) => setServers(s ?? []))
    void window.opsmaxx?.aiPolicy.listAssignments().then((a) => setAssignments(a ?? []))
    void window.opsmaxx?.aiPolicy.listProtected?.().then((p) => setProtectedScopes(p ?? []))
  }
  useEffect(load, [])

  const workspaceAssignment = assignments.find(
    (a) => a.scope.level === 'workspace' && a.scope.workspaceId === activeWorkspaceId
  )
  const serversHere = useMemo(
    () => servers.filter((s) => s.workspaceId === activeWorkspaceId),
    [servers, activeWorkspaceId]
  )

  // An assignment that silently fails to save is the worst kind of permission
  // bug: the control shows what the user picked and the policy engine still
  // sees the old value. Say so, and offer the retry rather than describing it.
  const apply = async (change: () => Promise<unknown> | undefined, retry: () => void): Promise<void> => {
    try {
      await change()
    } catch (err) {
      toast(t('ai.accessGroups.changeNotSaved', { error: err instanceof Error ? err.message : String(err) }), 'error', {
        label: t('ai.security.tryAgain'),
        run: retry
      })
    }
    load()
  }

  const setWorkspaceGroup = async (groupId: string | null): Promise<void> => {
    const scope = { level: 'workspace', workspaceId: activeWorkspaceId } as const
    await apply(
      () => window.opsmaxx?.aiPolicy.setAssignment(scope, groupId),
      () => void setWorkspaceGroup(groupId)
    )
  }
  // The way back out. `setWorkspaceGroup(null)` is NOT this: null means somebody
  // chose No AI Access, which is the strictest assignment there is. Removing the
  // assignment is the only thing that returns a workspace to "the session's group
  // applies as written", and until this existed the picker could reach every
  // state except that one — the state a fresh install is in.
  const clearWorkspaceAssignment = async (): Promise<void> => {
    if (!workspaceAssignment) return load()
    await apply(
      () => window.opsmaxx?.aiPolicy.removeAssignment(workspaceAssignment.id),
      () => void clearWorkspaceAssignment()
    )
  }
  const setServerOverride = async (serverId: string, groupId: string | null): Promise<void> => {
    await apply(
      () => window.opsmaxx?.aiPolicy.setAssignment({ level: 'server', serverId }, groupId),
      () => void setServerOverride(serverId, groupId)
    )
  }
  const isProtected = (scope: PolicyScope): boolean =>
    protectedScopes.some((p) =>
      p.level === 'workspace'
        ? scope.level === 'workspace' && scope.workspaceId === p.workspaceId
        : scope.level === 'server' && scope.serverId === p.serverId
    )
  const setProtected = async (scope: PolicyScope, on: boolean): Promise<void> => {
    await apply(
      () => window.opsmaxx?.aiPolicy.setProtected(scope, on),
      () => void setProtected(scope, on)
    )
  }
  const protectedBadge = (
    <span className="chip warn">
      <ShieldAlert size={10} /> {t('ai.approval.protected')}
    </span>
  )
  const workspaceScope: PolicyScope = { level: 'workspace', workspaceId: activeWorkspaceId }

  const clearServerOverride = async (serverId: string): Promise<void> => {
    const existing = assignments.find((a) => a.scope.level === 'server' && a.scope.serverId === serverId)
    if (!existing) return load()
    await apply(
      () => window.opsmaxx?.aiPolicy.removeAssignment(existing.id),
      () => void clearServerOverride(serverId)
    )
  }

  return (
    <div id="ai-assignments">
      <h2>{t('ai.accessGroups.assignmentTitle')}</h2>
      <div className="sub">
        <Trans i18nKey="ai.accessGroups.assignmentIntro" components={{ i: <i /> }} />
      </div>
      <div className="sub">
        <Trans i18nKey="ai.accessGroups.protectedIntro" components={{ b: <b /> }} />
      </div>

      <div className="setting-row">
        <div className="s-info">
          <div className="s-title">{t('ai.accessGroups.workspace')}</div>
        </div>
        <select className="input" value={activeWorkspaceId} onChange={(e) => setActiveWorkspaceId(e.target.value)}>
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
      </div>
      <div className="setting-row">
        <div className="s-info">
          <div className="s-title">{t('ai.accessGroups.workspaceDefault')}</div>
          <div className="s-desc">{t('ai.accessGroups.workspaceDefaultDesc')}</div>
        </div>
        <select
          className="input"
          value={workspaceAssignment ? (workspaceAssignment.groupId ?? '') : '__none'}
          onChange={(e) => {
            if (e.target.value === '__none') return clearWorkspaceAssignment()
            return setWorkspaceGroup(e.target.value || null)
          }}
        >
          <option value="__none">{t('ai.accessGroups.noRestriction')}</option>
          <option value="">{t('ai.connect.noAccess')}</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      </div>

      <div className="setting-row">
        <div className="s-info">
          <div className="s-title">
            {t('ai.accessGroups.protectedFromAgents')} {isProtected(workspaceScope) && protectedBadge}
          </div>
          <div className="s-desc">{t('ai.accessGroups.protectedDesc')}</div>
        </div>
        <Switch
          checked={isProtected(workspaceScope)}
          disabled={!activeWorkspaceId}
          onChange={(on) => void setProtected(workspaceScope, on)}
          label={t('ai.accessGroups.protectedLabel', {
            name: workspaces.find((w) => w.id === activeWorkspaceId)?.name ?? t('ai.accessGroups.workspaceFallback')
          })}
        />
      </div>

      <h3 style={{ marginTop: 16 }}>{t('ai.accessGroups.serverOverrides')}</h3>
      {serversHere.length === 0 && <div className="s-desc">{t('ai.accessGroups.noServers')}</div>}
      {serversHere.map((s) => {
        const override = assignments.find((a) => a.scope.level === 'server' && a.scope.serverId === s.id)
        const scope: PolicyScope = { level: 'server', serverId: s.id }
        return (
          <div className="setting-row" key={s.id}>
            <div className="s-info">
              <div className="s-title">
                {s.name} {isProtected(scope) && protectedBadge}
              </div>
              {isProtected(workspaceScope) && !isProtected(scope) && (
                <div className="s-desc">{t('ai.accessGroups.protectedViaWorkspace')}</div>
              )}
            </div>
            <label className="row" style={{ gap: 6, alignItems: 'center' }}>
              <span className="s-desc">{t('ai.accessGroups.protectedFromAgents')}</span>
              <Switch
                checked={isProtected(scope)}
                onChange={(on) => void setProtected(scope, on)}
                label={t('ai.accessGroups.protectedLabel', { name: s.name })}
              />
            </label>
            <select
              className="input"
              value={override ? override.groupId ?? '' : '__inherit'}
              onChange={(e) => {
                if (e.target.value === '__inherit') return clearServerOverride(s.id)
                return setServerOverride(s.id, e.target.value || null)
              }}
            >
              <option value="__inherit">{t('ai.accessGroups.workspaceDefaultOption')}</option>
              <option value="">{t('ai.connect.noAccess')}</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </div>
        )
      })}
    </div>
  )
}

// The assignment table lives at the bottom of this same page, so "go and check
// what this changed" is a scroll, not a search.
function showAssignments(): void {
  document.getElementById('ai-assignments')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

export function AiAccessGroups(): React.JSX.Element {
  const [groups, setGroups] = useState<AccessGroup[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<AccessGroup | null>(null)
  // The group the user clicked while the current one had unsaved edits. Held
  // here rather than applied, so the choice is theirs.
  const [pendingId, setPendingId] = useState<string | null>(null)
  // null = not naming a new group. '' = the naming row is open and empty.
  const [newName, setNewName] = useState<string | null>(null)
  const focusGroupId = useNav((s) => s.aiGroupId)
  const clearAiGroup = useNav((s) => s.clearAiGroup)
  const t = useT()

  const load = (): void => {
    void window.opsmaxx?.aiPolicy.listGroups().then((g) => {
      setGroups(g ?? [])
      setSelectedId((prev) => prev ?? g?.[0]?.id ?? null)
    })
  }
  useEffect(load, [])

  // The editor's working copy restarts from what is stored whenever the
  // selection or the stored list changes. Done during render: from an effect,
  // the first frame after a reload compared the old draft with the new list.
  const [draftOf, setDraftOf] = useState({ selectedId, groups })
  if (draftOf.selectedId !== selectedId || draftOf.groups !== groups) {
    setDraftOf({ selectedId, groups })
    setDraft(groups.find((g) => g.id === selectedId) ?? null)
  }

  const stored = useMemo(() => groups.find((g) => g.id === selectedId) ?? null, [groups, selectedId])
  // The card for the group being edited renders from `draft`, so every keystroke
  // in the grid below updates the sentence above — which reads as "applied".
  // Nothing is, until Save. Comparing against what is stored is the only way to
  // know whether clicking another card would throw work away.
  const dirty = !!draft && !!stored && JSON.stringify(draft) !== JSON.stringify(stored)

  const selectGroup = (id: string): void => {
    if (id === selectedId) return
    if (dirty) return setPendingId(id)
    setSelectedId(id)
  }

  const selectGroupRef = useRef(selectGroup)
  useEffect(() => {
    selectGroupRef.current = selectGroup
  })

  // Somebody sent the user here to look at one particular group — open it,
  // rather than dropping them on whichever group happened to be selected.
  //
  // Through selectGroup, not setSelectedId: a deep link is no more entitled to
  // throw away unsaved edits than a card click is. If there are any, the same
  // Save / Discard / Keep editing row appears and the link waits behind it.
  // Held in a ref so this does not have to list selectGroup as a dependency
  // and re-run on every render. Declared after the effect that refreshes the
  // ref, so it reads this render's selectGroup and not the previous one's.
  useEffect(() => {
    if (!focusGroupId) return
    selectGroupRef.current(focusGroupId)
    clearAiGroup()
  }, [focusGroupId, clearAiGroup])

  // Was window.prompt(), which Electron does not implement: the button threw
  // and nothing happened at all. Naming it in place also puts the new group's
  // settings on screen the moment it exists.
  const createGroup = async (): Promise<void> => {
    const name = (newName ?? '').trim()
    if (!name) return
    try {
      const g = await window.opsmaxx?.aiPolicy.createGroup(name)
      if (!g) throw new Error(t('ai.accessGroups.noGroupBack'))
      setNewName(null)
      load()
      // The group exists either way — the IPC has already returned — so this is
      // only about whether to jump to it now. Jumping unconditionally was the
      // third way to lose unsaved edits, after the card click and the deep link.
      if (dirty) {
        setPendingId(g.id)
        toast(t('ai.accessGroups.createdNotOpen', { name: g.name }), 'ok')
      } else {
        setSelectedId(g.id)
        // Deliberately not "created, you're done": a new group is not empty, it
        // arrives with defaults, and the summary showing them is right below.
        toast(t('ai.accessGroups.created', { name: g.name }), 'ok')
      }
    } catch (err) {
      toast(t('ai.accessGroups.notCreated', { name, error: err instanceof Error ? err.message : String(err) }), 'error', {
        label: t('ai.security.tryAgain'),
        run: () => void createGroup()
      })
    }
  }

  const saveGroup = async (): Promise<boolean> => {
    if (!draft) return false
    try {
      await window.opsmaxx?.aiPolicy.saveGroup(draft)
      toast(t('ai.accessGroups.saved', { name: draft.name }), 'ok')
      load()
      return true
    } catch (err) {
      // Reload so the editor shows what is actually stored — leaving unsaved
      // edits on screen next to a failure reads as if they took effect.
      load()
      toast(t('ai.accessGroups.notSaved', { name: draft.name, error: err instanceof Error ? err.message : String(err) }), 'error', {
        label: t('ai.security.tryAgain'),
        run: () => void saveGroup()
      })
      return false
    }
  }

  // Takes id and name rather than reading `draft`, because the retry runs after
  // a reload that may already have dropped the group from the list — see the
  // divergence the catch below describes.
  const deleteGroupById = async (id: string, name: string): Promise<void> => {
    try {
      const result = await window.opsmaxx?.aiPolicy.deleteGroup(id)
      // No bridge means nothing was deleted. `result && !result.ok` read that
      // as success and toasted "Deleted X" over a call that never happened.
      if (!result) throw new Error(t('ai.accessGroups.unavailable'))
      if (!result.ok) {
        toast(result.error ?? t('ai.accessGroups.couldNotDelete', { name }), 'error')
        return
      }
      setSelectedId(null)
      setPendingId(null)
      load()
      // Deleting a group is not neutral: everything assigned to it drops to No AI
      // Access, which the user finds out about later as agents being refused.
      toast(t('ai.accessGroups.deleted', { name }), 'ok', {
        label: t('ai.accessGroups.reviewAssignments'),
        run: showAssignments
      })
    } catch (err) {
      // The only mutation on this screen that had no catch. policyStore.deleteGroup
      // removes the group from its cached state BEFORE write() throws, so an
      // EACCES or ENOSPC leaves main's memory and the file on disk disagreeing:
      // reloading now shows the group gone, and restarting brings it back. Say
      // that, rather than letting the user discover it a week later.
      load()
      toast(
        t('ai.accessGroups.notDeleted', { name, error: err instanceof Error ? err.message : String(err) }),
        'error',
        { label: t('ai.security.tryAgain'), run: () => void deleteGroupById(id, name) }
      )
    }
  }

  const deleteGroup = async (): Promise<void> => {
    if (!draft) return
    await deleteGroupById(draft.id, draft.name)
  }

  const pendingName = groups.find((g) => g.id === pendingId)?.name ?? t('ai.accessGroups.anotherGroup')
  const switchTo = (id: string): void => {
    setPendingId(null)
    setSelectedId(id)
  }

  return (
    <div className="settings-section">
      <h2>{t('nav.ai.groups')}</h2>
      <div className="sub">
        <Trans i18nKey="ai.accessGroups.intro" components={{ b: <b /> }} />
      </div>

      <div className="ag-grid">
        {groups.map((g) => (
          <GroupCard
            key={g.id}
            group={g}
            // The card for the group being edited reads from the draft, so the
            // sentence answers "what did that change actually do" while the
            // grid below is still open — before anything is saved.
            summary={summariseAccessGroup(draft?.id === g.id ? draft : g)}
            selected={selectedId === g.id}
            onSelect={() => selectGroup(g.id)}
          />
        ))}
      </div>

      <TierMatrix groups={groups} />

      {pendingId && draft && (
        // Switching used to reset the draft from `groups` with no check at all.
        // The card above has been showing the edits the whole time, which reads
        // as "saved" — so losing them silently on the next click is the one
        // outcome this screen cannot afford.
        <div className="setting-row" style={{ alignItems: 'flex-start' }}>
          <div className="s-info">
            <div className="s-title">
              <TriangleAlert size={13} /> {t('ai.accessGroups.unsaved', { name: draft.name })}
            </div>
            <div className="s-desc">{t('ai.accessGroups.unsavedDesc', { name: pendingName })}</div>
          </div>
          <button
            className="btn sm primary"
            onClick={() => {
              const to = pendingId
              void saveGroup().then((ok) => ok && switchTo(to))
            }}
          >
            <Save size={13} /> {t('ai.accessGroups.saveAndSwitch')}
          </button>
          <button className="btn sm danger" onClick={() => switchTo(pendingId)}>
            {t('ai.accessGroups.discard')}
          </button>
          <button className="btn sm" onClick={() => setPendingId(null)}>
            {t('ai.accessGroups.keepEditing')}
          </button>
        </div>
      )}

      <div className="setting-row">
        <div className="s-info">
          <div className="s-title">
            {draft ? t('ai.accessGroups.editing', { name: draft.name }) : t('ai.accessGroups.pickToEdit')}
          </div>
        </div>
        <button className="btn sm" onClick={() => setNewName('')}>
          <Plus size={13} /> {t('ai.accessGroups.newGroup')}
        </button>
      </div>

      {newName !== null && (
        <div className="setting-row">
          <div className="s-info">
            <div className="s-title">{t('ai.accessGroups.nameNew')}</div>
            <div className="s-desc">{t('ai.accessGroups.nameNewDesc')}</div>
          </div>
          <input
            className="input"
            autoFocus
            placeholder={t('ai.accessGroups.namePlaceholder')}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void createGroup()
              if (e.key === 'Escape') setNewName(null)
            }}
          />
          <button className="btn sm primary" disabled={!newName.trim()} onClick={() => void createGroup()}>
            {t('ai.accessGroups.create')}
          </button>
          <button className="icon-btn" aria-label={t('common.cancel')} onClick={() => setNewName(null)}>
            <X size={14} />
          </button>
        </div>
      )}

      {draft && (
        <GroupEditor
          group={draft}
          summary={summariseAccessGroup(draft)}
          onChange={setDraft}
          onSave={saveGroup}
          onDelete={deleteGroup}
        />
      )}

      <hr style={{ margin: '28px 0', border: 'none', borderTop: '1px solid var(--border)' }} />

      <ServerAssignment groups={groups} />
    </div>
  )
}
