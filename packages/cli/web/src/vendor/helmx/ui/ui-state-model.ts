export const UI_STATE_STORAGE_PREFIX = 'helmx:state:v1:'
export const DEFAULT_UI_STATE_MAX_BYTES = 32 * 1024
export const DEFAULT_UI_STATE_MAX_SCOPES = 30

export type UiStateTier = 'session' | 'local' | 'hybrid'
export type UiStateStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & {
  readonly length?: number
  key?: (index: number) => string | null
}

export interface UiStateAddress {
  owner: string
  key: string
  scopeKey?: string
}

export interface UiStateReadWriteOptions<T = unknown> {
  tier?: UiStateTier
  parse?: (raw: unknown) => T | undefined
  serialize?: (value: T) => unknown
  debounceMs?: number
  maxBytes?: number
  maxScopes?: number
}

export interface UiStateStoreOptions {
  sessionStorage?: UiStateStorageLike | null
  localStorage?: UiStateStorageLike | null
  keyPrefix?: string
  autoBindUnload?: boolean
}

interface NormalizedAddress {
  readonly owner: string
  readonly key: string
  readonly scopeKey: string | undefined
  readonly baseKey: string
  readonly canonicalKey: string
}

interface CacheEntry {
  value: unknown
  readonly addr: NormalizedAddress
  ts: number
  persistedTiers: number
}

interface PendingWrite {
  timer: ReturnType<typeof setTimeout>
  readonly addr: NormalizedAddress
  readonly entry: CacheEntry
  readonly json: string
  readonly tier: UiStateTier
}

const DEFAULT_TIER: UiStateTier = 'local'
const MASK_NONE = 0
const MASK_SESSION = 1
const MASK_LOCAL = 2
const MASK_HYBRID = MASK_SESSION | MASK_LOCAL

let cachedEncoder: TextEncoder | undefined
let lastMonotonicTs = 0

const nextTs = (): number => (lastMonotonicTs = Math.max(Date.now(), lastMonotonicTs + 1))
const tierMask = (tier: UiStateTier): number => (tier === 'session' ? MASK_SESSION : tier === 'local' ? MASK_LOCAL : MASK_HYBRID)

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return (cachedEncoder ??= new TextEncoder()).encode(text).byteLength
  return unescape(encodeURIComponent(text)).length
}

function normalizeScopeKey(scopeKey: string | undefined): string | undefined {
  return scopeKey !== undefined && scopeKey.length > 0 ? scopeKey : undefined
}

function normalizeAddress(prefix: string, addr: UiStateAddress): NormalizedAddress {
  const scopeKey = normalizeScopeKey(addr.scopeKey)
  const baseKey = `${prefix}${encodeURIComponent(addr.owner)}:${encodeURIComponent(addr.key)}`
  const canonicalKey = scopeKey !== undefined ? `${baseKey}@${encodeURIComponent(scopeKey)}` : baseKey
  return { owner: addr.owner, key: addr.key, scopeKey, baseKey, canonicalKey }
}

function parseCanonicalKey(prefix: string, rawKey: string): NormalizedAddress | null {
  if (!rawKey.startsWith(prefix)) return null
  const body = rawKey.slice(prefix.length)
  const colonIdx = body.indexOf(':')
  if (body.length === 0 || colonIdx === -1) return null
  const rest = body.slice(colonIdx + 1)
  const atIdx = rest.indexOf('@')
  try {
    const owner = decodeURIComponent(body.slice(0, colonIdx))
    if (atIdx === -1) return normalizeAddress(prefix, { owner, key: decodeURIComponent(rest) })
    const encScope = rest.slice(atIdx + 1)
    if (encScope.length === 0) return null
    return normalizeAddress(prefix, { owner, key: decodeURIComponent(rest.slice(0, atIdx)), scopeKey: decodeURIComponent(encScope) })
  } catch {
    return null
  }
}

function parseStoredEnvelope(raw: string): { readonly v: unknown; readonly t: number } | null {
  try {
    const decoded = JSON.parse(raw)
    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) return null
    const rec = decoded as Record<string, unknown>
    if (!Object.hasOwn(rec, 'v') || typeof rec['t'] !== 'number' || !Number.isFinite(rec['t'])) return null
    return { v: rec['v'], t: rec['t'] }
  } catch {
    return null
  }
}

function resolveDefaultStorage(kind: 'sessionStorage' | 'localStorage'): UiStateStorageLike | null {
  if (typeof window === 'undefined') return null
  try {
    const c = window[kind]
    return c != null && typeof c.getItem === 'function' && typeof c.setItem === 'function' && typeof c.removeItem === 'function' ? c : null
  } catch {
    return null
  }
}

function safeGet(s: UiStateStorageLike | null, key: string): string | null {
  if (s === null) return null
  try { return s.getItem(key) } catch { return null }
}

