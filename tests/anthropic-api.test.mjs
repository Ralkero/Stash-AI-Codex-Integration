import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getEventListeners } from "node:events";
import { execFile } from "node:child_process";
import {
  AnthropicApi,
  ANTHROPIC_VERSION,
  boundedJson,
  classify,
} from "../service/anthropic-api.mjs";
import { ClaudeCredential } from "../service/claude-credential.mjs";
import { Store } from "../service/store.mjs";

const KEY = "sk-ant-fixture-SECRET-0123456789abcdef";
const encoder = new TextEncoder();
const ev = (type, data = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
// Splits the wire text at fixed positions, as a network would.
function streamResponse(text, size = text.length, { hang = false } = {}) {
  const chunks = [];
  for (let i = 0; i < text.length; i += size)
    chunks.push(text.slice(i, i + size));
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        if (!hang) controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}
const textStream = (text = "Hello world") =>
  ev("message_start", { message: { id: "msg_1" } }) +
  ev("content_block_start", {
    index: 0,
    content_block: { type: "text", text: "" },
  }) +
  ev("ping") +
  ev("content_block_delta", {
    index: 0,
    delta: { type: "text_delta", text: text.slice(0, 5) },
  }) +
  ev("some_future_event", { anything: true }) +
  ev("content_block_delta", {
    index: 0,
    delta: { type: "text_delta", text: text.slice(5) },
  }) +
  ev("content_block_stop", { index: 0 }) +
  ev("message_delta", { delta: { stop_reason: "end_turn" } }) +
  ev("message_stop");
const errorResponse = (status, type, message = "private detail", headers) =>
  new Response(
    JSON.stringify({ type: "error", error: { type, message: message + KEY } }),
    { status, headers },
  );
const api = (fetchImpl, limits) => new AnthropicApi({ fetchImpl, limits });

test("Messages request uses the pinned version, bearer credential and streaming body", async () => {
  const calls = [];
  const client = api(async (url, init) => {
    calls.push({ url, init });
    return streamResponse(textStream());
  });
  const deltas = [];
  const result = await client.streamMessage({
    key: KEY,
    body: {
      model: "claude-fixture",
      max_tokens: 100,
      system: "instructions",
      tools: [],
      messages: [{ role: "user", content: "hi" }],
    },
    onText: (_i, t) => deltas.push(t),
  });
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(calls[0].init.headers, {
    authorization: "Bearer " + KEY,
    "anthropic-version": ANTHROPIC_VERSION,
    "content-type": "application/json",
  });
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.stream, true);
  assert.equal(sent.system, "instructions");
  assert.equal(sent.model, "claude-fixture");
  for (const removed of ["temperature", "top_p", "top_k"])
    assert.ok(!(removed in sent));
  assert.deepEqual(deltas, ["Hello", " world"]);
  assert.deepEqual(result.content, [{ type: "text", text: "Hello world" }]);
  assert.equal(result.stopReason, "end_turn");
});

test("SSE events split across arbitrary chunks, and many per chunk, parse identically", async () => {
  for (const size of [1, 2, 7, 64, 100000]) {
    const result = await api(async () =>
      streamResponse(
        textStream("Streaming works").replace(/\n/g, "\r\n"),
        size,
      ),
    ).streamMessage({ key: KEY, body: {} });
    assert.equal(result.content[0].text, "Streaming works");
  }
});

