import type { DiskMount } from './mounts'
// Shared SSH types used by main, preload and renderer.

/**
 * `certificate` is an OpenSSH certificate: a public key signed by a CA that the
 * server trusts, presented instead of a key the server was told about in
 * advance. It exists for cloud logins that issue short-lived credentials -
 * Azure's Entra ID being the one that forced it - where nothing is enrolled on
 * the machine and access expires on its own.
 *
 * It needs ssh2 to be patched; see patches/ssh2+1.17.0.patch and
 * services/cloud/certKey.ts.
 */
export type SshAuth = 'password' | 'key' | 'agent' | 'certificate'

/**
 * What a server marked "Allow legacy algorithms" additionally offers.
 *
 * Asked for in #58: a Windows Server 2003 jump host that only speaks
 * `diffie-hellman-group1-sha1`, `aes128-cbc` and `ssh-rsa`, which OpsMaxx
 * refused while PuTTY and MobaXterm connect. Each list is APPENDED to ssh2's
 * defaults, never substituted: a modern server still negotiates a modern
 * algorithm, because the first mutually supported entry wins. Everything here
 * is something ssh2 1.17 implements; nothing is added that it would reject.
 *
 * `ssh-rsa` host keys and `hmac-sha1` are not listed because ssh2 already
 * offers them by default.
 */
export const LEGACY_SSH_ALGORITHMS = {
  kex: ['diffie-hellman-group14-sha1', 'diffie-hellman-group-exchange-sha1', 'diffie-hellman-group1-sha1'],
  cipher: ['aes256-cbc', 'aes192-cbc', 'aes128-cbc', '3des-cbc'],
  serverHostKey: ['ssh-dss'],
  hmac: ['hmac-sha1-96', 'hmac-md5', 'hmac-md5-96', 'hmac-ripemd160']
} as const

export interface SshHop {
  host: string
  port: number
  /**
   * The identity this hop's HOST KEY is remembered under, when `host:port` is
   * not it.
   *
   * A hop routed through a VPN or a tunnel is rewritten to dial
   * `127.0.0.1:<a freshly allocated port>`, and the known-hosts entry used to
   * be keyed on that. A port that is different on every connection is an
   * identity that can never match twice, so a server behind Tailscale asked to
   * be trusted again every single time -- and each yes wrote a useless entry
   * for `127.0.0.1:<port>`, which is not merely noise: a later, unrelated
   * service on that port would inherit the trust.
   *
   * The fingerprint check is unchanged. This only says which name the answer is
   * filed under, and the right name is the server the user chose, not the
   * loopback address the transport happens to be using this minute.
   */
  hostKeyId?: string
  /**
   * Which revision of the saved record this target was built from.
   *
   * Read only by `hopKey`. See `Server.rev`: it is what stops a pooled
   * connection to the host a record USED to name from being handed to a
   * connect built from that record as it stands now.
   */
  rev?: number
  username: string
  auth: SshAuth
  password?: string
  keyPath?: string
  privateKey?: string
  passphrase?: string
  /**
   * Where this hop's SSH agent listens, when `auth` is 'agent'.
   *
   * Set per hop rather than per connection because each hop authenticates
   * independently, and a jump host and its target can legitimately use
   * different agents. Absent means the ambient SSH_AUTH_SOCK — which in a
   * desktop app is whatever the session manager provided, and is frequently NOT
   * the agent the user actually keeps their keys in. See shared/sshAgent.ts.
   */
  agentSocket?: string
  /**
   * Also offer the key exchanges, ciphers, MACs and host-key types modern
   * OpenSSH disabled years ago, for this hop only. See LEGACY_SSH_ALGORITHMS.
   *
   * Set in main from the saved server record (`preparedSshTarget`), per hop, so
   * a legacy jump host does not weaken the modern server behind it.
   */
  legacyAlgorithms?: boolean
  /**
   * The OpenSSH certificate to present, as the contents of a `*-cert.pub`.
   *
   * Only read when `auth` is 'certificate', and paired with the private key in
   * `privateKey` or `keyPath` that the certificate certifies. Held as text
   * rather than a path because it is minted per connection and deleted with the
   * temporary directory it arrived in.
   */
  certificate?: string
  /**
   * Where a user-supplied certificate lives, for a server saved with
   * Certificate authentication. Read in main at dial time, so a certificate
   * re-signed on disk (they are short-lived by design) is picked up on the next
   * connection without editing the server. Absent means OpenSSH's own
   * convention: the key's path with `-cert.pub` appended, which is where
   * `ssh-keygen -s` writes it and where `ssh` looks for it.
   */
  certificatePath?: string
}

