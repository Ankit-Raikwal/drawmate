#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as agy from "./agy.js";
import { ai, apiErrorText, imageBlock, parse, save, type Parsed } from "./api.js";
import { config } from "./config.js";
import { defaultEngine as resolveDefaultEngine, onEngines as runOnEngines, planEngines, type EngineEnv } from "./routing.js";
import { chosenEngine, ENGINE_CHOICES, ENGINE_TEXT, setDefaultEngine, type Engine, type EngineChoice } from "./settings.js";
import { getThread, setThread, type Thread } from "./threads.js";
import { BridgeError, checkFiles, freePath, ImageLimitError, sleep, slug, stamp } from "./util.js";
import * as web from "./web.js";

const VERSION = "0.3.6";

if (process.argv[2] === "setup") {
  const { runSetup } = await import("./setup.js");
  process.exit(await runSetup());
}
if (process.argv[2] === "web-login") process.exit(await web.runLogin());

const server = new McpServer(
  { name: "drawmate", version: VERSION },
  {
    instructions: [
      "Bridge to Google Gemini on the user's own Google AI plan. There are two ways to run it, and the user chooses:",
      "  agy = Google's Antigravity CLI (official, no account risk); web = the Gemini website in a browser on the user's",
      "  spare account (more images a day, Gemini 4 Neon; Google can restrict accounts that automate its website); both = whichever has room.",
      "  If the user names one ('use the website', 'use agy'), pass engine on that call; to change their default, use gemini_settings.",
      "- Any picture (UI/UX mockups, app or web screens, logos, icons, illustrations, photos, edits to an image) -> gemini_image.",
      "  Write a precise visual brief (layout, components, colors, exact text, style, aspect ratio). Look at the returned image;",
      "  if it misses the brief, call again with the same thread and describe only the change.",
      "- 'Ask Gemini', a second opinion, or a question about local files -> ask_gemini. Give it all the context; it cannot see this chat.",
      "- Quota, sign-in or install problems, or which engines are ready -> gemini_status.",
      "- The user asks to set up the website way, or to sign in to it again -> gemini_web_login (never on your own).",
      config.apiKey ? "- Video clips -> gemini_video (then gemini_job). Voice-over -> gemini_speech. These use the user's paid API key." : "",
      "Always tell the user the saved file path. Send Gemini one clear task per call.",
    ]
      .filter(Boolean)
      .join("\n"),
  },
);

type Result = CallToolResult;
const text = (t: string): Result => ({ content: [{ type: "text", text: t }] });

function safe<A>(fn: (args: A) => Promise<Result>, errText: (e: unknown) => string = (e) => (e instanceof Error ? e.message : String(e))) {
  return async (args: A): Promise<Result> => {
    try {
      return await fn(args);
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: err instanceof BridgeError ? err.message : errText(err) }] };
    }
  };
}

/** Images larger than this are saved but not sent back inline (Claude's per-image limit). */
const PREVIEW_LIMIT = 3.75 * 1024 * 1024;
const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };

/** Copy agy's images into the user's output folder and build the tool result with inline previews. */
function deliverImages(images: string[], opts: { dir?: string; name?: string; hint: string }) {
  const dir = path.resolve(opts.dir || config.outDir);
  const base = opts.name ? opts.name.replace(/\.[a-z0-9]+$/i, "") : `${stamp()}-${slug(opts.hint)}`;
  const lines: string[] = [];
  const blocks: Result["content"] = [];
  const saved: string[] = [];
  images.forEach((src, i) => {
    const ext = path.extname(src).slice(1).toLowerCase() || "png";
    const dest = freePath(dir, images.length > 1 ? `${base}-${i + 1}` : base, ext);
    fs.copyFileSync(src, dest);
    saved.push(dest);
    lines.push(`Saved image: ${dest}`);
    const bytes = fs.statSync(dest).size;
    if (bytes <= PREVIEW_LIMIT) blocks.push({ type: "image", data: fs.readFileSync(dest).toString("base64"), mimeType: MIME[`.${ext}`] ?? "image/png" });
    else lines.push(`(${(bytes / 1048576).toFixed(1)} MB, too large to preview inline; open the file to view it)`);
  });
  return { lines, blocks, saved };
}

