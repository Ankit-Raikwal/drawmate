// Named threads let Claude say "make the button blue" to the same agy conversation that drew the image.
// Stored next to the output so thread names stay per project.
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

/** `conversation` is an agy conversation id, or a gemini.google.com chat URL when `engine` is "web". */
export type Thread = { conversation: string; lastFile?: string; engine?: "agy" | "web"; updated: string };

const file = () => path.join(config.outDir, ".gemini-threads.json");

function readAll(): Record<string, Thread> {
  try {
    return JSON.parse(fs.readFileSync(file(), "utf8"));
  } catch {
    return {};
  }
}

export function getThread(name?: string): Thread | undefined {
  return name ? readAll()[name] : undefined;
}

export function setThread(name: string | undefined, conversation: string, lastFile?: string, engine?: Thread["engine"]) {
  if (!name || !conversation) return;
  const all = readAll();
  all[name] = { conversation, lastFile: lastFile ?? all[name]?.lastFile, engine: engine ?? all[name]?.engine, updated: new Date().toISOString() };
  fs.mkdirSync(config.outDir, { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(all, null, 2));
}
