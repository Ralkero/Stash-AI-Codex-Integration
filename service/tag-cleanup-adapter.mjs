// Dedicated native scene-tag projection and REMOVE-only adapter. No model query text.
import { check, id, integer } from "./validation.mjs";
import {
  LIMITS,
  hash,
  tagIds,
  same,
  RECURRENCE_PROTECTED_TAGS,
} from "./tag-cleanup-policy.mjs";
import { TESTED_RUNTIME } from "./runtime.mjs";
import {
  COMPANION_VERSION,
  accepts,
  contract,
  environment,
} from "./compatibility.mjs";
// Installation-specific dependency audit, from the compatibility registry
// (environment scene-tag-cleanup). New/upgraded enabled plugins require review
// before this destructive workflow is usable; names alone are not trust.
const CLEANUP = environment("scene-tag-cleanup");
const TAGS = contract(CLEANUP.ownerContract);
const ALLOWED = CLEANUP.enabledPluginAllowlist;
// Plugin ID -> the audited baseline version (first listed). Kept in its
// historical shape for callers; the gate itself checks the full lists.
export const AUDITED_PLUGINS = Object.freeze(
  Object.fromEntries(Object.entries(ALLOWED).map(([id, v]) => [id, v[0]])),
);
export class TagCleanupAdapter {
  constructor(stash) {
    this.stash = stash;
  }
  async environment() {
    const r = await this.stash.query(
      "{version{version hash} plugins{id version enabled hooks{hooks}} configuration{plugins}}",
    );
    const versions = Object.fromEntries(
      r.plugins.map((p) => [p.id, p.version]),
    );
    check(
      r.version?.version === CLEANUP.stash.version &&
        r.version?.hash === CLEANUP.stash.hash,
      "CLEANUP_NATIVE_UNTESTED",
    );
    check(
      Object.entries(CLEANUP.requiredPlugins).every(([pid, allowed]) =>
        allowed.includes(versions[pid]),
      ),
      "CLEANUP_OWNER_UNTESTED",
    );
    check(
      r.plugins.every(
        (p) =>
          typeof p.enabled === "boolean" &&
          (!p.enabled ||
            (Object.hasOwn(ALLOWED, p.id) &&
              ALLOWED[p.id].includes(p.version) &&
              !(CLEANUP.forbidHooks && (p.hooks || []).length))),
      ) && r.plugins.some((p) => p.id === TAGS.interface.pluginId && p.enabled),
      "CLEANUP_PLUGIN_DEPENDENCY_UNTESTED",
    );
    return {
      serviceVersion: COMPANION_VERSION,
      toolContract: 10,
      runtimeVersion: TESTED_RUNTIME,
      native: r.version,
      owner: versions["scene-auto-tagger"],
      plugins: versions,
      enabled: r.plugins
        .filter((p) => p.enabled)
        .map((p) => p.id)
        .sort(),
      configHash: hash(r.configuration.plugins),
    };
  }
  async page(after = 0) {
    integer(after, 0, 2147483647);
    const r = await this.stash.query(
      'query($after:Int!){findScenes(scene_filter:{id:{value:$after,modifier:GREATER_THAN}},filter:{per_page:100,sort:"id",direction:ASC}){count scenes{id updated_at tags{id} studio{id} groups{group{id}}}}}',
      { after },
    );
    check(r.findScenes.scenes.length <= LIMITS.page, "AUDIT_PAGE_INVALID");
    const rows = r.findScenes.scenes.map((s) => ({
      id: id(s.id),
      updatedAt: s.updated_at,
      tags: tagIds(s.tags.map((t) => t.id)),
      studio: s.studio?.id || null,
      groups: s.groups.map((g) => id(g.group.id)).sort(),
    }));
    let previous = after;
    for (const row of rows) {
      check(
        Number(row.id) > previous && Number.isFinite(Date.parse(row.updatedAt)),
        "AUDIT_CURSOR_INVALID",
      );
      previous = Number(row.id);
    }
    // `remaining` counts scenes after the cursor. Scene IDs are positive, so
    // at cursor 0 it is the whole library: no separate total query is needed.
    integer(r.findScenes.count, 0, 2147483647);
    return { rows, remaining: r.findScenes.count };
  }
  async catalog(kind) {
    check(["studios", "groups"].includes(kind));
    const name = kind === "studios" ? "findStudios" : "findGroups";
    const rows = [];
    let expected;
    for (let page = 1; page <= 100; page++) {
      const r = (
        await this.stash.query(
          `query($page:Int!){${name}(filter:{page:$page,per_page:100,sort:"id",direction:ASC}){count ${kind}{id name}}}`,
          { page },
        )
      )[name];
      integer(r.count, 0, 10000);
      expected ??= r.count;
      check(
        expected === r.count && r[kind].length <= 100,
        "ENTITY_CATALOG_CHANGED",
      );
      for (const t of r[kind]) {
        id(t.id);
        check(
          typeof t.name === "string" &&
            t.name.length <= 500 &&
            (!rows.length || Number(t.id) > Number(rows.at(-1).id)),
          "ENTITY_CATALOG_INVALID",
        );
        rows.push(t);
      }
      check(rows.length <= expected, "ENTITY_CATALOG_INVALID");
      if (rows.length === expected) return rows;
      check(r[kind].length > 0, "ENTITY_CATALOG_INCOMPLETE");
    }
    throw Error("ENTITY_CATALOG_INCOMPLETE");
  }
  async tags(ids) {
    check(
      ids.length > 0 && ids.length <= 50 && new Set(ids).size === ids.length,
    );
    const variables = Object.fromEntries(ids.map((v, i) => ["id" + i, id(v)]));
    const fields = ids
      .map(
        (_, i) =>
          `t${i}:findTag(id:$id${i}){id name aliases ignore_auto_tag parents{id name}}`,
      )
      .join(" ");
    const native = await this.stash.query(
      `query(${ids.map((_, i) => `$id${i}:ID!`).join(",")}){${fields}}`,
      variables,
    );
    const r = await this.stash.query(
      "mutation($plugin_id:ID!,$args:Map){runPluginOperation(plugin_id:$plugin_id,args:$args)}",
      {
        plugin_id: TAGS.interface.pluginId,
        args: { mode: TAGS.interface.mode, kind: "tags", tagIds: ids },
      },
    );
    const owner =
      typeof r.runPluginOperation === "string"
        ? JSON.parse(r.runPluginOperation)
        : r.runPluginOperation;
    check(
      owner.owner === TAGS.interface.pluginId &&
        owner.apiVersion === TAGS.apiVersion &&
        owner.authority === TAGS.envelope.authority &&
        accepts(CLEANUP.ownerContract, owner.ownerVersion) &&
        owner.readOnly === TAGS.envelope.readOnly &&
        owner.tagDetailSchema === TAGS.envelope.tagDetailSchema &&
        owner.sceneTagPolicy?.schema === TAGS.envelope.sceneTagPolicySchema &&
        same(
          owner.sceneTagPolicy.blockedNewAssignments,
          RECURRENCE_PROTECTED_TAGS,
        ) &&
        owner.tags?.length === ids.length,
      "CLEANUP_OWNER_INVALID",
    );
    return ids.map((value, i) => {
      const t = native["t" + i],
        o = owner.tags[i];
      check(t && t.id === value && o.id === value, "CLEANUP_TAG_UNAVAILABLE");
      check(
        typeof t.name === "string" &&
          t.name.length <= 500 &&
          Array.isArray(t.parents) &&
          t.parents.length <= 100 &&
          Array.isArray(t.aliases) &&
          t.aliases.length <= 100 &&
          t.aliases.every((a) => typeof a === "string" && a.length <= 500) &&
          typeof t.ignore_auto_tag === "boolean" &&
          t.parents.every(
            (p) => p && typeof p.name === "string" && p.name.length <= 500,
          ),
        "CLEANUP_TAG_INVALID",
      );
      t.parents.forEach((p) => id(p.id));
      check(
        o.status === "available" &&
          same(o.evidence, {
            id: t.id,
            name: t.name,
            ignore_auto_tag: t.ignore_auto_tag,
            parents: t.parents,
          }),
        "CLEANUP_EVIDENCE_RACE",
      );
      check(
        [
          "unregistered",
          "ignored",
          "other-parent",
          "conflicting-parents",
          "conflicting-rules",
          "invalid-reference",
          "character-parent",
          "registered-character",
          "owner-excluded",
        ].includes(o.reason),
        "CLEANUP_OWNER_INVALID",
      );
      check(
        [
          "unknown",
          "character-parent",
          "registered-character",
          "owner-excluded",
        ].includes(o.classification),
        "CLEANUP_OWNER_INVALID",
      );
      return {
        tag: t,
        owner: o,
        evidence: hash({ tag: t, owner: o, version: owner.ownerVersion }),
      };
    });
  }
  async scene(sceneId) {
    return this.stash.getSceneState(id(sceneId));
  }
  // Calling code must hold a durable exact-plan approval. Only one scene and
  // REMOVE are constructible here; the full tag set is never replaced.
  async remove(sceneId, removals) {
    const ids = tagIds(removals);
    check(ids.length > 0);
    return this.stash.query(
      "mutation($input:BulkSceneUpdateInput!){bulkSceneUpdate(input:$input){id}}",
      {
        input: { ids: [id(sceneId)], tag_ids: { ids, mode: "REMOVE" } },
      },
    );
  }
}
