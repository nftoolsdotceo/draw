/**
 * Points: the season snapshot specification `nftools-points-snapshot-v1` and the weight rule of the
 * points giveaway spec `nftools-giveaway-v2-points` (`POINTS_DRAW_SPEC`, defined in `draw.ts`),
 * isomorphic (WebCrypto), like `draw.ts`.
 *
 * The only implementation, used by NFTools itself, `bin/verify-season.mjs` and `bin/verify-proof.mjs`
 * (v2 proofs). The golden vectors (`points-vectors.json`) pin every output. Hex is lowercase;
 * "ascending" is plain JS string `<` (the order of the bytes).
 *
 *   member_hash   = hex(sha256(salt bytes || utf8(season_public_id + ":" + discord_user_id)))
 *   snapshot text = "<member_hash>:<balance>\n" per member with balance > 0, member_hash ascending
 *   ledger text   = "<member_hash>:<source>:<delta>\n" per ledger entry, ordered by member_hash,
 *                   then source, then delta (numeric, ascending); no date, no reason, no actor
 *   snapshot_hash = hex(sha256(utf8(snapshot text)))
 *   ledger_hash   = hex(sha256(utf8(ledger text)))
 *   weight        = min(cap, floor(balance / step))     (step 1..1 000 000, cap 1..100)
 *
 * The season salt is never published, so a `member_hash` cannot be worked out from a Discord user
 * ID. A row can still point to a person, see SPEC.md. The snapshot proves that the totals add up and
 * which snapshot was hashed.
 *
 * A v2 giveaway proof carries `points: {season_public_id, snapshot_hash, step, cap}` and, per
 * entrant, the weight only (never a balance or a `member_hash`). The bucket check: the multiset of
 * entrant weights > 0 must be contained in the multiset of snapshot weights > 0, so no entrant
 * carries a weight that no snapshot row supports and no two entrants use the one row of a bucket.
 */
import { hexToBytes, sha256Hex } from "./draw.ts";

/** The spec of a published season snapshot. */
export const POINTS_SNAPSHOT_SPEC = "nftools-points-snapshot-v1";

/** Ledger entry sources; in the order of the bytes. */
export const POINTS_SOURCES = ["activity", "season_carry", "staff"] as const;
export type PointsSource = (typeof POINTS_SOURCES)[number];

/** One ledger delta is non-zero and at most 1 000 000 in size. */
export const MAX_DELTA = 1_000_000;
export const MAX_STEP = 1_000_000;
export const MAX_CAP = 100;

/** The public id format of a season (and of a giveaway): 10 characters of a-z and 0-9. */
const PUBLIC_ID = /^[a-z0-9]{10}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export interface SnapshotRow {
  member_hash: string;
  balance: number;
}

export interface SnapshotEntry {
  member_hash: string;
  source: PointsSource;
  delta: number;
}

/** The public JSON of `/points/seasons/<public_id>/snapshot.json`: no salt, no id, no date. */
export interface SeasonSnapshot {
  spec: string;
  public_id: string;
  snapshot_hash: string;
  ledger_hash: string;
  snapshot_count: number;
  snapshot_total: number;
  rows: SnapshotRow[];
  entries: SnapshotEntry[];
}

/** The `points` object of a v2 giveaway proof. */
export interface ProofPoints {
  season_public_id: string;
  snapshot_hash: string;
  step: number;
  cap: number;
}

/** The path of a season snapshot; the commands fetch it under `$NFTOOLS_WEB_URL`. */
export function seasonSnapshotPath(seasonPublicId: string): string {
  if (!PUBLIC_ID.test(seasonPublicId)) throw new Error("points: invalid_public_id");
  return `/points/seasons/${seasonPublicId}/snapshot.json`;
}

