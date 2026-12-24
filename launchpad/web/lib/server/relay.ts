import "server-only";
import { toolsForPad } from "../padTools";
/**
 * "Pay from any chain" on the server: plan the destination buy from the CHAIN (never from the
 * browser's calldata), ask Relay (api.relay.link, keyless) for a cross-chain call quote, and
 * CHECK everything before a wallet sees it:
 *   - destination: Relay's order runs exactly our calls (lib/relayBuy.ts checkDestinationCalls),
 *     and our calls only touch our own contracts (the bundler bound to the token's pad, the
 *     owning pad's router, the chain's v2 router) plus the quote token's wrap/approve, with the
 *     user's EVM address as the recipient and a non-zero minimum-out;
 *   - origin EVM: only Relay's own contracts on that chain (srcswap.ts relayContracts /
 *     checkRelaySteps), value = the quoted input, an approval no larger than it, and the deposit
 *     names that exact amount;
 *   - origin Solana: one deposit into Relay's depository program for exactly the quoted lamports,
 *     signed by the user only (checkSolanaDeposit); the server compiles it with a fresh blockhash.
 * Non-custodial: nothing here signs or holds funds. The user's wallet signs the origin deposit;
 * Relay's solver fills the destination; tokens go straight to the user's address.
 */
import { encodeFunctionData, getAddress, isAddress, parseAbi, type Address } from "viem";
import {
  AccountRole, address as solAddress, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage,
  getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash, type Instruction,
} from "@solana/kit";
import { bundlerFor, CHAINS, isSolanaAddressShape, requireChain, v2LauncherFor, type LaunchpadChain } from "../chains";
import {
  checkDestinationCalls, checkSolanaDeposit, encodeBuyTxs, findOrigin, GAS_TOPUP, NATIVE_EVM, RELAY_API, RELAY_SOLANA, relayAppFee,
  type BuyPlan, type RelayOrigin, type RelaySolIx, type RelayTx,
} from "../relayBuy";
import { appFeeRecipientEvmOverride, evmFeeRecipient } from "../appFee";
import { relayAppFees, bridgeFeeBps, RELAY_FEE_FREE_ORIGINS } from "../bridge/fee";
import { bridgeFeeWaived, sessionProves } from "../bridge/feeWaiver";
import { misfit, orderId, RELAY_COIN, RELAY_NATIVE, type Asked, type Order } from "../inkpad/bridge/relay";
import { askRelay, type Door } from "../inkpad/server/relayDoor";
import { INKPAD_SITE } from "../inkpad/site";
import { BUNDLE_XFUND_FEE_BPS } from "../bundleFund";
import { checkRelaySteps, relayChains, relayContracts, SOL_RPCS, type EvmTx } from "./starknet/srcswap";
import { clientsFor } from "./client";
import { padChainOfClients } from "./padWiring";
import { ownerPadOf, type PadRead } from "../padWiring";
import { padAbiForClient } from "../padShape";

const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });
/** Not an error in the app: this token cannot be bought through Relay; the UI falls back. */
const notRelayable = (m: string) => Object.assign(new Error(m), { status: 409, expose: true, fallback: true });

const ZERO = "0x0000000000000000000000000000000000000000";
const DEADLINE_SEC = 20 * 60;

// ── Which pad chains Relay can fill on ───────────────────────────────────────────────────
export interface RelayPadChain { key: string; chainId: number; label: string; relay: boolean }
/** Our EVM pad chains, each marked by whether Relay serves it as a destination. */
export async function relayPadChains(): Promise<RelayPadChain[]> {
  const rc = await relayChains().catch(() => []);
  // (its list did not come: that is not "Relay serves none of them", which a page then kept for the whole visit)
  if (!rc.length) throw bad("Relay's chain list could not be read just now.", 503);
  const ids = new Set(rc.filter((c) => c.vmType === "evm").map((c) => c.id));
  return CHAINS.filter((c) => c.kind !== "move" && c.mainnet).map((c) => ({ key: c.key, chainId: c.chainId, label: c.label, relay: ids.has(c.chainId) }));
}

// ── The destination buy, planned from the chain ─────────────────────────────────────────────
const BAL_ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const READ_ABI = parseAbi([
  "function pad() view returns (address)",
  "function pairOf(address) view returns (address)",
  "function feeRecipient() view returns (address)",
]);

/** The app fee's wallet for a buy on `pad`: the operator override, else the pad's own immutable
 *  on-chain feeRecipient() (cached; it cannot change). null = unreadable -> no fee (fail closed). */
const feeToCache = new Map<string, Address>();
async function appFeeTo(cfg: LaunchpadChain, pad: string): Promise<Address | null> {
  const o = appFeeRecipientEvmOverride();
  if (o) return getAddress(o);
  const key = `${cfg.chainId}:${pad.toLowerCase()}`;
  const hit = feeToCache.get(key);
  if (hit) return hit;
  const raw = await clientsFor(cfg.key).publicClient.readContract({ address: getAddress(pad), abi: READ_ABI, functionName: "feeRecipient" }).catch(() => "");
  const r = evmFeeRecipient(String(raw));
  if (!r) return null;
  feeToCache.set(key, getAddress(r));
  return getAddress(r);
}

const launchCache = new Map<string, { at: number; v: Awaited<ReturnType<typeof ownerPadOf>> }>();
const bundlerPadCache = new Map<string, string>();

