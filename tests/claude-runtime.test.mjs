import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProviderError } from "../service/anthropic-api.mjs";
import {
  ClaudeRuntime,
  anthropicTools,
  chooseDefaultModel,
} from "../service/claude-runtime.mjs";
import { ClaudeCredential } from "../service/claude-credential.mjs";
import { Store } from "../service/store.mjs";
import { TOOLS, READ_ONLY_TOOLS } from "../service/tools.mjs";

const KEY = "sk-ant-fixture-SECRET-0123456789abcdef";
const MODELS = [
  {
    id: "claude-opus-new",
    name: "Opus New",
    lifecycle: "active",
    line: "opus",
    createdAt: "2026-09-01",
    maxTokens: 128000,
  },
  {
    id: "claude-opus-old",
    name: "Opus Old",
    lifecycle: "active",
    line: "opus",
    createdAt: "2026-01-01",
  },
  {
    id: "claude-sonnet",
    name: "Sonnet",
    lifecycle: "deprecated",
    line: "sonnet",
    createdAt: "2026-10-01",
  },
];
const CATALOG = [
  {
    type: "function",
    name: "get_scene",
    description: "Read",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "propose_scene_changes",
    description: "Preview",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
];
const text = (value) => ({
  content: [{ type: "text", text: value }],
  stopReason: "end_turn",
  invalidToolUseIds: new Set(),
});
const uses = (blocks, invalid = []) => ({
  content: blocks,
  stopReason: "tool_use",
  invalidToolUseIds: new Set(invalid),
});
const use = (id, name, input = {}) => ({ type: "tool_use", id, name, input });

async function fixture({
  script = [],
  dispatch,
  limits,
  key = true,
  readOnly,
} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-claude-"));
  const store = new Store(dir);
  if (key)
    await fs.writeFile(
      path.join(dir, "anthropic-credential.json"),
      JSON.stringify({ schema: 1, protection: "plain", value: KEY }),
    );
  const requests = [],
    dispatched = [];
  const api = {
    models: MODELS,
    async listModels({ key }) {
      assert.equal(key, KEY);
      if (this.listError) throw new ProviderError(this.listError);
      return this.models;
    },
    async streamMessage({ key, body, signal, onText }) {
      assert.equal(key, KEY);
      requests.push(structuredClone(body));
      const step = script.shift();
      const value =
        typeof step === "function" ? await step(body, signal) : step;
      if (value instanceof Error) throw value;
      for (const block of value.content)
        if (block.type === "text") onText(0, block.text);
      return value;
    },
  };
  const make = () => {
    const events = [];
    const runtime = new ClaudeRuntime({
      store,
      credential: new ClaudeCredential(store),
      api,
      limits,
      readOnly,
      dispatch: async (p) => {
        dispatched.push(p);
        return dispatch ? dispatch(p) : { ok: p.arguments };
      },
    });
    runtime.on("notification", (m) => events.push(m));
    const done = () =>
      new Promise((resolve) => {
        const on = (m) => {
          if (m.method !== "turn/completed") return;
          runtime.off("notification", on);
          resolve(m.params.turn);
        };
        runtime.on("notification", on);
      });
    return { runtime, events, done };
  };
  return { dir, store, api, requests, dispatched, script, make };
}

test("Stash tools convert to Anthropic client tools without altering their schemas", () => {
  const converted = anthropicTools(TOOLS);
  assert.equal(converted.length, TOOLS.length);
  for (const [i, tool] of converted.entries()) {
    assert.deepEqual(Object.keys(tool), [
      "name",
      "description",
      "input_schema",
    ]);
    assert.equal(tool.name, TOOLS[i].name);
    assert.deepEqual(tool.input_schema, TOOLS[i].inputSchema);
    assert.notEqual(
      tool.input_schema,
      TOOLS[i].inputSchema,
      "copied, not shared",
    );
  }
  assert.ok(
    !JSON.stringify(converted).match(
      /web_search|code_execution|computer_|bash_/,
    ),
  );
});

test("default model comes from discovered lifecycle data, not list position", () => {
  assert.equal(chooseDefaultModel(MODELS), "claude-opus-new");
  assert.equal(chooseDefaultModel([MODELS[2], MODELS[1]]), "claude-opus-old");
  assert.equal(chooseDefaultModel([MODELS[2]]), "claude-sonnet");
  assert.equal(chooseDefaultModel([]), null);
});

test("readiness: missing key, invalid key, unreachable API and recovery", async () => {
  const none = await fixture({ key: false });
  const a = none.make().runtime;
  await a.start();
  assert.equal(a.state, "not_configured");
  assert.equal(a.snapshot().configured, false);
  await assert.rejects(
    a.create({ model: "claude-opus-new", tools: CATALOG, toolSchema: 10 }),
    /CLAUDE_NOT_CONFIGURED/,
  );
  const f = await fixture();
  f.api.listError = "CLAUDE_AUTH_FAILED";
  const b = f.make().runtime;
  await b.start();
  assert.equal(b.state, "authentication_failed");
  assert.equal(b.snapshot().error, "CLAUDE_AUTH_FAILED");
  f.api.listError = "CLAUDE_UNREACHABLE";
  await b.refresh({ force: true });
  assert.equal(b.state, "unavailable");
  await assert.rejects(
    b.create({ model: "claude-opus-new", tools: CATALOG, toolSchema: 10 }),
    /CLAUDE_UNAVAILABLE/,
  );
  f.api.listError = null;
  const snapshot = await b.refresh({ force: true });
  assert.equal(snapshot.state, "ready");
  assert.equal(snapshot.defaultModel, "claude-opus-new");
  assert.deepEqual(Object.keys(snapshot.models[0]), [
    "id",
    "name",
    "lifecycle",
    "retiresAt",
  ]);
  assert.ok(!JSON.stringify(snapshot).includes("SECRET"));
  await assert.rejects(
    b.create({ model: "claude-retired", tools: CATALOG, toolSchema: 10 }),
    /CLAUDE_MODEL_UNAVAILABLE/,
  );
});

test("tool loop: dispatch, result mapping, errors and continuation in one conversation", async () => {
  const first = uses(
    [
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "text", text: "Checking. " },
      use("toolu_a", "get_scene", { id: "1" }),
      use("toolu_b", "get_scene", { id: "2" }),
      use("toolu_c", "not_in_catalog", {}),
      use("toolu_d", "get_scene", {}),
    ],
    ["toolu_d"],
  );
  const f = await fixture({
    script: [first, text("Done.")],
    dispatch: async (p) => {
      if (p.arguments.id === "2") throw Error("SCENE_NOT_FOUND");
      return { id: p.arguments.id, title: "fixture" };
    },
  });
  const { runtime, events, done } = f.make();
  await runtime.start();
  const { id } = await runtime.create({
    model: "claude-opus-new",
    tools: CATALOG,
    toolSchema: 10,
  });
  assert.match(id, /^claude-[0-9a-f-]{36}$/);
  const finished = done();
  const started = await runtime.turn(id, "inspect scene 1");
  const turn = await finished;
  assert.equal(turn.id, started.turn.id);
  assert.equal(turn.status, "completed");
  // Only catalog tools with valid arguments reach the dispatcher, serially.
  assert.deepEqual(
    f.dispatched.map((p) => [
      p.threadId,
      p.turnId,
      p.callId,
      p.tool,
      p.arguments,
    ]),
    [
      [id, turn.id, "toolu_a", "get_scene", { id: "1" }],
      [id, turn.id, "toolu_b", "get_scene", { id: "2" }],
    ],
  );
  const [one, two] = f.requests;
  assert.equal(one.model, "claude-opus-new");
  assert.equal(one.max_tokens, 32000);
  assert.match(one.system, /^You are Stash AI, a library-only assistant/);
  assert.deepEqual(
    one.tools.map((t) => t.name),
    ["get_scene", "propose_scene_changes"],
  );
  assert.deepEqual(one.messages, [
    { role: "user", content: "inspect scene 1" },
  ]);
  // Assistant content returns unchanged, then one user message with every result.
  assert.deepEqual(two.messages[1], {
    role: "assistant",
    content: first.content,
  });
  assert.deepEqual(two.messages[2], {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "toolu_a",
        content: JSON.stringify({ id: "1", title: "fixture" }),
      },
      {
        type: "tool_result",
        tool_use_id: "toolu_b",
        content: "SCENE_NOT_FOUND",
        is_error: true,
      },
      {
        type: "tool_result",
        tool_use_id: "toolu_c",
        content: "Tool operation failed or denied.",
        is_error: true,
      },
      {
        type: "tool_result",
        tool_use_id: "toolu_d",
        content: "INVALID_INPUT",
        is_error: true,
      },
    ],
  });
  const methods = events.map((m) => m.method);
  assert.deepEqual(methods.filter((m) => m === "turn/completed").length, 1);
  assert.equal(methods[0], "turn/started");
  const deltas = events.filter((m) => m.method === "item/agentMessage/delta");
  assert.deepEqual(
    deltas.map((m) => m.params.delta),
    ["Checking. ", "Done."],
  );
  assert.notEqual(deltas[0].params.itemId, deltas[1].params.itemId);
  assert.deepEqual(
    turn.items.map((i) => i.phase),
    ["commentary", "final"],
  );
  assert.equal(turn.items[1].id, deltas[1].params.itemId);
  const saved = JSON.parse(
    await fs.readFile(path.join(f.dir, "claude-history", id + ".json"), "utf8"),
  );
  assert.deepEqual(
    saved.turns[0].tools.map((t) => t.state),
    ["completed", "failed", "not_dispatched", "not_dispatched"],
  );
  assert.ok(!JSON.stringify(saved).includes("SECRET"));
});

