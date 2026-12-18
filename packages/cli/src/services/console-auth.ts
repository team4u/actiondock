import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ManagedAuditActor } from "@actiondock/core";
import { getActionDockHome } from "@actiondock/core/registry";

const TICKET_DURATION_MS = 60_000;
const SESSION_DURATION_MS = 60 * 60_000;
const MAX_SESSIONS = 128;
const MAX_SESSION_MUTATIONS = 4096;
const randomSecret = (): string => randomBytes(32).toString("base64url");
const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

function credentialPath(instanceId: string, customHome?: string): string {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(instanceId)) {
    throw new Error("Invalid console instance ID");
  }
  return join(getActionDockHome(customHome), ".actiondock", "servers", "console", `${instanceId}.key`);
}

export async function readConsoleCredential(instanceId: string, origin: string, customHome?: string): Promise<string> {
  const { token, address } = JSON.parse(await readFile(credentialPath(instanceId, customHome), "utf8"));
  if (address !== origin || typeof token !== "string" || !/^[\w-]{43}$/.test(token)) {
    throw new Error("Console credential belongs to a different service address");
  }
  return token;
}

interface ConsoleSession {
  actor: ManagedAuditActor;
  csrf: string;
  expiresAt: number;
  mutations: Set<string>;
}

export function reserveConsoleMutation(session: ConsoleSession, id: string): "accepted" | "duplicate" | "exhausted" {
  if (session.mutations.has(id)) return "duplicate";
  if (session.mutations.size >= MAX_SESSION_MUTATIONS) return "exhausted";
  session.mutations.add(id);
  return "accepted";
}

export function createConsoleAuth(instanceId: string, customHome?: string, remoteToken?: string) {
  const keyPath = credentialPath(instanceId, customHome);
  const key = randomSecret();
  let published = false;

  const localDigest = digest(key);
  const remoteDigest = remoteToken ? digest(remoteToken) : undefined;
  const sessions = new Map<string, ConsoleSession>();
  const tickets = new Map<string, number>();
  const cookieName = `ad_console_${instanceId.replaceAll("-", "")}`;
  let closed = false;

  function cookie(req: Request): string | undefined {
    const header = req.headers.get("cookie");
    return header?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`))
      ?.slice(cookieName.length + 1);
  }

  function cookieHeader(value: string, maxAge: number, secure: boolean): string {
    return `${cookieName}=${value}; Max-Age=${maxAge}; Path=/console/; SameSite=Strict; HttpOnly${secure ? "; Secure" : ""}`;
  }

  return {
    async publish(address: string): Promise<void> {
      await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") await chmod(dirname(keyPath), 0o700);
      await writeFile(keyPath, JSON.stringify({ address: new URL(address).origin, token: key }), { mode: 0o600, flag: "wx" });
      published = true;
    },
    issueTicket(token: string): string | undefined {
      if (closed || !timingSafeEqual(digest(token), localDigest)) return undefined;
      for (const [id, expiresAt] of tickets) {
        if (expiresAt <= Date.now()) tickets.delete(id);
      }
      if (tickets.size >= MAX_SESSIONS) return undefined;
      const ticket = randomSecret();
      tickets.set(digest(ticket).toString("hex"), Date.now() + TICKET_DURATION_MS);
      return ticket;
    },
    login(token: string, local: boolean, secure: boolean): { session: ConsoleSession; cookie: string } | undefined {
      if (closed) return undefined;
      const presented = digest(token);
      const fingerprint = presented.toString("hex");
      const ticket = local ? tickets.get(fingerprint) : undefined;
      if (ticket !== undefined) tickets.delete(fingerprint);
      const kind = ticket !== undefined && ticket > Date.now() ? "local-admin" :
        secure && remoteDigest !== undefined && timingSafeEqual(presented, remoteDigest) ? "remote-admin" : undefined;
      if (!kind) return undefined;
      for (const [id, session] of sessions) {
        if (session.expiresAt <= Date.now()) sessions.delete(id);
      }
      if (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      const id = randomSecret();
      const session: ConsoleSession = {
        actor: { kind, sessionId: randomUUID() },
        csrf: randomSecret(), expiresAt: Date.now() + SESSION_DURATION_MS, mutations: new Set<string>(),
      };
      sessions.set(id, session);
      return { session, cookie: cookieHeader(id, SESSION_DURATION_MS / 1000, secure) };
    },
    session(req: Request): ConsoleSession | undefined {
      const id = cookie(req);
      if (closed || !id) return undefined;
      const session = sessions.get(id);
      if (session && session.expiresAt > Date.now()) return session;
      sessions.delete(id);
      return undefined;
    },
    logout(req: Request, secure: boolean): string {
      const id = cookie(req);
      if (id) sessions.delete(id);
      return cookieHeader("", 0, secure);
    },
    async close(): Promise<void> {
      closed = true;
      sessions.clear();
      tickets.clear();
      if (!published) return;
      await unlink(keyPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
  };
}

export type ConsoleAuth = ReturnType<typeof createConsoleAuth>;
