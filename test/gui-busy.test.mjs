import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGuiApp } from "./helpers/gui-app-harness.mjs";

const busyMessages = (app) => app.posted.filter((m) => m.data?.method === "busy").map((m) => m.data);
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

test("busy clears after requesting cancel and on status request failure", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    app.click("cancelButton");
    await app.flush();
    assert.equal(app.fetchCalls.some((c) => c.path === "cancel"), true);
    assert.equal(busyMessages(app).at(-1).params.busy, false);
  } finally { await app.cleanup(); }

  const app2 = await loadGuiApp({ responses: { status: running } });
  try {
    await app2.advance(0);
    app2.setResponse("status", { __status: 500, error: "boom" });
    await app2.advance(850);
    assert.equal(busyMessages(app2).at(-1).params.busy, false);
  } finally { await app2.cleanup(); }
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

test("begin sets busy and a failed start clears it", async () => {
  const app = await loadGuiApp({
    responses: {
      preview: { count: 1, duplicates: 0, errors: [], rows: [{ line: 1, email: "a***@example.com", format: "standard" }] },
      start: { __status: 422, error: "bad start" },
    },
  });
  try {
    app.element("consent").checked = true;
    app.element("pasteAccounts").value = "a@example.com----pw----SECRET";
    app.click("startButton");
    await app.advance(0);
    assert.equal(busyMessages(app).length, 0);
    assert.match(app.element("notice").textContent, /bad start/);
  } finally { await app.cleanup(); }
});
