// gated-mcp.mjs — a single-file MCP stdio server kit for Node 20+. No dependencies.
//
// Copy this one file into your project and import it with a relative path
// (`./gated-mcp.mjs`). No install needed. Env var names and messages are derived
// from the `name` you pass to createServer(), so each server gets its own namespace.
//
// Protocol: JSON-RPC 2.0 over stdio, one message per line. stdout carries protocol
// messages and nothing else. All logging goes to stderr, with secrets redacted.
//
// Quick start:
//
//   import { createServer, listResult, ToolError } from "./gated-mcp.mjs";
//
//   createServer({
//     name: "notes",
//     version: "1.0.0",
//     tools: [
//       {
//         name: "list_notes",
//         description: "List the notes.",
//         inputSchema: { type: "object", properties: {} },
//         async handler() { return listResult(await loadNotes(), { what: "notes", source: dir }); },
//       },
//       {
//         name: "delete_note",
//         description: "Delete one note.",
//         inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
//         gated: true,                                  // off unless NOTES_ALLOW_GATED=1
//         dryRun: ({ id }) => ({ would: `delete ${id}.md` }),
//         async handler({ id }, { signal }) { ... },
//       },
//     ],
//   });
//
// Exports: createServer, ToolError, okResult, emptyResult, listResult, collect,
//          isEnabled, envPrefixFor, gateEnvFor, redact, redactValue, createLogger,
//          registerSecret, loadSecret, withTimeout, PROTOCOL_VERSIONS,
//          DEFAULT_PROTOCOL_VERSION, DEFAULT_TIMEOUT_MS.

import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

/**
 * Protocol revisions this kit speaks, newest first.
 *
 * 2026-07-28 and later are stateless: every request carries its version in
 * `params._meta["io.modelcontextprotocol/protocolVersion"]` and there is no
 * `initialize` handshake. 2025-11-25 and earlier use the `initialize` handshake.
 * The server answers both styles on the same stdio stream.
 * Source: https://modelcontextprotocol.io/specification/versioning
 */
export const PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const DEFAULT_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0];
export const DEFAULT_TIMEOUT_MS = 60_000;

const FIRST_STATELESS_VERSION = "2026-07-28";
const isStateless = (version) => typeof version === "string" && version >= FIRST_STATELESS_VERSION;
const HANDSHAKE_VERSIONS = PROTOCOL_VERSIONS.filter((v) => !isStateless(v));

const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

const JSONRPC = "2.0";
const ERR_PARSE = -32700;
const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;
const ERR_UNSUPPORTED_PROTOCOL_VERSION = -32022;

// Methods that exist only in the handshake-era revisions.
const HANDSHAKE_ONLY_METHODS = new Set(["ping"]);

const MAX_LINE_BYTES = 32 * 1024 * 1024; // guard against an unterminated stream

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Error type that carries a machine-readable code and optional details.
 * Handlers may throw this (or any Error). The real message is always surfaced
 * to the caller, after redaction. Nothing is swallowed.
 */
export class ToolError extends Error {
  constructor(message, { code = "TOOL_ERROR", details = undefined, cause = undefined } = {}) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    if (details !== undefined) this.details = details;
    if (cause !== undefined) this.cause = cause;
  }
}

function describeError(err) {
  if (err instanceof Error) {
    const out = { message: err.message || String(err), code: err.code || err.name || "Error" };
    if (err.details !== undefined) out.details = err.details;
    if (err.cause) {
      const c = err.cause;
      out.cause = c instanceof Error ? (c.message || String(c)) : String(c);
    }
    if (err.stack) out.stack = String(err.stack).split("\n").slice(0, 6).join("\n");
    return out;
  }
  return { message: typeof err === "string" ? err : safeStringify(err), code: "NonError" };
}

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

const REDACTED = "[REDACTED]";

// Exact values registered at runtime (anything loadSecret() reads). This is the
// strongest guarantee: no pattern matching needed, the literal value never prints.
const knownSecrets = new Set();

/** Register a literal secret value so it is scrubbed from every log line and error. */
export function registerSecret(value) {
  if (typeof value === "string" && value.length >= 6) knownSecrets.add(value);
  return value;
}

