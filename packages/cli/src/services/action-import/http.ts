const METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH"]);
const HTTP_FIELDS = ["method", "url", "query", "headers", "body", "output", "successStatus", "timeoutMs", "maxOutputBytes"];
const INVALID_HEADER_NAME_CHAR = /[^!#$%&'*+.^_`|~0-9A-Za-z-]/;
const TRANSPORT_HEADERS = new Set([
  "host", "connection", "content-length", "transfer-encoding", "expect",
  "upgrade", "keep-alive", "trailer", "te", "accept-encoding",
]);
const DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?=\/|$)/i;
const SCALAR_TYPES = new Set(["string", "number", "integer", "boolean"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function checkedObject(value: unknown, fields: string[], label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  if (Object.keys(value).some((key) => !fields.includes(key))) {
    throw new Error(`${label} contains an unknown field`);
  }
  return value;
}

function entries(value: unknown, label: string): [string, unknown][] {
  if (value === undefined) return [];
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return Object.entries(value);
}

function positiveInteger(value: unknown, label: string, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new Error(`${label} must be a positive integer at most ${max}`);
  }
  return value;
}

function inputReference(field: unknown, properties: Record<string, unknown>, label: string, scalar: boolean): string {
  if (typeof field !== "string" || !Object.hasOwn(properties, field)) {
    throw new Error(`${label} must reference a declared input property`);
  }
  const schema = properties[field];
  if (scalar && isRecord(schema) && Object.hasOwn(schema, "type")) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.some((type: unknown) => typeof type !== "string" || !SCALAR_TYPES.has(type))) {
      throw new Error(`${label} requires a string, number or boolean input property`);
    }
  }
  return field;
}

function inputMappings(value: unknown, properties: Record<string, unknown>, kind: "query" | "body"): [string, string][] {
  const label = `http.${kind}`;
  return entries(value, label).map(([name, mapping]) => {
    const record = checkedObject(mapping, ["input"], `${label} mapping`);
    return [name, inputReference(record.input, properties, `${label} mapping`, kind === "query")];
  });
}

export function isLoopbackHttpTarget(target: URL): boolean {
  return target.hostname === "localhost" || target.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(target.hostname);
}

