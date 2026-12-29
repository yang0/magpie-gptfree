import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGuiApp } from "./helpers/gui-app-harness.mjs";

const OAUTH_URL = "https://auth.openai.com/oauth/authorize?client_id=test&state=abc";
const routes = (app) => app.fetchCalls.map((call) => call.path);
// setup() posts a startup "hello" to re-read the host's visibility; the
// assertions here are about user-triggered host requests only.
const hostRequests = (app) => app.posted.filter((m) => m.data?.method !== "hello");

test("url.open posts synchronously in the click handler and success skips the local fallback", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    // The host message must exist before any await resolves.
    assert.equal(hostRequests(app).length, 1);
    const sent = hostRequests(app)[0];
    assert.equal(sent.targetOrigin, "*");
    assert.equal(sent.data.magpie, 1);
    assert.equal(sent.data.method, "url.open");
    assert.equal(sent.data.params.url, OAUTH_URL);
    assert.ok(sent.data.id);
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } });
    await app.flush();
    assert.match(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
    assert.equal(routes(app).includes("oauth/open"), false);
  } finally { await app.cleanup(); }
});

test("url.open host errors are shown and never fall back to the local opener", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = hostRequests(app)[0];
    app.dispatchMessage({ magpie: 1, id: sent.data.id, error: "magpie.open: only on the reader's click or key in the page" });
    await app.flush();
    assert.match(app.element("notice").textContent, /无法打开授权页面：magpie\.open/);
    assert.equal(routes(app).includes("oauth/open"), false);
  } finally { await app.cleanup(); }
});

test("url.open falls back once when an older Magpie reports no such call", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = hostRequests(app)[0];
    app.dispatchMessage({ magpie: 1, id: sent.data.id, error: "No such call: url.open" });
    await app.flush();
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 1);
    assert.match(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
  } finally { await app.cleanup(); }
});

test("url.open timeout does not fall back and a late success is ignored", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = hostRequests(app)[0];
    assert.equal(routes(app).includes("oauth/open"), false);
    await app.advance(1500);
    // A pure timeout is not proof the host did not open the page: the
    // local opener must NOT run (it could open the page a second time).
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 0);
    assert.equal(hostRequests(app).length, 1);
    assert.match(app.element("notice").textContent, /超时/);
    assert.doesNotMatch(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
    // A late host success must not trigger a second open either.
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } });
    await app.advance(5000);
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 0);
    assert.equal(hostRequests(app).length, 1);
    assert.doesNotMatch(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
  } finally { await app.cleanup(); }
});

test("url.open timeout then a late host error is ignored and never opens twice", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = hostRequests(app)[0];
    await app.advance(1500);
    app.dispatchMessage({ magpie: 1, id: sent.data.id, error: "magpie.open: only while seen" });
    await app.advance(1000);
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 0);
    assert.equal(hostRequests(app).length, 1);
    assert.match(app.element("notice").textContent, /超时/);
    assert.doesNotMatch(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
  } finally { await app.cleanup(); }
});

test("url.open timeout after the host already opened the page never opens it again", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = hostRequests(app)[0];
    // The host side opened the browser (one url.open was enough) but its
    // receipt never arrives. The page must not run the local opener.
    await app.advance(1500);
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 0);
    assert.equal(hostRequests(app).length, 1);
    // The reader is told the result is unknown and may retry by hand.
    assert.match(app.element("notice").textContent, /无法确认|超时/);
  } finally { await app.cleanup(); }
});

test("url.open repeated clicks while a request is pending do not open concurrently", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = hostRequests(app)[0];
    // A second click while the first request is still pending must not
    // post another url.open.
    app.click("oauthOpen");
    assert.equal(hostRequests(app).length, 1);
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } });
    await app.flush();
    assert.match(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
    // After the first request settled, a fresh click is a new, allowed
    // user action (the manual retry path after a timeout).
    app.click("oauthOpen");
    assert.equal(hostRequests(app).length, 2);
    app.dispatchMessage({ magpie: 1, id: hostRequests(app)[1].data.id, result: { ok: true } });
    await app.flush();
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 0);
  } finally { await app.cleanup(); }
});

test("url.open falls back on the localized no-such-call reply", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    for (const error of ["没有这个调用：url.open", "沒有這個呼叫：url.open", "そのような呼び出しはありません：url.open", "Kein solcher Aufruf: url.open", "없는 호출이에요: url.open"]) {
      app.click("oauthOpen");
      const sent = hostRequests(app).at(-1);
      app.dispatchMessage({ magpie: 1, id: sent.data.id, error });
      await app.flush();
    }
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 5);
    assert.match(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
  } finally { await app.cleanup(); }
});

test("url.open rejects non-whitelisted URLs before posting or falling back", async () => {
  const app = await loadGuiApp();
  try {
    for (const url of ["https://evil.example.com/oauth", "javascript:alert(1)", "http://auth.openai.com/x", ""]) {
      app.element("oauthUrlInput").value = url;
      app.click("oauthOpen");
    }
    await app.flush();
    assert.equal(hostRequests(app).length, 0);
    assert.equal(routes(app).includes("oauth/open"), false);
    assert.match(app.element("notice").textContent, /仅允许打开官方 OpenAI 授权页面/);
  } finally { await app.cleanup(); }
});

