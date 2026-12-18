/** Cross-package dependency-free micro utilities (browser-safe single source of truth). */
import { MODEL_TIER_PREFIX, TEMPLATE_ID_PATTERN, isValidTemplateId, parseModelTierRef } from './assets.js'
import { HelmxError } from './error.js'

export const ENV_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
export const LOCAL_NODE_HOST_HINT = '"local" refers to the Hub process host (not the Docker host if Hub runs in a container)'

export const escapeXml = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

export const isJsonObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export const isRecord = isJsonObject

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!isJsonObject(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

export function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message
  try { return String(err) } catch { return Object.prototype.toString.call(err) }
}

export function formatModelShortName(modelRef: string | undefined): string {
  if (modelRef === undefined) return ''
  const trimmed = modelRef.trim()
  if (trimmed === '') return ''
  if (trimmed.startsWith(`${MODEL_TIER_PREFIX}/`) && trimmed.length > MODEL_TIER_PREFIX.length + 1) return trimmed
  const slashIdx = trimmed.lastIndexOf('/')
  if (slashIdx >= 0 && slashIdx < trimmed.length - 1) {
    const last = trimmed.slice(slashIdx + 1)
    if (last.toLowerCase() === 'default' && slashIdx > 0) {
      const prev = trimmed.slice(trimmed.lastIndexOf('/', slashIdx - 1) + 1, slashIdx)
      if (prev !== '') return `${prev}/${last}`
    }
    return last
  }
  return trimmed
}

export const isValidEnvName = (name: string): boolean => ENV_NAME_REGEX.test(name)
export const compareCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export function codePointLength(text: string): number {
  let count = 0
  for (const _ of text) count += 1
  return count
}

export const isValidProfileId = (id: string): boolean => /^[a-z0-9][a-z0-9-]{0,63}$/.test(id)

export function assertProfileId(id: string): void {
  if (isValidProfileId(id)) return
  if (parseModelTierRef(id) !== undefined) {
    throw new HelmxError(
      'validation_error',
      `invalid profile id '${id}': 'tier/<id>' is a model tier, not a Profile ID; pass '${id}' via the 'model' parameter instead`,
      400,
      { profileId: id },
    )
  }
  throw new HelmxError('validation_error', `illegal profile id: ${id} (only allows a-z 0-9 and hyphen)`, 400, { profileId: id })
}

export const illegalTemplateIdMessage = (id: unknown): string =>
  `illegal template id: ${String(id)} (must match /${TEMPLATE_ID_PATTERN.source}/)`

export function assertTemplateId(id: string): void {
  if (!isValidTemplateId(id)) throw new HelmxError('validation_error', illegalTemplateIdMessage(id), 400, { templateId: id })
}

export function agentTypeSyntaxError(agentType: string): string | undefined {
  if (agentType === '' || isValidProfileId(agentType)) return undefined
  const colon = agentType.indexOf(':')
  if (colon > 0 && colon < agentType.length - 1 && !/\s/.test(agentType)) return undefined
  if (parseModelTierRef(agentType) !== undefined) {
    return (
      `invalid agentType '${agentType}': 'tier/<id>' is a model tier, not a Profile ID or external runtime; ` +
      `pass '${agentType}' via the 'model' parameter instead, and omit 'agentType' or pass a Profile ID from <available_profiles>`
    )
  }
  if (agentType.startsWith('@') && isValidProfileId(agentType.slice(1))) {
    return `invalid agentType '${agentType}': do not include the '@' mention prefix; pass the bare Profile ID '${agentType.slice(1)}' directly`
  }
  return (
    `invalid agentType '${agentType}': expected a lowercase Profile ID (a-z, 0-9, hyphen; e.g. 'assistant') ` +
    `or an external runtime '<namespace>:<kind>' (e.g. 'herdr:agy'); to select a model or model tier, use the 'model' parameter instead`
  )
}

export function assertAgentTypeSyntax(agentType: unknown): void {
  if (agentType === undefined) return
  if (typeof agentType !== 'string') {
    throw new HelmxError('validation_error', `agentType must be a string (received ${agentType === null ? 'null' : typeof agentType})`, 400, { agentType })
  }
  const error = agentTypeSyntaxError(agentType)
  if (error !== undefined) throw new HelmxError('validation_error', error, 400, { agentType })
}

