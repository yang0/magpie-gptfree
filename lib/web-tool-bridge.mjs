// OpenAI tools ⇄ ChatGPT Web text convention.
//
// The Web conversation endpoint (/backend-api/f/conversation) has no native
// function-calling channel: tools sent by the client never reach the model.
// But the model follows a caller-defined text convention reliably when the
// instruction is explicit and inline (verified live on pooled Free accounts:
// a tool preamble in the user message made gpt-6-luna answer with ONLY
// `<tool_call>{"name":"Bash","arguments":{…}}</tool_call>`, and it continued
// correctly once the result arrived as a `[tool_result …]` message).
//
// The Web model also has built-in tools of its own (a cloud container behind
// `functions.exec`, browsing). Asked to act as the agent itself, it tries the
// task there, finds nothing, and claims that it has no access to the tools.
// Asked to WRITE the next entry of a session transcript, it stays with text:
// in replays of real client requests that changed about half usable replies to
// about nine in ten. So with tools the whole conversation becomes one message:
// how the session works, the actions, the client's instructions, the
// transcript, and what to write next (buildToolPreamble, composeTranscript,
// buildToolReminder). Every reply is an action or a <final_answer>; anything
// else, and answers that only claim missing access, can be told apart and asked
// for again (replyProblem).
//
// So we render the tool catalog into the text, parse `<tool_call>` blocks out
// of the streamed answer, and surface them as Responses `function_call` items
// (or Chat Completions `tool_calls`). Results come back as
// `function_call_output` input items, rendered into the next turn's text.
//
// Two Web renderer quirks are handled here:
// - The first model turn wraps tag-like text in `<escape>…</escape>`.
// - The model may decorate its answer with `<badge>` / `<icon>` widgets.

import crypto from "node:crypto";

import { cutText, estimateTokens } from "./web-context-budget.mjs";

export const INVALID_CALL_TOOL = "gptfree_invalid_tool_call";

const OPEN_TAG = "<tool_call>";
const CLOSE_TAG = "</tool_call>";

// ---------------------------------------------------------------------------
// Tool catalog normalization (Responses, Chat Completions, Anthropic shapes)

const rid = (prefix) => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;

const CUSTOM_SCHEMA = {
  type: "object",
  properties: { input: { type: "string", description: "The complete raw text for this tool, verbatim." } },
  required: ["input"],
  additionalProperties: false,
};

const LOCAL_SHELL_SCHEMA = {
  type: "object",
  properties: {
    command: { type: "array", items: { type: "string" }, description: "The command and its arguments as an argv array." },
    workdir: { type: "string", description: "Working directory for the command." },
  },
  required: ["command"],
};

const OBJECT_SCHEMA = { type: "object", properties: {} };

// The gateway expands a `namespace` tool entry into one flat function per
// subtool, named `namespace__name` (first 55 characters plus "_" plus the
// first 8 hex of sha256(namespace NUL name) when longer than 64). The bridge
// does the same so the text catalog shows the name the client expects back.
function flatName(namespace, name) {
  const flat = `${namespace}__${name}`;
  if (flat.length <= 64) return flat;
  const sum = crypto.createHash("sha256").update(`${namespace}\u0000${name}`).digest("hex");
  return `${flat.slice(0, 55)}_${sum.slice(0, 8)}`;
}

const unsealed = (schema) => {
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, x] of Object.entries(v)) if (!(k === "encrypted" && typeof x === "boolean")) out[k] = strip(x);
      return out;
    }
    return v;
  };
  return schema && typeof schema === "object" ? strip(schema) : schema;
};

const customDescription = (t) => {
  let d = String(t?.description ?? "").trim();
  if (d) d += "\n\n";
  d += "Put the tool's whole free-form input, as it is to be run, in the `input` string; it is passed on as written, so it is not itself JSON.";
  if (t?.format?.type === "grammar" && String(t.format.definition ?? "").trim()) {
    d += `\n\nThe input follows this ${t.format.syntax || "the"} grammar:\n${String(t.format.definition).trim()}`;
  }
  return d;
};

const paramsOf = (p) => (p && typeof p === "object" ? p : OBJECT_SCHEMA);

function pushSpec(out, seen, spec) {
  if (seen.has(spec.name)) return;
  seen.add(spec.name);
  out.push(spec);
}

/**
 * Client tool declarations → flat spec list.
 * Each spec: { name, clientName, namespace?, kind, description, parameters }.
 * Built-in provider tools (web_search, code_interpreter, …) are skipped: the
 * Web model cannot run them and a text convention cannot either.
 */
export function normalizeToolSpecs(tools) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(tools)) return out;
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    const type = String(t.type || "").toLowerCase();
    if (type === "namespace" && typeof t.name === "string" && Array.isArray(t.tools)) {
      for (const nt of t.tools) {
        if (!nt || typeof nt !== "object" || typeof nt.name !== "string" || !nt.name) continue;
        const ntType = String(nt.type || "function").toLowerCase();
        const flat = flatName(t.name, nt.name);
        if (ntType === "custom") {
          pushSpec(out, seen, { name: flat, clientName: nt.name, namespace: t.name, kind: "custom", description: customDescription(nt), parameters: CUSTOM_SCHEMA });
        } else if (ntType === "function" || !nt.type) {
          pushSpec(out, seen, { name: flat, clientName: nt.name, namespace: t.name, kind: "function", description: String(nt.description ?? ""), parameters: paramsOf(unsealed(nt.parameters)) });
        }
      }
      continue;
    }
    if (type === "local_shell") {
      pushSpec(out, seen, { name: "local_shell", clientName: "local_shell", kind: "local_shell", description: "Run a shell command on the local machine and return its output.", parameters: LOCAL_SHELL_SCHEMA });
      continue;
    }
    if (type === "custom" && typeof t.name === "string" && t.name) {
      pushSpec(out, seen, { name: t.name, clientName: t.name, kind: "custom", description: customDescription(t), parameters: CUSTOM_SCHEMA });
      continue;
    }
    if (type && type !== "function") continue; // web_search, file_search, computer_use_preview, …
    // Responses flat form: { type:"function", name, description, parameters }
    if (typeof t.name === "string" && t.name) {
      pushSpec(out, seen, { name: t.name, clientName: t.name, kind: "function", description: String(t.description ?? ""), parameters: paramsOf(t.parameters) });
      continue;
    }
    // Chat Completions / Anthropic form: { type:"function", function:{ name, description, parameters|input_schema } }
    const fn = t.function;
    if (fn && typeof fn === "object" && typeof fn.name === "string" && fn.name) {
      pushSpec(out, seen, {
        name: fn.name,
        clientName: fn.name,
        kind: "function",
        description: String(fn.description ?? ""),
        parameters: paramsOf(fn.parameters ?? fn.input_schema),
      });
    }
  }
  return out;
}

