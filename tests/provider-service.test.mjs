import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { createService } from "../service/main.mjs";
import { ClaudeRuntime } from "../service/claude-runtime.mjs";
import { ClaudeCredential } from "../service/claude-credential.mjs";
import { ProviderError } from "../service/anthropic-api.mjs";

const KEY = "sk-ant-fixture-SECRET-0123456789abcdef";
const MODELS = [
  {
    id: "claude-opus-new",
    name: "Opus New",
    lifecycle: "active",
    line: "opus",
    createdAt: "2026-09-01",
  },
  {
    id: "claude-sonnet-new",
    name: "Sonnet New",
    lifecycle: "active",
    line: "sonnet",
    createdAt: "2026-09-02",
  },
];
const use = (id, name, input = {}) => ({ type: "tool_use", id, name, input });
const reply = (content, stopReason) => ({
  content,
  stopReason,
  invalidToolUseIds: new Set(),
});

// A complete companion on a temporary state directory with a fixture GraphQL
// server. Never production Stash, never the real Anthropic API.
async function companion({
  codexStart = async () => {},
  credential = true,
  conversations = [],
  dir,
} = {}) {
  dir ||= await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-providers-"));
  const scene = {
    id: "1",
    title: "fixture",
    updated_at: "now",
    tags: [],
    groups: [],
    studio: null,
    files: [],
    paths: {},
  };
  const gql = http.createServer(async (req, res) => {
    let body = "";
    for await (const b of req) body += b;
    const { query } = JSON.parse(body);
    const data = query.includes("version{")
      ? { version: { version: "fixture" }, findScenes: { count: 1 } }
      : query.includes("plugins{")
        ? { plugins: [] }
        : query.includes("s0:findScene")
          ? { s0: scene }
          : { findScene: scene };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data }));
  });
  await new Promise((r) => gql.listen(0, "127.0.0.1", r));
  const reservation = http.createServer();
  await new Promise((r) => reservation.listen(0, "127.0.0.1", r));
  const port = reservation.address().port;
  await new Promise((r) => reservation.close(r));
  const write = (name, value) =>
    fs.writeFile(path.join(dir, name), JSON.stringify(value));
  await write("config.json", {
    schema: 1,
    port,
    stashUrl: `http://127.0.0.1:${gql.address().port}/graphql`,
    origins: ["http://localhost:9999"],
    writesEnabled: false,
  });
  if (conversations.length) await write("conversations.json", conversations);
  await write("auth.json", {
    schema: 1,
    principal: "owner",
    pairings: [],
    pairCode: "fixture",
    pairExpires: Date.now() + 60000,
  });
  if (credential === true)
    await write("anthropic-credential.json", {
      schema: 1,
      protection: "plain",
      value: KEY,
    });
  class Codex extends EventEmitter {
    threads = new Set(
      conversations.filter((c) => !c.provider).map((c) => c.id),
    );
    authenticated = true;
    submitted = [];
    created = 0;
    start = codexStart;
    async create() {
      this.created++;
      this.threads.add("codex-thread");
      return { id: "codex-thread" };
    }
    async resume() {}
    async read() {
      return { thread: { turns: [] } };
    }
    async turn(threadId, text) {
      this.submitted.push([threadId, text]);
      return { turn: { id: "codex-turn" } };
    }
    async interrupt() {}
    close() {}
  }
  const script = [],
    requests = [];
  const api = {
    listError: null,
    async listModels() {
      if (this.listError) throw new ProviderError(this.listError);
      return MODELS;
    },
    async streamMessage({ key, body, onText }) {
      assert.equal(key, KEY);
      requests.push(structuredClone(body));
      const step = script.shift();
      const value = typeof step === "function" ? await step(body) : step;
      if (value instanceof Error) throw value;
      for (const b of value.content) if (b.type === "text") onText(0, b.text);
      return value;
    },
  };
  let codex, claude, codexOptions;
  const app = await createService({
    stateDir: dir,
    runtimeFactory: (options) => {
      codexOptions = options;
      return (codex = new Codex());
    },
    claudeFactory: (options) =>
      (claude = new ClaudeRuntime({
        ...options,
        credential: new ClaudeCredential(options.store),
        api,
      })),
  });
  await app.ready;
  await new Promise((r) => app.server.listen(port, "127.0.0.1", r));
  let token = "";
  const responses = [];
  const request = async (route, body = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: {
        Origin: "http://localhost:9999",
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
        "X-Stash-AI-Time": String(Date.now()),
        "X-Stash-AI-Nonce": randomUUID(),
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    responses.push(text);
    return JSON.parse(text);
  };
  token = (await request("/pair", { code: "fixture" })).token;
  const idle = async (id) => {
    for (let i = 0; i < 400; i++) {
      if ((await request("/history", { id })).active === false) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw Error("the turn never became idle");
  };
  const settled = () =>
    new Promise((resolve) => {
      const on = (m) => {
        if (m.method !== "turn/completed") return;
        claude.off("notification", on);
        // The companion publishes completion after its own durable writes.
        // Wait for that, however long the host takes, instead of a fixed delay.
        idle(m.params.threadId).then(() => resolve(m.params.turn));
      };
      claude.on("notification", on);
    });
  return {
    dir,
    app,
    api,
    script,
    requests,
    request,
    responses,
    settled,
    idle,
    get codex() {
      return codex;
    },
    get claude() {
      return claude;
    },
    get codexOptions() {
      return codexOptions;
    },
    async close() {
      await app.close();
      await new Promise((r) => gql.close(r));
    },
  };
}

test("Claude serves as the primary provider while Codex is unavailable", async () => {
  const c = await companion({
    codexStart: async () => {
      throw Error("spawn codex.exe ENOENT");
    },
    conversations: [
      {
        id: "legacy",
        owner: "owner",
        title: "old codex chat",
        toolSchema: 6,
        toolNames: ["get_scene"],
        startedAt: 1,
      },
    ],
  });
  try {
    const status = await c.request("/status");
    assert.equal(status.runtimeState, "ready");
    assert.equal(status.lastError, null);
    assert.equal(status.defaultProvider, "claude");
    assert.deepEqual(status.providers, { claude: "ready", codex: "offline" });
    const providers = await c.request("/providers");
    assert.equal(providers.defaultProvider, "claude");
    assert.equal(providers.claudeModel, "claude-opus-new");
    assert.equal(providers.providers.codex.error, "CODEX_UNAVAILABLE");
    assert.deepEqual(
      providers.providers.claude.models.map((m) => m.id),
      ["claude-opus-new", "claude-sonnet-new"],
    );
    // Codex only ever sees Codex records.
    assert.deepEqual(
      [...c.codexOptions.conversations].map((row) => row.id),
      ["legacy"],
    );

    const created = await c.request("/new", { model: "claude-sonnet-new" });
    assert.equal(created.provider, "claude");
    assert.equal(created.model, "claude-sonnet-new");
    assert.equal(c.codex.created, 0);
    assert.equal(
      (await c.request("/new", { provider: "codex" })).error,
      "CODEX_NOT_READY",
      "an unavailable provider is reported, never substituted",
    );
    assert.equal(
      (await c.request("/new", { model: "claude-unknown" })).error,
      "CLAUDE_MODEL_UNAVAILABLE",
    );
    assert.equal(
      (await c.request("/new", { provider: "other" })).error,
      "INVALID_PROVIDER",
    );
    assert.deepEqual(
      [...c.codexOptions.conversations].map((row) => row.id),
      ["legacy"],
      "a Claude conversation is invisible to Codex storage routing",
    );

    // A real tool loop through the shared dispatcher and presentation pipeline.
    const first = reply(
      [
        { type: "text", text: "Reviewing. " },
        use("toolu_review", "review_scenes", { sceneIds: ["1"] }),
        use("toolu_p1", "propose_scene_changes", {
          sceneIds: ["1"],
          changes: { title: "preview one" },
        }),
        use("toolu_p2", "propose_scene_changes", {
          sceneIds: ["1"],
          changes: { title: "preview two" },
        }),
      ],
      "tool_use",
    );
    c.script.push(first, (body) => {
      const review = JSON.parse(body.messages.at(-1).content[0].content);
      return reply(
        [
          use("toolu_present", "present_scene_results", {
            sourceId: review.presentationSource.sourceId,
            sceneIds: ["1"],
          }),
        ],
        "tool_use",
      );
    });
    c.script.push(
      reply([{ type: "text", text: "Found one scene." }], "end_turn"),
    );
    let done = c.settled();
    assert.deepEqual(
      await c.request("/send", { id: created.id, text: "review scene 1" }),
      { accepted: true },
    );
    const turn = await done;
    assert.equal(turn.status, "completed");
    assert.equal(c.codex.submitted.length, 0);
    const results = c.requests[1].messages.at(-1).content;
    assert.deepEqual(
      results.map((r) => [r.tool_use_id, Boolean(r.is_error)]),
      [
        ["toolu_review", false],
        ["toolu_p1", false],
        ["toolu_p2", true],
      ],
    );
    assert.equal(
      results[2].content,
      "ONE_PROPOSAL_PER_TURN",
      "repeated proposal requests cannot bypass the existing limit",
    );
    assert.deepEqual(c.requests[1].messages[1].content, first.content);
    assert.equal(c.requests[0].model, "claude-sonnet-new");

    const history = await c.request("/history", { id: created.id });
    assert.deepEqual(
      history.messages.map((m) => [m.role, m.text]),
      [
        ["user", "review scene 1"],
        ["assistant", "Reviewing. "],
        ["assistant", "Found one scene."],
      ],
    );
    assert.equal(history.active, false);
    assert.equal(history.messages[1].collections.length, 0);
    assert.equal(
      history.messages[2].collections.length,
      1,
      "scene cards attach to the final assistant message only",
    );
    assert.equal(
      history.messages[2].collections[0].sourceTool,
      "review_scenes",
    );
    assert.equal(history.proposals.length, 1);
    assert.equal(history.proposals[0].status, "pending");
    const cards = await c.request("/scene-results", {
      threadId: created.id,
      collectionId: history.messages[2].collections[0].id,
    });
    assert.equal(cards.scenes[0].sceneId, "1");

    // A provider failure is reported for that conversation. Nothing switches.
    c.script.push(new ProviderError("CLAUDE_OVERLOADED"));
    done = c.settled();
    await c.request("/send", { id: created.id, text: "again" });
    assert.equal((await done).status, "failed");
    assert.equal(c.codex.submitted.length, 0);
    assert.equal(c.codex.created, 0);
    const failed = await c.request("/history", { id: created.id });
    assert.equal(failed.messages.at(-1).code, "CLAUDE_OVERLOADED");
    assert.match(failed.messages.at(-1).text, /^Request failed\./);
    assert.equal(failed.active, false, "the active-turn slot is released");

    // Legacy records stay Codex and route to Codex.
    const list = await c.request("/conversations");
    assert.deepEqual(
      list.map((row) => [row.id, row.provider, row.model]),
      [
        ["legacy", "codex", null],
        [created.id, "claude", "claude-sonnet-new"],
      ],
    );
    await c.request("/send", { id: "legacy", text: "old chat" });
    assert.deepEqual(c.codex.submitted, [["legacy", "old chat"]]);
    assert.equal(
      c.requests.length,
      4,
      "Claude was not asked about a Codex chat",
    );

    // Nothing the browser can read, and nothing persisted, holds the key.
    assert.ok(!c.responses.join("\n").includes("SECRET"));
    for (const name of await fs.readdir(c.dir, { recursive: true })) {
      const file = path.join(c.dir, name);
      if (name === "anthropic-credential.json") continue;
      if ((await fs.stat(file)).isFile())
        assert.ok(!(await fs.readFile(file, "utf8")).includes("SECRET"), name);
    }
    const index = JSON.parse(
      await fs.readFile(path.join(c.dir, "conversations.json"), "utf8"),
    );
    assert.equal(
      index[0].provider,
      undefined,
      "legacy record is not rewritten",
    );
    assert.equal(
      index[1].messages,
      undefined,
      "transcripts stay out of the index",
    );
  } finally {
    await c.close();
  }

  // Restart on the same state: identity, history and continuation persist.
  const again = await companion({ dir: c.dir });
  try {
    const list = await again.request("/conversations");
    const row = list.find((r) => r.provider === "claude");
    assert.equal(row.model, "claude-sonnet-new");
    const history = await again.request("/history", { id: row.id });
    assert.equal(history.messages[2].text, "Found one scene.");
    assert.equal(history.messages[2].collections.length, 1);
    again.script.push(
      reply([{ type: "text", text: "Continued." }], "end_turn"),
    );
    const done = again.settled();
    await again.request("/send", { id: row.id, text: "continue" });
    assert.equal((await done).status, "completed");
    const sent = again.requests[0];
    assert.equal(sent.model, "claude-sonnet-new");
    assert.equal(sent.messages[0].content, "review scene 1");
    assert.match(sent.messages.at(-1).content, /previous request was failed/);
    assert.match(sent.messages.at(-1).content, /continue$/);
  } finally {
    await again.close();
  }
});

test("Codex still operates; Claude without a key is guidance, not a fallback", async () => {
  const c = await companion({ credential: false });
  try {
    const status = await c.request("/status");
    assert.equal(status.runtimeState, "ready");
    assert.equal(status.defaultProvider, "codex");
    assert.deepEqual(status.providers, {
      claude: "not_configured",
      codex: "ready",
    });
    const providers = await c.request("/providers");
    assert.equal(providers.providers.claude.configured, false);
    assert.deepEqual(providers.providers.claude.models, []);
    assert.equal(
      (await c.request("/new", { provider: "claude" })).error,
      "CLAUDE_NOT_CONFIGURED",
    );
    assert.equal(c.codex.created, 0);
    const created = await c.request("/new");
    assert.deepEqual(created, { id: "codex-thread", provider: "codex" });
    assert.equal(
      (await c.request("/new", { provider: "codex", model: "x" })).error,
      "INVALID_INPUT",
    );
    await c.request("/send", { id: "codex-thread", text: "hello" });
    assert.deepEqual(c.codex.submitted, [["codex-thread", "hello"]]);
    assert.equal(c.requests.length, 0);

    // The key is added later: Refresh verifies it and Claude becomes default.
    c.codex.emit("notification", {
      method: "turn/completed",
      params: {
        threadId: "codex-thread",
        turn: { id: "codex-turn", status: "completed" },
      },
    });
    await c.idle("codex-thread");
    await fs.writeFile(
      path.join(c.dir, "anthropic-credential.json"),
      JSON.stringify({ schema: 1, protection: "plain", value: KEY }),
    );
    c.api.listError = "CLAUDE_AUTH_FAILED";
    let refreshed = await c.request("/providers", { action: "refresh" });
    assert.equal(refreshed.providers.claude.state, "authentication_failed");
    assert.equal(refreshed.providers.claude.error, "CLAUDE_AUTH_FAILED");
    assert.equal(refreshed.defaultProvider, "claude");
    assert.equal(
      (await c.request("/new")).error,
      "CLAUDE_AUTH_FAILED",
      "a failing default provider never falls back to Codex",
    );
    assert.equal(c.codex.created, 1);
    c.api.listError = null;
    refreshed = await c.request("/providers", { action: "refresh" });
    assert.equal(refreshed.providers.claude.state, "ready");

    // Explicit default and model survive a restart; bad input is rejected.
    assert.equal(
      (
        await c.request("/providers", {
          action: "set-default",
          model: "claude-unknown",
        })
      ).error,
      "CLAUDE_MODEL_UNAVAILABLE",
    );
    assert.equal(
      (await c.request("/providers", { action: "set-default", provider: "x" }))
        .error,
      "INVALID_PROVIDER",
    );
    assert.equal(
      (await c.request("/providers", { action: "proxy" })).error,
      "OPERATION_DENIED",
    );
    const chosen = await c.request("/providers", {
      action: "set-default",
      provider: "codex",
      model: "claude-sonnet-new",
    });
    assert.equal(chosen.defaultProvider, "codex");
    assert.equal(chosen.claudeModel, "claude-sonnet-new");
    assert.equal((await c.request("/new")).provider, "codex");
    assert.equal(
      (await c.request("/new", { provider: "claude" })).model,
      "claude-sonnet-new",
    );
    assert.ok(!c.responses.join("\n").includes("SECRET"));
  } finally {
    await c.close();
  }
  const again = await companion({ dir: c.dir });
  try {
    const providers = await again.request("/providers");
    assert.equal(providers.defaultProvider, "codex");
    assert.equal(providers.explicitDefault, "codex");
    assert.equal(providers.claudeModel, "claude-sonnet-new");
    assert.equal(
      (
        await again.request("/providers", {
          action: "set-default",
          provider: null,
        })
      ).defaultProvider,
      "claude",
    );
  } finally {
    await again.close();
  }
});

test("new provider operations require the same pairing and replay protection", async () => {
  const c = await companion();
  try {
    const call = (headers) =>
      fetch(`http://127.0.0.1:${c.app.config.port}/providers`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: "{}",
      }).then((r) => r.json());
    assert.ok(
      (await call({ Origin: "http://localhost:9999" })).error,
      "unauthenticated",
    );
    assert.ok(
      (await call({ Origin: "http://evil.example", Authorization: "Bearer x" }))
        .error,
      "foreign origin",
    );
  } finally {
    await c.close();
  }
});

