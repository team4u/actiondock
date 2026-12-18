import * as React from 'react'
import { createContext, useCallback, useId, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { mergeAriaDescribedBy, useFieldContext } from './field-context.js'

export interface ImeComposingEventLike {
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
}

export function isImeComposingEvent(event: ImeComposingEventLike | null | undefined): boolean {
  if (event == null) return false
  return event.isComposing === true || event.keyCode === 229 || event.nativeEvent?.isComposing === true || event.nativeEvent?.keyCode === 229
}

export interface OverlayLayer {
  overlayZIndex: number
  contentZIndex: number
}

export const OverlayLayerContext = React.createContext<OverlayLayer | null>(null)

/**
 * Host hook for containers that keep a subtree mounted while hiding it (e.g. the collapsed right
 * stage): dialog layers opened from inside register their content element so the host can dismiss
 * them before the hide, while their Radix listeners are still attached. Trigger-anchored layers
 * (menus, popovers) are found through their triggers and need no registration.
 */
export interface FloatingLayerRegistry { register: (layer: HTMLElement) => () => void }
export const FloatingLayerRegistryContext = React.createContext<FloatingLayerRegistry | null>(null)
export function useRegisterFloatingLayer(ref: React.RefObject<HTMLElement | null>): void {
  const registry = React.useContext(FloatingLayerRegistryContext)
  React.useEffect(() => {
    const layer = ref.current
    if (!registry || !layer) return
    return registry.register(layer)
  }, [registry, ref])
}

const overlayStack = new Set<symbol>()
const overlayStackListeners = new Set<() => void>()

export function subscribeOverlayStack(listener: () => void): () => void {
  overlayStackListeners.add(listener)
  return () => { overlayStackListeners.delete(listener) }
}

export const getOpenOverlayCount = (): number => overlayStack.size
const getHasOpenOverlaySnapshot = (): boolean => overlayStack.size > 0
const getHasOpenOverlayServerSnapshot = (): boolean => false

export function useHasOpenOverlay(): boolean {
  return React.useSyncExternalStore(subscribeOverlayStack, getHasOpenOverlaySnapshot, getHasOpenOverlayServerSnapshot)
}

function notifyOverlayStack(): void {
  for (const listener of overlayStackListeners) listener()
}

export function useOverlayLayer(open: boolean): OverlayLayer | null {
  const [id] = React.useState(() => Symbol('overlay-layer'))
  const getSnapshot = React.useCallback(() => [...overlayStack].indexOf(id), [id])
  const index = React.useSyncExternalStore(subscribeOverlayStack, getSnapshot, () => -1)

  useIsomorphicLayoutEffect(() => {
    if (!open) return
    overlayStack.add(id)
    notifyOverlayStack()
    return () => {
      overlayStack.delete(id)
      notifyOverlayStack()
    }
  }, [id, open])

  const base = 1000 + Math.max(index, 0) * 100
  return open ? { overlayZIndex: base, contentZIndex: base + 1 } : null
}

export function useOverlayChildStyle(style?: React.CSSProperties): React.CSSProperties | undefined {
  const layer = React.useContext(OverlayLayerContext)
  return layer === null ? style : { ...style, zIndex: layer.contentZIndex + 1 }
}

export interface DialogFocusReturnOptions {
  onOpenAutoFocus?: (event: Event) => void
  onCloseAutoFocus?: (event: Event) => void
  focusContainerOnOpen: boolean
  contentRef: React.RefObject<HTMLElement | null>
}

export interface DialogFocusReturnHandlers {
  onOpenAutoFocus: (event: Event) => void
  onCloseAutoFocus: (event: Event) => void
}

const FOCUS_FALLBACK_CONTAINER_SELECTOR =
  '[role="list"], [role="listbox"], [role="tree"], [role="grid"], [role="tablist"], .helmx-list, .helmx-card-grid, [data-helmx-panel], main#helmx-main, main, aside, section'
const FOCUS_CANDIDATE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), summary, [contenteditable="true"], [contenteditable=""], [tabindex]:not([tabindex="-1"])'
const ROVING_FALLBACK_SELECTOR =
  '.helmx-list-row-trigger:not([disabled]), .helmx-select-card-trigger:not([disabled]), [role="listitem"] button:not([disabled]), [role="tab"]:not([disabled]), button:not([disabled])'

