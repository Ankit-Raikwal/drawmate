import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../dist/config.js";
import { chosenEngine, setDefaultEngine } from "../dist/settings.js";
import { getThread, setThread } from "../dist/threads.js";
import { BridgeError, checkFiles, freePath, slug, stamp } from "../dist/util.js";

describe("settings & threads & utils", () => {
  let tmp;
  let origUserProfile;
  let origHome;
  let origEngineEnv;
  let origOutDir;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cgb-test-"));
    origUserProfile = process.env.USERPROFILE;
    origHome = process.env.HOME;
    origEngineEnv = process.env.GEMINI_BRIDGE_ENGINE;
    origOutDir = config.outDir;
    process.env.USERPROFILE = tmp;
    process.env.HOME = tmp;
    delete process.env.GEMINI_BRIDGE_ENGINE;
    config.outDir = path.join(tmp, "out");
  });

  afterEach(() => {
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origEngineEnv === undefined) delete process.env.GEMINI_BRIDGE_ENGINE;
    else process.env.GEMINI_BRIDGE_ENGINE = origEngineEnv;
    config.outDir = origOutDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("persists default engine and falls back to env with 'auto' migration", () => {
    assert.equal(chosenEngine(), undefined);

    process.env.GEMINI_BRIDGE_ENGINE = "auto";
    assert.equal(chosenEngine(), "both");

    process.env.GEMINI_BRIDGE_ENGINE = "invalid";
    assert.equal(chosenEngine(), undefined);

    setDefaultEngine("web");
    assert.equal(chosenEngine(), "web");
  });

  it("saves and updates threads while preserving lastFile and engine", () => {
    assert.equal(getThread("missing"), undefined);
    setThread(undefined, "conv-1", "a.png", "agy");
    setThread("hero", "", "a.png", "agy");
    assert.equal(getThread("hero"), undefined);

    setThread("hero", "conv-1", "/tmp/a.png", "agy");
    const first = getThread("hero");
    assert.equal(first?.conversation, "conv-1");
    assert.equal(first?.lastFile, "/tmp/a.png");
    assert.equal(first?.engine, "agy");

    setThread("hero", "conv-2");
    const second = getThread("hero");
    assert.equal(second?.conversation, "conv-2");
    assert.equal(second?.lastFile, "/tmp/a.png");
    assert.equal(second?.engine, "agy");
  });

  it("slugifies, timestamps, picks free paths, and validates files", () => {
    assert.equal(slug("  Hello, World!! 123  "), "hello-world-123");
    assert.equal(slug("---"), "gemini");
    assert.match(stamp(new Date(2026, 11, 13, 9, 5, 3)), /^20261213-090503$/);

    const dir = path.join(tmp, "images");
    const p1 = freePath(dir, "icon", "png");
    assert.equal(path.basename(p1), "icon.png");
    fs.writeFileSync(p1, "1");
    const p2 = freePath(dir, "icon", "png");
    assert.equal(path.basename(p2), "icon-2.png");
    fs.writeFileSync(p2, "2");
    const p3 = freePath(dir, "icon", "png");
    assert.equal(path.basename(p3), "icon-3.png");

    assert.deepEqual(checkFiles([p1]), [path.resolve(p1)]);
    assert.throws(() => checkFiles([path.join(dir, "nope.png")]), BridgeError);
    assert.throws(() => checkFiles([dir]), BridgeError);
  });
});
