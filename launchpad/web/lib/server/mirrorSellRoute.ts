// The instant sell route (owner's call 2026-10-30: "selling instant too"). The seller signs ONE Arc transaction:
// hub.redeem(token, amount, dest = MirrorSellRouter on Robinhood Chain) burns their Uni token (its CCIP RELEASE goes
// to the router ~40 min later). Then this:
//   1. reads the burn off Arc (final at once): the hub's Redeemed naming the sell router;
//   2. quotes the real stock's sale on KyberSwap (router as recipient) and checks it against the on-chain price;
//   3. quotes Relay: the router deposits exactly the minimum USDG on Robinhood, the solver pays the seller USDC on Arc;
//   4. signs the vault's fast release + the sale terms, and submits MirrorSellRouter.sellFast from UniPad's relayer.
// The seller has USDC on Arc within seconds. Past the vault's fast cap the RELEASE lands at the router and the
// sweeper sells it with the same call shape (sellLanded) at the price of that moment.
import { createPublicClient, createWalletClient, encodeAbiParameters, fallback, getAddress, http, keccak256, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { MIRROR_EVM_SOURCES, mirrorDeploymentFor } from "@/lib/mirrors";
import { FastError, fastKey, relayerAccount, relaySend } from "@/lib/server/mirrorFast";
import { RH_RPC_HOSTS, mirrorOracleUsd } from "@/lib/server/mirrors";
import { cosignSell, once, quorumSig } from "@/lib/server/mirrorCosigner";

const ARC = 5042;
const RH = MIRROR_EVM_SOURCES.robinhood;
const KYBER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
// excludeRFQSources: market makers' signed quotes (pmm-19, bebop) fail when our routers execute them (measured
// 2026-10-31: every CRCL sale via pmm-19 reverted SwapFailed); AMM routes price within 0.1% on every listed stock
const KYBER_API = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
/** Relay's depository on Robinhood Chain (the sell router is deployed knowing it). */
export const RELAY_DEPOSITORY_RH = getAddress("0x4cD00E387622C35bDDB9b4c962C136462338BC31");
const ARC_HOSTS = ["https://arc.drpc.org", "https://rpc.mainnet.arc.io"];
const MAX_UNDER_BPS = 150; // the sale must fetch within this of the on-chain price, or nothing is sold
/** Owner 2026-10-31: 4% on sells = this 3.8% + the 0.2% slippage room, both left in the sell router as UniPad's surplus
 *  (the cosigner signs the payout that far under Kyber's quote: cosigner/server.mjs SELL_FEE_BPS). */
export const SELL_FEE_BPS = 0; // owner 2026-11-01: no platform fee on Uni stocks (was 3.8%)
const SWAP_SLIPPAGE_BPS = 20; // the sale's floor under Kyber's quote (it was 0.5%: kept by the router as surplus)

const hubAbi = parseAbi(["event Redeemed(address indexed token, address indexed from, bytes32 dest, uint256 amount, uint64 nonce, bytes32 messageId)"]);
const vaultAbi = parseAbi(["function landedOf(uint64) view returns (address token, address to, uint128 amount)"]);
const routerAbi = parseAbi([
  "function sold(uint64) view returns (bool)",
  "function sellFast(address token, uint256 amount, uint64 nonce, uint64 deadline, bytes releaseSig, bytes swap, uint256 minUsdg, bytes32 relayId, address payee, bytes sig)",
  "function sellLanded(address token, uint256 amount, uint64 nonce, uint64 deadline, bytes swap, uint256 minUsdg, bytes32 relayId, address payee, bytes sig)",
]);

function route() {
  const dep = mirrorDeploymentFor(ARC);
  const res = dep?.reserves.robinhood;
  const hub = dep?.hubs.robinhood;
  if (!dep || !res?.vault || !hub || !dep.sellRouter) throw new FastError("Instant sells aren't live yet.", 503);
  return { dep, vault: getAddress(res.vault), hub: getAddress(hub), router: getAddress(dep.sellRouter) };
}

export function relayerKey(): Hex | null {
  let k = (process.env.MIRROR_RELAYER_KEY || "").trim();
  const file = (process.env.MIRROR_RELAYER_KEY_FILE || "").trim();
  if (!k && file) {
    try { k = readFileSync(file, "utf8"); } catch { k = ""; }
  }
  const m = k.match(/0x[0-9a-fA-F]{64}/);
  return m ? (m[0] as Hex) : null;
}

/** What Kyber pays for `amount` of the stock now (a price only: the cosigner builds the actual sale). Retried briefly. */
async function kyberSell(underlying: Address, amount: bigint, _recipient: Address): Promise<{ out: bigint }> {
  for (let i = 0; ; i++) {
    const r = await fetch(`${KYBER_API}/routes?tokenIn=${underlying}&tokenOut=${RH.dollar}&amountIn=${amount}&excludeRFQSources=true`, { headers: { "x-client-id": "unipad" }, cache: "no-store" }).then((x) => x.json()).catch(() => null);
    const out = r?.data?.routeSummary?.amountOut;
    if (out) return { out: BigInt(out) };
    if (i >= 3) throw new FastError("No Robinhood Chain route to sell this stock right now: try again in a moment.", 503);
    await new Promise((res) => setTimeout(res, 300 * (i + 1)));
  }
}

/** What `amount` (raw) of the Uni token sells for now, in USDC on Arc (6 dp), and vs the on-chain price. */
/** Largest instant sale (USD): under the sell router's hourly payout limit (LIMITS.sellPayoutPerHourUsd 25,000), so a
 *  burn can always be paid out (audit F1). Larger amounts: sell in parts. */
export const INSTANT_SELL_MAX_USD = 20_000;
/** Owner 2026-10-30: "make minimal 1 usdc". Relay's fixed fee (~$0.02-0.05) is allowed up to 0.05 USDC on small sales
 *  (cosigner and watchdog both); below $1 it would be over 5%. Refused before anything is burned. */
export const INSTANT_SELL_MIN_USD = 1;

export async function routeSellQuote(body: unknown): Promise<{ usdcOut: string; underBps: number; seconds: number }> {
  const b = body as { token?: string; amount?: string };
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(b?.token))) throw new FastError("Send token and amount.");
  const amount = BigInt(String(b.amount ?? "0").replace(/\D/g, "") || "0");
  const { dep, router } = route();
  const stock = dep.stocks.find((s) => s.source === "robinhood" && getAddress(s.token) === getAddress(b.token!));
  if (!stock || amount === 0n) throw new FastError("Not on the instant route.");
  const priceUsd = await mirrorOracleUsd(ARC, stock.token);
  if (!(priceUsd && priceUsd > 0)) throw new FastError("No fresh on-chain price right now.", 503);
  const k = await kyberSell(getAddress(stock.underlying), amount, router);
  const min = (k.out * BigInt(10_000 - SWAP_SLIPPAGE_BPS - SELL_FEE_BPS)) / 10_000n;
  const fair = (Number(amount) / 1e18) * priceUsd;
  if (fair < INSTANT_SELL_MIN_USD) throw new FastError(`Instant sells start at $${INSTANT_SELL_MIN_USD}: below that the bridge fee is over 5%.`, 409);
  if (fair > INSTANT_SELL_MAX_USD) throw new FastError(`Instant sells are up to $${INSTANT_SELL_MAX_USD.toLocaleString("en-US")} at a time: sell in parts.`, 409);
  return { usdcOut: ((min * 9_985n) / 10_000n).toString(), underBps: Math.round((1 - Number(min) / 1e6 / fair) * 10_000), seconds: 20 }; // what the seller gets vs the on-chain price, fee included
}

