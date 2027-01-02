// Server-only adapter: turns live telemetry from the database into the
// `NIMModel` shape the dashboard/discover components already consume.
//
// The probe pipeline stores raw measurements (ttft, latency, throughput,
// success, congestion, state). The UI contract additionally expects derived
// analytics (session reliability, volatility, routing confidence, incidents,
// …) — those are computed by `enrichModel`, then the real sample-derived
// fields are layered back on top.
import { cache } from "react"
import { unstable_cache } from "next/cache"
import { memoizeInIsolate } from "@/lib/cache/isolate-memo"
import { PAGE_FALLBACK_REVALIDATE, RELIABILITY_REVALIDATE } from "@/lib/config/cadence"
import { prisma } from "@/lib/db/prisma"
import { enrichModel } from "@/lib/operational-engine"
import { speedHistory } from "@/lib/utils"
import type { NIMModel, ModelStatus } from "@/components/dashboard/mock-data"
import type {
  ReliabilityResponse,
  ModelReliability,
  DayUptime,
  HourBucket,
  SlaWindow,
} from "@/lib/reliability-types"

// Sparkline depth per model. At the 10-min probe cadence 30 samples is ~5 h of
// history, which is all the card sparklines render; 60 doubled the rows pulled
// on every cache miss for detail no surface displays.
const RECENT_SAMPLES = 30

// Incidents kept per model: the detail drawer lists at most this many.
const INCIDENTS_PER_MODEL = 12

type SampleRow = {
  timestamp: Date
  ttftMs: number | null
  latencyMs: number
  throughput: number | null
  success: boolean
  timeout: boolean
  congestion: number | null
}

function avg(arr: number[]): number {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0
}

function percentile(arr: number[], pct: number): number {
  if (!arr.length) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  return sorted[Math.min(Math.floor(sorted.length * pct), sorted.length - 1)]
}

function relTime(d: Date): string {
  const diff = Math.floor((Date.now() - d.getTime()) / 1000)
  if (diff < 60) return `${diff}s ago`
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
}

// Build the core (real) NIMModel fields from raw samples + latest snapshot.
// `samples` arrive newest-first; chronological order is used for history series.
function toBaseModel(
  model: { id: string; name: string; provider: string },
  state: ModelStatus,
  congestion01: number,
  ttftMs: number,
  throughput: number,
  lastProbeAt: Date,
  samples: SampleRow[],
): NIMModel {
  const chrono = [...samples].reverse()
  const n = samples.length || 1
  const successRate = samples.filter((s) => s.success).length / n
  const timeoutRate = samples.filter((s) => s.timeout).length / n
  const ttfts = chrono.map((s) => s.ttftMs).filter((v): v is number => v != null)

  const reliability = Math.round(successRate * 100)
  const uptime = Math.round(successRate * 10000) / 100 // two decimals, e.g. 99.95

  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    status: state,
    uptime,
    ttft: Math.round(ttftMs),
    throughput: Math.round(throughput * 10) / 10,
    reliability,
    congestion: Math.round(congestion01 * 100),
    lastChecked: lastProbeAt,
    reliabilityHistory: chrono.map((s) => ({
      score: s.success ? Math.round((1 - (s.congestion ?? 0)) * 100) : 0,
    })),
    throughputHistory: speedHistory(chrono.map((s) => s.throughput)),
    latencyHistory: chrono.map((s) => Math.round(s.latencyMs)),
    // Derived analytics below are placeholders; enrichModel fills real values.
    sessionReliability: { score: 0, state: "stable" },
    volatility: { measure: "stable", score: 0 },
    recovery: "stable",
    congestionTrend: "stable",
    routingConfidence: "moderate_confidence",
    timeoutRate: Math.round(timeoutRate * 1000) / 10, // percentage
    p95Latency: Math.round(percentile(ttfts, 0.95)),
    p99Latency: Math.round(percentile(ttfts, 0.99)),
    queuePressure: "low",
    incidents: [],
  }
}

/**
 * Live model fleet for the dashboard. Returns only chat-capable, active models
 * that have been probed at least once (so every row has a real state).
 */
