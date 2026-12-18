import { isLoopbackHttpTarget } from "./http";

type InputMapping = { input: string };
type HeaderMapping = { config: string; prefix?: string };

const methods = new Set(["GET", "POST", "PUT", "DELETE", "PATCH"]);
const scalarTypes = new Set(["string", "number", "integer", "boolean"]);
const reservedNames = new Set(["__proto__", "constructor", "prototype"]);
const restrictedHeaders = new Set([
  "accept-encoding", "connection", "content-length", "expect", "host", "keep-alive",
  "te", "trailer", "transfer-encoding", "upgrade",
]);
const inputReference = /^\{([A-Za-z_][A-Za-z0-9_-]*)\}$/;
const headerReference = /^(?:(Bearer |Basic |Token |ApiKey ))?\{([A-Z_][A-Z0-9_]*)\}$/i;
const jsonString = String.raw`"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;

function tokenize(command: string): string[] {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command)) {
    throw new Error("Invalid control character in curl command");
  }
  const tokens: string[] = [];
  const source = command.trim();
  let word: string | undefined;
  let quote: "'" | '"' | undefined;

  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === "\\" && quote !== "'") {
      const next = source[index + 1];
      if (next === "\n" || (next === "\r" && source[index + 2] === "\n")) {
        index += next === "\n" ? 1 : 2;
        continue;
      }
      if (quote === '"' && (next === '"' || next === "\\" || next === "$" || next === "`")) {
        word = (word ?? "") + next;
        index++;
        continue;
      }
      throw new Error("Unsupported escape in curl command");
    }
    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        if (quote === '"' && /[$`!]/.test(char)) {
          throw new Error("Shell expansion is unsupported in curl commands");
        }
        word = (word ?? "") + char;
      }
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === " " || char === "\t") {
      if (word !== undefined) tokens.push(word);
      word = undefined;
    } else {
      if (/[\r\n;&|<>$`!?*()[\]#~]/.test(char)) {
        throw new Error("Unsupported shell syntax in curl command");
      }
      word = (word ?? "") + char;
    }
  }

  if (quote) throw new Error("Unclosed quote in curl command");
  if (word !== undefined) tokens.push(word);
  return tokens;
}

function parseOptions(command: string) {
  const [program, ...args] = tokenize(command);
  if (program !== "curl") throw new Error("Expected a single curl command");

  let method: string | undefined;
  let url: string | undefined;
  let data: string | undefined;
  const headers: string[] = [];

  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (token === "-g" || token === "--globoff") continue;
    if (!token.startsWith("-")) {
      if (url !== undefined) throw new Error("Expected exactly one curl URL");
      url = token;
      continue;
    }

    const option = /^(--(?:request|url|header|data|data-raw|data-binary))(?:=([\s\S]*))?$/.exec(token)
      ?? /^(-[XHd])([\s\S]+)?$/.exec(token);
    if (!option) throw new Error("Unsupported curl option");
    const value = option[2] ?? args[++index];
    if (!value || value.startsWith("-")) throw new Error("Missing or unsupported curl option value");

    switch (option[1]) {
      case "-X":
      case "--request":
        if (method !== undefined) throw new Error("Duplicate curl method");
        if (!methods.has(value)) throw new Error("Unsupported curl method");
        method = value;
        break;
      case "--url":
        if (url !== undefined) throw new Error("Expected exactly one curl URL");
        url = value;
        break;
      case "-H":
      case "--header":
        headers.push(value);
        break;
      default:
        if (data !== undefined) throw new Error("Multiple curl request bodies are unsupported");
        data = value;
    }
  }

  if (!url) throw new Error("Expected exactly one curl URL");
  return { method: method ?? (data === undefined ? "GET" : "POST"), url, headers, data };
}

function checkInput(field: string, properties: Record<string, unknown>, scalar: boolean): void {
  if (reservedNames.has(field) || !Object.hasOwn(properties, field)) {
    throw new Error("Curl placeholder must reference a declared input property");
  }
  const schema = properties[field] as Record<string, unknown> | undefined;
  const type = schema?.type;
  if (scalar && (typeof type !== "string" || !scalarTypes.has(type))) {
    throw new Error("Curl path and query placeholders require string, number or boolean input properties");
  }
}

function mapInput(value: string, properties: Record<string, unknown>, scalar: boolean): InputMapping {
  const match = inputReference.exec(value);
  if (!match) throw new Error("Curl query and JSON body values must be input placeholders");
  checkInput(match[1], properties, scalar);
  return { input: match[1] };
}

function decodeQueryPart(value: string): string {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    throw new Error("Invalid percent encoding in curl query");
  }
}