/**
 * tool_choice in any client spelling → { mode: 'auto'|'required'|'forced'|'none', name?, allowed? }.
 * allowed (Set of names) restricts the catalog to those tools.
 */
export function normalizeToolChoice(choice) {
  if (choice === undefined || choice === null || choice === "auto") return { mode: "auto" };
  if (choice === "none") return { mode: "none" };
  if (choice === "required") return { mode: "required" };
  if (typeof choice === "string") return { mode: "auto" };
  if (typeof choice !== "object") return { mode: "auto" };
  const type = String(choice.type || "").toLowerCase();
  if (type === "none") return { mode: "none" };
  if (type === "any") return { mode: "required" };
  if (type === "tool" && typeof choice.name === "string" && choice.name) return { mode: "forced", name: choice.name };
  if (type === "function") {
    const name = choice.name ?? choice.function?.name;
    if (typeof name === "string" && name) return { mode: "forced", name };
  }
  if (type === "allowed_tools" && Array.isArray(choice.tools)) {
    const allowed = new Set();
    for (const t of choice.tools) {
      if (!t || typeof t !== "object") continue;
      if (t.type === "function" && typeof t.function?.name === "string") allowed.add(t.function.name);
      else if (typeof t.name === "string") allowed.add(t.name);
      else if (t.type === "custom" && typeof t.name === "string") allowed.add(t.name);
    }
    const mode = choice.mode === "required" ? "required" : "auto";
    return allowed.size ? { mode, allowed } : { mode };
  }
  return { mode: "auto" };
}

// ---------------------------------------------------------------------------
// Schema slimming + preamble

const SCHEMA_ANNOTATIONS = new Set([
  "description", "title", "examples", "example", "default", "$comment",
  "deprecated", "readOnly", "writeOnly", "markdownDescription",
]);
const SCHEMA_NESTED = new Set(["properties", "patternProperties", "$defs", "definitions"]);
const SCHEMA_SINGLE = new Set(["items", "additionalProperties", "contains", "propertyNames", "if", "then", "else", "not"]);
const SCHEMA_ARRAY = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

/** Strip annotation keywords recursively; keeps types/required/enum/structure. */
export function slimSchema(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || depth > 8) return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (SCHEMA_ANNOTATIONS.has(k)) continue;
    if (SCHEMA_NESTED.has(k) && v && typeof v === "object") {
      out[k] = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, slimSchema(pv, depth + 1)]));
    } else if (SCHEMA_SINGLE.has(k) && v && typeof v === "object") {
      out[k] = slimSchema(v, depth + 1);
    } else if (SCHEMA_ARRAY.has(k) && Array.isArray(v)) {
      out[k] = v.map((x) => slimSchema(x, depth + 1));
    } else {
      out[k] = v;
    }
  }
  return out;
}

const SCHEMA_CAP = 3072;

function boundedParameters(spec) {
  const slim = slimSchema(spec.parameters);
  const json = JSON.stringify(slim);
  if (json.length <= SCHEMA_CAP) return slim;
  const required = Array.isArray(spec.parameters?.required) ? spec.parameters.required : [];
  return { type: "object", properties: {}, ...(required.length ? { required } : {}) };
}

function formatType(schema, depth = 0) {
  if (!schema || typeof schema !== "object") return "any";
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const vals = schema.enum.slice(0, 6).map((v) => JSON.stringify(v));
    if (schema.enum.length > 6) vals.push("…");
    return vals.join("|");
  }
  const union = schema.anyOf || schema.oneOf;
  if (Array.isArray(union) && union.length && depth < 2) {
    return union.slice(0, 4).map((x) => formatType(x, depth + 1)).join("|");
  }
  const t = Array.isArray(schema.type) ? schema.type.join("|") : schema.type;
  if (t === "array" || schema.items) {
    return `${depth < 2 && schema.items ? formatType(schema.items, depth + 1) : "any"}[]`;
  }
  if ((t === "object" || schema.properties) && schema.properties && typeof schema.properties === "object" && depth < 2) {
    const req = new Set(Array.isArray(schema.required) ? schema.required : []);
    const entries = Object.entries(schema.properties);
    const parts = entries.slice(0, 10).map(([k, v]) => `${k}${req.has(k) ? "!" : "?"}:${formatType(v, depth + 1)}`);
    if (entries.length > 10) parts.push("…");
    return `{${parts.join(",")}}`;
  }
  return t || "any";
}

export function compactToolLine(spec, maxDescription = 160) {
  const props = spec.parameters?.properties && typeof spec.parameters.properties === "object" ? spec.parameters.properties : {};
  const req = new Set(Array.isArray(spec.parameters?.required) ? spec.parameters.required : []);
  const params = Object.entries(props).map(([k, v]) => `${k}${req.has(k) ? "!" : "?"}: ${formatType(v, 0)}`).join(", ");
  const desc = String(spec.description || "").replace(/\s+/g, " ").trim().slice(0, maxDescription) || "(no description)";
  return `- ${spec.name}(${params}): ${desc}`;
}

const PREAMBLE_CAP = 6500; // estimated tokens

const TOOL_CALL_FORMAT = '<tool_call>{"name":"<tool_name>","arguments":{<json arguments>}}</tool_call>';

/**
 * The head of the message: how the session works and what AGENT can do. It is
 * repeated on every request because the Web endpoint keeps no conversation
 * state between calls. The catalog degrades step by step until it fits
 * `maxTokens`.
 */
