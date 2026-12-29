import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGuiApp } from "./helpers/gui-app-harness.mjs";

const busyMessages = (app) => app.posted.filter((m) => m.data?.method === "busy").map((m) => m.data);
const busyValues = (app) => busyMessages(app).map((m) => m.params.busy);
const statusCalls = (app) => app.fetchCalls.filter((c) => c.path === "status").length;
const running = { state: "running", events: [], total: 2, done: 0 };

test("busy starts when the page sees a running import and clears on completion", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.deepEqual(busyMessages(app).map((m) => [m.magpie, m.method, m.params.busy]), [[1, "busy", true]]);
    app.setResponse("status", { state: "completed", events: [], total: 2, done: 2, result: { added: 2, failed: 0 } });
    await app.advance(850);
    assert.deepEqual(busyMessages(app).map((m) => m.params.busy), [true, false]);
    // Further non-running polls must not spam another busy=false.
    app.click("refreshAccounts");
    await app.advance(0);
    assert.equal(busyMessages(app).length, 2);
  } finally { await app.cleanup(); }
});

test("busy clears on canceled and error terminal states", async () => {
  for (const state of ["canceled", "error"]) {
    const app = await loadGuiApp({ responses: { status: running } });
    try {
      await app.advance(0);
      app.setResponse("status", { state, events: [], total: 2, done: 1, message: "stopped" });
      await app.advance(850);
      assert.deepEqual(busyMessages(app).map((m) => m.params.busy), [true, false], state);
    } finally { await app.cleanup(); }
  }
});

test("requesting cancel keeps busy until the server confirms a terminal state", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.equal(app.fetchCalls.filter((c) => c.path === "cancel").length, 0);
    app.click("cancelButton");
    // The button gives immediate feedback and cannot be double-clicked, but
    // /api/cancel only requested an abort — the job may still be running.
    assert.equal(app.fetchCalls.filter((c) => c.path === "cancel").length, 1);
    assert.equal(app.element("cancelButton").disabled, true);
    assert.equal(app.element("cancelButton").textContent, "正在停止…");
    await app.flush();
    assert.match(app.element("notice").textContent, /已请求停止/);
    assert.deepEqual(busyValues(app), [true]);
    // Several subsequent polls still see running; busy must never flicker.
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true]);
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true]);
    assert.equal(statusCalls(app), 4); // boot + immediate + 2 polls
    // Now the background batch observes the abort and reports canceled.
    app.setResponse("status", { state: "canceled", events: [], total: 2, done: 1, message: "导入已取消" });
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true, false]);
    assert.equal(app.activeIntervals(), 0);
    // A confirmed terminal state clears busy exactly once even if a delayed
    // status retry or poll still fires.
    await app.advance(2000);
    assert.deepEqual(busyValues(app), [true, false]);
    assert.equal(app.element("againButton").classList.contains("hidden"), false);
  } finally { await app.cleanup(); }
});

test("a failed status query keeps host busy when the last confirmed state was running", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);
    assert.equal(statusCalls(app), 2);
    // The failure is "unknown", not "not running": no busy=false is posted.
    assert.deepEqual(busyValues(app), [true]);
  } finally { await app.cleanup(); }
});

test("a failed status query never sets busy when no running task was confirmed", async () => {
  const app = await loadGuiApp({ responses: { status: { __status: 500, error: "boom" } } });
  try {
    await app.advance(0);
    assert.equal(statusCalls(app), 1);
    assert.deepEqual(busyValues(app), []);
    await app.advance(2000); // the retry fails too
    assert.equal(statusCalls(app), 2);
    assert.deepEqual(busyValues(app), []);
  } finally { await app.cleanup(); }
});

test("confirmed terminal states do not post a busy hint", async () => {
  for (const state of ["idle", "completed", "canceled", "error"]) {
    const app = await loadGuiApp({
      responses: { status: { state, events: [], total: 1, done: 1, result: { added: 1, failed: 0 }, message: "stopped" } },
    });
    try {
      await app.advance(0);
      assert.deepEqual(busyValues(app), [], state);
    } finally { await app.cleanup(); }
  }
});

