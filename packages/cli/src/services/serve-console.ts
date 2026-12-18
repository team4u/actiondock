import { openManagedAccess, type ManagedAccessChange } from "@actiondock/core";
import { extractBearerToken, isLoopbackHost, LOCAL_SHARED_SERVER_NAME, type EffectiveServerPolicy, type ServerOptions } from "@actiondock/core/server";
import { ArgumentError } from "../errors";

export function resolveConsoleDeployment(options: {
  managed?: string;
  shared?: boolean;
  console?: boolean;
  consoleRemote?: boolean;
  publicUrl?: string;
  mcpOnly?: boolean;
}, tls: boolean) {
  if (options.managed && (options.shared || options.managed === LOCAL_SHARED_SERVER_NAME)) {
    throw new ArgumentError("A managed service requires a dedicated name and cannot use --shared");
  }
  if (options.shared && options.consoleRemote) throw new ArgumentError("A shared service console only accepts loopback connections");
  const enabled = options.console !== false && !options.mcpOnly;
  let publicUrl: URL | undefined;
  if (options.publicUrl !== undefined) {
    publicUrl = URL.parse(options.publicUrl) ?? undefined;
    if (!publicUrl || !["https:", "http:"].includes(publicUrl.protocol) ||
        publicUrl.username || publicUrl.password || publicUrl.search || publicUrl.hash) {
      throw new ArgumentError("--public-url requires an HTTP or HTTPS service base URL without credentials, query, or fragment");
    }
  }
  if (options.managed && publicUrl?.protocol === "http:" && !isLoopbackHost(publicUrl.hostname)) {
    throw new ArgumentError("A managed service requires HTTPS for its non-loopback --public-url");
  }
  const remoteToken = options.consoleRemote ? process.env.ACTIONDOCK_CONSOLE_TOKEN?.trim() : undefined;
  if (options.consoleRemote && (!enabled || !tls || publicUrl?.protocol !== "https:" ||
      publicUrl.pathname !== "/" || !remoteToken || remoteToken.length < 32 || remoteToken.length > 1024)) {
    throw new ArgumentError("--console-remote requires an enabled console, native HTTPS, an HTTPS origin in --public-url and an independent ACTIONDOCK_CONSOLE_TOKEN (32 to 1024 characters)");
  }
  return { enabled, publicUrl, remoteToken, remote: options.consoleRemote === true };
}

export function assertManagedServeOptions(options: {
  managed?: string;
  token?: string;
  views?: string;
  viewsFile?: string;
  package?: string[];
  action?: string[];
  management?: boolean;
  allowQueryToken?: boolean;
  allowInsecureNoAuth?: boolean;
}, projectViews?: ServerOptions["views"]): void {
  if (!options.managed) return;
  if (options.token || process.env.ACTIONDOCK_TOKEN?.trim() || options.views || options.viewsFile ||
      options.package?.length || options.action?.length || options.management || options.allowQueryToken ||
      options.allowInsecureNoAuth || (projectViews && Object.keys(projectViews).length)) {
    throw new ArgumentError("--managed takes its access policies from the management database. Remove static access options and server.views; use -d to select packages.");
  }
}

export function createManagedAccessResolver(
  store: Awaited<ReturnType<typeof openManagedAccess>>,
  revoke: (change: ManagedAccessChange) => void,
) {
  type Identity = NonNullable<EffectiveServerPolicy["identity"]>;
  const expirations = new Map<string, { identity: Identity; timer: ReturnType<typeof setTimeout> }>();

  function trackExpiry(identity: Identity, expiresAt: string | null): void {
    if (!expiresAt || expirations.has(identity.tokenId)) return;
    const deadline = Date.parse(expiresAt);
    const schedule = () => {
      const timer = setTimeout(() => {
        if (Date.now() < deadline) {
          schedule();
          return;
        }
        expirations.delete(identity.tokenId);
        revoke({ serviceId: identity.serviceId, tokenId: identity.tokenId, credentialVersion: identity.credentialVersion });
      }, Math.max(0, Math.min(deadline - Date.now(), 2_147_483_647)));
      timer.unref();
      expirations.set(identity.tokenId, { identity, timer });
    };
    schedule();
  }

  const access: NonNullable<ServerOptions["managedAccess"]> = {
    resolve(req, viewName) {
      const bearer = extractBearerToken(req);
      const authenticated = bearer ? store.authenticate(bearer, viewName) : null;
      if (!authenticated) return null;
      const { tokenId, tokenName, credentialVersion, view, expiresAt } = authenticated;
      const { name, id, revision, packageAllowlist, actionAllowlist, enableManagement, enableMcp } = view;
      const identity = { serviceId: store.serviceId, viewId: id, viewRevision: revision, tokenId, credentialVersion };
      trackExpiry(identity, expiresAt);
      return { policy: { viewName: name, packageAllowlist, actionAllowlist, enableManagement, identity, tokenName }, enableMcp };
    },
  };
  return {
    access,
    forget(change: ManagedAccessChange): void {
      for (const [id, { identity, timer }] of expirations) {
        if ((change.tokenId === id && change.credentialVersion === identity.credentialVersion) ||
            (change.viewId === identity.viewId && change.viewRevision === identity.viewRevision)) {
          clearTimeout(timer);
          expirations.delete(id);
        }
      }
    },
    close(): void {
      for (const { timer } of expirations.values()) clearTimeout(timer);
      expirations.clear();
    },
  };
}