test("internal tool failures are never shown to the model", async () => {
  const internal =
    "ECONNREFUSED 127.0.0.1 C:\\Users\\me\\secret.json query{findScene}";
  for (const readOnly of [() => true, () => false]) {
    const f = await fixture({
      script: [uses([use("toolu_a", "get_scene", { id: "1" })]), text("ok")],
      readOnly,
      dispatch: async () => {
        throw Error(internal);
      },
    });
    const { runtime, done } = f.make();
    await runtime.start();
    const { id } = await runtime.create({
      model: "claude-opus-new",
      tools: CATALOG,
      toolSchema: 10,
    });
    const finished = done();
    await runtime.turn(id, "go");
    await finished;
    const result = f.requests[1].messages[2].content[0];
    assert.equal(result.is_error, true);
    assert.doesNotMatch(result.content, /ECONNREFUSED|secret|findScene|127\.0/);
    assert.ok(
      !(
        await fs.readFile(
          path.join(f.dir, "claude-history", id + ".json"),
          "utf8",
        )
      ).includes("ECONNREFUSED"),
    );
  }
});

test("tool-call and model-iteration budgets are bounded", async () => {
  const loop = () =>
    uses([
      use("toolu_x", "get_scene", { id: "1" }),
      use("toolu_y", "get_scene", { id: "1" }),
    ]);
  const f = await fixture({
    script: [loop(), loop(), loop(), loop()],
    limits: { iterations: 3, toolCalls: 3 },
  });
  const { runtime, done } = f.make();
  await runtime.start();
  const { id } = await runtime.create({
    model: "claude-opus-new",
    tools: CATALOG,
    toolSchema: 10,
  });
  const finished = done();
  await runtime.turn(id, "loop");
  const turn = await finished;
  assert.equal(turn.status, "failed");
  assert.equal(turn.error, "CLAUDE_TOOL_LIMIT");
  assert.equal(f.requests.length, 3);
  assert.equal(f.dispatched.length, 3);
  assert.equal(
    f.requests[2].messages.at(-1).content[1].content,
    "Tool call limit reached for this request.",
  );
});

