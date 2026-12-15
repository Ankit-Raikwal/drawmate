// The website engine: drives gemini.google.com in a real Chrome or Edge on the bridge's own profile, signed in by
// hand once with `drawmate web-login`. For personal use: automating the consumer website is outside
// Google's terms, so it stays off until the user signs in (with a spare account), and it is paced like a person
// using the site: one request at a time, a gap between images, a daily cap.
//
// How it works, following the better open-source Gemini web MCPs: the browser is the user's installed Chrome/Edge
// started as a normal process (no Playwright launch flags), attached over CDP with Patchright (a Playwright fork
// that avoids the usual automation leaks); the prompt goes in as real input events; full-size images come from
// Gemini's own download button. Selectors are lists with fallbacks because Google changes the page.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Locator, type Page } from "patchright-core";
import { config } from "./config.js";
import { BridgeError, ImageLimitError, killTree, QuotaError, sleep, UnavailableError } from "./util.js";

const IS_WIN = process.platform === "win32";
const homeDir = () => config.web.home;
const profileDir = () => path.join(homeDir(), "profile");
const stateFile = () => path.join(homeDir(), "state.json");
const readyFile = () => path.join(homeDir(), "signed-in.json");
const TMP = path.join(os.tmpdir(), "claude-gemini-bridge", "web");

const LOGIN_CMD = "drawmate web-login";
const loginHelp = () =>
  `Gemini website: the bridge's browser profile is not signed in. Run \`node "${path.resolve(process.argv[1] ?? "dist/index.js")}" web-login\` ` +
  `(or \`npx ${LOGIN_CMD}\`) in a terminal and sign in with your spare Google account.`;

// ---------------- selectors ----------------

export const SEL = {
  composer: [
    'rich-textarea .ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'input-area-v2 div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"][role="textbox"]',
  ],
  send: [
    "button.send-button:not([disabled]):not(.stop)",
    'button[aria-label*="Send message" i]:not([disabled])',
    'button[aria-label*="Send" i]:not([disabled])',
    'button[aria-label*="Submit" i]:not([disabled])',
  ],
  stop: ['button[aria-label*="Stop" i]', "button.send-button.stop"],
  // Signed out, Gemini still works (as a guest) and shows "Sign in" buttons; checked before the composer.
  signIn: [
    'button:text-is("Sign in")',
    'a:text-is("Sign in")',
    '[role="button"]:text-is("Sign in")',
    '[data-test-id="sign-in-button"]',
    'a[href*="accounts.google.com/ServiceLogin"]',
  ],
  account: ['a[aria-label^="Google Account"]', 'button[aria-label^="Google Account"]', 'a[href*="SignOutOptions"]'],
  upload: [
    'button[aria-label="Upload & tools"]',
    'button[aria-label*="Upload & tools" i]',
    'button[aria-label*="upload file menu" i]',
    'button[aria-label*="Add files" i]',
    '[data-test-id="upload-image-button"]',
  ],
  // The menu holds a visible gem-menu-item and a hidden legacy button with the same label.
  uploadItem: [
    'gem-menu-item[role="menuitem"]:has-text("Upload files")',
    '[role="menuitem"][aria-label^="Upload files" i]',
    'button[aria-label^="Upload files" i]',
    '[data-test-id="local-images-files-uploader-button"]',
    '[data-test-id*="local-image" i]',
    '[role="menuitem"]:has-text("Upload files")',
    'button:has-text("Upload files")',
    '[role="menuitem"]:has-text("Upload")',
  ],
  uploading: ['[aria-label*="Uploading" i]', "uploader mat-progress-spinner", "mat-progress-spinner"],
  toast: ["mat-snack-bar-container", '[role="alert"]'],
  download: ['button[aria-label*="Download" i]', 'button:has-text("Download")'],
  dialog: ["mat-dialog-container", '[role="alertdialog"]', '[role="dialog"]'],
};

/** Dialog buttons, by accessible name. Ones that accept terms are never clicked by the bridge: the user decides. */
const AGREE = /^\s*(I agree|Agree|Accept|Accept all)\s*$/i;
const DISMISS = /^\s*(Close|Got it|No thanks|Not now|Dismiss|Maybe later|Skip)\s*$/i;

