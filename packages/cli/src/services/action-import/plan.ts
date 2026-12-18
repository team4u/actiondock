import {
  ACTION_ID_REGEX, actionTypeName, assertCompilableActionSchema, validateActionInputValue,
  type ActionManifestEntry,
} from "@actiondock/core/project";
import { fromCurl } from "./curl";
import { generateHttp } from "./http";
import { fromOpenApi } from "./openapi";
import { generateProcess } from "./process";

type Fields = Record<string, unknown>;
const commonFields = ["id", "description", "inputSchema", "outputSchema", "sideEffects"];

function object(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function checkSchema(value: unknown, name: string): asserts value is Fields {
  if (!object(value) || typeof value.type !== "string") throw new Error(`${name} requires an explicit type`);
  try {
    assertCompilableActionSchema(value);
  } catch {
    throw new Error(`${name} contains invalid or unsupported JSON Schema constraints`);
  }
}

function generate(item: unknown) {
  if (!object(item)) throw new Error("Expected an action object");
  if (Object.hasOwn(item, "curl")) {
    const { curl, ...metadata } = item;
    if (typeof curl !== "string" || Object.keys(metadata).some(k => ![...commonFields, "output"].includes(k))) {
      throw new Error("Expected a cURL template with metadata and output");
    }
    item = fromCurl(curl, metadata);
  }
  if (!object(item) || Object.keys(item).some(k => ![...commonFields, "http", "process"].includes(k))) {
    throw new Error("Unknown action field");
  }
  const { id, description, inputSchema, outputSchema, sideEffects, http, process } = item;
  if (typeof id !== "string" || !ACTION_ID_REGEX.test(id) || !/^[a-z]/.test(id) || id === "constructor") {
    throw new Error("Expected an action id starting with a lowercase letter, using a-z, 0-9, dots, hyphens or underscores");
  }
  if (typeof description !== "string" || !description.trim()) throw new Error("Missing action description");
  if (typeof sideEffects !== "boolean") throw new Error("Set sideEffects explicitly to true or false");
  if ((http === undefined) === (process === undefined)) throw new Error("Specify exactly one of http, process or curl");
  checkSchema(inputSchema, "inputSchema");
  checkSchema(outputSchema, "outputSchema");
  const properties = inputSchema.properties;
  if (inputSchema.type !== "object" || !object(properties) || inputSchema.additionalProperties !== false ||
      !Array.isArray(inputSchema.required) || inputSchema.required.some(key => !Object.hasOwn(properties, key)) ||
      Object.values(properties).some(field => !object(field) || typeof field.type !== "string")) {
    throw new Error("inputSchema requires typed properties, a required array of declared names and additionalProperties: false");
  }
  const spec = http ?? process;
  if (!object(spec)) throw new Error("Expected an HTTP or process mapping object");
  if (spec.output === "text" && outputSchema.type !== "string") throw new Error("Text output requires a string outputSchema");
  const { source, secrets } = (http ? generateHttp : generateProcess)(spec, inputSchema, sideEffects);
  const target = http ? `${spec.method} ${new URL(String(spec.url)).origin}` : String(spec.executable);
  const definition: Omit<ActionManifestEntry, "entry"> = {
    description, inputSchema, outputSchema,
    ...(sideEffects && { annotations: { "actiondock.sideEffects": true } }),
  };
  return { id, target, sideEffects, definition, source, secrets };
}

export function planImport(input: unknown, operations?: string[]) {
  if (!object(input) || !validateActionInputValue(input).valid) throw new Error("Expected a safe JSON object");
  const isOpenApi = Object.hasOwn(input, "openapi");
  if (operations && !isOpenApi) throw new Error("--operation requires an OpenAPI document");
  if (!isOpenApi && Object.keys(input).some(k => k !== "actions")) throw new Error("Unexpected batch field, expected only actions");
  const { actions } = isOpenApi ? fromOpenApi(input, operations) : input;
  if (!Array.isArray(actions) || !actions.length) throw new Error("Expected a non-empty actions array");
  const names = new Set<string>();
  return actions.map((item, index) => {
    try {
      const action = generate(item);
      const name = actionTypeName(action.id);
      if (names.has(name)) throw new Error(`Duplicate action or type name for ${action.id}`);
      names.add(name);
      return action;
    } catch (error) {
      throw new Error(`actions[${index}]: ${(error as Error).message}`);
    }
  });
}
