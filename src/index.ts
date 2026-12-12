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
import { getThread, setThread } from "./threads.js";
import { BridgeError, checkFiles, freePath, sleep, slug, stamp } from "./util.js";

const VERSION = "0.2.0";

if (process.argv[2] === "setup") {
  const { runSetup } = await import("./setup.js");
  process.exit(await runSetup());
}

const server = new McpServer(
  { name: "claude-gemini-bridge", version: VERSION },
  {
    instructions: [
      "Bridge to Google Gemini, running on the user's own Google AI plan through Google's Antigravity CLI (agy).",
      "- Any picture (UI/UX mockups, app or web screens, logos, icons, illustrations, photos, edits to an image) -> gemini_image.",
      "  Write a precise visual brief (layout, components, colors, exact text, style, aspect ratio). Look at the returned image;",
      "  if it misses the brief, call again with the same thread and describe only the change.",
      "- 'Ask Gemini', a second opinion, or a question about local files -> ask_gemini. Give it all the context; it cannot see this chat.",
      "- Quota, sign-in or install problems -> gemini_status.",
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
  "Tell the user, and offer to run the image then; don't retry before that.";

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
      "Takes about 30-60 seconds. Image quota is small (a Google AI Pro trial allows about 13 per 5 hours): make one image per " +
      "idea, and ask the user before generating several directions or variations.",
    inputSchema: {
      prompt: z.string().describe("Detailed visual brief for a new image, or (with a thread or input_images) the change to make."),
      input_images: z.array(z.string()).optional().describe("Absolute paths of images to edit, combine, or use as reference."),
      aspect_ratio: z.string().optional().describe('e.g. "9:16" for phone screens, "16:9" for desktop/web, "1:1" for icons.'),
      thread: z.string().optional().describe("Name for an editing session. Reuse it to edit the image from the previous call."),
      save_dir: z.string().optional().describe(`Folder to save into; default ${config.outDir}.`),
      filename: z.string().optional().describe("File name without extension."),
    },
  },
  safe(async (a) => {
    const files = checkFiles(a.input_images);
    const blocked = agy.imageLimitUntil();
    if (blocked) throw new BridgeError(imageLimitText(blocked));
    const prev = getThread(a.thread);
    const r = await agy.task({
      what: "Image generation",
      files,
      conversation: prev?.conversation,
      timeoutSec: config.agy.imageTimeout,
      prompt: (names) => {
        const list = names.join(", ");
        const lines = prev
          ? ["Task: edit the image you generated last in this conversation, using your image generator.", `Change: ${a.prompt}`]
          : names.length
            ? [`Task: create an image with your image generator from the input image(s) in the current folder: ${list}.`, `Brief: ${a.prompt}`]
            : ["Task: generate one image with your image generator.", `Brief: ${a.prompt}`];
        if (prev && names.length) lines.push(`Also use these images from the current folder: ${list}.`);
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
      if (until) throw new BridgeError(imageLimitText(until));
      throw new BridgeError(`Gemini did not return an image.${r.text ? `\nGemini said: ${r.text}` : ""}`);
    }
    agy.clearImageLimit();
    const out = deliverImages(r.images, { dir: a.save_dir, name: a.filename, hint: a.prompt });
    setThread(a.thread, r.conversationId, out.saved.at(-1));
    out.lines.push("", `[gemini via agy | ${r.seconds}s${a.thread ? ` | thread: ${a.thread}` : ""}]`);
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
      "needs; it cannot see this conversation. Use thread to continue an earlier exchange.",
    inputSchema: {
      prompt: z.string().describe("The task or question, with all the context Gemini needs."),
      files: z.array(z.string()).optional().describe("Absolute paths of local files for Gemini to read."),
      thread: z.string().optional().describe("Conversation name; reuse it to continue where the last call left off."),
      quality: z.enum(["fast", "best"]).optional().describe("fast (default) or best for hard reasoning; best uses more of the user's quota."),
    },
  },
  safe(async (a) => {
    const files = checkFiles(a.files);
    const prev = getThread(a.thread);
    const r = await agy.task({
      what: "Gemini",
      files,
      conversation: prev?.conversation,
      model: a.quality === "best" ? config.agy.bestModel : config.agy.model,
      timeoutSec: config.agy.textTimeout,
      prompt: (names) =>
        [
          a.prompt,
          names.length ? `\nFiles for this task, in the current folder: ${names.join(", ")}.` : "",
          "\nAnswer directly in your reply. Do not create or edit files and do not run terminal commands.",
        ].join("\n"),
    });
    setThread(a.thread, r.conversationId);
    const parts: string[] = [r.text || "(Gemini returned no text)"];
    const content: Result["content"] = [];
    if (r.images.length) {
      const out = deliverImages(r.images, { hint: a.prompt });
      parts.push("", ...out.lines);
      content.push(...out.blocks);
    }
    parts.push("", `[gemini via agy | ${r.seconds}s${a.thread ? ` | thread: ${a.thread}` : ""}]`);
    return { content: [{ type: "text", text: parts.join("\n") }, ...content] };
  }),
);

// ---------------- gemini_status ----------------

server.registerTool(
  "gemini_status",
  {
    title: "Gemini bridge status",
    description: "Check that Antigravity CLI (agy) is installed and signed in, how much Gemini quota is left and when it refreshes, and where files are saved.",
    inputSchema: {},
  },
  safe(async () => {
    const lines: string[] = [];
    const bin = agy.findAgy();
    if (!bin) return text(`agy: NOT FOUND\n${agy.INSTALL_HELP}`);
    lines.push(`agy: ${bin} (${await agy.version().catch(() => "version unknown")})`);
    try {
      const quota = await agy.usage();
      lines.push("Signed in: yes", "", "Quota (agy, separate from the Gemini app):", agy.formatUsage(quota));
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
    lines.push("", `Output folder: ${config.outDir}`, `Pro mode (API key: video, speech): ${config.apiKey ? "on" : "off"}`);
    return text(lines.join("\n"));
  }),
);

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

await server.connect(new StdioServerTransport());
console.error(`claude-gemini-bridge ${VERSION} ready (agy: ${agy.findAgy() ?? "NOT FOUND"}, pro mode: ${config.apiKey ? "on" : "off"}, output: ${config.outDir})`);
