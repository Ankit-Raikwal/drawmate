// Runs Google's Antigravity CLI (`agy`) in print mode. agy signs in with the user's Google account and runs on
// their Google AI plan, and Google's Antigravity FAQ allows calling it as a tool from another agent. We only hand
// it one task per call (never use it as a raw model proxy), from an empty work folder so it does not spend quota
// reading the user's project.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./config.js";
import { BridgeError, BusyError, killTree, QuotaError, UnavailableError } from "./util.js";

const IS_WIN = process.platform === "win32";
export const EXE = IS_WIN ? "agy.exe" : "agy";

export const dataDir = () => process.env.AGY_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity-cli");
const WORK_DIR = path.join(os.tmpdir(), "claude-gemini-bridge", "work");
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;

/** Google's installer for Antigravity CLI, for this system's shell (PowerShell on Windows). */
export const INSTALL_CMD = IS_WIN
  ? "irm https://antigravity.google/cli/install.ps1 | iex"
  : "curl -fsSL https://antigravity.google/cli/install.sh | bash";

export const INSTALL_HELP = IS_WIN
  ? `Install Antigravity CLI in PowerShell:  ${INSTALL_CMD}\n(or: winget install Google.AntigravityCLI), then run \`agy login\` once.`
  : `Install Antigravity CLI:  ${INSTALL_CMD}\nthen run \`agy login\` once.`;

export const LOGIN_HELP =
  "agy is not signed in. Run `agy login` in a terminal and sign in with the Google account that has your " +
  "Google AI plan, then try again.";

// ---------------- locating the binary ----------------

/** Windows keeps the user's PATH in the registry; a Claude Code started before agy was installed won't see it. */
function windowsRegistryPath(): string[] {
  const keys = ["HKCU\\Environment", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"];
  const dirs: string[] = [];
  for (const key of keys) {
    try {
      const out = execFileSync("reg", ["query", key, "/v", "Path"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
      const m = out.match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i);
      if (m) dirs.push(...m[1].trim().replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? "").split(";"));
    } catch {
      // key or value missing
    }
  }
  return dirs;
}

let found: string | undefined;

/** Where agy is. Only a hit is remembered, so installing agy while Claude Code runs works without a restart. */
export function findAgy(): string | null {
  if (found && fs.existsSync(found)) return found;
  const candidates: string[] = [];
  if (config.agy.path) candidates.push(config.agy.path);
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter);
  if (IS_WIN) pathDirs.push(...windowsRegistryPath());
  candidates.push(...pathDirs.filter(Boolean).map((d) => path.join(d.trim(), EXE)));
  if (IS_WIN) candidates.push(path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin", EXE));
  else candidates.push(path.join(os.homedir(), ".local", "bin", EXE), "/opt/homebrew/bin/agy", "/usr/local/bin/agy", "/usr/bin/agy");
  found = candidates.find((c) => c && fs.existsSync(c) && fs.statSync(c).isFile());
  return found ?? null;
}

function requireAgy(): string {
  const bin = findAgy();
  if (!bin) throw new UnavailableError(`Antigravity CLI (agy) is not installed or not found.\n${INSTALL_HELP}\nIf it is installed somewhere unusual, set AGY_PATH to the full path of ${EXE}.`);
  return bin;
}

// ---------------- running ----------------

type Raw = { code: number | null; stdout: string; stderr: string; killed: boolean };

function exec(args: string[], cwd: string, hardTimeoutMs: number): Promise<Raw> {
  const bin = requireAgy();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, windowsHide: true, detached: !IS_WIN, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let killed = false;
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      killed = true;
      if (child.pid) killTree(child.pid);
    }, hardTimeoutMs);
    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(err.code === "ENOENT" ? new UnavailableError(`Could not start agy at ${bin}.\n${INSTALL_HELP}`) : err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, killed });
    });
  });
}

/** agy does not cope well with overlapping runs on one account; run tasks one at a time. */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
}

type AgyJson = {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  finished_reason?: string;
  usage?: Record<string, number>;
  command?: { name: string; data: any };
};

export function lastJson(stdout: string): AgyJson | undefined {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // not the JSON line
    }
  }
  return undefined;
}

export function agyError(stderr: string): { status?: string; reason?: string; short_error?: string } {
  const m = stderr.match(/AGY_ERROR:\s*(\{.*\})/);
  if (!m) return {};
  try {
    return JSON.parse(m[1]);
  } catch {
    return {};
  }
}

// ---------------- quota ----------------

export type Bucket = { name: string; window: string; remaining: number; reset: string };

