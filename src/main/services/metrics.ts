import type { Client } from 'ssh2'
import { acquire, release, type PooledConnection } from './ssh'
import { parseMounts } from '../../shared/mounts'
import type { HostMetrics, MetricsResult, PortListener, ServiceUnit, SshConnectConfig } from '../../shared/ssh'
import { VPN_NEEDS_PERSON } from '../../shared/ssh'

interface Conn {
  conn: PooledConnection
  client: Client
  /** The record revision this client was opened against. See Server.rev. */
  rev?: number
}

// One metrics connection per server id, opened lazily and reused for polling.
const conns = new Map<string, Conn>()

async function ensure(key: string, cfg: SshConnectConfig, allowPrompt = true): Promise<Client> {
  const existing = conns.get(key)
  // Same as the SFTP cache: the key is the server id, so it outlives an edit
  // that makes this client wrong, and the cfg the caller passed was thrown
  // away on every hit. Without the revision check the monitor kept reporting
  // the CPU, disks and failed units of the machine the record used to name.
  if (existing && existing.rev === cfg.rev) return existing.client
  if (existing) metricsDisconnect(key)
  const conn = await acquire(cfg, undefined, allowPrompt)
  const client = conn.client
  client.on('close', () => conns.delete(key))
  conns.set(key, { conn, client, rev: cfg.rev })
  return client
}

function exec(client: Client, cmd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    client.exec(cmd, (err, stream) => {
      if (err) return reject(err)
      let out = ''
      stream.on('data', (d: Buffer) => (out += d.toString('utf8')))
      stream.stderr.on('data', () => {})
      stream.on('close', () => resolve(out))
    })
  })
}

// Single round-trip snippet. Sections are delimited by markers so parsing is
// resilient across distros.
//
// CPU is a delta of /proc/stat between two points in time. Taking both points
// inside one command means holding an exec channel open for the whole sleep,
// and that channel rides the same connection the interactive shell types over
// — so every poll stalled typing for as long as it slept. The delta is taken
// against the previous poll instead, which is both free and a more
// representative average. Only the first sample, which has no previous
// snapshot, pays for an in-command sleep.
const script = (withSleep: boolean): string => [
  // `^cpu` without the trailing space, so the aggregate line AND every per-core
  // line come back. Same file, same read, one character cheaper than filtering
  // — and it is what makes "overall 14%, core 0 at 88%" answerable instead of
  // arguable.
  'echo __CPU__',
  "grep '^cpu' /proc/stat",
  ...(withSleep ? ['sleep 0.3', "grep '^cpu' /proc/stat"] : []),
  // Buffers, Cached and SReclaimable beside the two that decide the
  // percentage. They are free — the same grep of the same file — and they are
  // what settles "your number is 300 MB higher than htop": htop's bar excludes
  // reclaimable cache, `free` does not, and a reader who can see both columns
  // does not have to guess which question the headline answered.
  'echo __MEM__',
  "grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SReclaimable):' /proc/meminfo",
  'echo __DISK__',
  'df -kP / | tail -1',
  // Inodes, separately from blocks. A filesystem that is 40% full and out of
  // inodes is unwritable and `df -k` says nothing at all. Guarded: `df -i` is
  // missing from some busybox userlands, and an absent section parses to null
  // rather than to a comfortable zero.
  'echo __INODE__',
  'df -iP / 2>/dev/null | tail -1',
  // Item 47. EVERY filesystem, beside the two reads above rather than instead
  // of them: `diskPct` is the root filesystem and has meant that in every
  // stored sample since the store was written, so it keeps meaning it.
  //
  // `-T` for the type column, because that is the only reliable way to drop
  // the pseudo-filesystems -- `-l` means "local", and tmpfs and overlay are
  // local. Guarded like `df -i`: a userland without `-T` leaves the section
  // empty, which parses to no mounts rather than to a server with no disks.
  'echo __MOUNTS__',
  'df -kPT 2>/dev/null',
  'echo __MOUNTINODES__',
  'df -iPT 2>/dev/null',
  'echo __LOAD__',
  'cat /proc/loadavg 2>/dev/null',
  'echo __NET__',
  'cat /proc/net/dev',
  // Which of those interfaces are real hardware.
  //
  // A packet arriving for a container is counted on the wire, again on the
  // bridge it crosses, and again on the veth into the namespace, so summing
  // every interface reports one packet three times. Measured on a host running
  // k3s and Docker: 69,462 bytes summed across all interfaces for 7,666 bytes
  // that actually crossed eth0 — nine times the truth, on exactly the kind of
  // host this app is for.
  //
  // A physical interface is the one with a backing device in sysfs. veth,
  // bridges, flannel, and both VPN tunnel types have none — and the tunnels
  // are right to be excluded too, since their traffic also leaves through the
  // wire encrypted and would otherwise be counted twice.
  'echo __PHYS__',
  'for i in /sys/class/net/*; do [ -e "$i/device" ] && basename "$i"; done 2>/dev/null',
  'echo __UP__',
  'head -1 /proc/uptime',
  'echo __HOST__',
  'uname -n',
  'echo __KERN__',
  'uname -r',
  'echo __CORES__',
  'nproc',
  // Both of these are absent on plenty of hosts — a container without systemd,
  // a box with neither ss nor netstat — so each is guarded and simply produces
  // an empty section rather than an error that would spoil the whole sample.
  // The marker line records which probe ran, because it changes how the output
  // parses and what the UI can honestly claim.
  'echo __SVC__',
  "command -v systemctl >/dev/null 2>&1 && systemctl list-units --type=service --state=running,failed --no-pager --no-legend --plain 2>/dev/null | head -" + String(MAX_SERVICES),
  'echo __PORTS__',
  // ss is preferred: it is present on anything modern, and netstat is
  // deprecated and absent by default on many distributions now.
  "if command -v ss >/dev/null 2>&1; then echo 'src:ss'; ss -lntupH 2>/dev/null | head -" + String(MAX_LISTENERS) +
    "; elif command -v netstat >/dev/null 2>&1; then echo 'src:netstat'; netstat -lntup 2>/dev/null | head -" + String(MAX_LISTENERS) + '; fi'
].join('; ')