async function visibleButton(scope: Locator, name: RegExp): Promise<Locator | null> {
  const b = scope.getByRole("button", { name }).filter({ visible: true }).first();
  return (await b.count()) ? b : null;
}

/**
 * Deal with a modal Gemini put in the way: close notices and promos, but stop at anything that asks the user to
 * agree to terms (for example the one-time "Creating content from images and files" notice before an upload).
 */
async function clearDialogs(page: Page) {
  for (let i = 0; i < 3; i++) {
    const dlg = await first(page, SEL.dialog);
    if (!dlg) return;
    const title = (await dlg.innerText().catch(() => "")).trim().split(/\n/)[0].slice(0, 120);
    if (await visibleButton(dlg, AGREE)) {
      throw new BridgeError(
        `Gemini website is waiting for you to agree to a notice: "${title}". The bridge doesn't accept terms for you. ` +
          "Run web-login, open Gemini in that window, do the same step by hand (for an upload notice: attach any image), " +
          "click Agree if you're happy to, close the window, then try again.",
      );
    }
    const close = await visibleButton(dlg, DISMISS);
    if (close) await humanClick(page, close);
    else await page.keyboard.press("Escape");
    await pause(500, 1000);
  }
}

type Scope = { locator(selector: string): Locator };

/** The first visible match among `selectors`, waiting up to `waitMs`. Hidden duplicates are skipped. */
async function first(scope: Scope, selectors: string[], waitMs = 0): Promise<Locator | null> {
  const end = Date.now() + waitMs;
  for (;;) {
    for (const s of selectors) {
      const l = scope.locator(s).filter({ visible: true }).first();
      if (await l.isVisible().catch(() => false)) return l;
    }
    if (Date.now() >= end) return null;
    await sleep(300);
  }
}

/** A short random pause, so actions are not machine-regular. */
const pause = (min = 400, max = 1200) => sleep(min + Math.random() * (max - min));

// ---------------- human-like input ----------------
// Google's anti-bot check reads how the page is used. Gemini 4 Neon refused every request whose clicks arrived with
// no mouse movement (the cursor jumping straight onto each button, seconds after load), but answered once the cursor
// moved there in many small steps after a few seconds of moving around, exactly as when the user clicks by hand.
// Text can still go in as one paste.

const rand = (a: number, b: number) => a + Math.random() * (b - a);

/** Move the cursor around the page a few times, like someone reading it. */
async function wander(page: Page, moves: number) {
  const vp = page.viewportSize() ?? { width: 1366, height: 800 };
  for (let i = 0; i < moves; i++) {
    await page.mouse.move(rand(0.1, 0.9) * vp.width, rand(0.15, 0.85) * vp.height, { steps: Math.floor(rand(18, 40)) });
    await sleep(rand(150, 600));
  }
}

/** A few seconds of looking around after a page loads, before doing anything. */
async function warmUp(page: Page) {
  await wander(page, Math.floor(rand(6, 10)));
  await page.mouse.wheel(0, rand(120, 260));
  await pause(400, 900);
  await page.mouse.wheel(0, -rand(120, 260));
  await pause(300, 700);
}

/** Move the cursor onto the element in small steps (and hover it). */
async function moveTo(page: Page, target: Locator) {
  await target.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
  const b = await target.boundingBox();
  if (!b) throw new Error("element has no position on the page");
  await page.mouse.move(b.x + b.width * rand(0.3, 0.7), b.y + b.height * rand(0.3, 0.7), { steps: Math.floor(rand(20, 45)) });
}

/** Click like a person: travel to the element, pause, press and release. */
async function humanClick(page: Page, target: Locator) {
  await moveTo(page, target);
  await sleep(rand(120, 350));
  await page.mouse.down();
  await sleep(rand(50, 140));
  await page.mouse.up();
}

// ---------------- browser ----------------

