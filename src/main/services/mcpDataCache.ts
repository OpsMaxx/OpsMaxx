// The workspace/server list is owned by the renderer's Zustand store; main
// only ever sees it as an opaque JSON blob it persists (see store.ts). The
// MCP bridge runs entirely in main and needs to resolve friendly server
// names without round-tripping through the renderer on every tool call, so
// it keeps a read-only cache of the same file, refreshed whenever the
// renderer calls data:save. Nothing here writes to the file — that stays
// store.ts's job.
import { loadData } from './store'
import type { SshAuth, SshHop } from '../../shared/ssh'
import type { DbKind } from '../../shared/db'
import type { TunnelKind } from '../../shared/tunnel'
import type { VpnKind, VpnMode } from '../../shared/vpn'
import type { CicdProvider } from '../../shared/cicd'
import type { RdpSettings } from '../../shared/rdp'
import { isValidCloudTarget, type CloudTarget } from '../../shared/cloud'

export type CachedHop = SshHop & { serverId?: string }

export interface CachedWorkspace {
  id: string
  name: string
}

export interface CachedServer {
  id: string
  workspaceId: string
  name: string
  host: string
  port: number
  username: string
  auth: SshAuth
  /**
   * Which revision of the record this is. See `Server.rev` in the renderer.
   *
   * Cached so `preparedSshTarget` can stamp it on a config built by a caller
   * with no renderer behind it -- an MCP tool, the CLI. Without it those
   * callers key on `srv:<id>` while the app keys on `srv:<id>|rev:n`, and one
   * server ends up holding two separately authenticated sessions.
   */
  rev?: number
  os: string
  route: CachedHop[]
  // Reached through this VPN profile when set, which is why the VPN has to be
  // up before the server is dialled and why stopping that VPN has to say what
  // it would cut. Main-internal wiring only: never put this in an MCP tool
  // response, for the same reason CachedVpn omits endpoints — the bridge may
  // say a profile exists, not where anything points.
  vpnProfileId: string | null
  /**
   * Present when this server also speaks RDP. Absent means it does not.
   *
   * Cached for the same reason the rest of this record is: `rdpMintTicket`
   * resolves the destination and the account from the saved record rather than
   * from whatever the renderer passed, and it cannot do that if main has to
   * ask the renderer what the record says. Main-internal like `vpnProfileId`:
   * no MCP tool returns it, and none should — there is no RDP tool, because a
   * remote desktop is not something an agent drives.
   */
  rdp?: RdpSettings
  /**
   * Present when this server is reached through a cloud provider's CLI rather
   * than by dialling an address directly.
   *
   * Cached for the same reason the rest of this record is: the connection layer
   * resolves the target from the saved record, not from whatever a caller
   * passed, so a cloud server cannot be dialled as a plain host by a call site
   * that forgot. It holds identifiers only - a project, a zone, an instance
   * name - and never a token or a key, because there are none to hold.
   */
  cloud?: CloudTarget
  /**
   * The user ticked "Allow legacy algorithms" on this server. Read from the
   * saved record only, by `preparedSshTarget`, so nothing but the server form
   * can weaken a connection: no MCP tool sets or returns it.
   */
  legacyAlgorithms?: true
}

export interface CachedDatabase {
  id: string
  /**
   * Which revision of the record this is. See `DatabaseConn.rev`.
   *
   * Cached because main keys its client cache on the database id and compares
   * revisions on every hit. A bridge caller that sent none while the app sent
   * one would not merely open a second client -- both would be claiming the
   * SAME key, so each call would close the other's and rebuild, thrashing the
   * connection for as long as both were in use.
   */
  rev?: number
  workspaceId: string
  name: string
  kind: DbKind
  host: string
  port: number
  username: string
  database: string
  ssl: boolean
  /** Absent means the certificate is checked. Set by a person, never an agent. */
  tlsVerify?: boolean
  uri: boolean
  // Reached through this SSH server when set, exactly as an interactive
  // connection would be.
  sshServerId: string | null
  // A Docker container named in place of an address. See shared/dockerDb.ts.
  container: string | null
  // As on CachedServer: main-internal, and never returned to an agent.
  vpnProfileId: string | null
}

export interface CachedTunnel {
  id: string
  workspaceId: string
  name: string
  kind: TunnelKind
  serverId: string | null
  listen: string
  target: string
}

