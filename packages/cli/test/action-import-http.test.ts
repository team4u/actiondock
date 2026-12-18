import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ActionDefinition } from "@actiondock/sdk";
import { createTestRuntime } from "@actiondock/testing";
import ts from "typescript";
import { generateHttp } from "../src/services/action-import/http.ts";

const baseSpec = { url: "https://api.example.com/orders", method: "GET", output: "json" };
const inputSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    query: { type: "string" },
    flag: { type: "boolean" },
    count: { type: "integer" },
    payload: { type: "object" },
    optional: { type: "string" },
  },
  required: ["id"],
  additionalProperties: false,
};

async function listen(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function loadAction(t: TestContext, source: string, checkTypes = false): Promise<ActionDefinition<Record<string, unknown>, unknown>> {
  const dir = await mkdtemp(join(import.meta.dirname, ".action-import-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "generated.ts");
  await writeFile(file, source);
  if (checkTypes) {
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.ESNext,
      lib: ["lib.esnext.d.ts"],
      types: ["node"],
    });
    const diagnostics = ts.getPreEmitDiagnostics(program).map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    assert.deepEqual(diagnostics, []);
  }
  const module: { default: ActionDefinition<Record<string, unknown>, unknown> } = await import(pathToFileURL(file).href);
  return module.default;
}

test("拒绝不安全目标、未声明映射和非法请求选项，错误省略原始输入", () => {
  const invalidCases: [Record<string, unknown>, RegExp][] = [
    [{ url: "http://outside.invalid/orders" }, /loopback/],
    [{ url: "http://127.evil.invalid/orders" }, /loopback/],
    [{ url: "https://{id}.example.com/orders" }, /credentials/],
    [{ url: "https://secret-marker@api.example.com/orders" }, /credentials/],
    [{ url: "https://@api.example.com/orders" }, /credentials/],
    [{ url: "https://api.example.com/orders?token=secret-marker" }, /query/],
    [{ url: "https://api.example.com/orders#" }, /fragment/],
    [{ url: "https://api.example.com:0/orders" }, /URL/],
    [{ url: "https://api.example.com\\@outside.invalid/orders" }, /credentials/],
    [{ url: "https://api.example.com/orders/{id}/%2e%2e" }, /invalid path/],
    [{ url: "https://api.example.com/orders/{id" }, /invalid path placeholder/],
    [{ url: "https://api.example.com/orders/{unknown}" }, /declared input/],
    [{ url: "https://api.example.com/orders/{optional}" }, /required input/],
    [{ callback: "secret-marker" }, /unknown field/],
    [{ method: "HEAD" }, /method is unsupported/],
    [{ method: "DELETE" }, /sideEffects/],
    [{ body: {} }, /unsupported for GET/],
    [{ output: undefined }, /output must be/],
    [{ timeoutMs: 2 ** 31 }, /timeoutMs/],
    [{ maxOutputBytes: 0.5 }, /maxOutputBytes/],
    [{ query: { filter: { input: "payload" } } }, /string, number or boolean/],
    [{ query: { q: { input: "toString" } } }, /declared input/],
    [{ query: { q: { input: "id", literal: "secret-marker" } } }, /unknown field/],
    [{ headers: { Authorization: "secret-marker" } }, /mapping must be an object/],
    [{ headers: { Authorization: { config: "*" } } }, /configuration key/],
    [{ headers: { Authorization: { config: "TOKEN", prefix: "Bearer\r\nsecret-marker" } } }, /authentication scheme/],
    [{ headers: { Authorization: { config: "TOKEN", prefix: "Bearer secret-marker " } } }, /authentication scheme/],
    [{ successStatus: 400 }, /2xx status/],
    [{ headers: { Host: { config: "TARGET" } } }, /reserved header name/],
    [{ headers: { "Content-Length": { config: "LENGTH" } } }, /reserved header name/],
    [{ headers: { authorization: { config: "A" }, Authorization: { config: "B" } } }, /duplicate header name/],
  ];
  for (const [override, message] of invalidCases) {
    assert.throws(() => generateHttp({ ...baseSpec, ...override }, inputSchema, false), (error: unknown) =>
      error instanceof Error && message.test(error.message) && !error.message.includes("secret-marker"));
  }
  assert.throws(() => generateHttp({ ...baseSpec, method: "POST", body: { value: { input: "unknown" } } }, inputSchema, true), /declared input/);
  assert.doesNotThrow(() => generateHttp({ ...baseSpec, url: "http://[::1]:8080/" }, inputSchema, false));
});

test("生成的原生 Action 通过严格类型检查并在回环服务上发送编码后的输入和配置请求头", async (t) => {
  const requests: { method?: string; url?: string; authorization?: string; contentType?: string; body: string }[] = [];
  const origin = await listen(t, (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        body,
      });
      res.end('{"accepted":true}');
    });
  });
  const key = 'a"\n${text}';
  const { source, secrets } = generateHttp({
    url: `${origin}/orders/{id}.json`,
    method: "POST",
    output: "json",
    query: { "q&x": { input: "query" }, active: { input: "flag" }, absent: { input: "optional" } },
    headers: { Authorization: { config: "API_TOKEN", prefix: "Bearer " }, "X-Token": { config: "API_TOKEN" } },
    body: { [key]: { input: "payload" }, count: { input: "count" }, absent: { input: "optional" } },
  }, inputSchema, true);
  assert.deepEqual(secrets, ["API_TOKEN"]);
  const action = await loadAction(t, source, true);
  const token = "test-token-2489";
  const runtime = createTestRuntime({ config: { API_TOKEN: token } });
  assert.equal(source.includes(token), false);
  assert.deepEqual(await runtime.run(action, {
    id: "a/b?#你好",
    query: "x y&=+",
    flag: false,
    count: 0,
    payload: { enabled: true },
  }), { accepted: true });
  assert.deepEqual(requests, [{
    method: "POST",
    url: "/orders/a%2Fb%3F%23%E4%BD%A0%E5%A5%BD.json?q%26x=x+y%26%3D%2B&active=false",
    authorization: `Bearer ${token}`,
    contentType: "application/json",
    body: JSON.stringify({ [key]: { enabled: true }, count: 0 }),
  }]);

  const invalidConfig = createTestRuntime({ config: { API_TOKEN: "bad\r\nsecret-marker" } });
  await assert.rejects(invalidConfig.run(action, { id: "valid" }), (error: Error) =>
    /invalid characters/.test(error.message) && !error.message.includes("secret-marker"));
  await assert.rejects(createTestRuntime().run(action, { id: "valid" }), /non-empty string/);
  assert.equal(requests.length, 1);
});

