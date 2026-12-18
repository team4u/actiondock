import { createHash } from "node:crypto";
import { isLoopbackHttpTarget } from "./http";

type JsonObject = Record<string, unknown>;
type Resolve = (value: unknown, field: string) => JsonObject;

const METHODS = new Set(["get", "post", "put", "delete", "patch"]);
const OTHER_METHODS = new Set(["head", "options", "trace"]);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const INPUT_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const FORMATS = new Set(["date", "date-time", "time", "uuid", "email", "hostname", "uri", "ipv4", "ipv6"]);
const SCHEMA_CONSTRAINTS = {
  object: ["minProperties", "maxProperties"],
  array: ["minItems", "maxItems", "uniqueItems"],
  string: ["minLength", "maxLength", "pattern", "format"],
  integer: ["minimum", "maximum", "multipleOf", "format"],
  number: ["minimum", "maximum", "multipleOf"],
  boolean: [],
};

function isObject(value: unknown): value is JsonObject {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function object(value: unknown, field: string): JsonObject {
  if (!isObject(value)) throw new Error(`OpenAPI ${field} 必须是对象`);
  return value;
}

function onlyFields(value: JsonObject, allowed: readonly string[], field: string): void {
  if (Object.keys(value).some((key) => !allowed.includes(key) && !key.startsWith("x-"))) {
    throw new Error(`OpenAPI ${field} 包含不支持的字段`);
  }
}

function makeResolver(document: JsonObject): Resolve {
  return (value, field) => {
    let current = object(value, field);
    const visited = new Set<JsonObject>();
    while (Object.hasOwn(current, "$ref")) {
      if (visited.has(current) || visited.size >= 64) {
        throw new Error(`OpenAPI ${field} 包含循环或过深的引用`);
      }
      visited.add(current);
      const ref = current.$ref;
      if (typeof ref !== "string" || !ref.startsWith("#/")) {
        throw new Error(`OpenAPI ${field} 仅支持文档内 JSON Pointer 引用`);
      }
      if (Object.keys(current).length !== 1) {
        throw new Error(`OpenAPI ${field} 的引用不能带有其他字段`);
      }
      let pointer: string;
      try {
        pointer = decodeURIComponent(ref.slice(1));
      } catch {
        throw new Error(`OpenAPI ${field} 的引用编码无效`);
      }
      let target: unknown = document;
      for (const segment of pointer.slice(1).split("/")) {
        if (/~(?![01])/.test(segment)) throw new Error(`OpenAPI ${field} 的引用转义无效`);
        const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
        if (Array.isArray(target) && /^(0|[1-9][0-9]*)$/.test(key) && Object.hasOwn(target, key)) {
          target = target[Number(key)];
        } else if (isObject(target) && Object.hasOwn(target, key)) {
          target = target[key];
        } else {
          throw new Error(`OpenAPI ${field} 的引用不存在`);
        }
      }
      current = object(target, field);
    }
    return current;
  };
}

function makeSchemaConverter(resolve: Resolve, is31: boolean) {
  const ancestors = new Set<JsonObject>();
  let nodes = 0;

  function convert(value: unknown): JsonObject {
    const schema = resolve(value, "Schema");
    if (ancestors.has(schema) || ancestors.size >= 64 || ++nodes > 10_000) {
      throw new Error("OpenAPI Schema 包含循环、嵌套过深或展开规模过大");
    }
    const type = schema.type;
    if (typeof type !== "string" || !Object.hasOwn(SCHEMA_CONSTRAINTS, type)) {
      throw new Error("OpenAPI Schema 必须声明支持的单一类型");
    }
    const constraints = SCHEMA_CONSTRAINTS[type as keyof typeof SCHEMA_CONSTRAINTS];
    const container = type === "object" || type === "array";
    const shape = type === "object" ? ["properties", "required", "additionalProperties"] :
      type === "array" ? ["items"] : ["enum"];
    const numeric = type === "integer" || type === "number";
    const bounds = numeric ? ["exclusiveMinimum", "exclusiveMaximum"] : [];
    onlyFields(schema, ["type", "title", "description", "default", "example", "examples", "deprecated", "nullable",
      ...constraints, ...shape, ...bounds], "Schema");
    if (schema.nullable !== undefined && (is31 || schema.nullable !== false)) {
      throw new Error("OpenAPI Schema 不支持 nullable");
    }
    const result: JsonObject = { type };
    for (const key of ["title", "description", ...constraints]) {
      const entry = schema[key];
      if (entry === undefined) continue;
      if (typeof entry !== "string" && typeof entry !== "boolean" &&
        !(typeof entry === "number" && Number.isFinite(entry))) {
        throw new Error("OpenAPI Schema 的约束值无效");
      }
      if (key === "format" && (type === "integer" ? entry !== "int32" :
        typeof entry !== "string" || !FORMATS.has(entry))) {
        throw new Error("OpenAPI Schema 包含不支持的 format");
      }
      result[key] = entry;
    }
    for (const [exclusive, inclusive] of [["exclusiveMinimum", "minimum"], ["exclusiveMaximum", "maximum"]]) {
      const entry = schema[exclusive];
      if (entry === undefined) continue;
      if (is31 && typeof entry === "number" && Number.isFinite(entry)) {
        result[exclusive] = entry;
      } else if (!is31 && typeof entry === "boolean" && typeof result[inclusive] === "number") {
        if (entry) {
          result[exclusive] = result[inclusive];
          delete result[inclusive];
        }
      } else {
        throw new Error("OpenAPI Schema 的排他边界与版本不匹配");
      }
    }
    if (!container && schema.enum !== undefined) {
      const scalarType = numeric ? "number" : type;
      if (!Array.isArray(schema.enum) || schema.enum.length === 0 || schema.enum.some((entry: unknown) =>
        typeof entry !== scalarType || (typeof entry === "number" && !Number.isFinite(entry)))) {
        throw new Error("OpenAPI Schema 仅支持与声明类型一致的标量枚举");
      }
      result.enum = [...schema.enum];
    }

    ancestors.add(schema);
    if (type === "object") {
      const entries = schema.properties === undefined ? [] : Object.entries(object(schema.properties, "Schema properties"));
      const properties = Object.fromEntries(entries.map(([name, child]) => {
        if (RESERVED_KEYS.has(name)) throw new Error("OpenAPI Schema 包含保留属性名");
        return [name, convert(child)];
      }));
      if (schema.properties !== undefined) result.properties = properties;
      if (schema.required !== undefined) {
        if (!Array.isArray(schema.required) || schema.required.some((name: unknown) =>
          typeof name !== "string" || !Object.hasOwn(properties, name)) ||
          new Set(schema.required).size !== schema.required.length) {
          throw new Error("OpenAPI Schema required 必须列出互不重复的已声明属性");
        }
        result.required = [...schema.required];
      }
      if (schema.additionalProperties !== undefined) {
        result.additionalProperties = typeof schema.additionalProperties === "boolean" ? schema.additionalProperties :
          convert(schema.additionalProperties);
      }
    } else if (type === "array") {
      result.items = convert(schema.items);
    }
    ancestors.delete(schema);
    return result;
  }

  return convert;
}

function pathParameters(path: string, allowTemplate: boolean): Set<string> {
  if (!path.startsWith("/") || path.includes("//")) throw new Error("OpenAPI 路径必须是明确的绝对路径");
  const names = new Set<string>();
  for (const segment of path.slice(1).split("/")) {
    const placeholder = allowTemplate ? /^\{([A-Za-z_][A-Za-z0-9_-]*)\}$/.exec(segment) : null;
    if (placeholder) {
      if (names.has(placeholder[1])) throw new Error("OpenAPI 路径占位符不能重复");
      names.add(placeholder[1]);
    } else if (!/^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[0-9a-fA-F]{2})*$/.test(segment) ||
      /^(?:\.|%2e){1,2}$/i.test(segment) || /%(?:2f|5c|[01][0-9a-f]|7f)/i.test(segment)) {
      throw new Error("OpenAPI 路径包含不支持的字符、路径段或模板");
    }
  }
  return names;
}