// Deliberately narrower than VpnProfile. The MCP bridge is allowed to say a
// profile exists, what engine carries it and how many things it exposes; it is
// never allowed to say WHERE it points. So the endpoint, the peer keys, the
// vault refs and the listener bind addresses are not parsed into this shape at
// all, rather than parsed and then remembered not to print — a field that does
// not exist cannot leak into a tool response by someone adding one more line to
// a template string.
export interface CachedVpn {
  id: string
  workspaceId: string
  name: string
  kind: VpnKind
  // OpenVPN and frp have no userspace mode, so the field is synthesised as
  // 'system' for them rather than left optional at every call site.
  mode: VpnMode
  // Userspace WireGuard only; how many local listeners the profile defines.
  listenerCount: number
  // frp only; how many proxies the profile would publish.
  proxyCount: number
  autoStart: boolean
}

// A CI/CD connection as the bridge is allowed to see it, and CachedVpn's rule
// applied to a second subject: the bridge may know that a connection exists,
// what it is called and which provider answers it. It may NOT know the base
// URL or the vault reference, so neither is parsed into this shape at all
// rather than parsed and then remembered not to print. The tools address a
// connection by the name the user gave it, exactly as they address a server,
// and main resolves that to a real record with a credential somewhere the
// bridge cannot reach.
export interface CachedCicdConnection {
  id: string
  workspaceId: string
  name: string
  provider: CicdProvider
  enabled: boolean
}

/** A server folder. Folders carry no policy; the bridge reads them only so an
 *  agent can address one by path when filing a server. Database folders share
 *  the persisted list and are dropped here: no tool files a database. */
export interface CachedFolder {
  id: string
  workspaceId: string
  name: string
  parentId: string | null
}

interface DataShape {
  workspaces?: unknown
  folders?: unknown
  servers?: unknown
  databases?: unknown
  tunnels?: unknown
  vpns?: unknown
  cicdConnections?: unknown
}

// Every member of SshAuth. 'certificate' was missing, so a server saved with
// Certificate authentication was cached as 'key' and every main-side path --
// the MCP bridge, the sampler, the resolver's promotion -- dialled it with the
// bare key.
function isSshAuth(v: unknown): v is SshAuth {
  return v === 'password' || v === 'key' || v === 'agent' || v === 'certificate'
}

function parseRoute(raw: unknown): CachedHop[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(isRecord).map((h) => ({
    host: asString(h.host),
    port: asNumber(h.port, 22),
    username: asString(h.username),
    auth: isSshAuth(h.auth) ? h.auth : 'key',
    keyPath: typeof h.keyPath === 'string' ? h.keyPath : undefined,
    // A hop backed by a saved server resolves its own stored credentials by
    // id, same as a direct connection.
    serverId: typeof h.serverId === 'string' ? h.serverId : undefined
  }))
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function asNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' ? v : fallback
}

function parseWorkspaces(raw: unknown): CachedWorkspace[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isRecord)
    .filter((w) => typeof w.id === 'string' && typeof w.name === 'string')
    .map((w) => ({ id: w.id as string, name: w.name as string }))
}

// A record with no `kind` predates database folders and is a server folder, the
// same default the renderer applies when it loads (store/app.ts).
function parseFolders(raw: unknown): CachedFolder[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isRecord)
    .filter((f) => typeof f.id === 'string' && typeof f.workspaceId === 'string' && typeof f.name === 'string')
    .filter((f) => (f.kind ?? 'server') === 'server')
    .map((f) => ({
      id: f.id as string,
      workspaceId: f.workspaceId as string,
      name: f.name as string,
      parentId: typeof f.parentId === 'string' ? f.parentId : null
    }))
}

function parseServers(raw: unknown): CachedServer[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isRecord)
    .filter((s) => typeof s.id === 'string' && typeof s.workspaceId === 'string')
    .map((s) => {
      const rdp = parseRdp(s.rdp)
      return {
        id: s.id as string,
        workspaceId: s.workspaceId as string,
        name: asString(s.name, s.host as string),
        host: asString(s.host),
        port: asNumber(s.port, 22),
        username: asString(s.username),
        auth: isSshAuth(s.auth) ? s.auth : 'key',
        ...(typeof s.rev === 'number' ? { rev: s.rev } : {}),
        os: asString(s.os, 'Linux'),
        route: parseRoute(s.route),
        vpnProfileId: typeof s.vpnProfileId === 'string' ? s.vpnProfileId : null,
        ...(rdp ? { rdp } : {}),
        ...(isValidCloudTarget(s.cloud) ? { cloud: s.cloud } : {}),
        // `=== true`, not truthy: a hand-edited "false" string must not turn it on.
        ...(s.legacyAlgorithms === true ? { legacyAlgorithms: true as const } : {})
      }
    })
}

