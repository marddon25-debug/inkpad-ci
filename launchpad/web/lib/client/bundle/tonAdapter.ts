"use client";
// TON BundleAdapter (lib/bundle/adapter.ts) on the UniPad TON pad (lib/ton/config.ts, TON_BUNDLE_NET). The token is the
// CURVE address. Reads: /api/ton (op=market, op=config, op=balance) + toncenter jsonRPC for TON balances and seqnos.
//   - every bundle wallet is its own wallet v5r1 (key derived in the tab, never stored) and sends ONE external message
//     with its trade AND the fee transfers (platform + referrer); all are signed first, then sent together, paced at the
//     keyless toncenter budget (~1 request/s) with retries on 429
//   - buys: fee = feeBps of the amount, out of it (tonIn = amount - fee); sells: feeBps of the quoted proceeds at the
//     worst landing order, in the same message when the wallet's TON covers it, else as its next message once the
//     proceeds arrived (said in the leg note)
//   - fee recipient: the factory treasury (op=config); unreadable = fee-bearing actions refused
//   - fund: ONE TonConnect message into wallet 1 (the hub; TonConnect caps a request at 4 messages), which then pays
//     every other wallet and the 0.5% fee in one v5 external message
import { Address, beginCell, external, internal, storeMessage, SendMode, type Cell } from "@ton/core";
import { WalletContractV5R1 } from "@ton/ton";
import { keyPairFromSeed } from "@ton/crypto";
import type { TonConnectUI } from "@tonconnect/ui-react";
import { bytesToHex, hexToBytes, sha256, type Hex } from "viem";
import type { BundleAdapter, BundleWallet, WalletBalances } from "@/lib/bundle/adapter";
import { legTracker } from "@/lib/bundle/specs/sui";
import {
  TON_BUNDLE_NET, TON_JETTON_SWEEP_VALUE, TON_SELL_VALUE, TON_V5_MAX_MESSAGES, TON_WALLET_GAS, tonBuyMessages, tonFeeMessages,
  tonJettonTransferBody, tonNormalize, tonSellMessages, tonSpec, worstOrderMins, type TonOutMsg,
} from "@/lib/bundle/specs/ton";
import { BUNDLE_FUND_FEE_BPS, feeAt } from "@/lib/bundleFund";
import { kCutFor, quoteBuy, quoteSell } from "@/lib/ton/core";
import { tonSend } from "@/lib/client/tonTx";

const cfg = TON_BUNDLE_NET;
const testOnly = cfg.network === "testnet";
const NO_RECIPIENT = "The UniPad TON factory treasury could not be read, so fee-bearing bundle actions are off on TON. Try again in a moment.";
const KEY_TAG = new TextEncoder().encode("unipad-ton-bundle-v1");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const friendly = (a: Address, bounceable = false) => a.toString({ testOnly, bounceable });

// ── toncenter jsonRPC, paced (keyless: ~1 request/s) ───────────────────────────────────────────────────────────────
let lastAt = 0;
let tail: Promise<unknown> = Promise.resolve();
export async function toncenter<T>(method: string, params: Record<string, unknown>, url = cfg.toncenter): Promise<T> {
  const run = async (): Promise<T> => {
    for (let i = 0; ; i++) {
      const wait = lastAt + 1_100 - Date.now();
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
      let status = 0;
      try {
        const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }), signal: AbortSignal.timeout(10_000) });
        status = r.status;
        const j = (await r.json().catch(() => null)) as { ok?: boolean; result?: T; error?: string; code?: number } | null;
        if (r.ok && j?.ok !== false && j && "result" in j) return j.result as T;
        if (j?.code === 429) status = 429;
        if (!(status === 429 || status >= 500) || i >= 4) throw Object.assign(new Error(j?.error || `toncenter ${status}`), { status });
      } catch (e) {
        if ((e as { status?: number }).status && !((e as { status: number }).status === 429 || (e as { status: number }).status >= 500)) throw e;
        if (i >= 4) throw e;
      }
      await sleep(900 * (i + 1));
    }
  };
  const p = tail.then(run, run);
  tail = p.catch(() => undefined);
  return p;
}
const tonBalance = async (a: string) => BigInt(await toncenter<string>("getAddressBalance", { address: a }));
async function seqnoOf(a: string): Promise<number> {
  const r = await toncenter<{ exit_code: number; stack: [string, string][] }>("runGetMethod", { address: a, method: "seqno", stack: [] }).catch((e) => {
    if (/exit code|-13|not initialized|uninit/i.test(String((e as Error).message))) return { exit_code: -13, stack: [] };
    throw e;
  });
  if (r.exit_code !== 0 || !r.stack?.[0]) return 0;
  return Number(BigInt(r.stack[0][1]));
}

