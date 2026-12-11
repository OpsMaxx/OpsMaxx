import { useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, Boxes, ShieldQuestion } from 'lucide-react'
import { useFleet } from '../../store/fleet'
import { bridgeHas } from '../../lib/bridge'
import { collectNow } from '../../lib/collectNow'
import { clsx } from '../../lib/format'
import { CheckNowButton } from './CheckNowButton'
import {
  INVENTORY_COLUMNS,
  buildRow,
  gapIsLoud,
  sortRows,
  summarise,
  type InventoryColumn,
  type InventoryColumnId,
  type InventoryRow,
  type SortDirection
} from '../../lib/inventory'
import type { Server } from '../../types'
import { NoteWhy, PanelShell } from './PanelShell'
import { SweepEmpty } from './SweepEmpty'
import { useT } from '../../lib/i18n'
import { useNow } from '../cicd/state'

// The estate inventory — roadmap item C, renderer half.
//
// Every host, what it is, and what it needs. It is a table, and the table is
// the easy part; `lib/inventory.ts` holds the part that is not, which is that
// every cell can be empty for a different reason and none of those reasons is
// a dash. This file renders cells and never formats a fact.
//
// A tab inside the Fleet Monitor rather than an activity of its own, for the
// reason FleetSearch states about itself: this is the monitor's own data, and
// an eighth icon for it would cost more than it returns.
//
// The module is OFF by default — see src/shared/modules.ts — so the first thing
// most people will see here is the empty state. It says what to do next.