async function planBuy(cfg: LaunchpadChain, token: Address, amountIn: bigint, minOut: bigint, recipient: Address, till?: bigint): Promise<BuyPlan> {
  const c = clientsFor(cfg.key);
  const read: PadRead = (a) => c.publicClient.readContract({ address: a.address, abi: a.abi, functionName: a.functionName as never, args: a.args as never });
  const weth = (cfg.contracts.weth ?? "") as Address;
  const deadline = till ?? BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SEC);
  // A direct V2Launcher token trades through our dividend router (exec.ts directV2), whose buy
  // pays msg.sender: not reachable as a cross-chain call.
  const direct = v2LauncherFor(cfg);
  if (direct) {
    const pair = await c.publicClient.readContract({ address: direct as Address, abi: READ_ABI, functionName: "pairOf", args: [token] }).catch(() => ZERO);
    if (pair && pair !== ZERO) throw notRelayable("This launch trades through its own v2 router, which can't take a cross-chain buy yet.");
  }
  // "Could not ask" is never "not ours" (padWiring.ts): a transport failure is a retry, not a refusal.
  // The owning pad's wiring + launch record, cached a minute: the quote and the re-quote for
  // signing (seconds apart) must not re-read a dozen views from a rate-limited public RPC. The
  // venue it implies is re-proven on every quote anyway, by the dry run and Relay's simulation.
  const ck = `${cfg.chainId}:${token.toLowerCase()}`;
  const hit = launchCache.get(ck);
  const lookup = () => ownerPadOf(padChainOfClients(c), token, read, (pad) => padAbiForClient(c.publicClient, cfg.chainId, pad));
  const found = hit && Date.now() - hit.at < 60_000 ? hit.v : await lookup()
    .catch(() => lookup()) // one retry: public RPCs drop the odd read under load
    .catch(() => { throw bad(`Couldn't read this launch on ${cfg.label} right now - try again in a moment.`, 503); });
  if (found && found !== hit?.v) launchCache.set(ck, { at: Date.now(), v: found });
  if (launchCache.size > 500) launchCache.delete(launchCache.keys().next().value!);
  if (!found) throw bad(`This address is not a launch on ${cfg.label}.`);
  const st = found.launch as { mode?: number | bigint; graduated?: boolean; gradV2?: boolean; quote?: string };
  const quote = getAddress(st.quote && st.quote !== ZERO ? st.quote : weth);
  const quoteIsWrappedNative = !!weth && quote.toLowerCase() === weth.toLowerCase() && cfg.baseIsWrappedNative !== false;
  const onCurve = Number(st.mode) === 1 && !st.graduated;
  const base = { token, quote, quoteIsWrappedNative, amountIn, minOut, recipient, deadline };
  if (onCurve) {
    // The pad's own buy pays msg.sender; the BUNDLER pays a named recipient. It is bound to ONE
    // pad (immutable), so it only serves tokens of that pad.
    // the bundler of the pad that launched THIS token (lib/padTools.ts); the chain's own where no pad was replaced
    const bundler = cfg.baseIsWrappedNative === false ? "" : toolsForPad(cfg, found.wiring.pad).bundler;
    if (!bundler) throw notRelayable(`${cfg.label} has no curve bundler, so a curve buy can't name you as the recipient.`);
    // `pad` is immutable on the bundler: read once.
    const bpad = bundlerPadCache.get(bundler) ?? await c.publicClient.readContract({ address: bundler as Address, abi: READ_ABI, functionName: "pad" }).then((v) => { bundlerPadCache.set(bundler, v); return v; }, () => "");
    if (!bpad || getAddress(bpad) !== getAddress(found.wiring.pad)) throw notRelayable("This launch is on an earlier pad the curve bundler doesn't serve.");
    if (!quoteIsWrappedNative) throw notRelayable("This curve isn't priced in the native coin.");
    return { ...base, venue: "curve", target: getAddress(bundler) };
  }
  // Off the curve the app's 0.3% applies (lib/appFee.ts), paid inside the same fill.
  const feeTo = await appFeeTo(cfg, found.wiring.pad);
  if (st.gradV2 === true) {
    const v2 = (cfg.contracts.v2Router ?? "") as string;
    if (!isAddress(v2)) throw notRelayable("No v2 router is configured for this graduated pair.");
    return { ...base, venue: "pair", target: getAddress(v2), feeTo, feeNative: INKPAD_SITE };
  }
  return { ...base, venue: "router", target: getAddress(found.wiring.router), feeTo, feeNative: INKPAD_SITE };
}

/**
 * Our own dry run of the destination calls, at the latest block, from a throwaway address
 * holding the delivered amount (eth_simulateV1 with a balance override; Arc's USDC ERC-20 is its
 * native balance, so the override funds it too). Relay simulates the destination itself on
 * chains where its solver runs calls through its Multicaller - and NOT on chains without one
 * (Arc, measured 2026-10-16: an impossible minimum-out still got a quote there). So the floor
 * is proven here: on a chain Relay does not simulate, a buy that does not pass this dry run is
 * refused; elsewhere a node that cannot run eth_simulateV1 falls back to Relay's own check.
 * The recipient's token balance must rise by at least the floor.
 */
const SIM_FROM = "0x00000000000000000000000000000000000Ab1e5" as Address;
async function dryRunDestination(cfg: LaunchpadChain, plan: BuyPlan, txs: RelayTx[], relaySimulates: boolean): Promise<void> {
  const c = clientsFor(cfg.key);
  const bal = { to: plan.token, data: encodeFunctionData({ abi: BAL_ABI, functionName: "balanceOf", args: [plan.recipient] }) };
  let r: { results: readonly { status: string; data: string; error?: { message?: string } }[] };
  try {
    r = (await c.publicClient.simulateCalls({
      account: SIM_FROM,
      stateOverrides: [{ address: SIM_FROM, balance: 10n ** 27n }],
      calls: [bal, ...txs.map((t) => ({ to: t.to as Address, data: t.data, value: BigInt(t.value) })), bal],
    })) as unknown as typeof r;
  } catch (e) {
    if (relaySimulates) return; // the node can't dry-run; Relay's own simulation stands
    throw bad(`Couldn't dry-run this buy on ${cfg.label} (${String((e as Error)?.message ?? e).split("\n")[0].slice(0, 80)}), so no route is offered.`, 503);
  }
  const failed = r.results.findIndex((x) => x.status !== "success");
  if (failed >= 0) {
    const why = String(r.results[failed].error?.message ?? "").split("\n")[0];
    throw Object.assign(bad(`This buy would fail on ${cfg.label} right now (${/min|slippage|0x8199f5f3/i.test(why) ? "the price moved past your slippage" : "the buy reverted in a dry run"}), so no route was offered.`, 409), { fallback: /no pool|NotCurve/i.test(why) });
  }
  const got = BigInt(r.results[r.results.length - 1].data || "0x0") - BigInt(r.results[0].data || "0x0");
  if (got < plan.minOut) throw bad(`This buy would deliver less than your minimum on ${cfg.label}, so no route was offered.`, 409);
}

/** The destination plan for a buy, read from the chain (for the quote-proof script and tests). */
export async function planRelayBuy(chainKey: string, token: string, amountIn: bigint, minOut: bigint, recipient: string): Promise<BuyPlan & { txs: RelayTx[]; destCurrency: string }> {
  const cfg = requireChain(chainKey);
  const plan = await planBuy(cfg, getAddress(token), amountIn, minOut, getAddress(recipient));
  return { ...plan, ...encodeBuyTxs(plan) };
}

