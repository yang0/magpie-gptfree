import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGuiApp } from "./helpers/gui-app-harness.mjs";

const runningStatus = { state: "running", events: [], total: 2, done: 0 };
const routes = (app) => app.fetchCalls.map((c) => c.path);
const statusCalls = (app) => routes(app).filter((r) => r === "status").length;
const accountsCalls = (app) => routes(app).filter((r) => r === "accounts").length;
const busyValues = (app) => app.posted.filter((m) => m.data?.method === "busy").map((m) => m.data.params.busy);
const helloMessage = (app) => app.posted.find((m) => m.data?.method === "hello");
// fetch() can return a raw JSON value (including null), unlike setResponse()
// whose null falls back to the default reply.
async function loadWithStatusReply(reply) {
  const state = { reply };
  const app = await loadGuiApp({
    responses: { status: reply },
    fetch: async (path) => (path === "status" ? state.reply : undefined),
  });
  return { app, setStatus(next) { state.reply = next; } };
}
function replyHello(app, result) {
  const sent = helloMessage(app);
  assert.ok(sent, "setup posts a hello request");
  app.dispatchMessage({ magpie: 1, id: sent.data.id, result });
}

test("hiding the page pauses the 850ms import poll and resuming refreshes once without duplicate timers", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    const before = statusCalls(app);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    assert.equal(app.activeIntervals(), 0);
    await app.advance(3000);
    assert.equal(statusCalls(app), before);
    assert.equal(routes(app).includes("cancel"), false);

    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(statusCalls(app), before + 1);
    assert.equal(app.activeIntervals(), 1);
    // Duplicate visibility/focus events must not create a second interval.
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    app.dispatchWindow("focus", {});
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    await app.advance(850);
    assert.equal(statusCalls(app), before + 2);
  } finally { await app.cleanup(); }
});

test("browser visibilitychange pauses and resumes polling too", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    app.setDocumentHidden(true);
    assert.equal(app.activeIntervals(), 0);
    const before = statusCalls(app);
    await app.advance(2000);
    assert.equal(statusCalls(app), before);
    app.setDocumentHidden(false);
    await app.advance(0);
    assert.equal(statusCalls(app), before + 1);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("hiding the page pauses the 1200ms OAuth poll and resuming refreshes OAuth state", async () => {
  const app = await loadGuiApp();
  try {
    app.click("oauthStart");
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    const before = routes(app).filter((r) => r === "oauth/status").length;
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    assert.equal(app.activeIntervals(), 0);
    await app.advance(3000);
    assert.equal(routes(app).filter((r) => r === "oauth/status").length, before);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(routes(app).filter((r) => r === "oauth/status").length, before + 1);
    assert.equal(app.activeIntervals(), 1);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("a slow in-flight status request does not start polling while hidden and is not cancelled", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let blocked = false;
  const app = await loadGuiApp({
    responses: { status: runningStatus },
    fetch: async (path) => {
      if (path === "status" && blocked) {
        await gate;
        return { ...runningStatus, __status: 200 };
      }
      return undefined;
    },
  });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    blocked = true;
    const before = statusCalls(app);
    await app.advance(850);
    assert.equal(statusCalls(app), before + 1);
    // A second tick while the first request is still pending must not re-enter status().
    await app.advance(850);
    assert.equal(statusCalls(app), before + 1);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    release();
    await app.flush();
    assert.equal(app.activeIntervals(), 0);
    assert.equal(routes(app).includes("cancel"), false);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    blocked = false;
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("visibility events preserve lastSeq and do not replay already shown events", async () => {
  const events = [{ seq: 1, state: "added", line: 1, email: "a***@example.com" }];
  const app = await loadGuiApp({ responses: { status: { state: "running", events, total: 2, done: 1 } } });
  try {
    await app.advance(0);
    const count = app.element("events").children.length;
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(app.element("events").children.length, count);
  } finally { await app.cleanup(); }
});

test("a failed status query keeps the last confirmed running state and retries with backoff", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    const before = statusCalls(app);
    // Service starts refusing.
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);
    assert.equal(statusCalls(app), before + 1);
    // The fast poll stops (no hammering) but the unknown state must be
    // retried: at base delay 2000ms after the first failure.
    assert.equal(app.activeIntervals(), 0);
    await app.advance(1999);
    assert.equal(statusCalls(app), before + 1);
    await app.advance(1);
    assert.equal(statusCalls(app), before + 2);
    // No /api/cancel is fired by the failure path.
    assert.equal(routes(app).includes("cancel"), false);
  } finally { await app.cleanup(); }
});

test("repeated status failures back off and never treat failure as task-not-running", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    const before = statusCalls(app);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);                    // failure #1 -> retry at +2000
    await app.advance(2000);                   // failure #2 -> retry at +4000
    const afterTwo = statusCalls(app);
    assert.equal(afterTwo, before + 2);
    await app.advance(3999);                   // still waiting (4000ms backoff)
    assert.equal(statusCalls(app), afterTwo);
    await app.advance(1);                      // failure #3 -> retry at +8000
    assert.equal(statusCalls(app), afterTwo + 1);
    await app.advance(8000);
    assert.equal(statusCalls(app), afterTwo + 2);
  } finally { await app.cleanup(); }
});

