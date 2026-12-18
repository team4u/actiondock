import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { CAPABILITY_UNAVAILABLE, CONFIG_VALUE_INVALID } from "@actiondock/core";
import { ExecutionError, SigintError } from "../errors";
import { writeStderr } from "../renderer";
import type { CliContext } from "../types";
import { readWebAsset, WEB_SECURITY_HEADERS } from "./web-assets";

export interface PromptBrowserSecretOptions {
  targetLabel: string;
  key: string;
  signal?: AbortSignal;
  context?: CliContext;
  onSubmit: (secretValue: string) => Promise<void>;
  openBrowser?: (url: string) => Promise<boolean> | boolean;
  timeoutMs?: number;
}

/**
 * 跨平台启动系统默认浏览器。
 * 依据子进程错误与退出状态判断是否唤起成功；短时门限内未退出或未确认则判定为未确认成功（返回 false），
 * 促使终端展示手动打开链接，避免伪称成功。
 */
export function launchSystemBrowser(
  url: string,
  spawnFn: typeof spawn = spawn,
  confirmationTimeoutMs = 1500
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      let command: string;
      let args: string[];

      if (process.platform === "darwin") {
        command = "open";
        args = [url];
      } else if (process.platform === "win32") {
        command = "rundll32.exe";
        args = ["url.dll,FileProtocolHandler", url];
      } else {
        command = "xdg-open";
        args = [url];
      }

      const proc = spawnFn(command, args, {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });

      let settled = false;
      const finish = (ok: boolean) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(ok);
        }
      };

      proc.on("error", () => finish(false));
      proc.on("exit", (code) => finish(code === 0));

      // 若在确认门限时间内未退出（未收到 exit 0），保守判定为无法确认成功（返回 false）
      const timer = setTimeout(() => finish(false), confirmationTimeoutMs);
      timer.unref();

      if (typeof proc.unref === "function") {
        proc.unref();
      }
    } catch {
      resolve(false);
    }
  });
}

/**
 * 会话结算响应写出规格。
 */
interface FinalizeResponseSpec {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * 统一响应收尾：写出响应并在其真正关闭（或兜底超时）后结算会话。
 * 连接已销毁时跳过写出直接结算；close、finish、end 回调与兜底定时器
 * 任一触发即结算且幂等，不会重复执行结算逻辑。
 */
function finalizeResponse(
  res: http.ServerResponse,
  settle: () => void,
  spec: FinalizeResponseSpec
): void {
  let settled = false;
  const settleOnce = () => {
    if (settled) return;
    settled = true;
    settle();
  };

  if (res.destroyed || !res.socket || res.socket.destroyed) {
    settleOnce();
    return;
  }

  res.on("close", settleOnce);
  res.on("finish", settleOnce);
  try {
    res.writeHead(spec.status, spec.headers);
    res.end(spec.body, settleOnce);
  } catch {
    settleOnce();
  }
  setTimeout(settleOnce, 100).unref();
}

/**
 * 浏览器录入会话状态机：状态标记、票据与生命周期资源的唯一载体。
 * 服务器工厂、超时调度与信号监听全部围绕此对象协作，
 * 结算经由 success/failure 单一通道完成，Promise 幂等保证不会重复结算。
 */
interface SecretInputSession {
  state: "WAITING" | "SAVING" | "DONE" | "FAILED" | "CANCELLED" | "TIMED_OUT";
  ticket: string;
  targetLabel: string;
  key: string;
  page: Buffer;
  deadline: number;
  timeoutMessage: string;
  signal?: AbortSignal;
  sockets: Set<Socket>;
  timer?: NodeJS.Timeout;
  signalListener?: () => void;
  cleanedUp: boolean;
  server?: http.Server;
  success: () => void;
  failure: (error: unknown) => void;
  onSubmit: (secretValue: string) => Promise<void>;
}

/**
 * 会话收尾：清理计时器、取消监听与全部连接并关闭服务器（幂等）。
 */
function cleanupSession(session: SecretInputSession): void {
  if (session.cleanedUp) return;
  session.cleanedUp = true;
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = undefined;
  }
  if (session.signal && session.signalListener) {
    session.signal.removeEventListener("abort", session.signalListener);
  }
  for (const socket of session.sockets) {
    socket.destroy();
  }
  session.server?.close();
}