/** The contracts a planned buy may call on its chain: the venue, and the quote token (wrap/approve/fee transfer); INK Launcher's fee goes to its wallet as plain ETH. */
function destinationAllowed(p: BuyPlan): Set<string> {
  return new Set([p.target, p.quote, ...(p.gas ? [p.recipient] : []), ...(p.feeNative && p.feeTo ? [p.feeTo] : [])].map((a) => a.toLowerCase()));
}

// ── Relay HTTP ───────────────────────────────────────────────────────────────────────────
interface UsdAmt { amount?: string; amountUsd?: string; amountFormatted?: string; currency?: { chainId?: number; address?: string; symbol?: string; decimals?: number } }
interface RelayQuote {
  requestId?: string;
  steps?: { id: string; kind: string; requestId?: string; items: { data?: { from?: string; to?: string; data?: string; value?: string; chainId?: number; instructions?: RelaySolIx[]; addressLookupTableAddresses?: string[] } }[] }[];
  fees?: { gas?: UsdAmt; relayer?: UsdAmt; app?: UsdAmt };
  details?: { recipient?: string; currencyIn?: UsdAmt; currencyOut?: UsdAmt & { minimumAmount?: string }; currencyGasTopup?: UsdAmt; timeEstimate?: number; totalImpact?: { usd?: string; percent?: string } };
  protocol?: { v2?: { orderData?: Order } };
  message?: string; errorCode?: string; errorData?: string;
}

/**
 * Relay's word on `question`. `b` is what the page sent. When this server's address has had its share of Relay's quotes, the
 * question itself goes back with the refusal (`ask`): the visitor's own browser puts it to Relay and brings the raw answer
 * along (`b.answer`). That answer is read and checked here exactly like one of our own, and it is used for nobody else: the
 * most it can lead to is what this same visitor is shown and signs. `door` "price": only the figures, nothing to sign.
 */
async function relayPost(question: unknown, b: Record<string, unknown> = {}, door: Door = "quote", more: Record<string, string> = {}): Promise<{ status: number; j: RelayQuote | null }> {
  const own = b.answer as { status?: unknown; body?: unknown } | null | undefined;
  const said = own && typeof own === "object" && typeof own.status === "number" ? { status: own.status, body: own.body } : await askRelay(door, question);
  if (said.status === 429 && !own) throw Object.assign(explainRelayError(429, null, ""), { ask: { door, question, ...more } });
  return { status: said.status, j: said.body && typeof said.body === "object" ? (said.body as RelayQuote) : null };
}
/** The deadline that stands in the calls of a question which the page put to Relay itself: they have to be the same calls. */
function tillOf(b: Record<string, unknown>): bigint | undefined {
  const s = String(b.till ?? ""), now = Math.floor(Date.now() / 1000);
  return b.answer && /^\d{10}$/.test(s) && Number(s) > now + DEADLINE_SEC / 2 && Number(s) <= now + DEADLINE_SEC + 60 ? BigInt(s) : undefined;
}

function explainRelayError(status: number, j: RelayQuote | null, destLabel: string): Error {
  if (status === 0) return bad("Relay didn't answer - try again in a moment.", 503);
  if (status === 429) return bad("Relay is rate-limiting quotes right now - try again in a few seconds.", 503);
  const code = j?.errorCode ?? "";
  const data = String(j?.errorData ?? "");
  if (code === "DESTINATION_TX_FAILED") {
    const why = /min|slippage|0x8199f5f3/i.test(data) ? "the price moved past your slippage" : /maxbuy/i.test(data) ? "it is over this launch's max-buy limit" : /no pool|NotCurve|Expired/i.test(data) ? "the launch's market changed" : "the buy reverted in simulation";
    return Object.assign(bad(`This buy would fail on ${destLabel} right now (${why}), so no route was offered.`, 409), { fallback: /no pool|NotCurve/i.test(data) });
  }
  if (/amount.*(low|small)|AMOUNT_TOO_LOW/i.test(`${code} ${j?.message ?? ""}`)) return bad("That amount is below what Relay will route. Try a little more.", 400);
  if (/insufficient|liquidity|NO_SWAP_ROUTES|UNSUPPORTED/i.test(`${code} ${j?.message ?? ""}`)) return Object.assign(bad(`Relay can't route this pair right now: ${j?.message ?? code}`, 409), { fallback: true });
  return bad(j?.message ? `Relay: ${j.message}` : `Relay answered ${status}`, status >= 500 ? 503 : 400);
}

// ── Origin checks + the transaction(s) the wallet signs ──────────────────────────────────────
export type OriginSteps =
  | { kind: "evm"; chainId: number; approval: { token: string; spender: string; amount: string } | null; txs: EvmTx[] }
  | { kind: "svm"; tx: string; lastValidBlockHeight: number };

async function solLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
  for (const url of SOL_RPCS()) {
    try {
      const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment: "confirmed" }] }), signal: AbortSignal.timeout(6_000) });
      const j = (await r.json()) as { result?: { value?: { blockhash?: string; lastValidBlockHeight?: number } } };
      const v = j.result?.value;
      if (v?.blockhash && v.lastValidBlockHeight) return { blockhash: v.blockhash, lastValidBlockHeight: v.lastValidBlockHeight };
    } catch { /* next */ }
  }
  throw bad("Couldn't reach Solana for a fresh blockhash - try again.", 503);
}

/**
 * A deposit carries nothing but a number, and that number is the hash of Relay's order: only the order says who is paid, in
 * what, and who gets the money back. So it is hashed again here, has to give the number that is paid for in every
 * transaction, and has to say what was asked. `paysFor`: does this transaction pay for the order with that number?
 */
function checkOrder(j: RelayQuote, paysFor: (id: string) => boolean, w: Asked): void {
  const order = j.protocol?.v2?.orderData;
  let why: string | null = "no order";
  try {
    if (order) why = paysFor(orderId(order).slice(2).toLowerCase()) ? misfit(order, w) : "the deposit pays for another order";
  } catch { why = "the order does not read"; }
  if (why) throw bad(`the Relay route didn't check out (${why}) - nothing was sent`, 502);
}
/** Relay's two plain deposits name the order in their last word. A coin that is changed on the way in goes through Relay's
 *  router, which hands the number on to the deposit. */
function numbered(data: string, id: string): boolean {
  const d = data.toLowerCase();
  return d.startsWith(RELAY_NATIVE) || d.startsWith(RELAY_COIN) ? d.length === (d.startsWith(RELAY_NATIVE) ? 138 : 266) && d.endsWith(id) : d.includes(id);
}