function safeSet(s: UiStateStorageLike | null, key: string, val: string): boolean {
  if (s === null) return false
  try { s.setItem(key, val); return true } catch { return false }
}

function safeRemove(s: UiStateStorageLike | null, key: string): void {
  if (s === null) return
  try { s.removeItem(key) } catch { /* ignore restricted storage */ }
}

export class UiStateStore {
  private readonly sessionStorage: UiStateStorageLike | null
  private readonly localStorage: UiStateStorageLike | null
  private readonly keyPrefix: string
  private readonly cache = new Map<string, CacheEntry>()
  private readonly knownKeys = new Set<string>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly pendingWrites = new Map<string, PendingWrite>()
  private unbindUnload: (() => void) | null = null

  constructor(options: UiStateStoreOptions = {}) {
    this.sessionStorage = options.sessionStorage === undefined ? resolveDefaultStorage('sessionStorage') : options.sessionStorage
    this.localStorage = options.localStorage === undefined ? resolveDefaultStorage('localStorage') : options.localStorage
    this.keyPrefix = options.keyPrefix ?? UI_STATE_STORAGE_PREFIX
    if (options.autoBindUnload !== false) this.bindUnloadListeners()
  }

  get<T>(addr: UiStateAddress, initialValue: T, options?: UiStateReadWriteOptions<T>): T {
    const normalized = normalizeAddress(this.keyPrefix, addr)
    const cached = this.cache.get(normalized.canonicalKey)
    if (cached !== undefined) return cached.value as T
    for (const { storage, mask } of this.resolveReadStorages(options?.tier ?? DEFAULT_TIER)) {
      const raw = safeGet(storage, normalized.canonicalKey)
      if (raw === null) continue
      const parsed = this.parseRawEnvelope(raw, options?.parse)
      if (!parsed.ok) continue
      this.knownKeys.add(normalized.canonicalKey)
      this.cache.set(normalized.canonicalKey, { value: parsed.value, addr: normalized, ts: parsed.ts, persistedTiers: mask })
      return parsed.value
    }
    return initialValue
  }

  has<T = unknown>(addr: UiStateAddress, options?: UiStateReadWriteOptions<T>): boolean {
    const normalized = normalizeAddress(this.keyPrefix, addr)
    if (this.cache.has(normalized.canonicalKey)) return true
    for (const { storage } of this.resolveReadStorages(options?.tier ?? DEFAULT_TIER)) {
      const raw = safeGet(storage, normalized.canonicalKey)
      if (raw !== null && this.parseRawEnvelope(raw, options?.parse).ok) return true
    }
    return false
  }

  set<T>(addr: UiStateAddress, value: T, options?: UiStateReadWriteOptions<T>): void {
    const normalized = normalizeAddress(this.keyPrefix, addr)
    const tier = options?.tier ?? DEFAULT_TIER
    const requestedMask = tierMask(tier)
    const maxBytes = options?.maxBytes ?? DEFAULT_UI_STATE_MAX_BYTES
    const maxScopes = options?.maxScopes ?? DEFAULT_UI_STATE_MAX_SCOPES
    const debounceMs = options?.debounceMs ?? 0

    const existing = this.cache.get(normalized.canonicalKey)
    const sameValue = existing !== undefined && Object.is(existing.value, value)
    if (sameValue) {
      const pending = this.pendingWrites.get(normalized.canonicalKey)
      const covered =
        (existing.persistedTiers & requestedMask) === requestedMask ||
        (debounceMs > 0 && pending !== undefined && ((existing.persistedTiers | tierMask(pending.tier)) & requestedMask) === requestedMask)
      if (covered) return
    }

    const ts = nextTs()
    const entry: CacheEntry = {
      value,
      addr: normalized,
      ts,
      persistedTiers: sameValue ? existing.persistedTiers : MASK_NONE,
    }
    this.cache.set(normalized.canonicalKey, entry)
    this.knownKeys.add(normalized.canonicalKey)
    this.cancelPendingWrite(normalized.canonicalKey)

    const encoded = this.serializeEnvelope(value, ts, options?.serialize)
    if (encoded === null || utf8ByteLength(encoded) > maxBytes) {
      entry.persistedTiers &= ~requestedMask
      this.removeFromTiers(normalized, tier)
    } else if (debounceMs > 0) {
      const timer = setTimeout(() => {
        this.pendingWrites.delete(normalized.canonicalKey)
        const writtenMask = this.writeToTiers(normalized, encoded, tier)
        if (this.cache.get(normalized.canonicalKey) === entry) entry.persistedTiers |= writtenMask
      }, debounceMs)
      this.pendingWrites.set(normalized.canonicalKey, { timer, addr: normalized, entry, json: encoded, tier })
    } else {
      entry.persistedTiers |= this.writeToTiers(normalized, encoded, tier)
    }

    const evictedKeys = normalized.scopeKey !== undefined ? this.evictOverflowScopes(normalized, maxScopes) : []
    this.notifyKey(normalized.canonicalKey)
    for (const key of evictedKeys) this.notifyKey(key)
  }