export function findBrowser(): { path: string; name: string } | null {
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || "";
  const c: [string, string][] = [];
  if (config.web.browser) c.push([config.web.browser, path.basename(config.web.browser).replace(/\.exe$/i, "")]);
  if (IS_WIN) {
    c.push(
      [path.join(pf, "Google", "Chrome", "Application", "chrome.exe"), "Chrome"],
      [path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"), "Chrome"],
      [path.join(local, "Google", "Chrome", "Application", "chrome.exe"), "Chrome"],
      [path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"), "Edge"],
      [path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"), "Edge"],
    );
  } else if (process.platform === "darwin") {
    c.push(["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "Chrome"], ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "Edge"]);
  } else {
    c.push(["/usr/bin/google-chrome", "Chrome"], ["/usr/bin/google-chrome-stable", "Chrome"], ["/usr/bin/microsoft-edge", "Edge"], ["/usr/bin/chromium", "Chromium"]);
  }
  const hit = c.find(([p]) => p && fs.existsSync(p));
  return hit ? { path: hit[0], name: hit[1] } : null;
}

function requireBrowser() {
  const b = findBrowser();
  if (!b) throw new UnavailableError("Gemini website: no Chrome or Edge found. Install Google Chrome, or set GEMINI_WEB_BROWSER to a Chrome/Edge executable.");
  return b;
}

/** Keep the browser from staying alive in the background after its window closes (Chrome/Edge "background apps"). */
function prepareProfile() {
  const profile = profileDir();
  fs.mkdirSync(profile, { recursive: true });
  const file = path.join(profile, "Local State");
  let j: any = {};
  try {
    j = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // first run
  }
  if (j.background_mode?.enabled === false) return;
  j.background_mode = { ...(j.background_mode ?? {}), enabled: false };
  fs.writeFileSync(file, JSON.stringify(j));
}

function browserArgs(opts: { debug: boolean; visible: boolean; url: string }) {
  // msImplicitSignin: stop Edge signing the profile in to the Windows Microsoft account (Chrome ignores it).
  const a = [`--user-data-dir=${profileDir()}`, "--no-first-run", "--no-default-browser-check", "--lang=en-US", "--disable-features=Translate,msImplicitSignin", "--window-size=1366,900"];
  if (opts.debug) {
    // Port 0: the browser picks a free port and writes it to DevToolsActivePort in the profile.
    a.push("--remote-debugging-port=0", "--disable-blink-features=AutomationControlled");
    // Off-screen windows count as hidden; keep the page rendering anyway.
    a.push("--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling");
  }
  a.push(opts.visible ? "--window-position=60,40" : "--window-position=-2400,-2400", opts.url);
  return a;
}

type Session = { browser: Browser; page: Page; proc?: ChildProcess; name: string };
let session: Session | null = null;
let idleTimer: NodeJS.Timeout | undefined;

function activePort(): number | undefined {
  try {
    return Number(fs.readFileSync(path.join(profileDir(), "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]) || undefined;
  } catch {
    return undefined;
  }
}

async function tryConnect(port: number): Promise<Browser | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    return await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 20_000 });
  } catch {
    return null;
  }
}

async function attach(browser: Browser, name: string, proc?: ChildProcess): Promise<Session> {
  const ctx = browser.contexts()[0];
  if (!ctx) throw new BridgeError("Gemini website: the browser has no window to use.");
  const pages = ctx.pages();
  // Skip the browser's own pages (edge://, chrome://), which can't be driven.
  const page = pages.find((p) => p.url().includes("gemini.google.com")) ?? pages.find((p) => /^(about:blank|https?:)/.test(p.url())) ?? (await ctx.newPage());
  const s: Session = { browser, page, proc, name };
  browser.on("disconnected", () => {
    if (session === s) session = null;
  });
  session = s;
  return s;
}

async function ensureSession(): Promise<Session> {
  if (session?.browser.isConnected() && !session.page.isClosed()) return session;
  session = null;
  const br = requireBrowser();
  // A browser left running by an earlier bridge process: reuse it.
  const old = activePort();
  if (old) {
    const b = await tryConnect(old);
    if (b) return attach(b, br.name);
  }
  fs.rmSync(path.join(profileDir(), "DevToolsActivePort"), { force: true });
  prepareProfile();
  const proc = spawn(br.path, browserArgs({ debug: true, visible: config.web.show, url: "about:blank" }), { stdio: "ignore" });
  proc.unref();
  let exited = false;
  proc.on("exit", () => (exited = true));
  proc.on("error", () => (exited = true));
  const end = Date.now() + 45_000;
  while (Date.now() < end) {
    await sleep(500);
    const port = activePort();
    if (port) {
      const b = await tryConnect(port);
      if (b) return attach(b, br.name, proc);
    }
    if (exited && !port) {
      throw new BridgeError(
        `Gemini website: ${br.name} closed straight away. The bridge's browser profile is probably open in another window ` +
          "(the sign-in window?). Close that window and try again.",
      );
    }
  }
  if (proc.pid) killTree(proc.pid);
  throw new BridgeError(`Gemini website: ${br.name} did not open its control port within 45 seconds.`);
}

/** Close the bridge's browser (gracefully, so the sign-in cookies are written). */
export async function close() {
  clearTimeout(idleTimer);
  const s = session;
  session = null;
  if (!s) return;
  try {
    const cdp = await s.browser.newBrowserCDPSession();
    await cdp.send("Browser.close");
  } catch {
    // already closing
  }
  await sleep(1500);
  if (s.proc?.pid && s.proc.exitCode === null) killTree(s.proc.pid);
}

function closeWhenIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => void close(), config.web.idleCloseMin * 60_000);
  idleTimer.unref();
}

// Last resort when the bridge exits without closing the browser.
process.on("exit", () => {
  const pid = session?.proc?.pid;
  if (pid && session?.proc?.exitCode === null) killTree(pid);
});

// ---------------- state: pacing, daily cap, limit ----------------

/** `count` is images sent today, `texts` questions sent today. */
type WebState = { day?: string; count?: number; texts?: number; lastAt?: string; limitUntil?: string; limitText?: string };
export type Kind = "image" | "text";

function readState(): WebState {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), "utf8"));
  } catch {
    return {};
  }
}