// A cloud target is validated HERE, on the way in from disk, and not merely
// where it is used.
//
// This file is the boundary between a JSON blob anyone can edit and the code
// that turns identifiers into arguments for a real program. Checking at the
// boundary means a hand-edited or corrupted record becomes "this server has no
// cloud target" - visibly broken, nothing runs - rather than a project name
// shaped like `--flags-file=/etc/passwd` arriving at a builder that trusts it.
// The builders check again anyway; this is the cheaper place for it to fail.

// Absent, malformed, or a port that is not a port all mean the same thing: this
// server does not speak RDP. Returning a default-shaped record instead would
// offer an RDP session on every server in the fleet.
function parseRdp(raw: unknown): RdpSettings | null {
  if (!isRecord(raw)) return null
  const port = asNumber(raw.port, 3389)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    port,
    domain: typeof raw.domain === 'string' && raw.domain ? raw.domain : undefined,
    // Defaults on, matching RdpSettings: a saved record from before this field
    // existed is far more likely to be a Windows host than an xrdp one.
    nla: raw.nla !== false,
    kdcProxyUrl:
      typeof raw.kdcProxyUrl === 'string' && raw.kdcProxyUrl ? raw.kdcProxyUrl : undefined
  }
}

function isDbKind(v: unknown): v is DbKind {
  return v === 'postgres' || v === 'mysql' || v === 'mssql' || v === 'mongodb' || v === 'redis' || v === 'clickhouse'
}

function isTunnelKind(v: unknown): v is TunnelKind {
  return v === 'local' || v === 'remote' || v === 'socks'
}

function parseDatabases(raw: unknown): CachedDatabase[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isRecord)
    .filter((d) => typeof d.id === 'string' && typeof d.workspaceId === 'string')
    .map((d) => ({
      id: d.id as string,
      workspaceId: d.workspaceId as string,
      name: asString(d.name, asString(d.host)),
      kind: isDbKind(d.kind) ? d.kind : 'postgres',
      host: asString(d.host),
      port: asNumber(d.port, 0),
      username: asString(d.username),
      database: asString(d.database),
      ssl: d.ssl === true,
      ...(d.tlsVerify === false ? { tlsVerify: false } : {}),
      uri: d.uri === true,
      sshServerId: typeof d.sshServerId === 'string' ? d.sshServerId : null,
      container: typeof d.container === 'string' && d.container !== '' ? d.container : null,
      vpnProfileId: typeof d.vpnProfileId === 'string' ? d.vpnProfileId : null,
      ...(typeof d.rev === 'number' ? { rev: d.rev } : {})
    }))
}

function isVpnKind(v: unknown): v is VpnKind {
  return v === 'wireguard' || v === 'openvpn' || v === 'frp'
}

function parseVpns(raw: unknown): CachedVpn[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isRecord)
    .filter((v) => typeof v.id === 'string' && typeof v.workspaceId === 'string')
    .map((v) => {
      const spec = isRecord(v.spec) ? v.spec : {}
      const kind = isVpnKind(spec.kind) ? spec.kind : 'wireguard'
      return {
        id: v.id as string,
        workspaceId: v.workspaceId as string,
        name: asString(v.name, v.id as string),
        kind,
        // Only WireGuard carries a mode; the other two always touch the real
        // network, so reporting anything but 'system' for them would be wrong.
        mode: kind === 'wireguard' && spec.mode === 'userspace' ? 'userspace' : 'system',
        listenerCount: Array.isArray(spec.listeners) ? spec.listeners.length : 0,
        proxyCount: Array.isArray(spec.proxies) ? spec.proxies.length : 0,
        autoStart: v.autoStart === true
      }
    })
}

function isCicdProvider(v: unknown): v is CicdProvider {
  return v === 'jenkins' || v === 'gitlab' || v === 'github'
}

function parseCicdConnections(raw: unknown): CachedCicdConnection[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isRecord)
    .filter((c) => typeof c.id === 'string' && typeof c.workspaceId === 'string')
    // A connection whose provider is not one of the three is dropped rather
    // than defaulted. Defaulting would invent a provider for a record written
    // by a newer version of the app, and the bridge would then address it with
    // the wrong adapter.
    .filter((c) => isCicdProvider(c.provider))
    .map((c) => ({
      id: c.id as string,
      workspaceId: c.workspaceId as string,
      name: asString(c.name, c.id as string),
      provider: c.provider as CicdProvider,
      enabled: c.enabled !== false
    }))
}

function parseTunnels(raw: unknown): CachedTunnel[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isRecord)
    .filter((t) => typeof t.id === 'string' && typeof t.workspaceId === 'string')
    .map((t) => ({
      id: t.id as string,
      workspaceId: t.workspaceId as string,
      name: asString(t.name, t.id as string),
      kind: isTunnelKind(t.kind) ? t.kind : 'local',
      serverId: typeof t.serverId === 'string' ? t.serverId : null,
      listen: asString(t.listen),
      target: asString(t.target)
    }))
}