export interface RouteSale { status: "pending" | "sold" | "ccip" | "failed"; nonce?: string; rhTx?: Hex; requestId?: string; note?: string }

/** Sell a burn: `arcTx` (the seller's hub.redeem) + optional `nonce` (a transaction can carry several burns; without
 *  it, every one is sold and the first's status returned). Idempotent per burn. `landed`: the sweeper, for a burn
 *  whose RELEASE already reached the router (no fast release). */
export async function routeSell(body: unknown, landed = false): Promise<RouteSale> {
  const b = body as { arcTx?: string; nonce?: string | number };
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(b?.arcTx))) throw new FastError("Send the Arc transaction.");
  const { dep, vault, hub, router } = route();
  const a = createPublicClient({ transport: fallback(ARC_HOSTS.map((h) => http(h, { retryCount: 0, timeout: 4_000 })), { retryCount: 1 }) });
  const rc = await a.getTransactionReceipt({ hash: b.arcTx as Hex }).catch(() => null);
  if (!rc) return { status: "pending" };
  if (rc.status !== "success") throw new FastError("That sale reverted on Arc: nothing was burned.");
  const evs = parseEventLogs({ abi: hubAbi, logs: rc.logs.filter((l) => getAddress(l.address) === hub), eventName: "Redeemed" })
    .filter((l) => BigInt(l.args.dest) >> 160n === 0n && getAddress(`0x${l.args.dest.slice(26)}`) === router);
  if (!evs.length) throw new FastError("That transaction isn't a UniPad instant sell.");
  const want = b.nonce !== undefined && /^\d+$/.test(String(b.nonce)) ? BigInt(String(b.nonce)) : null;
  const todo = want === null ? evs : evs.filter((e) => e.args.nonce === want);
  if (!todo.length) throw new FastError("No such burn in that transaction.");
  const out: RouteSale[] = [];
  for (const ev of todo) out.push(await once(`sell:${ev.args.nonce}`, () => sellOne(dep, vault, router, ev.args, landed, b.arcTx as Hex)));
  return out[0];
}

