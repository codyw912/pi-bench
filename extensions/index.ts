import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { DynamicBorder } from "@mariozechner/pi-coding-agent";
import type { Component, SelectItem, TUI } from "@mariozechner/pi-tui";
import { Container, matchesKey, SelectList, Text, truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

type BenchMode = "startup" | "suite";
type BenchProfileName = "quick" | "deep";
type SuiteCaseName = "command-noop" | "input-handled" | "input-transform";
type NotifyEvent = {
  type: "extension_ui_request";
  method: string;
  message?: string;
};

type BenchTarget = {
  label: string;
  loadSpec: string;
  key: string;
  sourceType: "package" | "extension";
  scope: "user" | "project";
};

type StartupStats = {
  label: string;
  loadSpec: string;
  meanMs: number;
  medianMs: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
  deltaMs: number;
};

type CaseStats = {
  meanMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  deltaMs: number;
};

type SuiteStats = {
  label: string;
  loadSpec: string;
  cases: Record<SuiteCaseName, CaseStats>;
};

type FailedTarget = {
  label: string;
  loadSpec: string;
  error: string;
};

type SettingsShape = {
  packages?: unknown;
  extensions?: unknown;
};

type ParsedBenchArgs = {
  action: "startup" | "suite" | "report" | "help";
  profile: BenchProfileName;
  customRuns: number | null;
  filter: string;
};

type BenchRunConfig = {
  warmups: number;
  runs: number;
  label: string;
};

type CombinedStartupInfo = {
  stats: StartupStats;
  sumOfIndividualDeltasMs: number;
};

type CombinedSuiteInfo = {
  stats: SuiteStats;
  sumOfIndividualDeltas: Record<SuiteCaseName, number>;
};

type StoredReport = {
  title: string;
  lines: string[];
  path: string;
};

type PendingNotify = {
  predicate: (event: NotifyEvent) => boolean;
  resolve: (event: NotifyEvent) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type ThemeLike = {
  fg: (name: string, text: string) => string;
  bold: (text: string) => string;
};

const BENCH_PROFILES = {
  quick: {
    startupWarmups: 1,
    startupRuns: 4,
    suiteWarmups: 1,
    suiteRuns: 8,
  },
  deep: {
    startupWarmups: 2,
    startupRuns: 12,
    suiteWarmups: 2,
    suiteRuns: 24,
  },
} satisfies Record<BenchProfileName, {
  startupWarmups: number;
  startupRuns: number;
  suiteWarmups: number;
  suiteRuns: number;
}>;
const CHILD_TIMEOUT_MS = 8000;
const PI_BIN = "pi";
const BENCH_STATUS_KEY = "pi-bench";
const READY_PREFIX = "__PI_BENCH_READY__:";
const NOOP_PREFIX = "__PI_BENCH_NOOP__:";
const HANDLED_PREFIX = "__PI_BENCH_HANDLED__:";
const FINAL_PREFIX = "__PI_BENCH_FINAL__:";
const TRANSFORM_PREFIX = "__PI_BENCH_TRANSFORM__:";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const harnessPath = join(packageRoot, "internal", "harness.ts");

let lastReport: StoredReport | null = null;

function nowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function average(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[middle - 1] + sorted[middle]) / 2;
  }
  return sorted[middle];
}

function percentile95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[index];
}

function formatMs(value: number): string {
  if (value >= 1000) return `${(value / 1000).toFixed(2)}s`;
  if (value >= 100) return `${value.toFixed(0)}ms`;
  if (value >= 10) return `${value.toFixed(1)}ms`;
  return `${value.toFixed(2)}ms`;
}

function formatDelta(value: number): string {
  const sign = value >= 0 ? "+" : "-";
  return `${sign}${formatMs(Math.abs(value))}`;
}

function formatTargetTitle(index: number, total: number, label: string): string {
  return `${String(index).padStart(String(total).length, " ")}/${total}  ${label}`;
}

type ColumnAlign = "left" | "right";

function alignColumns(
  rows: string[][],
  options: { gap?: number; aligns?: ColumnAlign[]; indent?: string } = {},
): string[] {
  const { gap = 2, aligns = [], indent = "" } = options;
  if (rows.length === 0) return [];

  const colCount = Math.max(...rows.map((r) => r.length));
  const widths: number[] = Array.from({ length: colCount }, () => 0);

  for (const row of rows) {
    for (let col = 0; col < row.length; col += 1) {
      widths[col] = Math.max(widths[col], row[col].length);
    }
  }

  const spacing = " ".repeat(gap);

  return rows.map((row) => {
    const cells: string[] = [];
    for (let col = 0; col < row.length; col += 1) {
      const value = row[col] ?? "";
      const align = aligns[col] ?? "right";
      cells.push(align === "right" ? value.padStart(widths[col]) : value.padEnd(widths[col]));
    }
    // Trim trailing whitespace from the joined line
    return `${indent}${cells.join(spacing)}`.trimEnd();
  });
}

const MAX_CUSTOM_RUNS = 500;

function inferWarmups(runs: number): number {
  if (runs <= 8) return 1;
  if (runs <= 16) return 2;
  return 3;
}

