import { createContext, isValidElement, useContext, useSyncExternalStore, type ReactNode } from 'react'

export type ModalWindowMode = 'modal' | 'fullscreen' | 'docked' | 'minimized'
export type ModalWindowRestoreMode = Exclude<ModalWindowMode, 'minimized'>

export const DEFAULT_MODAL_DOCK_RATIO = 0.42
export const MIN_MODAL_DOCK_RATIO = 0.24
export const MAX_MODAL_DOCK_RATIO = 0.66
export const MODAL_DOCK_RATIO_STEP = 0.04

export function clampModalDockRatio(raw: number): number {
  if (!Number.isFinite(raw)) return DEFAULT_MODAL_DOCK_RATIO
  return Math.round(Math.min(MAX_MODAL_DOCK_RATIO, Math.max(MIN_MODAL_DOCK_RATIO, raw)) * 10_000) / 10_000
}

export function stepModalDockRatio(current: number, delta: number): number {
  return clampModalDockRatio(current + delta)
}

export function formatModalDockWidthCss(ratio: number): string {
  return `clamp(340px, ${(clampModalDockRatio(ratio) * 100).toFixed(2)}vw, calc(100vw - 320px))`
}

export function extractModalWindowTitleText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string') return node.trim()
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractModalWindowTitleText).filter(Boolean).join(' ').trim()
  if (isValidElement<{ children?: ReactNode; title?: unknown }>(node)) {
    const childText = extractModalWindowTitleText(node.props.children)
    if (childText !== '') return childText
    if (typeof node.props.title === 'string') return node.props.title.trim()
  }
  return ''
}

export interface ModalWindowMeta {
  title: ReactNode
  titleText: string
  icon?: string | ReactNode
  closeDisabled?: boolean
  allowDock?: boolean
  onClose: () => void
}

export interface ModalWindowEntry {
  readonly id: string
  readonly title: ReactNode
  readonly titleText: string
  readonly icon?: string | ReactNode
  readonly closeDisabled: boolean
  readonly mode: ModalWindowMode
  readonly restoreMode: ModalWindowRestoreMode
  readonly close: () => void
}

export interface ModalWindowSnapshot {
  readonly entries: ReadonlyArray<ModalWindowEntry>
  readonly minimizedEntries: ReadonlyArray<ModalWindowEntry>
  readonly dockedEntry: ModalWindowEntry | null
  readonly canDock: boolean
  readonly dockRatio: number
  readonly resizingDock: boolean
}

interface InternalWindowRecord {
  id: string
  meta: ModalWindowMeta
  mode: ModalWindowMode
  restoreMode: ModalWindowRestoreMode
}

export interface ModalWindowRegistryOptions {
  canDock?: boolean
  initialDockRatio?: number
  onDockActivate?: () => void
  onDockRatioCommit?: (ratio: number) => void
}

export class ModalWindowRegistry {
  private readonly records = new Map<string, InternalWindowRecord>()
  private readonly listeners = new Set<() => void>()
  private canDock: boolean
  private dockRatio: number
  private resizingDock = false
  private onDockActivate: (() => void) | undefined
  private onDockRatioCommit: ((ratio: number) => void) | undefined
  private snapshotCache: ModalWindowSnapshot
  private shelfPointerDown: Event | null = null

  constructor(options: ModalWindowRegistryOptions = {}) {
    this.canDock = options.canDock ?? true
    this.dockRatio = clampModalDockRatio(options.initialDockRatio ?? DEFAULT_MODAL_DOCK_RATIO)
    this.onDockActivate = options.onDockActivate
    this.onDockRatioCommit = options.onDockRatioCommit
    this.snapshotCache = this.buildSnapshot()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): ModalWindowSnapshot => this.snapshotCache

  setCallbacks(callbacks: { onDockActivate?: () => void; onDockRatioCommit?: (ratio: number) => void }): void {
    this.onDockActivate = callbacks.onDockActivate
    this.onDockRatioCommit = callbacks.onDockRatioCommit
  }

  setCanDock(next: boolean): void {
    if (this.canDock === next) return
    this.canDock = next
    this.commit()
  }

  setDockRatio = (next: number): void => {
    const clamped = clampModalDockRatio(next)
    if (this.dockRatio === clamped) return
    this.dockRatio = clamped
    this.commit()
  }

  commitDockRatio = (next: number): void => {
    const clamped = clampModalDockRatio(next)
    const changed = this.dockRatio !== clamped
    this.dockRatio = clamped
    if (changed) this.commit()
    this.onDockRatioCommit?.(clamped)
  }

  setResizingDock = (resizing: boolean): void => {
    if (this.resizingDock === resizing) return
    this.resizingDock = resizing
    this.commit()
  }

  /** Native `pointerdown` last seen on the shelf; matches deferred Radix `pointerDownOutside` by identity. */
  noteShelfPointerDown = (event: Event): void => { this.shelfPointerDown = event }
  isShelfPointerDown = (event: Event): boolean => this.shelfPointerDown === event