function parseUrl(raw: string, properties: Record<string, unknown>, required: unknown) {
  const match = /^(https?:\/\/([^/?#]+)([^?#]*))(?:\?([^#]*))?$/i.exec(raw);
  if (!match || /[\\\s\x00-\x1f\x7f]/.test(raw) || /[@{}%]/.test(match[2])) {
    throw new Error("Curl URL must use a fixed HTTP(S) host without credentials or a fragment");
  }
  const [, url, , path, rawQuery] = match;
  if (/[\[\]]|%(?![0-9a-f]{2})|(?:^|\/)(?:\.|%2e){1,2}(?=\/|$)/i.test(path)) {
    throw new Error("Unsupported curl URL path syntax");
  }
  const staticPath = path.replace(/\{([A-Za-z_][A-Za-z0-9_-]*)\}/g, (_match, field: string) => {
    checkInput(field, properties, true);
    if (!Array.isArray(required) || !required.includes(field)) {
      throw new Error("Curl path placeholders must reference required input properties");
    }
    return "x";
  });
  if (/[{}]/.test(staticPath)) throw new Error("Invalid curl path placeholder");

  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new Error("Invalid curl URL");
  }
  if (target.protocol === "http:" && !isLoopbackHttpTarget(target)) {
    throw new Error("Curl URL must use HTTPS for non-loopback hosts");
  }

  const query = new Map<string, InputMapping>();
  if (rawQuery !== undefined) {
    for (const parameter of rawQuery.split("&")) {
      const separator = parameter.indexOf("=");
      if (separator <= 0) throw new Error("Curl query requires named input mappings");
      const name = decodeQueryPart(parameter.slice(0, separator));
      if (/[{}\x00-\x1f\x7f]/.test(name) || reservedNames.has(name) || query.has(name)) {
        throw new Error("Invalid or duplicate curl query parameter name");
      }
      query.set(name, mapInput(decodeQueryPart(parameter.slice(separator + 1)), properties, true));
    }
  }
  return { url, query };
}

function parseHeaders(values: string[], hasBody: boolean): Map<string, HeaderMapping> {
  const headers = new Map<string, HeaderMapping>();
  const seen = new Set<string>();
  for (const value of values) {
    const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([^\r\n]*)$/.exec(value);
    if (!match || /[\r\n]/.test(value)) throw new Error("Invalid curl header syntax");
    const [, name, payload] = match;
    const lower = name.toLowerCase();
    if (reservedNames.has(lower) || restrictedHeaders.has(lower) || lower.startsWith("proxy-") || seen.has(lower)) {
      throw new Error("Restricted or duplicate curl header");
    }
    seen.add(lower);
    // The HTTP generator sets this header when sending JSON.
    if (lower === "content-type" && hasBody && /^application\/json$/i.test(payload)) continue;

    const reference = headerReference.exec(payload);
    if (!reference || !/^[A-Z_][A-Z0-9_]*$/.test(reference[2])) {
      throw new Error("Curl header values must use secret config placeholders");
    }
    const [, prefix, config] = reference;
    headers.set(name, prefix === undefined ? { config } : { config, prefix });
  }
  return headers;
}

function parseBody(data: string, properties: Record<string, unknown>): Record<string, InputMapping> {
  const text = data.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (!text.startsWith("{")) throw new Error("Curl body must be an inline JSON object");
  const body = new Map<string, InputMapping>();
  if (/^\{[ \t\r\n]*\}$/.test(text)) return {};

  // Reading members in order lets us reject duplicate keys before they can be overwritten.
  const member = new RegExp(String.raw`[ \t\r\n]*(${jsonString})[ \t\r\n]*:[ \t\r\n]*(${jsonString})[ \t\r\n]*([,}])`, "y");
  member.lastIndex = 1;
  for (;;) {
    const match = member.exec(text);
    if (!match) throw new Error("Curl body must contain only top-level JSON input mappings");
    const name: string = JSON.parse(match[1]);
    if (/[{}\x00-\x1f\x7f]/.test(name) || reservedNames.has(name) || body.has(name)) {
      throw new Error("Invalid or duplicate curl JSON body property name");
    }
    body.set(name, mapInput(JSON.parse(match[2]), properties, false));
    if (match[3] === "}") {
      if (member.lastIndex !== text.length) throw new Error("Unexpected content after curl JSON body");
      return Object.fromEntries(body);
    }
  }
}

export function fromCurl(command: string, metadata: Record<string, unknown>): Record<string, unknown> {
  const { id, description, inputSchema, outputSchema, sideEffects, output } = metadata;
  if (output !== "json" && output !== "text") throw new Error("Curl output must be json or text");
  const { properties, required } = (inputSchema ?? {}) as Record<string, unknown>;
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
    throw new Error("Curl input schema must declare input properties");
  }

  const options = parseOptions(command);
  const { method, data } = options;
  if (method === "GET" && data !== undefined) throw new Error("Curl GET cannot include a request body");
  const inputProperties = properties as Record<string, unknown>;
  const { url, query } = parseUrl(options.url, inputProperties, required);
  const headers = parseHeaders(options.headers, data !== undefined);
  const body = data === undefined ? undefined : parseBody(data, inputProperties);
  return {
    id,
    description,
    inputSchema,
    outputSchema,
    sideEffects,
    http: {
      method,
      url,
      ...(query.size > 0 ? { query: Object.fromEntries(query) } : {}),
      ...(headers.size > 0 ? { headers: Object.fromEntries(headers) } : {}),
      ...(body === undefined ? {} : { body }),
      output,
    },
  };
}