test("tool input JSON is accumulated and parsed only after its block stops", async () => {
  const wire =
    ev("message_start", { message: { id: "m" } }) +
    ev("content_block_start", {
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    }) +
    ev("content_block_delta", {
      index: 0,
      delta: { type: "thinking_delta", thinking: "private" },
    }) +
    ev("content_block_delta", {
      index: 0,
      delta: { type: "signature_delta", signature: "sig" },
    }) +
    ev("content_block_stop", { index: 0 }) +
    ev("content_block_start", {
      index: 1,
      content_block: { type: "tool_use", id: "toolu_1", name: "t", input: {} },
    }) +
    ev("content_block_delta", {
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"sceneIds":["1' },
    }) +
    ev("content_block_delta", {
      index: 1,
      delta: { type: "input_json_delta", partial_json: '","2"]}' },
    }) +
    ev("content_block_stop", { index: 1 }) +
    ev("content_block_start", {
      index: 2,
      content_block: { type: "tool_use", id: "toolu_2", name: "t", input: {} },
    }) +
    ev("content_block_delta", {
      index: 2,
      delta: { type: "input_json_delta", partial_json: '{"broken":' },
    }) +
    ev("content_block_stop", { index: 2 }) +
    ev("message_delta", { delta: { stop_reason: "tool_use" } }) +
    ev("message_stop");
  const seen = [];
  const result = await api(async () => streamResponse(wire, 9)).streamMessage({
    key: KEY,
    body: {},
    onText: (_i, t) => seen.push(t),
  });
  assert.deepEqual(seen, [], "reasoning and tool JSON are never text deltas");
  assert.deepEqual(result.content[0], {
    type: "thinking",
    thinking: "private",
    signature: "sig",
  });
  assert.deepEqual(result.content[1].input, { sceneIds: ["1", "2"] });
  assert.deepEqual([...result.invalidToolUseIds], ["toolu_2"]);
  assert.deepEqual(result.content[2].input, {});
});

test("truncated, malformed and provider-error streams never look complete", async () => {
  const cases = [
    [textStream().replace(ev("message_stop"), ""), "CLAUDE_STREAM_INTERRUPTED"],
    [textStream().slice(0, 120), "CLAUDE_STREAM_INTERRUPTED"],
    ["event: message_start\ndata: {not json\n\n", "CLAUDE_PROTOCOL_ERROR"],
    [
      ev("message_start", { message: {} }) +
        ev("content_block_delta", { index: 4, delta: { type: "text_delta" } }),
      "CLAUDE_PROTOCOL_ERROR",
    ],
    [
      ev("message_start", { message: {} }) +
        ev("error", { error: { type: "overloaded_error", message: KEY } }),
      "CLAUDE_OVERLOADED",
    ],
    [
      ev("message_start", { message: {} }) +
        ev("error", { error: { type: "weird", message: KEY } }),
      "CLAUDE_STREAM_ERROR",
    ],
  ];
  for (const [wire, code] of cases)
    await assert.rejects(
      api(async () => streamResponse(wire, 11)).streamMessage({
        key: KEY,
        body: {},
      }),
      (e) => e.message === code && !JSON.stringify(e).includes("SECRET"),
    );
});

test("HTTP failures map to sanitized provider codes", async () => {
  const cases = [
    [401, "authentication_error", "", "CLAUDE_AUTH_FAILED"],
    [402, "billing_error", "", "CLAUDE_BILLING"],
    [
      400,
      "invalid_request_error",
      "credit balance is too low",
      "CLAUDE_BILLING",
    ],
    [403, "permission_error", "", "CLAUDE_PERMISSION_DENIED"],
    [404, "not_found_error", "model: x", "CLAUDE_MODEL_UNAVAILABLE"],
    [413, "request_too_large", "", "CLAUDE_REQUEST_TOO_LARGE"],
    [
      400,
      "invalid_request_error",
      "prompt is too long",
      "CLAUDE_CONTEXT_EXHAUSTED",
    ],
    [400, "invalid_request_error", "other", "CLAUDE_REQUEST_REJECTED"],
  ];
  for (const [status, type, message, code] of cases) {
    let calls = 0;
    await assert.rejects(
      api(async () => {
        calls++;
        return errorResponse(status, type, message);
      }).streamMessage({ key: KEY, body: {} }),
      (e) =>
        e.message === code &&
        e.code === code &&
        !String(e.stack).includes("SECRET"),
    );
    assert.equal(calls, 1, "non-transient failures are not retried");
  }
  assert.equal(classify(529, null), "CLAUDE_OVERLOADED");
  assert.equal(classify(500, null), "CLAUDE_API_ERROR");
  assert.equal(
    classify(429, {
      error: { details: { error_code: "enforced_spend_limit_reached" } },
    }),
    "CLAUDE_BILLING",
  );
});

test("only a pre-stream transient status is retried, within a bound", async () => {
  let calls = 0;
  const result = await api(
    async () =>
      ++calls < 3
        ? errorResponse(calls === 1 ? 429 : 529, "x", "", {
            "retry-after": "0.001",
          })
        : streamResponse(textStream("ok now")),
    { retryCapMs: 5 },
  ).streamMessage({ key: KEY, body: {} });
  assert.equal(calls, 3);
  assert.equal(result.content[0].text, "ok now");
  calls = 0;
  await assert.rejects(
    api(
      async () => {
        calls++;
        return errorResponse(529, "overloaded_error");
      },
      { retryCapMs: 1 },
    ).streamMessage({ key: KEY, body: {} }),
    /CLAUDE_OVERLOADED/,
  );
  assert.equal(calls, 3, "bounded attempts");
  // A stream that already started is never re-requested.
  calls = 0;
  await assert.rejects(
    api(async () => {
      calls++;
      return streamResponse(textStream().slice(0, 150));
    }).streamMessage({ key: KEY, body: {} }),
    /CLAUDE_STREAM_INTERRUPTED/,
  );
  assert.equal(calls, 1);
});

test("unreachable API, stalled stream and cancellation are distinct outcomes", async () => {
  await assert.rejects(
    api(async () => {
      throw new TypeError("fetch failed " + KEY);
    }).streamMessage({ key: KEY, body: {} }),
    (e) => e.message === "CLAUDE_UNREACHABLE",
  );
  const abortable = (text) => async (_url, init) => {
    const res = streamResponse(text, text.length, { hang: true });
    const reader = res.body.getReader();
    return {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: () =>
            Promise.race([
              reader.read(),
              new Promise((_r, reject) =>
                init.signal.addEventListener("abort", () =>
                  reject(new DOMException("aborted", "AbortError")),
                ),
              ),
            ]),
          cancel: async () => {},
        }),
      },
    };
  };
  await assert.rejects(
    api(abortable(textStream().slice(0, 150)), { idleMs: 20 }).streamMessage({
      key: KEY,
      body: {},
    }),
    /CLAUDE_TIMEOUT/,
  );
  const control = new AbortController();
  const pending = api(abortable(textStream().slice(0, 150))).streamMessage({
    key: KEY,
    body: {},
    signal: control.signal,
  });
  setTimeout(() => control.abort(), 10);
  await assert.rejects(pending, /CANCELLED/);
});

