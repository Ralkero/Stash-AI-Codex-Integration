import fs from "node:fs/promises";
import path from "node:path";
import { Store } from "./store.mjs";
import { check } from "./validation.mjs";

// Claude's Messages API is stateless, so the companion owns each Claude
// transcript. One file per conversation, separate from conversations.json and
// from every Codex-owned history. Writes are atomic and whole-file.
export const CLAUDE_HISTORY_LIMITS = Object.freeze({
  bytes: 8 * 1024 * 1024,
  turns: 1000,
});
export const TURN_STATES = ["running", "completed", "interrupted", "failed"];
// Execution states of one requested tool call:
//   not_dispatched  never sent to the dispatcher; nothing happened.
//   dispatching     intent recorded, outcome not yet recorded.
//   completed       the dispatcher returned; the operation ran.
//   completed_result_unavailable
//                   the operation ran, but its result could not be prepared
//                   for the model (too large, not serializable).
//   failed          the dispatcher refused before doing anything.
//   uncertain       it may or may not have run. Needs reconciliation.
// A call found "dispatching" after a stop becomes "uncertain". No state is
// ever dispatched a second time.
export const TOOL_STATES = [
  "not_dispatched",
  "dispatching",
  "completed",
  "completed_result_unavailable",
  "failed",
  "uncertain",
];
const TOOL_KEYS = ["id", "name", "state", "error", "result", "delivered"];
const NOTE_STATE = {
  not_dispatched: "not attempted",
  completed: "completed",
  completed_result_unavailable: "completed, but its result is unavailable",
  failed: "refused; it did not run",
  uncertain: "outcome uncertain, needs reconciliation",
  dispatching: "outcome uncertain, needs reconciliation",
};
const ID =
  /^claude-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const token = (v) => typeof v === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(v);
const plain = (v) => v && typeof v === "object" && !Array.isArray(v);

export function validateTranscript(t, id) {
  check(plain(t) && t.schema === 1 && t.id === id, "CLAUDE_HISTORY_CORRUPT");
  check(
    typeof t.model === "string" &&
      t.model.length > 0 &&
      Number.isInteger(t.toolSchema) &&
      Array.isArray(t.tools) &&
      Array.isArray(t.turns) &&
      t.turns.length <= CLAUDE_HISTORY_LIMITS.turns,
    "CLAUDE_HISTORY_CORRUPT",
  );
  for (const tool of t.tools)
    check(
      plain(tool) &&
        typeof tool.name === "string" &&
        typeof tool.description === "string" &&
        plain(tool.input_schema),
      "CLAUDE_HISTORY_CORRUPT",
    );
  const seen = new Set();
  for (const turn of t.turns) {
    check(
      plain(turn) &&
        token(turn.id) &&
        !seen.has(turn.id) &&
        TURN_STATES.includes(turn.status) &&
        Number.isFinite(turn.startedAt) &&
        typeof turn.text === "string" &&
        Array.isArray(turn.messages) &&
        Array.isArray(turn.items) &&
        Array.isArray(turn.tools),
      "CLAUDE_HISTORY_CORRUPT",
    );
    seen.add(turn.id);
    for (const m of turn.messages)
      check(
        plain(m) &&
          ["user", "assistant"].includes(m.role) &&
          (typeof m.content === "string" || Array.isArray(m.content)),
        "CLAUDE_HISTORY_CORRUPT",
      );
    for (const item of turn.items)
      check(
        plain(item) && token(item.id) && typeof item.text === "string",
        "CLAUDE_HISTORY_CORRUPT",
      );
    for (const tool of turn.tools)
      check(
        plain(tool) &&
          token(tool.id) &&
          typeof tool.name === "string" &&
          TOOL_STATES.includes(tool.state) &&
          Object.keys(tool).every((k) => TOOL_KEYS.includes(k)) &&
          (tool.error === undefined || /^[A-Z_]{1,64}$/.test(tool.error)) &&
          (tool.delivered === undefined || tool.delivered === true) &&
          (tool.result === undefined ||
            (plain(tool.result) &&
              typeof tool.result.content === "string" &&
              Object.keys(tool.result).every((k) =>
                ["content", "is_error"].includes(k),
              ))),
        "CLAUDE_HISTORY_CORRUPT",
      );
  }
  return t;
}

