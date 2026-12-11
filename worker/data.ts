import {
  type Bounds,
  type Coverage,
  coverageBounds,
  coverageBoxes,
} from "./geo.ts";

export const HASH = /^[a-f0-9]{64}$/;
export const REGION = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const UUID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const MAX_CURRENT = 1024 * 1024;
export const MAX_REGIONS = 512;
export const MAX_MANIFEST = 8 * 1024 * 1024;
export const MAX_BLOCK = 262144;
export const MAX_PACK = 1024 * 1024;
export const MAX_INDEX = 1024 * 1024;
export const MAX_QUERY_BYTES = 16 * 1024 * 1024;
export const MAX_COVERAGE_POINTS = 100000;

export interface Poi {
  id: string;
  lat: number;
  lon: number;
  tags: Record<string, string>;
}

export interface ManifestSource {
  provider: "geofabrik" | "osm-fr";
  replicationUrl: string;
}

interface ManifestFields {
  region: string;
  sourceTimestamp: string;
  sourceSequence: number | null;
  sourceSHA256: string;
  coverage: Coverage;
  count: number;
  source?: ManifestSource;
  excludedIncompleteRelationCount?: number;
}

export interface LegacyManifest extends ManifestFields {
  schema: 1;
  cells: Record<string, string[]>;
  packs?: string[];
}

export type PackedPage = [
  hash: string,
  packIndex: number,
  offset: number,
  length: number,
];

export interface PackedManifest extends ManifestFields {
  schema: 2;
  cells: Record<string, PackedPage[]>;
  packs: string[];
}

export interface IndexedManifest extends ManifestFields {
  schema: 3;
  packs: string[];
  groups: Record<string, string>;
}

export type Manifest = LegacyManifest | PackedManifest | IndexedManifest;

export interface GroupIndex {
  group: string;
  packs: string[];
  cells: Record<string, PackedPage[]>;
}

export interface PackedBlock {
  pack: string;
  offset: number;
  length: number;
}

export interface RegionRelease {
  region: string;
  manifest: string;
  sourceTimestamp: string;
  bbox: Bounds;
  boxes?: Bounds[];
}

export interface Current {
  schema: 1;
  revision: string;
  regions: RegionRelease[];
}

export class ServiceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(
  value: unknown,
  minimum: number,
  maximum: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= minimum &&
    value <= maximum
  );
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function timestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  )
    return false;

  const time = Date.parse(value);

  return (
    Number.isFinite(time) &&
    new Date(time).toISOString() ===
      value.replace(/Z$/, value.includes(".") ? "Z" : ".000Z")
  );
}

function validBounds(value: unknown): value is Bounds {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    finite(value[0], -180, 180) &&
    finite(value[1], -90, 90) &&
    finite(value[2], -180, 180) &&
    finite(value[3], -90, 90) &&
    value[0] <= value[2] &&
    value[1] <= value[3]
  );
}

function validCoverage(value: unknown): value is Coverage {
  if (
    !record(value) ||
    (value.type !== "Polygon" && value.type !== "MultiPolygon") ||
    !Array.isArray(value.coordinates)
  )
    return false;

  const polygons =
    value.type === "Polygon" ? [value.coordinates] : value.coordinates;

  if (polygons.length === 0) return false;

  let count = 0;

  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || polygon.length === 0) return false;

    for (const ring of polygon) {
      if (!Array.isArray(ring) || ring.length < 4) return false;

      count += ring.length;

      if (count > MAX_COVERAGE_POINTS) return false;

      let twiceArea = 0;

      for (let i = 0; i < ring.length; i++) {
        const point = ring[i];

        if (
          !Array.isArray(point) ||
          point.length !== 2 ||
          !finite(point[0], -180, 180) ||
          !finite(point[1], -90, 90)
        )
          return false;

        if (i > 0)
          twiceArea += ring[i - 1][0] * point[1] - point[0] * ring[i - 1][1];
      }

      if (
        twiceArea === 0 ||
        ring[0][0] !== ring.at(-1)[0] ||
        ring[0][1] !== ring.at(-1)[1]
      )
        return false;
    }
  }

  return true;
}

