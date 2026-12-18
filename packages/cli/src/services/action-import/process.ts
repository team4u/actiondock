const BLOCKED_EXECUTABLES = new Set([
  "sh", "bash", "dash", "ash", "zsh", "ksh", "ksh93", "mksh", "pdksh", "csh", "tcsh", "fish", "yash", "posh", "elvish", "nu", "xonsh",
  "cmd", "command", "pwsh", "pwsh-preview", "powershell", "powershell_ise", "wsl", "cscript", "wscript", "mshta", "rundll32",
  "busybox", "toybox", "env", "sudo", "doas", "runas", "nohup", "setsid", "nice", "stdbuf", "timeout", "xargs", "start", "script",
  "node", "nodejs", "deno", "bun", "npx", "npm", "pnpm", "yarn", "py", "pyw", "luajit", "awk", "gawk", "mawk", "osascript",
]);
const VERSIONED_INTERPRETER = /^(?:pythonw?|pypy|perl|ruby|php|lua|tclsh|wish)[\d.]*$/;
const WINDOWS_DEVICE = /^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/i;
const BLOCKED_ENVIRONMENT_KEYS = new Set([
  "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "TMPDIR", "TMP", "TEMP", "SHELL", "ENV", "BASH_ENV", "BASHOPTS", "SHELLOPTS", "PROMPT_COMMAND", "CDPATH", "IFS", "ZDOTDIR",
  "NODE_OPTIONS", "NODE_PATH", "PSMODULEPATH", "RUBYOPT", "RUBYLIB", "TCLLIBPATH", "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS", "CLASSPATH",
  "GCONV_PATH", "LOCPATH", "LIBPATH", "SHLIB_PATH", "EDITOR", "VISUAL", "PAGER", "SUDO_ASKPASS", "SSH_ASKPASS", "SSH_AUTH_SOCK",
  "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "GIT_EXTERNAL_DIFF", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_PROXY_COMMAND",
  "GIT_EDITOR", "GIT_PAGER", "GH_EDITOR", "GH_PAGER", "GH_CONFIG_DIR", "GIT_CONFIG",
]);
const BLOCKED_ENVIRONMENT_PREFIX = /^(?:LD_|DYLD_|LDR_|BASH_FUNC_|XDG_|PYTHON|PERL|GIT_CONFIG_)/;
const SENSITIVE_OPTION = /(?:^|[-_])(?:password|passwd|passphrase|pwd|token|secret|credentials?|authorization|auth|bearer|api[-_]?key|access[-_]?key|private[-_]?key)(?:$|[-_])/i;
const RESERVED_KEY = /^(?:__proto__|constructor|prototype)$/i;
const FLAG = /^(?:--[A-Za-z0-9][A-Za-z0-9_-]*|-[A-Za-z0-9])$/;

type ArgumentType = "string" | "number" | "integer" | "boolean";
type Argument = string | {
  input: string;
  type: ArgumentType;
  required: boolean;
  flag?: string;
  switch: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function checkFields(value: unknown, fields: readonly string[], location: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${location} 必须是对象`);
  if (Object.keys(value).some((key) => !fields.includes(key))) {
    throw new Error(`${location} 包含未知字段`);
  }
  return value;
}

function readLimit(value: unknown, fallback: number, maximum: number, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${field} 必须是范围为 1 至 ${maximum} 的整数`);
  }
  return value;
}

function checkOption(option: string, location: string): void {
  const name = option.replace(/^[-/]+/, "")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2");
  if (SENSITIVE_OPTION.test(name) || /^(?:user|proxy[-_]user|header|proxy[-_]header|cookie)$/i.test(name)
      || ["-p", "-P", "-u", "-U", "-H", "-b"].includes(option)) {
    throw new Error(`${location} 包含可能传递凭据的选项，请使用环境变量配置引用`);
  }
}