export function cwdNotFoundError(
  nodeId: string,
  cwd: string,
  options?: { readonly reason?: string; readonly detailField?: 'cwd' | 'sourceCwd'; readonly redact?: (text: string) => string },
): HelmxError {
  const safeCwd = options?.redact ? options.redact(cwd) : cwd
  const detailField = options?.detailField ?? 'cwd'
  const reasonSuffix = options?.reason ? ` (${options.reason})` : ''
  const hostHint = nodeId === 'local' ? ` — ${LOCAL_NODE_HOST_HINT}` : ''
  return new HelmxError('cwd_not_found', `Working directory '${safeCwd}' does not exist or is not a directory on node '${nodeId}'${reasonSuffix}${hostHint}`, 400, { nodeId, [detailField]: safeCwd })
}

export interface DirectoryProbeEnv<TContext> {
  fileInfo(path: string, context: TContext): Promise<
    | { readonly ok: true; readonly value: { readonly kind: string } }
    | { readonly ok: false; readonly error: { readonly code?: string; readonly message?: string } }
  >
  canonicalPath?(path: string, context: TContext): Promise<
    | { readonly ok: true; readonly value: string }
    | { readonly ok: false; readonly error: { readonly code?: string; readonly message?: string } }
  >
}

function throwMappedProbeFailure(
  nodeId: string,
  rawCwd: string,
  error: { readonly code?: string; readonly message?: string },
  options?: { readonly detailField?: 'cwd' | 'sourceCwd'; readonly redact?: (text: string) => string },
): never {
  const redact = options?.redact ?? ((t: string) => t)
  const safeCwd = redact(rawCwd)
  const safeMsg = redact(error.message ?? '')
  const detailField = options?.detailField ?? 'cwd'
  if (error.code === 'not_found' || error.code === 'not_directory') {
    throw cwdNotFoundError(nodeId, safeCwd, { ...(safeMsg ? { reason: safeMsg } : {}), detailField })
  }
  if (error.code === 'permission_denied') {
    throw new HelmxError('permission_denied', `Permission denied checking working directory '${safeCwd}' on node '${nodeId}'${safeMsg ? `: ${safeMsg}` : ''}`, 403, { nodeId, [detailField]: safeCwd })
  }
  if (error.code === 'aborted') {
    throw new HelmxError('aborted', safeMsg || 'Working directory check aborted', 499, { nodeId })
  }
  throw new HelmxError('cwd_check_failed', `Failed to verify working directory '${safeCwd}' on node '${nodeId}'${safeMsg ? `: ${safeMsg}` : ''}`, 502, {
    nodeId,
    [detailField]: safeCwd,
    ...(error.code ? { code: error.code } : {}),
  })
}

/** Verify that `cwd` exists and resolves to a directory on `env` (resolving leaf symlinks cleanly). */
export async function assertDirectoryOnEnv<TContext>(
  env: DirectoryProbeEnv<TContext>,
  nodeId: string,
  cwd: string,
  context: TContext,
  options?: { readonly detailField?: 'cwd' | 'sourceCwd'; readonly redact?: (text: string) => string },
): Promise<void> {
  const redact = options?.redact ?? ((t: string) => t)
  const detailField = options?.detailField ?? 'cwd'
  const info = await env.fileInfo(cwd, context)
  if (!info.ok) throwMappedProbeFailure(nodeId, cwd, info.error, options)
  if (info.value.kind === 'directory') return
  if (info.value.kind === 'symlink' && typeof env.canonicalPath === 'function') {
    const canon = await env.canonicalPath(cwd, context)
    if (!canon.ok) throwMappedProbeFailure(nodeId, cwd, canon.error, options)
    const targetInfo = await env.fileInfo(canon.value, context)
    if (!targetInfo.ok) throwMappedProbeFailure(nodeId, cwd, targetInfo.error, options)
    if (targetInfo.value.kind === 'directory') return
    throw cwdNotFoundError(nodeId, redact(cwd), { reason: `symlink target is ${targetInfo.value.kind}, not a directory`, detailField })
  }
  throw cwdNotFoundError(nodeId, redact(cwd), { reason: `path is ${info.value.kind}, not a directory`, detailField })
}
