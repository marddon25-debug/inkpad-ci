"use client";
// Aptos BundleAdapter (lib/bundle/adapter.ts) on the UniPad Aptos launchpad (lib/chains.ts "aptos", devnet v3 today),
// over the existing Aptos clients (lib/move/aptosLaunchpad.ts, lib/move/aptosBundle.ts, lib/move/aptosWalletBundle.ts,
// lib/client/aptosWalletBundle.ts). The token is its fungible-asset metadata address.
//   - every wallet signs its OWN transactions with its in-tab Ed25519 key: all trades are built and signed first
//     (explicit sequence numbers), then submitted together; each is confirmed on its own
//   - one Aptos transaction calls one entry function, so the bundle fee cannot ride inside the trade: each wallet's fee
//     is ONE batch_transfer (platform + referrer together) at its next sequence number, pre-signed with the trade and
//     submitted only once that trade committed with success (a failed trade pays no fee)
//   - buys: fee = feeBps of the amount, out of it (the trade spends amount - fee); sells: feeBps of the quoted proceeds
//     at the worst landing order (aptosLegQuotes `worst`, before slippage)
//   - fee recipient: NEXT_PUBLIC_APTOS_FEE_RECIPIENT, else the launchpad's on-chain treasury (config view); neither =
//     fee-bearing actions refused
//   - fund: ONE batch_transfer from the connected wallet (bindAptosOwnerWallet): every wallet + the 0.5% fee legs
import type { Account as AptosAccount } from "@aptos-labs/ts-sdk";
import { bytesToHex, hexToBytes, sha256, type Hex } from "viem";
import type { BundleAdapter, BundleWallet, WalletBalances } from "@/lib/bundle/adapter";
import { APTOS_TRANSFER_GAS, APTOS_WALLET_GAS, aptosBatchTransferCall, aptosFeeLegs, aptosLegSequence, aptosNormalize, aptosSpec } from "@/lib/bundle/specs/aptos";
import { buyLegSplit, legTracker, sellLegFee } from "@/lib/bundle/specs/sui";
import { BUNDLE_FUND_FEE_BPS, feeAt } from "@/lib/bundleFund";
import { getChain } from "@/lib/chains";
import { aptosAddress, aptosAppFeeEntry, aptosCalls, aptosConfig, aptosMarket, confirmAptosTx, type AptosLaunchpadConfig } from "@/lib/move/aptosLaunchpad";
import { aptosMarketLive } from "@/lib/move/aptosBundle";
import { aptosLegQuotes } from "@/lib/move/aptosWalletBundle";
import { aptosBalances, aptosCheapestGasPrice, aptosRunError } from "@/lib/client/aptosWalletBundle";

const lpOf = (): AptosLaunchpadConfig => {
  const m = getChain("aptos").move;
  if (!m || m.vm !== "aptos" || !m.moduleAddress) throw new Error("The UniPad Aptos launchpad is not configured.");
  return { rpcUrl: m.rpcUrl, moduleAddress: m.moduleAddress, module: m.module, decimals: m.decimals, nativeDecimals: m.nativeDecimals, abi: m.aptosAbi ?? "v2", appFeeEntry: aptosAppFeeEntry(m) };
};
const ENV_RECIPIENT = (process.env.NEXT_PUBLIC_APTOS_FEE_RECIPIENT ?? "").trim();
const NO_RECIPIENT = "No Aptos fee wallet is configured and the launchpad treasury could not be read, so fee-bearing bundle actions are off on Aptos.";
const KEY_TAG = new TextEncoder().encode("unipad-aptos-bundle-v1");
const yieldToUi = () => new Promise<void>((r) => setTimeout(r, 0));

/** The bundle fee's destination: the configured Aptos fee wallet, else the launchpad treasury (config view). */
export async function aptosFeeRecipient(lp: AptosLaunchpadConfig): Promise<string | null> {
  const ok = (a: string) => { try { const n = aptosNormalize(a); return /^0x0+$/.test(n) ? null : n; } catch { return null; } };
  if (ENV_RECIPIENT && ok(ENV_RECIPIENT)) return ok(ENV_RECIPIENT);
  try { const c = await aptosConfig(lp); return ok(String((c as { treasury?: unknown }).treasury ?? "")); } catch { return null; }
}

/** Signs and submits an entry-function payload with the CONNECTED Aptos wallet (wallet adapter signAndSubmitTransaction). */
export type AptosOwnerSend = (payload: { function: `${string}::${string}::${string}`; functionArguments: unknown[] }) => Promise<{ hash: string }>;
let ownerSend: AptosOwnerSend | null = null;
export function bindAptosOwnerWallet(send: AptosOwnerSend | null): void { ownerSend = send; }

