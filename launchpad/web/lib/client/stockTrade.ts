"use client";
// Buying and selling tokenized stocks from the user's OWN wallet. Nothing is custodied and no key
// leaves the wallet: Robinhood Chain trades are KyberSwap routes the EVM wallet sends; Solana trades
// are Jupiter swaps the Solana wallet signs and sends.
//
// Every transaction is checked here before the wallet sees it: an EVM route must go to the one
// Kyber router (KYBER_ROUTER) with exactly the quoted input and value, from the connected account,
// and it is simulated from that account first - a token the issuer has paused, or an address it
// has blocked, fails here with nothing sent. A Solana swap must be paid by the connected account.
//
// THE APP FEE (lib/appFee.ts, 0.3% by default, set live by the owner) is taken in the SAME
// transaction as the trade and always in the ETH/USDG or SOL/USDC side, never in the stock:
//   Robinhood Chain  Kyber's own fee field: off the input on a buy, off the output on a sell, paid
//                    by the router to the platform wallet (the pad's feeRecipient(), or the
//                    operator override). The built calldata must name that wallet.
//   Solana           a plain transfer appended to Jupiter's swap (lib/stockSolanaTx.ts): a buy
//                    trades the input minus the fee; a sell pays the fee from its minimum proceeds.
// Fail closed: no fee wallet (or, for USDC on Solana, no USDC account at that wallet) = no fee,
// shown as such - never a fee to a guessed address.
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { getAccount, getPublicClient, readContract, sendTransaction, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { getWallets } from "@wallet-standard/app";
import type { WalletAccount } from "@wallet-standard/base";
import { wagmiConfig } from "@/lib/wagmi";
import { walletWriteGuard } from "@/lib/client/walletWriteGuard";
import { getHub } from "@/lib/client/wallets/hub";
import { KYBER_ROUTER, STOCK_CHAINS, stockFeeWalletSol, type PayAsset, type Stock } from "@/lib/stocks";
import { appFeeOf, getAppFeeBps, splitAppFee } from "@/lib/appFee";
import { appFeeWalletEvm } from "@/lib/client/appFeeEvm";
import { CHAINS } from "@/lib/chains";
import { associatedTokenAddress, buildSwapWithFee, parseLookupTable, WSOL, type JupSwapIxs, type SolFee } from "@/lib/stockSolanaTx";

export type Side = "buy" | "sell";
export const SLIPPAGE_BPS = 100;
const KYBER = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
const JUP = "https://lite-api.jup.ag/swap/v1";
const RH = STOCK_CHAINS.robinhood.chainId;

export interface StockQuote {
  chain: Stock["chain"];
  side: Side;
  inToken: string;
  outToken: string;
  amountIn: bigint;
  amountOut: bigint;
  minOut: bigint;
  impactPct: number | null;
  via: string;
  at: number;
  /** The app fee this trade pays (null = none), in the pay asset's units. On a Solana buy `amountIn`
   *  is the gross the user entered; the swap trades amountIn - fee.amount. */
  fee: { amount: bigint; bps: number; symbol: string; decimals: number; to: string; approx: boolean } | null;
  /** Kyber routeSummary or Jupiter quoteResponse, passed back unchanged to build the transaction. */
  raw: unknown;
}

export class TradeError extends Error {}

const pair = (stock: Stock, pay: PayAsset, side: Side) =>
  side === "buy" ? { inToken: pay.address, outToken: stock.address } : { inToken: stock.address, outToken: pay.address };

async function getJson(url: string, init?: RequestInit): Promise<any> {
  let r: Response;
  try {
    r = await fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new TradeError("The route service did not answer. Try again.");
  }
  if (r.status === 429) throw new TradeError("The route service is rate-limiting this browser. Wait a few seconds and try again.");
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new TradeError((j && (j.error || j.message)) ? String(j.error || j.message).slice(0, 160) : `Route request failed (${r.status}).`);
  return j;
}

// Where the fee goes, resolved once per session (a pad's feeRecipient() cannot change; a Solana
// wallet's USDC account, once it exists, stays).
let evmFeeTo: Promise<Address | null> | null = null;
function feeWalletRobinhood(): Promise<Address | null> {
  const pad = CHAINS.find((c) => c.key === "robinhood")?.contracts.launchpad;
  evmFeeTo ??= appFeeWalletEvm(RH, pad && isAddress(pad) ? (getAddress(pad) as Address) : null).then((a) => { if (!a) evmFeeTo = null; return a; });
  return evmFeeTo;
}
const solFeeReady = new Map<string, Promise<boolean>>();
/** Can the Solana fee wallet receive `mint`? SOL: the wallet exists (a transfer below the rent
 *  minimum to an empty account fails). USDC: its associated USDC account exists. */
function solFeeAccepts(to: string, mint: string): Promise<boolean> {
  const key = `${to}:${mint}`;
  let p = solFeeReady.get(key);
  if (!p) {
    p = (async () => {
      const acct = mint === WSOL ? to : await associatedTokenAddress(to, mint);
      const r = await solRpc<{ value: unknown }>("getAccountInfo", [acct, { encoding: "base64", commitment: "confirmed" }]);
      return !!r?.value;
    })().catch(() => false);
    p.then((ok) => { if (!ok) solFeeReady.delete(key); }); // re-check next time rather than pin a miss
    solFeeReady.set(key, p);
  }
  return p;
}

export async function quoteStock(stock: Stock, pay: PayAsset, side: Side, amountIn: bigint): Promise<StockQuote> {
  if (amountIn <= 0n) throw new TradeError("Enter an amount.");
  const { inToken, outToken } = pair(stock, pay, side);
  const bps = getAppFeeBps();
  if (stock.chain === "robinhood") {
    const to = bps > 0 ? await feeWalletRobinhood() : null;
    const feeQs = to ? `&feeAmount=${bps}&chargeFeeBy=${side === "buy" ? "currency_in" : "currency_out"}&isInBps=true&feeReceiver=${to}` : "";
    const j = await getJson(`${KYBER}/routes?tokenIn=${inToken}&tokenOut=${outToken}&amountIn=${amountIn}${feeQs}`, { headers: { "x-client-id": "unipad" } });
    const rs = j?.data?.routeSummary;
    if (j?.code !== 0 || !rs?.amountOut) throw new TradeError("KyberSwap found no route for this trade on Robinhood Chain.");
    if (getAddress(j.data.routerAddress) !== getAddress(KYBER_ROUTER)) throw new TradeError("The route points at an unexpected contract. Nothing was sent.");
    if (to && (String(rs.extraFee?.feeReceiver ?? "").toLowerCase() !== to.toLowerCase() || Number(rs.extraFee?.feeAmount) !== bps)) throw new TradeError("The route's fee doesn't match UniPad's. Nothing was sent.");
    const out = BigInt(rs.amountOut); // Kyber's amountOut is already net of a fee on the output
    const inUsd = Number(rs.amountInUsd), outUsd = Number(rs.amountOutUsd);
    const feeAmt = !to ? 0n : side === "buy" ? appFeeOf(amountIn, bps) : (out * BigInt(bps)) / BigInt(10_000 - bps);
    return {
      chain: "robinhood", side, inToken, outToken, amountIn, amountOut: out, minOut: (out * BigInt(10_000 - SLIPPAGE_BPS)) / 10_000n,
      // Impact compares value in with value out, so the fee is added back before comparing.
      impactPct: inUsd > 0 && outUsd > 0 ? Math.max(0, (1 - outUsd / (inUsd * (1 - (to ? bps : 0) / 10_000))) * 100) : null, via: "KyberSwap", at: Date.now(), raw: rs,
      fee: to ? { amount: feeAmt, bps, symbol: pay.symbol, decimals: pay.decimals, to, approx: side === "sell" } : null,
    };
  }
  const to = bps > 0 ? stockFeeWalletSol() : null;
  const feeMint = pay.address; // SOL (as wSOL) or USDC: the pay side, on both buy and sell
  const charge = !!to && (await solFeeAccepts(to, feeMint));
  // A buy trades the input minus the fee; a sell trades all of it and pays from the proceeds.
  const trade = charge && side === "buy" ? splitAppFee(amountIn, bps).net : amountIn;
  const j = await getJson(`${JUP}/quote?inputMint=${inToken}&outputMint=${outToken}&amount=${trade}&slippageBps=${SLIPPAGE_BPS}&restrictIntermediateTokens=true`);
  if (!j?.outAmount) throw new TradeError("Jupiter found no route for this trade.");
  const minOut = BigInt(j.otherAmountThreshold), out = BigInt(j.outAmount);
  const feeAmt = !charge ? 0n : side === "buy" ? amountIn - trade : appFeeOf(minOut, bps);
  return {
    chain: "solana", side, inToken, outToken, amountIn,
    // A sell's fee comes out of the proceeds: what the user is shown (and floored on) is net of it.
    amountOut: side === "sell" ? out - feeAmt : out, minOut: side === "sell" ? minOut - feeAmt : minOut,
    impactPct: Number.isFinite(Number(j.priceImpactPct)) ? Number(j.priceImpactPct) * 100 : null, via: "Jupiter", at: Date.now(), raw: j,
    fee: charge && to ? { amount: feeAmt, bps, symbol: pay.symbol, decimals: pay.decimals, to, approx: false } : null,
  };
}

// ── Robinhood Chain ─────────────────────────────────────────────────────────────────────────
const ERC20 = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "a", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;
const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

/** Reason text from a failed simulation, in words a holder can act on. */
function simReason(e: unknown): string {
  const m = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? "");
  if (/paused/i.test(m)) return "the issuer has paused this token";
  if (/block|denied|sanction|not allowed|restricted/i.test(m)) return "the issuer does not allow this address to hold or move the token";
  if (/insufficient|exceeds balance/i.test(m)) return "your balance does not cover it (including gas)";
  if (/return amount|slippage|min/i.test(m)) return "the price moved past your slippage limit";
  return m.slice(0, 140) || "it would revert";
}

