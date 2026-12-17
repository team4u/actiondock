import { NETWORK_ERROR, SERVER_ERROR } from "@actiondock/core";
import { DEFAULT_HEALTH_CHECK_TIMEOUT_MS, type ServerRegistryRecord } from "@actiondock/core/server";
import { SERVICE_RESULT_UNKNOWN } from "@actiondock/core/upstream";
import { ExecutionError } from "../errors";

const CONTROL_MUTATION_TIMEOUT_MS = 30_000;

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function requestServerControl(
  record: ServerRegistryRecord,
  operation: "status" | "reload" | "stop" | "restart",
  body?: Record<string, unknown>,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const readOnly = operation === "status";
  const timeout = AbortSignal.timeout(readOnly ? DEFAULT_HEALTH_CHECK_TIMEOUT_MS : CONTROL_MUTATION_TIMEOUT_MS);
  const headers = new Headers({ Accept: "application/json" });
  if (record.token) {
    headers.set("Authorization", `Bearer ${record.token}`);
  }
  if (body) {
    headers.set("Content-Type", "application/json");
  }

  const baseUrl = record.url.replace(/\/+$/, "");
  const description = `${operation} for server '${record.name}'`;
  let response: Response;
  let result: unknown;
  try {
    response = await fetch(`${baseUrl}/_control/${operation}`, {
      method: readOnly ? "GET" : "POST",
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "manual",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    try {
      result = await response.json();
    } catch (err) {
      if (!(err instanceof SyntaxError)) {
        throw err;
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ExecutionError(
      readOnly ? `Failed to read ${description}: ${message}` : `Could not confirm ${description}: ${message}`,
      undefined,
      readOnly ? NETWORK_ERROR : SERVICE_RESULT_UNKNOWN,
      readOnly ? undefined : `Check 'ad serve status ${record.name}' before issuing another control request.`
    );
  }

  if (!response.ok || (isObject(result) && result.ok === false)) {
    const error = isObject(result) && isObject(result.error) ? result.error : undefined;
    const message = typeof error?.message === "string" ? error.message : `HTTP ${response.status}`;
    const code = typeof error?.code === "string" ? error.code : SERVER_ERROR;
    throw new ExecutionError(`Failed to complete ${description}: ${message}`, result, code);
  }
  if (!isObject(result) || result.ok !== true) {
    throw new ExecutionError(`Invalid control response to ${description}`, undefined,
      readOnly ? SERVER_ERROR : SERVICE_RESULT_UNKNOWN);
  }
  return result;
}
