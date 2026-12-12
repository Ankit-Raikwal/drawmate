// `npx claude-gemini-bridge setup`: checks agy, signs in if needed, installs the design skill, and prints the
// command that registers the bridge with Claude Code.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as agy from "./agy.js";
import { ROOT } from "./config.js";

const ok = (s: string) => console.log(`  ✓ ${s}`);
const bad = (s: string) => console.log(`  ✗ ${s}`);

export async function runSetup(): Promise<number> {
  console.log("\nclaude-gemini-bridge setup\n");

  // 1. agy installed?
  const bin = agy.findAgy();
  if (!bin) {
    bad("Antigravity CLI (agy) not found.");
    console.log(`\n${agy.INSTALL_HELP}\nThen run this setup again.\n`);
    return 1;
  }
  ok(`agy found: ${bin} (${await agy.version().catch(() => "version unknown")})`);

  // 2. signed in? usage fails with a sign-in error when it is not.
  let quota: Awaited<ReturnType<typeof agy.usage>> | undefined;
  try {
    quota = await agy.usage();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg !== agy.LOGIN_HELP) {
      bad(`agy check failed: ${msg}`);
      return 1;
    }
    console.log("  … agy is not signed in. Opening Google sign-in (use the account with your Google AI plan).");
    spawnSync(bin, ["login"], { stdio: "inherit" });
    try {
      quota = await agy.usage();
    } catch (e2) {
      bad(`Still not signed in: ${e2 instanceof Error ? e2.message : String(e2)}`);
      return 1;
    }
  }
  ok("Signed in.");
  console.log(agy.formatUsage(quota).replace(/^/gm, "    "));

  // 3. design skill for Claude Code
  const skillSrc = path.join(ROOT, "skills", "gemini-design");
  const skillDest = path.join(os.homedir(), ".claude", "skills", "gemini-design");
  if (fs.existsSync(skillSrc)) {
    fs.mkdirSync(path.dirname(skillDest), { recursive: true });
    fs.cpSync(skillSrc, skillDest, { recursive: true });
    ok(`Design skill installed: ${skillDest}`);
  }

  // 4. registration command
  const fromNpx = /[\\/](_npx|node_modules)[\\/]/.test(ROOT);
  const onPath = (process.env.PATH ?? "").split(path.delimiter).some((d) => d && path.resolve(d) === path.dirname(bin));
  const env = onPath ? "" : ` -e AGY_PATH="${bin}"`;
  const launch = fromNpx ? "npx -y claude-gemini-bridge" : `node "${path.join(ROOT, "dist", "index.js")}"`;
  console.log(`\nLast step: register the bridge with Claude Code (once):\n\n  claude mcp add --scope user${env} gemini -- ${launch}\n`);
  console.log("Then restart Claude Code and ask it for an image, e.g. \"make a mockup of a login screen with Gemini\".\n");
  return 0;
}
