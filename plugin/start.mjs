#!/usr/bin/env node
// Starts the bridge for the Claude Code plugin. Claude Code installs a plugin as a git checkout and installs its
// npm dependencies, but the compiled dist/ isn't in git. So: run dist/ if it's there, otherwise build it from this
// checkout once (about a second), and only if that can't work, run the matching npm release through npx.
// Nothing here may write to stdout: that's the MCP channel.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "dist", "index.js");
const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
const depsInstalled = fs.existsSync(path.join(root, "node_modules", "@modelcontextprotocol", "sdk"));

function build() {
  if (!depsInstalled || !fs.existsSync(tsc)) return false;
  const r = spawnSync(process.execPath, [tsc, "-p", root], { cwd: root, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) {
    process.stderr.write(`drawmate: building from source failed, using npm instead.\n${r.stdout ?? ""}${r.stderr ?? ""}\n`);
    return false;
  }
  return fs.existsSync(entry);
}

if (depsInstalled && (fs.existsSync(entry) || build())) {
  await import(pathToFileURL(entry).href);
} else {
  runFromNpm();
}

/** Fallback: the npm release whose version matches this checkout's package.json. */
function runFromNpm() {
  const { name, version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const args = ["-y", `${name}@${version}`, ...process.argv.slice(2)];
  // npx is a .cmd script on Windows, which Node only starts through a shell.
  const child =
    process.platform === "win32"
      ? spawn(`npx ${args.join(" ")}`, { stdio: "inherit", shell: true, windowsHide: true })
      : spawn("npx", args, { stdio: "inherit" });
  child.on("error", (e) => {
    console.error(`drawmate: couldn't start npx (${e.message}). Install Node.js 20.12 or later.`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
}