test("after status failures the service recovers and the 850ms poll resumes", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    const before = statusCalls(app);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);                    // failure #1
    app.setResponse("status", runningStatus);  // service comes back
    await app.advance(2000);                   // retry succeeds
    assert.equal(app.activeIntervals(), 1);    // fast poll re-established
    await app.advance(850);
    assert.equal(statusCalls(app), before + 3);
  } finally { await app.cleanup(); }
});

test("a task finishing while hidden is recognized on resume without replaying events", async () => {
  const events = [{ seq: 1, state: "added", line: 1, email: "a***@example.com" }];
  const running = { state: "running", events, total: 1, done: 1 };
  const done = { state: "completed", events, total: 1, done: 1, result: { added: 1, failed: 0 } };
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.equal(app.element("events").children.length, 1);
    app.setResponse("status", done);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    await app.advance(5000);
    // While hidden nothing polls and the completion is not missed: on
    // resume the immediate refresh must see "completed".
    const whileHidden = statusCalls(app);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(statusCalls(app), whileHidden + 1);
    assert.match(app.element("progressCaption").textContent, /已完成/);
    assert.equal(app.element("events").children.length, 1); // no replay
  } finally { await app.cleanup(); }
});

test("a page opened hidden by the bootstrap (?vis=0) does not poll until shown", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
  try {
    // The boot status() query still runs once (pool/busy restore needs it),
    // but no 850ms poll may start and no further queries happen while hidden.
    const boot = statusCalls(app);
    assert.ok(boot <= 1, "at most one boot query");
    await app.advance(3000);
    assert.equal(app.activeIntervals(), 0);
    assert.equal(statusCalls(app), boot);
    // The host says the reader came back: now refresh once and resume.
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(statusCalls(app), boot + 1);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("bootstrap visible (?vis=1) polls normally at start", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=1" });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    assert.ok(statusCalls(app) >= 1);
  } finally { await app.cleanup(); }
});

