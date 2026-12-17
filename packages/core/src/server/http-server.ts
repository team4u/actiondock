import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BAD_REQUEST, SERVER_ERROR } from "../errors";
import { formatHostForUrl } from "./server";
import type { ServerTlsOptions } from "./types";

/**
 * Web 标准 Request 处理函数。
 */
export type WebRequestHandler = (request: Request) => Promise<Response> | Response;

/**
 * Node HTTP 服务端配置选项。
 */
export interface NodeHttpServerOptions {
  port?: number;
  host?: string;
  fetch: WebRequestHandler;
  baseOrigin?: string;
  tls?: ServerTlsOptions;
}

const peerAddresses = new WeakMap<Request, string>();
const outgoingResponses = new WeakMap<Request, ServerResponse>();

/** Start a lifecycle operation once the response has been handed to the transport. */
export function afterHttpResponse(request: Request, callback: () => void): void {
  const response = outgoingResponses.get(request);
  if (!response || response.destroyed || response.writableFinished) {
    queueMicrotask(callback);
    return;
  }
  const done = () => {
    response.off("finish", done);
    response.off("close", done);
    callback();
  };
  response.once("finish", done);
  response.once("close", done);
}


export function getRequestPeerAddress(request: Request): string | undefined {
  return peerAddresses.get(request);
}

/**
 * 将 Node.js IncomingMessage 请求转化为标准的 Web Request 对象。
 */
export function createWebRequest(
  req: IncomingMessage,
  options?: { baseOrigin?: string; res?: ServerResponse } | ServerResponse
): Request {
  const protocol = (req.socket as any)?.encrypted ? "https" : "http";
  const host = req.headers.host || "127.0.0.1";
  let baseOrigin: string | undefined;
  let res: ServerResponse | undefined;

  if (options) {
    if ("writableFinished" in options || typeof (options as any).writeHead === "function") {
      res = options as ServerResponse;
    } else {
      baseOrigin = options.baseOrigin;
      res = options.res;
    }
  }
  if (!res && (req as any).res) {
    res = (req as any).res;
  }
  baseOrigin = baseOrigin || `${protocol}://${host}`;
  const url = new URL(req.url || "/", baseOrigin).href;

  const headers = new Headers();
  for (const [key, val] of Object.entries(req.headers)) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, val);
    }
  }

  const method = (req.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";

  const ac = new AbortController();
  req.on("close", () => {
    if (!req.complete) {
      ac.abort(new Error("Request aborted by client"));
    }
  });
  if (res) {
    res.on("close", () => {
      if (!res.writableFinished) {
        ac.abort(new Error("Request aborted by client"));
      }
    });
  }

  const init: RequestInit = {
    method,
    headers,
    signal: ac.signal,
  };

  if (hasBody) {
    const webStream = Readable.toWeb(req);
    (init as any).body = webStream;
    (init as any).duplex = "half";
  }

  const request = new Request(url, init);
  if (req.socket.remoteAddress) peerAddresses.set(request, req.socket.remoteAddress);
  if (res) outgoingResponses.set(request, res);
  return request;
}

/**
 * 将标准的 Web Response 响应流式写回 Node.js ServerResponse 客户端输出。
 */
export async function sendWebResponse(
  webResponse: Response,
  res: ServerResponse
): Promise<void> {
  res.statusCode = webResponse.status;
  if (webResponse.statusText) {
    res.statusMessage = webResponse.statusText;
  }

  webResponse.headers.forEach((val, key) => {
    if (key.toLowerCase() === "set-cookie") {
      if (typeof (webResponse.headers as any).getSetCookie === "function") {
        res.setHeader("set-cookie", (webResponse.headers as any).getSetCookie());
      } else {
        res.appendHeader("set-cookie", val);
      }
    } else {
      res.setHeader(key, val);
    }
  });

  if (!webResponse.body) {
    res.end();
    return;
  }

  const nodeStream = Readable.fromWeb(webResponse.body as any);
  try {
    await pipeline(nodeStream, res);
  } catch (err: any) {
    if (err?.code !== "ERR_STREAM_PREMATURE_CLOSE") {
      throw err;
    }
  }
}

/**
 * 创建适用于 Node.js 原生 http.createServer 的请求监听函数。
 */
export function createRequestListener(
  handler: WebRequestHandler,
  options?: { baseOrigin?: string }
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    let webReq: Request;
    try {
      webReq = createWebRequest(req, { ...options, res });
    } catch (err: any) {
      if (!res.headersSent) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: false,
            error: {
              code: BAD_REQUEST,
              message: err?.message || String(err),
            },
          })
        );
      } else {
        res.destroy(err);
      }
      return;
    }

    Promise.resolve()
      .then(() => handler(webReq))
      .then((webRes) => sendWebResponse(webRes, res))
      .catch((err) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              ok: false,
              error: {
                code: SERVER_ERROR,
                message: err?.message || String(err),
              },
            })
          );
        } else {
          res.destroy(err);
        }
      });
  };
}

/**
 * 基于 Node.js node:http 的轻量级 HTTP 服务端封装。
 * 接收 Node HTTP 请求并转化为标准 Web Request，支持 Web Response 流式输出。
 */
