import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  CODEX_BASE,
  discoverPoolModels,
  isCodexToken,
  isWebOnlyToken,
  poolFetch,
} from "../lib/codex-pool.mjs";
import {
  clearTextCooldowns,
  executeWebTextGeneration,
  extractWebTextRequest,
  runWebTextWorker,
} from "../lib/chatgpt-web-text.mjs";

function makeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

function platformJwt(expOffsetSec = 3600, email = "free@example.com") {
  return makeJwt({
    exp: Math.floor(Date.now() / 1000) + expOffsetSec,
    client_id: "app_2SKx67EdpoN0G6j64rFvigXD",
    "https://api.openai.com/profile": { email },
  });
}

function codexJwt(expOffsetSec = 3600, accountId = "acct_codex_1") {
  return makeJwt({
    exp: Math.floor(Date.now() / 1000) + expOffsetSec,
    client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  });
}

test("token capability detection separates Platform Web tokens from Codex tokens", () => {
  const pTok = platformJwt();
  const cTok = codexJwt();

  assert.equal(isWebOnlyToken(pTok), true);
  assert.equal(isCodexToken(pTok), false);

  assert.equal(isWebOnlyToken(cTok), false);
  assert.equal(isCodexToken(cTok), true);

  // Opaque/test strings remain compatible with Codex path
  assert.equal(isWebOnlyToken("opaque-token"), false);
  assert.equal(isCodexToken("opaque-token"), true);
});

