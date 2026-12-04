import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * An unattended caller must not start a VPN that prompts.
 *
 * Reported on Windows with an OpenVPN profile: pressing Cancel on the UAC
 * prompt or the credential prompt brought the prompts straight back. The
 * metrics sampler behind the Monitor panel runs with `allowPrompt: false`, but
 * the VPN dial ignored the flag and called `vpnStart`, so every tick after a
 * cancelled start began a new one — another administrator prompt, another
 * username and password prompt — with nobody having asked for it.
 */

const vpnStart = vi.fn(async () => ({ ok: true }))
const vpnStatus = vi.fn(() => ({ state: 'connected' }))
const vpnOpenForward = vi.fn(async () => ({ port: 1, close: () => {} }))
vi.mock('../src/main/services/vpn/manager', () => ({ vpnStart, vpnStatus, vpnOpenForward }))

const { sshExec, acquire } = await import('../src/main/services/ssh')
const { VPN_NEEDS_PERSON } = await import('../src/shared/ssh')

const cfg = {
  host: '10.0.0.5',
  port: 22,
  username: 'root',
  auth: 'password',
  password: 'x',
  vpnProfileId: 'ovpn-1',
  serverName: 'vm8'
} as never

describe('a background check against a server behind a VPN', () => {
  beforeEach(() => {
    vpnStart.mockClear()
    vpnOpenForward.mockClear()
  })

  // Whether that start is then refused is the manager's call — it depends on
  // the profile; see "a start nobody is watching" in tests/vpnManager.test.ts.
  it('starts the VPN as unattended', async () => {
    await sshExec(cfg, 'true', 2_000, false)
    expect(vpnStart).toHaveBeenCalledWith('ovpn-1', { attended: false })
  })

  it('reports the refusal instead of connecting', async () => {
    vpnStart.mockResolvedValueOnce({ ok: false, error: 'The VPN "office" is not connected.' } as never)
    const r = await sshExec(cfg, 'true', 2_000, false)
    expect(r.error).toMatch(/is not connected/)
    expect(vpnOpenForward).not.toHaveBeenCalled()
  })

  // The tag is how the fleet sweep tells "never dialled" from "unreachable".
  it('tags a needs-a-person refusal so the sweep does not call the host down', async () => {
    vpnStart.mockResolvedValueOnce({ ok: false, needsPerson: true, error: 'The VPN "office" is not connected.' } as never)
    await expect(acquire(cfg, undefined, false)).rejects.toMatchObject({ code: VPN_NEEDS_PERSON })
  })

  it('starts it as attended when a person asked for the connection', async () => {
    await sshExec(cfg, 'true', 2_000, true)
    expect(vpnStart).toHaveBeenCalledWith('ovpn-1', { attended: true })
  })
})