async function originSteps(j: RelayQuote, origin: RelayOrigin, user: string, inAmount: bigint, due: Pick<Asked, "to" | "get" | "recipient" | "paid" | "calls" | "fee">): Promise<OriginSteps> {
  const chains = await relayChains();
  const asked: Asked = { from: origin.chainId, coin: origin.currency, amount: inAmount, owner: user, ...due };
  if (origin.vm === "evm") {
    const allowed = relayContracts(chains.find((c) => c.id === origin.chainId));
    if (!allowed.size) throw bad("Relay's contracts on that chain couldn't be read - try again.", 503);
    const { approval, txs } = checkRelaySteps(j as never, { chainId: origin.chainId, user, fromToken: origin.currency, amount: inAmount, allowed });
    if (origin.currency !== NATIVE_EVM) {
      // An ERC-20 deposit pulls by allowance: its calldata must name exactly the quoted amount,
      // so a standing allowance can never be drained past what was shown.
      const word = inAmount.toString(16).padStart(64, "0");
      if (!txs.some((t) => t.data.toLowerCase().includes(word))) throw bad("the Relay route didn't check out (deposit amount) - nothing was sent", 502);
    }
    const plain = txs.every((t) => t.data.toLowerCase().startsWith(RELAY_NATIVE) || t.data.toLowerCase().startsWith(RELAY_COIN));
    checkOrder(j, (id) => txs.every((t) => numbered(t.data, id)), plain ? asked : { ...asked, coin: null });
    return { kind: "evm", chainId: origin.chainId, approval, txs };
  }
  // Solana
  const sol = chains.find((c) => c.id === RELAY_SOLANA) as unknown as { protocol?: { v2?: { depository?: string; depositoryVault?: string } } } | undefined;
  const depository = sol?.protocol?.v2?.depository ?? "";
  if (!depository) throw bad("Relay's Solana depository couldn't be read - try again.", 503);
  const steps = (j.steps ?? []).filter((s) => s.items?.length);
  if (steps.length !== 1 || steps[0].kind !== "transaction" || steps[0].items.length !== 1) throw bad("the Relay route didn't check out (solana steps) - nothing was sent", 502);
  const ixs = steps[0].items[0].data?.instructions ?? [];
  const paid = checkSolanaDeposit(ixs, { user, depository, vault: sol?.protocol?.v2?.depositoryVault, amount: inAmount });
  checkOrder(j, (id) => paid === id, asked);
  const lt = await solLatestBlockhash();
  const instructions: Instruction[] = ixs.map((ix) => ({
    programAddress: solAddress(ix.programId),
    accounts: ix.keys.map((k) => ({ address: solAddress(k.pubkey), role: k.isSigner ? (k.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : (k.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY) })),
    data: Uint8Array.from(Buffer.from(ix.data, "hex")),
  }));
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(solAddress(user), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: lt.blockhash as Blockhash, lastValidBlockHeight: BigInt(lt.lastValidBlockHeight) }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return { kind: "svm", tx: getBase64EncodedWireTransaction(compileTransaction(msg)), lastValidBlockHeight: lt.lastValidBlockHeight };
}

// ── Public operations ─────────────────────────────────────────────────────────────────────
export interface RelayQuoteOut {
  requestId: string;
  origin: RelayOrigin;
  destChainId: number;
  in: { amount: string; usd: number | null };
  out: { amount: string; usd: number | null; symbol: string; decimals: number };
  fees: { relayerUsd: number | null; gasUsd: number | null; appUsd: number };
  gasTopupUsd: number | null;
  seconds: number;
  venue?: BuyPlan["venue"];
  minOut?: string;
  /** The app fee the destination calls pay (destination quote units), "0" on the curve. */
  appFee?: string;
  /** The uniform platform bridge fee Relay's `appFees` took, in the fee currency's own units
   *  ("0" / absent when none was taken — no valid recipient for the destination VM). */
  platformFee?: string;
  /** The platform bridge-fee rate in bps actually requested of Relay (0 when none). */
  platformFeeBps?: number;
  /** True when the UniPad fee was waived for the owner's wallets (bridgeFeeWaived). */
  feeWaived?: boolean;
  /** True on a route where UniPad takes no fee for anyone (RELAY_FEE_FREE_ORIGINS: leaving Elysium). */
  routeFree?: boolean;
  recipient: string;
  /** Native coin that comes along to the buyer (`gas` asked for), in wei. */
  gas?: string;
  steps: OriginSteps;
  /** Only the figures were asked for: there is nothing to sign in it. */
  look?: true;
  quotedAt: number;
}

const num = (x: unknown) => (x !== null && x !== undefined && x !== "" && Number.isFinite(Number(x)) ? Number(x) : null);
const uint = (v: unknown, label: string): bigint => {
  const s = String(v ?? "");
  if (!/^\d{1,40}$/.test(s) || BigInt(s) <= 0n) throw bad(`bad ${label}`);
  return BigInt(s);
};

function parseOrigin(o: unknown, user: unknown): { origin: RelayOrigin; user: string } {
  const r = (o ?? {}) as { chainId?: unknown; currency?: unknown };
  const origin = findOrigin(Number(r.chainId), String(r.currency ?? ""));
  if (!origin) throw bad("Pick a supported way to pay.");
  const u = String(user ?? "");
  if (origin.vm === "evm" ? !isAddress(u) : !isSolanaAddressShape(u)) throw bad("The paying wallet's address doesn't match that network.");
  return { origin, user: origin.vm === "evm" ? getAddress(u) : u };
}

async function relayServes(originId: number, destId: number) {
  const chains = await relayChains();
  if (!chains.some((c) => c.id === originId)) throw bad("Relay doesn't serve the chain you're paying from right now.", 409);
  if (!chains.some((c) => c.id === destId)) throw notRelayable("Relay doesn't fill on this chain - connect a wallet there to trade.");
}

function finish(j: RelayQuote, origin: RelayOrigin, destChainId: number, recipient: string, steps: OriginSteps, extra: Partial<RelayQuoteOut> = {}): RelayQuoteOut {
  const outC = j.details?.currencyOut;
  return {
    requestId: String(j.steps?.find((s) => s.requestId)?.requestId ?? j.requestId ?? ""),
    origin, destChainId,
    in: { amount: String(j.details?.currencyIn?.amount ?? "0"), usd: num(j.details?.currencyIn?.amountUsd) },
    out: { amount: String(outC?.amount ?? "0"), usd: num(outC?.amountUsd), symbol: String(outC?.currency?.symbol ?? ""), decimals: Number(outC?.currency?.decimals ?? 18) },
    fees: { relayerUsd: num(j.fees?.relayer?.amountUsd), gasUsd: num(j.fees?.gas?.amountUsd), appUsd: num(j.fees?.app?.amountUsd) ?? 0 },
    gasTopupUsd: num(j.details?.currencyGasTopup?.amountUsd),
    seconds: Number(j.details?.timeEstimate ?? 10),
    recipient, steps, quotedAt: Date.now(),
    ...extra,
  };
}

/** The figures alone, for a page that shows them. No request number and no step: `signOrigin` refuses it. */
const figures = (j: RelayQuote, origin: RelayOrigin, destChainId: number, recipient: string, extra: Partial<RelayQuoteOut>): RelayQuoteOut =>
  ({ ...finish(j, origin, destChainId, recipient, { kind: "evm", chainId: origin.chainId, approval: null, txs: [] }, extra), requestId: "", look: true });

function checkIn(j: RelayQuote, origin: RelayOrigin, maxIn: unknown): bigint {
  const ci = j.details?.currencyIn;
  if (Number(ci?.currency?.chainId) !== origin.chainId || String(ci?.currency?.address ?? "").toLowerCase() !== origin.currency.toLowerCase()) throw bad("the Relay route didn't check out (input currency) - nothing was sent", 502);
  const inAmount = uint(ci?.amount, "Relay input");
  if (maxIn !== undefined && maxIn !== null && maxIn !== "") {
    const cap = uint(maxIn, "maximum input");
    if (inAmount > cap) throw Object.assign(bad("The price moved since your quote: it now costs more. Review the new quote.", 409), { requote: true });
  }
  return inAmount;
}

/** Quote (and, with `maxIn`, re-quote for signing) a cross-chain buy of `token` on `chain`. */
export async function quoteRelayBuy(b: Record<string, unknown>): Promise<RelayQuoteOut> {
  const cfg = requireChain(String(b.chain ?? ""));
  if (cfg.kind === "move") throw notRelayable("Move chains aren't filled by Relay.");
  if (!isAddress(String(b.token ?? ""))) throw bad("bad token");
  if (!isAddress(String(b.recipient ?? ""))) throw bad("Tokens on an EVM chain need an EVM address to land in.");
  const token = getAddress(String(b.token));
  const recipient = getAddress(String(b.recipient));
  const amountIn = uint(b.amountIn, "amount");
  const minOut = uint(b.minOut, "minimum out");
  if (amountIn > 10n ** 30n) throw bad("amount too large");
  const { origin, user } = parseOrigin(b.origin, b.user);
  if (origin.chainId === cfg.chainId) throw bad("You're paying on this chain already - use the direct buy.");
  await relayServes(origin.chainId, cfg.chainId);

  const plan = await planBuy(cfg, token, amountIn, minOut, recipient, tillOf(b));
  if (b.gas === true && plan.quoteIsWrappedNative) plan.gas = GAS_TOPUP[cfg.chainId] ?? 0n;
  const { txs, destCurrency, amount } = encodeBuyTxs(plan);
  const allowed = destinationAllowed(plan);
  for (const t of txs) if (!allowed.has(t.to.toLowerCase())) throw bad("the buy route didn't check out (destination contract) - nothing was sent", 502);

  // Relay runs (and simulates) destination calls through its Multicaller; a chain without one
  // gets no simulation from Relay, so ours is required there.
  const destRelay = (await relayChains()).find((x) => x.id === cfg.chainId);
  const relaySimulates = !!String((destRelay?.contracts as Record<string, unknown> | undefined)?.multicaller ?? "");
  await dryRunDestination(cfg, plan, txs, relaySimulates);

  const { status, j } = await relayPost({
    user, recipient, originChainId: origin.chainId, destinationChainId: cfg.chainId,
    originCurrency: origin.currency, destinationCurrency: destCurrency,
    amount: amount.toString(), tradeType: "EXACT_OUTPUT", txs,
  }, b, b.look === true ? "price" : "quote", { till: plan.deadline.toString() });
  if (status !== 200 || !j?.details?.currencyOut) throw explainRelayError(status, j, cfg.label);
  const out = j.details.currencyOut;
  if (Number(out.currency?.chainId) !== cfg.chainId || String(out.currency?.address ?? "").toLowerCase() !== destCurrency.toLowerCase() || BigInt(String(out.amount ?? "0")) !== amount) {
    throw bad("the Relay route didn't check out (destination amount) - nothing was sent", 502);
  }
  const extra = { venue: plan.venue, minOut: minOut.toString(), appFee: relayAppFee(plan).toString(), gas: (plan.gas ?? 0n).toString() };
  if (b.look === true) { checkIn(j, origin, b.maxIn); return figures(j, origin, cfg.chainId, recipient, extra); }
  checkDestinationCalls(j.protocol?.v2?.orderData?.output, txs);
  const inAmount = checkIn(j, origin, b.maxIn);
  const steps = await originSteps(j, origin, user, inAmount, { to: cfg.chainId, get: destCurrency, recipient, paid: [...relayContracts(destRelay)], calls: true });
  return finish(j, origin, cfg.chainId, recipient, steps, extra);
}

/**
 * Fallback and gas: a PLAIN Relay bridge to the user's own address on the destination chain
 * (no destination call). `purpose: "fund"` delivers the quote asset for a buy the user then
 * signs there (bridge-then-buy), with a little gas along; `purpose: "gas"` delivers native gas
 * only (GAS_TOPUP) so the user can sell or claim on that chain.
 */
export async function quoteRelayBridge(b: Record<string, unknown>): Promise<RelayQuoteOut> {
  const cfg = requireChain(String(b.chain ?? ""));
  if (cfg.kind === "move") throw bad("Move chains aren't filled by Relay.");
  if (!isAddress(String(b.recipient ?? ""))) throw bad("bad recipient");
  const recipient = getAddress(String(b.recipient));
  const { origin, user } = parseOrigin(b.origin, b.user);
  if (origin.chainId === cfg.chainId) throw bad("You're on this chain already.");
  await relayServes(origin.chainId, cfg.chainId);
  const purpose = b.purpose === "gas" ? "gas" : "fund";
  let destCurrency = NATIVE_EVM as string;
  let amount: bigint;
  if (purpose === "gas") {
    amount = GAS_TOPUP[cfg.chainId] ?? 0n;
    if (!amount) throw bad(`No gas top-up size is set for ${cfg.label}.`);
  } else {
    amount = uint(b.amount, "amount");
    const weth = String(cfg.contracts.weth ?? "").toLowerCase();
    const cur = String(b.currency ?? NATIVE_EVM).toLowerCase();
    // Native, or the chain's own quote asset (Arc USDC) - nothing else is delivered.
    if (cur !== NATIVE_EVM && cur !== weth) throw bad("Only the native coin or this chain's quote asset can be delivered.");
    destCurrency = cur === weth && cfg.baseIsWrappedNative !== false ? NATIVE_EVM : cur;
    // Native delivery also pays the gas of the wrap/approve/buy the user signs there next.
    if (destCurrency === NATIVE_EVM) amount += GAS_TOPUP[cfg.chainId] ?? 0n;
  }
  const { status, j } = await relayPost({
    user, recipient, originChainId: origin.chainId, destinationChainId: cfg.chainId,
    originCurrency: origin.currency, destinationCurrency: destCurrency,
    amount: amount.toString(), tradeType: "EXACT_OUTPUT",
    ...(purpose === "fund" && destCurrency !== NATIVE_EVM ? { topupGas: true } : {}),
  }, b);
  if (status !== 200 || !j?.details?.currencyOut) throw explainRelayError(status, j, cfg.label);
  const out = j.details.currencyOut;
  if (Number(out.currency?.chainId) !== cfg.chainId || String(out.currency?.address ?? "").toLowerCase() !== destCurrency.toLowerCase() || BigInt(String(out.amount ?? "0")) < amount) {
    throw bad("the Relay route didn't check out (delivery) - nothing was sent", 502);
  }
  if (String(j.details.recipient ?? recipient).toLowerCase() !== recipient.toLowerCase()) throw bad("the Relay route didn't check out (recipient) - nothing was sent", 502);
  const inAmount = checkIn(j, origin, b.maxIn);
  const steps = await originSteps(j, origin, user, inAmount, { to: cfg.chainId, get: destCurrency, recipient, paid: [recipient] });
  return finish(j, origin, cfg.chainId, recipient, steps);
}

/**
 * The universal bridge (any ⇄ Arc, both directions). A PLAIN Relay transfer from one curated
 * token (RELAY_ORIGINS) to another, delivered to the user's own address on the destination chain
 * - no destination call, so no Multicaller and no dry run are involved. EXACT_INPUT: the user
 * names exactly what they send on the origin, in that token's own decimals, and Relay's quoted
 * delivery is what shows before signing. Origin and destination are both validated against the
 * curated list; the origin deposit is checked the same way the buy's is (EVM: Relay's own
 * contracts and the exact amount; Solana: checkSolanaDeposit). The recipient must match the
 * destination VM (an EVM address for an EVM chain, a Solana address for Solana). Non-custodial:
 * the user signs one origin deposit, Relay fills on the destination to the user's own address.
 */
// Identical transfer quotes share one Relay call for 2 s (keyless Relay, our server IP's budget).
const transferMemo = new Map<string, { at: number; p: Promise<RelayQuoteOut> }>();
export async function quoteRelayTransfer(b: Record<string, unknown>, sessionWallet?: string | null): Promise<RelayQuoteOut> {
  if (b.answer) return quoteRelayTransferRead(b, sessionWallet); // (what a page brought along is for that page alone)
  const k = JSON.stringify([b.origin, b.dest, b.user, b.recipient, b.amount, b.minDeliver, sessionWallet ?? null, b.look === true]);
  const hit = transferMemo.get(k);
  if (hit && Date.now() - hit.at < 2_000) return hit.p;
  const p = quoteRelayTransferRead(b, sessionWallet);
  transferMemo.set(k, { at: Date.now(), p });
  p.catch(() => transferMemo.delete(k));
  if (transferMemo.size > 2_000) transferMemo.delete(transferMemo.keys().next().value!);
  return p;
}
async function quoteRelayTransferRead(b: Record<string, unknown>, sessionWallet?: string | null): Promise<RelayQuoteOut> {
  const { origin, user } = parseOrigin(b.origin, b.user);
  const d = (b.dest ?? {}) as { chainId?: unknown; currency?: unknown };
  const dest = findOrigin(Number(d.chainId), String(d.currency ?? ""));
  if (!dest) throw bad("Pick a supported destination.");
  if (origin.chainId === dest.chainId) throw bad("Pick two different chains.");
  const to = String(b.recipient ?? "");
  if (dest.vm === "evm" ? !isAddress(to) : !isSolanaAddressShape(to)) throw bad("The destination address doesn't match that network.");
  const recipient = dest.vm === "evm" ? getAddress(to) : to;
  const amount = uint(b.amount, "amount");
  if (amount > 10n ** 30n) throw bad("amount too large");
  await relayServes(origin.chainId, dest.chainId);

  // The uniform platform bridge fee (lib/bridge/fee.ts), taken by Relay inside the route via its native `appFees`. The
  // recipient is always the EVM "4444" wallet — Relay REQUIRES a valid EVM address for the app fee
  // (a Solana recipient is rejected) and settles it there itself, collecting from the origin
  // currency. Fail closed: no valid EVM recipient => no appFees, so "you receive" is unreduced.
  // Funding UniPad bundle wallets from another chain carries its own platform rate (lib/bundleFund.ts, owner rule
  // 2026-10-29: 1%), same recipient, same fail-closed rule: no fee recipient => no appFees at all.
  const bundleFund = b.purpose === "bundle-fund";
  // The owner's wallets bridge free (bridgeFeeWaived): to any recipient when the request carries the sender's own
  // sign-in session, else only owner -> owner (so a quote spoofed "as 4444" can only deliver to the owner).
  // Third-party costs still apply.
  const feeWaived = !bundleFund && bridgeFeeWaived(user, recipient, sessionProves(sessionWallet, user));
  // No UniPad fee at all on routes Relay already prices high (leaving Elysium: RELAY_FEE_FREE_ORIGINS).
  const routeFree = !bundleFund && RELAY_FEE_FREE_ORIGINS.has(origin.chainId);
  const uniform = relayAppFees(feeWaived || routeFree);
  const appFees = uniform && bundleFund ? uniform.map((f) => ({ ...f, fee: String(BUNDLE_XFUND_FEE_BPS) })) : uniform;
  const platformFeeBps = appFees ? (bundleFund ? BUNDLE_XFUND_FEE_BPS : bridgeFeeBps()) : 0;

  const { status, j } = await relayPost({
    user, recipient, originChainId: origin.chainId, destinationChainId: dest.chainId,
    originCurrency: origin.currency, destinationCurrency: dest.currency,
    amount: amount.toString(), tradeType: "EXACT_INPUT",
    // (without a figure Relay takes two percent; the page's other bridges stay within these)
    ...(INKPAD_SITE ? { slippageTolerance: origin.symbol === "USDC" && dest.symbol === "USDC" ? "20" : "100" } : {}),
    ...(appFees ? { appFees } : {}),
  }, b, b.look === true ? "price" : "quote");
  if (status !== 200 || !j?.details?.currencyOut) throw explainRelayError(status, j, dest.chain);
  const out = j.details.currencyOut;
  const deliver = BigInt(String(out.amount ?? "0"));
  if (Number(out.currency?.chainId) !== dest.chainId || String(out.currency?.address ?? "").toLowerCase() !== dest.currency.toLowerCase() || deliver <= 0n) {
    throw bad("the Relay route didn't check out (delivery) - nothing was sent", 502);
  }
  if (String(j.details.recipient ?? recipient).toLowerCase() !== recipient.toLowerCase()) throw bad("the Relay route didn't check out (recipient) - nothing was sent", 502);
  // EXACT_INPUT: Relay must charge EXACTLY the input we named, and the deposit is checked against it.
  const inAmount = checkIn(j, origin, amount.toString());
  if (inAmount !== amount) throw bad("the Relay route didn't check out (input amount) - nothing was sent", 502);
  // Re-quote before signing refuses a rate that dropped the delivery past what the user was shown.
  if (b.minDeliver !== undefined && b.minDeliver !== null && b.minDeliver !== "") {
    const floor = uint(b.minDeliver, "minimum delivery");
    if (deliver < floor) throw Object.assign(bad("The rate moved since your quote: you'd receive less. Review the new quote.", 409), { requote: true });
  }
  const look = b.look === true, steps = look ? null : await originSteps(j, origin, user, inAmount, { to: dest.chainId, get: dest.currency, recipient, paid: [recipient], fee: !!appFees });
  // What Relay promises is the least of its order, not the figure it expects. Far apart, one of the two is wrong.
  const least = uint(look ? out.minimumAmount : j.protocol?.v2?.orderData?.output?.payments?.[0]?.minimumAmount, "Relay minimum");
  if (deliver > least + least / 20n) throw bad("the Relay route didn't check out (least delivery) - nothing was sent", 502);
  const extra = {
    minOut: least.toString(),
    platformFee: String(j.fees?.app?.amount ?? "0"),
    platformFeeBps,
    feeWaived,
    routeFree,
  };
  return steps ? finish(j, origin, dest.chainId, recipient, steps, extra) : figures(j, origin, dest.chainId, recipient, extra);
}

/** Relay's fill status for a request id (success / failure / refund / pending…). */
// Statuses are shared and coalesced for 5 s: many tabs (and multi-wallet bridges of up to 100 ids) poll the same
// request ids, and every one of those used to be a keyless call to Relay from this server's IP.
const statusMemo = new Map<string, { at: number; p: Promise<{ status: string; inTx?: string; outTx?: string; details?: string }> }>();
export function relayStatus(requestId: unknown): Promise<{ status: string; inTx?: string; outTx?: string; details?: string }> {
  const id = String(requestId ?? "").toLowerCase();
  const hit = statusMemo.get(id);
  if (hit && Date.now() - hit.at < 5_000) return hit.p;
  const p = relayStatusRead(id);
  statusMemo.set(id, { at: Date.now(), p });
  if (statusMemo.size > 5_000) statusMemo.delete(statusMemo.keys().next().value!);
  p.catch(() => statusMemo.delete(id));
  return p;
}
/** Is this id's answer still held, so that asking for it sends nothing out? */
export const relayStatusHeld = (id: string): boolean => Date.now() - (statusMemo.get(id.toLowerCase())?.at ?? 0) < 5_000;
async function relayStatusRead(id: string): Promise<{ status: string; inTx?: string; outTx?: string; details?: string }> {
  if (!/^0x[0-9a-f]{64}$/.test(id)) throw bad("bad request id");
  const r = await fetch(`${RELAY_API}/intents/status/v3?requestId=${id}`, { cache: "no-store", signal: AbortSignal.timeout(8_000) }).catch(() => null);
  if (!r) return { status: "unknown" };
  const j = (await r.json().catch(() => null)) as { status?: string; inTxHashes?: string[]; txHashes?: string[]; details?: string } | null;
  return { status: String(j?.status ?? "unknown"), inTx: j?.inTxHashes?.[0], outTx: j?.txHashes?.[0], details: j?.details };
}

/**
 * Did a signed Solana payment get into a block? Relay only knows the ones it has seen, and a signature alone is no payment.
 * "gone" = it can no longer get in (its blockhash ran out in finished blocks) and two nodes that were asked after that do not
 * have it. Anything less is "open": the page goes on waiting.
 */
export type SolPaid = "landed" | "failed" | "gone" | "open";
const solMemo = new Map<string, { at: number; p: Promise<SolPaid> }>();
export function solanaPaid(sig: string, until: number): Promise<SolPaid> {
  const hit = solMemo.get(sig);
  if (hit && Date.now() - hit.at < 10_000) return hit.p;
  const p = solanaPaidRead(sig, until);
  solMemo.set(sig, { at: Date.now(), p });
  if (solMemo.size > 1_000) solMemo.delete(solMemo.keys().next().value!);
  return p;
}
async function solanaPaidRead(sig: string, until: number): Promise<SolPaid> {
  const ask = async (url: string, method: string, params: unknown[]): Promise<unknown> => {
    const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(6_000) });
    const j = (await r.json()) as { result?: unknown };
    if (!r.ok || j.result === undefined || j.result === null) throw new Error("no answer");
    return j.result;
  };
  const says = await Promise.all(SOL_RPCS().map(async (url): Promise<SolPaid> => {
    try {
      const height = Number(await ask(url, "getBlockHeight", [{ commitment: "finalized" }])); // first the height, then the payment: never the other way round
      const v = ((await ask(url, "getSignatureStatuses", [[sig], { searchTransactionHistory: true }])) as { value?: ({ err?: unknown; confirmationStatus?: string } | null)[] }).value;
      if (!Array.isArray(v) || v.length !== 1) return "open";
      if (v[0]) return v[0].confirmationStatus === "processed" ? "open" : v[0].err ? "failed" : "landed";
      return until > 0 && height > until ? "gone" : "open";
    } catch { return "open"; }
  }));
  return says.find((x) => x === "landed" || x === "failed") ?? (says.filter((x) => x === "gone").length > 1 ? "gone" : "open");
}
/** Relay's word on a transfer; for one paid on Solana that Relay has not seen, what Solana says of the payment beside it. */
export async function relayStatusOf(requestId: unknown, sol?: unknown): Promise<{ status: string; inTx?: string; outTx?: string; details?: string; sol?: SolPaid }> {
  const r = await relayStatus(requestId), s = sol as { sig?: unknown; until?: unknown } | null | undefined;
  if ((r.status !== "waiting" && r.status !== "unknown") || typeof s?.sig !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s.sig)) return r;
  return { ...r, sol: await solanaPaid(s.sig, Number(s.until) || 0) };
}