export function isElementVisiblyFocusable(element: HTMLElement, excludeRoot?: HTMLElement | null): boolean {
  if (!element.isConnected || (excludeRoot != null && excludeRoot.contains(element))) return false
  if (element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true') return false
  if (element.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    for (let cur: HTMLElement | null = element; cur !== null && cur !== document.body; cur = cur.parentElement) {
      const s = window.getComputedStyle(cur)
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false
    }
  }
  return true
}

function listSurvivingFocusables(container: HTMLElement, excludeRoot?: HTMLElement | null): HTMLElement[] {
  const tabbable = Array.from(container.querySelectorAll<HTMLElement>(FOCUS_CANDIDATE_SELECTOR)).filter(
    (el) => el.getAttribute('tabindex') !== '-1' && isElementVisiblyFocusable(el, excludeRoot),
  )
  if (tabbable.length > 0) return tabbable
  return Array.from(container.querySelectorAll<HTMLElement>(ROVING_FALLBACK_SELECTOR)).filter((el) =>
    isElementVisiblyFocusable(el, excludeRoot),
  )
}

export function findFallbackFocusTarget(options?: {
  container?: HTMLElement | null
  ancestors?: ReadonlyArray<HTMLElement>
  preferredIndex?: number
  excludeRoot?: HTMLElement | null
}): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const excludeRoot = options?.excludeRoot ?? null
  const pickFrom = (root: HTMLElement | null | undefined, index: number): HTMLElement | null => {
    if (root == null || !root.isConnected || (excludeRoot !== null && excludeRoot.contains(root))) return null
    const list = listSurvivingFocusables(root, excludeRoot)
    return list.length === 0 ? null : (list[Math.min(index, list.length - 1)] ?? null)
  }
  const fromContainer = pickFrom(options?.container, Math.max(0, options?.preferredIndex ?? 0))
  if (fromContainer !== null) return fromContainer
  for (const ancestor of options?.ancestors ?? []) {
    const found = pickFrom(ancestor, 0)
    if (found !== null) return found
  }
  const main = document.querySelector<HTMLElement>('main#helmx-main') ?? document.querySelector<HTMLElement>('main')
  if (main !== null && isElementVisiblyFocusable(main, excludeRoot)) {
    if (!main.hasAttribute('tabindex')) main.tabIndex = -1
    return main
  }
  return null
}

function readActiveElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement
  return active instanceof HTMLElement && active !== document.body && active !== document.documentElement ? active : null
}

function elementMatchesFocusVisible(el: HTMLElement): boolean {
  if (typeof el.matches !== 'function') return true
  try { return el.matches(':focus-visible') } catch { return true }
}

function findPassiveFocusHost(previous: HTMLElement, excludeRoot?: HTMLElement | null): HTMLElement | null {
  const host =
    previous.closest<HTMLElement>('[data-helmx-panel], [role="dialog"], [role="alertdialog"], main#helmx-main, main') ??
    (typeof document !== 'undefined' ? (document.querySelector<HTMLElement>('main#helmx-main') ?? document.querySelector<HTMLElement>('main')) : null)
  if (host === null || host === previous || !isElementVisiblyFocusable(host, excludeRoot)) return null
  if (!host.hasAttribute('tabindex')) host.tabIndex = -1
  return host
}

interface CapturedFocusAnchor {
  previous: HTMLElement | null
  previousWasFocusVisible: boolean
  container: HTMLElement | null
  ancestors: HTMLElement[]
  preferredIndex: number
}

const EMPTY_ANCHOR: CapturedFocusAnchor = { previous: null, previousWasFocusVisible: false, container: null, ancestors: [], preferredIndex: 0 }

function captureFocusAnchor(excludeRoot?: HTMLElement | null): CapturedFocusAnchor {
  const previous = readActiveElement()
  if (previous === null) return EMPTY_ANCHOR
  const container = previous.closest<HTMLElement>(FOCUS_FALLBACK_CONTAINER_SELECTOR)
  const ancestors: HTMLElement[] = []
  for (let cur = previous.parentElement; cur !== null && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
    ancestors.push(cur)
  }
  const idx = container !== null ? listSurvivingFocusables(container, excludeRoot).indexOf(previous) : -1
  return { previous, previousWasFocusVisible: elementMatchesFocusVisible(previous), container, ancestors, preferredIndex: Math.max(0, idx) }
}

export function useDialogFocusReturn({
  onOpenAutoFocus,
  onCloseAutoFocus,
  focusContainerOnOpen,
  contentRef,
}: DialogFocusReturnOptions): DialogFocusReturnHandlers {
  const focusAnchorRef = useRef<CapturedFocusAnchor>(EMPTY_ANCHOR)

  const handleOpenAutoFocus = useCallback(
    (event: Event) => {
      focusAnchorRef.current = captureFocusAnchor(contentRef.current)
      if (onOpenAutoFocus !== undefined) {
        onOpenAutoFocus(event)
        return
      }
      if (focusContainerOnOpen) {
        event.preventDefault()
        contentRef.current?.focus({ preventScroll: true })
      }
    },
    [onOpenAutoFocus, focusContainerOnOpen, contentRef],
  )

  const handleCloseAutoFocus = useCallback(
    (event: Event) => {
      onCloseAutoFocus?.(event)
      if (event.defaultPrevented) return
      const active = readActiveElement()
      if (
        active !== null &&
        (contentRef.current === null || !contentRef.current.contains(active)) &&
        active.closest('[role="dialog"], [role="alertdialog"]') !== null
      ) {
        event.preventDefault()
        return
      }
      const anchor = focusAnchorRef.current
      const prev = anchor.previous
      if (prev !== null && isElementVisiblyFocusable(prev, contentRef.current)) {
        const passive = prev.getAttribute('role') === 'region' && prev.getAttribute('tabindex') === '0'
        const target = passive && !anchor.previousWasFocusVisible ? (findPassiveFocusHost(prev, contentRef.current) ?? prev) : prev
        event.preventDefault()
        target.focus({ preventScroll: true })
        return
      }
      const fallback = findFallbackFocusTarget({
        container: anchor.container,
        ancestors: anchor.ancestors,
        preferredIndex: anchor.preferredIndex,
        excludeRoot: contentRef.current,
      })
      if (fallback !== null) {
        event.preventDefault()
        fallback.focus({ preventScroll: true })
      }
    },
    [onCloseAutoFocus, contentRef],
  )

  return { onOpenAutoFocus: handleOpenAutoFocus, onCloseAutoFocus: handleCloseAutoFocus }
}

