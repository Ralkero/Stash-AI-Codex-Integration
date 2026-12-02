import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { AnthropicApi, ProviderError } from "./anthropic-api.mjs";
import {
  ClaudeHistory,
  replayMessages,
  unfinishedNote,
} from "./claude-history.mjs";
import { developerInstructions, toolErrorText } from "./runtime.mjs";
import { check } from "./validation.mjs";

export const CLAUDE_LIMITS = Object.freeze({
  iterations: 24, // model requests per user turn
  toolCalls: 48, // tool_use blocks answered per user turn
  toolResultBytes: 512 * 1024,
  maxTokens: 32000,
  refreshMs: 5000,
});

// Codex dynamic tools carry `inputSchema`; Anthropic client tools carry
// `input_schema`. The JSON Schema itself is passed through untouched. No
// Anthropic server tool (search, fetch, code, computer) is ever declared.
export function anthropicTools(tools) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: structuredClone(t.inputSchema),
  }));
}

// Prefer the newest active model of a general-purpose line. Nothing here names
// a model ID: the catalog comes from GET /v1/models.
export function chooseDefaultModel(models) {
  const active = models.filter((m) => m.lifecycle === "active");
  const newest = (rows) =>
    [...rows].sort((a, b) =>
      String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
    )[0];
  for (const line of ["opus", "sonnet", "haiku"]) {
    const found = newest(active.filter((m) => m.line === line));
    if (found) return found.id;
  }
  return (newest(active) || newest(models))?.id || null;
}

const NOT_READY = {
  not_configured: "CLAUDE_NOT_CONFIGURED",
  authentication_failed: "CLAUDE_AUTH_FAILED",
  unavailable: "CLAUDE_UNAVAILABLE",
  connecting: "CLAUDE_UNAVAILABLE",
};