async function sendEvm(q: StockQuote, onStage: (s: string) => void): Promise<string> {
  const acct = getAccount(wagmiConfig);
  if (!acct.address || !isAddress(acct.address)) throw new TradeError("Connect an EVM wallet first.");
  const user = getAddress(acct.address);
  if (acct.chainId !== RH) { onStage("Switch your wallet to Robinhood Chain…"); await switchChain(wagmiConfig, { chainId: RH, connector: acct.connector }); }
  const guard = walletWriteGuard(RH, user);
  const j = await getJson(`${KYBER}/route/build`, {
    method: "POST", headers: { "content-type": "application/json", "x-client-id": "unipad" },
    body: JSON.stringify({ routeSummary: q.raw, sender: user, recipient: user, slippageTolerance: SLIPPAGE_BPS, source: "unipad" }),
  });
  const d = j?.data;
  if (j?.code !== 0 || !d?.data) throw new TradeError("KyberSwap could not build this trade. Refresh the quote.");
  const nativeIn = q.inToken.toLowerCase() === NATIVE;
  // Belt and braces: the one router, the quoted input, value only when paying in ETH, and a
  // minimum out no lower than what was shown.
  if (getAddress(d.routerAddress) !== getAddress(KYBER_ROUTER)) throw new TradeError("The route points at an unexpected contract. Nothing was sent.");
  if (BigInt(d.amountIn) !== q.amountIn) throw new TradeError("The route's input doesn't match the quote. Nothing was sent.");
  if (BigInt(d.transactionValue ?? "0") !== (nativeIn ? q.amountIn : 0n)) throw new TradeError("The route's value doesn't match the quote. Nothing was sent.");
  if (BigInt(d.amountOut) < q.minOut) throw new TradeError("The price moved since the quote. Refresh it.");
  // The fee leg pays the platform wallet named in the quote, and only that wallet.
  if (q.fee && !String(d.data).toLowerCase().includes(q.fee.to.slice(2).toLowerCase())) throw new TradeError("The route doesn't pay UniPad's fee wallet. Nothing was sent.");
  const router = getAddress(KYBER_ROUTER) as Address;
  const owner = guard.binding.account;
  if (!nativeIn) {
    const token = getAddress(q.inToken) as Address;
    const have = (await readContract(wagmiConfig, { chainId: RH, address: token, abi: ERC20, functionName: "allowance", args: [owner, router] })) as bigint;
    if (have < q.amountIn) {
      onStage("Approve the exact amount in your wallet…");
      const h = await guard.run((b) => writeContract(wagmiConfig, { ...b, address: token, abi: ERC20, functionName: "approve", args: [router, q.amountIn] }));
      const r = await waitForTransactionReceipt(wagmiConfig, { chainId: RH, hash: h });
      if (r.status !== "success") throw new TradeError("The approval reverted. Nothing was traded.");
    }
  }
  const client = getPublicClient(wagmiConfig, { chainId: RH });
  if (!client) throw new TradeError("No Robinhood Chain RPC is configured.");
  onStage("Checking the trade on chain…");
  try {
    await client.call({ account: owner, to: router, data: d.data as Hex, value: nativeIn ? q.amountIn : 0n });
  } catch (e) {
    throw new TradeError(`This trade would fail: ${simReason(e)}. Nothing was sent.`);
  }
  onStage("Confirm the trade in your wallet…");
  const h = await guard.run((b) => sendTransaction(wagmiConfig, { ...b, to: router, data: d.data as Hex, value: nativeIn ? q.amountIn : 0n }));
  onStage("Waiting for Robinhood Chain…");
  const r = await waitForTransactionReceipt(wagmiConfig, { chainId: RH, hash: h });
  if (r.status !== "success") throw new TradeError(`The trade ${h} reverted. Nothing was traded.`);
  return h;
}

