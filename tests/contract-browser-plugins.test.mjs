// Cross-plugin browser contract: Scene Variant Sets -> Session Scene Queue.
// Runs the real provider script and the real consumer function, each loaded
// only from files whose SHA-256 matches the registry. When the pinned sources
// are not present (npm run compatibility:fetch), the tests are reported as
// skipped, never as passed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { REGISTRY, contract } from "../service/compatibility.mjs";
import {
  extraRoots,
  fileHash,
  locate,
  manifestVersion,
} from "../scripts/lib/compat-providers.mjs";

const CONTRACT = "variants.session-queue";
const k = contract(CONTRACT);

// A browser-like context sufficient for the queue's public API. Storage is
// split so tab scoping (sessionStorage) is observable.
function browser({ panel = false } = {}) {
  const session = new Map(),
    local = new Map(),
    listeners = new Map(),
    dispatched = [];
  const storage = (map) => ({
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  });
  let ready = null;
  const document = {
    readyState: "loading",
    addEventListener(type, fn) {
      if (type === "DOMContentLoaded") ready = fn;
    },
    getElementById: (id) =>
      panel && id === "stash-session-queue-panel" ? {} : null,
    querySelector: () => null,
    querySelectorAll: () => [],
    body: {},
  };
  const window = {
    sessionStorage: storage(session),
    localStorage: storage(local),
    performance: { getEntriesByType: () => [{ type: "reload" }] },
    location: new URL("http://stash.local/scenes/1"),
    history: { replaceState() {}, pushState() {} },
    addEventListener(type, fn) {
      (listeners.get(type) || listeners.set(type, []).get(type)).push(fn);
    },
    removeEventListener() {},
    dispatchEvent(event) {
      dispatched.push(event);
      for (const fn of listeners.get(event.type) || []) fn(event);
      return true;
    },
    requestAnimationFrame() {},
    setTimeout() {},
    clearTimeout() {},
    setInterval() {},
    clearInterval() {},
    fetch: () => new Promise(() => {}),
  };
  class Event {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const context = vm.createContext({
    window,
    document,
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    Event,
    CustomEvent: Event,
    PopStateEvent: Event,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    URL,
    URLSearchParams,
    Map,
    Set,
    JSON,
    Date,
    Math,
    Promise,
    setTimeout() {},
    clearTimeout() {},
    // Scene-detail loading is not part of this contract; it never settles.
    fetch: () => new Promise(() => {}),
  });
  return {
    context,
    window,
    document,
    session,
    local,
    dispatched,
    start: () => ready?.(),
  };
}

function provider(found, options) {
  const b = browser(options);
  vm.runInContext(
    fs.readFileSync(path.join(found.dir, "stash-session-queue.js"), "utf8"),
    b.context,
    {
      filename: "stash-session-queue.js",
    },
  );
  // The public API is exposed first thing in init(); later UI setup needs a
  // real page and may stop here, which does not affect the API under test.
  try {
    b.start();
  } catch {}
  return b;
}

// Extracts one named function from the consumer's real source, by brace
// matching, and evaluates it inside the given browser context.
function consumerFunction(found, b, name) {
  const source = fs.readFileSync(
    path.join(found.dir, "ui/scene-variants.js"),
    "utf8",
  );
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found in consumer source`);
  let depth = 0,
    end = source.indexOf("{", start);
  for (let i = end; i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  return vm.runInContext(`(${source.slice(start, end)})`, b.context);
}

function suite(label, queue, variants, skip) {
  test(
    `${label}: the provider exposes its versioned public API`,
    { skip },
    () => {
      const b = provider(queue);
      const api = b.window.StashSessionQueue;
      assert.ok(api, "window.StashSessionQueue is exposed");
      for (const method of k.interface.methods)
        assert.equal(typeof api[method], "function", method);
      assert.equal(
        api.version,
        manifestVersion(queue.dir).version,
        "declared version is the manifest version",
      );
    },
  );

  test(
    `${label}: addMany normalises, preserves order, reports additions and stays tab-scoped`,
    { skip },
    () => {
      const b = provider(queue);
      const api = b.window.StashSessionQueue;
      // Only the consumed method is used, to seed as well as to observe.
      assert.deepEqual([...api.addMany(["5", "6"]).addedSceneIDs], ["5", "6"]);
      const result = api.addMany([7, "6", " 8 ", "", null, "7", "9"]);
      assert.deepEqual([...result.queue], ["5", "6", "7", "8", "9"]);
      assert.deepEqual([...result.addedSceneIDs], ["7", "8", "9"]);
      const again = api.addMany(["5", "9"]);
      assert.deepEqual([...again.addedSceneIDs], []);
      assert.deepEqual([...again.queue], ["5", "6", "7", "8", "9"]);
      assert.deepEqual([...api.addMany([]).addedSceneIDs], []);
      assert.deepEqual([...api.addMany("not-a-list").addedSceneIDs], []);
      assert.ok([...b.session.keys()].length > 0, "state is in sessionStorage");
      assert.ok(
        ![...b.local.values()].some((v) => v.includes('"9"')),
        "queue never written to localStorage",
      );
      // A second tab (fresh sessionStorage) does not see this queue.
      assert.deepEqual(
        [...provider(queue).window.StashSessionQueue.addMany([]).queue],
        [],
      );
    },
  );

  test(
    `${label}: the real consumer adds a family through the real provider`,
    { skip },
    () => {
      const b = provider(queue);
      b.window.StashSessionQueue.addMany(["2"]);
      const add = consumerFunction(variants, b, "addScenesToSessionQueue");
      const result = add(["3", "3", 2, " ", "4"]);
      assert.deepEqual([...result.requestedSceneIDs], ["3", "2", "4"]);
      assert.deepEqual(
        [...result.addedSceneIDs],
        ["3", "4"],
        "already-queued scene is not re-added",
      );
      assert.deepEqual(
        [...b.window.StashSessionQueue.addMany([]).queue],
        ["2", "3", "4"],
      );
      assert.equal(
        JSON.stringify(add([])),
        JSON.stringify({ requestedSceneIDs: [], addedSceneIDs: [] }),
      );
    },
  );

  test(
    `${label}: without the API the consumer uses the event or fails clearly`,
    { skip },
    () => {
      // Provider loaded, but the global removed: the consumer falls back to the
      // provider's own add event when its panel exists.
      const withPanel = provider(queue, { panel: true });
      const api = withPanel.window.StashSessionQueue;
      delete withPanel.window.StashSessionQueue;
      const add = consumerFunction(
        variants,
        withPanel,
        "addScenesToSessionQueue",
      );
      const result = add(["11", "12"]);
      assert.deepEqual([...result.requestedSceneIDs], ["11", "12"]);
      const sent = withPanel.dispatched.find(
        (event) => event.type === k.interface.event,
      );
      assert.ok(sent, "the add event was dispatched");
      assert.equal(
        JSON.stringify(sent.detail),
        JSON.stringify({ sceneIDs: ["11", "12"] }),
      );
      assert.deepEqual(
        [...api.addMany([]).queue],
        ["11", "12"],
        "the provider handled the event",
      );
      // No provider at all: a clear error, nothing silently dropped.
      const none = browser();
      const missing = consumerFunction(
        variants,
        none,
        "addScenesToSessionQueue",
      );
      assert.throws(
        () => missing(["1"]),
        /Session Scene Queue is not available/,
      );
    },
  );
}

for (const pair of k.verifiedCombinations) {
  const queue = locate(REGISTRY, pair.provider);
  const variants = locate(REGISTRY, pair.consumer);
  suite(
    `${CONTRACT} ${pair.consumer} -> ${pair.provider}`,
    queue,
    variants,
    (!queue || !variants) &&
      "pinned provider source not present (npm run compatibility:fetch)",
  );
}

// Opt-in evidence about other copies, such as an installation's plugin
// folders (STASH_COMPAT_PROVIDER_ROOTS or compatibility/providers.local.json).
// Labelled "unregistered": it shows how that copy behaves, but does not make
// it a verified implementation.
const registered = new Set(
  ["stash-session-queue", "scene-metadata-variants-v1"].flatMap((cid) =>
    REGISTRY.components[cid].implementations
      .filter((m) => m.files)
      .flatMap((m) => Object.values(m.files)),
  ),
);
for (const root of extraRoots()) {
  const queueDir = path.join(root, "stash-session-queue");
  const variantsDir = path.join(root, "scene-metadata-variants-v1");
  const queueFile = fileHash(path.join(queueDir, "stash-session-queue.js"));
  const variantsFile = fileHash(path.join(variantsDir, "ui/scene-variants.js"));
  if (!queueFile || !variantsFile) continue;
  if (registered.has(queueFile) && registered.has(variantsFile)) continue;
  const qv = manifestVersion(queueDir)?.version,
    vv = manifestVersion(variantsDir)?.version;
  suite(
    `${CONTRACT} unregistered copies scene-metadata-variants-v1 ${vv} -> stash-session-queue ${qv} (${root})`,
    { dir: queueDir },
    { dir: variantsDir },
    false,
  );
}

test(`${CONTRACT}: every verified combination names registered implementations`, () => {
  assert.equal(k.status, "verified-source");
  for (const pair of k.verifiedCombinations)
    for (const id of [pair.consumer, pair.provider])
      assert.ok(k.validation.implementations.includes(id), id);
});