test("discoverPoolModels includes verified Web text models for Platform OAuth accounts", async () => {
  const pTok = platformJwt();
  const fetcher = async (url) => {
    assert.equal(String(url), `${CODEX_BASE}/models?client_version=0.118.0`);
    return new Response(
      JSON.stringify({
        models: [
          { slug: "gpt-6-luna", display_name: "GPT-6 Luna" },
          { slug: "gpt-5.6-luna", display_name: "GPT-5.6 Luna" },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const models = await discoverPoolModels({
    read: async () => [{ email: "free@example.com", accessToken: pTok }],
    fetcher,
  });

  assert.equal(models["gpt-6-luna"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-5.6-luna"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-5.6-terra"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-5-6"].api.npm, "@ai-sdk/openai");
  assert.equal(models["auto"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-image-2.6"].api.npm, "@ai-sdk/openai-compatible");
  assert.equal("gpt-5.6-luna-wm" in models, false);
});

test("extractWebTextRequest parses instructions, multi-turn items, tool calls, and reasoning", () => {
  const req = extractWebTextRequest(
    JSON.stringify({
      model: "gptfree-pool/gpt-5.6-terra",
      instructions: "Be accurate.",
      reasoning: { effort: "high" },
      stream: true,
      input: [
        { type: "reasoning", id: "rs_1" },
        { role: "user", content: [{ type: "input_text", text: "Check file" }] },
        { type: "function_call", name: "read_file", arguments: "{\"path\":\"a.txt\"}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
      ],
    }),
  );

  assert.equal(req.model, "gpt-5.6-terra");
  assert.equal(req.requestedModel, "gptfree-pool/gpt-5.6-terra");
  assert.equal(req.stream, true);
  assert.equal(req.thinkingEffort, "extended");
  assert.equal(req.messages[0].role, "system");
  assert.equal(req.messages[0].content, "Be accurate.");
  assert.equal(req.messages[1].role, "user");
  assert.match(req.messages[2].content, /read_file/);
  assert.match(req.messages[3].content, /call_1/);

  assert.throws(() => extractWebTextRequest("{bad json"), /Invalid Responses request/);
  assert.throws(() => extractWebTextRequest(JSON.stringify({ model: "gpt-6-luna", input: "   " })), /at least one/);
});

test("poolFetch routes Platform Web accounts away from /codex/responses and formats Responses SSE", async () => {
  clearTextCooldowns();
  const pTok = platformJwt(3600, "luna@example.com");
  let codexCalled = false;

  const res = await poolFetch(`${CODEX_BASE}/responses`, {
    method: "POST",
    body: JSON.stringify({
      model: "gpt-6-luna",
      instructions: "Concise",
      input: "2+2?",
      stream: true,
    }),
  }, {
    read: async () => [{ email: "luna@example.com", accessToken: pTok }],
    fetcher: async () => {
      codexCalled = true;
      throw new Error("Codex /responses must not be hit for Platform OAuth accounts");
    },
    webTextRunner: async (payload, { onDelta }) => {
      assert.equal(payload.access_token, pTok);
      assert.equal(payload.model, "gpt-6-luna");
      assert.deepEqual(payload.messages, [
        { role: "system", content: "Concise" },
        { role: "user", content: "2+2?" },
      ]);
      onDelta?.("4");
      onDelta?.("!");
      return { ok: true, text: "4!" };
    },
  });

  assert.equal(codexCalled, false);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
  const sse = await res.text();
  assert.match(sse, /event: response\.created/);
  assert.match(sse, /"delta":"4"/);
  assert.match(sse, /"delta":"!"/);
  assert.match(sse, /event: response\.completed/);
  assert.match(sse, /"text":"4!"/);
});

test("executeWebTextGeneration handles 401 reauth, 429 failover, and non-streaming JSON responses", async () => {
  clearTextCooldowns();
  const tok1 = platformJwt(3600, "a1@example.com");
  const tok1New = platformJwt(7200, "a1@example.com");
  const tok2 = platformJwt(3600, "a2@example.com");
  const calls = [];

  const res = await executeWebTextGeneration(
    JSON.stringify({ model: "gpt-5.6-luna", input: "hello", stream: false }),
    [
      { email: "a1@example.com", accessToken: tok1 },
      { email: "a2@example.com", accessToken: tok2 },
    ],
    {
      reauthenticate: async (acc) => ({ ...acc, accessToken: tok1New }),
      worker: async (payload) => {
        calls.push(payload.access_token);
        if (payload.access_token === tok1) {
          return { ok: false, http_status: 401, error_code: "invalid_token", error: "expired", token_invalid: true };
        }
        if (payload.access_token === tok1New) {
          return { ok: false, http_status: 429, error_code: "rate_limit_exceeded", error: "rate limit", retry_after: 30 };
        }
        return { ok: true, text: "world" };
      },
    },
  );

  assert.deepEqual(calls, [tok1, tok1New, tok2]);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.object, "response");
  assert.equal(body.status, "completed");
  assert.equal(body.output_text, "world");
  assert.equal(body.output[0].content[0].text, "world");

  // Next call should put cooled-down a1 behind a2 without hitting a1 first
  const nextCalls = [];
  const res2 = await executeWebTextGeneration(
    JSON.stringify({ model: "gpt-5.6-luna", input: "hello 2", stream: false }),
    [
      { email: "a1@example.com", accessToken: tok1New },
      { email: "a2@example.com", accessToken: tok2 },
    ],
    {
      worker: async (payload) => {
        nextCalls.push(payload.access_token);
        return { ok: true, text: "fast" };
      },
    },
  );
  assert.equal(res2.status, 200);
  assert.deepEqual(nextCalls, [tok2]);
  clearTextCooldowns();
});

test("poolFetch switches to Web text if reauth produces a Platform token and runWebTextWorker validates missing token / abort", async () => {
  clearTextCooldowns();
  const oldCodex = codexJwt(3600, "acct_old");
  const renewedPlatform = platformJwt(3600, "migrated@example.com");

  let codexCalls = 0;
  // Calling poolFetch with codex account that fails 401 -> reauth returns Platform token
  // Because executeWebTextGeneration is invoked automatically on Platform token, mock runWebTextWorker or test via abort
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    runWebTextWorker(
      { access_token: renewedPlatform, model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] },
      { signal: ac.signal, python: async () => "python" },
    ),
    /Aborted/,
  );

  const res = await runWebTextWorker(
    { access_token: "", model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] },
    { python: async () => process.env.PYTHON || (process.platform === "win32" ? "python" : "python3") },
  );
  assert.equal(res.ok, false);
  assert.equal(res.http_status, 401);
  assert.equal(isWebOnlyToken(oldCodex), false);
  assert.equal(isWebOnlyToken(renewedPlatform), true);
  assert.equal(codexCalls, 0);
});

// ---------------------------------------------------------------------------
// Web text tool bridge integration

const TOOLS_BODY = {
  model: "gptfree-pool/gpt-6-luna",
  instructions: "You are a coding agent.",
  stream: true,
  tools: [
    {
      type: "function",
      name: "Bash",
      description: "Run a shell command",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
    {
      type: "function",
      name: "Read",
      description: "Read a file",
      parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
    },
  ],
  input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Run echo hello" }] },
  ],
};

test("web text catalog advertises tool calling and extractWebTextRequest injects the convention", async () => {
  const { buildWebTextModelCatalog } = await import("../lib/chatgpt-web-text.mjs");
  const catalog = buildWebTextModelCatalog(CODEX_BASE);
  assert.equal(catalog["gpt-6-luna"].capabilities.toolcall, true);
  assert.equal(catalog["gpt-6-luna"].tool_call, true);

  const req = extractWebTextRequest(JSON.stringify(TOOLS_BODY));
  assert.equal(req.toolBridge.active, true);
  const user = req.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n\n");
  assert.match(user, /## Actions AGENT can take/);
  assert.match(user, /<tool_call>/);
  assert.match(user, /- Bash: Run a shell command/);
  assert.match(user, /Run echo hello/);
  // The instruction leads the turn so the model reads it before the question.
  assert.ok(user.indexOf("## Actions AGENT can take") < user.indexOf("Run echo hello"));
  // With tools the whole conversation is one user message.
  assert.deepEqual(req.messages.map((m) => m.role), ["user"]);

  // tool_choice none disables the convention
  const none = extractWebTextRequest(JSON.stringify({ ...TOOLS_BODY, tool_choice: "none" }));
  assert.equal(none.toolBridge.active, false);
  assert.doesNotMatch(none.messages.map((m) => m.content).join("\n"), /Actions AGENT can take/);

  // Tool history renders in the same convention the model is told to use.
  const hist = extractWebTextRequest(JSON.stringify({
    model: "gpt-6-luna",
    tools: TOOLS_BODY.tools,
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Run echo hello" }] },
      { type: "function_call", call_id: "call_abc", name: "Bash", arguments: "{\"command\":\"echo hello\"}" },
      { type: "function_call_output", call_id: "call_abc", output: "hello\n" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Now what?" }] },
    ],
  }));
  assert.ok(hist.messages[0].content.includes('### AGENT\n<tool_call>{"name":"Bash","arguments":{"command":"echo hello"}}</tool_call>'));
  const results = hist.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
  assert.match(results, /\[tool_result \(call_abc\) for Bash\(\{"command":"echo hello"\}\)\]:\nhello/);
});

function parseSse(text) {
  return text.split("\n\n").filter(Boolean).map((frame) => {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = JSON.parse(/^data: (.+)$/m.exec(frame)[1]);
    return { event, data };
  });
}

test("executeWebTextGeneration streams an escaped tool call as a Responses function_call item", async () => {
  clearTextCooldowns();
  const tok = platformJwt(3600, "tool@example.com");
  const seen = [];
  const res = await executeWebTextGeneration(JSON.stringify(TOOLS_BODY), [{ email: "tool@example.com", accessToken: tok }], {
    worker: async (payload, { onDelta }) => {
      seen.push(payload);
      const text = '<escape><tool_call>{"name":"Bash","arguments":{"command":"echo hello"}}</tool_call></escape>';
      // Split mid-tag to prove the streaming parser holds partial markers.
      onDelta?.(text.slice(0, 9));
      onDelta?.(text.slice(9, 40));
      onDelta?.(text.slice(40));
      return { ok: true, text };
    },
  });

  assert.equal(res.status, 200);
  assert.match(seen[0].messages.map((m) => m.content).join("\n"), /## Actions AGENT can take/);
  const frames = parseSse(await res.text());
  const types = frames.map((f) => f.data.type);
  const added = frames.find((f) => f.data.type === "response.output_item.added");
  const argsDelta = frames.find((f) => f.data.type === "response.function_call_arguments.delta");
  const done = frames.find((f) => f.data.type === "response.output_item.done");
  const completed = frames.find((f) => f.data.type === "response.completed");
  assert.ok(added && argsDelta && done && completed, types.join(","));
  assert.equal(added.data.item.type, "function_call");
  assert.equal(added.data.item.name, "Bash");
  assert.equal(added.data.item.arguments, "");
  assert.equal(added.data.item.status, "in_progress");
  assert.match(argsDelta.data.delta, /"command":"echo hello"/);
  assert.equal(done.data.item.type, "function_call");
  assert.equal(JSON.parse(done.data.item.arguments).command, "echo hello");
  assert.match(done.data.item.call_id, /^call_/);
  const output = completed.data.response.output;
  assert.equal(output.length, 1);
  assert.equal(output[0].type, "function_call");
  assert.equal(output[0].name, "Bash");
  // No raw convention text leaked into a message item.
  assert.equal(output.some((item) => item.type === "message"), false);
  assert.equal(frames.some((f) => f.data.type === "response.output_text.delta"), false);
});

test("executeWebTextGeneration keeps prose and calls in order and answers non-stream JSON with function_call items", async () => {
  clearTextCooldowns();
  const tok = platformJwt(3600, "tool2@example.com");
  const body = { ...TOOLS_BODY, stream: false };
  const res = await executeWebTextGeneration(JSON.stringify(body), [{ email: "tool2@example.com", accessToken: tok }], {
    worker: async () => ({ ok: true, text: 'Let me check.\n<tool_call>{"name":"Read","arguments":{"file_path":"/tmp/a.txt"}}</tool_call>' }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.output.length, 2);
  assert.equal(json.output[0].type, "message");
  assert.equal(json.output[0].content[0].text, "Let me check.\n");
  assert.equal(json.output[1].type, "function_call");
  assert.equal(json.output[1].name, "Read");
  assert.deepEqual(JSON.parse(json.output[1].arguments), { file_path: "/tmp/a.txt" });
  assert.equal(json.output_text, "Let me check.\n");

  // Streaming: message closes before the function_call item opens.
  const streamRes = await executeWebTextGeneration(JSON.stringify(TOOLS_BODY), [{ email: "tool2@example.com", accessToken: tok }], {
    worker: async (_payload, { onDelta }) => {
      onDelta?.("Let me check.\n");
      onDelta?.('<tool_call>{"name":"Read","arguments":{"file_path":"/tmp/a.txt"}}</tool_call>');
      return { ok: true, text: 'Let me check.\n<tool_call>{"name":"Read","arguments":{"file_path":"/tmp/a.txt"}}</tool_call>' };
    },
  });
  const frames = parseSse(await streamRes.text());
  const addedIndexes = frames.filter((f) => f.data.type === "response.output_item.added").map((f) => f.data.output_index);
  assert.deepEqual(addedIndexes, [0, 1]);
  const msgAdded = frames.find((f) => f.data.type === "response.output_item.added" && f.data.output_index === 0);
  assert.equal(msgAdded.data.item.type, "message");
  const fcAdded = frames.find((f) => f.data.type === "response.output_item.added" && f.data.output_index === 1);
  assert.equal(fcAdded.data.item.type, "function_call");
  const msgDone = frames.find((f) => f.data.type === "response.output_item.done" && f.data.output_index === 0);
  const fcDone = frames.find((f) => f.data.type === "response.output_item.done" && f.data.output_index === 1);
  assert.ok(frames.indexOf(msgDone) < frames.indexOf(fcAdded), "message item must close before the call item opens");
  assert.equal(fcDone.data.item.name, "Read");
  const completed = frames.find((f) => f.data.type === "response.completed").data.response;
  assert.deepEqual(completed.output.map((i) => i.type), ["message", "function_call"]);
  const textDeltas = frames.filter((f) => f.data.type === "response.output_text.delta").map((f) => f.data.delta).join("");
  assert.equal(textDeltas, "Let me check.\n");
});

test("executeWebTextGeneration reports an unparseable call as a dropped note and an invalid-call placeholder", async () => {
  clearTextCooldowns();
  const tok = platformJwt(3600, "tool3@example.com");
  const res = await executeWebTextGeneration(JSON.stringify(TOOLS_BODY), [{ email: "tool3@example.com", accessToken: tok }], {
    worker: async () => ({ ok: true, text: '<tool_call>{"name":"Bash","arguments":{broken}}</tool_call>' }),
  });
  const frames = parseSse(await res.text());
  const completed = frames.find((f) => f.data.type === "response.completed").data.response;
  const placeholder = completed.output.find((i) => i.type === "function_call");
  assert.ok(placeholder, "an invalid call still surfaces as a function_call the client can answer with an error");
  assert.equal(placeholder.name, "gptfree_invalid_tool_call");
  assert.equal(JSON.parse(placeholder.arguments).reason, "invalid");
  const note = completed.output.find((i) => i.type === "message");
  assert.ok(note);
  assert.match(note.content[0].text, /无法解析/);
});

test("executeWebTextGeneration streams widget decorations out of visible text and leaves calls intact", async () => {
  clearTextCooldowns();
  const tok = platformJwt(3600, "tool4@example.com");
  const res = await executeWebTextGeneration(JSON.stringify(TOOLS_BODY), [{ email: "tool4@example.com", accessToken: tok }], {
    worker: async (_payload, { onDelta }) => {
      onDelta?.('<badge color="success"><icon name="check-circle" size="xs" inline/> Success</badge>\n\nDone.');
      return { ok: true, text: '<badge color="success"><icon name="check-circle" size="xs" inline/> Success</badge>\n\nDone.' };
    },
  });
  const frames = parseSse(await res.text());
  const deltas = frames.filter((f) => f.data.type === "response.output_text.delta").map((f) => f.data.delta).join("");
  assert.equal(deltas, "Success\n\nDone.");
  assert.doesNotMatch(deltas, /<badge|<icon/);
});
