import { ActionDockError, EXECUTION_CONCURRENCY_LIMIT, EXECUTION_FAILED, SERVICE_CLOSED } from "../errors";
import type { ExecutionTicket } from "../execution/types";

export class HostRootRuns {
  private starting = 0;
  private readonly running = new Set<string>();
  private drain?: { promise: Promise<void>; resolve: () => void };

  private readonly limit?: number;
  private readonly onChange?: (active: number) => void;

  constructor(limit?: number, onChange?: (active: number) => void) {
    this.limit = limit;
    this.onChange = onChange;
  }

  get size(): number {
    return this.starting + this.running.size;
  }

  assertAccepting(): void {
    if (this.drain) {
      throw new ActionDockError(SERVICE_CLOSED, "ActionDockHost is draining: new root runs rejected");
    }
  }

  beginDrain(): Promise<void> {
    if (!this.drain) {
      this.drain = Promise.withResolvers<void>();
      if (this.size === 0) this.drain.resolve();
    }
    return this.drain.promise;
  }

  async start(dispatch: () => Promise<ExecutionTicket>): Promise<ExecutionTicket> {
    this.assertAccepting();
    const active = this.size;
    if (this.limit !== undefined && active >= this.limit) {
      throw new ActionDockError(EXECUTION_CONCURRENCY_LIMIT, `Host concurrency limit reached: ${active}/${this.limit} active runs`, {
        scope: "host",
        limit: this.limit,
        active,
      });
    }

    this.starting++;
    let transferred = false;
    try {
      this.notify();
      const ticket = await dispatch();
      if (!ticket.result) {
        if (ticket.status === "running") {
          throw new ActionDockError(EXECUTION_FAILED, `Execution ticket for run '${ticket.runId}' has no result Promise`);
        }
        return ticket;
      }

      const { runId } = ticket;
      if (!this.running.has(runId)) {
        this.running.add(runId);
        transferred = true;
        const settle = () => {
          this.running.delete(runId);
          this.notify();
        };
        void ticket.result.then(settle, settle);
      }
      return ticket;
    } finally {
      this.starting--;
      // A new ticket takes over its preparation slot. A replay releases the extra reservation.
      if (!transferred) this.notify();
    }
  }

  private notify(): void {
    if (this.size === 0) this.drain?.resolve();
    try {
      this.onChange?.(this.size);
    } catch (error) {
      // Observer failures must not change the outcome of an admitted execution.
      console.warn("[Host] onActiveRunsChange callback failed", error);
    }
  }
}
