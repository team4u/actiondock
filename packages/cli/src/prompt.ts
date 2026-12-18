import { createInterface } from "node:readline";
import { readStdinBounded } from "@actiondock/core/project";
import { ArgumentError, SigintError } from "./errors";
import type { CliContext } from "./types";

/**
 * 密码输入提示配置选项。
 */
export interface PromptPasswordOptions {
  /** 掩码字符，默认为 '*'；若传入空字符串则为完全无回显静默模式 */
  mask?: string;
  /** 自定义输入流，默认为 process.stdin */
  inputStream?: NodeJS.ReadableStream;
  /** 自定义输出流，默认为 process.stdout */
  outputStream?: NodeJS.WritableStream;
  signal?: AbortSignal;
  cancelOnEof?: boolean;
}

/**
 * 在终端中安全交互式读取用户输入的密码或敏感信息。
 * 处于 TTY 交互终端时，自动进入原始模式并打印掩码字符；退出时确保恢复终端回显。
 *
 * @param promptText 提示文案，例如 "Enter value: "
 * @param options 配置选项
 */
export async function promptPassword(
  promptText: string,
  options: PromptPasswordOptions = {}
): Promise<string> {
  const mask = options.mask ?? "*";
  const signal = options.signal;
  signal?.throwIfAborted();
  const stdin = (options.inputStream || process.stdin) as NodeJS.ReadStream;
  const stdout = (options.outputStream || process.stdout) as NodeJS.WriteStream;

  // 如果并非处于交互式终端或不支持原始模式，降级为普通流式单行读取
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    return readStreamLine(stdin);
  }

  return new Promise((resolve, reject) => {
    stdout.write(promptText);

    let password = "";
    const previousRawMode = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.setEncoding("utf-8");

    let isCleanedUp = false;
    const cleanup = () => {
      if (isCleanedUp) return;
      isCleanedUp = true;
      try {
        stdin.setRawMode(previousRawMode);
      } catch {
        // 忽略可能存在的终端模式恢复异常
      }
      stdin.pause();
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      signal?.removeEventListener("abort", onAbort);
    };
    const onEnd = () => {
      cleanup();
      reject(new SigintError("Input closed before completion"));
    };
    const onAbort = () => {
      cleanup();
      reject(signal?.reason ?? new SigintError("User cancelled input"));
    };

    const onData = (chunk: string | Buffer) => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
      for (const char of str) {
        switch (char) {
          case "\n":
          case "\r":
          case "\u0004": // Ctrl+D
            cleanup();
            stdout.write("\n");
            if (char === "\u0004" && options.cancelOnEof) reject(new SigintError("Input closed before completion"));
            else resolve(password);
            return;

          case "\u0003": // Ctrl+C
            cleanup();
            stdout.write("\n");
            reject(new SigintError("User cancelled input"));
            return;

          case "\u0008": // Backspace
          case "\x7f":   // Delete
            if (password.length > 0) {
              password = password.slice(0, -1);
              if (mask) {
                stdout.write("\b \b");
              }
            }
            break;

          case "\u001b": // Escape sequence
            break;

          default:
            // 过滤不可见控制字符，只追加可打印字符
            if (char.charCodeAt(0) >= 32) {
              password += char;
              if (mask) {
                stdout.write(mask);
              }
            }
            break;
        }
      }
    };

    stdin.on("data", onData);
    stdin.once("end", onEnd);
    signal?.addEventListener("abort", onAbort, { once: true });
    stdin.resume();
  });
}

/**
 * 在终端中常规交互式读取一行文本输入。
 *
 * @param promptText 提示文案
 * @param options 配置选项
 */
