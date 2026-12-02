// Direct, server-side Anthropic API client. No SDK, no proxy, no browser use.
// Only two endpoints are ever called: GET /v1/models and POST /v1/messages.
export const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
// Pinned API version. Verified against the published version history.
export const ANTHROPIC_VERSION = "2026-10-21";
export const API_LIMITS = Object.freeze({
  headerMs: 60000,
  idleMs: 120000,
  attempts: 3,
  retryCapMs: 20000,
  errorBytes: 65536,
  streamBytes: 8 * 1024 * 1024,
  blocks: 256,
  modelPages: 20,
});

// Every failure leaves this module as a fixed code. Provider response text,
// request bodies and credentials never travel in an error.
export class ProviderError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const fail = (code) => new ProviderError(code);

const RETRYABLE = new Set([429, 500, 502, 503, 504, 529]);
export function classify(status, body) {
  const type = typeof body?.error?.type === "string" ? body.error.type : "";
  const message =
    typeof body?.error?.message === "string" ? body.error.message : "";
  if (status === 401 || type === "authentication_error")
    return "CLAUDE_AUTH_FAILED";
  if (
    status === 402 ||
    type === "billing_error" ||
    body?.error?.details?.error_code === "enforced_spend_limit_reached" ||
    /credit balance|billing/i.test(message)
  )
    return "CLAUDE_BILLING";
  if (status === 403 || type === "permission_error")
    return "CLAUDE_PERMISSION_DENIED";
  if (status === 404 || type === "not_found_error")
    return "CLAUDE_MODEL_UNAVAILABLE";
  if (status === 413 || type === "request_too_large")
    return "CLAUDE_REQUEST_TOO_LARGE";
  if (status === 429 || type === "rate_limit_error")
    return "CLAUDE_RATE_LIMITED";
  if (status === 529 || type === "overloaded_error") return "CLAUDE_OVERLOADED";
  if (status >= 500 || type === "api_error") return "CLAUDE_API_ERROR";
  if (/prompt is too long|context window|too many tokens/i.test(message))
    return "CLAUDE_CONTEXT_EXHAUSTED";
  if (
    /model/i.test(message) &&
    /deprecat|retire|not (found|supported|available)/i.test(message)
  )
    return "CLAUDE_MODEL_UNAVAILABLE";
  return "CLAUDE_REQUEST_REJECTED";
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(fail("CANCELLED"));
    const done = () => {
      clearTimeout(timer);
      reject(fail("CANCELLED"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", done);
      resolve();
    }, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

// Reads at most `limit` bytes of a response body. The limit is enforced while
// reading: an oversized body is cancelled, never buffered whole. Returns null
// for an oversized, unreadable or non-JSON body.
export async function boundedJson(res, limit = API_LIMITS.errorBytes) {
  const reader = res.body?.getReader?.();
  if (!reader) return null;
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) return null;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  } finally {
    reader.cancel().catch(() => {});
  }
}
// Documented lifecycle stages. Anything else, or a missing value, is reported
// as "unknown" and is never treated as usable by default.
export const LIFECYCLES = Object.freeze(["active", "deprecated", "retired"]);

export class AnthropicApi {
  constructor({
    fetchImpl = globalThis.fetch,
    origin = ANTHROPIC_ORIGIN,
    limits = {},
  } = {}) {
    this.fetch = fetchImpl;
    this.origin = origin;
    this.limits = { ...API_LIMITS, ...limits };
    // Open deadlines. Each is cleared when its exchange settles.
    this.deadlines = 0;
  }
  headers(key) {
    return {
      authorization: "Bearer " + key,
      "anthropic-version": ANTHROPIC_VERSION,
      "content-type": "application/json",
    };
  }
  // One HTTP exchange. `watch` receives a function that restarts the inactivity
  // timer; the caller cancels through `signal`.
  async open(path, { key, method = "GET", body, signal }) {
    const control = new AbortController();
    let timedOut = false,
      timer;
    // A referenced timer on purpose: an awaited deadline must keep the event
    // loop alive until it fires. An unreferenced one let Node exit with the
    // request still pending when nothing else held the loop open.
    const disarm = () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      this.deadlines--;
    };
    const arm = (ms) => {
      if (released) return;
      disarm();
      this.deadlines++;
      timer = setTimeout(() => {
        timer = undefined;
        this.deadlines--;
        timedOut = true;
        control.abort();
      }, ms);
    };
    let released = false;
    const cancel = () => control.abort();
    if (signal?.aborted) throw fail("CANCELLED");
    signal?.addEventListener("abort", cancel, { once: true });
    const release = () => {
      released = true;
      disarm();
      signal?.removeEventListener("abort", cancel);
    };
    const translate = (error) => {
      if (error instanceof ProviderError) return error;
      if (signal?.aborted) return fail("CANCELLED");
      if (timedOut) return fail("CLAUDE_TIMEOUT");
      return null;
    };
    arm(this.limits.headerMs);
    let res;
    try {
      res = await this.fetch(this.origin + path, {
        method,
        headers: this.headers(key),
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: control.signal,
      });
    } catch (error) {
      release();
      throw translate(error) || fail("CLAUDE_UNREACHABLE");
    }
    return { res, arm, release, translate };
  }
  async listModels({ key, signal } = {}) {
    const models = [],
      seen = new Set();
    let after = "";
    for (let page = 0; page < this.limits.modelPages; page++) {
      const { res, release, translate } = await this.open(
        "/v1/models?limit=100" +
          (after ? "&after_id=" + encodeURIComponent(after) : ""),
        { key, signal },
      );
      let data;
      try {
        if (!res.ok)
          throw fail(
            classify(
              res.status,
              await boundedJson(res, this.limits.errorBytes),
            ),
          );
        data = await res.json();
      } catch (error) {
        throw translate(error) || fail("CLAUDE_PROTOCOL_ERROR");
      } finally {
        release();
      }
      if (!data || !Array.isArray(data.data))
        throw fail("CLAUDE_PROTOCOL_ERROR");
      for (const m of data.data) {
        if (
          typeof m?.id !== "string" ||
          !/^[a-zA-Z0-9._:@-]{1,128}$/.test(m.id) ||
          seen.has(m.id)
        )
          continue;
        const lifecycle = LIFECYCLES.includes(m.lifecycle)
          ? m.lifecycle
          : "unknown";
        if (lifecycle === "retired") continue;
        seen.add(m.id);
        models.push({
          id: m.id,
          name:
            typeof m.display_name === "string" && m.display_name
              ? m.display_name.slice(0, 120)
              : m.id,
          lifecycle,
          line: typeof m.line === "string" ? m.line.slice(0, 40) : null,
          createdAt: typeof m.created_at === "string" ? m.created_at : null,
          retiresAt: typeof m.retires_at === "string" ? m.retires_at : null,
          maxTokens: Number.isInteger(m.max_tokens) ? m.max_tokens : null,
        });
      }
      if (!data.has_more) return models;
      if (typeof data.last_id !== "string" || data.last_id === after)
        throw fail("CLAUDE_PROTOCOL_ERROR");
      after = data.last_id;
    }
    throw fail("CLAUDE_PROTOCOL_ERROR");
  }
  // Streams one Messages response. A retry happens only for a failure status
  // received BEFORE any stream content: nothing was produced or dispatched.
  async streamMessage({ key, body, signal, onText = () => {} }) {
    for (let attempt = 1; ; attempt++) {
      const { res, arm, release, translate } = await this.open("/v1/messages", {
        key,
        method: "POST",
        body: { ...body, stream: true },
        signal,
      });
      if (!res.ok) {
        const status = res.status,
          parsed = await boundedJson(res, this.limits.errorBytes).finally(
            release,
          ),
          code = classify(status, parsed);
        if (
          RETRYABLE.has(status) &&
          code !== "CLAUDE_BILLING" &&
          attempt < this.limits.attempts
        ) {
          const header = Number(res.headers.get("retry-after"));
          await sleep(
            Math.min(
              Number.isFinite(header) && header > 0
                ? header * 1000
                : 500 * 2 ** attempt,
              this.limits.retryCapMs,
            ),
            signal,
          );
          continue;
        }
        throw fail(code);
      }
      try {
        return await readStream(res, {
          onText,
          touch: () => arm(this.limits.idleMs),
          limits: this.limits,
        });
      } catch (error) {
        throw translate(error) || fail("CLAUDE_STREAM_INTERRUPTED");
      } finally {
        release();
      }
    }
  }
}