function resolveRunConfig(parsed: ParsedBenchArgs, mode: BenchMode): BenchRunConfig {
  if (parsed.customRuns !== null) {
    const runs = parsed.customRuns;
    const warmups = inferWarmups(runs);
    return { warmups, runs, label: `custom ${runs}` };
  }
  const config = BENCH_PROFILES[parsed.profile];
  if (mode === "startup") {
    return { warmups: config.startupWarmups, runs: config.startupRuns, label: parsed.profile };
  }
  return { warmups: config.suiteWarmups, runs: config.suiteRuns, label: parsed.profile };
}

function configSummary(config: BenchRunConfig, mode: BenchMode): string {
  const perWhat = mode === "startup" ? "per target" : "per target case";
  return `${config.label}  ${config.warmups} warmup${config.warmups !== 1 ? "s" : ""} + ${config.runs} measured runs ${perWhat}`;
}

class ReportViewer implements Component {
  private scrollOffset = 0;
  private readonly maxVisibleLines = 20;

  constructor(
    private readonly tui: TUI,
    private readonly theme: ThemeLike,
    private readonly title: string,
    private readonly lines: string[],
    private readonly onClose: () => void,
  ) {}

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") {
      this.onClose();
      return;
    }

    if (matchesKey(data, "up") || data === "k") {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "down") || data === "j") {
      this.scrollOffset = Math.min(this.maxScrollOffset(), this.scrollOffset + 1);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "pageup")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - this.maxVisibleLines);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "pagedown")) {
      this.scrollOffset = Math.min(this.maxScrollOffset(), this.scrollOffset + this.maxVisibleLines);
      this.tui.requestRender();
    }
  }

  render(width: number): string[] {
    const innerWidth = Math.max(20, width - 2);
    const padLine = (text: string) => truncateToWidth(text, innerWidth, "...", true).padEnd(innerWidth, " ");
    const border = (char: string) => this.theme.fg("border", char);
    const result: string[] = [];
    const title = truncateToWidth(` ${this.title} `, innerWidth);
    const titlePad = Math.max(0, innerWidth - visibleWidth(title));

    result.push(border("╭") + this.theme.fg("accent", this.theme.bold(title)) + border("─".repeat(titlePad) + "╮"));

    const visibleLines = this.lines.slice(this.scrollOffset, this.scrollOffset + this.maxVisibleLines);
    const above = this.scrollOffset;
    const below = Math.max(0, this.lines.length - this.maxVisibleLines - this.scrollOffset);
    const scrollInfo = above > 0 || below > 0 ? `scroll  ↑${above} ↓${below}` : "scroll  complete";
    result.push(border("│") + padLine(` ${this.theme.fg("dim", scrollInfo)}`) + border("│"));
    result.push(border("│") + padLine("") + border("│"));

    for (const line of visibleLines) {
      result.push(border("│") + padLine(` ${line}`) + border("│"));
    }

    for (let index = visibleLines.length; index < this.maxVisibleLines; index += 1) {
      result.push(border("│") + padLine("") + border("│"));
    }

    result.push(border("│") + padLine("") + border("│"));
    result.push(border("│") + padLine(` ${this.theme.fg("dim", "↑↓/j k scroll  •  PgUp/PgDn jump  •  q/esc close")}`) + border("│"));
    result.push(border("╰") + border("─".repeat(innerWidth)) + border("╯"));
    return result;
  }

  invalidate(): void {}

  private maxScrollOffset(): number {
    return Math.max(0, this.lines.length - this.maxVisibleLines);
  }
}

function compactPath(path: string): string {
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

function reportDirectory(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  return join(agentDir, "bench-reports");
}

function reportTimestamp(): string {
  return new Date().toISOString().replace(/[:]/g, "-").replace(/\.\d{3}Z$/, "Z");
}

function createReportPath(mode: BenchMode, label: string): string {
  const dir = reportDirectory();
  mkdirSync(dir, { recursive: true });
  const safeLabel = label.replace(/\s+/g, "-");
  return join(dir, `${reportTimestamp()}-${mode}-${safeLabel}.txt`);
}

function isInteractiveTty(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function isLocalPathSpec(spec: string): boolean {
  return spec.startsWith("/") || spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("~/");
}

function expandHome(path: string): string {
  if (!path.startsWith("~/")) return path;
  return join(homedir(), path.slice(2));
}

function ensureArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function readJsonFile(path: string): SettingsShape | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SettingsShape;
  } catch {
    return null;
  }
}

function discoverExtensionFiles(dir: string, scope: "user" | "project"): BenchTarget[] {
  if (!existsSync(dir)) return [];

  const targets: BenchTarget[] = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isFile() && [".ts", ".js"].includes(extname(entry.name))) {
      targets.push({
        label: compactPath(fullPath),
        loadSpec: fullPath,
        key: fullPath,
        sourceType: "extension",
        scope,
      });
      continue;
    }

    if (entry.isDirectory()) {
      for (const indexName of ["index.ts", "index.js"]) {
        const indexPath = join(fullPath, indexName);
        if (existsSync(indexPath) && statSync(indexPath).isFile()) {
          targets.push({
            label: compactPath(fullPath),
            loadSpec: fullPath,
            key: fullPath,
            sourceType: "extension",
            scope,
          });
          break;
        }
      }
    }
  }

  return targets;
}

