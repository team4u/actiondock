import { ActionDockError, SERVER_ERROR, UNAUTHORIZED, type ActionDockService } from "@actiondock/core";
import {
  createServerRunOrigin,
  matchesManagedPrincipal,
  type ManagedAccessFilter,
  type ServerOptions,
  type SessionLeaseRegistry,
} from "@actiondock/core/server";
import {
  createActionDockMcpServer,
  createDualEraMcpHttpHandler,
  type DualEraMcpHttpHandlerOptions,
} from "@actiondock/mcp";

interface ManagedProtocolOptions extends Pick<DualEraMcpHttpHandlerOptions, "defaultExposure" | "bus" | "onerror"> {
  service: ActionDockService;
  leaseRegistry?: SessionLeaseRegistry;
}

export function createManagedProtocol({ service, leaseRegistry, ...options }: ManagedProtocolOptions) {
  const http = createDualEraMcpHttpHandler({
    ...options,
    serverFactory: async ({ policy, exposure, era, getAccessCheck }) => {
      if (!policy?.identity) throw new ActionDockError(SERVER_ERROR, "Managed MCP requires an authenticated policy");
      return createActionDockMcpServer({
        service,
        packageAllowlist: policy.packageAllowlist,
        actionAllowlist: policy.actionAllowlist,
        exposure,
        protocolEra: era,
        origin: createServerRunOrigin(policy, "mcp"),
        getAccessCheck,
      });
    },
  });

  const mcpHandlerFactory: NonNullable<ServerOptions["mcpHandlerFactory"]> = () => (req, context) => {
    if (!context?.policy?.identity || !context.isAccessCurrent?.()) {
      return Response.json({ ok: false, error: { code: UNAUTHORIZED, message: "Managed MCP access has changed" } }, { status: 401 });
    }
    return http.fetch(req, context);
  };

  return {
    get sessionCount() { return http.sessionPool.size; },
    mcpHandlerFactory,
    notify: http.notify,
    close: http.close,
    async revoke(filter: ManagedAccessFilter): Promise<void> {
      const [, leases] = await Promise.all([
        http.revoke(filter),
        leaseRegistry?.revoke({ matchesPrincipal: (principal) => matchesManagedPrincipal(principal, filter) }, "revoked"),
      ]);
      if (leases?.some((lease) => !lease.released)) {
        throw new ActionDockError(SERVER_ERROR, "Failed to release one or more revoked managed access leases");
      }
    },
  };
}
