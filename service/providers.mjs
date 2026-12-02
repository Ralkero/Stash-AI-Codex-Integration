import { EventEmitter } from "node:events";
import { check } from "./validation.mjs";

export const PROVIDERS = ["claude", "codex"];
// A record written before providers existed belongs to Codex, permanently.
export const providerOf = (conversation) =>
  conversation?.provider === "claude" ? "claude" : "codex";

// A live, read-only view of one provider's conversations. The Codex storage
// router validates every record it is shown, so it is shown only its own.
export function conversationView(conversations, provider) {
  const rows = () => conversations.filter((c) => providerOf(c) === provider);
  return {
    get length() {
      return rows().length;
    },
    find: (fn) => rows().find(fn),
    some: (fn) => rows().some(fn),
    filter: (fn) => rows().filter(fn),
    map: (fn) => rows().map(fn),
    [Symbol.iterator]: () => rows()[Symbol.iterator](),
  };
}

// Routes each conversation to the provider recorded when it was created.
// There is no fallback path: a conversation never changes provider, and one
// provider failing is never answered by the other.
export class Providers extends EventEmitter {
  constructor({ conversations, codex, claude }) {
    super();
    Object.assign(this, { conversations, codex, claude });
    for (const [name, runtime] of [
      ["codex", codex],
      ["claude", claude],
    ]) {
      runtime.on("notification", (m) => {
        const id = m.params?.threadId;
        // An event is accepted only from the provider that owns the thread.
        if (id && this.owner(id) === name) this.emit("notification", m, name);
      });
      runtime.on("unavailable", (code) => this.emit("unavailable", name, code));
    }
    this.threads = { has: (id) => this.runtime(id).threads.has(id) };
  }
  owner(id) {
    const c = this.conversations.find((c) => c.id === id);
    return c ? providerOf(c) : null;
  }
  runtime(id) {
    const owner = this.owner(id);
    check(owner, "THREAD_DENIED");
    return this[owner];
  }
  resume(id) {
    return this.runtime(id).resume(id);
  }
  read(id) {
    return this.runtime(id).read(id);
  }
  turn(id, text) {
    return this.runtime(id).turn(id, text);
  }
  interrupt(id, turnId) {
    return this.runtime(id).interrupt(id, turnId);
  }
  async close() {
    await Promise.allSettled([this.codex.close(), this.claude.close()]);
  }
}