function readServer(servers: unknown): URL {
  if (!Array.isArray(servers) || servers.length !== 1) {
    throw new Error("OpenAPI 操作必须有一个明确的服务地址");
  }
  const server = object(servers[0], "server");
  onlyFields(server, ["url", "description"], "server");
  const raw = server.url;
  const parts = typeof raw === "string" ? /^https?:\/\/([^/@?#\\\s{}]+)(\/[^?#\\\s{}]*)?$/i.exec(raw) : null;
  if (!parts || parts[0] !== raw) throw new Error("OpenAPI 服务地址必须是无凭据的固定 HTTPS 或回环 HTTP 地址");
  pathParameters(parts[2] ?? "/", false);
  try {
    const url = new URL(parts[0]);
    if (url.protocol === "http:" && !isLoopbackHttpTarget(url)) throw new Error();
    return url;
  } catch {
    throw new Error("OpenAPI 服务地址无效");
  }
}

function readParameters(value: unknown, resolve: Resolve): Map<string, JsonObject> {
  const result = new Map<string, JsonObject>();
  if (value === undefined) return result;
  if (!Array.isArray(value)) throw new Error("OpenAPI 参数列表必须是数组");
  for (const entry of value) {
    const parameter = resolve(entry, "parameter");
    const { name, in: location } = parameter;
    if ((location !== "path" && location !== "query") || typeof name !== "string" || !INPUT_NAME.test(name)) {
      throw new Error("OpenAPI 仅支持可映射的路径或查询参数");
    }
    const key = `${location}:${name}`;
    if (result.has(key)) throw new Error("OpenAPI 参数列表包含重复定义");
    result.set(key, parameter);
  }
  return result;
}

function jsonSchema(content: unknown, field: string): unknown {
  const media = object(content, field);
  if (Object.keys(media).length !== 1 || !Object.hasOwn(media, "application/json")) {
    throw new Error(`OpenAPI ${field} 必须仅声明 application/json`);
  }
  const json = object(media["application/json"], field);
  onlyFields(json, ["schema", "example", "examples"], field);
  return json.schema;
}

function bearerScheme(security: unknown, document: JsonObject, resolve: Resolve): string | undefined {
  if (security === undefined || (Array.isArray(security) && security.length === 0)) return undefined;
  if (!Array.isArray(security) || security.length !== 1) {
    throw new Error("OpenAPI 仅支持单一 Bearer 认证要求");
  }
  const requirement = object(security[0], "security");
  const names = Object.keys(requirement);
  if (names.length === 0) return undefined;
  const name = names[0];
  const scopes = requirement[name];
  if (names.length !== 1 || !/^[A-Za-z0-9._-]+$/.test(name) || !Array.isArray(scopes) || scopes.length !== 0) {
    throw new Error("OpenAPI 仅支持无 scope 的单一 Bearer 认证要求");
  }
  const components = object(document.components, "components");
  const schemes = object(components.securitySchemes, "securitySchemes");
  const schema = resolve(Object.hasOwn(schemes, name) ? schemes[name] : undefined, "security scheme");
  onlyFields(schema, ["type", "scheme", "bearerFormat", "description"], "security scheme");
  if (schema.type !== "http" || typeof schema.scheme !== "string" || schema.scheme.toLowerCase() !== "bearer") {
    throw new Error("OpenAPI 仅支持 HTTP Bearer 认证");
  }
  return name;
}

export function fromOpenApi(document: unknown, operations?: string[]): { actions: Record<string, unknown>[] } {
  const api = object(document, "文档");
  if (typeof api.openapi !== "string" || !/^3\.[01]\.\d+$/.test(api.openapi) || api.jsonSchemaDialect !== undefined) {
    throw new Error("仅支持使用默认 Schema 方言的 OpenAPI 3.0 或 3.1 JSON 文档");
  }
  if (operations !== undefined && (!Array.isArray(operations) || operations.length === 0 ||
    operations.some((id) => typeof id !== "string" || id.trim() === "") || new Set(operations).size !== operations.length)) {
    throw new Error("OpenAPI 操作筛选必须是互不重复的非空 operationId 列表");
  }
  const requested = operations && new Set(operations);
  const found = new Set<string>();
  const actions: JsonObject[] = [];
  const ids = new Set<string>();
  const resolve = makeResolver(api);
  const convert = makeSchemaConverter(resolve, api.openapi.startsWith("3.1."));

  for (const [path, value] of Object.entries(object(api.paths, "paths"))) {
    if (path.startsWith("x-")) continue;
    const item = resolve(value, "path item");
    onlyFields(item, ["summary", "description", "servers", "parameters", ...METHODS, ...OTHER_METHODS], "path item");
    for (const [method, details] of Object.entries(item)) {
      if (!METHODS.has(method) && !OTHER_METHODS.has(method)) continue;
      if (requested && (!isObject(details) || typeof details.operationId !== "string" || !requested.has(details.operationId))) {
        continue;
      }
      const operation = object(details, "operation");
      const originalId = operation.operationId;
      if (typeof originalId !== "string" || !/^[A-Za-z][A-Za-z0-9._-]*$/.test(originalId)) {
        throw new Error("OpenAPI operationId 缺失或无法转换为 Action 标识符");
      }
      const id = originalId.toLowerCase();
      if (ids.has(id)) throw new Error("OpenAPI operationId 转换后存在冲突");
      if (!METHODS.has(method)) throw new Error("OpenAPI 操作使用不支持的 HTTP 方法");
      onlyFields(operation, ["operationId", "summary", "description", "tags", "externalDocs", "deprecated",
        "parameters", "requestBody", "responses", "security", "servers"], "operation");

      const pendingPaths = pathParameters(path, true);
      const servers = [operation.servers, item.servers, api.servers].find((entry) => entry !== undefined);
      const server = readServer(servers);
      const url = `${server.origin}${server.pathname.replace(/\/$/, "")}${path}`;
      const http: JsonObject = { method: method.toUpperCase(), url, output: "json" };
      const scheme = bearerScheme(operation.security === undefined ? api.security : operation.security, api, resolve);
      if (scheme !== undefined) {
        const name = scheme.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase().slice(0, 32);
        const scope = JSON.stringify([server.href.replace(/\/$/, ""), scheme]);
        const suffix = createHash("sha256").update(scope).digest("hex").slice(0, 16).toUpperCase();
        http.headers = { Authorization: { config: `OPENAPI_${name}_${suffix}_TOKEN`, prefix: "Bearer " } };
      }

      const properties = new Map<string, JsonObject>();
      const required: string[] = [];
      const addInput = (name: string, schema: JsonObject, mandatory: boolean) => {
        if (!INPUT_NAME.test(name) || RESERVED_KEYS.has(name) || properties.has(name)) {
          throw new Error("OpenAPI 输入字段名称不支持、被保留或在路径、查询和正文之间冲突");
        }
        properties.set(name, schema);
        if (mandatory) required.push(name);
      };
      const query = new Map<string, { input: string }>();
      const parameters = new Map([...readParameters(item.parameters, resolve), ...readParameters(operation.parameters, resolve)]);
      for (const parameter of parameters.values()) {
        onlyFields(parameter, ["name", "in", "description", "required", "deprecated", "style", "explode", "allowReserved",
          "allowEmptyValue", "schema", "example", "examples"], "parameter");
        const name = parameter.name as string;
        const inPath = parameter.in === "path";
        if ((parameter.style !== undefined && parameter.style !== (inPath ? "simple" : "form")) ||
          (parameter.explode !== undefined && typeof parameter.explode !== "boolean") ||
          (parameter.required !== undefined && typeof parameter.required !== "boolean") ||
          (parameter.allowReserved !== undefined && parameter.allowReserved !== false) ||
          (parameter.allowEmptyValue !== undefined && parameter.allowEmptyValue !== false)) {
          throw new Error("OpenAPI 参数包含不支持的序列化约束");
        }
        if (inPath && (parameter.required !== true || !pendingPaths.delete(name))) {
          throw new Error("OpenAPI 路径参数必须声明为必需并对应路径占位符");
        }
        const schema = convert(parameter.schema);
        if (schema.type === "object" || schema.type === "array") throw new Error("OpenAPI 路径和查询参数必须是标量");
        if (schema.description === undefined && typeof parameter.description === "string") schema.description = parameter.description;
        addInput(name, schema, parameter.required === true);
        if (!inPath) query.set(name, { input: name });
      }
      if (pendingPaths.size !== 0) throw new Error("OpenAPI 路径占位符缺少对应的必需参数");
      if (query.size !== 0) http.query = Object.fromEntries(query);

      if (operation.requestBody !== undefined) {
        const request = resolve(operation.requestBody, "requestBody");
        onlyFields(request, ["description", "required", "content"], "requestBody");
        if (method === "get" || request.required !== true) throw new Error("OpenAPI 仅支持非 GET 操作的必需 JSON 正文");
        const schema = convert(jsonSchema(request.content, "requestBody content"));
        if (schema.type !== "object" || !isObject(schema.properties) || schema.minProperties !== undefined ||
          schema.maxProperties !== undefined || (schema.additionalProperties !== undefined && schema.additionalProperties !== false)) {
          throw new Error("OpenAPI 正文必须是可展开为固定字段的 JSON 对象");
        }
        const body = new Map<string, { input: string }>();
        const bodyRequired = new Set(Array.isArray(schema.required) ? schema.required : []);
        for (const [name, field] of Object.entries(schema.properties)) {
          addInput(name, object(field, "正文属性"), bodyRequired.has(name));
          body.set(name, { input: name });
        }
        http.body = Object.fromEntries(body);
      }

      const responses = object(operation.responses, "responses");
      const statuses = Object.keys(responses).filter((status) => !status.startsWith("x-"));
      if (statuses.some((status) => status !== "default" && !/^[1-5](?:\d{2}|XX)$/.test(status))) {
        throw new Error("OpenAPI responses 包含无效的 HTTP 状态码");
      }
      const success = statuses.filter((status) => status.startsWith("2"));
      if (success.length !== 1 || success[0] === "2XX" || success[0] === "204" || success[0] === "205") {
        throw new Error("OpenAPI 必须有一个明确且包含正文的 2xx 成功响应");
      }
      const response = resolve(responses[success[0]], "response");
      onlyFields(response, ["description", "headers", "content", "links"], "response");
      const outputSchema = convert(jsonSchema(response.content, "response content"));
      http.successStatus = Number(success[0]);

      const description = [operation.description, operation.summary].find((text): text is string =>
        typeof text === "string" && text.trim() !== "")?.trim() ?? originalId;
      const inputSchema = { type: "object", properties: Object.fromEntries(properties), required, additionalProperties: false };
      actions.push({ id, description, inputSchema, outputSchema, sideEffects: method !== "get", http });
      found.add(originalId);
      ids.add(id);
    }
  }
  if (requested && found.size !== requested.size) throw new Error("部分筛选的 OpenAPI operationId 不存在");
  if (actions.length === 0) throw new Error("OpenAPI 文档没有可导入的操作");
  return { actions };
}