const RULES =
  "Rules: do not create, copy, move or edit any files yourself, do not run terminal commands, and do not open or review the result.";

const imageLimitText = (until: Date) =>
  `Gemini's image limit for this 5-hour window is used up. It resets ${agy.when(until)}.\n` +
  "This limit is separate from the percentages agy usage shows. Text questions (ask_gemini) still work. " +
  "Tell the user, and offer to run the image then; don't retry with agy before that.\n" +
  websiteOffer();

/** The other way to draw, for when agy's image limit is used up. */
function websiteOffer(): string {
  if (!config.web.enabled) return "";
  if (web.ready())
    return "The Gemini website way is set up too: offer to draw this there now (gemini_image with engine web).";
  return (
    "The Gemini website way gives more images a day and isn't set up yet. Tell the user about it and offer to set it up with " +
    "gemini_web_login: Google can restrict accounts that automate its website, so we recommend a spare Google account."
  );
}

const engineParam = z
  .enum(ENGINE_CHOICES)
  .optional()
  .describe(
    "Which of the two ways to use. agy: Google's Antigravity CLI (official, no account risk). web: the Gemini website in a " +
      "browser on the user's spare account (more images a day, Gemini 4 Neon). both: whichever has " +
      "room, switching when one runs out. Leave it out to use the user's default; pass it when the user names one for this request.",
  );

/** Set up enough to try: agy found, or the website signed in. */
const isSetUp = (e: Engine) => (e === "web" ? web.ready() : !!agy.findAgy());
/** Shown on a request when neither way is set up yet: both ways, side by side, and how Claude sets up each one. */
const setupHelp = () =>
  [
    "DrawMate isn't set up yet. It works in two ways; ask the user which one they want (or both), set it up, then send this request again.",
    "",
    "1. agy, Google's Antigravity CLI: official, no account risk, about 13 images per 5 hours on a Google AI Pro trial.",
    `   Set up: run Google's installer${process.platform === "win32" ? " in PowerShell" : ""}: ${agy.INSTALL_CMD}`,
    "   then run `agy login`, which opens Google sign-in for the account that has the user's Google AI plan.",
    `   Already installed? DrawMate didn't find it: set the AGY_PATH environment variable to the full path of ${agy.EXE}, then restart Claude Code.`,
    "2. The Gemini website: more images a day, and Gemini 4 Neon for questions. Google can restrict accounts that automate its",
    "   website, so we recommend a spare Google account that has the AI plan, not the user's main one.",
    "   Set up: call gemini_web_login, which opens a browser window for the user to sign in.",
  ].join("\n");

const engineEnv = (): EngineEnv => ({ chosen: chosenEngine(), isSetUp, webStatusLine: () => web.statusLines()[0], setupHelp });

/** The user's default: what they chose, else whatever is set up (both when both are). */
const defaultEngine = () => resolveDefaultEngine(engineEnv());

/** Engines to try, in order. A thread starts on the engine it is on. */
const plan = (arg: EngineChoice | undefined, prev: Thread | undefined) => planEngines(arg, prev, engineEnv());

/** Run on the first engine in `engines`; when it can't take the request, move on to the next. */
const onEngines = <T>(engines: Engine[], fn: (e: Engine) => Promise<T>) => runOnEngines(engines, fn, agy.when);

type ImageArgs = { prompt: string; aspect_ratio?: string; thread?: string };
type Drawn = { images: string[]; conversation: string; seconds: number; engine: Engine; label: string };