test("failed and unusual stops are failures, not completions", async () => {
  const cases = [
    [new ProviderError("CLAUDE_RATE_LIMITED"), "CLAUDE_RATE_LIMITED"],
    [
      new ProviderError("CLAUDE_STREAM_INTERRUPTED"),
      "CLAUDE_STREAM_INTERRUPTED",
    ],
    [{ ...text("cut off"), stopReason: "max_tokens" }, "CLAUDE_MAX_TOKENS"],
    [{ ...text("no"), stopReason: "refusal" }, "CLAUDE_REFUSED"],
    [
      { ...text("x"), stopReason: "model_context_window_exceeded" },
      "CLAUDE_CONTEXT_EXHAUSTED",
    ],
    [{ ...text("x"), stopReason: "tool_use" }, "CLAUDE_UNEXPECTED_RESPONSE"],
    [{ ...text("x"), stopReason: "pause_turn" }, "CLAUDE_UNEXPECTED_RESPONSE"],
    [
      { content: [], stopReason: "end_turn", invalidToolUseIds: new Set() },
      "CLAUDE_UNEXPECTED_RESPONSE",
    ],
    [Error("raw internal " + KEY), "CLAUDE_UNAVAILABLE"],
  ];
  const f = await fixture({ script: cases.map((c) => c[0]) });
  const { runtime, events, done } = f.make();
  await runtime.start();
  const { id } = await runtime.create({
    model: "claude-opus-new",
    tools: CATALOG,
    toolSchema: 10,
  });
  for (const [, code] of cases) {
    const finished = done();
    await runtime.turn(id, "try");
    const turn = await finished;
    assert.equal(turn.status, "failed");
    assert.equal(turn.error, code);
    assert.ok(!turn.items.some((i) => i.phase === "final"));
    assert.equal(
      runtime.active.size,
      0,
      "a failure never leaves the turn occupied",
    );
  }
  assert.ok(!JSON.stringify(events).includes("SECRET"));
  // Failed turns are not sent back; the next request carries an explicit note.
  f.script.push(text("fresh"));
  const finished = done();
  await runtime.turn(id, "again");
  assert.equal((await finished).status, "completed");
  const last = f.requests.at(-1);
  assert.equal(last.messages.length, 1);
  assert.match(
    last.messages[0].content,
    /^\[Stash AI system note, not written by the user\]/,
  );
  assert.match(last.messages[0].content, /again$/);
  const history = await runtime.read(id);
  assert.equal(
    history.turns.at(-1).text,
    "again",
    "the note is not shown as user text",
  );
});

