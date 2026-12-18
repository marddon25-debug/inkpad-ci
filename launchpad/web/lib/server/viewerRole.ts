import "server-only";
import { getBase58Decoder } from "@solana/kit";
import { CHAINS, SOLANA_LIVE, isDeployed } from "../chains";
import { decodeMint, fromBase64 } from "../sol/padSol";
import { listTokens } from "./read";
import { listLaunches } from "./starknet/launches";
import { approvedKol } from "./kol";

/**
 * Who the viewer is, for SHOWING deployer-only surfaces (the KOL desk, campaigns, KOL supply
 * controls). It grants nothing: every action behind those surfaces is still authorised by a
 * signature the server verifies.
 *
 *  - creator: the wallet launched a token on a deployed EVM chain (the chains' token lists), or,
 *    given a Starknet / Solana address, on STARKPad / a live UniPad Solana network.
 *  - kol: the wallet is an approved KOL on the desk.
 *
 * Reads only the cached token lists; a chain that does not answer within the budget is skipped,
 * so a cold start can answer "not a creator" once and the next look (cached 5 min) corrects it.
 */

const TTL = 5 * 60_000;
const memo = new Map<string, { at: number; v: boolean }>();
const within = <T,>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);

export interface CreatedToken { chain: string; token: string; symbol: string; creator: string }

/** Tokens this EVM wallet launched on deployed EVM chains (cached token lists; a slow chain is skipped). */
async function evmCreated(address: string): Promise<CreatedToken[]> {
  const a = address.toLowerCase();
  const chains = CHAINS.filter((c) => c.kind !== "move" && isDeployed(c));
  const per = await Promise.all(
    chains.map((c) =>
      within(
        listTokens(c.key).then((ts) =>
          ts.filter((t) => String(t.creator ?? "").toLowerCase() === a).map((t) => ({ chain: c.key, token: t.address, symbol: t.symbol, creator: t.creator })),
        ),
        4000,
        [] as CreatedToken[],
      ),
    ),
  );
  return per.flat();
}

/** STARKPad launches by this Starknet account. */
async function starknetCreated(address: string): Promise<CreatedToken[]> {
  const want = BigInt(address);
  const ls = await within(listLaunches(1000), 4000, []);
  return ls
    .filter((l) => {
      try {
        return BigInt(l.creator) === want;
      } catch {
        return false;
      }
    })
    .map((l) => ({ chain: "starknet", token: l.token, symbol: l.symbol, creator: l.creator }));
}

const SOL_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function solRpc<T>(url: string, method: string, params: unknown[]): Promise<T | null> {
  const r = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(4000),
  }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  return j && !j.error ? (j.result as T) : null;
}

/** UniPad Solana markets this wallet created, per live Solana network: Market accounts (tag byte 2
 *  at offset 0, creator at offset 36 - lib/sol/padSol.ts decodeMarket) filtered on chain. */
async function solanaCreated(address: string): Promise<CreatedToken[]> {
  const b58 = getBase58Decoder();
  const per = await Promise.all(
    SOLANA_LIVE.map(async (cfg) => {
      const accs = await solRpc<{ account: { data: [string, string] } }[]>(cfg.rpcUrl, "getProgramAccounts", [
        cfg.programId,
        { encoding: "base64", dataSlice: { offset: 4, length: 32 }, filters: [{ memcmp: { offset: 0, bytes: "3" } }, { memcmp: { offset: 36, bytes: address } }] },
      ]);
      const mints = (accs ?? []).slice(0, 50).map((a) => b58.decode(fromBase64(a.account.data[0])));
      if (!mints.length) return [];
      const info = await solRpc<{ value: ({ data: [string, string] } | null)[] }>(cfg.rpcUrl, "getMultipleAccounts", [mints, { encoding: "base64" }]);
      return mints.map((mint, i) => {
        let symbol = "TOKEN";
        try {
          const d = info?.value?.[i];
          if (d) symbol = decodeMint(fromBase64(d.data[0])).metadata?.symbol || symbol;
        } catch { /* keep the placeholder */ }
        return { chain: cfg.key, token: mint, symbol, creator: address };
      });
    }).map((p) => within(p, 6000, [] as CreatedToken[])),
  );
  return per.flat();
}

/** Every token the given wallets launched (for the /kol "My tokens" list). */
export async function createdTokens(evm: string, starknet: string, solana = ""): Promise<CreatedToken[]> {
  const [e, s, so] = await Promise.all([
    /^0x[0-9a-fA-F]{40}$/.test(evm) ? evmCreated(evm) : [],
    /^0x[0-9a-fA-F]{1,64}$/.test(starknet) ? starknetCreated(starknet) : [],
    SOL_ADDR.test(solana) ? solanaCreated(solana) : [],
  ]);
  return [...e, ...s, ...so].slice(0, 100);
}

const evmCreator = async (a: string) => (await evmCreated(a)).length > 0;
const starknetCreator = async (a: string) => (await starknetCreated(a)).length > 0;
const solanaCreator = async (a: string) => (await solanaCreated(a)).length > 0;

async function cached(key: string, f: () => Promise<boolean>): Promise<boolean> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.v;
  const v = await f();
  if (memo.size > 5000) memo.clear();
  memo.set(key, { at: Date.now(), v });
  return v;
}

export async function viewerRole(evm: string, starknet: string, solana = ""): Promise<{ creator: boolean; kol: boolean }> {
  const okEvm = /^0x[0-9a-fA-F]{40}$/.test(evm);
  const okSn = /^0x[0-9a-fA-F]{1,64}$/.test(starknet);
  const okSol = SOL_ADDR.test(solana);
  const [ce, cs, cso, kol] = await Promise.all([
    okEvm ? cached(`evm:${evm.toLowerCase()}`, () => evmCreator(evm)) : false,
    okSn ? cached(`sn:${BigInt(starknet).toString(16)}`, () => starknetCreator(starknet)) : false,
    okSol ? cached(`sol:${solana}`, () => solanaCreator(solana)) : false,
    okEvm ? within(approvedKol(evm).then((a) => !!a), 3000, false) : false,
  ]);
  return { creator: ce || cs || cso, kol };
}