function SortHeader({
  column,
  sort,
  onSort
}: {
  column: InventoryColumn
  sort: { column: InventoryColumnId; direction: SortDirection }
  onSort: (id: InventoryColumnId) => void
}): React.JSX.Element {
  const t = useT()
  const active = sort.column === column.id
  return (
    <th
      className={clsx(column.numeric && 'num', active && 'sorted')}
      aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        className="inv-sort"
        onClick={() => onSort(column.id)}
        title={
          column.help
            ? t('monitor.inventory.sortTitleHelp', { help: column.help })
            : t('monitor.inventory.sortTitle')
        }
      >
        {column.label}
        {active &&
          (sort.direction === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
      </button>
    </th>
  )
}

function Cell({ row, column }: { row: InventoryRow; column: InventoryColumn }): React.JSX.Element {
  const t = useT()
  const cell = row.cells[column.id]
  return (
    // `data-host`/`data-col` name the cell for anything that has to find one —
    // a test, or a person reading the DOM — without depending on column order,
    // which the disclosure below changes.
    <td data-host={row.serverName} data-col={column.id} className={clsx(column.numeric && 'num')}>
      {cell.gap === null ? (
        <>
          <span className={clsx(column.numeric && 'mono')} title={cell.help || undefined}>
            {cell.text}
          </span>
          {/* Beside the number it undermines, not in a distant column. A count
              read out of a package cache nobody has refreshed in six weeks is
              still the best answer available and still not a current one, and
              the two facts have to arrive together or the first one wins. */}
          {cell.staleMetadata && (
            <span className="chip warn inv-stale" title={cell.help}>
              {t('monitor.inventory.staleCache')}
            </span>
          )}
        </>
      ) : (
        // Never a dash, never a zero, never blank. The words are the feature:
        // "cannot be answered" and "0" must not be confusable, because on an
        // Arch or Alpine host the true security count is the former and the
        // number a naive renderer would print is the latter.
        <span className={clsx('inv-na', gapIsLoud(cell.gap) && 'loud')} title={cell.help}>
          {cell.text}
        </span>
      )}
    </td>
  )
}

export function InventoryPanel({
  servers,
  onOpen,
  active = true
}: {
  servers: Server[]
  onOpen?: (serverId: string) => void
  /** Whether the panel is on screen. FleetMonitor keeps it mounted and hidden,
   *  and the clock behind the ages stops while it is. */
  active?: boolean
}): React.JSX.Element {
  const t = useT()
  const samples = useFleet((s) => s.samples)
  const facts = useFleet((s) => s.facts)
  const reportFacts = useFleet((s) => s.reportFacts)
  const reportFactsError = useFleet((s) => s.reportFactsError)
  const [sort, setSort] = useState<{ column: InventoryColumnId; direction: SortDirection }>({
    column: 'security',
    direction: 'desc'
  })
  // Thirteen columns is not a table anyone reads. The eight that answer "what
  // does this host need" are always on; the five that answer "what is it" are
  // one click away and stay open once opened.
  const [hardware, setHardware] = useState(false)
  const [busy, setBusy] = useState(false)

  // One instant for the whole table rather than a clock read per cell, so the
  // two ages in a row are quoted against the same instant. Two cells
  // disagreeing by a millisecond is invisible; two cells disagreeing about
  // which is older is not. A minute clock rather than a read of the time while
  // rendering, so the ages also move on between sweeps.
  const now = useNow(60_000, active)
  const rows = useMemo(() => {
    return servers.map((s) => {
      const f = facts[s.id]
      return buildRow(
        {
          serverId: s.id,
          serverName: s.name,
          facts: f?.facts ?? null,
          factsAt: f?.at ?? null,
          // An error only explains an ABSENCE. With facts in hand the last good
          // collection is what the row shows, with its own age on it, and the
          // failure is reported above the table rather than by blanking a host
          // we still know things about.
          factsError: f?.facts ? null : (f?.error ?? null),
          metrics: samples[s.id]?.host ?? null
        },
        now
      )
    })
  }, [servers, facts, samples, now])

  const sorted = useMemo(() => sortRows(rows, sort.column, sort.direction), [rows, sort])
  const summary = useMemo(() => summarise(rows), [rows])
  const columns = INVENTORY_COLUMNS.filter((c) => c.primary || hardware)
  const failed = servers
    .map((s) => ({ name: s.name, error: facts[s.id]?.error }))
    .filter((r): r is { name: string; error: string } => !!r.error)

  const onSort = (column: InventoryColumnId): void =>
    setSort((s) =>
      s.column === column
        ? { column, direction: s.direction === 'asc' ? 'desc' : 'asc' }
        : // A new column starts descending for the counts and ages — "most
          // updates first" is what anyone sorting Updates wants — and ascending
          // for the text columns, where A-Z is.
          {
            column,
            direction: INVENTORY_COLUMNS.find((c) => c.id === column)?.numeric ? 'desc' : 'asc'
          }
    )

  const check = async (): Promise<void> => {
    setBusy(true)
    try {
      // Collect, not just sweep: facts sit behind an hourly clock that a plain
      // sweep does not clear, so this used to skip the very probe the table
      // shows. See lib/collectNow.
      await collectNow()
      // And a read of what main already holds, which is the part that fills the
      // table immediately: the sampler has been collecting facts since its
      // first sweep whether or not this panel was ever open.
      if (!bridgeHas(window.opsmaxx?.fleet as Record<string, unknown> | undefined, 'facts')) return
      await Promise.all(
        servers.map(async (s) => {
          const r = await window.opsmaxx?.fleet?.facts(s.id)
          if (!r) return
          if (r.facts && r.at !== undefined) reportFacts(s.id, r.facts, r.at)
          if (r.error) reportFactsError(s.id, r.error, r.errorAt ?? Date.now())
        })
      )
    } finally {
      setBusy(false)
    }
  }

  /**
   * CheckNowButton, not a button calling `check()`.
   *
   * `check()` reads `fleet:facts`, which is a PURE CACHE READ — so this
   * control re-read what was already in memory and re-rendered it unchanged.
   * Facts sit behind an hourly schedule, so even the sweep it hoped for
   * skipped the data this table displays. The new one clears the schedule,
   * sweeps, and says what it collected.
   */
  const checkNow = (primary: boolean): React.JSX.Element => (
    <CheckNowButton
      primary={primary}
      disabled={servers.length === 0}
      collects={t('monitor.inventory.collects')}
      serverIds={servers.map((s) => s.id)}
      onCollected={check}
    />
  )

  return (
    // A 30px solid-accent Check now was previously the loudest pixel on a
    // screen whose entire content is findings, which put "read it again" above
    // "read it". It is a 28px ghost now, and it goes solid only in the one
    // state where refreshing IS the task — see below.
    <PanelShell
      icon={<Boxes size={14} />}
      title={t('modules.inventory.label')}
      about={
        <p>{t('monitor.inventory.about')}</p>
      }
      actions={
        <>
          {summary.withFacts > 0 && (
            <button
              className="btn ghost sm"
              onClick={() => setHardware((h) => !h)}
              title={t('monitor.inventory.hardwareTitle')}
            >
              {hardware ? t('monitor.inventory.hideHardware') : t('monitor.inventory.showHardware')}
            </button>
          )}
          {/* Primary ONLY while the table is empty — at that point Check now
              is the panel's single action and the accent belongs to it. Once
              there are rows, the rows are the point and refresh goes quiet.
              One button, not two: an empty state that grew its own copy of the
              header control put two identically-named buttons on the screen. */}
          {/* Never solid. The empty state below is SweepEmpty now, and it
              carries the one accent control — which is deliberately NOT always
              Check now: with background checking off or the vault locked,
              pressing Check now runs the sweep that is already failing. Making
              this solid too would put two accents on the panel, one of them on
              the button that cannot help. */}
          {checkNow(false)}
        </>
      }
    >
      {summary.withFacts === 0 ? (
        // The paragraph is unchanged. What changed is that it is now framed as
        // an empty state rather than set in the same size and colour as the
        // table it stands in for, and that the button it names — "Press Check
        // now" — is now the one primary control on the panel instead of being
        // styled identically to Show hardware. The second half of its advice
        // ("make sure background checking is on in Settings") gets the button
        // it never had: the primary stays in the header, where it is in the
        // same place on every panel, so it is deliberately NOT repeated here.
        <SweepEmpty
          subject={t('monitor.inventory.emptySubject')}
          busy={busy}
          onCheckNow={() => void check()}
          note={t('monitor.inventory.emptyNote')}
        />
      ) : (
        <>
          <div className="panel-stats">
            <span>
              {t('monitor.inventory.hostsWithFacts', {
                count: summary.hosts,
                withFacts: summary.withFacts
              })}
            </span>
            <span>
              {t('monitor.inventory.pending', { count: summary.pendingTotal })}
              {/* Counted, not skipped. A total drawn from nine hosts out of
                  twelve is a different number from a total drawn from twelve. */}
              {summary.pendingUnknown > 0 && (
                <span className="state-unknown">
                  {' · '}
                  {t('monitor.inventory.pendingUnknown', { count: summary.pendingUnknown })}
                </span>
              )}
            </span>
            <span>
              {t('monitor.inventory.security', { count: summary.securityTotal })}
              {/* The same treatment the pending total already had, and the one
                  whose absence made this line dangerous: a security total with
                  nothing beside it reads as an estate-wide figure. Three hosts
                  that all refused the probe produced "0 security updates" and
                  not one word more, which is the exact sentence a non-root
                  account must never be shown during the week a CVE lands. */}
              {summary.securityUnknown > 0 && (
                <span className="state-unknown">
                  {' · '}
                  {t('monitor.inventory.securityUnknownShort', { count: summary.securityUnknown })}
                </span>
              )}
            </span>
            {/* The counts above are read out of package caches, and a cache
                nobody has refreshed in six weeks answers confidently and
                wrongly. Each such cell is marked in the table; this is the
                estate-level roll-up of how much of the totals rests on one. */}
            {summary.staleMetadata > 0 && (
              <span
                className="state-watch"
                title={t('monitor.inventory.staleTitle')}
              >
                {t('monitor.inventory.stale', { count: summary.staleMetadata })}
              </span>
            )}
            {summary.rebootsOwed > 0 && (
              <span className="state-watch">
                {t('monitor.inventory.reboots', { count: summary.rebootsOwed })}
              </span>
            )}
          </div>

          {/* The line that keeps the security total honest. Without it, "4
              security updates" reads as an estate-wide figure when it may be
              drawn from a third of the estate — and the hosts it excludes are
              excluded permanently, not until the next sweep. */}
          {summary.securityUnanswerable > 0 && (
            <div className="panel-note is-unknown">
              <ShieldQuestion size={12} />{' '}
              {t('monitor.inventory.unanswerable', {
                count: summary.securityUnanswerable,
                total: summary.securityTotal
              })}
              {/* The sentence above is the finding and does not fold. What folds
                  is which distributions and why — true, useful once, and 38px
                  of a table's window every time it is not being read. */}
              <NoteWhy summary={t('monitor.inventory.unanswerableWhy')}>
                {t('monitor.inventory.unanswerableWhyBody')}
              </NoteWhy>
            </div>
          )}

          {/* The other half of the same honesty, and a DIFFERENT sentence.
              `unsupported` above is a property of the distribution and no
              amount of waiting or privilege changes it. Everything counted
              here is a gap that can close — a probe refused for want of
              privilege, a host whose facts have not been collected yet, a
              probe that ran and failed. Folding the two into one number would
              tell an operator that a fixable permission problem is a permanent
              fact about their estate, and the reverse. */}
          {summary.securityUnknown > 0 && (
            <div className="panel-note is-unknown">
              <ShieldQuestion size={12} />{' '}
              {t('monitor.inventory.securityUnknown', {
                count: summary.securityUnknown,
                total: summary.securityTotal
              })}
              <NoteWhy summary={t('monitor.inventory.gapsCanClose')}>
                {t('monitor.inventory.gapsCanCloseBody')}
              </NoteWhy>
            </div>
          )}

          {failed.map((f) => (
            <div key={f.name} className="panel-note is-alarm">
              {t('monitor.inventory.probeFailed', { name: f.name, error: f.error })}
            </div>
          ))}

          <div className="inv-scroll">
            <table className="table inv-table">
              <thead>
                <tr>
                  {columns.map((c) => (
                    <SortHeader key={c.id} column={c} sort={sort} onSort={onSort} />
                  ))}
                </tr>
              </thead>
              <tbody>
                {sorted.map((r) => (
                  // Both ages on the row itself, in one sentence. "Collected 5
                  // minutes ago, from package metadata 40 days old" is the
                  // honest reading of this row and it does not fit in a cell.
                  <tr key={r.serverId} title={r.ages}>
                    {columns.map((c) =>
                      c.id === 'host' ? (
                        <td key={c.id} data-host={r.serverName} data-col="host">
                          {onOpen ? (
                            <button
                              className="inv-host"
                              onClick={() => onOpen(r.serverId)}
                              title={t('monitor.common.openServer', { name: r.serverName })}
                            >
                              {r.serverName}
                            </button>
                          ) : (
                            <span>{r.serverName}</span>
                          )}
                          {/* Was 10px mono. A hostname is the single string on
                              this table most likely to be retyped into another
                              window, and it was the smallest text on the
                              screen. `.mono` now floors every machine-readable
                              value at 12px. */}
                          {r.hostname && r.hostname !== r.serverName && (
                            <div className="faint mono">{r.hostname}</div>
                          )}
                        </td>
                      ) : (
                        <Cell key={c.id} row={r} column={c} />
                      )
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </PanelShell>
  )
}