/** WAITING 阶段超时结算：置态、收尾并以超时错误失败。 */
function settleWaitingTimeout(session: SecretInputSession): void {
  if (session.state !== "WAITING") return;
  session.state = "TIMED_OUT";
  cleanupSession(session);
  session.failure(new ExecutionError(session.timeoutMessage, undefined, "TIMEOUT"));
}

/**
 * 启动或重置等待阶段的超时调度：到达 deadline 且仍处 WAITING 时按超时结算。
 */
function startInputTimeout(session: SecretInputSession): void {
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = undefined;
  }
  const remainingMs = session.deadline - Date.now();
  if (remainingMs <= 0) {
    settleWaitingTimeout(session);
    return;
  }
  session.timer = setTimeout(() => settleWaitingTimeout(session), remainingMs);
  session.timer.unref();
}

/** WAITING 阶段取消结算：置态、收尾并按用户中断失败。 */
function settleWaitingCancelled(session: SecretInputSession): void {
  if (session.state !== "WAITING") return;
  session.state = "CANCELLED";
  cleanupSession(session);
  session.failure(new SigintError("Operation cancelled by user"));
}

/**
 * 绑定外部取消信号：WAITING 阶段收到 abort 时按用户中断结算。
 */
function setupSessionSignal(session: SecretInputSession): void {
  const signal = session.signal;
  if (!signal) return;
  if (signal.aborted) {
    settleWaitingCancelled(session);
    return;
  }
  session.signalListener = () => settleWaitingCancelled(session);
  signal.addEventListener("abort", session.signalListener, { once: true });
}

/** 读取并解析 JSON 请求体，超限或畸形请求返回 undefined 并已写出错误响应。 */
function readRequestBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  securityHeaders: Record<string, string>
): Promise<{ value: unknown } | undefined> {
  return new Promise((resolveBody) => {
    const MAX_BODY_SIZE = 64 * 1024;
    let bodyBytes = 0;
    const chunks: Buffer[] = [];
    let done = false;

    const onClientError = (_err?: unknown) => {
      if (done) return;
      done = true;
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      chunks.length = 0;
      try {
        if (!res.headersSent) {
          res.writeHead(400, { "Content-Type": "text/plain", Connection: "close", ...securityHeaders });
        }
        res.end("Bad Request: Client aborted or stream error");
      } catch {
        // Socket already closed
      }
      resolveBody(undefined);
    };

    req.on("error", onClientError);
    req.on("aborted", onClientError);

    req.on("data", (chunk: Buffer) => {
      if (done) return;
      bodyBytes += chunk.length;
      if (bodyBytes > MAX_BODY_SIZE) {
        done = true;
        req.pause();
        req.removeAllListeners("data");
        req.removeAllListeners("end");
        chunks.length = 0;
        try {
          res.writeHead(413, {
            "Content-Type": "text/plain",
            Connection: "close",
            ...securityHeaders,
          });
          res.end("Payload Too Large", () => {
            req.destroy();
          });
        } catch {
          // Socket already destroyed
        }
        resolveBody(undefined);
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (done) return;
      done = true;
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
        resolveBody({ value });
      } catch {
        try {
          res.writeHead(400, { "Content-Type": "application/json", ...securityHeaders });
          res.end(JSON.stringify({ error: "Invalid JSON format" }));
        } catch {}
        resolveBody(undefined);
      }
    });
  });
}

