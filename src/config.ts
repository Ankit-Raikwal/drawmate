import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Real environment variables win; .env only fills in what is missing.
const envFile = path.join(ROOT, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export const config = {
  /** Where files go unless a call passes save_dir: ./output in the folder Claude Code runs in. */
  outDir: path.resolve(process.env.GEMINI_BRIDGE_OUT || path.join(process.cwd(), "output")),

  agy: {
    /** Explicit path to the agy binary; otherwise it is looked up on PATH and in the default install folders. */
    path: process.env.AGY_PATH || "",
    /** agy's own model only routes the task; the image model does the drawing, so the cheapest one is enough. */
    model: process.env.GEMINI_BRIDGE_AGY_MODEL || "gemini-4-hydrogen-low",
    bestModel: process.env.GEMINI_BRIDGE_AGY_MODEL_BEST || "gemini-4-hydrogen-high",
    imageTimeout: num(process.env.GEMINI_BRIDGE_IMAGE_TIMEOUT, 300),
    textTimeout: num(process.env.GEMINI_BRIDGE_TEXT_TIMEOUT, 180),
  },

  /**
   * The website way: drives gemini.google.com in a real browser on its own profile. Off until
   * `claude-gemini-bridge web-login` has been run; GEMINI_BRIDGE_WEB=0 turns it off again.
   */
  web: {
    enabled: process.env.GEMINI_BRIDGE_WEB !== "0",
    /** Chrome or Edge executable; found automatically when empty. */
    browser: process.env.GEMINI_WEB_BROWSER || "",
    home: process.env.GEMINI_WEB_HOME || path.join(os.homedir(), ".claude-gemini-bridge", "web"),
    url: process.env.GEMINI_WEB_URL || "https://gemini.google.com/app",
    /** Show the browser window on screen (for watching or fixing it); otherwise it sits off screen. */
    show: process.env.GEMINI_WEB_SHOW === "1",
    /** Pacing, so the account is used like a person would use it. */
    dailyCap: num(process.env.GEMINI_WEB_DAILY_CAP, 40),
    dailyTextCap: num(process.env.GEMINI_WEB_DAILY_TEXT_CAP, 100),
    minGapSec: num(process.env.GEMINI_WEB_MIN_GAP, 25),
    minGapTextSec: num(process.env.GEMINI_WEB_MIN_GAP_TEXT, 8),
    imageTimeout: num(process.env.GEMINI_WEB_IMAGE_TIMEOUT, 240),
    /** Deep answers (Neon, long reasoning) can take a while. */
    textTimeout: num(process.env.GEMINI_WEB_TEXT_TIMEOUT, 300),
    idleCloseMin: num(process.env.GEMINI_WEB_IDLE_CLOSE, 10),
  },

  /** Optional pro mode: a Gemini API key adds video, speech and the API model list. */
  apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "",
  models: {
    video: process.env.GEMINI_VIDEO_MODEL || "gemini-omni-1.2-flash",
    tts: process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-tts",
  },
};
