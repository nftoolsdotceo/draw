/**
 * "Check the chain": compares a drawn proof's block with a public Solana RPC, keyless. Used by
 * `bin/verify-chain.mjs`, which gives it `fetch`, `sleep` and the clock; it does nothing else outside.
 *
 * Checks:
 *   block_hash   the block at `block_slot` has the proof's `block_hash`
 *   block_time   and the proof's `block_time`
 *   first_block  no block was made in `[target_slot, block_slot)`, so the drawn block is the first one
 *                at or after the target slot
 *
 * Each line is `pass`, `fail` (the chain contradicts the proof) or `unavailable` (nothing is decided).
 * Two rules stand behind every line:
 *   - An honest draw is never called false, whatever a server lacks. A server that lacks a block
 *     answers the same as for a slot in which none was made: an error, `null`, or a list without it.
 *     So a missing answer, an error code and a gap in a list decide nothing. The one exception: a
 *     clock and a server that are both behind by the same time, more than an hour, or both by more
 *     than a day, on a draw younger than that. No server that is running is that late.
 *   - A false draw is called false by a server that gives the blocks needed to show it.
 * Both are about servers of the main network. Before a line passes or fails the server is asked for
 * its network, and when that is another one or not known, nothing is decided.
 *
 * Only blocks decide, and only by what is true of every finalized chain:
 *   - A block names the slot of the block before it (`parentSlot`). Between the two there is none. So
 *     the drawn block itself shows that it is the first one, and the next block shows whether there is
 *     a block at `block_slot` at all, and with which hash (`previousBlockhash`).
 *   - Block times never go back. A slot the chain has not reached cannot have a time it has passed.
 *   - A listed slot has a block, so one of the range before `block_slot` is an earlier block.
 *
 * Behind one address there can be several servers, and one of them may lack blocks. So when the blocks
 * found leave out one that must be there, everything still open is read once more.
 *
 * Most proofs take two calls, the block and the network. More are made only while a line is open and
 * none is false: 75 at most, retries not counted. Every read uses `finalized` commitment. An HTTP
 * 429, a 5xx, a network error or an answer that breaks off is retried with backoff (honouring
 * `Retry-After`). When `getBlock` has no answer after that, or the time for the whole check is over,
 * the reading stops.
 *
 * Nothing the RPC returns is echoed: details carry only integers this module computed or a JSON-RPC
 * error code, so an RPC cannot write terminal control sequences through this check.
 */
import type { ProofData } from "./types.ts";

/** The public mainnet-beta endpoint: keyless and rate-limited. */
export const DEFAULT_RPC_URL = "https://api.mainnet-beta.solana.com";

/** The first range that is searched for a block beside `block_slot`: there is nearly always one. */
const NEAR = 100;
/** Behind it the ranges grow up to this many slots, less than the most a server lists at once. */
const MAX_RANGE = 100_000;
/** How many lists may be asked for on one side of `block_slot`. */
const MAX_LISTS = 8;

/** How many slots after `block_slot` are asked for one by one when no list helps. */
const ONE_BY_ONE = 8;

/** A `block_time` this much later than the server's newest block is in the future ... */
const FUTURE_S = 3600;
/** ... when the reader's clock and the time of that block are not further apart than this. */
const CLOCK_S = 600;
/** This much later than both of them it is in the future, however far apart they are. */
const FAR_FUTURE_S = 86_400;

/** A block time above this cannot be seconds: they reach it in the year 5138, milliseconds in 1973. */
const MAX_TIME_S = 100_000_000_000;

const HASH = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** How the genesis hash of Solana's main network (mainnet-beta) begins: enough to know it by. */
const MAIN_NETWORK = "5eykt4UsFv8P8NJd";

export type ChainCheckId = "block_hash" | "block_time" | "first_block";
export type ChainCheckStatus = "pass" | "fail" | "unavailable";

export interface ChainCheckLine {
  id: ChainCheckId;
  status: ChainCheckStatus;
  detail?: string;
}