function writeState(s: WebState) {
  fs.mkdirSync(homeDir(), { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2));
}

const today = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local time

export function usedToday(kind: Kind = "image"): number {
  const s = readState();
  if (s.day !== today()) return 0;
  return (kind === "image" ? s.count : s.texts) ?? 0;
}

export function limitUntil(): Date | undefined {
  const s = readState();
  const d = s.limitUntil ? new Date(s.limitUntil) : undefined;
  return d && d.getTime() > Date.now() ? d : undefined;
}

function nextMidnight() {
  const d = new Date();
  d.setHours(24, 5, 0, 0);
  return d;
}

/** Wait out the gap since the last message, or refuse when today's cap for this kind is reached. */
async function pace(kind: Kind) {
  if (kind === "image" && usedToday("image") >= config.web.dailyCap) {
    throw new ImageLimitError(
      `The Gemini website has made ${config.web.dailyCap} images today, the daily cap that keeps the account safe. ` +
        "It resets at midnight (GEMINI_WEB_DAILY_CAP changes the cap).",
      nextMidnight(),
    );
  }
  if (kind === "text" && usedToday("text") >= config.web.dailyTextCap) {
    throw new QuotaError(
      `The Gemini website has answered ${config.web.dailyTextCap} questions today, the daily cap that keeps the account safe. ` +
        "It resets at midnight (GEMINI_WEB_DAILY_TEXT_CAP changes the cap).",
    );
  }
  const last = readState().lastAt;
  const gap = (kind === "image" ? config.web.minGapSec : config.web.minGapTextSec) * 1000 * (1 + Math.random() * 0.8);
  const wait = last ? new Date(last).getTime() + gap - Date.now() : 0;
  if (wait > 0) await sleep(wait);
}

export function recordSend(kind: Kind) {
  const s = readState();
  const d = today();
  const fresh = s.day !== d;
  writeState({
    ...s,
    day: d,
    count: (fresh ? 0 : (s.count ?? 0)) + (kind === "image" ? 1 : 0),
    texts: (fresh ? 0 : (s.texts ?? 0)) + (kind === "text" ? 1 : 0),
    lastAt: new Date().toISOString(),
  });
}

const LIMIT_TEXT =
  /(reached|hit|used up) (your|the|today's|my) [\w\s-]*limit|limit (for|on) [\w\s-]*images?|(can't|cannot|can not) (create|generate|make) (any )?more images|come back (later|tomorrow)|try again (later|tomorrow)/i;

/** If Gemini's reply says the image limit is used up, remember until when and return it. */
export function noteLimit(reply: string): Date | undefined {
  if (!LIMIT_TEXT.test(reply)) return undefined;
  const until = /tomorrow/i.test(reply) ? nextMidnight() : new Date(Date.now() + 60 * 60_000);
  writeState({ ...readState(), limitUntil: until.toISOString(), limitText: reply.slice(0, 300) });
  return until;
}