test("model discovery paginates, keeps lifecycle and drops retired or malformed entries", async () => {
  const urls = [];
  const pages = {
    "": {
      data: [
        {
          id: "claude-new",
          display_name: "Claude New",
          lifecycle: "active",
          line: "opus",
          created_at: "2026-09-01T00:00:00Z",
          max_tokens: 128000,
        },
        {
          id: "claude-old",
          display_name: "Claude Old",
          lifecycle: "deprecated",
          retires_at: "2027-01-01T00:00:00Z",
        },
      ],
      has_more: true,
      last_id: "claude-old",
    },
    "claude-old": {
      data: [
        { id: "claude-gone", display_name: "Gone", lifecycle: "retired" },
        { id: "bad id with spaces", display_name: "x" },
        { id: "claude-new", display_name: "duplicate" },
        { id: "claude-plain" },
      ],
      has_more: false,
      last_id: "claude-plain",
    },
  };
  const models = await api(async (url, init) => {
    urls.push(url);
    assert.equal(init.headers.authorization, "Bearer " + KEY);
    assert.equal(init.headers["anthropic-version"], ANTHROPIC_VERSION);
    const after = new URL(url).searchParams.get("after_id") || "";
    return new Response(JSON.stringify(pages[after]), { status: 200 });
  }).listModels({ key: KEY });
  assert.equal(urls.length, 2);
  assert.match(urls[1], /after_id=claude-old/);
  assert.deepEqual(
    models.map((m) => [m.id, m.name, m.lifecycle]),
    [
      ["claude-new", "Claude New", "active"],
      ["claude-old", "Claude Old", "deprecated"],
      ["claude-plain", "claude-plain", "unknown"],
    ],
  );
  await assert.rejects(
    api(async () => errorResponse(401, "authentication_error")).listModels({
      key: KEY,
    }),
    /CLAUDE_AUTH_FAILED/,
  );
  await assert.rejects(
    api(async () => {
      throw Error("offline");
    }).listModels({ key: KEY }),
    /CLAUDE_UNREACHABLE/,
  );
  await assert.rejects(
    api(async () => new Response("<html>", { status: 200 })).listModels({
      key: KEY,
    }),
    /CLAUDE_PROTOCOL_ERROR/,
  );
});