async function sdk() { return import("@aptos-labs/ts-sdk"); }
let clientMemo: { url: string; c: unknown } | null = null;
async function client(rpcUrl: string) {
  const s = await sdk();
  if (!clientMemo || clientMemo.url !== rpcUrl) clientMemo = { url: rpcUrl, c: new s.Aptos(new s.AptosConfig({ network: s.Network.CUSTOM, fullnode: rpcUrl })) };
  return { s, c: clientMemo.c as InstanceType<typeof s.Aptos> };
}
async function accountOf(w: BundleWallet): Promise<AptosAccount> {
  const { Account, Ed25519PrivateKey } = await sdk();
  return Account.fromPrivateKey({ privateKey: new Ed25519PrivateKey(w.secret, false) });
}
/** The account's next sequence number (0 for an account not created yet). */
async function nextSeq(rpcUrl: string, address: string): Promise<bigint> {
  const r = await fetch(`${rpcUrl.replace(/\/$/, "")}/accounts/${aptosAddress(address)}`, { signal: AbortSignal.timeout(8000) });
  if (r.status === 404) return 0n;
  if (!r.ok) throw new Error(r.status === 429 ? "The Aptos node is rate-limiting this network address. Wait a minute and try again." : `Aptos node answered ${r.status}`);
  return BigInt(String(((await r.json()) as { sequence_number?: string }).sequence_number ?? "0"));
}

type Payload = { function: `${string}::${string}::${string}`; functionArguments: unknown[]; typeArguments?: string[] };
interface SignedTx { tx: unknown; auth: unknown; hash: string }

async function signAt(rpcUrl: string, acct: AptosAccount, data: Payload, seq: bigint, gasUnitPrice: number, maxGasAmount: number): Promise<SignedTx> {
  const { s, c } = await client(rpcUrl);
  const tx = await c.transaction.build.simple({ sender: acct.accountAddress, data: data as never, // 10 minutes: the fee is pre-signed with the trade but submitted only after the trade confirms (the SDK default is 20 s)
    options: { gasUnitPrice, maxGasAmount, accountSequenceNumber: seq, expireTimestamp: Math.floor(Date.now() / 1000) + 600 } });
  const auth = c.transaction.sign({ signer: acct, transaction: tx });
  const hash = s.generateUserTransactionHash({ transaction: tx, senderAuthenticator: auth });
  return { tx, auth, hash };
}
async function submit(rpcUrl: string, st: SignedTx): Promise<string> {
  const { c } = await client(rpcUrl);
  const r = await c.transaction.submit.simple({ transaction: st.tx as never, senderAuthenticator: st.auth as never });
  return r.hash;
}
/** max_gas_amount from one simulation x1.5 (the cap the existing bundle uses when it cannot simulate). */
async function gasFor(rpcUrl: string, acct: AptosAccount, data: Payload, gasUnitPrice: number, fallback: number): Promise<number> {
  try {
    const { c } = await client(rpcUrl);
    const probe = await c.transaction.build.simple({ sender: acct.accountAddress, data: data as never, options: { gasUnitPrice, maxGasAmount: fallback } });
    const [sim] = await c.transaction.simulate.simple({ signerPublicKey: acct.publicKey, transaction: probe });
    if (sim?.success) return Math.max(APTOS_TRANSFER_GAS, Math.ceil(Number(sim.gas_used) * 2));
  } catch { /* keep the cap */ }
  return fallback;
}

