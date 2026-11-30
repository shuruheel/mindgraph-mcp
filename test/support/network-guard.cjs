// Network guard for the test suite. Loaded in every test worker by
// test/setup-network.ts, and in every spawned child through
// NODE_OPTIONS=--require=<this file> (see test/support/child-env.ts).
//
// It refuses every TCP connection to a host other than 127.0.0.1 or ::1
// (Unix sockets stay allowed), so no test can reach a real server, whatever
// environment it runs in. Node's fetch, http, https and tls all connect
// through net.Socket.prototype.connect, which is the one place patched.
// A refused attempt fails the socket with ECONNREFUSED, is remembered for
// the test worker, and is appended to the JSON-lines file named by
// MINDGRAPH_TEST_NETWORK_LOG, where the worker finds a child's attempts.
// Only the host, port and pid are recorded.
"use strict";

const fs = require("node:fs");
const net = require("node:net");

const KEY = Symbol.for("mindgraph.test.networkGuard");
const ALLOWED = new Set(["127.0.0.1", "::1", "[::1]"]);

function targetOf(args) {
  let first = args[0];
  // net.connect() passes its already normalized [options, callback] pair.
  if (Array.isArray(first)) first = first[0];
  if (first && typeof first === "object") {
    return { host: first.host, port: first.port, path: first.path };
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return { path: first };
  return { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
}

if (!globalThis[KEY]) {
  const state = { attempts: [] };
  globalThis[KEY] = state;
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const target = targetOf(args);
    if (target.path !== undefined && target.path !== null) return connect.apply(this, args);
    // No host means localhost, which is a name, not one of the two addresses.
    const host = target.host === undefined || target.host === null || target.host === "" ? "localhost" : String(target.host);
    if (ALLOWED.has(host)) return connect.apply(this, args);
    const port = target.port === undefined || target.port === null ? null : Number(target.port);
    const attempt = { host, port, pid: process.pid };
    state.attempts.push(attempt);
    const log = process.env.MINDGRAPH_TEST_NETWORK_LOG;
    if (log) {
      try {
        fs.appendFileSync(log, `${JSON.stringify(attempt)}\n`);
      } catch {
        // The worker still sees its own attempts.
      }
    }
    const error = new Error(
      `network guard: tests connect only to 127.0.0.1 or ::1, not ${host}${port === null ? "" : `:${port}`}`,
    );
    error.code = "ECONNREFUSED";
    process.nextTick(() => this.destroy(error));
    return this;
  };
}

module.exports = globalThis[KEY];