  register(
    id: string,
    meta: ModalWindowMeta,
    initialMode: ModalWindowMode = 'modal',
    initialRestoreMode?: ModalWindowRestoreMode,
  ): void {
    if (this.records.has(id)) {
      this.updateMeta(id, meta)
      return
    }
    const mode = meta.allowDock === false && initialMode === 'docked' ? 'modal' : initialMode
    const requestedRestore = initialRestoreMode ?? (mode === 'minimized' ? 'modal' : mode)
    const restoreMode = meta.allowDock === false && requestedRestore === 'docked' ? 'modal' : requestedRestore
    const enteredDock = mode === 'docked'
    if (enteredDock) this.demoteOtherDocked(id)
    this.records.set(id, { id, meta, mode, restoreMode })
    this.commit()
    if (enteredDock && this.canDock) this.onDockActivate?.()
  }

  updateMeta(id: string, meta: ModalWindowMeta): void {
    const rec = this.records.get(id)
    if (!rec) return
    const prev = rec.meta
    const prevIconStr = typeof prev.icon === 'string' ? prev.icon : null
    const nextIconStr = typeof meta.icon === 'string' ? meta.icon : null
    const iconChanged =
      prevIconStr !== null || nextIconStr !== null ? prevIconStr !== nextIconStr : Boolean(prev.icon) !== Boolean(meta.icon)
    const changed =
      prev.titleText !== meta.titleText || iconChanged || (prev.closeDisabled ?? false) !== (meta.closeDisabled ?? false)
    const invalidDock = meta.allowDock === false && (rec.mode === 'docked' || rec.restoreMode === 'docked')
    rec.meta = meta
    if (invalidDock) {
      if (rec.mode === 'docked') rec.mode = 'modal'
      if (rec.restoreMode === 'docked') rec.restoreMode = 'modal'
    }
    if (changed || invalidDock) this.commit()
  }

  unregister(id: string): void {
    if (this.records.delete(id)) this.commit()
  }

  getEntry(id: string): ModalWindowEntry | undefined {
    return this.snapshotCache.entries.find((e) => e.id === id)
  }

  setMode = (id: string, nextMode: ModalWindowMode): void => {
    const rec = this.records.get(id)
    if (!rec || rec.mode === nextMode || (nextMode === 'docked' && rec.meta.allowDock === false)) return
    const enteredDock = nextMode === 'docked'
    if (enteredDock) this.demoteOtherDocked(id)
    if (nextMode === 'minimized') {
      if (rec.mode !== 'minimized') rec.restoreMode = rec.mode
      rec.mode = 'minimized'
    } else {
      rec.mode = nextMode
      rec.restoreMode = nextMode
    }
    this.commit()
    if (enteredDock && this.canDock) this.onDockActivate?.()
  }

  restore = (id: string): void => {
    const rec = this.records.get(id)
    if (!rec) return
    this.setMode(id, rec.restoreMode === 'docked' && !this.canDock ? 'modal' : rec.restoreMode)
  }

  private demoteOtherDocked(incomingId: string): void {
    for (const other of this.records.values()) {
      if (other.id !== incomingId && other.mode === 'docked') {
        other.restoreMode = 'docked'
        other.mode = 'minimized'
      }
    }
  }

  private buildSnapshot(): ModalWindowSnapshot {
    const entries: ModalWindowEntry[] = []
    const minimizedEntries: ModalWindowEntry[] = []
    let dockedEntry: ModalWindowEntry | null = null
    for (const rec of this.records.values()) {
      const entry: ModalWindowEntry = {
        id: rec.id,
        title: rec.meta.title,
        titleText: rec.meta.titleText,
        icon: rec.meta.icon,
        closeDisabled: rec.meta.closeDisabled === true,
        mode: rec.mode,
        restoreMode: rec.restoreMode,
        close: () => { if (rec.meta.closeDisabled !== true) rec.meta.onClose() },
      }
      entries.push(entry)
      if (entry.mode === 'minimized') minimizedEntries.push(entry)
      else if (entry.mode === 'docked') dockedEntry = entry
    }
    return {
      entries,
      minimizedEntries,
      dockedEntry,
      canDock: this.canDock,
      dockRatio: this.dockRatio,
      resizingDock: this.resizingDock,
    }
  }

  private commit(): void {
    this.snapshotCache = this.buildSnapshot()
    for (const listener of this.listeners) listener()
  }
}

const EMPTY_SERVER_SNAPSHOT: ModalWindowSnapshot = {
  entries: [],
  minimizedEntries: [],
  dockedEntry: null,
  canDock: false,
  dockRatio: DEFAULT_MODAL_DOCK_RATIO,
  resizingDock: false,
}

const NOOP_UNSUBSCRIBE = (): void => {}
const GET_EMPTY = (): ModalWindowSnapshot => EMPTY_SERVER_SNAPSHOT

export const ModalWindowManagerContext = createContext<ModalWindowRegistry | null>(null)
export const useModalWindowRegistry = (): ModalWindowRegistry | null => useContext(ModalWindowManagerContext)

export function useModalWindowSnapshot(): ModalWindowSnapshot {
  const registry = useContext(ModalWindowManagerContext)
  return useSyncExternalStore(
    registry !== null ? registry.subscribe : () => NOOP_UNSUBSCRIBE,
    registry !== null ? registry.getSnapshot : GET_EMPTY,
    GET_EMPTY,
  )
}

export function useHasDockedModalWindow(): boolean {
  const snap = useModalWindowSnapshot()
  return snap.canDock && snap.dockedEntry !== null
}
