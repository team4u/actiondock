import { createContext, useContext } from 'react';

export interface Session {
  authenticated: boolean;
  managed: boolean;
  local?: boolean;
  csrf?: string;
}

export interface Overview {
  name?: string;
  mode: string;
  version: string;
  publicUrl?: string;
  mcp: boolean;
  rest: boolean;
  packages: number;
  actions: number;
  uptime: number;
  activeRuns: number;
  activeRequests: number;
  activeStreams: number;
  mcpSessions: number;
}

export interface Settings {
  publicUrl: string | null;
  auditRetentionDays: number | null;
  publicUrlFromLaunch?: string;
}

export interface Catalog {
  packages: { id: string; name?: string }[];
  actions: { id: string; packageId?: string; actionId?: string; description?: string }[];
}

export interface ViewDraft {
  name: string;
  description?: string;
  packageAllowlist: string[];
  actionAllowlist: string[];
  enableMcp: boolean;
  enableManagement: boolean;
  enabled?: boolean;
}

export interface View extends ViewDraft {
  id: string;
  revision: number;
  tokenCount: number;
}

export interface Token {
  id: string;
  name: string;
  viewId: string;
  enabled: boolean;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
}

export interface Run {
  id: string;
  packageId: string;
  actionId: string;
  status: string;
  startedAt: string;
  durationMs?: number;
  origin?: { channel: 'http' | 'mcp'; viewName: string; authenticated: boolean; tokenId?: string; tokenName?: string; viewId?: string; viewRevision?: number; credentialVersion?: number };
}

export interface RunDetail extends Run {
  input?: unknown;
  output?: unknown;
  error?: unknown;
  finishedAt?: string;
  requestId?: string;
  rootRunId?: string;
  parentRunId?: string;
}

export interface Audit {
  id: string | number;
  at: string;
  operation: string;
  target: string;
  result: string;
  detail?: unknown;
  actor?: { kind: 'local-admin' | 'remote-admin'; sessionId: string };
}

export interface Page<T> { items: T[]; hasMore: boolean }

type Envelope<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

export class ApiError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function errorText(error: unknown) {
  if (!(error instanceof ApiError)) return '操作未完成。请核对当前状态。';
  if (error.code === 'SERVICE_RESULT_UNKNOWN') return '未能确认此次操作的结果。请核对最新状态后再操作。';
  return error.message;
}

export function createApi(getCsrf: () => string | undefined, expire: () => void) {
  async function request<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const headers = new Headers({ Accept: 'application/json' });
    const write = method !== 'GET';
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const csrf = getCsrf();
    if (write && path !== '/login') {
      if (!csrf) throw new ApiError('MISSING_CSRF', '会话缺少操作凭据。请刷新页面并重新登录。');
      headers.set('X-CSRF-Token', csrf);
      headers.set('X-Request-Id', crypto.randomUUID());
    }

    const response = await fetch(`/console/api${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {
      throw write
        ? new ApiError('SERVICE_RESULT_UNKNOWN', '')
        : new ApiError('SERVICE_UNAVAILABLE', '未能连接到服务。请检查连接后刷新。');
    });

    if (response.status === 401 && csrf && csrf === getCsrf() && path !== '/login' && path !== '/session') expire();
    const payload: Envelope<T> | null = await response.json().catch(() => null);
    if (response.ok && payload?.ok === true) return payload.data;
    if (payload?.ok === false && typeof payload.error?.message === 'string') {
      throw new ApiError(payload.error.code, payload.error.message);
    }
    if (write) throw new ApiError('SERVICE_RESULT_UNKNOWN', '');
    throw new ApiError('INVALID_RESPONSE', `服务返回无法识别的响应（HTTP ${response.status}）。`);
  }
  return {
    get: <T>(path: string) => request<T>('GET', path),
    post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
    put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
    remove: (path: string) => request<unknown>('DELETE', path),
  };
}

export const ApiContext = createContext<ReturnType<typeof createApi> | null>(null);

export function useApi() {
  const api = useContext(ApiContext);
  if (!api) throw new Error('Missing console API');
  return api;
}
