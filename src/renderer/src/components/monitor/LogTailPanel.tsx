import { useEffect, useMemo, useRef, useState } from 'react'
import { Play, Square, ScrollText, Pause, Filter, ShieldAlert, ChevronDown } from 'lucide-react'
import { bridgeOn } from '../../lib/bridge'
import { sshHopsFor } from '../../lib/ssh'
import { clsx } from '../../lib/format'
import {
  LOG_ISSUE_HELP,
  LOG_PRIORITIES,
  LOG_RING,
  filterLogLines,
  validateLogSource,
  type LogLine,
  type LogPriority,
  type LogSource,
  type LogTailState,
  type UnitChoice
} from '../../../../shared/logtail'
import type { Server } from '../../types'
import { PanelShell } from './PanelShell'
import { withVaultUnlock } from '../../lib/withVaultUnlock'
import { Switch } from '../common/Switch'
import { useT } from '../../lib/i18n'
import { Trans } from '../../lib/Trans'

// "A unit failed" is the question the monitor now answers. This is "why".
//
// Several hosts at once on purpose: the useful comparison when a unit fails on
// one box is what the same unit is saying on the box where it is fine.
//
// The panel's job beyond drawing lines is to never let an empty pane speak for
// itself. journald answers a read this account may not perform with silence
// rather than an error, `tail -F` on a path that does not exist waits forever,
// and a host with no systemd produces one line of shell output styled as a log
// entry. All three look like "this service is quiet", so all three are named
// here — and when root was used to get an answer, that is said for the tail's
// whole life rather than once, at the top, where it scrolls away in a second.

// Host identity, from tokens that exist for nothing else.
//
// This used to be `['var(--accent)', '#d98d4b', …]`: the first host wore the
// app's accent and the second wore amber, so an ordinary line from the second
// host read as a warning in a stream whose whole job is to show you which lines
// are warnings. The hardcoded five also failed AA in the light theme at 2.0:1
// to 2.6:1 — hostnames are exactly the strings a person cross-references
// against another window.
//
// The hostname is the real carrier. Colour is the shortcut for somebody
// scanning, and it has to survive being taken away.
const HOST_COLOURS = [
  'var(--host-blue)',
  'var(--host-rust)',
  'var(--host-jade)',
  'var(--host-violet)',
  'var(--host-pink)',
  'var(--host-olive)'
]

/**
 * Pause and resume, which main gained and the preload bridge has not yet been
 * given. Declared here so the call sites are typed and so the exact shape the
 * wiring has to produce is written down in one place rather than inferred from
 * a cast at each call.
 *
 * Both are guarded at the call site: an unwired bridge must say so, not quietly
 * do nothing while the button changes state.
 */
interface PauseBridge {
  pause?: (tailId: string) => Promise<boolean>
  resume?: (tailId: string) => Promise<boolean>
}

/**
 * A jump from somewhere else in the monitor — the failed-unit list is the one
 * that matters — into a tail of that unit on that host.
 *
 * `nonce` rather than a value comparison: jumping to the same unit on the same
 * host twice in a row is a thing someone does, and a prop that only changes
 * when the target changes cannot express it.
 */
export interface LogTailJump {
  kind: LogSource['kind']
  target: string
  serverId: string
  nonce: number
  /** journald filters carried through the jump. Unit jumps only. */
  priority?: LogPriority
  since?: string
}

