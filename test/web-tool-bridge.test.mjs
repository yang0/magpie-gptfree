import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  INVALID_CALL_TOOL,
  buildToolCallItem,
  buildToolPreamble,
  buildToolReminder,
  createEscapeStripper,
  createToolBridge,
  createToolCallParser,
  normalizeToolChoice,
  normalizeToolSpecs,
  parseCall,
  shrinkToolResult,
} from "../lib/web-tool-bridge.mjs";

test("normalizeToolSpecs accepts Responses, Chat Completions and Anthropic tool shapes", () => {
  const specs = normalizeToolSpecs([
    {
      type: "function",
      name: "Bash",
      description: "Run a shell command",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
    {
      type: "function",
      function: { name: "Read", description: "Read a file", parameters: { type: "object", properties: { file_path: { type: "string" } } } },
    },
    { name: "Edit", description: "Edit a file", input_schema: { type: "object", properties: { file_path: { type: "string" } } } },
    { type: "web_search" },
    { type: "custom", name: "apply_patch", description: "Patch files" },
    { type: "local_shell" },
    {
      type: "namespace",
      name: "browser",
      tools: [{ type: "function", name: "click", description: "Click an element", parameters: { type: "object", properties: { selector: { type: "string" } } } }],
    },
  ]);

  assert.deepEqual(specs.map((s) => s.name), ["Bash", "Read", "Edit", "apply_patch", "local_shell", "browser__click"]);
  const click = specs.find((s) => s.name === "browser__click");
  assert.equal(click.clientName, "click");
  assert.equal(click.namespace, "browser");
  assert.equal(specs.find((s) => s.name === "apply_patch").kind, "custom");
  assert.equal(specs.find((s) => s.name === "apply_patch").parameters.properties.input.type, "string");
  assert.equal(specs.find((s) => s.name === "Edit").parameters.type, "object");
  assert.equal(specs.find((s) => s.name === "Bash").parameters.required[0], "command");
});

test("buildToolPreamble carries the convention, honesty rules and tool signatures", () => {
  const specs = normalizeToolSpecs([
    {
      type: "function",
      name: "Bash",
      description: "Run a shell command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" }, description: { type: "string" } },
        required: ["command"],
      },
    },
  ]);

  const text = buildToolPreamble(specs, { mode: "auto" }, { parallel: true });
  assert.match(text, /^Write the next AGENT entry/);
  assert.match(text, /<tool_call>\{"name":"<tool_name>","arguments":\{<json arguments>\}\}<\/tool_call>/);
  assert.match(text, /the harness writes the MACHINE entry, never you/);
  assert.match(text, /do not use any function, container or browsing of your own/);
  assert.match(text, /Bash/);
  assert.match(text, /"command"/);
  assert.match(text, /Several action blocks only if they do not depend on each other/);

  assert.match(buildToolPreamble(specs, { mode: "auto" }, { parallel: false }), /Exactly one action block per entry/);

  assert.match(buildToolReminder({ specs, choice: { mode: "forced", name: "Bash" } }), /must be an action with the name "Bash"/);
  assert.match(buildToolReminder({ specs, choice: { mode: "required" } }), /must be an action/);
  assert.doesNotMatch(buildToolReminder({ specs, choice: { mode: "auto" } }), /must be an action/);

  assert.equal(buildToolPreamble([], { mode: "auto" }), "");
});

test("buildToolPreamble degrades large toolsets to compact signatures", () => {
  const many = [];
  for (let i = 0; i < 60; i++) {
    many.push({
      type: "function",
      name: `tool_${i}`,
      description: `Tool number ${i} ` + "x".repeat(300),
      parameters: {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: 12 }, (_, k) => [`param_${k}`, { type: "string", description: "y".repeat(80) }]),
        ),
        required: ["param_0"],
      },
    });
  }
  const text = buildToolPreamble(normalizeToolSpecs(many), { mode: "auto" }, { parallel: true });
  assert.match(text, /- tool_0\(param_0!: string, param_1\?: string/);
  assert.ok(text.length < 40 * 1024);
});

test("createEscapeStripper removes Web renderer escape wrappers split across deltas", () => {
  const s = createEscapeStripper();
  let out = "";
  for (const d of ["<esc", "ape>", "<tool_call>", "x", "</tool_call>", "</esc", "ape>", " tail"]) {
    out += s.push(d);
  }
  out += s.end();
  assert.equal(out, "<tool_call>x</tool_call> tail");
});

