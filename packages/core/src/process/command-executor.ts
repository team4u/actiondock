import type { LaunchSpec } from "@actiondock/sdk";
import {
  INVALID_ARGUMENT,
  INPUT_CLOSED,
  PROCESS_CANCELLED,
  PROCESS_SPAWN_ERROR,
  PROCESS_TIMEOUT,
  ProcessError,
} from "../errors";
import type { ProcessDriver, ProcessHandle, ProcessObserver } from "./driver";
import { NodeProcessDriver } from "./process-driver";

/**
 * 工程工具命令执行配置选项。
 */
export interface ExecuteCommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  driver?: ProcessDriver;
}

/**
 * 工程工具命令执行结果。
 */
export interface CommandExecutionResult {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

/**
 * 独立深拷贝字节切片，脱离原始底层 ArrayBuffer 并杜绝驱动缓冲区复用污染。
 */
function cloneSlice(source: Uint8Array, length: number): Uint8Array {
  const cloned = new Uint8Array(length);
  cloned.set(source.subarray(0, length));
  return cloned;
}

/** 一次性命令执行的中止原因分类 */
type AbortReason =
  | "cancelled"
  | "timeout"
  | "drain-timeout"
  | "host-lost"
  | "output-error"
  | "fault";

/**
 * 辅助将多个字节切片合并并解码为 UTF-8 文本。
 */
function decodeChunks(chunks: Uint8Array[], totalBytes: number): string {
  if (totalBytes === 0) {
    return "";
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

interface StreamBuffer {
  push(data: Uint8Array): void;
  decode(): string;
  readonly truncated: boolean;
}

/**
 * 单流有界输出缓冲。
 *
 * 契约：
 * - 超出上限的切片截断保留并置 truncated，之后的数据仅标记不再累积；
 * - 捕获字节经独立深拷贝隔离，脱离驱动底层缓冲区以防复用污染；
 * - decode 一次性合并全部切片并按 UTF-8 解码。
 */
function makeStreamBuffer(maxBytes: number): StreamBuffer {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  return {
    push(data: Uint8Array): void {
      const remaining = maxBytes - totalBytes;
      if (remaining > 0) {
        if (data.byteLength <= remaining) {
          chunks.push(cloneSlice(data, data.byteLength));
          totalBytes += data.byteLength;
        } else {
          chunks.push(cloneSlice(data, remaining));
          totalBytes += remaining;
          truncated = true;
        }
      } else {
        truncated = true;
      }
    },
    decode(): string {
      return decodeChunks(chunks, totalBytes);
    },
    get truncated(): boolean {
      return truncated;
    },
  };
}

/**
 * 参数合法性前置校验纯函数：maxOutputBytes 与 timeoutMs 的双重前置检查。
 */
function validateExecuteCommandOptions(options?: ExecuteCommandOptions): void {
  if (options?.maxOutputBytes !== undefined) {
    if (
      !Number.isSafeInteger(options.maxOutputBytes) ||
      options.maxOutputBytes < 0
    ) {
      throw new ProcessError(
        INVALID_ARGUMENT,
        "maxOutputBytes must be a non-negative finite number"
      );
    }
  }

  if (options?.timeoutMs !== undefined) {
    if (
      !Number.isFinite(options.timeoutMs) ||
      options.timeoutMs > 2_147_483_647 ||
      options.timeoutMs < 0
    ) {
      throw new ProcessError(
        INVALID_ARGUMENT,
        "timeoutMs must be a non-negative finite number"
      );
    }
  }
}

/**
 * 组装环境变量白名单纯函数：未传 env 时显式复制 process.env 中非 undefined 项，
 * 通过 inherit: 'none' 保留私有凭据与配置。
 */
function buildLaunchEnv(env?: Record<string, string | undefined>): Record<string, string> {
  const envSet: Record<string, string> = {};
  if (env) {
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) {
        envSet[k] = v;
      }
    }
  } else {
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) {
        envSet[k] = v;
      }
    }
  }
  return envSet;
}

/**
 * 单次命令运行的会话状态机：中止触发、输出分发、解码器冲刷与
 * observer 生命周期收敛为独立类，主函数仅保留编排主干。
 */
