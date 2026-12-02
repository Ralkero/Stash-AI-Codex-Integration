import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { TagCleanupAdapter } from "./tag-cleanup-adapter.mjs";
import { id, check } from "./validation.mjs";
// The complete selection sourceMatches() and the cleanup manifest depend on.
const SCENE =
  "id title details rating100 updated_at created_at date code director urls organized custom_fields tags{id name} studio{id name} performers{id name} groups{group{id name} scene_index} galleries{id} stash_ids{endpoint stash_id} files{basename width height}";
// 500 scenes become 25 requests, two at a time.
const BATCH = Object.freeze({
  size: 20,
  max: 25,
  concurrency: 2,
  timeoutMs: 20000,
});
export class ExactCharacterAdapter extends TagCleanupAdapter {
  async environment() {
    const environment = await super.environment();
    const root = path.join(os.homedir(), ".stash/plugins/scene-auto-tagger");
    const ownerHashes = {};
    for (const n of [
      "scene-auto-tagger.js",
      "identity-eligibility-source.js",
      "identity-local-review.json",
    ])
      ownerHashes[n] = createHash("sha256")
        .update(await fs.readFile(path.join(root, n)))
        .digest("hex");
    return { ...environment, exactCharacterSchema: 1, ownerHashes };
  }
  async scene(sceneId) {
    const r = await this.stash.query(
      `query($id:ID!){findScene(id:$id){${SCENE}}}`,
      { id: id(sceneId) },
    );
    check(r.findScene, "SCENE_NOT_FOUND");
    return r.findScene;
  }
  // Reads many scenes with aliased singular lookups, a bounded number per
  // request. Returns Map(sceneId -> { scene } | { error }) with one entry per
  // requested ID. A null alias is that scene's own SCENE_NOT_FOUND. A batch
  // that fails as a whole says nothing about its scenes: each of them is then
  // read individually, so one bad scene cannot hide or exclude the others.
  async scenes(
    sceneIds,
    { batchSize = BATCH.size, concurrency = BATCH.concurrency } = {},
  ) {
    const ids = [...new Set(sceneIds.map(id))];
    check(
      Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= BATCH.max,
      "INVALID_INPUT",
    );
    const results = new Map();
    const batches = [];
    for (let i = 0; i < ids.length; i += batchSize)
      batches.push(ids.slice(i, i + batchSize));
    const single = async (sceneId) => {
      try {
        results.set(sceneId, { scene: await this.scene(sceneId) });
      } catch (error) {
        results.set(sceneId, { error });
      }
    };
    const read = async (batch) => {
      let data;
      try {
        data = await this.stash.query(
          `query(${batch.map((_, i) => `$id${i}:ID!`).join(",")}){${batch.map((_, i) => `s${i}:findScene(id:$id${i}){${SCENE}}`).join(" ")}}`,
          Object.fromEntries(batch.map((value, i) => ["id" + i, value])),
          { timeoutMs: BATCH.timeoutMs },
        );
      } catch {
        for (const sceneId of batch) await single(sceneId);
        return;
      }
      for (const [i, sceneId] of batch.entries()) {
        const scene = data["s" + i];
        // Trust a row only when it is the scene that alias asked for.
        if (scene === null || scene === undefined)
          results.set(sceneId, { error: Error("SCENE_NOT_FOUND") });
        else if (scene.id === sceneId) results.set(sceneId, { scene });
        else await single(sceneId);
      }
    };
    let next = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(concurrency, batches.length) },
        async () => {
          while (next < batches.length) await read(batches[next++]);
        },
      ),
    );
    return results;
  }
  async definitions(values) {
    check(values.length > 0 && values.length <= 50, "EXACT_TAG_LIMIT");
    values.forEach(id);
    const r = await this.stash.query(
      `query(${values.map((_, i) => `$t${i}:ID!`).join(",")}){${values.map((_, i) => `t${i}:findTag(id:$t${i}){id name description aliases ignore_auto_tag parents{id name}}`).join(" ")}}`,
      Object.fromEntries(values.map((v, i) => ["t" + i, v])),
    );
    return values.map((_, i) => r["t" + i]);
  }
  // Inherits only the audited one-scene BulkSceneUpdate REMOVE construction.
  // Never accepts a replacement full Tag array, additions or definition writes.
}