test("createToolCallParser extracts a tool call split across deltas", () => {
  const p = createToolCallParser();
  const r1 = p.push("Let me check.\n<tool");
  assert.equal(r1.calls.length, 0);
  assert.equal(r1.text, "Let me check.\n");
  const r2 = p.push('_call>{"name":"Bash","arguments":{"command":"echo ');
  assert.equal(r2.calls.length, 0);
  const r3 = p.push('hi"}}</tool_call>');
  assert.equal(r3.text, "");
  assert.deepEqual(r3.calls, [{ name: "Bash", arguments: { command: "echo hi" } }]);
  const end = p.end();
  assert.equal(end.dropped, undefined);
  assert.equal(end.text, "");
});

test("createToolCallParser ignores close tags inside JSON strings and repairs invalid escapes", () => {
  const p = createToolCallParser();
  const r = p.push(
    '<tool_call>{"name":"Write","arguments":{"content":"x </tool_call> y","path":"C:\\Users\\a.txt"}}</tool_call>',
  );
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].arguments.content, "x </tool_call> y");
  assert.equal(r.calls[0].arguments.path, "C:\\Users\\a.txt");
});

test("createToolCallParser drops invalid JSON and salvages a complete object at end of stream", () => {
  const p = createToolCallParser();
  const r = p.push('<tool_call>{"name":"Bash","arguments":{oops}}</tool_call>');
  assert.equal(r.calls.length, 0);
  const end = p.end();
  assert.equal(end.dropped, "invalid");
  assert.equal(end.droppedName, "Bash");
  assert.equal(end.text, "");

  const p2 = createToolCallParser();
  p2.push('<tool_call>{"name":"Read","arguments":{"file_path":"/tmp/a.txt"}}');
  const e2 = p2.end();
  assert.equal(e2.calls.length, 1);
  assert.deepEqual(e2.calls[0], { name: "Read", arguments: { file_path: "/tmp/a.txt" } });

  // Prose that merely mentions the tag is flushed back as text.
  const p3 = createToolCallParser();
  const e3 = p3.push("I cannot use <tool_call> blocks in this reply.");
  assert.equal(e3.calls.length, 0);
  assert.equal(e3.text, "I cannot use ");
  const e3end = p3.end();
  assert.equal(e3end.dropped, undefined);
  assert.equal(e3end.text, "<tool_call> blocks in this reply.");
});

test("parseCall salvages a free-form input string with unescaped quotes", () => {
  // A custom tool call where the model wrote inner double quotes without
  // escaping them. The strict JSON candidates all fail; the input text must
  // still come through with every character intact.
  const input = 'const r = await tools.exec_command({cmd:"python3 - <<\'PY\'\\nprint(\\"hi\\")\\nPY",workdir:"/tmp/w",yield_time_ms:10000}); text(r.output);';
  const broken = `{"name":"exec","arguments":{"input":${JSON.stringify(input).replaceAll('\\"', '"')}}}`;
  assert.throws(() => JSON.parse(broken));
  const call = parseCall(broken);
  assert.ok(call);
  assert.equal(call.name, "exec");
  assert.deepEqual(call.arguments, { input });

  // Valid JSON still takes the strict path and keeps object arguments.
  const ok = parseCall('{"name":"Read","arguments":{"file_path":"/tmp/a.txt"}}');
  assert.deepEqual(ok, { name: "Read", arguments: { file_path: "/tmp/a.txt" } });

  // No `input` argument and no parseable JSON: nothing to salvage.
  assert.equal(parseCall('{"name":"Bash","arguments":{oops}}'), null);
});

test("parseCall recovers a call whose JSON object has one closing brace too many", () => {
  // Seen live from Codex CLI `exec`: valid JSON followed by a stray `}`.
  const inner = '{"name":"exec","arguments":{"input":"const r = await tools.exec_command({cmd:\\"cat data.csv\\",workdir:\\"/tmp/w\\"}); text(r.output);"}}}';
  assert.throws(() => JSON.parse(inner));
  const call = parseCall(inner);
  assert.ok(call);
  assert.equal(call.name, "exec");
  assert.deepEqual(call.arguments, { input: 'const r = await tools.exec_command({cmd:"cat data.csv",workdir:"/tmp/w"}); text(r.output);' });

  // Trailing prose after the object is also tolerated.
  const withProse = parseCall('{"name":"Read","arguments":{"file_path":"/tmp/a.txt"}} </tool_call>');
  assert.deepEqual(withProse, { name: "Read", arguments: { file_path: "/tmp/a.txt" } });
});

