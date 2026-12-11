import type { DbConnectConfig, DbInfo, DbKind, DbQueryResult, DbTestResult } from '../../shared/db'

export interface Conn {
  kind: DbKind
  client: any
  close: () => Promise<void>
  /** The record revision this client was built from. See DatabaseConn.rev. */
  rev?: number
}

const conns = new Map<string, Conn>()

// Replace the host:port in a connection string, preserving credentials and
// everything after the authority.
// A JDBC prefix (`jdbc:clickhouse://`, `jdbc:clickhouse:https://`) is part of
// the scheme here. Without it the string would match nothing, and a tunnel
// would be skipped rather than used.
function rewriteUriHost(uri: string, host: string, port: number): string {
  const m = /^((?:jdbc:(?:[a-z][a-z0-9+.-]*:)?)?[a-z][a-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/i.exec(uri)
  if (!m) return uri
  const at = m[2].lastIndexOf('@')
  const creds = at === -1 ? '' : m[2].slice(0, at + 1)
  return `${m[1]}${creds}${host}:${port}${m[3]}`
}

function uriEndpoint(uri: string): { host: string; port: number } | null {
  const m = /^(?:jdbc:(?:[a-z][a-z0-9+.-]*:)?)?[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(uri)
  if (!m) return null
  const authority = m[1].slice(m[1].lastIndexOf('@') + 1)
  const host = authority.split(',')[0] // first host of a replica-set list
  const i = host.lastIndexOf(':')
  if (i === -1) return { host, port: 0 }
  return { host: host.slice(0, i), port: Number(host.slice(i + 1)) || 0 }
}

const DEFAULT_PORT: Record<DbKind, number> = {
  postgres: 5432,
  mysql: 3306,
  mssql: 1433,
  mongodb: 27017,
  redis: 6379,
  clickhouse: 8123
}

/**
 * How long to wait for a database to answer before calling it unreachable.
 *
 * Long enough for a busy server on a slow link, short enough that somebody
 * watching the window learns something. The number matters most for MongoDB,
 * whose driver otherwise waits thirty seconds to select a server and gives no
 * indication it is doing so.
 */
const DB_CONNECT_TIMEOUT_MS = 10_000

// Open the SSH forward (when configured) and hand the driver a config pointed
// at the local end of it.
/**
 * Who is asking, which decides whether a bastion may put a dialog on screen.
 *
 * Defaults to false everywhere below, because the two callers that are NOT a
 * person -- the MCP bridge's database tools and the hourly size sampler -- are
 * the ones a wrong default actually harms: a verification-code dialog out of a
 * background read is attached to nothing anybody did, and unanswered it costs
 * the host a failed authentication. The IPC handlers, which exist because
 * somebody clicked, pass true.
 *
 * It is nearly free now that the forward is pooled: an unattended read joins
 * the bastion a terminal has already authenticated and never reaches a prompt
 * at all. It matters when nothing is open, which is where the refusal ssh.ts
 * already writes -- connect once from a terminal tab -- is the right answer.
 */
async function build(cfg: DbConnectConfig, allowPrompt = false): Promise<Conn> {
  // A VPN wraps everything else: if the database is behind one, even the
  // bastion is only reachable once the tunnel is up. Bringing it up here, and
  // waiting, is also what stops the failure surfacing downstream as an
  // unexplained connect timeout.
  if (cfg.vpnProfileId) return buildOverVpn(cfg, allowPrompt)
  if (cfg.container && !cfg.uri) return buildInContainer(cfg, allowPrompt)
  if (!cfg.ssh) return buildDriver(cfg)

  if (cfg.uri && /^mongodb\+srv:/i.test(cfg.uri)) {
    throw new Error(
      'mongodb+srv:// resolves several servers via DNS and cannot be tunnelled. Use the server/port fields, or a plain mongodb:// string.'
    )
  }

  const from = cfg.uri ? uriEndpoint(cfg.uri) : null
  const targetHost = from?.host || cfg.host
  const targetPort = from?.port || cfg.port || DEFAULT_PORT[cfg.kind]
  if (!targetHost) throw new Error('No database server to tunnel to.')

  const { openEphemeralForward } = await import('./tunnel')
  const fwd = await openEphemeralForward(cfg.ssh, targetHost, targetPort, allowPrompt)
  try {
    const conn = await buildDriver({
      ...cfg,
      host: '127.0.0.1',
      port: fwd.port,
      uri: cfg.uri ? rewriteUriHost(cfg.uri, '127.0.0.1', fwd.port) : undefined,
      tlsServername: cfg.tlsServername ?? targetHost
    })
    const inner = conn.close
    return {
      ...conn,
      close: async () => {
        try {
          await inner()
        } finally {
          fwd.close()
        }
      }
    }
  } catch (err) {
    fwd.close()
    throw err
  }
}

// Reach a database in a Docker container that publishes no port.
//
// The name is looked up where the container runs: on the SSH server, or on
// this computer when there is none. Over SSH the server opens the hop to the
// container's address, which it can always reach -- it is on every bridge
// network it hosts. Locally that is true on Linux and not under Docker Desktop
// or rootless Docker, so a local address that does not answer goes through
// the relay in services/dockerDb.ts instead.
async function buildInContainer(cfg: DbConnectConfig, allowPrompt: boolean): Promise<Conn> {
  const { resolveDbContainer, canReach, openContainerRelay } = await import('./dockerDb')
  const { LOCAL_TARGET } = await import('../../shared/execTarget')
  const addr = await resolveDbContainer(cfg.ssh ?? LOCAL_TARGET, cfg.container as string, allowPrompt)
  const port = cfg.port || DEFAULT_PORT[cfg.kind]
  const direct: DbConnectConfig = { ...cfg, container: undefined, host: addr.ip, port }
  if (cfg.ssh || (await canReach(addr.ip, port))) return build(direct, allowPrompt)

  const relay = await openContainerRelay(addr.network, addr.ip, port)
  try {
    const conn = await buildDriver({ ...direct, host: '127.0.0.1', port: relay.port })
    const inner = conn.close
    return {
      ...conn,
      close: async () => {
        try {
          await inner()
        } finally {
          relay.close()
        }
      }
    }
  } catch (err) {
    relay.close()
    throw err
  }
}

// Reach the database through a VPN profile.
//
// In userspace mode the tunnel has no OS route, so we ask the driver for an
// ephemeral 127.0.0.1 listener into it and point the database driver at that.
// The shape is deliberately identical to openEphemeralForward's, which is why
// the close-wrapping below is the same code as the SSH branch — no database
// driver has to learn what a VPN is.
//
// In system mode there is a real route already and openForward is absent; the
// driver connects directly and the only thing this branch contributes is
// making sure the tunnel is actually up first.
async function buildOverVpn(cfg: DbConnectConfig, allowPrompt = false): Promise<Conn> {
  const { vpnOpenForward, vpnStart } = await import('./vpn/manager')
  const vpnId = cfg.vpnProfileId as string

  if (cfg.uri && /^mongodb\+srv:/i.test(cfg.uri)) {
    throw new Error(
      'mongodb+srv:// resolves several servers via DNS and cannot be tunnelled. Use the server/port fields, or a plain mongodb:// string.'
    )
  }

  // `allowPrompt` false is an agent's query or a background check: it may use
  // a tunnel that starts silently, but never raise an OpenVPN or administrator
  // prompt nobody asked for. See `vpnStart`.
  const started = await vpnStart(vpnId, { attended: allowPrompt })
  if (!started.ok) {
    // Surface the VPN's own words. A downstream ETIMEDOUT tells the user
    // nothing about the fact that their tunnel never came up.
    throw new Error(started.error ?? 'The VPN for this database could not be started.')
  }

  const from = cfg.uri ? uriEndpoint(cfg.uri) : null
  const dbHost = from?.host || cfg.host
  const dbPort = from?.port || cfg.port || DEFAULT_PORT[cfg.kind]
  if (!dbHost) throw new Error('No database server to connect to.')

  // With a bastion as well, the VPN carries the *bastion*, not the database:
  // the SSH hop is what is on the far network, and the database is reached
  // from there as it always was. Forwarding straight to the database instead
  // would quietly bypass the bastion the user configured.
  const targetHost = cfg.ssh ? cfg.ssh.host : dbHost
  const targetPort = cfg.ssh ? cfg.ssh.port : dbPort

  let fwd: { port: number; close: () => void } | null = null
  try {
    fwd = await vpnOpenForward(vpnId, targetHost, targetPort, {
      kind: 'database',
      id: cfg.id,
      name: cfg.name ?? dbHost
    })
  } catch (err) {
    // System mode reports `unsupported` because there is nothing to forward —
    // the route already exists, so fall through to a direct connection. Any
    // other failure is real.
    const code = (err as { code?: string }).code
    if (code !== 'unsupported') throw err
  }

  if (!fwd) {
    // System mode. Still register as a dependent so stopping the VPN knows it
    // would disconnect this session.
    const { registerVpnConsumer } = await import('./vpn/dependencies')
    const release = registerVpnConsumer(vpnId, {
      kind: 'database',
      id: cfg.id,
      name: cfg.name ?? dbHost
    })
    // Back through build(), not straight to buildDriver(): a bastion still has
    // to be dialled, it just reaches its host over a route that now exists.
    const conn = await build({ ...cfg, vpnProfileId: undefined }, allowPrompt)
    const inner = conn.close
    return {
      ...conn,
      close: async () => {
        try {
          await inner()
        } finally {
          release()
        }
      }
    }
  }

  const local = fwd
  try {
    // With a bastion, hand the SSH path a hop pointed at the loopback end of
    // the VPN forward. Everything downstream — the SSH forward, the driver —
    // is byte-for-byte the code that runs without a VPN, which is the point:
    // one transport was inserted underneath, and nothing else had to know.
    const inner = cfg.ssh
      ? {
          ...cfg,
          vpnProfileId: undefined,
          ssh: {
            ...cfg.ssh,
            host: '127.0.0.1',
            port: local.port,
            /**
             * Two things the pool needs, now that this hop reaches it.
             *
             * `poolTag` because a hop carrying a `serverId` keys on that id
             * alone — so without it this loopback-rewritten bastion and a
             * DIRECT connection to the same bastion would share one pool entry,
             * and whichever was dialled first would decide which network the
             * other one's bytes went over. It names the VPN, never the
             * ephemeral port, or the key would never repeat and the pool would
             * never hit. Same rule, and same wording, as acquire's own rewrite.
             *
             * `vpnProfileId` cleared because this tunnel is already the one
             * carrying us: the bastion's own profile, if it has one, must not
             * be opened a second time underneath a forward that has already
             * arrived at it.
             */
            poolTag: `fwd:${vpnId}`,
            vpnProfileId: undefined
          }
        }
      : {
          ...cfg,
          vpnProfileId: undefined,
          host: '127.0.0.1',
          port: local.port,
          uri: cfg.uri ? rewriteUriHost(cfg.uri, '127.0.0.1', local.port) : undefined,
          tlsServername: cfg.tlsServername ?? dbHost
        }

    const conn = await build(inner)
    const innerClose = conn.close
    return {
      ...conn,
      close: async () => {
        try {
          await innerClose()
        } finally {
          local.close()
        }
      }
    }
  } catch (err) {
    local.close()
    throw err
  }
}

async function buildDriver(cfg: DbConnectConfig): Promise<Conn> {
  const { kind, host, port, username, password, database, ssl, uri } = cfg
  switch (kind) {
    case 'postgres': {
      const { Client } = await import('pg')
      const c = uri
        ? new Client({ connectionString: uri, ssl: ssl ? { rejectUnauthorized: false } : undefined })
        : new Client({ host, port, user: username, password, database: database || undefined, ssl: ssl ? { rejectUnauthorized: false } : undefined })
      await c.connect()
      return { kind, client: c, close: () => c.end() }
    }
    case 'mysql': {
      const mysql = await import('mysql2/promise')
      const c = uri
        ? await mysql.createConnection(uri)
        : await mysql.createConnection({ host, port, user: username, password, database: database || undefined, ssl: ssl ? {} : undefined })
      return { kind, client: c, close: async () => void c.end() }
    }
    case 'mssql': {
      // mssql is CJS with no detectable named exports, so under ESM its API
      // lands on `default`. Without this, `new sql.ConnectionPool()` throws
      // "sql.ConnectionPool is not a constructor".
      const mod: any = await import('mssql')
      const sql: any = mod.default ?? mod
      const pool = uri
        ? await new sql.ConnectionPool(uri).connect()
        : await new sql.ConnectionPool({
            server: host,
            port,
            user: username,
            password,
            database: database || undefined,
            options: { encrypt: ssl ?? true, trustServerCertificate: true }
          }).connect()
      return { kind, client: pool, close: () => pool.close() }
    }
    case 'mongodb': {
      const { MongoClient } = await import('mongodb')
      const auth = username ? `${encodeURIComponent(username)}:${encodeURIComponent(password ?? '')}@` : ''
      const url = uri || `mongodb://${auth}${host}:${port}/${database || 'admin'}`
      // Bounded, because the driver's own defaults are not bounded in any sense
      // a person waiting at a screen would recognise: serverSelectionTimeoutMS
      // defaults to THIRTY SECONDS, and against an unreachable host the whole
      // window sat on a spinner for all of it with no other sign of life. Every
      // other driver here brings a timeout of its own; this one had to be told.
      const c = new MongoClient(url, {
        serverSelectionTimeoutMS: DB_CONNECT_TIMEOUT_MS,
        connectTimeoutMS: DB_CONNECT_TIMEOUT_MS
      })
      await c.connect()
      return { kind, client: c, close: () => c.close() }
    }
    case 'redis': {
      const Redis = (await import('ioredis')).default
      const c = uri
        ? new Redis(uri, { lazyConnect: true, maxRetriesPerRequest: 1 })
        : new Redis({ host, port, username: username || undefined, password: password || undefined, lazyConnect: true, maxRetriesPerRequest: 1 })
      await c.connect()
      return { kind, client: c, close: async () => void c.quit() }
    }
    case 'clickhouse': {
      const { createClient } = await import('@clickhouse/client')
      const parsed = clickhouseUrl(uri || `${ssl ? 'https' : 'http'}://${host}:${port}`)
      // The client lets a URL's path override the `database` option, so a
      // database chosen later -- `\c other` in the shell -- has to go into the
      // path or it would be silently ignored.
      if (uri && database) parsed.pathname = '/' + encodeURIComponent(database)
      const url = parsed.toString()
      // Our own agent only for TLS, and only to say two things the client has no
      // option for: which name to present and check the certificate against --
      // the real host, even when a tunnel has us dialling 127.0.0.1, which is
      // also what ClickHouse Cloud routes on -- and whether to check it at all.
      //
      // Checked against the OS trust store as well as Node's bundled roots: a
      // server behind a company CA the machine already trusts would otherwise
      // fail here, and the only way past it would be switching the check off.
      const verify = cfg.tlsVerify !== false
      let agent: import('node:https').Agent | undefined
      if (/^https:/i.test(url)) {
        const { getCACertificates } = await import('node:tls')
        agent = new (await import('node:https')).Agent({
          keepAlive: true,
          servername: cfg.tlsServername ?? parsed.hostname,
          rejectUnauthorized: verify,
          ca: verify ? [...new Set([...getCACertificates('default'), ...getCACertificates('system')])] : undefined
        })
      }
      const make = (): ReturnType<typeof createClient> => {
        try {
          return createClient(opts)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (/Unknown URL parameters/i.test(msg)) {
            throw new Error(`${msg}. The ClickHouse HTTP client takes none of these; remove them from the connection string.`, { cause: err })
          }
          throw err
        }
      }
      const opts = {
        url,
        // A URL carries its own credentials and database; the client reads them
        // from it, and passing the discrete fields as well would override them.
        ...(uri ? {} : { username: username || 'default', password: password ?? '', database: database || undefined }),
        // Per request, and analytics queries run for minutes; the client's own
        // 30s default would cut them off while the server carried on. The
        // other engines set no query timeout at all.
        // ponytail: fixed 15 min, a per-connection setting if someone needs longer.
        request_timeout: 15 * 60_000,
        ...(agent ? { http_agent: agent, set_basic_auth_header: true } : {})
      }
      const c = make()
      // The plain ping hits /ping, which answers without authenticating, so a
      // wrong password would pass it. A SELECT has to log in.
      const ping = await c.ping({ select: true, abort_signal: AbortSignal.timeout(DB_CONNECT_TIMEOUT_MS) })
      if (!ping.success) {
        await c.close()
        throw ping.error
      }
      return { kind, client: c, close: () => c.close() }
    }
  }
}

/**
 * A connection of one's own, outside the cache.
 *
 * `ensure()` below hands every caller the SAME client object per connection id:
 * the query editor, the shell and the operations panel all share it. That is
 * right for the things a user drives, and wrong for anything that configures a
 * session or can fail inside someone else's transaction:
 *
 *  * `SET statement_timeout = 8000` is a SESSION setting with no reset. Set on
 *    the shared client it survives until db:close, so an operator who opened
 *    Operations once got `canceling statement due to statement timeout` on a
 *    thirty-second report in the query tab, on a connection they never
 *    configured, with nothing on screen explaining it.
 *  * A question that raises 42501 ABORTS the surrounding transaction. The
 *    operations panel promises "nothing on this page changes the server"; run
 *    on the shared client, one denied read rolls back the `BEGIN; UPDATE …` the
 *    operator had open and had not committed.
 *
 * The caller owns what comes back and must close() it. That also tears down the
 * SSH or VPN forward it opened, because the close() build() returns is wrapped.
 */
export async function openTransient(cfg: DbConnectConfig, allowPrompt = false): Promise<Conn> {
  return build(cfg, allowPrompt)
}

export async function ensure(cfg: DbConnectConfig, allowPrompt = false): Promise<Conn> {
  const existing = conns.get(cfg.id)
  // The key is the database id, so it outlives an edit that makes this client
  // wrong, and the cfg the caller built was discarded on every hit. `rev` is
  // what tells the two apart: without it, correcting a host, port, username or
  // password and re-running the query went on answering from the connection
  // to the database the record used to name.
  if (existing && existing.rev === cfg.rev) return existing
  if (existing) await dbClose(cfg.id)
  const conn = await build(cfg, allowPrompt)
  conns.set(cfg.id, { ...conn, rev: cfg.rev })
  return conn
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// The MongoDB database to operate on: explicit field wins, else the db in the
// connection string, else the driver default.
export function mongoDbName(cfg: DbConnectConfig): string | undefined {
  if (cfg.database) return cfg.database
  const m = cfg.uri?.match(/mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/i)
  return m?.[1] ? decodeURIComponent(m[1]) : undefined
}

/** ClickHouse statements that return rows, and so can be asked for them as JSON. */
const CH_ROWS = /^(select|with|show|describe|desc|explain|exists|check)\b/i
const CH_MAX_ROWS = 10_000
/** Leading comments and parentheses, which say nothing about what a statement is. */
const CH_LEAD = /^(?:\s+|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()+/
/** A trailing FORMAT clause. Strings and comments are not parsed, so a literal
 *  ending in "format x" trips it -- a clear refusal, never a wrong result. */
const CH_OWN_FORMAT = /\bformat\s+\w+\s*$/i

/** How ClickHouse writes an error into a result it has already started. */
const CH_EXCEPTION = /^Code: \d+\. DB::Exception: [\s\S]*\(version [^()]*(?:\([^()]*\))?\)$/

/**
 * A connection string as other ClickHouse tools write it, as the URL the HTTP
 * client takes. JDBC's `jdbc:clickhouse://` and `jdbc:ch://` are HTTP too, and
 * spell TLS, the database and the login as parameters -- which the client knows
 * none of, and would refuse the whole string over.
 */
export function clickhouseUrl(raw: string): URL {
  const s = raw.trim()
  const native = /^(clickhouse|tcp):\/\//i.exec(s)
  if (native) {
    throw new Error(
      `${native[1]}:// is ClickHouse's native protocol (port 9000), which OpsMaxx does not speak. Use the HTTP interface: http://host:8123, or https://host:8443 with TLS.`
    )
  }
  const jdbc = /^jdbc:(?:clickhouse|ch):(?:(https?):)?\/\//i.exec(s)
  const http = jdbc ? `${jdbc[1] ?? 'http'}://${s.slice(jdbc[0].length)}` : s
  if (!/^https?:\/\/[^/?#]/i.test(http)) {
    throw new Error('A ClickHouse connection string is an http:// or https:// URL to the HTTP interface, e.g. https://user:pass@host:8443/default.')
  }
  const url = new URL(http)
  const p = url.searchParams
  const yes = (k: string): boolean => /^(1|true|yes)$/i.test(p.get(k) ?? '')
  if (yes('ssl') || yes('secure')) url.protocol = 'https:'
  const db = p.get('database') ?? p.get('db')
  if (db && (url.pathname === '' || url.pathname === '/')) url.pathname = '/' + encodeURIComponent(db)
  const user = p.get('user') ?? p.get('username')
  if (user && !url.username) url.username = encodeURIComponent(user)
  const pass = p.get('password')
  if (pass && !url.password) url.password = encodeURIComponent(pass)
  for (const k of ['ssl', 'secure', 'database', 'db', 'user', 'username', 'password']) p.delete(k)
  return url
}

/**
 * One server session per connection, so a temporary table, a SET or a USE
 * lasts past the statement that made it, as it does in clickhouse-client.
 *
 * The editor, the shell and the operations panel share one client (see
 * ensure()), and ClickHouse refuses a second statement in a session that is
 * still busy, so statements in it take turns. The sidebar's reads stay outside
 * the session and run alongside.
 *
 * ponytail: per-connection queue; a slow query holds up the shell behind it,
 * which is what one clickhouse-client window does too.
 */
const chSessions = new WeakMap<object, { id: string; queue: Promise<unknown> }>()

async function chInSession<T>(client: object, run: (session: string) => Promise<T>): Promise<T> {
  let s = chSessions.get(client)
  if (!s) chSessions.set(client, (s = { id: (await import('node:crypto')).randomUUID(), queue: Promise.resolve() }))
  const id = s.id
  const next = s.queue.then(async () => {
    // A capped read closes its request early, and the server holds the
    // session until it notices -- at its next block, so briefly.
    for (let i = 0; ; i++) {
      try {
        return await run(id)
      } catch (err) {
        const locked = /SESSION_IS_LOCKED|locked by a concurrent client/i.test(`${(err as { type?: string })?.type} ${(err as Error)?.message}`)
        if (!locked || i >= 30) throw err
        await new Promise((r) => setTimeout(r, 100))
      }
    }
  })
  s.queue = next.catch(() => undefined)
  return next
}

async function chStatement(client: any, text: string, session: string): Promise<Omit<DbQueryResult, 'elapsedMs'>> {
  const sql = text.trim().replace(/;\s*$/, '')
  const head = sql.replace(CH_LEAD, '')
  // An hour idle before the server forgets the session -- its usual ceiling.
  // Not a setting, so a readonly = 1 user may still send it.
  const inSession = { session_id: session, clickhouse_settings: { session_timeout: 3600 } as Record<string, unknown> }
  // Only a statement that returns rows can take the FORMAT clause the client
  // appends to query(); INSERT, CREATE and the rest go through command().
  if (!CH_ROWS.test(head)) {
    await client.command({ query: sql, ...inSession })
    return { ok: true, kind: 'message', message: 'OK' }
  }
  if (CH_OWN_FORMAT.test(sql)) {
    throw new Error('Leave out the FORMAT clause: results come back as a table here, and ClickHouse takes only one.')
  }
  // Capped here, by reading no further, rather than with max_result_rows:
  // a user on readonly = 1 may not change any setting, and would have had
  // every SELECT refused. Stopping the read closes the request, and the
  // server abandons the query at its next write.
  const rs = await client.query({ query: sql, format: 'JSONCompactEachRowWithNamesAndTypes', ...inSession })
  let columns: string[] = []
  let types: string[] = []
  const rows: unknown[][] = []
  let seen = 0
  let capped = false
  try {
    read: for await (const batch of rs.stream()) {
      for (const row of batch as { text: string; json<T>(): T }[]) {
        let v: unknown[]
        try {
          v = row.json<unknown[]>()
        } catch {
          // Newer servers mark an error after the first rows with a tag line
          // rather than in the format; either way it is not a row.
          throw new Error(row.text.trim())
        }
        if (seen === 0) columns = v as string[]
        else if (seen === 1) types = v as string[]
        else if (rows.length === CH_MAX_ROWS) {
          capped = true
          break read
        } else {
          // Before 25.x an error after the first rows is written in the output
          // format itself: a one-element row holding the message, and always
          // the last thing in the body. A row of the wrong shape cannot be
          // data; one that fits a lone String column is judged once nothing
          // follows it.
          const suspect = v.length === 1 && typeof v[0] === 'string' && CH_EXCEPTION.test(v[0])
          if (suspect && !(columns.length === 1 && /String/.test(types[0] ?? ''))) throw new Error(v[0] as string)
          rows.push(v)
        }
        seen++
      }
    }
  } finally {
    rs.close()
  }
  const last = rows[rows.length - 1]
  if (!capped && last && last.length === 1 && typeof last[0] === 'string' && CH_EXCEPTION.test(last[0])) throw new Error(last[0])
  return {
    ok: true,
    kind: 'rows',
    columns,
    rows,
    rowCount: rows.length,
    message: capped ? `First ${CH_MAX_ROWS} rows; there are more. Add a LIMIT or a WHERE to see the rest.` : `${rows.length} row(s)`
  }
}

async function chRows(client: any, query: string): Promise<Record<string, unknown>[]> {
  const res = await client.query({ query, format: 'JSONEachRow' })
  return (await res.json()) as Record<string, unknown>[]
}

export async function dbTest(cfg: DbConnectConfig): Promise<DbTestResult> {
  try {
    // Somebody pressed Test connection; nothing else reaches this.
    const conn = await build(cfg, true)
    let version = ''
    try {
      if (cfg.kind === 'postgres') version = (await conn.client.query('SELECT version()')).rows[0].version
      else if (cfg.kind === 'mysql') version = (await conn.client.query('SELECT VERSION() v'))[0][0].v
      else if (cfg.kind === 'mssql') version = (await conn.client.request().query('SELECT @@VERSION v')).recordset[0].v
      else if (cfg.kind === 'redis') version = 'Redis ' + (await conn.client.info('server')).match(/redis_version:([^\r\n]+)/)?.[1]
      else if (cfg.kind === 'mongodb') version = 'MongoDB ' + (await conn.client.db().admin().serverInfo()).version
      else if (cfg.kind === 'clickhouse') version = 'ClickHouse ' + (await chRows(conn.client, 'SELECT version() v'))[0].v
    } catch {
      /* version optional */
    }
    await conn.close()
    return { ok: true, version: (version || '').trim() }
  } catch (err) {
    return { ok: false, error: msg(err) }
  }
}

// Tokenize a redis command line respecting simple quotes.
function tokenize(line: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

export async function dbQuery(
  cfg: DbConnectConfig,
  text: string,
  allowPrompt = false
): Promise<DbQueryResult> {
  const started = Date.now()
  try {
    const conn = await ensure(cfg, allowPrompt)
    const elapsed = (): number => Date.now() - started

    if (cfg.kind === 'postgres') {
      const res = await conn.client.query(text)
      const columns = (res.fields ?? []).map((f: any) => f.name)
      const rows = (res.rows ?? []).map((r: any) => columns.map((c: string) => r[c]))
      return { ok: true, kind: columns.length ? 'rows' : 'message', columns, rows, rowCount: res.rowCount, message: `${res.rowCount ?? 0} row(s)`, elapsedMs: elapsed() }
    }
    if (cfg.kind === 'mysql') {
      const [rows, fields] = await conn.client.query(text)
      if (Array.isArray(rows) && fields) {
        const columns = (fields as any[]).map((f) => f.name)
        return { ok: true, kind: 'rows', columns, rows: (rows as any[]).map((r) => columns.map((c) => r[c])), rowCount: (rows as any[]).length, elapsedMs: elapsed() }
      }
      return { ok: true, kind: 'message', message: JSON.stringify(rows), elapsedMs: elapsed() }
    }
    if (cfg.kind === 'mssql') {
      const res = await conn.client.request().query(text)
      const rec = res.recordset
      if (rec && rec.columns) {
        const columns = Object.keys(rec.columns)
        return { ok: true, kind: 'rows', columns, rows: rec.map((r: any) => columns.map((c) => r[c])), rowCount: rec.length, elapsedMs: elapsed() }
      }
      return { ok: true, kind: 'message', message: `${res.rowsAffected?.[0] ?? 0} row(s) affected`, elapsedMs: elapsed() }
    }
    if (cfg.kind === 'clickhouse') {
      const r = await chInSession(conn.client, (session) => chStatement(conn.client, text, session))
      return { ...r, elapsedMs: elapsed() }
    }
    if (cfg.kind === 'mongodb') {
      const command = JSON.parse(text)
      const db = conn.client.db(mongoDbName(cfg))
      const raw = await db.command(command)
      // Unwrap find/aggregate cursors so the user sees their documents directly
      // instead of a { cursor: { firstBatch: [...] } } wrapper.
      const batch = raw?.cursor?.firstBatch
      if (Array.isArray(batch)) {
        return { ok: true, kind: 'json', json: batch, rowCount: batch.length, message: `${batch.length} document(s)`, elapsedMs: elapsed() }
      }
      return { ok: true, kind: 'json', json: raw, elapsedMs: elapsed() }
    }
    // redis
    const args = tokenize(text)
    if (args.length === 0) return { ok: false, error: 'Empty command' }
    const reply = await conn.client.call(args[0], ...args.slice(1))
    return { ok: true, kind: 'value', json: reply, elapsedMs: elapsed() }
  } catch (err) {
    return { ok: false, error: msg(err), elapsedMs: Date.now() - started }
  }
}

export async function dbInfo(cfg: DbConnectConfig): Promise<DbInfo> {
  try {
    // The schema tree, drawn because somebody opened a database.
    const conn = await ensure(cfg, true)
    if (cfg.kind === 'postgres') {
      const dbs = (await conn.client.query('SELECT datname FROM pg_database WHERE datistemplate=false ORDER BY 1')).rows.map((r: any) => r.datname)
      const tables = (await conn.client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1")).rows.map((r: any) => r.tablename)
      return { ok: true, databases: dbs, tables }
    }
    if (cfg.kind === 'mysql') {
      const [dbs] = await conn.client.query('SHOW DATABASES')
      const [tables] = await conn.client.query('SHOW TABLES')
      return { ok: true, databases: (dbs as any[]).map((r) => Object.values(r)[0] as string), tables: (tables as any[]).map((r) => Object.values(r)[0] as string) }
    }
    if (cfg.kind === 'mssql') {
      const dbs = (await conn.client.request().query('SELECT name FROM sys.databases ORDER BY name')).recordset.map((r: any) => r.name)
      const tables = (await conn.client.request().query('SELECT name FROM sys.tables ORDER BY name')).recordset.map((r: any) => r.name)
      return { ok: true, databases: dbs, tables }
    }
    if (cfg.kind === 'mongodb') {
      // A read-only user may lack listDatabases on admin — degrade gracefully
      // and still return the selected database's collections.
      let databases: string[] = []
      try {
        const res = await conn.client.db().admin().listDatabases({ nameOnly: true })
        databases = (res.databases ?? []).map((d: any) => d.name).sort((a: string, b: string) => a.localeCompare(b))
      } catch {
        /* listDatabases not permitted */
      }
      // Never drop the database the user is actually pointed at, even when the
      // server only reported the ones this user is authorized on.
      const current = mongoDbName(cfg)
      if (current && !databases.includes(current)) databases = [current, ...databases]
      let tables: string[] = []
      try {
        tables = (await conn.client.db(mongoDbName(cfg)).listCollections().toArray()).map((c: any) => c.name)
      } catch {
        /* listCollections not permitted for this db */
      }
      return { ok: true, databases, tables }
    }
    if (cfg.kind === 'clickhouse') {
      const databases = (await chRows(conn.client, 'SHOW DATABASES')).map((r) => String(r.name))
      const tables = (await chRows(conn.client, 'SHOW TABLES')).map((r) => String(r.name))
      return { ok: true, databases, tables }
    }
    // redis
    return { ok: true, databases: [], tables: [] }
  } catch (err) {
    return { ok: false, error: msg(err) }
  }
}

export async function dbClose(id: string): Promise<void> {
  const c = conns.get(id)
  if (!c) return
  try {
    await c.close()
  } catch {
    /* ignore */
  }
  conns.delete(id)
}

export function dbDisposeAll(): void {
  for (const id of [...conns.keys()]) void dbClose(id)
}
