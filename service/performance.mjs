import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

// In-memory GraphQL and SQLite performance counters. Aggregates only: a query
// is known by a hash of its document and a short structural label. Nothing
// here holds query text, variables, responses, errors, credentials or paths.
// Everything is bounded and is lost when the companion stops.
export const PERFORMANCE_LIMITS = Object.freeze({
  fingerprints: 128, // distinct query documents tracked individually
  samples: 256, // most recent durations kept per fingerprint, for p95
  projections: 8, // most recent SQLite projections kept
  tables: 128, // tables reported per projection
});

// Operation type plus the first root field or operation name, for example
// "query findScene" or "mutation sceneUpdate". Schema identifiers only.
export function operationLabel(document) {
  const text = typeof document === "string" ? document : "";
  const head = /^\s*(query|mutation|subscription)?\s*([A-Za-z_]\w*)?/.exec(
    text,
  );
  const type = head?.[1] || "query";
  const body = text.slice(text.indexOf("{") + 1);
  const field = /^\s*(?:[A-Za-z_]\w*\s*:\s*)?([A-Za-z_]\w*)/.exec(body)?.[1];
  const name = head?.[2] && head[1] ? head[2] : field;
  return (type + " " + (name || "unknown")).slice(0, 80);
}
export const fingerprint = (document) =>
  createHash("sha256").update(String(document)).digest("hex").slice(0, 16);

function percentile(samples, fraction) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)
  ];
}
const round = (value) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 100) / 100
    : null;

export class PerformanceMonitor {
  constructor({ limits = {}, now = () => performance.now() } = {}) {
    this.limits = { ...PERFORMANCE_LIMITS, ...limits };
    this.now = now;
    this.startedAt = Date.now();
    this.queries = new Map();
    this.overflow = null;
    this.inFlight = 0;
    this.total = 0;
    this.projections = [];
  }
  entry(document) {
    const key = fingerprint(document);
    let entry = this.queries.get(key);
    if (entry) return entry;
    if (this.queries.size >= this.limits.fingerprints)
      // Beyond the cap, further documents share one bucket.
      return (this.overflow ||= this.blank(
        "other",
        "(over fingerprint limit)",
      ));
    entry = this.blank(key, operationLabel(document));
    this.queries.set(key, entry);
    return entry;
  }
  blank(key, operation) {
    return {
      fingerprint: key,
      operation,
      count: 0,
      ok: 0,
      failed: 0,
      timeouts: 0,
      totalMs: 0,
      maxMs: 0,
      samples: [],
      next: 0,
      requestBytes: 0,
      responseBytes: 0,
      responsesMeasured: 0,
    };
  }
  // Call when a request is sent; call the returned function once it settles.
  begin(document, requestBytes) {
    const entry = this.entry(document),
      started = this.now();
    this.inFlight++;
    let settled = false;
    return ({ ok, timeout = false, responseBytes = null } = {}) => {
      if (settled) return;
      settled = true;
      const elapsed = Math.max(0, this.now() - started);
      this.inFlight--;
      this.total++;
      entry.count++;
      if (ok) entry.ok++;
      else entry.failed++;
      if (timeout) entry.timeouts++;
      entry.totalMs += elapsed;
      entry.maxMs = Math.max(entry.maxMs, elapsed);
      // Fixed-size ring: only the most recent samples inform the percentile.
      entry.samples[entry.next] = elapsed;
      entry.next = (entry.next + 1) % this.limits.samples;
      if (Number.isInteger(requestBytes)) entry.requestBytes += requestBytes;
      if (Number.isInteger(responseBytes)) {
        entry.responseBytes += responseBytes;
        entry.responsesMeasured++;
      }
    };
  }
  // One SQLite projection. Names of tables and numbers only.
  projection(record) {
    this.projections.push({
      at: Date.now(),
      outcome: record.outcome === "ok" ? "ok" : "failed",
      durationMs: round(record.durationMs),
      totalRows: record.totalRows ?? null,
      heapBeforeBytes: record.heapBefore ?? null,
      heapAfterBytes: record.heapAfter ?? null,
      rssBeforeBytes: record.rssBefore ?? null,
      rssAfterBytes: record.rssAfter ?? null,
      hashesReused: record.hashesReused ?? null,
      tables: (record.tables || []).slice(0, this.limits.tables).map((t) => ({
        table: String(t.table).slice(0, 80),
        rows: t.rows,
        readMs: round(t.readMs),
      })),
    });
    while (this.projections.length > this.limits.projections)
      this.projections.shift();
  }
  summary() {
    const rows = [
      ...this.queries.values(),
      ...(this.overflow ? [this.overflow] : []),
    ]
      .filter((e) => e.count)
      .map((e) => ({
        fingerprint: e.fingerprint,
        operation: e.operation,
        count: e.count,
        ok: e.ok,
        failed: e.failed,
        timeouts: e.timeouts,
        totalMs: round(e.totalMs),
        averageMs: round(e.totalMs / e.count),
        maxMs: round(e.maxMs),
        // 95th percentile of the most recent samples only (see sampleWindow).
        p95Ms: round(percentile(e.samples, 0.95)),
        sampleCount: e.samples.length,
        requestBytes: e.requestBytes,
        averageRequestBytes: round(e.requestBytes / e.count),
        // null when no response size could be measured without copying it.
        responseBytes: e.responsesMeasured ? e.responseBytes : null,
        averageResponseBytes: e.responsesMeasured
          ? round(e.responseBytes / e.responsesMeasured)
          : null,
        responsesMeasured: e.responsesMeasured,
      }))
      .sort((a, b) => b.totalMs - a.totalMs);
    const sum = (key) => rows.reduce((n, r) => n + (r[key] || 0), 0);
    return {
      schema: 1,
      startedAt: this.startedAt,
      sampleWindow: this.limits.samples,
      fingerprintLimit: this.limits.fingerprints,
      graphql: {
        total: this.total,
        inFlight: this.inFlight,
        failed: sum("failed"),
        timeouts: sum("timeouts"),
        requestBytes: sum("requestBytes"),
        responseBytes: rows.some((r) => r.responseBytes !== null)
          ? sum("responseBytes")
          : null,
        distinct: rows.length,
        queries: rows,
        slowest: [...rows]
          .sort((a, b) => b.maxMs - a.maxMs)
          .slice(0, 5)
          .map(({ fingerprint, operation, maxMs, p95Ms }) => ({
            fingerprint,
            operation,
            maxMs,
            p95Ms,
          })),
      },
      sqlite: { projections: [...this.projections] },
    };
  }
}
