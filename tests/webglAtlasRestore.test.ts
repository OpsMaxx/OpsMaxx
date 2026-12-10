// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { redrawAfterGpuRestart } from '../src/renderer/src/hooks/useTerminalSession'

// A GPU process restart left terminals showing a few scattered characters
// over text that was still selectable: addon-webgl reused a wiped, shared
// glyph atlas (xterm.js #6257). The atlas has to be rebuilt after the restore,
// and again once a window that was hidden during it is visible.

const setVisibility = (v: 'visible' | 'hidden'): void => {
  Object.defineProperty(document, 'visibilityState', { value: v, configurable: true })
  document.dispatchEvent(new Event('visibilitychange'))
}

afterEach(() => {
  vi.useRealTimers()
  setVisibility('visible')
})

function setup() {
  vi.useFakeTimers()
  const host = document.createElement('div')
  const canvas = document.createElement('canvas')
  host.appendChild(canvas)
  const term = { clearTextureAtlas: vi.fn() }
  const addon = redrawAfterGpuRestart(term, host)
  // Non-bubbling, as Chromium fires them, on the addon's canvas.
  const fire = (type: string): void => {
    canvas.dispatchEvent(new Event(type, { bubbles: false }))
  }
  return { term, addon, fire }
}

describe('WebGL glyph atlas after a GPU restart', () => {
  it('rebuilds the atlas once the context is restored', () => {
    const { term, fire } = setup()
    fire('webglcontextlost')
    fire('webglcontextrestored')
    expect(term.clearTextureAtlas).not.toHaveBeenCalled() // the addon's handler goes first
    vi.runAllTimers()
    expect(term.clearTextureAtlas).toHaveBeenCalledTimes(1)
    setVisibility('visible')
    expect(term.clearTextureAtlas).toHaveBeenCalledTimes(1)
  })

  it('rebuilds again when a window hidden during the restart is shown', () => {
    const { term, fire } = setup()
    setVisibility('hidden')
    fire('webglcontextlost')
    fire('webglcontextrestored')
    vi.runAllTimers()
    setVisibility('visible')
    expect(term.clearTextureAtlas).toHaveBeenCalledTimes(2)
    setVisibility('visible')
    expect(term.clearTextureAtlas).toHaveBeenCalledTimes(2)
  })

  it('does nothing without a context loss, or after dispose', () => {
    const { term, addon, fire } = setup()
    setVisibility('visible')
    addon.dispose()
    fire('webglcontextlost')
    fire('webglcontextrestored')
    vi.runAllTimers()
    expect(term.clearTextureAtlas).not.toHaveBeenCalled()
  })
})
