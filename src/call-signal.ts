/**
 * A tool call's cancellation reaches its MindGraph requests.
 *
 * The SDK's methods take no AbortSignal, so the call's signal (the MCP
 * request's, carried in ToolRuntime) is held for the call's duration and a
 * fetch wrapper attaches it to every request the call makes. When the caller
 * cancels, the requests in flight are aborted instead of running on.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const CALL_SIGNAL = new AsyncLocalStorage<AbortSignal>();
const INSTALLED = Symbol.for("mindgraph-mcp.call-signal-fetch");

/** Run `work` with `signal` attached to every request it makes. */
export function withCallSignal<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  return signal ? CALL_SIGNAL.run(signal, work) : work();
}

/** Wrap a fetch so a request made inside `withCallSignal` aborts with the call. */
export function withCallSignalFetch(fetchFn: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const call = CALL_SIGNAL.getStore();
    if (!call) return fetchFn(input, init);
    const own = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return fetchFn(input, { ...init, signal: own ? AbortSignal.any([own, call]) : call });
  }) as typeof fetch;
}

/** Apply it to every request this process makes. Install it after any
 * wrapper whose own requests must not be cancelled with a call (the desktop
 * sign-in's token refresh uses the fetch captured before its wrapper). Safe
 * to call twice. */
export function installCallSignalFetch(): void {
  const current = globalThis.fetch as typeof fetch & { [INSTALLED]?: true };
  if (current[INSTALLED]) return;
  const wrapped = withCallSignalFetch(current.bind(globalThis)) as typeof fetch & { [INSTALLED]?: true };
  wrapped[INSTALLED] = true;
  globalThis.fetch = wrapped;
}
