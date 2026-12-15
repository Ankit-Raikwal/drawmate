import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));
const plugin = JSON.parse(read(".claude-plugin/plugin.json"));
const market = JSON.parse(read(".claude-plugin/marketplace.json"));

describe("Claude Code plugin", () => {
  it("has the same version as the npm package and the server", () => {
    // plugin/start.mjs runs the npm release named by package.json, so these must move together.
    assert.equal(plugin.version, pkg.version);
    assert.equal(read("src/index.ts").match(/const VERSION = "([^"]+)"/)?.[1], pkg.version);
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
});
