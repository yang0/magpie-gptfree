import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGuiApp } from "./helpers/gui-app-harness.mjs";

const runningStatus = { state: "running", events: [], total: 2, done: 0 };
const routes = (app) => app.fetchCalls.map((c) => c.path);
const statusCalls = (app) => routes(app).filter((r) => r === "status").length;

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