export function clearLimit() {
  const s = readState();
  if (s.limitUntil) writeState({ ...s, limitUntil: undefined, limitText: undefined });
}

// ---------------- page steps ----------------

export function withEnglish(url: string) {
  const u = new URL(url);
  if (!u.searchParams.has("hl")) u.searchParams.set("hl", "en");
  return u.toString();
}

export function samePage(a: string, b: string) {
  const strip = (u: string) => u.replace(/[?#].*$/, "").replace(/\/$/, "");
  return strip(a) === strip(b);
}

async function openChat(page: Page, url: string) {
  if (!samePage(page.url(), url)) await page.goto(withEnglish(url), { waitUntil: "domcontentloaded", timeout: 60_000 });
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const u = page.url();
    if (/accounts\.google\.com|ServiceLogin|\/signin/i.test(u)) throw new UnavailableError(loginHelp());
    if (/google\.com\/sorry|recaptcha/i.test(u)) {
      writeState({ ...readState(), limitUntil: new Date(Date.now() + 6 * 3_600_000).toISOString(), limitText: "Google showed a robot check" });
      throw new UnavailableError(
        "Gemini website: Google showed a robot check. The website engine is paused for 6 hours; run web-login and clear the check by hand if you want it sooner.",
      );
    }
    if (await first(page, SEL.signIn)) throw new UnavailableError(loginHelp());
    if (await first(page, SEL.composer)) {
      // The sign-in buttons can render a moment after the composer; look once more before trusting it.
      await sleep(1500);
      if (await first(page, SEL.signIn)) throw new UnavailableError(loginHelp());
      return;
    }
    await sleep(500);
  }
  throw new BridgeError(`Gemini website: the chat page did not load (now at ${page.url()}).`);
}

/** "Name (email)" of the signed-in account. The account link sits in a hidden header, so visibility isn't required. */
async function accountLabel(page: Page): Promise<string | undefined> {
  for (const s of SEL.account) {
    const label = await page
      .locator(s)
      .first()
      .getAttribute("aria-label", { timeout: 2000 })
      .catch(() => null);
    if (label) return label.replace(/\s+/g, " ").replace(/^Google Account:\s*/i, "").replace(/,\s*Google membership.*$/i, "").trim();
  }
  return undefined;
}

function noteAccount(account: string | undefined) {
  if (!account || signedInAs() === account) return;
  let j: any = {};
  try {
    j = JSON.parse(fs.readFileSync(readyFile(), "utf8"));
  } catch {
    // written below
  }
  fs.writeFileSync(readyFile(), JSON.stringify({ ...j, account }, null, 2));
}

async function upload(page: Page, files: string[]) {
  const trigger = await first(page, SEL.upload, 10_000);
  if (!trigger) throw new BridgeError("Gemini website: could not find the upload button.");
  // Like a person: open the menu, pick "Upload files", choose the files in the file chooser.
  const chooserP = page.waitForEvent("filechooser", { timeout: 15_000 });
  chooserP.catch(() => undefined);
  await humanClick(page, trigger);
  await pause();
  const item = await first(page, SEL.uploadItem, 4000);
  if (item) {
    await humanClick(page, item);
    await sleep(1500);
    await clearDialogs(page); // the first upload on an account shows a notice to agree to
  }
  const chooser = item ? await chooserP.catch(() => null) : null;
  if (chooser) await chooser.setFiles(files);
  else {
    // Fallback: hand the files to the page's own (hidden) file input.
    await page.keyboard.press("Escape");
    const images = files.every((f) => /\.(png|jpe?g|webp|gif|heic|bmp)$/i.test(f));
    const input = page.locator(images ? 'input[type="file"][accept*="image"]' : 'input[type="file"]').first();
    if (!(await input.count())) throw new BridgeError("Gemini website: could not find a way to upload files (no file chooser or file input).");
    await input.setInputFiles(files);
  }
  // Wait for the previews to finish uploading.
  await sleep(2000);
  const end = Date.now() + 90_000;
  while (Date.now() < end && (await first(page, SEL.uploading))) await sleep(500);
  const toast = await first(page, SEL.toast);
  const msg = toast ? (await toast.innerText().catch(() => "")).trim() : "";
  if (/upload|file|failed|couldn't|could not/i.test(msg)) throw new BridgeError(`Gemini website: upload failed: ${msg}`);
}

async function send(page: Page, text: string) {
  await clearDialogs(page);
  const box = await first(page, SEL.composer, 15_000);
  if (!box) throw new BridgeError("Gemini website: could not find the message box.");
  await humanClick(page, box);
  await pause(300, 800);
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.press("Backspace");
  // One trusted insert, like a paste; long briefs typed key by key would take minutes.
  await page.keyboard.insertText(text);
  await pause();
  let btn = await first(page, SEL.send, 5000);
  if (!btn) {
    // The editor enables Send only after real key input.
    await page.keyboard.type(" ", { delay: 40 });
    await page.keyboard.press("Backspace");
    btn = await first(page, SEL.send, 3000);
  }
  if (btn) await humanClick(page, btn);
  else await page.keyboard.press("Enter");
}

type Answer = { last: Locator; srcs: string[]; text: string };

/** Wait for the new reply to finish: Stop gone, and its images (or text) unchanged for a few seconds. */
async function waitForAnswer(page: Page, before: number, timeoutMs: number, kind: Kind): Promise<Answer> {
  const start = Date.now();
  let lastKey = "";
  let stableSince = 0;
  while (Date.now() - start < timeoutMs) {
    await sleep(1500);
    const responses = page.locator("model-response");
    const n = await responses.count();
    if (n <= before) {
      if (Date.now() - start > 90_000) throw new BridgeError("Gemini website: Gemini did not start answering within 90 seconds.");
      continue;
    }
    const last = responses.nth(n - 1);
    const busy = !!(await first(page, SEL.stop));
    const snap = await last.evaluate((el) => ({
      srcs: [...el.querySelectorAll("img")].filter((i) => i.complete && i.naturalWidth > 200 && i.naturalHeight > 200).map((i) => i.src),
      text: (el as HTMLElement).innerText.trim(),
    }));
    if (busy) {
      lastKey = "";
      continue;
    }
    const key = JSON.stringify(snap);
    if (key !== lastKey) {
      lastKey = key;
      stableSince = Date.now();
      continue;
    }
    // When an image is expected, a text-only reply waits longer: the image may still be on its way.
    const settle = snap.srcs.length || kind === "text" ? 2500 : 10_000;
    if (Date.now() - stableSince >= settle) return { last, ...snap };
  }
  throw new BridgeError(`Gemini website: no finished reply within ${Math.round(timeoutMs / 1000)} seconds.`);
}

/** Gemini's own failure replies (short canned texts, not answers). */
const GEMINI_ERROR = /^(I seem to be encountering an error|I encountered an error|Something went wrong|An error occurred|I'm having a hard time fulfilling your request)/i;

/** The answer itself, without the reply's buttons and labels. */
async function replyText(last: Locator): Promise<string> {
  const body = last.locator("message-content").last();
  const t = (await body.count()) ? await body.innerText().catch(() => "") : "";
  return (t || (await last.innerText().catch(() => ""))).trim();
}

/** Website models: "fast" is Everyday help (4 Hydrogen), "best" is Deeper analysis (4 Neon). */
const MODES = {
  fast: { item: /Everyday help/i, label: /Hydrogen|Everyday/i },
  best: { item: /Deeper analysis/i, label: /Neon|Deeper/i },
} as const;

async function selectMode(page: Page, want: keyof typeof MODES) {
  const picker = await first(page, ['button[aria-label^="Open mode picker" i]'], 5000);
  if (!picker) throw new BridgeError("Gemini website: could not find the model picker.");
  if (MODES[want].label.test((await picker.getAttribute("aria-label")) ?? "")) return;
  await humanClick(page, picker);
  // The menu isn't in the usual overlay container, so look anywhere on the page.
  const item = page.getByText(MODES[want].item).filter({ visible: true }).first();
  await item.waitFor({ state: "visible", timeout: 5000 }).catch(() => undefined);
  if (!(await item.count())) {
    await page.keyboard.press("Escape");
    throw new BridgeError(`Gemini website: the model picker has no "${want === "best" ? "Deeper analysis" : "Everyday help"}" option.`);
  }
  await humanClick(page, item);
  await pause();
}

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

/** Save the reply's images: full size through Gemini's download button, else the shown image. */
async function download(page: Page, last: Locator, srcs: string[], dir: string): Promise<string[]> {
  const out: string[] = [];
  const buttons = last.locator(SEL.download.join(", "));
  for (const [i, src] of srcs.entries()) {
    let file: string | undefined;
    try {
      const img = last.locator(`img[src="${src.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`).first();
      await moveTo(page, img);
      await pause(300, 700);
      const count = await buttons.count();
      const btn = count >= srcs.length ? buttons.nth(i) : buttons.first();
      const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), humanClick(page, btn)]);
      file = path.join(dir, `${i + 1}-${(dl.suggestedFilename() || "gemini.png").replace(/[^\w.-]+/g, "_")}`);
      await dl.saveAs(file);
    } catch {
      file = undefined;
    }
    if (!file) {
      try {
        let body: Buffer | undefined;
        let type = "";
        if (/^(blob|data):/.test(src)) {
          const r = await last.evaluate(async (_el, u) => {
            const b = await (await fetch(u)).blob();
            const bytes = new Uint8Array(await b.arrayBuffer());
            let s = "";
            for (let k = 0; k < bytes.length; k += 0x8000) s += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
            return { type: b.type, b64: btoa(s) };
          }, src);
          body = Buffer.from(r.b64, "base64");
          type = r.type;
        } else {
          const res = await page.context().request.get(src, { timeout: 60_000 });
          if (res.ok()) {
            body = await res.body();
            type = res.headers()["content-type"] ?? "";
          }
        }
        if (body?.length) {
          file = path.join(dir, `${i + 1}-preview.${EXT[type.split(";")[0]] ?? "png"}`);
          fs.writeFileSync(file, body);
        }
      } catch {
        // nothing more to try
      }
    }
    if (file) out.push(file);
  }
  return out;
}