// ── /api/ton reads ─────────────────────────────────────────────────────────────────────────────────────────────────
type CurveJson = { minter: string; treasury: string; virtualTon: string; sold: string; tonReserve: string; tradeFeeBps: number; platformSupply: string; symbol: string; graduated: boolean };
async function api<T>(q: Record<string, string>): Promise<T> {
  const r = await fetch(`/api/ton?${new URLSearchParams({ chain: cfg.key, ...q })}`, { cache: "no-store" });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error((j as { error?: string } | null)?.error ?? `TON read failed (${r.status})`);
  return j as T;
}
const curveOf = (curve: string) => api<CurveJson>({ op: "market", curve });
export async function tonFeeRecipient(): Promise<string | null> {
  try { const c = await api<{ treasury: string }>({ op: "config" }); return c.treasury ? tonNormalize(c.treasury) : null; } catch { return null; }
}

// ── bundle wallets ─────────────────────────────────────────────────────────────────────────────────────────────────
export function tonWalletOf(secret: string) {
  const kp = keyPairFromSeed(Buffer.from(hexToBytes(secret as Hex)));
  const w = WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey, walletId: { networkGlobalId: testOnly ? -3 : -239 } } as never);
  return { kp, w };
}

/** One signed external message from a v5 wallet carrying `msgs` (deploys the wallet on its first message). `modes`: a send
 *  mode per message (default: each pays its own forward fee, errors ignored). */
export function tonExternal(secret: string, seqno: number, msgs: TonOutMsg[], modes?: number[]): { boc: Cell; hash: string } {
  if (!msgs.length || msgs.length > TON_V5_MAX_MESSAGES) throw new Error("A v5 wallet sends 1 to 255 messages at a time.");
  const { kp, w } = tonWalletOf(secret);
  const body = w.createRequest({
    seqno, secretKey: kp.secretKey, timeout: Math.floor(Date.now() / 1000) + 300,
    actions: msgs.map((m, k) => ({
      type: "sendMsg" as const,
      mode: modes?.[k] ?? SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS,
      outMsg: internal({ to: Address.parse(m.to), value: m.value, body: m.body ?? undefined, bounce: m.bounce }),
    })),
  });
  const boc = beginCell().store(storeMessage(external({ to: w.address, init: seqno === 0 ? w.init : undefined, body }))).endCell();
  return { boc, hash: boc.hash().toString("hex") };
}
async function sendExternal(boc: Cell): Promise<void> { await toncenter("sendBoc", { boc: boc.toBoc().toString("base64") }); }
/** Wait until the wallet's seqno passes `sent` (its external message was accepted and executed). */
async function landed(address: string, sent: number, timeoutMs = 90_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await seqnoOf(address).catch(() => -1)) > sent) return true;
    await sleep(2_000);
  }
  return false;
}
/** The transaction hash an external message produced (toncenter v3), or null when not indexed yet. */
async function txOfMessage(msgHash: string, tries = 2): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(4_000); // the v3 index trails the chain by a few seconds
    const h = await txOfMessageOnce(msgHash);
    if (h) return h;
  }
  return null;
}
async function txOfMessageOnce(msgHash: string): Promise<string | null> {
  try {
    const r = await fetch(`${cfg.toncenterV3}/transactionsByMessage?msg_hash=${msgHash}&direction=in&limit=1`, { signal: AbortSignal.timeout(8000) });
    const j = (await r.json()) as { transactions?: { hash: string }[] };
    const h = j.transactions?.[0]?.hash;
    return h ? Buffer.from(h, "base64").toString("hex") : null;
  } catch { return null; }
}

/** The Ton Connect UI the page uses for the owner's funding message. */
let ownerUi: TonConnectUI | null = null;
export function bindTonOwnerWallet(ui: TonConnectUI | null): void { ownerUi = ui; }

type Leg = { i: number; wallet: BundleWallet; address: string; seqno: number; msgs: TonOutMsg[]; boc: Cell; hash: string; note: string; later?: TonOutMsg[] };