export interface ChainCheckResult {
  lines: ChainCheckLine[];
  /** Produced-block gap: target slots skipped before the drawn block (set when `first_block` passes). */
  skippedTargetSlots?: number;
  /** What the reader can do next, a fixed text (set when a line is open and none is false). */
  advice?: string;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface RpcOptions {
  url: string;
  fetch: FetchLike;
  /** Waits; it may end early when `limit` is aborted. */
  sleep: (ms: number) => Promise<void>;
  /** Aborted when the time for all calls together is over. */
  limit?: AbortSignal;
  /** The reader's clock, in milliseconds; `Date.now` when it is left out. */
  now?: () => number;
  /** Total attempts per call, the first included. */
  maxAttempts?: number;
  /** First backoff delay; doubles per retry up to `maxDelayMs`. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  /** Called before each retry (for a progress line); never given an RPC-provided string. */
  onRetry?: (info: { method: string; attempt: number; reason: string; delayMs: number }) => void;
}

const DEFAULTS = { maxAttempts: 5, baseDelayMs: 500, maxDelayMs: 8_000, timeoutMs: 15_000 };
/** A `Retry-After` above this is capped: the check waits, it does not hang. */
const MAX_RETRY_AFTER_MS = 30_000;

/** The proof is not a drawn proof with a block, so the chain cannot be checked (exit 2). */
export class ProofInputError extends Error {}

/** The RPC did not answer after every retry, or answered something unreadable. */
export class RpcUnavailableError extends Error {}

/** The first of the two: no answer after every retry. */
export class RpcSilentError extends RpcUnavailableError {}

export type RpcAnswer = { ok: true; result: unknown } | { ok: false; code: number | null };

function retryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const s = header.trim();
  if (!/^\d{1,6}$/.test(s)) return null;
  return Math.min(Number(s) * 1000, MAX_RETRY_AFTER_MS);
}

/**
 * One JSON-RPC call with retries. Resolves to the result or the JSON-RPC error code; throws
 * `RpcUnavailableError` when the RPC never gives a readable answer.
 */
export async function rpcCall(
  method: string,
  params: unknown[],
  options: RpcOptions
): Promise<RpcAnswer> {
  const o = { ...DEFAULTS, ...options };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  for (let attempt = 1; ; attempt++) {
    if (o.limit?.aborted) throw new RpcSilentError(`${method}: no answer, the time is over`);
    let reason: string;
    let retryAfter: number | null = null;
    try {
      const timeout = AbortSignal.timeout(o.timeoutMs);
      const res = await o.fetch(o.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: o.limit ? AbortSignal.any([timeout, o.limit]) : timeout,
      });
      if (res.status === 200) {
        const text = await res.text();
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw new RpcUnavailableError(`${method}: the RPC answer is not JSON`);
        }
        if (json === null || typeof json !== "object") {
          throw new RpcUnavailableError(`${method}: the RPC answer is not a JSON-RPC object`);
        }
        const j = json as { result?: unknown; error?: { code?: unknown } };
        if (j.error !== undefined && j.error !== null) {
          const code = j.error.code;
          return { ok: false, code: Number.isSafeInteger(code) ? (code as number) : null };
        }
        if (!("result" in j)) {
          throw new RpcUnavailableError(`${method}: the RPC answer has no result`);
        }
        return { ok: true, result: j.result };
      }
      if (res.status !== 429 && res.status < 500) {
        throw new RpcUnavailableError(`${method}: the RPC answered HTTP ${res.status}`);
      }
      reason = `HTTP ${res.status}`;
      retryAfter = retryAfterMs(res.headers.get("retry-after"));
    } catch (err) {
      if (err instanceof RpcUnavailableError) throw err;
      if (o.limit?.aborted) continue;
      reason = err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network error";
    }
    if (attempt >= o.maxAttempts) {
      throw new RpcSilentError(`${method}: no answer after ${attempt} attempts (${reason})`);
    }
    const delayMs = retryAfter ?? Math.min(o.baseDelayMs * 2 ** (attempt - 1), o.maxDelayMs);
    o.onRetry?.({ method, attempt, reason, delayMs });
    await o.sleep(delayMs);
  }
}

const isSlot = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

interface ChainInputs {
  targetSlot: number;
  blockSlot: number;
  blockHash: string;
  blockTime: number;
}

