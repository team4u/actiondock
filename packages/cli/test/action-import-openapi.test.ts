import assert from "node:assert/strict";
import { test } from "node:test";

import { fromOpenApi } from "../src/services/action-import/openapi.ts";

const json = (schema: unknown) => ({ "application/json": { schema } });
const response = (schema: unknown) => ({ description: "成功", content: json(schema) });
const objectResponse = response({ type: "object", properties: {} });
const server = { url: "https://api.example.com" };

function document(operation: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) {
  return {
    openapi: "3.0.3",
    servers: [server],
    paths: { "/orders": { get: { operationId: "listOrders", responses: { 200: objectResponse }, ...operation } } },
    ...fields,
  };
}

const pathParameter = { name: "orderId", in: "path", required: true, schema: { type: "string" } };
const queryParameter = { name: "limit", in: "query", schema: { type: "integer", format: "int32", minimum: 1 } };
const security = [{ orders: [] }];
const securitySchemes = { orders: { type: "http", scheme: "Bearer", bearerFormat: "JWT" } };

test("转换本地引用、路径和查询参数、必需正文、成功响应及 Bearer 配置", () => {
  const outputSchema = {
    type: "object",
    properties: { orderId: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
    required: ["orderId"],
    additionalProperties: false,
  };
  const input = document({}, {
    servers: [{ url: "https://api.example.com/v1/" }],
    security,
    paths: { "/orders/{orderId}": { $ref: "#/components/pathItems/Order" } },
    components: {
      pathItems: {
        Order: {
          parameters: [pathParameter, { $ref: "#/components/parameters/Limit" }],
          patch: {
            operationId: "updateOrder",
            description: " 更新订单 ",
            parameters: [{ ...queryParameter, description: "返回条数", required: true }],
            requestBody: { $ref: "#/components/requestBodies/Update" },
            responses: { 200: { $ref: "#/components/responses/Order" }, 400: { description: "参数无效" } },
          },
        },
      },
      parameters: { Limit: queryParameter },
      requestBodies: { Update: { required: true, content: json({ $ref: "#/components/schemas/Update" }) } },
      responses: { Order: response({ $ref: "#/components/schemas/Order~1response~0v%201" }) },
      securitySchemes,
      schemas: {
        Update: {
          type: "object",
          properties: { note: { type: "string", maxLength: 50 }, priority: { type: "boolean" } },
          required: ["note"],
        },
        "Order/response~v 1": outputSchema,
      },
    },
  });
  const original = structuredClone(input);
  assert.deepEqual(fromOpenApi(input), { actions: [{
    id: "updateorder",
    description: "更新订单",
    sideEffects: true,
    inputSchema: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        limit: { type: "integer", minimum: 1, format: "int32", description: "返回条数" },
        note: { type: "string", maxLength: 50 },
        priority: { type: "boolean" },
      },
      required: ["orderId", "limit", "note"],
      additionalProperties: false,
    },
    outputSchema,
    http: {
      method: "PATCH",
      successStatus: 200,
      url: "https://api.example.com/v1/orders/{orderId}",
      headers: { Authorization: { config: "OPENAPI_ORDERS_257DEE862B486A43_TOKEN", prefix: "Bearer " } },
      query: { limit: { input: "limit" } },
      body: { note: { input: "note" }, priority: { input: "priority" } },
      output: "json",
    },
  }] });
  assert.deepEqual(input, original);
});