test("url.open does not post when the page has no parent and falls back to the local service", async () => {
  const app = await loadGuiApp();
  try {
    app.window.parent = app.window;
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    await app.flush();
    assert.equal(hostRequests(app).length, 0);
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 1);
  } finally { await app.cleanup(); }
});

test("url.open ignores responses from another source or with another id", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = hostRequests(app)[0];
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } }, { postMessage() {} });
    app.dispatchMessage({ magpie: 1, id: "other-id", result: { ok: true } });
    await app.flush();
    assert.equal(routes(app).includes("oauth/open"), false);
    assert.doesNotMatch(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } });
    await app.flush();
    assert.match(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
  } finally { await app.cleanup(); }
});

test("text.copy is used for OAuth link and log copying without native clipboard fallbacks", async () => {
  const app = await loadGuiApp();
  try {
    const source = await (await import("node:fs/promises")).readFile(new URL("../gui/app.js", import.meta.url), "utf8");
    assert.equal(source.includes("navigator.clipboard"), false);
    assert.equal(source.includes("execCommand"), false);

    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthCopy");
    assert.equal(hostRequests(app).length, 1);
    const first = hostRequests(app)[0];
    assert.equal(first.data.method, "text.copy");
    assert.equal(first.data.params.text, OAUTH_URL);
    app.dispatchMessage({ magpie: 1, id: first.data.id, result: { ok: true } });
    await app.flush();
    assert.match(app.element("notice").textContent, /授权链接已复制到剪贴板/);
    assert.equal(app.navigator.__copied, null);

    app.element("logView").innerText = "line-1\nline-2";
    app.click("copyLogs");
    assert.equal(hostRequests(app).length, 2);
    const second = hostRequests(app)[1];
    assert.equal(second.data.method, "text.copy");
    assert.equal(second.data.params.text, "line-1\nline-2");
    app.dispatchMessage({ magpie: 1, id: second.data.id, result: { ok: true } });
    await app.flush();
    assert.match(app.element("notice").textContent, /日志已复制到剪贴板/);
  } finally { await app.cleanup(); }
});

test("text.copy reports host errors, focus loss, timeouts, and never a legacy fallback", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthCopy");
    let sent = hostRequests(app).at(-1);
    app.dispatchMessage({ magpie: 1, id: sent.data.id, error: "magpie.copy: only on the reader's click or key in the page" });
    await app.flush();
    assert.match(app.element("notice").textContent, /复制授权链接失败：magpie\.copy/);
    assert.equal(app.navigator.__copied, null);

    // A host that reports it has no such method is still just a failure:
    // no navigator.clipboard fallback, no false success.
    app.click("oauthCopy");
    sent = hostRequests(app).at(-1);
    app.dispatchMessage({ magpie: 1, id: sent.data.id, error: "No such call: text.copy" });
    await app.flush();
    assert.match(app.element("notice").textContent, /复制授权链接失败：No such call/);
    assert.equal(app.navigator.__copied, null);
    assert.doesNotMatch(app.element("notice").textContent, /已复制/);

    app.click("oauthCopy");
    await app.advance(1500);
    assert.match(app.element("notice").textContent, /复制授权链接超时/);
    assert.equal(app.navigator.__copied, null);
  } finally { await app.cleanup(); }
});

test("text.copy ignores late, duplicated, and foreign-id receipts", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthCopy");
    const sent = hostRequests(app).at(-1);
    // A receipt for another request id is not ours.
    app.dispatchMessage({ magpie: 1, id: "gptfree-elsewhere", result: { ok: true } });
    await app.flush();
    assert.doesNotMatch(app.element("notice").textContent, /已复制到剪贴板/);
    // Our success resolves once.
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } });
    await app.flush();
    assert.match(app.element("notice").textContent, /授权链接已复制到剪贴板/);
    // A duplicate of the same receipt must not re-report success.
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } });
    await app.advance(3000);
    assert.equal(hostRequests(app).length, 1);
    // A late error after success cannot turn the notice into a failure.
    app.dispatchMessage({ magpie: 1, id: sent.data.id, error: "magpie.copy: the clipboard refused it" });
    await app.advance(3000);
    assert.match(app.element("notice").textContent, /授权链接已复制到剪贴板/);
    assert.doesNotMatch(app.element("notice").textContent, /失败/);
  } finally { await app.cleanup(); }
});

test("text.copy rejects empty and oversized text without posting or truncating", async () => {
  const app = await loadGuiApp();
  try {
    app.element("logView").innerText = "";
    app.click("copyLogs");
    await app.flush();
    assert.equal(hostRequests(app).length, 0);
    assert.match(app.element("notice").textContent, /暂无可复制的日志/);

    app.element("logView").innerText = "x".repeat(65537);
    app.click("copyLogs");
    await app.flush();
    assert.equal(hostRequests(app).length, 0);
    assert.match(app.element("notice").textContent, /超过 65536 字符/);
    assert.doesNotMatch(app.element("notice").textContent, /已复制/);

    app.element("logView").innerText = "x".repeat(65536);
    app.click("copyLogs");
    assert.equal(hostRequests(app).length, 1);
    assert.equal(hostRequests(app)[0].data.params.text.length, 65536);
  } finally { await app.cleanup(); }
});
