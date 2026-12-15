// `npx drawmate setup`: checks both ways of running the bridge (agy and the Gemini website), signs agy
// in if it is installed, installs the design skill, and prints the command that registers the bridge with Claude Code.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import * as agy from "./agy.js";
import { ROOT } from "./config.js";
import * as web from "./web.js";

const ok = (s: string) => console.log(`  ✓ ${s}`);
const no = (s: string) => console.log(`  ✗ ${s}`);
const info = (s: string) => console.log(`    ${s.replace(/\n/g, "\n    ")}`);

/** Ask a yes/no question in the terminal; no terminal (piped, CI) means no. */
async function askYes(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

/** Way 1: agy installed and signed in? Returns its path when ready. */
async function checkAgy(): Promise<string | undefined> {
  console.log("Way 1: agy (Google's Antigravity CLI). Official, no account risk.");
  const bin = agy.findAgy();
  if (!bin) {
    no("Not installed. To use this way:");
    info(agy.INSTALL_HELP);
    return undefined;
  }
  ok(`Found: ${bin} (${await agy.version().catch(() => "version unknown")})`);
  let quota: Awaited<ReturnType<typeof agy.usage>> | undefined;
  try {
    quota = await agy.usage();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg !== agy.LOGIN_HELP) {
      no(`Check failed: ${msg}`);
      return undefined;
    }
    console.log("  … not signed in. Opening Google sign-in (use the account with your Google AI plan).");
    spawnSync(bin, ["login"], { stdio: "inherit" });
    try {
      quota = await agy.usage();
    } catch (e2) {
      no(`Still not signed in: ${e2 instanceof Error ? e2.message : String(e2)}`);
      return undefined;
    }
  }
  ok("Signed in.");
  info(agy.formatUsage(quota));
  return bin;
}

/** Way 2: the Gemini website signed in on the bridge's browser profile? */
async function checkWeb(launch: string): Promise<boolean> {
  console.log("\nWay 2: the Gemini website in a browser. More images a day and Gemini 4 Neon.");
  console.log("  Google can restrict accounts that automate its website, so we recommend a spare Google account.");
  const br = web.findBrowser();
  if (!br) {
    no("No Chrome or Edge found. Install Google Chrome to use this way.");
    return false;
  }
  if (web.ready()) {
    ok(`Ready: ${br.name}, signed in as ${web.signedInAs() ?? "unknown"}.`);
    return true;
  }
  no("Not set up yet.");
  if (await askYes("    Set it up now? A browser window opens for you to sign in with a SPARE Google account. [y/N] ")) {
    return (await web.runLogin()) === 0;
  }
  info(`To set it up later: run ${launch} web-login, or ask Claude to set up the website way.`);
  return false;
}

export async function runSetup(): Promise<number> {
  console.log("\nDrawMate setup\n");
  const fromNpx = /[\\/](_npx|node_modules)[\\/]/.test(ROOT);
  // What a person types (npx asks before its first download), and what Claude Code runs (nobody there to answer, so -y).
  const launch = fromNpx ? "npx drawmate" : `node "${path.join(ROOT, "dist", "index.js")}"`;
  const server = fromNpx ? "npx -y drawmate" : launch;

  const bin = await checkAgy();
  const webReady = await checkWeb(launch);
  if (!bin && !webReady) console.log("\nSet up at least one of the two ways above, then run this setup again.");

  // design skill for Claude Code
  const skillSrc = path.join(ROOT, "skills", "gemini-design");
  const skillDest = path.join(os.homedir(), ".claude", "skills", "gemini-design");
  if (fs.existsSync(skillSrc)) {
    fs.mkdirSync(path.dirname(skillDest), { recursive: true });
    fs.cpSync(skillSrc, skillDest, { recursive: true });
    console.log("");
    ok(`Design skill installed: ${skillDest}`);
  }

  // registration command
  const onPath = bin ? (process.env.PATH ?? "").split(path.delimiter).some((d) => d && path.resolve(d) === path.dirname(bin)) : true;
  const env = onPath ? "" : ` -e AGY_PATH="${bin}"`;
  // Claude Code on native Windows can't start npx directly; it needs the cmd /c wrapper.
  const serve = fromNpx && process.platform === "win32" ? `cmd /c ${server}` : server;
  console.log(`\nRegister the bridge with Claude Code (once):\n\n  claude mcp add --scope user${env} gemini -- ${serve}\n`);
  console.log(
    "Then restart Claude Code and ask it for an image, e.g. \"make a mockup of a login screen with Gemini\".\n" +
      "With both ways set up, the bridge uses whichever has room; say \"use agy\" or \"use the website\" to choose.\n",
  );
  return bin || webReady ? 0 : 1;
}
