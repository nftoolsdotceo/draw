/**
 * "Check the draw": re-runs the draw from the published proof data, in the reader's browser or in
 * `bin/verify-proof.mjs`. It needs only WebCrypto and no network, so the same code runs in both.
 *
 * The proof's `spec` selects the seed domain (`seedDomainForSpec`); an unknown or missing spec fails
 * the picks check, because the seed cannot be recomputed without knowing its formula.
 *
 * A proof of spec `nftools-giveaway-v2-points` (`POINTS_DRAW_SPEC`) also needs the season snapshot
 * its weights came from: `checkProof(proof, snapshot)` runs `checkDraw` and adds a `points` line
 * (`checkPoints`). `checkDraw` alone never looks at the snapshot.
 *
 * Each check is `pass`, `fail` or `pending` (the data it needs is not published yet). A giveaway
 * that has not been drawn has `pending` lines, never fabricated passes. Once a proof is drawn (its
 * status says so, or its secret is revealed) every input is due, so a missing one is a `fail`. While
 * a replacement winner is requested but not drawn yet, the picks line is `pending`, and everything
 * drawn so far is still checked.
 */
import {
  drawPositions,
  drawRerollPicks,
  drawSeed,
  entrantHash,
  manifestHash,
  POINTS_DRAW_SPEC,
  secretCommitment,
  seedDomainForSpec,
  type DrawnPick,
  type ManifestEntry,
} from "./draw.ts";
import { MAX_CAP, MAX_STEP, verifySeason, weightsFitSnapshot } from "./points.ts";
import type { ProofData, ProofPick, ProofRerollRequest } from "./types.ts";

/** The format of a giveaway's public id: 10 characters of a-z and 0-9. */
export const PUBLIC_ID_PATTERN = /^[a-z0-9]{10}$/;

export type CheckId = "commitment" | "manifest" | "block_slot" | "block_time" | "picks";
export type CheckStatus = "pass" | "fail" | "pending";
/** The lines of `checkProof`: the draw lines, plus `points` for a v2 proof. */
export type ProofCheckId = CheckId | "points";

export interface ProofCheckResult {
  id: ProofCheckId;
  status: CheckStatus;
  detail?: string;
}

export interface CheckResult {
  id: CheckId;
  status: CheckStatus;
  /** Short reason for a fail or pending line (never a value that would reveal anything new). */
  detail?: string;
}

/** Unix seconds (with the fraction) of an ISO timestamp, truncated to milliseconds. */
export function isoToUnixSeconds(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error("proof: invalid_time");
  return ms / 1000;
}

/**
 * True when every proof input is due: the status is `drawn` or `completed`, a `failed` row failed
 * after the draw, or the secret is revealed (whatever the status claims). The proof format publishes
 * the secret, the salt, the picks and the reroll requests exactly in these states.
 */
export function isDrawnProof(p: ProofData): boolean {
  return (
    p.status === "drawn" ||
    p.status === "completed" ||
    (p.status === "failed" && p.failed_from_status === "drawn") ||
    (p.secret_revealed !== undefined && p.secret_revealed !== null)
  );
}

const missing = (v: unknown): v is null | undefined => v === undefined || v === null;

/** `pending` before the draw; a `fail` once the proof is drawn and the input is still missing. */
function notYet(p: ProofData, id: CheckId, detail: string): CheckResult {
  return isDrawnProof(p)
    ? { id, status: "fail", detail: "The proof is drawn but data the check needs is missing." }
    : { id, status: "pending", detail };
}

async function checkCommitment(p: ProofData): Promise<CheckResult> {
  if (missing(p.secret_revealed) || missing(p.secret_commitment)) {
    return notYet(p, "commitment", "The secret is shown after the draw.");
  }
  try {
    const ok = (await secretCommitment(p.secret_revealed)) === p.secret_commitment;
    return { id: "commitment", status: ok ? "pass" : "fail" };
  } catch {
    return { id: "commitment", status: "fail", detail: "The secret is malformed." };
  }
}

async function checkManifest(p: ProofData): Promise<CheckResult> {
  if (missing(p.entrants) || missing(p.manifest_hash)) {
    return notYet(p, "manifest", "Entries have not closed yet.");
  }
  try {
    const rows: ManifestEntry[] = p.entrants.map((e) => ({
      entrant_hash: e.entrant_hash,
      weight: e.weight,
    }));
    const ok =
      (await manifestHash(rows)) === p.manifest_hash &&
      (p.manifest_count === undefined || p.manifest_count === rows.length);
    return { id: "manifest", status: ok ? "pass" : "fail" };
  } catch {
    return { id: "manifest", status: "fail", detail: "The entrant list is malformed." };
  }
}

