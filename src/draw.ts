/**
 * Holder giveaways: the draw specification, spec `nftools-giveaway-v1`, isomorphic.
 *
 * The only implementation: NFTools draws with it, the page of a giveaway checks with it, and so does
 * `bin/verify-proof.mjs`. It uses WebCrypto (`crypto.subtle`) so the same code runs in Node 24 and in
 * the browser ("Check the draw" on the page of a giveaway). The golden vectors (`draw-vectors.json`)
 * pin every output. Every hash is SHA-256, hex is lowercase, "ascending" is plain JS string `<` on
 * lowercase hex (the order of the bytes). Every function that hashes is async: an un-awaited hash
 * compared with a string is always unequal, so callers must await.
 *
 *   secret_commitment = hex(sha256(secret bytes))              (over the 32 raw bytes, not the hex)
 *   entrant_hash      = hex(sha256(salt bytes || utf8(public_id + ":" + discord_user_id)))
 *   manifest text     = "<entrant_hash>:<weight>\n" per ELIGIBLE row, entrant_hash ascending
 *   manifest_hash     = hex(sha256(utf8(manifest text)))
 *   seed              = hex(sha256(utf8(DRAW_SEED_DOMAIN + "|" + public_id + "|" + manifest_hash
 *                         + "|" + target_slot + "|" + block_slot + "|" + block_hash + "|" + secret_hex)))
 *   pick k            r = BigInt("0x" + hex(sha256(utf8(seed + ":" + k)))); x = r mod W, where W is
 *                     the total weight of the eligible entrants never picked at any index < k; walk
 *                     the remaining entrants in manifest order with a running sum and take the first
 *                     whose running sum exceeds x.
 *
 *   The domain is the proof's `spec`, mapped by `seedDomainForSpec`; a new formula is a new spec.
 *   `nftools-giveaway-v2-points` (points season weights, `points.ts`) is the same formula under its
 *   own domain.
 *
 * Modulo bias: W < 2^32 (at most a few thousand entrants times a weight of at most 100) against a
 * 256-bit r, so the bias of `r mod W` is below 2^-224. That is too small to matter, so there is no
 * rejection sampling.
 *
 * Pool rule: the pool for pick k is the manifest minus every member drawn at ANY index < k,
 * whatever that pick's current status (awaiting_claim, claimed, delivered, expired, replaced).
 * Positions alone decide it, so a re-run needs only (manifest, seed, k). An expired or replaced
 * pick never returns to the pool.
 */

/** The proof `spec` this module implements; also the seed domain of that spec. */
export const DRAW_SPEC = "nftools-giveaway-v1";

/** The seed domain of `DRAW_SPEC`. */
export const DRAW_SEED_DOMAIN = "nftools-giveaway-v1";

/**
 * The draw spec of a giveaway weighted by a points season snapshot (`points.ts`): the same seed
 * formula and pick rule, its own seed domain, so a v2 proof can never pass as a v1 proof or back.
 */
export const POINTS_DRAW_SPEC = "nftools-giveaway-v2-points";

/** The seed domain of `POINTS_DRAW_SPEC`. */
export const POINTS_DRAW_SEED_DOMAIN = "nftools-giveaway-v2-points";

const SPEC_DOMAINS: Readonly<Record<string, string>> = {
  [DRAW_SPEC]: DRAW_SEED_DOMAIN,
  [POINTS_DRAW_SPEC]: POINTS_DRAW_SEED_DOMAIN,
};

/** The seed domain for a proof's `spec`, or null for an unknown or missing spec. */
export function seedDomainForSpec(spec: unknown): string | null {
  if (typeof spec !== "string" || !Object.hasOwn(SPEC_DOMAINS, spec)) return null;
  return SPEC_DOMAINS[spec];
}

export interface ManifestEntry {
  entrant_hash: string;
  weight: number;
}

export interface DrawnPick {
  pick_index: number;
  entrant_hash: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  // `slice()` hands WebCrypto a plain ArrayBuffer-backed view (a Node Buffer may share a pool).
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice());
  return bytesToHex(new Uint8Array(digest));
}