export interface SshConnectConfig extends SshHop {
  sessionId: string
  cols: number
  rows: number
  hops?: SshHop[]
  /**
   * Run this instead of the login shell, on a PTY.
   *
   * The only caller is a container shell: `docker exec -it <ref> /bin/sh` is a
   * PTY over a channel, which is the same shape a login shell is — so it is a
   * transport, not a second terminal.
   *
   * MUST be built by a validating builder in shared/ (buildDockerShellCommand),
   * never assembled from user text. A field on the connect config that accepts
   * arbitrary strings is "run anything on any saved server" with none of the
   * confirmation broadcast has, and it would be reachable from anywhere that
   * can open a tab.
   */
  initialCommand?: string
}

export type SshStatusPhase = 'connecting' | 'hop' | 'authenticating' | 'ready' | 'closed' | 'error'

// Why a shell session ended, as far as the far end told us. Everything is
// optional: a connection dropped mid-flight reports nothing at all.
export interface SshCloseInfo {
  // Exit status of the remote shell, when it exited normally.
  code?: number
  // Signal that killed it, e.g. 'HUP' when the server timed the session out.
  signal?: string
}

export interface SshStatus {
  sessionId: string
  phase: SshStatusPhase
  message?: string
  hopIndex?: number
  hopCount?: number
}

export interface SftpEntry {
  name: string
  dir: boolean
  link: boolean
  size: number
  mtime: number
  perms: string
}

export interface SftpResult<T = void> {
  ok: boolean
  error?: string
  data?: T
}

// Emitted while a file transfer runs so the Files view can show progress.
export interface SftpProgress {
  key: string
  name: string
  transferred: number
  total: number
  // 1-based position in the current batch.
  index: number
  count: number
  // Absent means an upload, which is all this event carried before downloads.
  direction?: 'up' | 'down'
}

export interface SftpUploadSummary {
  uploaded: string[]
  failed: { name: string; error: string }[]
  // Stopped by the user. The file that was in flight is in neither list.
  cancelled?: boolean
  // Partial or temporary files that could not be removed, so the user is told
  // where they are rather than finding them later.
  leftover?: string[]
  // Not uploaded, because they can only be overwritten IN PLACE — which risks
  // a half-written file — and the view asks before that. `dir`: the folder
  // does not let a temporary copy be created beside them. `owner`: a new copy
  // could not be given the existing file's owner or permissions.
  needsInPlace?: { name: string; reason: 'dir' | 'owner' }[]
  // Overwritten in place and then stopped part-way, so possibly incomplete.
  incomplete?: string[]
}

export interface SftpDownloadSummary {
  // The local names files were saved under, which differ from the remote ones
  // when a name had to be cleaned or a file of that name was already there.
  saved: string[]
  failed: { name: string; error: string }[]
  cancelled?: boolean
  leftover?: string[]
}