const SECRET_PATTERNS = [
  // key: "value" / key=value  (json, env, query strings)
  /(["']?\b(?:api[_-]?key|apikey|secret|secret[_-]?key|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|pwd|passphrase|authorization|auth[_-]?token|credential|private[_-]?key|session[_-]?key|signing[_-]?key)\b["']?\s*[:=]\s*)(["']?)([^\s"',;}&]{4,})\2/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:sk|rk|pk|whsec|pi|plink)[-_](?:live|test)?[-_]?[A-Za-z0-9]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprse]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, // JWT
  /\b-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g,
];

// High-entropy blob: 32+ chars of token alphabet containing upper, lower and digit.
const ENTROPY_RE = /\b[A-Za-z0-9_-]{32,}\b/g;
function looksHighEntropy(s) {
  return /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s);
}

/**
 * Scrub anything that looks like a key or token out of a string. Applied to every
 * log line, every error message surfaced to the caller, and every echoed argument.
 * Over-redaction is deliberate: a redacted diagnostic beats a leaked credential.
 */
export function redact(input) {
  if (input == null) return input;
  let s = typeof input === "string" ? input : safeStringify(input);
  for (const secret of knownSecrets) {
    if (secret && s.includes(secret)) s = s.split(secret).join(REDACTED);
  }
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    s = s.replace(re, (m, ...rest) => {
      // key:value form keeps the key so the log stays readable
      if (rest.length >= 3 && typeof rest[0] === "string" && /[:=]\s*$/.test(rest[0])) {
        return `${rest[0]}${rest[1] || ""}${REDACTED}${rest[1] || ""}`;
      }
      return REDACTED;
    });
  }
  ENTROPY_RE.lastIndex = 0;
  s = s.replace(ENTROPY_RE, (m) => (looksHighEntropy(m) ? REDACTED : m));
  return s;
}

/** Deep-redact a JSON-able value (used when echoing arguments back to the caller). */
export function redactValue(value, depth = 0) {
  if (depth > 8) return "[depth-limit]";
  if (value == null) return value;
  if (typeof value === "string") return redact(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /\b(key|token|secret|password|passwd|pwd|auth|credential|passphrase)\b/i.test(k)
        ? REDACTED
        : redactValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function safeStringify(value, space = 0) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(
      value,
      (_k, v) => {
        if (typeof v === "bigint") return `${v}n`;
        if (typeof v === "function") return `[function ${v.name || "anonymous"}]`;
        if (v instanceof Error) return describeError(v);
        if (typeof v === "object" && v !== null) {
          if (seen.has(v)) return "[circular]";
          seen.add(v);
        }
        return v;
      },
      space
    );
  } catch (err) {
    return `[unserializable: ${err?.message || String(err)}]`;
  }
}

// ---------------------------------------------------------------------------
// Logging — stderr only, never stdout
// ---------------------------------------------------------------------------

/**
 * Build a logger bound to stderr. stdout is reserved for the JSON-RPC channel;
 * writing anything else there corrupts the protocol. Level comes from
 * MCP_LOG_LEVEL (silent | error | warn | info | debug), default info.
 */
export function createLogger(prefix = "mcp", { level = process.env.MCP_LOG_LEVEL || "info" } = {}) {
  const order = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };
  const threshold = order[String(level).toLowerCase()] ?? 3;
  const emit = (lvl, args) => {
    if ((order[lvl] ?? 3) > threshold) return;
    const line = args.map((a) => (typeof a === "string" ? a : safeStringify(a))).join(" ");
    try {
      process.stderr.write(`[${new Date().toISOString()}] [${prefix}] [${lvl}] ${redact(line)}\n`);
    } catch {
      /* stderr closed: there is nowhere left to report, and stdout must stay clean */
    }
  };
  return {
    error: (...a) => emit("error", a),
    warn: (...a) => emit("warn", a),
    info: (...a) => emit("info", a),
    debug: (...a) => emit("debug", a),
  };
}

// ---------------------------------------------------------------------------
// Secrets — read from disk at runtime, never hardcoded, never printed
// ---------------------------------------------------------------------------

/**
 * Read a credential from a file at call time. The value is registered with the
 * redactor so it can never appear in a log line or an error message.
 * Throws an error naming the file (never the value) when it is unavailable.
 */
export function loadSecret(filePath, { field = null, json = null, required = true } = {}) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    if (!required) return null;
    throw new ToolError(`Cannot read credential file ${filePath}: ${err?.code || err?.message || "unknown error"}`, {
      code: "SECRET_UNREADABLE",
    });
  }
  const isJson = json ?? filePath.endsWith(".json");
  if (!isJson) {
    const value = raw.trim();
    if (!value) {
      if (!required) return null;
      throw new ToolError(`Credential file ${filePath} is empty.`, { code: "SECRET_EMPTY" });
    }
    return registerSecret(value);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ToolError(`Credential file ${filePath} is not valid JSON: ${err?.message}`, { code: "SECRET_MALFORMED" });
  }
  if (!field) {
    for (const v of Object.values(parsed || {})) if (typeof v === "string") registerSecret(v);
    return parsed;
  }
  const value = parsed?.[field];
  if (typeof value !== "string" || !value) {
    if (!required) return null;
    throw new ToolError(`Credential file ${filePath} has no usable "${field}" field.`, { code: "SECRET_FIELD_MISSING" });
  }
  return registerSecret(value);
}