test("credential store: missing, plain, protected and corrupt records", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stash-ai-cred-"));
  const store = new Store(dir);
  const write = (value) =>
    fs.writeFile(path.join(dir, "anthropic-credential.json"), value);
  const credential = new ClaudeCredential(store, { platform: "linux" });
  assert.equal(await credential.configured(), false);
  await assert.rejects(credential.load(), /CLAUDE_NOT_CONFIGURED/);
  await write(JSON.stringify({ schema: 1, protection: "plain", value: KEY }));
  assert.equal(await credential.configured(), true);
  assert.equal(await credential.load(), KEY);
  for (const bad of [
    "{",
    JSON.stringify({ schema: 2, protection: "plain", value: KEY }),
    JSON.stringify({ schema: 1, protection: "plain", value: KEY, extra: 1 }),
    JSON.stringify({ schema: 1, protection: "plain", value: "short" }),
    JSON.stringify({ schema: 1, protection: "dpapi", value: "aa".repeat(32) }),
  ]) {
    await write(bad);
    await assert.rejects(credential.load(), (e) => {
      assert.equal(e.message, "CLAUDE_CREDENTIAL_UNREADABLE");
      return !String(e.stack).includes("SECRET");
    });
  }
  // DPAPI ciphertext is handed to the Windows unprotect step, nothing else.
  const blob = "ab".repeat(40);
  await write(JSON.stringify({ schema: 1, protection: "dpapi", value: blob }));
  const windows = new ClaudeCredential(store, {
    platform: "win32",
    unprotect: async (value) => {
      assert.equal(value, blob);
      return KEY;
    },
  });
  assert.equal(await windows.load(), KEY);
  await fs.rm(dir, { recursive: true, force: true });
});

// A fetch that never answers until its signal aborts, like a stalled server.
const stalledFetch = () => (_url, init) =>
  new Promise((_resolve, reject) =>
    init.signal.addEventListener("abort", () =>
      reject(new DOMException("aborted", "AbortError")),
    ),
  );

