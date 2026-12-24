#!/usr/bin/env node
/**
 * verify-proof: recompute a giveaway draw from its public proof.
 *
 *   node bin/verify-proof.mjs <public_id>     fetches $NFTOOLS_WEB_URL/giveaways/<public_id>/proof.json
 *   node bin/verify-proof.mjs --file <path>   reads a proof JSON file
 *   ... [--season-file <path>]               the season snapshot of a v2 proof
 *   ... [--entrant <discord_user_id>]        also says whether that id is on the list and was picked
 *
 * A proof of spec `nftools-giveaway-v2-points` took its weights from a points season snapshot, so it
 * is checked against that snapshot too (`checkProof`): the snapshot must verify (as verify-season),
 * be the season the proof names, carry the proof's `snapshot_hash`, and every entrant weight must fit
 * its buckets. In URL mode the snapshot is fetched from the address
 * $NFTOOLS_WEB_URL/points/seasons/<season_public_id>/snapshot.json unless `--season-file` is given;
 * in `--file` mode a v2 proof requires `--season-file` (missing: exit 2). A v1 proof ignores it.
 *
 * `--entrant` adds one line, worked out here from the published salt, and when no check failed a
 * second one that says whether the entry was picked: the id is never printed and never sent. It changes no check and no exit code. A `spec` this copy does not know, of the proof or
 * of its season, adds a line that says to get the newest copy; the answer stays what the checks say.
 *
 * Exit 0 when every check passes, 1 when any check fails (the proof does not match its draw), 2 when
 * the check cannot be decided (bad arguments, a fetch error, unreadable JSON, or a proof that is not
 * drawn yet, was cancelled before the draw or waits for a replacement). It recomputes the commitment,
 * the manifest hash, the seed, the picks and the rerolls; it does not read the Solana chain, so it
 * cannot prove the block is authentic or that it is the first block at or after the target slot.
 *
 * Every string read from the proof is untrusted: `public_id` must match the generated format (10
 * characters of a-z and 0-9) before it is printed, a proof fetched by id must carry that id, and any
 * other echoed value is printed escaped, so a proof cannot write terminal control sequences.
 *
 * Runs with plain `node` (Node 24 strips TypeScript types), importing the files in `src` directly.
 */
import { readFile } from "node:fs/promises";

import { seedDomainForSpec } from "../src/draw.ts";
import { POINTS_SNAPSHOT_SPEC, seasonSnapshotPath } from "../src/points.ts";
import {
  checkProof,
  findOwnEntry,
  isDrawnProof,
  isPointsProof,
  PUBLIC_ID_PATTERN as PUBLIC_ID,
} from "../src/proof-check.ts";
const FETCH_TIMEOUT_MS = 15_000;

/** Thrown to end the command after its last line. */
class End extends Error {}

/**
 * Ends the command with an exit code. Not with a call that stops the process at once: after a large
 * file Node can then wait for its own threads for ever, and output into a pipe can be cut.
 */
function end(code) {
  process.exitCode = code;
  throw new End();
}

function usage(message) {
  if (message) console.error(`verify-proof: ${message}`);
  console.error(
    "usage: verify-proof.mjs (<public_id> | --file <path>) [--season-file <path>] [--entrant <discord_user_id>]"
  );
  end(2);
}

function undecided(message) {
  console.error(`verify-proof: ${message}`);
  end(2);
}

