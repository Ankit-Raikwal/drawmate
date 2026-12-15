import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** An error whose message is already written for the user. */
export class BridgeError extends Error {}

/** The image limit of one engine is used up until `until`. */
export class ImageLimitError extends BridgeError {
  constructor(
    message: string,
    readonly until: Date,
  ) {
    super(message);
  }
}

/** An engine's overall quota is used up (not just images). */
export class QuotaError extends BridgeError {}

/** An engine can't be used right now: not installed, not signed in, or blocked by a robot check. */
export class UnavailableError extends BridgeError {}

/** Google's servers have no capacity for the request right now (HTTP 503). Passes on its own in minutes. */
export class BusyError extends UnavailableError {}

/** Kill a process and its children (browsers and agy both spawn helpers). */
export function killTree(pid: number) {
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function stamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function slug(s: string) {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "gemini"
  );
}

/** A path in dir for base.ext that does not overwrite an existing file. */
export function freePath(dir: string, base: string, ext: string) {
  fs.mkdirSync(dir, { recursive: true });
  let file = path.join(dir, `${base}.${ext}`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${base}-${n}.${ext}`);
  return file;
}

/** Resolve user-supplied file paths and fail early with a clear message if one is missing. */
export function checkFiles(paths: string[] = []) {
  return paths.map((p) => {
    const f = path.resolve(p);
    if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new BridgeError(`File not found: ${f}`);
    return f;
  });
}