function parsePiListOutput(output: string): Map<string, string> {
  const mapping = new Map<string, string>();
  let currentSource: string | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, "    ");
    if (line.startsWith("  ") && !line.startsWith("    ")) {
      currentSource = line.trim();
      continue;
    }

    if (line.startsWith("    ") && currentSource) {
      mapping.set(currentSource, line.trim());
      currentSource = null;
    }
  }

  return mapping;
}

async function getInstalledPackagePaths(pi: ExtensionAPI): Promise<Map<string, string>> {
  const result = await pi.exec(PI_BIN, ["list"], { timeout: CHILD_TIMEOUT_MS });
  if (result.code !== 0) return new Map();
  return parsePiListOutput(result.stdout);
}

function resolveConfiguredPath(spec: string, settingsDir: string): string {
  return isLocalPathSpec(spec) ? resolve(settingsDir, expandHome(spec)) : spec;
}

async function discoverTargets(pi: ExtensionAPI, cwd: string): Promise<BenchTarget[]> {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const userSettingsPath = join(agentDir, "settings.json");
  const projectSettingsPath = join(cwd, ".pi", "settings.json");
  const packagePaths = await getInstalledPackagePaths(pi);
  const targets: BenchTarget[] = [];

  const pushTarget = (target: BenchTarget): void => {
    targets.push(target);
  };

  const userSettings = readJsonFile(userSettingsPath);
  for (const spec of ensureArray(userSettings?.packages)) {
    const installedPath = packagePaths.get(spec);
    if (!installedPath) continue;
    pushTarget({
      label: spec,
      loadSpec: installedPath,
      key: installedPath,
      sourceType: "package",
      scope: "user",
    });
  }
  for (const spec of ensureArray(userSettings?.extensions)) {
    const resolved = resolveConfiguredPath(spec, dirname(userSettingsPath));
    pushTarget({
      label: compactPath(resolved),
      loadSpec: resolved,
      key: resolved,
      sourceType: "extension",
      scope: "user",
    });
  }

  const projectSettings = readJsonFile(projectSettingsPath);
  for (const spec of ensureArray(projectSettings?.packages)) {
    const installedPath = packagePaths.get(spec) ?? resolveConfiguredPath(spec, dirname(projectSettingsPath));
    pushTarget({
      label: spec,
      loadSpec: installedPath,
      key: installedPath,
      sourceType: "package",
      scope: "project",
    });
  }
  for (const spec of ensureArray(projectSettings?.extensions)) {
    const resolved = resolveConfiguredPath(spec, dirname(projectSettingsPath));
    pushTarget({
      label: compactPath(resolved),
      loadSpec: resolved,
      key: resolved,
      sourceType: "extension",
      scope: "project",
    });
  }

  for (const target of discoverExtensionFiles(join(agentDir, "extensions"), "user")) {
    pushTarget(target);
  }
  for (const target of discoverExtensionFiles(join(cwd, ".pi", "extensions"), "project")) {
    pushTarget(target);
  }

  const deduped = new Map<string, BenchTarget>();
  for (const target of targets) {
    if (!existsSync(target.loadSpec) && isLocalPathSpec(target.loadSpec)) continue;
    if (!deduped.has(target.key)) deduped.set(target.key, target);
  }

  return [...deduped.values()].sort((a, b) => a.label.localeCompare(b.label));
}

function filterTargets(targets: BenchTarget[], filter: string): BenchTarget[] {
  if (!filter.trim()) return targets;
  const query = filter.trim().toLowerCase();
  return targets.filter((target) => {
    return target.label.toLowerCase().includes(query) || target.loadSpec.toLowerCase().includes(query);
  });
}

function parseBenchArgs(args: string): ParsedBenchArgs {
  const trimmed = args.trim();
  if (!trimmed) return { action: "help", profile: "quick", customRuns: null, filter: "" };

  const [action, ...rest] = trimmed.split(/\s+/);
  let profile: BenchProfileName = "quick";
  let customRuns: number | null = null;
  const remaining = [...rest];

  if (remaining[0] === "deep" || remaining[0] === "--deep") {
    profile = "deep";
    remaining.shift();
  } else if (remaining[0] === "quick" || remaining[0] === "--quick") {
    profile = "quick";
    remaining.shift();
  } else if (remaining[0] && /^\d+$/.test(remaining[0])) {
    const n = parseInt(remaining[0], 10);
    if (n >= 1 && n <= MAX_CUSTOM_RUNS) {
      customRuns = n;
      remaining.shift();
    }
  }

  const filter = remaining.join(" ").trim();
  if (action === "startup" || action === "suite" || action === "report") {
    return { action, profile, customRuns, filter };
  }
  return { action: "help", profile: "quick", customRuns: null, filter: "" };
}

class RpcChild {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pendingResponses = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly pendingNotifies = new Set<PendingNotify>();
  private buffer = "";
  private stderrBuffer = "";
  private readonly exitPromise: Promise<void>;
  private exitResolved = false;