function checkBlockSlot(p: ProofData): CheckResult {
  if (missing(p.block_slot) || missing(p.target_slot)) {
    return notYet(p, "block_slot", "The block is not recorded yet.");
  }
  return { id: "block_slot", status: p.block_slot >= p.target_slot ? "pass" : "fail" };
}

function checkBlockTime(p: ProofData): CheckResult {
  if (missing(p.block_time) || missing(p.frozen_at)) {
    return notYet(p, "block_time", "The block is not recorded yet.");
  }
  try {
    return {
      id: "block_time",
      status: p.block_time > isoToUnixSeconds(p.frozen_at) ? "pass" : "fail",
    };
  } catch {
    return { id: "block_time", status: "fail", detail: "The closing time is malformed." };
  }
}

function sameAs(a: readonly DrawnPick[], b: readonly DrawnPick[]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => x.pick_index === b[i].pick_index && x.entrant_hash === b[i].entrant_hash)
  );
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Stored picks by position; null when a position is not a non-negative integer or repeats. */
function indexPicks(stored: readonly ProofPick[]): Map<number, ProofPick> | null {
  const out = new Map<number, ProofPick>();
  for (const x of stored) {
    if (!Number.isSafeInteger(x.pick_index) || x.pick_index < 0 || out.has(x.pick_index)) {
      return null;
    }
    out.set(x.pick_index, x);
  }
  return out;
}

function uniqueIds(requests: readonly ProofRerollRequest[]): boolean {
  const ids = new Set<number>();
  for (const r of requests) {
    if (!Number.isSafeInteger(r.id) || ids.has(r.id)) return false;
    ids.add(r.id);
  }
  return true;
}

/**
 * One request's `replaced_pick_indexes`: `pick_count` distinct positions, each a pick drawn before
 * the request (in `drawnSoFar`) that no earlier request replaced, recording this request in
 * `rerolled_by_request_id` with status `replaced` (or `expired`: a rerolled pick that had expired
 * keeps that status). A one-winner request (`pick_index` set) replaces exactly that pick. Records
 * each replaced position in `replacedBy`.
 */
function replacesValidPicks(
  req: ProofRerollRequest,
  drawnSoFar: readonly DrawnPick[],
  byIndex: ReadonlyMap<number, ProofPick>,
  replacedBy: Map<number, number>
): boolean {
  const named = req.replaced_pick_indexes;
  if (!Array.isArray(named) || named.length !== req.pick_count) return false;
  if (req.pick_index !== null && (req.pick_count !== 1 || named[0] !== req.pick_index)) {
    return false;
  }
  const drawn = new Set(drawnSoFar.map((x) => x.pick_index));
  const seen = new Set<number>();
  for (const i of named) {
    if (!Number.isSafeInteger(i) || i < 0 || seen.has(i) || !drawn.has(i)) return false;
    if (replacedBy.has(i)) return false;
    const target = byIndex.get(i);
    if (
      target === undefined ||
      target.rerolled_by_request_id !== req.id ||
      (target.status !== "replaced" && target.status !== "expired")
    ) {
      return false;
    }
    seen.add(i);
  }
  for (const i of seen) replacedBy.set(i, req.id);
  return true;
}