test("路径输入不能改变目标或形成可归一化的路径段", async (t) => {
  const received: (string | undefined)[] = [];
  const origin = await listen(t, (req, res) => {
    received.push(req.url);
    res.end("plain text\n");
  });
  const localhost = origin.replace("127.0.0.1", "localhost");
  const { source } = generateHttp({ ...baseSpec, url: `${localhost}/orders/{id}/details`, output: "text" }, inputSchema, false);
  const action = await loadAction(t, source);
  const runtime = createTestRuntime();
  await assert.rejects(runtime.run(action, { id: ".." }), /dot segments/);
  await assert.rejects(runtime.run(action, { id: "" }), /non-empty/);
  await assert.rejects(runtime.run(action, {}), /must be strings/);
  assert.equal(await runtime.run(action, { id: "//x.test/%2e%2e" }), "plain text\n");
  assert.deepEqual(received, ["/orders/%2F%2Fx.test%2F%252e%252e/details"]);
});

test("拒绝跳转和 421 响应，避免重复发送有副作用的请求", async (t) => {
  const received: (string | undefined)[] = [];
  const origin = await listen(t, (req, res) => {
    received.push(req.url);
    if (req.url === "/redirect") res.writeHead(307, { Location: "/other" });
    else res.writeHead(421);
    res.end("secret-marker");
  });
  for (const [path, status] of [["redirect", 307], ["misdirected", 421]]) {
    const { source } = generateHttp({ ...baseSpec, url: `${origin}/${path}`, method: "PUT" }, inputSchema, true);
    const action = await loadAction(t, source);
    await assert.rejects(createTestRuntime().run(action), (error: Error) =>
      error.message.includes(`status ${status}`) && !error.message.includes("secret-marker"));
  }
  assert.deepEqual(received, ["/redirect", "/misdirected"]);
});