// A busy host can run hundreds of units and listen on as many sockets. These
// are polled continuously, so the sample is capped rather than allowed to grow
// without limit — the UI says when it truncated.
const MAX_SERVICES = 80
const MAX_LISTENERS = 120

/**
 * The collector, exported so the local sampler runs the SAME script.
 *
 * A second script for this machine would be a second thing that can disagree
 * with the parser, and the parser is where every "absent means null, not zero"
 * rule lives.
 */
export const METRICS_CMD = script(false)
export const METRICS_CMD_FIRST = script(true)
const CMD = METRICS_CMD
const CMD_FIRST = METRICS_CMD_FIRST

function section(text: string, name: string): string[] {
  const parts = text.split('__' + name + '__')
  if (parts.length < 2) return []
  const rest = parts[1]
  const end = rest.search(/__[A-Z]+__/)
  return (end === -1 ? rest : rest.slice(0, end)).trim().split('\n').filter(Boolean)
}

// `systemctl list-units --plain --no-legend` gives:
//   nginx.service loaded active running A high performance web server
// Bullet-prefixed lines (● for failed) survive --plain on some versions, so
// the leading marker is stripped rather than assumed absent.
export function parseServices(lines: string[]): ServiceUnit[] {
  const out: ServiceUnit[] = []
  for (const raw of lines) {
    const line = raw.replace(/^[●*✓✗\s]+/, '').trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length < 4) continue
    const [name, , active, sub, ...rest] = parts
    if (!name.endsWith('.service')) continue
    out.push({ name: name.replace(/\.service$/, ''), active, sub, description: rest.join(' ') })
  }
  return out
}