// Anthropic provider. It speaks the same turn contract the companion already
// consumes (turn/started, item/agentMessage/delta, item/completed,
// turn/completed) and reaches Stash only through the supplied dispatcher.
export class ClaudeRuntime extends EventEmitter {
  constructor({
    store,
    credential,
    api = new AnthropicApi(),
    history = new ClaudeHistory(store),
    dispatch = async () => {
      throw Error("TOOL_DENIED");
    },
    limits = {},
  }) {
    super();
    Object.assign(this, { credential, api, history, dispatch });
    this.limits = { ...CLAUDE_LIMITS, ...limits };
    this.state = "connecting";
    this.error = null;
    this.models = [];
    this.checkedAt = null;
    this.threads = new Set();
    this.cache = new Map();
    this.active = new Map();
  }
  get authenticated() {
    return this.state === "ready";
  }
  async start() {
    await this.history.init();
    await this.refresh();
    return { authenticated: this.authenticated };
  }
  // Validates the stored credential by discovering models. Never throws.
  refresh({ force = false } = {}) {
    if (this.refreshing) return this.refreshing;
    if (
      !force &&
      this.checkedAt &&
      Date.now() - this.checkedAt < this.limits.refreshMs
    )
      return Promise.resolve(this.snapshot());
    this.refreshing = (async () => {
      try {
        if (!(await this.credential.configured())) {
          this.state = "not_configured";
          this.error = null;
          this.models = [];
        } else {
          const key = await this.credential.load();
          const models = await this.api.listModels({ key });
          if (!models.length) throw new ProviderError("CLAUDE_NO_MODELS");
          this.models = models;
          this.state = "ready";
          this.error = null;
        }
      } catch (error) {
        const code = this.code(error);
        this.error = code;
        this.state = [
          "CLAUDE_AUTH_FAILED",
          "CLAUDE_CREDENTIAL_UNREADABLE",
          "CLAUDE_PERMISSION_DENIED",
        ].includes(code)
          ? "authentication_failed"
          : "unavailable";
      }
      this.checkedAt = Date.now();
      this.refreshing = null;
      return this.snapshot();
    })();
    return this.refreshing;
  }
  code(error) {
    return /^[A-Z_]+$/.test(error?.message || "") &&
      (error instanceof ProviderError ||
        /^(CLAUDE|STATE|THREAD)_/.test(error.message))
      ? error.message
      : "CLAUDE_UNAVAILABLE";
  }
  // Browser-safe. No credential, credential fragment or provider message.
  snapshot() {
    return {
      state: this.state,
      configured: this.state !== "not_configured",
      error: this.error,
      checkedAt: this.checkedAt,
      defaultModel: chooseDefaultModel(this.models),
      models: this.models.map(({ id, name, lifecycle, retiresAt }) => ({
        id,
        name,
        lifecycle,
        retiresAt,
      })),
    };
  }
  requireReady() {
    check(
      this.state === "ready",
      NOT_READY[this.state] || "CLAUDE_UNAVAILABLE",
    );
  }
  async create({ model, tools, toolSchema }) {
    this.requireReady();
    check(
      this.models.some((m) => m.id === model),
      "CLAUDE_MODEL_UNAVAILABLE",
    );
    const id = "claude-" + randomUUID();
    const transcript = {
      schema: 1,
      id,
      provider: "claude",
      model,
      toolSchema,
      tools: anthropicTools(tools),
      createdAt: Date.now(),
      turns: [],
    };
    await this.history.save(transcript);
    this.cache.set(id, transcript);
    this.threads.add(id);
    return { id, model };
  }
  async resume(id) {
    if (!this.cache.has(id)) this.cache.set(id, await this.history.load(id));
    this.threads.add(id);
    return { id };
  }
  async read(id) {
    await this.resume(id);
    return this.cache.get(id);
  }
  async turn(id, text) {
    check(this.threads.has(id), "THREAD_DENIED");
    check(this.active.size === 0, "BUSY");
    this.requireReady();
    const transcript = this.cache.get(id);
    const { note, turns: noted } = unfinishedNote(transcript);
    const turn = {
      id: randomUUID(),
      status: "running",
      startedAt: Date.now(),
      text,
      messages: [{ role: "user", content: note + text }],
      items: [],
      tools: [],
    };
    const run = { turn, control: new AbortController(), finished: false };
    run.done = new Promise((resolve) => (run.resolve = resolve));
    this.active.set(id, run);
    try {
      // Durable before any model request: the user message and turn intent.
      transcript.turns.push(turn);
      for (const old of noted) old.noted = true;
      await this.history.save(transcript);
    } catch (error) {
      transcript.turns.pop();
      for (const old of noted) delete old.noted;
      this.active.delete(id);
      run.resolve();
      throw Error(this.code(error));
    }
    setImmediate(() => this.run(transcript, run));
    return { turn: { id: turn.id } };
  }
  notify(method, params) {
    this.emit("notification", { method, params });
  }
  async run(transcript, run) {
    const { turn, control } = run,
      threadId = transcript.id;
    const cancelled = () => control.signal.aborted;
    let outcome = { status: "failed", error: "CLAUDE_UNAVAILABLE" };
    try {
      this.notify("turn/started", { threadId, turn: { id: turn.id } });
      const key = await this.credential.load();
      const model = this.models.find((m) => m.id === transcript.model);
      const base = {
        model: transcript.model,
        max_tokens: Math.min(
          model?.maxTokens || this.limits.maxTokens,
          this.limits.maxTokens,
        ),
        system: developerInstructions(transcript.toolSchema, transcript.tools),
        tools: transcript.tools,
        cache_control: { type: "ephemeral" },
      };
      const names = new Set(transcript.tools.map((t) => t.name));
      const prior = replayMessages({
        turns: transcript.turns.filter((t) => t !== turn),
      });
      let toolCalls = 0;
      outcome = { status: "failed", error: "CLAUDE_TOOL_LIMIT" };
      for (
        let iteration = 1;
        iteration <= this.limits.iterations;
        iteration++
      ) {
        if (cancelled()) throw new ProviderError("CANCELLED");
        const itemId = `${turn.id}-m${iteration}`;
        const response = await this.api.streamMessage({
          key,
          body: { ...base, messages: [...prior, ...turn.messages] },
          signal: control.signal,
          onText: (_index, text) =>
            this.notify("item/agentMessage/delta", {
              threadId,
              turnId: turn.id,
              itemId,
              delta: text,
            }),
        });
        if (cancelled()) throw new ProviderError("CANCELLED");
        const { content, stopReason, invalidToolUseIds } = response;
        const uses = content.filter((b) => b.type === "tool_use");
        const stopCode = {
          max_tokens: "CLAUDE_MAX_TOKENS",
          refusal: "CLAUDE_REFUSED",
          model_context_window_exceeded: "CLAUDE_CONTEXT_EXHAUSTED",
        }[stopReason];
        if (stopCode) throw new ProviderError(stopCode);
        if (
          !["end_turn", "stop_sequence", "tool_use"].includes(stopReason) ||
          !content.length ||
          (stopReason === "tool_use") !== uses.length > 0
        )
          throw new ProviderError("CLAUDE_UNEXPECTED_RESPONSE");
        // The complete assistant content, reasoning blocks included, is kept
        // unchanged so the follow-up request is valid. Only text is displayed.
        turn.messages.push({ role: "assistant", content });
        const text = content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (text) turn.items.push({ id: itemId, text });
        if (stopReason !== "tool_use") {
          outcome = { status: "completed" };
          break;
        }
        for (const use of uses)
          turn.tools.push({
            id: use.id,
            name: String(use.name).slice(0, 120),
            state: "not_dispatched",
          });
        await this.history.save(transcript);
        const results = [];
        for (const use of uses) {
          if (cancelled()) throw new ProviderError("CANCELLED");
          const record = turn.tools.find((t) => t.id === use.id);
          const refuse = (text) =>
            results.push({
              type: "tool_result",
              tool_use_id: use.id,
              content: text,
              is_error: true,
            });
          if (++toolCalls > this.limits.toolCalls) {
            refuse("Tool call limit reached for this request.");
            continue;
          }
          // Exact saved catalog only; arguments must be one JSON object.
          if (
            !names.has(use.name) ||
            !/^[a-zA-Z0-9_-]{1,120}$/.test(use.id || "")
          ) {
            refuse("Tool operation failed or denied.");
            continue;
          }
          if (invalidToolUseIds.has(use.id)) {
            refuse("INVALID_INPUT");
            continue;
          }
          // Write-ahead intent. If the process stops before the next save, the
          // call is reported as uncertain and is never dispatched again.
          record.state = "dispatching";
          await this.history.save(transcript);
          let result;
          try {
            const value = await this.dispatch({
              threadId,
              turnId: turn.id,
              callId: use.id,
              tool: use.name,
              arguments: use.input,
            });
            const textResult = JSON.stringify(value ?? null);
            check(
              Buffer.byteLength(textResult) <= this.limits.toolResultBytes,
              "TOOL_RESULT_TOO_LARGE",
            );
            result = {
              type: "tool_result",
              tool_use_id: use.id,
              content: textResult,
            };
            record.state = "completed";
          } catch (error) {
            result = {
              type: "tool_result",
              tool_use_id: use.id,
              content: toolErrorText(error),
              is_error: true,
            };
            record.state = "failed";
          }
          results.push(result);
          await this.history.save(transcript);
        }
        // Every tool_use is answered in one user message, in request order.
        turn.messages.push({ role: "user", content: results });
        await this.history.save(transcript);
      }
    } catch (error) {
      outcome =
        cancelled() || error?.message === "CANCELLED"
          ? { status: "interrupted" }
          : { status: "failed", error: this.code(error) };
    }
    await this.finish(transcript, run, outcome);
  }
  async finish(transcript, run, outcome) {
    if (run.finished) return; // completion is published exactly once
    run.finished = true;
    const { turn } = run,
      threadId = transcript.id;
    turn.status = outcome.status;
    if (outcome.error) turn.error = outcome.error;
    for (const tool of turn.tools)
      if (tool.state === "dispatching") tool.state = "uncertain";
    try {
      await this.history.save(transcript);
    } catch {
      // An unsaved result must not be presented as a durable success.
      if (turn.status === "completed") {
        turn.status = "failed";
        turn.error = "STATE_WRITE_FAILED";
      }
    }
    if (
      ["CLAUDE_AUTH_FAILED", "CLAUDE_CREDENTIAL_UNREADABLE"].includes(
        turn.error,
      )
    ) {
      this.state = "authentication_failed";
      this.error = turn.error;
    }
    this.active.delete(threadId);
    const final = turn.status === "completed" ? turn.items.at(-1) : undefined;
    const items = turn.items.map((item) => ({
      type: "agentMessage",
      id: item.id,
      phase: item === final ? "final" : "commentary",
    }));
    if (final)
      this.notify("item/completed", {
        threadId,
        turnId: turn.id,
        item: items.at(-1),
      });
    this.notify("turn/completed", {
      threadId,
      turn: {
        id: turn.id,
        status: turn.status,
        ...(turn.error ? { error: turn.error } : {}),
        items,
      },
    });
    run.resolve();
  }
  async interrupt(id, turnId) {
    const run = this.active.get(id);
    if (!run || run.turn.id !== turnId) return { alreadyFinished: true };
    run.control.abort();
    return { interrupted: true };
  }
  async close() {
    const runs = [...this.active.values()];
    for (const run of runs) run.control.abort();
    await Promise.all(runs.map((run) => run.done));
    await this.history.settle();
  }
}
