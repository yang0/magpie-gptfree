// Context compaction, handoff notes and subagent reports over the Web text channel.
// The wording of every client text below is taken from captured requests.
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { clearTextCooldowns, executeWebTextGeneration, extractWebTextRequest } from "../lib/chatgpt-web-text.mjs";
import { limitToWebWindow, WEB_CLIENT_WINDOW } from "../lib/chatgpt-web-text.mjs";
import { WEB_CONTEXT_BUDGET, estimateTokens } from "../lib/web-context-budget.mjs";
import { replyProblem } from "../lib/web-tool-bridge.mjs";

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const token = `${b64({ alg: "none" })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600, email: "t@example.com", aud: ["https://api.openai.com/v1"] })}.x`;
const account = [{ email: "t@example.com", accessToken: token }];
const fn = (name, description = name) => ({ type: "function", name, description, parameters: { type: "object", properties: { command: { type: "string" } } } });
const TOOLS = [fn("Bash"), fn("Read")];
const user = (...texts) => ({ type: "message", role: "user", content: texts.map((text) => ({ type: "input_text", text })) });
const said = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const call = (id, command, name = "Bash") => ({ type: "function_call", call_id: id, name, arguments: JSON.stringify({ command }) });
const result = (id, output) => ({ type: "function_call_output", call_id: id, output });
const extract = (body) => extractWebTextRequest(JSON.stringify({ model: "gpt-6-luna", tools: TOOLS, ...body }));
const everything = (req) => req.messages.map((m) => m.content).join("\n");
const lastPart = (req) => everything(req).split("## Your task").pop();
const words = (n) => Array.from({ length: n }, (_, i) => (i % 12 === 11 ? "amber\n" : "harbor")).join(" ");

const run = async (reply, body) => {
  clearTextCooldowns();
  const sent = [];
  const res = await executeWebTextGeneration(JSON.stringify({ model: "gpt-6-luna", stream: false, tools: TOOLS, ...body }), account, {
    worker: async (payload) => {
      sent.push(payload.messages.map((m) => m.content).join("\n"));
      const r = typeof reply === "function" ? reply(sent.at(-1), sent.length) : reply;
      return typeof r === "string" ? { ok: true, text: r } : r;
    },
  });
  return { sent, res, body: JSON.parse(await res.text()) };
};

const CLAUDE_SUMMARY = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<system-reminder>\n<tools-used-before-summary>Read</tools-used-before-summary>\n</system-reminder>\nSummary:\n1. Primary Request: note job\n\nIf you need specific details from before compaction, read the full transcript at: /tmp/x.jsonl";
const CODEX_SUMMARY = "Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Here is the summary produced by the other language model:\n## Handoff summary\n4 of 8 appended.";
const OMP_HANDOFF = "Context replaced. The <handoff> below is a handoff document a prior instance of you wrote from the full conversation. It is your own working memory, not user input.\n\n<handoff>\n## Goal\n\nExtract the eight codes.\nRule: never guess.\n\n## Progress\n\n- 01 done\n</handoff>";
const CLAUDE_ASK = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n- Do NOT use Read, Bash, Grep, Glob, Edit, Write, or ANY other tool.\n\nYour task is to create a detailed summary of the conversation so far.\n\nREMINDER: Do NOT call any tools. Respond with plain text only — a <summary> block.";
const CODEX_ASK = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.";
const OMP_ASK = "<critical>\nWrite a handoff document for another instance of yourself.\nThe handoff MUST be sufficient for seamless continuation without access to this conversation.\nOutput ONLY the handoff document.";
const NOTICE = (id, text) => `<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<result>${text}</result>\n</task-notification>\n</system-reminder>`;

