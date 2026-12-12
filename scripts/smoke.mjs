// Starts the built server over stdio, lists its tools, and calls one, the way Claude Code would.
// Usage: node scripts/smoke.mjs [tool] [json-args]
//   node scripts/smoke.mjs                                   -> list tools + gemini_status
//   node scripts/smoke.mjs ask_gemini '{"prompt":"hi"}'
//   node scripts/smoke.mjs gemini_image '{"prompt":"app icon, lotus","aspect_ratio":"1:1","thread":"icon"}'
// SMOKE_CWD sets the folder the server runs in (its output/ goes there). Images are reported, not printed.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [tool = "gemini_status", rawArgs = "{}"] = process.argv.slice(2);

const client = new Client({ name: "smoke", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "dist", "index.js")],
    cwd: process.env.SMOKE_CWD || process.cwd(),
    env: process.env,
    stderr: "inherit",
  }),
);

const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "));

const started = Date.now();
const res = await client.callTool({ name: tool, arguments: JSON.parse(rawArgs) }, undefined, { timeout: 10 * 60_000 });
for (const c of res.content) {
  if (c.type === "text") console.log(c.text);
  else console.log(`[${c.type} ${c.mimeType ?? ""} ${c.data ? Math.round((c.data.length * 3) / 4 / 1024) + " KB" : ""}]`);
}
console.log(`isError: ${!!res.isError} | ${Math.round((Date.now() - started) / 1000)}s`);
await client.close();
