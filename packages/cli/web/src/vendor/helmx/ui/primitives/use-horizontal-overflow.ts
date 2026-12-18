import { useCallback, useEffect, useState, type RefObject } from 'react'

export interface HorizontalOverflowState {
  left: boolean
  right: boolean
}

export interface UseHorizontalOverflowOptions {
  enabled?: boolean
  layoutKey?: string | number
  onResize?: () => void
}

const NO_OVERFLOW: HorizontalOverflowState = { left: false, right: false }

/** Measure horizontal scroll overflow (`left`/`right`) on a scrollable container, SSR/happy-dom safe. */
export function useHorizontalOverflow(
  ref: RefObject<HTMLElement | null>,
  options?: UseHorizontalOverflowOptions,
): HorizontalOverflowState {
  const enabled = options?.enabled ?? true
  const layoutKey = options?.layoutKey
  const onResize = options?.onResize
  const [overflow, setOverflow] = useState<HorizontalOverflowState>(NO_OVERFLOW)

  const syncOverflow = useCallback(() => {
    const el = ref.current
    if (el === null) return
    const left = el.scrollLeft > 2
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
    setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
  }, [ref])

  useEffect(() => {
    if (!enabled) {
      setOverflow((prev) => (prev.left || prev.right ? NO_OVERFLOW : prev))
      return
    }
    const el = ref.current
    if (el === null) return

    syncOverflow()
    el.addEventListener('scroll', syncOverflow, { passive: true })
    const hasWindow = typeof window !== 'undefined'
    if (hasWindow) window.addEventListener('resize', syncOverflow)
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      onResize?.()
      syncOverflow()
    }) : null
    ro?.observe(el)
    const mo = typeof MutationObserver === 'function' ? new MutationObserver(syncOverflow) : null
    mo?.observe(el, { childList: true, subtree: true, characterData: true })
    return () => {
      el.removeEventListener('scroll', syncOverflow)
      if (hasWindow) window.removeEventListener('resize', syncOverflow)
      ro?.disconnect()
      mo?.disconnect()
    }
  }, [enabled, ref, syncOverflow, layoutKey, onResize])

  return enabled ? overflow : NO_OVERFLOW
}