function validSource(value: unknown): value is ManifestSource {
  if (
    !record(value) ||
    Object.keys(value).some(
      (key) => key !== "provider" && key !== "replicationUrl",
    ) ||
    typeof value.replicationUrl !== "string" ||
    value.replicationUrl.length > 1024 ||
    value.replicationUrl !== value.replicationUrl.trim()
  )
    return false;

  const match =
    value.provider === "geofabrik"
      ? /^https:\/\/download\.geofabrik\.de\/([a-z0-9-]+(?:\/[a-z0-9-]+)*)-updates$/.exec(
          value.replicationUrl,
        )
      : value.provider === "osm-fr"
        ? /^https:\/\/download\.openstreetmap\.fr\/replication\/([a-z0-9_-]+(?:\/[a-z0-9_-]+)*)\/minute$/.exec(
            value.replicationUrl,
          )
        : null;

  return match !== null && match[1].length <= 512;
}

function gridKey(value: string, maximumY: number, maximumX: number): boolean {
  const match = /^(0|[1-9]\d*)_(0|[1-9]\d*)$/.exec(value);

  return (
    match !== null &&
    Number(match[1]) <= maximumY &&
    Number(match[2]) <= maximumX
  );
}

function sortedHashes(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (hash, index, hashes) =>
        typeof hash === "string" &&
        HASH.test(hash) &&
        (index === 0 || hashes[index - 1] < hash),
    )
  );
}

export function groupFor(cell: string): string {
  const [y, x] = cell.split("_").map(Number);

  return `${Math.floor(y / 16)}_${Math.floor(x / 16)}`;
}

function validatePackedCells(
  cells: Record<string, unknown>,
  packs: string[],
  code: string,
  group?: string,
): asserts cells is Record<string, PackedPage[]> {
  const references = new Set<string>();
  const ranges = new Map<number, { offset: number; length: number }[]>();

  for (const [cell, pages] of Object.entries(cells)) {
    if (
      !gridKey(cell, 17999, 35999) ||
      (group !== undefined && groupFor(cell) !== group) ||
      !Array.isArray(pages) ||
      pages.length === 0
    )
      throw new ServiceError(503, code);

    for (const page of pages) {
      if (
        !Array.isArray(page) ||
        page.length !== 4 ||
        typeof page[0] !== "string" ||
        !HASH.test(page[0]) ||
        references.has(page[0]) ||
        !integer(page[1]) ||
        !integer(page[2]) ||
        !integer(page[3]) ||
        page[1] >= packs.length ||
        page[3] < 1 ||
        page[3] > MAX_BLOCK ||
        page[2] + page[3] > MAX_PACK
      )
        throw new ServiceError(503, code);

      references.add(page[0]);
      const slices = ranges.get(page[1]) ?? [];
      slices.push({ offset: page[2], length: page[3] });
      ranges.set(page[1], slices);
    }
  }

  if (packs.length !== ranges.size) throw new ServiceError(503, code);

  for (const slices of ranges.values()) {
    slices.sort((a, b) => a.offset - b.offset);
    let end = 0;

    for (const range of slices) {
      if (range.offset !== end) throw new ServiceError(503, code);

      end += range.length;
    }
  }
}

export function validateManifest(value: unknown): asserts value is Manifest {
  if (
    !record(value) ||
    (value.schema !== 1 && value.schema !== 2 && value.schema !== 3) ||
    typeof value.region !== "string" ||
    !REGION.test(value.region) ||
    !timestamp(value.sourceTimestamp) ||
    (value.sourceSequence !== null && !integer(value.sourceSequence)) ||
    typeof value.sourceSHA256 !== "string" ||
    !HASH.test(value.sourceSHA256) ||
    !validCoverage(value.coverage) ||
    (value.schema === 3
      ? value.cells !== undefined || !record(value.groups)
      : !record(value.cells)) ||
    !integer(value.count) ||
    (value.source !== undefined && !validSource(value.source)) ||
    (value.excludedIncompleteRelationCount !== undefined &&
      !integer(value.excludedIncompleteRelationCount))
  )
    throw new ServiceError(503, "invalid_manifest");

  if (
    value.schema === 1
      ? value.packs !== undefined &&
        (!Array.isArray(value.packs) || value.packs.length !== 0)
      : !sortedHashes(value.packs)
  )
    throw new ServiceError(503, "invalid_manifest");

  if (value.schema === 3) {
    const groups = value.groups as Record<string, unknown>;

    if (
      !Object.entries(groups).every(
        ([group, hash]) =>
          gridKey(group, 1124, 2249) &&
          typeof hash === "string" &&
          HASH.test(hash),
      ) ||
      (Object.keys(groups).length === 0) !== (value.count === 0) ||
      ((value.packs as string[]).length === 0) !== (value.count === 0)
    )
      throw new ServiceError(503, "invalid_manifest");

    return;
  }

  const cells = value.cells as Record<string, unknown>;

  if ((Object.keys(cells).length === 0) !== (value.count === 0))
    throw new ServiceError(503, "invalid_manifest");

  if (value.schema === 2) {
    validatePackedCells(cells, value.packs as string[], "invalid_manifest");

    return;
  }

  for (const [cell, pages] of Object.entries(cells)) {
    if (
      !gridKey(cell, 17999, 35999) ||
      !Array.isArray(pages) ||
      pages.length === 0 ||
      !pages.every((hash) => typeof hash === "string" && HASH.test(hash)) ||
      new Set(pages).size !== pages.length
    )
      throw new ServiceError(503, "invalid_manifest");
  }
}