// ── app-fee balances + claim ─────────────────────────────────────────────────────────────────
// Relay accrues the platform's bridge app fee off-chain (not per-transaction, to save gas); the
// recipient (the "4444" wallet) withdraws it. These proxy Relay's app-fee endpoints so the owner
// dashboard can show the balance and claim it with one wallet signature, without leaving the app.
// No server auth needed: the claim returns a transaction only the owner's wallet can send.
const isEvmAddr = (s: unknown): s is string => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);

export interface RelayFeeBalanceOut { chainId: number; symbol: string; currency: string; decimals: number; amount: string; amountFormatted: string; amountUsd: number }
export async function relayFeeBalances(b: Record<string, unknown>): Promise<{ balances: RelayFeeBalanceOut[]; totalUsd: number; availableUsd: number }> {
  const wallet = String(b.wallet ?? "");
  if (!isEvmAddr(wallet)) throw bad("Connect an EVM wallet to read fee balances.");
  const r = await fetch(`${RELAY_API}/app-fees/${wallet.toLowerCase()}/balances`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(12_000) }).catch(() => null);
  const j = r ? ((await r.json().catch(() => null)) as { balances?: unknown[]; totalBalanceUsd?: number; availableBalanceUsd?: number } | null) : null;
  if (!r || !r.ok || !j) throw bad("Couldn't read Relay fee balances right now.", 502);
  const balances: RelayFeeBalanceOut[] = Array.isArray(j.balances) ? j.balances.map((x: any) => ({
    chainId: Number(x?.currency?.chainId), symbol: String(x?.currency?.symbol ?? "USDC"),
    currency: String(x?.currency?.address ?? ""), decimals: Number(x?.currency?.decimals ?? 6),
    amount: String(x?.amount ?? "0"), amountFormatted: String(x?.amountFormatted ?? "0"), amountUsd: Number(x?.amountUsd ?? 0),
  })).filter((x) => x.chainId > 0 && isEvmAddr(x.currency)) : [];
  return { balances, totalUsd: Number(j.totalBalanceUsd ?? 0), availableUsd: Number(j.availableBalanceUsd ?? 0) };
}