async function getDashboardModelsUncached(): Promise<NIMModel[]> {
  const rows = await prisma.nIModel.findMany({
    where: { isActive: true },
    select: { id: true, name: true, provider: true, latest: true },
    orderBy: { updatedAt: "desc" },
  })

  // Recent samples per model.
  //
  // This deliberately does NOT use a nested `samples: { take: N }` relation.
  // Prisma applies a to-many `take` in its query engine rather than in SQL: it
  // issues `WHERE "modelId" IN (…)` with no limit, streams back EVERY matching
  // row, and discards all but N per parent client-side. pg_stat_statements
  // measured that at ~115,000 rows returned per call against a ~150k-row table —
  // roughly 11 MB of egress to render 34 sparklines, and the single largest
  // consumer of the Supabase egress budget by two orders of magnitude.
  //
  // The window function makes Postgres do the per-model limiting, so the wire
  // carries ~RECENT_SAMPLES × models rows instead of the whole table. The time
  // bound keeps the scan on the (modelId, timestamp) index; at the 10-min probe
  // cadence 48 h is ~288 samples per model, well past RECENT_SAMPLES.
  const sampleRows = await prisma.$queryRaw<Array<SampleRow & { modelId: string }>>`
    SELECT "modelId", "timestamp", "ttftMs", "latencyMs", throughput, success, timeout, congestion
    FROM (
      SELECT s."modelId", s."timestamp", s."ttftMs", s."latencyMs",
             s.throughput, s.success, s.timeout, s.congestion,
             row_number() OVER (PARTITION BY s."modelId" ORDER BY s."timestamp" DESC) AS rn
      FROM "ModelSample" s
      WHERE s."timestamp" > now() - interval '48 hours'
    ) ranked
    WHERE rn <= ${RECENT_SAMPLES}
    ORDER BY "modelId", "timestamp" DESC
  `

  const samplesByModel = new Map<string, SampleRow[]>()
  for (const s of sampleRows) {
    const list = samplesByModel.get(s.modelId)
    if (list) list.push(s)
    else samplesByModel.set(s.modelId, [s])
  }

  // Real incidents (state transitions recorded by the probe runner), grouped per model.
  const since = new Date(Date.now() - 24 * 3_600_000)
  const incidentRows = await prisma.incident.findMany({
    where: { createdAt: { gte: since } },
    orderBy: { createdAt: "desc" },
    take: 300,
    select: { id: true, createdAt: true, severity: true, message: true, modelId: true },
  })
  const incidentsByModel = new Map<string, NIMModel["incidents"]>()
  for (const inc of incidentRows) {
    if (!inc.modelId) continue
    const list = incidentsByModel.get(inc.modelId) ?? []
    // Rows are newest-first; keep only what the detail drawer can show. A flappy
    // endpoint logs dozens a day, and the full list was ~45% of the model
    // payload serialized into every ISR page entry.
    if (list.length >= INCIDENTS_PER_MODEL) continue
    list.push({ id: inc.id, time: relTime(inc.createdAt), severity: inc.severity, message: inc.message, modelId: inc.modelId })
    incidentsByModel.set(inc.modelId, list)
  }

  const models: NIMModel[] = []

  for (const row of rows) {
    const latest = row.latest
    // Skip never-probed / indeterminate models — the UI status union is
    // healthy | busy | jammed only.
    if (!latest || latest.state === "unknown") continue

    const samples = samplesByModel.get(row.id) ?? []

    const base = toBaseModel(
      { id: row.id, name: row.name, provider: row.provider },
      latest.state as ModelStatus,
      latest.congestion ?? 0,
      latest.ttftMs ?? avg(samples.map((s) => s.ttftMs ?? 0)),
      latest.throughput ?? 0,
      latest.lastProbeAt,
      samples,
    )

    // enrichModel computes session reliability, volatility, routing confidence,
    // queue pressure and status-derived incidents from the real base fields.
    const enriched = enrichModel(base) as unknown as NIMModel

    // enrichModel overwrites latencyHistory with a synthetic series and recomputes
    // timeoutRate / p95 / p99 — restore the real measured values.
    enriched.latencyHistory = base.latencyHistory
    enriched.throughputHistory = base.throughputHistory
    enriched.reliabilityHistory = base.reliabilityHistory
    enriched.timeoutRate = base.timeoutRate
    enriched.p95Latency = base.p95Latency
    enriched.p99Latency = base.p99Latency
    // Real incidents from the DB, not enrichModel's status-derived synthetic ones.
    enriched.incidents = incidentsByModel.get(row.id) ?? []

    models.push(enriched)
  }

  return models
}

export interface FleetTrendPoint {
  t: string // ISO timestamp of the bucket
  ttftMs: number | null
  throughput: number | null
  successRate: number | null // 0–100
}

/**
 * Fleet-wide time series for the trend chart: buckets all samples over the last
 * `hours` into `~bucketMinutes`-wide points (avg TTFT, avg throughput, success
 * rate). Grows denser as the collector runs.
 */
