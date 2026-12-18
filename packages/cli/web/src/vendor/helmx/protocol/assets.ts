/** Static cognitive asset contracts: profiles, templates, skills, models, tiers, and providers (browser-safe). */
import { isValidCoreOwnerId } from './namespace.js'

export const PROMPT_MODEL_SCOPES = ['nextTurn', 'session'] as const
export type PromptModelScope = (typeof PROMPT_MODEL_SCOPES)[number]

export const PROFILE_STARTERS_MAX_ITEMS = 20
export const PROFILE_STARTERS_EMPTY_PIN_LIMIT = 6
export const PROFILE_STARTER_LABEL_MAX_LENGTH = 24
export const PROFILE_STARTER_PROMPT_MAX_LENGTH = 4000
export const GLOBAL_TEMPLATES_MAX_ITEMS = 50
export const MODEL_REF_PATTERN = /^[^/\s]+\/[^\s]+$/
export const TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const MODEL_TIER_PREFIX = 'tier' as const
export const MODEL_TIER_DESCRIPTION_MAX_LENGTH = 240
export const MODEL_EXECUTION_MODES = ['llm', 'agent_turn'] as const
export type ModelExecutionMode = (typeof MODEL_EXECUTION_MODES)[number]

const MODEL_TIER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/

export const isValidTemplateId = (id: string): boolean => TEMPLATE_ID_PATTERN.test(id)
export const isValidModelTierId = (id: string): boolean => MODEL_TIER_ID_PATTERN.test(id)

export function parseModelTierRef(ref: string): string | undefined {
  const prefix = `${MODEL_TIER_PREFIX}/`
  if (!ref.startsWith(prefix)) return undefined
  const id = ref.slice(prefix.length)
  return id.length > 0 ? id : undefined
}

export interface ProfileStarterPrompt {
  label: string
  prompt: string
  pinToEmpty?: boolean
  autoSend?: boolean
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
}

export interface PromptTemplate {
  id: string
  label: string
  prompt: string
  autoSend?: boolean
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
}

export interface Profile {
  id: string
  name?: string
  model?: string
  thinkingLevel?: string
  nodeId?: string
  cwd?: string
  tags?: string[]
  skills?: string[]
  managedByPlugin?: string
  restrictToCwd?: boolean
  starters?: ProfileStarterPrompt[]
  system?: string
}

export interface SkillSummary {
  id: string
  name: string
  description?: string
  references: string[]
  managedByPlugin?: string
  source?: 'data' | 'agents' | 'node'
}

export interface ScopedSkillCatalog {
  nodeId: string
  cwd?: string
  skills: SkillSummary[]
  shadowedNodeSkillIds: string[]
  nodeUnavailable?: string
}

/** Whether a Profile's managing owner is active (unmanaged or `core:*` is always active). */
export function isProfileOwnerActive(managedByPlugin: string | undefined, enabledPluginIds: ReadonlySet<string>): boolean {
  return managedByPlugin === undefined || isValidCoreOwnerId(managedByPlugin) || enabledPluginIds.has(managedByPlugin)
}

/** Whether a skill's managing owner is active (same rule as `isProfileOwnerActive`). */
export const isSkillOwnerActive = isProfileOwnerActive

/** Shared skill availability rule for conversation catalogs and `load_skill`. */
export function isSkillAvailable(
  skill: Pick<SkillSummary, 'id' | 'managedByPlugin'>,
  profile: Pick<Profile, 'skills'>,
  enabledPluginIds: ReadonlySet<string>,
): boolean {
  return isSkillOwnerActive(skill.managedByPlugin, enabledPluginIds) && (profile.skills === undefined || profile.skills.includes(skill.id))
}

export interface ModelTierSpec {
  model: string
  thinkingLevel?: string
  description?: string
}

export interface PluginProviderTurnTraceOptions {
  readonly liveDoc: string
  readonly archiveDoc: string
}

export interface ModelTurnTraceSource {
  readonly pluginId: string
  readonly liveDoc: string
  readonly archiveDoc: string
}

export interface ExternalTurnToolStep {
  readonly callId: string
  readonly toolName: string
  readonly input?: unknown
  readonly resultText?: string
  readonly status: 'running' | 'done' | 'error'
  readonly isError?: boolean
  readonly startedAt?: number
  readonly endedAt?: number
  readonly durationMs?: number
  readonly afterContentIndex?: number
  readonly presentationMeta?: Readonly<Record<string, unknown>>
}

export interface ExternalTurnSteeredInput {
  readonly entryId: number
  readonly afterContentIndex: number
}

export interface ExternalTurnTrace {
  readonly turnId: string
  readonly taskId?: number
  readonly attempt?: number
  readonly assistantTimestamp?: number
  readonly toolSteps: ReadonlyArray<ExternalTurnToolStep>
  readonly steeredInputs?: ReadonlyArray<ExternalTurnSteeredInput>
}

export interface ExternalTurnLiveDoc {
  readonly activeTurn?: ExternalTurnTrace | null
}

export interface ExternalTurnArchiveDoc {
  readonly turns?: ReadonlyArray<ExternalTurnTrace>
}

export interface ModelTierCatalogEntry extends ModelTierSpec {
  id: string
  available: boolean
  disabled?: boolean
  thinkingLevels?: string[]
  executionMode?: ModelExecutionMode
  defaultNodeId?: string
  defaultCwd?: string
  turnTrace?: ModelTurnTraceSource
}

export interface ModelCatalogEntry {
  provider: string
  modelId: string
  available: boolean
  contextWindow?: number
  disabled?: boolean
  executionMode?: ModelExecutionMode
  defaultNodeId?: string
  defaultCwd?: string
  turnTrace?: ModelTurnTraceSource
}

export interface ModelCatalog {
  models: ModelCatalogEntry[]
  thinkingLevels: Record<string, string[]>
  defaultModel?: string
  defaultThinkingLevel?: string
  modelThinkingLevels?: Record<string, string>
  defaultCompactionModel?: string
  defaultCompactionThinkingLevel?: string
  modelTiers?: ModelTierCatalogEntry[]
}

export interface ModelProviderSummary {
  id: string
  name: string
  modelCount: number
  authMethods: Array<{ type: 'api_key' | 'oauth'; label: string }>
  dynamic?: boolean
  baseUrl?: string
  pluginId?: string
}

export interface ModelProvidersRefreshResult {
  providers: string[]
  aborted: boolean
  errors: Record<string, string>
  models: ModelCatalogEntry[]
  providerCatalog: ModelProviderSummary[]
}

export type ModelProviderTestStatus =
  | 'ok' | 'auth_failed' | 'unreachable' | 'endpoint_error'
  | 'model_unavailable' | 'unsupported' | 'unconfigured'

export interface ModelProviderTestResult {
  provider: string
  ok: boolean
  status: ModelProviderTestStatus
  reachable: boolean
  authenticated: boolean | null
  modelCount?: number
  discoveredModels?: string[]
  matchedConfiguredModels?: number
  configuredModelCount?: number
  latencyMs: number
  protocol: string
  message: string
}

export interface SetModelFilterBody {
  provider?: string
  disabledModels: string[]
}

export interface SetModelFilterResult {
  catalog: ModelCatalog
}

export interface ProviderConfig {
  id: string
  protocol: 'openai' | 'anthropic'
  baseUrl: string
  models: string[]
  label?: string
  enabled: boolean
}