export interface HostMetrics {
  /**
   * CPU usage as a percentage, or null when it could not be measured.
   *
   * Null, never zero, for the same reason inodePct and load1 are: the probe is
   * one compound exec, and a host with no procfs, no `grep`, or a link that
   * cut the stream short yields no CPU section at all. Zero there is a
   * perfectly idle machine, and an idle reading on the alert path posts an
   * all-clear for a host that is still pegged.
   */
  cpu: number | null // percent 0-100
  /**
   * Utilisation per core over the same window, index 0 = cpu0, or null when
   * /proc/stat gave no per-core lines to diff.
   *
   * Beside the aggregate, never instead of it: one core at 88% on an eight-core
   * box is 11% of the machine, and reporting either number alone answers the
   * wrong question.
   */
  cpuCores: number[] | null
  /** Memory used as a percentage, or null when MemTotal could not be read. A
   *  cgroup-only container and an unreadable /proc/meminfo both land here, and
   *  0/0 is not 0%. */
  memPct: number | null
  memUsed: number // bytes
  /**
   * The columns `free` prints beside `used`, in bytes, or null when
   * /proc/meminfo did not name them.
   *
   * `memUsed` is `MemTotal - MemAvailable`, which is what modern `free` calls
   * used. htop's Mem bar is a different quantity — it excludes the reclaimable
   * cache that `free` counts as available — so the two differ by roughly the
   * size of the page cache, and a user comparing them has no way to see why
   * unless the parts are on screen too.
   */
  memAvailable: number | null
  memFree: number | null
  /** Buffers + page cache + reclaimable slab: `free`'s buff/cache column. */
  memCache: number | null
  memTotal: number
  /**
   * Root filesystem usage as a percentage, or null when `df` said nothing.
   *
   * Null, never zero, for the same reason cpu, memPct, inodePct and load1 are:
   * a probe that could not measure a disk is not a disk that is empty, and 0%
   * is the most reassuring number this field can hold.
   *
   * It used to be `number`, paired with `diskTotal > 0` as the "was this
   * measured" signal. That convention worked where it was applied — the alert
   * path checks it and says so — but four other call sites did not, and each
   * printed or recorded a confident 0%. A type that cannot be dereferenced
   * without answering the question is the version nobody can forget.
   */
  diskPct: number | null
  diskUsed: number
  diskTotal: number
  /**
   * The denominator `diskPct` is a percentage OF. Zero when `df` said nothing,
   * on the same "was this measured" convention as `diskTotal`.
   *
   * It is NOT `diskTotal`, and the gap between them is the whole reason this
   * field exists. df's Capacity column is `used / (used + available)` -- it
   * excludes the blocks ext4 reserves for root, because nobody can fill them --
   * while `diskTotal` is the raw size df prints in its Size column. On a
   * filesystem with the default 5% reservation the two denominators differ by
   * about five percent of the disk, which is a week of headroom on anything
   * filling fast enough to be worth forecasting.
   *
   * Both are worth keeping and neither substitutes for the other: `diskTotal`
   * is what `df -h` prints and what a user checks us against, and this is what
   * the percentage beside it actually means. Capacity trends forecasts on
   * `diskUsed / diskCapacity`, so that a stored percentage and a forecast
   * percentage are the same quantity -- the app disagreeing with itself about
   * one disk is a bug this codebase has already had once, and the comment
   * above `diskPct` in services/metrics.ts is the account of it.
   *
   * Constant in practice: reserved blocks do not change, so one reading is good
   * for a whole history, which is why it is stored as a FACT and not a series.
   */
  diskCapacity: number
  /**
   * Which filesystem the three figures above are for.
   *
   * Absent means `/`, which is what every POSIX collector measures and what the
   * view assumed for everybody. Windows has no `/`: its collector reads
   * `$env:SystemDrive`, so the numbers were the system drive's all along and
   * the label beside them said a path that machine does not have.
   */
  diskRoot?: string
  /**
   * Inode usage of `/` as a percentage, or null.
   *
   * A filesystem can be 40% full and completely unwritable because it has run
   * out of inodes — a mail spool or a build cache with millions of tiny files
   * is the usual way — and `df -k` shows nothing wrong at all. Null, never
   * zero, when it could not be measured: `df -i` is absent on some busybox
   * userlands, and btrfs and zfs legitimately report no inode total. Zero
   * there would read as an empty filesystem and post an all-clear.
   */
  inodePct?: number | null
  /**
   * Every real filesystem on the server — item 47.
   *
   * BESIDE `diskPct`, not instead of it. `diskPct` is the ROOT filesystem and
   * has meant that in every sample stored since the history store was written,
   * so it goes on meaning it; this is the rest of them, which is where a full
   * /var or /data actually lives.
   *
   * Optional, because a sample read back from an older store has none — and
   * absent is not `[]`. `[]` means `df` answered and no real filesystem came
   * back; absent means nobody asked.
   */
  mounts?: DiskMount[]
  /**
   * One-minute load average, or null when /proc/loadavg could not be read.
   *
   * Raw, not divided by `cores`: the division belongs wherever the threshold
   * is, and a caller that has both numbers can do it. A container without
   * /proc mounted reports null rather than 0, which would be a perfectly idle
   * machine.
   */
  load1?: number | null
  netRx: number // cumulative bytes
  netTx: number
  uptime: number // seconds
  hostname: string
  kernel: string
  cores: number
  // null means the tool is not on the host at all — a container without
  // systemd, or a box with neither ss nor netstat. That is a different thing
  // from an empty list, which means the tool ran and found nothing, and the
  // UI has to be able to tell them apart: "no failed services" and "cannot
  // see services" are not the same answer.
  services: ServiceUnit[] | null
  listeners: PortListener[] | null
  // Which probe produced the listeners, so the UI can say why the process
  // column is empty on a host where only netstat exists and it ran unprivileged.
  listenerSource: 'ss' | 'netstat' | null
}