// Incremental SSE reader. Events may be split across, or share, network chunks.
// Tool input JSON is parsed only when its content block has stopped.
export async function readStream(
  res,
  { onText = () => {}, touch = () => {}, limits = API_LIMITS } = {},
) {
  if (!res.body) throw fail("CLAUDE_PROTOCOL_ERROR");
  const decoder = new TextDecoder("utf-8", { fatal: false }),
    blocks = new Map(),
    invalid = new Set();
  let buffer = "",
    total = 0,
    stopReason = null,
    stopped = false,
    started = false;
  const handle = (raw) => {
    const data = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("data:"))
        data.push(line.slice(line[5] === " " ? 6 : 5));
    }
    if (!data.length) return; // comment, or a named event without a payload
    let event;
    try {
      event = JSON.parse(data.join("\n"));
    } catch {
      throw fail("CLAUDE_PROTOCOL_ERROR");
    }
    if (!event || typeof event !== "object")
      throw fail("CLAUDE_PROTOCOL_ERROR");
    switch (event.type) {
      case "message_start":
        started = true;
        break;
      case "content_block_start": {
        const index = event.index;
        if (
          !Number.isInteger(index) ||
          index < 0 ||
          index >= limits.blocks ||
          blocks.has(index) ||
          !event.content_block ||
          typeof event.content_block.type !== "string"
        )
          throw fail("CLAUDE_PROTOCOL_ERROR");
        blocks.set(index, {
          block: structuredClone(event.content_block),
          json: "",
          done: false,
        });
        break;
      }
      case "content_block_delta": {
        const entry = blocks.get(event.index),
          delta = event.delta;
        if (!entry || entry.done || !delta) throw fail("CLAUDE_PROTOCOL_ERROR");
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          entry.block.text = (entry.block.text || "") + delta.text;
          onText(event.index, delta.text);
        } else if (
          delta.type === "input_json_delta" &&
          typeof delta.partial_json === "string"
        )
          entry.json += delta.partial_json;
        else if (
          delta.type === "thinking_delta" &&
          typeof delta.thinking === "string"
        )
          entry.block.thinking = (entry.block.thinking || "") + delta.thinking;
        else if (
          delta.type === "signature_delta" &&
          typeof delta.signature === "string"
        )
          entry.block.signature = delta.signature;
        else if (delta.type === "citations_delta" && delta.citation)
          (entry.block.citations ||= []).push(delta.citation);
        // Unknown delta kinds are tolerated; the block keeps what it has.
        break;
      }
      case "content_block_stop": {
        const entry = blocks.get(event.index);
        if (!entry || entry.done) throw fail("CLAUDE_PROTOCOL_ERROR");
        entry.done = true;
        if (entry.block.type === "tool_use") {
          let input;
          try {
            input = entry.json ? JSON.parse(entry.json) : entry.block.input;
          } catch {
            input = undefined;
          }
          if (!input || typeof input !== "object" || Array.isArray(input)) {
            invalid.add(entry.block.id);
            input = {};
          }
          entry.block.input = input;
        }
        break;
      }
      case "message_delta":
        if (typeof event.delta?.stop_reason === "string")
          stopReason = event.delta.stop_reason;
        break;
      case "message_stop":
        stopped = true;
        break;
      case "error":
        throw fail(
          {
            overloaded_error: "CLAUDE_OVERLOADED",
            rate_limit_error: "CLAUDE_RATE_LIMITED",
            authentication_error: "CLAUDE_AUTH_FAILED",
            billing_error: "CLAUDE_BILLING",
          }[event.error?.type] || "CLAUDE_STREAM_ERROR",
        );
      default: // ping and any event type added later
    }
  };
  const reader = res.body.getReader();
  try {
    for (;;) {
      touch();
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limits.streamBytes) throw fail("CLAUDE_PROTOCOL_ERROR");
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) break;
        const raw = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        handle(raw);
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  // A stream that ends without message_stop is truncated, never a completion.
  if (
    !started ||
    !stopped ||
    !stopReason ||
    [...blocks.values()].some((b) => !b.done)
  )
    throw fail("CLAUDE_STREAM_INTERRUPTED");
  const content = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, entry]) => entry.block)
    .filter((b) => b.type !== "text" || b.text);
  return { content, stopReason, invalidToolUseIds: invalid };
}
