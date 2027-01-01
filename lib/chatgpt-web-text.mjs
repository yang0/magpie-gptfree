import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { accessTokenState } from "./credentials.mjs";
import { workerPython } from "./dsh-http-auth.mjs";
import { accountSlotTag } from "./pool-connection.mjs";
import { sanitizeStatsMessage } from "./pool-stats.mjs";
import {
  composePartRequest,
  composeSummaryRequest,
  isSummaryInstruction,
  isSummaryRequest,
  pendingReports,
  renderRecord,
  splitClientText,
  taskFromNotes,
} from "./web-client-texts.mjs";
import { WEB_CONTEXT_BUDGET, cutText, estimateTokens, fitSegments } from "./web-context-budget.mjs";
import {
  shortenedPath,
  INVALID_CALL_TOOL,
  buildToolCallItem,
  composeTranscript,
  createToolBridge,
  renderFunctionCall,
  renderFunctionCallOutput,
} from "./web-tool-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WEB_TEXT_WORKER = path.resolve(__dirname, "..", "python", "web_text_worker.py");

export const DEFAULT_WEB_TEXT_MODEL = "gpt-5.6-luna";

// Verified working on Free/Platform ChatGPT Web accounts (/backend-api/f/conversation).
// Excludes watermarked variants (e.g. *-wm) that return 403 on Web endpoints.
export const WEB_TEXT_MODEL_SPECS = Object.freeze([
  { id: "gpt-6-luna", name: "GPT-6 Luna", reasoning: false },
  { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", reasoning: false },
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", reasoning: true },
  { id: "gpt-6", name: "GPT-6", reasoning: false },
  { id: "gpt-5-6", name: "GPT-5.6", reasoning: false },
  { id: "gpt-6-mini", name: "GPT-6 Mini", reasoning: false },
  { id: "gpt-5-6-mini", name: "GPT-5.6 Mini", reasoning: false },
  { id: "gpt-6-t-mini", name: "GPT-6 Thinking Mini", reasoning: true },
  { id: "gpt-5-6-t-mini", name: "GPT-5.6 Thinking Mini", reasoning: true },
  { id: "auto", name: "ChatGPT Auto", reasoning: false },
]);

const MAX_STDERR_BYTES = 16 * 1024;
const MAX_SLOW_FAILOVERS = 3;
const MAX_TOTAL_PROBE_MS = 120_000;
// Replies that cannot end the turn (empty, a malformed tool call, a progress note
// without an action, a claim that the tools are missing) are asked for again
// before the client sees them.
const MAX_UNUSABLE_RETRIES = 3;
// A reply at high effort can take over a minute, so asking again may start later
// than a change of account; clients wait about five minutes.
const UNUSABLE_RETRY_EXTRA_MS = 60_000;
// After this many results in one turn, the first <final_answer> is checked once
// against the request: about one in twelve claims steps that were never done.
const FINISH_CHECK_RESULTS = 3;
// A final answer is held back this long to recognize one that only gives up.
const ANSWER_CHECK_CHARS = 600;
// The size estimate is rough: when the endpoint calls a message too long, it is
// sent again with a smaller budget.
const MAX_SHRINK_RETRIES = 2;
const TOO_LONG = /消息过长|(?:message|conversation|input)[^.]{0,40}too (?:long|large)/i;
// A record that is too long for one summary request is condensed part by part.
const SUMMARY_PART_TOKENS = 15_000;
const SUMMARY_PARTS_AT_ONCE = 3;
const DEFAULT_COOLDOWN_SECS = 60;
const MAX_COOLDOWN_ENTRIES = 1024;

// Process-local short-term rate-limit memory for text calls so 429'd accounts rotate cleanly
// without touching persistent imageQuota counters in pool-stats.json.
const textCooldownUntil = new Map();

export class WebTextHttpError extends Error {
  constructor(status, message, code = "upstream_error", retryAfter = null) {
    super(message);
    this.name = "WebTextHttpError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function clearTextCooldowns() {
  textCooldownUntil.clear();
}

function getSlotCooldownUntil(email) {
  const tag = accountSlotTag(email);
  if (!tag) return 0;
  const until = textCooldownUntil.get(tag) || 0;
  if (until && until <= Date.now()) {
    textCooldownUntil.delete(tag);
    return 0;
  }
  return until;
}

function setSlotCooldown(email, retryAfter) {
  const tag = accountSlotTag(email);
  if (!tag) return;
  const secs = Number(retryAfter);
  const waitMs = (Number.isFinite(secs) && secs > 0 ? Math.min(secs, 3600) : DEFAULT_COOLDOWN_SECS) * 1000;
  if (textCooldownUntil.size >= MAX_COOLDOWN_ENTRIES) {
    const oldestKey = textCooldownUntil.keys().next().value;
    if (oldestKey) textCooldownUntil.delete(oldestKey);
  }
  textCooldownUntil.set(tag, Date.now() + waitMs);
}

/**
 * The window declared to clients, in tokens of their full conversation. One Web
 * message holds far less (WEB_CONTEXT_BUDGET); the rest is shortened on the way.
 * A client compacts near this size, before the shortening loses too much, while
 * system prompt and tools of an agent (about 30k) still leave room for work.
 */
export const WEB_CLIENT_WINDOW = 96_000;
const WEB_MAX_OUTPUT = 16_384;

/** The Codex catalog's limits are those of the Codex endpoint, not of this channel. */
export function limitToWebWindow(models) {
  return Object.fromEntries(Object.entries(models || {}).map(([id, m]) => [id, m?.limit ? {
    ...m,
    limit: {
      ...m.limit,
      context: Math.min(m.limit.context || WEB_CLIENT_WINDOW, WEB_CLIENT_WINDOW),
      ...(m.limit.input ? { input: Math.min(m.limit.input, WEB_CLIENT_WINDOW) } : {}),
      output: Math.min(m.limit.output || WEB_MAX_OUTPUT, WEB_MAX_OUTPUT),
    },
  } : m]));
}

export function buildWebTextModelCatalog(baseURL) {
  const catalog = {};
  for (const spec of WEB_TEXT_MODEL_SPECS) {
    catalog[spec.id] = {
      id: spec.id,
      providerID: "gptfree-pool",
      name: spec.name,
      api: { id: spec.id, url: baseURL, npm: "@ai-sdk/openai" },
      status: "active",
      // Client tools are served through the <tool_call> text convention
      // (lib/web-tool-bridge.mjs): the Web conversation endpoint has no
      // function-calling channel, so the bridge renders the tool catalog into
      // the message text and parses calls back into Responses items.
      tool_call: true,
      capabilities: {
        temperature: true,
        reasoning: spec.reasoning,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: WEB_CLIENT_WINDOW, output: WEB_MAX_OUTPUT },
      options: {},
      ...(spec.reasoning ? { variants: { low: {}, medium: {}, high: {} } } : {}),
    };
  }
  return catalog;
}

export function normalizeRequestedTextModel(model) {
  let raw = String(model || "").trim();
  if (raw.startsWith("gptfree-pool/")) {
    raw = raw.slice("gptfree-pool/".length).trim();
  }
  return raw || DEFAULT_WEB_TEXT_MODEL;
}

// The Web endpoint has its own effort names and answers 422 "Invalid
// conversation body" to the API names (low, medium, high, xhigh).
const WEB_THINKING_EFFORT = {
  low: "min", medium: "standard", high: "extended", xhigh: "max",
  min: "min", standard: "standard", extended: "extended", max: "max",
};

function normalizeThinkingEffort(effort) {
  return WEB_THINKING_EFFORT[String(effort || "").trim().toLowerCase()] || "";
}

function extractMessageContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part) parts.push(part);
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const kind = String(part.type || "").toLowerCase();
    if (
      (kind === "input_text" || kind === "output_text" || kind === "text" || !kind)
      && typeof part.text === "string"
      && part.text
    ) {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

function appendTextMessage(messages, role, content) {
  const text = String(content || "");
  if (!text.trim()) return;
  const normalizedRole = ["system", "developer", "user", "assistant"].includes(role)
    ? role
    : "user";
  const prev = messages[messages.length - 1];
  if (prev && prev.role === normalizedRole) {
    prev.content = `${prev.content}\n\n${text}`;
    return;
  }
  messages.push({ role: normalizedRole, content: text });
}

export function extractWebTextRequest(rawBody) {
  let parsed;
  try {
    parsed = typeof rawBody === "string" || Buffer.isBuffer(rawBody)
      ? JSON.parse(String(rawBody))
      : rawBody;
  } catch {
    throw new WebTextHttpError(400, "Invalid Responses request JSON", "invalid_request");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WebTextHttpError(400, "Responses request body must be a JSON object", "invalid_request");
  }

  const requestedModel = String(parsed.model || DEFAULT_WEB_TEXT_MODEL).trim() || DEFAULT_WEB_TEXT_MODEL;
  const model = normalizeRequestedTextModel(requestedModel);
  const stream = parsed.stream === true;
  // Gemini CLI sends no effort. The Web endpoint then answers with its weakest
  // setting, too careless for tool work, so tools get the API's own default.
  const askedEffort = parsed.reasoning?.effort ?? parsed.reasoning_effort ?? "";
  const wantsTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
  const thinkingEffort = normalizeThinkingEffort(askedEffort || (wantsTools ? "medium" : ""));

  const segments = [];
  const add = (role, kind, text, shrink) => {
    if (String(text || "").trim()) segments.push({ role, kind, text: String(text), ...(shrink ? { shrink } : {}) });
  };
  const addMessage = (role, content) => {
    const normalized = ["system", "developer", "user", "assistant"].includes(role) ? role : "user";
    if (normalized !== "user") {
      add(normalized, normalized === "assistant" ? "assistant" : "system", extractMessageContentText(content));
      return;
    }
    // Clients put project files, reminders, reports and notes into the user
    // message; kept apart, they are not taken for the request and can be
    // shortened without touching it.
    for (const part of Array.isArray(content) ? content : [content]) {
      for (const piece of splitClientText(extractMessageContentText([part]))) add("user", piece.kind, piece.text);
    }
  };
  // What the API puts in place of earlier items. Only its plain text is readable.
  const addCompaction = (item) => {
    const text = [item.summary, item.content].map((c) => (typeof c === "string" ? c : (Array.isArray(c) ? c : []).map((p) => p?.text || "").join("\n"))).join("\n").trim();
    if (text) add("user", "notes", text);
    else add("user", "note", "[The earlier part of this session was compacted here and its content is not readable. Its steps did run; check the current state before repeating one.]");
  };
  const callsById = new Map();
  // A call the user or a crash interrupted has no output item. Unexplained, it
  // reads as one that ran.
  const answered = new Set((Array.isArray(parsed.input) ? parsed.input : [])
    .filter((i) => /_call_output$/.test(String(i?.type || ""))).map((i) => String(i.call_id || i.id || "")));
  const unanswered = [];
  const noteUnanswered = () => {
    for (const { id, callItem } of unanswered.splice(0)) {
      const item = { call_id: id, output: "(no result was recorded: this call was interrupted and may not have run, or only in part)" };
      add("user", "result", renderFunctionCallOutput(item, callItem), (max) => renderFunctionCallOutput(item, callItem, max));
    }
  };
  const addCall = (item, callItem) => {
    const id = String(item.call_id || item.id || "");
    if (id) callsById.set(id, callItem);
    if (id && !answered.has(id)) unanswered.push({ id, callItem });
    add("assistant", "call", renderFunctionCall(callItem), (max) => renderFunctionCall(callItem, max));
  };

  const instructions = typeof parsed.instructions === "string" ? parsed.instructions.trim() : "";

  if (typeof parsed.input === "string") {
    addMessage("user", parsed.input);
  } else if (Array.isArray(parsed.input)) {
    for (const item of parsed.input) {
      if (typeof item === "string") {
        addMessage("user", item);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const itemType = String(item.type || "").toLowerCase();
      if (itemType === "reasoning" || itemType === "item_reference") continue;
      if (!/_call$/.test(itemType)) noteUnanswered();
      if (itemType === "function_call") {
        addCall(item, item);
      } else if (itemType === "custom_tool_call") {
        addCall(item, { ...item, arguments: JSON.stringify({ input: item.input ?? "" }) });
      } else if (itemType === "local_shell_call") {
        const action = item.action ?? {};
        addCall(item, { ...item, name: "local_shell", arguments: JSON.stringify({ command: action.command ?? [], ...(action.workdir ? { workdir: action.workdir } : {}) }) });
      } else if (itemType === "function_call_output" || itemType === "custom_tool_call_output" || itemType === "local_shell_call_output") {
        const call = callsById.get(String(item.call_id || item.id || "")) || null;
        add("user", "result", renderFunctionCallOutput(item, call), (max) => renderFunctionCallOutput(item, call, max));
      } else if (itemType === "compaction" || itemType === "compaction_summary" || itemType === "context_compaction") {
        addCompaction(item);
      } else {
        addMessage(String(item.role || "user").toLowerCase(), item.content);
      }
    }
    noteUnanswered();
  }

  if (instructions) {
    const first = segments[0];
    if (!(first?.kind === "system" && first.text.trim() === instructions)) {
      segments.unshift({ role: "system", kind: "system", text: instructions });
    }
  }

  if (!segments.length) {
    throw new WebTextHttpError(400, "Request input must contain at least one non-empty message", "invalid_request");
  }

  const size = (list) => list.reduce((n, s) => n + estimateTokens(s.text) + 4, 0);
  const lastUserSegment = segments.findLastIndex((s) => s.kind === "user");
  const lastNotes = segments.findLastIndex((s) => s.kind === "notes");

  // The client wants its conversation summarized, often with its tools still
  // attached. With the action rules the model works on instead of summarizing.
  const asked = segments[lastUserSegment];
  const summary = asked && isSummaryRequest(asked.text) && segments.slice(lastUserSegment + 1).every((s) => s.kind === "context")
    ? {
        ask: [...segments.filter((s) => s.kind === "system" && isSummaryInstruction(s.text)), asked].map((s) => s.text.trim()).join("\n\n"),
        // The agent's own prompt and project files come back with the next request.
        record: segments.slice(0, lastUserSegment).filter((s) => s.kind !== "system")
          .map((s) => (s.kind === "context" ? { ...s, text: cutText(s.text, 600, "background context") } : { ...s })),
      }
    : null;

  const toolBridge = createToolBridge({
    tools: summary ? [] : parsed.tools,
    toolChoice: parsed.tool_choice,
    parallel: parsed.parallel_tool_calls !== false,
  });
  const afterCompaction = lastNotes >= 0 && (lastUserSegment < lastNotes);
  const resultsSince = segments.slice(lastUserSegment + 1).filter((s) => s.kind === "result" || s.kind === "report").length;
  const task = asked?.text ?? taskFromNotes(segments.filter((s) => s.kind === "notes").map((s) => s.text));
  const pending = toolBridge.active ? pendingReports(segments) : 0;

  // The conversation as the Web model gets it. `problem` says why an earlier
  // reply to this request was unusable, `budget` is the size to fit.
  const buildMessages = ({ problem = "", budget = WEB_CONTEXT_BUDGET } = {}) => {
    if (summary) {
      const record = summary.record.map((s) => ({ ...s }));
      const room = budget - estimateTokens(composeSummaryRequest([], summary.ask)) - record.length * 12 - 20;
      return [{ role: "user", content: composeSummaryRequest(fitSegments(record, room), summary.ask) }];
    }
    const parts = segments.map((s) => ({ ...s }));
    if (toolBridge.active) {
      parts.unshift({ role: "user", kind: "preamble", text: toolBridge.preamble, shrink: toolBridge.buildPreamble });
      parts.push({
        role: "user",
        kind: "reminder",
        text: toolBridge.buildReminder({
          problem,
          notes: lastNotes >= 0,
          pending,
          // From the first result on: what stands last is what the model follows.
          task: resultsSince || afterCompaction ? cutText(task, 700, "request", "see the full text above") : "",
        }),
      });
      return [{ role: "user", content: composeTranscript(fitSegments(parts, budget - parts.length * 3), { finish: toolBridge.finish }) }];
    }
    const out = [];
    for (const s of fitSegments(parts, budget)) appendTextMessage(out, s.role, s.text);
    return out;
  };
  const messages = buildMessages();

  return {
    model,
    requestedModel,
    stream,
    messages,
    buildMessages,
    summary: summary && size(summary.record) + estimateTokens(summary.ask) > WEB_CONTEXT_BUDGET - 1000 ? summary : null,
    // Work before a compaction counts for the check at the end.
    resultsSince: resultsSince + (afterCompaction ? FINISH_CHECK_RESULTS : 0),
    pending,
    /** Everything the client sent, uncut: what a copied value can come from. */
    sourceText: () => segments.map((s) => s.text).join("\n"),
    thinkingEffort,
    toolBridge,
    // The whole conversation, not the shortened one that was sent: clients
    // decide by this number when to compact.
    estimatedInputTokens: Math.max(1, size(segments) + estimateTokens(toolBridge.preamble)),
  };
}

function abortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

export async function runWebTextWorker(payload, {
  python = workerPython,
  signal,
  timeout = 180_000,
  workerPath = WEB_TEXT_WORKER,
  onDelta,
} = {}) {
  if (signal?.aborted) throw abortError();
  const command = await python();
  const serialized = JSON.stringify({ ...payload, stream_events: true });

  return new Promise((resolve, reject) => {
    const child = spawn(command, [workerPath, "--stream"], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONUNBUFFERED: "1",
        PYTHONIOENCODING: "utf-8",
        PYTHONUTF8: "1",
      },
    });

    let stdoutBuf = "";
    let stderr = "";
    let ended = false;
    let aborted = false;
    let finalResult = null;
    let errorResult = null;
    let accumulatedText = "";

    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const finishErr = (err) => {
      if (ended) return;
      ended = true;
      cleanup();
      reject(err);
    };

    const finishOk = (value) => {
      if (ended) return;
      ended = true;
      cleanup();
      resolve(value);
    };

    const onAbort = () => {
      aborted = true;
      try { child.kill(); } catch {}
      finishErr(abortError());
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finishOk({
        ok: false,
        http_status: 504,
        error_code: "timeout",
        error: "Web text worker timed out",
      });
    }, timeout);

    const processLine = (rawLine) => {
      const line = String(rawLine || "").trim();
      if (!line) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      if (parsed.type === "delta" && typeof parsed.delta === "string" && parsed.delta) {
        accumulatedText += parsed.delta;
        try {
          onDelta?.(parsed.delta, parsed);
        } catch {}
        return;
      }
      if (parsed.type === "done" || parsed.ok === true) {
        finalResult = parsed;
        return;
      }
      if (parsed.type === "error" || parsed.ok === false) {
        errorResult = parsed;
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf-8");
      let idx = stdoutBuf.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        processLine(line);
        idx = stdoutBuf.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += chunk.toString("utf-8").slice(0, MAX_STDERR_BYTES - stderr.length);
      }
    });

    child.on("error", (err) => {
      finishOk({
        ok: false,
        http_status: 502,
        error_code: "worker_spawn_failed",
        error: sanitizeStatsMessage(err.message) || "Failed to launch web text worker",
      });
    });

    child.on("close", (code) => {
      if (ended || aborted) return;
      if (stdoutBuf.trim()) {
        processLine(stdoutBuf);
        stdoutBuf = "";
      }
      if (errorResult) {
        finishOk(errorResult);
        return;
      }
      if (finalResult) {
        finishOk({
          ok: true,
          text: typeof finalResult.text === "string" ? finalResult.text : accumulatedText,
          conversation_id: finalResult.conversation_id || "",
          model: finalResult.model || payload.model || "",
        });
        return;
      }
      finishOk({
        ok: false,
        http_status: 502,
        error_code: "worker_failed",
        error: sanitizeStatsMessage(stderr) || `Web text worker exited with code ${code}`,
      });
    });

    child.stdin.on("error", () => {});
    child.stdin.end(serialized, "utf-8");
  });
}