// ---------------- public ----------------

/** Set up (signed in once) and not turned off. */
export function ready(): boolean {
  return config.web.enabled && fs.existsSync(readyFile()) && !!findBrowser();
}

export function signedInAs(): string | undefined {
  try {
    return JSON.parse(fs.readFileSync(readyFile(), "utf8")).account || undefined;
  } catch {
    return undefined;
  }
}

/** Website work runs one request at a time, like a person in one tab. */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
}

export type WebResult = { chatUrl: string; images: string[]; text: string; seconds: number; browser: string };

/** Ask for an image on the website (in `chatUrl`, or a new chat) and collect the images in the reply. */
export function generate(opts: { prompt: string; files?: string[]; chatUrl?: string }): Promise<WebResult> {
  return run({ ...opts, kind: "image" });
}

/** Ask Gemini a question on the website; "best" uses Deeper analysis (4 Neon). */
export function ask(opts: { prompt: string; files?: string[]; chatUrl?: string; quality?: "fast" | "best" }): Promise<WebResult> {
  return run({ ...opts, kind: "text" });
}

function run(opts: { prompt: string; files?: string[]; chatUrl?: string; kind: Kind; quality?: "fast" | "best" }): Promise<WebResult> {
  return serial(async () => {
    const blocked = opts.kind === "image" ? limitUntil() : undefined;
    if (blocked) throw new ImageLimitError(`Gemini website: the image limit is used up (${readState().limitText ?? "limit reached"}).`, blocked);
    await pace(opts.kind);
    const started = Date.now();
    const s = await ensureSession();
    // The caller copies the images out before the next request, which clears this folder.
    const dir = path.join(TMP, "downloads");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    try {
      const page = s.page;
      await openChat(page, opts.chatUrl || config.web.url);
      await warmUp(page);
      if (!signedInAs()) noteAccount(await accountLabel(page));
      await pause();
      // The site remembers the last model picked; images were tested on Everyday help, so set it every time.
      await selectMode(page, opts.kind === "text" ? (opts.quality ?? "fast") : "fast");
      await wander(page, 2);
      if (opts.files?.length) await upload(page, opts.files);
      const before = await page.locator("model-response").count();
      await send(page, opts.prompt);
      recordSend(opts.kind);
      const timeout = (opts.kind === "image" ? config.web.imageTimeout : config.web.textTimeout) * 1000;
      const ans = await waitForAnswer(page, before, timeout, opts.kind);
      const images = ans.srcs.length ? await download(page, ans.last, ans.srcs, dir) : [];
      const text = await replyText(ans.last);
      if (!images.length && GEMINI_ERROR.test(text)) throw new BridgeError(`Gemini website: Gemini replied with an error: "${text.slice(0, 200)}". Try again in a minute, or use agy.`);
      if (opts.kind === "image") {
        if (images.length) clearLimit();
        else {
          const until = noteLimit(text);
          if (until) throw new ImageLimitError(`Gemini website: the image limit is used up. Gemini said: ${text}`, until);
        }
      }
      return { chatUrl: page.url(), images, text, seconds: Math.round((Date.now() - started) / 1000), browser: s.name };
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      const shot = path.join(TMP, `error-${started}.png`);
      const saved = await s.page.screenshot({ path: shot }).then(
        () => true,
        () => false,
      );
      throw new BridgeError(`Gemini website step failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}${saved ? `\nScreenshot: ${shot}` : ""}`);
    } finally {
      closeWhenIdle();
    }
  });
}