test("cancellation interrupts the turn, stops further tools and never completes it", async () => {
  let release;
  const f = await fixture({
    script: [
      uses([
        use("toolu_a", "get_scene", { id: "1" }),
        use("toolu_b", "get_scene", { id: "2" }),
      ]),
    ],
    dispatch: () =>
      new Promise((resolve) => (release = () => resolve({ ok: true }))),
  });
  const { runtime, done } = f.make();
  await runtime.start();
  const { id } = await runtime.create({
    model: "claude-opus-new",
    tools: CATALOG,
    toolSchema: 10,
  });
  const finished = done();
  const { turn } = await runtime.turn(id, "go");
  await assert.rejects(runtime.turn(id, "second"), /BUSY/);
  while (!release) await new Promise((r) => setTimeout(r, 2));
  assert.deepEqual(await runtime.interrupt(id, "other-turn"), {
    alreadyFinished: true,
  });
  assert.deepEqual(await runtime.interrupt(id, turn.id), { interrupted: true });
  release();
  const result = await finished;
  assert.equal(result.status, "interrupted");
  assert.equal(f.dispatched.length, 1, "the second tool was never dispatched");
  assert.equal(f.requests.length, 1);
  const saved = await runtime.read(id);
  assert.deepEqual(
    saved.turns[0].tools.map((t) => t.state),
    ["completed", "not_dispatched"],
  );
});

test("transcripts survive restart and continue the same conversation", async () => {
  const first = uses([use("toolu_a", "get_scene", { id: "1" })]);
  const f = await fixture({
    script: [first, text("Answer one."), text("Answer two.")],
  });
  let { runtime, done } = f.make();
  await runtime.start();
  const { id } = await runtime.create({
    model: "claude-opus-old",
    tools: CATALOG,
    toolSchema: 10,
  });
  let finished = done();
  await runtime.turn(id, "first question");
  await finished;
  await runtime.close();
  ({ runtime, done } = f.make());
  await runtime.start();
  assert.equal(runtime.threads.has(id), false);
  await assert.rejects(runtime.turn(id, "x"), /THREAD_DENIED/);
  await runtime.resume(id);
  const restored = await runtime.read(id);
  assert.equal(restored.model, "claude-opus-old");
  assert.deepEqual(
    restored.turns[0].items.map((i) => i.text),
    ["Answer one."],
  );
  finished = done();
  await runtime.turn(id, "second question");
  await finished;
  const request = f.requests.at(-1);
  assert.equal(request.model, "claude-opus-old", "model identity is pinned");
  assert.deepEqual(
    request.messages.map((m) => m.role),
    ["user", "assistant", "user", "assistant", "user"],
  );
  assert.deepEqual(request.messages[1].content, first.content);
  assert.equal(request.messages[2].content[0].tool_use_id, "toolu_a");
  assert.equal(request.messages[4].content, "second question");
  assert.equal(f.dispatched.length, 1);
});

test("a process stop during dispatch is recorded as uncertain and never replayed", async () => {
  const f = await fixture({ script: [text("Recovered answer.")] });
  let { runtime } = f.make();
  await runtime.start();
  const { id } = await runtime.create({
    model: "claude-opus-new",
    tools: CATALOG,
    toolSchema: 10,
  });
  // The exact state on disk if the companion died after the write-ahead record.
  const file = path.join(f.dir, "claude-history", id + ".json");
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  saved.turns.push({
    id: "crashed-turn",
    status: "running",
    startedAt: 1,
    text: "apply it",
    messages: [
      { role: "user", content: "apply it" },
      {
        role: "assistant",
        content: [use("toolu_a", "propose_scene_changes", { sceneIds: ["1"] })],
      },
    ],
    items: [],
    tools: [
      { id: "toolu_a", name: "propose_scene_changes", state: "dispatching" },
    ],
  });
  await fs.writeFile(file, JSON.stringify(saved));
  let done;
  ({ runtime, done } = f.make());
  await runtime.start();
  const restored = await runtime.read(id);
  assert.equal(restored.turns[0].status, "interrupted");
  assert.equal(restored.turns[0].error, "COMPANION_STOPPED");
  assert.equal(restored.turns[0].tools[0].state, "uncertain");
  assert.equal(
    JSON.parse(await fs.readFile(file, "utf8")).turns[0].status,
    "interrupted",
  );
  const finished = done();
  await runtime.turn(id, "what happened?");
  assert.equal((await finished).status, "completed");
  assert.equal(
    f.dispatched.length,
    0,
    "the uncertain call was not dispatched again",
  );
  const request = f.requests.at(-1);
  assert.equal(
    request.messages.length,
    1,
    "the interrupted exchange is not replayed",
  );
  assert.match(
    request.messages[0].content,
    /propose_scene_changes: outcome uncertain, needs reconciliation/,
  );
  assert.match(
    request.messages[0].content,
    /never repeat an operation that completed or whose outcome is uncertain/,
  );
});