function parseTarget(value: unknown, properties: Record<string, unknown>, required: unknown) {
  const invalidTarget = "http.url must be an HTTPS or loopback HTTP URL without credentials, a query or fragment";
  if (typeof value !== "string" || /[\s\\?#\u0000-\u001f\u007f]/u.test(value)) throw new Error(invalidTarget);
  const match = /^(https?:\/\/[^/]+)(\/.*)?$/i.exec(value);
  if (!match || /[{}@%]/.test(match[1])) throw new Error(invalidTarget);

  let target: URL;
  try {
    target = new URL(match[1]);
  } catch {
    throw new Error(invalidTarget);
  }
  if (target.port === "0" || (target.protocol === "http:" && !isLoopbackHttpTarget(target))) throw new Error(invalidTarget);

  const path = match[2] ?? "/";
  if (DOT_SEGMENT.test(path) || /%(?![0-9a-f]{2})/i.test(path)) {
    throw new Error("http.url contains an invalid path");
  }
  const pathParts = path.split(/\{([^{}\/]+)\}/);
  for (const [index, part] of pathParts.entries()) {
    if (index % 2 === 1) {
      inputReference(part, properties, "http.url placeholder", true);
      if (!Array.isArray(required) || !required.includes(part)) {
        throw new Error("http.url placeholders must reference required input properties");
      }
    } else if (/[{}]/.test(part)) {
      throw new Error("http.url contains an invalid path placeholder");
    }
  }
  return { origin: target.origin, pathParts };
}

function headerMappings(value: unknown): [string, string, string][] {
  const usedNames = new Set<string>();
  return entries(value, "http.headers").map(([name, mapping]) => {
    const lowerName = name.toLowerCase();
    if (!name || INVALID_HEADER_NAME_CHAR.test(name) || TRANSPORT_HEADERS.has(lowerName) || lowerName.startsWith("proxy-")) {
      throw new Error("http.headers contains an invalid or reserved header name");
    }
    if (usedNames.has(lowerName)) throw new Error("http.headers contains a duplicate header name");
    usedNames.add(lowerName);

    const { config, prefix = "" } = checkedObject(mapping, ["config", "prefix"], "http.headers mapping");
    if (typeof config !== "string" || !config || /[^A-Za-z0-9_.-]/.test(config) ||
        ["__proto__", "constructor", "prototype"].includes(config)) {
      throw new Error("http.headers mapping requires a concrete configuration key");
    }
    if (typeof prefix !== "string" || (prefix !== "" && !/^[A-Za-z][A-Za-z0-9_-]* $/.test(prefix))) {
      throw new Error("http.headers mapping prefix must be an authentication scheme followed by a space");
    }
    return [lowerName, config, prefix];
  });
}

export function generateHttp(
  spec: unknown,
  inputSchema: Record<string, unknown>,
  sideEffects: boolean,
): { source: string; secrets: string[] } {
  const http = checkedObject(spec, HTTP_FIELDS, "http");
  const { method, output, successStatus } = http;
  if (typeof method !== "string" || !METHODS.has(method)) throw new Error("http.method is unsupported");
  if (method !== "GET" && sideEffects !== true) throw new Error("HTTP write methods require sideEffects: true");
  if (method === "GET" && http.body !== undefined) throw new Error("http.body is unsupported for GET");
  if (output !== "json" && output !== "text") throw new Error("http.output must be json or text");
  if (successStatus !== undefined &&
      (typeof successStatus !== "number" || !Number.isInteger(successStatus) || successStatus < 200 || successStatus > 299)) {
    throw new Error("http.successStatus must be a 2xx status code");
  }
  const { properties, required } = inputSchema;
  if (!isRecord(properties)) throw new Error("HTTP input schema requires a properties object");

  const target = parseTarget(http.url, properties, required);
  const headers = headerMappings(http.headers);
  const requestSpec = {
    ...target,
    method,
    output,
    successStatus,
    headers,
    query: inputMappings(http.query, properties, "query"),
    body: http.body === undefined ? null : inputMappings(http.body, properties, "body"),
    timeoutMs: positiveInteger(http.timeoutMs, "http.timeoutMs", 15_000, 2_147_483_647),
    maxOutputBytes: positiveInteger(http.maxOutputBytes, "http.maxOutputBytes", 1_048_576, Number.MAX_SAFE_INTEGER),
    sideEffects,
  };
  const source = `import { request as requestHttp, validateHeaderValue, type ClientRequest, type IncomingMessage } from "node:http";
import { request as requestHttps } from "node:https";
import { ActionRuntimeError, defineAction } from "@actiondock/sdk";

const spec: {
  origin: string;
  pathParts: string[];
  method: string;
  output: "json" | "text";
  successStatus?: number;
  headers: [string, string, string][];
  query: [string, string][];
  body: [string, string][] | null;
  timeoutMs: number;
  maxOutputBytes: number;
  sideEffects: boolean;
} = ${JSON.stringify(requestSpec, null, 2)};

function scalar(value: unknown): string {
  if (typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))) return String(value);
  throw new Error("HTTP path and query inputs must be strings, finite numbers or booleans");
}

export default defineAction<Record<string, unknown>, unknown>(async (input, ctx) => {
  if (ctx.signal.aborted) throw new Error("HTTP request cancelled");
  const getInput = (field: string): unknown => Object.hasOwn(input, field) ? input[field] : undefined;
  const url = new URL(spec.origin);
  const path = spec.pathParts.map((part, index) => {
    if (index % 2 === 0) return part;
    const value = scalar(getInput(part));
    if (!value) throw new Error("HTTP path inputs must be non-empty");
    return encodeURIComponent(value);
  }).join("");
  if (${DOT_SEGMENT}.test(path)) throw new Error("HTTP path inputs must not form dot segments");
  url.pathname = path;
  for (const [name, field] of spec.query) {
    const value = getInput(field);
    if (value !== undefined) url.searchParams.append(name, scalar(value));
  }

  const headers: Record<string, string> = Object.create(null);
  headers["accept-encoding"] = "identity";
  for (const [name, key, prefix] of spec.headers) {
    const value = ctx.config.get(key);
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error("HTTP header configuration requires a non-empty string");
    }
    const header = prefix + value;
    try {
      validateHeaderValue(name, header);
    } catch {
      throw new Error("HTTP header configuration contains invalid characters");
    }
    headers[name] = header;
  }
  let body: string | undefined;
  if (spec.body !== null) {
    try {
      body = JSON.stringify(Object.fromEntries(spec.body.map(([name, field]) => [name, getInput(field)])));
    } catch {
      throw new Error("HTTP body inputs must be JSON serializable");
    }
    headers["content-type"] ??= "application/json";
    headers["content-length"] = String(Buffer.byteLength(body));
  }

  const timeout = AbortSignal.timeout(spec.timeoutMs);
  const signal = AbortSignal.any([ctx.signal, timeout]);
  const secure = url.protocol === "https:";
  const request = secure ? requestHttps : requestHttp;
  let connected = false;
  let sentRequest: ClientRequest | undefined;
  let response: IncomingMessage | undefined;
  const transportError = (): Error => {
    // A fresh socket's byte count can include buffered writes before the connection is ready.
    if (spec.sideEffects && (response || (connected && (sentRequest?.socket?.bytesWritten ?? 0) > 0))) {
      return new ActionRuntimeError({
        code: "SERVICE_RESULT_UNKNOWN",
        message: "HTTP request result is unknown. Check the target before running the action again.",
      });
    }
    if (ctx.signal.aborted) return new Error("HTTP request cancelled");
    if (timeout.aborted) return new Error("HTTP request timed out");
    return new Error("HTTP connection failed");
  };
  try {
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      sentRequest = request(url, {
        method: spec.method,
        headers,
        signal,
        agent: false,
        // Plaintext localhost connections must stay on the loopback interfaces.
        lookup: url.protocol === "http:" && url.hostname === "localhost" ? (_host, options, done) => {
          if (options.all) done(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
          else if (options.family === 6) done(null, "::1", 6);
          else done(null, "127.0.0.1", 4);
        } : undefined,
      }, resolve);
      sentRequest.once("error", reject);
      sentRequest.once("socket", (socket) => {
        socket.once(secure ? "secureConnect" : "connect", () => { connected = true; });
      });
      sentRequest.once("upgrade", (upgraded, socket) => {
        socket.destroy();
        resolve(upgraded);
      });
      sentRequest.end(body);
    });
  } catch {
    sentRequest?.destroy();
    throw transportError();
  }

  const status = response.statusCode ?? 0;
  if (status < 200 || status >= 300 || (spec.successStatus !== undefined && status !== spec.successStatus)) {
    response.destroy();
    throw new Error("HTTP request returned status " + status);
  }
  const encoding = response.headers["content-encoding"];
  if (encoding && encoding.toLowerCase() !== "identity") {
    response.destroy();
    throw new Error("HTTP response uses an unsupported content encoding");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of response as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > spec.maxOutputBytes) break;
      chunks.push(chunk);
    }
  } catch {
    throw transportError();
  }
  if (bytes > spec.maxOutputBytes) throw new Error("HTTP response exceeded maxOutputBytes");

  const text = Buffer.concat(chunks, bytes).toString("utf8");
  if (spec.output === "text") return text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("HTTP response contained invalid JSON");
  }
});
`;
  return { source, secrets: [...new Set(headers.map(([, key]) => key))] };
}