/** The proof fields the chain check needs; throws `ProofInputError` when one is missing or malformed. */
export function chainInputs(p: ProofData): ChainInputs {
  const { target_slot, block_slot, block_hash, block_time } = p;
  if (
    [target_slot, block_slot, block_hash, block_time].some((v) => v === undefined || v === null)
  ) {
    throw new ProofInputError("the proof has no recorded block yet (it is not drawn)");
  }
  if (!isSlot(target_slot) || !isSlot(block_slot)) {
    throw new ProofInputError("target_slot and block_slot must be non-negative integers");
  }
  if (typeof block_hash !== "string" || !HASH.test(block_hash)) {
    throw new ProofInputError("block_hash is not a base58 block hash");
  }
  if (!Number.isSafeInteger(block_time)) {
    throw new ProofInputError("block_time must be an integer (unix seconds)");
  }
  return {
    targetSlot: target_slot,
    blockSlot: block_slot,
    blockHash: block_hash,
    blockTime: block_time as number,
  };
}

/** A block as a server gives it. A field that is missing or cannot be right is `null`. */
interface Block {
  slot: number;
  hash: string | null;
  time: number | null;
  /** The slot of the block before it. */
  parent: number | null;
  /** The hash of the block before it. */
  parentHash: string | null;
}

/** What the server has shown so far. */
interface Seen {
  /** The block at `block_slot`. */
  own: Block | null;
  /** Why there is no `own`. */
  reason: string;
  /** A block after `block_slot`, the nearest that was found. */
  after: Block | null;
  /** A block before `block_slot`, the nearest that was found. */
  before: Block | null;
  /** The server's newest finalized slot. */
  newest: number | null;
  /** Where its blocks begin, by its own word: it tells where to search and decides nothing. */
  oldest: number | null;
  /** True when a listed block was not given. */
  missed: boolean;
  /** The methods that had no answer. */
  silent: Set<string>;
}

/** A hash. Only "1" is what a server sends for a block it lacks; some send an empty text. */
const hashOrNull = (v: unknown): string | null =>
  typeof v === "string" && HASH.test(v) && !/^1+$/.test(v) ? v : null;

/** A search for the block nearest to `block_slot` on one side of it. */
interface Search {
  up: boolean;
  /** The next slot to look at. */
  next: number;
  /** How many lists may still be asked for. */
  lists: number;
}

const searchFrom = (next: number, up: boolean): Search => ({ up, next, lists: MAX_LISTS });

/**
 * The calls of one check. A `getBlock` without an answer throws `RpcSilentError`, another method
 * without one is not asked again; the rest is a value.
 */
function reader(o: RpcOptions, silent: Set<string>) {
  /** The longest range the server takes; it gets shorter with every refusal, 0 when it lists none. */
  let longest = MAX_RANGE;

  /** The result, or why there is none. */
  async function ask(
    method: string,
    params: unknown[]
  ): Promise<{ result: unknown } | { reason: string }> {
    if (silent.has(method)) return { reason: `${method}: no answer` };
    try {
      const answer = await rpcCall(method, params, o);
      if (answer.ok) return { result: answer.result };
      return { reason: `${method}: RPC error ${answer.code ?? "without a code"}` };
    } catch (err) {
      if (!(err instanceof RpcUnavailableError)) throw err;
      if (err instanceof RpcSilentError) {
        silent.add(method);
        if (method === "getBlock") throw err;
      }
      return { reason: err.message };
    }
  }

  async function block(slot: number): Promise<Block | { reason: string }> {
    const answer = await ask("getBlock", [
      slot,
      {
        commitment: "finalized",
        encoding: "json",
        transactionDetails: "none",
        rewards: false,
        maxSupportedTransactionVersion: 0,
      },
    ]);
    if ("reason" in answer) return answer;
    const b = answer.result;
    if (b === null || typeof b !== "object") {
      return { reason: "getBlock: no finalized block for block_slot" };
    }
    const { blockhash, blockTime, parentSlot, previousBlockhash } = b as Record<string, unknown>;
    return {
      slot,
      hash: hashOrNull(blockhash),
      // 0 is what a number without a value looks like, and no drawn block is that old.
      time: isSlot(blockTime) && blockTime > 0 && blockTime <= MAX_TIME_S ? blockTime : null,
      parent: isSlot(parentSlot) && parentSlot > 0 && parentSlot < slot ? parentSlot : null,
      parentHash: hashOrNull(previousBlockhash),
    };
  }

  async function slotOf(method: string, params: unknown[]): Promise<number | null> {
    const answer = await ask(method, params);
    return "result" in answer && isSlot(answer.result) ? answer.result : null;
  }

  /** The slots the server lists from `start` to `end`, or null when it gives no such list. */
  async function list(start: number, end: number): Promise<number[] | null> {
    const answer = await ask("getBlocks", [start, end, { commitment: "finalized" }]);
    if (!("result" in answer) || !Array.isArray(answer.result)) return null;
    const slots = answer.result as unknown[];
    return slots.every((s): s is number => isSlot(s) && s >= start && s <= end) ? slots : null;
  }

  /**
   * Goes on with a search, up or down, until a slot is listed, `to` is passed or no list is left. The
   * first range has `size` slots, each one after it ten times as many. A refused range is asked again
   * ten times shorter, and no longer one after it.
   */
  async function search(s: Search, to: number, size: number): Promise<number | null> {
    while (s.lists > 0 && longest > 0 && (s.up ? s.next <= to : s.next >= to)) {
      const length = Math.min(size, longest);
      const far = s.up ? Math.min(to, s.next + length - 1) : Math.max(to, s.next - length + 1);
      const slots = await list(Math.min(s.next, far), Math.max(s.next, far));
      s.lists--;
      if (slots === null) {
        longest = Math.floor(length / 10);
      } else if (slots.length > 0) {
        return slots.reduce((a, b) => (a < b === s.up ? a : b));
      } else {
        s.next = far + (s.up ? 1 : -1);
        size *= 10;
      }
    }
    return null;
  }

  /** Null when the server belongs to the main network, else why it decides nothing. */
  async function wrongNetwork(): Promise<{ detail: string; advice?: string } | null> {
    const answer = await ask("getGenesisHash", []);
    const genesis = "result" in answer ? hashOrNull(answer.result) : null;
    if (genesis?.startsWith(MAIN_NETWORK)) return null;
    if (genesis !== null) {
      return {
        detail: "this server belongs to another Solana network",
        advice: "name a server of Solana's main network (mainnet-beta) with --rpc",
      };
    }
    const unknown = "so the network of the server is not known";
    if (silent.has("getGenesisHash")) return { detail: `getGenesisHash: no answer, ${unknown}` };
    const why = "reason" in answer ? answer.reason : "getGenesisHash: no usable answer";
    return { detail: `${why}, ${unknown}`, advice: "name another server with --rpc" };
  }

  return { block, slotOf, search, wrongNetwork };
}