  clear<T = unknown>(addr: UiStateAddress, options?: UiStateReadWriteOptions<T>): void {
    const normalized = normalizeAddress(this.keyPrefix, addr)
    this.cancelPendingWrite(normalized.canonicalKey)
    this.cache.delete(normalized.canonicalKey)
    if (options?.tier === undefined || options.tier === 'hybrid') {
      this.knownKeys.delete(normalized.canonicalKey)
      for (const s of this.resolveAllStorages()) safeRemove(s, normalized.canonicalKey)
    } else {
      this.removeFromTiers(normalized, options.tier)
      if (this.resolveAllStorages().length <= 1) this.knownKeys.delete(normalized.canonicalKey)
    }
    this.notifyKey(normalized.canonicalKey)
  }

  subscribe(addr: UiStateAddress, listener: () => void): () => void {
    const { canonicalKey } = normalizeAddress(this.keyPrefix, addr)
    let set = this.listeners.get(canonicalKey)
    if (!set) this.listeners.set(canonicalKey, (set = new Set()))
    set.add(listener)
    return () => {
      const cur = this.listeners.get(canonicalKey)
      if (!cur) return
      cur.delete(listener)
      if (cur.size === 0) this.listeners.delete(canonicalKey)
    }
  }

  flushAll(): void {
    if (this.pendingWrites.size === 0) return
    const snapshot = [...this.pendingWrites.values()]
    this.pendingWrites.clear()
    for (const p of snapshot) {
      clearTimeout(p.timer)
      const mask = this.writeToTiers(p.addr, p.json, p.tier)
      if (this.cache.get(p.addr.canonicalKey) === p.entry) p.entry.persistedTiers |= mask
    }
  }

  evictScope(scopeKey: string): void {
    const target = normalizeScopeKey(scopeKey)
    if (target === undefined) return
    this.evictMatching(this.keyPrefix, (key) => parseCanonicalKey(this.keyPrefix, key)?.scopeKey === target)
  }

  evictOwner(owner: string): void {
    this.evictMatching(`${this.keyPrefix}${encodeURIComponent(owner)}:`, () => true)
  }

  clearAll(): void {
    for (const p of this.pendingWrites.values()) clearTimeout(p.timer)
    this.pendingWrites.clear()
    const toRemove = this.collectCandidateKeys(this.keyPrefix)
    this.cache.clear()
    this.knownKeys.clear()
    for (const s of this.resolveAllStorages()) {
      for (const key of toRemove) safeRemove(s, key)
    }
    for (const key of [...this.listeners.keys()]) this.notifyKey(key)
  }

  dispose(): void {
    this.flushAll()
    for (const p of this.pendingWrites.values()) clearTimeout(p.timer)
    this.pendingWrites.clear()
    this.unbindUnload?.()
    this.unbindUnload = null
  }

  private evictMatching(prefix: string, predicate: (key: string) => boolean): void {
    const candidates = this.collectCandidateKeys(prefix)
    for (const key of this.listeners.keys()) {
      if (key.startsWith(prefix)) candidates.add(key)
    }
    const storages = this.resolveAllStorages()
    const affected: string[] = []
    for (const key of candidates) {
      if (!predicate(key)) continue
      affected.push(key)
      this.deleteKeyEverywhere(key, storages)
    }
    for (const key of affected) this.notifyKey(key)
  }

  private deleteKeyEverywhere(key: string, storages: UiStateStorageLike[]): void {
    this.cancelPendingWrite(key)
    this.cache.delete(key)
    this.knownKeys.delete(key)
    for (const s of storages) safeRemove(s, key)
  }

  private bindUnloadListeners(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const onPageHide = () => this.flushAll()
    const hasDoc = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    const onVis = () => { if (typeof document !== 'undefined' && document.visibilityState === 'hidden') this.flushAll() }
    window.addEventListener('pagehide', onPageHide)
    if (hasDoc) document.addEventListener('visibilitychange', onVis)
    this.unbindUnload = () => {
      window.removeEventListener('pagehide', onPageHide)
      if (hasDoc && typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis)
    }
  }

  private resolveReadStorages(tier: UiStateTier): Array<{ storage: UiStateStorageLike; mask: number }> {
    const out: Array<{ storage: UiStateStorageLike; mask: number }> = []
    if ((tier === 'session' || tier === 'hybrid') && this.sessionStorage !== null) out.push({ storage: this.sessionStorage, mask: MASK_SESSION })
    if ((tier === 'local' || tier === 'hybrid') && this.localStorage !== null && this.localStorage !== this.sessionStorage) {
      out.push({ storage: this.localStorage, mask: MASK_LOCAL })
    }
    return out
  }