test("a confirmed idle stops the poll and a later failure never invents busy", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), [true]);
    // Confirmed idle is a settled state: it clears busy, stops the fast poll,
    // and schedules no retry (there is no task to keep watching).
    app.setResponse("status", { state: "idle" });
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true, false]);
    assert.equal(app.activeIntervals(), 0);
    const before = statusCalls(app);
    // A later failing response cannot arrive on its own, and must never
    // resurrect busy=true; advance well past any stale timer.
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(8000);
    assert.equal(statusCalls(app), before);
    assert.deepEqual(busyValues(app), [true, false]);
  } finally { await app.cleanup(); }
});

test("a failed status query after cancel keeps busy true until a confirmed terminal state", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    app.click("cancelButton");
    await app.flush();
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);
    // Unknown, not terminal: busy stays true and the retry is scheduled.
    assert.deepEqual(busyValues(app), [true]);
    await app.advance(2000);
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { state: "canceled", events: [], total: 2, done: 1, message: "导入已取消" });
    await app.advance(4000);
    assert.deepEqual(busyValues(app), [true, false]);
    assert.equal(app.activeIntervals(), 0);
  } finally { await app.cleanup(); }
});

test("repeat clicks on cancel while stopping send only one request and keep busy", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    for (let i = 0; i < 4; i++) {
      app.click("cancelButton");
      await app.flush();
    }
    assert.equal(app.fetchCalls.filter((c) => c.path === "cancel").length, 1);
    assert.equal(app.element("cancelButton").textContent, "正在停止…");
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { state: "canceled", events: [], total: 2, done: 1, message: "导入已取消" });
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true, false]);
  } finally { await app.cleanup(); }
});

test("cancel failure does not change the confirmed busy state and allows retry", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    app.setResponse("cancel", { __status: 409, error: "No import in progress" });
    app.click("cancelButton");
    await app.flush();
    assert.deepEqual(busyValues(app), [true]);
    assert.match(app.element("notice").textContent, /No import in progress/);
    assert.equal(app.element("cancelButton").disabled, false);
    assert.equal(app.element("cancelButton").textContent, "停止导入");
    // Retry succeeds; busy is still held until status confirms cancellation.
    app.setResponse("cancel", { cancelRequested: true });
    app.click("cancelButton");
    await app.flush();
    assert.equal(app.fetchCalls.filter((c) => c.path === "cancel").length, 2);
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { state: "canceled", events: [], total: 2, done: 1, message: "导入已取消" });
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true, false]);
  } finally { await app.cleanup(); }
});

test("cancel race: a completed background batch is authoritative over the cancel request", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    app.click("cancelButton");
    await app.flush();
    assert.deepEqual(busyValues(app), [true]);
    // The abort arrived after the batch had already finished.
    app.setResponse("status", { state: "completed", events: [], total: 2, done: 2, result: { added: 2, failed: 0 } });
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true, false]);
    assert.match(app.element("notice").textContent, /批量处理完成/);
    assert.equal(app.activeIntervals(), 0);
  } finally { await app.cleanup(); }
});

test("a successful terminal status after failures clears busy", async () => {
  for (const state of ["completed", "idle", "canceled", "error"]) {
    const app = await loadGuiApp({ responses: { status: running } });
    try {
      await app.advance(0);
      assert.deepEqual(busyValues(app), [true], state);
      app.setResponse("status", { __status: 500, error: "boom" });
      await app.advance(850);
      assert.deepEqual(busyValues(app), [true], state);
      const before = statusCalls(app);
      app.setResponse("status", state === "idle"
        ? { state: "idle" }
        : { state, events: [], total: 2, done: 1, result: { added: 1, failed: 0 }, message: "stopped" });
      await app.advance(2000);
      assert.equal(statusCalls(app), before + 1, state);
      assert.deepEqual(busyValues(app), [true, false], state);
      assert.equal(app.activeIntervals(), 0, state);
    } finally { await app.cleanup(); }
  }
});

