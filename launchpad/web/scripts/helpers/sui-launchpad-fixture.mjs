// Replays the Sui testnet responses recorded by scripts/sui-launchpad-record.mjs.
//
// A request is answered only when its exact body was recorded: if lib/move/suiLaunchpad.ts starts
// sending a different query, the tests fail with "unrecorded request" instead of passing against
// an answer the chain never gave. Nothing here touches the network.
import { register } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("../ts-esm-hook.mjs", import.meta.url));

const here = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.join(here, "..", "fixtures", "sui-launchpad");
export const readFixture = (name) => JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8"));

// Release 2 of the launchpad (contracts/sui/pad_launch/frontend.json) and its e2e market.
export const CFG = Object.freeze({
  network: "testnet", graphqlUrl: "https://graphql.testnet.sui.io/graphql", rpcUrl: "https://sui-testnet-rpc.publicnode.com",
  packageId: "0xd24b2e5ee89cfa473f56abd769d5c16e2ae65211f7d908ef2da08f547bde1687",
  launchpadObject: "0xb51e9104a3e113a9c07fc3f34209a9b93ef759e263d1d2a59c5db5a214b99714", decimals: 6, nativeDecimals: 9,
});
export const MARKET = "0x2bdade7c1d829755d6917668e136f4097a81ca8a8b1123c96a660e12f9634546";
export const COIN = "0x2d87cf6dfb114d4a00e6855da6f997df0e626af11b908b6faef176a54da03f35::arct2::ARCT2";
export const SENDER = "0xc645c49715d1d45b5c1054c5a9c8c15f03396b40775cad30854a7eeee4786a64";
export const CONSUMED_PENDING = "0x002e07caac4f6538f785bf50867714792dc1ab8a5cc950eefe28a4f9af3c3da6";
export const MARKET_ISV = "1030585041";
export const LAUNCHPAD_ISV = "1030585037";
export const ARCT2 = Object.freeze({
  symbol: "ARCT2", name: "Pad E2E Token v2", description: "Pad Sui testnet end-to-end token (launchpad v2 verification run)",
  iconUrl: "https://pad.invalid/arct2.png", currency: "0x02f4673e1f5e97c571f61f2e10642a26258ef7888b6b97298f1061724738c013",
});

/** The release-2 Market layout (for decoding the recorded historical versions in tests). */
export async function marketBcs() {
  const { bcs } = await import("@mysten/sui/bcs");
  const B = (n) => bcs.struct(n, { value: bcs.u64() });
  return bcs.struct("Market", {
    id: bcs.Address, version: bcs.u64(), launchpad: bcs.Address, index: bcs.u64(), creator: bcs.Address, treasury: bcs.Address,
    fee_bps: bcs.u64(), creator_share_bps: bcs.u64(), graduation_fee: bcs.u64(), virtual_native: bcs.u64(), virtual_token: bcs.u64(),
    curve_supply: bcs.u64(), pool_supply: bcs.u64(), total_supply: bcs.u64(), v_n: bcs.u64(), v_t: bcs.u64(), real_n: B("B1"), real_t: B("B2"),
    pool_reserve: B("B3"), burn_pending: B("B4"), circulating: bcs.u64(), burned: bcs.u64(), k_last: bcs.u128(), creator_fees: bcs.u64(),
    treasury_fees: bcs.u64(), graduated: bcs.bool(),
  });
}

/** A fetch that answers from the recording. `mutate(bodyObject, response)` may rewrite an answer
 *  (for negative tests); `log` collects every request body the code sent. */
export function replayFetch(recording = readFixture("graphql-recording.json"), { mutate, log } = {}) {
  const byBody = new Map(recording.requests.map((r) => [r.body, r]));
  return async (url, init) => {
    if (url !== recording.graphqlUrl) throw new Error(`unexpected URL ${url}`);
    const body = String(init?.body ?? "");
    log?.push(body);
    const hit = byBody.get(body);
    if (!hit) throw new Error(`unrecorded request: ${body.slice(0, 200)}`);
    let response = structuredClone(hit.response);
    if (mutate) response = mutate(JSON.parse(body), response) ?? response;
    return new Response(JSON.stringify(response), { status: hit.status, headers: { "content-type": "application/json" } });
  };
}

/** `fetchImpl` with the SDK's getBalance query answered locally: `addressBalances[coinType]` (MIST
 *  or token units held outside coin objects; default 0). The recordings predate address balances. */
export function withAddressBalances(fetchImpl, addressBalances = {}) {
  return async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (!String(body.query ?? "").includes("query getBalance")) return fetchImpl(url, init);
    const coinType = body.variables?.coinType ?? "0x2::sui::SUI";
    const { normalizeStructTag } = await import("@mysten/sui/utils");
    const hit = Object.entries(addressBalances).find(([t]) => normalizeStructTag(t) === normalizeStructTag(coinType));
    const ab = String(hit?.[1] ?? 0);
    return new Response(JSON.stringify({ data: { address: { balance: { coinType: { repr: coinType }, totalBalance: ab, addressBalance: ab } } } }), { headers: { "content-type": "application/json" } });
  };
}

/** A fetch whose answer is fixed (synthetic responses for failure paths). */
export const fixedFetch = (response, status = 200) => async () => new Response(JSON.stringify(response), { status, headers: { "content-type": "application/json" } });

export const lib = await import("../../lib/move/suiLaunchpad.ts");