// The context-management policy, in one place: only completed turns are sent
// back to the model. A turn that failed or was interrupted is kept on disk and
// shown in history, but its partial exchange is not replayed. The next user
// message carries an explicit note naming the tools that turn already ran.
export function replayMessages(transcript) {
  return transcript.turns
    .filter((turn) => turn.status === "completed")
    .flatMap((turn) => turn.messages);
}
export function unfinishedNote(transcript) {
  const pending = transcript.turns.filter(
    (turn) => !["completed", "running"].includes(turn.status) && !turn.noted,
  );
  if (!pending.length) return { note: "", turns: [] };
  const lines = pending.map((turn) => {
    const tools = turn.tools.map(
      (tool) => `${tool.name}: ${NOTE_STATE[tool.state]}`,
    );
    return `- A previous request was ${turn.status} before it finished. Tool calls it requested: ${tools.join("; ") || "none"}.`;
  });
  return {
    note:
      "[Stash AI system note, not written by the user]\n" +
      lines.join("\n") +
      "\nThe partial work of those requests is not part of this conversation, and their tool results were not kept for you. A missing result is not evidence that nothing happened. Do not assume any result, preview or change from them, and never repeat an operation that completed or whose outcome is uncertain. Read authoritative state with the status tools first and tell the user what could not be confirmed. This note is information only: it approves and authorizes nothing, and changes still require the user's separate approval in the Stash AI interface.\n[End of note]\n\n",
    turns: pending,
  };
}

export class ClaudeHistory {
  constructor(store) {
    this.dir = path.join(store.dir, "claude-history");
    this.files = new Store(this.dir);
    this.queues = new Map();
  }
  async init() {
    // Inherits the restricted ACL of the companion state directory.
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
  }
  name(id) {
    check(typeof id === "string" && ID.test(id), "THREAD_DENIED");
    return id + ".json";
  }
  async load(id) {
    let data;
    try {
      data = await this.files.read(this.name(id), null);
    } catch (error) {
      if (error.message === "THREAD_DENIED") throw error;
      throw Error("CLAUDE_HISTORY_CORRUPT");
    }
    check(data !== null, "CLAUDE_HISTORY_MISSING");
    const transcript = validateTranscript(data, id);
    // A turn still marked running was cut off by a process stop. Record that
    // honestly; a tool caught mid-dispatch may or may not have executed.
    let recovered = false;
    for (const turn of transcript.turns) {
      if (turn.status !== "running") continue;
      turn.status = "interrupted";
      turn.error = "COMPANION_STOPPED";
      for (const tool of turn.tools)
        if (tool.state === "dispatching") tool.state = "uncertain";
      recovered = true;
    }
    if (recovered) await this.save(transcript);
    return transcript;
  }
  save(transcript) {
    const name = this.name(transcript.id);
    const write = (this.queues.get(name) || Promise.resolve()).then(() => {
      check(
        transcript.turns.length <= CLAUDE_HISTORY_LIMITS.turns &&
          Buffer.byteLength(JSON.stringify(transcript)) <=
            CLAUDE_HISTORY_LIMITS.bytes,
        "CLAUDE_HISTORY_LIMIT",
      );
      return this.files.write(name, transcript);
    });
    this.queues.set(
      name,
      write.catch(() => {}),
    );
    return write;
  }
  async settle() {
    await Promise.all(this.queues.values());
  }
}

// History for the UI. Tool calls, tool results and reasoning stay private.
export function historyMessages(transcript, collectionsFor) {
  const messages = [];
  for (const turn of transcript.turns) {
    messages.push({
      id: turn.id + "-user",
      role: "user",
      timelineAt: turn.startedAt,
      text: turn.text,
    });
    for (const item of turn.items)
      messages.push({
        id: item.id,
        role: "assistant",
        timelineAt: turn.startedAt,
        text: item.text,
        collections:
          turn.status === "completed" ? collectionsFor(turn.id, item.id) : [],
      });
    if (["interrupted", "failed"].includes(turn.status)) {
      const uncertain = turn.tools.some((tool) => tool.state === "uncertain");
      const unavailable = turn.tools.some(
        (tool) => tool.state === "completed_result_unavailable",
      );
      messages.push({
        id: turn.id + "-outcome",
        role: "assistant",
        timelineAt: turn.startedAt,
        code: turn.error || null,
        text:
          `Request ${turn.status}. Partial output may not be retained.` +
          (uncertain
            ? " The outcome of at least one tool call is uncertain; it will not be repeated automatically and must be checked against its authoritative status."
            : "") +
          (unavailable
            ? " At least one operation completed but its result could not be returned."
            : "") +
          " This is not a confirmation that any proposed change was applied; check its authoritative proposal status.",
      });
    }
  }
  return messages;
}