/**
 * Collapse the tool items of one upstream reply into what the client sees:
 * - a message item for the visible prose (omitted when empty),
 * - one call item per parsed tool call,
 * - a placeholder call + note when a call could not be parsed (so the client
 *   can return the error to the model instead of silently losing the turn),
 * - a note when the model fabricated tool output instead of calling a tool.
 */
export function composeWebOutput(toolBridge, { text, calls = [], dropped, droppedName } = {}) {
  const messageId = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
  const items = [];
  let visible = String(text ?? "");
  const notes = [];
  if (dropped) {
    const name = droppedName || "";
    items.push(buildToolCallItem({
      name: INVALID_CALL_TOOL,
      arguments: { tool: name, reason: dropped },
    }));
    notes.push(
      dropped === "unterminated"
        ? `[GPT号池] 模型输出的工具调用没有完整结束（${name || "未知工具"}），请按已给信息重新调用或直接作答。`
        : `[GPT号池] 模型输出的工具调用无法解析（${name || "未知工具"}），请检查参数后重新调用。`,
    );
  }
  const messageItem = () => ({
    id: messageId,
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: visible, annotations: [] }],
  });
  const hasMessage = visible.length > 0;
  const out = [];
  if (hasMessage) out.push(messageItem());
  for (const call of calls) out.push(buildToolCallItem(call));
  out.push(...items);
  // The message goes first when there is prose (the streaming emitter opens
  // it before any call); the invalid-call placeholder follows the prose too.
  if (notes.length) {
    const extra = notes.join("\n");
    visible = visible ? `${visible}\n\n${extra}` : extra;
    if (hasMessage) out[0] = messageItem();
    else out.unshift(messageItem());
  }
  if (!out.length) out.push(messageItem());
  return {
    messageId,
    items: out,
    message: out.find((i) => i.type === "message") || null,
    calls: out.filter((i) => i.type !== "message"),
    visibleText: visible,
  };
}

