import { randomBytes } from "node:crypto";
import {
  ActionDockError, ACCESS_DENIED, CONFIG_DECRYPT_FAILED, CONFIG_ENCRYPTION_ERROR,
  INVALID_ACTION_REF, INVALID_ARGUMENT, NOT_FOUND, RUN_NOT_FOUND, SERVER_ERROR, STORAGE_BUSY, type ActionDockService,
  isTerminalRunStatus, type openManagedAccess, parseDateRange, parseManagedView,
} from "@actiondock/core";
import { parseActionRef } from "@actiondock/core/graph";
import { SERVICE_RESULT_UNKNOWN } from "@actiondock/core/upstream";
import {
  assertServerViewsValid, filterActionsByPolicy, getRequestPeerAddress, isLoopbackHost, readJsonBody, validateLoopbackRequest,
  type NormalizedServerView,
} from "@actiondock/core/server";
import { reserveConsoleMutation, type ConsoleAuth } from "./console-auth";
import { readWebAsset, WEB_SECURITY_HEADERS } from "./web-assets";

type ManagedAccess = Awaited<ReturnType<typeof openManagedAccess>>;

interface ConsoleWebOptions {
  auth: ConsoleAuth;
  instanceId: string;
  store?: ManagedAccess;
  service: ActionDockService;
  views: ReadonlyMap<string, NormalizedServerView>;
  name?: string;
  mode: "managed" | "shared" | "declarative";
  version: string;
  publicUrl?: URL;
  localEndpoint: boolean;
  remote: boolean;
  mcp: boolean;
  rest: boolean;
  maxBodyBytes?: number;
  runtime(): { activeRuns: number; activeRequests: number; activeStreams: number; mcpSessions: number };
  draining(): boolean;
  reportError(message: string): void;
}

const API_PREFIX = "/console/api";

function response(data: unknown, init?: ResponseInit): Response {
  return Response.json(data, { ...init, headers: { ...WEB_SECURITY_HEADERS, ...init?.headers } });
}

function success(data: unknown, headers?: Record<string, string>): Response {
  return response({ ok: true, data }, { headers });
}

function failure(status: number, code: string, message: string): Response {
  return response({ ok: false, error: { code, message } }, { status });
}

function invalid(message: string): never {
  throw new ActionDockError(INVALID_ARGUMENT, message);
}

function requireObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid("Expected a JSON object");
  return value as Record<string, unknown>;
}

function parseImportedViews(source: unknown) {
  const input = Array.isArray(source) ? source : requireObject(source);
  const wrapped = Array.isArray(input) ? input :
    input.server !== undefined ? requireObject(input.server).views : input.views ?? input;
  assertServerViewsValid(wrapped);
  if (!wrapped) invalid("Expected views in the imported configuration");
  const policies = [];
  let skippedDefault = false;
  for (const [key, view] of Object.entries(wrapped)) {
    const name = view.name?.trim() || (Array.isArray(wrapped) ? `view_${key}` : key.trim());
    if (name.toLowerCase() === "default") {
      skippedDefault = true;
      continue;
    }
    const { packageAllowlist, actionAllowlist, enableMcp, enableManagement } = view;
    policies.push(parseManagedView({ name, packageAllowlist, actionAllowlist, enableMcp, enableManagement }));
  }
  if (policies.length === 0 || policies.length > 500) invalid("Specify 1 to 500 named views to import");
  if (new Set(policies.map(({ name }) => name)).size !== policies.length) invalid("Imported view names must be unique");
  return { policies, skippedDefault };
}

function parsePagination(query: URLSearchParams) {
  const pageValue = (field: string, fallback: number, min: number, max: number) => {
    const text = query.get(field);
    if (text === null) return fallback;
    const value = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
      invalid(`Invalid pagination field '${field}'`);
    }
    return value;
  };
  return { limit: pageValue("limit", 50, 1, 100), offset: pageValue("offset", 0, 0, Number.MAX_SAFE_INTEGER) };
}

