#!/usr/bin/env node
// Starts the bridge for the Claude Code plugin. A plugin install is a git checkout with no build, so this runs the
// npm release whose version matches this checkout's package.json. Going through node keeps it working on Windows,
// where Claude Code can't start npx directly.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { name, version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const args = ["-y", `${name}@${version}`, ...process.argv.slice(2)];

// npx is a .cmd script on Windows, which Node only starts through a shell.
const child =
  process.platform === "win32"
    ? spawn(`npx ${args.join(" ")}`, { stdio: "inherit", shell: true, windowsHide: true })
    : spawn("npx", args, { stdio: "inherit" });

child.on("error", (e) => {
  console.error(`claude-gemini-bridge: couldn't start npx (${e.message}). Install Node.js 20.12 or later.`);
  process.exit(1);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
