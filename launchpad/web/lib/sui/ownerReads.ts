/** SUI OWNER DASHBOARD reads (browser, GraphQL only; nothing signs): the package's function list,
 *  the launchpad config incl. the dynamic-field values (fee split, platform share, supply cut), the
 *  AdminCap the connected wallet owns, every market's running fee totals, and the treasury balance. */
import { bcs } from "@mysten/sui/bcs";
import { Transaction } from "@mysten/sui/transactions";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import {
  SUI_GENESIS, suiClient, suiGraphql, suiLaunchpadState, tradePackage,
  type SuiLaunchpadConfig, type SuiLaunchpadState,
} from "@/lib/move/suiLaunchpad";
import { marketFeeRow, type OwnedRef, type SuiMarketFeeRow } from "./ownerAdmin";

const ZERO = "0x0000000000000000000000000000000000000000000000000000000000000000";

/** Public functions of `<callPackage>::launchpad` (an upgraded package lists every version's). */
export async function packageFunctions(cfg: SuiLaunchpadConfig): Promise<Set<string>> {
  const out = new Set<string>();
  let after: string | null = null;
  for (let i = 0; i < 10; i++) {
    type R = { package: { module: { functions: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: { name: string; visibility: string }[] } } | null } | null };
    const d: R = await suiGraphql<R>(cfg, "query($p:SuiAddress!,$a:String){package(address:$p){module(name:\"launchpad\"){functions(first:50,after:$a){pageInfo{hasNextPage endCursor} nodes{name visibility}}}}}",
      { p: normalizeSuiAddress(tradePackage(cfg)), a: after });
    const f = d.package?.module?.functions;
    if (!f) throw new Error("The launchpad package was not found on this network.");
    for (const n of f.nodes) if (n.visibility === "PUBLIC") out.add(n.name);
    if (!f.pageInfo.hasNextPage || !f.pageInfo.endCursor) break;
    after = f.pageInfo.endCursor;
  }
  return out;
}

export interface SuiOwnerOverview {
  state: SuiLaunchpadState;
  /** null when the package has no fee split (release 3: fee_bps + creator_share_bps only). */
  platformFeeBps: bigint | null;
  creatorFeeBps: bigint | null;
  platformShareBps: bigint | null;
  supplyCutBps: bigint | null;
  treasuryBalance: bigint | null;
}

async function u64Calls(cfg: SuiLaunchpadConfig, calls: { fn: string; n: number }[]): Promise<bigint[][]> {
  const tx = new Transaction();
  tx.setSender(ZERO);
  const lp = tx.object(normalizeSuiAddress(cfg.launchpadObject));
  for (const c of calls) tx.moveCall({ target: `${normalizeSuiAddress(tradePackage(cfg))}::launchpad::${c.fn}`, arguments: [lp] });
  const r = await suiClient(cfg).core.simulateTransaction({ transaction: tx, include: { commandResults: true, effects: true }, checksEnabled: false });
  if (r.$kind !== "Transaction") throw new Error("Config read failed.");
  return (r.commandResults ?? []).map((c) => c.returnValues.map((v) => BigInt(bcs.u64().parse(v.bcs!))));
}

export async function suiOwnerOverview(cfg: SuiLaunchpadConfig, fns: ReadonlySet<string>): Promise<SuiOwnerOverview> {
  const state = await suiLaunchpadState(cfg);
  const calls = [
    ...(fns.has("fee_split") ? [{ fn: "fee_split", n: 2 }] : []),
    ...(fns.has("platform_share_bps") ? [{ fn: "platform_share_bps", n: 1 }] : []),
    ...(fns.has("supply_cut_bps") ? [{ fn: "supply_cut_bps", n: 1 }] : []),
  ];
  const [vals, bal] = await Promise.all([
    calls.length ? u64Calls(cfg, calls).catch(() => null) : Promise.resolve([] as bigint[][]),
    suiAddressSui(cfg, state.treasury).catch(() => null),
  ]);
  const at = (fn: string) => {
    const i = calls.findIndex((c) => c.fn === fn);
    return i >= 0 && vals ? vals[i] : null;
  };
  const split = at("fee_split");
  return {
    state,
    platformFeeBps: split?.[0] ?? null,
    creatorFeeBps: split?.[1] ?? null,
    platformShareBps: at("platform_share_bps")?.[0] ?? null,
    supplyCutBps: at("supply_cut_bps")?.[0] ?? null,
    treasuryBalance: bal,
  };
}