test("corrupt, missing or foreign transcripts fail safely and are preserved", async () => {
  const f = await fixture();
  const { runtime } = f.make();
  await runtime.start();
  const { id } = await runtime.create({
    model: "claude-opus-new",
    tools: CATALOG,
    toolSchema: 10,
  });
  const file = path.join(f.dir, "claude-history", id + ".json");
  for (const bad of [
    "{ truncated",
    JSON.stringify({ schema: 1, id: "claude-other" }),
    JSON.stringify({
      schema: 1,
      id,
      model: "m",
      toolSchema: 10,
      tools: [],
      turns: [{ id: "t", status: "done" }],
    }),
  ]) {
    await fs.writeFile(file, bad);
    const fresh = f.make().runtime;
    await fresh.start();
    await assert.rejects(fresh.resume(id), /CLAUDE_HISTORY_CORRUPT/);
    assert.equal(
      await fs.readFile(file, "utf8"),
      bad,
      "left in place for recovery",
    );
  }
  const fresh = f.make().runtime;
  await fresh.start();
  await assert.rejects(
    fresh.resume("claude-00000000-0000-4000-8000-000000000000"),
    /CLAUDE_HISTORY_MISSING/,
  );
  for (const id of ["../conversations", "legacy-thread", "claude-..\\..\\x"])
    await assert.rejects(fresh.resume(id), /THREAD_DENIED/);
});

// ---- 0.13.1: execution outcome is separate from result delivery ----------

const file = (f, id) => path.join(f.dir, "claude-history", id + ".json");
const disk = async (f, id) =>
  JSON.parse(await fs.readFile(file(f, id), "utf8"));
// Fails chosen history writes, counted from the first write after arming.
function failWrites(runtime, when) {
  const original = runtime.history.save.bind(runtime.history);
  let count = 0;
  runtime.history.save = async (transcript) => {
    count++;
    if (when(count)) throw Error("EIO: disk write failed at C:\\private\\path");
    return original(transcript);
  };
  return () => count;
}
async function started(f) {
  const made = f.make();
  await made.runtime.start();
  const { id } = await made.runtime.create({
    model: "claude-opus-new",
    tools: CATALOG,
    toolSchema: 10,
  });
  return { ...made, id };
}
// Every tool_use must be answered by a tool_result in the next user message.
function assertValidSequence(messages) {
  for (const [i, m] of messages.entries()) {
    if (i === 0) assert.equal(m.role, "user");
    else assert.notEqual(m.role, messages[i - 1].role, "roles alternate");
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    const ids = m.content.filter((b) => b.type === "tool_use").map((b) => b.id);
    if (!ids.length) continue;
    const next = messages[i + 1];
    assert.ok(next && next.role === "user" && Array.isArray(next.content));
    assert.deepEqual(
      next.content.map((b) => [b.type, b.tool_use_id]),
      ids.map((id) => ["tool_result", id]),
    );
  }
}

test("every catalog tool is classified as read-only or able to have an effect", () => {
  const names = TOOLS.map((t) => t.name);
  for (const name of READ_ONLY_TOOLS) assert.ok(names.includes(name), name);
  assert.deepEqual(
    names.filter((n) => !READ_ONLY_TOOLS.includes(n)).sort(),
    [
      "get_change_status",
      "prepare_scene_tag_cleanup",
      "present_scene_results",
      "preview_descriptor_update",
      "propose_scene_changes",
      "request_review_decision",
      "resume_scene_tag_audit",
      "start_scene_tag_audit",
    ],
    "a new tool must be classified deliberately; unlisted means it may have an effect",
  );
});

test("a rejected dispatch is 'failed' only when nothing can have happened", async () => {
  const errors = {
    1: "ONE_PROPOSAL_PER_TURN", // known refusal before any effect
    2: "TOOL_DENIED",
    3: "socket hang up", // outcome unknown
    4: "STATE_CORRUPT",
  };
  const f = await fixture({
    script: [
      uses([
        use("toolu_1", "propose_scene_changes", { n: "1" }),
        use("toolu_2", "propose_scene_changes", { n: "2" }),
        use("toolu_3", "propose_scene_changes", { n: "3" }),
        use("toolu_4", "propose_scene_changes", { n: "4" }),
        use("toolu_5", "get_scene", { id: "3" }),
      ]),
      text("done"),
    ],
    readOnly: (name) => name === "get_scene",
    dispatch: async (p) => {
      throw Error(errors[p.arguments.n] || "socket hang up");
    },
  });
  const { runtime, done, id } = await started(f);
  const finished = done();
  await runtime.turn(id, "go");
  assert.equal((await finished).status, "completed");
  const saved = await disk(f, id);
  assert.deepEqual(
    saved.turns[0].tools.map((t) => [t.state, t.error, t.delivered]),
    [
      ["failed", undefined, true],
      ["failed", undefined, true],
      ["uncertain", "OUTCOME_UNCERTAIN", true],
      ["uncertain", "OUTCOME_UNCERTAIN", true],
      ["failed", undefined, true], // a pure read cannot have changed anything
    ],
  );
  const results = f.requests[1].messages[2].content;
  assert.equal(results[0].content, "ONE_PROPOSAL_PER_TURN");
  assert.equal(results[1].content, "Tool operation failed or denied.");
  for (const r of [results[2], results[3]]) {
    assert.match(r.content, /outcome of this operation is uncertain/);
    assert.match(r.content, /Do not repeat it/);
    assert.equal(r.is_error, true);
  }
  assert.equal(results[4].content, "Tool operation failed or denied.");
  assert.equal(f.dispatched.length, 5, "each call dispatched exactly once");
  assertValidSequence(f.requests[1].messages);
});

