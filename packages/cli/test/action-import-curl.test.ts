import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fromCurl } from "../src/services/action-import/curl.ts";

const metadata = {
  id: "update-order",
  description: "Update an order",
  inputSchema: {
    type: "object",
    properties: { orderId: { type: "string" }, mode: { type: "string" }, quantity: { type: "integer" } },
    required: ["orderId", "mode", "quantity"],
    additionalProperties: false,
  },
  outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  sideEffects: true,
  output: "json",
};
const origin = "https://api.example.com";

function http(command: string, meta: Record<string, unknown> = metadata): unknown {
  return fromCurl(command, meta).http;
}

function rejects(command: string, expected: RegExp): void {
  assert.throws(() => fromCurl(command, metadata), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, expected);
    assert.doesNotMatch(error.message, /fixture-marker/);
    return true;
  });
}

describe("fromCurl", () => {
  it("preserves action metadata and maps path, query, secret headers, and JSON body", () => {
    const command = [
      `curl --request PATCH --url '${origin}/orders/{orderId}?response_mode={mode}&echo={orderId}'`,
      `  --header 'Authorization: Bearer {API_TOKEN}' -H 'X-API-Key: {API_KEY}'`,
      `  -H 'Content-Type: application/json' --data-raw '{"items":"{quantity}","id":"{orderId}"}'`,
    ].join(" \\\n");
    assert.deepEqual(fromCurl(command, metadata), {
      id: metadata.id,
      description: metadata.description,
      inputSchema: metadata.inputSchema,
      outputSchema: metadata.outputSchema,
      sideEffects: true,
      http: {
        method: "PATCH",
        url: `${origin}/orders/{orderId}`,
        query: { response_mode: { input: "mode" }, echo: { input: "orderId" } },
        headers: { Authorization: { config: "API_TOKEN", prefix: "Bearer " }, "X-API-Key": { config: "API_KEY" } },
        body: { items: { input: "quantity" }, id: { input: "orderId" } },
        output: "json",
      },
    });
  });

  it("defaults to GET without a body and preserves text output", () => {
    const meta = { ...metadata, output: "text", outputSchema: { type: "string" }, sideEffects: false };
    assert.deepEqual(http(`curl ${origin}/orders`, meta), {
      method: "GET", url: `${origin}/orders`, output: "text",
    });
  });

  it("defaults to POST with inline JSON and accepts double quotes, long option equals, and CRLF continuations", () => {
    const data = String.raw`--data="{\"quantity\":\"{quantity}\"}"`;
    const command = `curl --globoff --url=${origin}/orders \\\r\n ${data}`;
    assert.deepEqual(http(command), {
      method: "POST", url: `${origin}/orders`, body: { quantity: { input: "quantity" } }, output: "json",
    });
  });

  it("retains a deliberately empty JSON body", () => {
    assert.deepEqual(http(`curl -d '{}' ${origin}/orders`), {
      method: "POST", url: `${origin}/orders`, body: {}, output: "json",
    });
  });

  it("supports attached short options, encoded query names, and full-segment placeholders inside a static path", () => {
    assert.deepEqual(http(`curl -g -XDELETE '${origin}/orders/archive/{orderId}/details?response%5Fmode=%7Bmode%7D'`), {
      method: "DELETE",
      url: `${origin}/orders/archive/{orderId}/details`,
      query: { response_mode: { input: "mode" } },
      output: "json",
    });
  });

  it("allows cleartext HTTP for a fixed loopback address", () => {
    assert.deepEqual(http("curl 'http://[::1]:8080/orders'"), {
      method: "GET", url: "http://[::1]:8080/orders", output: "json",
    });
  });

  it("rejects missing or invalid output and missing input property declarations", () => {
    for (const output of [undefined, "xml"]) {
      assert.throws(() => fromCurl(`curl ${origin}`, { ...metadata, output }), /output must be json or text/);
    }
    assert.throws(() => fromCurl(`curl ${origin}`, { ...metadata, inputSchema: {} }), /declare input properties/);
  });

  it("rejects unsupported shell syntax and sensitive curl options without echoing values", () => {
    const examples: [string, RegExp][] = [
      [`bash -c 'curl ${origin}'`, /single curl command/],
      [`curl ${origin} | fixture-marker`, /shell syntax/],
      [`curl ${origin}\nfixture-marker`, /shell syntax/],
      [`curl ${origin} # fixture-marker`, /shell syntax/],
      ['curl "https://$(fixture-marker).example.com"', /Shell expansion/],
      ['curl "https://${fixture-marker}.example.com"', /Shell expansion/],
      [`curl ${origin} "fixture-marker`, /Unclosed quote/],
      [`curl ${origin} -u 'user:fixture-marker'`, /Unsupported curl option/],
      [`curl ${origin} --config fixture-marker`, /Unsupported curl option/],
      [`curl ${origin} --proxy fixture-marker`, /Unsupported curl option/],
      [`curl ${origin} --location`, /Unsupported curl option/],
      [`curl ${origin} --max-time 30`, /Unsupported curl option/],
      [`curl ${origin} --form 'attachment=@fixture-marker'`, /Unsupported curl option/],
      [`curl ${origin} --data-binary '@fixture-marker'`, /inline JSON object/],
      [`curl ${origin} -H '@fixture-marker'`, /header syntax/],
      [`curl ${origin} -d @-`, /inline JSON object/],
    ];
    for (const [command, expected] of examples) rejects(command, expected);
  });

  it("rejects ambiguous URLs, unsafe targets and undeclared path references", () => {
    const examples: [string, RegExp][] = [
      [`curl ${origin} --url ${origin}/fixture-marker`, /exactly one curl URL/],
      ["curl --url", /option value/],
      ["curl 'https://user:fixture-marker@api.example.com/orders'", /without credentials/],
      ["curl 'https://{orderId}.example.com/orders'", /fixed HTTP/],
      ["curl 'https://api.example.com:fixture-marker/orders'", /Invalid curl URL/],
      ["curl 'https://api.example.com/orders#fixture-marker'", /without credentials/],
      ["curl 'file:///fixture-marker'", /fixed HTTP/],
      ["curl 'http://api.example.com/orders'", /must use HTTPS/],
      [`curl '${origin}/orders/{fixture-marker}'`, /declared input property/],
      [`curl '${origin}/orders/{orderId,mode}'`, /Invalid curl path placeholder/],
      [`curl '${origin}/orders/{orderId}/%2e%2e'`, /path syntax/],
    ];
    for (const [command, expected] of examples) rejects(command, expected);
  });

  it("rejects duplicate methods and requests that would change body semantics", () => {
    rejects(`curl -X PUT --request PATCH ${origin}`, /Duplicate curl method/);
    rejects(`curl --request fixture-marker ${origin}`, /Unsupported curl method/);
    rejects(`curl -X GET -d '{}' ${origin}`, /GET cannot include/);
    rejects(`curl -d '{}' --data-raw 'fixture-marker' ${origin}`, /Multiple curl request bodies/);
    rejects(`curl -H 'Content-Type: application/json' ${origin}`, /secret config placeholders/);
  });

  it("requires scalar path and query inputs and permits a structured input as a JSON body value", () => {
    const meta = {
      ...metadata,
      inputSchema: {
        ...metadata.inputSchema,
        properties: { ...metadata.inputSchema.properties, payload: { type: "object" } },
        required: ["quantity"],
      },
    };
    assert.throws(() => fromCurl(`curl '${origin}/{orderId}'`, meta), /required input properties/);
    assert.throws(() => fromCurl(`curl '${origin}?payload={payload}'`, meta), /require string, number or boolean/);
    assert.deepEqual(fromCurl(`curl -d '{"data":"{payload}"}' ${origin}`, meta).http, {
      method: "POST", url: origin, body: { data: { input: "payload" } }, output: "json",
    });
  });

  it("rejects literal, ambiguous, and undeclared query and body mappings", () => {
    const invalidQueries: [string, RegExp][] = [
      ["key=fixture-marker", /input placeholders/],
      ["key=prefix{mode}", /input placeholders/],
      ["key={fixture-marker}", /declared input property/],
      ["key={toString}", /declared input property/],
      ["key", /named input mappings/],
      ["key={mode}&%6bey={mode}", /duplicate curl query/],
      ["__proto__={mode}", /parameter name/],
      ["key=%FF", /percent encoding/],
    ];
    for (const [query, expected] of invalidQueries) rejects(`curl '${origin}?${query}'`, expected);

    const invalidBodies: [string, RegExp][] = [
      ['{"key":"fixture-marker"}', /input placeholders/],
      ['{"key":"{fixture-marker}"}', /declared input property/],
      ['{"key":{"nested":"{mode}"}}', /top-level JSON/],
      ['{"key":"{mode}","\\u006bey":"{quantity}"}', /duplicate curl JSON/],
      ['{"key":"{mode}",}', /top-level JSON/],
      ['{"key":"{mode}"} fixture-marker', /Unexpected content/],
      ['{"__proto__":"{mode}"}', /JSON body property name/],
      ['["{mode}"]', /inline JSON object/],
    ];
    for (const [body, expected] of invalidBodies) rejects(`curl -d '${body}' ${origin}`, expected);
  });

  it("rejects literal, injected, routing, and duplicate request headers", () => {
    const examples: [string, RegExp][] = [
      ["Authorization: Bearer fixture-marker", /secret config placeholders/],
      ["Authorization: Bearer fixture-marker {API_TOKEN}", /secret config placeholders/],
      ["Authorization: fixture-marker {API_TOKEN}", /secret config placeholders/],
      ["Authorization: Bearer {invalid_key}", /secret config placeholders/],
      ["X-API-Key: fixture-marker", /secret config placeholders/],
      ["Cookie: session=fixture-marker", /secret config placeholders/],
      ["Authorization: {API_TOKEN}\r\nX-Injected: fixture-marker", /header syntax/],
      ["Host: {API_HOST}", /Restricted or duplicate/],
      ["Content-Length: {BODY_LENGTH}", /Restricted or duplicate/],
    ];
    for (const [header, expected] of examples) rejects(`curl -H '${header}' ${origin}`, expected);
    rejects(`curl -H 'Authorization: {API_TOKEN}' -H 'authorization: {OTHER_TOKEN}' ${origin}`, /Restricted or duplicate/);
  });
});