function readArgument(value: unknown, index: number, inputSchema: Record<string, unknown>): Argument {
  const location = `process.args[${index}]`;
  if (typeof value === "string") {
    const trimmed = value.trimStart();
    if (value.includes("\0") || trimmed.startsWith("@")) {
      throw new Error(`${location} 不能包含空字符或引用参数文件`);
    }
    if (/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s]*@/.test(trimmed)) {
      throw new Error(`${location} 包含带凭据的 URL`);
    }
    const option = /^(-[^=:\s]+|\/[A-Za-z][A-Za-z0-9_-]*)(?=[=:]|$)/.exec(trimmed)?.[1];
    if (option !== undefined) {
      if (option.startsWith("-") && option !== "--" && !FLAG.test(option)) {
        throw new Error(`${location} 不支持合并短选项或内嵌短选项值`);
      }
      checkOption(option, location);
    } else if (trimmed.startsWith("-") && trimmed !== "-") {
      throw new Error(`${location} 的固定选项格式不合法`);
    }
    return value;
  }

  const { input, flag, switch: flagSwitch } = checkFields(value, ["input", "flag", "switch"], location);
  const { properties, required } = inputSchema;
  if (typeof input !== "string" || input.length === 0 || input.includes("\0") || RESERVED_KEY.test(input)
      || !isRecord(properties) || !Object.hasOwn(properties, input)) {
    throw new Error(`${location}.input 必须引用已声明的顶层输入字段`);
  }
  const field = properties[input];
  const type = isRecord(field) ? field.type : undefined;
  if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") {
    throw new Error(`${location}.input 必须引用显式声明的字符串、数值或布尔字段`);
  }
  if (flag !== undefined) {
    if (typeof flag !== "string" || !FLAG.test(flag)) {
      throw new Error(`${location}.flag 必须是独立的长选项或单字符短选项`);
    }
    checkOption(flag, `${location}.flag`);
  }
  if (flagSwitch !== undefined && typeof flagSwitch !== "boolean") {
    throw new Error(`${location}.switch 必须是布尔值`);
  }
  if (flagSwitch === true && (type !== "boolean" || flag === undefined)) {
    throw new Error(`${location}.switch 需要布尔输入及固定选项`);
  }
  return { input, type, required: Array.isArray(required) && required.includes(input), flag, switch: flagSwitch === true };
}