// Splits "0.0.0.0:22", "[::]:22" and "*:22" into address and port. Taking the
// last colon rather than the first is what makes IPv6 work.
export function splitEndpoint(text: string): { address: string; port: number } | null {
  const i = text.lastIndexOf(':')
  if (i === -1) return null
  const port = Number(text.slice(i + 1))
  if (!Number.isFinite(port) || port <= 0) return null
  const address = text.slice(0, i).replace(/^\[|\]$/g, '') || '*'
  // 0.0.0.0, :: and * all mean "every interface". Reported as one thing so a
  // dual-stack listener reads as the single service it is, rather than as two
  // rows that differ only in address family.
  return { address: address === '0.0.0.0' || address === '::' ? '*' : address, port }
}

// users:(("sshd",pid=1234,fd=3))  →  { process: 'sshd', pid: 1234 }
export function parseSsUsers(text: string): { process?: string; pid?: number } {
  const m = /users:\(\("([^"]+)",pid=(\d+)/.exec(text)
  return m ? { process: m[1], pid: Number(m[2]) } : {}
}

export function parseListeners(lines: string[]): { listeners: PortListener[]; source: 'ss' | 'netstat' | null } {
  const first = lines[0]?.trim()
  const source = first === 'src:ss' ? 'ss' : first === 'src:netstat' ? 'netstat' : null
  if (!source) return { listeners: [], source: null }

  const out: PortListener[] = []
  const seen = new Set<string>()
  for (const line of lines.slice(1)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 4) continue

    let proto: string
    let endpoint: string
    let owner: { process?: string; pid?: number }

    if (source === 'ss') {
      // tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))
      proto = parts[0]
      // udp rows have no LISTEN state, so the local address is found by
      // position from the end of the fixed columns rather than a fixed index.
      endpoint = parts[4] ?? ''
      owner = parseSsUsers(line)
    } else {
      // tcp 0 0 0.0.0.0:22 0.0.0.0:* LISTEN 1234/sshd
      proto = parts[0]
      endpoint = parts[3] ?? ''
      const prog = parts.find((p) => /^\d+\/\S+$/.test(p))
      const m = prog ? /^(\d+)\/(.+)$/.exec(prog) : null
      owner = m ? { pid: Number(m[1]), process: m[2] } : {}
      if (!/LISTEN/.test(line) && !proto.startsWith('udp')) continue
    }

    const split = splitEndpoint(endpoint)
    if (!split) continue
    // With wildcards normalised, the v4 and v6 rows of a dual-stack listener
    // collapse to one — which is what a reader wants to see.
    //
    // The key is built from the SAME proto that gets pushed. netstat prints
    // the families as `tcp` and `tcp6`, so keying on the raw value let both
    // rows through and then stored them as one identical `tcp` row twice:
    // an inflated port count, and two React children under one key in a list
    // that re-renders every couple of seconds.
    const normalised = proto.replace(/6$/, '')
    const dedupe = `${normalised}|${split.address}|${split.port}`
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    out.push({ proto: normalised, ...split, ...owner })
  }
  out.sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto))
  return { listeners: out, source }
}

export interface CpuSnap {
  total: number
  idle: number
  /**
   * When this snapshot was taken, so a percentage can refuse to be computed
   * over a window too short to mean anything. See MIN_CPU_WINDOW_MS.
   */
  at?: number
  /**
   * The same two counters per core, index 0 = cpu0.
   *
   * Held on the snapshot rather than recomputed because a per-core percentage
   * is a delta exactly like the aggregate one, and it has to be diffed against
   * the same poll the aggregate was.
   */
  cores?: { total: number; idle: number }[]
}

/**
 * The ten counters on a /proc/stat cpu line, as a total and an idle.
 *
 * Only the first EIGHT are summed: user nice system idle iowait irq softirq
 * steal. The ninth and tenth — guest and guest_nice — are not additional time.
 * The kernel already counts guest inside user and guest_nice inside nice, so
 * adding them again inflates the denominator and quietly understates every
 * percentage on a host that runs virtual machines.
 */