export class NodeHttpServer {
  private server: Server | HttpsServer;
  private listening = false;
  private portNumber = 0;
  private hostAddress = "127.0.0.1";
  private tlsOptions?: ServerTlsOptions;
  private persistentErrorHandler?: (err: Error) => void;
  private closePromise?: Promise<void>;

  constructor(optionsOrHandler: WebRequestHandler | NodeHttpServerOptions) {
    const handler =
      typeof optionsOrHandler === "function"
        ? optionsOrHandler
        : optionsOrHandler.fetch;
    const baseOrigin =
      typeof optionsOrHandler === "object"
        ? optionsOrHandler.baseOrigin
        : undefined;
    const tls =
      typeof optionsOrHandler === "object"
        ? optionsOrHandler.tls
        : undefined;

    this.tlsOptions = tls;
    const handleRequest = createRequestListener(handler, { baseOrigin });
    const requestListener = (req: IncomingMessage, res: ServerResponse): void => {
      res.once("finish", () => {
        if (this.closePromise) {
          // The socket may only become idle after Node finishes the response callback.
          setImmediate(() => { if (this.closePromise) this.server.closeIdleConnections(); });
        }
      });
      handleRequest(req, res);
    };

    if (tls) {
      let cert = tls.cert;
      if (!cert && tls.certPath) {
        cert = readFileSync(tls.certPath);
      }
      let key = tls.key;
      if (!key && tls.keyPath) {
        key = readFileSync(tls.keyPath);
      }
      const httpsOptions: any = { cert, key };
      if (tls.ca) httpsOptions.ca = tls.ca;
      if (tls.passphrase) httpsOptions.passphrase = tls.passphrase;
      this.server = createHttpsServer(httpsOptions, requestListener);
    } else {
      this.server = createServer(requestListener);
    }

    if (typeof optionsOrHandler === "object") {
      if (optionsOrHandler.port !== undefined) {
        this.portNumber = optionsOrHandler.port;
      }
      if (optionsOrHandler.host !== undefined) {
        this.hostAddress = optionsOrHandler.host;
      }
    }
  }

  /**
   * 底层原生 Node.js http.Server / https.Server 实例。
   */
  get rawServer(): Server | HttpsServer {
    return this.server;
  }

  /**
   * 绑定的监听端口号。
   */
  get port(): number {
    return this.portNumber;
  }

  /**
   * 绑定的主机地址。
   */
  get host(): string {
    return this.hostAddress;
  }

  /**
   * 完整的 HTTP 访问基础路径。
   */
  get url(): string {
    const protocol = this.tlsOptions ? "https" : "http";
    return `${protocol}://${formatHostForUrl(this.hostAddress)}:${this.portNumber}`;
  }

  /**
   * 服务端当前是否正在监听连接。
   */
  get isListening(): boolean {
    return this.listening;
  }

  /**
   * 启动监听。若未显式传入端口，则默认使用实例配置或随机可用端口（0）。
   */
  async listen(
    port?: number,
    host?: string
  ): Promise<{ port: number; host: string; url: string }> {
    const targetPort = port ?? this.portNumber ?? 0;
    const targetHost = host ?? this.hostAddress ?? "127.0.0.1";

    if (!this.persistentErrorHandler) {
      this.persistentErrorHandler = (err: Error) => {
        console.error("[NodeHttpServer] unexpected server error:", err);
      };
      this.server.on("error", this.persistentErrorHandler);
    }

    return new Promise((resolve, reject) => {
      const onListenError = (err: Error) => {
        this.server.removeListener("error", onListenError);
        reject(err);
      };
      this.server.once("error", onListenError);
      this.server.listen(targetPort, targetHost, () => {
        this.server.removeListener("error", onListenError);
        const addr = this.server.address();
        if (addr && typeof addr === "object") {
          this.portNumber = addr.port;
          this.hostAddress = addr.address === "::" ? "127.0.0.1" : addr.address;
        }
        this.listening = true;
        resolve({
          port: this.portNumber,
          host: this.hostAddress,
          url: this.url,
        });
      });
    });
  }

  /**
   * 优雅关闭服务端并释放端口与活动连接。
   */
  async close(graceMs = 0): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (!this.listening) {
      return;
    }
    if (this.persistentErrorHandler) {
      this.server.removeListener("error", this.persistentErrorHandler);
      this.persistentErrorHandler = undefined;
    }
    this.closePromise = new Promise((resolve, reject) => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      this.server.close((err) => {
        clearTimeout(deadline);
        this.listening = false;
        this.closePromise = undefined;
        if (err) reject(err);
        else resolve();
      });
      if (graceMs > 0) {
        deadline = setTimeout(() => this.server.closeAllConnections(), graceMs);
        deadline.unref();
      } else {
        this.server.closeAllConnections();
      }
    });
    return this.closePromise;
  }

  /**
   * 停止服务端监听（兼容 stop 契约）。
   */
  async stop(): Promise<void> {
    return this.close();
  }

  /**
   * 便捷工厂方法：创建并启动监听。
   */
  static async start(
    optionsOrHandler: WebRequestHandler | NodeHttpServerOptions,
    port?: number,
    host?: string
  ): Promise<NodeHttpServer> {
    const server = new NodeHttpServer(optionsOrHandler);
    await server.listen(port, host);
    return server;
  }
}
