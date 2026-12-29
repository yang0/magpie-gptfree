import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGuiApp } from "./helpers/gui-app-harness.mjs";

const busyValues = (app) => app.posted.filter((m) => m.data?.method === "busy").map((m) => m.data.params.busy);
const routes = (app) => app.fetchCalls.map((c) => c.path);
const startCalls = (app) => routes(app).filter((r) => r === "start").length;
const statusCalls = (app) => routes(app).filter((r) => r === "status").length;
const hidden = (app, id) => app.element(id).classList.contains("hidden");
const preview = {
  count: 2, duplicates: 0, errors: [],
  rows: [
    { line: 1, email: "a***@example.com", format: "standard" },
    { line: 2, email: "b***@example.com", format: "standard" },
  ],
};
const running = {
  id: "job-1", state: "running", mode: "pool", total: 2, done: 1,
  added: 1, reused: 0, failed: 0, result: null, message: "",
  providerConnected: null, providerCount: null,
  events: [{ seq: 1, state: "added", line: 1, email: "a***@example.com" }],
};
const terminal = (state, extra = {}) => ({
  id: "job-1", state, mode: "pool", total: 2, done: 2,
  added: 1, reused: 0, failed: 1,
  result: { total: 2, added: 1, reused: 0, failed: 1, duplicates: 0, invalid: 0 },
  message: "导入已结束", providerConnected: null, providerCount: null,
  events: running.events, ...extra,
});
const START_NETWORK_ERROR = "无法连接本地导入服务，请重新打开 Magpie 插件页面";
const networkError = (message) => {
  const err = new Error(message);
  err.__throwInFetch = true;
  return err;
};
// Harness elements start without dashboard.html's default class="hidden", so
// compare bounds through `hidden()` only after the app itself has set them.
const DRAFT = "a@example.com----pw----SECRET\nb@example.com----pw----SECRET";

function fillDraftAndConsent(app) {
  app.element("consent").checked = true;
  app.element("pasteAccounts").value = DRAFT;
  return app.flush();
}
function clickStart(app) {
  app.click("startButton");
  return app.flush();
}
// scriptedLoad() consumes the per-path queue first, then falls back to
// `responses` (which app.setResponse() updates), so setResponse() can steer
// later backoff retries.
async function scriptedLoad(script, responses = {}) {
  const remaining = Object.fromEntries(Object.entries(script).map(([k, v]) => [k, [...v]]));
  const app = await loadGuiApp({
    responses,
    fetch: async (path) => {
      const step = remaining[path]?.shift();
      if (step === undefined) return undefined;
      if (step instanceof Error) throw step;
      return step;
    },
  });
  const originalSetResponse = app.setResponse;
  app.setResponse = (route, value) => {
    originalSetResponse(route, value);
    remaining[route] = [];
  };
  return app;
}

test("running → idle fully clears the import UI while preserving the draft and repeating idle is a no-op", async () => {
  const app = await loadGuiApp({
    responses: { preview, status: { state: "idle" }, start: { ok: true } },
  });
  try {
    await app.advance(0);
    fillDraftAndConsent(app);
    app.setResponse("status", running);
    await clickStart(app);
    assert.deepEqual(busyValues(app), [true]);
    assert.equal(hidden(app, "progressBox"), false);
    assert.equal(hidden(app, "cancelButton"), false);
    assert.equal(hidden(app, "againButton"), true);
    assert.equal(app.element("progressFill").style.width, "50%");
    assert.equal(app.element("cancelButton").disabled, false);
    assert.equal(app.element("cancelButton").textContent, "停止导入");
    assert.equal(app.element("startButton").disabled, true);
    assert.equal(app.element("pasteAccounts").disabled, true);
    assert.equal(app.element("consent").disabled, true);
    assert.equal(app.element("events").children.length, 1);
    assert.equal(app.activeIntervals(), 1);

    app.element("notice").textContent = "marker";
    app.setResponse("status", { state: "idle" });
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true, false]);
    assert.equal(app.activeIntervals(), 0);
    assert.equal(app.activeTimers(), 0);
    assert.equal(hidden(app, "progressBox"), true);
    assert.equal(hidden(app, "cancelButton"), true);
    assert.equal(hidden(app, "againButton"), true);
    assert.equal(app.element("cancelButton").disabled, false);
    assert.equal(app.element("cancelButton").textContent, "停止导入");
    assert.equal(app.element("startButton").disabled, false);
    assert.equal(app.element("pasteAccounts").disabled, false);
    assert.equal(app.element("consent").disabled, false);
    assert.equal(app.element("checkPaste").disabled, false);
    assert.equal(app.element("clearPaste").disabled, false);
    assert.equal(app.element("skipInvalid").disabled, false);
    assert.equal(app.element("proxyInput").disabled, false);
    assert.equal(app.element("dropzone").classList.contains("disabled"), false);
    assert.equal(app.element("progressFill").style.width, "0%");
    assert.equal(app.element("progressTrack")._attrs["aria-valuenow"], "0");
    assert.equal(app.element("progressCaption").textContent, "准备中…");
    assert.equal(app.element("doneCount").textContent, "0");
    assert.equal(app.element("addedCount").textContent, "0");
    assert.equal(app.element("reusedCount").textContent, "0");
    assert.equal(app.element("failedCount").textContent, "0");
    assert.equal(app.element("events").children.length, 0);
    assert.equal(app.element("notice").textContent, "marker"); // no idle notice
    assert.equal(app.element("pasteAccounts").value, DRAFT);
    assert.equal(app.element("pasteAccounts").disabled, false);
    assert.equal(app.element("startButton").disabled, false);

    // A repeated idle is a no-op: no extra busy message, notice, poll or timer.
    await app.advance(850);
    assert.equal(statusCalls(app), 3);
    assert.deepEqual(busyValues(app), [true, false]);
    assert.equal(app.element("notice").textContent, "marker");
    assert.equal(app.activeIntervals(), 0);
    assert.equal(app.activeTimers(), 0);
  } finally { await app.cleanup(); }
});