export function statusLines(): string[] {
  if (!config.web.enabled) return ["Website: turned off (GEMINI_BRIDGE_WEB=0)"];
  const br = findBrowser();
  if (!fs.existsSync(readyFile())) return [`Website: not set up (ask Claude to set up the website way, or run npx ${LOGIN_CMD}, to sign in a spare Google account)${br ? "" : "; no Chrome or Edge found"}`];
  const blocked = limitUntil();
  return [
    `Website: ready, ${br?.name ?? "NO BROWSER FOUND"}, signed in as ${signedInAs() ?? "unknown"}`,
    `  Today: ${usedToday("image")} of ${config.web.dailyCap} images, ${usedToday("text")} of ${config.web.dailyTextCap} questions` +
      `${blocked ? `; image LIMIT until ${blocked.toLocaleString()} (${readState().limitText ?? ""})` : ""}`,
    "  Models: fast = Gemini 4 Hydrogen (Everyday help), best = Gemini 4 Neon (Deeper analysis)",
  ];
}

// ---------------- sign-in ----------------

/**
 * Open the bridge's browser profile for the user to sign in, then check it. Used by `drawmate web-login`, by setup,
 * and by the gemini_web_login tool, which passes its own log because stdout is the MCP channel there.
 * Runs in the request queue, so it never closes a browser that a request is using.
 */