/** hex(sha256(salt bytes || utf8(season_public_id + ":" + discord_user_id))). */
export async function memberHash(
  saltHex: string,
  seasonPublicId: string,
  discordUserId: string
): Promise<string> {
  if (!HEX64.test(saltHex)) throw new Error("points: invalid_salt");
  const salt = hexToBytes(saltHex);
  const tail = encoder.encode(`${seasonPublicId}:${discordUserId}`);
  const bytes = new Uint8Array(salt.length + tail.length);
  bytes.set(salt, 0);
  bytes.set(tail, salt.length);
  return sha256Hex(bytes);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The order of the ledger text: member_hash, then source, then delta ascending. */
export function compareEntries(a: SnapshotEntry, b: SnapshotEntry): number {
  return cmp(a.member_hash, b.member_hash) || cmp(a.source, b.source) || a.delta - b.delta;
}

/** The exact text the snapshot hash covers; rows must already be in member_hash order. */
export function snapshotText(rows: readonly SnapshotRow[]): string {
  return rows.map((r) => `${r.member_hash}:${r.balance}\n`).join("");
}

/** The exact text the ledger hash covers; entries must already be in `compareEntries` order. */
export function ledgerText(entries: readonly SnapshotEntry[]): string {
  return entries.map((e) => `${e.member_hash}:${e.source}:${e.delta}\n`).join("");
}

export async function snapshotHash(rows: readonly SnapshotRow[]): Promise<string> {
  return sha256Hex(snapshotText(rows));
}

export async function ledgerHash(entries: readonly SnapshotEntry[]): Promise<string> {
  return sha256Hex(ledgerText(entries));
}

function validRule(step: unknown, cap: unknown): step is number {
  return (
    Number.isSafeInteger(step) &&
    Number.isSafeInteger(cap) &&
    (step as number) >= 1 &&
    (step as number) <= MAX_STEP &&
    (cap as number) >= 1 &&
    (cap as number) <= MAX_CAP
  );
}

/** weight = min(cap, floor(balance / step)). */
export function pointsWeight(balance: number, step: number, cap: number): number {
  if (!Number.isSafeInteger(balance) || balance < 0) throw new Error("points: invalid_balance");
  if (!validRule(step, cap)) throw new Error("points: invalid_rule");
  return Math.min(cap, Math.floor(balance / step));
}

/**
 * True when the multiset of `weights` > 0 is contained in `{pointsWeight(b) : b in balances}` and
 * no weight is negative, fractional or above `cap`.
 */
export function weightsFitSnapshot(
  balances: readonly number[],
  step: number,
  cap: number,
  weights: readonly number[]
): boolean {
  if (!validRule(step, cap)) throw new Error("points: invalid_rule");
  if (weights.some((w) => !Number.isSafeInteger(w) || w < 0 || w > cap)) return false;
  const have = new Map<number, number>();
  for (const b of balances) {
    const w = pointsWeight(b, step, cap);
    if (w > 0) have.set(w, (have.get(w) ?? 0) + 1);
  }
  for (const w of weights) {
    if (w === 0) continue;
    const n = have.get(w) ?? 0;
    if (n === 0) return false;
    have.set(w, n - 1);
  }
  return true;
}

export type SeasonCheckId = "shape" | "order" | "sums" | "snapshot_hash" | "ledger_hash" | "totals";

export interface SeasonCheckResult {
  id: SeasonCheckId;
  status: "pass" | "fail";
  detail?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function validRow(r: unknown): r is SnapshotRow {
  return (
    isObject(r) &&
    typeof r.member_hash === "string" &&
    HEX64.test(r.member_hash) &&
    Number.isSafeInteger(r.balance)
  );
}

function validEntry(e: unknown): e is SnapshotEntry {
  return (
    isObject(e) &&
    typeof e.member_hash === "string" &&
    HEX64.test(e.member_hash) &&
    typeof e.source === "string" &&
    (POINTS_SOURCES as readonly string[]).includes(e.source) &&
    Number.isSafeInteger(e.delta) &&
    e.delta !== 0 &&
    Math.abs(e.delta as number) <= MAX_DELTA
  );
}

/** Whether `s` has the snapshot shape (types and formats only; `verifySeason` checks the rest). */
export function isSeasonSnapshot(s: unknown): s is SeasonSnapshot {
  return (
    isObject(s) &&
    typeof s.public_id === "string" &&
    PUBLIC_ID.test(s.public_id) &&
    typeof s.snapshot_hash === "string" &&
    HEX64.test(s.snapshot_hash) &&
    typeof s.ledger_hash === "string" &&
    HEX64.test(s.ledger_hash) &&
    Number.isSafeInteger(s.snapshot_count) &&
    Number.isSafeInteger(s.snapshot_total) &&
    Array.isArray(s.rows) &&
    s.rows.every(validRow) &&
    Array.isArray(s.entries) &&
    s.entries.every(validEntry)
  );
}

/**
 * Recomputes a published season snapshot: shape and spec; rows strictly in member_hash order and
 * entries in ledger-text order (a reordered row or entry fails); each row's balance equals the sum of
 * that member_hash's entries and is > 0, and every member_hash with entries but no row sums to
 * exactly 0; both hashes; the row count and the total.
 */
export async function verifySeason(snapshot: unknown): Promise<SeasonCheckResult[]> {
  if (!isSeasonSnapshot(snapshot)) {
    return [{ id: "shape", status: "fail", detail: "The snapshot is malformed." }];
  }
  if (snapshot.spec !== POINTS_SNAPSHOT_SPEC) {
    return [{ id: "shape", status: "fail", detail: "The snapshot names an unknown spec." }];
  }
  const out: SeasonCheckResult[] = [{ id: "shape", status: "pass" }];
  const { rows, entries } = snapshot;

  let ordered = true;
  for (let i = 1; i < rows.length; i++) {
    if (!(rows[i - 1].member_hash < rows[i].member_hash)) ordered = false;
  }
  for (let i = 1; i < entries.length; i++) {
    if (compareEntries(entries[i - 1], entries[i]) > 0) ordered = false;
  }
  out.push(
    ordered
      ? { id: "order", status: "pass" }
      : { id: "order", status: "fail", detail: "Rows or entries are not in the published order." }
  );

  const sums = new Map<string, bigint>();
  for (const e of entries) {
    sums.set(e.member_hash, (sums.get(e.member_hash) ?? BigInt(0)) + BigInt(e.delta));
  }
  let sumsOk = true;
  const rowHashes = new Set<string>();
  for (const r of rows) {
    rowHashes.add(r.member_hash);
    if (r.balance <= 0 || (sums.get(r.member_hash) ?? BigInt(0)) !== BigInt(r.balance)) {
      sumsOk = false;
    }
  }
  for (const [hash, sum] of sums) {
    if (!rowHashes.has(hash) && sum !== BigInt(0)) sumsOk = false;
  }
  out.push(
    sumsOk
      ? { id: "sums", status: "pass" }
      : { id: "sums", status: "fail", detail: "A balance is not the sum of its entries." }
  );

  out.push({
    id: "snapshot_hash",
    status: (await snapshotHash(rows)) === snapshot.snapshot_hash ? "pass" : "fail",
  });
  out.push({
    id: "ledger_hash",
    status: (await ledgerHash(entries)) === snapshot.ledger_hash ? "pass" : "fail",
  });

  let total = BigInt(0);
  for (const r of rows) total += BigInt(r.balance);
  out.push(
    rows.length === snapshot.snapshot_count && total === BigInt(snapshot.snapshot_total)
      ? { id: "totals", status: "pass" }
      : { id: "totals", status: "fail", detail: "The count or the total does not match the rows." }
  );
  return out;
}

/** True when every line of `verifySeason` passes. */
export async function seasonVerifies(snapshot: unknown): Promise<boolean> {
  return (await verifySeason(snapshot)).every((r) => r.status === "pass");
}