type Reader = ReturnType<typeof reader>;

/** True while one of the lines `ids` is open and no line is false. */
type Needs = (...ids: ChainCheckId[]) => boolean;

const blockOrNull = (b: Block | { reason: string }): Block | null => ("slot" in b ? b : null);

const oldestOf = async (seen: Seen, rpc: Reader): Promise<number> =>
  (seen.oldest ??= (await rpc.slotOf("getFirstAvailableBlock", [])) ?? 0);

/** True when `after` is the next block: it names `block_slot` or an older one as the one before it. */
const isNext = (c: ChainInputs, after: Block | null): boolean =>
  after !== null && after.parent !== null && after.parent <= c.blockSlot;

/** Finds a block after `block_slot`, or that the server has not got there. */
async function lookAfter(c: ChainInputs, seen: Seen, rpc: Reader): Promise<void> {
  if (isNext(c, seen.after)) return;
  const read = async (slot: number): Promise<boolean> => {
    const block = blockOrNull(await rpc.block(slot));
    seen.after = block ?? seen.after;
    return block !== null;
  };
  const search = searchFrom(c.blockSlot + 1, true);
  const near = await rpc.search(search, c.blockSlot + NEAR, NEAR);
  if (near !== null) {
    if (!(await read(near))) seen.missed = true;
    if (isNext(c, seen.after)) return;
  } else {
    seen.newest = await rpc.slotOf("getSlot", [{ commitment: "finalized" }]);
    if (seen.newest !== null && seen.newest <= c.blockSlot) return;
  }
  // The lists may lack what the server has, so ask for the blocks themselves.
  for (let i = 1; i <= ONE_BY_ONE; i++) {
    if (!(await read(c.blockSlot + i))) continue;
    // A slot it names after `block_slot` has a block too, one that was left out: go back to it.
    for (let misses = 0; misses < 2 && !isNext(c, seen.after);) {
      const parent = seen.after?.parent ?? null;
      if (parent === null) return;
      if (!(await read(parent))) misses++;
    }
    return;
  }
  if (near !== null || seen.newest === null) return;
  // A server that dropped its old blocks: go to the first one it has.
  search.next = Math.max(search.next, await oldestOf(seen, rpc));
  const far = await rpc.search(search, seen.newest, 10 * NEAR);
  // Without a list there is still the newest block, and it has a time.
  if (!(await read(far ?? seen.newest)) && far !== null) seen.missed = true;
}

