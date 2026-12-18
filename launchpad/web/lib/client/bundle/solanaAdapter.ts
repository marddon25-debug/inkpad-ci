"use client";
// Solana's BundleAdapter (lib/bundle/adapter.ts). Venues, in order: pump.fun's bonding curve (v3), the coin's
// canonical PumpSwap SOL pool (v2), otherwise Jupiter (any other pool, cashback coins, coins priced in USDC). The
// pump builders are copytrade's (lib/copytrade/pumpTx.ts, simulated on mainnet); the math is lib/bundle/solanaPlan.ts.
//
// Every wallet signs its OWN transaction. All of a run's transactions are built and signed first, then fired together
// (Helius Sender's staked route with a 0.0005 SOL tip, plus two RPCs) so they land in the same slot or the next.
// The bundle fee (bundleFeeBps) is a System transfer to the platform's Solana wallet in the same transaction; the
// owner's referrer gets 20% of it as a second transfer in that transaction, never the owner or a bundle wallet.
import {
  createKeyPairFromPrivateKeyBytes, getAddressFromPublicKey, getBase58Decoder, getBase58Encoder, getBase64EncodedWireTransaction,
  getSignatureFromTransaction, signTransaction, address, AccountRole, type Address, type Instruction,
} from "@solana/kit";
import { getWallets } from "@wallet-standard/app";
import type { WalletAccount } from "@wallet-standard/base";
import type { Hex } from "viem";
import type { BundleAdapter, BundleWallet, LegResult, WalletBalances } from "@/lib/bundle/adapter";
import { solanaSpec } from "@/lib/bundle/specs/solana";
import {
  HUB_TRANSFERS_PER_TX, RENT_EXEMPT_MIN, SOL_LEG_PRIORITY, SOL_LEG_TIP, SOL_SIG_FEE, planPoolLegs, planSolanaFund, sellFee, buyFee, sweepLamports, type LegPlan,
} from "@/lib/bundle/solanaPlan";
import {
  AMM_GLOBAL_CONFIG, PUMP_GLOBAL, SENDER_TIP_ACCOUNTS, TOKEN_PROGRAM, ata, ammBuybackAtas, bondingCurvePda, buildCopyTx, canonicalPoolPda, closeAccount,
  computeUnitLimit, computeUnitPrice, createAtaIdempotent, parseAmmBuybacks, parseCurve, parseCurveBuybacks, parsePool, tokenProgramOf, transferSol, unitsFor,
  userVolumePda, type TradeLeg, type Venue,
} from "@/lib/copytrade/pumpTx";
import { PUMP_AMM_PROGRAM, PUMP_PROGRAM, TOKEN_2022_PROGRAM, WSOL_MINT } from "@/lib/copytrade/pumpEvents";
import { jupLeg, parseAlt, type JupLeg } from "@/lib/client/copytrade/jupiter";
import { stockFeeWalletSol } from "@/lib/stocks";
import { getHub } from "@/lib/client/wallets/hub";

const RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];
const SENDER = "https://sender.helius-rpc.com/fast?swqos_only=true";
const TOKEN_ACCOUNT_RENT = 2_039_280n;
const CONFIRM_MS = 75_000;

// ── RPC ────────────────────────────────────────────────────────────────────────────────────────────────────────────
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  let last: unknown = null;
  for (const url of RPCS) {
    try {
      const j = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8000) })).json();
      if (j?.error) { if (!last) last = new Error(j.error.message || JSON.stringify(j.error)); continue; }
      return j.result as T;
    } catch (e) { if (!last) last = e; }
  }
  throw last instanceof Error ? last : new Error(`${method} failed`);
}
type Acct = { owner: string; lamports: bigint; data: Uint8Array } | null;
async function accounts(addrs: string[], commitment = "confirmed"): Promise<Acct[]> {
  const out: Acct[] = [];
  for (let i = 0; i < addrs.length; i += 100) {
    const r = await rpc<{ value: ({ owner: string; lamports: number; data: [string, string] } | null)[] }>("getMultipleAccounts", [addrs.slice(i, i + 100), { encoding: "base64", commitment }]);
    for (const v of r.value) out.push(v ? { owner: v.owner, lamports: BigInt(v.lamports), data: Uint8Array.from(atob(v.data[0]), (c) => c.charCodeAt(0)) } : null);
  }
  return out;
}
const blockhash = async () => {
  const r = await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
  return { blockhash: r.value.blockhash, lastValidBlockHeight: BigInt(r.value.lastValidBlockHeight) };
};
const tokenAmount = (a: Acct) => (a && a.data.length >= 72 ? new DataView(a.data.buffer, a.data.byteOffset + 64, 8).getBigUint64(0, true) : 0n);
const b58 = getBase58Decoder();
const isTokenProgram = (o: string) => o === TOKEN_PROGRAM || o === TOKEN_2022_PROGRAM;