export async function usage(): Promise<{ group: string; buckets: Bucket[] }[]> {
  const raw = await serial(() => exec(["usage", "--json"], os.homedir(), 60_000));
  const j = lastJson(raw.stdout);
  if (!j || j.status !== "SUCCESS") throw classify(raw, j, "agy usage");
  return (j.command?.data?.groups ?? []).map((g: any) => ({
    group: g.name,
    buckets: (g.buckets ?? []).map((b: any) => ({ name: b.name, window: b.window, remaining: b.remaining_fraction, reset: b.reset_time })),
  }));
}

export function formatUsage(groups: Awaited<ReturnType<typeof usage>>) {
  return groups
    .flatMap((g) => [`${g.group}:`, ...g.buckets.map((b) => `- ${b.name}: ${(b.remaining * 100).toFixed(1)}% left, refreshes ${when(b.reset)}`)])
    .join("\n");
}

// ---------------- errors ----------------

export function classify(raw: Raw, j: AgyJson | undefined, what: string): BridgeError {
  const e = agyError(raw.stderr);
  const msg = j?.error || e.short_error || raw.stderr.trim().split(/\r?\n/).pop() || `exit code ${raw.code}`;
  const blob = `${e.status ?? ""} ${e.reason ?? ""} ${msg}`;
  if (raw.killed || j?.finished_reason === "print_timeout" || /DEADLINE_EXCEEDED|print_timeout/i.test(blob)) {
    return new BridgeError(`${what} timed out. Gemini may still finish in the background; try again in a minute.`);
  }
  if (/UNAUTHENTICATED|not (signed|logged) in|sign[ -]?in|log[ -]?in|credential|oauth/i.test(blob)) return new UnavailableError(LOGIN_HELP);
  if (/RESOURCE_EXHAUSTED|quota|rate.?limit|exhausted|\b429\b/i.test(blob)) {
    return new QuotaError(`Your Antigravity (agy) quota is used up: ${msg}\nIt refreshes on its own; run gemini_status to see when.`);
  }
  if (BUSY_TEXT.test(blob)) return busyError(msg);
  return new BridgeError(`${what} failed: ${msg}`);
}

// Google's servers sometimes have no room for a model ("HTTP 503: No capacity available for model ..."). It passes
// in minutes and costs no quota, so it counts as "can't take it now": with engine both, the other way runs instead.
export const BUSY_TEXT = /no capacity available|\b503\b|overloaded|\bUNAVAILABLE\b/i;

export const busyError = (detail: string) =>
  new BusyError(`Google's servers are busy on agy right now (${detail.trim().split(/\r?\n/)[0].slice(0, 200)}). Try again in a few minutes.`);

// ---------------- image limit ----------------
// Image generation has its own cap per 5-hour window that `agy usage` does not show (on a Google AI Pro trial
// it ran out after 13 images while usage still read 92%). agy reports it only in the agent's reply text, with
// the time until reset. We remember that reset time so later calls fail fast instead of burning quota.

const stateFile = () => path.join(os.homedir(), ".claude-gemini-bridge", "state.json");

type State = { imageLimitUntil?: string };

function readState(): State {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), "utf8"));
  } catch {
    return {};
  }
}

function writeState(s: State) {
  const file = stateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s, null, 2));
}

/** When the image limit is known to be used up, the time it resets; otherwise undefined. */
export function imageLimitUntil(): Date | undefined {
  const until = readState().imageLimitUntil;
  const d = until ? new Date(until) : undefined;
  return d && d.getTime() > Date.now() ? d : undefined;
}

const QUOTA_TEXT = /exhausted your capacity|RESOURCE_EXHAUSTED|\b429\b|quota (?:exceeded|exhausted)/i;

/** If agy's reply says the image quota ran out, record the reset time and return it. */
export function noteImageLimit(reply: string): Date | undefined {
  if (!QUOTA_TEXT.test(reply)) return undefined;
  const m = reply.match(/reset[s]?\s+(?:after|in)\s+((?:\d+\s*[hms]\s*)+)/i);
  let ms = 0;
  for (const [, n, u] of (m?.[1] ?? "").matchAll(/(\d+)\s*([hms])/gi)) ms += Number(n) * { h: 3_600_000, m: 60_000, s: 1000 }[u.toLowerCase() as "h" | "m" | "s"];
  const until = new Date(Date.now() + (ms || 30 * 60_000)); // unknown reset: assume 30 minutes
  writeState({ ...readState(), imageLimitUntil: until.toISOString() });
  return until;
}