export function buildResponsesPayload({
  responseId,
  messageId,
  createdAt,
  requestedModel,
  text,
  inputTokens,
  items,
  visibleText,
}) {
  const outputItems = Array.isArray(items)
    ? items
    : [{
        id: messageId,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: String(text || ""), annotations: [] }],
      }];
  const outputText = typeof visibleText === "string" ? visibleText : String(text || "");
  const outputTokens = outputText ? Math.max(1, Math.ceil(outputText.length / 4)) : 0;
  return {
    id: responseId,
    object: "response",
    created_at: createdAt,
    status: "completed",
    model: requestedModel,
    output: outputItems,
    output_text: outputText,
    usage: {
      input_tokens: inputTokens,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: outputTokens,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: inputTokens + outputTokens,
    },
  };
}

function errorResponse(status, message, code = "upstream_error", retryAfter = null) {
  const headers = { "content-type": "application/json" };
  if (Number.isFinite(Number(retryAfter)) && Number(retryAfter) > 0) {
    headers["retry-after"] = String(Math.ceil(Number(retryAfter)));
  }
  return new Response(
    JSON.stringify({
      error: {
        message: String(message || "Upstream request failed"),
        type: status === 400 ? "invalid_request_error" : "api_error",
        code,
      },
    }),
    { status, headers },
  );
}

