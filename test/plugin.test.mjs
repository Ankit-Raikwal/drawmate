import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));
const plugin = JSON.parse(read(".claude-plugin/plugin.json"));
const market = JSON.parse(read(".claude-plugin/marketplace.json"));
const registry = JSON.parse(read("server.json"));

describe("Claude Code plugin", () => {
  it("has the same version as the npm package and the server", () => {
    // The plugin builds from its own source and falls back to the npm release named by package.json: keep them in step.
    assert.equal(plugin.version, pkg.version);
    assert.equal(read("src/index.ts").match(/const VERSION = "([^"]+)"/)?.[1], pkg.version);
  });

  it("matches the MCP Registry listing in server.json", () => {
    // The registry checks the npm release named here for the same mcpName, so name and versions must agree.
    assert.equal(registry.name, pkg.mcpName);
    assert.equal(registry.version, pkg.version);
    assert.deepEqual(
      registry.packages.map((p) => [p.registryType, p.identifier, p.version, p.transport.type]),
      [["npm", pkg.name, pkg.version, "stdio"]],
    );
    assert.ok(registry.description.length <= 100);
  });

  it("is listed once in the marketplace, from the repo root, with its version only in plugin.json", () => {
    const entries = market.plugins.filter((p) => p.name === plugin.name);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].source, "./");
    assert.equal(entries[0].version, undefined);
  });

  it("starts the server through the launcher in this repo", () => {
    const server = plugin.mcpServers.gemini;
    assert.equal(server.command, "node");
    assert.deepEqual(server.args, ["${CLAUDE_PLUGIN_ROOT}/plugin/start.mjs"]);
    assert.ok(fs.existsSync(new URL("../plugin/start.mjs", import.meta.url)));
  });

  it("keeps the plugin files out of the npm package", () => {
    assert.ok(!pkg.files.some((f) => f.startsWith(".claude-plugin") || f.startsWith("plugin")));
  });

  it("answers MCP requests through the launcher well inside Claude Code's 30 s start limit", async () => {
    const launcher = fileURLToPath(new URL("../plugin/start.mjs", import.meta.url));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "drawmate-launch-"));
    const child = spawn(process.execPath, [launcher], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const started = Date.now();
    try {
      const tools = await new Promise((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error("no answer within 20 s")), 20_000);
        child.stdout.on("data", (d) => {
          out += d;
          const line = out.split("\n").find((l) => l.includes('"id":2'));
          if (line) {
            clearTimeout(timer);
            resolve(JSON.parse(line).result.tools.map((t) => t.name));
          }
        });
        const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
        send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      });
      assert.ok(tools.includes("gemini_image") && tools.includes("ask_gemini") && tools.includes("gemini_web_login"));
      assert.ok(Date.now() - started < 20_000);
    } finally {
      // The server exits when stdin closes; wait for it, since Windows can't delete a folder a process is in.
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      await exited;
      clearTimeout(timer);
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});