/** Send every pre-signed leg (paced), then confirm each by its seqno; a deferred fee goes out after its proceeds. */
async function fire(legs: Leg[], t: ReturnType<typeof legTracker>) {
  for (const l of legs) {
    try { await sendExternal(l.boc); t.set(l.i, { phase: "sent", hash: l.hash }); }
    catch (e) { t.set(l.i, { phase: "failed", hash: l.hash, note: (e as Error).message }); l.seqno = -1; }
  }
  for (const l of legs) {
    if (l.seqno < 0) continue;
    if (!(await landed(l.address, l.seqno))) { t.set(l.i, { phase: "failed", hash: l.hash, note: "not seen on chain within 90 s - check the explorer before retrying" }); continue; }
    const tx = await txOfMessage(l.hash);
    let note = l.note + (tx ? "" : " (message hash; the transaction hash was not indexed yet)");
    if (l.later?.length) {
      const fee = l.later.reduce((a, m) => a + m.value, 0n);
      const t0 = Date.now();
      let bal = 0n;
      while (Date.now() - t0 < 60_000) { bal = await tonBalance(l.address).catch(() => 0n); if (bal > fee + 20_000_000n) break; await sleep(3_000); }
      try {
        const f = tonExternal(l.wallet.secret, l.seqno + 1, l.later);
        await sendExternal(f.boc);
        note += `; fee paid after the proceeds arrived (${f.hash})`;
      } catch (e) { note += `; the fee transfer failed: ${(e as Error).message}`; }
    }
    t.set(l.i, { phase: "done", hash: tx ?? l.hash, note });
  }
}