/** Finds a block before `block_slot`. */
async function lookBefore(c: ChainInputs, seen: Seen, rpc: Reader): Promise<void> {
  let slot: number | null;
  if (seen.newest !== null && seen.newest < c.blockSlot) {
    seen.before = blockOrNull(await rpc.block(seen.newest));
    if (seen.before !== null) return;
    // The very newest block may not be ready. One from a little earlier says as much.
    slot = await rpc.search(searchFrom(seen.newest - NEAR, false), 0, NEAR);
  } else {
    const search = searchFrom(c.blockSlot - 1, false);
    slot = await rpc.search(search, Math.max(c.blockSlot - NEAR, 0), NEAR);
    slot ??= await rpc.search(search, await oldestOf(seen, rpc), 10 * NEAR);
  }
  if (slot === null) return;
  const listed: Block = { slot, hash: null, time: null, parent: null, parentHash: null };
  // A slot of the range settles first_block as it is; of an older one the time is of use.
  const block = slot >= c.targetSlot ? listed : blockOrNull(await rpc.block(slot));
  if (block === null) seen.missed = true;
  seen.before = block ?? listed;
}

/** Reads until a line is false, none is open, or the server has shown all it has. */
async function read(c: ChainInputs, seen: Seen, rpc: Reader, needs: Needs): Promise<void> {
  if (seen.own === null) {
    const own = await rpc.block(c.blockSlot);
    if ("slot" in own) seen.own = own;
    else seen.reason = own.reason;
  }
  if (needs("block_hash", "block_time")) await lookAfter(c, seen, rpc);
  if (needs("block_time", "first_block")) await lookBefore(c, seen, rpc);
}

/** The three lines as far as `seen` decides them. */
function decide(c: ChainInputs, seen: Seen, nowS: number): ChainCheckLine[] {
  const { own, after, before } = seen;
  const pass = (id: ChainCheckId): ChainCheckLine => ({ id, status: "pass" });
  const fail = (id: ChainCheckId, detail: string): ChainCheckLine => ({
    id,
    status: "fail",
    detail,
  });
  const open = (id: ChainCheckId, detail: string): ChainCheckLine => ({
    id,
    status: "unavailable",
    detail: own === null ? seen.reason : detail,
  });
  const noBlock =
    own === null && after !== null && after.parent !== null && after.parent < c.blockSlot
      ? "block_slot has no block: the next block follows an older one"
      : null;

  const hashLine = (): ChainCheckLine => {
    if (own !== null && own.hash !== null) {
      if (own.hash === c.blockHash) return pass("block_hash");
      return fail("block_hash", "the chain's block hash differs");
    }
    if (noBlock !== null) return fail("block_hash", noBlock);
    if (after !== null && after.parent === c.blockSlot && after.parentHash !== null) {
      if (after.parentHash === c.blockHash) return pass("block_hash");
      const detail = "the chain's block hash differs: the next block names another one";
      return fail("block_hash", detail);
    }
    return open("block_hash", "getBlock: the block has no hash");
  };

  const timeLine = (): ChainCheckLine => {
    if (own !== null && own.time !== null) {
      if (own.time === c.blockTime) return pass("block_time");
      return fail("block_time", `the chain's block time differs by ${own.time - c.blockTime} s`);
    }
    if (noBlock !== null) return fail("block_time", noBlock);
    if (after !== null && after.time !== null && after.time < c.blockTime) {
      const where = `a later block, block_slot + ${after.slot - c.blockSlot}`;
      return fail(
        "block_time",
        `${where}, is ${c.blockTime - after.time} s earlier than block_time`
      );
    }
    if (before !== null && before.time !== null) {
      const ahead = c.blockTime - before.time;
      if (ahead < 0) {
        const where = `an earlier block, block_slot - ${c.blockSlot - before.slot}`;
        return fail("block_time", `${where}, is ${-ahead} s later than block_time`);
      }
      // Only a server that has not got to the slot shows a future; one past it may lack old blocks.
      const behind =
        own === null && after === null && seen.newest !== null && seen.newest < c.blockSlot;
      // A server can be behind and a clock can be wrong, but hardly both by the same time.
      const agree = Math.abs(before.time - nowS) <= CLOCK_S;
      const far = Math.min(ahead, c.blockTime - nowS) > FAR_FUTURE_S;
      if (behind && ((agree && ahead > FUTURE_S) || far)) {
        const where = `${ahead} s after the newest block of the server`;
        return fail("block_time", `block_time is in the future, ${where}`);
      }
    }
    return open("block_time", "getBlock: the server has no time for the block");
  };

  const firstLine = (): ChainCheckLine => {
    if (c.blockSlot < c.targetSlot) return fail("first_block", "block_slot is before target_slot");
    // The newest slot has a block, also when the server does not give it.
    const newest = seen.newest !== null && seen.newest < c.blockSlot ? seen.newest : -1;
    const earlier = own?.parent ?? Math.max(before?.slot ?? -1, newest);
    if (earlier >= c.targetSlot) {
      const detail = `an earlier block exists at target_slot + ${earlier - c.targetSlot}`;
      return fail("first_block", detail);
    }
    if (own !== null && own.parent !== null) return pass("first_block");
    if (noBlock !== null) return fail("first_block", noBlock);
    return open("first_block", "getBlock: the block does not name the one before it");
  };

  return [hashLine(), timeLine(), firstLine()];
}