/** 处理取消请求：校验票据与状态后按用户中断结算。 */
function handleCancelRequest(
  session: SecretInputSession,
  res: http.ServerResponse,
  securityHeaders: Record<string, string>
): void {
  session.state = "CANCELLED";
  finalizeResponse(
    res,
    () => {
      cleanupSession(session);
      session.failure(new SigintError("User cancelled input in browser"));
    },
    {
      status: 200,
      headers: { "Content-Type": "application/json", ...securityHeaders },
      body: JSON.stringify({ ok: true }),
    }
  );
}

/** 处理提交请求：SAVING 提交点内执行保存，按结果结算会话。 */
async function handleSubmitRequest(
  session: SecretInputSession,
  secretValue: string,
  res: http.ServerResponse,
  securityHeaders: Record<string, string>
): Promise<void> {
  // 进入 SAVING 提交点阶段：停止等待计时器并移除取消监听，确保已提交任务不被提前打断
  session.state = "SAVING";
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = undefined;
  }
  if (session.signal && session.signalListener) {
    session.signal.removeEventListener("abort", session.signalListener);
  }

  try {
    await session.onSubmit(secretValue);

    session.state = "DONE";
    finalizeResponse(
      res,
      () => {
        cleanupSession(session);
        session.success();
      },
      {
        status: 200,
        headers: { "Content-Type": "application/json", ...securityHeaders },
        body: JSON.stringify({ ok: true }),
      }
    );
  } catch (err: unknown) {
    // 已知校验失败返回 400
    const errorCode = (err as { code?: string })?.code;
    if (errorCode === CONFIG_VALUE_INVALID) {
      try {
        res.writeHead(400, { "Content-Type": "application/json", ...securityHeaders });
        res.end(JSON.stringify({ error: "配置值不符合模式要求，请修正后重试。" }));
      } catch {
        // Ignore response error
      }

      // 检查保存阶段是否收到外部取消信号，若已取消则立即按中断结算与收尾
      if (session.signal?.aborted) {
        session.state = "CANCELLED";
        cleanupSession(session);
        session.failure(new SigintError("Operation cancelled by user"));
        return;
      }

      // 检查是否已达到最初固定的 deadline
      if (Date.now() >= session.deadline) {
        session.state = "TIMED_OUT";
        cleanupSession(session);
        session.failure(new ExecutionError(session.timeoutMessage, undefined, "TIMEOUT"));
        return;
      }

      // 未取消且未过期，恢复 WAITING 状态并继续在原 deadline 内等待输入
      session.state = "WAITING";
      startInputTimeout(session);
      setupSessionSignal(session);
      return;
    }

    // 其他内部或持久化严重异常返回 500，终止会话并使 CLI 以安全 ExecutionError 退出
    session.state = "FAILED";
    finalizeResponse(
      res,
      () => {
        cleanupSession(session);
        session.failure(
          new ExecutionError(
            "Failed to save configuration due to an internal error.",
            undefined,
            "EXECUTION_FAILURE"
          )
        );
      },
      {
        status: 500,
        headers: {
          "Content-Type": "application/json",
          Connection: "close",
          ...securityHeaders,
        },
        body: JSON.stringify({ error: "存储服务异常，未能保存配置。" }),
      }
    );
  }
}

