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
import { TOOLS } from "../service/tools.mjs";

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

async function fixture({ script = [], dispatch, limits, key = true } = {}) {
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
  const f = await fixture({
    script: [uses([use("toolu_a", "get_scene", { id: "1" })]), text("ok")],
    dispatch: async () => {
      throw Error(
        "ECONNREFUSED 127.0.0.1 C:\\Users\\me\\secret.json query{findScene}",
      );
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
  assert.equal(
    f.requests[1].messages[2].content[0].content,
    "Tool operation failed or denied.",
  );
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
    /propose_scene_changes \(outcome uncertain\)/,
  );
  assert.match(
    request.messages[0].content,
    /never repeat an operation whose outcome is uncertain/,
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