/** Draw with agy. `prev` is a thread on agy to continue; `carried` is the last image of a thread from the other engine. */
async function drawWithAgy(a: ImageArgs, files: string[], prev: Thread | undefined, carried: boolean): Promise<Drawn> {
  const blocked = agy.imageLimitUntil();
  if (blocked) throw new ImageLimitError(imageLimitText(blocked), blocked);
  const r = await agy.task({
    what: "Image generation",
    files,
    conversation: prev?.conversation,
    timeoutSec: config.agy.imageTimeout,
    prompt: (names) => {
      const list = names.join(", ");
      const lines = prev
        ? ["Task: edit the image you generated last in this conversation, using your image generator.", `Change: ${a.prompt}`]
        : carried
          ? [`Task: edit the first image in the current folder (${names[0]}) with your image generator.`, `Change: ${a.prompt}`]
          : names.length
            ? [`Task: create an image with your image generator from the input image(s) in the current folder: ${list}.`, `Brief: ${a.prompt}`]
            : ["Task: generate one image with your image generator.", `Brief: ${a.prompt}`];
      if (prev && names.length) lines.push(`Also use these images from the current folder: ${list}.`);
      if (carried && names.length > 1) lines.push(`Also use these images from the current folder: ${names.slice(1).join(", ")}.`);
      if (a.aspect_ratio) lines.push(`Aspect ratio: ${a.aspect_ratio}.`);
      lines.push(
        "Ask your image generator for exactly one image, and tell it not to regenerate, retake or make variations: " +
          "image quota is limited and the result is reviewed elsewhere.",
        RULES,
        "When the image is saved, reply with only its absolute file path.",
      );
      return lines.join("\n");
    },
  });
  if (!r.images.length) {
    const until = agy.noteImageLimit(r.text);
    if (until) throw new ImageLimitError(imageLimitText(until), until);
    if (agy.BUSY_TEXT.test(r.text)) throw agy.busyError(r.text.match(/[^\n]*(?:no capacity|\b503\b|overloaded|unavailable)[^\n]*/i)?.[0] ?? r.text);
    throw new BridgeError(`Gemini did not return an image.${r.text ? `\nGemini said: ${r.text}` : ""}`);
  }
  agy.clearImageLimit();
  return { images: r.images, conversation: r.conversationId, seconds: r.seconds, engine: "agy", label: "agy" };
}

/** Draw on the Gemini website, written the way a person would type it. */
async function drawWithWeb(a: ImageArgs, files: string[], prev: Thread | undefined, carried: boolean): Promise<Drawn> {
  const ratio = a.aspect_ratio ? ` Aspect ratio ${a.aspect_ratio}.` : "";
  const prompt = prev
    ? `Edit the image you just made: ${a.prompt}${ratio}`
    : carried
      ? `Edit the ${files.length > 1 ? "first " : ""}attached image: ${a.prompt}${ratio}`
      : files.length
        ? `Create an image using the attached image${files.length > 1 ? "s" : ""}: ${a.prompt}${ratio}`
        : `Generate an image: ${a.prompt}${ratio}`;
  const r = await web.generate({ prompt: `${prompt}\nMake exactly one image.`, files, chatUrl: prev?.conversation });
  if (!r.images.length) throw new BridgeError(`Gemini (website) did not return an image.${r.text ? `\nGemini said: ${r.text}` : ""}`);
  return { images: r.images, conversation: r.chatUrl, seconds: r.seconds, engine: "web", label: `Gemini website (${r.browser})` };
}

// ---------------- gemini_image ----------------

server.registerTool(
  "gemini_image",
  {
    title: "Gemini image (generate / edit)",
    description:
      "Generate or edit an image with Gemini's image model (Nano Banana), on the user's Google AI plan. Use for UI/UX mockups, " +
      "app and web screens, landing pages, logos, icons, illustrations, posters, product shots, and edits to existing images " +
      "(pass input_images). Write a detailed visual brief: layout, components, colors, exact text to render, style. The image " +
      "is saved to disk and returned so you can check it. To refine, call again with the same thread and describe only the change. " +
      "Takes about 30-60 seconds. Two ways to run it (see engine): agy allows about 13 images per 5 hours on a Pro trial; the " +
      "website about 40 a day, slower because it waits between images. Make one image per idea, and ask the user before " +
      "generating several directions or variations. The result says which engine made it.",
    inputSchema: {
      prompt: z.string().describe("Detailed visual brief for a new image, or (with a thread or input_images) the change to make."),
      input_images: z.array(z.string()).optional().describe("Absolute paths of images to edit, combine, or use as reference."),
      aspect_ratio: z.string().optional().describe('e.g. "9:16" for phone screens, "16:9" for desktop/web, "1:1" for icons.'),
      thread: z.string().optional().describe("Name for an editing session. Reuse it to edit the image from the previous call."),
      save_dir: z.string().optional().describe(`Folder to save into; default ${config.outDir}.`),
      filename: z.string().optional().describe("File name without extension."),
      engine: engineParam,
    },
  },
  safe(async (a) => {
    const files = checkFiles(a.input_images);
    const prev = getThread(a.thread);
    // A thread continues on its own engine; on the other engine its last image is sent along to edit.
    const on = (e: Engine) => (prev && (prev.engine ?? "agy") === e ? prev : undefined);
    const carry = (e: Engine) => (prev && !on(e) && prev.lastFile && fs.existsSync(prev.lastFile) ? [prev.lastFile] : []);
    const draw = (e: Engine) =>
      e === "web" ? drawWithWeb(a, [...carry(e), ...files], on(e), carry(e).length > 0) : drawWithAgy(a, [...carry(e), ...files], on(e), carry(e).length > 0);

    const { r, note } = await onEngines(plan(a.engine, prev), draw);
    const out = deliverImages(r.images, { dir: a.save_dir, name: a.filename, hint: a.prompt });
    setThread(a.thread, r.conversation, out.saved.at(-1), r.engine);
    if (note) out.lines.push("", note);
    out.lines.push("", `[gemini via ${r.label} | ${r.seconds}s${a.thread ? ` | thread: ${a.thread}` : ""}]`);
    return { content: [{ type: "text", text: out.lines.join("\n") }, ...out.blocks] };
  }),
);