export function runLogin(log: (line: string) => void = (line) => console.log(line)): Promise<number> {
  return serial(() => login(log));
}

async function login(log: (line: string) => void): Promise<number> {
  const br = findBrowser();
  if (!br) {
    log("\n  ✗ No Chrome or Edge found. Install Google Chrome, or set GEMINI_WEB_BROWSER.\n");
    return 1;
  }
  // A bridge browser still running would hold the profile.
  const port = activePort();
  if (port) {
    const b = await tryConnect(port);
    if (b) {
      await attach(b, br.name);
      await close();
    }
  }
  prepareProfile();
  log(
    [
      "",
      "Gemini website: sign-in",
      "",
      "  This sets up the website way of using the bridge: it runs gemini.google.com in a browser on its own profile.",
      "  Google's terms don't allow automating the Gemini website, so the account could be restricted. Use a",
      "  SPARE Google account that has your Google AI plan (a family-shared member works), never your main one.",
      "",
      `  Opening ${br.name} with the bridge's own profile (${profileDir()}).`,
      "  1. Sign in with the spare account.",
      "  2. Wait until the Gemini chat page loads.",
      "  3. Close the browser window.",
      "",
    ].join("\n"),
  );
  const opened = Date.now();
  const proc = spawn(br.path, browserArgs({ debug: false, visible: true, url: "https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app" }), { stdio: "ignore" });
  await new Promise<void>((resolve) => {
    proc.on("exit", () => resolve());
    proc.on("error", () => resolve());
  });
  if (Date.now() - opened < 4000) {
    log(`  ✗ ${br.name} closed straight away: the bridge's profile is open in another window. Close it and run this again.\n`);
    return 1;
  }
  log("  … checking the sign-in");
  try {
    const s = await ensureSession();
    await openChat(s.page, config.web.url);
    const account = await accountLabel(s.page);
    fs.writeFileSync(readyFile(), JSON.stringify({ at: new Date().toISOString(), account: account ?? "" }, null, 2));
    log(`  ✓ Signed in${account ? ` (${account})` : ""}. The website way is ready to use.\n`);
    return 0;
  } catch (e) {
    log(`  ✗ ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    await close();
  }
}
