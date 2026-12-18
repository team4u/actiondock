import { CAPABILITY_UNAVAILABLE, NOT_FOUND } from "@actiondock/core";
import { isLoopbackHost, readServerRecord } from "@actiondock/core/server";
import type { Command } from "commander";
import { ArgumentError, ExecutionError } from "../errors";
import { writeStderr, writeStdout } from "../renderer";
import { launchSystemBrowser } from "../services/browser-secret-input";
import { readConsoleCredential } from "../services/console-auth";
import { isObject } from "../services/server-control";
import { resolveSharedServer } from "../services/shared-server";
import type { CliContext } from "../types";

async function requestConsole(url: URL, options: RequestInit, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(5_000);
  const response = await fetch(url, { ...options, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) {
    throw new ExecutionError(`Console request failed with HTTP ${response.status}`, undefined, CAPABILITY_UNAVAILABLE,
      "Check whether this service exposes the console and restart it with the current CLI if necessary.");
  }
  const result: unknown = await response.json();
  if (!isObject(result) || result.ok !== true || !isObject(result.data)) {
    throw new ExecutionError("Invalid ActionDock console response", undefined, CAPABILITY_UNAVAILABLE);
  }
  return result.data;
}

export function registerConsoleCommand(program: Command, context?: CliContext): void {
  program.command("console [name]")
    .description("Open an ActionDock management console (defaults to the local shared service)")
    .option("--server <url>", "Open the console for an explicit ActionDock service")
    .action(async (name: string | undefined, options: { server?: string }) => {
      if (name && options.server) throw new ArgumentError("Choose either a registered service name or --server");
      const signal = context?.control?.signal;
      let address = options.server;
      let instanceId: string | undefined;
      if (!address) {
        const record = name
          ? await readServerRecord(name, { customHome: context?.customHome })
          : (await resolveSharedServer({ mode: "ensure", customHome: context?.customHome, signal,
            allowAlign: Boolean(context?.processArgs), onNotice: (msg) => writeStderr(msg, context) })).record;
        if (!record) throw new ExecutionError(`ActionDock service '${name}' is not registered`, undefined, NOT_FOUND);
        address = record.url;
        instanceId = record.instanceId;
      }
      const base = URL.parse(address);
      if (!base || !["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
        throw new ArgumentError("Expected an HTTP or HTTPS ActionDock service URL without credentials, query, or fragment");
      }
      const local = isLoopbackHost(base.hostname);
      if (!local && base.protocol !== "https:") throw new ArgumentError("Remote management consoles require HTTPS");
      const page = new URL(base.origin);
      page.pathname = `${base.pathname.replace(/\/$/, "")}/console/`;
      if (local) {
        if (!instanceId) {
          const info = await requestConsole(new URL("api/session", page), {}, signal);
          if (typeof info.instanceId !== "string") throw new ExecutionError("The service did not report a local console instance ID");
          instanceId = info.instanceId;
        }
        const credential = await readConsoleCredential(instanceId, base.origin, context?.customHome).catch(() => {
          throw new ExecutionError("Local console credential is unavailable for this service address", undefined, CAPABILITY_UNAVAILABLE,
            "Use the address printed by ad serve on the machine and user account that started it.");
        });
        const result = await requestConsole(new URL("api/ticket", page), {
          method: "POST", headers: { Authorization: `Bearer ${credential}` },
        }, signal);
        if (typeof result.ticket !== "string" || !/^[\w-]{43}$/.test(result.ticket)) {
          throw new ExecutionError("The service returned an invalid console ticket");
        }
        page.hash = new URLSearchParams({ ticket: result.ticket }).toString();
      }
      if (await launchSystemBrowser(page.href)) {
        writeStdout(`Opened ActionDock console at ${page.origin}${page.pathname}`, context);
      } else {
        writeStderr("Could not open a browser automatically. Open this address directly:", context);
        writeStdout(page.href, context);
      }
    });
}