// ---------------- ask_gemini ----------------

server.registerTool(
  "ask_gemini",
  {
    title: "Ask Gemini",
    description:
      "Give Gemini one task or question and get its answer back: a second opinion, a review, brainstorming, an up-to-date " +
      "answer (Gemini can search the web), or analysis of local files (images, PDFs, docs, code). Include all the context it " +
      "needs; it cannot see this conversation. Use thread to continue an earlier exchange. Two ways to run it (see engine); " +
      "on the website, quality best is Gemini 4 Neon (Deeper analysis), which agy doesn't have.",
    inputSchema: {
      prompt: z.string().describe("The task or question, with all the context Gemini needs."),
      files: z.array(z.string()).optional().describe("Absolute paths of local files for Gemini to read."),
      thread: z.string().optional().describe("Conversation name; reuse it to continue where the last call left off."),
      quality: z
        .enum(["fast", "best"])
        .optional()
        .describe("fast (default) or best for hard reasoning. agy: Hydrogen low or high. Website: 4 Hydrogen or 4 Neon. best uses more quota."),
      engine: engineParam,
    },
  },
  safe(async (a) => {
    const files = checkFiles(a.files);
    const prev = getThread(a.thread);
    const on = (e: Engine) => (prev && (prev.engine ?? "agy") === e ? prev : undefined);
    const viaAgy = async () => {
      const r = await agy.task({
        what: "Gemini",
        files,
        conversation: on("agy")?.conversation,
        model: a.quality === "best" ? config.agy.bestModel : config.agy.model,
        timeoutSec: config.agy.textTimeout,
        prompt: (names) =>
          [
            a.prompt,
            names.length ? `\nFiles for this task, in the current folder: ${names.join(", ")}.` : "",
            "\nAnswer directly in your reply. Do not create or edit files and do not run terminal commands.",
          ].join("\n"),
      });
      return { text: r.text, images: r.images, seconds: r.seconds, conversation: r.conversationId, engine: "agy" as Engine, label: `agy (${a.quality === "best" ? config.agy.bestModel : config.agy.model})` };
    };
    const viaWeb = async () => {
      const r = await web.ask({ prompt: a.prompt, files, chatUrl: on("web")?.conversation, quality: a.quality });
      return { text: r.text, images: r.images, seconds: r.seconds, conversation: r.chatUrl, engine: "web" as Engine, label: `Gemini website (${a.quality === "best" ? "4 Neon" : "4 Hydrogen"}, ${r.browser})` };
    };

    const engines = plan(a.engine, prev);
    const res = await onEngines(engines, (e) => (e === "web" ? viaWeb() : viaAgy()));
    const r = res.r;
    let note = res.note;
    if (!note && prev && (prev.engine ?? "agy") !== r.engine) note = `(Thread "${a.thread}" was on the other engine; this started a new conversation.)`;
    setThread(a.thread, r.conversation, undefined, r.engine);
    const parts: string[] = [r.text || "(Gemini returned no text)"];
    if (note) parts.push("", note);
    const content: Result["content"] = [];
    if (r.images.length) {
      const out = deliverImages(r.images, { hint: a.prompt });
      parts.push("", ...out.lines);
      content.push(...out.blocks);
    }
    parts.push("", `[gemini via ${r.label} | ${r.seconds}s${a.thread ? ` | thread: ${a.thread}` : ""}]`);
    return { content: [{ type: "text", text: parts.join("\n") }, ...content] };
  }),
);

