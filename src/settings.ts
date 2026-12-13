// User choices that persist across sessions, set from the chat with the gemini_settings tool.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The two ways to reach Gemini: Google's Antigravity CLI, or the Gemini website in a browser. */
export type Engine = "agy" | "web";
/** agy / web: only that one. both: whichever has room, switching when one runs out. */
export type EngineChoice = Engine | "both";
export const ENGINE_CHOICES = ["agy", "web", "both"] as const;

type Settings = { defaultEngine?: string };

const settingsFile = () => path.join(os.homedir(), ".claude-gemini-bridge", "settings.json");

function read(): Settings {
  try {
    return JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
  } catch {
    return {};
  }
}

const valid = (v: string | undefined): EngineChoice | undefined => {
  if (v === "auto") return "both"; // earlier name
  return v && (ENGINE_CHOICES as readonly string[]).includes(v) ? (v as EngineChoice) : undefined;
};

/** The default the user chose: saved with gemini_settings, else GEMINI_BRIDGE_ENGINE. Undefined when they haven't. */
export function chosenEngine(): EngineChoice | undefined {
  return valid(read().defaultEngine) ?? valid(process.env.GEMINI_BRIDGE_ENGINE);
}

export function setDefaultEngine(e: EngineChoice) {
  const file = settingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...read(), defaultEngine: e }, null, 2));
}

export const ENGINE_NAME: Record<Engine, string> = { agy: "agy", web: "the Gemini website" };

export const ENGINE_TEXT: Record<EngineChoice, string> = {
  agy: "agy: Google's Antigravity CLI (official, no account risk)",
  web: "web: the Gemini website in a browser (more images a day, Gemini 4 Neon; against Google's terms, use a spare account)",
  both: "both: whichever has room, switching to the other when one runs out",
};
