import { readFile } from "node:fs/promises";
import vm from "node:vm";

function makeElement(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    dataset: {},
    style: {},
    children: [],
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    className: "",
    _textContent: "",
    _innerText: "",
    get textContent() { return this._textContent; },
    set textContent(v) { this._textContent = String(v ?? ""); },
    get innerText() { return this._innerText || this._textContent; },
    set innerText(v) { this._innerText = String(v ?? ""); },
    classList: {
      toggle(name, force) {
        const want = force === undefined ? !classes.has(name) : Boolean(force);
        if (want) classes.add(name); else classes.delete(name);
        return want;
      },
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) {
        fn({
          target: el,
          preventDefault() {},
          stopPropagation() {},
          ...event,
        });
      }
    },
    append(...nodes) { this.children.push(...nodes); },
    prepend(...nodes) { this.children.unshift(...nodes); },
    replaceChildren(...nodes) { this.children = [...nodes]; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    setAttribute(name, value) { this._attrs = this._attrs || {}; this._attrs[name] = String(value); },
    removeAttribute() {},
    toggleAttribute() {},
    focus() {},
    select() {},
    blur() {},
    click() { this.dispatch("click", {}); },
    scrollIntoView() {},
    getBoundingClientRect() { return { height: 0, width: 0 }; },
    get firstChild() { return this.children[0] || null; },
    get lastElementChild() { return this.children[this.children.length - 1] || null; },
    get childElementCount() { return this.children.length; },
    get offsetParent() { return {}; },
    isConnected: true,
  };
  return el;
}