async function checkPicks(p: ProofData): Promise<CheckResult> {
  if (
    missing(p.secret_revealed) ||
    missing(p.picks) ||
    missing(p.entrants) ||
    missing(p.manifest_hash) ||
    missing(p.target_slot) ||
    missing(p.block_slot) ||
    missing(p.block_hash)
  ) {
    return notYet(p, "picks", "Winners are drawn after the block.");
  }
  const domain = seedDomainForSpec(p.spec);
  if (domain === null) {
    return { id: "picks", status: "fail", detail: "The proof names an unknown draw spec." };
  }
  try {
    const manifest: ManifestEntry[] = p.entrants.map((e) => ({
      entrant_hash: e.entrant_hash,
      weight: e.weight,
    }));
    const seed = await drawSeed(
      {
        publicId: p.public_id,
        manifestHash: p.manifest_hash,
        targetSlot: p.target_slot,
        blockSlot: p.block_slot,
        blockHash: p.block_hash,
        secretHex: p.secret_revealed,
      },
      domain
    );
    const stored = [...p.picks].sort((a, b) => a.pick_index - b.pick_index);
    const requests = [...(p.reroll_requests ?? [])].sort((a, b) => a.id - b.id);
    const byIndex = indexPicks(stored);
    if (byIndex === null || !uniqueIds(requests)) {
      return { id: "picks", status: "fail", detail: "The draw data is malformed." };
    }
    // A rerolled pick records when and by which request, always both together, so one without the
    // other is a tampered proof.
    for (const x of stored) {
      const hasTime = x.rerolled_at !== null && x.rerolled_at !== undefined;
      const hasRequest =
        x.rerolled_by_request_id !== null && x.rerolled_by_request_id !== undefined;
      if (hasTime !== hasRequest) {
        return {
          id: "picks",
          status: "fail",
          detail: "A pick's reroll time and reroll request disagree.",
        };
      }
    }

    // Initial winners: positions 0..n-1 with n = min(winners, eligible).
    const initialStored = stored.filter((x) => x.kind === "winner");
    const initialExpected = await drawPositions(manifest, seed, 0, p.winners_count, []);
    if (
      !sameAs(
        initialStored.map((x) => ({ pick_index: x.pick_index, entrant_hash: x.entrant_hash })),
        initialExpected
      )
    ) {
      return { id: "picks", status: "fail", detail: "The winners do not match the draw." };
    }

    // Rerolls: every request takes the next positions after every pick so far, and replaces picks
    // drawn before it that no earlier request replaced. Requests are drawn in id order, so only the last
    // ones can still wait, and a waiting request has drawn nothing.
    const all: DrawnPick[] = [...initialExpected];
    const replacedBy = new Map<number, number>();
    let waiting = false;
    for (const req of requests) {
      if (!Number.isSafeInteger(req.pick_count) || req.pick_count < 1) {
        return { id: "picks", status: "fail", detail: "The draw data is malformed." };
      }
      if (req.status === "pending") {
        if (
          !Array.isArray(req.new_pick_indexes) ||
          req.new_pick_indexes.length > 0 ||
          req.first_new_pick_index !== null ||
          stored.some((x) => x.drawn_by_request_id === req.id)
        ) {
          return {
            id: "picks",
            status: "fail",
            detail: "A waiting replacement already lists a result.",
          };
        }
        if (!replacesValidPicks(req, all, byIndex, replacedBy)) {
          return {
            id: "picks",
            status: "fail",
            detail: "A reroll lists the wrong replaced picks.",
          };
        }
        // A giveaway completes only when no replacement waits, and takes no request afterwards.
        if (p.status === "completed") {
          return {
            id: "picks",
            status: "fail",
            detail: "The giveaway is completed but a replacement still waits.",
          };
        }
        waiting = true;
        continue;
      }
      if (waiting) {
        return {
          id: "picks",
          status: "fail",
          detail: "A replacement was drawn before an earlier one.",
        };
      }
      const expected = await drawRerollPicks(manifest, seed, all, req.pick_count);
      const storedNew = stored
        .filter((x) => x.drawn_by_request_id === req.id)
        .map((x) => ({ pick_index: x.pick_index, entrant_hash: x.entrant_hash }));
      if (!sameAs(storedNew, expected)) {
        return { id: "picks", status: "fail", detail: "A reroll does not match the draw." };
      }
      if (
        !sameNumbers(
          req.new_pick_indexes,
          expected.map((x) => x.pick_index)
        ) ||
        req.first_new_pick_index !== (expected.length > 0 ? expected[0].pick_index : null) ||
        req.status !== (expected.length > 0 ? "done" : "empty")
      ) {
        return { id: "picks", status: "fail", detail: "A reroll lists the wrong positions." };
      }
      if (!replacesValidPicks(req, all, byIndex, replacedBy)) {
        return { id: "picks", status: "fail", detail: "A reroll lists the wrong replaced picks." };
      }
      all.push(...expected);
    }
    // Nothing stored beyond what the draw produced.
    if (stored.length !== all.length) {
      return { id: "picks", status: "fail", detail: "There are picks the draw does not produce." };
    }
    // Every pick that says it was rerolled is named by exactly that request, and no more winners
    // stand than the giveaway has places for.
    for (const x of stored) {
      const named = replacedBy.get(x.pick_index);
      if ((x.status === "replaced" || x.rerolled_by_request_id !== null) && named === undefined) {
        return {
          id: "picks",
          status: "fail",
          detail: "A pick is shown as rerolled by no request.",
        };
      }
    }
    if (stored.length - replacedBy.size > initialExpected.length) {
      return { id: "picks", status: "fail", detail: "More winners stand than the giveaway has." };
    }
    return waiting
      ? { id: "picks", status: "pending", detail: "A replacement is being drawn." }
      : { id: "picks", status: "pass" };
  } catch {
    return { id: "picks", status: "fail", detail: "The draw data is malformed." };
  }
}

/** Runs every check in the order the page lists them. */
export async function checkDraw(proof: ProofData): Promise<CheckResult[]> {
  return [
    await checkCommitment(proof),
    await checkManifest(proof),
    checkBlockSlot(proof),
    checkBlockTime(proof),
    await checkPicks(proof),
  ];
}

