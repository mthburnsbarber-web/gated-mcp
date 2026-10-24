#!/usr/bin/env node
// A small notes server built on gated-mcp.
//
// Notes are Markdown files in one directory: NOTES_DIR, or ./notes next to this file.
// Reading is always allowed. delete_note is gated: it stays off until the server is
// started with NOTES_ALLOW_GATED=1, and until then it returns a dry run instead.
//
//   node examples/server.mjs
//   claude mcp add notes -- node /absolute/path/to/examples/server.mjs

import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, collect, listResult, okResult, ToolError } from "../gated-mcp.mjs";

const NOTES_DIR = resolve(process.env.NOTES_DIR || fileURLToPath(new URL("./notes/", import.meta.url)));

// Note ids are file names without ".md". Anything else (slashes, "..", hidden files)
// is rejected before it reaches the filesystem.
function notePath(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id) || id.includes("..")) {
    throw new ToolError(`"${id}" is not a valid note id. Use letters, digits, ".", "_" or "-".`, { code: "INVALID_ID" });
  }
  return join(NOTES_DIR, `${id}.md`);
}

async function readNote(id) {
  const path = notePath(id);
  try {
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    return { id, path, text, bytes: info.size, modified: info.mtime.toISOString() };
  } catch (err) {
    if (err?.code === "ENOENT") throw new ToolError(`No note named "${id}" in ${NOTES_DIR}.`, { code: "NOT_FOUND" });
    throw err;
  }
}

// Throws if the directory is missing or unreadable, so a broken setup is reported
// as an error and never as "you have no notes".
async function loadNotes() {
  const names = (await readdir(NOTES_DIR)).filter((n) => n.endsWith(".md")).sort();
  return Promise.all(names.map((n) => readNote(n.slice(0, -3))));
}

const titleOf = (text) => (text.split("\n").find((l) => l.trim()) || "").replace(/^#+\s*/, "").trim();

createServer({
  name: "notes",
  version: "1.0.0",
  instructions: "Notes are Markdown files. Use list_notes or search_notes to find an id, then read_note.",
  tools: [
    {
      name: "list_notes",
      description: "List every note with its id, title and size.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      async handler(_args, { signal }) {
        return collect(
          async () => (await loadNotes()).map(({ id, text, bytes, modified }) => ({ id, title: titleOf(text), bytes, modified })),
          { what: "notes", source: NOTES_DIR, signal }
        );
      },
    },
    {
      name: "read_note",
      description: "Return the full text of one note.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "Note id, the file name without .md" } },
        required: ["id"],
      },
      annotations: { readOnlyHint: true },
      async handler({ id }) {
        const note = await readNote(id);
        return okResult({ id: note.id, text: note.text, bytes: note.bytes, modified: note.modified });
      },
    },
    {
      name: "search_notes",
      description: "Find notes whose text contains a word or phrase (case-insensitive).",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
      annotations: { readOnlyHint: true },
      async handler({ query }) {
        const needle = query.toLowerCase();
        const hits = (await loadNotes())
          .filter((n) => n.text.toLowerCase().includes(needle))
          .map(({ id, text }) => ({ id, title: titleOf(text) }));
        return listResult(hits, { what: `notes matching "${query}"`, source: NOTES_DIR });
      },
    },
    {
      name: "delete_note",
      description: "Permanently delete one note file.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "Note id, the file name without .md" } },
        required: ["id"],
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      gated: true,
      async dryRun({ id }) {
        const note = await readNote(id);
        return {
          preview_available: true,
          would: `delete the file ${note.path}`,
          bytes: note.bytes,
          title: titleOf(note.text),
          reversible: false,
        };
      },
      async handler({ id }) {
        const note = await readNote(id);
        await unlink(note.path);
        return okResult({ deleted: note.path, bytes: note.bytes });
      },
    },
  ],
});