/** What to do when nothing is decided. */
function adviceFor(c: ChainInputs, seen: Seen, limit?: AbortSignal): string {
  if (limit?.aborted) {
    return "the time for this check is over (about 2 minutes): try again later, or name another server with --rpc";
  }
  if (seen.silent.size > 0) return "try again later, or name another server with --rpc";
  if (seen.newest !== null && seen.newest <= c.blockSlot) {
    return "the server has not reached block_slot: try again in an hour, and if nothing has changed name another server with --rpc";
  }
  return "name another server with --rpc, one that keeps old blocks; if several of them say this, do not count the block as checked";
}

/** Runs every chain check on a drawn proof. Throws `ProofInputError` only for an unusable proof. */
export async function checkChain(p: ProofData, options: RpcOptions): Promise<ChainCheckResult> {
  const c = chainInputs(p);
  const nowS = Math.floor((options.now ?? Date.now)() / 1000);
  const seen: Seen = {
    own: null,
    reason: "",
    after: null,
    before: null,
    newest: null,
    oldest: null,
    missed: false,
    silent: new Set(),
  };
  const rpc = reader(options, seen.silent);
  let lines: ChainCheckLine[] = [];
  const needs: Needs = (...ids) => {
    lines = decide(c, seen, nowS);
    return (
      !lines.some((l) => l.status === "fail") &&
      lines.some((l) => l.status === "unavailable" && ids.includes(l.id))
    );
  };
  try {
    await read(c, seen, rpc, needs);
    // A block is there that was not given. Another server behind the same address may have it.
    const missed = seen.missed || (seen.after?.parent ?? 0) > c.blockSlot;
    if (missed && needs("block_hash", "block_time", "first_block")) {
      seen.newest = seen.oldest = null;
      await read(c, seen, rpc, needs);
    }
  } catch (err) {
    if (!(err instanceof RpcSilentError)) throw err;
    seen.reason ||= err.message;
  }
  const undecided = needs("block_hash", "block_time", "first_block");
  // Only the main network says something. A proof that contradicts itself is false on any network.
  if (c.blockSlot >= c.targetSlot && lines.some((l) => l.status !== "unavailable")) {
    const wrong = await rpc.wrongNetwork();
    if (wrong !== null) {
      const { detail, advice = adviceFor(c, seen, options.limit) } = wrong;
      return { lines: lines.map(({ id }) => ({ id, status: "unavailable", detail })), advice };
    }
  }
  if (undecided) return { lines, advice: adviceFor(c, seen, options.limit) };
  if (lines[2].status !== "pass") return { lines };
  return { lines, skippedTargetSlots: c.blockSlot - c.targetSlot };
}

/** `processed` slot minus `finalized` slot, read now (an informational measurement). */
export async function commitmentGap(
  options: RpcOptions
): Promise<{ processed: number; finalized: number; gap: number }> {
  const read = async (commitment: string): Promise<number> => {
    const a = await rpcCall("getSlot", [{ commitment }], options);
    if (!a.ok || !isSlot(a.result)) {
      throw new RpcUnavailableError(`getSlot(${commitment}): no slot in the answer`);
    }
    return a.result;
  };
  const processed = await read("processed");
  const finalized = await read("finalized");
  return { processed, finalized, gap: processed - finalized };
}