test("case A: a failed intent write means Stash is never called", async () => {
  const f = await fixture({
    script: [
      uses([use("toolu_a", "propose_scene_changes", { sceneIds: ["1"] })]),
    ],
  });
  const { runtime, done, id } = await started(f);
  // Writes in a turn: 1 turn start, 2 journal, 3 dispatch intent.
  failWrites(runtime, (n) => n === 3);
  const finished = done();
  await runtime.turn(id, "apply");
  const turn = await finished;
  assert.equal(turn.status, "failed");
  assert.equal(turn.error, "STATE_WRITE_FAILED");
  assert.equal(f.dispatched.length, 0);
  const saved = await disk(f, id);
  assert.deepEqual(
    saved.turns[0].tools.map((t) => t.state),
    ["not_dispatched"],
  );
  assert.ok(!JSON.stringify(saved).includes("EIO"));
});

test("case B: a stop after the intent write recovers as uncertain", async () => {
  let snapshot;
  const f = await fixture({
    script: [
      uses([use("toolu_a", "propose_scene_changes", { sceneIds: ["1"] })]),
      text("x"),
    ],
  });
  const { runtime, done, id } = await started(f);
  const original = runtime.dispatch;
  runtime.dispatch = async (p) => {
    snapshot = await fs.readFile(file(f, id), "utf8"); // disk at the moment of dispatch
    return original(p);
  };
  const finished = done();
  await runtime.turn(id, "apply");
  await finished;
  assert.deepEqual(
    JSON.parse(snapshot).turns[0].tools.map((t) => t.state),
    ["dispatching"],
  );
  await fs.writeFile(file(f, id), snapshot); // the process died right there
  const restarted = f.make().runtime;
  await restarted.start();
  const restored = await restarted.read(id);
  assert.equal(restored.turns[0].status, "interrupted");
  assert.deepEqual(
    restored.turns[0].tools.map((t) => t.state),
    ["uncertain"],
  );
  assert.equal(f.dispatched.length, 1, "recovery dispatched nothing");
});

test("case C: an executed operation is never reported as failed when its result cannot be prepared", async () => {
  const circular = {};
  circular.self = circular;
  const values = {
    big: { n: 10n },
    circular,
    huge: { text: "x".repeat(5000) },
    fn: () => 1,
  };
  const f = await fixture({
    script: [
      uses([
        use("toolu_1", "propose_scene_changes", { v: "big" }),
        use("toolu_2", "propose_scene_changes", { v: "circular" }),
        use("toolu_3", "propose_scene_changes", { v: "huge" }),
        use("toolu_4", "propose_scene_changes", { v: "fn" }),
        use("toolu_5", "propose_scene_changes", { v: "ok" }),
      ]),
      text("Reported."),
    ],
    limits: { toolResultBytes: 1000 },
    dispatch: async (p) => values[p.arguments.v] ?? { id: "proposal-1" },
  });
  const { runtime, done, id } = await started(f);
  const finished = done();
  await runtime.turn(id, "apply");
  assert.equal((await finished).status, "completed");
  assert.equal(f.dispatched.length, 5, "nothing was retried");
  const saved = await disk(f, id);
  assert.deepEqual(
    saved.turns[0].tools.map((t) => [t.state, t.error]),
    [
      ["completed_result_unavailable", "RESULT_UNSERIALIZABLE"],
      ["completed_result_unavailable", "RESULT_UNSERIALIZABLE"],
      ["completed_result_unavailable", "RESULT_TOO_LARGE"],
      ["completed_result_unavailable", "RESULT_UNSERIALIZABLE"],
      ["completed", undefined],
    ],
  );
  const results = f.requests[1].messages[2].content;
  for (const r of results.slice(0, 4)) {
    assert.match(
      r.content,
      /This operation completed, but its result could not be returned/,
    );
    assert.match(r.content, /It did NOT fail\. Do not repeat it/);
    assert.equal(r.is_error, undefined, "not presented as a failure");
  }
  assert.equal(results[4].content, JSON.stringify({ id: "proposal-1" }));
  assertValidSequence(f.requests[1].messages);
  assert.match(
    (await runtime.read(id)).turns[0].tools[0].state,
    /^completed_result_unavailable$/,
  );
});

