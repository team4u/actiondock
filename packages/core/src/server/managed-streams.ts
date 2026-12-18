import { matchesManagedAccess, type ManagedAccessFilter, type ManagedAccessIdentity } from "../runtime/managed-identity";

/** Tracks open response streams without tying execution cancellation to credential revocation. */
export class ManagedAccessStreams {
  private readonly active = new Set<{ identity: ManagedAccessIdentity; close(): void }>();

  revoke(filter: ManagedAccessFilter): void {
    for (const entry of this.active) {
      if (matchesManagedAccess(entry.identity, filter)) entry.close();
    }
  }

  track(response: Response, identity: ManagedAccessIdentity, isCurrent: () => boolean, signal: AbortSignal): Response {
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;

    const current = () => {
      try { return isCurrent(); } catch { return false; }
    };
    const reader = response.body.getReader();
    let closed = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const finish = () => {
      closed = true;
      clearInterval(timer);
      signal.removeEventListener("abort", entry.close);
      this.active.delete(entry);
    };
    const entry = {
      identity,
      close: () => {
        if (closed) return;
        finish();
        controller.close();
        void reader.cancel().catch(() => {});
      },
    };
    const body = new ReadableStream<Uint8Array>({
      start: (streamController) => {
        controller = streamController;
        if (signal.aborted || !current()) {
          entry.close();
          return;
        }
        this.active.add(entry);
        signal.addEventListener("abort", entry.close, { once: true });
        timer = setInterval(() => { if (!current()) entry.close(); }, 1000);
        timer.unref();
      },
      async pull() {
        try {
          const result = await reader.read();
          if (closed) return;
          if (!current()) entry.close();
          else if (result.done) {
            finish();
            controller.close();
          } else {
            controller.enqueue(result.value);
          }
        } catch (err) {
          if (closed) return;
          finish();
          controller.error(err);
        }
      },
      cancel(reason) {
        finish();
        return reader.cancel(reason);
      },
    }, { highWaterMark: 0 });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
}