test("host hidden with the browser tab hidden: order cannot mark the page visible wrongly", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
  try {
    // Host already hidden, browser tab hidden too.
    app.setDocumentHidden(true);
    await app.advance(3000);
    assert.equal(app.activeIntervals(), 0);
    // Host says visible while the browser tab is still hidden: still paused.
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(3000);
    assert.equal(app.activeIntervals(), 0);
    // Only when the tab comes back does polling resume.
    app.setDocumentHidden(false);
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("document hidden while host visible pauses; either one hidden wins", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    app.setDocumentHidden(true);
    assert.equal(app.activeIntervals(), 0);
    // Host event must not override the browser-hidden state.
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(3000);
    assert.equal(app.activeIntervals(), 0);
    app.setDocumentHidden(false);
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("repeated resume events during a slow request never overlap status queries", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let blocked = false;
  const app = await loadGuiApp({
    responses: { status: runningStatus },
    fetch: async (path) => {
      if (path === "status" && blocked) { await gate; return { ...runningStatus, __status: 200 }; }
      return undefined;
    },
  });
  try {
    await app.advance(0);
    blocked = true;
    const before = statusCalls(app);
    await app.advance(850);                    // in-flight request #before+1
    assert.equal(statusCalls(app), before + 1);
    // Hide and resume repeatedly while the request is still pending.
    for (let i = 0; i < 4; i++) {
      app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
      app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
      await app.advance(0);
      assert.equal(statusCalls(app), before + 1, "iteration " + i);
    }
    release();
    await app.flush();
    await app.advance(0);
    assert.equal(statusCalls(app), before + 1);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("setup re-reads host visibility with hello after the seed says visible", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=1" });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    const sent = helloMessage(app);
    assert.ok(sent, "the page asks the host for its current visibility");
    assert.equal(sent.targetOrigin, "*");
    assert.equal(sent.data.magpie, 1);
    assert.ok(sent.data.id);
    assert.equal(sent.data.method, "hello");
    // The host became hidden during the same-frame navigation.
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { visible: false } });
    await app.advance(0);
    assert.equal(app.activeIntervals(), 0);
    const before = statusCalls(app);
    await app.advance(3000);
    assert.equal(statusCalls(app), before);
    assert.equal(routes(app).includes("cancel"), false);
  } finally { await app.cleanup(); }
});

test("a host that became visible during navigation refreshes and resumes after the hello reply", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
  try {
    await app.advance(0);
    const boot = statusCalls(app);
    assert.equal(boot, 1);
    assert.equal(app.activeIntervals(), 0);
    replyHello(app, { visible: true });
    await app.advance(0);
    assert.equal(statusCalls(app), boot + 1);
    assert.equal(app.activeIntervals(), 1);
    await app.advance(850);
    assert.equal(statusCalls(app), boot + 2);
  } finally { await app.cleanup(); }
});

test("visibility events after the hello handshake still pause and resume the poll", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=1" });
  try {
    await app.advance(0);
    replyHello(app, { visible: true });
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    assert.equal(app.activeIntervals(), 0);
    const before = statusCalls(app);
    await app.advance(3000);
    assert.equal(statusCalls(app), before);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(statusCalls(app), before + 1);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("init interleaving: a visibility event before the hello reply is reflected in the reply", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=1" });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    assert.equal(app.activeIntervals(), 0);
    // FIFO: the host updated p.shown before posting, so the later reply says hidden too.
    replyHello(app, { visible: false });
    await app.advance(0);
    assert.equal(app.activeIntervals(), 0);
    const before = statusCalls(app);
    await app.advance(3000);
    assert.equal(statusCalls(app), before);
  } finally { await app.cleanup(); }
});

