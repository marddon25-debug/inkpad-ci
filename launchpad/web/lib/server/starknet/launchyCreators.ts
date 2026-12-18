import "server-only";
import { hash } from "starknet";
import { snAddress } from "../../starknet/encode";
import { LAUNCHY_FACTORY } from "../../starknet/launchyFactory";
import { kvRead, kvSave } from "../kv";
import { snBackground, snRpc } from "./rpc";

/**
 * Who created which Launchy-factory token, for the creator page: every MemecoinCreated event of the factory
 * (data: owner, name, symbol, initial_supply u256, memecoin_address). The owner is in the data, not a key, so a
 * wallet's tokens can't be asked for directly: the whole list is read once (measured 2026-12-06: 447 launches since
 * block 16,052,267, ~50 s through sparse event pages), kept in the store, and after that only blocks since the last
 * read are scanned (every 2 min at most). Always in the background RPC lane; never awaited by a request.
 * The owner here only picks which tokens to show: whether the wallet may claim is still the factory's own creator()
 * read (lib/server/starknet/creatorFees.ts), never this list.
 */
export const LAUNCHY_FROM_BLOCK = 16_052_267;
const CREATED = "0x" + BigInt(hash.getSelectorFromName("MemecoinCreated")).toString(16);
const KEY = "starknet:launchy:created:v1";
const EVERY_MS = 120_000;

export interface LaunchyCreated { token: string; owner: string; name: string; symbol: string; block: number }
/** `block`: the last block fully read. `synced` false: the first pass has not reached the head yet (a store copy
 *  written before 2026-12-07 has no field: those were only written by complete passes). */
type State = { block: number; rows: LaunchyCreated[]; synced?: boolean };
type G = { s: State | null; loaded: boolean; job: Promise<void> | null; at: number };
const g = globalThis as unknown as { __snLaunchyCreated?: G };
const S: G = (g.__snLaunchyCreated ??= { s: null, loaded: false, job: null, at: 0 });

/** A Cairo short string felt as text (printable ASCII only; anything else is dropped). */
export function shortText(felt: string): string {
  try {
    let n = BigInt(felt), out = "";
    while (n > 0n) { out = String.fromCharCode(Number(n & 0xffn)) + out; n >>= 8n; }
    return out.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 32);
  } catch {
    return "";
  }
}

/** One MemecoinCreated event's row (null for a malformed one). */
export function parseCreated(e: { data: string[]; block_number?: number }): LaunchyCreated | null {
  const d = e.data ?? [];
  if (d.length < 6) return null;
  const owner = snAddress(d[0]), token = snAddress(d[5]);
  if (!owner || !token) return null;
  return { token, owner, name: shortText(d[1]), symbol: shortText(d[2]), block: Number(e.block_number ?? 0) };
}

async function scan(): Promise<void> {
  if (!S.loaded) {
    const got = await kvRead<State | null>(KEY, null);
    if (got.read) (S.s = got.v), (S.loaded = true);
  }
  const from = S.s ? S.s.block + 1 : LAUNCHY_FROM_BLOCK;
  const head = Number(await snRpc<number>("starknet_blockNumber", []));
  if (!(head >= from)) return;
  const wasSynced = !!S.s && S.s.synced !== false;
  // 2026-12-07 audit L4: progress used to be kept only after a whole pass (~50 s of pages the first time), so one
  // refused page under throttling restarted it from LAUNCHY_FROM_BLOCK. Now every page saves what it read through its
  // last whole block, and the next pass resumes there.
  let found: LaunchyCreated[] = [];
  let through = from - 1;
  let cont: string | undefined;
  const commit = async (block: number, synced: boolean) => {
    const seen = new Set((S.s?.rows ?? []).map((x) => x.token));
    const rows = [...(S.s?.rows ?? []), ...found.filter((x) => !seen.has(x.token))];
    S.s = { block, rows, synced };
    found = [];
    await kvSave(KEY, S.s).catch(() => {});
  };
  do {
    const r = await snRpc<{ events: { data: string[]; block_number?: number }[]; continuation_token?: string }>("starknet_getEvents", {
      filter: { address: LAUNCHY_FACTORY, keys: [[CREATED]], from_block: { block_number: from }, to_block: { block_number: head }, chunk_size: 1000, ...(cont ? { continuation_token: cont } : {}) },
    });
    const evs = r.events ?? [];
    for (const e of evs) { const x = parseCreated(e); if (x) found.push(x); }
    cont = r.continuation_token;
    if (cont && evs.length) {
      // the page's last block may go on in the next page: saved through the block before it (its rows stay pending)
      const lastBlock = Number(evs[evs.length - 1].block_number ?? 0);
      const safe = lastBlock - 1;
      if (lastBlock > 0 && safe > through) {
        const keep = found.filter((x) => x.block > safe);
        found = found.filter((x) => x.block <= safe);
        await commit(safe, wasSynced);
        found = keep;
        through = safe;
      }
    }
  } while (cont);
  await commit(head, true);
}

/** Starts a pass when one is due (never awaited by readers). */
export function refreshLaunchyCreators(now = Date.now()): Promise<void> {
  if (!S.job && now - S.at >= EVERY_MS) {
    S.at = now;
    S.job = snBackground(scan).catch(() => {}).finally(() => { S.job = null; });
  }
  return S.job ?? Promise.resolve();
}

/** The Launchy tokens `account` created, newest first; `complete` = the list has been read to the chain's head once
 *  (until then the rows read so far are returned). */
export function launchyTokensOf(accountIn: string): { tokens: LaunchyCreated[]; complete: boolean } {
  void refreshLaunchyCreators();
  const account = snAddress(accountIn);
  const rows = S.s?.rows ?? [];
  const mine = account ? rows.filter((x) => BigInt(x.owner) === BigInt(account)) : [];
  return { tokens: [...mine].sort((a, b) => b.block - a.block), complete: !!S.s && S.s.synced !== false };
}