/** Total SUI an address holds (coins + address balance), in MIST. */
export async function suiAddressSui(cfg: Pick<SuiLaunchpadConfig, "graphqlUrl">, owner: string): Promise<bigint> {
  const d = await suiGraphql<{ address: { balance: { totalBalance: string } | null } | null }>(cfg,
    "query($a:SuiAddress!){address(address:$a){balance(coinType:\"0x2::sui::SUI\"){totalBalance}}}", { a: normalizeSuiAddress(owner) });
  return BigInt(d.address?.balance?.totalBalance ?? "0");
}

/** The AdminCap of THIS launchpad that `owner` holds, as an owned ref, or null. */
export async function ownedAdminCap(cfg: SuiLaunchpadConfig, owner: string): Promise<OwnedRef | null> {
  type R = { address: { objects: { nodes: { address: string; version: number | string; digest: string; contents: { json: { launchpad?: string } } | null }[] } } | null };
  const d = await suiGraphql<R>(cfg, "query($a:SuiAddress!,$t:String!){address(address:$a){objects(first:50,filter:{type:$t}){nodes{address version digest contents{json}}}}}",
    { a: normalizeSuiAddress(owner), t: `${normalizeSuiAddress(cfg.packageId)}::launchpad::AdminCap` });
  const hit = (d.address?.objects.nodes ?? []).find((n) => n.contents?.json?.launchpad && normalizeSuiAddress(n.contents.json.launchpad) === normalizeSuiAddress(cfg.launchpadObject));
  return hit ? { objectId: normalizeSuiAddress(hit.address), version: String(hit.version), digest: hit.digest } : null;
}

/** Every market of this launchpad with its running fee totals (live-object index; markets are never deleted). */
export async function suiMarketFeeRows(cfg: SuiLaunchpadConfig, max = 2000): Promise<{ rows: SuiMarketFeeRow[]; capped: boolean }> {
  type Node = { address: string; owner: { __typename?: string; initialSharedVersion?: string | number } | null; asMoveObject: { contents: { type: { repr: string }; json: Record<string, unknown> } | null } | null };
  type R = { objects: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Node[] } };
  const rows: SuiMarketFeeRow[] = [];
  let after: string | null = null;
  let capped = false;
  for (;;) {
    const d: R = await suiGraphql<R>(cfg, "query($t:String!,$a:String){objects(first:50,after:$a,filter:{type:$t}){pageInfo{hasNextPage endCursor} nodes{address owner{__typename ...on Shared{initialSharedVersion}} asMoveObject{contents{type{repr} json}}}}}",
      { t: `${normalizeSuiAddress(cfg.packageId)}::launchpad::Market`, a: after });
    for (const n of d.objects.nodes) {
      const c = n.asMoveObject?.contents;
      if (!c) continue;
      const r = marketFeeRow(cfg.packageId, cfg.launchpadObject, { address: n.address, owner: n.owner, repr: c.type.repr, json: c.json });
      if (r) rows.push(r);
    }
    if (!d.objects.pageInfo.hasNextPage || !d.objects.pageInfo.endCursor) break;
    if (rows.length >= max) { capped = true; break; }
    after = d.objects.pageInfo.endCursor;
  }
  rows.sort((a, b) => (b.index > a.index ? 1 : b.index < a.index ? -1 : 0));
  return { rows, capped };
}

/** Throws unless the endpoint is the expected Sui network (genesis checkpoint digest). */
export async function assertSuiNetwork(cfg: Pick<SuiLaunchpadConfig, "graphqlUrl" | "network">): Promise<void> {
  const d = await suiGraphql<{ chainIdentifier: string }>(cfg, "query{chainIdentifier}", {});
  const want = SUI_GENESIS[cfg.network];
  if (!want || d.chainIdentifier !== want) throw new Error(`The GraphQL endpoint is not Sui ${cfg.network}.`);
}
