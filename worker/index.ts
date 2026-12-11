import {
  type Current,
  type GroupIndex,
  groupFor,
  MAX_BLOCK,
  MAX_CURRENT,
  MAX_INDEX,
  MAX_MANIFEST,
  MAX_QUERY_BYTES,
  type Manifest,
  Memo,
  type PackedBlock,
  type PackedPage,
  type Poi,
  parseJSON,
  readBytes,
  readImmutable,
  readRange,
  record,
  releaseFor,
  ServiceError,
  UUID,
  validateBlock,
  validateCurrent,
  validateIndex,
  validateManifest,
} from "./data.ts";
import {
  type Bounds,
  type Coverage,
  cellFor,
  cellsForBounds,
  coverageStatus,
  intersects,
  normalizeLongitude,
  queryBounds,
} from "./geo.ts";
import { formatPoi, type MatchedPoi, matchPoi } from "./poi.ts";

export { Coordinator } from "./coordinator.ts";

const PUBLISHED_TTL_MS = 60_000;
const REVISION_REFRESH_COOLDOWN_MS = 5_000;
const MANIFEST_MEMO_BYTES = 8 * 1024 * 1024;
const INDEX_MEMO_BYTES = 4 * 1024 * 1024;
const BLOCK_MEMO_BYTES = 4 * 1024 * 1024;

const memos = new WeakMap<
  Env,
  {
    published: Memo<Current | null>;
    manifests: Memo<{ manifest: Manifest; bbox: Bounds; packs: Set<string> }>;
    indexes: Memo<GroupIndex>;
    blocks: Memo<Poi[]>;
    lastForcedRefreshAt: number;
  }
>();

function memo(env: Env) {
  let value = memos.get(env);

  if (!value) {
    value = {
      published: new Memo(0, PUBLISHED_TTL_MS),
      manifests: new Memo(MANIFEST_MEMO_BYTES),
      indexes: new Memo(INDEX_MEMO_BYTES),
      blocks: new Memo(BLOCK_MEMO_BYTES),
      lastForcedRefreshAt: 0,
    };
    memos.set(env, value);
  }

  return value;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function numeric(
  params: URLSearchParams,
  key: string,
  fallback: number | null,
  minimum: number,
  maximum: number,
): number {
  const raw = params.get(key);

  if (raw === null && fallback !== null) return fallback;

  if (
    raw === null ||
    raw.trim() === "" ||
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)
  )
    throw new ServiceError(400, `invalid_${key}`);

  const value = Number(raw);

  if (!Number.isFinite(value) || value < minimum || value > maximum)
    throw new ServiceError(400, `invalid_${key}`);

  return value;
}

async function authorize(request: Request, env: Env): Promise<void> {
  if (!env.PUBLISH_TOKEN || env.PUBLISH_TOKEN.length < 32)
    throw new ServiceError(503, "publish_not_configured");

  const header = request.headers.get("Authorization") ?? "";

  if (!header.startsWith("Bearer ") || header.length > 4096)
    throw new ServiceError(401, "unauthorized");

  const encoder = new TextEncoder();
  const [expected, received] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(env.PUBLISH_TOKEN)),
    crypto.subtle.digest("SHA-256", encoder.encode(header.slice(7))),
  ]);

  if (!crypto.subtle.timingSafeEqual(expected, received))
    throw new ServiceError(401, "unauthorized");
}

function coordinator(env: Env): DurableObjectStub {
  return env.COORDINATOR.get(env.COORDINATOR.idFromName("global"));
}

async function readPublished(env: Env): Promise<Current | null> {
  const response = await coordinator(env).fetch(
    "https://coordinator/admin/state",
  );

  if (!response.ok) throw new ServiceError(503, "coordinator_unavailable");

  const current = parseJSON(await readBytes(response.body, MAX_CURRENT));

  if (current !== null) validateCurrent(current);

  return current;
}

