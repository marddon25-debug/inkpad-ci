import { NextResponse } from "next/server";
import { record, stats, leaderboard, bindTrader, markPaid, ownerSummary, referralTradeBps, referralBindMessages, bridgeReferralBps, publishReferralRoot, referralRoot, referralProof, poolAddress, setPoolAddress, referrerOf } from "@/lib/server/referrals";
import { readJsonCapped, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { bridgeFeeBps, bridgeFeeRecipient } from "@/lib/bridge/fee";
import { bridgeFeeWaived } from "@/lib/bridge/feeWaiver";
import { verifySignature } from "@/lib/server/verify";
import { burnFromReceiptLogs, isTxHash } from "@/lib/cctp";
import { laneByDomain, publicClientFor } from "@/lib/server/cctpRelayer";
import { TRADE_REFERRAL_PERCENT, referralOwnerMessage, REFERRAL_OWNER_SKEW_MS } from "@/lib/referralTrade";
import { isFeeOwner, PLATFORM_FEE_OWNER } from "@/lib/platformFees";
import { kickArcAttribution, runArcAttribution } from "@/lib/server/referralAttribution";
import { erc20Abi, verifyMessage } from "viem";
import { clientsFor } from "@/lib/server/client";
import { quoteUsdInfo } from "@/lib/server/prices";
import { bundleAttestMessage, feesPaid, NATIVE, referralShareUsd, type LogLike } from "@/lib/referralFee";
import { appFeeRecipientEvmOverride } from "@/lib/appFee";
import { BUNDLE_FEE_WALLET } from "@/lib/arcWalletBundle";

/** A bind signature over any of the accepted labels (lib/server/referrals.ts REFERRAL_LABELS), checked one by one. */
async function verifyBind(signer: string, trader: string, referrer: string, sig: unknown, chain: string | null): Promise<boolean> {
  for (const m of referralBindMessages(trader, referrer)) if (await verifySignature(signer, m, sig, chain)) return true;
  return false;
}

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

const isAddrStr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

// GET ?address=0x… → that referrer's stats (owed = bridge 20% + trade 20%, minus paid);
// GET ?top → leaderboard; GET ?scan=1 → advance the Arc trade-fee attribution reader (cron);
// else → { bps }.
export async function GET(req: Request) {
  const url = new URL(req.url);
  if (url.searchParams.has("scan")) {
    const r = await runArcAttribution();
    return NextResponse.json(r);
  }
  const address = url.searchParams.get("address");
  // Referral payout pool: the published root (what should be live on-chain), and a referrer's proof.
  if (url.searchParams.has("pool-addr")) return NextResponse.json({ address: await poolAddress() });
  if (url.searchParams.has("pool-root")) return NextResponse.json(await referralRoot());
  const proofFor = url.searchParams.get("pool-proof");
  if (proofFor) return NextResponse.json((await referralProof(proofFor)) ?? { cumulative: "0", proof: [], root: "0x" + "00".repeat(32), at: 0 });
  if (url.searchParams.has("top")) return NextResponse.json({ bps: referralTradeBps(), tradePercent: TRADE_REFERRAL_PERCENT, leaderboard: await leaderboard() });
  // who a trader is bound to (the bundle pays that referrer its share of each bundle fee on-chain)
  const of = url.searchParams.get("referrer-of");
  if (of) return NextResponse.json({ referrer: await referrerOf(of) });
  if (address) {
    // A viewer looking at their stats also nudges the on-chain attribution forward (fire-and-forget,
    // never blocks the response); a cron hitting ?scan keeps it current without any viewer.
    kickArcAttribution();
    // Return only a COUNT of referred traders - never the raw address list (privacy).
    const { referred, ...rest } = await stats(address);
    return NextResponse.json({ bps: referralTradeBps(), tradePercent: TRADE_REFERRAL_PERCENT, ...rest, referredCount: referred.length });
  }
  return NextResponse.json({ bps: referralTradeBps(), tradePercent: TRADE_REFERRAL_PERCENT });
}

/** Verify a trader signed the trader→referrer bind, then bind first-touch. The signature is the
 *  whole authorization: a bind carries no value (trade rewards are credited on-chain by the
 *  attribution reader), so there is nothing here for a stranger's public tx to mint. */
async function bindFromSignature(trader: string, refRaw: string, sig: unknown, chain: string | null): Promise<boolean> {
  if (!isAddrStr(refRaw)) return false;
  // Lowercase in: referralBindMessage checksums both halves itself and would THROW on a
  // mixed-case address with a wrong checksum. verifySignature is ERC-1271-aware.
  const ok = await verifyBind(trader.toLowerCase(), trader.toLowerCase(), refRaw.toLowerCase(), sig, chain);
  if (!ok) return false;
  await bindTrader(trader, refRaw);
  return true;
}

/** True when `sig` is the platform owner's signature over the referral payout message for `action`
 *  (+ `arg`), within the clock window. Fails closed. */
async function verifyOwner(action: "summary" | "mark-paid" | "publish-root" | "set-pool", at: unknown, arg: string, sig: unknown): Promise<boolean> {
  if (typeof at !== "number" || !Number.isFinite(at) || Math.abs(Date.now() - at) > REFERRAL_OWNER_SKEW_MS) return false;
  const owner = PLATFORM_FEE_OWNER;
  if (!isFeeOwner(owner)) return false;
  return verifySignature(owner, referralOwnerMessage(action, at, arg), sig, "arc-mainnet");
}

export async function POST(req: Request) {
  try {
    if (!rateLimit(`referral:${callerIp(req)}`, 30)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    const body = await readJsonCapped(req, 2048);

    // ── bind a trader to a referrer (shared, non-panel: fired once on wallet connect) ──
    if (body.action === "bind") {
      const trader = String(body.trader || "");
      if (!isAddrStr(trader)) return NextResponse.json({ ok: false, reason: "bad trader" });
      const bound = await bindFromSignature(trader, String(body.referrer || ""), body.sig, body.chain ? String(body.chain) : null);
      return NextResponse.json({ ok: bound });
    }

    // ── a completed bridge burn: referrer earns 20% of the live bridge fee (bridgeReferralBps: 22 bps of volume at 1.1%) ──
    if (body.action === "record-bridge") {
      // The amount is decoded from Circle's own DepositForBurn event, never this body: the reward
      // is value, so its size may not be the caller's word.
      const trader = String(body.trader || "");
      const txHash = String(body.txHash || "");
      const src = Number(body.src);
      if (!/^0x[0-9a-fA-F]{40}$/.test(trader) || !isTxHash(txHash)) return NextResponse.json({ ok: false, reason: "bad input" });
      const lane = laneByDomain(src);
      if (!lane) return NextResponse.json({ ok: false, reason: "bad chain" });
      let burned = 0;
      try {
        const rc = await publicClientFor(lane.id).getTransactionReceipt({ hash: txHash as `0x${string}` });
        if (rc.status !== "success" || rc.from.toLowerCase() !== trader.toLowerCase()) {
          return NextResponse.json({ ok: false, reason: "unverified burn" });
        }
        const burn = burnFromReceiptLogs(rc.logs as unknown as { address: string; topics: string[]; data: string }[]);
        if (!burn || burn.depositor.toLowerCase() !== trader.toLowerCase()) {
          return NextResponse.json({ ok: false, reason: "no burn by this wallet in that transaction" });
        }
        burned = Number(burn.amount) / 1e6; // USDC, 6 decimals, on every lane
        if (!(burned > 0)) return NextResponse.json({ ok: false, reason: "no burn volume" });
      } catch {
        return NextResponse.json({ ok: false, reason: "tx not found" });
      }
      // Same binding rule as trades: a referrer is only bound when the TRADER signed it.
      let refr: string | undefined;
      const raw = body.referrer ? String(body.referrer) : "";
      if (isAddrStr(raw)) {
        const ok = await verifyBind(trader.toLowerCase(), trader.toLowerCase(), raw.toLowerCase(), body.sig, null);
        if (ok) refr = raw;
      }
      // The owner's wallets bridge free (bridgeFeeWaived): no fee, so nothing to share with a referrer.
      if (bridgeFeeWaived(trader)) return NextResponse.json({ ok: false, reason: "no platform fee on this bridge" });
      const r = await record({ trader, referrer: refr, quoteSymbol: "USDC", volume: burned, txHash, bps: bridgeReferralBps() });
      return NextResponse.json(r);
    }

    // ── a Relay bridge (Solana <-> Arc and every other Relay route) ──
    // Verified against Relay's own record of the request: it must have succeeded and paid the platform's app
    // fee; the referee is the request's EVM user or EVM recipient; the reward is 20% of the fee Relay took.
    if (body.action === "record-relay") {
      const trader = String(body.trader || "");
      const requestId = String(body.requestId || "");
      if (!/^0x[0-9a-fA-F]{40}$/.test(trader) || !isTxHash(requestId)) return NextResponse.json({ ok: false, reason: "bad input" });
      // Relay retires /requests/v2 on 2026-11-24; v3 needs an API key (RELAY_API_KEY).
      const key = process.env.RELAY_API_KEY?.trim();
      const url = key ? `https://api.relay.link/requests/v3?id=${requestId}` : `https://api.relay.link/requests/v2?id=${requestId}`;
      const r = await fetch(url, { cache: "no-store", headers: key ? { "x-api-key": key } : {}, signal: AbortSignal.timeout(10_000) }).then((x) => x.json()).catch(() => null);
      const req = (r?.requests ?? [])[0] as { status?: string; user?: string; recipient?: string; data?: { appFees?: { recipient?: string; amountUsd?: string }[] } } | undefined;
      if (!req) return NextResponse.json({ ok: false, reason: "request not found yet" });
      if (req.status !== "success") return NextResponse.json({ ok: false, reason: `request ${req.status}` });
      const t = trader.toLowerCase();
      if (String(req.user).toLowerCase() !== t && String(req.recipient).toLowerCase() !== t) return NextResponse.json({ ok: false, reason: "not this wallet's bridge" });
      const fee = (req.data?.appFees ?? []).filter((f) => String(f.recipient).toLowerCase() === String(bridgeFeeRecipient() ?? "").toLowerCase())
        .reduce((sum, f) => sum + (Number(f.amountUsd) || 0), 0);
      if (!(fee > 0)) return NextResponse.json({ ok: false, reason: "no platform fee on this bridge" });
      let refr: string | undefined;
      const raw = body.referrer ? String(body.referrer) : "";
      if (isAddrStr(raw)) {
        const ok = await verifyBind(t, t, raw.toLowerCase(), body.sig, null);
        if (ok) refr = raw;
      }
      // record() pays volume × rate; the bridge rate is 20% of the fee rate, so volume = fee / fee-rate.
      const volume = (fee * 10_000) / Math.max(1, bridgeFeeBps());
      return NextResponse.json(await record({ trader, referrer: refr, quoteSymbol: "USDC", volume, txHash: requestId, bps: bridgeReferralBps() }));
    }

    // ── a product whose fee is not routed through PadFeeRouter: stocks on Robinhood Chain, Uni stocks
    //    on Arc, OTC fills, one-transaction bundles. The fee is read from the transaction's OWN logs
    //    (lib/referralFee.ts: transfers to the platform's fee wallets, Kyber's Fee event for a native
    //    fee); the trader must be its sender; mainnet chains only, so a testnet fill earns nothing.
    //    The referrer gets 20% of that fee, deduped per transaction like every other credit.
    if (body.action === "record-fee") {
      const trader = String(body.trader || "");
      const txHash = String(body.txHash || "");
      const chain = String(body.chain || "");
      const product = String(body.product || "");
      if (!isAddrStr(trader) || !isTxHash(txHash) || !["stock", "unistock", "otc", "bundle"].includes(product)) return NextResponse.json({ ok: false, reason: "bad input" });
      let c: ReturnType<typeof clientsFor>;
      try { c = clientsFor(chain); } catch { return NextResponse.json({ ok: false, reason: "bad chain" }); }
      if (!c.cfg.mainnet) return NextResponse.json({ ok: false, reason: "testnet: no referral credit" });
      let feeUsd = 0;
      try {
        const rc = await c.publicClient.getTransactionReceipt({ hash: txHash as `0x${string}` });
        // a one-tx bundle is SENT by one of the owner's bundle wallets: that wallet signs that it trades for `trader`
        const wallet = product === "bundle" && body.wallet ? String(body.wallet) : "";
        if (wallet) {
          if (!isAddrStr(wallet) || wallet.toLowerCase() === trader.toLowerCase()) return NextResponse.json({ ok: false, reason: "bad input" });
          const signed = await verifyMessage({ address: wallet as `0x${string}`, message: bundleAttestMessage(wallet, trader, txHash), signature: String(body.walletSig || "") as `0x${string}` }).catch(() => false);
          if (!signed) return NextResponse.json({ ok: false, reason: "unverified transaction" });
        }
        const sender = wallet || trader;
        if (rc.status !== "success" || rc.from.toLowerCase() !== sender.toLowerCase()) return NextResponse.json({ ok: false, reason: "unverified transaction" });
        const wallets = new Set([PLATFORM_FEE_OWNER, BUNDLE_FEE_WALLET, appFeeRecipientEvmOverride() ?? ""].filter(Boolean).map((a) => a.toLowerCase()));
        for (const f of feesPaid(rc.logs as unknown as LogLike[], wallets)) {
          const native = f.token === NATIVE;
          const [symbol, decimals] = native ? [c.cfg.nativeSymbol || "ETH", 18] : await Promise.all([
            c.publicClient.readContract({ address: f.token as `0x${string}`, abi: erc20Abi, functionName: "symbol" }).catch(() => ""),
            c.publicClient.readContract({ address: f.token as `0x${string}`, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
          ]);
          const sym = String(symbol).toUpperCase();
          const usd = /^(USDC|USDT|USDG|USDC\.E|DAI|PYUSD)$/.test(sym) ? 1 : await quoteUsdInfo(sym).then((q) => (q.live ? q.usd : 0)).catch(() => 0);
          feeUsd += (Number(f.amount) / 10 ** Number(decimals)) * usd;
        }
      } catch {
        return NextResponse.json({ ok: false, reason: "tx not found" });
      }
      if (!(feeUsd > 0)) return NextResponse.json({ ok: false, reason: "no platform fee in this transaction" });
      let refr: string | undefined;
      const raw = body.referrer ? String(body.referrer) : "";
      if (isAddrStr(raw)) {
        const ok = await verifyBind(trader.toLowerCase(), trader.toLowerCase(), raw.toLowerCase(), body.sig, null);
        if (ok) refr = raw;
      }
      return NextResponse.json(await record({ trader, referrer: refr, quoteSymbol: "USDC", volume: feeUsd, txHash, reward: referralShareUsd(feeUsd) }));
    }

    // ── a launchpad trade reported from the UI: BIND ONLY ──
    // Trades are no longer credited from this report. The referrer earns 20% of the app fee each
    // trade pays, and that fee is read on-chain from the PadFeeRouter's AppFeeTaken event
    // (lib/server/referralAttribution.ts) - so the client report only establishes the binding,
    // and a trade is never double-counted (once here, once on-chain). The trade panels are never
    // edited; this keeps working with the report they already send.
    if (body.action === "record") {
      const trader = String(body.trader || "");
      if (!isAddrStr(trader)) return NextResponse.json({ ok: false, reason: "bad trader" });
      const bound = await bindFromSignature(trader, String(body.referrer || ""), body.sig, body.chain ? String(body.chain) : null);
      // Nudge the on-chain reader so this trade's fee is attributed promptly.
      kickArcAttribution();
      return NextResponse.json({ ok: true, bound });
    }

    // ── OWNER payout view (gated by the platform-owner signature) ──
    if (body.action === "owner-summary") {
      if (!(await verifyOwner("summary", body.at, "", body.sig))) {
        return NextResponse.json({ error: "signature is not from the platform-owner wallet" }, { status: 403 });
      }
      return NextResponse.json({ ok: true, ...(await ownerSummary()) });
    }
    if (body.action === "pool-set-addr") {
      // Owner records the just-deployed pool address so the app uses it without a rebuild.
      const addr = String(body.address ?? "");
      if (!(await verifyOwner("set-pool", body.at, addr.toLowerCase(), body.sig))) {
        return NextResponse.json({ ok: false, reason: "owner signature required" }, { status: 403 });
      }
      return NextResponse.json(await setPoolAddress(addr));
    }
    if (body.action === "pool-publish") {
      // Owner rebuilds + publishes the Merkle snapshot; returns the root to set on-chain.
      if (!(await verifyOwner("publish-root", body.at, "", body.sig))) {
        return NextResponse.json({ ok: false, reason: "owner signature required" }, { status: 403 });
      }
      return NextResponse.json({ ok: true, ...(await publishReferralRoot()) });
    }
    if (body.action === "mark-paid") {
      const referrer = String(body.referrer || "");
      if (!isAddrStr(referrer)) return NextResponse.json({ error: "bad referrer" }, { status: 400 });
      if (!(await verifyOwner("mark-paid", body.at, referrer, body.sig))) {
        return NextResponse.json({ error: "signature is not from the platform-owner wallet" }, { status: 403 });
      }
      const r = await markPaid(referrer, PLATFORM_FEE_OWNER);
      return NextResponse.json(r);
    }

    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? "referral failed" }, { status: 500 });
  }
}
