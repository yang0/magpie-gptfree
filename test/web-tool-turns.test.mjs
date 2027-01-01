// Regression tests for multi-turn tool use over the Web text channel.
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { clearTextCooldowns, executeWebTextGeneration, extractWebTextRequest } from "../lib/chatgpt-web-text.mjs";
import { WEB_CONTEXT_BUDGET, cutText, estimateTokens, fitSegments } from "../lib/web-context-budget.mjs";
import { createToolBridge, composeTranscript, createToolCallParser, parseCall, renderFunctionCall, replyProblem } from "../lib/web-tool-bridge.mjs";

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const token = `${b64({ alg: "none" })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600, email: "t@example.com", aud: ["https://api.openai.com/v1"] })}.x`;
const account = [{ email: "t@example.com", accessToken: token }];
const TOOLS = [
  { type: "function", name: "Bash", description: "Run a shell command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  { type: "function", name: "Read", description: "Read a file", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
];
const user = (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const call = (id, command) => ({ type: "function_call", call_id: id, name: "Bash", arguments: JSON.stringify({ command }) });
const result = (id, output) => ({ type: "function_call_output", call_id: id, output });
const block = (command) => `<tool_call>${JSON.stringify({ name: "Bash", arguments: { command } })}</tool_call>`;
const extract = (body) => extractWebTextRequest(JSON.stringify({ model: "gpt-6-luna", tools: TOOLS, ...body }));
const everything = (req) => req.messages.map((m) => m.content).join("\n");
const total = (req) => req.messages.reduce((n, m) => n + estimateTokens(m.content), 0);

const run = async (replies, body = {}) => {
  clearTextCooldowns();
  const queue = [...replies];
  const seen = { attempts: 0, aborted: false, efforts: [] };
  const res = await executeWebTextGeneration(
    JSON.stringify({ model: "gpt-6-luna", stream: true, tools: TOOLS, input: [user("go")], ...body }),
    account,
    {
      worker: async (payload, { onDelta, signal }) => {
        seen.attempts++;
        seen.efforts.push(payload.thinking_effort);
        const reply = queue.shift();
        const deltas = Array.isArray(reply) ? reply : [reply];
        let text = "";
        for (const d of deltas) {
          if (signal.aborted) { seen.aborted = true; throw Object.assign(new Error("Aborted"), { name: "AbortError" }); }
          if (typeof d === "object") return d;
          text += d;
          onDelta?.(d);
          await new Promise((r) => setImmediate(r));
        }
        return { ok: true, text };
      },
    },
  );
  const raw = await res.text();
  await new Promise((r) => setTimeout(r, 20));
  if (body.stream === false) return { ...seen, res, response: JSON.parse(raw) };
  const events = raw.split("\n\n").filter(Boolean).map((f) => JSON.parse(/^data: (.+)$/m.exec(f)[1]));
  return { ...seen, res, events, response: events.find((e) => e.type === "response.completed")?.response };
};

test("reasoning effort is sent under the names the Web endpoint accepts", () => {
  const effort = (e) => extract({ input: "hi", reasoning: { effort: e } }).thinkingEffort;
  assert.deepEqual(["low", "medium", "high", "xhigh", "max", "none", "minimal", "bogus"].map(effort),
    ["min", "standard", "extended", "max", "max", "", "", ""]);
  // Not given: the API default with tools, the endpoint's own without.
  assert.equal(extract({ input: "hi" }).thinkingEffort, "standard");
  assert.equal(extract({ input: "hi", tools: [] }).thinkingEffort, "");
});

test("with tools the conversation is one message: actions, instructions, transcript, what to write", () => {
  const req = extract({
    instructions: "SYSTEM-MARK",
    input: [user("Fix the bug"), { type: "message", role: "assistant", content: [{ type: "output_text", text: "Looking." }] }, call("c1", "ls"), result("c1", "a.py")],
  });
  assert.equal(req.messages.length, 1);
  assert.equal(req.messages[0].role, "user");
  const text = req.messages[0].content;
  const at = ["## Actions AGENT can take", "## Instructions AGENT follows\nSYSTEM-MARK", "## Transcript\n### USER\nFix the bug",
    "### AGENT\nLooking.", "<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"ls\"}}", "### MACHINE\n[tool_result (c1)", "## Your task"].map((m) => text.indexOf(m));
  assert.ok(at.every((v, i) => v >= 0 && (!i || v > at[i - 1])), at.join());
});

test("a finished earlier turn is replayed as a final answer, a pending one is not", () => {
  const said = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  const text = everything(extract({ input: [user("a"), said("All done."), user("b"), said("Checking."), call("c1", "ls"), result("c1", "x")] }));
  assert.match(text, /### AGENT\n<final_answer>All done\.<\/final_answer>/);
  assert.match(text, /### AGENT\nChecking\.\n\n<tool_call>/);
});

test("requests without tools keep separate messages", () => {
  const req = extract({ tools: [], instructions: "SYS", input: [user("hi")] });
  assert.deepEqual(req.messages.map((m) => m.role), ["system", "user"]);
  assert.doesNotMatch(everything(req), /AGENT/);
});

test("past calls are replayed in the format the model has to write", () => {
  const text = everything(extract({ input: [user("x"), call("c1", 'echo "a"\n'), result("c1", "a")] }));
  const parser = createToolCallParser();
  assert.deepEqual(parser.push(text.slice(text.indexOf("## Transcript"))).calls, [{ name: "Bash", arguments: { command: 'echo "a"\n' } }]);
});

test("parallel results name the call they belong to", () => {
  const text = everything(extract({ input: [user("x"), call("c1", "cat a"), call("c2", "cat b"), result("c2", "B"), result("c1", "A")] }));
  assert.match(text, /\[tool_result \(c2\) for Bash\(\{"command":"cat b"\}\)\]:\nB/);
  assert.match(text, /\[tool_result \(c1\) for Bash\(\{"command":"cat a"\}\)\]:\nA/);
});

test("structured, image and empty tool output stay readable", () => {
  const text = everything(extract({ input: [
    user("x"), call("c1", "a"), result("c1", [{ type: "input_text", text: "line1\nline2" }, { type: "input_image", image_url: "data:x" }]),
    call("c2", "b"), result("c2", ""),
  ] }));
  assert.match(text, /line1\nline2\n\[image output/);
  assert.match(text, /\(the tool finished without output\)/);
});

test("a long session fits the window and keeps the task, the rules and the latest result", () => {
  const input = [user("TASK-MARK: sum the files. RULE-MARK: never touch protected/.")];
  for (let i = 0; i < 80; i++) input.push(call(`c${i}`, `cat part${i}`), result(`c${i}`, `result-${i} ` + "2026-01-01T00:00:00 id=123456 ok\n".repeat(120)));
  const req = extract({ instructions: "SYSTEM-MARK " + "Follow the style guide. ".repeat(1500), input });
  const text = everything(req);
  assert.ok(total(req) <= WEB_CONTEXT_BUDGET, `${total(req)} tokens`);
  for (const mark of ["SYSTEM-MARK", "TASK-MARK", "RULE-MARK", "result-79 "]) assert.ok(text.includes(mark), mark);
  assert.match(text, /earlier tool call\(s\) and their results were removed/);
  // The task is restated after the results as well.
  assert.ok(text.lastIndexOf("TASK-MARK") > text.indexOf("result-79 "));
  // Every remaining call is still valid.
  for (const m of text.matchAll(/^<tool_call>(\{"name":"Bash".*?)<\/tool_call>/gm)) assert.ok(parseCall(m[1]));
});

test("injected project files are shortened before the user's own request", () => {
  const req = extract({ input: [{ role: "user", content: [
    { type: "input_text", text: `<system-reminder>${"背景资料说明。".repeat(6000)}</system-reminder>` },
    { type: "input_text", text: "REQUEST-START " + "detail ".repeat(1500) + "REQUEST-END" },
  ] }] });
  const text = everything(req);
  assert.ok(total(req) <= WEB_CONTEXT_BUDGET);
  assert.ok(text.includes("REQUEST-START " + "detail ".repeat(1500) + "REQUEST-END"));
});

test("a single oversized request still fits", () => {
  const req = extract({ input: [user("HEAD " + "x1 ".repeat(200000) + " TAIL")] });
  assert.ok(total(req) <= WEB_CONTEXT_BUDGET + 50, `${total(req)}`);
  assert.match(everything(req), /HEAD[\s\S]*TAIL/);
});

test("shortened calls stay valid JSON and cuts never split a surrogate pair", () => {
  const out = renderFunctionCall({ name: "Write", arguments: JSON.stringify({ path: "a", content: "x y\n".repeat(5000) }) }, 200);
  assert.ok(estimateTokens(out) <= 260);
  assert.equal(parseCall(out.slice("<tool_call>".length, -"</tool_call>".length)).arguments.path, "a");
  assert.ok(cutText("😀".repeat(3000), 101).isWellFormed());
});

test("text after a call is discarded, the turn ends there and the worker is stopped", async () => {
  const r = await run([["Checking.\n", block("ls"), "\n", "The tests pass. FINISHED", " more", " more"]]);
  assert.deepEqual(r.response.output.map((i) => i.type), ["message", "function_call"]);
  assert.equal(r.response.output_text, "Checking.\n");
  assert.equal(r.aborted, true);
  assert.equal(r.events.at(-1).type, "response.completed");
});

test("adjacent calls are all kept; calls after prose are not", async () => {
  const both = await run([[block("a"), "\n\n", block("b")]]);
  assert.deepEqual(both.response.output.map((i) => JSON.parse(i.arguments).command), ["a", "b"]);
  const guess = await run([[block("a"), "\nIt printed 3, so now:\n", block("b")]]);
  assert.deepEqual(guess.response.output.map((i) => JSON.parse(i.arguments).command), ["a"]);
});

test("parallel_tool_calls:false yields one call", async () => {
  const r = await run([`${block("a")}\n${block("b")}`], { parallel_tool_calls: false });
  assert.equal(r.response.output.length, 1);
});

test("an empty reply or a lone malformed call is asked for again", async () => {
  for (const stream of [true, false]) {
    const empty = await run(["", block("ls")], { stream });
    assert.equal(empty.attempts, 2);
    assert.equal(empty.response.output[0].type, "function_call");
  }
  const broken = await run(['<tool_call>{"name":"Bash","arguments":{broken}}</tool_call>', block("ls")]);
  assert.equal(broken.attempts, 2);
  assert.equal(broken.response.output[0].name, "Bash");
  const never = await run(["", "", "", ""]);
  assert.equal(never.attempts, 4);
  assert.equal(never.response.status, "completed");
});

test("a reply without streaming keeps the placeholder for a malformed call", async () => {
  const bad = 'Trying.\n<tool_call>{"name":"Bash","arguments":{broken}}</tool_call>';
  const r = await run([bad, bad, bad, bad], { stream: false });
  assert.deepEqual(r.response.output.map((i) => i.type), ["message", "function_call"]);
  assert.equal(r.response.output[1].name, "gptfree_invalid_tool_call");
});

test("an upstream error after a complete call does not lose the call", async () => {
  const r = await run([[block("ls"), { ok: false, http_status: 502, error: "cut" }]]);
  assert.equal(r.events.some((e) => e.type === "error"), false);
  assert.equal(r.response.output[0].type, "function_call");
});

test("each upstream attempt starts with a clean parser", () => {
  const bridge = createToolBridge({ tools: TOOLS });
  bridge.push("<tool_call>{\"name\":");
  assert.equal(bridge.fresh().push(block("ls")).calls.length, 1);
});

const outText = (r) => r.response.output.filter((i) => i.type === "message").map((i) => i.content[0].text).join("");

test("a final answer reaches the client without its tags, also when they are split", async () => {
  const r = await run([["<fin", "al_answer>All tests ", "pass.</final_", "answer>\nextra"]]);
  assert.equal(r.attempts, 1);
  assert.equal(outText(r), "All tests pass.\nextra");
  assert.equal(outText(await run(["<escape><final_answer>Done.</final_answer></escape>"], { stream: false })), "Done.");
  assert.equal(outText(await run(["<final_answer>No closing tag"])), "No closing tag");
});

test("a progress note or a claim of missing tools is asked for again and never shown", async () => {
  for (const bad of [
    "I will inspect the files next.",
    "<final_answer>I can't access the workspace because no tool interface is available.</final_answer>",
    "<final_answer>The actual file contents are not included in the transcript.</final_answer>",
    "<final_answer>当前无法访问工作目录，任务尚未完成。</final_answer>",
    "<final_answer></final_answer>",
  ]) {
    for (const stream of [true, false]) {
      const r = await run([bad, block("ls")], { stream });
      assert.equal(r.attempts, 2, bad);
      assert.deepEqual(r.response.output.map((i) => i.type), ["function_call"], bad);
      assert.doesNotMatch(JSON.stringify(r.events ?? r.response), /inspect|interface|transcript|无法/);
    }
  }
});

test("a genuine answer is accepted at once", () => {
  for (const text of ["Fixed the comparison in pricing.py; all 4 tests pass.", "The sum is 42.", "已修复，4 个测试全部通过。", "Port 8080 was in use, so I moved the server to 8081."]) {
    assert.equal(replyProblem({ text, answered: true }), "", text);
  }
});

test("the last try is passed on, so the client always gets an answer", async () => {
  const r = await run(Array(4).fill("<final_answer>I cannot access the machine.</final_answer>"));
  assert.equal(r.attempts, 4);
  assert.equal(outText(r), "I cannot access the machine.");
});

test("a message the endpoint calls too long is sent again smaller", async () => {
  const sizes = [];
  clearTextCooldowns();
  const res = await executeWebTextGeneration(JSON.stringify({ model: "gpt-6-luna", stream: false, tools: TOOLS, input: [user("START " + "word ".repeat(60000))] }), account, {
    worker: async ({ messages }) => {
      sizes.push(messages[0].content.length);
      return sizes.length < 3 ? { ok: false, http_status: 502, error: "你提交的消息过长，请编辑后重新发送。" } : { ok: true, text: block("ls") };
    },
  });
  assert.equal(res.status, 200);
  assert.ok(sizes[0] > sizes[1] && sizes[1] > sizes[2], sizes.join());
});

test("calls to a tool declared inside a scripting tool are put into the script", () => {
  const exec = { type: "function", name: "exec", parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
    description: "Run JS\n```ts\ndeclare const tools: { exec_command(args: {\n cmd: string;\n}): Promise<unknown>; };\n```\n```ts\ndeclare const tools: { apply_patch(input: string): Promise<unknown>; };\n```" };
  const one = (name, args) => createToolBridge({ tools: [exec] }).push(`<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`).calls[0];
  const input = (name, args) => { const c = one(name, args); assert.equal(c.name, "exec"); return c.arguments.input; };
  assert.equal(input("exec_command", { cmd: "ls" }), 'text(await tools.exec_command({"cmd":"ls"}));');
  assert.equal(input("exec", { cmd: "ls", workdir: "/w" }), 'text(await tools.exec_command({"cmd":"ls","workdir":"/w"}));');
  assert.equal(input("apply_patch", { patch: "*** Begin" }), 'text(await tools.apply_patch("*** Begin"));');
  assert.equal(input("exec", { code: "text(1)" }), "text(1)");
  assert.equal(input("exec", { input: "text(2)" }), "text(2)");
  assert.equal(one("unknown_tool", { a: 1 }).name, "unknown_tool");
});

test("the end of a longer tool turn is checked once against the request", async () => {
  const input = [user("Do it, then log each step."), ...[1, 2, 3].flatMap((i) => [call(`c${i}`, `step${i}`), result(`c${i}`, "ok")])];
  const done = "<final_answer>All logged.</final_answer>";
  const open = await run([done, block("echo 3 >> log")], { input });
  assert.equal(open.attempts, 2);
  assert.deepEqual(open.response.output.map((i) => i.type), ["function_call"]);
  // A weak check waves wrong values through, so it gets the highest effort.
  assert.deepEqual(open.efforts, ["standard", "max"]);
  const closed = await run([done, "<final_answer>Everything is logged.</final_answer>"], { input });
  assert.equal(closed.attempts, 2);
  assert.equal(outText(closed), "Everything is logged.");
  assert.equal((await run([done], { input: input.slice(0, 5) })).attempts, 1);
  assert.equal((await run([block("x")], { input })).attempts, 1);
});

test("the entry is asked for with whole values, in the rules and where the task ends", () => {
  // Behind a client's long instructions the model shortened names it had to copy.
  const text = extract({ instructions: "S", input: [user("Write [ab-12] down"), call("c1", "ls"), result("c1", "x")] }).messages[0].content;
  const rules = text.slice(0, text.indexOf("## Actions AGENT can take"));
  const end = text.slice(text.lastIndexOf("Write the next AGENT entry now"));
  for (const part of [rules, end]) assert.match(part, /whole.*never only a part of one\./);
});

test("shortening history never separates parallel calls from their results", () => {
  const segments = () => {
    const out = [{ role: "user", kind: "user", text: "TASK" }];
    for (let t = 0; t < 30; t++) {
      for (const n of [1, 2, 3]) out.push({ role: "assistant", kind: "call", text: `CALL ${t}.${n} ${"c ".repeat(40)}` });
      for (const n of [3, 1, 2]) out.push({ role: "user", kind: "result", text: `RESULT ${t}.${n} ${"r ".repeat(60)}` });
    }
    return out;
  };
  for (let budget = 1200; budget < 7000; budget += 97) {
    const left = fitSegments(segments(), budget);
    const ids = (kind) => left.filter((s) => s.kind === kind).map((s) => s.text.split(" ")[1]).sort();
    assert.deepEqual(ids("call"), ids("result"), `budget ${budget}`);
    assert.ok(ids("result").includes("29.2"));
  }
});

test("a reply stored as several messages is one final answer", () => {
  const text = composeTranscript([{ kind: "user", text: "a" }, { kind: "assistant", text: "one" }, { kind: "assistant", text: "two" }, { kind: "user", text: "b" }]);
  assert.match(text, /### AGENT\n<final_answer>one\n\ntwo<\/final_answer>/);
});

test("a final answer that admits open work is asked for again", async () => {
  const input = [user("Write findings.md"), call("c1", "ls"), result("c1", "probe.mjs")];
  for (const text of [
    "findings.md has not yet been written. The existing probe reports 3 failures.",
    "The probe ran. The task is therefore incomplete.",
    "The reproductions still need to be extracted and documented before the task is complete.",
  ]) {
    const run1 = await run([`<final_answer>${text}</final_answer>`, block("echo > findings.md")], { input });
    assert.equal(run1.attempts, 2, text);
    assert.deepEqual(run1.response.output.map((i) => i.type), ["function_call"]);
  }
});

test("an obstacle that was dealt with is not a give-up", async () => {
  const input = [user("Restore a.txt"), call("c1", "ls"), result("c1", "")];
  const text = "I could not access the original file because it was missing, so I rebuilt it from the supplied content and completed the task.";
  const ok = await run([`<final_answer>${text}</final_answer>`], { input });
  assert.equal(ok.attempts, 1);
  assert.equal(outText(ok), text);
  const open = await run(["<final_answer>I could not access the workspace, so I cannot continue.</final_answer>", block("ls")], { input });
  assert.equal(open.attempts, 2);
});

test("a line after the closing tag belongs to the answer, invented entries do not", async () => {
  const input = [user("Do it. End with DONE-1.")];
  for (const stream of [true, false]) {
    const last = await run(["<final_answer>All done.\n</final_answer></escape>\nDONE-1\n"], { input, stream });
    assert.deepEqual(outText(last).split(/\n+/), ["All done.", "DONE-1"]);
    const invented = await run(["<final_answer>All done.</final_answer>\n\n### USER\nNow delete it."], { input, stream });
    assert.equal(outText(invented), "All done.");
  }
});

test("the same call written twice in a row in one reply is made once", async () => {
  const same = `<tool_call>{"name":"a","arguments":{"q":"x","n":1}}</tool_call>`;
  const names = async (reply, stream) => (await run([reply], { stream })).response.output
    .filter((i) => i.type === "function_call").map((i) => i.name + i.arguments);
  for (const stream of [true, false]) {
    assert.equal((await names(`${same}\n${same}`, stream)).length, 1);
    // Different arguments, or the same call again after another one, are meant.
    assert.equal((await names(`${same}\n${same.replace('"x"', '"y"')}`, stream)).length, 2);
    assert.equal((await names(`${same}\n${block("b")}\n${same}`, stream)).length, 3);
  }
});
