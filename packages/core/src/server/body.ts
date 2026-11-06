import { ActionDockError } from "../errors";

/**
 * 默认单次 HTTP 请求体最大字节上限（1 MiB）。
 */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

/**
 * 请求体超出最大允许体积时抛出的异常（对应 HTTP 413 Payload Too Large）。
 */
export class RequestTooLargeError extends ActionDockError {
  constructor(message = "Request body exceeds maximum allowed size") {
    super("REQUEST_TOO_LARGE", message);
    this.name = "RequestTooLargeError";
    Object.setPrototypeOf(this, RequestTooLargeError.prototype);
  }
}

/**
 * 请求体非合法 JSON 格式时抛出的异常（对应 HTTP 400 Bad Request）。
 */
export class InvalidJsonError extends ActionDockError {
  constructor(message = "Failed to parse request body as JSON") {
    super("INVALID_JSON", message);
    this.name = "InvalidJsonError";
    Object.setPrototypeOf(this, InvalidJsonError.prototype);
  }
}

/**
 * 请求体安全读取选项。
 */
export interface ReadJsonBodyOptions {
  /** 最大允许的字节数（默认 1 MiB） */
  maxBytes?: number;
}

/**
 * 流式安全地读取 HTTP 请求体为原始字节数组（有界读取单一事实源）。
 *
 * 防护机制：
 * 1. 快速拒绝（Fast-path）：若请求头中存在 Content-Length 且超过 maxBytes，立即抛出 RequestTooLargeError，不进行内存分配。
 * 2. 流式计数器（Chunk Streaming）：读取 ReadableStream 过程中实时累计字节数，中途超出上限即刻截断并释放流锁，防止大文件 DoS 与内存耗尽（OOM）。
 *
 * @param req 传入的 Request 对象
 * @param options 读取配置选项
 * @returns 原始字节数组（空请求体返回空数组）
 * @throws {RequestTooLargeError} 若请求体体积超限
 */
export async function readBodyWithLimit(
  req: Request,
  options: ReadJsonBodyOptions = {}
): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BODY_BYTES;

  // 1. 快速检查 Content-Length 头部
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const parsedLength = parseInt(contentLengthHeader, 10);
    if (!isNaN(parsedLength) && parsedLength > maxBytes) {
      throw new RequestTooLargeError();
    }
  }

  // 2. 流式读取并实时统计字节数
  if (!req.body) {
    return new Uint8Array(0);
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new RequestTooLargeError();
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0 || totalBytes === 0) {
    return new Uint8Array(0);
  }

  // 3. 拼接字节数组
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * 流式安全地读取 HTTP 请求体并解析为 JSON 对象。
 * 防护机制见 readBodyWithLimit；此外处理空请求体与 UTF-8 字符集解码。
 *
 * @param req 传入的 Request 对象
 * @param options 读取配置选项
 * @returns 解析后的 JSON 对象
 * @throws {RequestTooLargeError} 若请求体体积超限
 * @throws {InvalidJsonError} 若请求体非合法 JSON
 */
export async function readJsonBody<T = any>(
  req: Request,
  options: ReadJsonBodyOptions = {}
): Promise<T> {
  const merged = await readBodyWithLimit(req, options);

  if (merged.byteLength === 0) {
    return {} as T;
  }

  const text = new TextDecoder("utf-8").decode(merged);
  if (!text.trim()) {
    return {} as T;
  }

  try {
    return JSON.parse(text) as T;
  } catch (err: any) {
    throw new InvalidJsonError(`Failed to parse request body: ${err.message}`);
  }
}

/**
 * 可选 JSON 请求体读取结果：空请求体回退为空对象，格式错误与超限携带可映射异常。
 */
export type OptionalJsonBodyResult =
  | { ok: true; body: any }
  | { ok: false; error: RequestTooLargeError | InvalidJsonError };

/**
 * 读取可选 JSON 请求体：空请求体与空白体回退为空对象；格式错误与超限不静默吞没，
 * 以 RequestTooLargeError / InvalidJsonError 交由调用方映射 413 / 400。
 *
 * 单一事实源：cancel、clear、clean-expired 等可选 body 端点统一经由本函数，
 * 禁止在路由处理函数内散落 `.catch(() => ({}))` 宽吞。
 */
export async function readOptionalJsonBody(
  req: Request,
  options: ReadJsonBodyOptions = {}
): Promise<OptionalJsonBodyResult> {
  try {
    return { ok: true, body: await readJsonBody(req, options) };
  } catch (error) {
    if (error instanceof RequestTooLargeError || error instanceof InvalidJsonError) {
      return { ok: false, error };
    }
    return {
      ok: false,
      error: new InvalidJsonError(
        `Failed to parse request body: ${error instanceof Error ? error.message : String(error)}`
      ),
    };
  }
}