test("按流式响应的实际字节限制输出并隐藏无效 JSON 正文", async (t) => {
  const origin = await listen(t, (req, res) => {
    if (req.url === "/invalid") {
      res.end('secret-marker{"id":');
      return;
    }
    const text = Buffer.from("你好");
    res.write(text.subarray(0, 2));
    res.end(text.subarray(2));
  });
  const runtime = createTestRuntime();
  const textSpec = { ...baseSpec, url: `${origin}/text`, output: "text" };
  const ok = generateHttp({ ...textSpec, maxOutputBytes: 6 }, inputSchema, false);
  assert.equal(await runtime.run(await loadAction(t, ok.source)), "你好");
  const tooLong = generateHttp({ ...textSpec, maxOutputBytes: 5 }, inputSchema, false);
  await assert.rejects(runtime.run(await loadAction(t, tooLong.source)), /maxOutputBytes/);
  const invalid = generateHttp({ ...baseSpec, url: `${origin}/invalid` }, inputSchema, false);
  await assert.rejects(runtime.run(await loadAction(t, invalid.source)), (error: Error) =>
    /invalid JSON/.test(error.message) && !error.message.includes("secret-marker"));
});

test("有副作用的请求在断链或响应体超时后返回结果未知，且只发送一次", async (t) => {
  const received: (string | undefined)[] = [];
  const origin = await listen(t, (req, res) => {
    received.push(req.url);
    if (req.url === "/disconnect") req.socket.destroy();
    else {
      res.writeHead(200);
      res.write('{"unfinished":');
    }
  });
  const runtime = createTestRuntime();
  for (const path of ["disconnect", "timeout"]) {
    const { source } = generateHttp({
      ...baseSpec, url: `${origin}/${path}`, method: "PATCH", timeoutMs: 250,
    }, inputSchema, true);
    const action = await loadAction(t, source);
    await assert.rejects(runtime.run(action), { name: "ActionRuntimeError", code: "SERVICE_RESULT_UNKNOWN" });
  }
  assert.deepEqual(received, ["/disconnect", "/timeout"]);
});

test("TLS 握手失败时报告连接失败", async (t) => {
  let received = 0;
  const origin = await listen(t, (_req, res) => {
    received++;
    res.end();
  });
  const { source } = generateHttp({
    ...baseSpec, url: origin.replace("http:", "https:"), method: "POST",
  }, inputSchema, true);
  const action = await loadAction(t, source);
  await assert.rejects(createTestRuntime().run(action), { code: "ACTION_FAILED", message: "HTTP connection failed" });
  assert.equal(received, 0);
});

test("调用方取消后关闭正在等待响应的回环连接", async (t) => {
  const controller = new AbortController();
  const closed = Promise.withResolvers<void>();
  const origin = await listen(t, (_req, res) => {
    res.once("close", () => closed.resolve());
    controller.abort();
  });
  const { source } = generateHttp({ ...baseSpec, url: origin }, inputSchema, false);
  const action = await loadAction(t, source);
  const result = await createTestRuntime().execute(action, {}, { signal: controller.signal });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "ACTION_CANCELLED");
  await closed.promise;
});


test("OpenAPI 声明了唯一成功状态时拒绝其他 2xx 状态", async (t) => {
  const origin = await listen(t, (_req, res) => {
    res.writeHead(202);
    res.end("{}");
  });
  const { source } = generateHttp({ ...baseSpec, url: origin, successStatus: 200 }, inputSchema, false);
  const action = await loadAction(t, source);
  await assert.rejects(createTestRuntime().run(action, {}), /HTTP request returned status 202/);
});