async function published(
  env: Env,
  ctx: ExecutionContext,
  refresh = false,
): Promise<Current | null> {
  const loaded = await memo(env).published.load(
    "current",
    ctx,
    async () => ({ value: await readPublished(env), size: 0 }),
    refresh,
  );

  return loaded.value;
}

async function query(
  url: URL,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const nearest = url.pathname === "/api/osm/nearest";

  for (const key of [
    "lat",
    "lng",
    "radius",
    "limit",
    "q",
    "page",
    "revision",
  ]) {
    if (url.searchParams.getAll(key).length > 1)
      throw new ServiceError(400, "duplicate_parameter");
  }

  const lat = numeric(url.searchParams, "lat", null, -90, 90);
  const lon = normalizeLongitude(
    numeric(url.searchParams, "lng", null, -180, 180),
  );
  const radius = numeric(url.searchParams, "radius", 100, 10, 300);

  const limit = numeric(url.searchParams, "limit", 5, 1, 100);

  if (!Number.isInteger(limit)) throw new ServiceError(400, "invalid_limit");

  const page = numeric(url.searchParams, "page", 1, 1, Number.MAX_SAFE_INTEGER);

  if (
    !Number.isSafeInteger(page) ||
    !Number.isSafeInteger(page * limit) ||
    (nearest && url.searchParams.has("page"))
  )
    throw new ServiceError(400, "invalid_page");

  const revision = url.searchParams.get("revision");

  if (revision !== null && !UUID.test(revision))
    throw new ServiceError(400, "invalid_revision");

  const name = url.searchParams.get("q") ?? "";

  if (Array.from(name).length > 100) throw new ServiceError(400, "invalid_q");

  let current = await published(env, ctx);

  if (revision !== null && revision !== current?.revision) {
    const state = memo(env);
    const now = Date.now();

    if (now - state.lastForcedRefreshAt >= REVISION_REFRESH_COOLDOWN_MS) {
      state.lastForcedRefreshAt = now;
      current = await published(env, ctx, true);
    }
  }

  if (revision !== null && revision !== current?.revision)
    throw new ServiceError(409, "revision_conflict");

  const cacheURL = new URL("/__queries/v1", url.origin);
  cacheURL.search = new URLSearchParams({
    revision: current?.revision ?? "unpublished",
    lat: String(lat),
    lng: String(lon),
    radius: String(radius),
  }).toString();
  const cacheKey = new Request(cacheURL);
  const cached = await caches.default.match(cacheKey);
  let candidates: { coverage: string; pois: Poi[] };

  if (cached) {
    const value = parseJSON(await readBytes(cached.body, MAX_QUERY_BYTES));

    if (
      !record(value) ||
      typeof value.coverage !== "string" ||
      !["covered", "partial", "uncovered"].includes(value.coverage)
    )
      throw new ServiceError(503, "invalid_query_cache");

    validateBlock(value.pois);
    candidates = { coverage: value.coverage, pois: value.pois };
  } else {
    candidates = await loadCandidates(url, env, ctx, current, lat, lon, radius);
  }

  const results: MatchedPoi[] = [];
  const compare = (a: MatchedPoi, b: MatchedPoi) =>
    a.distanceMeters - b.distanceMeters || a.poi.id.localeCompare(b.poi.id);

  for (const poi of candidates.pois) {
    const item = matchPoi(poi, lat, lon, radius, name);

    if (item) {
      if (nearest && results.length > 0) {
        if (compare(item, results[0]) < 0) results[0] = item;
      } else {
        results.push(item);
      }
    }
  }

  results.sort(compare);

  if (!cached) {
    const bytes = new TextEncoder().encode(JSON.stringify(candidates));

    if (bytes.byteLength <= MAX_QUERY_BYTES) {
      ctx.waitUntil(
        caches.default
          .put(
            cacheKey,
            new Response(bytes, {
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": "public, max-age=604800",
              },
            }),
          )
          .catch(() => {
            console.warn(JSON.stringify({ event: "query_cache_write_failed" }));
          }),
      );
    }
  }

  const offset = (page - 1) * limit;
  const selected = results.slice(offset, offset + limit).map((item) => ({
    ...formatPoi(item),
    distanceMeters: Math.round(item.distanceMeters * 10) / 10,
  }));
  const total = results.length;
  const totalPages = Math.ceil(total / limit);
  const hasMore = page < totalPages;

  const common = {
    success: true,
    source: "OpenStreetMap",
    coverage: candidates.coverage,
    revision: current?.revision ?? null,
  };
  const response = nearest
    ? json({ ...common, data: selected[0] ?? null })
    : json({
        ...common,
        count: selected.length,
        results: selected,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasMore,
          nextPage: hasMore ? page + 1 : null,
        },
      });
  response.headers.set("X-Edge-Cache-Status", cached ? "HIT" : "MISS");

  return response;
}