test("init interleaving: a visibility event showing the page before the hello reply resumes once", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
  try {
    await app.advance(0);
    const boot = statusCalls(app);
    assert.equal(app.activeIntervals(), 0);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(statusCalls(app), boot + 1);
    assert.equal(app.activeIntervals(), 1);
    replyHello(app, { visible: true });
    await app.advance(0);
    assert.equal(statusCalls(app), boot + 1);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("init interleaving: a visibility event after the hello reply is newer and wins", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
  try {
    await app.advance(0);
    replyHello(app, { visible: false });
    await app.advance(0);
    assert.equal(app.activeIntervals(), 0);
    const before = statusCalls(app);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(statusCalls(app), before + 1);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("a hello reply matching the visible seed changes nothing observable", async () => {
  const events = [{ seq: 1, state: "added", line: 1, email: "a***@example.com" }];
  const app = await loadGuiApp({
    responses: { status: { state: "running", events, total: 2, done: 1 } },
    locationSearch: "?vis=1",
  });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    assert.equal(app.element("events").children.length, 1);
    const statusBefore = statusCalls(app);
    const postedBefore = app.posted.length;
    replyHello(app, { visible: true });
    await app.advance(0);
    assert.equal(statusCalls(app), statusBefore);
    assert.equal(app.activeIntervals(), 1);
    assert.equal(app.posted.length, postedBefore);
    assert.equal(app.element("events").children.length, 1);
    await app.advance(850);
    assert.equal(statusCalls(app), statusBefore + 1);
    assert.equal(app.activeIntervals(), 1);
    assert.equal(app.element("events").children.length, 1);
  } finally { await app.cleanup(); }
});

test("a hello reply matching a hidden seed keeps the page paused without extra queries", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
  try {
    await app.advance(0);
    const before = statusCalls(app);
    assert.equal(before, 1);
    assert.equal(app.activeIntervals(), 0);
    replyHello(app, { visible: false });
    await app.advance(0);
    assert.equal(statusCalls(app), before);
    assert.equal(app.activeIntervals(), 0);
    await app.advance(3000);
    assert.equal(statusCalls(app), before);
    assert.equal(app.activeIntervals(), 0);
  } finally { await app.cleanup(); }
});

test("a hello timeout keeps the ?vis= seed", async () => {
  const hidden = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
  try {
    await hidden.advance(0);
    const before = statusCalls(hidden);
    assert.equal(hidden.activeIntervals(), 0);
    await hidden.advance(1500); // the hello request times out
    await hidden.advance(3000);
    assert.equal(statusCalls(hidden), before);
    assert.equal(hidden.activeIntervals(), 0);
  } finally { await hidden.cleanup(); }

  const visible = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=1" });
  try {
    await visible.advance(0);
    assert.equal(visible.activeIntervals(), 1);
    await visible.advance(1500); // timeout does not pause a seeded visible page
    assert.equal(visible.activeIntervals(), 1);
    const before = statusCalls(visible);
    await visible.advance(850);
    assert.equal(statusCalls(visible), before + 1);
  } finally { await visible.cleanup(); }
});

test("a hello error or a reply without a boolean visible keeps the ?vis= seed", async () => {
  const replies = [
    { error: "No such call: hello" },
    { result: {} },
    { result: { visible: "false" } },
    { result: null },
  ];
  for (const reply of replies) {
    const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
    try {
      await app.advance(0);
      const before = statusCalls(app);
      const sent = helloMessage(app);
      assert.ok(sent);
      if (reply.error) app.dispatchMessage({ magpie: 1, id: sent.data.id, error: reply.error });
      else app.dispatchMessage({ magpie: 1, id: sent.data.id, result: reply.result });
      await app.advance(0);
      assert.equal(app.activeIntervals(), 0, JSON.stringify(reply));
      await app.advance(3000);
      assert.equal(statusCalls(app), before, JSON.stringify(reply));
    } finally { await app.cleanup(); }
  }
});

test("without a host frame the ?vis= seed still controls visibility", async () => {
  const app = await loadGuiApp({
    responses: { status: runningStatus },
    locationSearch: "?vis=0",
    selfParent: true,
  });
  try {
    await app.advance(0);
    assert.equal(app.posted.length, 0);
    assert.equal(app.activeIntervals(), 0);
    const before = statusCalls(app);
    await app.advance(3000);
    assert.equal(statusCalls(app), before);
  } finally { await app.cleanup(); }
});

test("a stale hello reply cannot resurrect a state a later visibility event changed", async () => {
  // Seed visible, then the host goes hidden and says so; an older hello reply
  // still saying visible must not bring the poll back.
  const hidden = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=1" });
  try {
    await hidden.advance(0);
    assert.equal(hidden.activeIntervals(), 1);
    hidden.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    assert.equal(hidden.activeIntervals(), 0);
    replyHello(hidden, { visible: true });
    await hidden.advance(0);
    assert.equal(hidden.activeIntervals(), 0);
    const before = statusCalls(hidden);
    await hidden.advance(3000);
    assert.equal(statusCalls(hidden), before);
  } finally { await hidden.cleanup(); }

  // Seed hidden, then the host shows the page; a stale hello reply saying
  // hidden must not pause it again.
  const visible = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
  try {
    await visible.advance(0);
    const boot = statusCalls(visible);
    assert.equal(visible.activeIntervals(), 0);
    visible.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await visible.advance(0);
    assert.equal(visible.activeIntervals(), 1);
    assert.equal(statusCalls(visible), boot + 1);
    replyHello(visible, { visible: false });
    await visible.advance(0);
    assert.equal(visible.activeIntervals(), 1);
    await visible.advance(850);
    assert.equal(statusCalls(visible), boot + 2);
  } finally { await visible.cleanup(); }
});

test("a malformed HTTP 200 status reply is unknown, never a stopped task", async () => {
  const invalidReplies = [
    ["empty object", {}],
    ["null", null],
    ["array root", []],
    ["string root", "running"],
    ["number root", 42],
    ["missing state", { events: [] }],
    ["unknown state", { state: "paused", events: [] }],
    ["events is a string", { state: "running", events: "x" }],
    ["events is an object", { state: "running", events: {} }],
    ["null event entry", { state: "running", events: [null] }],
    ["event without seq", { state: "running", events: [{ state: "added", line: 1, email: "a***@example.com" }] }],
    ["event with string seq", { state: "running", events: [{ seq: "1", state: "added" }] }],
    ["event without state", { state: "running", events: [{ seq: 1, line: 1 }] }],
    ["idle with non-array events", { state: "idle", events: "x" }],
    ["idle with extra keys", { state: "idle", events: [], total: 0, done: 0 }],
    ["running missing total", { state: "running", events: [], done: 0 }],
    ["running missing done", { state: "running", events: [], total: 2 }],
    ["total is a string", { state: "running", events: [], total: "2", done: 0 }],
    ["total is null", { state: "running", events: [], total: null, done: 0 }],
    ["total is negative", { state: "running", events: [], total: -1, done: 0 }],
    ["total is zero", { state: "running", events: [], total: 0, done: 0 }],
    ["total is NaN", { state: "running", events: [], total: NaN, done: 0 }],
    ["total is a float", { state: "running", events: [], total: 2.5, done: 0 }],
    ["done is a string", { state: "running", events: [], total: 2, done: "0" }],
    ["done is null", { state: "running", events: [], total: 2, done: null }],
    ["done is negative", { state: "running", events: [], total: 2, done: -1 }],
    ["done exceeds total", { state: "running", events: [], total: 2, done: 3 }],
    ["done is NaN", { state: "running", events: [], total: 2, done: NaN }],
    ["terminated state missing counters", { state: "completed", events: [] }],
    ["duplicate seq", { state: "running", events: [{ seq: 2, state: "added" }, { seq: 2, state: "failed" }], total: 2, done: 1 }],
    ["descending seq", { state: "running", events: [{ seq: 2, state: "added" }, { seq: 1, state: "failed" }], total: 2, done: 1 }],
    ["fractional seq", { state: "running", events: [{ seq: 1.5, state: "added" }], total: 2, done: 0 }],
    ["negative seq", { state: "running", events: [{ seq: -1, state: "added" }], total: 2, done: 0 }],
    ["zero seq", { state: "running", events: [{ seq: 0, state: "added" }], total: 2, done: 0 }],
    ["seq beyond safe integer", { state: "running", events: [{ seq: Number.MAX_SAFE_INTEGER + 1, state: "added" }], total: 2, done: 0 }],
    ["infinite seq", { state: "running", events: [{ seq: Infinity, state: "added" }], total: 2, done: 0 }],
  ];
  for (const [label, invalid] of invalidReplies) {
    const { app, setStatus } = await loadWithStatusReply(runningStatus);
    try {
      await app.advance(0);
      assert.deepEqual(busyValues(app), [true], label);
      assert.equal(app.activeIntervals(), 1, label);
      const bootAccounts = accountsCalls(app);
      setStatus(invalid);
      await app.advance(850); // the 850ms poll receives the malformed HTTP 200
      assert.equal(statusCalls(app), 2, label);
      // Unknown, not stopped: busy stays true and no terminal branch runs.
      assert.deepEqual(busyValues(app), [true], label);
      assert.equal(app.activeIntervals(), 0, label);
      assert.equal(accountsCalls(app), bootAccounts, label);
      assert.equal(app.element("cancelButton").classList.contains("hidden"), false, label);
      assert.match(app.element("notice").textContent, /无效的导入状态响应/, label);
      assert.doesNotMatch(app.element("notice").textContent, /已停止/, label);
      assert.equal(routes(app).includes("cancel"), false, label);
      // Same backoff as a failed query: retried at +2000ms.
      await app.advance(1999);
      assert.equal(statusCalls(app), 2, label);
      await app.advance(1);
      assert.equal(statusCalls(app), 3, label);
      assert.deepEqual(busyValues(app), [true], label);
    } finally { await app.cleanup(); }
  }
});

test("malformed 200 status replies back off like failures and recover on a valid reply", async () => {
  const { app, setStatus } = await loadWithStatusReply(runningStatus);
  try {
    await app.advance(0);
    assert.equal(statusCalls(app), 1);
    assert.deepEqual(busyValues(app), [true]);
    setStatus({});
    await app.advance(850);                    // failure #1 -> retry at +2000
    assert.equal(statusCalls(app), 2);
    assert.equal(app.activeIntervals(), 0);
    await app.advance(1999);
    assert.equal(statusCalls(app), 2);
    await app.advance(1);                      // failure #2 -> retry at +4000
    assert.equal(statusCalls(app), 3);
    await app.advance(3999);
    assert.equal(statusCalls(app), 3);
    await app.advance(1);                      // failure #3 -> retry at +8000
    assert.equal(statusCalls(app), 4);
    await app.advance(7999);
    assert.equal(statusCalls(app), 4);
    await app.advance(1);                      // failure #4 -> retry at +16000
    assert.equal(statusCalls(app), 5);
    await app.advance(15999);
    assert.equal(statusCalls(app), 5);
    await app.advance(1);                      // failure #5 -> retry capped at +16000
    assert.equal(statusCalls(app), 6);
    assert.deepEqual(busyValues(app), [true]);
    assert.match(app.element("notice").textContent, /无效的导入状态响应/);
    // A valid running reply restores the 850ms poll without a duplicate busy=true.
    setStatus(runningStatus);
    await app.advance(16000);
    assert.equal(statusCalls(app), 7);
    assert.equal(app.activeIntervals(), 1);
    assert.deepEqual(busyValues(app), [true]);
    await app.advance(850);
    assert.equal(statusCalls(app), 8);
    // A valid completed reply clears busy.
    setStatus({ state: "completed", events: [], total: 2, done: 2, result: { added: 2, failed: 0 } });
    await app.advance(850);
    assert.equal(statusCalls(app), 9);
    assert.equal(app.activeIntervals(), 0);
    assert.deepEqual(busyValues(app), [true, false]);
    assert.match(app.element("notice").textContent, /批量处理完成/);
  } finally { await app.cleanup(); }
});

test("a valid idle reply without an events key is accepted and clears busy", async () => {
  const { app, setStatus } = await loadWithStatusReply(runningStatus);
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), [true]);
    setStatus({ state: "idle" }); // lib/gui-service.mjs:591 no-job shape
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true, false]);
    assert.doesNotMatch(app.element("notice").textContent, /无效的导入状态响应/);
  } finally { await app.cleanup(); }
});

