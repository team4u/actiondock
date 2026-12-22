import { useEffect, useRef } from 'react'

export interface CloseWatcherLike {
  addEventListener: (type: 'close', listener: (event: Event) => void) => void
  destroy: () => void
}

type CloseWatcherCtor = new () => CloseWatcherLike

const CLOSE_WATCHER_MOBILE_MAX_WIDTH = 860
const MOBILE_MEDIA_QUERIES = [
  `(max-width: ${CLOSE_WATCHER_MOBILE_MAX_WIDTH}px)`,
  '(pointer: coarse)',
] as const

const OPEN_POPPER_SELECTOR = '[data-radix-popper-content-wrapper]'

export function isNonTooltipPopper(el: Element): boolean {
  return el.querySelector('[role="tooltip"]') === null
}

function readCloseWatcherCtor(): CloseWatcherCtor | null {
  if (typeof window === 'undefined') return null
  const ctor = (window as unknown as { CloseWatcher?: unknown }).CloseWatcher
  return typeof ctor === 'function' ? (ctor as CloseWatcherCtor) : null
}

/**
 * Only enable CloseWatcher on narrow viewports or coarse-pointer devices so desktop
 * browsers keep their existing Radix Escape stack untouched.
 */
function isCloseWatcherMobileViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return MOBILE_MEDIA_QUERIES.some((q) => window.matchMedia(q).matches)
}

export function findTopOpenPopper(doc: Document): HTMLElement | null {
  const poppers = doc.querySelectorAll<HTMLElement>(OPEN_POPPER_SELECTOR)
  for (let i = poppers.length - 1; i >= 0; i -= 1) {
    const popper = poppers[i]!
    if (isNonTooltipPopper(popper)) return popper
  }
  return null
}

export function dispatchCloseWatcherEscape(container: HTMLElement | null): boolean {
  if (!container || !container.isConnected) return false
  const doc = container.ownerDocument
  const active = doc.activeElement
  const topPopper = findTopOpenPopper(doc)
  // Match Radix DismissableLayer's document-level Escape semantics: target the topmost
  // non-tooltip popper first so nested menus/selects/popovers close before the dialog.
  const target =
    topPopper !== null
      ? (active instanceof HTMLElement && topPopper.contains(active) ? active : topPopper)
      : (active instanceof HTMLElement && container.contains(active) ? active : container)
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
  return true
}

interface CloseWatcherStackEntry {
  readonly id: symbol
  getHandler: () => () => void
}

// Maintain a single CloseWatcher backed by a LIFO stack so nested layers and intercepted
// re-arms never hit the HTML spec's unactivated CloseWatcher grouping limit.
const stack: CloseWatcherStackEntry[] = []
let activeWatcher: CloseWatcherLike | null = null
let rearmTimer: ReturnType<typeof setTimeout> | null = null
let mqls: MediaQueryList[] | null = null

function clearRearm(): void {
  if (rearmTimer !== null) {
    clearTimeout(rearmTimer)
    rearmTimer = null
  }
}

function destroyActiveWatcher(): void {
  clearRearm()
  const cur = activeWatcher
  activeWatcher = null
  cur?.destroy()
}

function armSingleWatcher(): void {
  if (stack.length === 0 || activeWatcher !== null || !isCloseWatcherMobileViewport()) return
  const Ctor = readCloseWatcherCtor()
  if (Ctor === null) return
  const instance = new Ctor()
  activeWatcher = instance
  instance.addEventListener('close', () => {
    if (activeWatcher === instance) activeWatcher = null
    const top = stack.at(-1)
    if (top === undefined) return
    top.getHandler()()
    if (stack.length === 0 || !isCloseWatcherMobileViewport()) return
    clearRearm()
    rearmTimer = setTimeout(() => {
      rearmTimer = null
      armSingleWatcher()
    }, 0)
  })
}

function syncWatcherState(): void {
  if (stack.length > 0 && isCloseWatcherMobileViewport()) armSingleWatcher()
  else destroyActiveWatcher()
}

function ensureMediaListeners(): void {
  if (mqls !== null || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
  mqls = MOBILE_MEDIA_QUERIES.map((q) => window.matchMedia(q))
  for (const mql of mqls) {
    if (typeof mql.addEventListener === 'function') mql.addEventListener('change', syncWatcherState)
  }
}

function teardownMediaListenersIfIdle(): void {
  if (stack.length > 0 || mqls === null) return
  for (const mql of mqls) {
    if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', syncWatcherState)
  }
  mqls = null
}

/**
 * Registers a handler on the shared mobile `CloseWatcher` LIFO stack while `active`.
 * Only the topmost entry receives each platform close request (Android back gesture).
 */
export function useCloseWatcher(active: boolean, onCloseRequest: () => void): void {
  const callbackRef = useRef(onCloseRequest)
  callbackRef.current = onCloseRequest

  useEffect(() => {
    if (!active || typeof window === 'undefined') return
    if (readCloseWatcherCtor() === null) return

    const entry: CloseWatcherStackEntry = {
      id: Symbol('close-watcher'),
      getHandler: () => callbackRef.current,
    }
    stack.push(entry)
    ensureMediaListeners()
    syncWatcherState()

    return () => {
      const idx = stack.indexOf(entry)
      if (idx !== -1) stack.splice(idx, 1)
      if (stack.length === 0) destroyActiveWatcher()
      else syncWatcherState()
      teardownMediaListenersIfIdle()
    }
  }, [active])
}
