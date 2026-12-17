import type { ExecutionEvent } from "@actiondock/sdk";
import { ActionDockError, EVENT_CURSOR_EXPIRED, INVALID_ARGUMENT, PROTOCOL_UNSUPPORTED, REMOTE_STREAM_UNAVAILABLE } from "../errors";
import { assertSecureTransport } from "../client";
import { normalizeServerUrl } from "../profile/manager";
import { getInsecureDispatcher } from "../client/dispatcher";
import { parseSseMessages, type SseMessage } from "./sse-parser";
import type { RunEventSubscriptionOptions } from "./types";

/** 将 SSE 消息解码为执行事件，兼容旧服务端的裸 finish 结果。 */
export function decodeExecutionEvent(msg: SseMessage, runId: string): ExecutionEvent {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(msg.data);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Expected a JSON object");
  } catch (err) {
    throw new ActionDockError(PROTOCOL_UNSUPPORTED, "Invalid JSON payload in execution event stream", {
      runId, event: msg.event, reason: err instanceof Error ? err.message : String(err),
    });
  }
  const type = msg.event === "message" ? data.type ?? "message" : msg.event;
  return {
    runId,
    timestamp: new Date().toISOString(),
    ...data,
    type,
    eventId: msg.id ?? data.eventId,
    ...(type === "finish" ? { result: data.result ?? data } : {}),
  } as ExecutionEvent;
}

/**
 * 订阅远端运行事件流（Server-Sent Events）。
 *
 * 候选路由探测与自动回退：优先尝试标准 v2 路由 /api/v2/runs/:runId/events，
 * 失败时回退至既有路由 /api/v2/runs/:runId/stream；
 * 全部候选均不可用（网络异常或非流式响应）时抛出携带各候选 URL 与
 * 失败原因的 REMOTE_STREAM_UNAVAILABLE 聚合错误，严禁以空流伪装正常。
 */
export async function* streamRemoteEvents(
  serverUrl: string,
  runId: string,
  token?: string,
  options?: RunEventSubscriptionOptions & {
    allowInsecureHttp?: boolean;
    insecure?: boolean;
    dispatcher?: unknown;
  }
): AsyncIterable<ExecutionEvent> {
  assertSecureTransport(serverUrl, token, {
    allowInsecureHttp: options?.allowInsecureHttp,
    insecure: options?.insecure,
  });
  const base = normalizeServerUrl(serverUrl);
  const runRoute = `runs/${encodeURIComponent(runId)}`;
  // 候选路由：v2 /events -> v2 /stream
  const after = options?.after;
  if (typeof after === "number" && !Number.isSafeInteger(after)) {
    throw new ActionDockError(INVALID_ARGUMENT, "Event sequence cursor must be a safe integer");
  }
  const query = typeof after === "number" ? `?after=${after}` : "";
  const candidateUrls = [
    `${base}/api/v2/${runRoute}/events${query}`,
    `${base}/api/v2/${runRoute}/stream${query}`,
  ];
  const headers: Record<string, string> = {
    Accept: "text/event-stream",
  };
  if (token && token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  if (typeof after === "string") {
    headers["Last-Event-ID"] = after;
  }

  /**
   * 依次尝试全部候选路由，返回首个可用响应。
   */
  async function resolveStreamCandidate(): Promise<
    { ok: true; body: ReadableStream<Uint8Array> } | { ok: false; candidateFailures: Array<{ url: string; reason: string }> }
  > {
    const candidateFailures: Array<{ url: string; reason: string }> = [];
    for (const url of candidateUrls) {
      const fetchInit: RequestInit & { dispatcher?: any } = {
        headers,
        signal: options?.signal,
      };
      if (options?.dispatcher) {
        fetchInit.dispatcher = options.dispatcher;
      } else if (options?.insecure) {
        fetchInit.dispatcher = getInsecureDispatcher();
      }
      try {
        const resp = await fetch(url, fetchInit);
        if (resp.status === 410) {
          let errJson: any;
          try {
            errJson = await resp.json();
          } catch {}
          throw new ActionDockError(
            errJson?.error?.code || EVENT_CURSOR_EXPIRED,
            errJson?.error?.message || "Event cursor has expired",
            errJson?.error?.details,
            410
          );
        }
        if (resp.ok && resp.body && resp.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
          return { ok: true, body: resp.body };
        }
        candidateFailures.push({
          url,
          reason: resp.ok ? "Expected an SSE response body" : `HTTP ${resp.status} ${resp.statusText || ""}`.trim(),
        });
        await resp.body?.cancel();
      } catch (err: any) {
        if (options?.signal?.aborted || err?.status === 410) {
          throw err;
        }
        candidateFailures.push({
          url,
          reason: err?.message ? `${err.name || "Error"}: ${err.message}` : String(err),
        });
      }
    }
    return { ok: false, candidateFailures };
  }

  function buildStreamUnavailableError(
    candidateFailures: Array<{ url: string; reason: string }>
  ): ActionDockError {
    const summary = candidateFailures
      .map((f) => `${f.url} (${f.reason})`)
      .join(", ");
    return new ActionDockError(
      REMOTE_STREAM_UNAVAILABLE,
      `REMOTE_STREAM_UNAVAILABLE: All event stream candidates failed for run '${runId}': ${summary}`,
      {
        runId,
        candidates: candidateFailures.map((f) => ({ url: f.url, reason: f.reason })),
      }
    );
  }

  try {
    const res = await resolveStreamCandidate();
    if (!res.ok) throw buildStreamUnavailableError(res.candidateFailures);

    try {
      options?.onReady?.({});
    } catch (err) {
      await res.body.cancel();
      throw err;
    }
    for await (const msg of parseSseMessages(res.body, { signal: options?.signal })) {
      yield decodeExecutionEvent(msg, runId);
    }
  } catch (err) {
    if (options?.signal?.aborted) return;
    throw err;
  }
}