// ---------------------------------------------------------------------------
// Honest results — "no results" must never be confusable with "failed to look"
// ---------------------------------------------------------------------------

/** A successful result carrying data. */
export function okResult(data, meta = {}) {
  return { ok: true, status: "ok", ...meta, data };
}

/**
 * A verified zero result. Only build one of these when the lookup actually ran and
 * genuinely found nothing. Never return this from a catch block.
 */
export function emptyResult({ what = "results", source = "unknown", reason = "the source returned no matching records", checked = undefined, ...meta } = {}) {
  const out = {
    ok: true,
    status: "empty",
    count: 0,
    items: [],
    what,
    source,
    reason,
    // Every other field the caller supplied is kept. Dropping it would turn a zero
    // result that carries a warning into a clean-looking empty list, which is the
    // exact confusion this helper exists to prevent.
    ...meta,
    note: "Verified zero result: the lookup ran successfully and found nothing. This is not a failure and not a placeholder.",
  };
  if (checked !== undefined) out.checked = checked;
  return out;
}

/** Wrap a real array of items. Reports the verified-empty shape at length 0. */
export function listResult(items, { what = "results", source = "unknown", ...meta } = {}) {
  if (!Array.isArray(items)) {
    throw new ToolError(
      `listResult(${what}) expected an array from ${source} but received ${items === null ? "null" : typeof items}. Refusing to report an unverified empty list.`,
      { code: "LIST_NOT_ARRAY" }
    );
  }
  if (items.length === 0) return emptyResult({ what, source, ...meta });
  return { ok: true, status: "ok", count: items.length, items, what, source, ...meta };
}

/**
 * Run a producer and convert its outcome into an honest result.
 * - producer throws                 -> ToolError COLLECT_FAILED (never an empty list)
 * - producer returns null/undefined -> ToolError COLLECT_NO_VALUE (absent is not zero)
 * - producer returns []             -> verified empty result
 */
export async function collect(producer, { what = "results", source = "unknown", signal = undefined } = {}) {
  let raw;
  try {
    raw = await producer(signal);
  } catch (err) {
    throw new ToolError(`Failed to collect ${what} from ${source}: ${err?.message || String(err)}`, {
      code: "COLLECT_FAILED",
      cause: err,
    });
  }
  if (raw === null || raw === undefined) {
    throw new ToolError(
      `Collecting ${what} from ${source} produced no value (${raw === null ? "null" : "undefined"}). Reporting that as an empty result would be false.`,
      { code: "COLLECT_NO_VALUE" }
    );
  }
  return listResult(Array.isArray(raw) ? raw : [raw], { what, source });
}

// ---------------------------------------------------------------------------
// Gating
// ---------------------------------------------------------------------------

const ENABLED_VALUES = new Set(["1", "true", "yes", "on", "enable", "enabled", "allow"]);

/** True only when the env var is set to an explicit enable value. Unset = disabled. */
export function isEnabled(envName, env = process.env) {
  if (!envName) return false;
  const raw = env?.[envName];
  if (raw === undefined || raw === null) return false;
  return ENABLED_VALUES.has(String(raw).trim().toLowerCase());
}