function consoleRunScope(params: URLSearchParams, serviceId: string | undefined, local: boolean) {
  const includeUnowned = params.get("includeUnowned");
  if (includeUnowned !== null && (includeUnowned !== "true" || !local || params.get("tokenId"))) {
    invalid("Unattributed runs are available locally without a token filter");
  }
  return serviceId === undefined
    ? { unownedOnly: true as const }
    : { serviceId, includeUnowned: includeUnowned === "true" };
}

function validateCatalogSelection(
  view: ReturnType<typeof parseManagedView>,
  packages: readonly { id: string }[],
  actions: Parameters<typeof filterActionsByPolicy>[0],
): void {
  const packageIds = new Set(packages.map(({ id }) => id));
  const actionIds = new Set(actions.map(({ id }) => id));
  for (const id of view.packageAllowlist) {
    if (id !== "*" && !packageIds.has(id)) invalid(`Package '${id}' is not available on this service`);
  }
  for (const id of view.actionAllowlist) {
    if (!actionIds.has(id)) invalid(`Action '${id}' is not available on this service`);
  }
}

export function createConsoleWeb(options: ConsoleWebOptions): (request: Request) => Promise<Response | null> {
  const { auth, store, service } = options;
  let failures = 0;
  let failureWindow = 0;

  async function body(req: Request): Promise<Record<string, unknown>> {
    if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      invalid("Expected application/json");
    }
    return requireObject(await readJsonBody(req, { maxBytes: options.maxBodyBytes }));
  }

  async function catalog(signal: AbortSignal) {
    signal.throwIfAborted();
    const [packages, actions] = await Promise.all([service.discovery.listPackages(), service.discovery.listActions()]);
    signal.throwIfAborted();
    return [packages, actions.map(({ id, packageId, description }) => {
      const parsed = parseActionRef(id);
      const scope = packageId ?? parsed.packageId;
      return { id: scope ? `${scope}/${parsed.actionId}` : id, packageId: scope, actionId: parsed.actionId, description };
    })] as const;
  }

  async function handleApi(req: Request, url: URL, local: boolean): Promise<Response> {
    const method = req.method;
    const path = url.pathname.slice(API_PREFIX.length);
    const secure = url.protocol === "https:";
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== url.origin) return failure(403, ACCESS_DENIED, "Cross-origin console request");

    if (method === "POST" && path === "/ticket") {
      if (!local || origin !== null) return failure(403, ACCESS_DENIED, "Console tickets require a local CLI connection");
      const authorization = req.headers.get("authorization");
      const ticket = authorization?.startsWith("Bearer ") ? auth.issueTicket(authorization.slice(7)) : undefined;
      return ticket ? success({ ticket }) : failure(401, "UNAUTHORIZED", "Invalid local console credential");
    }

    if (method === "GET" && path === "/session") {
      const session = auth.session(req);
      return success({ authenticated: Boolean(session), managed: Boolean(store), local,
        ...(local && { instanceId: options.instanceId }), ...(session && { csrf: session.csrf }) });
    }

    if (method !== "GET" && origin !== url.origin) {
      return failure(403, ACCESS_DENIED, "Console writes require a same-origin request");
    }
    if (method !== "GET" && options.draining()) return failure(503, "SERVICE_CLOSED", "The service is stopping");

    if (method === "POST" && path === "/login") {
      const input = await body(req);
      if (typeof input.token !== "string" || !input.token || input.token.length > 1024 || Object.keys(input).length !== 1) {
        invalid("Expected exactly one administrator credential");
      }
      const now = Date.now();
      if (now >= failureWindow) {
        failures = 0;
        failureWindow = now + 60_000;
      }
      if (failures >= 10 && !local) return failure(429, ACCESS_DENIED, "Too many login failures. Try again in one minute.");
      const login = auth.login(input.token, local, secure);
      if (!login) {
        if (failures++ === 0) store?.recordAudit("console.login", "console", "denied");
        return failure(401, "UNAUTHORIZED", "Invalid or expired administrator credential");
      }
      store?.recordAudit("console.login", "console", "success", undefined, login.session.actor);
      return success({ authenticated: true, managed: Boolean(store), local, csrf: login.session.csrf }, { "Set-Cookie": login.cookie });
    }

    const session = auth.session(req);
    if (!session) return failure(401, "UNAUTHORIZED", "Console sign-in required");
    const { actor } = session;
    if (method !== "GET" && req.headers.get("x-csrf-token") !== session.csrf) {
      return failure(403, ACCESS_DENIED, "Invalid console request token");
    }
    if (method === "POST" && path === "/logout") {
      store?.recordAudit("console.logout", "console", "success", undefined, actor);
      return success(null, { "Set-Cookie": auth.logout(req, secure) });
    }
    if (method !== "GET") {
      const requestId = req.headers.get("x-request-id");
      if (!requestId || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(requestId)) invalid("Invalid or missing X-Request-Id");
      const reservation = reserveConsoleMutation(session, requestId);
      if (reservation === "duplicate") return failure(409, SERVICE_RESULT_UNKNOWN, "This request may already have executed. Check the current state.");
      if (reservation === "exhausted") return failure(429, ACCESS_DENIED, "Sign in again to continue submitting changes");
    }

    if (method === "GET" && path === "/overview") {
      const [packages, actions] = await catalog(req.signal);
      const localDefault = options.localEndpoint ? url.origin : undefined;
      const publicUrl = options.publicUrl?.href ?? store?.getSettings().publicUrl ?? localDefault;
      return success({ name: options.name, mode: options.mode, version: options.version,
        publicUrl: publicUrl?.replace(/\/$/, ""), uptime: Math.floor(process.uptime()),
        packages: packages.length, actions: actions.length, mcp: options.mcp, rest: options.rest, ...options.runtime() });
    }
    if (method === "GET" && path === "/catalog") {
      const [packages, actions] = await catalog(req.signal);
      return success({ packages: packages.map(({ id, name }) => ({ id, name })),
        actions: actions.map(({ id, packageId, actionId, description }) => ({ id, packageId, actionId, description })) });
    }
    if (method === "GET" && path === "/views") {
      return success(store?.listViews() ?? Array.from(options.views, ([name, { policy, enableMcp }]) => ({
        id: name, name, enableMcp, enableManagement: policy.enableManagement === true,
        packageAllowlist: policy.packageAllowlist ?? [], actionAllowlist: policy.actionAllowlist ?? [],
        revision: 0, enabled: true, tokenCount: policy.token ? 1 : 0,
      })));
    }
    if (method === "GET" && path === "/runs") {
      const { limit, offset } = parsePagination(url.searchParams);
      const { searchParams } = url;
      const scope = consoleRunScope(searchParams, store?.serviceId, local);
      const status = searchParams.get("status") ?? undefined;
      if (status !== undefined && status !== "running" && !isTerminalRunStatus(status)) invalid("Invalid run status");
      const dateRange = parseDateRange(searchParams.get("since") ?? undefined, searchParams.get("until") ?? undefined);
      const action = searchParams.get("actionId");
      const actionFilter = action === null ? {} : parseActionRef(action);
      const items = await service.runs.list({ ...scope, ...dateRange, ...actionFilter, limit: limit + 1, offset,
        view: searchParams.get("view") || undefined, tokenId: searchParams.get("tokenId") || undefined,
        status, signal: req.signal });
      return success({ items: items.slice(0, limit).map(({ id, packageId, actionId, status, startedAt, durationMs, origin }) => ({
        id, packageId, actionId, status, startedAt, durationMs, origin,
      })), hasMore: items.length > limit });
    }
    const runMatch = /^\/runs\/([\w-]+)$/.exec(path);
    if (method === "GET" && runMatch) {
      const scope = consoleRunScope(url.searchParams, store?.serviceId, local);
      const run = await service.runs.get(runMatch[1], { signal: req.signal });
      const owner = run?.origin?.serviceId;
      if (!run || (owner === undefined ? !scope.unownedOnly && !scope.includeUnowned : owner !== scope.serviceId)) {
        return failure(404, RUN_NOT_FOUND, "Run not found");
      }
      const { id, packageId, actionId, status, startedAt, finishedAt, durationMs, origin,
        rootRunId, parentRunId, requestId, input, output, error } = run;
      return success({ id, packageId, actionId, status, startedAt, finishedAt, durationMs, origin,
        rootRunId, parentRunId, requestId, input, output, error });
    }
    if (method === "GET" && path === "/tokens") return success(store?.listTokens() ?? []);
    if (method === "GET" && path === "/audit") {
      const { limit, offset } = parsePagination(url.searchParams);
      const filters = Object.fromEntries(["operation", "target", "result", "actorKind", "sessionId", "since", "until"].flatMap((field) => {
        const value = url.searchParams.get(field);
        return value ? [[field, value]] : [];
      }));
      return success(store?.listAudit(limit, offset, filters) ?? { items: [], hasMore: false });
    }
    if (!store) return failure(403, "CAPABILITY_UNAVAILABLE", "Start with --managed <name> to edit access policies");
    if (path === "/settings" && method === "GET") {
      return success({ ...store.getSettings(), publicUrlFromLaunch: options.publicUrl?.href });
    }
    if (path === "/settings" && method === "PUT") {
      const input = await body(req);
      if (options.publicUrl && Object.hasOwn(input, "publicUrl")) invalid("The public URL is set by --public-url");
      return success({ ...store.updateSettings(input, actor), publicUrlFromLaunch: options.publicUrl?.href });
    }

    if (method === "POST" && path === "/views/import") {
      const input = await body(req);
      if (typeof input.preview !== "boolean" || Object.keys(input).some((key) => key !== "preview" && key !== "views")) {
        invalid("The import requires views and a boolean preview flag");
      }
      const { policies, skippedDefault } = parseImportedViews(input.views);
      const [packages, actions] = await catalog(req.signal);
      const names = new Set(store.listViews().map(({ name }) => name));
      for (const policy of policies) {
        if (names.has(policy.name)) invalid(`View '${policy.name}' already exists`);
        validateCatalogSelection(policy, packages, actions);
      }
      return success(input.preview ? { views: policies, requiresTokenReissue: true, skippedDefault } :
        { ...store.importViews(policies, actor), skippedDefault });
    }

    const viewMatch = /^\/views\/([\w-]+)$/.exec(path);
    if (method === "POST" && (path === "/views" || path === "/preview")) {
      const view = parseManagedView(await body(req));
      const [packages, actions] = await catalog(req.signal);
      if (path === "/preview") {
        return success({ actions: view.enabled ? filterActionsByPolicy(actions, view).map(({ id }) => ({ id })) : [] });
      }
      validateCatalogSelection(view, packages, actions);
      return success(store.createView(view, actor));
    }
    if (method === "PUT" && viewMatch) {
      const { revision, name, ...patch } = await body(req);
      const current = store.listViews().find(({ id }) => id === viewMatch[1]);
      if (!current) return failure(404, NOT_FOUND, "Managed view not found");
      if (name !== undefined && name !== current.name) invalid("The view name cannot change");
      const selection = parseManagedView({ name: current.name,
        packageAllowlist: patch.packageAllowlist, actionAllowlist: patch.actionAllowlist });
      const [packages, actions] = await catalog(req.signal);
      validateCatalogSelection({
        ...selection,
        packageAllowlist: selection.packageAllowlist.filter((id) => !current.packageAllowlist.includes(id)),
        actionAllowlist: selection.actionAllowlist.filter((id) => !current.actionAllowlist.includes(id)),
      }, packages, actions);
      return success(store.updateView(current.id, { ...patch, revision }, actor));
    }
    if (method === "DELETE" && viewMatch) {
      const current = store.listViews().find(({ id }) => id === viewMatch[1]);
      if (current?.tokenCount) return failure(409, "REQUEST_CONFLICT", "Move or delete the associated tokens before deleting this view");
      store.deleteView(viewMatch[1], actor);
      return success(null);
    }
    if (method === "POST" && path === "/tokens") {
      return success(store.createTokens(await body(req), actor).map(({ token: _secret, ...entry }) => entry));
    }
    if (method === "PUT" && path === "/tokens") return success(store.updateTokens(await body(req), actor));

    const tokenMatch = /^\/tokens\/([\w-]+)(?:\/(reset|reveal))?$/.exec(path);
    if (tokenMatch) {
      const [, id, action] = tokenMatch;
      if (method === "POST" && action === "reveal") {
        const input = req.headers.has("content-type") ? await body(req) : undefined;
        if (input && (input.purpose !== "agent-prompt" || Object.keys(input).length !== 1)) invalid("Invalid credential export purpose");
        return success(store.revealToken(id, input ? "agent-prompt" : undefined, actor));
      }
      if (method === "POST" && action === "reset") {
        const { token: _secret, ...entry } = store.resetToken(id, actor);
        return success(entry);
      }
      if (method === "PUT" && !action) return success(store.updateToken(id, await body(req), actor));
      if (method === "DELETE" && !action) {
        store.deleteToken(id, actor);
        return success(null);
      }
    }
    return failure(404, NOT_FOUND, "Console route not found");
  }

  return async (req) => {
    const url = new URL(req.url);
    if (url.pathname !== "/console" && !url.pathname.startsWith("/console/")) return null;
    const peer = getRequestPeerAddress(req)?.replace(/^::ffff:/i, "");
    const local = Boolean(peer && isLoopbackHost(peer) && isLoopbackHost(url.hostname));
    const remote = options.remote && url.protocol === "https:" && url.origin === options.publicUrl?.origin &&
      req.headers.get("host")?.toLowerCase() === url.host;
    if ((local && !validateLoopbackRequest(req, {}).ok) || (!local && !remote)) {
      return failure(403, ACCESS_DENIED, "Console access requires a loopback connection or the configured HTTPS origin");
    }
    try {
      if (url.pathname === API_PREFIX || url.pathname.startsWith(`${API_PREFIX}/`)) return await handleApi(req, url, local);
      if (req.method !== "GET" && req.method !== "HEAD") return failure(405, "METHOD_NOT_ALLOWED", "Console assets require GET or HEAD");
      if (url.pathname === "/console") {
        return new Response(null, { status: 308, headers: { ...WEB_SECURITY_HEADERS, Location: "/console/" } });
      }
      const asset = await readWebAsset("console", url.pathname.slice("/console".length));
      if (!asset) return failure(404, NOT_FOUND, "Console asset not found");
      const headers = new Headers({ ...WEB_SECURITY_HEADERS, "Content-Type": asset.contentType });
      if (url.pathname === "/console/") {
        const nonce = randomBytes(16).toString("base64");
        const csp = WEB_SECURITY_HEADERS["Content-Security-Policy"].replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`);
        headers.set("Content-Security-Policy", csp);
        const page = asset.content.toString("utf8").replace("__ACTIONDOCK_STYLE_NONCE__", nonce);
        return new Response(req.method === "HEAD" ? null : page, { headers });
      }
      return new Response(req.method === "HEAD" ? null : new Uint8Array(asset.content), { headers });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return failure(503, "CAPABILITY_UNAVAILABLE", "Console assets are missing. Rebuild or reinstall ActionDock.");
      }
      const code = error instanceof ActionDockError ? error.code : SERVER_ERROR;
      const statuses: Record<string, number> = {
        [INVALID_ARGUMENT]: 400, [INVALID_ACTION_REF]: 400, INVALID_JSON: 400, [NOT_FOUND]: 404, [ACCESS_DENIED]: 403,
        [STORAGE_BUSY]: 409, CONFLICT: 409, ALREADY_EXISTS: 409, REQUEST_TOO_LARGE: 413,
        [CONFIG_ENCRYPTION_ERROR]: 503, [CONFIG_DECRYPT_FAILED]: 503,
      };
      const status = (error instanceof ActionDockError ? error.status : undefined) ?? statuses[code] ?? 500;
      if (status >= 500) options.reportError(`Console request failed (${code})`);
      // JSON 语法错误可能包含提交正文的片段。
      const message = code === "INVALID_JSON" ? "Invalid JSON request body" :
        error instanceof ActionDockError && status < 500 ? error.message :
          status === 503 ? "Credential encryption is unavailable. Check the service encryption key." : "Console request failed";
      return failure(status, code, message);
    }
  };
}