test("initial startup seeing idle shows no error, no busy change, no timer, and preserves the draft", async () => {
  const app = await loadGuiApp({ responses: { status: { state: "idle" }, preview } });
  try {
    await app.advance(0);
    assert.equal(app.element("notice").textContent, "");
    assert.deepEqual(busyValues(app), []);
    assert.equal(app.activeIntervals(), 0);
    assert.equal(app.activeTimers(), 0);
    fillDraftAndConsent(app);
    assert.equal(app.element("pasteAccounts").value, DRAFT);
    assert.equal(app.element("pasteAccounts").disabled, false);
    assert.equal(app.element("consent").disabled, false);
    assert.equal(app.element("checkPaste").disabled, false);
  } finally { await app.cleanup(); }
});

test("start accepted but client fetch fails, status says running → restore running UI without duplicate poll or notice", async () => {
  const app = await scriptedLoad({
    status: [{ state: "idle" }, running, running, running],
    start: [networkError("无法连接本地导入服务，请重新打开 Magpie 插件页面")],
  }, { preview });
  try {
    await app.advance(0);
    fillDraftAndConsent(app);
    await clickStart(app);
    app.element("notice").textContent = "before-start";
    assert.equal(startCalls(app), 1);
    assert.equal(statusCalls(app), 2); // boot idle + recovery probe
    assert.deepEqual(busyValues(app), [true]);
    assert.equal(app.element("startButton").disabled, true);
    assert.equal(app.element("pasteAccounts").disabled, true);
    assert.equal(hidden(app, "progressBox"), false);
    assert.equal(hidden(app, "cancelButton"), false);
    assert.equal(hidden(app, "againButton"), true);
    assert.equal(app.element("cancelButton").textContent, "停止导入");
    assert.equal(app.element("cancelButton").disabled, false);
    assert.equal(app.element("progressFill").style.width, "50%");
    assert.equal(app.element("events").children.length, 1); // no duplicated event render
    assert.equal(app.activeIntervals(), 1);
    assert.equal(app.activeTimers(), 0);
    assert.equal(app.element("notice").textContent, "before-start"); // no duplicate success notice
    await app.advance(850);
    assert.equal(startCalls(app), 1);
    assert.equal(statusCalls(app), 3);
    assert.equal(app.activeIntervals(), 1);
    assert.equal(app.activeTimers(), 0);
    assert.deepEqual(busyValues(app), [true]);
    assert.equal(app.element("notice").textContent, "before-start");
  } finally { await app.cleanup(); }
});