/** Fire one signed transaction everywhere at once (no await: the run fires all of them together). */
function broadcast(wire: string) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [wire, { encoding: "base64", skipPreflight: true, maxRetries: 0 }] });
  for (const url of [SENDER, ...RPCS]) void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body }).catch(() => {});
}

/** Run `fn` over `items`, `n` at a time, in order. */
async function pool<T, R>(items: readonly T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}

// ── wallets ──────────────────────────────────────────────────────────────────────────────────────────────────────
const TAG = new TextEncoder().encode("unipad-bundle-sol-v1");
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource));
const hexBytes = (h: string) => Uint8Array.from((h.replace(/^0x/, "").match(/../g) ?? []).map((x) => parseInt(x, 16)));
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const secretKey = (w: BundleWallet) => getBase58Encoder().encode(w.secret).slice(0, 32) as Uint8Array;
const signer = async (w: BundleWallet) => createKeyPairFromPrivateKeyBytes(secretKey(w), false);

// ── venue ────────────────────────────────────────────────────────────────────────────────────────────────────────
type Route =
  | { kind: "pool"; venue: Venue; reserves: { quote: bigint; base: bigint }; buybacks: string[]; program: string }
  | { kind: "jupiter"; why: string };
async function routeFor(mint: string, tp: string): Promise<Route> {
  const bc = await bondingCurvePda(mint);
  const pl = await canonicalPoolPda(mint);
  const [c, p, g, gc] = await accounts([bc, pl, PUMP_GLOBAL, AMM_GLOBAL_CONFIG]);
  const curve = c ? parseCurve(c.data) : null;
  if (curve && !curve.complete) {
    if (curve.cashback) return { kind: "jupiter", why: "cashback pump.fun coin" };
    if (curve.quoteMint !== WSOL_MINT) return { kind: "jupiter", why: "pump.fun coin priced in another coin" };
    const bbs = g ? parseCurveBuybacks(g.data) : [];
    if (!bbs.length) throw new Error("pump.fun's config could not be read; try again.");
    return { kind: "pool", program: PUMP_PROGRAM, venue: { kind: "curve", mint, tokenProgram: tp }, reserves: { quote: curve.virtualQuote, base: curve.virtualToken }, buybacks: bbs };
  }
  const info = p ? parsePool(pl, p.data) : null;
  if (info && !info.cashback && info.baseMint === mint && info.quoteMint === WSOL_MINT) {
    const [vb, vq] = await accounts([info.poolBase, info.poolQuote]);
    const bbs = gc ? await ammBuybackAtas(parseAmmBuybacks(gc.data)) : [];
    if (vb && vq && bbs.length) return { kind: "pool", program: PUMP_AMM_PROGRAM, venue: { kind: "amm", pool: pl, mint, tokenProgram: tp, poolBase: info.poolBase, poolQuote: info.poolQuote }, reserves: { quote: tokenAmount(vq) + info.virtualQuote, base: tokenAmount(vb) }, buybacks: bbs };
  }
  return { kind: "jupiter", why: curve?.complete ? "graduated off pump.fun" : "not a pump.fun coin" };
}

/** Lookup tables a Jupiter leg names but didn't send. */
async function altsOf(leg: JupLeg): Promise<Record<string, Address[]>> {
  const out = { ...leg.alts };
  const miss = leg.altKeys.filter((k) => !out[k]);
  if (miss.length) (await accounts(miss)).forEach((a, i) => { if (a) out[miss[i]] = parseAlt(a.data); });
  return out;
}

interface Prepared { i: number; wire: string; sig: string; lastValid: bigint }