test("批量映射所选操作，允许覆盖服务地址和取消继承认证", () => {
  const input = document({}, {
    security,
    components: { securitySchemes },
    paths: {
      "/orders": {
        servers: [{ url: "https://api.example.com/v2" }],
        get: { operationId: "ListOrders", summary: "订单列表", security: [], responses: { 200: objectResponse } },
        post: { operationId: "CreateOrder", responses: { 201: objectResponse } },
        head: { operationId: "HeadOrders", responses: { 204: { description: "成功" } } },
      },
    },
  });
  const { actions } = fromOpenApi(input, ["CreateOrder", "ListOrders"]);
  assert.deepEqual(actions.map(({ id, description, sideEffects, http }) => ({ id, description, sideEffects, http })), [
    {
      id: "listorders", description: "订单列表", sideEffects: false,
      http: { method: "GET", url: "https://api.example.com/v2/orders", output: "json", successStatus: 200 },
    },
    {
      id: "createorder", description: "CreateOrder", sideEffects: true,
      http: {
        method: "POST", url: "https://api.example.com/v2/orders", output: "json", successStatus: 201,
        headers: { Authorization: { config: "OPENAPI_ORDERS_1B2ED0B2012A29F9_TOKEN", prefix: "Bearer " } },
      },
    },
  ]);
  assert.throws(() => fromOpenApi(input, ["listorders"]), /operationId 不存在/);
  assert.throws(() => fromOpenApi(input, ["ListOrders", "ListOrders"]), /互不重复/);
  assert.throws(() => fromOpenApi(input, ["HeadOrders"]), /HTTP 方法/);
  assert.throws(() => fromOpenApi(input), /HTTP 方法/);
  assert.throws(() => fromOpenApi(document({}, {
    paths: { "/orders": { get: { operationId: "ListOrders", responses: { 200: objectResponse } } },
      "/other": { get: { operationId: "listOrders", responses: { 200: objectResponse } } } },
  })), /转换后存在冲突/);
});

test("保留不同 OpenAPI 版本的数值边界，并省略示例和默认值", () => {
  const params = [{ name: "amount", in: "query", schema: { type: "number", minimum: 0, exclusiveMinimum: true } }];
  const { actions: [v30] } = fromOpenApi(document({ parameters: params }));
  assert.deepEqual(v30.inputSchema, {
    type: "object", properties: { amount: { type: "number", exclusiveMinimum: 0 } }, required: [], additionalProperties: false,
  });
  const { actions: [v31] } = fromOpenApi(document({
    responses: { 200: response({
      type: "object",
      additionalProperties: { type: "number", exclusiveMinimum: 0, example: "example-secret", default: 5 },
    }) },
  }, { openapi: "3.1.1" }));
  assert.deepEqual(v31.outputSchema, { type: "object", additionalProperties: { type: "number", exclusiveMinimum: 0 } });
});

test("拒绝外部、损坏和循环引用，错误不回显引用内容", () => {
  for (const $ref of ["https://private.example.com/secret-schema", "#/components/~2secret", "#/components/%faSecret"]) {
    assert.throws(() => fromOpenApi(document({ responses: { 200: { $ref } } })), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /引用/);
      assert.ok(!error.message.includes($ref));
      return true;
    });
  }
  const ref = { $ref: "#/components/schemas/Order" };
  assert.throws(() => fromOpenApi(document({ responses: { 200: response(ref) } }, {
    components: { schemas: { Order: { type: "object", properties: { child: ref } } } },
  })), /循环/);
  assert.throws(() => fromOpenApi(document({ responses: { 200: response(ref) } }, {
    components: { schemas: { Order: ref } },
  })), /循环/);
  assert.throws(() => fromOpenApi(document({ responses: { 200: response({ ...ref, required: ["orderId"] }) } })), /其他字段/);
  assert.throws(() => fromOpenApi(document({ responses: { 200: response(ref) } })), /引用不存在/);
});

test("拒绝含凭据、变量、路径歧义或不明确的服务地址", () => {
  for (const url of ["https://user:private-token@api.example.com", "https://api.example.com?q=private-token",
    "https://api.example.com/%2e.", "https://{region}.example.com/v1", "http://api.example.com", "/v1"]) {
    assert.throws(() => fromOpenApi(document({}, { servers: [{ url }] })), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /private-token/);
      return true;
    });
  }
  assert.throws(() => fromOpenApi(document({ servers: null })), /一个明确/);
  assert.throws(() => fromOpenApi(document({ servers: [server, { url: "https://other.example.com" }] })), /一个明确/);
});

