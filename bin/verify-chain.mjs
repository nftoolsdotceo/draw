#!/usr/bin/env node
/**
 * verify-chain: check a drawn giveaway's block against a public Solana RPC, keyless.
 *
 *   node bin/verify-chain.mjs <public_id>     fetches $NFTOOLS_WEB_URL/giveaways/<public_id>/proof.json
 *   node bin/verify-chain.mjs --file <path>   reads a proof JSON file
 *
 * Options:
 *   --rpc <url>   the Solana JSON-RPC endpoint (default https://api.mainnet-beta.solana.com). It must
 *                 carry no credentials and no query string: this check never uses an API key.
 *   --gap         also print the processed-finalized slot gap of the RPC, measured now.
 *
 * Checks, all at `finalized` commitment: the block at `block_slot` has the proof's `block_hash` and
 * `block_time`, and the block before it is older than `target_slot` (so the drawn block is the first
 * one at or after the target slot). The draw itself is recomputed by `verify-proof.mjs`; run both.
 *
 * Exit 0 every check passes, 1 the chain contradicts the proof, 2 bad input (arguments, the proof
 * fetch or file, a proof that is not drawn), 3 nothing is decided: the RPC did not answer (after
 * retries with backoff on HTTP 429, 5xx and network errors, or within about 2 minutes in all), has not
 * reached the block, does not have the blocks that would show it, as many servers keep only the newest
 * ones, belongs to another Solana network, or does not say to which one it belongs. The line before the
 * last one then says what to do. Proof and RPC strings are untrusted and never echoed: only the
 * validated public id, the RPC origin, integers and fixed texts are printed.
 *
 * Runs with plain `node` (Node 24 strips TypeScript types), importing the files in `src` directly.
 */
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import {
  checkChain,
  commitmentGap,
  DEFAULT_RPC_URL,
  ProofInputError,
  RpcSilentError,
  RpcUnavailableError,
} from "../src/chain-check.ts";
import { PUBLIC_ID_PATTERN as PUBLIC_ID } from "../src/proof-check.ts";

const NAME = "verify-chain";
const FETCH_TIMEOUT_MS = 15_000;
/** The time for the whole command: it ends within about 2 minutes, whatever a server does. */
const limit = AbortSignal.timeout(110_000);

/** An answer larger than this is not read to its end and counts as none. */
const MAX_ANSWER_BYTES = 10_000_000;

/** Thrown to end the command after its last line. */
class End extends Error {}

/**
 * Ends the command with an exit code. Not with a call that stops the process at once: after a large
 * answer Node can then wait for its own threads for ever, and output into a pipe can be cut.
 */
function end(code) {
  process.exitCode = code;
  throw new End();
}

function usage(message) {
  if (message) console.error(`${NAME}: ${message}`);
  console.error(`usage: ${NAME}.mjs <public_id> | --file <path>  [--rpc <url>] [--gap]`);
  end(2);
}

function undecided(message) {
  console.error(`${NAME}: ${message}`);
  end(2);
}

function undecidedByChain(advice) {
  console.log(`${NAME}: ${advice}`);
  console.log(`${NAME}: UNAVAILABLE (nothing is decided; the lines above say why)`);
  end(3);
}

function parse() {
  try {
    return parseArgs({
      args: process.argv.slice(2),
      options: {
        file: { type: "string" },
        rpc: { type: "string" },
        gap: { type: "boolean" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    // Never echo the parse message: it quotes the raw argument.
    const code = err && typeof err === "object" ? err.code : undefined;
    usage(code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? "unknown option" : "bad arguments");
  }
}

/** A keyless http(s) RPC URL: no user, password, query or fragment. */
function rpcUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    usage("--rpc is not a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") usage("--rpc must be an http(s) URL");
  if (url.username || url.password || url.search || url.hash) {
    usage("--rpc must carry no credentials, query string or fragment (this check is keyless)");
  }
  return url;
}

async function loadFromFile(path) {
  try {
    return await readFile(path, "utf8");
  } catch {
    undecided("cannot read the proof file");
  }
}

async function loadFromWeb(publicId) {
  if (!PUBLIC_ID.test(publicId)) usage("a public id is 10 characters of a-z and 0-9");
  const base = process.env.NFTOOLS_WEB_URL;
  if (!base) undecided("NFTOOLS_WEB_URL is not set");
  let url;
  try {
    url = new URL(`/giveaways/${publicId}/proof.json`, base);
  } catch {
    undecided("NFTOOLS_WEB_URL is not a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    undecided("NFTOOLS_WEB_URL must be an http(s) URL");
  }
  let res;
  try {
    res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    undecided(`fetch of ${url.pathname} failed`);
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    undecided(`${url.pathname} answered HTTP ${res.status}`);
  }
  try {
    return await res.text();
  } catch {
    undecided(`fetch of ${url.pathname} failed`);
  }
}

/** The text of an answer. Leaving the loop early cancels the rest of the body. */
async function textOf(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_ANSWER_BYTES) throw new RpcSilentError("the RPC answer is larger than 10 MB");
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Asks the RPC. Only the body of a 200 is read; an unread one would keep the process alive. */
async function ask(url, init) {
  const res = await fetch(url, { ...init, redirect: "error" });
  if (res.status !== 200) await res.body?.cancel();
  return { status: res.status, headers: res.headers, text: () => textOf(res) };
}

async function main() {
  const { values, positionals } = parse();
  const rpc = rpcUrl(values.rpc ?? DEFAULT_RPC_URL);

  let text;
  let requestedId = null;
  if (values.file !== undefined) {
    if (positionals.length !== 0) usage();
    text = await loadFromFile(values.file);
  } else {
    if (positionals.length !== 1) usage();
    requestedId = positionals[0];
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
    undecided("the proof's public_id is not 10 characters of a-z and 0-9");
  }
  if (requestedId !== null && proof.public_id !== requestedId) {
    console.log(`proof ${proof.public_id} was served for ${requestedId}`);
    console.log(`${NAME}: FAIL`);
    end(1);
  }

  const options = {
    url: rpc.href,
    fetch: ask,
    sleep: (ms) => sleep(ms, undefined, { signal: limit }).catch(() => {}),
    limit,
    onRetry: ({ method, attempt, reason, delayMs }) =>
      console.error(`${NAME}: ${method} attempt ${attempt}: ${reason}, retrying in ${delayMs} ms`),
  };

  let result;
  try {
    result = await checkChain(proof, options);
  } catch (err) {
    if (err instanceof ProofInputError) undecided(err.message);
    throw err;
  }

  console.log(`proof ${proof.public_id} on ${rpc.origin}`);
  for (const l of result.lines) {
    console.log(`  ${l.id}: ${l.status}${l.detail ? ` (${l.detail})` : ""}`);
  }
  if (result.skippedTargetSlots !== undefined) {
    console.log(`  skipped target slots before the block: ${result.skippedTargetSlots}`);
  }
  if (values.gap) {
    try {
      const g = await commitmentGap(options);
      console.log(`  processed-finalized gap: ${g.gap} slots`);
    } catch (err) {
      if (!(err instanceof RpcUnavailableError)) throw err;
      console.log("  processed-finalized gap: unavailable");
    }
  }

  if (result.lines.some((l) => l.status === "fail")) {
    console.log(`${NAME}: FAIL`);
    end(1);
  }
  if (result.advice !== undefined) undecidedByChain(result.advice);
  console.log(`${NAME}: PASS`);
}

try {
  await main();
} catch (err) {
  if (!(err instanceof End)) throw err;
}