test("diagnostics are authenticated aggregates with no private content", async () => {
  const c = await companion();
  try {
    const open = await fetch(
      `http://127.0.0.1:${c.app.config.port}/diagnostics`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:9999",
        },
        body: "{}",
      },
    ).then((r) => r.json());
    assert.equal(open.error, "AUTH_REQUIRED");
    const d = await c.request("/diagnostics");
    assert.equal(d.schema, 1);
    assert.equal(d.graphql.inFlight, 0);
    // Startup now costs one request for reachability and compatibility.
    const startup = d.graphql.queries.filter(
      (q) => q.operation === "query version",
    );
    assert.equal(startup.length, 1);
    assert.equal(startup[0].count, 1);
    assert.ok(!d.graphql.queries.some((q) => q.operation === "query __type"));
    assert.deepEqual(d.sqlite, { projections: [] });
    for (const q of d.graphql.queries) {
      assert.match(q.fingerprint, /^[0-9a-f]{16}$/);
      assert.match(q.operation, /^(query|mutation) [A-Za-z_]\w*$/);
    }
    const text = JSON.stringify(d);
    for (const forbidden of [
      "SECRET",
      "inputFields",
      "findScene(",
      "/graphql",
      "127.0.0.1",
      "fixture",
    ])
      assert.ok(!text.includes(forbidden), forbidden);
    assert.equal(
      (await c.request("/diagnostics", { extra: 1 })).error,
      "INVALID_INPUT",
    );
  } finally {
    await c.close();
  }
});