export function validateIndex(
  value: unknown,
  group: string,
): asserts value is GroupIndex {
  if (
    !record(value) ||
    value.group !== group ||
    !sortedHashes(value.packs) ||
    value.packs.length === 0 ||
    !record(value.cells) ||
    Object.keys(value.cells).length === 0
  )
    throw new ServiceError(503, "invalid_index");

  validatePackedCells(value.cells, value.packs, "invalid_index", group);
}

export function validateCurrent(value: unknown): asserts value is Current {
  if (
    !record(value) ||
    value.schema !== 1 ||
    typeof value.revision !== "string" ||
    !UUID.test(value.revision) ||
    !Array.isArray(value.regions) ||
    value.regions.length > MAX_REGIONS
  )
    throw new ServiceError(503, "invalid_current");

  const regions = new Set<string>();

  for (const entry of value.regions) {
    if (
      !record(entry) ||
      typeof entry.region !== "string" ||
      !REGION.test(entry.region) ||
      regions.has(entry.region) ||
      typeof entry.manifest !== "string" ||
      !HASH.test(entry.manifest) ||
      !timestamp(entry.sourceTimestamp) ||
      !validBounds(entry.bbox) ||
      (entry.boxes !== undefined &&
        (!Array.isArray(entry.boxes) ||
          entry.boxes.length === 0 ||
          !entry.boxes.every(validBounds)))
    )
      throw new ServiceError(503, "invalid_current");

    regions.add(entry.region);
  }
}

export function validateBlock(value: unknown): asserts value is Poi[] {
  if (!Array.isArray(value)) throw new ServiceError(503, "invalid_block");

  const ids = new Set<string>();

  for (const poi of value) {
    if (
      !record(poi) ||
      typeof poi.id !== "string" ||
      !/^osm_(node|way|relation)_[1-9]\d{0,18}$/.test(poi.id) ||
      ids.has(poi.id) ||
      !finite(poi.lat, -90, 90) ||
      !finite(poi.lon, -180, 180) ||
      !record(poi.tags) ||
      !Object.values(poi.tags).every((tag) => typeof tag === "string")
    )
      throw new ServiceError(503, "invalid_block");

    ids.add(poi.id);
  }
}

export function releaseFor(manifest: Manifest, hash: string): RegionRelease {
  const boxes = coverageBoxes(manifest.coverage);

  return {
    region: manifest.region,
    manifest: hash,
    sourceTimestamp: manifest.sourceTimestamp,
    bbox: coverageBounds(manifest.coverage),
    ...(boxes ? { boxes } : {}),
  };
}

export async function readBytes(
  stream: ReadableStream<Uint8Array> | null,
  maximum: number,
  status = 503,
): Promise<Uint8Array> {
  if (!stream) throw new ServiceError(status, "missing_body");

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    while (true) {
      const chunk = await reader.read();

      if (chunk.done) break;

      size += chunk.value.byteLength;

      if (size > maximum) {
        await reader.cancel();
        throw new ServiceError(status, "body_too_large");
      }

      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return bytes;
}

export function parseJSON(bytes: Uint8Array, status = 503): unknown {
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    );
  } catch {
    throw new ServiceError(status, "invalid_json");
  }
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);

  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function readCurrent(
  bucket: R2Bucket,
): Promise<{ current: Current | null; etag: string | null }> {
  const object = await bucket.get("current.json");

  if (!object) return { current: null, etag: null };

  if (object.size > MAX_CURRENT) {
    await object.body.cancel();
    throw new ServiceError(503, "current_too_large");
  }

  const current = parseJSON(await readBytes(object.body, MAX_CURRENT));
  validateCurrent(current);

  return { current, etag: object.etag };
}

