/**
 * Orca terminal-surface adapter.
 *
 * `createSurface` opens a native Orca tab, while `createSurfaceSplit` opens a
 * pane in an existing tab. Orca's runtime-scoped terminal handles are wrapped
 * with the surface kind so cleanup can distinguish whole-tab closure from
 * pane-only closure. All interaction goes through Orca's public, version-matched
 * CLI rather than private runtime APIs.
 */

import { accessSync, constants } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import type { MuxAdapter, OrcaSurface, OrcaSurfaceKind } from "../types.ts";
import { hasCommand } from "../shell.ts";

const execFileAsync = promisify(execFile);

type OrcaEnvironment = Record<string, string | undefined>;

type OrcaCreateParams = {
  name: string;
  worktreeId?: string;
  detach: boolean;
};

type OrcaSplitParams = {
  handle: string;
  direction: "left" | "right" | "up" | "down";
};

export function resolveOrcaExecutable(env: OrcaEnvironment = process.env): string {
  const configured = env.ORCA_CLI_COMMAND?.trim();
  if (configured) return configured;
  if (env.ORCA_DEV_REPO_ROOT) return "orca-dev";
  return "orca";
}

function isExecutableAvailable(executable: string): boolean {
  if (executable.includes("/") || executable.includes("\\")) {
    try {
      accessSync(executable, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  return hasCommand(executable);
}

export function parseOrcaJson(value: string): unknown | null {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function isSuccessfulEnvelope(value: unknown): value is {
  ok: true;
  result: Record<string, unknown>;
} {
  if (!value || typeof value !== "object") return false;
  const record = value as { ok?: unknown; result?: unknown };
  return record.ok === true && !!record.result && typeof record.result === "object";
}

export function parseOrcaCreateResult(value: unknown): OrcaSurface | null {
  if (!isSuccessfulEnvelope(value)) return null;
  const terminal = value.result.terminal;
  if (!terminal || typeof terminal !== "object") return null;
  const handle = (terminal as { handle?: unknown }).handle;
  return typeof handle === "string" && handle.length > 0 ? { kind: "tab", handle } : null;
}

export function parseOrcaSplitResult(value: unknown): OrcaSurface | null {
  if (!isSuccessfulEnvelope(value)) return null;
  const split = value.result.split;
  if (!split || typeof split !== "object") return null;
  const handle = (split as { handle?: unknown }).handle;
  return typeof handle === "string" && handle.length > 0 ? { kind: "pane", handle } : null;
}

export function parseOrcaReadResult(value: unknown): string | null {
  if (!isSuccessfulEnvelope(value)) return null;
  const terminal = value.result.terminal;
  if (!terminal || typeof terminal !== "object") return null;
  const tail = (terminal as { tail?: unknown }).tail;
  if (!Array.isArray(tail) || !tail.every((line) => typeof line === "string")) return null;
  return tail.join("\n");
}

export function encodeOrcaSurface(kind: OrcaSurfaceKind, handle: string): string {
  return `orca:${kind}:${encodeURIComponent(handle)}`;
}

export function decodeOrcaSurface(surface: string): OrcaSurface | null {
  const match = surface.match(/^orca:(tab|pane):(.+)$/);
  if (!match) return null;
  try {
    const handle = decodeURIComponent(match[2]);
    return handle ? { kind: match[1] as OrcaSurfaceKind, handle } : null;
  } catch {
    return null;
  }
}

export function buildOrcaCreateArgs(params: OrcaCreateParams): string[] {
  const args = ["terminal", "create"];
  if (params.worktreeId) args.push("--worktree", `id:${params.worktreeId}`);
  args.push("--title", params.name);
  if (!params.detach) args.push("--focus");
  args.push("--json");
  return args;
}

export function buildOrcaSplitArgs(params: OrcaSplitParams): string[] {
  const axis = params.direction === "left" || params.direction === "right"
    ? "horizontal"
    : "vertical";
  return [
    "terminal", "split",
    "--terminal", params.handle,
    "--direction", axis,
    "--json",
  ];
}

export function buildOrcaCloseArgs(surface: OrcaSurface): string[] {
  const args = ["terminal", "close", "--terminal", surface.handle];
  if (surface.kind === "tab") args.push("--tab");
  args.push("--json");
  return args;
}

function runOrcaJson(args: readonly string[]): unknown {
  const executable = resolveOrcaExecutable();
  const stdout = execFileSync(executable, args as string[], { encoding: "utf8" }).trim();
  const parsed = parseOrcaJson(stdout);
  if (parsed === null) {
    throw new Error(`${executable} ${args.join(" ")} returned non-JSON output: ${stdout.slice(0, 200)}`);
  }
  return parsed;
}

async function runOrcaJsonAsync(args: readonly string[]): Promise<unknown> {
  const executable = resolveOrcaExecutable();
  const { stdout } = await execFileAsync(executable, args as string[], { encoding: "utf8" });
  const trimmed = stdout.trim();
  const parsed = parseOrcaJson(trimmed);
  if (parsed === null) {
    throw new Error(`${executable} ${args.join(" ")} returned non-JSON output: ${trimmed.slice(0, 200)}`);
  }
  return parsed;
}

function requireSurface(surface: string): OrcaSurface {
  const decoded = decodeOrcaSurface(surface);
  if (!decoded) {
    throw new Error(`orca adapter received non-orca surface: ${surface}`);
  }
  return decoded;
}

function requireParentHandle(): string {
  const handle = process.env.ORCA_TERMINAL_HANDLE;
  if (!handle) {
    throw new Error(
      "ORCA_TERMINAL_HANDLE is not set — pi must be running inside an Orca terminal to create surfaces.",
    );
  }
  return handle;
}

function parseRequiredSurface(
  response: unknown,
  parser: (value: unknown) => OrcaSurface | null,
  operation: string,
): OrcaSurface {
  const surface = parser(response);
  if (!surface) {
    throw new Error(`Unexpected Orca ${operation} response: ${JSON.stringify(response).slice(0, 200)}`);
  }
  return surface;
}

export const orcaAdapter: MuxAdapter = {
  name: "orca",

  isAvailable(): boolean {
    return !!process.env.ORCA_TERMINAL_HANDLE && isExecutableAvailable(resolveOrcaExecutable());
  },

  setupHint(): string {
    return "Start pi inside an Orca-managed terminal.";
  },

  createSurface(name: string, opts?: { detach?: boolean }): string {
    const response = runOrcaJson(buildOrcaCreateArgs({
      name,
      worktreeId: process.env.ORCA_WORKTREE_ID,
      detach: opts?.detach === true,
    }));
    const surface = parseRequiredSurface(response, parseOrcaCreateResult, "terminal create");
    return encodeOrcaSurface(surface.kind, surface.handle);
  },

  createSurfaceSplit(
    name: string,
    direction: "left" | "right" | "up" | "down",
    fromSurface?: string,
    opts?: { detach?: boolean },
  ): string {
    void name;
    void opts;
    const parentHandle = fromSurface
      ? requireSurface(fromSurface).handle
      : requireParentHandle();
    const response = runOrcaJson(buildOrcaSplitArgs({ handle: parentHandle, direction }));
    const surface = parseRequiredSurface(response, parseOrcaSplitResult, "terminal split");
    return encodeOrcaSurface(surface.kind, surface.handle);
  },

  closeSurface(surface: string): void {
    runOrcaJson(buildOrcaCloseArgs(requireSurface(surface)));
  },

  sendCommand(surface: string, command: string): void {
    const { handle } = requireSurface(surface);
    runOrcaJson([
      "terminal", "send",
      "--terminal", handle,
      "--text", command,
      "--enter",
      "--json",
    ]);
  },

  sendEscape(surface: string): void {
    const { handle } = requireSurface(surface);
    runOrcaJson([
      "terminal", "send",
      "--terminal", handle,
      "--text", "\x1b",
      "--json",
    ]);
  },

  readScreen(surface: string, lines = 50): string {
    const { handle } = requireSurface(surface);
    const response = runOrcaJson([
      "terminal", "read",
      "--terminal", handle,
      "--limit", String(Math.max(1, lines)),
      "--json",
    ]);
    const screen = parseOrcaReadResult(response);
    if (screen === null) {
      throw new Error(`Unexpected Orca terminal read response: ${JSON.stringify(response).slice(0, 200)}`);
    }
    return screen;
  },

  async readScreenAsync(surface: string, lines = 50): Promise<string> {
    const { handle } = requireSurface(surface);
    const response = await runOrcaJsonAsync([
      "terminal", "read",
      "--terminal", handle,
      "--limit", String(Math.max(1, lines)),
      "--json",
    ]);
    const screen = parseOrcaReadResult(response);
    if (screen === null) {
      throw new Error(`Unexpected Orca terminal read response: ${JSON.stringify(response).slice(0, 200)}`);
    }
    return screen;
  },

  renameCurrentTab(title: string): void {
    const handle = requireParentHandle();
    runOrcaJson(["terminal", "rename", "--terminal", handle, "--title", title, "--json"]);
  },

  renameWorkspace(title: string): void {
    // Orca worktree display names are durable user metadata, not transient
    // terminal decoration. Do not rename the worktree for a subagent session.
    void title;
  },
};
