// End-to-end tests. Each server runs as a real child process and is driven over
// stdio with newline-delimited JSON-RPC, the way an MCP client drives it. No mocks.
//
// Run with --serve, this file becomes the fixture server under test. Keeping the
// fixture here avoids a second .mjs under test/, which `node --test` would also run.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSIONS,
  ToolError,
  collect,
  createServer,
  listResult,
  loadSecret,
  redact,
} from "../gated-mcp.mjs";

const SELF = fileURLToPath(import.meta.url);
const EXAMPLE = fileURLToPath(new URL("../examples/server.mjs", import.meta.url));
const EXAMPLE_NOTES = fileURLToPath(new URL("../examples/notes/", import.meta.url));

if (process.argv.includes("--serve")) {
  serveFixture();
} else {
  await runTests();
}

// ===========================================================================
// Fixture server
// ===========================================================================

function serveFixture() {
  const marker = process.env.FIXTURE_MARKER_FILE;
  const record = process.env.FIXTURE_RECORD_FILE;
  const cancelMarker = process.env.FIXTURE_CANCEL_FILE;
  const secret = loadSecret(process.env.FIXTURE_SECRET_FILE);

  createServer({
    name: "demo",
    version: "1.2.3",
    instructions: "Fixture server for the gated-mcp tests.",
    tools: [
      {
        name: "add",
        description: "Add two numbers.",
        inputSchema: {
          type: "object",
          properties: { a: { type: "number" }, b: { type: "number" } },
          required: ["a", "b"],
        },
        async handler({ a, b }, { log }) {
          // None of these values may reach stderr.
          log.info("calling upstream with api_key=abcd1234efgh5678ijkl and Bearer zzzz1111yyyy2222");
          log.info("session blob Q9xT4mLp2VzR8sKd7YhN3cWb6FgJ1aEo");
          log.info("registered credential:", secret);
          return { sum: a + b };
        },
      },
      {
        name: "leak_in_error",
        description: "Throws an error whose message contains the credential.",
        inputSchema: { type: "object", properties: {} },
        async handler() {
          throw new ToolError(`upstream rejected credential ${secret}`, { code: "AUTH_FAILED" });
        },
      },
      {
        name: "write_marker",
        description: "Writes a marker file.",
        inputSchema: { type: "object", properties: { note: { type: "string" } } },
        gated: true,
        dryRun: ({ note }) => ({ preview_available: true, would: `write the file ${marker}`, contents: note || "marker" }),
        async handler({ note }) {
          writeFileSync(marker, note || "marker", "utf8");
          return { wrote: marker };
        },
      },
      {
        name: "gated_without_preview",
        description: "Gated tool that declares no dryRun.",
        inputSchema: { type: "object", properties: {} },
        gated: true,
        async handler() {
          writeFileSync(marker, "should never happen", "utf8");
          return { wrote: marker };
        },
      },
      {
        name: "annotated_gated",
        description: "Gated tool with author-supplied annotations.",
        inputSchema: { type: "object", properties: {} },
        gated: true,
        annotations: { title: "Annotated", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        async handler() {
          return "ran";
        },
      },
      {
        name: "record",
        description: "Writes a record file when it runs.",
        inputSchema: {
          type: "object",
          properties: { mode: { type: "string", enum: ["fast", "slow"] }, count: { type: "integer" } },
          required: ["mode"],
        },
        async handler(args) {
          writeFileSync(record, JSON.stringify(args), "utf8");
          return "recorded";
        },
      },
      {
        name: "list_nothing",
        description: "A lookup that runs and finds nothing.",
        inputSchema: { type: "object", properties: {} },
        async handler() {
          return listResult([], { what: "records", source: "in-memory table" });
        },
      },
      {
        name: "collect_null",
        description: "A producer that returns null.",
        inputSchema: { type: "object", properties: {} },
        async handler() {
          return collect(async () => null, { what: "records", source: "flaky api" });
        },
      },
      {
        name: "collect_throws",
        description: "A producer that throws.",
        inputSchema: { type: "object", properties: {} },
        async handler() {
          return collect(
            async () => {
              throw new Error("disk unplugged");
            },
            { what: "records", source: "local disk" }
          );
        },
      },
      {
        name: "list_undefined",
        description: "Passes undefined to listResult.",
        inputSchema: { type: "object", properties: {} },
        async handler() {
          return listResult(undefined, { what: "records", source: "broken query" });
        },
      },
      {
        name: "explode",
        description: "Always throws.",
        inputSchema: { type: "object", properties: {} },
        async handler() {
          throw new ToolError("upstream refused the connection (ECONNREFUSED 127.0.0.1:9)", { code: "UPSTREAM_DOWN" });
        },
      },
      {
        name: "hang",
        description: "Never resolves.",
        inputSchema: { type: "object", properties: {} },
        timeoutMs: 300,
        handler: () => new Promise(() => {}),
      },
      {
        name: "noisy",
        description: "Writes to stdout.",
        inputSchema: { type: "object", properties: {} },
        async handler() {
          console.log("console.log must never reach stdout");
          process.stdout.write("neither must a direct write\n");
          return { noise: "sent" };
        },
      },
      {
        name: "slow",
        description: "Resolves after a delay.",
        inputSchema: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
        async handler({ ms }, { signal }) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            signal.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(signal.reason);
            }, { once: true });
          });
          return { slept: ms };
        },
      },
      {
        name: "wait_for_cancel",
        description: "Waits until its AbortSignal fires, then records why.",
        inputSchema: { type: "object", properties: {} },
        timeoutMs: 10_000,
        handler: (_args, { signal }) =>
          new Promise((resolve) => {
            const onAbort = () => {
              writeFileSync(
                cancelMarker,
                JSON.stringify({ aborted: signal.aborted, code: signal.reason?.code, message: signal.reason?.message }),
                "utf8"
              );
              // Returning a value after the abort must still produce no response.
              resolve({ finished: "after abort" });
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }),
      },
    ],
  });
}