test("a full server status payload with events is accepted as valid", async () => {
  const events = [{
    state: "added", email: "a***@example.com", line: 1,
    slotTag: "1", accountLabel: "1号位", seq: 1, at: 123,
  }];
  const { app } = await loadWithStatusReply({
    id: "abc", state: "completed", mode: "pool", total: 2, done: 2,
    added: 2, reused: 0, failed: 0,
    result: { total: 2, added: 2, reused: 0, failed: 0, duplicates: 0, invalid: 0 },
    message: "", providerConnected: true, providerCount: 2, events,
  });
  try {
    await app.advance(0);
    assert.equal(app.element("events").children.length, 1);
    assert.match(app.element("notice").textContent, /导入完成：本次新增\/更新 2 个账号/);
    assert.deepEqual(busyValues(app), []);
  } finally { await app.cleanup(); }
});

test("legal total/done boundaries and valid event seq windows are accepted", async () => {
  const validCases = [
    { payload: { state: "running", events: [], total: 1, done: 0 }, running: true, shown: 0 },
    { payload: { state: "completed", events: [], total: 1, done: 1, result: { added: 1, failed: 0 } }, running: false, shown: 0 },
    { payload: { state: "running", events: [{ seq: 1, state: "authorizing" }], total: 2, done: 1 }, running: true, shown: 1 },
    // The service caps events at 250 by shifting the oldest, so a valid array
    // can start at a large seq and need not be contiguous.
    { payload: { state: "running", events: [{ seq: 248, state: "added" }, { seq: 251, state: "failed" }], total: 3, done: 2 }, running: true, shown: 2 },
    { payload: { state: "running", events: Array.from({ length: 40 }, (_, i) => ({ seq: 1000 + i, state: "added" })), total: 40, done: 40 }, running: true, shown: 40 },
  ];
  for (const { payload, running, shown } of validCases) {
    const { app } = await loadWithStatusReply(payload);
    try {
      await app.advance(0);
      assert.doesNotMatch(app.element("notice").textContent, /无效的导入状态响应/);
      assert.equal(app.activeIntervals(), running ? 1 : 0);
      assert.deepEqual(busyValues(app), running ? [true] : []);
      assert.equal(app.element("events").children.length, shown);
    } finally { await app.cleanup(); }
  }
});