  constructor(loadSpec?: string | string[]) {
    const args = [
      "--mode",
      "rpc",
      "--offline",
      "--no-session",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-extensions",
    ];

    if (loadSpec) {
      const specs = Array.isArray(loadSpec) ? loadSpec : [loadSpec];
      for (const spec of specs) {
        args.push("-e", spec);
      }
    }
    args.push("-e", harnessPath);

    this.child = spawn(PI_BIN, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PI_BENCH_CHILD: "1",
      },
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrBuffer += chunk;
    });

    this.exitPromise = new Promise((resolve, reject) => {
      this.child.on("exit", (code, signal) => {
        this.exitResolved = true;
        for (const pending of this.pendingResponses.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error(`pi child exited early (${code ?? "null"}, ${signal ?? "no-signal"})`));
        }
        this.pendingResponses.clear();

        for (const pending of this.pendingNotifies) {
          clearTimeout(pending.timer);
          pending.reject(new Error(`pi child exited early (${code ?? "null"}, ${signal ?? "no-signal"})`));
        }
        this.pendingNotifies.clear();
        resolve();
      });
      this.child.on("error", reject);
    });
  }

  private handleStdout(chunk: string): void {
    this.buffer += chunk;
    while (true) {
      const newlineIndex = this.buffer.indexOf("\n");
      if (newlineIndex === -1) return;
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (!line) continue;

      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }

      if (event.type === "response" && event.id && this.pendingResponses.has(event.id)) {
        const pending = this.pendingResponses.get(event.id)!;
        this.pendingResponses.delete(event.id);
        clearTimeout(pending.timer);
        if (event.success === false) {
          pending.reject(new Error(event.error ?? `RPC command failed: ${event.command ?? event.id}`));
        } else {
          pending.resolve(event);
        }
        continue;
      }

      if (event.type === "extension_ui_request" && event.method === "notify") {
        for (const pending of [...this.pendingNotifies]) {
          if (!pending.predicate(event as NotifyEvent)) continue;
          this.pendingNotifies.delete(pending);
          clearTimeout(pending.timer);
          pending.resolve(event as NotifyEvent);
        }
      }
    }
  }

  send(command: Record<string, unknown>, timeoutMs = CHILD_TIMEOUT_MS): Promise<any> {
    if (this.exitResolved) {
      return Promise.reject(new Error("pi child already exited"));
    }

    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingResponses.delete(id);
        reject(new Error(`RPC timeout for ${String(command.type)}`));
      }, timeoutMs);
      this.pendingResponses.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    });
  }

  waitForNotify(predicate: (event: NotifyEvent) => boolean, timeoutMs = CHILD_TIMEOUT_MS): Promise<NotifyEvent> {
    if (this.exitResolved) {
      return Promise.reject(new Error("pi child already exited"));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingNotifies.delete(pending);
        reject(new Error("Timed out waiting for benchmark marker"));
      }, timeoutMs);
      const pending: PendingNotify = { predicate, resolve, reject, timer };
      this.pendingNotifies.add(pending);
    });
  }

  async prompt(message: string, timeoutMs = CHILD_TIMEOUT_MS): Promise<void> {
    await this.send({ type: "prompt", message }, timeoutMs);
  }

  throwIfStderr(): void {
    const stderr = this.stderrBuffer.trim();
    if (!stderr) return;

    const firstLine = stderr.split(/\r?\n/, 1)[0].trim();
    throw new Error(firstLine || "pi child wrote to stderr");
  }

  async close(): Promise<void> {
    if (this.exitResolved) {
      await this.exitPromise;
      return;
    }

    try {
      await this.prompt("/pi-bench-exit", 2000);
      await Promise.race([
        this.exitPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch {
      // fall through to forced termination
    }

    if (!this.exitResolved) {
      this.child.kill("SIGTERM");
      await Promise.race([
        this.exitPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
      ]);
    }

    if (!this.exitResolved) {
      this.child.kill("SIGKILL");
      await this.exitPromise;
    }
  }
}

async function measureStartupOnce(loadSpec?: string | string[]): Promise<number> {
  const token = randomUUID();
  const child = new RpcChild(loadSpec);
  const start = nowMs();
  try {
    const notifyPromise = child.waitForNotify((event) => event.message === `${READY_PREFIX}${token}`);
    await child.prompt(`/pi-bench-ready ${token}`);
    await notifyPromise;
    child.throwIfStderr();
    return nowMs() - start;
  } finally {
    await child.close();
  }
}

async function benchmarkStartup(loadSpec: string | string[] | undefined, warmups: number, runs: number): Promise<{ meanMs: number; medianMs: number; p95Ms: number; minMs: number; maxMs: number; samples: number[] }> {
  const samples: number[] = [];
  for (let index = 0; index < warmups + runs; index += 1) {
    const duration = await measureStartupOnce(loadSpec);
    if (index >= warmups) samples.push(duration);
  }
  return {
    meanMs: average(samples),
    medianMs: median(samples),
    p95Ms: percentile95(samples),
    minMs: Math.min(...samples),
    maxMs: Math.max(...samples),
    samples,
  };
}

function suiteMessage(caseName: SuiteCaseName, token: string): string {
  switch (caseName) {
    case "command-noop":
      return `/pi-bench-noop ${token}`;
    case "input-handled":
      return `${HANDLED_PREFIX}${token}`;
    case "input-transform":
      return `${TRANSFORM_PREFIX}${token}`;
  }
}

function suiteMarker(caseName: SuiteCaseName, token: string): string {
  switch (caseName) {
    case "command-noop":
      return `${NOOP_PREFIX}${token}`;
    case "input-handled":
      return `${HANDLED_PREFIX}${token}`;
    case "input-transform":
      return `${FINAL_PREFIX}${token}`;
  }
}

async function measureSuiteCase(child: RpcChild, caseName: SuiteCaseName, warmups: number, runs: number): Promise<{ meanMs: number; medianMs: number; p95Ms: number; maxMs: number; samples: number[] }> {
  const samples: number[] = [];

  for (let index = 0; index < warmups + runs; index += 1) {
    const token = randomUUID();
    const notifyPromise = child.waitForNotify((event) => event.message === suiteMarker(caseName, token));
    const start = nowMs();
    await child.prompt(suiteMessage(caseName, token));
    await notifyPromise;
    const duration = nowMs() - start;
    if (index >= warmups) samples.push(duration);
  }

  return {
    meanMs: average(samples),
    medianMs: median(samples),
    p95Ms: percentile95(samples),
    maxMs: Math.max(...samples),
    samples,
  };
}

async function benchmarkSuite(loadSpec: string | string[] | undefined, warmups: number, runs: number): Promise<Record<SuiteCaseName, { meanMs: number; medianMs: number; p95Ms: number; maxMs: number; samples: number[] }>> {
  const child = new RpcChild(loadSpec);
  try {
    const readyToken = randomUUID();
    const readyPromise = child.waitForNotify((event) => event.message === `${READY_PREFIX}${readyToken}`);
    await child.prompt(`/pi-bench-ready ${readyToken}`);
    await readyPromise;
    child.throwIfStderr();

    const results = {
      "command-noop": await measureSuiteCase(child, "command-noop", warmups, runs),
      "input-handled": await measureSuiteCase(child, "input-handled", warmups, runs),
      "input-transform": await measureSuiteCase(child, "input-transform", warmups, runs),
    };
    child.throwIfStderr();
    return results;
  } finally {
    await child.close();
  }
}

function startupReportLines(
  baseline: { meanMs: number; medianMs: number; p95Ms: number; minMs: number; maxMs: number },
  results: StartupStats[],
  failures: FailedTarget[],
  combined: CombinedStartupInfo | null,
  filter: string,
  runConfig: BenchRunConfig,
): string[] {
  const heading = filter ? `Pi Bench Startup (${filter})` : "Pi Bench Startup";

  // Build table rows: [label, mean, median, p95, min, max, delta]
  const header = ["", "mean", "median", "p95", "min", "max", "delta"];
  const tableRows: string[][] = [header];

  tableRows.push(["Baseline", formatMs(baseline.meanMs), formatMs(baseline.medianMs), formatMs(baseline.p95Ms), formatMs(baseline.minMs), formatMs(baseline.maxMs), ""]);

  for (const result of results) {
    tableRows.push([result.label, formatMs(result.meanMs), formatMs(result.medianMs), formatMs(result.p95Ms), formatMs(result.minMs), formatMs(result.maxMs), formatDelta(result.deltaMs)]);
  }

  if (combined) {
    tableRows.push([]);
    tableRows.push(["Combined (all)", formatMs(combined.stats.meanMs), formatMs(combined.stats.medianMs), formatMs(combined.stats.p95Ms), formatMs(combined.stats.minMs), formatMs(combined.stats.maxMs), formatDelta(combined.stats.deltaMs)]);
    tableRows.push(["  Σ individual deltas", "", "", "", "", "", formatDelta(combined.sumOfIndividualDeltasMs)]);
  }

  const aligns: ColumnAlign[] = ["left", "right", "right", "right", "right", "right", "right"];
  const table = alignColumns(tableRows, { gap: 2, aligns, indent: "  " });

  const lines = [heading, "", configSummary(runConfig, "startup"), "", ...table, ""];
  return appendFailures(lines, failures);
}

function suiteReportLines(
  baseline: Record<SuiteCaseName, { meanMs: number; medianMs: number; p95Ms: number; maxMs: number }>,
  results: SuiteStats[],
  failures: FailedTarget[],
  combined: CombinedSuiteInfo | null,
  filter: string,
  runConfig: BenchRunConfig,
): string[] {
  const heading = filter ? `Pi Bench Suite (${filter})` : "Pi Bench Suite";
  const caseNames: SuiteCaseName[] = ["command-noop", "input-handled", "input-transform"];

  // Baseline table: [case, mean, median, p95, max]
  const baselineHeader = ["", "mean", "median", "p95", "max"];
  const baselineRows: string[][] = [baselineHeader];
  for (const cn of caseNames) {
    const s = baseline[cn];
    baselineRows.push([cn, formatMs(s.meanMs), formatMs(s.medianMs), formatMs(s.p95Ms), formatMs(s.maxMs)]);
  }
  const baselineAligns: ColumnAlign[] = ["left", "right", "right", "right", "right"];
  const baselineTable = alignColumns(baselineRows, { gap: 2, aligns: baselineAligns, indent: "  " });

  // Target table: [label/case, mean, delta, median, p95, max]
  const targetHeader = ["", "mean", "delta", "median", "p95", "max"];
  const targetRows: string[][] = [targetHeader];

  for (const result of results) {
    targetRows.push([]);
    targetRows.push([result.label]);
    for (const cn of caseNames) {
      const s = result.cases[cn];
      targetRows.push(["  " + cn, formatMs(s.meanMs), formatDelta(s.deltaMs), formatMs(s.medianMs), formatMs(s.p95Ms), formatMs(s.maxMs)]);
    }
  }

  if (combined) {
    targetRows.push([]);
    targetRows.push(["Combined (all)"]);
    for (const cn of caseNames) {
      const s = combined.stats.cases[cn];
      const sumDelta = combined.sumOfIndividualDeltas[cn];
      targetRows.push(["  " + cn, formatMs(s.meanMs), formatDelta(s.deltaMs), formatMs(s.medianMs), formatMs(s.p95Ms), formatMs(s.maxMs)]);
      targetRows.push(["    Σ individual deltas", "", formatDelta(sumDelta), "", "", ""]);
    }
  }

  const targetAligns: ColumnAlign[] = ["left", "right", "right", "right", "right", "right"];
  const targetTable = alignColumns(targetRows, { gap: 2, aligns: targetAligns, indent: "  " });

  const lines = [
    heading, "",
    configSummary(runConfig, "suite"), "",
    "Baseline",
    ...baselineTable, "",
    ...targetTable, "",
  ];
  return appendFailures(lines, failures);
}

function finalizeReportLines(lines: string[], reportPath: string): string[] {
  return [
    ...lines,
    `saved  ${compactPath(reportPath)}`,
  ];
}

function benchErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message.split(/\r?\n/, 1)[0].trim();
  }

  if (typeof error === "string") {
    return error.split(/\r?\n/, 1)[0].trim();
  }

  return "Unknown benchmark failure";
}

