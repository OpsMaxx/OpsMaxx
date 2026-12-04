import type { HostFacts } from './hostFacts'
import type { HostMetrics, SshConnectConfig } from './ssh'

// Background fleet sampling.
//
// Until this existed, metrics were sampled only by mounted UI: leaving the
// monitor tab unmounted every card and stopped the polling, so the estate's
// state was known only while somebody was looking at it. That made alerting
// impossible rather than merely unbuilt — there was no moment at which a
// failure could be noticed while the person was doing something else.

// One server the sampler should keep an eye on. The config is resolved by the
// renderer the same way it is for a terminal session, so the sampler never
// builds a connection description of its own.
export interface FleetTarget {
  serverId: string
  serverName: string
  // `serverId` rides along inside the config too, because that is how
  // credentialResolver finds the vault entry for a host — the same shape
  // `metrics:sample` already accepts.
  cfg: SshConnectConfig & { serverId?: string }
}

export interface FleetSamplerConfig {
  enabled: boolean
  // Milliseconds between the end of one sweep and the start of the next.
  // Deliberately an interval between sweeps rather than a rate: a slow estate
  // must not queue sweeps faster than they finish, for the same reason the
  // per-server poll chains rather than using setInterval.
  intervalMs: number
  targets: FleetTarget[]
  /**
   * How often to re-collect HOST FACTS, which is a different cadence from
   * metrics and not a second timer — see FleetSampler.sweep().
   *
   * Hourly by default. A distribution, a CPU model and a package manager do not
   * change between two-minute sweeps, and the update counts move when a cron
   * job refreshes a package cache rather than continuously. Optional so a
   * config written before facts existed keeps working and simply gets the
   * default.
   */
  factsIntervalMs?: number
}

/**
 * What a "Check now" actually did.
 *
 * Reported rather than inferred, because a button that collected nothing and
 * one that collected everything must not look alike — which is the bug this
 * type was added for. `reason` is present only when nothing was swept.
 */
/**
 * How far a sweep has got, while it is still going.
 *
 * A sweep is SEQUENTIAL — fifteen servers behind two bastions are asked one at
 * a time, on purpose — and a host that has gone away costs a 45-second timeout
 * before the next one is even tried. So "Check now" can legitimately run for
 * minutes, and a spinner that says only "working" is indistinguishable from a
 * button that did nothing, which is the bug it was meant to fix.
 *
 * `done` counts servers finished, answered or not: this measures the sweep's
 * progress through the estate, not its success. What answered is reported
 * separately, at the end, by FleetCollectResult.
 */
export interface FleetSweepProgress {
  /** Servers finished so far. */
  done: number
  /** Servers in this sweep. Zero while waiting for an earlier sweep to end. */
  total: number
  /**
   * The one being asked right now, so the line can name it. Null while
   * waiting for an in-flight sweep, and at the end.
   */
  serverId: string | null
  /**
   * `waiting` — a sweep started before this request is still running, and it
   * has to finish first. Its own phase because it is the part that looks most
   * like nothing happening: it can last a whole sweep before this one begins.
   */
  phase: 'waiting' | 'sweeping' | 'done'
}

export interface FleetCollectResult {
  swept: boolean
  reason?: 'disabled' | 'no-targets'
  /** How many servers were asked. */
  servers: number
  /**
   * How many actually answered.
   *
   * Separate from `servers` because they differ exactly when it matters: an
   * estate where every host refused would otherwise report a successful
   * collection from all of them, which looks like success and is the same
   * lie as a button that does nothing.
   */
  answered?: number
}

export type FleetSampleReason =
  // A scheduled sweep produced this.
  | 'scheduled'
  // The renderer asked for an immediate sweep, e.g. on opening the monitor.
  | 'requested'

export interface FleetSampleEvent {
  serverId: string
  reason: FleetSampleReason
  at: number
  // Exactly one of these is set. An error is kept rather than dropped so the
  // UI can distinguish "this host is unhealthy" from "we could not ask it",
  // which is the same null-is-not-empty distinction HostMetrics makes about
  // its own probes.
  host?: HostMetrics
  error?: string
  /** Not checked: the host sits behind a VPN that is down and only a person may
   *  start. Shown, but it is not "unreachable" — nobody tried to reach it. */
  skipped?: string
  /**
   * Present only on the sweeps where the slow host-facts probe was also due,
   * which is roughly one sweep in thirty. Its absence means "not collected on
   * this sweep", never "this host has no facts" — a listener must keep the last
   * set it saw rather than clearing on every metrics-only event.
   */
  facts?: HostFacts
  /** Set when the facts probe ran and failed, independently of `error`: a host
   *  can answer a metrics sample perfectly and still refuse the facts probe. */
  factsError?: string
}

// Why the sampler is not currently running, for a UI that has to explain
// itself rather than silently showing stale numbers.
export type FleetSamplerIdleReason =
  | 'disabled'
  | 'no-targets'
  // EVERY target's credential is in a vault that is shut, so sampling would
  // fail on all of them. Degrading to "not sampling" is deliberate: retrying
  // into a locked vault produces an error loop and an audit entry per attempt.
  //
  // "Every", not "the vault is locked", and the distinction is the point: a
  // partially blocked sweep still runs and reports `vaultBlockedCount` instead.
  | 'vault-locked'

export interface FleetSamplerStatus {
  running: boolean
  idleReason?: FleetSamplerIdleReason
  targetCount: number
  /**
   * Targets skipped because their credential is in a vault that is shut.
   * 0 when the vault is open, absent, or referenced by none of them.
   *
   * A count and not a list of ids: what the status bar needs to know is "some,
   * not all", and a list of server ids on a status object is a list that ends
   * up rendered somewhere it was not designed for.
   */
  vaultBlockedCount: number
  // When the last sweep finished, or undefined if none has.
  lastSweepAt?: number
  // How long the last sweep took end to end, which is what tells a user
  // whether their interval is realistic for their estate.
  lastSweepMs?: number
}

// Slower than a focused view by design. The monitor polls a visible server
// every 2s because someone is watching a graph; a background sweep across a
// whole estate is answering "has anything broken", and doing that every couple
// of seconds is fifteen SSH exec channels a minute for a question whose answer
// changes on the order of minutes.
export const FLEET_INTERVAL_DEFAULT_MS = 120_000
export const FLEET_INTERVAL_MIN_MS = 30_000
export const FLEET_INTERVAL_MAX_MS = 3_600_000

/**
 * The history event kind meaning "sampling started again after being stopped".
 *
 * Estate-wide, so it is written with a null host, beside `service-down` and
 * `service-recovered` which are null-host for the same reason.
 *
 * IT IS RECORDED ON THE WAY BACK UP, NOT ON THE WAY DOWN, and that is the
 * whole reason it works. A "sampling stopped" event would have to be written
 * before quit, and the two ways this actually stops -- the app being killed,
 * and the machine losing power -- write nothing at all. Every gap has a far
 * end, so marking the far end catches all of them.
 *
 * What it buys is a distinction the panel could not previously draw: a hole in
 * a line because a server went quiet, and a hole because OpsMaxx was not
 * running, are different facts and only one of them is about the server. Two
 * rows per launch and per wake, in a table that already holds alerts for four
 * hundred days -- which is why an event is the right carrier and a series
 * would not have been.
 */
export const SAMPLING_RESUMED = 'sampling-resumed'