function cpuTotals(line: string): CpuSnap {
  const n = line.trim().split(/\s+/).slice(1).map(Number)
  const total = n.slice(0, 8).reduce((a, b) => a + (b || 0), 0)
  const idle = (n[3] || 0) + (n[4] || 0) // idle + iowait
  return { total, idle }
}

/**
 * The shortest gap between two /proc/stat readings that can produce a number
 * worth believing.
 *
 * CPU here is a delta against the PREVIOUS poll, and nothing owned the spacing
 * of those polls. The monitor strip, the monitor tab, the fleet card and the
 * background sweep all sample the same host on their own timers, and a cached
 * result only covers 1.5 seconds — so two real samples routinely landed a few
 * hundred milliseconds apart. Over 200ms on a small VM the whole delta is a
 * couple of dozen jiffies, and the largest single consumer inside that window
 * is the measurement itself: sshd waking, the shell forking, two greps and a
 * df. The sampler was reading its own cost and reporting it as the host's.
 *
 * That is what "CPU 96.9 of 80" on a box averaging under 7% was. It is also
 * why the readings swung between 1% and 97% between neighbouring samples: the
 * shorter the accidental window, the more of it the probe occupied.
 *
 * Two seconds puts the probe's own tens of milliseconds under about two points
 * of error, and every caller polls far slower than that anyway.
 */
export const MIN_CPU_WINDOW_MS = 2000

function cpuPct(a: CpuSnap, b: CpuSnap): number {
  const dTotal = b.total - a.total
  const dIdle = b.idle - a.idle
  return dTotal > 0 ? Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100)) : 0
}

/**
 * Cumulative bytes in and out across this host's own interfaces.
 *
 * `physLines` is what sysfs said has a backing device. When it names anything,
 * only those interfaces count. A packet destined for a container is counted on
 * the wire, again on the bridge, and again on the veth into the namespace, so
 * summing everything reports one packet several times over — measured at nine
 * times the truth on a host running k3s and Docker.
 *
 * When it names nothing, every non-loopback interface counts instead. That is
 * the case on a host whose sysfs we could not read, and on a container, where
 * there IS no physical interface and the veth genuinely is the wire.
 */
export function sumNetwork(
  netLines: string[],
  physLines: string[]
): { netRx: number; netTx: number } {
  const physical = new Set(physLines.map((l) => l.trim()).filter(Boolean))
  let netRx = 0
  let netTx = 0
  for (const l of netLines) {
    const idx = l.indexOf(':')
    if (idx === -1) continue
    const iface = l.slice(0, idx).trim()
    if (iface === 'lo') continue
    if (physical.size > 0 && !physical.has(iface)) continue
    // /proc/net/dev: eight receive columns, then eight transmit ones, so
    // transmitted bytes is index 8.
    const cols = l.slice(idx + 1).trim().split(/\s+/).map(Number)
    netRx += cols[0] || 0
    netTx += cols[8] || 0
  }
  return { netRx, netTx }
}

// `prev` is the snapshot from this key's previous poll; the returned `snap` is
// the one to diff the next poll against.
export function parseMetrics(
  text: string,
  prev: CpuSnap | null,
  now: number = Date.now()
): { data: HostMetrics; snap: CpuSnap | null } {
  return parse(text, prev, now)
}