function appendFailures(lines: string[], failures: FailedTarget[]): string[] {
  if (failures.length === 0) return lines;

  const nextLines = [...lines, "Failures", ""];
  for (const [index, failure] of failures.entries()) {
    nextLines.push(formatTargetTitle(index + 1, failures.length, failure.label));
    nextLines.push(`  error       ${failure.error}`);
    nextLines.push("");
  }
  return nextLines;
}

function persistReport(title: string, lines: string[], path: string): void {
  lastReport = { title, lines, path };
}

async function showFullReport(ctx: any): Promise<void> {
  if (!lastReport) {
    ctx.ui.notify("No benchmark report yet. Run /bench startup or /bench suite first.", "info");
    return;
  }

  if (ctx.hasUI && isInteractiveTty()) {
    await ctx.ui.custom<void>((tui, theme, _kb, done) => {
      return new ReportViewer(tui, theme, lastReport.title, lastReport.lines, () => done(undefined));
    });
    return;
  }

  ctx.ui.notify(`Full report: ${compactPath(lastReport.path)}`, "info");
}

function helpLines(): string[] {
  return [
    "Pi Bench",
    "",
    "/bench                                        interactive menu",
    `/bench startup [quick|deep|1-${MAX_CUSTOM_RUNS}] [filter]  benchmark startup overhead per extension`,
    `/bench suite [quick|deep|1-${MAX_CUSTOM_RUNS}] [filter]    run model-free command and input benchmarks`,
    "/bench report                                  show the latest benchmark report",
  ];
}