class CommandRunSession {
  private readonly stdoutBuffer: StreamBuffer;
  private readonly stderrBuffer: StreamBuffer;
  private readonly stdoutDecoder: TextDecoder | undefined;
  private readonly stderrDecoder: TextDecoder | undefined;
  private readonly executable: string;
  private readonly args: readonly string[];
  private readonly options: ExecuteCommandOptions | undefined;

  private abortReason: AbortReason | null = null;
  private abortCause: unknown = null;
  private resolveAbort!: () => void;
  public readonly abortTriggeredPromise: Promise<void>;

  public readonly state: {
    exitResult: { code: number | null; signal: string | null } | null;
    faultError: Error | null;
    closed: boolean;
  } = { exitResult: null, faultError: null, closed: false };

  private resolveOutputClosed!: () => void;
  public readonly outputClosedPromise: Promise<void>;

  constructor(
    executable: string,
    args: readonly string[],
    options: ExecuteCommandOptions | undefined
  ) {
    this.executable = executable;
    this.args = args;
    this.options = options;
    const maxBytes = options?.maxOutputBytes ?? 512 * 1024;
    this.stdoutBuffer = makeStreamBuffer(maxBytes);
    this.stderrBuffer = makeStreamBuffer(maxBytes);
    this.stdoutDecoder = options?.onOutput ? new TextDecoder("utf-8") : undefined;
    this.stderrDecoder = options?.onOutput ? new TextDecoder("utf-8") : undefined;
    this.abortTriggeredPromise = new Promise<void>((r) => {
      this.resolveAbort = r;
    });
    this.outputClosedPromise = new Promise<void>((r) => {
      this.resolveOutputClosed = r;
    });
  }

  /** 中止原因与关联异常的对外只读视图（供错误构造读取）。 */
  get currentAbortReason(): AbortReason | null {
    return this.abortReason;
  }

  get currentAbortCause(): unknown {
    return this.abortCause;
  }

  /** 触发一次中止：首个原因生效，后续触发被忽略。 */
  triggerAbort(reason: AbortReason, cause?: unknown): void {
    if (this.abortReason) return;
    this.abortReason = reason;
    this.abortCause = cause;
    this.resolveAbort();
  }

  /** 分发流式输出文本：会话已关闭或中止后静默，回调异常转为 output-error 中止。 */
  dispatchOutput(stream: "stdout" | "stderr", text: string): void {
    if (this.state.closed || this.abortReason !== null || !this.options?.onOutput) return;
    try {
      this.options.onOutput(stream, text);
    } catch (err) {
      this.triggerAbort("output-error", err);
    }
  }

  /** 冲刷双流解码器残留字节并分发尾部文本。 */
  flushDecoders(): void {
    if (this.stdoutDecoder) {
      const rem = this.stdoutDecoder.decode();
      if (rem.length > 0) {
        this.dispatchOutput("stdout", rem);
      }
    }
    if (this.stderrDecoder) {
      const rem = this.stderrDecoder.decode();
      if (rem.length > 0) {
        this.dispatchOutput("stderr", rem);
      }
    }
  }

  /** 构造驱动 observer：输出累积、退出登记与异常/非自然关闭收敛。 */
  buildObserver(): ProcessObserver {
    return {
      output: (stream, data) => {
        if (this.state.closed || this.abortReason !== null) {
          return;
        }
        // pty 输出不属于一次性管道命令的捕获范围，忽略
        if (stream !== "stdout" && stream !== "stderr") {
          return;
        }
        const buffer = stream === "stdout" ? this.stdoutBuffer : this.stderrBuffer;
        const decoder = stream === "stdout" ? this.stdoutDecoder : this.stderrDecoder;
        buffer.push(data);
        if (decoder) {
          const text = decoder.decode(data, { stream: true });
          if (text.length > 0) {
            this.dispatchOutput(stream, text);
          }
        }
      },
      exited: (result) => {
        this.state.exitResult = result;
      },
      outputClosed: (reason: "natural" | "drain-timeout" | "host-lost" = "natural") => {
        if (this.state.closed) return;
        if (reason === "natural") {
          this.flushDecoders();
          this.state.closed = true;
          this.resolveOutputClosed();
          return;
        }
        this.state.closed = true;
        if (reason === "drain-timeout") {
          this.triggerAbort(
            "drain-timeout",
            new ProcessError(
              PROCESS_TIMEOUT,
              `Process output drain timed out before completion: ${this.executable}`,
              { executable: this.executable, args: [...this.args] }
            )
          );
        } else {
          this.triggerAbort(
            "host-lost",
            new ProcessError(
              PROCESS_SPAWN_ERROR,
              `Process host connection was lost: ${this.executable}`,
              { executable: this.executable, args: [...this.args] }
            )
          );
        }
        this.resolveOutputClosed();
      },
      fault: (err) => {
        this.state.faultError = err;
        this.triggerAbort("fault", err);
      },
    };
  }

