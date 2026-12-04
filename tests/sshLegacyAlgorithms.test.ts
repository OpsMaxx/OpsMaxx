import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { Client, Server, utils } from 'ssh2'
import type { SshHop } from '../src/shared/ssh'
import { LEGACY_SSH_ALGORITHMS } from '../src/shared/ssh'
import { fingerprint } from '../src/main/services/knownhosts'
import { legacyAlgorithmConfig, poolDisposeAll, sshExec } from '../src/main/services/ssh'

// #58: "Allow legacy algorithms" for a server that only speaks what modern
// OpenSSH disabled — the reporter's Windows Server 2003 jump host.
//
// Asserted against a real SSH server that offers ONLY the old set, because the
// claim worth testing is "it now connects", and only a handshake can say that.
// ssh2 ships a server, and it is already a dependency (see sshFreshSession).

const HOST = '127.0.0.1'

// Roughly what an SSH server from 2003 offers: nothing modern at all.
const OLD_SERVER = {
  kex: ['diffie-hellman-group1-sha1'],
  cipher: ['aes128-cbc'],
  hmac: ['hmac-sha1'],
  serverHostKey: ['ssh-rsa']
}

let server: Server
let port = 0
let clientKey = ''

function learnHostKey(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const probe = new Client()
    let seen: Buffer | null = null
    probe.on('ready', () => {
      probe.end()
      if (seen) resolve(seen)
      else reject(new Error('connected without a host key'))
    })
    probe.on('error', reject)
    probe.connect({
      host: HOST,
      port,
      username: 'ops',
      privateKey: clientKey,
      algorithms: OLD_SERVER as never,
      hostVerifier: ((key: Buffer, cb: (ok: boolean) => void) => {
        seen = Buffer.from(key)
        cb(true)
      }) as never
    })
  })
}

beforeAll(async () => {
  const pem = (): string =>
    generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
    }).privateKey
  const hostKey = pem()
  clientKey = pem()
  const allowed = utils.parseKey(clientKey)
  if (allowed instanceof Error) throw allowed

  server = new Server({ hostKeys: [hostKey], algorithms: OLD_SERVER as never }, (conn) => {
    conn.on('authentication', (ctx) => {
      if (ctx.method === 'publickey' && ctx.key.data.equals(allowed.getPublicSSH())) ctx.accept()
      else ctx.reject(['publickey'])
    })
    conn.on('ready', () => {
      conn.on('session', (accept) => {
        accept().on('exec', (acceptExec) => {
          const stream = acceptExec()
          stream.write('hello from 2003\n')
          stream.exit(0)
          stream.end()
        })
      })
    })
    // A refused handshake surfaces here; it is the expected outcome below.
    conn.on('error', () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, HOST, resolve))
  port = (server.address() as { port: number }).port

  const key = await learnHostKey()
  writeFileSync(
    join(app.getPath('userData'), 'opsmaxx-known-hosts.json'),
    JSON.stringify({
      [`${HOST}:${port}`]: { id: `${HOST}:${port}`, fingerprint: fingerprint(key), addedAt: new Date().toISOString() }
    })
  )
})

afterAll(async () => {
  poolDisposeAll()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const hop = (legacy: boolean, id: string): SshHop & { serverId: string } => ({
  serverId: id,
  host: HOST,
  port,
  username: 'ops',
  auth: 'key',
  privateKey: clientKey,
  ...(legacy ? { legacyAlgorithms: true } : {})
})

describe('a server that only speaks algorithms modern OpenSSH disabled', () => {
  it('is refused by default, as it always was', async () => {
    const r = await sshExec(hop(false, 'legacy-off'), 'true', 10_000, false)
    expect(r.ok).toBe(false)
  })

  it('connects once the server is marked "Allow legacy algorithms"', async () => {
    const r = await sshExec(hop(true, 'legacy-on'), 'true', 10_000, false)
    expect(r.error).toBeUndefined()
    expect(r.stdout).toContain('hello from 2003')
  })
})

describe('what the legacy setting offers', () => {
  // Appended, never substituted: a modern server must still get a modern
  // algorithm, which only holds if the defaults stay first in every list.
  it('appends to every list rather than replacing it', () => {
    const cfg = legacyAlgorithmConfig() as Record<string, unknown>
    for (const [list, value] of Object.entries(cfg)) {
      expect(Object.keys(value as object), list).toEqual(['append'])
    }
  })

  it('names only algorithms ssh2 implements, so turning it on cannot break a connect', async () => {
    const { SUPPORTED_KEX, SUPPORTED_CIPHER, SUPPORTED_MAC, SUPPORTED_SERVER_HOST_KEY } = await import(
      'ssh2/lib/protocol/constants.js' as string
    )
    for (const a of LEGACY_SSH_ALGORITHMS.kex) expect(SUPPORTED_KEX).toContain(a)
    for (const a of LEGACY_SSH_ALGORITHMS.cipher) expect(SUPPORTED_CIPHER).toContain(a)
    for (const a of LEGACY_SSH_ALGORITHMS.hmac) expect(SUPPORTED_MAC).toContain(a)
    for (const a of LEGACY_SSH_ALGORITHMS.serverHostKey) expect(SUPPORTED_SERVER_HOST_KEY).toContain(a)
  })
})

describe('which hops get the legacy set', () => {
  // The reporter's shape: an old jump host in front of a modern server. Each
  // hop reads its OWN saved record, so the old one does not drag the new one
  // down with it, and only a saved record (or the form's Test) can turn it on.
  it('marks each hop from its own saved server, and nothing else', async () => {
    const { refreshMcpDataCache } = await import('../src/main/services/mcpDataCache')
    const { preparedSshTarget } = await import('../src/main/services/vpn/transport')
    const record = (id: string, legacyAlgorithms?: unknown): Record<string, unknown> => ({
      id,
      workspaceId: 'w',
      name: id,
      host: `${id}.example`,
      port: 22,
      username: 'ops',
      auth: 'key',
      route: [],
      ...(legacyAlgorithms === undefined ? {} : { legacyAlgorithms })
    })
    refreshMcpDataCache({
      servers: [record('old-jump', true), record('modern'), record('hand-edited', 'true')]
    })

    const out = preparedSshTarget({
      serverId: 'modern',
      host: 'modern.example',
      port: 22,
      username: 'ops',
      auth: 'key',
      hops: [
        { serverId: 'old-jump', host: 'old-jump.example', port: 22, username: 'ops', auth: 'key' } as SshHop
      ]
    } as SshHop & { serverId: string; hops: SshHop[] })
    expect(out.legacyAlgorithms).toBeUndefined()
    expect(out.hops?.[0].legacyAlgorithms).toBe(true)

    // A string "true" from a hand-edited data file is not a yes.
    const edited = preparedSshTarget({
      serverId: 'hand-edited',
      host: 'h',
      port: 22,
      username: 'ops',
      auth: 'key'
    } as SshHop & { serverId: string })
    expect(edited.legacyAlgorithms).toBeUndefined()
  })
})