/** 处理单条 HTTP 请求：回环校验、页面渲染与提交/取消路由。 */
async function handleSecretInputRequest(
  session: SecretInputSession,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const address = session.server?.address() as AddressInfo | null;
  if (!address) {
    res.writeHead(500, { "Content-Type": "text/plain", Connection: "close" });
    res.end("Internal Server Error");
    return;
  }

  const port = address.port;
  const exactHost = `127.0.0.1:${port}`;
  const exactOrigin = `http://127.0.0.1:${port}`;
  const { targetLabel, key, ticket } = session;
  const securityHeaders = WEB_SECURITY_HEADERS;
  const matchesTicket = (value: string): boolean => {
    const bytes = Buffer.from(value);
    const expected = Buffer.from(ticket);
    return bytes.length === expected.length && crypto.timingSafeEqual(bytes, expected);
  };

  // 仅允许回环地址 127.0.0.1 该端口的精确 Host
  if (req.headers.host !== exactHost) {
    res.writeHead(400, { "Content-Type": "text/plain", ...securityHeaders });
    res.end("Bad Request: Invalid Host header");
    return;
  }

  const urlPath = req.url?.split("?")[0] || "";

  if (req.method === "GET" && urlPath === "/context") {
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith("Bearer ") || !matchesTicket(authorization.slice(7)) ||
        (req.headers.origin !== undefined && req.headers.origin !== exactOrigin)) {
      res.writeHead(403, { "Content-Type": "text/plain", ...securityHeaders });
      res.end("Forbidden");
      return;
    }
    if (session.state !== "WAITING" || Date.now() >= session.deadline) {
      res.writeHead(410, { "Content-Type": "text/plain", ...securityHeaders });
      res.end("Input session is no longer active");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", ...securityHeaders });
    res.end(JSON.stringify({ targetLabel, key }));
    return;
  }

  if (req.method === "GET" && (urlPath === "/" || urlPath === "")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...securityHeaders });
    res.end(session.page);
    return;
  }

  if (req.method === "GET") {
    const asset = await readWebAsset("secret", urlPath);
    if (asset) {
      res.writeHead(200, { "Content-Type": asset.contentType, ...securityHeaders });
      res.end(asset.content);
      return;
    }
  }

  if (req.method === "POST" && (urlPath === "/submit" || urlPath === "/cancel")) {
    // 仅允许回环地址 127.0.0.1 该端口的精确 Origin
    if (req.headers.origin !== exactOrigin) {
      res.writeHead(403, { "Content-Type": "text/plain", ...securityHeaders });
      res.end("Forbidden: Invalid Origin header");
      return;
    }

    // 精确匹配 media type application/json（允许合法参数如 charset）
    const rawContentType = (req.headers["content-type"] || "").trim().toLowerCase();
    const mediaType = rawContentType.split(";")[0].trim();
    if (mediaType !== "application/json") {
      res.writeHead(415, { "Content-Type": "text/plain", ...securityHeaders });
      res.end("Unsupported Media Type: application/json required");
      return;
    }

    const payload = await readRequestBody(req, res, securityHeaders);
    if (!payload) return;

    if (payload.value === null || typeof payload.value !== "object" || Array.isArray(payload.value)) {
      res.writeHead(400, { "Content-Type": "application/json", ...securityHeaders });
      res.end(JSON.stringify({ error: "Invalid payload structure" }));
      return;
    }

    const body = payload.value as Record<string, unknown>;
    const bodyKeys = Object.keys(body);

    // cancel 仅允许包含 ticket 唯一字段
    if (urlPath === "/cancel") {
      if (bodyKeys.length !== 1 || typeof body.ticket !== "string") {
        res.writeHead(400, { "Content-Type": "application/json", ...securityHeaders });
        res.end(JSON.stringify({ error: "Invalid payload shape for cancel" }));
        return;
      }
      if (!matchesTicket(body.ticket)) {
        res.writeHead(403, { "Content-Type": "application/json", ...securityHeaders });
        res.end(JSON.stringify({ error: "Invalid security ticket" }));
        return;
      }
      if (session.state !== "WAITING") {
        res.writeHead(409, { "Content-Type": "application/json", ...securityHeaders });
        res.end(JSON.stringify({ error: "Cannot cancel in current state" }));
        return;
      }
      handleCancelRequest(session, res, securityHeaders);
      return;
    }

    // submit 仅允许包含 ticket 与 value 两个字段
    if (
      bodyKeys.length !== 2 ||
      typeof body.ticket !== "string" ||
      typeof body.value !== "string" ||
      !("ticket" in body) ||
      !("value" in body)
    ) {
      res.writeHead(400, { "Content-Type": "application/json", ...securityHeaders });
      res.end(JSON.stringify({ error: "Invalid payload shape for submit" }));
      return;
    }

    if (!matchesTicket(body.ticket)) {
      res.writeHead(403, { "Content-Type": "application/json", ...securityHeaders });
      res.end(JSON.stringify({ error: "Invalid security ticket" }));
      return;
    }

    // 提交点规则：非 WAITING 状态一律按并发冲突或失效拒绝
    if (session.state !== "WAITING") {
      if (session.state === "SAVING" || session.state === "DONE") {
        res.writeHead(409, { "Content-Type": "application/json", ...securityHeaders });
        res.end(JSON.stringify({ error: "A submission is already being processed or completed" }));
      } else {
        res.writeHead(410, { "Content-Type": "application/json", ...securityHeaders });
        res.end(JSON.stringify({ error: "Input session is no longer active" }));
      }
      return;
    }

    await handleSubmitRequest(session, body.value, res, securityHeaders);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain", ...securityHeaders });
  res.end("Not Found");
}