export async function promptText(
  promptText: string,
  options?: {
    inputStream?: NodeJS.ReadableStream;
    outputStream?: NodeJS.WritableStream;
    signal?: AbortSignal;
  }
): Promise<string> {
  options?.signal?.throwIfAborted();
  const input = options?.inputStream || process.stdin;
  const output = options?.outputStream || process.stdout;
  const rl = createInterface({ input, output });

  return new Promise((resolve, reject) => {
    rl.question(promptText, { signal: options?.signal }, (answer) => {
      resolve(answer);
      rl.close();
    });
    const abort = () => {
      reject(options?.signal?.reason ?? new SigintError("User cancelled input"));
      rl.close();
    };
    options?.signal?.addEventListener("abort", abort, { once: true });
    rl.once("close", () => {
      options?.signal?.removeEventListener("abort", abort);
      reject(new SigintError("Input closed before completion"));
    });
    rl.on("SIGINT", () => {
      reject(new SigintError("User cancelled input"));
      rl.close();
    });
  });
}

/**
 * 从可读流中读取单行内容。
 */
export async function readStreamLine(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({
      input: stream,
      crlfDelay: Infinity,
    });
    let resolved = false;

    rl.once("line", (line) => {
      resolved = true;
      rl.close();
      resolve(line);
    });

    rl.once("close", () => {
      if (!resolved) {
        resolve("");
      }
    });

    rl.once("error", (err) => {
      rl.close();
      reject(err);
    });
  });
}

/**
 * 从流中完整读取所有数据，并移除末尾的换行符。
 *
 * 委托 readStdinBounded 统一收集：保留宽松 UTF-8 解码与 BOM，
 * 补齐默认 10MB 上限保护，流错误通过 INPUT_FILE_READ_FAILED 透传。
 */
export async function readEntireStdin(stream: NodeJS.ReadableStream = process.stdin, signal?: AbortSignal): Promise<string> {
  const content = await readStdinBounded(stream, { strictUtf8: false, signal });
  return content.replace(/[\r\n]+$/, "");
}

/**
 * 解析并获取配置项的具体输入值。
 * 优先顺序：
 * - context.promptInput（测试或宿主环境注入）
 * - --stdin / context.stdin（标准输入流读取）
 * - 终端交互式输入（区分 secret 掩码模式与普通文本模式）
 * - 管道非 TTY 降级读取
 */
export async function resolveConfigValueInput(options: {
  promptText: string;
  secret?: boolean;
  mask?: string;
  context?: CliContext;
  useStdin?: boolean;
  /** 多项提示不可把管道整段消费为第一个字段。 */
  interactiveOnly?: boolean;
}): Promise<string> {
  const { promptText: queryText, secret, mask, context, useStdin } = options;
  const effectiveMask = mask ?? (secret ? "*" : undefined);

  // 1. 如果上下文注入了自定义输入函数（如测试隔离环境），优先调用
  if (context?.promptInput) {
    return await context.promptInput(queryText, { secret, mask: effectiveMask });
  }

  const isTty = Boolean(process.stdin.isTTY && typeof process.stdin.setRawMode === "function");
  if (options.interactiveOnly && (context?.stdin || !isTty)) {
    throw new ArgumentError("Interactive configuration requires a terminal. Use '--stdin' with a JSON object or '--browser'.");
  }

  // 2. 如果显式指定了 --stdin 选项
  if (useStdin) {
    const stream = context?.stdin || process.stdin;
    const val = await readEntireStdin(stream, context?.control?.signal);
    if (!val) {
      throw new ArgumentError("No data received from standard input");
    }
    return val;
  }

  // 3. 如果上下文提供了自定义 stdin 流
  if (context?.stdin) {
    const val = await readEntireStdin(context.stdin, context.control?.signal);
    if (!val) {
      throw new ArgumentError(
        "Value is required for config set. Omit value in an interactive terminal to enter securely, or pass via stdin."
      );
    }
    return val;
  }

  // 4. 判断是否处于交互式终端设备

  if (isTty) {
    if (secret) {
      return await promptPassword(queryText, {
        mask: effectiveMask, signal: context?.control?.signal, cancelOnEof: options.interactiveOnly,
      });
    }
    return await promptText(queryText, { signal: context?.control?.signal });
  }

  // 5. 非交互式终端环境（例如管道输入 echo "val" | ad config set key）
  const val = await readEntireStdin(process.stdin, context?.control?.signal);
  if (!val) {
    throw new ArgumentError(
      "Value is required for config set. Omit value in an interactive terminal to enter securely, or pass via stdin."
    );
  }
  return val;
}