// Builds the same shape the renderer sends over ssh:connect/sftp:connect for
// this server, so the MCP bridge authenticates through the identical
// jump-host chain and credential resolver as an interactive session. The
// sessionId/cols/rows fields exist only to satisfy sftp.ts/metrics.ts's
// SshConnectConfig parameter type — they have no interactive terminal, so
// there is no real PTY size to report.
export function serverToSshConfig(
  server: CachedServer
): CachedHop & { hops: CachedHop[]; sessionId: string; cols: number; rows: number } {
  return {
    host: server.host,
    port: server.port,
    username: server.username,
    auth: server.auth,
    serverId: server.id,
    // Carried so a bridge caller invalidates on an edit the same way the app
    // does. Its caches are in the `mcp:` namespace and so never collide with
    // the app's, but without this they would go on answering from a
    // connection to the host the record used to name. See CachedServer.rev.
    rev: server.rev,
    hops: server.route,
    sessionId: `mcp:${server.id}`,
    cols: 80,
    rows: 24
  }
}

let workspaces: CachedWorkspace[] = []
let folders: CachedFolder[] = []
let servers: CachedServer[] = []
let databases: CachedDatabase[] = []
let tunnels: CachedTunnel[] = []
let vpns: CachedVpn[] = []
let cicdConnections: CachedCicdConnection[] = []

export function refreshMcpDataCache(data?: unknown): void {
  const raw = (data ?? loadData()) as DataShape | null
  workspaces = parseWorkspaces(raw?.workspaces)
  folders = parseFolders(raw?.folders)
  servers = parseServers(raw?.servers)
  databases = parseDatabases(raw?.databases)
  tunnels = parseTunnels(raw?.tunnels)
  vpns = parseVpns(raw?.vpns)
  cicdConnections = parseCicdConnections(raw?.cicdConnections)
}

// Same scoping rule as servers: a session only ever sees what is inside the
// workspace(s) it was granted, and never a credential.
export function listCachedDatabases(workspaceId?: string | string[]): CachedDatabase[] {
  if (!workspaceId) return databases
  const ids = Array.isArray(workspaceId) ? workspaceId : [workspaceId]
  return databases.filter((d) => ids.includes(d.workspaceId))
}

export function getCachedDatabase(id: string): CachedDatabase | null {
  return databases.find((d) => d.id === id) ?? null
}

export function listCachedTunnels(workspaceId?: string | string[]): CachedTunnel[] {
  if (!workspaceId) return tunnels
  const ids = Array.isArray(workspaceId) ? workspaceId : [workspaceId]
  return tunnels.filter((t) => ids.includes(t.workspaceId))
}

export function getCachedTunnel(id: string): CachedTunnel | null {
  return tunnels.find((t) => t.id === id) ?? null
}

export function listCachedVpns(workspaceId?: string | string[]): CachedVpn[] {
  if (!workspaceId) return vpns
  const ids = Array.isArray(workspaceId) ? workspaceId : [workspaceId]
  return vpns.filter((v) => ids.includes(v.workspaceId))
}

export function getCachedVpn(id: string): CachedVpn | null {
  return vpns.find((v) => v.id === id) ?? null
}

// Same scoping rule as everything else here: a session sees only what is
// inside the workspace(s) it was granted.
export function listCachedCicdConnections(workspaceId?: string | string[]): CachedCicdConnection[] {
  if (!workspaceId) return cicdConnections
  const ids = Array.isArray(workspaceId) ? workspaceId : [workspaceId]
  return cicdConnections.filter((c) => ids.includes(c.workspaceId))
}

export function getCachedCicdConnection(id: string): CachedCicdConnection | null {
  return cicdConnections.find((c) => c.id === id) ?? null
}

export function listCachedWorkspaces(): CachedWorkspace[] {
  return workspaces
}

/** Server folders in ONE workspace. There is deliberately no unscoped form. */
export function listCachedFolders(workspaceId: string): CachedFolder[] {
  return folders.filter((f) => f.workspaceId === workspaceId)
}

export function listCachedServers(workspaceId?: string | string[]): CachedServer[] {
  if (!workspaceId) return servers
  const ids = Array.isArray(workspaceId) ? workspaceId : [workspaceId]
  return servers.filter((s) => ids.includes(s.workspaceId))
}

export function getCachedServer(id: string): CachedServer | null {
  return servers.find((s) => s.id === id) ?? null
}

export function getCachedWorkspace(id: string): CachedWorkspace | null {
  return workspaces.find((w) => w.id === id) ?? null
}
