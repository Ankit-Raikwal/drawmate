import { ENGINE_NAME, type Engine, type EngineChoice } from "./settings.js";
import type { Thread } from "./threads.js";
import { BridgeError, BusyError, ImageLimitError, QuotaError, UnavailableError } from "./util.js";

export type EngineEnv = {
  chosen?: EngineChoice;
  isSetUp: (e: Engine) => boolean;
  webStatusLine?: () => string;
  /** What to tell the user when neither way is set up. */
  setupHelp?: () => string;
};

/** The user's default: what they chose, else whatever is set up (both when both are). */
export function defaultEngine(env: Pick<EngineEnv, "chosen" | "isSetUp">): { choice: EngineChoice; chosen: boolean } {
  if (env.chosen) return { choice: env.chosen, chosen: true };
  const a = env.isSetUp("agy");
  const w = env.isSetUp("web");
  return { choice: a && w ? "both" : w ? "web" : "agy", chosen: false };
}

/** Engines to try, in order. A thread starts on the engine it is on. */
export function planEngines(arg: EngineChoice | undefined, prev: Thread | undefined, env: EngineEnv): Engine[] {
  // Nothing set up and the request didn't name a way: offer both, and let the user pick.
  if ((arg === undefined || arg === "both") && !env.isSetUp("agy") && !env.isSetUp("web")) {
    throw new UnavailableError(env.setupHelp?.() ?? "Neither way is set up yet: set up agy or the Gemini website.");
  }
  const choice = arg ?? defaultEngine(env).choice;
  if (choice === "web" && !env.isSetUp("web")) {
    const line = env.webStatusLine?.() ?? "Website: not set up";
    throw new UnavailableError(`${line}\nThe website way isn't set up yet. To set it up, call gemini_web_login; or use agy.`);
  }
  if (choice !== "both") return [choice];
  const order: Engine[] = prev?.engine === "web" ? ["web", "agy"] : ["agy", "web"];
  const usable = order.filter(env.isSetUp);
  return usable.length ? usable : ["agy"]; // only when agy was named or chosen: agy's error explains how to install
}

/** Errors that mean "this engine can't take it now", so `both` moves to the other one. */
export const ranOut = (e: unknown) => e instanceof ImageLimitError || e instanceof QuotaError || e instanceof UnavailableError;

export function whyNot(e: unknown, formatWhen: (d: Date) => string = (d) => d.toLocaleString()) {
  if (e instanceof ImageLimitError) return `its image limit is used up until ${formatWhen(e.until)}`;
  if (e instanceof QuotaError) return "its quota is used up";
  if (e instanceof BusyError) return "Google's servers were busy";
  return "it isn't available right now";
}

/** Run on the first engine in `engines`; when it can't take the request, move on to the next. */
export async function onEngines<T>(
  engines: Engine[],
  fn: (e: Engine) => Promise<T>,
  formatWhen?: (d: Date) => string,
): Promise<{ r: T; note: string }> {
  let firstError: unknown;
  for (let i = 0; i < engines.length; i++) {
    try {
      const r = await fn(engines[i]);
      const who = ENGINE_NAME[engines[0]];
      return { r, note: i ? `${who[0].toUpperCase()}${who.slice(1)} couldn't take this (${whyNot(firstError, formatWhen)}), so ${ENGINE_NAME[engines[i]]} did.` : "" };
    } catch (e) {
      if (i === 0) firstError = e;
      if (i === engines.length - 1 || !ranOut(e)) throw e;
    }
  }
  throw new BridgeError("No engine to run on.");
}
