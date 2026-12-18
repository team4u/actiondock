/** Shared browser-safe locale contract (`LocalizedText` display copy vs `ExecutionText` execution copy). */
export const HELMX_LOCALES = ['en', 'zh-CN'] as const
export type HelmxLocale = (typeof HELMX_LOCALES)[number]
export const DEFAULT_HELMX_LOCALE: HelmxLocale = 'en'

export const isHelmxLocale = (value: unknown): value is HelmxLocale => value === 'en' || value === 'zh-CN'

export function normalizeLocaleTag(tag: string | null | undefined): HelmxLocale {
  if (typeof tag !== 'string') return DEFAULT_HELMX_LOCALE
  const normalized = tag.trim().toLowerCase()
  return normalized === 'zh' || normalized.startsWith('zh-') ? 'zh-CN' : DEFAULT_HELMX_LOCALE
}

export type LocalizedText = string | Readonly<Partial<Record<HelmxLocale, string>>>
export type ExecutionText = string
export type LocaleTranslator = (text: LocalizedText) => string

export function parseLocalizedText(value: unknown): LocalizedText | undefined {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  let entries = 0
  for (const [key, text] of Object.entries(value)) {
    if (!isHelmxLocale(key) || typeof text !== 'string') return undefined
    entries += 1
  }
  return entries > 0 ? (value as LocalizedText) : undefined
}

export function parseNonEmptyLocalizedText(value: unknown): LocalizedText | undefined {
  const parsed = parseLocalizedText(value)
  if (parsed === undefined) return undefined
  if (typeof parsed === 'string') return parsed.trim().length > 0 ? parsed : undefined
  return Object.values(parsed).every((t) => t.trim().length > 0) ? parsed : undefined
}

export function resolveLocalizedText(text: LocalizedText, locale: HelmxLocale): string {
  if (typeof text === 'string') return text
  if (typeof text[locale] === 'string') return text[locale]
  if (typeof text[DEFAULT_HELMX_LOCALE] === 'string') return text[DEFAULT_HELMX_LOCALE]
  for (const candidate of HELMX_LOCALES) if (typeof text[candidate] === 'string') return text[candidate]
  return ''
}

export const LOCALIZED_TEXT_JSON_SCHEMA = {
  anyOf: [
    { type: 'string', minLength: 1 },
    { type: 'object', additionalProperties: false, minProperties: 1, properties: { en: { type: 'string' }, 'zh-CN': { type: 'string' } } },
  ],
} as const

export const createLocaleTranslator = (locale: HelmxLocale): LocaleTranslator => (text) => resolveLocalizedText(text, locale)