async function sellOne(
  dep: NonNullable<ReturnType<typeof mirrorDeploymentFor>>, vault: Address, router: Address,
  ev: { token: Address; from: Address; amount: bigint; nonce: bigint }, landed: boolean, arcTx: Hex, attempt = 0,
): Promise<RouteSale> {
  const stock = dep.stocks.find((s) => s.source === "robinhood" && getAddress(s.token) === getAddress(ev.token));
  if (!stock) throw new FastError("Not a listed stock.");
  const underlying = getAddress(stock.underlying), amount = ev.amount, nonce = ev.nonce, payee = getAddress(ev.from);
  const N = nonce.toString();
  // speed (owner 2026-10-30: "5 seconds max"): receipts polled every 250 ms (viem's default is 4 s), and the reads and
  // the cosigner's sale build run at once
  const c = createPublicClient({ pollingInterval: 250, transport: fallback(RH_RPC_HOSTS.map((h) => http(h, { retryCount: 0, timeout: 4_000 })), { retryCount: 1 }) });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 10 * 60);
  const cosigning = cosignSell({ arcTx, nonce, deadline }).then((v) => ({ v }), (e: unknown) => ({ e }));
  const [already, priceUsd] = await Promise.all([
    c.readContract({ address: router, abi: routerAbi, functionName: "sold", args: [nonce] }),
    mirrorOracleUsd(ARC, stock.token), // fair = Arc's own oracle, fresh, never the venue the sale trades on (audit N1)
  ]);
  if (already) return { status: "sold", nonce: N };
  if (landed) {
    const [t, to, amt] = await c.readContract({ address: vault, abi: vaultAbi, functionName: "landedOf", args: [nonce] });
    if (getAddress(to) !== router || getAddress(t) !== underlying || amt !== amount) return { status: "ccip", nonce: N };
  }

  if (!(priceUsd && priceUsd > 0)) return { status: "ccip", nonce: N, note: "No fresh on-chain price right now: your sale runs as soon as it's back." };
  const key = fastKey(), rk = relayerKey();
  if (!key || !rk) return { status: "ccip", nonce: N, note: "Instant sells are paused: your real stock is released by Chainlink in ~40 min and sold then." };
  const signer = privateKeyToAccount(key);
  // The cosigner builds the sale ITSELF (its own Kyber route to the router, its minimum, its own Relay payout to the
  // burner) and re-reads the burn and the oracle; this server re-checks the burn and the minimum against its own oracle
  // read before co-signing. Neither side alone can lower the price or redirect the stock.
  const cr = await cosigning;
  if ("e" in cr) return { status: "ccip", nonce: N, note: cr.e instanceof Error ? cr.e.message : "The cosigner refused: your sale is retried." };
  const co = cr.v;
  if (getAddress(co.payee) !== payee || BigInt(co.amount) !== amount || getAddress(co.underlying) !== underlying) return { status: "ccip", nonce: N, note: "The cosigner's reading of the burn differs: your sale is held for review." };
  const minUsdg = BigInt(co.minUsdg);
  const fair = (Number(amount) / 1e18) * priceUsd * 1e6;
  if (Number(minUsdg) < fair * (1 - (MAX_UNDER_BPS + SELL_FEE_BPS) / 10_000)) return { status: "ccip", nonce: N, note: `Robinhood Chain pays too little for ${stock.symbol} right now: your sale waits for a fair price.` };
  if (keccak256(co.swap) !== co.swapHash) return { status: "ccip", nonce: N, note: "The cosigner's sale route didn't check out: your sale is held for review." };
  const k = { data: co.swap };
  const swapHash = co.swapHash;
  const rid = co.relayId;
  const sellInner = keccak256(encodeAbiParameters(
    [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint64" }],
    ["UniPad fast sell v1", BigInt(RH.chainId), router, underlying, amount, nonce, payee, minUsdg, rid, swapHash, deadline],
  ));
  const sig = quorumSig({ signer: signer.address, sig: await signer.signMessage({ message: { raw: sellInner } }) }, { signer: co.signer, sig: co.sellSig });
  const relayer = relayerAccount(rk);
  const w = createWalletClient({ account: relayer, transport: fallback(RH_RPC_HOSTS.map((h) => http(h))) });
  let args: readonly unknown[];
  let fn: "sellFast" | "sellLanded";
  if (landed) {
    fn = "sellLanded";
    args = [underlying, amount, nonce, deadline, k.data, minUsdg, rid, payee, sig];
  } else {
    const relInner = keccak256(encodeAbiParameters(
      [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }, { type: "uint64" }],
      ["UniPad fast release v1", BigInt(RH.chainId), vault, underlying, router, amount, nonce, deadline],
    ));
    const releaseSig = quorumSig({ signer: signer.address, sig: await signer.signMessage({ message: { raw: relInner } }) }, { signer: co.signer, sig: co.releaseSig });
    fn = "sellFast";
    args = [underlying, amount, nonce, deadline, releaseSig, k.data, minUsdg, rid, payee, sig];
  }
  // sending estimates gas, which runs the call: a sale that can't run fails here exactly as a simulation would
  let h: Hex;
  try {
    h = await relaySend(relayer, RH.chainId, () => w.writeContract({ chain: null, address: router, abi: routerAbi, functionName: fn, args } as never));
  } catch (e) {
    const m = (e as Error).message ?? "";
    // a swap that fails (a venue's quote moved, measured 2026-10-31) is rebuilt once at once: a fresh cosigned route
    // and payout, so a sale falls back to Chainlink's ~40 min only when two in a row fail
    if (attempt < 2 && !/FastCapReached|AlreadySold/.test(m)) return sellOne(dep, vault, router, ev, landed, arcTx, attempt + 1);
    return { status: "ccip", nonce: N, note: /FastCapReached/.test(m) ? "The instant limit for this stock is in use: your real stock is released by Chainlink in ~40 min and sold then." : "Your sale couldn't run instantly: it runs when Chainlink releases the stock (~40 min)." };
  }
  const r = await c.waitForTransactionReceipt({ hash: h, timeout: 90_000 });
  if (r.status !== "success") return { status: "failed", nonce: N, rhTx: h, note: "The sale reverted on Robinhood Chain: it is retried." };
  return { status: "sold", nonce: N, rhTx: h, requestId: co.requestId ?? rid }; // the status API knows the requestId, not the deposit id
}
