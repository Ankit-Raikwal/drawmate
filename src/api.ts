// Optional "pro mode": the official Gemini API with the user's own key. Used only for what agy cannot do
// (video, speech). Without GEMINI_API_KEY these tools are not registered at all.
import fs from "node:fs";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";
import { config } from "./config.js";
import { BridgeError, freePath, sleep, slug, stamp } from "./util.js";

let client: GoogleGenAI | undefined;

export function ai(): GoogleGenAI {
  if (!config.apiKey) throw new BridgeError("GEMINI_API_KEY is not set, so pro mode (video, speech) is off.");
  client ??= new GoogleGenAI({ apiKey: config.apiKey, httpOptions: { apiVersion: "v1beta" } });
  return client;
}

// ---------- input building ----------

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

/** Files above this go through the Files API instead of inline base64. */
const INLINE_LIMIT = 15 * 1024 * 1024;

type Block = { type: string; [k: string]: unknown };

async function uploadAndWait(file: string, mimeType: string) {
  let f = await ai().files.upload({ file, config: { mimeType } });
  const deadline = Date.now() + 5 * 60_000;
  while (f.state === "PROCESSING" && Date.now() < deadline) {
    await sleep(3000);
    f = await ai().files.get({ name: f.name! });
  }
  if (f.state === "FAILED") throw new BridgeError(`Gemini could not process ${path.basename(file)}.`);
  return f;
}

/** Turn a local image path into an Interactions content block. */
export async function imageBlock(file: string): Promise<Block> {
  const mime = MIME[path.extname(file).toLowerCase()];
  if (!mime) throw new BridgeError(`Not a supported image type: ${file}`);
  if (fs.statSync(file).size > INLINE_LIMIT) {
    const f = await uploadAndWait(file, mime);
    return { type: "image", uri: f.uri, mime_type: f.mimeType ?? mime };
  }
  return { type: "image", mime_type: mime, data: fs.readFileSync(file).toString("base64") };
}

// ---------- output parsing ----------

export type Media = { kind: "image" | "audio" | "video"; data?: string; uri?: string; mime: string };

export type Parsed = { id: string; status: string; text: string; media: Media[]; problem?: string };

export function parse(it: any): Parsed {
  const texts: string[] = [];
  const media: Media[] = [];
  let problem: string | undefined;

  for (const step of it.steps ?? []) {
    if (step.type !== "model_output") continue;
    if (step.error?.message) problem = step.error.message;
    for (const c of step.content ?? []) {
      if (c.type === "text") texts.push(c.text);
      else if ((c.type === "image" || c.type === "audio" || c.type === "video") && (c.data || c.uri)) {
        media.push({ kind: c.type, data: c.data, uri: c.uri, mime: c.mime_type ?? "" });
      }
    }
  }
  if (!media.length) {
    for (const kind of ["image", "audio", "video"] as const) {
      const o = it[`output_${kind}`];
      if (o?.data || o?.uri) media.push({ kind, data: o.data, uri: o.uri, mime: o.mime_type ?? "" });
    }
  }
  if (!problem && it.errors?.length) problem = it.errors.map((e: any) => e.message ?? JSON.stringify(e)).join("; ");

  return { id: it.id, status: it.status, text: (it.output_text ?? texts.join("\n")).trim(), media, problem };
}

// ---------- saving ----------

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "audio/wav": "wav",
  "audio/l16": "wav",
  "audio/mp3": "mp3",
  "audio/mpeg": "mp3",
  "audio/ogg_opus": "ogg",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

/** Wrap raw 16-bit mono PCM in a WAV header. */
function pcmToWav(pcm: Buffer, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Write a media item to disk and return its path. Files from URI delivery are downloaded. */
export async function save(m: Media, opts: { dir?: string; name?: string; hint: string; index?: number }) {
  const ext = EXT[m.mime] ?? (m.kind === "image" ? "png" : m.kind === "audio" ? "wav" : "mp4");
  const base = (opts.name ? opts.name.replace(/\.[a-z0-9]+$/i, "") : `${stamp()}-${slug(opts.hint)}`) + (opts.index ? `-${opts.index + 1}` : "");
  const file = freePath(path.resolve(opts.dir || config.outDir), base, ext);

  if (m.data) {
    let buf = Buffer.from(m.data, "base64");
    if (m.kind === "audio" && ext === "wav" && buf.subarray(0, 4).toString() !== "RIFF") buf = pcmToWav(buf);
    fs.writeFileSync(file, buf);
  } else if (m.uri) {
    await ai().files.download({ file: m.uri, downloadPath: file });
  } else {
    throw new BridgeError("Gemini returned a media item with no data.");
  }
  return file;
}

// ---------- errors ----------

/** The SDK hides Google's error JSON in `body` (or in `message` for older endpoints); pull the readable part out. */
function apiMessage(e: any): string | undefined {
  for (const raw of [e?.body, e?.message]) {
    if (typeof raw !== "string") continue;
    const start = raw.search(/[[{]/);
    if (start < 0) continue;
    try {
      let j = JSON.parse(raw.slice(start));
      if (Array.isArray(j)) j = j[0];
      const m = j?.error?.message;
      if (m) {
        const reason = j.error.details?.find((d: any) => d.reason)?.reason ?? j.error.status;
        return reason ? `${m} [${reason}]` : m;
      }
    } catch {
      // not JSON; fall through
    }
  }
  return undefined;
}

export function apiErrorText(err: unknown): string {
  const e = err as any;
  const status = e?.status ?? e?.statusCode ?? e?.code;
  const msg = apiMessage(e) ?? e?.message ?? String(err);
  let hint = "";
  if (status === 401 || status === 403 || /API key/i.test(msg)) hint = "\nCheck GEMINI_API_KEY.";
  else if (status === 429 || /quota|rate|billing/i.test(msg)) hint = "\nQuota or billing issue: video and speech need billing enabled on the key's Google Cloud project.";
  else if (status === 404 || /not found/i.test(msg)) hint = "\nThe model may be renamed or retired. Run gemini_models, then set the model in the environment.";
  return `Gemini API error${status ? ` (${status})` : ""}: ${msg}${hint}`;
}