/** Uppercase, underscore-safe token derived from the server name ("notes-mcp" -> "NOTES"). */
export function envPrefixFor(serverName) {
  const base = String(serverName || "mcp")
    .split("__")[0]
    .replace(/[-_\s]*mcp$/i, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return base || "MCP";
}

/** The env var that unlocks a gated tool: per-tool `gateEnv`, else <PREFIX>_ALLOW_GATED. */
export function gateEnvFor(serverName, tool) {
  if (tool && typeof tool.gateEnv === "string" && tool.gateEnv.trim()) return tool.gateEnv.trim();
  return `${envPrefixFor(serverName)}_ALLOW_GATED`;
}

// ---------------------------------------------------------------------------
// Timeouts and cancellation
// ---------------------------------------------------------------------------

/**
 * Race a function against a deadline. A hung handler can never wedge the server:
 * the request is answered with a timeout error and the read loop keeps running.
 *
 * The function receives an AbortSignal. It aborts when the deadline passes, or when
 * the optional outer `signal` aborts (for example, the client cancelled the request).
 * Cooperative handlers should pass it to fetch(), child processes, timers and so on.
 */
export async function withTimeout(fn, ms = DEFAULT_TIMEOUT_MS, label = "operation", { signal = undefined } = {}) {
  const cancelledError = (reason) =>
    new ToolError(`${label} was cancelled before it finished.`, { code: "CANCELLED", cause: reason });
  if (signal?.aborted) throw cancelledError(signal.reason);

  const controller = new AbortController();
  let timer = null;
  let onAbort = null;
  const stop = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new ToolError(`${label} timed out after ${ms}ms`, { code: "TIMEOUT" }));
      reject(
        new ToolError(`${label} exceeded its ${ms}ms timeout and was abandoned. No result was produced.`, {
          code: "TIMEOUT",
          details: { timeout_ms: ms },
        })
      );
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
    if (signal) {
      onAbort = () => {
        controller.abort(signal.reason);
        reject(cancelledError(signal.reason));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([Promise.resolve().then(() => fn(controller.signal)), stop]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

// ---------------------------------------------------------------------------
// Minimal input validation (top-level required + type + enum)
// ---------------------------------------------------------------------------

function typeOfJson(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (Number.isInteger(v)) return "integer";
  return typeof v; // string | number | boolean | object | undefined
}

function typeMatches(expected, value) {
  const actual = typeOfJson(value);
  if (Array.isArray(expected)) return expected.some((t) => typeMatches(t, value));
  switch (expected) {
    case "integer":
      return actual === "integer";
    case "number":
      return actual === "integer" || actual === "number";
    default:
      return actual === expected;
  }
}

function validateArgs(schema, args) {
  const problems = [];
  if (typeOfJson(args) !== "object") {
    problems.push(`arguments must be an object, received ${typeOfJson(args)}`);
    return problems;
  }
  if (!schema || typeof schema !== "object") return problems;
  const props = schema.properties || {};
  for (const req of schema.required || []) {
    if (args[req] === undefined) problems.push(`missing required argument "${req}"`);
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key];
    if (!spec || typeof spec !== "object") continue;
    if (spec.type && value !== undefined && !typeMatches(spec.type, value)) {
      problems.push(`argument "${key}" must be ${Array.isArray(spec.type) ? spec.type.join("|") : spec.type}, received ${typeOfJson(value)}`);
    }
    if (Array.isArray(spec.enum) && value !== undefined && !spec.enum.includes(value)) {
      problems.push(`argument "${key}" must be one of ${JSON.stringify(spec.enum)}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Result envelope helpers
// ---------------------------------------------------------------------------

function asText(value) {
  if (typeof value === "string") return value;
  return safeStringify(value, 2) ?? String(value);
}

function toolResultFromValue(tool, value) {
  // Pass through anything already in MCP content shape.
  if (value && typeof value === "object" && Array.isArray(value.content)) return value;
  const result = { content: [{ type: "text", text: asText(value) }], isError: false };
  if (tool?.outputSchema && value && typeof value === "object" && !Array.isArray(value)) {
    result.structuredContent = value;
  }
  return result;
}

function toolErrorResult(toolName, err) {
  const info = describeError(err);
  const payload = {
    ok: false,
    status: "error",
    executed: "unknown",
    tool: toolName,
    error: {
      code: info.code,
      message: redact(info.message),
    },
  };
  if (info.details !== undefined) payload.error.details = redactValue(info.details);
  if (info.cause) payload.error.cause = redact(info.cause);
  return {
    content: [{ type: "text", text: `ERROR in ${toolName}: ${redact(info.message)}\n\n${safeStringify(payload, 2)}` }],
    isError: true,
  };
}

function gateRefusalResult({ toolName, envName, description, args, preview, previewError }) {
  const payload = {
    ok: false,
    status: "refused",
    reason: "gated",
    executed: false,
    tool: toolName,
    message: `"${toolName}" is gated off. Its handler did NOT run and nothing was changed.`,
    enable_with: { env_var: envName, set_to: "1", scope: "this server's process environment" },
    default_state: `disabled: ${envName} is unset or not set to an enabling value`,
    dry_run: preview,
  };
  if (description) payload.tool_description = description;
  if (args !== undefined) payload.arguments_received = redactValue(args);
  if (previewError) payload.dry_run_error = redact(previewError);
  return {
    content: [
      {
        type: "text",
        text:
          `REFUSED (gated off). Nothing was executed.\n` +
          `Tool: ${toolName}\n` +
          `Set ${envName}=1 in this server's environment to enable it.\n\n` +
          safeStringify(payload, 2),
      },
    ],
    // A refusal is information, not a failed attempt. isError stays false so the
    // model reads the dry run instead of retrying; status/executed say what happened.
    isError: false,
  };
}

function fallbackPreview(tool, args, why = "no_dry_run_declared") {
  return {
    preview_available: false,
    note:
      (why === "dry_run_failed"
        ? `This tool's dryRun() ran and FAILED (see dry_run_error), so its exact side effects cannot be stated. `
        : `This tool declares no dryRun(), so its exact side effects cannot be stated. `) +
      `Below is only what the tool declares about itself and the arguments it was called with.`,
    tool: tool.name,
    declared_description: tool.description || "(no description declared)",
    would_run_with: redactValue(args ?? {}),
  };
}

// ---------------------------------------------------------------------------
// stdout guard — stdout belongs to the protocol
// ---------------------------------------------------------------------------

function installStdoutGuard(log) {
  const original = process.stdout.write.bind(process.stdout);
  let guarded = true;
  process.stdout.write = function guardedWrite(chunk, encoding, callback) {
    if (typeof encoding === "function") {
      callback = encoding;
      encoding = undefined;
    }
    try {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (text.trim()) log.warn("stdout write intercepted (stdout is the protocol channel):", text.trimEnd());
    } catch {
      /* ignore */
    }
    if (typeof callback === "function") callback();
    return true;
  };
  return {
    write: original,
    restore() {
      if (guarded) {
        process.stdout.write = original;
        guarded = false;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// createServer
// ---------------------------------------------------------------------------

/**
 * Create (and by default start) an MCP stdio server.
 *
 * @param {object}   opts
 * @param {string}   opts.name           Server name. Also the source of the gate env var prefix.
 * @param {string}   opts.version        Server version string.
 * @param {Array}    opts.tools          [{ name, description, inputSchema, title?, outputSchema?, annotations?,
 *                                          gated?, gateEnv?, timeoutMs?, dryRun?, handler }]
 * @param {string}   [opts.instructions] Optional instructions returned to the client.
 * @param {number}   [opts.timeoutMs]    Default per-handler timeout (60s).
 * @param {number}   [opts.cacheTtlMs]   ttlMs hint on list results for 2026-07-28+ clients (default 0).
 * @param {string}   [opts.cacheScope]   cacheScope hint, "private" (default) or "public".
 * @param {number}   [opts.shutdownGraceMs] After stdin closes, how long in-flight requests may finish (5s).
 * @param {boolean}  [opts.autoStart]    Start the stdio loop immediately (default true).
 * @param {boolean}  [opts.guardStdout]  Redirect stray stdout writes to stderr (default true).
 * @param {object}   [opts.env]          Environment used for gate checks (default process.env).
 * @returns {{start:Function, stop:Function, handleMessage:Function, tools:Array, name:string, version:string, log:object}}
 */
export function createServer({
  name,
  version = "0.0.0",
  tools = [],
  instructions = undefined,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  cacheTtlMs = 0,
  cacheScope = "private",
  shutdownGraceMs = 5_000,
  autoStart = true,
  guardStdout = true,
  env = process.env,
  stdin = process.stdin,
} = {}) {
  if (!name || typeof name !== "string") {
    throw new Error("createServer requires a { name } string.");
  }
  if (!Number.isInteger(cacheTtlMs) || cacheTtlMs < 0) {
    throw new Error(`${name}: cacheTtlMs must be an integer >= 0`);
  }
  if (cacheScope !== "private" && cacheScope !== "public") {
    throw new Error(`${name}: cacheScope must be "private" or "public"`);
  }
  if (!Number.isFinite(shutdownGraceMs) || shutdownGraceMs < 0) {
    throw new Error(`${name}: shutdownGraceMs must be a number >= 0`);
  }

  const log = createLogger(name);

  const registry = new Map();
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") throw new Error(`${name}: every tool must be an object`);
    if (!tool.name || typeof tool.name !== "string") throw new Error(`${name}: every tool needs a string name`);
    if (typeof tool.handler !== "function") throw new Error(`${name}: tool "${tool.name}" has no handler function`);
    if (registry.has(tool.name)) throw new Error(`${name}: duplicate tool name "${tool.name}"`);
    registry.set(tool.name, tool);
  }

  const out = guardStdout ? installStdoutGuard(log) : { write: process.stdout.write.bind(process.stdout), restore() {} };
  const capabilities = { tools: { listChanged: false } };

  let negotiatedProtocol = null; // set by a handshake-era `initialize`
  let initialized = false;
  let stopped = false;
  let buffer = "";
  let onData = null;
  let onEnd = null;

  // In-flight tools/call requests, so notifications/cancelled can abort them.
  const inflight = new Map();
  const idKey = (id) => `${typeof id}:${id}`;

  function serialize(message) {
    try {
      return JSON.stringify(message);
    } catch (err) {
      log.error("failed to serialize outgoing message:", err?.message);
      return JSON.stringify({
        jsonrpc: JSONRPC,
        id: message?.id ?? null,
        error: { code: ERR_INTERNAL, message: `Response could not be serialized: ${err?.message}` },
      });
    }
  }

  function send(message) {
    if (stopped || message == null) return;
    const line = Array.isArray(message) ? `[${message.map(serialize).join(",")}]` : serialize(message);
    try {
      out.write(line + "\n");
    } catch (err) {
      log.error("failed to write to stdout:", err?.message);
    }
  }

  const resultMsg = (id, result) => ({ jsonrpc: JSONRPC, id, result });
  const errorMsg = (id, code, message, data) => ({
    jsonrpc: JSONRPC,
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  });

  function listedTools() {
    return [...registry.values()].map((tool) => {
      const envName = gateEnvFor(name, tool);
      let description = tool.description || "";
      if (tool.gated === true) {
        description +=
          `${description ? " " : ""}[GATED: disabled by default. Runs only when ${envName}=1 is set in this server's environment; ` +
          `otherwise it returns a refusal plus a dry-run preview and performs no action.]`;
      }
      const entry = { name: tool.name };
      if (tool.title) entry.title = tool.title;
      entry.description = description;
      entry.inputSchema = tool.inputSchema || { type: "object", properties: {} };
      if (tool.outputSchema) entry.outputSchema = tool.outputSchema;
      // Annotations are claims about behavior. The kit passes the author's claims
      // through untouched and never invents any, gated or not.
      if (tool.annotations) entry.annotations = tool.annotations;
      return entry;
    });
  }

  async function callTool(params, signal) {
    const toolName = params?.name;
    const args = params?.arguments ?? {};
    const tool = registry.get(toolName);
    if (!tool) {
      const known = [...registry.keys()];
      throw new ToolError(
        `Unknown tool "${toolName}". This server exposes: ${known.length ? known.join(", ") : "(none)"}.`,
        { code: "UNKNOWN_TOOL", details: { known_tools: known } }
      );
    }

    const problems = validateArgs(tool.inputSchema, args);
    if (problems.length) {
      return {
        content: [
          {
            type: "text",
            text:
              `INVALID ARGUMENTS for ${tool.name}. The handler did not run.\n` +
              safeStringify(
                { ok: false, status: "invalid_arguments", executed: false, tool: tool.name, problems, received: redactValue(args) },
                2
              ),
          },
        ],
        isError: true,
      };
    }

    const perToolTimeout = Number.isFinite(tool.timeoutMs) ? tool.timeoutMs : timeoutMs;

    if (tool.gated === true) {
      const envName = gateEnvFor(name, tool);
      if (!isEnabled(envName, env)) {
        let preview = null;
        let previewError = null;
        if (typeof tool.dryRun === "function") {
          try {
            preview = await withTimeout(
              (s) => tool.dryRun(args, { signal: s, log, env }),
              perToolTimeout,
              `${tool.name} dryRun`,
              { signal }
            );
          } catch (err) {
            if (err?.code === "CANCELLED") throw err;
            previewError = err?.message || String(err);
            preview = fallbackPreview(tool, args, "dry_run_failed");
          }
        } else {
          preview = fallbackPreview(tool, args);
        }
        log.info(`refused gated tool ${tool.name}: ${envName} is not enabled`);
        return gateRefusalResult({ toolName: tool.name, envName, description: tool.description, args, preview, previewError });
      }
      log.info(`gated tool ${tool.name} enabled via ${envName}`);
    }

    const value = await withTimeout((s) => tool.handler(args, { signal: s, log, env }), perToolTimeout, tool.name, { signal });
    return toolResultFromValue(tool, value);
  }

  // Work out which protocol revision a request uses. Stateless (2026-07-28+) requests
  // declare it in params._meta; handshake-era requests rely on `initialize`.
  function requestVersion(method, params) {
    const meta = params && typeof params === "object" ? params._meta : undefined;
    const hasMeta = meta && typeof meta === "object" && !Array.isArray(meta);
    const declared = hasMeta ? meta[META_PROTOCOL_VERSION] : undefined;
    const statelessShape = method === "server/discover" || declared !== undefined || (hasMeta && META_CLIENT_CAPABILITIES in meta);
    if (!statelessShape) return { version: negotiatedProtocol || HANDSHAKE_VERSIONS[0], stateless: false };

    if (typeof declared !== "string" || !declared) {
      return { error: [ERR_INVALID_PARAMS, `Request is missing required params._meta["${META_PROTOCOL_VERSION}"]`] };
    }
    if (!PROTOCOL_VERSIONS.includes(declared)) {
      return {
        error: [ERR_UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", { supported: PROTOCOL_VERSIONS, requested: declared }],
      };
    }
    if (isStateless(declared)) {
      const caps = meta[META_CLIENT_CAPABILITIES];
      if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
        return { error: [ERR_INVALID_PARAMS, `Request is missing required params._meta["${META_CLIENT_CAPABILITIES}"]`] };
      }
    }
    return { version: declared, stateless: isStateless(declared), clientName: meta[META_CLIENT_INFO]?.name };
  }

  // Shape a result for the revision in use. 2026-07-28+ results carry resultType,
  // the server's identity, and caching hints on list results.
  function finish(id, result, era, { cacheable = false } = {}) {
    if (!era.stateless) return resultMsg(id, result);
    const shaped = { resultType: result.resultType ?? "complete", ...result };
    shaped._meta = { ...(result._meta || {}), [META_SERVER_INFO]: { name, version } };
    if (cacheable) {
      shaped.ttlMs = cacheTtlMs;
      shaped.cacheScope = cacheScope;
    }
    return resultMsg(id, shaped);
  }

  async function handleRequest(msg) {
    const { id, method, params } = msg;

    if (method === "initialize") {
      // Handshake-era negotiation: echo a supported version, else offer our newest
      // handshake version. Stateless revisions never send initialize.
      const requested = params?.protocolVersion;
      negotiatedProtocol = HANDSHAKE_VERSIONS.includes(requested) ? requested : HANDSHAKE_VERSIONS[0];
      initialized = true;
      const result = { protocolVersion: negotiatedProtocol, capabilities, serverInfo: { name, version } };
      if (instructions) result.instructions = instructions;
      log.info(`initialize: client=${params?.clientInfo?.name || "unknown"} protocol=${negotiatedProtocol}`);
      return resultMsg(id, result);
    }

    const era = requestVersion(method, params);
    if (era.error) return errorMsg(id, ...era.error);
    if (era.stateless && HANDSHAKE_ONLY_METHODS.has(method)) {
      return errorMsg(id, ERR_METHOD_NOT_FOUND, `Method not found: ${method} (removed in protocol ${FIRST_STATELESS_VERSION})`);
    }

    switch (method) {
      case "server/discover": {
        const result = { supportedVersions: PROTOCOL_VERSIONS, capabilities };
        if (instructions) result.instructions = instructions;
        log.debug(`server/discover: client=${era.clientName || "unknown"} protocol=${era.version}`);
        return finish(id, result, era, { cacheable: true });
      }
      case "ping":
        return finish(id, {}, era);
      case "tools/list":
        return finish(id, { tools: listedTools() }, era, { cacheable: true });
      case "resources/list":
        return finish(id, { resources: [] }, era, { cacheable: true });
      case "prompts/list":
        return finish(id, { prompts: [] }, era, { cacheable: true });
      case "tools/call": {
        if (!params?.name || typeof params.name !== "string") {
          return errorMsg(id, ERR_INVALID_PARAMS, "tools/call requires a string params.name");
        }
        const key = idKey(id);
        const entry = { controller: new AbortController(), cancelled: false };
        inflight.set(key, entry);
        const started = Date.now();
        let result;
        try {
          result = await callTool(params, entry.controller.signal);
          log.debug(`tools/call ${params.name} -> ${result.isError ? "error" : "ok"} in ${Date.now() - started}ms`);
        } catch (err) {
          if (entry.cancelled) {
            result = null;
          } else if (err instanceof ToolError && err.code === "UNKNOWN_TOOL") {
            return errorMsg(id, ERR_INVALID_PARAMS, redact(err.message), redactValue(err.details));
          } else {
            log.error(`tools/call ${params.name} threw:`, err?.message);
            result = toolErrorResult(params.name, err);
          }
        } finally {
          if (inflight.get(key) === entry) inflight.delete(key);
        }
        if (entry.cancelled) {
          // The client cancelled this request: send nothing for it.
          log.info(`tools/call ${params.name} (id ${id}) was cancelled; no response sent`);
          return null;
        }
        return finish(id, result, era);
      }
      default:
        return errorMsg(id, ERR_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  function cancelRequest(params) {
    const requestId = params?.requestId;
    if (typeof requestId !== "string" && typeof requestId !== "number") {
      log.debug("ignoring malformed notifications/cancelled");
      return;
    }
    // Ids are matched exactly first; a client that stringified a numeric id still matches.
    let key = idKey(requestId);
    if (!inflight.has(key)) {
      const alt = typeof requestId === "number" ? idKey(String(requestId)) : idKey(Number(requestId));
      if (inflight.has(alt)) key = alt;
    }
    const entry = inflight.get(key);
    if (!entry) {
      log.debug(`ignoring cancellation for unknown or finished request ${requestId}`);
      return;
    }
    const reason = typeof params.reason === "string" && params.reason ? params.reason : "";
    entry.cancelled = true;
    entry.controller.abort(
      new ToolError(`Request ${requestId} was cancelled by the client${reason ? `: ${reason}` : "."}`, { code: "CANCELLED" })
    );
    log.info(`cancelled request ${requestId}${reason ? `: ${reason}` : ""}`);
  }

  function handleNotification(msg) {
    switch (msg.method) {
      case "notifications/initialized":
        initialized = true;
        log.debug("client reported initialized");
        return;
      case "notifications/cancelled":
        cancelRequest(msg.params);
        return;
      default:
        log.debug(`ignoring notification ${msg.method}`);
    }
  }

  /**
   * Handle one already-parsed JSON-RPC message. Resolves to the response message,
   * or null when no response is due (notifications, cancelled requests).
   */
  function dispatch(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return Promise.resolve(errorMsg(null, ERR_INVALID_REQUEST, "Invalid JSON-RPC message: expected an object"));
    }
    if (typeof msg.method !== "string") {
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        log.debug("ignoring inbound response message");
        return Promise.resolve(null);
      }
      return Promise.resolve(errorMsg(msg.id ?? null, ERR_INVALID_REQUEST, "Invalid JSON-RPC message: missing method"));
    }
    if (msg.id === undefined || msg.id === null) {
      handleNotification(msg);
      return Promise.resolve(null);
    }
    return handleRequest(msg).catch((err) => {
      log.error("unhandled dispatch error:", err?.message);
      return errorMsg(msg.id, ERR_INTERNAL, redact(err?.message || String(err)));
    });
  }

  // Every request whose response has not been written yet. Used to drain on shutdown.
  let outstanding = 0;
  let draining = false;
  function track(promise) {
    outstanding++;
    return promise.finally(() => {
      outstanding--;
      if (draining && outstanding === 0) exitAfterFlush();
    });
  }

  /** Handle one parsed message and write its response. Exposed for in-process use. */
  function handleMessage(msg) {
    return track(dispatch(msg).then(send));
  }

  function feed(chunk) {
    buffer += chunk;
    if (buffer.length > MAX_LINE_BYTES) {
      log.error(`input buffer exceeded ${MAX_LINE_BYTES} bytes without a newline; dropping it`);
      buffer = "";
      send(errorMsg(null, ERR_PARSE, "Input line exceeded the server's maximum length and was discarded"));
      return;
    }
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        log.error("parse error on input line:", err?.message);
        send(errorMsg(null, ERR_PARSE, `Parse error: ${err?.message}`));
        continue;
      }
      if (Array.isArray(msg)) {
        // JSON-RPC batches were removed from MCP in 2025-06-18 and are not advertised.
        // A batch from an older client still gets a well-formed batch reply.
        if (msg.length === 0) {
          send(errorMsg(null, ERR_INVALID_REQUEST, "Invalid JSON-RPC message: empty batch"));
          continue;
        }
        track(
          Promise.all(msg.map(dispatch)).then((responses) => {
            const replies = responses.filter(Boolean);
            if (replies.length) send(replies);
          })
        );
      } else {
        // Not awaited: a slow tool never blocks the read loop.
        handleMessage(msg);
      }
    }
  }

  let exiting = false;
  function exitAfterFlush() {
    if (exiting) return;
    exiting = true;
    stop();
    // Exit once queued stdout writes have flushed; force it if the pipe is gone.
    setTimeout(() => process.exit(0), 1000);
    try {
      out.write("", () => process.exit(0));
    } catch {
      process.exit(0);
    }
  }

  function start() {
    if (onData) return api;
    stdin.setEncoding("utf8");
    onData = (chunk) => feed(chunk);
    onEnd = () => {
      if (draining) return;
      draining = true;
      // Requests already read still get their responses, bounded by shutdownGraceMs.
      // Whatever is still running after that is aborted and gets no response.
      if (outstanding === 0) {
        log.info("stdin closed; shutting down");
        exitAfterFlush();
        return;
      }
      log.info(`stdin closed; finishing ${outstanding} in-flight request(s) (up to ${shutdownGraceMs}ms), then exiting`);
      setTimeout(() => {
        if (outstanding > 0) log.warn(`abandoning ${outstanding} request(s) still running at shutdown`);
        exitAfterFlush();
      }, shutdownGraceMs);
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("close", onEnd);
    if (typeof stdin.resume === "function") stdin.resume();
    process.on("uncaughtException", (err) => {
      log.error("uncaughtException:", err?.stack || err?.message || String(err));
    });
    process.on("unhandledRejection", (err) => {
      log.error("unhandledRejection:", err?.stack || err?.message || String(err));
    });
    log.info(`ready: ${name} v${version} with ${registry.size} tool(s)`);
    return api;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    for (const entry of inflight.values()) {
      entry.cancelled = true;
      entry.controller.abort(new ToolError("Server is shutting down.", { code: "CANCELLED" }));
    }
    if (onData) stdin.off?.("data", onData);
    if (onEnd) {
      stdin.off?.("end", onEnd);
      stdin.off?.("close", onEnd);
    }
    out.restore();
  }

  const api = {
    name,
    version,
    log,
    tools: [...registry.values()],
    get initialized() {
      return initialized;
    },
    /** Version agreed by a handshake-era `initialize`, or null. Stateless requests carry their own. */
    get protocolVersion() {
      return negotiatedProtocol;
    },
    handleMessage,
    start,
    stop,
  };

  if (autoStart) start();
  return api;
}

export default createServer;