export async function readRange(
  bucket: R2Bucket,
  packed: PackedBlock,
): Promise<Uint8Array> {
  const object = await bucket.get(`packs/${packed.pack}.bin`, {
    range: { offset: packed.offset, length: packed.length },
  });

  if (!object) throw new ServiceError(503, "missing_object");

  if (object.size > MAX_PACK) {
    await object.body.cancel();
    throw new ServiceError(503, "object_too_large");
  }

  if (
    !object.range ||
    !("offset" in object.range) ||
    !("length" in object.range) ||
    object.range.offset !== packed.offset ||
    object.range.length !== packed.length ||
    object.size < packed.offset + packed.length
  ) {
    await object.body.cancel();
    throw new ServiceError(503, "invalid_range");
  }

  return readBytes(object.body, packed.length);
}

export async function readImmutable(
  bucket: R2Bucket,
  key: string,
  hash: string,
  maximum: number,
  origin: string,
  ctx: Pick<ExecutionContext, "waitUntil">,
  packed?: PackedBlock,
  range: (packed: PackedBlock) => Promise<Uint8Array> = (packed) =>
    readRange(bucket, packed),
): Promise<{ value: unknown; size: number }> {
  const cacheKey = new Request(`${origin}/__objects/${key}`);
  const cached = await caches.default.match(cacheKey);
  let bytes: Uint8Array;

  if (packed && packed.length > maximum)
    throw new ServiceError(503, "object_too_large");

  if (cached) {
    bytes = await readBytes(cached.body, maximum);
  } else if (packed) {
    bytes = await range(packed);
  } else {
    const object = await bucket.get(key);

    if (!object) throw new ServiceError(503, "missing_object");

    if (object.size > maximum) {
      await object.body.cancel();
      throw new ServiceError(503, "object_too_large");
    }

    bytes = await readBytes(object.body, maximum);
  }

  if (packed && bytes.byteLength !== packed.length)
    throw new ServiceError(503, "invalid_range");

  if ((await sha256(bytes)) !== hash)
    throw new ServiceError(503, "corrupt_object");

  const value = parseJSON(bytes);

  if (!cached) {
    const response = new Response(bytes, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
    ctx.waitUntil(
      caches.default.put(cacheKey, response).catch(() => {
        console.warn(JSON.stringify({ event: "object_cache_write_failed" }));
      }),
    );
  }

  return { value, size: bytes.byteLength };
}

export interface Sized<T> {
  value: T;
  size: number;
}

export class Memo<T> {
  private readonly entries = new Map<
    string,
    {
      value: Promise<Sized<T>>;
      size: number;
      pending: boolean;
      expires: number;
    }
  >();
  private readonly limit: number;
  private readonly ttl: number;
  private bytes = 0;

  constructor(limit: number, ttl = Number.POSITIVE_INFINITY) {
    this.limit = limit;
    this.ttl = ttl;
  }

  load(
    key: string,
    ctx: Pick<ExecutionContext, "waitUntil">,
    read: () => Promise<Sized<T>>,
    refresh = false,
  ): Promise<Sized<T>> {
    const hit = this.entries.get(key);

    if (hit && (hit.pending || (!refresh && hit.expires > Date.now()))) {
      this.entries.delete(key);
      this.entries.set(key, hit);

      return hit.value;
    }

    this.delete(key);
    const entry = {
      value: read(),
      size: 0,
      pending: true,
      expires: Number.POSITIVE_INFINITY,
    };
    this.entries.set(key, entry);
    ctx.waitUntil(
      entry.value.then(
        ({ size }) => {
          entry.pending = false;
          entry.expires = Date.now() + this.ttl;

          if (this.entries.get(key) !== entry) return;

          entry.size = size;
          this.bytes += size;

          for (const [name, item] of this.entries) {
            if (this.bytes <= this.limit) break;

            if (!item.pending) this.delete(name);
          }
        },
        () => {
          if (this.entries.get(key) === entry) this.entries.delete(key);
        },
      ),
    );

    return entry.value;
  }

  has(key: string): boolean {
    const hit = this.entries.get(key);

    return Boolean(hit && (hit.pending || hit.expires > Date.now()));
  }

  delete(key: string) {
    const entry = this.entries.get(key);

    if (!entry) return;

    this.bytes -= entry.size;
    this.entries.delete(key);
  }
}