  /** 解码双流捕获文本。 */
  decodeStdout(): string {
    return this.stdoutBuffer.decode();
  }

  decodeStderr(): string {
    return this.stderrBuffer.decode();
  }

  /** 双流是否任一发生截断。 */
  get truncated(): boolean {
    return this.stdoutBuffer.truncated || this.stderrBuffer.truncated;
  }

  /** 将当前中止原因与关联异常映射为规范的结构化 ProcessError。 */
  buildAbortError(): Error {
    switch (this.abortReason) {
      case "output-error":
        return this.abortCause as Error;
      case "fault":
        return new ProcessError(
          PROCESS_SPAWN_ERROR,
          `Process reported fault: ${this.state.faultError?.message ?? String(this.abortCause)}`,
          { cause: this.abortCause, executable: this.executable }
        );
      case "drain-timeout":
      case "host-lost":
        if (this.abortCause instanceof Error) {
          return this.abortCause;
        }
        return this.abortReason === "drain-timeout"
          ? new ProcessError(
              PROCESS_TIMEOUT,
              `Process output drain timed out before completion: ${this.executable}`,
              { executable: this.executable, args: [...this.args] }
            )
          : new ProcessError(
              PROCESS_SPAWN_ERROR,
              `Process host connection was lost: ${this.executable}`,
              { executable: this.executable, args: [...this.args] }
            );
      case "timeout":
        return new ProcessError(
          PROCESS_TIMEOUT,
          `Command execution timed out after ${this.options?.timeoutMs}ms: ${this.executable}`,
          { timeoutMs: this.options?.timeoutMs, executable: this.executable }
        );
      default:
        return new ProcessError(
          PROCESS_CANCELLED,
          `Command execution was cancelled: ${this.executable}`,
          { cause: this.abortCause, executable: this.executable }
        );
    }
  }
}

/**
 * 面向工程工具的一次性命令适配执行器。
 *
 * 核心设计契约：
 * - 复用底层 ProcessDriver 平台驱动，严格保持进程组隔离与进程树收敛能力；
 * - 绝不启用系统 Shell，参数列表原样透传，杜绝命令注入与参数转义漏洞；
 * - 默认每流上限 512KiB 字节有界捕获，超出上限继续排空或转发并置 truncated 标志；
 * - 捕获字节独立深拷贝，脱离原始底层缓冲区以防内存滞留与复用篡改；
 * - 仅当显式指定 onOutput 时流式转发，严格保证跨分块 UTF-8 字符解码完整性；
 * - 规范化取消、超时与异常收敛：等待 driver.terminate 与 outputClosed 终态后抛出结构化 ProcessError。
 */
