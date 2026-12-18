// StarkTools reads in as few round trips as the chain allows: many view calls in ONE starknet_call to the mainnet
// Cairo 1 multicall (aggregate(calls) -> [block, n, (len, ...ret)*], the contract the server's balance reads use).
// Reads are grouped per token, so a token that reverts fails only its own aggregates; those reads come back null and
// show as "-" (never as 0). Pure: selectors are constants pinned against starknet.js in scripts/starktools.test.mjs.

/** Cairo 1 multicall on Starknet mainnet (same as lib/server/starknet/fastBalances.ts and lib/starknet/bundleReads.ts). */
export const SN_MULTICALL = "0x01a33330996310a1e3fa1df5b16c1e07f0491fdd20c441126e02613b948f0225";
/** sn_keccak("balance_of") */
export const SEL_BALANCE_OF = "0x35a73cd311a05d46deda634c5ee045db92f811b4e74bca4437fcb5302b7af33";
/** sn_keccak("allowance") */
export const SEL_ALLOWANCE = "0x1e888a1026b19c8c0b57c72d63ed1737106aa10034105b980ba117bd0c29fe1";
/** Inner calls per aggregate (calldata stays a few hundred felts). */
export const AGG_MAX = 50;

export interface ViewCall { to: string; selector: string; calldata: readonly string[] }

const felt = (v: string | bigint | number) => "0x" + BigInt(v).toString(16);

export function aggregateCalldata(calls: readonly ViewCall[]): string[] {
  if (calls.length > AGG_MAX) throw new Error(`at most ${AGG_MAX} reads per multicall`);
  return [felt(calls.length), ...calls.flatMap((c) => [felt(c.to), felt(c.selector), felt(c.calldata.length), ...c.calldata.map((x) => felt(x))])];
}

/** Each call's return felts; throws when the answer's shape doesn't match. */
export function decodeAggregate(r: readonly string[], n: number): string[][] {
  if (!Array.isArray(r) || r.length < 2 || Number(BigInt(r[1])) !== n) throw new Error("multicall answer doesn't match the reads");
  const out: string[][] = [];
  let i = 2;
  for (let k = 0; k < n; k++) {
    if (i >= r.length) throw new Error("multicall answer is short");
    const len = Number(BigInt(r[i]));
    const ret = r.slice(i + 1, i + 1 + len).map(String);
    if (ret.length !== len) throw new Error("multicall answer is short");
    i += 1 + len;
    out.push(ret);
  }
  return out;
}

/** A u256 return (low, high), an old token's single felt, or null when nothing came back. */
export function u256Of(ret: readonly string[] | null | undefined): bigint | null {
  if (!ret || !ret.length) return null;
  return ret.length >= 2 ? BigInt(ret[0]) + (BigInt(ret[1]) << 128n) : BigInt(ret[0]);
}

/** Groups reads into aggregates of at most `per`, never mixing tokens (`to`) in one aggregate. Keeps each read's index. */
export function groupByContract(calls: readonly ViewCall[], per = AGG_MAX): { idx: number[]; calls: ViewCall[] }[] {
  const by = new Map<string, number[]>();
  calls.forEach((c, i) => { const k = BigInt(c.to).toString(16); const a = by.get(k) ?? []; a.push(i); by.set(k, a); });
  const out: { idx: number[]; calls: ViewCall[] }[] = [];
  for (const idx of by.values()) for (let i = 0; i < idx.length; i += per) { const part = idx.slice(i, i + per); out.push({ idx: part, calls: part.map((j) => calls[j]) }); }
  return out;
}

/** Runs every group through `call` (one starknet_call each), `conc` at a time; a failed group leaves its reads null. */
export async function runGrouped(calls: readonly ViewCall[], call: (calldata: string[]) => Promise<string[]>, conc = 4): Promise<(string[] | null)[]> {
  const out: (string[] | null)[] = calls.map(() => null);
  const groups = groupByContract(calls);
  let next = 0;
  const worker = async () => {
    while (next < groups.length) {
      const g = groups[next++];
      try {
        const rows = decodeAggregate(await call(aggregateCalldata(g.calls)), g.calls.length);
        g.idx.forEach((j, k) => { out[j] = rows[k]; });
      } catch { /* unknown: stays null */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, groups.length) }, worker));
  return out;
}

/** Door calls a read of `owners` x `tokens` balances costs (for the plan's numbers). */
export const balanceRoundTrips = (owners: number, tokens: number) => tokens * Math.ceil(owners / AGG_MAX);