export function buildToolPreamble(specs, choice, { parallel = true, maxTokens = PREAMBLE_CAP } = {}) {
  if (!Array.isArray(specs) || !specs.length) return "";
  const finish = finishTool(specs);

  const assemble = (specText, note = "") => [
    "Write the next AGENT entry of the session transcript below. This is a writing task: everything you need is in this message, so answer directly with text and do not use any function, container or browsing of your own.",
    "",
    `How the session works: AGENT is a program on the user's machine. Each AGENT entry is executed there by a harness, and the harness adds the real output as a MACHINE entry. ${finish ? "Every AGENT entry is an action." : "An AGENT entry has one of two forms."}`,
    "",
    ...(finish ? [
      "The form of an action:",
      TOOL_CALL_FORMAT,
      `The session ends with the action "${finish}" and in no other way: it carries the whole result. It is used only after MACHINE entries prove that every part of the request is done, and it stands alone in its entry.`,
    ] : [
      "Form 1, an action (used as long as any part of the user's request is still open):",
      TOOL_CALL_FORMAT,
      "Form 2, the end of the session (used only after MACHINE entries prove that every part of the request is done, or if the user's message needs no action):",
      "<final_answer>text for the user</final_answer>",
    ]),
    "",
    "Rules for the entry:",
    "- One short sentence may stand before an action. Nothing follows the action: the harness writes the MACHINE entry, never you.",
    '- "arguments" is a JSON object matching the parameters (! = required); escape quotes, backslashes and newlines inside JSON strings. No markdown code fence.',
    parallel
      ? "- Several action blocks only if they do not depend on each other."
      : "- Exactly one action block per entry.",
    "- After an error result, the next action corrects it or tries another way.",
    "- Copy names, ids and other values whole, exactly as they stand in the request or a MACHINE entry: never only a part of one.",
    "- Do not repeat an action whose result is already in the transcript, unless something has changed since. Shortened results can be read again with a narrower range.",
    "- AGENT always has access to the machine. An entry that says otherwise, or that only reports progress, is wrong.",
    "",
    `## Actions AGENT can take${note}`,
    specText,
  ].join("\n");

  const flat = (t) => String(t.description || "(no description)").replace(/\s+/g, " ").trim();
  const clip = (d, n) => (d.length > n ? `${d.slice(0, n)}…` : d);
  const full = (n) => specs.map((t) => `- ${t.name}: ${clip(flat(t), n)}\n  parameters: ${JSON.stringify(boundedParameters(t))}`).join("\n");
  const tiers = [
    () => assemble(full(Infinity)),
    () => assemble(full(700)),
    () => assemble(specs.map((t) => compactToolLine(t, 700)).join("\n")),
    () => assemble(specs.map((t) => compactToolLine(t, 300)).join("\n")),
    () => assemble(specs.map((t) => compactToolLine(t)).join("\n")),
    () => assemble(specs.map((t) => compactToolLine(t, 60)).join("\n")),
    () => assemble(specs.map((t) => `- ${t.name}: ${clip(flat(t), 60)}`).join("\n"), " (parameters omitted: use the name and reasonable arguments)"),
    () => assemble(specs.map((t) => `- ${t.name}`).join("\n"), " (names only: infer the arguments from each name)"),
  ];
  let out = "";
  for (const tier of tiers) {
    out = tier();
    if (estimateTokens(out) <= maxTokens) break;
  }
  return out;
}

/** The tool that a client declares to be the only way to end its turn (subagents), or "". */
export function finishTool(specs) {
  return specs.find((s) => /\bonly way to (?:finish|complete|end)\b/i.test(String(s.description || "")))?.name ?? "";
}

function forcedLine(specs, choice) {
  const mode = choice?.mode || "auto";
  if (mode === "forced" && choice.name) {
    return specs.some((s) => s.name === choice.name)
      ? `This entry must be an action with the name "${choice.name}".`
      : "This entry must be an action.";
  }
  return mode === "required" ? "This entry must be an action." : "";
}

/**
 * The end of the message: what to write now. After several exchanges the task
 * is far behind, and what stands last is what the model follows. `task` is the
 * user's latest request when many results have come since. `problem` is why an
 * earlier reply to the same request could not be used.
 */
export function buildToolReminder({ specs = [], choice, task = "", problem = "", notes = false, pending = 0 } = {}) {
  const finish = finishTool(specs);
  return [
    "## Your task",
    task ? `The request AGENT is working on:\n"""\n${task}\n"""` : "",
    "Write the next AGENT entry now, continuing exactly where the transcript stops and keeping to the user's request and all of its rules. Values copied from the request or a MACHINE entry are written whole, never only a part of one. Output only the entry, without the \"### AGENT\" heading.",
    notes ? "NOTES is AGENT's own record of the earlier part of this session, whose entries are gone. What it lists as done is done; AGENT goes on with what is open and does not start again." : "",
    pending ? `${pending === 1 ? "One background task is" : `${pending} background tasks are`} still running. Each report arrives by itself as a MACHINE entry after this entry ends the session, so AGENT does not ask for it, wait for it with an action or do that work itself. If nothing else can be done until then, the entry is <final_answer> with one line on what is awaited.` : "",
    forcedLine(specs, choice),
    problem === "unproven" ? FINISH_CHECK : "",
    problem?.written ? `An earlier draft of this entry had the path ${problem.written}, which is nowhere in the request or a MACHINE entry. They have ${problem.known}. Write the whole path; only if the other one is really meant, write it as before.` : "",
    problem && !problem.written && problem !== "unproven" ? `An earlier draft of this entry was rejected: ${finish && problem !== "no_access" ? `it had no action. If the work is done, the entry is the action "${finish}" with the whole result.` : finish ? "it claimed that something is unavailable. The actions listed above are available; the harness runs them." : PROBLEM_TEXT[problem] || problem}` : "",
  ].filter(Boolean).join("\n");
}

// Longer or sterner wording makes the model report open work instead of doing it.
const FINISH_CHECK = "Ending the session here is right only if a MACHINE entry proves every step and standing rule of the request, those due after the last step included, and every value AGENT wrote is exact: compare each written value with the place in the request or MACHINE entry it comes from, whole and character for character. Values whose source is cut out of the transcript were right. If one is open, this entry is the action for it, not a report about it. An answer also has every line and wording that the request demands of it, such as a fixed last line.";

const PROBLEM_TEXT = {
  no_access: "it claimed that something is unavailable or left the work unfinished. The actions listed above are available; the harness runs them. A <final_answer> that reports open work is never accepted: write the next action that gets it done. AGENT has as many entries as it needs.",
  no_form: "it had neither an action nor <final_answer>. If any part of the request is open, write the next action; if everything is done, put the answer for the user in <final_answer>.",
  no_action: "it had no action.",
};

/**
 * Ordered { kind, text } parts → the single message for the Web model.
 * Kinds as in fitSegments (web-context-budget.mjs).
 */