function shouldFailoverResult(res) {
  const status = Number(res?.http_status || 502);
  if ([401, 403, 408, 429, 500, 502, 503, 504].includes(status)) return true;
  if (res?.token_invalid) return true;
  return false;
}

function orderWebTextAccounts(accounts) {
  const list = Array.isArray(accounts) ? accounts : [];
  const now = Date.now();
  const readyFresh = [];
  const readyStale = [];
  const cooled = [];

  for (const acc of list) {
    if (!acc) continue;
    if (getSlotCooldownUntil(acc.email) > now) {
      cooled.push(acc);
      continue;
    }
    if (acc.accessToken && accessTokenState(acc.accessToken).state === "unexpired_unverified") {
      readyFresh.push(acc);
    } else {
      readyStale.push(acc);
    }
  }
  return [...readyFresh, ...readyStale, ...cooled];
}

function encodeSseFrame(eventName, payload) {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * Replace the record of a summary request that is too long for one message by
 * notes on each of its parts. Shortening it instead would drop exactly what the
 * summary is there to keep.
 */
async function condenseRecord(reqSpec, runPart) {
  const { summary } = reqSpec;
  const parts = [""];
  let room = SUMMARY_PART_TOKENS;
  for (const entry of renderRecord(summary.record)) {
    const tokens = estimateTokens(entry) + 2;
    const pieces = [];
    if (tokens > SUMMARY_PART_TOKENS) {
      const chars = Math.floor((entry.length * SUMMARY_PART_TOKENS * 0.8) / tokens);
      for (let i = 0; i < entry.length; i += chars) pieces.push(entry.slice(i, i + chars));
    } else {
      pieces.push(entry);
    }
    for (const piece of pieces) {
      const need = estimateTokens(piece) + 2;
      if (need > room && parts.at(-1)) {
        parts.push("");
        room = SUMMARY_PART_TOKENS;
      }
      parts[parts.length - 1] += `${parts.at(-1) ? "\n\n" : ""}${piece}`;
      room -= need;
    }
  }
  const noteTokens = Math.floor(13_000 / parts.length);
  const notes = new Array(parts.length);
  let next = 0;
  const work = async () => {
    for (let i = next++; i < parts.length; i = next++) {
      const text = await runPart(composePartRequest(parts[i], i + 1, parts.length, Math.min(1200, Math.floor(noteTokens * 0.6))));
      notes[i] = {
        role: "user",
        kind: "notes",
        text: `Part ${i + 1}:\n${cutText(text || parts[i], noteTokens, "part of the record")}`,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(SUMMARY_PARTS_AT_ONCE, parts.length) }, work));
  const users = summary.record.filter((s) => s.kind === "user");
  summary.record = [
    ...[...new Set([users[0], users.at(-1)])].filter(Boolean).map((s) => ({ ...s, text: cutText(s.text, 1500, "message") })),
    ...notes,
  ];
  reqSpec.messages = reqSpec.buildMessages();
}

export async function executeWebTextGeneration(rawBody, accounts, {
  reauthenticate,
  signal,
  worker = runWebTextWorker,
  proxy = "",
  maxSlowFailovers = MAX_SLOW_FAILOVERS,
  maxTotalMs = MAX_TOTAL_PROBE_MS,
} = {}) {
  let reqSpec;
  try {
    reqSpec = extractWebTextRequest(rawBody);
  } catch (err) {
    if (err instanceof WebTextHttpError) {
      return errorResponse(err.status, err.message, err.code);
    }
    return errorResponse(400, "Invalid Responses request JSON", "invalid_request");
  }

  const ordered = orderWebTextAccounts(accounts);
  if (!ordered.length) {
    return errorResponse(
      503,
      "GPT号池 没有可用账号，请先批量导入账号。",
      "pool_empty",
    );
  }

  if (reqSpec.summary) {
    await condenseRecord(reqSpec, async (input) => {
      const res = await executeWebTextGeneration(
        { model: reqSpec.model, input, reasoning: { effort: "medium" } },
        accounts,
        { reauthenticate, signal, worker, proxy, maxSlowFailovers, maxTotalMs },
      );
      return res.ok ? (await res.json()).output_text : "";
    });
  }

  const deadline = Date.now() + maxTotalMs;
  let slowFailovers = 0;
  let lastError = null;
  let sawRateLimit = false;
  let unusableReplies = 0;
  let shrinks = 0;
  let messages = reqSpec.messages;
  let lastProblem = "";
  let finishChecked = !reqSpec.toolBridge.active || reqSpec.resultsSince < FINISH_CHECK_RESULTS;
  let pathChecked = !reqSpec.toolBridge.active;
  const rebuild = () => {
    messages = reqSpec.buildMessages({ problem: lastProblem, budget: Math.floor(WEB_CONTEXT_BUDGET * 0.75 ** shrinks) });
  };
  let maxRetryAfter = null;

  const attemptAccount = (account, allowReauth) => new Promise((resolveOutcome) => {
    if (signal?.aborted) {
      resolveOutcome({ kind: "abort" });
      return;
    }

    const attemptAbort = new AbortController();
    const onCallerAbort = () => attemptAbort.abort();
    if (signal) {
      signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const responseId = `resp_${crypto.randomUUID().replace(/-/g, "")}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const bridge = reqSpec.toolBridge.fresh();

    let finished = false;
    let streamStarted = false;
    let streamClosed = false;
    let sseController = null;
    let seq = 0;
    let consumedRaw = "";
    let nextIndex = 0;
    let openMsg = null;
    let output = [];
    let visibleText = "";
    // With tools, text waits until it is clear that the reply is usable.
    let held = "";
    let holding = bridge.active;
    const encoder = new TextEncoder();

    const cleanupSignal = () => {
      if (signal) signal.removeEventListener("abort", onCallerAbort);
    };

    const pushSse = (eventName, payload) => {
      if (!sseController || streamClosed) return;
      try {
        sseController.enqueue(encoder.encode(encodeSseFrame(eventName, payload)));
      } catch {}
    };

    const closeSse = () => {
      if (streamClosed) return;
      streamClosed = true;
      cleanupSignal();
      if (sseController) {
        try { sseController.close(); } catch {}
      }
    };

    const openMessage = () => {
      if (openMsg) return openMsg;
      openMsg = {
        id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
        index: nextIndex++,
        text: "",
      };
      pushSse("response.output_item.added", {
        type: "response.output_item.added",
        sequence_number: seq++,
        output_index: openMsg.index,
        item: {
          id: openMsg.id,
          type: "message",
          status: "in_progress",
          role: "assistant",
          content: [],
        },
      });
      pushSse("response.content_part.added", {
        type: "response.content_part.added",
        sequence_number: seq++,
        item_id: openMsg.id,
        output_index: openMsg.index,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
      return openMsg;
    };

    const closeMessage = () => {
      if (!openMsg) return;
      const m = openMsg;
      openMsg = null;
      const item = {
        id: m.id,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: m.text, annotations: [] }],
      };
      pushSse("response.output_text.done", {
        type: "response.output_text.done",
        sequence_number: seq++,
        item_id: m.id,
        output_index: m.index,
        content_index: 0,
        text: m.text,
      });
      pushSse("response.content_part.done", {
        type: "response.content_part.done",
        sequence_number: seq++,
        item_id: m.id,
        output_index: m.index,
        content_index: 0,
        part: { type: "output_text", text: m.text, annotations: [] },
      });
      pushSse("response.output_item.done", {
        type: "response.output_item.done",
        sequence_number: seq++,
        output_index: m.index,
        item,
      });
      output.push(item);
    };

    const release = () => {
      holding = false;
      const text = held;
      held = "";
      emitText(text);
    };

    /** Why a finished reply without a call has to be asked for again, or "". */
    const unusable = (text) => {
      if (unusableReplies >= MAX_UNUSABLE_RETRIES || Date.now() > deadline + UNUSABLE_RETRY_EXTRA_MS || attemptAbort.signal.aborted) return "";
      const problem = bridge.problem(text, reqSpec.pending) || (text.trim() ? "" : "empty");
      if (problem || finishChecked || reqSpec.pending) return problem;
      finishChecked = true;
      return "unproven";
    };

    /** A call with a part of a path left out is asked for again once, or null. */
    const wrongPath = (calls) => {
      if (pathChecked || !calls?.length || unusableReplies >= MAX_UNUSABLE_RETRIES || Date.now() > deadline + UNUSABLE_RETRY_EXTRA_MS) return null;
      const problem = shortenedPath(calls, reqSpec.sourceText());
      if (problem) pathChecked = true;
      return problem;
    };

    const emitText = (raw) => {
      if (holding) {
        held += raw || "";
        if ((finishChecked || reqSpec.pending) && bridge.answered && held.length > ANSWER_CHECK_CHARS && !bridge.problem(held, reqSpec.pending)) release();
        return;
      }
      // Blank lines before the first word or call are not a message.
      const text = openMsg || visibleText ? raw : raw?.trimStart();
      if (!text) return;
      ensureStreamResponse();
      const m = openMessage();
      m.text += text;
      visibleText += text;
      pushSse("response.output_text.delta", {
        type: "response.output_text.delta",
        sequence_number: seq++,
        item_id: m.id,
        output_index: m.index,
        content_index: 0,
        delta: text,
      });
    };

    const emitCall = (call) => {
      release();
      ensureStreamResponse();
      closeMessage();
      const item = buildToolCallItem(call);
      const index = nextIndex++;
      const added = item.type === "function_call"
        ? { ...item, status: "in_progress", arguments: "" }
        : item.type === "custom_tool_call"
          ? { ...item, status: "in_progress", input: "" }
          : { ...item, status: "in_progress", action: { type: "exec", command: [] } };
      pushSse("response.output_item.added", {
        type: "response.output_item.added",
        sequence_number: seq++,
        output_index: index,
        item: added,
      });
      if (item.type === "function_call") {
        pushSse("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          sequence_number: seq++,
          item_id: item.id,
          output_index: index,
          delta: item.arguments,
        });
      } else if (item.type === "custom_tool_call") {
        pushSse("response.custom_tool_call_input.delta", {
          type: "response.custom_tool_call_input.delta",
          sequence_number: seq++,
          item_id: item.id,
          output_index: index,
          delta: item.input,
        });
      }
      pushSse("response.output_item.done", {
        type: "response.output_item.done",
        sequence_number: seq++,
        output_index: index,
        item,
      });
      output.push(item);
    };

    const handleBridge = (r) => {
      if (finished) return;
      if (r?.text) emitText(r.text);
      const problem = streamStarted ? null : wrongPath(r?.calls);
      if (problem) {
        finished = true;
        cleanupSignal();
        resolveOutcome({ kind: "unusable", problem });
        attemptAbort.abort();
        return;
      }
      for (const c of r?.calls || []) emitCall(c);
    };

    const ensureStreamResponse = () => {
      if (streamStarted || !reqSpec.stream) return;
      streamStarted = true;

      const stream = new ReadableStream({
        start(controller) {
          sseController = controller;
          const inProgressResponse = {
            id: responseId,
            object: "response",
            created_at: createdAt,
            status: "in_progress",
            model: reqSpec.requestedModel,
            output: [],
          };
          pushSse("response.created", {
            type: "response.created",
            sequence_number: seq++,
            response: inProgressResponse,
          });
          pushSse("response.in_progress", {
            type: "response.in_progress",
            sequence_number: seq++,
            response: inProgressResponse,
          });
        },
        cancel() {
          streamClosed = true;
          attemptAbort.abort();
          cleanupSignal();
        },
      });

      resolveOutcome({
        kind: "response",
        response: new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            "x-accel-buffering": "no",
          },
        }),
      });
    };

    const finishStream = (ended = {}) => {
      if (finished) return;
      finished = true;
      release();
      ensureStreamResponse();
      if (ended.dropped) {
        emitText(
          ended.dropped === "unterminated"
            ? `[GPT号池] 模型输出的工具调用没有完整结束（${ended.droppedName || "未知工具"}），请按已给信息重新调用或直接作答。`
            : `[GPT号池] 模型输出的工具调用无法解析（${ended.droppedName || "未知工具"}），请检查参数后重新调用。`,
        );
        emitCall({
          name: INVALID_CALL_TOOL,
          arguments: { tool: ended.droppedName || "", reason: ended.dropped },
        });
      }
      // An empty reply still carries one (empty) message item.
      if (!output.length) openMessage();
      closeMessage();

      const completedResponse = buildResponsesPayload({
        responseId,
        messageId: "",
        createdAt,
        requestedModel: reqSpec.requestedModel,
        text: visibleText,
        visibleText,
        items: output,
        inputTokens: reqSpec.estimatedInputTokens,
      });
      pushSse("response.completed", {
        type: "response.completed",
        sequence_number: seq++,
        response: completedResponse,
      });
      closeSse();
    };

    const hasCall = () => output.some((item) => item.type !== "message");

    const workerPromise = worker(
      {
        access_token: account.accessToken,
        model: reqSpec.model,
        messages,
        // The end check compares values; at lower effort it lets wrong ones pass.
        thinking_effort: lastProblem === "unproven" ? "max" : reqSpec.thinkingEffort,
        proxy,
      },
      {
        signal: attemptAbort.signal,
        onDelta(delta) {
          if (!delta || streamClosed || finished) return;
          consumedRaw += delta;
          if (!reqSpec.stream) return;
          handleBridge(bridge.push(delta));
          if (!finished && bridge.stopped && hasCall()) {
            // The turn ended at its calls; whatever the model still writes can
            // only guess at their results.
            finishStream(bridge.end());
            attemptAbort.abort();
          }
        },
      },
    );

    workerPromise.then(
      (res) => {
        if (finished) return;
        if (attemptAbort.signal.aborted && !streamStarted) {
          cleanupSignal();
          resolveOutcome({ kind: "abort" });
          return;
        }

        if (res?.ok) {
          const finalText = typeof res.text === "string" ? res.text : consumedRaw;
          if (!reqSpec.stream) {
            cleanupSignal();
            const pushed = bridge.push(finalText);
            const ended = bridge.end();
            const calls = [...pushed.calls, ...ended.calls];
            const problem = calls.length ? wrongPath(calls) : unusable(`${pushed.text}${ended.text}`);
            if (problem) {
              resolveOutcome({ kind: "unusable", problem });
              return;
            }
            const composed = composeWebOutput(bridge, {
              text: `${pushed.text}${ended.text}`,
              calls,
              dropped: ended.dropped,
              droppedName: ended.droppedName,
            });
            const jsonBody = buildResponsesPayload({
              responseId,
              messageId: composed.messageId,
              createdAt,
              requestedModel: reqSpec.requestedModel,
              text: composed.visibleText,
              visibleText: composed.visibleText,
              items: composed.items,
              inputTokens: reqSpec.estimatedInputTokens,
            });
            resolveOutcome({
              kind: "response",
              response: new Response(JSON.stringify(jsonBody), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            });
            return;
          }

          if (finalText.length > consumedRaw.length && finalText.startsWith(consumedRaw)) {
            handleBridge(bridge.push(finalText.slice(consumedRaw.length)));
          }
          const ended = bridge.end();
          handleBridge(ended);
          if (finished) return;
          const problem = output.length || openMsg ? "" : unusable(held);
          if (problem) {
            cleanupSignal();
            resolveOutcome({ kind: "unusable", problem });
            return;
          }
          finishStream(ended);
          return;
        }

        const errStatus = Number(res?.http_status || 502);
        const errMsg = sanitizeStatsMessage(res?.error) || "Upstream text generation failed";
        const errCode = String(res?.error_code || "upstream_error");

        if (streamStarted && hasCall()) {
          // The calls are complete; the client can go on with them.
          finishStream(bridge.end());
          return;
        }
        if (streamStarted) {
          pushSse("error", {
            type: "error",
            error: {
              message: errMsg,
              code: errCode,
              type: "api_error",
            },
          });
          closeSse();
          return;
        }

        cleanupSignal();
        resolveOutcome({
          kind: "retryable_or_fatal",
          allowReauth,
          result: {
            http_status: errStatus,
            error: errMsg,
            error_code: errCode,
            token_invalid: Boolean(res?.token_invalid || errStatus === 401),
            retry_after: res?.retry_after ?? null,
          },
        });
      },
      (err) => {
        if (finished) return;
        cleanupSignal();
        if (err?.name === "AbortError") {
          if (streamStarted) {
            closeSse();
            return;
          }
          resolveOutcome({ kind: "abort" });
          return;
        }
        const errMsg = sanitizeStatsMessage(err?.message) || "Web text worker error";
        if (streamStarted && hasCall()) {
          // The calls are complete; the client can go on with them.
          finishStream(bridge.end());
          return;
        }
        if (streamStarted) {
          pushSse("error", {
            type: "error",
            error: {
              message: errMsg,
              code: "worker_error",
              type: "api_error",
            },
          });
          closeSse();
          return;
        }
        resolveOutcome({
          kind: "retryable_or_fatal",
          allowReauth,
          result: {
            http_status: Number(err?.status || 502),
            error: errMsg,
            error_code: String(err?.code || "worker_error"),
            token_invalid: Number(err?.status) === 401,
            retry_after: err?.retryAfter ?? null,
          },
        });
      },
    );
  });

  for (const original of ordered) {
    if (signal?.aborted) {
      throw abortError();
    }
    if (Date.now() > deadline) {
      break;
    }

    let account = original;
    const staleOrMissing = !account.accessToken
      || accessTokenState(account.accessToken).state !== "unexpired_unverified";

    if (staleOrMissing) {
      if (slowFailovers >= maxSlowFailovers || typeof reauthenticate !== "function") {
        continue;
      }
      slowFailovers += 1;
      try {
        account = await reauthenticate(original);
      } catch (err) {
        lastError = {
          http_status: 401,
          error_code: "reauth_failed",
          error: sanitizeStatsMessage(err?.message) || "账号重新登录失败",
        };
        continue;
      }
    }

    let attemptedReauthForAccount = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!account?.accessToken) break;
      let outcome = await attemptAccount(account, attempt === 0 && !attemptedReauthForAccount);
      for (;;) {
        if (outcome.kind === "unusable") {
          unusableReplies += 1;
          lastProblem = outcome.problem === "empty" ? "" : outcome.problem;
        } else if (outcome.kind === "retryable_or_fatal" && shrinks < MAX_SHRINK_RETRIES
          && (outcome.result.http_status === 413 || TOO_LONG.test(outcome.result.error))) {
          shrinks += 1;
        } else {
          break;
        }
        rebuild();
        outcome = await attemptAccount(account, attempt === 0 && !attemptedReauthForAccount);
      }

      if (outcome.kind === "abort") {
        throw abortError();
      }
      if (outcome.kind === "response") {
        return outcome.response;
      }

      const res = outcome.result;
      lastError = res;
      const status = Number(res.http_status || 502);

      // In the words that clients react to by compacting their conversation.
      if (status === 413 || TOO_LONG.test(res.error)) {
        return errorResponse(400, "prompt is too long: the conversation exceeds the context window of this model", "context_length_exceeded");
      }

      if (
        (status === 401 || res.token_invalid)
        && outcome.allowReauth
        && typeof reauthenticate === "function"
        && slowFailovers < maxSlowFailovers
      ) {
        slowFailovers += 1;
        attemptedReauthForAccount = true;
        try {
          account = await reauthenticate(account);
          continue;
        } catch (err) {
          lastError = {
            http_status: 401,
            error_code: "reauth_failed",
            error: sanitizeStatsMessage(err?.message) || res.error,
          };
          break;
        }
      }

      if (status === 429) {
        sawRateLimit = true;
        const retrySec = Number(res.retry_after);
        if (Number.isFinite(retrySec) && retrySec > 0) {
          maxRetryAfter = Math.max(maxRetryAfter || 0, Math.ceil(retrySec));
        }
        setSlotCooldown(account.email, retrySec);
      }

      if (!shouldFailoverResult(res)) {
        return errorResponse(status, res.error, res.error_code, res.retry_after);
      }
      break;
    }
  }

  if (sawRateLimit) {
    return errorResponse(
      429,
      lastError?.error || "所有 GPT号池 账号当前触发上游限流，请稍后再试或导入更多账号。",
      "rate_limit_exceeded",
      maxRetryAfter,
    );
  }
  const finalStatus = Number(lastError?.http_status || 503);
  return errorResponse(
    [400, 401, 403, 429, 500, 502, 503, 504].includes(finalStatus) ? finalStatus : 503,
    lastError?.error || "所有 GPT号池 账号均不可用；请检查后台 HTTP 登录、目标模型授权及账号权限。",
    lastError?.error_code || "pool_exhausted",
    lastError?.retry_after ?? null,
  );
}