test("拒绝无法序列化或无法绑定到路径模板的参数", () => {
  for (const parameters of [
    [],
    [{ ...pathParameter, required: false }],
    [{ ...pathParameter, name: "otherId" }],
    [pathParameter, pathParameter],
    [pathParameter, { ...queryParameter, style: "deepObject" }],
    [pathParameter, { ...queryParameter, allowReserved: true }],
    [pathParameter, { ...queryParameter, schema: { type: "array", items: { type: "string" } } }],
    [pathParameter, { ...queryParameter, in: "header" }],
    [pathParameter, { ...queryParameter, name: "orderId" }],
    [pathParameter, { ...queryParameter, name: "__proto__" }],
  ]) {
    assert.throws(() => fromOpenApi(document({}, {
      paths: { "/orders/{orderId}": { get: { operationId: "getOrder", parameters, responses: { 200: objectResponse } } } },
    })), /参数|输入字段|占位符/);
  }
  for (const path of ["/orders/semi-{orderId}", "/orders/%2F", "/orders/{orderId}/{orderId}"]) {
    assert.throws(() => fromOpenApi(document({}, {
      paths: { [path]: { get: { operationId: "getOrder", responses: { 200: objectResponse } } } },
    })), /路径/);
  }
});

test("拒绝有歧义的正文及无明确契约的成功响应", () => {
  const body = { type: "object", properties: { note: { type: "string" } } };
  const validBody = { required: true, content: json(body) };
  assert.throws(() => fromOpenApi(document({ requestBody: validBody })), /非 GET/);
  for (const requestBody of [
    { ...validBody, required: false },
    { ...validBody, content: { "multipart/form-data": { schema: body } } },
    { ...validBody, content: json({ ...body, minProperties: 1 }) },
    { ...validBody, content: json({ ...body, additionalProperties: true }) },
    { ...validBody, content: json({ type: "object", properties: { limit: { type: "integer" } } }) },
  ]) {
    assert.throws(() => fromOpenApi(document({}, {
      paths: { "/orders": { post: {
        operationId: "createOrder", requestBody, parameters: [queryParameter], responses: { 201: objectResponse },
      } } },
    })), /正文|content|冲突/);
  }
  for (const responses of [
    { 204: { description: "无正文" } },
    { "2XX": objectResponse },
    { 200: objectResponse, 202: objectResponse },
    { 400: objectResponse },
    { 200: { description: "无正文" } },
    { 200: { content: { ...json({ type: "object" }), "text/plain": {} } } },
    { 200: response({ type: "object", nullable: true }) },
    { 200: response({ type: "object", properties: { note: { type: "string", writeOnly: true } } }) },
  ]) {
    assert.throws(() => fromOpenApi(document({ responses })), /成功响应|response content|nullable|Schema/);
  }
});

test("拒绝非 Bearer 认证和认证组合，为不同服务与方案分配独立凭据键", () => {
  for (const invalid of [[{}, ...security], [{ orders: ["read"] }], [{ orders: [], other: [] }]]) {
    assert.throws(() => fromOpenApi(document({ security: invalid }, { components: { securitySchemes } })), /Bearer/);
  }
  assert.throws(() => fromOpenApi(document({ security }, {
    components: { securitySchemes: { orders: { type: "apiKey", in: "header", name: "API-Key" } } },
  })), /security scheme|Bearer/);
  const other = { operationId: "otherOrders", responses: { 200: objectResponse } };
  for (const override of [{ servers: [{ url: "https://other.example.com" }] }, { security: [{ other: [] }] }]) {
    const { actions } = fromOpenApi(document({}, {
      security,
      components: { securitySchemes: { ...securitySchemes, other: securitySchemes.orders } },
      paths: {
        "/orders": { get: { ...other, operationId: "listOrders" } },
        "/other": { get: { ...other, ...override } },
      },
    }));
    const keys = actions.map(({ http }) => (http as { headers: { Authorization: { config: string } } }).headers.Authorization.config);
    assert.equal(new Set(keys).size, 2);
    assert.ok(keys.every(key => /^OPENAPI_(ORDERS|OTHER)_[A-F0-9]{16}_TOKEN$/.test(key)));
  }
});


test("支持回环 API 的数组响应并保存唯一的成功状态码", () => {
  const outputSchema = { type: "array", items: { type: "string" } };
  const { actions: [action] } = fromOpenApi(document({ responses: { 200: response(outputSchema) } }, {
    servers: [{ url: "http://127.0.0.1:3010" }],
  }));
  assert.deepEqual(action.outputSchema, outputSchema);
  assert.deepEqual(action.http, {
    method: "GET", url: "http://127.0.0.1:3010/orders", output: "json", successStatus: 200,
  });
});
