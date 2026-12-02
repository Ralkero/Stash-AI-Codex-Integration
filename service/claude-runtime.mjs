import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { AnthropicApi, ProviderError } from "./anthropic-api.mjs";
import {
  ClaudeHistory,
  replayMessages,
  unfinishedNote,
} from "./claude-history.mjs";
import {
  developerInstructions,
  toolErrorText,
  SAFE_TOOL_ERRORS,
} from "./runtime.mjs";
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
  // A deprecated model is a last resort. An unknown lifecycle is never chosen.
  return (
    (
      newest(active) ||
      newest(models.filter((m) => m.lifecycle === "deprecated"))
    )?.id || null
  );
}

// Refusals the shared dispatcher raises before it performs any operation.
export const NO_EFFECT_ERRORS = new Set([
  ...SAFE_TOOL_ERRORS,
  "TOOL_DENIED",
  "ONE_CLEANUP_JOB_PER_TURN",
  "ONE_REVIEW_REQUEST_PER_TURN",
  "PRESENTATION_DENIED",
  "PRESENTATION_LIMIT",
  "PRESENTATIONS_UNAVAILABLE",
]);
const UNCERTAIN_TEXT =
  "The outcome of this operation is uncertain: it may or may not have taken effect. Do not repeat it. Read its authoritative status with the status tools and tell the user what could not be confirmed.";
const UNAVAILABLE_TEXT =
  "This operation completed, but its result could not be returned. It did NOT fail. Do not repeat it. Read its current state with the status tools.";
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
    // Names of tools known to change nothing. Unlisted tools are treated as
    // able to have an effect.
    readOnly = () => false,
    limits = {},
  }) {
    super();
    Object.assign(this, { credential, api, history, dispatch, readOnly });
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
  // Only a model with a verified lifecycle can start a conversation.
  usable(model) {
    return this.models.some(
      (m) => m.id === model && ["active", "deprecated"].includes(m.lifecycle),
    );
  }
  requireReady() {
    check(
      this.state === "ready",
      NOT_READY[this.state] || "CLAUDE_UNAVAILABLE",
    );
  }
  async create({ model, tools, toolSchema }) {
    this.requireReady();
    check(this.usable(model), "CLAUDE_MODEL_UNAVAILABLE");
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
      // A history write that fails is a state failure, not a provider one.
      const persist = async () => {
        try {
          await this.history.save(transcript);
        } catch (error) {
          throw new ProviderError(
            error?.message === "CLAUDE_HISTORY_LIMIT"
              ? "CLAUDE_HISTORY_LIMIT"
              : "STATE_WRITE_FAILED",
          );
        }
      };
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
        // One journal record per requested call, written before any dispatch.
        const batch = uses.map((use) => {
          const valid = /^[a-zA-Z0-9_-]{1,120}$/.test(use.id || "");
          const record = {
            id: valid ? use.id : `invalid-${turn.tools.length + 1}`,
            name: String(use.name).slice(0, 120),
            state: "not_dispatched",
          };
          turn.tools.push(record);
          return { use, record, valid };
        });
        await persist();
        for (const { use, record, valid } of batch) {
          if (cancelled()) throw new ProviderError("CANCELLED");
          // A call that is refused here never reaches the dispatcher.
          const refuse = (text) => {
            record.result = { content: text, is_error: true };
          };
          if (++toolCalls > this.limits.toolCalls) {
            refuse("Tool call limit reached for this request.");
            continue;
          }
          // Exact saved catalog only; arguments must be one JSON object.
          if (!valid || !names.has(use.name)) {
            refuse("Tool operation failed or denied.");
            continue;
          }
          if (invalidToolUseIds.has(use.id)) {
            refuse("INVALID_INPUT");
            continue;
          }
          // 1. Durable intent. If this write fails, Stash is never called.
          record.state = "dispatching";
          try {
            await persist();
          } catch (error) {
            record.state = "not_dispatched";
            throw error;
          }
          // 2. Execution. Its outcome is decided here and nowhere else.
          let executed = false,
            value;
          try {
            value = await this.dispatch({
              threadId,
              turnId: turn.id,
              callId: use.id,
              tool: use.name,
              arguments: use.input,
            });
            executed = true;
          } catch (error) {
            Object.assign(record, this.rejection(use.name, error));
          }
          // 3. Result delivery. A problem here can no longer change the fact
          // that the operation ran: it is recorded as completed with its
          // result unavailable, never as failed.
          if (executed) Object.assign(record, this.delivery(value));
          // 4. Outcome and result become durable together, in one write. If
          // this write fails the turn stops; on disk the call is still
          // "dispatching" and recovers as uncertain. It is not dispatched again.
          await persist();
        }
        // Every tool_use is answered in one user message, in request order.
        // The message and the "delivered" marks are saved in the same write.
        turn.messages.push({
          role: "user",
          content: batch.map(({ use, record }) => ({
            type: "tool_result",
            tool_use_id: use.id,
            content: record.result.content,
            ...(record.result.is_error ? { is_error: true } : {}),
          })),
        });
        for (const { record } of batch) {
          delete record.result;
          record.delivered = true;
        }
        await persist();
      }
    } catch (error) {
      outcome =
        cancelled() || error?.message === "CANCELLED"
          ? { status: "interrupted" }
          : { status: "failed", error: this.code(error) };
    }
    await this.finish(transcript, run, outcome);
  }
  // The dispatcher rejected. That proves nothing happened only when the tool
  // is a pure read, or the error is a known refusal raised before any effect.
  // Every other rejection leaves the outcome uncertain.
  rejection(name, error) {
    if (this.readOnly(name) || NO_EFFECT_ERRORS.has(error?.message))
      return {
        state: "failed",
        result: { content: toolErrorText(error), is_error: true },
      };
    return {
      state: "uncertain",
      error: "OUTCOME_UNCERTAIN",
      result: { content: UNCERTAIN_TEXT, is_error: true },
    };
  }
  // The dispatcher resolved, so the operation executed. Prepare its result.
  delivery(value) {
    let content, error;
    try {
      content = JSON.stringify(value ?? null);
      if (typeof content !== "string") error = "RESULT_UNSERIALIZABLE";
      else if (Buffer.byteLength(content) > this.limits.toolResultBytes)
        error = "RESULT_TOO_LARGE";
    } catch {
      error = "RESULT_UNSERIALIZABLE";
    }
    return error
      ? {
          state: "completed_result_unavailable",
          error,
          result: { content: UNAVAILABLE_TEXT },
        }
      : { state: "completed", result: { content } };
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