// ===========================================================================
// Test client
// ===========================================================================

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "gated-mcp-tests", version: "1.0.0" },
};

class Client {
  constructor(args, env) {
    const childEnv = { ...process.env, ...env };
    delete childEnv.NODE_TEST_CONTEXT; // keep the test runner's channel out of the child
    delete childEnv.MCP_LOG_LEVEL;
    for (const [k, v] of Object.entries(childEnv)) if (v === undefined) delete childEnv[k];
    this.child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
    this.buffer = "";
    this.pending = new Map();
    this.received = []; // every parsed stdout message
    this.stray = []; // stdout lines that were not JSON, or responses nobody asked for
    this.stderr = "";
    this.nextId = 1;
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.onData(chunk));
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    let i;
    while ((i = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, i).trim();
      this.buffer = this.buffer.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        this.stray.push({ line, error: err.message });
        continue;
      }
      this.received.push(msg);
      const resolver = !Array.isArray(msg) && this.pending.get(msg.id);
      if (resolver) {
        this.pending.delete(msg.id);
        resolver(msg);
      } else {
        this.stray.push(msg);
      }
    }
  }

  write(obj) {
    this.child.stdin.write((typeof obj === "string" ? obj : JSON.stringify(obj)) + "\n");
  }

  /** Send a request without waiting. Returns its id. */
  send(method, params) {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    this.write(payload);
    return id;
  }

  request(method, params, timeoutMs = 8000) {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`no response to ${method} (id ${id}) within ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.write(payload);
    });
  }

  call(name, args = {}, extra = {}) {
    return this.request("tools/call", { name, arguments: args, ...extra });
  }

  notify(method, params) {
    const payload = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    this.write(payload);
  }

  async initialize(protocolVersion = "2025-11-25") {
    const res = await this.request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "gated-mcp-tests", version: "1.0.0" },
    });
    this.notify("notifications/initialized");
    return res;
  }

  /** Close stdin and resolve with the exit code once the child and its pipes have closed. */
  close() {
    if (!this.closed) {
      this.closed = new Promise((resolve) => {
        const kill = setTimeout(() => {
          this.child.kill("SIGKILL");
          resolve(null);
        }, 8000);
        this.child.once("close", (code) => {
          clearTimeout(kill);
          resolve(code);
        });
        this.child.stdin.end();
      });
    }
    return this.closed;
  }
}

function payloadOf(response) {
  const text = response?.result?.content?.[0]?.text ?? "";
  const start = text.indexOf("{");
  if (start === -1) return null;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return null;
  }
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 25) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

// ===========================================================================
// Tests
// ===========================================================================

async function runTests() {
  const { describe, it, before, after } = await import("node:test");

  const work = mkdtempSync(join(tmpdir(), "gated-mcp-test-"));
  const SECRET = "s3cr3t-Value-0042-xyz";
  const secretFile = join(work, "credential.txt");
  writeFileSync(secretFile, SECRET + "\n", "utf8");

  const fixtureEnv = (name, extra = {}) => ({
    FIXTURE_MARKER_FILE: join(work, `${name}-marker.txt`),
    FIXTURE_RECORD_FILE: join(work, `${name}-record.json`),
    FIXTURE_CANCEL_FILE: join(work, `${name}-cancel.json`),
    FIXTURE_SECRET_FILE: secretFile,
    DEMO_ALLOW_GATED: undefined,
    ...extra,
  });
  const startFixture = (name, extra) => {
    const env = fixtureEnv(name, extra);
    return { client: new Client([SELF, "--serve"], env), env };
  };

  after(() => rmSync(work, { recursive: true, force: true }));

  describe("protocol versions and negotiation", () => {
    let c;
    before(() => {
      c = startFixture("protocol").client;
    });
    after(() => c.close());

    it("PROTOCOL_VERSIONS lists the newest published revision first", () => {
      assert.deepEqual(PROTOCOL_VERSIONS, ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
      assert.deepEqual([...PROTOCOL_VERSIONS].sort().reverse(), PROTOCOL_VERSIONS);
    });

    it("initialize echoes each supported handshake revision", async () => {
      for (const v of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]) {
        const res = await c.initialize(v);
        assert.equal(res.jsonrpc, "2.0");
        assert.equal(res.error, undefined);
        assert.equal(res.result.protocolVersion, v);
      }
    });

    it("initialize reports serverInfo, the tools capability and instructions", async () => {
      const res = await c.initialize("2025-11-25");
      assert.deepEqual(res.result.serverInfo, { name: "demo", version: "1.2.3" });
      assert.deepEqual(res.result.capabilities, { tools: { listChanged: false } });
      assert.equal(res.result.instructions, "Fixture server for the gated-mcp tests.");
    });

    it("initialize with an unknown revision is answered with the newest handshake revision", async () => {
      assert.equal((await c.initialize("1999-01-01")).result.protocolVersion, "2025-11-25");
      // 2026-07-28 has no initialize; a client that sends one gets the handshake era.
      assert.equal((await c.initialize("2026-07-28")).result.protocolVersion, "2025-11-25");
    });

    it("notifications/initialized gets no response", async () => {
      const before = c.received.length;
      c.notify("notifications/initialized");
      await sleep(150);
      assert.equal(c.received.length, before);
    });

    it("server/discover (2026-07-28) advertises every supported revision and identifies the server", async () => {
      const res = await c.request("server/discover", { _meta: MODERN_META });
      assert.equal(res.error, undefined);
      assert.equal(res.result.resultType, "complete");
      assert.deepEqual(res.result.supportedVersions, PROTOCOL_VERSIONS);
      assert.deepEqual(res.result.capabilities, { tools: { listChanged: false } });
      assert.deepEqual(res.result._meta["io.modelcontextprotocol/serverInfo"], { name: "demo", version: "1.2.3" });
      assert.equal(res.result.instructions, "Fixture server for the gated-mcp tests.");
      assert.ok(Number.isInteger(res.result.ttlMs) && res.result.ttlMs >= 0);
      assert.ok(["public", "private"].includes(res.result.cacheScope));
    });

    it("a stateless request with an unsupported revision gets UnsupportedProtocolVersion (-32022)", async () => {
      const meta = { ...MODERN_META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" };
      const res = await c.request("tools/list", { _meta: meta });
      assert.equal(res.error.code, -32022);
      assert.deepEqual(res.error.data, { supported: PROTOCOL_VERSIONS, requested: "1900-01-01" });
    });

    it("a 2026-07-28 request without clientCapabilities is rejected with -32602", async () => {
      const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };
      const res = await c.request("tools/list", { _meta: meta });
      assert.equal(res.error.code, -32602);
      assert.match(res.error.message, /clientCapabilities/);
    });

    it("server/discover without _meta is rejected with -32602", async () => {
      const res = await c.request("server/discover", {});
      assert.equal(res.error.code, -32602);
      assert.match(res.error.message, /protocolVersion/);
    });

    it("2026-07-28 tools/list and tools/call results carry resultType, serverInfo and cache hints", async () => {
      const list = await c.request("tools/list", { _meta: MODERN_META });
      assert.equal(list.result.resultType, "complete");
      assert.equal(list.result.ttlMs, 0);
      assert.equal(list.result.cacheScope, "private");
      assert.deepEqual(list.result._meta["io.modelcontextprotocol/serverInfo"], { name: "demo", version: "1.2.3" });

      const call = await c.call("add", { a: 2, b: 3 }, { _meta: MODERN_META });
      assert.equal(call.result.resultType, "complete");
      assert.equal(call.result.isError, false);
      assert.equal(payloadOf(call).sum, 5);
      assert.equal(call.result.ttlMs, undefined, "tools/call results are not cacheable");
    });

    it("handshake-era results stay in the handshake shape", async () => {
      const list = await c.request("tools/list");
      assert.equal(list.result.resultType, undefined);
      assert.equal(list.result.ttlMs, undefined);
    });

    it("ping answers in the handshake era and is method-not-found in 2026-07-28", async () => {
      assert.deepEqual((await c.request("ping")).result, {});
      const modern = await c.request("ping", { _meta: MODERN_META });
      assert.equal(modern.error.code, -32601);
    });

    it("an unknown method returns -32601", async () => {
      const res = await c.request("does/not/exist", {});
      assert.equal(res.error.code, -32601);
    });

    it("malformed JSON yields -32700 and the server keeps serving", async () => {
      c.write("{not json at all");
      assert.ok(await waitFor(() => c.stray.some((m) => m?.error?.code === -32700)));
      c.stray = c.stray.filter((m) => m?.error?.code !== -32700);
      assert.deepEqual((await c.request("ping")).result, {});
    });

    it("a JSON-RPC batch from an older client gets a single batch reply", async () => {
      const before = c.received.length;
      c.write([
        { jsonrpc: "2.0", id: "b1", method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: "b2", method: "tools/call", params: { name: "add", arguments: { a: 1, b: 1 } } },
      ]);
      assert.ok(await waitFor(() => c.received.length > before));
      const reply = c.received[c.received.length - 1];
      assert.ok(Array.isArray(reply), "batch reply is an array");
      assert.deepEqual(reply.map((r) => r.id).sort(), ["b1", "b2"]);
      c.stray = c.stray.filter((m) => m !== reply);
    });

    it("nothing but JSON-RPC was written to stdout", () => {
      assert.deepEqual(c.stray, []);
    });
  });

  describe("tools/list", () => {
    let c;
    let tools;
    before(async () => {
      c = startFixture("list").client;
      await c.initialize();
      tools = (await c.request("tools/list")).result.tools;
    });
    after(() => c.close());

    it("returns every declared tool in declaration order", () => {
      assert.deepEqual(tools.map((t) => t.name).slice(0, 3), ["add", "leak_in_error", "write_marker"]);
      assert.ok(tools.every((t) => t.inputSchema?.type === "object"));
    });

    it("marks gated tools and names the env var that enables them", () => {
      const gated = tools.find((t) => t.name === "write_marker");
      assert.match(gated.description, /^Writes a marker file\. \[GATED: disabled by default\./);
      assert.match(gated.description, /DEMO_ALLOW_GATED=1/);
      assert.doesNotMatch(tools.find((t) => t.name === "add").description, /GATED/);
    });

    it("never invents annotations for a gated tool", () => {
      const gated = tools.find((t) => t.name === "write_marker");
      assert.equal("annotations" in gated, false);
    });

    it("passes author-supplied annotations through unchanged", () => {
      const annotated = tools.find((t) => t.name === "annotated_gated");
      assert.deepEqual(annotated.annotations, {
        title: "Annotated",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      });
    });
  });

  describe("gated tools", () => {
    it("are refused with a dry run while the env var is unset, and do not run", async () => {
      const { client: c, env } = startFixture("gate-off");
      try {
        await c.initialize();
        const res = await c.call("write_marker", { note: "hello" });
        const p = payloadOf(res);
        assert.equal(res.result.isError, false);
        assert.match(res.result.content[0].text, /^REFUSED \(gated off\)\. Nothing was executed\./);
        assert.equal(p.status, "refused");
        assert.equal(p.executed, false);
        assert.deepEqual(p.enable_with, { env_var: "DEMO_ALLOW_GATED", set_to: "1", scope: "this server's process environment" });
        assert.deepEqual(p.dry_run, { preview_available: true, would: `write the file ${env.FIXTURE_MARKER_FILE}`, contents: "hello" });
        assert.deepEqual(p.arguments_received, { note: "hello" });
        assert.equal(existsSync(env.FIXTURE_MARKER_FILE), false, "the side effect must not happen");
      } finally {
        await c.close();
      }
    });

    it("without a dryRun still refuse, and say no exact preview is available", async () => {
      const { client: c, env } = startFixture("gate-nopreview");
      try {
        await c.initialize();
        const p = payloadOf(await c.call("gated_without_preview"));
        assert.equal(p.status, "refused");
        assert.equal(p.dry_run.preview_available, false);
        assert.match(p.dry_run.note, /declares no dryRun/);
        assert.equal(existsSync(env.FIXTURE_MARKER_FILE), false);
      } finally {
        await c.close();
      }
    });

    it('stay off when the env var is present but "0"', async () => {
      const { client: c, env } = startFixture("gate-zero", { DEMO_ALLOW_GATED: "0" });
      try {
        await c.initialize();
        assert.equal(payloadOf(await c.call("write_marker", { note: "nope" })).status, "refused");
        assert.equal(existsSync(env.FIXTURE_MARKER_FILE), false);
      } finally {
        await c.close();
      }
    });

    it("run and perform the side effect when DEMO_ALLOW_GATED=1", async () => {
      const { client: c, env } = startFixture("gate-on", { DEMO_ALLOW_GATED: "1" });
      try {
        await c.initialize();
        const res = await c.call("write_marker", { note: "it ran" });
        assert.equal(res.result.isError, false);
        assert.equal(payloadOf(res).wrote, env.FIXTURE_MARKER_FILE);
        assert.equal(readFileSync(env.FIXTURE_MARKER_FILE, "utf8"), "it ran");
        assert.match(c.stderr, /gated tool write_marker enabled via DEMO_ALLOW_GATED/);
      } finally {
        await c.close();
      }
    });
  });

  describe("safety", () => {
    let c;
    let env;
    before(async () => {
      ({ client: c, env } = startFixture("safety"));
      await c.initialize();
    });
    after(() => c.close());

    it("redacts secrets a handler logs: patterns, high-entropy blobs and registered values", async () => {
      const res = await c.call("add", { a: 2, b: 40 });
      assert.equal(payloadOf(res).sum, 42);
      assert.ok(await waitFor(() => c.stderr.includes("registered credential")));
      assert.match(c.stderr, /\[REDACTED\]/);
      for (const leaked of ["abcd1234efgh5678ijkl", "zzzz1111yyyy2222", "Q9xT4mLp2VzR8sKd7YhN3cWb6FgJ1aEo", SECRET]) {
        assert.equal(c.stderr.includes(leaked), false, `stderr leaked ${leaked}`);
      }
    });

    it("redacts a registered secret from an error returned to the client", async () => {
      const res = await c.call("leak_in_error");
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /upstream rejected credential \[REDACTED\]/);
      assert.equal(JSON.stringify(res).includes(SECRET), false);
      assert.equal(c.stderr.includes(SECRET), false);
    });

    it("keeps stray console.log and stdout writes off the protocol channel", async () => {
      const res = await c.call("noisy");
      assert.equal(payloadOf(res).noise, "sent");
      await sleep(100);
      assert.deepEqual(c.stray, []);
      assert.match(c.stderr, /stdout write intercepted .*console\.log must never reach stdout/);
      assert.match(c.stderr, /stdout write intercepted .*neither must a direct write/);
    });

    it("cuts off a hung handler at its timeout and keeps serving", async () => {
      const started = Date.now();
      const res = await c.call("hang");
      assert.ok(Date.now() - started < 3000);
      assert.equal(res.result.isError, true);
      const p = payloadOf(res);
      assert.equal(p.error.code, "TIMEOUT");
      assert.match(p.error.message, /exceeded its 300ms timeout/);
      assert.equal(payloadOf(await c.call("add", { a: 1, b: 1 })).sum, 2);
    });

    it("surfaces the real message when a handler throws", async () => {
      const res = await c.call("explode");
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /^ERROR in explode: upstream refused the connection \(ECONNREFUSED 127\.0\.0\.1:9\)/);
      assert.equal(payloadOf(res).error.code, "UPSTREAM_DOWN");
    });

    it("reports invalid arguments without running the handler", async () => {
      const cases = [
        [{}, 'missing required argument "mode"'],
        [{ mode: "fast", count: 1.5 }, 'argument "count" must be integer, received number'],
        [{ mode: "turbo" }, 'argument "mode" must be one of ["fast","slow"]'],
        [{ mode: 7 }, 'argument "mode" must be string, received integer'],
      ];
      for (const [args, problem] of cases) {
        const res = await c.call("record", args);
        const p = payloadOf(res);
        assert.equal(res.result.isError, true);
        assert.equal(p.status, "invalid_arguments");
        assert.equal(p.executed, false);
        assert.ok(p.problems.includes(problem), `expected "${problem}" in ${JSON.stringify(p.problems)}`);
      }
      const notObject = payloadOf(await c.request("tools/call", { name: "record", arguments: ["fast"] }));
      assert.deepEqual(notObject.problems, ["arguments must be an object, received array"]);
      assert.equal(existsSync(env.FIXTURE_RECORD_FILE), false, "handler must not have run");

      assert.equal((await c.call("record", { mode: "slow", count: 2 })).result.isError, false);
      assert.deepEqual(JSON.parse(readFileSync(env.FIXTURE_RECORD_FILE, "utf8")), { mode: "slow", count: 2 });
    });

    it("answers an unknown tool with -32602 naming the tools that exist", async () => {
      const res = await c.call("nope");
      assert.equal(res.error.code, -32602);
      assert.match(res.error.message, /^Unknown tool "nope"\. This server exposes: add, leak_in_error, /);
      assert.ok(res.error.data.known_tools.includes("write_marker"));
    });
  });

  describe("cancellation", () => {
    let c;
    let env;
    before(async () => {
      ({ client: c, env } = startFixture("cancel"));
      await c.initialize();
    });
    after(() => c.close());

    it("notifications/cancelled aborts the handler's signal and no response is sent", async () => {
      const id = c.send("tools/call", { name: "wait_for_cancel", arguments: {} });
      await sleep(200);
      assert.equal(existsSync(env.FIXTURE_CANCEL_FILE), false, "handler should still be waiting");
      c.notify("notifications/cancelled", { requestId: id, reason: "user pressed stop" });

      assert.ok(await waitFor(() => existsSync(env.FIXTURE_CANCEL_FILE)), "handler's signal never aborted");
      const seen = JSON.parse(readFileSync(env.FIXTURE_CANCEL_FILE, "utf8"));
      assert.equal(seen.aborted, true);
      assert.equal(seen.code, "CANCELLED");
      assert.match(seen.message, /cancelled by the client: user pressed stop/);

      await sleep(300);
      assert.equal(c.received.some((m) => m.id === id), false, "a cancelled request must not get a response");
      assert.match(c.stderr, new RegExp(`tools/call wait_for_cancel \\(id ${id}\\) was cancelled; no response sent`));
      assert.equal(payloadOf(await c.call("add", { a: 20, b: 22 })).sum, 42);
    });

    it("works with a 2026-07-28 request too", async () => {
      rmSync(env.FIXTURE_CANCEL_FILE, { force: true });
      const id = c.send("tools/call", { name: "wait_for_cancel", arguments: {}, _meta: MODERN_META });
      await sleep(150);
      c.notify("notifications/cancelled", { requestId: id });
      assert.ok(await waitFor(() => existsSync(env.FIXTURE_CANCEL_FILE)));
      await sleep(200);
      assert.equal(c.received.some((m) => m.id === id), false);
    });

    it("ignores cancellation of unknown or finished requests", async () => {
      const before = c.received.length;
      c.notify("notifications/cancelled", { requestId: 99999 });
      c.notify("notifications/cancelled", { reason: "no id" });
      await sleep(150);
      assert.equal(c.received.length, before);
      assert.deepEqual((await c.request("ping")).result, {});
    });
  });

  describe("shutdown", () => {
    it("answers requests already received when stdin closes, then exits 0", async () => {
      const { client: c } = startFixture("drain");
      await c.initialize();
      const id = c.send("tools/call", { name: "slow", arguments: { ms: 300 } });
      const code = await c.close(); // stdin ends while the call is still running
      assert.equal(code, 0);
      const res = c.received.find((m) => m.id === id);
      assert.ok(res, "the in-flight response was dropped at shutdown");
      assert.equal(payloadOf(res).slept, 300);
      assert.match(c.stderr, /stdin closed; finishing 1 in-flight request/);
    });

    it("exits promptly when stdin closes with nothing in flight", async () => {
      const { client: c } = startFixture("idle");
      await c.initialize();
      const started = Date.now();
      assert.equal(await c.close(), 0);
      assert.ok(Date.now() - started < 3000);
    });
  });

  describe("honest results", () => {
    let c;
    before(async () => {
      c = startFixture("honest").client;
      await c.initialize();
    });
    after(() => c.close());

    it("labels a lookup that found nothing as a verified empty result", async () => {
      const res = await c.call("list_nothing");
      const p = payloadOf(res);
      assert.equal(res.result.isError, false);
      assert.equal(p.status, "empty");
      assert.equal(p.count, 0);
      assert.deepEqual(p.items, []);
      assert.match(p.note, /^Verified zero result/);
    });

    it("never turns a null from collect() into an empty list", async () => {
      const res = await c.call("collect_null");
      assert.equal(res.result.isError, true);
      assert.equal(payloadOf(res).error.code, "COLLECT_NO_VALUE");
    });

    it("reports a producer that throws as a failure with the real reason", async () => {
      const res = await c.call("collect_throws");
      assert.equal(res.result.isError, true);
      const p = payloadOf(res);
      assert.equal(p.error.code, "COLLECT_FAILED");
      assert.match(p.error.message, /disk unplugged/);
    });

    it("refuses to build a list result from a non-array", async () => {
      const res = await c.call("list_undefined");
      assert.equal(res.result.isError, true);
      assert.equal(payloadOf(res).error.code, "LIST_NOT_ARRAY");
    });
  });

  describe("redact()", () => {
    it("keeps the key and hides the value in key=value pairs", () => {
      assert.equal(redact('token="abcdef123456"'), 'token="[REDACTED]"');
      assert.equal(redact("password: hunter22"), "password: [REDACTED]");
    });
    it("hides known token shapes and leaves ordinary text alone", () => {
      assert.equal(redact("key ghp_abcdefghijklmnop1234"), "key [REDACTED]");
      assert.equal(redact("eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2lnbmF0dXJl"), "[REDACTED]");
      assert.equal(redact("deleted 3 notes in 120ms"), "deleted 3 notes in 120ms");
    });
  });

  describe("example notes server", () => {
    let notesDir;
    const startExample = (extra = {}) => new Client([EXAMPLE], { NOTES_DIR: notesDir, NOTES_ALLOW_GATED: undefined, ...extra });

    before(() => {
      notesDir = join(work, "notes");
      cpSync(EXAMPLE_NOTES, notesDir, { recursive: true });
    });

    it("lists, reads and searches notes", async () => {
      const c = startExample();
      try {
        await c.initialize();
        const list = payloadOf(await c.call("list_notes"));
        assert.equal(list.status, "ok");
        assert.deepEqual(list.items.map((n) => n.id), ["groceries", "ideas", "trip"]);
        assert.equal(list.items[0].title, "Groceries");

        const note = payloadOf(await c.call("read_note", { id: "trip" }));
        assert.match(note.data.text, /^# Trip checklist/);

        const hits = payloadOf(await c.call("search_notes", { query: "COFFEE" }));
        assert.equal(hits.count, 3);
        const none = payloadOf(await c.call("search_notes", { query: "zebra" }));
        assert.equal(none.status, "empty");
      } finally {
        await c.close();
      }
    });

    it("rejects note ids that would escape the notes directory", async () => {
      const c = startExample();
      try {
        await c.initialize();
        const res = await c.call("read_note", { id: "../credential" });
        assert.equal(res.result.isError, true);
        assert.equal(payloadOf(res).error.code, "INVALID_ID");
      } finally {
        await c.close();
      }
    });

    it("refuses delete_note with a dry run, and the file stays", async () => {
      const c = startExample();
      try {
        await c.initialize();
        const res = await c.call("delete_note", { id: "groceries" });
        const p = payloadOf(res);
        assert.equal(p.status, "refused");
        assert.equal(p.enable_with.env_var, "NOTES_ALLOW_GATED");
        assert.equal(p.dry_run.would, `delete the file ${join(notesDir, "groceries.md")}`);
        assert.equal(p.dry_run.reversible, false);
        assert.ok(existsSync(join(notesDir, "groceries.md")));
      } finally {
        await c.close();
      }
    });

    it("deletes the note when NOTES_ALLOW_GATED=1", async () => {
      const c = startExample({ NOTES_ALLOW_GATED: "1" });
      try {
        await c.initialize();
        const res = await c.call("delete_note", { id: "groceries" });
        assert.equal(res.result.isError, false);
        assert.equal(payloadOf(res).data.deleted, join(notesDir, "groceries.md"));
        assert.equal(existsSync(join(notesDir, "groceries.md")), false);
      } finally {
        await c.close();
      }
    });

    it("reports a missing notes directory as an error, not as zero notes", async () => {
      const c = startExample({ NOTES_DIR: join(work, "no-such-dir") });
      try {
        await c.initialize();
        const res = await c.call("list_notes");
        assert.equal(res.result.isError, true);
        assert.equal(payloadOf(res).error.code, "COLLECT_FAILED");
        assert.match(payloadOf(res).error.message, /ENOENT/);
      } finally {
        await c.close();
      }
    });
  });
}