// ---------------- gemini_settings ----------------

server.registerTool(
  "gemini_settings",
  {
    title: "Gemini bridge settings",
    description:
      "Show or change which way the bridge runs by default, for images and questions: agy (Google's Antigravity CLI), web " +
      "(the Gemini website), or both (whichever has room). Use when the user says which one they want from now on. " +
      "Call with no arguments to show the current choice.",
    inputSchema: { default_engine: z.enum(ENGINE_CHOICES).optional().describe("New default engine.") },
  },
  safe(async (a) => {
    const lines: string[] = [];
    if (a.default_engine) {
      if (a.default_engine !== "agy" && !web.ready()) lines.push(`Note: ${web.statusLines()[0]}.`);
      if (a.default_engine !== "web" && !agy.findAgy()) lines.push("Note: agy is not installed yet.");
      setDefaultEngine(a.default_engine);
      lines.push(`Default set to ${ENGINE_TEXT[a.default_engine]}.`);
    } else {
      const d = defaultEngine();
      lines.push(`Default: ${ENGINE_TEXT[d.choice]}${d.chosen ? "" : " (not chosen yet, so it follows what is set up)"}.`);
    }
    lines.push("", "Choices:", ...ENGINE_CHOICES.map((c) => `- ${ENGINE_TEXT[c]}`), "", "Any single request can still name the one to use.");
    return text(lines.join("\n"));
  }),
);

// ---------------- gemini_web_login ----------------

server.registerTool(
  "gemini_web_login",
  {
    title: "Sign in to the Gemini website",
    description:
      "Set up the website way: opens Chrome or Edge on the user's screen, on the bridge's own profile, so the user can sign in to " +
      "gemini.google.com, then checks the sign-in. Call it only when the user asks to set up the website way or to sign in to it again. " +
      "Before calling, tell the user: Google can restrict accounts that automate its website, so we recommend " +
      "a spare Google account that has their AI plan, not their main one; they wait for the Gemini chat page, then close the " +
      "window, which finishes this call.",
    inputSchema: {},
  },
  safe(async () => {
    if (!config.web.enabled) return { isError: true, content: [{ type: "text", text: "The website way is turned off (GEMINI_BRIDGE_WEB=0)." }] };
    const lines: string[] = [];
    const code = await web.runLogin((line) => lines.push(line));
    const out = lines.join("\n").trim();
    return code === 0 ? text(out) : { isError: true, content: [{ type: "text", text: out }] };
  }),
);

// ---------------- gemini_status ----------------

server.registerTool(
  "gemini_status",
  {
    title: "Gemini bridge status",
    description:
      "Show both ways of running the bridge (agy and the Gemini website): whether each is set up and signed in, quota left and when it " +
      "refreshes, today's website use, the default engine, and where files are saved.",
    inputSchema: {},
  },
  safe(async () => {
    const d = defaultEngine();
    const lines: string[] = [
      `Default: ${ENGINE_TEXT[d.choice]}${d.chosen ? "" : " (not chosen yet, so it follows what is set up)"}; change it with gemini_settings.`,
      "",
      "== Way 1: agy (Google's Antigravity CLI) ==",
    ];
    const bin = agy.findAgy();
    if (!bin) lines.push(`agy: not installed. To use this way:\n${agy.INSTALL_HELP}`);
    else await agyStatus(lines, bin);
    lines.push("", "== Way 2: the Gemini website (gemini.google.com in a browser) ==", ...web.statusLines());
    lines.push("", `Output folder: ${config.outDir}`, `Pro mode (API key: video, speech): ${config.apiKey ? "on" : "off"}`);
    return text(lines.join("\n"));
  }),
);