async function loadFromFile(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    undecided(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return text;
}

function webUrl(path) {
  const base = process.env.NFTOOLS_WEB_URL;
  if (!base) undecided("NFTOOLS_WEB_URL is not set");
  let url;
  try {
    url = new URL(path, base);
  } catch {
    undecided("NFTOOLS_WEB_URL is not a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    undecided("NFTOOLS_WEB_URL must be an http(s) URL");
  }
  return url;
}

async function fetchText(url) {
  let res;
  try {
    res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    undecided(`fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status !== 200) {
    // An unread body would keep the process alive.
    await res.body?.cancel();
    undecided(`${url.pathname} answered HTTP ${res.status}`);
  }
  try {
    return await res.text();
  } catch (err) {
    undecided(`fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function loadFromWeb(publicId) {
  if (!PUBLIC_ID.test(publicId)) usage("a public id is 10 characters of a-z and 0-9");
  return fetchText(webUrl(`/giveaways/${publicId}/proof.json`));
}

// JSON.stringify escapes C0 controls, quotes and backslashes but leaves DEL, the C1 controls (U+0080
// to U+009F, which include the 8-bit CSI) and the bidirectional overrides as they are.
const UNSAFE = /[\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const MAX_ECHO = 80;

/** An untrusted value as one printable, quoted line. */
function escaped(value) {
  const text = JSON.stringify(value) ?? String(value);
  const safe = text.replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return safe.length > MAX_ECHO ? `${safe.slice(0, MAX_ECHO)}...` : safe;
}

const isWholeNumber = (v) => Number.isSafeInteger(v) && v >= 0;

/** The answer to "was I picked", for a row of the list and data in which no check failed. */
function pickAnswer(proof, entrantHash) {
  const requests = proof.reroll_requests ?? [];
  const pick = proof.picks.find((x) => x.entrant_hash === entrantHash);
  if (pick === undefined) {
    const waiting = requests.some((r) => r.status === "pending");
    return waiting ? "not picked so far, a replacement is being drawn" : "not picked";
  }
  const request = requests.find((r) => r.id === pick.rerolled_by_request_id);
  let what = "but replaced later";
  if (request === undefined) {
    what =
      pick.status === "expired"
        ? "and not claimed in time, but not replaced so far"
        : "and still a winner";
  } else if (request.status === "pending") {
    what = "and a replacement for it is being drawn";
  } else if (request.status === "empty") {
    what = "but taken out later, and nobody was left to replace it";
  }
  return `picked, ${what} (pick ${pick.pick_index}, counted from 0)`;
}

/**
 * The answers to "was I in the draw" and, unless a check failed, "was I picked". Unknown rules come
 * first: they may work out a row differently.
 */
async function entrantAnswers(proof, discordUserId, failed) {
  if (seedDomainForSpec(proof.spec) === null) {
    return ["cannot be looked up, this copy does not know these rules"];
  }
  if (!isDrawnProof(proof)) return ["can be looked up after the draw"];
  const malformed = ["cannot be looked up, the data is malformed"];
  try {
    const own = await findOwnEntry(proof, discordUserId);
    if (own.status === "pending") return malformed;
    const weights = proof.entrants.map((e) => e.weight);
    const total = weights.reduce((sum, w) => sum + w, 0);
    if (!weights.every(isWholeNumber) || !isWholeNumber(total)) return malformed;
    if (own.status !== "found") return ["not on the list"];
    const listed = `on the list, ${own.weight} of ${total} entries`;
    if (failed) return [listed];
    return [listed, pickAnswer(proof, proof.entrants[own.position - 1].entrant_hash)];
  } catch {
    return malformed;
  }
}

async function main() {
  const args = process.argv.slice(2);
  let seasonFile = null;
  const at = args.indexOf("--season-file");
  if (at !== -1) {
    if (at + 1 >= args.length || args[at + 1].startsWith("-")) usage("--season-file needs a path");
    seasonFile = args[at + 1];
    args.splice(at, 2);
  }
  let entrant = null;
  const entrantAt = args.indexOf("--entrant");
  if (entrantAt !== -1) {
    entrant = args[entrantAt + 1] ?? "";
    if (!/^\d{17,20}$/.test(entrant)) usage("--entrant needs a Discord user id of 17 to 20 digits");
    args.splice(entrantAt, 2);
  }
  let text;
  let requestedId = null;
  if (args[0] === "--file") {
    if (args.length !== 2) usage();
    text = await loadFromFile(args[1]);
  } else {
    if (args.length !== 1 || args[0].startsWith("-")) usage();
    requestedId = args[0];
    text = await loadFromWeb(requestedId);
  }

  let proof;
  try {
    proof = JSON.parse(text);
  } catch {
    undecided("the proof is not valid JSON");
  }
  if (proof === null || typeof proof !== "object" || typeof proof.public_id !== "string") {
    undecided("the proof is not a giveaway proof object");
  }
  if (!PUBLIC_ID.test(proof.public_id)) {
    undecided(
      `the proof's public_id ${escaped(proof.public_id)} is not 10 characters of a-z and 0-9`
    );
  }
  if (requestedId !== null && proof.public_id !== requestedId) {
    console.log(`proof ${proof.public_id} was served for ${requestedId}`);
    console.log("verify-proof: FAIL");
    end(1);
  }

  let snapshot;
  if (isPointsProof(proof)) {
    let seasonText;
    if (seasonFile !== null) {
      seasonText = await loadFromFile(seasonFile);
    } else if (requestedId === null) {
      undecided("a v2 points proof needs --season-file <path> (its season snapshot)");
    } else {
      const seasonId = proof.points?.season_public_id;
      if (typeof seasonId !== "string" || !PUBLIC_ID.test(seasonId)) {
        undecided("the proof's points.season_public_id is not 10 characters of a-z and 0-9");
      }
      seasonText = await fetchText(webUrl(seasonSnapshotPath(seasonId)));
    }
    try {
      snapshot = JSON.parse(seasonText);
    } catch {
      undecided("the season snapshot is not valid JSON");
    }
  }

  const results = await checkProof(proof, snapshot);
  const spec =
    typeof proof.spec === "string" && /^[a-z0-9.-]{1,64}$/.test(proof.spec)
      ? proof.spec
      : escaped(proof.spec);
  console.log(`proof ${proof.public_id} (spec ${spec})`);
  for (const r of results) {
    console.log(`  ${r.id}: ${r.status}${r.detail ? ` (${r.detail})` : ""}`);
  }
  const failed = results.some((r) => r.status === "fail");
  if (entrant !== null) {
    for (const answer of await entrantAnswers(proof, entrant, failed)) {
      console.log(`  entrant: ${answer}`);
    }
  }
  if (seedDomainForSpec(proof.spec) === null) {
    console.log(
      "verify-proof: this copy does not know the rules of this giveaway; get the newest copy and check again"
    );
  } else if (isPointsProof(proof) && snapshot?.spec !== POINTS_SNAPSHOT_SPEC) {
    console.log(
      "verify-proof: this copy does not know the rules of this season; get the newest copy and check again"
    );
  }
  if (failed) {
    console.log("verify-proof: FAIL");
    end(1);
  }
  if (results.some((r) => r.status !== "pass")) {
    const reason =
      proof.status === "cancelled" && !isDrawnProof(proof)
        ? "cancelled before the draw, so there is nothing to check"
        : "not drawn yet, or a replacement is being drawn";
    console.log(`verify-proof: UNDECIDED (${reason})`);
    end(2);
  }
  console.log("verify-proof: PASS");
}

try {
  await main();
} catch (err) {
  if (!(err instanceof End)) throw err;
}
