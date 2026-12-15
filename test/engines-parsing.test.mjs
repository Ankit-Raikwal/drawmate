import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agyError, BUSY_TEXT, busyError, classify, clearImageLimit, imageLimitUntil, imagesSince, lastJson, noteImageLimit } from "../dist/agy.js";
import { config } from "../dist/config.js";
import { BridgeError, BusyError, QuotaError, UnavailableError } from "../dist/util.js";
import { clearLimit, limitUntil, noteLimit, recordSend, samePage, usedToday, withEnglish } from "../dist/web.js";

describe("agy parsing & state", () => {
  let tmp;
  let origUserProfile;
  let origHome;
  let origAgyDataDir;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cgb-agy-"));
    origUserProfile = process.env.USERPROFILE;
    origHome = process.env.HOME;
    origAgyDataDir = process.env.AGY_DATA_DIR;
    process.env.USERPROFILE = tmp;
    process.env.HOME = tmp;
    process.env.AGY_DATA_DIR = path.join(tmp, "agy-data");
  });

  afterEach(() => {
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origAgyDataDir === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = origAgyDataDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("extracts the last valid JSON line from stdout and parses AGY_ERROR", () => {
    const parsed = lastJson('log line\n{not json\n{"status":"SUCCESS","response":"hi"}\n');
    assert.deepEqual(parsed, { status: "SUCCESS", response: "hi" });
    assert.equal(lastJson("plain text"), undefined);

    assert.deepEqual(agyError('warn\nAGY_ERROR: {"status":"UNAUTHENTICATED","short_error":"login needed"}'), {
      status: "UNAUTHENTICATED",
      short_error: "login needed",
    });
  });

  it("classifies timeouts, auth errors, quota errors, and generic errors", () => {
    const timeoutErr = classify({ code: null, stdout: "", stderr: "", killed: true }, undefined, "Image generation");
    assert.ok(timeoutErr instanceof BridgeError);
    assert.match(timeoutErr.message, /timed out/);

    const authErr = classify({ code: 1, stdout: "", stderr: 'AGY_ERROR: {"status":"UNAUTHENTICATED"}', killed: false }, undefined, "Gemini");
    assert.ok(authErr instanceof UnavailableError);

    const quotaErr = classify({ code: 1, stdout: "", stderr: "", killed: false }, { status: "ERROR", error: "429 RESOURCE_EXHAUSTED" }, "Gemini");
    assert.ok(quotaErr instanceof QuotaError);

    const genericErr = classify({ code: 2, stdout: "", stderr: "unexpected failure", killed: false }, undefined, "Gemini");
    assert.ok(genericErr instanceof BridgeError);
    assert.equal(genericErr.message, "Gemini failed: unexpected failure");
  });

  it("treats Google's no-capacity errors as busy, so engine both moves on", () => {
    const busy = classify(
      { code: 1, stdout: "", stderr: 'AGY_ERROR: {"status":"UNAVAILABLE","short_error":"HTTP 503: No capacity available"}', killed: false },
      undefined,
      "Image generation",
    );
    assert.ok(busy instanceof BusyError);
    assert.ok(busy instanceof UnavailableError);
    assert.match(busy.message, /servers are busy/);

    // The agent reports it in its reply text when the image subagent fails (seen 2026-12-15).
    assert.ok(BUSY_TEXT.test("The `image-generator` subagent returned a server capacity error (`HTTP 503: No capacity available for model gemini-nano-banana-3 on the server`)."));
    assert.ok(!BUSY_TEXT.test("/tmp/work/hero.png"));
    assert.match(busyError("HTTP 503: No capacity available\nmore lines").message, /\(HTTP 503: No capacity available\)/);
  });

  it("tracks image limit reset times and clears them", () => {
    assert.equal(imageLimitUntil(), undefined);
    assert.equal(noteImageLimit("normal answer"), undefined);

    const t0 = Date.now();
    const until = noteImageLimit("You exhausted your capacity; quota resets after 1h 20m.");
    assert.ok(until);
    const deltaMin = Math.round((until.getTime() - t0) / 60_000);
    assert.ok(deltaMin >= 79 && deltaMin <= 81);
    assert.equal(imageLimitUntil()?.toISOString(), until.toISOString());

    clearImageLimit();
    assert.equal(imageLimitUntil(), undefined);
  });

  it("counts images generated in transcripts since a given date", () => {
    const convDir = path.join(process.env.AGY_DATA_DIR, "brain", "conv-1", ".system_generated", "logs");
    fs.mkdirSync(convDir, { recursive: true });
    const now = Date.now();
    const oldTs = new Date(now - 6 * 3_600_000).toISOString();
    const recentTs = new Date(now - 10 * 60_000).toISOString();
    fs.writeFileSync(
      path.join(convDir, "transcript.jsonl"),
      [
        JSON.stringify({ created_at: oldTs, msg: "Generated image is saved at /old.png" }),
        JSON.stringify({ created_at: recentTs, msg: "Generated image is saved at /new1.png" }),
        JSON.stringify({ created_at: recentTs, msg: "other log entry" }),
        "{broken json",
        JSON.stringify({ created_at: recentTs, msg: "Generated image is saved at /new2.png" }),
      ].join("\n"),
    );
    assert.equal(imagesSince(new Date(now - 3_600_000)), 2);
  });
});

describe("web state & URL helpers", () => {
  let tmp;
  let origWebHome;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cgb-web-"));
    origWebHome = config.web.home;
    config.web.home = tmp;
  });

  afterEach(() => {
    config.web.home = origWebHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("counts daily images and texts and resets across days", () => {
    assert.equal(usedToday("image"), 0);
    assert.equal(usedToday("text"), 0);

    recordSend("image");
    recordSend("image");
    recordSend("text");
    assert.equal(usedToday("image"), 2);
    assert.equal(usedToday("text"), 1);

    const statePath = path.join(tmp, "state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    state.day = "2000-01-01";
    fs.writeFileSync(statePath, JSON.stringify(state));
    assert.equal(usedToday("image"), 0);
    assert.equal(usedToday("text"), 0);
  });

  it("tracks and clears web image limits", () => {
    assert.equal(limitUntil(), undefined);
    assert.equal(noteLimit("Here is a picture of a cat"), undefined);

    const until = noteLimit("You have reached your image limit. Try again tomorrow.");
    assert.ok(until);
    assert.ok(limitUntil());

    clearLimit();
    assert.equal(limitUntil(), undefined);
  });

  it("normalizes Gemini URLs", () => {
    assert.equal(withEnglish("https://gemini.google.com/app"), "https://gemini.google.com/app?hl=en");
    assert.equal(withEnglish("https://gemini.google.com/app?hl=fr"), "https://gemini.google.com/app?hl=fr");
    assert.equal(samePage("https://gemini.google.com/app/?hl=en#top", "https://gemini.google.com/app"), true);
    assert.equal(samePage("https://gemini.google.com/app/abc", "https://gemini.google.com/app"), false);
  });
});