export function clearImageLimit() {
  const s = readState();
  if (s.imageLimitUntil) writeState({ ...s, imageLimitUntil: undefined });
}

/** Images agy generated since `since` (from its own conversation logs), across every session on this machine. */
export function imagesSince(since: Date): number {
  const brain = path.join(dataDir(), "brain");
  if (!fs.existsSync(brain)) return 0;
  let count = 0;
  for (const d of fs.readdirSync(brain, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const log = path.join(brain, d.name, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(log) || fs.statSync(log).mtimeMs < since.getTime()) continue;
    for (const line of fs.readFileSync(log, "utf8").split("\n")) {
      if (!line.includes("Generated image is saved at")) continue;
      try {
        if (new Date(JSON.parse(line).created_at).getTime() >= since.getTime()) count++;
      } catch {
        // partial line
      }
    }
  }
  return count;
}

export function when(iso: string | Date) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const mins = Math.max(0, Math.round((d.getTime() - Date.now()) / 60_000));
  const rel = mins >= 1440 ? `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `${d.toLocaleString()} (in ${rel})`;
}

// ---------------- tasks ----------------

export type TaskResult = { conversationId: string; text: string; images: string[]; seconds: number };

/** Copy input files into the empty work folder under short names agy can be told about. */
function stageInputs(files: string[]): string[] {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.mkdirSync(WORK_DIR, { recursive: true });
  return files.map((f, i) => {
    const name = `input-${i + 1}-${path.basename(f).replace(/[^\w.-]+/g, "_")}`;
    fs.copyFileSync(f, path.join(WORK_DIR, name));
    return name;
  });
}

function newImages(dir: string, since: number): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && IMAGE_EXT.test(d.name) && !d.name.startsWith("input-"))
    .map((d) => path.join(dir, d.name))
    .filter((f) => fs.statSync(f).mtimeMs >= since - 2000);
}

/** Images agy produced in this run: paths it printed, plus new files in its conversation folder or the work folder. */
function collectImages(conversationId: string, response: string, since: number): string[] {
  const printed = [...response.matchAll(/([A-Za-z]:\\[^\r\n"'`*<>|]+?\.(?:png|jpe?g|webp)|\/[^\r\n"'`*<>|]+?\.(?:png|jpe?g|webp))/gi)].map((m) => m[1]);
  const all = [
    ...printed.filter((p) => fs.existsSync(p) && fs.statSync(p).mtimeMs >= since - 2000),
    ...newImages(path.join(dataDir(), "brain", conversationId), since),
    ...newImages(WORK_DIR, since),
  ].map((p) => path.resolve(p));
  return [...new Set(all)].sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
}

/**
 * Run one task. `prompt` gets the names the input files were staged under (in agy's working folder) and
 * returns the text to send. Pass `conversation` to continue an earlier agy conversation.
 */
export function task(opts: {
  prompt: (inputNames: string[]) => string;
  files?: string[];
  conversation?: string;
  model?: string;
  timeoutSec: number;
  what: string;
}): Promise<TaskResult> {
  return serial(async () => {
    const names = stageInputs(opts.files ?? []);
    const since = Date.now();
    const args = ["-p", opts.prompt(names), "--output-format", "json", "--print-timeout", `${opts.timeoutSec}s`, "--model", opts.model || config.agy.model];
    if (opts.conversation) args.push("--conversation", opts.conversation);
    try {
      const raw = await exec(args, WORK_DIR, (opts.timeoutSec + 30) * 1000);
      const j = lastJson(raw.stdout);
      if (!j || j.status !== "SUCCESS") throw classify(raw, j, opts.what);
      const conversationId = j.conversation_id ?? "";
      const text = (j.response ?? "").trim();
      return { conversationId, text, images: collectImages(conversationId, text, since), seconds: Math.round((Date.now() - since) / 1000) };
    } finally {
      // Don't leave copies of the user's files behind. Anything agy wrote here is kept until the caller has
      // copied it out; the next task clears the folder.
      for (const n of names) fs.rmSync(path.join(WORK_DIR, n), { force: true });
    }
  });
}

// ---------------- info ----------------

export async function version(): Promise<string> {
  const raw = await serial(() => exec(["--version"], os.homedir(), 30_000));
  return raw.stdout.trim() || raw.stderr.trim();
}

export async function models(): Promise<string[]> {
  const raw = await serial(() => exec(["models"], os.homedir(), 60_000));
  return raw.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.includes("\t"))
    .map((l) => l.split("\t")[0]);
}
