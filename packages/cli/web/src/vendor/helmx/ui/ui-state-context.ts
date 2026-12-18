import { createContext, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useUiScopeId } from './ui-scope-context.js'
import type { UiStateAddress, UiStateReadWriteOptions, UiStateStore } from './ui-state-model.js'

export interface UiStateScopeValue {
  readonly owner: string
  readonly scopeKey?: string
  readonly ownerLocked: boolean
}

export const UiStateStoreContext = createContext<UiStateStore | null>(null)
export const UiStateScopeContext = createContext<UiStateScopeValue | null>(null)
export const useUiStateStore = (): UiStateStore | null => useContext(UiStateStoreContext)

export function useUiStateScope(): UiStateScopeValue {
  const scopeCtx = useContext(UiStateScopeContext)
  const uiScopeId = useUiScopeId()
  return useMemo<UiStateScopeValue>(
    () => scopeCtx ?? { owner: uiScopeId !== undefined ? `plugin:${uiScopeId}` : 'host', ownerLocked: false },
    [scopeCtx, uiScopeId],
  )
}

export interface UsePersistedStateOptions<T = unknown> extends UiStateReadWriteOptions<T> {
  scopeKey?: string
  owner?: string
  enabled?: boolean
}

const NOOP_UNSUBSCRIBE = (): void => {}
const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined)

export function usePersistedState<T>(
  key: string,
  initialValue: T | (() => T),
  options?: UsePersistedStateOptions<T>,
): readonly [T, (next: T | ((prev: T) => T)) => void, () => void] {
  const store = useUiStateStore()
  const scope = useUiStateScope()
  const resolvedOwner = scope.ownerLocked ? scope.owner : (nonEmpty(options?.owner) ?? scope.owner)
  const resolvedScopeKey = options?.scopeKey !== undefined ? nonEmpty(options.scopeKey) : nonEmpty(scope.scopeKey)
  const isPersisted = store !== null && options?.enabled !== false

  const addr = useMemo<UiStateAddress>(
    () => (resolvedScopeKey !== undefined ? { owner: resolvedOwner, key, scopeKey: resolvedScopeKey } : { owner: resolvedOwner, key }),
    [resolvedOwner, key, resolvedScopeKey],
  )
  const addrKey = `${resolvedOwner}\u0000${key}\u0000${resolvedScopeKey ?? ''}`

  const initialCacheRef = useRef<{ addrKey: string; value: T } | null>(null)
  if (initialCacheRef.current === null || initialCacheRef.current.addrKey !== addrKey) {
    initialCacheRef.current = { addrKey, value: typeof initialValue === 'function' ? (initialValue as () => T)() : initialValue }
  }
  const stableInitial = initialCacheRef.current.value
  const optionsRef = useRef(options)
  optionsRef.current = options

  const [fallback, setFallback] = useState(() => ({ addrKey, value: stableInitial }))
  if (!isPersisted && fallback.addrKey !== addrKey) setFallback({ addrKey, value: stableInitial })

  const subscribe = useCallback((listener: () => void) => (isPersisted && store ? store.subscribe(addr, listener) : NOOP_UNSUBSCRIBE), [isPersisted, store, addr])
  const getSnapshot = useCallback(() => (isPersisted && store ? store.get(addr, stableInitial, optionsRef.current) : stableInitial), [isPersisted, store, addr, stableInitial])
  const persistedValue = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const setValue = useCallback(
    (next: T | ((prev: T) => T)): void => {
      const resolve = (cur: T) => (typeof next === 'function' ? (next as (prev: T) => T)(cur) : next)
      if (!isPersisted || !store) {
        setFallback((prev) => ({ addrKey, value: resolve(prev.addrKey === addrKey ? prev.value : stableInitial) }))
        return
      }
      store.set(addr, resolve(store.get(addr, stableInitial, optionsRef.current)), optionsRef.current)
    },
    [isPersisted, store, addr, addrKey, stableInitial],
  )

  const clearValue = useCallback((): void => {
    if (!isPersisted || !store) setFallback({ addrKey, value: stableInitial })
    else store.clear(addr, optionsRef.current)
  }, [isPersisted, store, addr, addrKey, stableInitial])

  return [isPersisted ? persistedValue : (fallback.addrKey === addrKey ? fallback.value : stableInitial), setValue, clearValue] as const
}