function packedPages(
  source: { cells: Record<string, PackedPage[]>; packs: string[] } | undefined,
  cell: string,
): { hash: string; packed: PackedBlock }[] {
  if (!source) return [];

  return (source.cells[cell] ?? []).map(
    ([hash, packIndex, offset, length]) => ({
      hash,
      packed: { pack: source.packs[packIndex], offset, length },
    }),
  );
}

async function loadCandidates(
  url: URL,
  env: Env,
  ctx: ExecutionContext,
  current: Current | null,
  lat: number,
  lon: number,
  radius: number,
): Promise<{ coverage: string; pois: Poi[] }> {
  const boxes = queryBounds(lat, lon, radius);
  const cells = cellsForBounds(boxes, 64);

  if (!cells) throw new ServiceError(422, "query_too_large");

  const releases = (current?.regions ?? [])
    .filter((entry) =>
      (entry.boxes ?? [entry.bbox]).some((bounds) =>
        boxes.some((box) => intersects(box, bounds)),
      ),
    )
    .sort(
      (a, b) =>
        Date.parse(b.sourceTimestamp) - Date.parse(a.sourceTimestamp) ||
        a.region.localeCompare(b.region),
    );
  const coverages: Coverage[] = [];
  const blocks = new Map<
    string,
    { cells: Set<string>; packed?: PackedBlock }
  >();
  let manifestBytes = 0;

  for (const release of releases) {
    const loaded = await memo(env).manifests.load(
      release.manifest,
      ctx,
      async () => {
        const read = await readImmutable(
          env.DATA,
          `manifests/${release.manifest}.json`,
          release.manifest,
          MAX_MANIFEST,
          url.origin,
          ctx,
        );
        validateManifest(read.value);

        return {
          value: {
            manifest: read.value,
            bbox: releaseFor(read.value, release.manifest).bbox,
            packs: new Set(read.value.packs ?? []),
          },
          size: read.size,
        };
      },
    );

    if (loaded.size > MAX_QUERY_BYTES - manifestBytes)
      throw new ServiceError(503, "object_too_large");

    manifestBytes += loaded.size;
    const { manifest, bbox, packs } = loaded.value;

    if (
      manifest.region !== release.region ||
      manifest.sourceTimestamp !== release.sourceTimestamp ||
      bbox.some((number, index) => number !== release.bbox[index])
    )
      throw new ServiceError(503, "release_mismatch");

    coverages.push(manifest.coverage);
    const indexes = new Map<string, GroupIndex>();

    if (manifest.schema === 3) {
      for (const group of new Set(cells.map(groupFor))) {
        const hash = manifest.groups[group];

        if (!hash) continue;

        const index = await memo(env).indexes.load(hash, ctx, async () => {
          const read = await readImmutable(
            env.DATA,
            `indexes/${hash}.json`,
            hash,
            MAX_INDEX,
            url.origin,
            ctx,
          );
          validateIndex(read.value, group);

          return { value: read.value, size: read.size };
        });

        if (index.size > MAX_QUERY_BYTES - manifestBytes)
          throw new ServiceError(503, "object_too_large");

        manifestBytes += index.size;

        if (
          index.value.group !== group ||
          !index.value.packs.every((pack) => packs.has(pack))
        )
          throw new ServiceError(503, "invalid_index");

        indexes.set(group, index.value);
      }
    }

    for (const cell of cells) {
      const pages =
        manifest.schema === 1
          ? (manifest.cells[cell] ?? []).map((hash) => ({
              hash,
              packed: undefined,
            }))
          : packedPages(
              manifest.schema === 2 ? manifest : indexes.get(groupFor(cell)),
              cell,
            );

      for (const { hash, packed } of pages) {
        const block = blocks.get(hash) ?? {
          cells: new Set<string>(),
          packed,
        };
        block.cells.add(cell);
        blocks.set(hash, block);

        if (blocks.size > 128) throw new ServiceError(503, "query_too_large");
      }
    }
  }

  const coverage = coverageStatus(coverages, boxes);

  if (coverage === "uncovered") blocks.clear();

  const pois: Poi[] = [];
  const seen = new Set<string>();
  let blockBytes = 0;

  const spans = new Map<string, { offset: number; end: number }>();
  const blockMemo = memo(env).blocks;

  for (const [hash, { packed }] of blocks) {
    if (!packed || blockMemo.has(hash)) continue;

    const span = spans.get(packed.pack);
    spans.set(packed.pack, {
      offset: Math.min(span?.offset ?? packed.offset, packed.offset),
      end: Math.max(span?.end ?? 0, packed.offset + packed.length),
    });
  }

  const reads = new Map<string, Promise<Uint8Array>>();
  const range = async (packed: PackedBlock) => {
    const span = spans.get(packed.pack) ?? {
      offset: packed.offset,
      end: packed.offset + packed.length,
    };
    let read = reads.get(packed.pack);

    if (!read) {
      read = readRange(env.DATA, {
        pack: packed.pack,
        offset: span.offset,
        length: span.end - span.offset,
      });
      reads.set(packed.pack, read);
    }

    const start = packed.offset - span.offset;

    return (await read).subarray(start, start + packed.length);
  };

  for (const [hash, block] of blocks) {
    const loaded = await memo(env).blocks.load(hash, ctx, async () => {
      const read = await readImmutable(
        env.DATA,
        `blocks/${hash}.json`,
        hash,
        MAX_BLOCK,
        url.origin,
        ctx,
        block.packed,
        range,
      );
      validateBlock(read.value);

      return { value: read.value, size: read.size };
    });

    if (loaded.size > MAX_QUERY_BYTES - blockBytes)
      throw new ServiceError(503, "object_too_large");

    blockBytes += loaded.size;

    for (const poi of loaded.value) {
      if (!block.cells.has(cellFor(poi.lat, poi.lon)))
        throw new ServiceError(503, "cell_mismatch");

      if (seen.has(poi.id)) continue;

      seen.add(poi.id);

      if (matchPoi(poi, lat, lon, radius, "")) pois.push(poi);
    }
  }

  return { coverage, pois };
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (url.pathname.startsWith("/admin/")) {
        await authorize(request, env);
        const response = await coordinator(env).fetch(request);

        if (
          (url.pathname === "/admin/publish" ||
            url.pathname === "/admin/regions/retire") &&
          response.ok
        )
          memo(env).published.delete("current");

        return response;
      }

      if (request.method !== "GET")
        throw new ServiceError(405, "method_not_allowed");

      if (url.pathname === "/health") {
        const current = await published(env, ctx);

        return json({
          success: true,
          revision: current?.revision ?? null,
          regions: current?.regions ?? [],
        });
      }

      if (
        url.pathname === "/api/osm/scan" ||
        url.pathname === "/api/osm/nearest"
      )
        return await query(url, env, ctx);

      throw new ServiceError(404, "not_found");
    } catch (error) {
      if (error instanceof ServiceError)
        return json({ success: false, error: error.code }, error.status);

      console.error(
        JSON.stringify({
          event: "request_failed",
          name: error instanceof Error ? error.name : "unknown",
        }),
      );

      return json({ success: false, error: "service_unavailable" }, 503);
    }
  },
} satisfies ExportedHandler<Env>;
