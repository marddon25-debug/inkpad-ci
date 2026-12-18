import "server-only";
// "Mirror my holdings" (/mirror): an Arc wallet's tokens, each with its Starknet mirror if it has one. Arc's explorers
// sit behind a bot check, so there is no keyless "all tokens of this wallet" list: the candidates are every token this
// server knows on Arc (UniPad's index), every mirrored token, and any address the page adds; balances are read from the
// chain (zero balances dropped). Read-only.
import { erc20Abi, getAddress, type Address } from "viem";
import { clientsFor } from "./client";
import { allTokenInfoWithStatus } from "./tokenInfo";
import { mirrorStatus, publicMirrors } from "./starknet/mirrors";

const ARC_KEY = "arc-mainnet";
const ARC_ID = 5042;
const BATCH = 40;

export interface Holding { token: Address; name: string; symbol: string; decimals: number; balance: string; mirror: { copy: string; arcRouter: string; supply: string; locked: string } | null }

export interface HoldingsResult {
  holdings: Holding[];
  /** some balances couldn't be read (or Arc's index missed): the list may be missing tokens */
  partial: boolean;
  /** the mirror list couldn't be fully checked: a token shown without a mirror may still have one */
  mirrorUnknown: boolean;
}

export async function arcHoldings(owner: Address, extra: string[] = []): Promise<HoldingsResult> {
  const pc = clientsFor(ARC_KEY).publicClient;
  const [idx, ms] = await Promise.all([allTokenInfoWithStatus().catch(() => ({ tokens: [], missed: ["arc-mainnet"] })), mirrorStatus()]);
  const known = idx.tokens;
  const mirrors = ms.list;
  let partial = idx.missed.includes(ARC_KEY);
  const meta = new Map<string, { name: string; symbol: string; decimals: number }>();
  for (const t of known) if (t.chainId === ARC_ID) meta.set(t.address.toLowerCase(), { name: t.name, symbol: t.symbol, decimals: t.decimals });
  for (const m of publicMirrors(mirrors)) meta.set(m.arcToken.toLowerCase(), { name: m.name, symbol: m.symbol, decimals: m.decimals });
  const extras = extra.filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a)).map((a) => a.toLowerCase()).slice(0, 10);
  const cands = [...new Set([...meta.keys(), ...extras])];
  const out: Holding[] = [];
  for (let i = 0; i < cands.length; i += BATCH) {
    const chunk = cands.slice(i, i + BATCH);
    const bals = await Promise.all(chunk.map((t) => pc.readContract({ address: t as Address, abi: erc20Abi, functionName: "balanceOf", args: [owner] }).catch(() => null)));
    for (let k = 0; k < chunk.length; k++) {
      const b = bals[k];
      if (b === null) { partial = true; continue; } // unread is not zero
      if (b === 0n) continue;
      const t = chunk[k];
      let m = meta.get(t);
      if (!m) {
        // a pasted token: read it from the chain
        const [name, symbol, decimals] = await Promise.all((["name", "symbol", "decimals"] as const).map((f) => pc.readContract({ address: t as Address, abi: erc20Abi, functionName: f }).catch(() => null)));
        if (symbol == null || decimals == null) continue;
        m = { name: String(name ?? symbol), symbol: String(symbol), decimals: Number(decimals) };
      }
      const mi = mirrors.find((x) => x.arcToken.toLowerCase() === t);
      out.push({ token: getAddress(t), ...m, balance: b.toString(), mirror: mi ? { copy: mi.copy, arcRouter: mi.arcRouter, supply: mi.supply, locked: mi.locked } : null });
    }
  }
  return { holdings: out.sort((a, b) => Number(!!b.mirror) - Number(!!a.mirror) || a.symbol.localeCompare(b.symbol)), partial, mirrorUnknown: !ms.complete };
}