/**
 * 创建录入会话 HTTP 服务器：连接跟踪与请求路由绑定到会话状态机。
 */
function createSecretInputServer(session: SecretInputSession): http.Server {
  const server = http.createServer((req, res) => {
    handleSecretInputRequest(session, req, res).catch((_err) => {
      try {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain", Connection: "close" });
        }
        res.end("Internal Server Error");
      } catch {
        // Socket already closed
      }
    });
  });

  server.on("connection", (socket) => {
    session.sockets.add(socket);
    socket.on("close", () => session.sockets.delete(socket));
  });

  server.on("error", (err) => {
    cleanupSession(session);
    session.failure(err);
  });

  session.server = server;
  return server;
}

/**
 * 启动临时本地 HTTP 服务，通过浏览器交互页面安全录入敏感配置。
 * 主流程仅负责会话编排：构建会话、启动服务器、绑定超时与信号并唤起浏览器。
 */
export async function promptBrowserSecret(options: PromptBrowserSecretOptions): Promise<void> {
  const { targetLabel, key, signal, context, onSubmit } = options;

  if (signal?.aborted) {
    throw new SigintError("Operation cancelled by user");
  }

  const entry = await readWebAsset("secret", "/").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    throw new ExecutionError("Browser input assets are unavailable. Rebuild or reinstall ActionDock.", undefined, CAPABILITY_UNAVAILABLE);
  });
  if (signal?.aborted) throw new SigintError("Operation cancelled by user");
  if (!entry) throw new ExecutionError("Browser input entry is unavailable", undefined, CAPABILITY_UNAVAILABLE);
  const ticket = crypto.randomBytes(32).toString("hex");
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const timeoutMessage = "Browser secret input timed out after 5 minutes.";

  return new Promise<void>((resolve, reject) => {
    const session: SecretInputSession = {
      state: "WAITING",
      ticket,
      targetLabel,
      key,
      page: entry.content,
      deadline: Date.now() + timeoutMs,
      timeoutMessage,
      signal,
      sockets: new Set<Socket>(),
      cleanedUp: false,
      success: resolve,
      failure: reject,
      onSubmit,
    };

    const server = createSecretInputServer(session);

    startInputTimeout(session);
    setupSessionSignal(session);
    if (session.cleanedUp) return;

    server.listen(0, "127.0.0.1", async () => {
      const address = server.address() as AddressInfo;
      const port = address.port;
      const url = `http://127.0.0.1:${port}/#ticket=${ticket}`;

      writeStderr(`Open the following URL in your browser to configure '${key}':`, context);
      writeStderr(`  ${url}`, context);
      writeStderr("Waiting for browser input (press Ctrl+C to cancel)...", context);

      const opener = options.openBrowser ?? launchSystemBrowser;

      try {
        const opened = await opener(url);
        if (!opened) {
          writeStderr("Failed to launch browser automatically. Please open the URL above manually.", context);
        }
      } catch {
        writeStderr("Failed to launch browser automatically. Please open the URL above manually.", context);
      }
    });
  });
}