async function getFleetTrendUncached(hours = 12, bucketMinutes = 10): Promise<FleetTrendPoint[]> {
  const bucketSec = bucketMinutes * 60
  const rows = await prisma.$queryRaw<
    Array<{ bucket: Date; n: number; ok: number; avg_ttft: number | null; avg_tput: number | null }>
  >`
    SELECT
      to_timestamp(floor(extract(epoch from "timestamp") / ${bucketSec}) * ${bucketSec}) AS bucket,
      count(*)::int AS n,
      count(*) FILTER (WHERE success)::int AS ok,
      avg("ttftMs") FILTER (WHERE success)::float8 AS avg_ttft,
      avg(throughput) FILTER (WHERE success)::float8 AS avg_tput
    FROM "ModelSample"
    WHERE "timestamp" > now() - (${hours} || ' hours')::interval
    GROUP BY bucket
    ORDER BY bucket ASC
  `

  return rows.map((r) => ({
    t: r.bucket.toISOString(),
    ttftMs: r.avg_ttft != null ? Math.round(r.avg_ttft) : null,
    throughput: r.avg_tput != null ? Math.round(r.avg_tput * 10) / 10 : null,
    successRate: r.n > 0 ? Math.round((r.ok / r.n) * 1000) / 10 : null,
  }))
}

function pct(ok: number, total: number): number | null {
  return total > 0 ? Math.round((ok / total) * 10000) / 100 : null
}

/**
 * Per-model reliability breakdown that backs the uptime calendar (daily success
 * over `days`), the time-of-day latency heatmap (hour-of-day buckets over 30d)
 * and the SLA tracker (1d / 7d / 30d uptime windows). All UTC-bucketed. Sparse
 * by design until the collector has accumulated history.
 */
async function getReliabilityBreakdownUncached(days = 90): Promise<ReliabilityResponse> {
  const models = await prisma.nIModel.findMany({
    where: { isActive: true },
    select: { id: true, name: true, provider: true },
    orderBy: { name: "asc" },
  })

  type DayRow = { modelId: string; day: string; total: number; ok: number; avg_ttft: number | null }
  type HourRow = {
    modelId: string
    hour: number
    total: number
    ok: number
    avg_ttft: number | null
    avg_latency: number | null
  }
  type SlaRow = {
    modelId: string
    t1: number; o1: number
    t7: number; o7: number
    t30: number; o30: number
  }

  const [dayRows, hourRows, slaRows] = await Promise.all([
    prisma.$queryRaw<DayRow[]>`
      SELECT "modelId",
             to_char(("timestamp" AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day,
             count(*)::int AS total,
             count(*) FILTER (WHERE success)::int AS ok,
             avg("ttftMs") FILTER (WHERE success)::float8 AS avg_ttft
      FROM "ModelSample"
      WHERE "timestamp" > now() - (${days} || ' days')::interval
      GROUP BY "modelId", day
    `,
    prisma.$queryRaw<HourRow[]>`
      SELECT "modelId",
             extract(hour FROM ("timestamp" AT TIME ZONE 'UTC'))::int AS hour,
             count(*)::int AS total,
             count(*) FILTER (WHERE success)::int AS ok,
             avg("ttftMs") FILTER (WHERE success)::float8 AS avg_ttft,
             avg("latencyMs") FILTER (WHERE success)::float8 AS avg_latency
      FROM "ModelSample"
      WHERE "timestamp" > now() - interval '30 days'
      GROUP BY "modelId", hour
    `,
    prisma.$queryRaw<SlaRow[]>`
      SELECT "modelId",
             count(*) FILTER (WHERE "timestamp" > now() - interval '1 day')::int AS t1,
             count(*) FILTER (WHERE "timestamp" > now() - interval '1 day' AND success)::int AS o1,
             count(*) FILTER (WHERE "timestamp" > now() - interval '7 days')::int AS t7,
             count(*) FILTER (WHERE "timestamp" > now() - interval '7 days' AND success)::int AS o7,
             count(*)::int AS t30,
             count(*) FILTER (WHERE success)::int AS o30
      FROM "ModelSample"
      WHERE "timestamp" > now() - interval '30 days'
      GROUP BY "modelId"
    `,
  ])

  const daysByModel = new Map<string, DayUptime[]>()
  for (const r of dayRows) {
    const list = daysByModel.get(r.modelId) ?? []
    list.push({ date: r.day, total: r.total, ok: r.ok, uptime: pct(r.ok, r.total) })
    daysByModel.set(r.modelId, list)
  }

  const hoursByModel = new Map<string, Map<number, HourBucket>>()
  for (const r of hourRows) {
    const map = hoursByModel.get(r.modelId) ?? new Map<number, HourBucket>()
    map.set(r.hour, {
      hour: r.hour,
      total: r.total,
      ok: r.ok,
      avgTtft: r.avg_ttft != null ? Math.round(r.avg_ttft) : null,
      avgLatency: r.avg_latency != null ? Math.round(r.avg_latency) : null,
      uptime: pct(r.ok, r.total),
    })
    hoursByModel.set(r.modelId, map)
  }

  const slaByModel = new Map<string, SlaRow>()
  for (const r of slaRows) slaByModel.set(r.modelId, r)

  const win = (total: number, ok: number): SlaWindow => ({ total, ok, uptime: pct(ok, total) })

  const result: ModelReliability[] = models.map((m) => {
    const dayList = (daysByModel.get(m.id) ?? []).sort((a, b) => a.date.localeCompare(b.date))
    const hourMap = hoursByModel.get(m.id)
    const hours: HourBucket[] = Array.from({ length: 24 }, (_, h) =>
      hourMap?.get(h) ?? { hour: h, total: 0, ok: 0, avgTtft: null, avgLatency: null, uptime: null },
    )
    const s = slaByModel.get(m.id)
    return {
      id: m.id,
      name: m.name,
      provider: m.provider,
      days: dayList,
      hours,
      sla: {
        d1: s ? win(s.t1, s.o1) : win(0, 0),
        d7: s ? win(s.t7, s.o7) : win(0, 0),
        d30: s ? win(s.t30, s.o30) : win(0, 0),
      },
    }
  })

  return { updatedAt: new Date().toISOString(), days, models: result }
}