test("event seq validation keeps lastSeq unchanged and never replays events", async () => {
  const valid = { state: "running", events: [{ seq: 10, state: "added" }], total: 2, done: 1 };
  const badEvents = [
    [{ seq: 10, state: "added" }, { seq: 10, state: "failed" }],
    [{ seq: 10, state: "added" }, { seq: 9, state: "failed" }],
    [{ seq: 1.5, state: "added" }],
    [{ seq: -2, state: "added" }],
    [{ seq: Number.MAX_SAFE_INTEGER + 2, state: "added" }],
  ];
  for (const events of badEvents) {
    const { app, setStatus } = await loadWithStatusReply(valid);
    try {
      await app.advance(0);
      assert.equal(app.element("events").children.length, 1);
      const before = statusCalls(app);
      // A malformed events array must be rejected wholesale: no partial
      // rendering, no change to lastSeq, no busy/terminal mutation.
      setStatus({ state: "running", events, total: 2, done: 1 });
      await app.advance(850);
      assert.equal(statusCalls(app), before + 1);
      assert.equal(app.element("events").children.length, 1, JSON.stringify(events));
      assert.deepEqual(busyValues(app), [true], JSON.stringify(events));
      assert.match(app.element("notice").textContent, /无效的导入状态响应/);
      assert.equal(app.activeIntervals(), 0);
      // A later valid response carrying the same seq=10 is not re-rendered,
      // while a newer seq=11 is added once.
      setStatus({ state: "running", events: [{ seq: 10, state: "added" }, { seq: 11, state: "failed" }], total: 2, done: 1 });
      await app.advance(2000);
      assert.equal(app.element("events").children.length, 2, JSON.stringify(events));
      assert.equal(app.activeIntervals(), 1);
      assert.deepEqual(busyValues(app), [true], JSON.stringify(events));
    } finally { await app.cleanup(); }
  }
});

test("event entries without line/email/reason are still valid display entries", async () => {
  const { app } = await loadWithStatusReply({
    state: "running", events: [{ seq: 1, state: "authorizing" }], total: 1, done: 0,
  });
  try {
    await app.advance(0);
    assert.equal(app.element("events").children.length, 1);
    assert.deepEqual(busyValues(app), [true]);
    assert.equal(app.activeIntervals(), 1);
    assert.doesNotMatch(app.element("notice").textContent, /无效的导入状态响应/);
  } finally { await app.cleanup(); }
});