export function composeTranscript(parts, { finish = "" } = {}) {
  const text = (kind) => parts.filter((p) => p.kind === kind).map((p) => p.text.trim()).join("\n\n");
  let lead = 0;
  while (parts[lead] && (parts[lead].kind === "system" || parts[lead].kind === "preamble")) lead++;
  const instructions = parts.slice(0, lead).filter((p) => p.kind === "system").map((p) => p.text.trim()).join("\n\n");
  const entries = [];
  const rest = [];
  for (const p of parts.slice(lead)) {
    if (p.kind === "preamble" || p.kind === "reminder") continue;
    const last = rest[rest.length - 1];
    // One reply may be stored as several messages.
    if (p.kind === "assistant" && last?.kind === "assistant") rest[rest.length - 1] = { ...last, text: `${last.text.trim()}\n\n${p.text.trim()}` };
    else rest.push(p);
  }
  rest.forEach((p, i) => {
    const who = { call: "AGENT", assistant: "AGENT", result: "MACHINE", report: "MACHINE", notes: "NOTES", system: "INSTRUCTIONS", note: "HARNESS" }[p.kind] || "USER";
    const next = rest[i + 1]?.kind;
    // Text before a call belongs to that call's entry; any other reply ended its turn.
    const body = p.kind === "assistant" && next !== "call" && !finish
      ? `<final_answer>${p.text.trim()}</final_answer>`
      : p.text.trim();
    const last = entries[entries.length - 1];
    if (last?.who === who) last.body += `\n\n${body}`;
    else entries.push({ who, body });
  });
  return [
    text("preamble"),
    instructions && `## Instructions AGENT follows\n${instructions}`,
    `## Transcript\n${entries.map((e) => `### ${e.who}\n${e.body}`).join("\n\n")}`,
    text("reminder"),
  ].filter(Boolean).join("\n\n");
}

// Replies that give up although the tools work: AGENT itself claims to have no
// access or tools, or says that its work is unfinished. The subject matters, as
// real answers also mention missing files, access and tools.
const APOS = "['’]";
const NO_ACCESS = new RegExp([
  String.raw`\b(?:I|we|AGENT)\b(?: \w+){0,3} (?:can(?:no|${APOS})t|cannot|can not|could not|couldn${APOS}t|am unable|was unable|am not able|wasn${APOS}t able|don${APOS}t have|do not have|have no|lack)\b(?: \w+){0,3} (?:access|continue|proceed|execute|start|perform|claim|remaining|tools?|actions?|interface|workspace|filesystem|safely)\b`,
  String.raw`(?:^|[.\n:;] *|\b(?:and|so|but|therefore) )(?:unable|not able|cannot|can${APOS}t|could not) (?:to )?(?:safely )?(?:access|continue|proceed|execute|start|perform|complete)\b`,
  String.raw`\bno (?:\S+ ){0,4}(?:tools?|actions?|interface|calls?)\b[^.\n]{0,60}\b(?:available|provided|exposed|supplied|present)\b`,
  String.raw`\b(?:tools?|tool-call interface|interface|actions?|workspace|execution environment)\b[^.\n]{0,40}\b(?:(?:not|isn${APOS}t|aren${APOS}t|wasn${APOS}t|weren${APOS}t)(?: \w+)? (?:available|accessible|exposed|provided|present)|unavailable|inaccessible)\b[^.\n]{0,40}(?:\b(?:here|session|environment|transcript|conversation|me)\b|[.\n]|$)`,
  String.raw`\bno (?:tool|machine|repository|workspace|local|file)\b[^.\n]{0,40}\b(?:results?|output|contents?)\b[^.\n]{0,40}\b(?:provided|included|available|present)\b`,
  String.raw`\b(?:unable|not able|cannot|can${APOS}t|could not|couldn${APOS}t) (?:to )?(?:read|open|view|inspect|list|reach|see|verify)\b[^.\n]{0,80}\b(?:because|since|as)\b[^.\n]{0,40}\b(?:session|environment|interface|conversation|chat)\b[^.\n]{0,20}\b(?:not|n${APOS}t|lacks|no|without)\b`,
  String.raw`\b(?:session|execution environment|current environment|this environment|conversation|chat|interface)\b (?:does not|doesn${APOS}t|cannot|can${APOS}t|lacks|has no)(?: \w+){0,2}(?: (?:access|provide|have|expose|offer|include))?(?: \w+){0,4} (?:files?|filesystem|workspace|machine|repository|tools?)\b`,
  String.raw`\b(?:not|none|isn${APOS}t|aren${APOS}t)\b[^.\n]{0,40}\b(?:included|present|supplied|provided|shown)\b[^.\n]{0,30}\b(?:transcript|conversation)\b`,
  "(?:我|当前|目前|这里|环境)[^。\\n]{0,12}(?:无法|不能)(?:直接)?(?:访问|继续|执行|调用|使用|读取)|没有(?:可用|提供)的?(?:工具|接口|操作)|工具(?:接口)?(?:不可用|无法使用)",
].join("|"), "i");

// Replies that end the turn although they say that work is open.
const UNFINISHED = new RegExp([
  String.raw`\b(?:task|work|request|steps?|job)\b[^.\n]{0,40}\b(?:remains?|is|are|still) (?:incomplete|unfinished|not (?:yet )?(?:complete|completed|finished|done|been completed))\b`,
  String.raw`\b(?:task|work|request|job)\b[^.\n]{0,40}\b(?:is|remains?) (?:\w+ )?(?:incomplete|unfinished|not (?:\w+ )?(?:complete|finished|done))\b`,
  String.raw`\b(?:has|have|had) not yet been (?:created|written|documented|completed|verified|implemented|fixed|updated|added|run|executed|done|applied|recorded)\b`,
  String.raw`\bstill (?:needs?|has|have) to be (?:\w+)\b[^.\n]{0,80}\b(?:before|complete|done|finish\w*)\b`,
  String.raw`\b(?:steps?|completion|remaining)\b[^.\n]{0,60}\b(?:not|none)\b[^.\n]{0,20}\b(?:completed|verified)\b`,
  String.raw`\bnone of the\b[^.\n]{0,30}\bsteps\b|\bno (?:steps|task files|files) (?:were|have been) (?:modified|completed)\b|\bcan continue (?:only|once)\b`,
  "任务(?:尚未|还没有?|未能)(?:完成|执行|开始)",
].join("|"), "i");

// "I could not read the file, so I rebuilt it": an obstacle that was dealt with.
const DEALT_WITH = /[^.\n]*\b(?:could not|couldn['’]t|was unable|wasn['’]t able)\b[^.\n]*\b(?:so|but|instead)\b,? (?:I|we)(?: then| instead)? (?!can|could|did|do|will|would|must|need|want|wait|stop|halt|report)\w+(?:ed|t|lt|de|ote|an)\b[^.\n]*/gi;

/** Why a reply without a call cannot be the end of the turn; "" if it can. */
const PATHS = /(?<![\w./:~$}-])(?:\/[\w.@+-]+){3,}/g;

/**
 * The model sometimes leaves a middle part out of a long path: /a/b/c/d/e/x is
 * written /a/b/e/x. Returns { written, known } for the first path in `calls`
 * that is nowhere in `text` but is one of its paths with such a gap, or null.
 */