test("a later successful running status after failures sets busy", async () => {
  const app = await loadGuiApp({ responses: { status: { __status: 500, error: "boom" } } });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), []);
    app.setResponse("status", running);
    await app.advance(2000);
    assert.deepEqual(busyValues(app), [true]);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("consecutive status failures keep the last confirmed busy state without duplicate messages", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);    // failure #1 -> retry at +2000
    await app.advance(2000);   // failure #2 -> retry at +4000
    await app.advance(4000);   // failure #3 -> retry at +8000
    await app.advance(8000);   // failure #4 -> retry at +16000
    await app.advance(16000);  // failure #5 -> retry capped at +16000
    assert.equal(statusCalls(app), 6);
    assert.deepEqual(busyValues(app), [true]);
  } finally { await app.cleanup(); }
});

test("reloading the page while the server task runs restores busy, and no parent is safe", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.equal(busyMessages(app).length, 1);
    assert.equal(busyMessages(app)[0].params.busy, true);
  } finally { await app.cleanup(); }

  const app2 = await loadGuiApp({ responses: { status: running }, selfParent: true });
  try {
    await app2.advance(0);
    assert.equal(app2.posted.length, 0);
  } finally { await app2.cleanup(); }
});

test("begin sets busy and a rejected start clears it only after status confirms idle", async () => {
  const app = await loadGuiApp({
    responses: {
      preview: { count: 1, duplicates: 0, errors: [], rows: [{ line: 1, email: "a***@example.com", format: "standard" }] },
      start: { __status: 422, error: "bad start" },
      status: { state: "idle" },
    },
  });
  try {
    await app.advance(0);
    app.element("consent").checked = true;
    app.element("pasteAccounts").value = "a@example.com----pw----SECRET";
    app.click("startButton");
    await app.advance(0);
    assert.equal(app.fetchCalls.filter((c) => c.path === "start").length, 1);
    assert.equal(app.fetchCalls.filter((c) => c.path === "status").length, 2); // boot + confirm
    assert.deepEqual(busyValues(app), []);
    assert.equal(app.element("startButton").disabled, false);
    assert.match(app.element("notice").textContent, /bad start/);
  } finally { await app.cleanup(); }
});

test("begin keeps busy when the follow-up status query fails", async () => {
  const preview = { count: 1, duplicates: 0, errors: [], rows: [{ line: 1, email: "a***@example.com", format: "standard" }] };
  const app = await loadGuiApp({
    responses: {
      status: { state: "idle" },
      preview,
      start: { ok: true },
    },
  });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), []);
    app.setResponse("status", { __status: 500, error: "boom" });
    app.element("consent").checked = true;
    app.element("pasteAccounts").value = "a@example.com----pw----SECRET";
    app.click("startButton");
    await app.advance(0);
    assert.equal(app.fetchCalls.some((c) => c.path === "start"), true);
    // /api/start confirmed the task is running, so the failed status query
    // must not clear the busy hint.
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { state: "completed", events: [], total: 1, done: 1, result: { added: 1, failed: 0 } });
    await app.advance(2000);
    assert.equal(app.fetchCalls.filter((c) => c.path === "status").length, 3);
    assert.deepEqual(busyValues(app), [true, false]);
    assert.equal(app.activeIntervals(), 0);
  } finally { await app.cleanup(); }
});

test("a malformed HTTP 200 status reply keeps busy when running and a later completed clears it", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", {});
    await app.advance(850);
    // Invalid shape is "unknown": no busy=false and no stopped notice.
    assert.deepEqual(busyValues(app), [true]);
    assert.equal(app.activeIntervals(), 0);
    assert.doesNotMatch(app.element("notice").textContent, /已停止/);
    assert.match(app.element("notice").textContent, /无效的导入状态响应/);
    await app.advance(2000); // the retry gets the same invalid shape
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { state: "completed", events: [], total: 2, done: 2, result: { added: 2, failed: 0 } });
    await app.advance(4000); // second retry succeeds
    assert.deepEqual(busyValues(app), [true, false]);
    assert.equal(app.activeIntervals(), 0);
  } finally { await app.cleanup(); }
});