// ── Solana ──────────────────────────────────────────────────────────────────────────────────
type SolSend = { signAndSendTransaction: (...i: { account: WalletAccount; transaction: Uint8Array; chain: string }[]) => Promise<readonly { signature: Uint8Array }[]> };
const SOL_RPC = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];

async function solRpc<T>(method: string, params: unknown[]): Promise<T | null> {
  for (const url of SOL_RPC) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j = await r.json();
      if (j && "result" in j) return j.result as T;
    } catch { /* next */ }
  }
  return null;
}

async function sigStatus(sig: string): Promise<"ok" | "failed" | null> {
  for (const url of SOL_RPC) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [[sig], { searchTransactionHistory: true }] }) });
      const v = (await r.json())?.result?.value?.[0];
      if (v === undefined) continue;
      if (!v) return null;
      if (v.err) return "failed";
      return v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized" ? "ok" : null;
    } catch { /* next */ }
  }
  return null;
}

async function sendSolana(q: StockQuote, onStage: (s: string) => void): Promise<string> {
  const conn = getHub().conns.solana;
  if (!conn) throw new TradeError("Connect a Solana wallet first.");
  const w = getWallets().get().find((x) => x.name === conn.name && "solana:signAndSendTransaction" in x.features);
  if (!w) throw new TradeError(`${conn.name} can't send Solana transactions from this page.`);
  const account = w.accounts.find((a) => a.address === conn.address);
  if (!account) throw new TradeError(`${conn.name} isn't on the connected account any more. Reconnect it.`);
  let bytes: Uint8Array;
  if (!q.fee) {
    const j = await getJson(`${JUP}/swap`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ quoteResponse: q.raw, userPublicKey: conn.address, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
    });
    if (typeof j?.swapTransaction !== "string") throw new TradeError("Jupiter could not build this swap. Refresh the quote.");
    bytes = Uint8Array.from(atob(j.swapTransaction), (c) => c.charCodeAt(0));
  } else {
    // Jupiter's instructions + the fee transfer, compiled into one transaction here.
    const ixs = (await getJson(`${JUP}/swap-instructions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ quoteResponse: q.raw, userPublicKey: conn.address, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
    })) as JupSwapIxs & { error?: string };
    if (!ixs?.swapInstruction) throw new TradeError("Jupiter could not build this swap. Refresh the quote.");
    const alts = ixs.addressLookupTableAddresses ?? [];
    const [accs, bh] = await Promise.all([
      alts.length ? solRpc<{ value: ({ data: [string, string] } | null)[] }>("getMultipleAccounts", [alts, { encoding: "base64" }]) : Promise.resolve({ value: [] }),
      solRpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]),
    ]);
    if (!bh?.value || !accs || accs.value.some((a) => !a)) throw new TradeError("Couldn't reach Solana to build the swap. Try again.");
    const lookupTables = Object.fromEntries(alts.map((a, i) => [a, parseLookupTable(accs.value[i]!.data[0])]));
    const fee: SolFee = { mint: q.fee.symbol === "SOL" ? WSOL : (q.side === "buy" ? q.inToken : q.outToken), decimals: q.fee.decimals, amount: q.fee.amount, to: q.fee.to };
    try {
      bytes = await buildSwapWithFee({ user: conn.address, ixs, fee, blockhash: { blockhash: bh.value.blockhash, lastValidBlockHeight: BigInt(bh.value.lastValidBlockHeight) }, lookupTables });
    } catch (e) {
      throw new TradeError((e as Error).message || "Couldn't build the swap. Nothing was sent.");
    }
  }
  const { getTransactionDecoder, getCompiledTransactionMessageDecoder, getBase58Decoder } = await import("@solana/kit");
  const msg = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(bytes).messageBytes);
  if (msg.staticAccounts[0] !== conn.address) throw new TradeError("The swap isn't paid by your connected wallet. Nothing was sent.");
  onStage("Confirm the swap in your wallet…");
  const f = w.features["solana:signAndSendTransaction"] as SolSend;
  const [out] = await f.signAndSendTransaction({ account, transaction: bytes, chain: "solana:mainnet" });
  const sig = getBase58Decoder().decode(out.signature);
  onStage("Waiting for Solana…");
  for (let i = 0; i < 40; i++) {
    const s = await sigStatus(sig);
    if (s === "ok") return sig;
    if (s === "failed") throw new TradeError(`The swap ${sig.slice(0, 8)}… failed on chain. Nothing was traded.`);
    await new Promise((r) => setTimeout(r, 1500));
  }
  return sig; // sent; confirmation not seen yet - the balance refresh will show it
}

export async function executeStock(q: StockQuote, onStage: (s: string) => void): Promise<string> {
  if (Date.now() - q.at > 45_000) throw new TradeError("This quote is over 45 seconds old. Refresh it.");
  return q.chain === "robinhood" ? sendEvm(q, onStage) : sendSolana(q, onStage);
}

/** Decimal string → raw units; null when it isn't a positive number with at most `decimals` places. */
export function toRaw(v: string, decimals: number): bigint | null {
  const s = v.trim();
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return null;
  const [i, f = ""] = s.split(".");
  if (f.length > decimals) return null;
  const raw = BigInt((i || "0") + f.padEnd(decimals, "0"));
  return raw > 0n ? raw : null;
}

export function fromRaw(raw: bigint | string, decimals: number, max = 6): string {
  const v = typeof raw === "bigint" ? raw : BigInt(raw || "0");
  const base = 10n ** BigInt(decimals);
  const i = v / base, f = (v % base).toString().padStart(decimals, "0").slice(0, max).replace(/0+$/, "");
  return f ? `${i}.${f}` : `${i}`;
}