for (const [label, httpStatus, errorText] of [
  ["HTTP 422", 422, "Fix TXT validation errors before importing"],
  ["HTTP 403", 403, "Account ownership confirmation required"],
  ["client network error", null, "无法连接本地导入服务，请重新打开 Magpie 插件页面"],
]) {
  test(`start rejected (${label}) and status confirms idle → clear busy and show original start error`, async () => {
    const startReply = httpStatus ? { __status: httpStatus, error: errorText } : networkError(errorText);
    const app = httpStatus
      ? await loadGuiApp({ responses: { preview, start: startReply, status: { state: "idle" } } })
      : await scriptedLoad({ start: [startReply] }, { preview, status: { state: "idle" } });
    try {
      await app.advance(0);
      fillDraftAndConsent(app);
      await clickStart(app);
      assert.equal(startCalls(app), 1);
      assert.equal(statusCalls(app), 2); // boot + confirmation probe
      assert.deepEqual(busyValues(app), []); // no bogus busy=true from start failure
      assert.equal(hidden(app, "progressBox"), true);
      assert.equal(hidden(app, "cancelButton"), true);
      assert.equal(hidden(app, "againButton"), true);
      assert.equal(app.element("startButton").disabled, false);
      assert.equal(app.element("pasteAccounts").disabled, false);
      assert.equal(app.element("progressFill").style.width, "0%");
      assert.equal(app.activeIntervals(), 0);
      assert.equal(app.activeTimers(), 0);
      assert.match(app.element("notice").textContent, new RegExp(errorText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    } finally { await app.cleanup(); }
  });
}

test("start rejected and status probe fails → unknown, no busy=false and backoff preserves original error", async () => {
  for (const [label, badStatus] of [
    ["network error", networkError("status network down")],
    ["HTTP 500", { __status: 500, error: "boom" }],
    ["invalid 200 shape", {}],
  ]) {
    const app = await scriptedLoad({
      status: [{ state: "idle" }, badStatus],
      start: [{ __status: 503, error: "start gateway failed" }],
    }, { preview });
    try {
      await app.advance(0);
      fillDraftAndConsent(app);
      await clickStart(app);
      assert.equal(startCalls(app), 1, label);
      assert.equal(statusCalls(app), 2, label); // boot + confirm probe
      assert.deepEqual(busyValues(app), [], label); // no busy=false verdict
      assert.equal(app.element("pasteAccounts").disabled, true, label); // still busy while unknown
      assert.equal(app.element("startButton").disabled, true, label);
      assert.equal(hidden(app, "progressBox"), false, label);
      assert.equal(app.activeIntervals(), 0, label);
      assert.equal(app.activeTimers(), 1, label); // exactly one backoff retry
      assert.match(app.element("notice").textContent, /start gateway failed/, label);
      assert.match(app.element("notice").textContent, /正在重试确认导入状态/, label);
      assert.doesNotMatch(app.element("notice").textContent, /未启动|导入失败/, label);
      // Backoff retry at +2000ms succeeds with running and restores polling.
      app.setResponse("status", running);
      await app.advance(2000);
      assert.equal(statusCalls(app), 3, label);
      assert.equal(app.activeIntervals(), 1, label);
      assert.equal(app.activeTimers(), 0, label); // only the interval, no leftover retry
      assert.deepEqual(busyValues(app), [true], label);
      assert.equal(startCalls(app), 1, label);
    } finally { await app.cleanup(); }
  }
});

test("unknown after start failure recovers to a real terminal state with original error retained", async () => {
  for (const state of ["completed", "canceled", "error"]) {
    const app = await scriptedLoad({
      status: [{ state: "idle" }, networkError("status network down")],
      start: [networkError(START_NETWORK_ERROR)],
    }, { preview });
    try {
      await app.advance(0);
      fillDraftAndConsent(app);
      await clickStart(app);
      assert.deepEqual(busyValues(app), [], state);
      assert.match(app.element("notice").textContent, /无法连接本地导入服务/);
      assert.match(app.element("notice").textContent, /正在重试确认导入状态/);
      app.setResponse("status", terminal(state));
      await app.advance(2000);
      assert.deepEqual(busyValues(app), [], state);
      assert.equal(app.activeIntervals(), 0, state);
      assert.equal(app.activeTimers(), 0, state);
      assert.equal(hidden(app, "againButton"), false, state);
      assert.equal(hidden(app, "cancelButton"), true, state);
      assert.equal(app.element("pasteAccounts").disabled, false, state);
      assert.match(app.element("notice").textContent, /批量处理完成|导入已结束/, state);
      assert.doesNotMatch(app.element("notice").textContent, /正在重试确认导入状态/, state);
      assert.equal(startCalls(app), 1, state);
    } finally { await app.cleanup(); }
  }
});

test("unknown after start failure recovers to idle and clears busy", async () => {
  const app = await scriptedLoad({
    status: [{ state: "idle" }, {}],
    start: [networkError(START_NETWORK_ERROR)],
  }, { preview });
  try {
    await app.advance(0);
    fillDraftAndConsent(app);
    await clickStart(app);
    assert.deepEqual(busyValues(app), []);
    assert.match(app.element("notice").textContent, /正在重试确认导入状态/);
    app.setResponse("status", { state: "idle" });
    await app.advance(2000);
    
    assert.deepEqual(busyValues(app), []);
    assert.equal(app.activeIntervals(), 0);
    assert.equal(app.activeTimers(), 0);
    assert.equal(hidden(app, "progressBox"), true);
    assert.equal(hidden(app, "againButton"), true);
    assert.equal(hidden(app, "cancelButton"), true);
    assert.equal(app.element("pasteAccounts").disabled, false);
    assert.equal(app.element("progressFill").style.width, "0%");
    assert.equal(startCalls(app), 1);
  } finally { await app.cleanup(); }
});

test("an invalid status reply after a start failure still schedules a confirmation retry", async () => {
  const app = await loadGuiApp({
    responses: { preview, status: {}, start: { __status: 422, error: "bad start" } },
  });
  try {
    await app.advance(0);
    fillDraftAndConsent(app);
    await clickStart(app);
    assert.equal(app.activeTimers(), 1); // backoff retry was armed despite statusInFlight
    assert.match(app.element("notice").textContent, /正在重试确认导入状态/);
    app.setResponse("status", { state: "idle" });
    await app.advance(4000);
    assert.match(app.element("notice").textContent, /bad start/);
    assert.equal(app.activeTimers(), 0);
    assert.equal(app.activeIntervals(), 0);
  } finally { await app.cleanup(); }
});
