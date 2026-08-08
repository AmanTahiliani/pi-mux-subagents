import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  buildOrcaCloseArgs,
  buildOrcaCreateArgs,
  buildOrcaSplitArgs,
  decodeOrcaSurface,
  encodeOrcaSurface,
  parseOrcaCreateResult,
  parseOrcaReadResult,
  parseOrcaSplitResult,
  resolveOrcaExecutable,
  orcaAdapter,
} from "../src/mux/adapters/orca.ts";

describe("Orca mux adapter", () => {
  it("parses created terminal handles as tab surfaces", () => {
    const result = parseOrcaCreateResult({
      ok: true,
      result: { terminal: { handle: "term_created", tabId: "tab_1" } },
    });

    assert.deepEqual(result, { kind: "tab", handle: "term_created" });
  });

  it("parses split terminal handles as pane surfaces", () => {
    const result = parseOrcaSplitResult({
      ok: true,
      result: { split: { handle: "term_split", tabId: "tab_1" } },
    });

    assert.deepEqual(result, { kind: "pane", handle: "term_split" });
  });

  it("joins bounded terminal tail rows for screen polling", () => {
    const result = parseOrcaReadResult({
      ok: true,
      result: {
        terminal: {
          handle: "term_1",
          tail: ["working", "__SUBAGENT_DONE_0__"],
        },
      },
    });

    assert.equal(result, "working\n__SUBAGENT_DONE_0__");
  });

  it("rejects malformed or failed Orca responses", () => {
    assert.equal(parseOrcaCreateResult({ ok: false }), null);
    assert.equal(parseOrcaSplitResult({ ok: true, result: { split: {} } }), null);
    assert.equal(parseOrcaReadResult({ ok: true, result: { terminal: { tail: "bad" } } }), null);
  });

  it("round-trips opaque tab and pane surface identities", () => {
    for (const kind of ["tab", "pane"] as const) {
      const encoded = encodeOrcaSurface(kind, "term:with/slashes");
      assert.deepEqual(decodeOrcaSurface(encoded), { kind, handle: "term:with/slashes" });
    }
    assert.equal(decodeOrcaSurface("tmux:%1"), null);
    assert.equal(decodeOrcaSurface("orca:tab:"), null);
  });

  it("uses the version-matched Orca executable resolution order", () => {
    assert.equal(resolveOrcaExecutable({ ORCA_CLI_COMMAND: "/mnt/c/Orca/orca-ide.exe" }), "/mnt/c/Orca/orca-ide.exe");
    assert.equal(resolveOrcaExecutable({ ORCA_DEV_REPO_ROOT: "/src/orca" }), "orca-dev");
    assert.equal(resolveOrcaExecutable({}), "orca");
  });

  it("builds background and focused tab creation arguments", () => {
    assert.deepEqual(
      buildOrcaCreateArgs({ name: "Scout · Orca", worktreeId: "repo::/tmp/worktree", detach: true }),
      ["terminal", "create", "--worktree", "id:repo::/tmp/worktree", "--title", "Scout · Orca", "--json"],
    );
    assert.deepEqual(
      buildOrcaCreateArgs({ name: "Worker", detach: false }),
      ["terminal", "create", "--title", "Worker", "--focus", "--json"],
    );
  });

  it("maps split axes and preserves tab-versus-pane cleanup", () => {
    assert.deepEqual(
      buildOrcaSplitArgs({ handle: "term_parent", direction: "left" }),
      ["terminal", "split", "--terminal", "term_parent", "--direction", "horizontal", "--json"],
    );
    assert.deepEqual(
      buildOrcaSplitArgs({ handle: "term_parent", direction: "down" }),
      ["terminal", "split", "--terminal", "term_parent", "--direction", "vertical", "--json"],
    );
    assert.deepEqual(buildOrcaCloseArgs({ kind: "tab", handle: "term_tab" }), [
      "terminal", "close", "--terminal", "term_tab", "--tab", "--json",
    ]);
    assert.deepEqual(buildOrcaCloseArgs({ kind: "pane", handle: "term_pane" }), [
      "terminal", "close", "--terminal", "term_pane", "--json",
    ]);
  });

  it("drives the public Orca terminal CLI contract end to end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-adapter-test-"));
    const executable = join(dir, "orca-fake");
    const log = join(dir, "calls.jsonl");
    const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.ORCA_FAKE_LOG, JSON.stringify(args) + "\\n");
const operation = args.slice(0, 2).join(" ");
let result = {};
if (operation === "terminal create") result = { terminal: { handle: "term_created" } };
else if (operation === "terminal split") result = { split: { handle: "term_split" } };
else if (operation === "terminal read") result = { terminal: { handle: "term_created", tail: ["ready", "__SUBAGENT_DONE_0__"] } };
else if (operation === "terminal send") result = { send: { handle: "term_created", accepted: true } };
else if (operation === "terminal close") result = { close: { handle: "term_created" } };
else if (operation === "terminal rename") result = { rename: { handle: "term_parent" } };
process.stdout.write(JSON.stringify({ ok: true, result }));
`;
    writeFileSync(executable, script);
    chmodSync(executable, 0o755);

    const saved = {
      ORCA_CLI_COMMAND: process.env.ORCA_CLI_COMMAND,
      ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE,
      ORCA_WORKTREE_ID: process.env.ORCA_WORKTREE_ID,
      ORCA_FAKE_LOG: process.env.ORCA_FAKE_LOG,
    };
    process.env.ORCA_CLI_COMMAND = executable;
    process.env.ORCA_TERMINAL_HANDLE = "term_parent";
    process.env.ORCA_WORKTREE_ID = "repo::/tmp/worktree";
    process.env.ORCA_FAKE_LOG = log;

    try {
      assert.equal(orcaAdapter.isAvailable(), true);
      const tab = orcaAdapter.createSurface("Scout", { detach: true });
      assert.equal(tab, "orca:tab:term_created");
      const pane = orcaAdapter.createSurfaceSplit("Worker", "down", tab);
      assert.equal(pane, "orca:pane:term_split");
      orcaAdapter.sendCommand(tab, "echo hello");
      orcaAdapter.sendEscape(tab);
      assert.equal(orcaAdapter.readScreen(tab, 20), "ready\n__SUBAGENT_DONE_0__");
      assert.equal(await orcaAdapter.readScreenAsync(tab, 20), "ready\n__SUBAGENT_DONE_0__");
      orcaAdapter.renameCurrentTab("Parent");
      orcaAdapter.closeSurface(pane);
      orcaAdapter.closeSurface(tab);

      const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
      assert.deepEqual(calls[0], [
        "terminal", "create", "--worktree", "id:repo::/tmp/worktree",
        "--title", "Scout", "--json",
      ]);
      assert.ok(calls.some((args) => args[0] === "terminal" && args[1] === "split"));
      assert.ok(calls.some((args) => args.includes("echo hello") && args.includes("--enter")));
      const escapeCall = calls.find((args) => args.includes("\x1b"));
      assert.equal(escapeCall?.find((arg) => arg === "\x1b")?.charCodeAt(0), 27);
      assert.ok(calls.some((args) => args.includes("term_split") && !args.includes("--tab")));
      assert.ok(calls.some((args) => args.includes("term_created") && args.includes("--tab")));
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