async function showBenchMenu(ctx: any): Promise<ParsedBenchArgs | null> {
  const items: SelectItem[] = [
    { value: "startup:quick", label: "Startup (quick)", description: `${BENCH_PROFILES.quick.startupWarmups} warmup + ${BENCH_PROFILES.quick.startupRuns} measured runs per target` },
    { value: "startup:deep", label: "Startup (deep)", description: `${BENCH_PROFILES.deep.startupWarmups} warmups + ${BENCH_PROFILES.deep.startupRuns} measured runs per target` },
    { value: "suite:quick", label: "Suite (quick)", description: `${BENCH_PROFILES.quick.suiteWarmups} warmup + ${BENCH_PROFILES.quick.suiteRuns} measured runs per case` },
    { value: "suite:deep", label: "Suite (deep)", description: `${BENCH_PROFILES.deep.suiteWarmups} warmups + ${BENCH_PROFILES.deep.suiteRuns} measured runs per case` },
    { value: "report:", label: "View last report", description: "Reopen the most recent benchmark report" },
  ];

  const result = await ctx.ui.custom<string | null>((tui: any, theme: any, _kb: any, done: (result: string | null) => void) => {
    const container = new Container();
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
    container.addChild(new Text(theme.fg("accent", theme.bold(" Pi Bench")), 1, 0));

    const selectList = new SelectList(items, items.length, {
      selectedPrefix: (t: string) => theme.fg("accent", t),
      selectedText: (t: string) => theme.fg("accent", t),
      description: (t: string) => theme.fg("muted", t),
      scrollInfo: (t: string) => theme.fg("dim", t),
      noMatch: (t: string) => theme.fg("warning", t),
    });
    selectList.onSelect = (item: SelectItem) => done(item.value);
    selectList.onCancel = () => done(null);
    container.addChild(selectList);

    container.addChild(new Text(theme.fg("dim", " ↑↓ navigate • enter select • esc cancel"), 1, 0));
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));

    return {
      render: (w: number) => container.render(w),
      invalidate: () => container.invalidate(),
      handleInput: (data: string) => {
        if (data === "j") selectList.handleInput("\x1b[B");
        else if (data === "k") selectList.handleInput("\x1b[A");
        else selectList.handleInput(data);
        tui.requestRender();
      },
    };
  });

  if (!result) return null;

  const [action, profile] = result.split(":");
  if (action === "report") return { action: "report", profile: "quick", customRuns: null, filter: "" };
  return {
    action: action as "startup" | "suite",
    profile: (profile || "quick") as BenchProfileName,
    customRuns: null,
    filter: "",
  };
}

