#!/usr/bin/env node
/**
 * check-examples: run this program over every made-up draw and season in `examples/`.
 *
 *   node check-examples.mjs
 *
 * `examples/draw-vectors.json` and `examples/points-vectors.json` hold made-up draws with the list,
 * the seed and the picks of each. This file only reads them and compares. The files in `src`, which
 * hold the rules, work out again: the commitment, the hash of each entrant, the list with its hash,
 * count and total, the seed, the picks, the replacements, and for points the entries, balances,
 * hashes and weights. The three samples are checked as the commands in `bin` do it.
 *
 * The other fields only describe a draw, and a change in them is not noticed: `version`, `name`,
 * `note`, `reason`, `freeze_slot`, `weight_inputs`, `statuses_before_reroll`, `replaces_pick_index`.
 * Nor does this file know how many draws there should be, only that there is at least one.
 *
 * One line for each draw, season, table and sample. Exit 0 when all of them pass, 1 when one does not.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  DRAW_SPEC,
  drawRerollPicks,
  drawSeed,
  drawWinners,
  entrantHash,
  manifestHash,
  POINTS_DRAW_SPEC,
  secretCommitment,
  seedDomainForSpec,
  sortManifest,
} from "./src/draw.ts";
import {
  compareEntries,
  memberHash,
  POINTS_SNAPSHOT_SPEC,
  pointsWeight,
  verifySeason,
  weightsFitSnapshot,
} from "./src/points.ts";
import { checkProof } from "./src/proof-check.ts";

let failed = false;

/** Runs one check and prints its line. */
async function check(name, body) {
  try {
    await body();
    console.log(`${name}: pass`);
  } catch (err) {
    failed = true;
    // Node adds both values below the message; the first line names the field that differs.
    const reason =
      err instanceof assert.AssertionError ? err.message.split("\n")[0] : "the data is malformed";
    console.log(`${name}: FAIL (${reason})`);
  }
}

async function example(name) {
  return JSON.parse(await readFile(new URL(`./examples/${name}`, import.meta.url), "utf8"));
}

function allPass(results) {
  assert.ok(results.length > 0, "nothing was checked");
  for (const r of results) assert.equal(r.status, "pass", r.id);
}

function seedOf(v, spec) {
  return drawSeed(
    {
      publicId: v.public_id,
      manifestHash: v.manifest_hash,
      targetSlot: v.target_slot,
      blockSlot: v.block_slot,
      blockHash: v.block_hash,
      secretHex: v.secret_hex,
    },
    seedDomainForSpec(spec)
  );
}

/** One draw, from the secret to the last replacement. */
async function checkDrawVector(v, spec) {
  assert.equal(await secretCommitment(v.secret_hex), v.secret_commitment, "secret_commitment");
  for (const e of v.entrants) {
    const hash = await entrantHash(v.salt_hex, v.public_id, e.discord_user_id);
    assert.equal(hash, e.entrant_hash, "entrant_hash");
  }
  assert.deepEqual(sortManifest(v.entrants), v.manifest, "manifest");
  assert.equal(await manifestHash(v.manifest), v.manifest_hash, "manifest_hash");
  assert.equal(v.manifest.length, v.manifest_count, "manifest_count");
  const total = v.manifest.reduce((sum, e) => sum + e.weight, 0);
  assert.equal(total, v.manifest_total_weight, "manifest_total_weight");
  assert.equal(await seedOf(v, spec), v.seed, "seed");
  assert.deepEqual(await drawWinners(v.manifest, v.seed, v.winners_count), v.picks, "picks");
  const all = [...v.picks];
  for (const r of v.rerolls) {
    const expected = await drawRerollPicks(v.manifest, v.seed, all, r.pick_count);
    assert.deepEqual(expected, r.picks, "rerolls");
    all.push(...expected);
  }
}