export const tonAdapter: BundleAdapter = {
  ...tonSpec,

  async deriveWallets(seed, token, from, to) {
    const s = hexToBytes(seed);
    const tok = Address.parse(token).hash;
    const out: BundleWallet[] = [];
    for (let i = from; i < to; i++) {
      const idx = new Uint8Array(4);
      new DataView(idx.buffer).setUint32(0, i, false);
      const buf = new Uint8Array(KEY_TAG.length + s.length + 32 + 4);
      buf.set(KEY_TAG, 0); buf.set(s, KEY_TAG.length); buf.set(tok, KEY_TAG.length + s.length); buf.set(idx, KEY_TAG.length + s.length + 32);
      const secret = bytesToHex(sha256(buf, "bytes"));
      out.push({ address: friendly(tonWalletOf(secret).w.address), secret });
      if ((i - from) % 8 === 7) await sleep(0);
    }
    return out;
  },

  async resolveToken(input) {
    try {
      const curve = tonNormalize(input);
      const c = await curveOf(friendly(Address.parse(curve), true));
      return { token: friendly(Address.parse(curve), true), symbol: c.symbol, decimals: 9, note: c.graduated ? "graduated: the curve no longer trades" : undefined };
    } catch (e) {
      return { error: (e as Error).message || "No UniPad TON curve at that address." };
    }
  },

  async readBalances(token, wallets): Promise<WalletBalances[]> {
    let minter: string;
    try { minter = (await curveOf(token)).minter; } catch { return wallets.map((address) => ({ address, native: 0n, quote: 0n, tokens: 0n, ok: false })); }
    const out: WalletBalances[] = [];
    for (const address of wallets) {
      try {
        const [ton, jet] = await Promise.all([tonBalance(address), api<{ balance: string }>({ op: "balance", minter, owner: address })]);
        out.push({ address, native: ton, quote: ton, tokens: BigInt(jet.balance), ok: true });
      } catch { out.push({ address, native: 0n, quote: 0n, tokens: 0n, ok: false }); }
    }
    return out;
  },

  async trade(p) {
    const t = legTracker(p.legs.map((l) => l.wallet.address), p.onLeg);
    const treasury = p.feeBps > 0 ? await tonFeeRecipient() : null;
    if (p.feeBps > 0 && !treasury) { p.legs.forEach((_, i) => t.set(i, { phase: "skipped", note: NO_RECIPIENT })); return t.snapshot(); }
    const curve = await curveOf(p.token);
    if (curve.graduated) { p.legs.forEach((_, i) => t.set(i, { phase: "skipped", note: "this curve graduated; trade it on STON.fi" })); return t.snapshot(); }
    const s0 = { virtualTon: BigInt(curve.virtualTon), sold: BigInt(curve.sold), tonReserve: BigInt(curve.tonReserve), tradeFeeBps: curve.tradeFeeBps, kCut: kCutFor(cfg.curveVersion, BigInt(curve.platformSupply)) };
    type S = typeof s0;
    const live = p.legs.map((l, i) => ({ ...l, i })).filter((l) => l.amount > 0n);
    p.legs.forEach((l, i) => { if (l.amount <= 0n) t.set(i, { phase: "skipped", note: "amount is 0" }); });
    const slip = p.slipBps ?? 300;
    const exclude = p.legs.map((l) => l.wallet.address);
    const deadline = Math.floor(Date.now() / 1000) + 600;
    const ref = (() => { try { return p.referrer ? tonNormalize(p.referrer) : null; } catch { return null; } })();
    const legs: Leg[] = [];
    if (p.side === "buy") {
      const net = live.map((l) => l.amount - (l.amount * BigInt(p.feeBps)) / 10_000n);
      const q = worstOrderMins<S>(s0, net, slip, (s, a) => quoteBuy(s, a).tokensOut, (s, a) => { const x = quoteBuy(s, a); return { ...s, sold: s.sold + x.tokensOut, tonReserve: s.tonReserve + x.tonUsed }; });
      for (const [k, l] of live.entries()) {
        if (q.min[k] <= 0n) { t.set(l.i, { phase: "failed", note: "too small to trade at this slippage" }); continue; }
        try {
          const address = friendly(Address.parse(l.wallet.address));
          const seqno = await seqnoOf(address);
          const { msgs, fee } = tonBuyMessages({ curve: p.token, amount: l.amount, feeBps: p.feeBps, minTokensOut: q.min[k], deadline, treasury: treasury ?? p.token, referrer: ref, exclude });
          const x = tonExternal(l.wallet.secret, seqno, msgs);
          legs.push({ i: l.i, wallet: l.wallet, address, seqno, msgs, ...x, note: `bought; fee ${fee} nanoTON in the same message` });
        } catch (e) { t.set(l.i, { phase: "failed", note: (e as Error).message }); }
      }
    } else {
      const q = worstOrderMins<S>(s0, live.map((l) => l.amount), slip, (s, a) => quoteSell(s, a).tonOut, (s, a) => { const x = quoteSell(s, a); return { ...s, sold: s.sold - a, tonReserve: s.tonReserve - x.gross }; });
      for (const [k, l] of live.entries()) {
        if (q.min[k] <= 0n) { t.set(l.i, { phase: "failed", note: "too small to sell at this slippage" }); continue; }
        try {
          const address = friendly(Address.parse(l.wallet.address));
          const [seqno, bal, jw] = [await seqnoOf(address), await tonBalance(address), await api<{ wallet: string }>({ op: "balance", minter: curve.minter, owner: address })];
          const { msgs, fee } = tonSellMessages({ jettonWallet: jw.wallet, curve: p.token, owner: address, amount: l.amount, minTonOut: q.min[k], quotedOut: q.worst[k], feeBps: p.feeBps, deadline, treasury: treasury ?? p.token, referrer: ref, exclude });
          const feeMsgs = msgs.slice(1);
          const inline = bal >= TON_SELL_VALUE + fee + 30_000_000n;
          const x = tonExternal(l.wallet.secret, seqno, inline ? msgs : msgs.slice(0, 1));
          legs.push({ i: l.i, wallet: l.wallet, address, seqno, msgs, ...x, note: inline ? `sold; fee ${fee} nanoTON in the same message` : `sold; fee ${fee} nanoTON`, later: inline ? undefined : feeMsgs });
        } catch (e) { t.set(l.i, { phase: "failed", note: (e as Error).message }); }
      }
    }
    await fire(legs, t);
    return t.snapshot();
  },

  async fund(p) {
    const t = legTracker(p.legs.map((l) => l.wallet.address), p.onLeg);
    if (!ownerUi) { p.legs.forEach((_, i) => t.set(i, { phase: "skipped", note: "Connect a TON wallet to fund (the page binds it)." })); return t.snapshot(); }
    const treasury = await tonFeeRecipient();
    if (!treasury) { p.legs.forEach((_, i) => t.set(i, { phase: "skipped", note: NO_RECIPIENT })); return t.snapshot(); }
    const live = p.legs.map((l, i) => ({ l, i, c: l.amount > 0n ? l.amount + TON_WALLET_GAS : 0n })).filter((x) => x.c > 0n);
    p.legs.forEach((l, i) => { if (l.amount <= 0n) t.set(i, { phase: "skipped", note: "amount is 0" }); });
    if (!live.length) return t.snapshot();
    const fee = feeAt(live.reduce((a, x) => a + x.c, 0n), BUNDLE_FUND_FEE_BPS);
    const hub = live[0];
    const outs: TonOutMsg[] = [
      ...live.slice(1).map((x) => ({ to: tonNormalize(x.l.wallet.address), value: x.c, body: null, bounce: false, note: "fund" })),
      ...tonFeeMessages(fee, treasury, p.referrer, [p.owner, ...p.legs.map((l) => l.wallet.address)]),
    ];
    const hubGas = 10_000_000n + 5_000_000n * BigInt(outs.length); // the hub's deploy + forward fees
    const total = live.reduce((a, x) => a + x.c, 0n) + fee + hubGas;
    const hubAddr = friendly(Address.parse(hub.l.wallet.address));
    try {
      const before = await tonBalance(hubAddr).catch(() => 0n);
      t.set(hub.i, { phase: "sent", note: `your wallet → wallet 1, ${total} nanoTON` });
      await tonSend(ownerUi, cfg, hubAddr, total, beginCell().endCell());
      const t0 = Date.now();
      while (Date.now() - t0 < 90_000 && (await tonBalance(hubAddr).catch(() => before)) <= before) await sleep(3_000);
      if ((await tonBalance(hubAddr).catch(() => before)) <= before) throw new Error("the deposit into wallet 1 was not seen within 90 s");
      if (!outs.length) { t.set(hub.i, { phase: "done", note: "funded" }); return t.snapshot(); }
      const seqno = await seqnoOf(hubAddr);
      const x = tonExternal(hub.l.wallet.secret, seqno, outs);
      await sendExternal(x.boc);
      live.slice(1).forEach((y) => t.set(y.i, { phase: "sent", hash: x.hash }));
      const ok = await landed(hubAddr, seqno);
      const tx = ok ? await txOfMessage(x.hash) : null;
      t.set(hub.i, { phase: "done", hash: tx ?? x.hash, note: `wallet 1 kept ${hub.c} nanoTON and paid the others and the ${fee} nanoTON fee` });
      live.slice(1).forEach((y) => t.set(y.i, ok ? { phase: "done", hash: tx ?? x.hash, note: `funded ${y.c} nanoTON (gas included) by wallet 1` } : { phase: "failed", hash: x.hash, note: "wallet 1's payout was not seen within 90 s; the funds are in wallet 1" }));
    } catch (e) {
      live.forEach((y) => { if (t.states[y.i].phase !== "done") t.set(y.i, { phase: "failed", note: (e as Error).message }); });
    }
    return t.snapshot();
  },

  async sweep(p) {
    const t = legTracker(p.wallets.map((w) => w.address), p.onLeg);
    const to = tonNormalize(p.to);
    let minter: string | null = null;
    try { minter = (await curveOf(p.token)).minter; } catch { /* TON only */ }
    const legs: Leg[] = [];
    for (const [i, w] of p.wallets.entries()) {
      try {
        const address = friendly(Address.parse(w.address));
        const bal = await tonBalance(address);
        const jet = minter ? await api<{ wallet: string; balance: string }>({ op: "balance", minter, owner: address }) : null;
        const msgs: TonOutMsg[] = [];
        if (jet && BigInt(jet.balance) > 0n) msgs.push({ to: tonNormalize(jet.wallet), value: TON_JETTON_SWEEP_VALUE, body: tonJettonTransferBody({ amount: BigInt(jet.balance), to, owner: address }), bounce: true, note: "tokens" });
        if (bal <= TON_JETTON_SWEEP_VALUE + 10_000_000n && !msgs.length) { t.set(i, { phase: "skipped", note: "nothing to sweep" }); continue; }
        // the rest of the balance, after the jetton transfer: mode 128 carries everything left
        msgs.push({ to, value: 0n, body: null, bounce: false, note: "TON" });
        const seqno = await seqnoOf(address);
        // the jetton transfer pays its own gas; the last message carries everything left (mode 128)
        const ext = tonExternal(w.secret, seqno, msgs, msgs.map((_, k) => (k === msgs.length - 1 ? SendMode.CARRY_ALL_REMAINING_BALANCE : SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS)));
        legs.push({ i, wallet: w, address, seqno, msgs, ...ext, note: "swept tokens and TON" });
      } catch (e) { t.set(i, { phase: "failed", note: (e as Error).message }); }
    }
    await fire(legs, t);
    return t.snapshot();
  },
};
