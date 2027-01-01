// Fitting a client's conversation into the ChatGPT Web context window.
//
// The Web conversation endpoint accepts a request that is larger than the
// model's window, answers 200, and silently drops the OLDEST messages. For an
// agent that is the message with the user's task and rules, so the model keeps
// working from tool results alone and drifts. Above a harder limit the request
// fails with 413. Both are avoided by fitting the conversation here, where we
// know which parts matter: the task and the latest results stay, old tool
// output goes first, and every cut is marked in the text.

/** Rough o200k token count; errs on the high side for logs, JSON and code. */
export function estimateTokens(text) {
  const s = String(text ?? "");
  let n = 0;
  for (const m of s.matchAll(/[A-Za-z]+|[0-9]+|[ \t]+|[\r\n]+|[\x21-\x7e]|[^\x00-\x7f]/g)) {
    const t = m[0];
    const c = t.charCodeAt(0);
    if (c > 0x7f) n += 0.75;
    else if (c <= 0x20) n += t.length > 1 || c < 0x20 ? 1 : 0;
    else if (c >= 0x30 && c <= 0x39) n += Math.ceil(t.length / 3);
    else if (/[A-Za-z]/.test(t)) n += Math.ceil(t.length / 7);
    else n += 0.65;
  }
  return Math.ceil(n);
}

// Measured on gpt-6-luna: 20.8k estimated tokens are kept whole for every kind
// of text tried. As separate messages 24.4k of log lines already lose the
// oldest ones; as one message 27.7k is refused as too long.
export const WEB_CONTEXT_BUDGET = 20_000;

/** Keep head and tail of `text` within `maxTokens` and say what was cut. */
export function cutText(text, maxTokens, what = "text", hint = "") {
  const s = String(text ?? "");
  const have = estimateTokens(s);
  if (have <= maxTokens) return s;
  const mark = `\n…[middle of this ${what} omitted, ${s.length} characters in full${hint ? ` — ${hint}` : ""}]…\n`;
  const room = maxTokens - estimateTokens(mark);
  if (room < 20) return `[${what} omitted, ${s.length} characters${hint ? ` — ${hint}` : ""}]`;
  let chars = Math.floor((s.length * room) / have);
  for (;;) {
    const head = Math.floor((chars * 2) / 3);
    const out = s.slice(0, head).replace(/[\uD800-\uDBFF]$/, "") + mark
      + s.slice(s.length - (chars - head)).replace(/^[\uDC00-\uDFFF]/, "");
    if (estimateTokens(out) <= maxTokens || chars < 40) return out;
    chars = Math.floor(chars * 0.9);
  }
}

const RERUN = "run the tool again with a narrower range if you need it";

/**
 * Shrink `segments` in place until they fit `budget`. A segment is
 * { role, kind, text, shrink? }; kinds: system, context (injected project
 * files and reminders), user, assistant, call, result, preamble, notes (the
 * client's record of work before a compaction), report (of a background agent).
 * `shrink(maxTokens)` returns a shorter rendering for structured segments.
 * The user's own messages and the latest results are cut last.
 */
export function fitSegments(segments, budget = WEB_CONTEXT_BUDGET) {
  const size = (s) => (s.tokens ??= estimateTokens(s.text) + 4);
  let total = segments.reduce((n, s) => n + size(s), 0);
  const cut = (s, max) => {
    if (total <= budget || size(s) <= max + 4) return;
    const before = size(s);
    const what = { result: "tool result", report: "report", notes: "record", context: "background context", system: "instruction text", user: "message", assistant: "reply" }[s.kind] || "text";
    const next = s.shrink ? s.shrink(max) : cutText(s.text, max, what, s.kind === "result" ? RERUN : "");
    s.text = next;
    s.tokens = undefined;
    total += size(s) - before;
  };
  const of = (kind) => segments.filter((s) => s.kind === kind && !s.gone);
  const old = (kind, keep) => of(kind).slice(0, keep ? -keep : undefined);

  if (total <= budget) return segments;
  for (const s of old("result", 3)) cut(s, 500);
  for (const s of old("call", 2)) cut(s, 200);
  for (const s of of("context")) cut(s, 2500);
  for (const s of of("preamble")) cut(s, 4500);
  for (const s of of("system")) cut(s, 5000);
  for (const s of of("result").slice(-3, -1)) cut(s, 2000);
  for (const s of old("result", 3)) cut(s, 200);
  for (const s of old("assistant", 1)) cut(s, 150);
  for (const s of of("result")) cut(s, 3500);
  for (const s of of("context")) cut(s, 1000);
  for (const s of of("preamble")) cut(s, 3000);
  for (const s of of("system")) cut(s, 3000);
  for (const s of of("user").slice(1, -1)) cut(s, 300);
  for (const s of of("report")) cut(s, 1500);
  for (const s of of("notes")) cut(s, 7000);

  // Long sessions: the oldest exchanges go, a note stays in their place.
  if (total > budget) {
    const exchanges = segments.filter((s) => s.kind === "call" || s.kind === "result" || s.kind === "assistant");
    // An exchange starts where something new follows a result, so parallel calls
    // go together with all of their results.
    const starts = (i) => i === 0 || (exchanges[i].kind !== "result" && exchanges[i - 1].kind === "result");
    let end = Math.max(0, exchanges.length - 12);
    while (end > 0 && !starts(end)) end--;
    let calls = 0;
    let first = null;
    for (let i = 0; i < end; i++) {
      const s = exchanges[i];
      if (total <= budget - 60 && starts(i)) break;
      total -= size(s);
      s.gone = true;
      first ??= s;
      if (s.kind === "call") calls++;
    }
    if (first) {
      first.gone = false;
      first.role = "user";
      first.kind = "note";
      first.text = `[${calls} earlier tool call(s) and their results were removed here to fit the message size. They did run; call a tool again if you need that information.]`;
      first.tokens = undefined;
      total += size(first);
    }
  }
  for (const cap of [2000, 1200, 700, 400, 200]) {
    if (total <= budget) break;
    for (const s of segments) if (!s.gone && s.kind !== "user" && s.kind !== "notes") cut(s, cap);
  }
  // Nothing else says what was done before a compaction, so notes go late.
  for (const cap of [4000, 2000]) for (const s of of("notes")) cut(s, cap);
  if (total > budget) {
    const users = of("user");
    for (const s of users.slice(0, -1)) cut(s, 1500);
    const last = users[users.length - 1];
    if (last) cut(last, Math.max(300, size(last) - (total - budget) - 8));
  }
  return segments.filter((s) => !s.gone);
}
