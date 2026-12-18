export const STATUS_LIGHT_TONES = ['working', 'background', 'blocked', 'done', 'failed', 'aborted', 'pending', 'idle'] as const
export type StatusLightTone = (typeof STATUS_LIGHT_TONES)[number]

export const STATUS_LIGHT_PRIORITY: Readonly<Record<StatusLightTone, number>> = {
  failed: 6, blocked: 5, done: 4, working: 3, background: 2, aborted: 0, pending: 0, idle: 0,
}

const TONE_ALIASES: Readonly<Record<string, StatusLightTone>> = {
  working: 'working', running: 'working', active: 'working', streaming: 'working', executing: 'working',
  background: 'background',
  blocked: 'blocked', waiting: 'blocked', approving: 'blocked',
  done: 'done', completed: 'done', success: 'done', succeeded: 'done', passed: 'done', ok: 'done',
  settled: 'done', configured: 'done', online: 'done', connected: 'done',
  failed: 'failed', error: 'failed', err: 'failed',
  aborted: 'aborted', cancelled: 'aborted', canceled: 'aborted', superseded: 'aborted', stopped: 'aborted',
  pending: 'pending', queued: 'pending', skipped: 'pending', 'not-configured': 'pending', unconfigured: 'pending',
  idle: 'idle', offline: 'idle', disconnected: 'idle', disabled: 'idle',
}

export function isKnownStatusLightStatus(status: string | undefined): boolean {
  return Boolean(status) && Object.hasOwn(TONE_ALIASES, status!.toLowerCase())
}

export function normalizeStatusLightTone(status: string | undefined): StatusLightTone {
  if (!status) return 'pending'
  const key = status.toLowerCase()
  return Object.hasOwn(TONE_ALIASES, key) ? TONE_ALIASES[key]! : 'pending'
}

export function statusLightDotClass(tone: StatusLightTone): string {
  return tone === 'idle' ? 'status-dot' : tone === 'failed' ? 'status-dot status-dot-error' : `status-dot status-dot-${tone}`
}