  private resolveAllStorages(): UiStateStorageLike[] {
    return this.resolveReadStorages('hybrid').map((r) => r.storage)
  }

  private collectCandidateKeys(prefix: string): Set<string> {
    const keys = new Set<string>()
    for (const src of [this.cache.keys(), this.pendingWrites.keys(), this.knownKeys]) {
      for (const k of src) if (k.startsWith(prefix)) keys.add(k)
    }
    for (const s of this.resolveAllStorages()) {
      if (typeof s.key !== 'function') continue
      try {
        const len = typeof s.length === 'number' ? s.length : 0
        for (let i = 0; i < len; i++) {
          const k = s.key(i)
          if (typeof k === 'string' && k.startsWith(prefix)) keys.add(k)
        }
      } catch { /* ignore */ }
    }
    return keys
  }

  private parseRawEnvelope<T>(raw: string, parse?: (raw: unknown) => T | undefined): { ok: true; value: T; ts: number } | { ok: false } {
    const env = parseStoredEnvelope(raw)
    if (env === null) return { ok: false }
    if (parse === undefined) return { ok: true, value: env.v as T, ts: env.t }
    try {
      const validated = parse(env.v)
      return validated === undefined ? { ok: false } : { ok: true, value: validated, ts: env.t }
    } catch {
      return { ok: false }
    }
  }

  private serializeEnvelope<T>(value: T, ts: number, serialize?: (value: T) => unknown): string | null {
    try {
      const payload = serialize !== undefined ? serialize(value) : value
      if (payload === undefined) return null
      const json = JSON.stringify({ v: payload, t: ts })
      return typeof json === 'string' ? json : null
    } catch {
      return null
    }
  }

  private cancelPendingWrite(key: string): void {
    const p = this.pendingWrites.get(key)
    if (!p) return
    clearTimeout(p.timer)
    this.pendingWrites.delete(key)
  }

  private writeToTiers(addr: NormalizedAddress, json: string, tier: UiStateTier): number {
    let ok = MASK_NONE
    if (tier === 'session' || tier === 'hybrid') {
      if (this.sessionStorage === null || safeSet(this.sessionStorage, addr.canonicalKey, json)) ok |= MASK_SESSION
      else safeRemove(this.sessionStorage, addr.canonicalKey)
    }
    if (tier === 'local' || tier === 'hybrid') {
      if (this.localStorage === null) ok |= MASK_LOCAL
      else if (this.localStorage === this.sessionStorage) { if (ok & MASK_SESSION) ok |= MASK_LOCAL }
      else if (safeSet(this.localStorage, addr.canonicalKey, json)) ok |= MASK_LOCAL
      else safeRemove(this.localStorage, addr.canonicalKey)
    }
    return ok
  }

  private removeFromTiers(addr: NormalizedAddress, tier: UiStateTier): void {
    for (const { storage } of this.resolveReadStorages(tier)) safeRemove(storage, addr.canonicalKey)
  }

  private evictOverflowScopes(addr: NormalizedAddress, maxScopes: number): string[] {
    const limit = Math.max(1, Math.floor(maxScopes))
    const candidates = this.collectCandidateKeys(`${addr.baseKey}@`)
    candidates.add(addr.canonicalKey)
    if (candidates.size <= limit) return []

    const storages = this.resolveAllStorages()
    const liveOthers: Array<{ key: string; ts: number }> = []
    for (const key of candidates) {
      if (key === addr.canonicalKey) continue
      const cached = this.cache.get(key)
      if (cached !== undefined) {
        liveOthers.push({ key, ts: cached.ts })
        continue
      }
      let found = false
      let latestTs = 0
      for (const s of storages) {
        const raw = safeGet(s, key)
        if (raw === null) continue
        found = true
        const env = parseStoredEnvelope(raw)
        if (env !== null && env.t > latestTs) latestTs = env.t
      }
      if (found) liveOthers.push({ key, ts: latestTs })
      else this.knownKeys.delete(key)
    }

    const overflow = liveOthers.length + 1 - limit
    if (overflow <= 0) return []
    liveOthers.sort((a, b) => a.ts - b.ts)
    const evicted: string[] = []
    for (let i = 0; i < overflow; i++) {
      const victim = liveOthers[i]
      if (!victim) break
      this.deleteKeyEverywhere(victim.key, storages)
      evicted.push(victim.key)
    }
    return evicted
  }

  private notifyKey(canonicalKey: string): void {
    const set = this.listeners.get(canonicalKey)
    if (!set || set.size === 0) return
    for (const fn of [...set]) fn()
  }
}