test("cases C/D: a history write failure after a successful dispatch never causes a retry", async () => {
  // D: the outcome write succeeds, the combined tool_result message does not.
  let f = await fixture({
    script: [
      uses([use("toolu_a", "propose_scene_changes", { sceneIds: ["1"] })]),
      text("never"),
    ],
    dispatch: async () => ({ id: "proposal-7" }),
  });
  let { runtime, done, id } = await started(f);
  // 1 start, 2 journal, 3 intent, 4 outcome+result, 5 combined message.
  failWrites(runtime, (n) => n === 5);
  let finished = done();
  await runtime.turn(id, "apply");
  let turn = await finished;
  assert.equal(turn.status, "failed");
  assert.equal(turn.error, "STATE_WRITE_FAILED");
  assert.equal(f.dispatched.length, 1);
  assert.equal(
    f.requests.length,
    1,
    "the model was not asked to continue on unsaved state",
  );
  let saved = await disk(f, id);
  assert.equal(saved.turns[0].tools[0].state, "completed");
  assert.ok(
    saved.turns[0].tools[0].delivered || saved.turns[0].tools[0].result,
  );
  // Restart: completed stays completed, and is not replayed.
  let again = f.make();
  await again.runtime.start();
  assert.equal(
    (await again.runtime.read(id)).turns[0].tools[0].state,
    "completed",
  );
  f.script.length = 0;
  f.script.push(text("Checked."));
  finished = again.done();
  await again.runtime.turn(id, "what happened?");
  assert.equal((await finished).status, "completed");
  assert.equal(f.dispatched.length, 1);
  assert.match(
    f.requests.at(-1).messages[0].content,
    /propose_scene_changes: completed/,
  );
  assert.equal(f.requests.at(-1).messages.length, 1);

  // C: the outcome write itself fails, and so does every later write.
  f = await fixture({
    script: [
      uses([use("toolu_a", "propose_scene_changes", { sceneIds: ["1"] })]),
      text("never"),
    ],
    dispatch: async () => ({ id: "proposal-8" }),
  });
  ({ runtime, done, id } = await started(f));
  failWrites(runtime, (n) => n >= 4);
  finished = done();
  await runtime.turn(id, "apply");
  turn = await finished;
  assert.equal(turn.status, "failed");
  assert.equal(turn.error, "STATE_WRITE_FAILED");
  assert.equal(f.dispatched.length, 1);
  assert.equal(
    (await runtime.read(id)).turns[0].tools[0].state,
    "completed",
    "in memory the executed operation is not relabelled as failed",
  );
  saved = await disk(f, id);
  assert.equal(
    saved.turns[0].tools[0].state,
    "dispatching",
    "only the intent reached the disk",
  );
  again = f.make();
  await again.runtime.start();
  const restored = await again.runtime.read(id);
  assert.equal(restored.turns[0].status, "interrupted");
  assert.equal(
    restored.turns[0].tools[0].state,
    "uncertain",
    "an unrecorded outcome is uncertain, never 'failed' or 'not run'",
  );
  f.script.length = 0;
  f.script.push(text("Checked."));
  finished = again.done();
  await again.runtime.turn(id, "status?");
  await finished;
  assert.equal(f.dispatched.length, 1);
  assert.match(
    f.requests.at(-1).messages[0].content,
    /propose_scene_changes: outcome uncertain, needs reconciliation/,
  );
});

test("a stop between the calls of one batch leaves an exact, non-replayable record", async () => {
  let snapshot;
  const f = await fixture({
    script: [
      uses([
        use("toolu_1", "get_scene", { id: "1" }),
        use("toolu_2", "propose_scene_changes", { sceneIds: ["1"] }),
        use("toolu_3", "propose_scene_changes", { sceneIds: ["2"] }),
      ]),
      text("x"),
    ],
  });
  const { runtime, done, id } = await started(f);
  const original = runtime.dispatch;
  runtime.dispatch = async (p) => {
    if (p.callId === "toolu_2")
      snapshot = await fs.readFile(file(f, id), "utf8");
    return original(p);
  };
  let finished = done();
  await runtime.turn(id, "apply both");
  await finished;
  await fs.writeFile(file(f, id), snapshot); // stopped during the second call
  const dispatchedBefore = f.dispatched.length;
  const again = f.make();
  await again.runtime.start();
  const restored = await again.runtime.read(id);
  assert.equal(restored.turns[0].status, "interrupted");
  assert.deepEqual(
    restored.turns[0].tools.map((t) => [t.name, t.state]),
    [
      ["get_scene", "completed"],
      ["propose_scene_changes", "uncertain"],
      ["propose_scene_changes", "not_dispatched"],
    ],
  );
  assert.equal(
    restored.turns[0].tools[0].result.content,
    JSON.stringify({ ok: { id: "1" } }),
    "a recorded result is kept, not discarded",
  );
  // No tool_result message was invented for the unfinished batch.
  assert.deepEqual(
    restored.turns[0].messages.map((m) => m.role),
    ["user", "assistant"],
  );
  // A later request cannot replay it, and the model is told exactly what is known.
  f.script.length = 0;
  f.script.push(text("I will check the status first."));
  finished = again.done();
  await again.runtime.turn(id, "please continue where you left off");
  assert.equal((await finished).status, "completed");
  assert.equal(
    f.dispatched.length,
    dispatchedBefore,
    "nothing was dispatched by recovery",
  );
  const request = f.requests.at(-1);
  assert.equal(request.messages.length, 1);
  assertValidSequence(request.messages);
  const note = request.messages[0].content;
  assert.match(
    note,
    /get_scene: completed; propose_scene_changes: outcome uncertain, needs reconciliation; propose_scene_changes: not attempted/,
  );
  assert.match(note, /A missing result is not evidence that nothing happened/);
  assert.match(note, /it approves and authorizes nothing/);
  assert.doesNotMatch(
    note,
    /"ok"/,
    "stored results are not injected through the note",
  );
  // The note is sent once; the following turn is an ordinary continuation.
  f.script.push(text("Next."));
  finished = again.done();
  await again.runtime.turn(id, "thanks");
  await finished;
  const next = f.requests.at(-1).messages;
  assertValidSequence(next);
  assert.equal(
    next.filter(
      (m) => typeof m.content === "string" && m.content.includes("system note"),
    ).length,
    1,
  );
});