export function shortenedPath(calls, text) {
  let known = null;
  for (const path of new Set(JSON.stringify(calls.map((c) => c.arguments ?? {})).match(PATHS) || [])) {
    const parts = path.split("/").slice(1);
    if (text.includes(path) || text.includes(`/${parts.slice(0, -1).join("/")}/`)) continue;
    known ??= [...new Set(text.match(PATHS) || [])].map((p) => p.split("/").slice(1));
    for (const whole of known) {
      let same = 0;
      while (same < parts.length && parts[same] === whole[same]) same++;
      if (same < 2) continue;
      // The whole path, or its folder with a new file name.
      for (const end of [parts.length, parts.length - 1]) {
        const rest = parts.slice(same, end);
        if (rest.length < 2) continue;
        for (let at = same + 1; at + rest.length <= whole.length; at++) {
          if (rest.every((part, i) => part === whole[at + i])) {
            return { written: path, known: `/${[...whole.slice(0, at), ...parts.slice(same)].join("/")}` };
          }
        }
      }
    }
  }
  return null;
}

export function replyProblem({ text = "", answered = false, choice, finish = "", pending = 0 } = {}) {
  if (choice?.mode === "forced" || choice?.mode === "required") return "no_action";
  if (!text.trim()) return "no_form";
  const said = text.replace(DEALT_WITH, "");
  // While background agents run, a turn rightly ends with open work.
  if (NO_ACCESS.test(said) || (!pending && UNFINISHED.test(said))) return "no_access";
  if (finish) return "no_action";
  return answered ? "" : "no_form";
}

/**
 * Removes <final_answer> tags from streamed text and notes that they were there.
 * The model sometimes writes its last line after the closing tag. That line is
 * part of the answer; a further transcript entry there is invented and is not.
 */