export async function loadGuiApp(options = {}) {
  const source = await readFile(new URL("../../gui/app.js", import.meta.url), "utf8");
  const elements = new Map();
  const windowListeners = new Map();
  const docListeners = new Map();
  const posted = [];
  const fetchCalls = [];
  const openedWindows = [];
  let now = 1_000_000;
  let nextTimer = 1;
  const timers = new Map();
  let documentHidden = false;

  function element(id) {
    if (!elements.has(id)) elements.set(id, makeElement("div"));
    return elements.get(id);
  }

  const parent = {
    postMessage(data, targetOrigin) {
      posted.push({ data, targetOrigin });
    },
  };

  function addListener(map, type, fn) {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  }
  function removeListener(map, type, fn) {
    const list = map.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }

  const document = {
    get hidden() { return documentHidden; },
    getElementById(id) { return element(id); },
    querySelector(selector) {
      if (String(selector).includes("gptfree-session")) return { content: "test-session" };
      return null;
    },
    querySelectorAll() { return []; },
    createElement(tag) { return makeElement(tag); },
    addEventListener(type, fn) { addListener(docListeners, type, fn); },
    removeEventListener(type, fn) { removeListener(docListeners, type, fn); },
    execCommand() { return false; },
  };

  const fetchImpl = async (url, opts = {}) => {
    const path = String(url).replace(/^api\//, "");
    fetchCalls.push({ path, opts });
    if (typeof options.fetch === "function") {
      const custom = await options.fetch(path, opts);
      if (custom !== undefined) {
        if (custom && typeof custom.json === "function") return custom;
        if (custom instanceof Error && custom.__throwInFetch === true) throw custom;
        return {
          ok: custom?.__status ? custom.__status < 400 : true,
          status: custom?.__status || 200,
          async json() { return custom; },
        };
      }
    }
    const body = options.responses?.[path];
    const data = typeof body === "function" ? body(opts) : (body ?? defaultResponses[path] ?? {});
    return {
      ok: data?.__status ? data.__status < 400 : true,
      status: data?.__status || 200,
      async json() { return data; },
    };
  };

  const defaultResponses = {
    "draft": { hasDraft: false },
    "accounts": { total: 0, accounts: [], summary: { total: 0, valid: 0, needsRenew: 0 }, quotaStats: {} },
    "status": { state: "idle" },
    "oauth/start": {
      state: "waiting", id: "flow-1", url: "https://auth.openai.com/oauth/authorize?client_id=test&state=abc",
      callbackListening: true, redirectUri: "http://localhost:1455/auth/callback",
    },
    "oauth/status": { state: "waiting", id: "flow-1", url: "https://auth.openai.com/oauth/authorize?client_id=test&state=abc" },
    "oauth/open": { opened: true },
    "oauth/callback": { state: "waiting" },
    "oauth/cancel": { state: "canceled" },
    "start": { ok: true },
    "cancel": { ok: true },
    "sync": { synced: true, connected: true, count: 0 },
  };

  const windowObj = {
    parent: options.selfParent ? null : parent,
    addEventListener(type, fn) { addListener(windowListeners, type, fn); },
    removeEventListener(type, fn) { removeListener(windowListeners, type, fn); },
    open(...args) { openedWindows.push(args); return null; },
  };

  if (options.selfParent) windowObj.parent = windowObj;
  const navigator = {
    clipboard: {
      async writeText(text) {
        navigator.__copied = text;
      },
    },
    __copied: null,
  };

  const location = {
    hash: "",
    search: options.locationSearch || "",
    reload() { location.__reloaded = (location.__reloaded || 0) + 1; },
  };

  function schedule(fn, ms, repeat) {
    const id = nextTimer++;
    const delay = Math.max(0, Number(ms) || 0);
    timers.set(id, { fn, at: now + delay, interval: repeat ? Math.max(1, delay) : null, args: [] });
    return id;
  }

  const context = {
    window: windowObj,
    document,
    navigator,
    location,
    fetch: fetchImpl,
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    Date,
    Math,
    JSON,
    Promise,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Error,
    RegExp,
    setTimeout: (fn, ms, ...args) => schedule(() => fn(...args), ms, false),
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms, ...args) => schedule(() => fn(...args), ms, true),
    clearInterval: (id) => { timers.delete(id); },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: "gui/app.js" });

  async function flushMicrotasks() {
    for (let i = 0; i < 25; i++) await Promise.resolve();
  }

  async function advance(ms) {
    const target = now + ms;
    let guard = 0;
    while (guard++ < 10000) {
      let next = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (!next || t.at < next.t.at)) next = { id, t };
      }
      if (!next) break;
      now = next.t.at;
      if (next.t.interval) next.t.at = now + next.t.interval;
      else timers.delete(next.id);
      next.t.fn(...next.t.args);
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  function dispatchWindow(type, event = {}) {
    for (const fn of [...(windowListeners.get(type) || [])]) fn(event);
  }
  function dispatchDocument(type, event = {}) {
    for (const fn of [...(docListeners.get(type) || [])]) fn(event);
  }
  function dispatchMessage(data, source = parent) {
    dispatchWindow("message", { data, source });
  }

  await flushMicrotasks();

  return {
    elements,
    posted,
    fetchCalls,
    openedWindows,
    timers,
    navigator,
    window: windowObj,
    parent,
    element,
    click(id) { element(id).dispatch("click", {}); },
    dispatchWindow,
    dispatchDocument,
    dispatchMessage,
    advance,
    flush: flushMicrotasks,
    setDocumentHidden(value) {
      documentHidden = Boolean(value);
      dispatchDocument("visibilitychange", {});
    },
    responseFor(route) { return defaultResponses[route]; },
    setResponse(route, value) { defaultResponses[route] = value; if (options.responses) options.responses[route] = value; },
    activeIntervals() {
      return [...timers.values()].filter((t) => t.interval).length;
    },
    // One-shot timers excluding the host's fixed 1500ms hello timeout.
    activeTimers() {
      return [...timers.values()].filter((t) => !t.interval && t.at !== 1001500).length;
    },
    async cleanup() {
      timers.clear();
      windowListeners.clear();
      docListeners.clear();
    },
  };
}