export interface AnomalyResult {
  modelId: string
  name: string
  provider: string
  kind: "latency_spike" | "reliability_drop" | "both"
  recentTtft: number | null
  baselineTtft: number | null
  recentUptime: number | null
  baselineUptime: number | null
}

/**
 * Compare each model's last-1h metrics against its 7d rolling baseline.
 * Flags: TTFT spiked >2x OR uptime dropped >15pp vs baseline.
 * Only returns models that have enough baseline data (≥20 probes in 7d).
 */
async function getAnomalyDataUncached(): Promise<AnomalyResult[]> {
  type AnomalyRow = {
    modelId: string
    name: string
    provider: string
    recent_ttft: number | null
    baseline_ttft: number | null
    recent_ok: number
    recent_total: number
    baseline_ok: number
    baseline_total: number
  }

  const rows = await prisma.$queryRaw<AnomalyRow[]>`
    SELECT
      m.id AS "modelId",
      m.name,
      m.provider::text,
      avg(s."ttftMs") FILTER (WHERE s.timestamp > now() - interval '1 hour' AND s.success)::float8 AS recent_ttft,
      avg(s."ttftMs") FILTER (WHERE s.timestamp > now() - interval '7 days' AND s.timestamp <= now() - interval '1 hour' AND s.success)::float8 AS baseline_ttft,
      count(*) FILTER (WHERE s.timestamp > now() - interval '1 hour' AND s.success)::int AS recent_ok,
      count(*) FILTER (WHERE s.timestamp > now() - interval '1 hour')::int AS recent_total,
      count(*) FILTER (WHERE s.timestamp > now() - interval '7 days' AND s.timestamp <= now() - interval '1 hour' AND s.success)::int AS baseline_ok,
      count(*) FILTER (WHERE s.timestamp > now() - interval '7 days' AND s.timestamp <= now() - interval '1 hour')::int AS baseline_total
    FROM "NIModel" m
    JOIN "ModelSample" s ON s."modelId" = m.id
    WHERE m."isActive" = true
      AND s.timestamp > now() - interval '7 days'
    GROUP BY m.id, m.name, m.provider
    HAVING count(*) FILTER (WHERE s.timestamp > now() - interval '7 days') >= 20
      AND count(*) FILTER (WHERE s.timestamp > now() - interval '1 hour') >= 3
  `

  const anomalies: AnomalyResult[] = []
  for (const r of rows) {
    const recentUptime = r.recent_total > 0 ? (r.recent_ok / r.recent_total) * 100 : null
    const baselineUptime = r.baseline_total > 0 ? (r.baseline_ok / r.baseline_total) * 100 : null

    const latencySpike =
      r.recent_ttft != null && r.baseline_ttft != null && r.baseline_ttft > 0
        ? r.recent_ttft > r.baseline_ttft * 2
        : false

    const reliabilityDrop =
      recentUptime != null && baselineUptime != null
        ? baselineUptime - recentUptime > 15
        : false

    if (!latencySpike && !reliabilityDrop) continue

    anomalies.push({
      modelId: r.modelId,
      name: r.name,
      provider: r.provider,
      kind: latencySpike && reliabilityDrop ? "both" : latencySpike ? "latency_spike" : "reliability_drop",
      recentTtft: r.recent_ttft != null ? Math.round(r.recent_ttft) : null,
      baselineTtft: r.baseline_ttft != null ? Math.round(r.baseline_ttft) : null,
      recentUptime: recentUptime != null ? Math.round(recentUptime * 10) / 10 : null,
      baselineUptime: baselineUptime != null ? Math.round(baselineUptime * 10) / 10 : null,
    })
  }

  return anomalies.sort((a, b) => {
    const score = (x: AnomalyResult) => (x.kind === "both" ? 2 : 1)
    return score(b) - score(a)
  })
}