export function createAnswerFilter() {
  const TAGS = ["<final_answer>", "</final_answer>"];
  let buf = "";
  let answered = false;
  let closed = false;
  const drain = (final) => {
    let out = "";
    for (;;) {
      if (closed) {
        if (!final) return out;
        const rest = buf.replace(/<\/?(?:final_answer|escape)>/g, "").split(/^### (?:USER|AGENT|MACHINE|INSTRUCTIONS|HARNESS)\b/m)[0].trim();
        buf = "";
        return rest ? `${out}\n${rest}` : out;
      }
      const tag = TAGS[answered ? 1 : 0];
      const at = buf.indexOf(tag);
      if (at < 0) {
        const hold = final ? 0 : heldPrefixLen(buf, tag);
        out += buf.slice(0, buf.length - hold);
        buf = buf.slice(buf.length - hold);
        return out;
      }
      out += buf.slice(0, at);
      buf = buf.slice(at + tag.length);
      if (answered) closed = true;
      else answered = true;
    }
  };
  return {
    get answered() { return answered; },
    push(delta) { buf += delta || ""; return drain(false); },
    end() { return drain(true); },
  };
}

// ---------------------------------------------------------------------------
// Streaming escape stripper (Web renderer wraps tag-like text in <escape>)

const ESCAPE_OPEN = "<escape>";
const ESCAPE_CLOSE = "</escape>";

function heldPrefixLen(buf, tag) {
  const max = Math.min(buf.length, tag.length - 1);
  for (let k = max; k >= 1; k--) {
    if (buf.endsWith(tag.slice(0, k))) return k;
  }
  return 0;
}

/**
 * Removes Web `<escape>…</escape>` wrappers from a text stream, including
 * tags split across deltas. Unclosed wrappers at end() are dropped; a bare
 * "<escape" at end() is ordinary text.
 */
export function createEscapeStripper() {
  let buf = "";
  let inside = false;
  const drain = (final) => {
    let out = "";
    for (;;) {
      if (!inside) {
        const i = buf.indexOf(ESCAPE_OPEN);
        if (i >= 0) {
          out += buf.slice(0, i);
          buf = buf.slice(i + ESCAPE_OPEN.length);
          inside = true;
          continue;
        }
        const hold = final ? 0 : heldPrefixLen(buf, ESCAPE_OPEN);
        out += buf.slice(0, buf.length - hold);
        buf = buf.slice(buf.length - hold);
        break;
      }
      // Inside a wrapper: keep the content, drop only the wrapper tags.
      const j = buf.indexOf(ESCAPE_CLOSE);
      if (j >= 0) {
        out += buf.slice(0, j);
        buf = buf.slice(j + ESCAPE_CLOSE.length);
        inside = false;
        continue;
      }
      const hold = final ? 0 : heldPrefixLen(buf, ESCAPE_CLOSE);
      out += buf.slice(0, buf.length - hold);
      buf = buf.slice(buf.length - hold);
      break;
    }
    return out;
  };
  return {
    push(delta) {
      buf += delta || "";
      return drain(false);
    },
    end() {
      const out = drain(true);
      buf = "";
      inside = false;
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Web UI widget cleanup: <badge …>Success</badge>, <icon …/>, <escape>, and the
// <WritingBlock id="…" …> around a text the Web app would show as a document

const BADGE_OPEN = /<badge\b[^>]*>/i;
const BADGE_CLOSE = "</badge>";
const ICON_TAG = /<icon\b[^>]*\/?>(?:<\/icon>)?/i;
const DOC_TAG = /<WritingBlock id="[^>]*>|<\/WritingBlock>/i;

/** Streaming remover for Web UI decoration: badge and document wrappers and <icon …/> tags. */
export function createWidgetStripper() {
  let buf = "";
  let trimLead = false;
  const TAG_STARTS = ["<badge", "</badge>", "<icon", "<writingblock id=", "</writingblock>"];
  const drain = (final) => {
    let out = "";
    for (;;) {
      const lower = buf.toLowerCase();
      const icon = ICON_TAG.exec(buf);
      const open = BADGE_OPEN.exec(buf);
      const closeAt = lower.indexOf(BADGE_CLOSE);
      const candidates = [];
      const doc = DOC_TAG.exec(buf);
      if (icon) candidates.push({ at: icon.index, len: icon[0].length, kind: "icon" });
      if (doc) candidates.push({ at: doc.index, len: doc[0].length, kind: "doc" });
      if (open) candidates.push({ at: open.index, len: open[0].length, kind: "open" });
      if (closeAt >= 0) candidates.push({ at: closeAt, len: BADGE_CLOSE.length, kind: "close" });
      if (!candidates.length) {
        if (trimLead) {
          // Drop the gap the badge opener (and its icon) left before the text.
          buf = buf.replace(/^[ \t]+/, "");
          if (!buf && !final) break;
          trimLead = false;
        }
        const hold = final ? 0 : Math.max(...TAG_STARTS.map((t) => heldPrefixLen(lower, t)));
        out += buf.slice(0, buf.length - hold);
        buf = buf.slice(buf.length - hold);
        break;
      }
      candidates.sort((a, b) => a.at - b.at);
      const hit = candidates[0];
      let segment = buf.slice(0, hit.at);
      if (trimLead && segment) {
        segment = segment.replace(/^[ \t]+/, "");
        if (segment) trimLead = false;
      }
      out += segment;
      buf = buf.slice(hit.at + hit.len);
      if (hit.kind === "open") trimLead = true;
    }
    return out;
  };
  return {
    push(delta) {
      buf += delta || "";
      return drain(false);
    },
    end() {
      const out = drain(true);
      buf = "";
      trimLead = false;
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// <tool_call> parser (incremental, split-delta safe)

/** Best-effort tool name out of a block that failed to parse. */
function guessName(json) {
  const m = /"name"\s*:\s*"([^"\\]{1,128})"/.exec(json);
  return m ? m[1] : "";
}

const CTRL_ESC = { "\n": "\\n", "\r": "\\r", "\t": "\\t", "\b": "\\b", "\f": "\\f" };

export function escapeRawControls(s) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      else if (ch < " ") { out += CTRL_ESC[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`; continue; }
    } else if (ch === '"') inStr = true;
    out += ch;
  }
  return out;
}

/** Double any backslash inside JSON strings that does not start a valid JSON escape. */
export function repairInvalidEscapes(s) {
  const SIMPLE = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);
  let out = "";
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (!inStr) {
      if (ch === '"') inStr = true;
      out += ch;
      continue;
    }
    if (ch === '"') { inStr = false; out += ch; continue; }
    if (ch !== "\\") { out += ch; continue; }
    const nx = s[i + 1];
    const validU = nx === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6));
    if (SIMPLE.has(nx) || validU) { out += ch + nx; i++; }
    else out += "\\\\";
  }
  return out;
}

function argsObject(args) {
  if (typeof args === "string" && args.trim()) {
    try {
      const v = JSON.parse(args);
      if (v && typeof v === "object") return v;
    } catch { /* free-form text */ }
    return { input: args };
  }
  return args && typeof args === "object" ? args : {};
}

/**
 * Salvage a call whose free-form `input` string contains unescaped double
 * quotes (a model writing a shell or JS snippet inside the JSON string and
 * forgetting to escape some quotes). Only used when strict JSON parsing fails
 * and the call has the `input` argument, which is how custom tools are called.
 * Returns `{ name, arguments: { input } }` or null.
 */
export function salvageFreeformInput(json) {
  const s = String(json ?? "");
  const nameMatch = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(s);
  if (!nameMatch) return null;
  const argStart = /"input"\s*:\s*"/.exec(s);
  if (!argStart) return null;
  const from = argStart.index + argStart[0].length;
  // The input string ends at the last quote followed only by closing braces
  // or by `, "<key>":` — inner quotes are content.
  let end = -1;
  for (let j = s.length - 1; j >= from; j--) {
    if (s[j] !== '"') continue;
    const rest = s.slice(j + 1);
    if (/^\s*}\s*\}?\s*$/.test(rest) || /^\s*,\s*"[A-Za-z_][A-Za-z0-9_]*"\s*:/.test(rest)) { end = j; break; }
  }
  if (end <= from) return null;
  const body = s.slice(from, end);
  if (!body.trim()) return null;
  // Decode as a JSON string body, treating bare quotes as content.
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") { out += ch; continue; }
    const nx = body[++i];
    if (nx === undefined) break;
    if (nx === "u" && /^[0-9a-fA-F]{4}$/.test(body.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(body.slice(i + 1, i + 5), 16));
      i += 4;
    } else if (nx === "n") out += "\n";
    else if (nx === "t") out += "\t";
    else if (nx === "r") out += "\r";
    else if (nx === "b") out += "\b";
    else if (nx === "f") out += "\f";
    else out += nx;
  }
  const name = nameMatch[1].replace(/\\(.)/g, "$1");
  return { name, arguments: { input: out } };
}

/**
 * The first complete `{…}` object in `s` (string literals and escapes are
 * honoured), or null. Models sometimes close a block with one brace too many
 * (`{"name":"exec","arguments":{…}}}`), so the outer span `indexOf("{") …
 * lastIndexOf("}")` is not a valid object even though its first value is.
 */
function firstBalancedObject(s) {
  const start = s.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

export function parseCall(json) {
  let obj;
  const a = json.indexOf("{");
  const b = json.lastIndexOf("}");
  const span = a >= 0 && b > a ? json.slice(a, b + 1) : null;
  const head = firstBalancedObject(json);
  for (const cand of [
    json.trim(), span, head,
    escapeRawControls(json.trim()), span && escapeRawControls(span), head && escapeRawControls(head),
    repairInvalidEscapes(json.trim()), span && repairInvalidEscapes(span), head && repairInvalidEscapes(head),
  ]) {
    if (!cand) continue;
    try { obj = JSON.parse(cand); break; } catch { /* next candidate */ }
  }
  if (obj === undefined) return salvageFreeformInput(json);
  const name = obj?.name ?? obj?.tool ?? obj?.function?.name;
  if (typeof name !== "string" || !name) return null;
  return { name, arguments: argsObject(obj.arguments ?? obj.args ?? obj.input ?? obj.parameters) };
}

/**
 * Incremental parser: feed text deltas, get back visible text and completed
 * tool calls. Blocks split across deltas are handled, including a tag split
 * mid-token (`<` + `tool_call>…`). Close tags inside JSON string literals are
 * ignored. A dangling <tool_call> at end() is salvaged when its JSON object is
 * complete; otherwise reported via `dropped` ('unterminated' / 'invalid').
 *
 * With `stopAfterCalls`, a reply ends at its first call group: only further
 * blocks separated by whitespace are accepted, prose after a call is discarded
 * (it can only guess at a result that does not exist yet) and `stopped` turns
 * true. `maxCalls` limits the group.
 */
export function createToolCallParser({ stopAfterCalls = false, maxCalls = Infinity } = {}) {
  let blocks = 0;
  let stopped = false;
  let buf = "";
  let inBlock = false;
  let blockJson = "";
  let inStr = false;
  let esc = false;
  let dropped = false;
  let droppedName = "";
  const pending = [];

  const resetBlock = () => {
    inBlock = false;
    blockJson = "";
    inStr = false;
    esc = false;
  };

  const drain = (final = false) => {
    const text = [];
    const calls = [];
    for (;;) {
      if (stopAfterCalls && blocks && !inBlock && !stopped) {
        const rest = buf.trimStart();
        if (blocks >= maxCalls) stopped = true;
        else if (!rest || (!final && OPEN_TAG.startsWith(rest))) break;
        else if (!rest.startsWith(OPEN_TAG)) stopped = true;
      }
      if (stopped) { buf = ""; break; }
      if (!inBlock) {
        const at = buf.indexOf(OPEN_TAG);
        if (at < 0) {
          const hold = final ? 0 : heldPrefixLen(buf, OPEN_TAG);
          text.push(buf.slice(0, buf.length - hold));
          buf = buf.slice(buf.length - hold);
          break;
        }
        text.push(buf.slice(0, at));
        buf = buf.slice(at + OPEN_TAG.length);
        inBlock = true;
        blockJson = "";
        inStr = false;
        esc = false;
        continue;
      }
      let closeIdx = -1;
      let holdAt = -1;
      for (let i = 0; i < buf.length; i++) {
        if (!inStr) {
          if (buf.startsWith(CLOSE_TAG, i)) { closeIdx = i; break; }
          if (i > buf.length - CLOSE_TAG.length && CLOSE_TAG.startsWith(buf.slice(i))) { holdAt = i; break; }
          if (buf[i] === '"') inStr = true;
        } else if (esc) esc = false;
        else if (buf[i] === "\\") esc = true;
        else if (buf[i] === '"') inStr = false;
      }
      if (closeIdx < 0) {
        if (holdAt >= 0) {
          blockJson += buf.slice(0, holdAt);
          buf = buf.slice(holdAt);
        } else {
          blockJson += buf;
          buf = "";
        }
        break;
      }
      blockJson += buf.slice(0, closeIdx);
      buf = buf.slice(closeIdx + CLOSE_TAG.length);
      const raw = blockJson;
      resetBlock();
      blocks++;
      const call = parseCall(raw);
      if (call) calls.push(call);
      else { dropped ||= "invalid"; droppedName ||= guessName(raw); }
    }
    return { text: text.join(""), calls };
  };

  return {
    push(delta) {
      if (!delta || stopped) return { text: "", calls: [] };
      buf += delta;
      const r = drain();
      for (const c of r.calls) pending.push(c);
      return r;
    },
    end() {
      const r = drain(true);
      for (const c of r.calls) pending.push(c);
      let tail = r.text;
      if (inBlock) {
        const raw = blockJson + buf;
        const salvaged = parseCall(raw);
        if (salvaged) {
          pending.push(salvaged);
          r.calls.push(salvaged);
        } else if (raw.includes("{") || /"name"\s*:/.test(raw)) {
          dropped ||= raw.includes(CLOSE_TAG) ? "invalid" : "unterminated";
          droppedName ||= guessName(raw);
        } else {
          // The text merely mentioned the tag; give it back.
          tail += OPEN_TAG + raw;
        }
        resetBlock();
        buf = "";
      } else if (buf) {
        if (!(stopAfterCalls && blocks)) tail += buf;
        buf = "";
      }
      return { text: tail, calls: r.calls, dropped: dropped || undefined, droppedName: droppedName || undefined };
    },
    get calls() { return pending; },
    get stopped() { return stopped; },
  };
}

// ---------------------------------------------------------------------------
// Calls to tools that take one free-form text

const isFreeform = (spec) => {
  const props = Object.keys(spec?.parameters?.properties ?? {});
  return props.length === 1 && props[0] === "input" && spec.parameters.properties.input?.type === "string";
};

/** Tools a scripting tool declares inside its description → do they take plain text? */
function nestedTools(spec) {
  const out = new Map();
  for (const m of String(spec?.description ?? "").matchAll(/declare const tools:\s*\{\s*(\w+)\((\w+: string\))?/g)) out.set(m[1], Boolean(m[2]));
  return out;
}

/**
 * Codex offers one scripting tool whose description declares further tools, and
 * the model sometimes calls such an inner tool directly, or names the script
 * parameter `code` or `cmd`. The intent is unambiguous, so the call is put into
 * the declared shape instead of coming back as an error.
 */
export function repairFreeformCall(call, specs) {
  const args = call.arguments ?? {};
  const onlyText = () => {
    const strings = Object.values(args).filter((v) => typeof v === "string");
    return strings.length === 1 ? strings[0] : null;
  };
  const wrap = (spec, inner, plainText) => {
    const arg = plainText ? (typeof args.input === "string" ? args.input : onlyText()) : args;
    if (arg === null) return call;
    return { name: spec.name, spec, arguments: { input: `text(await tools.${inner}(${JSON.stringify(arg)}));` } };
  };
  if (!call.spec) {
    const inner = String(call.name).replace(/^(?:functions|tools)\./, "");
    for (const spec of specs) {
      if (!isFreeform(spec)) continue;
      const nested = nestedTools(spec);
      if (nested.has(inner)) return wrap(spec, inner, nested.get(inner));
    }
    return call;
  }
  if (!isFreeform(call.spec) || typeof args.input === "string") return call;
  if (typeof args.cmd === "string" && nestedTools(call.spec).has("exec_command")) return wrap(call.spec, "exec_command", false);
  const text = onlyText();
  return text === null ? call : { ...call, arguments: { input: text } };
}

// ---------------------------------------------------------------------------
// The bridge: one object per upstream call

/**
 * @param {object} opts
 * @param {Array} opts.tools raw client tools
 * @param {*} opts.toolChoice raw tool_choice
 * @param {boolean} [opts.parallel]
 */
export function createToolBridge(options = {}) {
  const { tools, toolChoice, parallel = true } = options;
  const fresh = () => createToolBridge(options);
  const choice = normalizeToolChoice(toolChoice);
  let specs = normalizeToolSpecs(tools);
  if (choice.allowed) specs = specs.filter((s) => choice.allowed.has(s.name));
  const active = specs.length > 0 && choice.mode !== "none";
  const byName = new Map();
  const byLower = new Map();
  for (const s of specs) {
    byName.set(s.name, s);
    byLower.set(s.name.toLowerCase(), s);
    if (s.clientName) byLower.set(s.clientName.toLowerCase(), s);
  }
  const resolve = (name) => byName.get(name) ?? byLower.get(String(name || "").toLowerCase()) ?? null;

  if (!active) {
    const plain = createWidgetStripper();
    return {
      active: false,
      fresh,
      stopped: false,
      specs,
      toolChoice: choice,
      answered: true,
      problem: () => "",
      preamble: "",
      push: (delta) => ({ text: plain.push(delta), calls: [] }),
      end: () => ({ text: plain.end(), calls: [] }),
    };
  }

  const escape = createEscapeStripper();
  const parser = createToolCallParser({ stopAfterCalls: true, maxCalls: parallel ? Infinity : 1 });
  const widgets = createWidgetStripper();
  const answer = createAnswerFilter();
  const finish = finishTool(specs);

  const toCall = (c) => {
    const spec = resolve(c.name);
    return repairFreeformCall({ name: spec ? spec.name : c.name, arguments: c.arguments ?? {}, spec }, specs);
  };
  // The model sometimes writes one call twice in a row. Its results cannot differ
  // in a way it could have planned for, and a write or append must not run twice.
  let previous = "";
  const toCalls = (calls) => (calls || []).map(toCall).filter((c) => {
    const key = JSON.stringify([c.name, c.arguments]);
    const repeated = key === previous;
    previous = key;
    return !repeated;
  });
  const map = (r) => ({
    text: answer.push(widgets.push(r.text || "")),
    calls: toCalls(r.calls),
  });

  return {
    active: true,
    /** Same tools, new parser state: one bridge per upstream reply. */
    fresh,
    specs,
    finish,
    toolChoice: choice,
    preamble: buildToolPreamble(specs, choice, { parallel }),
    buildPreamble: (maxTokens) => buildToolPreamble(specs, choice, { parallel, maxTokens }),
    buildReminder: (opts) => buildToolReminder({ specs, choice, ...opts }),
    /** True once the reply has opened its <final_answer>. */
    get answered() { return answer.answered; },
    problem: (text, pending = 0) => replyProblem({ text, answered: answer.answered, choice, finish, pending }),
    /** True once the reply can add nothing more: the turn ended at its calls. */
    get stopped() { return parser.stopped; },
    push(delta) {
      const unescaped = escape.push(delta);
      if (!unescaped) return { text: "", calls: [] };
      return map(parser.push(unescaped));
    },
    end() {
      const rest = escape.end();
      const a = parser.push(rest);
      const b = parser.end();
      const mappedA = map(a);
      const text = mappedA.text + answer.push(widgets.push(b.text || "") + widgets.end()) + answer.end();
      return {
        text,
        calls: [...mappedA.calls, ...toCalls(b.calls)],
        dropped: b.dropped,
        droppedName: b.droppedName,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Responses output items + tool result rendering

/**
 * A parsed call → a Responses output item in the shape the client declared.
 * Unknown names become plain function_call items so the client can return an
 * error result to the model.
 */
export function buildToolCallItem({ name, arguments: args, spec }) {
  const kind = spec?.kind ?? "function";
  const real = spec?.clientName ?? name;
  const callId = rid("call");
  const ns = spec?.namespace ? { namespace: spec.namespace } : {};
  if (kind === "custom") {
    const input = typeof args?.input === "string" ? args.input : JSON.stringify(args ?? {});
    return { id: rid("ctc"), type: "custom_tool_call", call_id: callId, name: real, ...ns, input, status: "completed" };
  }
  if (kind === "local_shell") {
    const command = Array.isArray(args?.command) ? args.command.map(String) : [String(args?.command ?? "")];
    return {
      id: rid("lsh"),
      type: "local_shell_call",
      call_id: callId,
      status: "completed",
      action: { type: "exec", command, ...(args?.workdir ? { workdir: String(args.workdir) } : {}) },
    };
  }
  const out = {
    id: rid("fc"),
    type: "function_call",
    call_id: callId,
    name: real,
    ...ns,
    ...(spec?.namespace ? { encrypted_function_args: [] } : {}),
    arguments: JSON.stringify(args ?? {}),
    status: "completed",
  };
  if (name === INVALID_CALL_TOOL && !spec) out.name = "gptfree_invalid_tool_call";
  return out;
}

const callName = (item) => (typeof item.namespace === "string" && item.namespace
  ? flatName(item.namespace, String(item.name ?? ""))
  : String(item.name ?? "tool"));

const callArguments = (item) => {
  if (typeof item.arguments !== "string") return item.arguments ?? {};
  try { return JSON.parse(item.arguments || "{}"); } catch { return { input: item.arguments }; }
};

/**
 * A past call, in exactly the format the model is asked to write: a different
 * notation in the history is an example of how not to call a tool.
 */
export function renderFunctionCall(item, maxTokens = Infinity) {
  let args = callArguments(item);
  const render = () => `${OPEN_TAG}${JSON.stringify({ name: callName(item), arguments: args })}${CLOSE_TAG}`;
  let out = render();
  for (let cap = 400; estimateTokens(out) > maxTokens && cap >= 12; cap = Math.floor(cap / 2)) {
    args = shortenStrings(args, cap);
    out = render();
  }
  return out;
}

function shortenStrings(v, maxTokens) {
  if (typeof v === "string") return cutText(v, maxTokens, "argument");
  if (Array.isArray(v)) return v.map((x) => shortenStrings(x, maxTokens));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shortenStrings(x, maxTokens)]));
  return v;
}

export const TOOL_RESULT_CAP = 16 * 1024;

/** Keep head and tail of an oversized tool result and say what was cut. */
export function shrinkToolResult(text, max = TOOL_RESULT_CAP) {
  const body = String(text ?? "");
  if (body.length <= max) return body;
  const mark = `\n…[${body.length}-character result, middle omitted to fit the message size — re-run the tool with a narrower range if you need it]…\n`;
  const room = max - mark.length;
  if (room < 256) return `[${body.length}-character result omitted to fit the message size — re-run the tool if you need it]`;
  const head = Math.floor((room * 2) / 3);
  return body.slice(0, head) + mark + body.slice(body.length - (room - head));
}

/** Tool output in any client shape → text; pictures are named, not dropped silently. */
function outputText(output) {
  if (typeof output === "string") return output;
  if (!Array.isArray(output)) return JSON.stringify(output ?? "");
  return output.map((p) => {
    if (typeof p === "string") return p;
    if (typeof p?.text === "string") return p.text;
    if (/image/i.test(String(p?.type))) return "[image output — images cannot be shown in this channel]";
    return JSON.stringify(p ?? "");
  }).join("\n");
}

/**
 * A tool result as the model reads it. `call` is the matching call item: with
 * several results in one message the name and arguments tell them apart.
 */
export function renderFunctionCallOutput(item, call = null, maxTokens = Infinity) {
  const callId = String(item.call_id || item.id || "").trim();
  let label = "";
  if (call) {
    const args = JSON.stringify(callArguments(call));
    label = ` for ${callName(call)}(${args.length > 160 ? `${args.slice(0, 160)}…` : args})`;
  }
  const body = shrinkToolResult(outputText(item.output));
  return `[tool_result${callId ? ` (${callId})` : ""}${label}]:\n${
    body.trim() ? cutText(body, maxTokens, "tool result", "run the tool again with a narrower range if you need it") : "(the tool finished without output)"}`;
}
