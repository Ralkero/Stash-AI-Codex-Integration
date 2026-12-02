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
// not_dispatched -> dispatching -> completed | failed. A turn that ends while a
// tool is still "dispatching" leaves it "uncertain"; it is never replayed.
export const TOOL_STATES = [
  "not_dispatched",
  "dispatching",
  "completed",
  "failed",
  "uncertain",
];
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
          TOOL_STATES.includes(tool.state),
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
    const tools = turn.tools
      .filter((tool) => tool.state !== "not_dispatched")
      .map(
        (tool) =>
          `${tool.name} (${tool.state === "uncertain" ? "outcome uncertain" : tool.state})`,
      );
    return `- A previous request was ${turn.status} before it finished. Tools it had already run: ${tools.join(", ") || "none"}.`;
  });
  return {
    note:
      "[Stash AI system note, not written by the user]\n" +
      lines.join("\n") +
      "\nThe partial work of those requests is not part of this conversation. Do not assume any result, preview or change from them. Re-read authoritative state with the status tools before relying on it, and never repeat an operation whose outcome is uncertain.\n[End of note]\n\n",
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
      messages.push({
        id: turn.id + "-outcome",
        role: "assistant",
        timelineAt: turn.startedAt,
        code: turn.error || null,
        text:
          `Request ${turn.status}. Partial output may not be retained.` +
          (uncertain
            ? " A tool call was in progress when the request stopped; its outcome is uncertain and it will not be repeated automatically."
            : "") +
          " This is not a confirmation that any proposed change was applied; check its authoritative proposal status.",
      });
    }
  }
  return messages;
}