test("createToolBridge strips escape wrappers, maps names and stays inactive without tools", () => {
  const bridge = createToolBridge({
    tools: [{ type: "function", name: "Bash", parameters: { type: "object", properties: {} } }],
    toolChoice: "auto",
  });
  assert.equal(bridge.active, true);
  const a = bridge.push('<escape><tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call></escape>');
  assert.equal(a.text, "");
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0].name, "Bash");
  assert.deepEqual(a.calls[0].arguments, { command: "ls" });
  const end = bridge.end();
  assert.equal(end.text, "");
  assert.equal(end.calls.length, 0);

  const inactive = createToolBridge({ tools: [], toolChoice: "auto" });
  assert.equal(inactive.active, false);
  const b = inactive.push('<tool_call>{"name":"Bash"}</tool_call>');
  assert.equal(b.calls.length, 0);
  assert.equal(b.text, '<tool_call>{"name":"Bash"}</tool_call>');

  const none = createToolBridge({ tools: [{ type: "function", name: "Bash" }], toolChoice: "none" });
  assert.equal(none.active, false);

  // Unknown names pass through so the client can report the error to the model.
  const unknown = bridge.push('<tool_call>{"name":"Glob","arguments":{"pattern":"*"}}</tool_call>');
  assert.equal(unknown.calls[0].name, "Glob");
});

test("normalizeToolChoice understands Responses, Anthropic and Chat Completions shapes", () => {
  assert.deepEqual(normalizeToolChoice(undefined), { mode: "auto" });
  assert.deepEqual(normalizeToolChoice("auto"), { mode: "auto" });
  assert.deepEqual(normalizeToolChoice("none"), { mode: "none" });
  assert.deepEqual(normalizeToolChoice("required"), { mode: "required" });
  assert.deepEqual(normalizeToolChoice({ type: "any" }), { mode: "required" });
  assert.deepEqual(normalizeToolChoice({ type: "tool", name: "Bash" }), { mode: "forced", name: "Bash" });
  assert.deepEqual(normalizeToolChoice({ type: "function", name: "Read" }), { mode: "forced", name: "Read" });
  assert.deepEqual(normalizeToolChoice({ type: "function", function: { name: "Edit" } }), { mode: "forced", name: "Edit" });
  assert.deepEqual(
    normalizeToolChoice({ type: "allowed_tools", mode: "required", tools: [{ type: "function", name: "Bash" }] }),
    { mode: "required", allowed: new Set(["Bash"]) },
  );
});

test("buildToolCallItem produces function, custom and local_shell items", () => {
  const bash = normalizeToolSpecs([{ type: "function", name: "Bash" }])[0];
  const fn = buildToolCallItem({ name: "Bash", arguments: { command: "ls" }, spec: bash });
  assert.equal(fn.type, "function_call");
  assert.equal(fn.name, "Bash");
  assert.equal(fn.arguments, '{"command":"ls"}');
  assert.match(fn.call_id, /^call_/);
  assert.match(fn.id, /^fc_/);
  assert.equal(fn.status, "completed");

  const ns = normalizeToolSpecs([
    { type: "namespace", name: "browser", tools: [{ type: "function", name: "click", parameters: { type: "object", properties: {} } }] },
  ])[0];
  const flat = buildToolCallItem({ name: "browser__click", arguments: { selector: "#a" }, spec: ns });
  assert.equal(flat.name, "click");
  assert.equal(flat.namespace, "browser");
  assert.deepEqual(flat.encrypted_function_args, []);

  const custom = normalizeToolSpecs([{ type: "custom", name: "apply_patch" }])[0];
  const patch = buildToolCallItem({ name: "apply_patch", arguments: { input: "*** Begin Patch" }, spec: custom });
  assert.equal(patch.type, "custom_tool_call");
  assert.equal(patch.input, "*** Begin Patch");

  const shell = normalizeToolSpecs([{ type: "local_shell" }])[0];
  const sh = buildToolCallItem({ name: "local_shell", arguments: { command: ["ls", "-la"], workdir: "/tmp" }, spec: shell });
  assert.equal(sh.type, "local_shell_call");
  assert.deepEqual(sh.action, { type: "exec", command: ["ls", "-la"], workdir: "/tmp" });

  const invalid = buildToolCallItem({ name: INVALID_CALL_TOOL, arguments: { tool: "Bash", reason: "invalid" } });
  assert.equal(invalid.type, "function_call");
  assert.equal(invalid.name, "gptfree_invalid_tool_call");
});

test("shrinkToolResult keeps head and tail and explains the cut", () => {
  const small = shrinkToolResult("ok");
  assert.equal(small, "ok");
  const big = "A".repeat(30000) + "TAIL";
  const out = shrinkToolResult(big, 4096);
  assert.ok(out.length < big.length);
  assert.ok(out.startsWith("AAAA"));
  assert.ok(out.endsWith("TAIL"));
  assert.match(out, /middle omitted/);
});
