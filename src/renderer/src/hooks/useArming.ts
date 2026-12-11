import { useCallback, useLayoutEffect, useRef, useState } from 'react'

/** How long a "yes" stays inert after what it would answer appears or moves. */
export const ARM_MS = 750

/**
 * Click-arming for an approve button.
 *
 * An agent can withdraw its request (it disconnects, or cancels the call) and
 * immediately ask something else, so the question under the operator's pointer
 * can change between their deciding and their clicking. For `ARM_MS` after
 * `key` changes — a new request, or a list whose rows just moved — a press on
 * a yes does nothing, and neither does an Enter or Space that went down before
 * the button armed and fired after. Deny, Decide later and the kill switch are
 * never behind this: a mis-aimed no costs nothing.
 *
 * A NEW KEY IS INERT IN THE RENDER THAT SHOWS IT. Whether the yes is armed is
 * state recording which key has served its delay, reset during render when the
 * key changes — so no render ever pairs a new key with "armed". It used to be
 * an effect that reset things after paint, and the render that moved a
 * different request under the pointer was painted armed: a click in that frame
 * counted. The clock `allow` measures from restarts in a layout effect, which
 * runs before the browser can paint or deliver a click to the new key.
 *
 * Wire `allow` into the click handler, `noteKey` into onKeyDown, and render
 * `armed` as `aria-disabled` so the inert state is visible and announced.
 */
export function useArming(key: string): {
  armed: boolean
  allow: (e: React.MouseEvent) => boolean
  noteKey: (e: React.KeyboardEvent) => void
} {
  const [arm, setArm] = useState({ key, armed: false })
  if (arm.key !== key) setArm({ key, armed: false })
  const armed = arm.key === key && arm.armed

  const since = useRef(0)
  const keyDownAt = useRef<number | null>(null)

  // A timer can fire a fraction of a millisecond before performance.now()
  // says the delay is up. Arming then would show a yes that `allow` still
  // refuses, so the remainder is scheduled instead — and it must be: a
  // version that re-rendered once, read "not armed" and stopped left the yes
  // inert until something else happened to re-render it.
  useLayoutEffect(() => {
    since.current = performance.now()
    let t: ReturnType<typeof setTimeout>
    const wait = (ms: number): void => {
      t = setTimeout(() => {
        const left = since.current + ARM_MS - performance.now()
        if (left > 0) wait(Math.ceil(left))
        else setArm((a) => (a.key === key ? { key, armed: true } : a))
      }, ms)
    }
    wait(ARM_MS)
    return () => clearTimeout(t)
  }, [key])

  const allow = useCallback((e: React.MouseEvent): boolean => {
    const armAt = since.current + ARM_MS
    if (performance.now() < armAt) return false
    // `detail` is 0 for a click the keyboard produced. Space fires on keyup,
    // so a press begun before arming can land after it.
    return !(e.detail === 0 && keyDownAt.current !== null && keyDownAt.current < armAt)
  }, [])

  const noteKey = useCallback((e: React.KeyboardEvent): void => {
    if (e.key === 'Enter' || e.key === ' ') keyDownAt.current = performance.now()
  }, [])

  return { armed, allow, noteKey }
}