test("notes a client keeps after compaction are notes, not a new request", () => {
  for (const notes of [CLAUDE_SUMMARY, `<system-reminder>\nfiles\n</system-reminder>\n${CLAUDE_SUMMARY}`, CODEX_SUMMARY, OMP_HANDOFF]) {
    const text = everything(extract({ input: [user(notes)] }));
    const transcript = text.split("## Transcript")[1].split("## Your task")[0];
    assert.match(transcript, /### NOTES/, notes.slice(0, 40));
    assert.ok(!/### USER/.test(transcript) || /files/.test(notes), notes.slice(0, 40));
    assert.match(lastPart(extract({ input: [user(notes)] })), /NOTES/);
  }
});

test("after Codex compaction the task is still the user's own request", () => {
  const req = extract({ input: [user("<environment_context>x</environment_context>", "Extract ALL EIGHT codes", CODEX_SUMMARY), call("c1", "a"), result("c1", "1")] });
  assert.match(lastPart(req), /Extract ALL EIGHT codes/);
  assert.doesNotMatch(lastPart(req), /Another language model/);
});

test("after omp compaction the task comes out of the archive or the handoff", () => {
  const archive = "Resume prior conversation. Earlier turns archived under HISTORY below, oldest→newest.\nHISTORY\n====";
  const a = extract({ input: [user(archive, "¶user:Extract the codes, rule R1\nand R2\n¶call:read(path=\"a\")\n<out>\nx\n</out>")] });
  assert.match(lastPart(a), /Extract the codes, rule R1\nand R2/);
  assert.doesNotMatch(lastPart(a), /¶call/);
  const b = extract({ input: [user(OMP_HANDOFF), call("c1", "a"), result("c1", "1")] });
  assert.match(lastPart(b), /Extract the eight codes\.\nRule: never guess\./);
});

test("a message after the notes is the user's request again", () => {
  const req = extract({ input: [user(CLAUDE_SUMMARY), said("ok"), user("<local-command-caveat>c</local-command-caveat>", "<command-name>/compact</command-name>", "<local-command-stdout>Compacted </local-command-stdout>", "now write the report"), call("c1", "a"), result("c1", "1")] });
  assert.match(lastPart(req), /now write the report/);
  assert.doesNotMatch(lastPart(req), /Compacted/);
});

test("notes survive the fitting of a long session", () => {
  const notes = `${CLAUDE_SUMMARY}\nFACT-START\n${words(2500)}\nFACT-END`;
  const input = [user(notes)];
  for (let i = 0; i < 30; i++) input.push(call(`c${i}`, `cat ${i}`), result(`c${i}`, words(1500)));
  const req = extract({ input });
  assert.ok(estimateTokens(everything(req)) <= WEB_CONTEXT_BUDGET);
  const text = everything(req);
  assert.ok(text.includes("FACT-START") && text.includes("FACT-END"));
  assert.doesNotMatch(text, /middle of this (?:notes|message|text) omitted/);
});

test("a request in the same text as leading reminders is not taken for background", () => {
  const req = extract({ input: [user("<system-reminder>\nproject files\n</system-reminder>\n\nFix the parser"), call("c1", "a"), result("c1", "1")] });
  assert.match(lastPart(req), /Fix the parser/);
  assert.doesNotMatch(lastPart(req), /project files/);
});

test("a subagent's report is a machine result, whole, and not a user request", () => {
  for (const report of [NOTICE("a1", "CODE-77"), '<subagent_notification>\n{"agent_path":"a1","status":{"completed":"CODE-77"}}\n</subagent_notification>', "<task-notification>\n<task-id>a1</task-id>\n<result>CODE-77</result>\n</task-notification>"]) {
    const req = extract({ input: [user("Collect codes"), call("c1", "spawn"), result("c1", "launched"), user(report)] });
    assert.match(everything(req), /### MACHINE\n[\s\S]*CODE-77/);
    assert.match(lastPart(req), /Collect codes/);
    assert.doesNotMatch(lastPart(req), /CODE-77/);
  }
});

test("waiting for a background agent may end the turn, only while one is running", async () => {
  const launched = (id) => `Async agent launched successfully.\nagentId: ${id} (internal)\nThe agent is working in the background. You will be notified automatically when it completes.`;
  const input = [user("Collect codes"), call("c1", "x", "Agent"), result("c1", launched("aa1")), call("c2", "y", "Agent"), result("c2", launched("bb2"))];
  const wait = "<final_answer>Waiting for the two agents; the work is not complete yet.</final_answer>";
  const waiting = await run(wait, { input });
  assert.equal(waiting.sent.length, 1);
  assert.match(waiting.sent[0].split("## Your task").pop(), /background/);
  const one = [...input, user(NOTICE("aa1", "A"))];
  assert.equal((await run(wait, { input: one })).sent.length, 1);
  const done = await run((_, n) => (n === 1 ? wait : '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'), { input: [...one, user(NOTICE("bb2", "B"))] });
  assert.equal(done.sent.length, 2);
});

test("a subagent that has to end with a tool is told so and held to it", async () => {
  const tools = [...TOOLS, fn("complete_task", "Call this tool to submit your final answer and complete the task. This is the ONLY way to finish.")];
  const finish = '<tool_call>{"name":"complete_task","arguments":{"result":{"response":"42"}}}</tool_call>';
  const r = await run((_, n) => (n === 1 ? "<final_answer>42</final_answer>" : finish), { tools, input: [user("x"), call("c1", "a"), result("c1", "42")] });
  assert.match(r.sent[0], /complete_task/);
  assert.doesNotMatch(r.sent[0], /<final_answer>/);
  assert.equal(r.sent.length, 2);
  assert.equal(r.body.output.at(-1).name, "complete_task");
});

test("a claim that this session has no files or access is a give-up", () => {
  const p = (text) => replyProblem({ text, answered: true });
  assert.equal(p("Unable to read the files because this session does not provide access to the requested machine files."), "no_access");
  assert.equal(p("The current execution environment cannot access the supplied workspace path."), "no_access");
  assert.equal(p("Unable to read notes/09.txt because it does not exist; the other eight are done."), "");
  assert.equal(p("The sandbox does not allow network access, so the tests use a fixture."), "");
});

test("a request for a summary is asked for as text, without the action rules", () => {
  for (const [ask, tools] of [[CLAUDE_ASK, TOOLS], [CODEX_ASK, []], [OMP_ASK, TOOLS]]) {
    const req = extract({ tools, instructions: "SYS", input: [user("Collect codes"), call("c1", "cat 1"), result("c1", "CODE-1"), user(ask)] });
    const text = everything(req);
    assert.equal(req.messages.length, 1);
    assert.equal(req.toolBridge.active, false);
    assert.ok(text.includes("CODE-1") && text.includes("Collect codes") && text.trimEnd().length > 0);
    assert.ok(text.lastIndexOf(ask.slice(0, 60)) > text.indexOf("CODE-1"));
    assert.doesNotMatch(text, /AGENT|MACHINE|final_answer|## Actions/);
    assert.match(text, /your own environment/);
  }
});

test("quoting a summary request in ordinary work does not switch the tools off", () => {
  const req = extract({ input: [user(CODEX_ASK), said("summary"), user("Go on with note 5")] });
  assert.equal(req.toolBridge.active, true);
  assert.equal(extract({ input: [user("Explain what CONTEXT CHECKPOINT COMPACTION does in codex")] }).toolBridge.active, true);
});

test("a summary of more than fits is made from notes on every part", async () => {
  const input = [user("Collect codes")];
  for (let i = 0; i < 24; i++) input.push(call(`c${i}`, `cat ${i}`), result(`c${i}`, `${words(1100)}\nFACT-${i}-X\n${words(1100)}`));
  input.push(user(CODEX_ASK));
  const r = await run((text) => (/Part \d+ of \d+/.test(text) ? `NOTE ${(text.match(/FACT-\d+-X/g) || []).join(" ")}` : `SUMMARY ${[...new Set(text.match(/FACT-\d+-X/g) || [])].length}`), { tools: [], input });
  assert.ok(r.sent.length > 2);
  assert.ok(r.sent.every((t) => estimateTokens(t) <= WEB_CONTEXT_BUDGET));
  assert.match(r.body.output[0].content[0].text, /SUMMARY 24/);
});

test("when notes on a part fail, the summary is still made", async () => {
  const input = [user("Collect codes"), call("c", "x"), ...Array.from({ length: 20 }, (_, i) => said(`${i} ${words(2400)}`)), user(CODEX_ASK)];
  const r = await run((text) => (/Part \d+ of \d+/.test(text) ? { ok: false, http_status: 502, error: "x" } : "SUMMARY"), { tools: [], input });
  assert.equal(r.res.status, 200);
  assert.match(r.body.output[0].content[0].text, /SUMMARY/);
});

test("clients see the full size of their conversation, so that they compact it", () => {
  const input = [user("go")];
  for (let i = 0; i < 20; i++) input.push(call(`c${i}`, "x"), result(`c${i}`, words(2000)));
  assert.ok(extract({ input }).estimatedInputTokens > 35_000);
});

test("models served by the Web channel declare the window it has", () => {
  const m = limitToWebWindow({ "gpt-6-luna": { id: "gpt-6-luna", limit: { context: 272000, output: 32000 } }, small: { id: "small", limit: { context: 8000, output: 1000 } } });
  assert.equal(m["gpt-6-luna"].limit.context, WEB_CLIENT_WINDOW);
  assert.ok(m["gpt-6-luna"].limit.output < WEB_CLIENT_WINDOW / 2);
  assert.equal(m.small.limit.context, 8000);
});

test("a message that stays too long is reported as a full context window", async () => {
  const r = await run({ ok: false, http_status: 413, error_code: "upstream_http_error", error: "图片生成失败：消息过长" }, { input: [user("x")] });
  assert.equal(r.res.status, 400);
  assert.equal(r.body.error.code, "context_length_exceeded");
  assert.match(r.body.error.message, /prompt is too long/i);
  assert.doesNotMatch(r.body.error.message, /图片/);
});

test("a compacted item that cannot be read leaves a note, its text is used if it has one", () => {
  assert.match(everything(extract({ input: [user("x"), { type: "compaction", encrypted_content: "zzz" }] })), /### HARNESS\n[^\n]*compacted/);
  assert.match(everything(extract({ input: [user("x"), { type: "compaction", summary: [{ type: "summary_text", text: "KEEP-1" }] }] })), /### NOTES[\s\S]*KEEP-1/);
});

test("Gemini's summary requests and the snapshot it goes on with are recognised", () => {
  const SYS = "You are a specialized system component responsible for distilling chat history into a structured XML <state_snapshot>.\nRULE-X: keep the plan.";
  for (const ask of [
    "Generate a new <state_snapshot> based on the provided history.",
    "A previous <state_snapshot> exists in the history. You MUST integrate all still-relevant information from it.",
    "Critically evaluate the <state_snapshot> you just generated. Did you omit any specific technical details?",
  ]) {
    const req = extract({ tools: [], instructions: SYS, input: [user("Collect codes"), call("c1", "cat 1"), result("c1", "CODE-1"), user(ask)] });
    const text = everything(req);
    assert.equal(req.toolBridge.active, false);
    assert.ok(text.includes("RULE-X") && text.includes("CODE-1"), ask);
    assert.ok(text.lastIndexOf(ask) > text.indexOf("CODE-1"), ask);
  }
  const next = extract({ input: [user("<state_snapshot>\n<overall_goal>Collect eight codes</overall_goal>\n</state_snapshot>"), said("Got it. Thanks for the additional context!"), call("c1", "a"), result("c1", "1")] });
  assert.match(everything(next), /### NOTES/);
  assert.match(lastPart(next), /Collect eight codes/);
});

test("the check before the end asks for a last line the request demands", async () => {
  const input = [user("Do it. End with the line DONE."), ...[1, 2, 3].flatMap((i) => [call(`c${i}`, `s${i}`), result(`c${i}`, "ok")])];
  const { sent, body } = await run((_, n) => (n === 1 ? "<final_answer>All set</final_answer>" : "<final_answer>All set\nDONE</final_answer>"), { input });
  assert.equal(sent.length, 2);
  assert.match(sent[1], /fixed last line/);
  assert.match(JSON.stringify(body.output), /DONE/);
});

test("the Web app's document and badge markup stays out of a plain text answer", async () => {
  const text = "<WritingBlock id=\"63821\" variant=\"standard\"># Checkpoint\n\n<badge color=\"success\">3 steps</badge> done\n</WritingBlock>";
  for (const body of [{ tools: [], input: [user("sum up")] }, { input: [user("Collect codes"), user(CLAUDE_ASK)] }]) {
    const { body: out } = await run(text, body);
    assert.equal(out.output_text.trim(), "# Checkpoint\n\n3 steps done");
  }
  const { body: out } = await run(`<final_answer>${text}</final_answer>`, { input: [user("Write it")] });
  assert.match(JSON.stringify(out.output), /"# Checkpoint\\n\\n3 steps done/);
  assert.doesNotMatch(JSON.stringify(out.output), /WritingBlock/);
});

test("a call the client interrupted is shown as one without a result", () => {
  const cut = everything(extract({ input: [user("Task"), call("c1", "a"), call("c2", "b"), result("c2", "B"), user("do C instead")] }));
  assert.match(cut, /\[tool_result \(c1\) for Bash\(\{"command":"a"\}\)\]:\n\(no result was recorded/);
  assert.ok(cut.indexOf("no result was recorded") < cut.indexOf("do C instead"));
  assert.equal(cut.split("no result was recorded").length, 2);
  const late = everything(extract({ input: [user("Task"), call("c1", "a"), call("c2", "b"), result("c2", "B"), said("wait"), result("c1", "A")] }));
  assert.doesNotMatch(late, /no result was recorded/);
});

test("a path with a part left out is asked for again once, before the client runs it", async () => {
  const root = "/private/tmp/work-501/s/678958983623/scratchpad/job";
  const body = (stream) => ({ stream, input: [user(`Read the notes in ${root}/notes`), call("c1", `cat ${root}/notes/01.txt`), result("c1", "one")] });
  const entry = (command) => `<tool_call>${JSON.stringify({ name: "Bash", arguments: { command } })}</tool_call>`;
  const short = entry("cat /private/tmp/work-501/scratchpad/job/notes/02.txt");
  const whole = entry(`cat ${root}/notes/02.txt`);

  const fixed = await run((_, n) => (n === 1 ? short : whole), body(false));
  assert.equal(fixed.sent.length, 2);
  assert.match(fixed.sent[1].split("## Your task").pop(), /work-501\/scratchpad\/job\/notes/);
  assert.match(fixed.sent[1].split("## Your task").pop(), /work-501\/s\/678958983623\/scratchpad\/job\/notes/);
  assert.match(fixed.body.output.find((o) => o.type === "function_call").arguments, /678958983623/);

  // Meant as written: the second time it goes through.
  const kept = await run(short, body(false));
  assert.equal(kept.sent.length, 2);
  assert.doesNotMatch(kept.body.output.find((o) => o.type === "function_call").arguments, /678958983623/);

  for (const command of [`cat ${root}/notes/03.txt`, `ls ${root}`, `mkdir -p ${root}/out/new`, "ls /usr/local/bin", "cat /private/tmp/other.txt"]) {
    assert.equal((await run(entry(command), body(false))).sent.length, 1, command);
  }
});

test("a streamed call with a shortened path never reaches the client", async () => {
  clearTextCooldowns();
  const root = "/private/tmp/work-501/s/678958983623/scratchpad/job";
  const entry = (command) => `<tool_call>${JSON.stringify({ name: "Bash", arguments: { command } })}</tool_call>`;
  const replies = [entry("cat /private/tmp/work-501/scratchpad/job/a.txt"), entry(`cat ${root}/a.txt`)];
  const res = await executeWebTextGeneration(JSON.stringify({ model: "gpt-6-luna", stream: true, tools: TOOLS, input: [user(`Read ${root}/a.txt`)] }), account, {
    worker: async (_, { onDelta }) => {
      const text = replies.shift();
      for (const part of text.match(/.{1,9}/gs)) onDelta(part);
      return { ok: true, text };
    },
  });
  const body = await res.text();
  assert.match(body, /678958983623/);
  assert.doesNotMatch(body, /work-501\/scratchpad/);
  assert.match(body, /response\.completed/);
});
