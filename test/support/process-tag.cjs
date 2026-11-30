// Preload for spawned test children (NODE_OPTIONS=--require=<this file>).
// Adds an `x-mindgraph-test-process` header naming the process to every
// fetch, so the cloud-rules fake can count requests per process (a hook
// runner versus an MCP server, for example). It changes nothing else, and
// does nothing unless MINDGRAPH_TEST_PROCESS_TAG is set.
const tag = process.env.MINDGRAPH_TEST_PROCESS_TAG;

if (tag && typeof globalThis.fetch === "function") {
  const original = globalThis.fetch;
  globalThis.fetch = function taggedFetch(input, init) {
    const base =
      init && init.headers !== undefined
        ? init.headers
        : typeof Request !== "undefined" && input instanceof Request
          ? input.headers
          : undefined;
    const headers = new Headers(base);
    headers.set("x-mindgraph-test-process", tag);
    return original(input, { ...(init || {}), headers });
  };
}
