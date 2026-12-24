#!/usr/bin/env node
/**
 * verify-season: recompute a points season snapshot from its public JSON.
 *
 *   node bin/verify-season.mjs <public_id>     fetches $NFTOOLS_WEB_URL/points/seasons/<public_id>/snapshot.json
 *   node bin/verify-season.mjs --file <path>   reads a snapshot JSON file
 *
 * Exit 0 when every check passes, 1 when any check fails (the snapshot does not add up or is not the
 * one hashed), 2 when the check cannot be decided (bad arguments, a fetch error, unreadable JSON, a
 * value that is not a snapshot object or a public id outside the generated format). It checks the
 * order of rows and entries, that every balance is the sum of its entries (and every member hash
 * with entries but no row sums to 0), both hashes, the count and the total. The season salt is never
 * published, so it cannot say which Discord account a member hash belongs to. A snapshot whose `spec`
 * this copy does not know fails, with one more line that says to get the newest copy.
 *
 * Only the validated public id and integers are printed; nothing else the snapshot holds is echoed.
 * Runs with plain `node` (Node 24 strips TypeScript types), importing the files in `src` directly.
 */
import { readFile } from "node:fs/promises";

import { POINTS_SNAPSHOT_SPEC, seasonSnapshotPath, verifySeason } from "../src/points.ts";

const PUBLIC_ID = /^[a-z0-9]{10}$/;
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
  if (message) console.error(`verify-season: ${message}`);
  console.error("usage: verify-season.mjs <public_id> | --file <path>");
  end(2);
}

function undecided(message) {
  console.error(`verify-season: ${message}`);
  end(2);
}

async function loadFromFile(path) {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    undecided(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function loadFromWeb(publicId) {
  if (!PUBLIC_ID.test(publicId)) usage("a public id is 10 characters of a-z and 0-9");
  const base = process.env.NFTOOLS_WEB_URL;
  if (!base) undecided("NFTOOLS_WEB_URL is not set");
  let url;
  try {
    url = new URL(seasonSnapshotPath(publicId), base);
  } catch {
    undecided("NFTOOLS_WEB_URL is not a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    undecided("NFTOOLS_WEB_URL must be an http(s) URL");
  }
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

async function main() {
  const args = process.argv.slice(2);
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

  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch {
    undecided("the snapshot is not valid JSON");
  }
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    undecided("the snapshot is not a season snapshot object");
  }
  if (typeof snapshot.public_id !== "string" || !PUBLIC_ID.test(snapshot.public_id)) {
    undecided("the snapshot's public_id is not 10 characters of a-z and 0-9");
  }
  if (requestedId !== null && snapshot.public_id !== requestedId) {
    console.log(`season ${snapshot.public_id} was served for ${requestedId}`);
    console.log("verify-season: FAIL");
    end(1);
  }

  const results = await verifySeason(snapshot);
  const count = Number.isSafeInteger(snapshot.snapshot_count) ? snapshot.snapshot_count : "?";
  const total = Number.isSafeInteger(snapshot.snapshot_total) ? snapshot.snapshot_total : "?";
  console.log(`season ${snapshot.public_id} (${count} rows, total ${total})`);
  for (const r of results) {
    console.log(`  ${r.id}: ${r.status}${r.detail ? ` (${r.detail})` : ""}`);
  }
  if (snapshot.spec !== POINTS_SNAPSHOT_SPEC) {
    console.log(
      "verify-season: this copy does not know the rules of this season; get the newest copy and check again"
    );
  }
  if (results.some((r) => r.status !== "pass")) {
    console.log("verify-season: FAIL");
    end(1);
  }
  console.log("verify-season: PASS");
}

try {
  await main();
} catch (err) {
  if (!(err instanceof End)) throw err;
}