/** Poll until every sent leg is confirmed, failed or expired. */
async function confirm(prep: Prepared[], states: LegResult[], emit: () => void) {
  const open = new Map(prep.map((p) => [p.sig, p]));
  const t0 = Date.now();
  while (open.size && Date.now() - t0 < CONFIRM_MS) {
    await new Promise((r) => setTimeout(r, 1500));
    const sigs = [...open.keys()];
    for (let k = 0; k < sigs.length; k += 200) {
      const part = sigs.slice(k, k + 200);
      let res: { value: ({ slot: number; err: unknown; confirmationStatus?: string } | null)[] };
      try { res = await rpc("getSignatureStatuses", [part, { searchTransactionHistory: false }]); } catch { continue; }
      part.forEach((s, j) => {
        const v = res.value[j];
        if (!v || !(v.err || v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) return;
        const p = open.get(s)!;
        open.delete(s);
        states[p.i] = { ...states[p.i], phase: v.err ? "failed" : "done", block: v.slot, note: v.err ? `failed on chain: ${JSON.stringify(v.err).slice(0, 120)}` : states[p.i].note };
      });
    }
    // Re-send what's still open (Sender and the RPCs drop rather than queue), until its blockhash expires.
    let height = 0n;
    try { height = BigInt(await rpc<number>("getBlockHeight", [{ commitment: "confirmed" }])); } catch { /* keep trying */ }
    for (const p of open.values()) {
      if (height && height > p.lastValid) { open.delete(p.sig); states[p.i] = { ...states[p.i], phase: "failed", note: "did not land before its blockhash expired" }; }
      else broadcast(p.wire);
    }
    emit();
  }
  for (const p of open.values()) states[p.i] = { ...states[p.i], phase: "failed", note: "no confirmation within 75 s (check the explorer link)" };
  emit();
}

/** Referrer that may be paid: not a bundle wallet, and an account that exists (a transfer to an empty account below
 *  rent is refused, which would fail the whole trade). */
async function usableReferrer(referrer: string | null | undefined, wallets: string[]): Promise<string | null> {
  if (!referrer || !solanaSpec.detect(referrer) || wallets.includes(referrer)) return null;
  try { const [a] = await accounts([referrer]); return a && a.lamports >= RENT_EXEMPT_MIN ? referrer : null; } catch { return null; }
}

async function sendOwn(prep: (Prepared | null)[], states: LegResult[], onLeg?: (s: LegResult[]) => void) {
  const emit = () => onLeg?.(states.map((s) => ({ ...s })));
  const ready = prep.filter((p): p is Prepared => !!p);
  for (const p of ready) { broadcast(p.wire); states[p.i] = { ...states[p.i], phase: "sent", hash: p.sig }; }
  emit();
  if (ready.length) await confirm(ready, states, emit);
  return states;
}

export const solanaAdapter: BundleAdapter = {
  ...solanaSpec,

  async deriveWallets(seed: Hex, token, from, to) {
    const base = cat(TAG, hexBytes(seed), new TextEncoder().encode(token));
    const out: BundleWallet[] = [];
    for (let i = from; i < to; i++) {
      const idx = new Uint8Array(4); new DataView(idx.buffer).setUint32(0, i, true);
      const priv = await sha256(cat(base, idx));
      const kp = await createKeyPairFromPrivateKeyBytes(priv, true);
      const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
      // 64-byte secret (private ‖ public) in base58: the format Phantom / Solflare / Backpack import.
      out.push({ address: await getAddressFromPublicKey(kp.publicKey), secret: b58.decode(cat(priv, pub)) });
      if ((i - from) % 16 === 15) await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
    }
    return out;
  },

  async resolveToken(input) {
    const a = input.trim();
    if (!solanaSpec.detect(a)) return { error: "That isn't a Solana address." };
    let acct: Acct;
    try { [acct] = await accounts([a]); } catch (e) { return { error: `Solana RPC unreachable: ${(e as Error).message}` }; }
    if (!acct) return { error: "Nothing at that address on Solana mainnet." };
    let mint = a, note: string | undefined;
    if (acct.owner === PUMP_AMM_PROGRAM) {
      const p = parsePool(a, acct.data);
      if (!p) return { error: "That PumpSwap account isn't a pool." };
      mint = p.baseMint === WSOL_MINT ? p.quoteMint : p.baseMint;
      note = "PumpSwap pool → its coin";
    } else if (acct.owner === PUMP_PROGRAM) {
      return { error: "That's a pump.fun bonding curve: paste the coin's own address (the one in pump.fun/coin/…)." };
    } else if (isTokenProgram(acct.owner) && acct.data.length >= 165 && !(acct.data.length > 165 && acct.data[165] === 1)) {
      mint = b58.decode(acct.data.subarray(0, 32));
      note = "token account → its coin";
    } else if (!isTokenProgram(acct.owner)) {
      return { error: "Not a coin or a PumpSwap pool. Paste the coin's mint address." };
    }
    const [m] = mint === a ? [acct] : await accounts([mint]);
    if (!m || !isTokenProgram(m.owner) || m.data.length < 82) return { error: "That address isn't a coin's mint." };
    let symbol = mint.slice(0, 4);
    try {
      const j = await (await fetch(`https://lite-api.jup.ag/tokens/v2/search?query=${mint}`, { signal: AbortSignal.timeout(4000) })).json();
      const hit = Array.isArray(j) ? j.find((t: { id?: string }) => t.id === mint) : null;
      if (hit?.symbol) symbol = String(hit.symbol).slice(0, 16);
    } catch { /* symbol stays the short address */ }
    return { token: mint, symbol, decimals: m.data[44], ...(note ? { note } : {}) };
  },

  async readBalances(token, wallets): Promise<WalletBalances[]> {
    let tp = TOKEN_PROGRAM;
    try { const [m] = await accounts([token]); if (m) tp = tokenProgramOf(m.owner); } catch { return wallets.map((address) => ({ address, native: 0n, quote: 0n, tokens: 0n, ok: false })); }
    const atas = await Promise.all(wallets.map((w) => ata(w, token, tp)));
    const out: WalletBalances[] = [];
    for (let i = 0; i < wallets.length; i += 50) {
      const ws = wallets.slice(i, i + 50);
      try {
        const r = await accounts([...ws, ...atas.slice(i, i + 50)]);
        ws.forEach((address, j) => { const sol = r[j]?.lamports ?? 0n; out.push({ address, native: sol, quote: sol, tokens: tokenAmount(r[ws.length + j]), ok: true }); });
      } catch { for (const address of ws) out.push({ address, native: 0n, quote: 0n, tokens: 0n, ok: false }); }
    }
    return out;
  },

  async trade(p) {
    const states: LegResult[] = p.legs.map((l) => ({ address: l.wallet.address, phase: "queued" }));
    const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
    const fail = (i: number, note: string, phase: LegResult["phase"] = "failed") => { states[i] = { ...states[i], phase, note }; };
    const feeWallet = stockFeeWalletSol();
    if (!feeWallet) { p.legs.forEach((_, i) => fail(i, "the platform's Solana fee wallet isn't configured", "skipped")); emit(); return states; }
    const addrs = p.legs.map((l) => l.wallet.address);
    const [mintAcct] = await accounts([p.token]);
    if (!mintAcct || !isTokenProgram(mintAcct.owner)) { p.legs.forEach((_, i) => fail(i, "that coin's mint was not found", "skipped")); emit(); return states; }
    const tp = tokenProgramOf(mintAcct.owner);
    const [route, ref, bh, userAtas] = await Promise.all([routeFor(p.token, tp), usableReferrer(p.referrer, addrs), blockhash(), Promise.all(addrs.map((w) => ata(w, p.token, tp)))]);
    const reads = await accounts([...addrs, ...userAtas]);
    const sol = addrs.map((_, i) => reads[i]?.lamports ?? 0n), held = addrs.map((_, i) => tokenAmount(reads[addrs.length + i]));

    // Sells never ask for more than the wallet holds; a whole-balance sell closes its token account (rent comes back).
    const amounts = p.legs.map((l, i) => (p.side === "sell" ? (l.amount > held[i] ? held[i] : l.amount) : l.amount));
    amounts.forEach((a, i) => {
      if (a <= 0n) fail(i, p.side === "sell" ? "no tokens to sell" : "no amount", "skipped");
      else if (p.side === "buy" && sol[i] < a + SOL_LEG_TIP + SOL_LEG_PRIORITY + SOL_SIG_FEE) fail(i, `needs ${Number(a + SOL_LEG_TIP + SOL_LEG_PRIORITY + SOL_SIG_FEE) / 1e9} SOL, holds ${Number(sol[i]) / 1e9}`, "skipped");
      else if (p.side === "sell" && sol[i] < SOL_LEG_TIP + SOL_LEG_PRIORITY + SOL_SIG_FEE) fail(i, "not enough SOL for the network fee and tip", "skipped");
    });
    const live = (i: number) => states[i].phase === "queued";
    const fees = (pl: { platform: bigint; referral: bigint }) => ({ appFee: pl.platform > 0n ? { to: feeWallet, lamports: pl.platform } : null, refFee: ref && pl.referral > 0n ? { to: ref, lamports: pl.referral } : null });
    const tip = () => ({ to: SENDER_TIP_ACCOUNTS[Math.floor(Math.random() * SENDER_TIP_ACCOUNTS.length)], lamports: SOL_LEG_TIP });

    let builds: ((() => Promise<Awaited<ReturnType<typeof buildCopyTx>>>) | null)[];
    if (route.kind === "pool") {
      const plans: LegPlan[] = planPoolLegs({ side: p.side, amounts: amounts.map((a, i) => (live(i) ? a : 0n)), reserves: route.reserves, slipBps: p.slipBps, feeBps: p.feeBps, hasReferrer: !!ref });
      const uvas = await accounts(await Promise.all(addrs.map((w) => userVolumePda(route.program, w))));
      builds = p.legs.map((l, i) => {
        if (!live(i)) return null;
        const pl = plans[i];
        const leg: TradeLeg = { user: l.wallet.address, venue: route.venue, side: p.side, amountIn: pl.amountIn, minOut: pl.minOut, closeBase: p.side === "sell" && pl.amountIn === held[i], initVolume: !uvas[i], buyback: route.buybacks[Math.floor(Math.random() * route.buybacks.length)] };
        return () => buildCopyTx({ leg, blockhash: bh, computeUnits: unitsFor(leg) + 10_000, priorityLamports: SOL_LEG_PRIORITY, tip: tip(), ...fees(pl) });
      });
    } else {
      // Jupiter: one quote per wallet (each is its own user), 4 at a time to stay inside the free API's rate.
      const slip = p.slipBps ?? 1_500;
      builds = await pool(p.legs, 4, async (l, i) => {
        if (!live(i)) return null;
        const user = l.wallet.address;
        try {
          if (p.side === "buy") {
            const f = buyFee(amounts[i], p.feeBps, !!ref);
            const j = await jupLeg(WSOL_MINT, p.token, f.net, slip, user);
            const alts = await altsOf(j);
            return () => buildCopyTx({ leg: undefined as unknown as TradeLeg, legs: [], payer: user, pre: j.ixs, alts, blockhash: bh, computeUnits: j.units + 30_000, priorityLamports: SOL_LEG_PRIORITY, tip: tip(), ...fees(f) });
          }
          const j = await jupLeg(p.token, WSOL_MINT, amounts[i], slip, user);
          const f = sellFee(j.minOut, p.feeBps, !!ref);
          const alts = await altsOf(j);
          return () => buildCopyTx({ leg: undefined as unknown as TradeLeg, legs: [], payer: user, pre: j.ixs, alts, blockhash: bh, computeUnits: j.units + 30_000, priorityLamports: SOL_LEG_PRIORITY, tip: tip(), ...fees(f) });
        } catch (e) { fail(i, `Jupiter (${route.why}): ${(e as Error).message}`); return null; }
      });
    }
    emit();

    // Sign everything first, then fire together.
    const prep = await pool(p.legs, 8, async (l, i): Promise<Prepared | null> => {
      const b = builds[i];
      if (!b || !live(i)) return null;
      try {
        const signed = await signTransaction([await signer(l.wallet)], await b());
        return { i, wire: getBase64EncodedWireTransaction(signed), sig: getSignatureFromTransaction(signed), lastValid: bh.lastValidBlockHeight };
      } catch (e) { fail(i, `could not build: ${(e as Error).message}`); return null; }
    });
    return sendOwn(prep, states, p.onLeg);
  },

  async fund(p) {
    const states: LegResult[] = p.legs.map((l) => ({ address: l.wallet.address, phase: "queued" }));
    const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
    const feeWallet = stockFeeWalletSol();
    if (!feeWallet) throw new Error("The platform's Solana fee wallet isn't configured.");
    const conn = getHub().conns.solana;
    if (!conn || conn.address !== p.owner) throw new Error("Connect the Solana wallet you're funding from first.");
    const w = getWallets().get().find((x) => x.name === conn.name && "solana:signAndSendTransaction" in x.features);
    const account = w?.accounts.find((a) => a.address === conn.address);
    if (!w || !account) throw new Error(`${conn.name} can't send Solana transactions from this page.`);
    if (!p.legs.length) return states;
    const hub = p.legs[0].wallet;
    const ref = await usableReferrer(p.referrer, [p.owner, ...p.legs.map((l) => l.wallet.address)]);
    const plan = planSolanaFund(p.legs.map((l) => l.amount), !!ref);

    // 1. The owner's one signature: everything into the hub (wallet #0).
    const bh = await blockhash();
    const { pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, compileTransaction, getTransactionEncoder } = await import("@solana/kit");
    const msg = (payer: string, ixs: Instruction[], h = bh) => pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(payer), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: h.blockhash as never, lastValidBlockHeight: h.lastValidBlockHeight }, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    const bytes = new Uint8Array(getTransactionEncoder().encode(compileTransaction(msg(p.owner, [transferSol(p.owner, hub.address, plan.total)]))));
    const f = w.features["solana:signAndSendTransaction"] as { signAndSendTransaction: (...i: { account: WalletAccount; transaction: Uint8Array; chain: string }[]) => Promise<readonly { signature: Uint8Array }[]> };
    const [out] = await f.signAndSendTransaction({ account, transaction: bytes, chain: "solana:mainnet" });
    const inSig = b58.decode(out.signature);
    states[0] = { ...states[0], phase: "sent", hash: inSig, note: `${Number(plan.total) / 1e9} SOL into wallet #1 (fee ${Number(plan.fee) / 1e9} SOL)` };
    emit();
    const into: LegResult[] = [{ address: hub.address, phase: "sent", hash: inSig }];
    await confirm([{ i: 0, wire: "", sig: inSig, lastValid: bh.lastValidBlockHeight }], into, () => {});
    if (into[0].phase !== "done") { states[0] = { ...states[0], ...into[0] }; states.forEach((s, i) => { if (i) states[i] = { ...s, phase: "skipped", note: "the funding transfer didn't land" }; }); emit(); return states; }
    states[0] = { ...states[0], phase: "done", block: into[0].block };
    emit();

    // 2. The hub pays the fee and every other wallet, HUB_TRANSFERS_PER_TX per transaction.
    const pays: { i: number | null; to: string; lamports: bigint }[] = [];
    if (plan.platform > 0n) pays.push({ i: null, to: feeWallet, lamports: plan.platform });
    if (ref && plan.referral > 0n) pays.push({ i: null, to: ref, lamports: plan.referral });
    p.legs.forEach((l, i) => { if (i && plan.credit[i] > 0n) pays.push({ i, to: l.wallet.address, lamports: plan.credit[i] }); else if (i) states[i] = { ...states[i], phase: "skipped", note: "no amount" }; });
    const keys = await signer(hub);
    const bh2 = await blockhash();
    const prep: Prepared[] = [];
    const legOf = new Map<number, number[]>();
    for (let k = 0; k < pays.length; k += HUB_TRANSFERS_PER_TX) {
      const part = pays.slice(k, k + HUB_TRANSFERS_PER_TX);
      const price = (SOL_LEG_PRIORITY * 1_000_000n) / 20_000n;
      const ixs = [computeUnitLimit(20_000), computeUnitPrice(price), ...part.map((x) => transferSol(hub.address, x.to, x.lamports))];
      const signed = await signTransaction([keys], compileTransaction(msg(hub.address, ixs, bh2)));
      const n = prep.length;
      prep.push({ i: n, wire: getBase64EncodedWireTransaction(signed), sig: getSignatureFromTransaction(signed), lastValid: bh2.lastValidBlockHeight });
      legOf.set(n, part.flatMap((x) => (x.i === null ? [] : [x.i])));
    }
    const batch: LegResult[] = prep.map((x) => ({ address: hub.address, phase: "queued" }));
    for (const x of prep) { broadcast(x.wire); for (const i of legOf.get(x.i)!) states[i] = { ...states[i], phase: "sent", hash: x.sig }; }
    emit();
    await confirm(prep, batch, () => {
      batch.forEach((b, n) => { for (const i of legOf.get(n)!) if (b.phase === "done" || b.phase === "failed") states[i] = { ...states[i], phase: b.phase, block: b.block, note: b.note }; });
      emit();
    });
    return states;
  },

  async sweep(p) {
    const states: LegResult[] = p.wallets.map((w) => ({ address: w.address, phase: "queued" }));
    const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
    const [m] = await accounts([p.token]);
    const tp = m ? tokenProgramOf(m.owner) : TOKEN_PROGRAM;
    const decimals = m ? m.data[44] : 0;
    const destAta = await ata(p.to, p.token, tp);
    const srcAtas = await Promise.all(p.wallets.map((w) => ata(w.address, p.token, tp)));
    const r = await accounts([destAta, ...p.wallets.map((w) => w.address), ...srcAtas]);
    let destExists = !!r[0];
    const n = p.wallets.length;
    const lam = (i: number) => r[1 + i]?.lamports ?? 0n, src = (i: number) => r[1 + n + i];

    const build = async (i: number, bh: { blockhash: string; lastValidBlockHeight: bigint }, createDest: boolean): Promise<Prepared | null> => {
      const w = p.wallets[i], a = src(i), tokens = tokenAmount(a);
      // 50k units at 400k µlamports = exactly SOL_LEG_PRIORITY: the wallet must end at exactly 0 (dust below rent is refused).
      const ixs: Instruction[] = [computeUnitLimit(50_000), computeUnitPrice((SOL_LEG_PRIORITY * 1_000_000n) / 50_000n)];
      if (a) {
        if (tokens > 0n) {
          if (createDest) ixs.push(createAtaIdempotent(w.address, destAta, p.to, p.token, tp));
          ixs.push(transferChecked(srcAtas[i], p.token, destAta, w.address, tokens, decimals, tp));
        }
        ixs.push(closeAccount(srcAtas[i], w.address, tp));
      }
      const solOut = sweepLamports({ lamports: lam(i), rentBack: a ? a.lamports : 0n, destAtaRent: a && tokens > 0n && createDest ? TOKEN_ACCOUNT_RENT : 0n, priority: SOL_LEG_PRIORITY });
      if (solOut > 0n) ixs.push(transferSol(w.address, p.to, solOut));
      if (ixs.length === 2) { states[i] = { ...states[i], phase: "skipped", note: "empty" }; return null; }
      const { pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, compileTransaction } = await import("@solana/kit");
      const msg = pipe(createTransactionMessage({ version: 0 }), (x) => setTransactionMessageFeePayer(address(w.address), x),
        (x) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash as never, lastValidBlockHeight: bh.lastValidBlockHeight }, x), (x) => appendTransactionMessageInstructions(ixs, x));
      const signed = await signTransaction([await signer(w)], compileTransaction(msg));
      return { i, wire: getBase64EncodedWireTransaction(signed), sig: getSignatureFromTransaction(signed), lastValid: bh.lastValidBlockHeight };
    };

    // The destination's token account: the first wallet with tokens creates it alone, then everyone else goes together.
    const first = !destExists ? p.wallets.findIndex((_, i) => tokenAmount(src(i)) > 0n) : -1;
    if (first >= 0) {
      const one = await build(first, await blockhash(), true);
      await sendOwn([one], states, p.onLeg);
      destExists = states[first].phase === "done";
      if (!destExists) { states.forEach((s, i) => { if (i !== first && s.phase === "queued") states[i] = { ...s, phase: "skipped", note: "the destination's token account could not be created" }; }); emit(); return states; }
    }
    const bh = await blockhash();
    const prep = await pool(p.wallets, 8, async (_, i) => (i === first || states[i].phase !== "queued" ? null : build(i, bh, false).catch((e) => { states[i] = { ...states[i], phase: "failed", note: String((e as Error).message) }; return null; })));
    return sendOwn(prep, states, p.onLeg);
  },
};

/** SPL Token TransferChecked (12): source, mint, destination, owner (signer). */
function transferChecked(source: string, mint: string, dest: string, owner: string, amount: bigint, decimals: number, tokenProgram: string): Instruction {
  const d = new Uint8Array(10); d[0] = 12; new DataView(d.buffer).setBigUint64(1, amount, true); d[9] = decimals;
  return {
    programAddress: address(tokenProgram),
    accounts: [{ address: address(source), role: AccountRole.WRITABLE }, { address: address(mint), role: AccountRole.READONLY }, { address: address(dest), role: AccountRole.WRITABLE }, { address: address(owner), role: AccountRole.READONLY_SIGNER }],
    data: d,
  };
}