/** A claim authorization Relay wants signed: an EIP-191 message, then posted back with the signature. */
export interface RelayClaimSign { message: string; requestId: string }

export async function relayClaimFees(b: Record<string, unknown>): Promise<{ txs: { to: string; data: string; value: string; chainId: number }[]; signs: RelayClaimSign[] }> {
  const wallet = String(b.wallet ?? "");
  const chainId = Number(b.chainId);
  const currency = String(b.currency ?? "");
  const recipient = String(b.recipient ?? wallet);
  if (!isEvmAddr(wallet)) throw bad("Connect an EVM wallet to claim.");
  if (!isEvmAddr(recipient)) throw bad("The claim recipient must be an EVM address.");
  if (!isEvmAddr(currency)) throw bad("Bad currency address.");
  if (!(chainId > 0)) throw bad("Pick a chain to claim on.");
  const r = await fetch(`${RELAY_API}/app-fees/${wallet.toLowerCase()}/claim`, {
    method: "POST", cache: "no-store", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ chainId, currency, recipient }), signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  const j = r ? ((await r.json().catch(() => null)) as { steps?: { kind?: string; items?: { data?: { to?: string; data?: string; value?: string; chainId?: number; sign?: { signatureKind?: string; message?: string }; post?: { endpoint?: string; body?: { kind?: string; requestId?: string } } } }[] }[]; message?: string } | null) : null;
  if (!r || !j) throw bad("Couldn't reach Relay to build the claim.", 502);
  if (!r.ok) throw bad(j.message || "Relay refused the claim.", 400);
  // Relay answers a claim with steps: today one EIP-191 "authorize" signature (a 32-byte request id
  // the owner signs, then posted to /execute/permits), possibly {to,data,value,chainId} txs. Only the
  // claim permit endpoint is accepted, so a changed response can never route the signature elsewhere.
  const txs: { to: string; data: string; value: string; chainId: number }[] = [];
  const signs: RelayClaimSign[] = [];
  for (const s of j.steps ?? []) for (const it of s.items ?? []) {
    const d = it?.data;
    if (d?.sign) {
      const m = String(d.sign.message ?? ""), id = String(d.post?.body?.requestId ?? "");
      if (d.sign.signatureKind !== "eip191" || d.post?.endpoint !== "/execute/permits" || d.post?.body?.kind !== "claim" || !/^0x[0-9a-fA-F]{64}$/.test(id)) {
        throw bad("Relay asked for a claim signature this app doesn't recognise - nothing was signed.", 502);
      }
      signs.push({ message: m, requestId: id });
    } else if (d && isEvmAddr(d.to) && typeof d.data === "string" && /^0x[0-9a-fA-F]*$/.test(d.data)) {
      txs.push({ to: d.to, data: d.data, value: String(d.value ?? "0"), chainId: Number(d.chainId ?? chainId) });
    }
  }
  if (!txs.length && !signs.length) throw bad(j.message || "Nothing to claim on this chain.", 400);
  return { txs, signs };
}

/** Hand Relay the owner's signature over a claim request id (step 2 of a claim). */
export async function relaySubmitClaim(b: Record<string, unknown>): Promise<{ ok: true }> {
  const requestId = String(b.requestId ?? ""), signature = String(b.signature ?? "");
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId)) throw bad("Bad claim request id.");
  if (!/^0x[0-9a-fA-F]{130,}$/.test(signature) || signature.length > 4_000) throw bad("Bad claim signature.");
  const r = await fetch(`${RELAY_API}/execute/permits?signature=${signature}`, {
    method: "POST", cache: "no-store", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ kind: "claim", requestId }), signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!r) throw bad("Couldn't reach Relay to submit the claim.", 502);
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { message?: string } | null;
    throw bad(j?.message || `Relay refused the claim (${r.status}).`, 400);
  }
  return { ok: true };
}

export type { RelayTx };