export function hexToBytes(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})*$/.test(hex)) throw new Error("draw: invalid_hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** hex(sha256(secret bytes)). */
export async function secretCommitment(secretHex: string): Promise<string> {
  if (!HEX64.test(secretHex)) throw new Error("draw: invalid_secret");
  return sha256Hex(hexToBytes(secretHex));
}

/** hex(sha256(salt bytes || utf8(public_id + ":" + discord_user_id))). */
export async function entrantHash(
  saltHex: string,
  publicId: string,
  discordUserId: string
): Promise<string> {
  if (!HEX64.test(saltHex)) throw new Error("draw: invalid_salt");
  return sha256Hex(concat(hexToBytes(saltHex), encoder.encode(`${publicId}:${discordUserId}`)));
}

/** Eligible rows (weight > 0) in manifest order: entrant_hash ascending. Validates the shape. */
export function sortManifest(rows: readonly ManifestEntry[]): ManifestEntry[] {
  const seen = new Set<string>();
  const out: ManifestEntry[] = [];
  for (const row of rows) {
    if (!HEX64.test(row.entrant_hash)) throw new Error("draw: invalid_entrant_hash");
    if (!Number.isSafeInteger(row.weight) || row.weight < 0) {
      throw new Error("draw: invalid_weight");
    }
    if (row.weight === 0) continue;
    if (seen.has(row.entrant_hash)) throw new Error("draw: duplicate_entrant");
    seen.add(row.entrant_hash);
    out.push({ entrant_hash: row.entrant_hash, weight: row.weight });
  }
  out.sort((a, b) =>
    a.entrant_hash < b.entrant_hash ? -1 : a.entrant_hash > b.entrant_hash ? 1 : 0
  );
  return out;
}

/** The exact text the manifest hash covers (eligible rows only). */
export function manifestText(rows: readonly ManifestEntry[]): string {
  return sortManifest(rows)
    .map((r) => `${r.entrant_hash}:${r.weight}\n`)
    .join("");
}

/** hex(sha256(manifest text)); the empty manifest hashes the empty string. */
export async function manifestHash(rows: readonly ManifestEntry[]): Promise<string> {
  return sha256Hex(manifestText(rows));
}

export interface SeedInput {
  publicId: string;
  manifestHash: string;
  targetSlot: number | bigint | string;
  blockSlot: number | bigint | string;
  blockHash: string;
  secretHex: string;
}

/** The draw seed. `domain` defaults to that of `DRAW_SPEC`; `seedDomainForSpec` gives the others. */
export async function drawSeed(
  input: SeedInput,
  domain: string = DRAW_SEED_DOMAIN
): Promise<string> {
  const text = [
    domain,
    input.publicId,
    input.manifestHash,
    String(input.targetSlot),
    String(input.blockSlot),
    input.blockHash,
    input.secretHex,
  ].join("|");
  return sha256Hex(text);
}

/** The 256-bit draw number for position k. */
export async function pickNumber(seedHex: string, k: number): Promise<bigint> {
  if (!HEX64.test(seedHex)) throw new Error("draw: invalid_seed");
  if (!Number.isSafeInteger(k) || k < 0) throw new Error("draw: invalid_index");
  return BigInt(`0x${await sha256Hex(`${seedHex}:${k}`)}`);
}

/**
 * Draws positions `fromK .. fromK + count - 1` (stopping early when the pool is empty).
 * `alreadyPicked` = the entrant hashes drawn at every index below `fromK` (any status).
 */
export async function drawPositions(
  manifest: readonly ManifestEntry[],
  seedHex: string,
  fromK: number,
  count: number,
  alreadyPicked: Iterable<string> = []
): Promise<DrawnPick[]> {
  const ordered = sortManifest(manifest);
  const taken = new Set(alreadyPicked);
  const picks: DrawnPick[] = [];
  for (let i = 0; i < count; i++) {
    const k = fromK + i;
    const pool = ordered.filter((r) => !taken.has(r.entrant_hash));
    if (pool.length === 0) break;
    let total = BigInt(0);
    for (const r of pool) total += BigInt(r.weight);
    const x = (await pickNumber(seedHex, k)) % total;
    let running = BigInt(0);
    let chosen = pool[pool.length - 1];
    for (const r of pool) {
      running += BigInt(r.weight);
      if (running > x) {
        chosen = r;
        break;
      }
    }
    taken.add(chosen.entrant_hash);
    picks.push({ pick_index: k, entrant_hash: chosen.entrant_hash });
  }
  return picks;
}

/** Initial winners: positions 0 .. min(winners, eligible) - 1. */
export async function drawWinners(
  manifest: readonly ManifestEntry[],
  seedHex: string,
  winnersCount: number
): Promise<DrawnPick[]> {
  return drawPositions(manifest, seedHex, 0, winnersCount, []);
}

/**
 * Reroll picks for one request: the next positions after every pick so far (whichever pick the
 * request replaced), from the pool of members never picked.
 */
export async function drawRerollPicks(
  manifest: readonly ManifestEntry[],
  seedHex: string,
  existingPicks: readonly DrawnPick[],
  pickCount: number
): Promise<DrawnPick[]> {
  const nextK =
    existingPicks.length === 0 ? 0 : Math.max(...existingPicks.map((p) => p.pick_index)) + 1;
  return drawPositions(
    manifest,
    seedHex,
    nextK,
    pickCount,
    existingPicks.map((p) => p.entrant_hash)
  );
}
