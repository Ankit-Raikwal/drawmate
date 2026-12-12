import fs from "node:fs";
import path from "node:path";

/** An error whose message is already written for the user. */
export class BridgeError extends Error {}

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
