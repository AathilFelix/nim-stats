// vinext's KV data cache, minus the path-tag lookups this site never needs.
//
// Each unstable_cache read gets the rendering route's implicit path tags
// ("_N_T_/", "_N_T_/layout", "_N_T_/page", ...) as soft tags, and the stock
// adapter reads an invalidation marker from KV for every one of them. Only
// revalidatePath() ever writes those markers, and this site never calls it: the
// refresh hook invalidates by tag ("fleet", "fleet-composition") only. So every
// one of those reads came back not_found, and the parallel reads in one render
// each fetched the same markers again. They were ~70% of all KV reads, and
// their count grows with every page regeneration (each refresh × location ×
// page variant).
//
// Dropping the implicit tags from the soft tags leaves real tag invalidation
// untouched: entry tags are still checked against their markers. If the site
// ever starts calling revalidatePath(), delete this adapter (tests/kv-data-
// adapter.test.ts fails first, as a reminder).

import createKvDataCacheAdapter, { KVCacheHandler } from "@vinext/cloudflare/cache/kv-data-adapter.runtime"

export const IMPLICIT_TAG_PREFIX = "_N_T_"

type GetContext = Parameters<KVCacheHandler["get"]>[1]

/** The soft tags worth a KV read: everything but the implicit path tags. */
export function withoutImplicitSoftTags(ctx: GetContext): GetContext {
  if (!ctx || typeof ctx !== "object") return ctx
  const softTags = (ctx as { softTags?: unknown }).softTags
  if (!Array.isArray(softTags)) return ctx
  return {
    ...ctx,
    softTags: softTags.filter((t) => !(typeof t === "string" && t.startsWith(IMPLICIT_TAG_PREFIX))),
  } as GetContext
}

type AdapterArgs = Parameters<typeof createKvDataCacheAdapter>[0]

export default function createSiteKvDataCacheAdapter(args: AdapterArgs) {
  const handler = createKvDataCacheAdapter(args) as KVCacheHandler
  const get = handler.get.bind(handler)
  handler.get = (key, ctx) => get(key, withoutImplicitSoftTags(ctx))
  return handler
}
