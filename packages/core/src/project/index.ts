export {
  loadActionBindings,
  validateActionBindings,
  resolveActionBinding,
  hasRemoteActionBinding,
  validateCanonicalActionRef,
  validateBindingName,
  type ActionBindings,
  type ActionBindingTarget,
} from "../invocation/bindings";
export * from "./digest";
export * from "./dependencies";
export * from "./config-env";
export * from "./preparation";
export * from "./package-manager";
export * from "./installer-detection";
export * from "./init";
export * from "./loader";
export * from "./lockfile";
export * from "./manifest";
export {
  SNAPSHOT_TRACKED_FILES,
  type TransactionFileRecord,
  type TransactionMetadata,
  type ProjectTransaction,
  isProjectLockHeld,
  isProjectLockHeldAsync,
  acquireProjectLock,
  runFrozenInstall,
  hasPendingTransactions,
  hasPendingTransactionsAsync,
  ensureNoPendingTransactions,
  beginTransaction,
  recoverPendingTransactions,
} from "./transactions";
export * from "./types";
export * from "./types-generator";
export {
  assertPathWithinRoot,
  isPathOutsideBoundary,
  getPackageSlug,
  parseDuration,
  traverseDirectory,
  type TraverseDirectoryEntry,
  type TraverseDirectoryOptions,
} from "../utils";
export {
  isSecretConfigKey,
  maskSecretValue,
  sanitizeConfigDefinitions,
  redactConfigValue,
  redactConfigValueForDeclarations,
  type RedactResult,
} from "../storage/mask";
export {
  isConfigTemplate,
  resolveConfigDeclaration,
  validateConfigDeclarations,
  assertValidConfigDeclarations,
  assertConcreteConfigKey,
  validateConfigValue,
  type ResolvedConfigDeclaration,
} from "./config-declarations";
export {
  runDoctorChecks,
} from "../doctor/doctor";

// 动作入参解析、输出契约分析、校验与格式化（含 BOM 剥离与标准输入有界读取的单一事实源转引）
export {
  resolveInput,
  resolveActionInput,
  resolveValueInput,
  hasValueInput,
  parseValueLiteral,
  buildActionDescribePayload,
  formatActionDetail,
  type FormatActionDetailOptions,
  ACTION_DESCRIBE_SYNTAX_REFERENCE,
  inspectActionTextFieldAnnotation,
  analyzeActionOutputContract,
  type AnnotationInspectionResult,
  type ActionOutputContractInput,
  type ActionOutputContractAnalysis,
  type OutputContractDiagnostic,
  mapInputValidationFailure,
  stripBom,
  readStdinBounded,
  readRegularFileBounded,
  decodeUtf8Strict,
  type ResolveInputOptions,
  type ResolveValueInputOptions,
  type ResolveActionInputOptions,
  type InputResolutionPolicy,
  type ReadStdinBoundedOptions,
} from "../input/index";
export { validateActionInputValue } from "../value-validator";
export { parseJson } from "../input/input-resolver";
export { parseConfigOverrideAssignment } from "../input/config-override";
export {
  InputError,
  FlatInputError,
} from "../input/flat-errors";

// 意图过滤与查询
export {
  filterWithFallbackInfo,
  compileIntentRegex,
  matchIntent,
  type Extractor,
} from "../utils/intent";

export { assertCompilableActionSchema } from "../schema/validator";