export interface QuotaStats {
  rateLimitCount: number
  totalProbes: number
  rateLimitPct: number
  windowLabel: string
}

/**
 * Count RateLimit errors vs total probes in the last hour.
 * High rate-limit pct means "model down" readings may actually be throttling.
 */
async function getQuotaStatsUncached(): Promise<QuotaStats> {
  type QuotaRow = { rate_limit: number; total: number }

  const [row] = await prisma.$queryRaw<QuotaRow[]>`
    SELECT
      count(*) FILTER (WHERE "errorCode" = 'RateLimit')::int AS rate_limit,
      count(*)::int AS total
    FROM "ModelSample"
    WHERE timestamp > now() - interval '1 hour'
  `

  const rl = Number(row?.rate_limit ?? 0)
  const total = Number(row?.total ?? 0)
  return {
    rateLimitCount: rl,
    totalProbes: total,
    rateLimitPct: total > 0 ? Math.round((rl / total) * 1000) / 10 : 0,
    windowLabel: "last hour",
  }
}

export interface CatalogFunnel {
  /** Chat-capable models NVIDIA's /v1/models currently lists. */
  listed: number
  /** Of those, the ones we can call and therefore measure. */
  callable: number
}

// The registry sync touches every catalogued row's `updatedAt` once a day, and
// the daily maintenance pass deactivates anything untouched for 72 h. Using the
// same window means "listed" tracks the catalog without a column of its own; a
// model NVIDIA dropped can linger in the count for up to 3 days.
const LISTED_WINDOW_MS = 72 * 3_600_000

/**
 * The dashboard only measures models that answer, so on its own it hides how
 * many NVIDIA lists but doesn't serve. This is the missing denominator.
 */
async function getCatalogFunnelUncached(): Promise<CatalogFunnel> {
  const since = new Date(Date.now() - LISTED_WINDOW_MS)
  const [listed, callable] = await Promise.all([
    prisma.nIModel.count({ where: { updatedAt: { gte: since } } }),
    prisma.nIModel.count({ where: { isActive: true } }),
  ])
  return { listed: Math.max(listed, callable), callable }
}

// ── Caching ──────────────────────────────────────────────────────────────────
// On Cloudflare `unstable_cache` is Workers KV: global, and cheap to read. (On
// Vercel it was durable storage billed like ISR, one unit per 8 KB, which is why
// older notes here avoid it.) The Free plan allows 1,000 KV writes a day, so
// entries are rewritten once per refresh, never per request.
//
// Freshness is ON DEMAND: the collector (GitHub Actions) POSTs
// /api/internal/revalidate every SITE_REFRESH_CYCLES probe cycles, which marks
// the "fleet" tag stale. Each `revalidate` below is only a safety net for when that hook fails.
//
// Refreshing faster than the collector writes cannot surface new data — it just
// re-runs the same query against the same rows. A 30s TTL once drove ~2,880
// cache misses/day and ~15 GB of Supabase egress against a 5 GB cap.