function parse(
  text: string,
  prev: CpuSnap | null,
  now: number = Date.now()
): { data: HostMetrics; snap: CpuSnap | null } {
  // /proc/stat opens with the aggregate `cpu` line and then one `cpuN` line per
  // core. With the in-command sleep the whole set arrives twice, so a new block
  // begins wherever an aggregate line appears.
  const blocks: { agg: CpuSnap; cores: CpuSnap[] }[] = []
  for (const line of section(text, 'CPU')) {
    const name = line.trim().split(/\s+/)[0]
    if (name === 'cpu') blocks.push({ agg: cpuTotals(line), cores: [] })
    else if (/^cpu\d+$/.test(name) && blocks.length > 0) {
      blocks[blocks.length - 1].cores.push(cpuTotals(line))
    }
  }
  const snaps = blocks.map((b) => ({ ...b.agg, cores: b.cores, at: now }))
  const latest = snaps.length ? snaps[snaps.length - 1] : null
  /**
   * Two readings in one command carry their own window — the `sleep` between
   * them — so they are self-contained. Otherwise the base is the previous
   * poll, and the previous poll may have been moments ago.
   */
  const inCommand = snaps.length >= 2
  const base = inCommand ? snaps[0] : prev

  /**
   * Whether the two readings are far enough apart to divide.
   *
   * An in-command pair always is; it slept on purpose. A cross-poll pair is
   * only trustworthy once MIN_CPU_WINDOW_MS has passed, and an older snapshot
   * with no timestamp — written by a build before this rule — is treated as
   * long enough rather than throwing away a reading on an upgrade.
   */
  const wideEnough =
    inCommand || base === null || base.at === undefined || now - base.at >= MIN_CPU_WINDOW_MS
  // Null, not zero, when there is nothing to diff.
  //
  // 19a's rule, and the two metrics that never had it. `parse()` never fails
  // and `sample()` still returns `{ok: true}`, so a host with no procfs, no
  // `grep`, or a compound exec truncated on a flaky link produced a
  // well-formed sample reading a perfectly idle machine — and an idle reading
  // arriving at the alert path posts an all-clear for a host that is still
  // pegged. `disk`, `inode` and `load` each already emit null out of this same
  // function for exactly this reason.
  const cpu = base && latest && wideEnough ? cpuPct(base, latest) : null

  /**
   * Per core, over the same window as the aggregate.
   *
   * Reported beside the headline rather than instead of it. A single core at
   * 88% on an eight-core box is 11% of the machine, and the two numbers answer
   * different questions — "is this host saturated" and "is one thing pinned".
   * Showing only the first makes a hotspot invisible; showing only the second
   * makes an idle machine look on fire.
   */
  const cpuCores =
    wideEnough && base?.cores && latest?.cores && base.cores.length === latest.cores.length
      ? latest.cores.map((c, i) => cpuPct((base.cores as CpuSnap[])[i], c))
      : null

  const mem = section(text, 'MEM')
  const kv: Record<string, number> = {}
  for (const l of mem) {
    const [k, v] = l.split(':')
    kv[k.trim()] = parseInt(v) * 1024
  }
  const memTotal = kv.MemTotal || 0
  const memUsed = Math.max(0, memTotal - (kv.MemAvailable || 0))
  // The columns `free` prints beside `used`, so a reader can see WHICH question
  // the headline answered. `free` and htop disagree by exactly this much:
  // htop's bar leaves reclaimable cache out of "used" and free counts it as
  // available, and without these fields the difference is unattributable.
  const memAvailable = kv.MemAvailable ?? null
  const memFree = kv.MemFree ?? null
  // Buffers plus page cache plus the reclaimable slab, which is the number
  // `free` puts under buff/cache.
  const memCache =
    kv.Buffers === undefined && kv.Cached === undefined && kv.SReclaimable === undefined
      ? null
      : (kv.Buffers ?? 0) + (kv.Cached ?? 0) + (kv.SReclaimable ?? 0)

  // `df -kP /` gives: Filesystem 1024-blocks Used Available Capacity Mounted-on
  const disk = section(text, 'DISK')[0]?.trim().split(/\s+/) ?? []
  const diskTotal = (parseInt(disk[1]) || 0) * 1024
  const diskUsed = (parseInt(disk[2]) || 0) * 1024
  // Column 3, Available -- read here for the first time, though it has been in
  // every listing this probe has ever taken. `diskUsed + diskAvail` is exactly
  // the denominator the Capacity column below is a percentage of, which is what
  // lets a forecast be computed at full precision in the SAME basis as the
  // integer percentage we store. See HostMetrics.diskCapacity.
  const diskAvail = (parseInt(disk[3]) || 0) * 1024
  /**
   * df's OWN Capacity column, not a percentage derived here.
   *
   * This used to be `used / total`, which is not what df means by Capacity and
   * not what any operator comparing the two will see. df reports
   * `used / (used + available)` — it excludes the blocks ext4 reserves for
   * root, because they are not space anyone can fill. On a filesystem with the
   * default 5% reservation the two answers differ by several points, and this
   * app showed the lower one:
   *
   *   /boot on a test host — 901520 total, 119388 used, 719004 available
   *     used / total            = 13.2%
   *     used / (used + avail)   = 14.2%   ← what df prints, rounded up to 15%
   *
   * Worse, the app already disagreed with ITSELF: parseDfRows in shared/mounts
   * reads the Capacity column verbatim, so the per-filesystem list and the
   * headline reported different numbers for the same disk. Reading the column
   * is what makes them the same number, and the same number df prints.
   *
   * The cost is precision — df's column is a rounded-up integer — and that is
   * the right trade here. A figure an operator can check against `df -h` is
   * worth more than a decimal place nobody can reconcile.
   */
  const dfCapacity = /^(\d+)%$/.exec(disk[4] ?? '')

  // Inodes. `df -iP` gives: Filesystem Inodes IUsed IFree IUse% Mounted.
  //
  // A total of zero is NOT an empty filesystem — btrfs and zfs have no fixed
  // inode table and report 0, and so does an absent or refused `df -i`. Both
  // are "could not be measured", and both must stay null: a zero here would
  // divide to 0% and post an all-clear for a host nobody asked.
  const ino = section(text, 'INODE')[0]?.trim().split(/\s+/) ?? []
  const inodeTotal = parseInt(ino[1])
  const inodeUsed = parseInt(ino[2])
  const inodePct =
    Number.isFinite(inodeTotal) && inodeTotal > 0 && Number.isFinite(inodeUsed)
      ? (inodeUsed / inodeTotal) * 100
      : null

  // Item 47: every filesystem, deduped and with the pseudo ones dropped. An
  // empty list is `[]` and not null -- the section either answered or did not,
  // and `df -kPT` failing entirely leaves no rows, which parseMounts reports
  // as no mounts. What must never happen is a mount list standing in for the
  // root reading above, so the two are kept apart.
  const mounts = parseMounts(
    section(text, 'MOUNTS').join('\n'),
    section(text, 'MOUNTINODES').join('\n')
  )

  // /proc/loadavg: "0.15 0.10 0.09 1/234 5678". A container without /proc
  // mounted, or a kernel without it, emits nothing — which is not a load of
  // zero, which is a perfectly idle machine.
  const loadRaw = parseFloat(section(text, 'LOAD')[0]?.trim().split(/\s+/)[0] ?? '')
  const load1 = Number.isFinite(loadRaw) ? loadRaw : null

  const { netRx, netTx } = sumNetwork(section(text, 'NET'), section(text, 'PHYS'))

  const uptime = parseFloat(section(text, 'UP')[0] ?? '0') || 0
  const hostname = section(text, 'HOST')[0] ?? ''
  const kernel = section(text, 'KERN')[0] ?? ''
  const cores = parseInt(section(text, 'CORES')[0] ?? '1') || 1

  const svcLines = section(text, 'SVC')
  // The guard in the script means a host without systemd emits nothing here at
  // all, which is indistinguishable from systemd running no matching units —
  // so presence of the section header is not enough. A running host always has
  // at least one running unit, so an empty section on a systemd host is
  // vanishingly unlikely; treat lines-present as the signal and say so.
  const hasSystemd = svcLines.length > 0
  const { listeners, source: listenerSource } = parseListeners(section(text, 'PORTS'))

  const data: HostMetrics = {
    cpu,
    // Same rule, same reason: a MemTotal of zero is /proc/meminfo we could not
    // read, not a machine with no memory, and 0/0 is not 0%.
    memPct: memTotal ? (memUsed / memTotal) * 100 : null,
    memUsed,
    memTotal,
    cpuCores,
    memAvailable,
    memFree,
    memCache,
    diskPct: dfCapacity ? Number(dfCapacity[1]) : null,
    diskUsed,
    diskTotal,
    // Zero when df said nothing, matching diskTotal's convention. `diskUsed` is
    // 0 in that case too, so this is 0 rather than a denominator of nothing.
    diskCapacity: diskTotal === 0 ? 0 : diskUsed + diskAvail,
    inodePct,
    mounts,
    load1,
    netRx,
    netTx,
    uptime,
    hostname,
    kernel,
    cores,
    // An absent section means the tool is not on the host; an empty one means
    // it ran and found nothing. Only the former becomes null.
    services: svcLines.length > 0 ? parseServices(svcLines) : hasSystemd ? [] : null,
    listeners: listenerSource ? listeners : null,
    listenerSource
  }
  return { data, snap: latest }
}