test("deadlines and abort listeners are released by every outcome and never accumulate", async () => {
  const control = new AbortController();
  const listeners = () => getEventListeners(control.signal, "abort").length;
  // Completed normally: the deadline is cleared, not left to fire later.
  const ok = api(async () => streamResponse(textStream()), { headerMs: 40 });
  for (let i = 0; i < 25; i++)
    await ok.streamMessage({ key: KEY, body: {}, signal: control.signal });
  assert.equal(ok.deadlines, 0);
  assert.equal(listeners(), 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(control.signal.aborted, false, "no stale deadline fired");
  // Failed status, protocol failure and model discovery.
  const bad = api(async () => errorResponse(400, "invalid_request_error"));
  for (let i = 0; i < 10; i++)
    await assert.rejects(
      bad.streamMessage({ key: KEY, body: {}, signal: control.signal }),
    );
  assert.equal(bad.deadlines, 0);
  const models = api(
    async () =>
      new Response(JSON.stringify({ data: [], has_more: false }), {
        status: 200,
      }),
  );
  for (let i = 0; i < 10; i++)
    await models.listModels({ key: KEY, signal: control.signal });
  assert.equal(models.deadlines, 0);
  // Timed out.
  const slow = api(stalledFetch(), { headerMs: 15 });
  for (let i = 0; i < 5; i++)
    await assert.rejects(
      slow.streamMessage({ key: KEY, body: {}, signal: control.signal }),
      /CLAUDE_TIMEOUT/,
    );
  assert.equal(slow.deadlines, 0);
  assert.equal(listeners(), 0);
  // Cancelled: prompt, and distinct from a timeout.
  const waiting = api(stalledFetch(), { headerMs: 60000 });
  const started = Date.now();
  const pending = waiting.streamMessage({
    key: KEY,
    body: {},
    signal: control.signal,
  });
  setTimeout(() => control.abort(), 10);
  await assert.rejects(pending, /^Error: CANCELLED$/);
  assert.ok(Date.now() - started < 2000, "cancellation is prompt");
  assert.equal(waiting.deadlines, 0);
  assert.equal(listeners(), 0);
  await assert.rejects(
    waiting.streamMessage({ key: KEY, body: {}, signal: control.signal }),
    /CANCELLED/,
    "an already-cancelled signal never starts a request",
  );
  assert.equal(waiting.deadlines, 0);
});

test("an awaited deadline keeps the process alive until it resolves", async () => {
  // A separate process with nothing else holding its event loop open. With an
  // unreferenced deadline timer it exits before the await settles.
  const module = new URL("../service/anthropic-api.mjs", import.meta.url).href;
  const script = `
    import { AnthropicApi } from ${JSON.stringify(module)};
    const api = new AnthropicApi({
      limits: { headerMs: 150 },
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    });
    try {
      await api.streamMessage({ key: "disposable-fixture-key-000000", body: {} });
      console.log("RESOLVED");
    } catch (error) {
      console.log("OUTCOME " + error.message);
    }
  `;
  const { code, stdout } = await new Promise((resolve) =>
    execFile(
      process.execPath,
      ["--input-type=module", "-e", script],
      { timeout: 30000, windowsHide: true },
      (error, stdout) => resolve({ code: error?.code ?? 0, stdout }),
    ),
  );
  assert.equal(stdout.trim(), "OUTCOME CLAUDE_TIMEOUT");
  assert.equal(code, 0);
});

test("error bodies are read under a byte limit and never buffered whole", async () => {
  const body = (bytes, { endless = false } = {}) => {
    const state = { pulled: 0, cancelled: false };
    const stream = new ReadableStream(
      {
        pull(controller) {
          const next = bytes.subarray(state.pulled, state.pulled + 1024);
          if (next.length) {
            state.pulled += next.length;
            controller.enqueue(next);
          } else if (endless) {
            state.pulled += 1024;
            controller.enqueue(new Uint8Array(1024).fill(120));
          } else controller.close();
        },
        cancel() {
          state.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { res: { body: stream }, state };
  };
  const json = (size) => {
    const base = '{"error":{"type":"overloaded_error","message":"';
    return encoder.encode(base + "x".repeat(size - base.length - 3) + '"}}');
  };
  // Ordinary error body.
  let b = body(json(300));
  assert.equal((await boundedJson(b.res, 4096)).error.type, "overloaded_error");
  // Exactly at the limit is accepted; one byte over is refused.
  b = body(json(4096));
  assert.equal((await boundedJson(b.res, 4096)).error.type, "overloaded_error");
  b = body(json(4097));
  assert.equal(await boundedJson(b.res, 4096), null);
  // Malformed and empty bodies are safe.
  assert.equal(await boundedJson(body(encoder.encode("{not json")).res), null);
  assert.equal(await boundedJson(body(new Uint8Array()).res), null);
  assert.equal(await boundedJson({ body: null }), null);
  // A huge body: reading stops at the limit and the body is cancelled.
  b = body(new Uint8Array(), { endless: true });
  assert.equal(await boundedJson(b.res, 4096), null);
  assert.ok(b.state.cancelled, "the oversized body was cancelled");
  assert.ok(
    b.state.pulled <= 4096 + 2048,
    "it was not consumed past the limit",
  );
  // Through the client: classified by status alone, nothing leaked, no retry.
  let calls = 0;
  b = body(new Uint8Array(), { endless: true });
  const client = api(
    async () => {
      calls++;
      return {
        ok: false,
        status: 400,
        headers: new Headers(),
        body: b.res.body,
      };
    },
    { errorBytes: 4096 },
  );
  await assert.rejects(
    client.streamMessage({ key: KEY, body: {} }),
    (e) =>
      e.message === "CLAUDE_REQUEST_REJECTED" &&
      !String(e.stack).includes("SECRET"),
  );
  assert.equal(calls, 1);
  assert.ok(b.state.cancelled);
  assert.equal(client.deadlines, 0);
  // Cancelling while an oversized body is being read ends promptly.
  const control = new AbortController();
  b = body(new Uint8Array(), { endless: true });
  const slow = api(
    async () => {
      setTimeout(() => control.abort(), 5);
      return {
        ok: false,
        status: 500,
        headers: new Headers(),
        body: b.res.body,
      };
    },
    { errorBytes: 4096, attempts: 3, retryCapMs: 60000 },
  );
  await assert.rejects(
    slow.streamMessage({ key: KEY, body: {}, signal: control.signal }),
    /CANCELLED/,
  );
  assert.equal(slow.deadlines, 0);
});

test("model lifecycle: only documented stages are trusted", async () => {
  const data = [
    { id: "m-active", lifecycle: "active" },
    { id: "m-deprecated", lifecycle: "deprecated" },
    { id: "m-retired", lifecycle: "retired" },
    { id: "m-sunset", lifecycle: "sunset" },
    { id: "m-missing" },
    { id: "m-null", lifecycle: null },
    { id: "m-case", lifecycle: "Active" },
    { id: "m-object", lifecycle: { stage: "active" } },
  ];
  const models = await api(
    async () =>
      new Response(JSON.stringify({ data, has_more: false }), { status: 200 }),
  ).listModels({ key: KEY });
  assert.deepEqual(
    models.map((m) => [m.id, m.lifecycle]),
    [
      ["m-active", "active"],
      ["m-deprecated", "deprecated"],
      ["m-sunset", "unknown"],
      ["m-missing", "unknown"],
      ["m-null", "unknown"],
      ["m-case", "unknown"],
      ["m-object", "unknown"],
    ],
  );
});