export async function executeCommand(
  executable: string,
  args: readonly string[],
  options?: ExecuteCommandOptions
): Promise<CommandExecutionResult> {
  validateExecuteCommandOptions(options);

  const driver =
    options?.driver ??
    new NodeProcessDriver({ waitForOutputClose: true });

  // 若信号在启动前已触发中止，直接以 PROCESS_CANCELLED 拒绝
  if (options?.signal?.aborted) {
    throw new ProcessError(
      PROCESS_CANCELLED,
      `Command execution was cancelled before spawn: ${executable}`,
      { cause: options.signal.reason, executable, args: [...args] }
    );
  }

  const spec: LaunchSpec = {
    executable,
    args: [...args],
    cwd: options?.cwd,
    env: {
      inherit: "none",
      set: buildLaunchEnv(options?.env),
    },
    io: {
      mode: "pipe",
    },
  };

  const session = new CommandRunSession(executable, args, options);
  const observer = session.buildObserver();

  // 绑定外部取消信号与超时定时器
  let timeoutTimer: NodeJS.Timeout | undefined;
  const onSignalAbort = () => {
    session.triggerAbort("cancelled", options?.signal?.reason);
  };

  if (options?.signal) {
    options.signal.addEventListener("abort", onSignalAbort, { once: true });
    // 监听注册后再次检查，消除注册前后的时序竞态
    if (options.signal.aborted) {
      session.triggerAbort("cancelled", options.signal.reason);
    }
  }

  if (options?.timeoutMs && options.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      session.triggerAbort("timeout");
    }, options.timeoutMs);
  }

  // 统一的中止清理与错误抛出函数：真实等待驱动终止与输出闭合，绝不吞错，绝不假放行
  const performAbortCleanupAndThrow = async (activeHandle?: ProcessHandle): Promise<never> => {
    if (activeHandle) {
      await driver.terminate(activeHandle, session.currentAbortReason === "output-error" ? 0 : 200);
      await session.outputClosedPromise;
    }

    throw session.buildAbortError();
  };

  let handle: ProcessHandle | undefined;

  try {
    try {
      handle = await driver.spawn(spec, observer);
    } catch (err: any) {
      const spawnErr =
        err instanceof ProcessError && err.code === PROCESS_SPAWN_ERROR
          ? err
          : new ProcessError(
              PROCESS_SPAWN_ERROR,
              `Failed to spawn command "${executable}": ${err?.message || String(err)}`,
              { cause: err, executable, args: [...args] }
            );
      throw spawnErr;
    }

    // 检查在派生过程（await driver.spawn）中是否发生了取消、超时或异常
    if (session.currentAbortReason) {
      await performAbortCleanupAndThrow(handle);
    }

    // 派生成功后立即发送 EOF 关闭标准输入，防止子进程因等待输入而死锁挂起
    if (driver.inputEOF && !session.state.closed) {
      const eof = Promise.resolve().then(() => driver.inputEOF!(handle!)).then(
        () => ({ error: undefined as unknown, failed: false }),
        (error: unknown) => ({ error, failed: true })
      );
      const result = await Promise.race([
        eof,
        session.abortTriggeredPromise.then(() => undefined),
      ]);
      if (result?.failed) {
        const error = result.error as { code?: string } | null;
        const isClosedError = error?.code === INPUT_CLOSED || error?.code === "EPIPE" || error?.code === "ERR_STREAM_DESTROYED";
        if (!isClosedError && !session.state.closed) {
          session.triggerAbort("output-error", result.error);
        }
      }
    }

    // 检查发送 EOF 期间是否已被触发中止
    if (session.currentAbortReason) {
      await performAbortCleanupAndThrow(handle);
    }

    // 等待输出完全收敛或中途触发中止
    await Promise.race([session.outputClosedPromise, session.abortTriggeredPromise]);

    if (session.currentAbortReason) {
      await performAbortCleanupAndThrow(handle);
    }

    // 若底层 observer 上报严重故障，无论 exitResult 是否存在，均终结为 PROCESS_SPAWN_ERROR
    if (session.state.faultError) {
      throw new ProcessError(
        PROCESS_SPAWN_ERROR,
        `Process reported fault: ${session.state.faultError.message}`,
        { cause: session.state.faultError, executable }
      );
    }

    return {
      status: session.state.exitResult?.code ?? null,
      signal: session.state.exitResult?.signal ?? null,
      stdout: session.decodeStdout(),
      stderr: session.decodeStderr(),
      truncated: session.truncated,
    };
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    if (options?.signal) {
      options.signal.removeEventListener("abort", onSignalAbort);
    }
    if (handle && driver.dispose) {
      await driver.dispose(handle);
    }
  }
}
