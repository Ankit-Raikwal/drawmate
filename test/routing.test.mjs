import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultEngine, onEngines, planEngines, ranOut, whyNot } from "../dist/routing.js";
import { BridgeError, BusyError, ImageLimitError, QuotaError, UnavailableError } from "../dist/util.js";

describe("defaultEngine", () => {
  it("returns explicit choice when user has chosen", () => {
    assert.deepEqual(defaultEngine({ chosen: "web", isSetUp: () => true }), { choice: "web", chosen: true });
  });

  it("follows what is set up when not chosen", () => {
    assert.deepEqual(defaultEngine({ isSetUp: () => true }), { choice: "both", chosen: false });
    assert.deepEqual(defaultEngine({ isSetUp: (e) => e === "web" }), { choice: "web", chosen: false });
    assert.deepEqual(defaultEngine({ isSetUp: (e) => e === "agy" }), { choice: "agy", chosen: false });
    assert.deepEqual(defaultEngine({ isSetUp: () => false }), { choice: "agy", chosen: false });
  });
});

describe("planEngines", () => {
  it("rejects explicit web when web is not set up", () => {
    assert.throws(
      () => planEngines("web", undefined, { isSetUp: (e) => e === "agy", webStatusLine: () => "Website: not set up" }),
      (err) => err instanceof UnavailableError && /Website: not set up/.test(err.message),
    );
  });

  it("returns single explicit engine when valid", () => {
    assert.deepEqual(planEngines("agy", undefined, { isSetUp: () => true }), ["agy"]);
    assert.deepEqual(planEngines("web", undefined, { isSetUp: () => true }), ["web"]);
  });

  it("orders 'both' starting with the thread's previous engine", () => {
    const env = { chosen: "both", isSetUp: () => true };
    assert.deepEqual(planEngines(undefined, undefined, env), ["agy", "web"]);
    assert.deepEqual(planEngines(undefined, { conversation: "c1", engine: "agy", updated: "" }, env), ["agy", "web"]);
    assert.deepEqual(planEngines(undefined, { conversation: "u1", engine: "web", updated: "" }, env), ["web", "agy"]);
  });

  it("filters out engines that are not set up", () => {
    assert.deepEqual(planEngines("both", { conversation: "u1", engine: "web", updated: "" }, { isSetUp: (e) => e === "agy" }), ["agy"]);
  });

  it("offers both ways when nothing is set up and the request names none", () => {
    const env = { isSetUp: () => false, setupHelp: () => "pick agy or the website" };
    for (const arg of [undefined, "both"]) {
      assert.throws(() => planEngines(arg, undefined, env), (err) => err instanceof UnavailableError && /pick agy or the website/.test(err.message));
    }
    assert.throws(() => planEngines(undefined, undefined, { ...env, chosen: "agy" }), /pick agy or the website/);
  });

  it("still runs agy when it is named and nothing is set up, so agy's install help shows", () => {
    assert.deepEqual(planEngines("agy", undefined, { isSetUp: () => false }), ["agy"]);
  });
});

describe("onEngines fallback", () => {
  it("returns first engine result with empty note on success", async () => {
    const res = await onEngines(["agy", "web"], async (e) => `ok:${e}`);
    assert.deepEqual(res, { r: "ok:agy", note: "" });
  });

  it("falls back on ImageLimitError, QuotaError, and UnavailableError", async () => {
    const until = new Date("2026-12-13T15:00:00Z");
    const limitRes = await onEngines(
      ["agy", "web"],
      async (e) => {
        if (e === "agy") throw new ImageLimitError("limit", until);
        return "from-web";
      },
      () => "at 3:00 PM",
    );
    assert.equal(limitRes.r, "from-web");
    assert.match(limitRes.note, /Agy couldn't take this \(its image limit is used up until at 3:00 PM\), so the Gemini website did\./);

    const quotaRes = await onEngines(["web", "agy"], async (e) => {
      if (e === "web") throw new QuotaError("quota");
      return "from-agy";
    });
    assert.equal(quotaRes.r, "from-agy");
    assert.match(quotaRes.note, /The Gemini website couldn't take this \(its quota is used up\), so agy did\./);

    const unavailRes = await onEngines(["agy", "web"], async (e) => {
      if (e === "agy") throw new UnavailableError("down");
      return "from-web";
    });
    assert.equal(unavailRes.r, "from-web");
    assert.match(unavailRes.note, /it isn't available right now/);
  });

  it("does not fall back on non-capacity BridgeError", async () => {
    const tried = [];
    await assert.rejects(
      () =>
        onEngines(["agy", "web"], async (e) => {
          tried.push(e);
          throw new BridgeError("bad prompt");
        }),
      (err) => err instanceof BridgeError && err.message === "bad prompt",
    );
    assert.deepEqual(tried, ["agy"]);
  });

  it("rethrows the last engine error when all engines fail", async () => {
    await assert.rejects(
      () =>
        onEngines(["agy", "web"], async (e) => {
          throw new QuotaError(`out:${e}`);
        }),
      (err) => err instanceof QuotaError && err.message === "out:web",
    );
  });

  it("identifies ranOut error classes and whyNot messages", () => {
    assert.equal(ranOut(new QuotaError("q")), true);
    assert.equal(ranOut(new BridgeError("b")), false);
    assert.equal(whyNot(new QuotaError("q")), "its quota is used up");
    assert.equal(ranOut(new BusyError("busy")), true);
    assert.equal(whyNot(new BusyError("busy")), "Google's servers were busy");
  });

  it("moves to the website when agy's servers are busy", async () => {
    const { r, note } = await onEngines(["agy", "web"], async (e) => {
      if (e === "agy") throw new BusyError("busy");
      return "drawn on the website";
    });
    assert.equal(r, "drawn on the website");
    assert.match(note, /servers were busy/);
  });
});
