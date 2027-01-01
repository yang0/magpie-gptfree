// What a piece of "user" text in a client's request really is.
//
// Agent clients put much more than the user's words into user messages: project
// files, reminders, reports of background agents, and after a compaction the
// notes that replace the earlier conversation. Taken for a request, such text
// makes the model answer a report or start the noted work again. The markers
// below are taken from requests of Claude Code, Codex, Gemini CLI and omp.

const REMINDER = String.raw`<system-reminder>[\s\S]*?<\/system-reminder>`;
const LEADING_REMINDER = new RegExp(String.raw`^\s*(${REMINDER})`);
const TRAILING_REMINDER = new RegExp(String.raw`(<system-reminder>(?:(?!<system-reminder>)[\s\S])*<\/system-reminder>)\s*$`);

const CONTEXT = /^\s*(?:<(?:system-reminder|environment_context|user_instructions|INSTRUCTIONS|permissions|session_context|skills_instructions|recommended_plugins|local-command-caveat|local-command-stdout|local-command-stderr|command-name|command-message)\b|# AGENTS\.md instructions)/i;
const REPORT = /^\s*(?:<system-reminder>\s*(?:\[SYSTEM NOTIFICATION[^\n]*\][\s\S]*?)?)?<(?:task-notification|subagent_notification)>/;
const NOTES = new RegExp([
  String.raw`^\s*This session is being continued from a previous conversation that ran out of context\.`,
  String.raw`^\s*Another language model started to solve this problem and produced a summary`,
  String.raw`^\s*Context replaced\. The <handoff> below is a handoff document`,
  String.raw`^\s*Resume prior conversation\. Earlier turns archived under HISTORY`,
  String.raw`^\s*¶(?:user|ai|call|think):`,
  String.raw`^\s*<state_snapshot>[\s\S]*<\/state_snapshot>\s*$`,
].join("|"));

// A request for the summary itself. Only the start of the text counts: work on
// an agent's source code may well quote one of these.
const SUMMARY_REQUEST = new RegExp([
  String.raw`^\s*CRITICAL: Respond with TEXT ONLY\. Do NOT call any tools`,
  String.raw`^\s*You are performing a CONTEXT CHECKPOINT COMPACTION`,
  String.raw`^\s*(?:<critical>\s*)?Write a handoff document for another instance of yourself`,
  String.raw`^\s*(?:A previous <state_snapshot> exists in the history\.|Generate a new <state_snapshot> based on)`,
  String.raw`^\s*Critically evaluate the <state_snapshot> you just generated`,
].join("|"));

export const isSummaryRequest = (text) => SUMMARY_REQUEST.test(text);

/** Instructions that describe the summary (Gemini CLI), unlike an agent's own system prompt. */
export const isSummaryInstruction = (text) => /^\s*You are a specialized system component responsible for distilling chat history/.test(text);

/** One user text → ordered { kind, text } pieces; kind: user, context, notes or report. */
export function splitClientText(raw) {
  const before = [];
  const after = [];
  let text = String(raw ?? "");
  const wrapped = (t) => ({ kind: REPORT.test(t) ? "report" : "context", text: t });
  for (let m; (m = LEADING_REMINDER.exec(text)) && text.length > m[0].length;) {
    before.push(wrapped(m[1]));
    text = text.slice(m[0].length);
  }
  // Notes end with their own text, which may itself quote reminders.
  if (!NOTES.test(text)) {
    for (let m; (m = TRAILING_REMINDER.exec(text)) && m.index > 0;) {
      after.unshift(wrapped(m[1]));
      text = text.slice(0, m.index);
    }
  }
  const kind = REPORT.test(text) ? "report" : NOTES.test(text) ? "notes" : CONTEXT.test(text) ? "context" : "user";
  return [...before, { kind, text }, ...after]
    .filter((p) => p.text.trim())
    .map((p) => (p.kind === "report" ? { ...p, text: renderReport(p.text) } : p));
}

/** A background agent's report, without the wrapper that explains it to the client's own model. */
function renderReport(text) {
  const body = /<(task-notification|subagent_notification)>[\s\S]*<\/\1>/.exec(text)?.[0] ?? text;
  return `[report of a background task, sent by the harness]:\n${body.trim()}`;
}

/** The request the noted work was about, as far as the notes say it. */
export function taskFromNotes(notes) {
  const clean = (s) => String(s ?? "").trim();
  for (const text of [...notes].reverse()) {
    const turns = [...text.matchAll(/^¶user:([\s\S]*?)(?=^¶\w+:|(?![\s\S]))/gm)].map((m) => clean(m[1])).filter(Boolean);
    if (turns.length) return turns.length > 1 && turns[0] !== turns.at(-1) ? `${turns[0]}\n\n${turns.at(-1)}` : turns[0];
    const section = /^#+ *(?:Goal|Task|Primary Request[^\n]*)\s*\n([\s\S]*?)(?=^#{1,2} |<\/handoff>|(?![\s\S]))/m.exec(text)
      ?? /^\s*1\. \**Primary Request and Intent:?\**:?\s*([\s\S]*?)(?=^\s*2\. |(?![\s\S]))/m.exec(text)
      ?? /<overall_goal>([\s\S]*?)<\/overall_goal>/.exec(text);
    if (clean(section?.[1])) return clean(section[1]);
  }
  return "";
}

/**
 * Ids of background agents and commands whose report the client has promised
 * ("You will be notified") but not delivered yet.
 */
export function pendingReports(segments) {
  const open = new Set();
  for (const s of segments) {
    if (s.kind === "result" && /will be notified/i.test(s.text)) {
      for (const m of s.text.matchAll(/\b(?:agentId|with ID|ID):\s*([\w-]{2,})/g)) open.add(m[1]);
    } else if (s.kind === "report" || (s.kind === "result" && /\b(?:stopped|killed|completed)\b/i.test(s.text))) {
      for (const id of open) if (s.text.includes(id)) open.delete(id);
    }
  }
  return open.size;
}

const SUMMARY_RULES = `Below is the record of a work session between a user and a coding assistant, and at its end a request for a text about it. This is a writing task: everything you need is in this message, so answer directly with the text and do not use any function, container or browsing of your own.

- Report what the record shows and nothing else. A step is done if a tool result in the record shows it.
- The record is not about your own environment: say nothing about access, tools or limits that you have or lack.
- Keep the user's request with all of its rules, and every name, number, code, path and decision that later work needs, whole and character for character.`;

const WHO = { user: "User", context: "Background given to the assistant", notes: "Notes from earlier in the session", assistant: "Assistant", call: "Assistant called a tool", result: "Tool result", report: "Report of a background task", system: "Instructions of the assistant", note: "Note" };

const entry = (s) => `### ${WHO[s.kind] || "User"}\n${s.text.trim().replace(/<\/?tool_call>/g, "")}`;

/** The single message that asks for a summary: the record, then the request. */
export function composeSummaryRequest(segments, ask) {
  return `${SUMMARY_RULES}\n\n## Record\n${segments.map(entry).join("\n\n")}\n\n## Request\n${ask.trim()}`;
}

export function composePartRequest(text, index, count, maxWords) {
  return `Part ${index} of ${count} of the record of a work session between a user and a coding assistant stands below. Write working notes on this part, from which a summary of the whole session will be made. This is a writing task: answer directly with the notes and do not use any function, container or browsing of your own.

- In order: what was asked, what was done, what each tool result showed, what was decided, what is open.
- Every name, number, code, path, error and decision that later work may need, whole and character for character.
- Only what this part shows. Say nothing about access, tools or limits that you have or lack.
- At most ${maxWords} words.

## Part ${index} of ${count}
${text}`;
}

export const renderRecord = (segments) => segments.map(entry);