/**
 * Optional self-check: a member who knows their own Discord id learns
 * whether they are on the entrant list. Needs the salt, which is published only after the draw.
 */
export async function findOwnEntry(
  proof: ProofData,
  discordUserId: string
): Promise<{ status: "found" | "absent" | "pending"; position?: number; weight?: number }> {
  if (proof.salt_revealed === undefined || proof.entrants === undefined) {
    return { status: "pending" };
  }
  const id = discordUserId.trim();
  if (!/^\d{17,20}$/.test(id)) return { status: "absent" };
  const hash = await entrantHash(proof.salt_revealed, proof.public_id, id);
  const idx = proof.entrants.findIndex((e) => e.entrant_hash === hash);
  if (idx === -1) return { status: "absent" };
  return { status: "found", position: idx + 1, weight: proof.entrants[idx].weight };
}

/** True for a proof whose weights come from a points season snapshot. */
export function isPointsProof(proof: ProofData): boolean {
  return proof.spec === POINTS_DRAW_SPEC;
}

/** Keys a v2 proof must never publish: they would link an entrant to their snapshot row. */
const LINKING_KEYS = ["balance", "member_hash"];

function isListOfObjects(v: unknown): boolean {
  return Array.isArray(v) && v.every((x) => x !== null && typeof x === "object");
}

function publishesLinkingKey(p: ProofData): boolean {
  const objects: unknown[] = [p, p.points, ...(p.entrants ?? [])];
  return objects.some(
    (o) => o !== null && typeof o === "object" && LINKING_KEYS.some((k) => Object.hasOwn(o, k))
  );
}

/**
 * The points line of a v2 proof: the rule and the entrant list are well formed, the proof publishes
 * no balance and no `member_hash`, the given season snapshot verifies (`verifySeason`), is the season
 * the proof names and has the proof's `snapshot_hash`, and the entrant weights fit its buckets
 * (`weightsFitSnapshot`). `pending` while entries are open or when no snapshot is given.
 */
export async function checkPoints(p: ProofData, snapshot: unknown): Promise<ProofCheckResult> {
  const fail = (detail: string): ProofCheckResult => ({ id: "points", status: "fail", detail });
  const pts = p.points;
  if (
    pts === null ||
    typeof pts !== "object" ||
    typeof pts.season_public_id !== "string" ||
    !PUBLIC_ID_PATTERN.test(pts.season_public_id) ||
    typeof pts.snapshot_hash !== "string" ||
    !/^[0-9a-f]{64}$/.test(pts.snapshot_hash) ||
    !Number.isSafeInteger(pts.step) ||
    pts.step < 1 ||
    pts.step > MAX_STEP ||
    !Number.isSafeInteger(pts.cap) ||
    pts.cap < 1 ||
    pts.cap > MAX_CAP
  ) {
    return fail("The proof's points rule is malformed.");
  }
  if (!missing(p.entrants) && !isListOfObjects(p.entrants)) {
    return fail("The entrant list is malformed.");
  }
  if (publishesLinkingKey(p)) {
    return fail("The proof publishes a balance or a member hash.");
  }
  if (missing(p.entrants)) {
    return isDrawnProof(p)
      ? fail("The proof is drawn but data the check needs is missing.")
      : { id: "points", status: "pending", detail: "Entries have not closed yet." };
  }
  if (snapshot === undefined || snapshot === null) {
    return { id: "points", status: "pending", detail: "The season snapshot is needed." };
  }
  if (!(await verifySeason(snapshot)).every((r) => r.status === "pass")) {
    return fail("The season snapshot does not verify.");
  }
  const s = snapshot as { public_id: string; snapshot_hash: string; rows: { balance: number }[] };
  if (s.public_id !== pts.season_public_id) return fail("The snapshot is of another season.");
  if (s.snapshot_hash !== pts.snapshot_hash) {
    return fail("The snapshot hash differs from the proof's.");
  }
  const fits = weightsFitSnapshot(
    s.rows.map((r) => r.balance),
    pts.step,
    pts.cap,
    p.entrants.map((e) => e.weight)
  );
  return fits
    ? { id: "points", status: "pass" }
    : fail("An entrant's weight is not supported by the snapshot.");
}

/** `checkDraw`, plus the `points` line for a v2 proof (`snapshot` is ignored for a v1 proof). */
export async function checkProof(
  proof: ProofData,
  snapshot?: unknown
): Promise<ProofCheckResult[]> {
  const lines: ProofCheckResult[] = await checkDraw(proof);
  if (isPointsProof(proof)) lines.push(await checkPoints(proof, snapshot));
  return lines;
}