async function agyStatus(lines: string[], bin: string) {
  {
    lines.push(`agy: ${bin} (${await agy.version().catch(() => "version unknown")})`);
    try {
      const quota = await agy.usage();
      lines.push("Signed in: yes", "", "Quota:", agy.formatUsage(quota));
      // The 5-hour window started 5 hours before it resets; images have their own cap within it.
      const fiveHour = quota.flatMap((g) => g.buckets).find((b) => b.window === "5h");
      const reset = fiveHour ? new Date(fiveHour.reset) : undefined;
      const start = reset && !Number.isNaN(reset.getTime()) ? new Date(reset.getTime() - 5 * 3_600_000) : new Date(Date.now() - 5 * 3_600_000);
      const blocked = agy.imageLimitUntil();
      lines.push(
        "",
        `Images generated in this 5-hour window (all agy sessions): ${agy.imagesSince(start)}`,
        blocked
          ? `Image limit: USED UP, resets ${agy.when(blocked)}`
          : "Image limit: has its own cap not shown above (a Google AI Pro trial hit it at 13 images); gemini_image reports the reset time when it runs out.",
      );
      const m = await agy.models().catch(() => []);
      if (m.length) lines.push("", `Models: ${m.join(", ")} (bridge uses ${config.agy.model}; best = ${config.agy.bestModel})`);
    } catch (e) {
      lines.push(`Signed in / quota: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// ---------------- pro mode: video, speech, API models ----------------

if (config.apiKey) {
  const PENDING = new Set(["in_progress", "queued"]);
  const jobs = new Map<string, { model: string; dir?: string; name?: string; hint: string }>();

  const mediaResult = async (p: Parsed, model: string, opts: { dir?: string; name?: string; hint: string }) => {
    const lines: string[] = [];
    for (const [i, m] of p.media.entries()) {
      const file = await save(m, { dir: opts.dir, name: opts.name, hint: opts.hint, index: p.media.length > 1 ? i : undefined });
      lines.push(`Saved ${m.kind}: ${file}`);
    }
    if (p.text) lines.push("", `Gemini: ${p.text}`);
    lines.push("", `[gemini API: ${model} | id: ${p.id}]`);
    return text(lines.join("\n"));
  };

  const finishJob = async (id: string, waitSeconds: number): Promise<Result> => {
    const meta = jobs.get(id) ?? { model: config.models.video, hint: "video" };
    const end = Date.now() + waitSeconds * 1000;
    let it: any = await ai().interactions.get(id);
    while (PENDING.has(it.status) && Date.now() < end) {
      await sleep(5000);
      it = await ai().interactions.get(id);
    }
    if (PENDING.has(it.status)) return text(`Video still rendering (status: ${it.status}). Call gemini_job with id "${id}" to keep waiting.`);
    const p = parse(it);
    if (!p.media.length) {
      throw new BridgeError(`Video job ${id} ended with status ${p.status} and no video.${p.problem ? ` ${p.problem}` : ""}${p.text ? `\nGemini said: ${p.text}` : ""}`);
    }
    jobs.delete(id);
    return mediaResult(p, meta.model, meta);
  };

  server.registerTool(
    "gemini_video",
    {
      title: "Gemini video (API key)",
      description:
        "Generate a short video clip (3-15 s, with audio) with the Gemini API, optionally guided by reference images. Billed to " +
        "the user's API key; only use when the user asks for video. Waits up to wait_seconds, then returns a job id for gemini_job.",
      inputSchema: {
        prompt: z.string().describe("Shot description: subject, action, camera, style, audio."),
        input_images: z.array(z.string()).optional().describe("Absolute paths of up to 6 reference images."),
        aspect_ratio: z.enum(["16:9", "9:16"]).optional().describe("Default 16:9."),
        resolution: z.enum(["360p", "720p", "1080p", "4k"]).optional().describe("Default 720p."),
        duration_seconds: z.number().int().min(3).max(15).optional().describe("Clip length; model default 10."),
        wait_seconds: z.number().int().min(0).max(600).optional().describe("Default 50."),
        save_dir: z.string().optional().describe(`Folder to save into; default ${config.outDir}.`),
        filename: z.string().optional().describe("File name without extension."),
      },
    },
    safe(async (a) => {
      const model = config.models.video;
      const refs = await Promise.all(checkFiles(a.input_images).map(imageBlock));
      const params: any = {
        model,
        input: refs.length ? [{ type: "text", text: a.prompt }, ...refs] : a.prompt,
        response_format: { type: "video", aspect_ratio: a.aspect_ratio, resolution: a.resolution, duration: a.duration_seconds ? `${a.duration_seconds}s` : undefined },
      };
      let it: any;
      try {
        it = await ai().interactions.create({ ...params, background: true, store: true });
      } catch (err: any) {
        if (!/background/i.test(err?.message ?? "")) throw err;
        it = await ai().interactions.create(params);
      }
      jobs.set(it.id, { model, dir: a.save_dir, name: a.filename, hint: a.prompt });
      return finishJob(it.id, a.wait_seconds ?? 50);
    }, apiErrorText),
  );

  server.registerTool(
    "gemini_job",
    {
      title: "Gemini video job status",
      description: "Check a video started by gemini_video; waits up to wait_seconds and saves the video when it is done.",
      inputSchema: {
        id: z.string().describe("Job id returned by gemini_video."),
        wait_seconds: z.number().int().min(0).max(600).optional().describe("Default 50."),
      },
    },
    safe(async (a) => finishJob(a.id, a.wait_seconds ?? 50), apiErrorText),
  );

  server.registerTool(
    "gemini_speech",
    {
      title: "Gemini text-to-speech (API key)",
      description:
        "Turn text into natural speech with Gemini TTS and save it as an audio file. Billed to the user's API key. " +
        "Voices include Kore, Puck, Charon, Zephyr, Fenrir, Leda, Orus, Aoede.",
      inputSchema: {
        text: z.string().describe("What to say."),
        voice: z.string().optional().describe("Prebuilt voice name; default Kore."),
        style: z.string().optional().describe("Delivery, e.g. 'calm and warm', 'excited product launch'."),
        format: z.enum(["wav", "mp3"]).optional().describe("Default wav."),
        save_dir: z.string().optional().describe(`Folder to save into; default ${config.outDir}.`),
        filename: z.string().optional().describe("File name without extension."),
      },
    },
    safe(async (a) => {
      const model = config.models.tts;
      const it = await ai().interactions.create({
        model,
        input: [{ type: "user_input", content: [{ type: "text", text: a.text, ...(a.style ? { annotations: [{ type: "speech_metadata", style: a.style }] } : {}) }] }] as any,
        response_format: { type: "audio", mime_type: a.format === "mp3" ? "audio/mp3" : "audio/wav" },
        generation_config: { speech_config: [{ voice: a.voice || "Kore" }] },
      });
      const p = parse(it);
      if (!p.media.some((m) => m.kind === "audio")) throw new BridgeError(`Gemini returned no audio (status: ${p.status}).${p.problem ? ` ${p.problem}` : ""}`);
      return mediaResult(p, model, { dir: a.save_dir, name: a.filename, hint: a.text });
    }, apiErrorText),
  );

  server.registerTool(
    "gemini_models",
    {
      title: "List Gemini API models",
      description: "List the Gemini API models the user's API key can use (pro mode). Use when a video or speech model id fails.",
      inputSchema: { filter: z.string().optional().describe("Only models whose id contains this text, e.g. 'tts', 'omni'.") },
    },
    safe(async (a) => {
      const rows: string[] = [];
      for await (const m of await ai().models.list({ config: { pageSize: 100 } })) {
        const id = (m.name ?? "").replace(/^models\//, "");
        if (a.filter && !id.toLowerCase().includes(a.filter.toLowerCase())) continue;
        rows.push(`- ${id}${m.displayName ? ` (${m.displayName})` : ""}`);
      }
      return text([`Defaults: video=${config.models.video}, tts=${config.models.tts}`, "", rows.length ? rows.join("\n") : "No models matched."].join("\n"));
    }, apiErrorText),
  );
}

// When Claude Code goes away, close the website browser properly so its sign-in is saved.
process.stdin.on("end", () => void web.close().finally(() => process.exit(0)));

await server.connect(new StdioServerTransport());
console.error(`drawmate ${VERSION} ready (agy: ${agy.findAgy() ?? "NOT FOUND"}, pro mode: ${config.apiKey ? "on" : "off"}, output: ${config.outDir})`);