/** One closed season, from the entries of its members to both hashes and the total. */
async function checkSeasonVector(s) {
  const hashOf = new Map();
  for (const m of s.members) {
    const hash = await memberHash(s.salt_hex, s.public_id, m.discord_user_id);
    assert.equal(hash, m.member_hash, "member_hash");
    hashOf.set(m.discord_user_id, hash);
  }
  const entries = s.ledger
    .map((l) => ({
      member_hash: hashOf.get(l.discord_user_id),
      source: l.source,
      delta: l.delta,
    }))
    .sort(compareEntries);
  assert.deepEqual(entries, s.entries, "entries");
  allPass(await verifySeason({ ...s, spec: POINTS_SNAPSHOT_SPEC }));
}

/** The weights of a giveaway come from the balances of its season. */
function checkWeights(g, seasons) {
  const { step, cap } = g.points;
  const season = seasons.find((s) => s.public_id === g.points.season_public_id);
  assert.ok(season, "season_public_id");
  assert.equal(season.snapshot_hash, g.points.snapshot_hash, "snapshot_hash");
  const hashOf = new Map(season.members.map((m) => [m.discord_user_id, m.member_hash]));
  const balanceOf = new Map(season.rows.map((r) => [r.member_hash, r.balance]));
  for (const e of g.entrants) {
    const balance = balanceOf.get(hashOf.get(e.discord_user_id)) ?? 0;
    assert.equal(pointsWeight(balance, step, cap), e.weight, "weight");
  }
  const balances = season.rows.map((r) => r.balance);
  const weights = g.entrants.map((e) => e.weight);
  assert.equal(weightsFitSnapshot(balances, step, cap, weights), g.weights_fit, "weights_fit");
}

async function checkDrawFile() {
  let vectors = [];
  await check("draw-vectors.json", async () => {
    const file = await example("draw-vectors.json");
    assert.equal(file.spec, DRAW_SPEC, "spec");
    assert.ok(file.vectors.length > 0, "no draws");
    vectors = file.vectors;
  });
  for (const v of vectors) await check(`draw ${v.name}`, () => checkDrawVector(v, DRAW_SPEC));
}

async function checkPointsFile() {
  let file = { member_hashes: [], weights: [], bucket_cases: [], seasons: [], giveaways: [] };
  await check("points-vectors.json", async () => {
    const read = await example("points-vectors.json");
    assert.equal(read.spec, POINTS_SNAPSHOT_SPEC, "spec");
    assert.equal(read.giveaway_spec, POINTS_DRAW_SPEC, "giveaway_spec");
    for (const part of Object.keys(file)) assert.ok(read[part].length > 0, `no ${part}`);
    file = read;
  });
  await check("points member_hashes", async () => {
    for (const m of file.member_hashes) {
      const hash = await memberHash(m.salt_hex, m.season_public_id, m.discord_user_id);
      assert.equal(hash, m.member_hash, "member_hash");
    }
  });
  await check("points weights", () => {
    for (const w of file.weights) {
      assert.equal(pointsWeight(w.balance, w.step, w.cap), w.weight, "weight");
    }
  });
  await check("points bucket_cases", () => {
    for (const c of file.bucket_cases) {
      assert.equal(weightsFitSnapshot(c.balances, c.step, c.cap, c.weights), c.fits, c.name);
    }
  });
  for (const s of file.seasons) await check(`season ${s.name}`, () => checkSeasonVector(s));
  for (const g of file.giveaways) {
    await check(`draw ${g.name}`, async () => {
      checkWeights(g, file.seasons);
      await checkDrawVector(g, POINTS_DRAW_SPEC);
      assert.equal(await seedOf(g, DRAW_SPEC), g.seed_v1_domain, "seed_v1_domain");
    });
  }
}

async function checkSamples() {
  await check("proof-sample.json", async () => {
    allPass(await checkProof(await example("proof-sample.json")));
  });
  await check("points-proof-sample.json", async () => {
    const season = await example("season-sample.json");
    allPass(await checkProof(await example("points-proof-sample.json"), season));
  });
  await check("season-sample.json", async () => {
    allPass(await verifySeason(await example("season-sample.json")));
  });
}

await checkDrawFile();
await checkPointsFile();
await checkSamples();
console.log(`check-examples: ${failed ? "FAIL" : "PASS"}`);
process.exitCode = failed ? 1 : 0;
