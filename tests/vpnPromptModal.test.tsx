// @vitest-environment jsdom
import { describe, expect, it, beforeEach, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { stubBridge } from './setup/renderer'
import { VpnPromptModal } from '../src/renderer/src/components/vpn/VpnPromptModal'
import { useApp } from '../src/renderer/src/store/app'
import { decodeVpnLogin } from '../src/shared/vpn'
import type { VpnProfile, VpnPrompt } from '../src/shared/vpn'

/**
 * The connect-time prompt.
 *
 * Reported: a profile that needs a login asked for the username, then the
 * password, in two prompts, on every connect. It now asks for both in one, and
 * can save them to the profile so the next connect does not ask at all.
 */

let push: ((p: VpnPrompt) => void) | null = null
const replyPrompt = vi.fn()
const openvpnCredentials = vi.fn()

const profile: VpnProfile = {
  id: 'p1',
  workspaceId: 'w1',
  name: 'Office',
  autoStart: false,
  spec: { kind: 'openvpn', authMode: 'userpass', redirectGateway: false, configRef: { vaultEntryId: 'cfg', field: 'configBody' } }
}

const prompt = (kind: VpnPrompt['kind']): VpnPrompt => ({
  id: `q-${kind}`,
  profileId: 'p1',
  profileName: 'Office',
  kind,
  label: '',
  echo: kind === 'login'
})

beforeEach(() => {
  vi.clearAllMocks()
  useApp.setState({ vpns: [profile] })
  openvpnCredentials.mockResolvedValue({
    ok: true,
    usernameRef: { vaultEntryId: 'n1', field: 'username' },
    passwordRef: { vaultEntryId: 'n1', field: 'password' },
    vaultEntryId: 'n1'
  })
  stubBridge({
    vpn: {
      onPrompt: (cb: (p: VpnPrompt) => void) => {
        push = cb
        return () => {}
      },
      replyPrompt,
      openvpnCredentials
    }
  })
})

describe('the sign-in prompt', () => {
  it('asks for username and password in one prompt and answers both', async () => {
    render(<VpnPromptModal />)
    act(() => push!(prompt('login')))
    const [user, pass] = screen.getAllByRole('textbox').concat(
      Array.from(document.querySelectorAll('input[type=password]')) as HTMLElement[]
    )
    await userEvent.type(user, 'alice')
    await userEvent.type(pass, 's3cret')
    await userEvent.click(screen.getByText('Continue'))

    const answer = replyPrompt.mock.calls[0][1] as string
    expect(decodeVpnLogin(answer)).toEqual({ username: 'alice', password: 's3cret' })
    expect(openvpnCredentials).not.toHaveBeenCalled()
  })

  it('saves to the profile when asked, so the next connect does not ask', async () => {
    render(<VpnPromptModal />)
    act(() => push!(prompt('login')))
    await userEvent.type(screen.getByRole('textbox'), 'alice')
    await userEvent.type(document.querySelector('input[type=password]') as HTMLElement, 's3cret')
    await userEvent.click(screen.getByRole('checkbox'))
    await userEvent.click(screen.getByText('Continue'))

    await waitFor(() => expect(openvpnCredentials).toHaveBeenCalled())
    expect(openvpnCredentials.mock.calls[0][0]).toMatchObject({ username: 'alice', password: 's3cret' })
    await waitFor(() => {
      const spec = useApp.getState().vpns[0].spec
      expect(spec.kind === 'openvpn' && spec.passwordRef?.vaultEntryId).toBe('n1')
    })
  })

  // A stored one-time code silently turns two factors back into one.
  it('never offers to save a one-time code', () => {
    render(<VpnPromptModal />)
    act(() => push!(prompt('otp')))
    expect(screen.queryByRole('checkbox')).toBeNull()
  })
})