/** The parser, for tests. Read-only: it takes the text of one sample and
 *  returns what was read out of it. Exported because the two things worth
 *  pinning about the new sections are exactly what this returns — that a zero
 *  inode total parses to null rather than to a comfortable 0%, and that an
 *  absent /proc/loadavg is null rather than an idle machine. */
export function parseMetricsForTests(text: string): HostMetrics {
  return parse(text, null).data
}

// Last CPU snapshot per key, so the next poll has something to diff against.
const cpuState = new Map<string, CpuSnap>()
// In-flight sample per key, and the last successful result with its timestamp.
const inflight = new Map<string, Promise<MetricsResult>>()
const recent = new Map<string, { at: number; result: MetricsResult }>()

// A result younger than this is served from memory instead of opening another
// channel. Three panels can watch the same server at once (monitor strip,
// monitor tab, fleet card), each on its own timer, and every extra sample is
// extra traffic on the connection the terminal is typing over.
const MIN_AGE_MS = 1500

async function sample(key: string, cfg: SshConnectConfig, allowPrompt = true): Promise<MetricsResult> {
  try {
    const client = await ensure(key, cfg, allowPrompt)
    const prev = cpuState.get(key) ?? null
    const out = await exec(client, prev ? CMD : CMD_FIRST)
    const now = Date.now()
    const { data, snap } = parse(out, prev, now)
    /**
     * The base only moves once it has been used.
     *
     * Replacing it on every poll is what made the window equal to the gap
     * between two arbitrary timers — four watchers on one host, so a real
     * sample could land 200ms after the last one and divide by almost
     * nothing. Holding the base until MIN_CPU_WINDOW_MS has passed makes the
     * window grow to at least that instead of shrinking to whatever the
     * schedulers happened to do, and the reading in between is null rather
     * than a number nobody should act on.
     */
    if (snap) {
      const keep =
        prev !== null && prev.at !== undefined && now - prev.at < MIN_CPU_WINDOW_MS
      if (!keep) cpuState.set(key, snap)
    }
    const result: MetricsResult = { ok: true, data }
    recent.set(key, { at: Date.now(), result })
    return result
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    if ((err as { code?: unknown } | null)?.code === VPN_NEEDS_PERSON) return { ok: false, error, notDialled: true }
    return { ok: false, error }
  }
}

export function metricsSample(
  key: string,
  cfg: SshConnectConfig,
  // False for the background fleet sweep. An unknown host is refused instead of
  // raising a trust-on-first-use dialog with nobody at the keyboard — see
  // verifyHostKey for why that dialog is only worth anything when the person
  // can connect it to something they just did.
  allowPrompt = true
): Promise<MetricsResult> {
  const hit = recent.get(key)
  if (hit && Date.now() - hit.at < MIN_AGE_MS) return Promise.resolve(hit.result)
  const running = inflight.get(key)
  if (running) return running
  const p = sample(key, cfg, allowPrompt).finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

export function metricsDisconnect(key: string): void {
  const entry = conns.get(key)
  if (!entry) return
  // Shared connection: hand it back instead of tearing it down.
  release(entry.conn)
  conns.delete(key)
  cpuState.delete(key)
  recent.delete(key)
}

export function metricsDisposeAll(): void {
  for (const k of [...conns.keys()]) metricsDisconnect(k)
}