test("case E: a completed multi-tool turn is a valid sequence and its journal is settled", async () => {
  const f = await fixture({
    script: [
      uses([
        use("toolu_1", "get_scene", { id: "1" }),
        use("toolu_2", "get_scene", { id: "2" }),
      ]),
      uses([use("toolu_3", "propose_scene_changes", { sceneIds: ["1"] })]),
      text("All done."),
      text("Follow-up."),
    ],
  });
  const { runtime, done, id } = await started(f);
  let finished = done();
  await runtime.turn(id, "do it");
  assert.equal((await finished).status, "completed");
  const saved = await disk(f, id);
  assert.deepEqual(
    saved.turns[0].tools.map((t) => [t.state, t.delivered, "result" in t]),
    [
      ["completed", true, false],
      ["completed", true, false],
      ["completed", true, false],
    ],
    "each result lives once, in the saved tool_result message",
  );
  assertValidSequence(saved.turns[0].messages);
  finished = done();
  await runtime.turn(id, "and then?");
  await finished;
  assertValidSequence(f.requests.at(-1).messages);
  assert.equal(f.requests.at(-1).messages.length, 7);
});

test("transcripts reject malformed journal records", async () => {
  const f = await fixture();
  const { runtime, id } = await started(f);
  const base = await disk(f, id);
  const turn = (tool) => ({
    id: "t1",
    status: "interrupted",
    startedAt: 1,
    text: "x",
    messages: [{ role: "user", content: "x" }],
    items: [],
    tools: [tool],
  });
  const ok = {
    id: "toolu_a",
    name: "get_scene",
    state: "completed_result_unavailable",
    error: "RESULT_TOO_LARGE",
    delivered: true,
  };
  await fs.writeFile(
    file(f, id),
    JSON.stringify({ ...base, turns: [turn(ok)] }),
  );
  let fresh = f.make().runtime;
  await fresh.start();
  assert.equal(
    (await fresh.read(id)).turns[0].tools[0].state,
    "completed_result_unavailable",
  );
  for (const bad of [
    { ...ok, state: "done" },
    { ...ok, error: "lower case detail C:\\path" },
    { ...ok, result: { content: 5 } },
    { ...ok, result: { content: "x", extra: true } },
    { ...ok, delivered: "yes" },
    { ...ok, unexpected: 1 },
  ]) {
    await fs.writeFile(
      file(f, id),
      JSON.stringify({ ...base, turns: [turn(bad)] }),
    );
    fresh = f.make().runtime;
    await fresh.start();
    await assert.rejects(fresh.resume(id), /CLAUDE_HISTORY_CORRUPT/);
  }
});

test("unknown and retired lifecycles are never a default or a usable model", async () => {
  const models = [
    {
      id: "m-unknown",
      lifecycle: "unknown",
      line: "opus",
      createdAt: "2027-01-01",
    },
    {
      id: "m-retired",
      lifecycle: "retired",
      line: "opus",
      createdAt: "2027-02-01",
    },
    {
      id: "m-deprecated",
      lifecycle: "deprecated",
      line: "sonnet",
      createdAt: "2025-01-01",
    },
    {
      id: "m-active",
      lifecycle: "active",
      line: "haiku",
      createdAt: "2024-01-01",
    },
  ];
  assert.equal(chooseDefaultModel(models), "m-active");
  assert.equal(chooseDefaultModel(models.slice(0, 3)), "m-deprecated");
  assert.equal(chooseDefaultModel(models.slice(0, 2)), null);
  assert.equal(chooseDefaultModel([models[0]]), null);
  const f = await fixture();
  f.api.models = models;
  const runtime = f.make().runtime;
  await runtime.start();
  assert.equal(runtime.snapshot().defaultModel, "m-active");
  assert.equal(runtime.usable("m-active"), true);
  assert.equal(runtime.usable("m-deprecated"), true);
  for (const id of ["m-unknown", "m-retired", "m-absent"]) {
    assert.equal(runtime.usable(id), false);
    await assert.rejects(
      runtime.create({ model: id, tools: CATALOG, toolSchema: 10 }),
      /CLAUDE_MODEL_UNAVAILABLE/,
    );
  }
  assert.equal(
    runtime.snapshot().models.find((m) => m.id === "m-unknown").lifecycle,
    "unknown",
    "reported honestly, not relabelled as active",
  );
});