export function LogTailPanel({ servers, jump }: { servers: Server[]; jump?: LogTailJump }): React.JSX.Element {
  const t = useT()
  const [kind, setKind] = useState<LogSource['kind']>('unit')
  const [target, setTarget] = useState('')
  const [priority, setPriority] = useState<LogPriority | ''>('')
  const [since, setSince] = useState('')
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [lines, setLines] = useState<LogLine[]>([])
  const [states, setStates] = useState<Record<string, LogTailState>>({})
  const [running, setRunning] = useState(false)
  const [paused, setPaused] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [follow, setFollow] = useState(true)
  const tailId = useRef('')
  // The hosts this tail was started on. A tail is over when all of them have
  // ended, and "all of them" cannot be read off the state map alone: the first
  // host to fail would otherwise look like every host having finished.
  const startedOn = useRef<string[]>([])
  const scroller = useRef<HTMLDivElement | null>(null)

  // NOT filtered by `status`. It is written on the edge of a connect and never
  // re-asserted, so it reads `offline` for any host this session has not
  // opened — and what runs here goes over SSH, which dials on demand. Removing
  // a row for a stale field took away the one action that would refresh it.
  // See lib/hostChoices.ts.
  const eligible = servers
  const cfgFor = (s: Server): unknown => ({
    sessionId: `logtail-units-${s.id}`,
    cols: 80,
    rows: 24,
    serverId: s.id,
    host: s.host,
    port: s.port,
    username: s.username,
    auth: s.auth === 'password' || s.auth === 'agent' ? s.auth : 'key',
    hops: sshHopsFor(s)
  })

  // Units on the first selected host, for the picker. One host, not all of
  // them: the list is nearly identical across an estate and asking every server
  // on every selection change is a lot of exec channels for an autocomplete.
  const [units, setUnits] = useState<UnitChoice[]>([])
  const unitHost = eligible.find((s) => selected.has(s.id))
  // Emptied in the render that leaves units or loses the host, not by the
  // effect after it: the picker never paints the old host's list for a frame.
  // The same holds for containers and files below.
  if ((kind !== 'unit' || !unitHost) && units.length > 0) setUnits([])
  useEffect(() => {
    if (kind !== 'unit' || !unitHost) return
    let live = true
    void (window.opsmaxx?.logtail as { units?: (cfg: unknown) => Promise<{ ok: boolean; units: UnitChoice[] }> })
      ?.units?.(cfgFor(unitHost))
      .then((r) => {
        // A failure here is silent on purpose: the field still works typed, and
        // an error about an autocomplete would sit next to the real diagnosis
        // this panel exists to show.
        if (live && r?.ok) setUnits(r.units)
      })
      .catch(() => {})
    return () => {
      live = false
    }
    // Keyed on the host's ID, not the object. `eligible` is rebuilt whenever
    // any server's status flips, so depending on `unitHost` itself would
    // refetch the unit list on every connect and disconnect in the workspace.
    // The directive has to sit immediately above the code — with the reasoning
    // above it, "next line" was another comment and it suppressed nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, unitHost?.id])

  // Containers on the selected host, for the same reason units are a picker —
  // and here it is worse than a convenience. The Docker panel groups by compose
  // project and shows the SERVICE name (`redis`), while the container is
  // actually `new_system-redis-1`. Someone reading one panel and typing into
  // the other gets "No such container", which is a correct answer to a question
  // they did not mean to ask.
  const [containers, setContainers] = useState<string[]>([])
  if ((kind !== 'container' || !unitHost) && containers.length > 0) setContainers([])
  useEffect(() => {
    if (kind !== 'container' || !unitHost) return
    let live = true
    void (
      window.opsmaxx?.docker as
        | { list?: (cfg: unknown) => Promise<{ ok: boolean; containers?: { name: string }[] }> }
        | undefined
    )
      ?.list?.(cfgFor(unitHost))
      .then((r) => {
        if (live && r?.ok && r.containers) setContainers(r.containers.map((c) => c.name))
      })
      .catch(() => {})
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, unitHost?.id])

  const colourOf = useMemo(() => {
    const m = new Map<string, string>()
    eligible.forEach((s, i) => m.set(s.id, HOST_COLOURS[i % HOST_COLOURS.length]))
    return m
  }, [eligible])

  useEffect(() => {
    const offLine = bridgeOn('logtail.onLine', window.opsmaxx?.logtail?.onLine, (l: LogLine) => {
      if (l.tailId !== tailId.current) return
      // A ring, not an ever-growing array: a chatty host will otherwise put a
      // million nodes in the DOM and the pane stops scrolling.
      setLines((prev) => (prev.length >= LOG_RING ? [...prev.slice(prev.length - LOG_RING + 1), l] : [...prev, l]))
    })
    const offState = bridgeOn('logtail.onState', window.opsmaxx?.logtail?.onState, (s: LogTailState) => {
      if (s.tailId !== tailId.current) return
      setStates((prev) => ({ ...prev, [s.serverId]: s }))
    })
    return () => {
      offLine?.()
      offState?.()
    }
  }, [])

  // Stop the remote command when this pane goes away. Without it a following
  // journalctl keeps running on every selected host with nobody reading it.
  useEffect(() => {
    return () => {
      if (tailId.current) void window.opsmaxx?.logtail?.stop(tailId.current)
    }
  }, [])

  useEffect(() => {
    if (!follow || !scroller.current) return
    scroller.current.scrollTop = scroller.current.scrollHeight
  }, [lines, follow])

  // A tail can end without anyone pressing Stop: `tail -F` on a path that never
  // appears exits, journalctl dies with the connection. Without this the panel
  // still shows Stop, the inputs stay disabled, and the only way to tail
  // anything again is to press Stop on something that already stopped.
  useEffect(() => {
    if (!running || startedOn.current.length === 0) return
    const over = startedOn.current.every((id) => {
      const s = states[id]
      return s !== undefined && (s.state === 'ended' || s.state === 'failed')
    })
    if (over) {
      setRunning(false)
      setPaused(false)
    }
  }, [states, running])

  const begin = async (source: LogSource, targetIds: string[]): Promise<void> => {
    const v = validateLogSource(source)
    if (!v.ok) {
      setError(v.error)
      return
    }
    const targets = eligible.filter((s) => targetIds.includes(s.id))
    if (targets.length === 0) {
      setError(t('monitor.logTail.pickServer'))
      return
    }
    setError(null)
    setLines([])
    setStates({})
    setPaused(false)
    const id = crypto.randomUUID()
    tailId.current = id
    startedOn.current = targets.map((s) => s.id)
    setRunning(true)
    try {
      const res = await withVaultUnlock(
        t('monitor.logTail.unlockReason'),
        async () =>
          window.opsmaxx?.logtail?.start(
            id,
            source,
            targets.map((s) => ({
              serverId: s.id,
              serverName: s.name,
              cfg: {
                sessionId: `logtail-${s.id}`,
                cols: 80,
                rows: 24,
                serverId: s.id,
                host: s.host,
                port: s.port,
                username: s.username,
                auth: s.auth === 'password' || s.auth === 'agent' ? s.auth : 'key',
                hops: sshHopsFor(s)
              }
            }))
          )
      )
      // `undefined` means the bridge is not there at all, which is a tail that
      // will never produce a line. Treating only `{ok:false}` as failure left
      // the panel showing Stop over a stream that was never going to start.
      if (!res || !res.ok) {
        setError(res?.error ?? t('monitor.logTail.startFailed'))
        setRunning(false)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setRunning(false)
    }
  }

  const sourceFrom = (over: Partial<LogSource> = {}): LogSource => ({
    kind,
    target,
    // journalctl's flags, and only journalctl's: `tail` has no notion of either,
    // and sending them anyway would build a command that cannot run.
    ...(kind === 'unit' && priority !== '' ? { priority } : {}),
    ...(kind === 'unit' && since.trim() !== '' ? { since: since.trim() } : {}),
    ...over
  })

  const start = (): Promise<void> => begin(sourceFrom(), [...selected])

  /**
   * Re-read the same source as root.
   *
   * Only offered when the preflight said root would change the answer AND that
   * `sudo -n` works here, so pressing it cannot produce a password prompt on a
   * host that would ask for one.
   */
  const retryAsRoot = (): Promise<void> => begin(sourceFrom({ sudo: 'always' }), startedOn.current)

  const bridge = window.opsmaxx?.logtail as (PauseBridge & { stop?: (id: string) => Promise<boolean> }) | undefined

  const togglePause = async (): Promise<void> => {
    const call = paused ? bridge?.resume : bridge?.pause
    if (typeof call !== 'function') {
      setError(t('monitor.logTail.noPauseBridge'))
      return
    }
    try {
      await call(tailId.current)
      setPaused((v) => !v)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const stop = async (): Promise<void> => {
    try {
      await window.opsmaxx?.logtail?.stop(tailId.current)
    } finally {
      // Stop must always leave the panel usable, even if the call itself threw:
      // a Stop button that stays a Stop button is a pane you cannot get out of.
      setRunning(false)
      setPaused(false)
    }
  }

  const toggle = (id: string): void =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  // A jump from the failed-unit list: adopt its unit and host, then tail. The
  // point of the jump is that it lands on lines, not on a filled-in form.
  //
  // Two halves. The form adopts the jump during render, so it is filled in the
  // frame the jump arrives; starting the tail is a call to main, so it stays in
  // the effect, deduplicated by nonce exactly as before.
  const [adoptedJump, setAdoptedJump] = useState(0)
  if (jump && jump.nonce !== adoptedJump) {
    setAdoptedJump(jump.nonce)
    setKind(jump.kind)
    setTarget(jump.target)
    setSelected(new Set([jump.serverId]))
    // A jump may carry journald filters — an alert lands on the window that
    // explains it rather than on the unit's whole history. Absent means absent:
    // the form is left as the operator had it rather than cleared.
    if (jump.priority !== undefined) setPriority(jump.priority)
    if (jump.since !== undefined) setSince(jump.since)
  }
  const lastJump = useRef(0)
  useEffect(() => {
    if (!jump || jump.nonce === lastJump.current) return
    lastJump.current = jump.nonce
    void begin(
      {
        kind: jump.kind,
        target: jump.target,
        ...(jump.priority !== undefined ? { priority: jump.priority } : {}),
        ...(jump.since !== undefined ? { since: jump.since } : {})
      },
      [jump.serverId]
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump])

  // Log files on the selected host, for the File picker. Same reasoning as the
  // other two: a path typed from memory is how you tail something that is not
  // there and wait for a file that will never appear.
  const [files, setFiles] = useState<string[]>([])
  if ((kind !== 'file' || !unitHost) && files.length > 0) setFiles([])
  useEffect(() => {
    if (kind !== 'file' || !unitHost) return
    let live = true
    void (
      window.opsmaxx?.logtail as
        | { logfiles?: (cfg: unknown) => Promise<{ ok: boolean; files: string[] }> }
        | undefined
    )
      ?.logfiles?.(cfgFor(unitHost))
      .then((r) => {
        if (live && r?.ok) setFiles(r.files)
      })
      .catch(() => {})
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, unitHost?.id])

  const [picking, setPicking] = useState(false)
  const options = kind === 'unit' ? units.map((u) => u.name) : kind === 'container' ? containers : files
  const typedQ = target.trim().toLowerCase()
  // `pickShown`, not `shown`: the panel already has a `shown` for the filtered
  // log LINES, and two different lists under one name in one component is how
  // the wrong one gets rendered.
  const pickShown = (typedQ === '' ? options : options.filter((o) => o.toLowerCase().includes(typedQ))).slice(0, 200)

  const failed = Object.values(states).filter((s) => s.state === 'failed')
  // Anything the preflight found worth saying, plus every host that got in as
  // root. Both are drawn for as long as the tail lives, above the stream rather
  // than inside it, because a notice that scrolls is a notice that is gone.
  const notes = Object.values(states).filter((s) => s.diagnosis && (s.diagnosis.issue !== 'ok' || s.diagnosis.usedSudo))
  const shown = useMemo(() => filterLogLines(lines, filter), [lines, filter])

  return (
    <PanelShell
      icon={<ScrollText size={14} />}
      title={t('monitor.logTail.title')}
      about={
        <p>{t('monitor.logTail.about')}</p>
      }
      actions={
        // One flex row of its own inside the action cluster, so the segmented
        // Unit/File/Container control and the target field stay on the line
        // together instead of wrapping between themselves.
        <div className="lt-controls">
        <div className="segment">
          <button className={clsx('seg-btn', kind === 'unit' && 'active')} disabled={running} onClick={() => setKind('unit')}>
            {t('monitor.logTail.kindUnit')}
          </button>
          <button className={clsx('seg-btn', kind === 'file' && 'active')} disabled={running} onClick={() => setKind('file')}>
            {t('monitor.logTail.kindFile')}
          </button>
          <button
            className={clsx('seg-btn', kind === 'container' && 'active')}
            disabled={running}
            onClick={() => setKind('container')}
          >
            {t('monitor.logTail.kindContainer')}
          </button>
        </div>
        {/* A picker for units, a free field for paths.
            A unit name typed from memory is how you get "systemd does not know
            this unit" — the panel explains that well, but not making the
            mistake beats explaining it. A datalist rather than a select so the
            field is still typable: a host with three hundred services is faster
            to filter than to scroll, and a unit that is masked or not yet
            loaded can still be entered by hand.
            Paths stay a plain field — there is no bounded list to offer. */}
        <input
          className="input grow mono"
          placeholder={
            kind === 'container'
              ? containers.length
                ? t('monitor.logTail.onThisServer', { example: containers[0], count: containers.length })
                : 'new_system-redis-1'
              : kind === 'unit'
              ? units.length
                ? t('monitor.logTail.onThisServer', { example: 'nginx.service', count: units.length })
                : 'nginx.service'
              : '/var/log/syslog'
          }
          value={target}
          onChange={(e) => {
            setTarget(e.target.value)
            setError(null)
          }}
          disabled={running}
        />
        {/* An explicit affordance, not a datalist.
            A datalist needs the field focused and its arrow is a few pixels
            wide — an operator typed a container name by hand while the list sat
            unopened, which is the whole reason it existed. The list filters
            against whatever is typed, so it narrows rather than replacing the
            keyboard. */}
        <button
          className="btn ghost sm"
          title={
            options.length
              ? t('monitor.logTail.pickFrom', { count: options.length })
              : t('monitor.logTail.selectServer')
          }
          disabled={running || options.length === 0}
          onClick={() => setPicking((v) => !v)}
        >
          <ChevronDown size={13} />
        </button>
        {running && (
          <button className="btn" onClick={() => void togglePause()} title={t('monitor.logTail.pauseTitle')}>
            {paused ? <Play size={13} /> : <Pause size={13} />} {paused ? t('monitor.logTail.resume') : t('monitor.logTail.pause')}
          </button>
        )}
        {running ? (
          <button className="btn danger" onClick={() => void stop()}>
            <Square size={13} /> {t('monitor.common.stop')}
          </button>
        ) : (
          <button className="btn primary" disabled={target.trim() === ''} onClick={() => void start()}>
            <Play size={13} /> {t('monitor.logTail.tail')}
          </button>
        )}
        </div>
      }
    >
      {/* -p and --since are the two flags people reach for during an incident,
          and they are journalctl's alone. */}
      {kind === 'unit' && (
        <div className="row" style={{ gap: 8, alignItems: 'center', marginTop: 8 }}>
          <select
            className="select"
            value={priority}
            disabled={running}
            onChange={(e) => setPriority(e.target.value as LogPriority | '')}
            title={t('monitor.logTail.priorityTitle')}
          >
            <option value="">{t('monitor.logTail.anyPriority')}</option>
            {LOG_PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {t('monitor.logTail.andWorse', { priority: p })}
              </option>
            ))}
          </select>
          <input
            className="input grow"
            // The examples are journalctl --since syntax, which is English whatever the UI is.
            placeholder={t('monitor.logTail.sincePlaceholder', {
              examples: '2 hours ago, yesterday, 2024-01-01 09:30'
            })}
            value={since}
            disabled={running}
            onChange={(e) => {
              setSince(e.target.value)
              setError(null)
            }}
          />
        </div>
      )}

      {picking && !running && (
        <div className="lt-picker">
          {pickShown.length === 0 ? (
            <div className="faint" style={{ padding: '6px 10px' }}>
              {t('monitor.logTail.nothingMatches')}
            </div>
          ) : (
            pickShown.map((o) => (
              <button
                key={o}
                className="lt-pick mono"
                onClick={() => {
                  setTarget(o)
                  setPicking(false)
                  setError(null)
                }}
              >
                {o}
              </button>
            ))
          )}
          {options.length > pickShown.length && (
            <div className="faint" style={{ padding: '4px 10px' }}>
              {t('monitor.logTail.narrow', { shown: pickShown.length, total: options.length })}
            </div>
          )}
        </div>
      )}

      <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
        {eligible.map((s) => (
          <button
            key={s.id}
            className={clsx('chip', selected.has(s.id) && 'on')}
            onClick={() => toggle(s.id)}
            disabled={running}
            style={selected.has(s.id) ? { background: colourOf.get(s.id), borderColor: colourOf.get(s.id) } : undefined}
          >
            {s.name}
          </button>
        ))}
      </div>

      {error && <div className="panel-note is-alarm">{error}</div>}
      {/* A host that refused is named rather than silently missing from the
          stream — otherwise its absence reads as "that host is quiet". */}
      {failed.map((f) => (
        <div key={f.serverId} className="panel-note is-alarm">
          {f.serverName}: {f.error ?? t('monitor.logTail.couldNotTail')}
        </div>
      ))}

      {notes.map((s) => {
        const d = s.diagnosis!
        return (
          <div key={s.serverId} className="row wrap" style={{ gap: 6, alignItems: 'center', marginTop: 6 }}>
            <span className="chip" style={{ color: colourOf.get(s.serverId) }}>
              {s.serverName}
            </span>
            {/* Root, said for as long as the tail runs. The operator has to be
                able to see at any moment that these lines came from a
                privileged read, not only in the second after they started it. */}
            {d.usedSudo && (
              <span className="chip warn" title={t('monitor.logTail.sudoTitle')}>
                <ShieldAlert size={11} /> {t('monitor.logTail.readingAsRoot')}
              </span>
            )}
            {/* `waiting` separates "nothing yet, and that may be fine" — a file
                tail -F will pick up, a unit that genuinely has not spoken —
                from "this is wrong", so an empty pane with a good reason is
                not dressed as a failure. */}
            {d.issue !== 'ok' && (
              // `waiting` is genuinely "nothing yet, which may be fine" —
              // an unknown, not a fault. It used to be the same undefined
              // `.s-desc` as the fault case, so neither was coloured at all.
              <span className={clsx('panel-note', d.waiting ? 'is-unknown' : 'is-alarm')}>
                {LOG_ISSUE_HELP[d.issue]}
              </span>
            )}
            {/* Only when it would help and cannot prompt. */}
            {!d.usedSudo && d.sudoAvailable && (d.issue === 'journal-unreadable' || d.issue === 'file-denied') && (
              <button className="btn" onClick={() => void retryAsRoot()}>
                {t('monitor.logTail.retryAsRoot')}
              </button>
            )}
          </div>
        )
      })}

      {lines.length > 0 && (
        <>
          <div className="row" style={{ gap: 6, alignItems: 'center', marginTop: 10 }}>
            <Filter size={13} className="faint" />
            <input
              className="input grow mono"
              placeholder={t('monitor.logTail.filterPlaceholder')}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          <div className="row muted" style={{ justifyContent: 'space-between', marginTop: 8 }}>
            <span>
              {filter.trim() === '' ? (
                lines.length >= LOG_RING ? (
                  t('monitor.logTail.linesCapped', { count: lines.length, ring: LOG_RING })
                ) : (
                  t('monitor.logTail.lines', { count: lines.length })
                )
              ) : (
                // The denominator matters: "12 lines" under a filter reads as a
                // quiet host unless it says what it is 12 of.
                t('monitor.logTail.linesMatch', { shown: shown.length, total: lines.length })
              )}
              {paused && ` — ${t('monitor.logTail.paused')}`}
            </span>
            <label className="row" style={{ gap: 6 }}>
              <Switch checked={follow} onChange={setFollow} style={{ transform: 'scale(0.8)' }} />
              {t('monitor.logTail.follow')}
            </label>
          </div>
          <div className="bc-out log-stream" ref={scroller} style={{ maxHeight: 360, marginLeft: 0 }}>
            {shown.map((l) => (
              <div key={`${l.serverId}:${l.seq}`} className={clsx('log-line', l.isError && 'danger')}>
                <span className="log-host" style={{ color: colourOf.get(l.serverId) }}>
                  {l.serverName}
                </span>
                <span>{l.text}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {/* Not running, nothing streamed, nothing wrong — the state the panel
          opens in. It used to render the composer and then stop. */}
      {!running && lines.length === 0 && error === null && failed.length === 0 && (
        <div className="panel-empty">
          <p className="panel-empty-title">{t('monitor.logTail.emptyTitle')}</p>
          <p className="panel-empty-body">
            {selected.size === 0
              ? t('monitor.logTail.emptyPick')
              : kind === 'unit'
                ? t('monitor.logTail.emptyNameUnit')
                : kind === 'file'
                  ? t('monitor.logTail.emptyNameFile')
                  : t('monitor.logTail.emptyNameContainer')}{' '}
            <Trans i18nKey="monitor.logTail.emptyStream" components={{ mono: <span className="mono" /> }} />
          </p>
        </div>
      )}
    </PanelShell>
  )
}