export function generateProcess(
  spec: unknown,
  inputSchema: Record<string, unknown>,
  sideEffects: boolean,
): { source: string; secrets: string[] } {
  const processSpec = checkFields(spec, ["executable", "args", "env", "output", "timeoutMs", "maxOutputBytes"], "process");
  const { executable, args, env, output } = processSpec;
  if (typeof executable !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_+.-]*$/.test(executable)
      || executable.endsWith(".") || WINDOWS_DEVICE.test(executable)
      || /\.(?:bat|cmd|ps1|sh|vbs|js|mjs|cjs|py|rb|pl|php)$/i.test(executable)) {
    throw new Error("process.executable 必须是可执行程序名称");
  }
  const executableName = executable.toLowerCase().replace(/\.(?:exe|com)$/, "");
  if (BLOCKED_EXECUTABLES.has(executableName) || VERSIONED_INTERPRETER.test(executableName)) {
    throw new Error("process.executable 不能使用解释器或通用启动器");
  }
  if (!Array.isArray(args)) throw new Error("process.args 必须是数组");
  if (output !== "json" && output !== "text") throw new Error("process.output 必须为 json 或 text");
  const timeoutMs = readLimit(processSpec.timeoutMs, 15_000, 2_147_483_647, "process.timeoutMs");
  const maxOutputBytes = readLimit(processSpec.maxOutputBytes, 1_048_576, Number.MAX_SAFE_INTEGER, "process.maxOutputBytes");
  const argumentSpec = Array.from(args, (arg, index) => readArgument(arg, index, inputSchema));

  const envSpec: Array<[string, string]> = [];
  const envNames = new Set<string>();
  if (env !== undefined) {
    if (!isRecord(env)) throw new Error("process.env 必须是对象");
    for (const [name, mapping] of Object.entries(env)) {
      const foldedName = name.toUpperCase();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || RESERVED_KEY.test(name)
          || BLOCKED_ENVIRONMENT_KEYS.has(foldedName) || BLOCKED_ENVIRONMENT_PREFIX.test(foldedName)) {
        throw new Error("process.env 包含不允许设置的环境变量");
      }
      if (envNames.has(foldedName)) throw new Error("process.env 包含重复的环境变量名称");
      envNames.add(foldedName);
      const { config } = checkFields(mapping, ["config"], "process.env 的配置引用");
      if (typeof config !== "string" || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(config) || RESERVED_KEY.test(config)) {
        throw new Error("process.env 的 config 必须是具体的配置键名");
      }
      envSpec.push([name, config]);
    }
  }

  const source = `import { ActionRuntimeError, decodeText, defineAction, type ProcessRunResult } from "@actiondock/sdk";

type Argument = string | {
  input: string;
  type: "string" | "number" | "integer" | "boolean";
  required: boolean;
  flag?: string;
  switch: boolean;
};

const argumentSpec: Argument[] = ${JSON.stringify(argumentSpec)};
const envSpec: Array<[string, string]> = ${JSON.stringify(envSpec)};

export default defineAction<Record<string, unknown>, unknown>(async (input, ctx) => {
  const args: string[] = [];
  for (const argument of argumentSpec) {
    if (typeof argument === "string") {
      args.push(argument);
      continue;
    }
    if (!Object.hasOwn(input, argument.input)) {
      if (!argument.required) continue;
      throw new ActionRuntimeError({ code: "INVALID_ARGUMENT", message: "缺少进程参数所需的输入字段" });
    }
    const value = input[argument.input];
    const expectedType = argument.type === "integer" ? "number" : argument.type;
    if (typeof value !== expectedType || (typeof value === "number" && !Number.isFinite(value))
        || (argument.type === "integer" && !Number.isInteger(value))) {
      throw new ActionRuntimeError({ code: "INVALID_ARGUMENT", message: "进程参数输入类型不合法" });
    }
    if (argument.switch) {
      if (value === true && argument.flag !== undefined) args.push(argument.flag);
      continue;
    }
    const text = String(value);
    if (/^[-/@]/.test(text.trimStart()) || text.includes("\\0")) {
      throw new ActionRuntimeError({ code: "INVALID_ARGUMENT", message: "进程参数输入不能作为选项或参数文件" });
    }
    if (argument.flag !== undefined) args.push(argument.flag);
    args.push(text);
  }

  const env: Record<string, string> = {};
  for (const [name, key] of envSpec) {
    let value: unknown;
    try {
      value = ctx.config.get(key);
    } catch {
      throw new ActionRuntimeError({ code: "CONFIG_VALUE_INVALID", message: "无法读取进程环境变量所需的配置" });
    }
    if (typeof value !== "string" || value.length === 0 || value.includes("\\0")) {
      throw new ActionRuntimeError({ code: "CONFIG_VALUE_INVALID", message: "进程环境变量所需的配置必须是非空字符串" });
    }
    env[name] = value;
  }

  if (ctx.signal.aborted) {
    throw new ActionRuntimeError({ code: "PROCESS_CANCELLED", message: "进程调用已在启动前取消" });
  }

  let result: ProcessRunResult;
  try {
    result = await ctx.process.run({
      spec: { executable: ${JSON.stringify(executable)}, args, env: { inherit: "allowlisted", set: env }, io: { mode: "pipe" } },
      timeoutMs: ${JSON.stringify(timeoutMs)},
      maxOutputBytes: ${JSON.stringify(maxOutputBytes)},
    }, { signal: ctx.signal });
  } catch (error) {
    const errorCode = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    const code = typeof errorCode === "string" ? errorCode : "";
    if (["ENOENT", "EACCES", "EPERM", "ENOEXEC", "E2BIG"].includes(code)) {
      throw new ActionRuntimeError({ code: "PROCESS_SPAWN_ERROR", message: "无法启动进程，请检查程序是否可用及执行权限" });
    }
    const timedOut = code === "PROCESS_TIMEOUT" || code === "TIMEOUT" || code === "ETIMEDOUT";
    const cancelled = ctx.signal.aborted || code === "PROCESS_CANCELLED";
    const disconnected = ["PROCESS_LOST", "SERVICE_CLOSED", "ECONNRESET", "ECONNABORTED", "EPIPE",
      "ERR_STREAM_PREMATURE_CLOSE", "ERR_IPC_CHANNEL_CLOSED", "ERR_WORKER_NOT_RUNNING"].includes(code);
    if (code === "SERVICE_RESULT_UNKNOWN" || (${sideEffects === true} && (timedOut || cancelled || disconnected))) {
      throw new ActionRuntimeError({ code: "SERVICE_RESULT_UNKNOWN", message: "进程执行结果未知，请先确认外部操作结果" });
    }
    if (timedOut) {
      throw new ActionRuntimeError({ code: "PROCESS_TIMEOUT", message: "进程执行超时" });
    }
    if (cancelled) {
      throw new ActionRuntimeError({ code: "PROCESS_CANCELLED", message: "进程执行已取消" });
    }
    throw new ActionRuntimeError({ code: "PROCESS_FAILED", message: "进程执行失败，请检查目标程序及运行环境" });
  }

  if (result.truncated) {
    throw new ActionRuntimeError({ code: "PROCESS_OUTPUT_LIMIT", message: "进程输出超过字节上限" });
  }
  if (${sideEffects === true} && (result.exit.signal !== null || result.exit.code === null)) {
    throw new ActionRuntimeError({ code: "SERVICE_RESULT_UNKNOWN", message: "无法确认进程执行结果，请先核对外部操作状态" });
  }
  if (result.exit.signal !== null) {
    throw new ActionRuntimeError({ code: "PROCESS_FAILED", message: "进程被信号终止" });
  }
  if (result.exit.code !== 0) {
    const message = result.exit.code === null ? "进程未报告退出码" : \`进程执行失败，退出码为 \${result.exit.code}\`;
    throw new ActionRuntimeError({ code: "PROCESS_FAILED", message });
  }
  const stdout = decodeText(result.chunks.filter((chunk) => chunk.stream === "stdout"));
${output === "text" ? "  return stdout;" : `  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    throw new ActionRuntimeError({ code: "PROCESS_FAILED", message: "进程 stdout 不是有效 JSON" });
  }`}
});
`;

  return { source, secrets: [...new Set(envSpec.map(([, config]) => config))] };
}