export const aptosAdapter: BundleAdapter = {
  ...aptosSpec,

  async deriveWallets(seed, token, from, to) {
    const { Account, Ed25519PrivateKey } = await sdk();
    const s = hexToBytes(seed);
    const t = hexToBytes(aptosNormalize(token) as Hex);
    const out: BundleWallet[] = [];
    for (let i = from; i < to; i++) {
      const idx = new Uint8Array(4);
      new DataView(idx.buffer).setUint32(0, i, false);
      const buf = new Uint8Array(KEY_TAG.length + s.length + t.length + 4);
      buf.set(KEY_TAG, 0); buf.set(s, KEY_TAG.length); buf.set(t, KEY_TAG.length + s.length); buf.set(idx, KEY_TAG.length + s.length + t.length);
      const secret = bytesToHex(sha256(buf, "bytes"));
      const acct = Account.fromPrivateKey({ privateKey: new Ed25519PrivateKey(secret, false) });
      out.push({ address: aptosAddress(acct.accountAddress.toString()), secret });
      if ((i - from) % 12 === 11) await yieldToUi();
    }
    return out;
  },

  async resolveToken(input) {
    try {
      const lp = lpOf();
      const token = aptosNormalize(input);
      const m = await aptosMarket(lp, token);
      return { token, symbol: m.symbol, decimals: Number(m.decimals ?? lp.decimals) };
    } catch (e) {
      return { error: aptosRunError(e) || "That address is not a UniPad Aptos market." };
    }
  },

  async readBalances(token, wallets): Promise<WalletBalances[]> {
    const lp = lpOf();
    const r = await aptosBalances(lp.rpcUrl, aptosNormalize(token), wallets.map((a) => aptosNormalize(a))).catch(() => null);
    return wallets.map((address, i) => {
      const b = r?.[i];
      return b && b.apt !== null && b.token !== null ? { address, native: b.apt, quote: b.apt, tokens: b.token, ok: true } : { address, native: 0n, quote: 0n, tokens: 0n, ok: false };
    });
  },

  async trade(p) {
    const lp = lpOf();
    const token = aptosNormalize(p.token);
    const t = legTracker(p.legs.map((l) => l.wallet.address), p.onLeg);
    const recipient = p.feeBps > 0 ? await aptosFeeRecipient(lp) : null;
    if (p.feeBps > 0 && !recipient) { p.legs.forEach((_, i) => t.set(i, { phase: "skipped", note: NO_RECIPIENT })); return t.snapshot(); }
    const live = p.legs.map((l, i) => ({ ...l, i })).filter((l) => l.amount > 0n);
    p.legs.forEach((l, i) => { if (l.amount <= 0n) t.set(i, { phase: "skipped", note: "amount is 0" }); });
    if (!live.length) return t.snapshot();
    const [state, gasUnitPrice] = await Promise.all([aptosMarketLive(lp, token), aptosCheapestGasPrice(lp.rpcUrl)]);
    const splits = live.map((l) => (p.side === "buy" ? buyLegSplit(l.amount, p.feeBps) : { fee: 0n, trade: l.amount }));
    // appFeeBps 0: the bundle fee replaces the app fee on these legs
    const quotes = aptosLegQuotes(p.side, state, splits.map((s) => s.trade), p.slipBps ?? 300, 0n, 0);
    const exclude = p.legs.map((l) => l.wallet.address);
    const accts = await Promise.all(live.map((l) => accountOf(l.wallet)));
    const call = (k: number): Payload => (p.side === "buy" ? aptosCalls.buy(lp, token, splits[k].trade, quotes[k].min) : aptosCalls.sell(lp, token, splits[k].trade, quotes[k].min));
    const tradeGas = await gasFor(lp.rpcUrl, accts[0], call(0), gasUnitPrice, APTOS_TRANSFER_GAS);
    // build + sign every wallet's trade AND fee first (consecutive sequence numbers), then submit the trades together
    const signed = await Promise.all(live.map(async (l, k) => {
      if (quotes[k].min <= 0n) { t.set(l.i, { phase: "failed", note: "too small to trade at this slippage" }); return null; }
      try {
        const fee = p.side === "buy" ? splits[k].fee : sellLegFee(quotes[k].worst, p.feeBps);
        const feeCall = aptosBatchTransferCall(aptosFeeLegs(fee, recipient ?? "0x1", p.referrer, exclude));
        const seq = aptosLegSequence(await nextSeq(lp.rpcUrl, l.wallet.address));
        const trade = await signAt(lp.rpcUrl, accts[k], call(k), seq.trade, gasUnitPrice, tradeGas);
        const feeTx = feeCall ? await signAt(lp.rpcUrl, accts[k], feeCall, seq.fee, gasUnitPrice, APTOS_TRANSFER_GAS) : null;
        return { l, k, trade, feeTx, fee };
      } catch (e) { t.set(l.i, { phase: "failed", note: aptosRunError(e) }); return null; }
    }));
    await Promise.all(signed.map(async (s) => {
      if (!s) return;
      let hash = s.trade.hash;
      try {
        hash = await submit(lp.rpcUrl, s.trade);
        t.set(s.l.i, { phase: "sent", hash });
        await confirmAptosTx(lp.rpcUrl, hash);
      } catch (e) { t.set(s.l.i, { phase: "failed", hash, note: aptosRunError(e) }); return; }
      if (!s.feeTx) { t.set(s.l.i, { phase: "done", hash, note: p.side === "buy" ? "bought" : "sold" }); return; }
      try {
        const feeHash = await submit(lp.rpcUrl, s.feeTx);
        await confirmAptosTx(lp.rpcUrl, feeHash);
        t.set(s.l.i, { phase: "done", hash, note: `${p.side === "buy" ? "bought" : "sold"}; fee ${s.fee} octas paid in ${feeHash}` });
      } catch (e) {
        t.set(s.l.i, { phase: "done", hash, note: `${p.side === "buy" ? "bought" : "sold"}, but the fee transfer failed: ${aptosRunError(e)}` });
      }
    }));
    return t.snapshot();
  },

  async fund(p) {
    const lp = lpOf();
    const t = legTracker(p.legs.map((l) => l.wallet.address), p.onLeg);
    if (!ownerSend) { p.legs.forEach((_, i) => t.set(i, { phase: "skipped", note: "Connect an Aptos wallet to fund (the page binds it)." })); return t.snapshot(); }
    const recipient = await aptosFeeRecipient(lp);
    if (!recipient) { p.legs.forEach((_, i) => t.set(i, { phase: "skipped", note: NO_RECIPIENT })); return t.snapshot(); }
    const live = p.legs.map((l, i) => ({ l, i, c: l.amount > 0n ? l.amount + APTOS_WALLET_GAS : 0n })).filter((x) => x.c > 0n);
    p.legs.forEach((l, i) => { if (l.amount <= 0n) t.set(i, { phase: "skipped", note: "amount is 0" }); });
    if (!live.length) return t.snapshot();
    const fee = feeAt(live.reduce((a, x) => a + x.c, 0n), BUNDLE_FUND_FEE_BPS);
    const fees = aptosFeeLegs(fee, recipient, p.referrer, [p.owner, ...p.legs.map((l) => l.wallet.address)]);
    const call = aptosBatchTransferCall([...live.map((x) => ({ to: x.l.wallet.address, amount: x.c, note: "platform fee" as const })), ...fees])!;
    try {
      live.forEach((x) => t.set(x.i, { phase: "sent" }));
      const { hash } = await ownerSend(call);
      await confirmAptosTx(lp.rpcUrl, hash);
      live.forEach((x) => t.set(x.i, { phase: "done", hash, note: `funded ${x.c} octas (gas included) in one transaction from your wallet; fee ${fee} octas` }));
    } catch (e) {
      live.forEach((x) => t.set(x.i, { phase: "failed", note: aptosRunError(e) }));
    }
    return t.snapshot();
  },

  async sweep(p) {
    const lp = lpOf();
    const token = aptosNormalize(p.token);
    const to = aptosNormalize(p.to);
    const t = legTracker(p.wallets.map((w) => w.address), p.onLeg);
    const [bals, gasUnitPrice] = await Promise.all([aptosBalances(lp.rpcUrl, token, p.wallets.map((w) => aptosNormalize(w.address))), aptosCheapestGasPrice(lp.rpcUrl)]);
    // the destination is the owner (an existing account): no account creation, so tighter bounds than the fee transfer
    const TOKEN_GAS = 20_000, APT_GAS = 10_000;
    const signed = await Promise.all(p.wallets.map(async (w, i) => {
      const b = bals[i];
      if (!b || b.apt === null || b.token === null) { t.set(i, { phase: "failed", note: "balance couldn't be read - refresh and retry" }); return null; }
      try {
        const acct = await accountOf(w);
        let seq = await nextSeq(lp.rpcUrl, w.address);
        const txs: SignedTx[] = [];
        let gasLeft = 0n;
        if (b.token > 0n) {
          txs.push(await signAt(lp.rpcUrl, acct, { function: "0x1::primary_fungible_store::transfer", typeArguments: ["0x1::fungible_asset::Metadata"], functionArguments: [token, to, b.token.toString()] }, seq++, gasUnitPrice, TOKEN_GAS));
          gasLeft += BigInt(TOKEN_GAS * gasUnitPrice);
        }
        const aptOut = b.apt - gasLeft - BigInt(APT_GAS * gasUnitPrice);
        if (aptOut > 0n) txs.push(await signAt(lp.rpcUrl, acct, { function: "0x1::aptos_account::transfer", functionArguments: [to, aptOut.toString()] }, seq++, gasUnitPrice, APT_GAS));
        if (!txs.length) { t.set(i, { phase: "skipped", note: "nothing to sweep" }); return null; }
        return { i, txs };
      } catch (e) { t.set(i, { phase: "failed", note: aptosRunError(e) }); return null; }
    }));
    await Promise.all(signed.map(async (s) => {
      if (!s) return;
      const hashes: string[] = [];
      try {
        for (const st of s.txs) { const h = await submit(lp.rpcUrl, st); hashes.push(h); t.set(s.i, { phase: "sent", hash: h }); }
        for (const h of hashes) await confirmAptosTx(lp.rpcUrl, h);
        t.set(s.i, { phase: "done", hash: hashes[hashes.length - 1], note: hashes.length > 1 ? `tokens ${hashes[0]}, APT ${hashes[1]}` : undefined });
      } catch (e) { t.set(s.i, { phase: "failed", hash: hashes[hashes.length - 1], note: aptosRunError(e) }); }
    }));
    return t.snapshot();
  },
};