// A systemd unit, as reported by `systemctl list-units`.
export interface ServiceUnit {
  name: string
  // active | failed | activating | inactive
  active: string
  // running | exited | dead | failed
  sub: string
  description: string
}

// A socket in LISTEN state, from `ss` or `netstat`.
export interface PortListener {
  proto: string
  address: string
  port: number
  // Only present when the probe ran with enough privilege to see the owner;
  // an unprivileged user sees the socket but not whose it is.
  process?: string
  pid?: number
}

export interface MetricsResult {
  ok: boolean
  error?: string
  data?: HostMetrics
  /** The host was never dialled: its VPN is down and only a person may bring
   *  it up. Says nothing about whether the host itself is healthy. */
  notDialled?: true
}

/** The `code` on the error an unattended connect throws when a server's VPN
 *  is down and starting it would raise a prompt. */
export const VPN_NEEDS_PERSON = 'VPN_NEEDS_PERSON'

/**
 * What an on-demand host read must be given.
 *
 * These are the reads a person asks for by pressing a button — filesystems,
 * kernel, security-update list, a systemd timer, a kubeconfig — as opposed to
 * the ones the background sweep takes. They all end at `openChain`, which
 * reaches a server behind a bastion by walking `hops`.
 *
 * It exists because `cfg: unknown` let the wrong object through. Four call
 * sites passed the RENDERER's `Server` record straight in, and a `Server`
 * carries its chain as `route`, not `hops` — so the chain was dropped in
 * silence and every one of those reads dialled the private address directly:
 *
 *   The filesystems could not be read: connect ETIMEDOUT 192.168.19.7:1051
 *
 * on a host the background monitor was sampling perfectly well one panel over.
 * A first fix wrapped the handlers in resolveChainSecrets/withVpnTransport,
 * which repaired credentials and VPN and left the shape mismatch untouched,
 * because the config it was resolving had never carried the chain.
 *
 * Typing it is what makes the mistake impossible rather than merely fixed:
 * `SshAuth` is 'password' | 'key' | 'agent', while the renderer's `AuthMethod`
 * also has 'certificate', so a raw `Server` is not assignable here and every
 * one of those call sites fails to compile. Build the value with
 * `sshTargetFor(server)`.
 *
 * A local target is admitted because these same handlers serve "this machine",
 * which owns no credentials and no chain.
 */
export type OnDemandTarget =
  | { local: true }
  | (SshHop & { serverId?: string; hops?: SshHop[]; vpnProfileId?: string; serverName?: string })

/**
 * A trusted-host entry whose identity is a loopback address.
 *
 * These are wreckage from a bug, not something a normal connection produces.
 * Until 0.36.2 a hop routed through a VPN or tunnel was rewritten to dial
 * `127.0.0.1:<a freshly allocated port>` and its host key was filed under THAT,
 * so every connection to such a server asked to trust it again and left another
 * entry behind. A user who went through it a dozen times has a dozen of them.
 *
 * They are worse than clutter. `127.0.0.1:51234` names no particular machine,
 * so a later and entirely unrelated local service that happens to land on that
 * port inherits the trust.
 *
 * NOT automatically deleted, and that is deliberate: somebody who genuinely runs
 * sshd on this machine and connects to `127.0.0.1:22` has a legitimate entry of
 * exactly this shape. The app can say which entries look stale and why; which
 * of them to remove is the user's call.
 */
export function isLoopbackHostKeyId(id: string): boolean {
  const host = id.replace(/:\d+$/, '')
  return (
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host === '[::1]' ||
    host === '::1' ||
    /^127\.\d+\.\d+\.\d+$/.test(host)
  )
}

/** An image on this computer's clipboard, as main hands it to a terminal. */
export interface ClipboardImage {
  png: Uint8Array
  width: number
  height: number
  /** A data URL no wider than 480px, for the confirmation. */
  preview: string
}