export const INTERACTIVE_DESCENDANT_SELECTOR =
  'button, a, input, select, textarea, label, summary, [contenteditable="true"], [contenteditable=""], [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="option"], [role="tab"], [role="slider"], [role="menuitem"], [role="link"]'

export function hasSelectionInside(container: HTMLElement): boolean {
  if (typeof window === 'undefined') return false
  const sel = window.getSelection?.()
  if (!sel || sel.isCollapsed || sel.toString().length === 0) return false
  if ((sel.anchorNode !== null && container.contains(sel.anchorNode)) || (sel.focusNode !== null && container.contains(sel.focusNode))) return true
  for (let i = 0; i < (sel.rangeCount ?? 0); i++) {
    if (container.contains(sel.getRangeAt(i).commonAncestorContainer)) return true
  }
  return false
}

export function shouldTriggerSurfaceClick(event: React.MouseEvent<HTMLElement>): boolean {
  if (event.defaultPrevented || hasSelectionInside(event.currentTarget)) return false
  if (event.target instanceof Element) {
    const interactive = event.target.closest(INTERACTIVE_DESCENDANT_SELECTOR)
    if (interactive !== null && event.currentTarget.contains(interactive)) return false
  }
  return true
}

export const ScreenToolbarContext = createContext(false)

export interface ToggleControlOptions {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  invalid?: boolean
  required?: boolean
  label?: ReactNode
  id?: string
  'aria-label'?: string
  'aria-describedby'?: string
}

export interface ToggleControl {
  hasOwnLabel: boolean
  controlId: string
  ariaLabel: string | undefined
  ariaInvalid: true | undefined
  ariaRequired: boolean | undefined
  ariaDescribedBy: string | undefined
  onClick: () => void
  onKeyDown: (event: KeyboardEvent) => void
}

export function useToggleControl(options: ToggleControlOptions): ToggleControl {
  const { checked, onChange, disabled = false, invalid, required, label, id } = options
  const generatedId = useId()
  const field = useFieldContext()
  const hasOwnLabel = label !== undefined && label !== null && label !== ''
  const controlId = id ?? (hasOwnLabel ? generatedId : (field?.controlId ?? generatedId))

  return {
    hasOwnLabel,
    controlId,
    ariaLabel: options['aria-label'] ?? (typeof label === 'string' ? label : undefined),
    ariaInvalid: (invalid ?? field?.invalid ?? false) ? true : undefined,
    ariaRequired: required ?? (field?.required === true ? true : undefined),
    ariaDescribedBy: mergeAriaDescribedBy(options['aria-describedby'], field?.describedBy),
    onClick: () => { if (!disabled) onChange(!checked) },
    onKeyDown: (event) => {
      if (disabled || event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault()
        onChange(!checked)
      }
    },
  }
}

export type TabsVariant = 'underline' | 'segmented' | 'pills'
export type TabsSize = 'sm' | 'md'

export interface SegmentedControlItem<T extends string = string> {
  value: T
  label: React.ReactNode
  disabled?: boolean
  title?: string
  ariaLabel?: string
  badge?: React.ReactNode
  icon?: React.ReactNode
  className?: string
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void
}

export interface SegmentedControlProps<T extends string = string> {
  value?: T
  defaultValue?: T
  onValueChange?: (value: T) => void
  items: ReadonlyArray<SegmentedControlItem<T>>
  size?: TabsSize
  disabled?: boolean
  className?: string
  rootClassName?: string
  style?: React.CSSProperties
  'aria-label'?: string
  name?: string
}

export interface TabsContextValue {
  value?: string
  onValueChange?: (value: string) => void
  variant: TabsVariant
  size?: TabsSize
}

export interface SelectOption<T extends string = string> {
  value: T
  label: ReactNode
  description?: string
  icon?: string
  disabled?: boolean
  meta?: ReactNode
}

export interface SelectChangeEvent<T extends string = string> {
  target: { value: T; name?: string }
}

export interface MultiSelectChangeEvent<T extends string = string> {
  target: { value: T[]; name?: string }
}