export default function piBench(pi: ExtensionAPI) {
  pi.registerCommand("bench", {
    description: "Benchmark Pi extensions in isolated child sessions",
    handler: async (args, ctx) => {
      let parsed = parseBenchArgs(args);

      if (parsed.action === "help") {
        if (ctx.hasUI && isInteractiveTty()) {
          const choice = await showBenchMenu(ctx);
          if (!choice) return;
          parsed = choice;
        } else {
          ctx.ui.notify(helpLines().join("\n"), "info");
          return;
        }
      }

      if (parsed.action === "report") {
        await showFullReport(ctx);
        return;
      }

      const allTargets = await discoverTargets(pi, ctx.cwd);
      const targets = filterTargets(allTargets, parsed.filter);
      if (targets.length === 0) {
        ctx.ui.notify(parsed.filter ? `No benchmark targets matched '${parsed.filter}'.` : "No benchmark targets discovered.", "warning");
        return;
      }

      const mode = parsed.action as BenchMode;
      const runConfig = resolveRunConfig(parsed, mode);
      ctx.ui.setStatus(BENCH_STATUS_KEY, `Running ${runConfig.label} ${mode} benchmark for ${targets.length} target(s)...`);

      if (runConfig.runs > 50) {
        ctx.ui.notify(`Running ${runConfig.runs} measured runs per target — this may take a while.`, "info");
      }

      try {
        if (mode === "startup") {
          const baseline = await benchmarkStartup(undefined, runConfig.warmups, runConfig.runs);
          const results: StartupStats[] = [];
          const failures: FailedTarget[] = [];

          for (const [index, target] of targets.entries()) {
            ctx.ui.setStatus(BENCH_STATUS_KEY, `${runConfig.label} startup ${index + 1}/${targets.length}: ${target.label}`);
            try {
              const stats = await benchmarkStartup(target.loadSpec, runConfig.warmups, runConfig.runs);
              results.push({
                label: target.label,
                loadSpec: target.loadSpec,
                meanMs: stats.meanMs,
                medianMs: stats.medianMs,
                p95Ms: stats.p95Ms,
                minMs: stats.minMs,
                maxMs: stats.maxMs,
                deltaMs: stats.meanMs - baseline.meanMs,
              });
            } catch (error) {
              failures.push({
                label: target.label,
                loadSpec: target.loadSpec,
                error: benchErrorMessage(error),
              });
            }
          }

          let combinedStartup: CombinedStartupInfo | null = null;
          if (results.length > 1) {
            ctx.ui.setStatus(BENCH_STATUS_KEY, `${runConfig.label} startup: combined (all ${targets.length} extensions)`);
            try {
              const allSpecs = targets.map((t) => t.loadSpec);
              const combinedStats = await benchmarkStartup(allSpecs, runConfig.warmups, runConfig.runs);
              const sumOfDeltas = results.reduce((sum, r) => sum + r.deltaMs, 0);
              combinedStartup = {
                stats: {
                  label: `Combined (all ${targets.length} extensions)`,
                  loadSpec: "",
                  meanMs: combinedStats.meanMs,
                  medianMs: combinedStats.medianMs,
                  p95Ms: combinedStats.p95Ms,
                  minMs: combinedStats.minMs,
                  maxMs: combinedStats.maxMs,
                  deltaMs: combinedStats.meanMs - baseline.meanMs,
                },
                sumOfIndividualDeltasMs: sumOfDeltas,
              };
            } catch {
              // Combined measurement failed — individual results are still useful
            }
          }

          results.sort((a, b) => b.deltaMs - a.deltaMs);
          const rawLines = startupReportLines(baseline, results, failures, combinedStartup, parsed.filter, runConfig);
          const path = createReportPath("startup", runConfig.label);
          const lines = finalizeReportLines(rawLines, path);
          writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
          persistReport(lines[0], lines, path);
          const successCount = results.length;
          const failureCount = failures.length;
          ctx.ui.notify(`Startup benchmark finished: ${successCount} passed, ${failureCount} failed. Saved to ${compactPath(path)}.`, failureCount > 0 ? "warning" : "info");
          await showFullReport(ctx);
          return;
        }

        const baseline = await benchmarkSuite(undefined, runConfig.warmups, runConfig.runs);
        const results: SuiteStats[] = [];
        const failures: FailedTarget[] = [];

        for (const [index, target] of targets.entries()) {
          ctx.ui.setStatus(BENCH_STATUS_KEY, `${runConfig.label} suite ${index + 1}/${targets.length}: ${target.label}`);
          try {
            const stats = await benchmarkSuite(target.loadSpec, runConfig.warmups, runConfig.runs);
            results.push({
              label: target.label,
              loadSpec: target.loadSpec,
              cases: {
                "command-noop": {
                  meanMs: stats["command-noop"].meanMs,
                  medianMs: stats["command-noop"].medianMs,
                  p95Ms: stats["command-noop"].p95Ms,
                  maxMs: stats["command-noop"].maxMs,
                  deltaMs: stats["command-noop"].meanMs - baseline["command-noop"].meanMs,
                },
                "input-handled": {
                  meanMs: stats["input-handled"].meanMs,
                  medianMs: stats["input-handled"].medianMs,
                  p95Ms: stats["input-handled"].p95Ms,
                  maxMs: stats["input-handled"].maxMs,
                  deltaMs: stats["input-handled"].meanMs - baseline["input-handled"].meanMs,
                },
                "input-transform": {
                  meanMs: stats["input-transform"].meanMs,
                  medianMs: stats["input-transform"].medianMs,
                  p95Ms: stats["input-transform"].p95Ms,
                  maxMs: stats["input-transform"].maxMs,
                  deltaMs: stats["input-transform"].meanMs - baseline["input-transform"].meanMs,
                },
              },
            });
          } catch (error) {
            failures.push({
              label: target.label,
              loadSpec: target.loadSpec,
              error: benchErrorMessage(error),
            });
          }
        }

        let combinedSuite: CombinedSuiteInfo | null = null;
        if (results.length > 1) {
          ctx.ui.setStatus(BENCH_STATUS_KEY, `${runConfig.label} suite: combined (all ${targets.length} extensions)`);
          try {
            const allSpecs = targets.map((t) => t.loadSpec);
            const combinedStats = await benchmarkSuite(allSpecs, runConfig.warmups, runConfig.runs);
            const caseNames: SuiteCaseName[] = ["command-noop", "input-handled", "input-transform"];
            const sumOfDeltas = {} as Record<SuiteCaseName, number>;
            const cases = {} as Record<SuiteCaseName, CaseStats>;
            for (const cn of caseNames) {
              sumOfDeltas[cn] = results.reduce((sum, r) => sum + r.cases[cn].deltaMs, 0);
              cases[cn] = {
                meanMs: combinedStats[cn].meanMs,
                medianMs: combinedStats[cn].medianMs,
                p95Ms: combinedStats[cn].p95Ms,
                maxMs: combinedStats[cn].maxMs,
                deltaMs: combinedStats[cn].meanMs - baseline[cn].meanMs,
              };
            }
            combinedSuite = {
              stats: {
                label: `Combined (all ${targets.length} extensions)`,
                loadSpec: "",
                cases,
              },
              sumOfIndividualDeltas: sumOfDeltas,
            };
          } catch {
            // Combined measurement failed — individual results are still useful
          }
        }

        results.sort((a, b) => b.cases["input-transform"].deltaMs - a.cases["input-transform"].deltaMs);
        const rawLines = suiteReportLines(
          {
            "command-noop": {
              meanMs: baseline["command-noop"].meanMs,
              medianMs: baseline["command-noop"].medianMs,
              p95Ms: baseline["command-noop"].p95Ms,
              maxMs: baseline["command-noop"].maxMs,
            },
            "input-handled": {
              meanMs: baseline["input-handled"].meanMs,
              medianMs: baseline["input-handled"].medianMs,
              p95Ms: baseline["input-handled"].p95Ms,
              maxMs: baseline["input-handled"].maxMs,
            },
            "input-transform": {
              meanMs: baseline["input-transform"].meanMs,
              medianMs: baseline["input-transform"].medianMs,
              p95Ms: baseline["input-transform"].p95Ms,
              maxMs: baseline["input-transform"].maxMs,
            },
          },
          results,
          failures,
          combinedSuite,
          parsed.filter,
          runConfig,
        );
        const path = createReportPath("suite", runConfig.label);
        const lines = finalizeReportLines(rawLines, path);
        writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
        persistReport(lines[0], lines, path);
        const successCount = results.length;
        const failureCount = failures.length;
        ctx.ui.notify(`Suite benchmark finished: ${successCount} passed, ${failureCount} failed. Saved to ${compactPath(path)}.`, failureCount > 0 ? "warning" : "info");
        await showFullReport(ctx);
      } finally {
        ctx.ui.setStatus(BENCH_STATUS_KEY, undefined);
      }
    },
  });
}