// Page data: one shared copy in the data cache (Workers KV), written by the
// refresh hook, read by every page render.
//
// On Vercel these went straight to the database, because its ISR page cache is
// global: one regeneration per page per refresh. Workers Cache is not. Each
// Cloudflare location keeps its own copy, and the HTML, RSC and query-string
// variants (`?s=busy`, `?fav=1`) of a page are separate entries, so one refresh
// fanned out into ~9 regenerations a cycle (~620/day for / and /discover
// measured 2026-10-17/19), every one re-reading ~RECENT_SAMPLES × models rows
// from Supabase. That roughly doubled the project's egress after the move.
//
// /api/internal/revalidate rebuilds these entries itself right after it
// invalidates "fleet" (see warmFleetData), so the regenerations that follow
// read KV, not Postgres. The "fleet" tag is also what reaches the pages:
// unstable_cache stamps its tags onto the page being rendered, hit or miss,
// which is how revalidateTag("fleet") purges /, /discover and /status.
//
// Note: `lastChecked` comes back from the cache as a JSON string, not a `Date`.
// Consumers already coerce with `new Date(...)`.
const getCachedDashboardModels = unstable_cache(
  getDashboardModelsUncached,
  ["dashboard-models"],
  { revalidate: PAGE_FALLBACK_REVALIDATE, tags: ["fleet"] },
)
export const getCatalogFunnel = unstable_cache(
  getCatalogFunnelUncached,
  ["catalog-funnel"],
  { revalidate: PAGE_FALLBACK_REVALIDATE, tags: ["fleet"] },
)
// Also backs /api/fleet/trend. Page renders use the 12h/10m defaults, the same
// arguments as the API's default range, so the two share one entry.
export const getCachedFleetTrend = unstable_cache(
  (hours: number, bucketMinutes: number) => getFleetTrendUncached(hours, bucketMinutes),
  ["fleet-trend"],
  { revalidate: PAGE_FALLBACK_REVALIDATE, tags: ["fleet"] },
)

const DEFAULT_TREND_HOURS = 12
const DEFAULT_TREND_BUCKET_MINUTES = 10

// Deduplicated within one render.
export const getDashboardModels = cache((): Promise<NIMModel[]> => getCachedDashboardModels())
export const getFleetTrend = cache(
  (hours = DEFAULT_TREND_HOURS, bucketMinutes = DEFAULT_TREND_BUCKET_MINUTES) =>
    getCachedFleetTrend(hours, bucketMinutes),
)

/**
 * Rebuild the page-data entries from the database, once, for the refresh hook.
 *
 * Call right after `revalidateTag("fleet")` in the same request: vinext then
 * skips the entries that call invalidated and writes fresh ones. The pages,
 * purged by the same call, regenerate from these instead of from Postgres.
 */
export async function warmFleetData(): Promise<void> {
  await Promise.all([
    getCachedDashboardModels(),
    getCachedFleetTrend(DEFAULT_TREND_HOURS, DEFAULT_TREND_BUCKET_MINUTES),
    getCatalogFunnel(),
  ])
}

// 90-day / 30-day rollups (~90 KB, the largest entry) whose buckets are days and
// hours, so a 10-minute probe barely moves them. Refreshed hourly, plus on
// demand when the collector reports the fleet's COMPOSITION changed — that is
// what must stay in step with the model table (see /api/internal/revalidate).
export const getReliabilityBreakdown = unstable_cache(
  getReliabilityBreakdownUncached,
  ["reliability-breakdown"],
  { revalidate: RELIABILITY_REVALIDATE, tags: ["fleet-composition"] },
)
export const getAnomalyData = unstable_cache(
  getAnomalyDataUncached,
  ["anomaly-data"],
  { revalidate: PAGE_FALLBACK_REVALIDATE, tags: ["fleet"] },
)
export const getQuotaStats = unstable_cache(
  getQuotaStatsUncached,
  ["quota-stats"],
  { revalidate: PAGE_FALLBACK_REVALIDATE, tags: ["fleet"] },
)

// ── Agent / API reads ────────────────────────────────────────────────────────
// Markdown negotiation and the public /api/fleet/* routes never reach Workers
// Cache, so without this every agent poll re-read KV (see lib/cache/
// isolate-memo.ts). Pages must keep using the functions above.
const AGENT_MEMO_MS = 60_000

export const getDashboardModelsForAgents = memoizeInIsolate(
  (): Promise<NIMModel[]> => getCachedDashboardModels(),
  AGENT_MEMO_MS,
)
export const getFleetTrendForApi = memoizeInIsolate(
  (hours: number, bucketMinutes: number) => getCachedFleetTrend(hours, bucketMinutes),
  AGENT_MEMO_MS,
)
export const getReliabilityBreakdownForApi = memoizeInIsolate(
  (days: number) => getReliabilityBreakdown(days),
  AGENT_MEMO_MS,
)
