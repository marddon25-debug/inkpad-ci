"use client";
// The UniPad NEAR launch form (/near/create?chain=near-testnet). Every input is checked with the
// contract's own rules before the wallet opens (lib/near/padNear.ts mirrors validate.rs on
// UTF-8 bytes), the attachment is the factory's own creation_cost(...).total, the creation fee
// the creator saw is passed as max_create_fee, and the opening buy's minimum comes from the same
// curve math the market runs. The result is read from the transaction's own logs: `launch` means
// live, `create_failed` means the batch was rolled back and the refund waits in the factory.
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { nearExplorerUrl, type NearConfig } from "@/lib/chains";
import {
  ABS_MIN_VIRTUAL_NEAR, MAX_ALLOWLIST_LEN, MAX_DESCRIPTION_LEN, MAX_NAME_LEN, MAX_SYMBOL_LEN, MAX_VIRTUAL_NEAR, TOTAL_SUPPLY,
  createTokenTx, curveRaise, devBuyTokens, expectedTokenAccount, explainNearError, formatNear, formatUnits, metadataProblem, outcomeLogs, outcomeValue,
  parseUnits, priceNear, readCreationCost, readFactoryConfig, readFtBalance, readMarketOf, readRefundOf, rulesProblem, validUrl, withSlippage, withdrawRefundTx,
  HOLDER_STORAGE_DEPOSIT, isAccountId, nearFees, feeDisclosure, feeOn, shareDisclosure, allocDisclosure, supplySplit,
  type NearCreationCost, type NearFactoryConfig, type NearLaunchRules, type NearTokenMeta,
} from "@/lib/near/padNear";
import { parseEventLogs } from "@/lib/near/events";
import { useNearBalance, useNearWallet } from "@/lib/near/wallet";
import { useNativeUsd, usd, liveUsd, UsdNativeField } from "@/components/dev/devUi";
import { NativePairing } from "@/components/PairingPicker";
import { NearAccountBar, NearChainTabs, NearConnectList, NearSpinner, pct } from "./NearWallet";
import { iconSrc } from "./NearFeed";
import { BundleWallets, type BundleProjection } from "@/components/bundle/BundleWallets";
import { initialProgress, planBundle, runBundleChunks, supplyShares, type BundleWallet, type ChunkProgress } from "@/lib/bundle/plan";
import { NEAR_BUNDLE_CAPACITY, NEAR_CHUNK_FEE, NEAR_CHUNK_GAS_HOLD, execDeliveryChunk, launchBundleQuote, proRata, recipientsProblem } from "@/lib/near/bundle";
import { newNearBurner } from "@/lib/near/burner";
import { APP_SWAP_FEE_LABEL } from "@/lib/appFee";
import { atomicAppFeeBps, bulkAppFee, nearFeeRecipient, nearFeeTransferTx } from "@/lib/near/appFee";
import { LearnMore } from "@/components/LearnMore";

const SLIPPAGE = [50, 100, 200, 500];
/** NEAR kept back beyond the attachment for gas (300 TGas at the max gas price is ~0.03 NEAR). */
const GAS_RESERVE = 50_000_000_000_000_000_000_000n;

/** A launch bundle's delivery: the wallets' exact shares of the opening buy, sent in chunks. */
interface Delivery { token: string; creator: string; accounts: string[]; amounts: bigint[]; progress: ChunkProgress[]; running: boolean }
const deliveryKey = (cfgKey: string, creator: string) => `pad-near-bundle:${cfgKey}:${creator}`;
function saveDelivery(cfgKey: string, d: Delivery) {
  try {
    const left = d.progress.some((c) => c.status !== "done");
    const k = deliveryKey(cfgKey, d.creator);
    if (!left) { window.localStorage.removeItem(k); return; }
    window.localStorage.setItem(k, JSON.stringify({ token: d.token, accounts: d.accounts, amounts: d.amounts.map(String), done: d.progress.filter((c) => c.status === "done").map((c) => c.index) }));
  } catch { /* storage off: the delivery just cannot be resumed after a reload */ }
}
function loadDelivery(cfgKey: string, creator: string): Delivery | null {
  try {
    const raw = window.localStorage.getItem(deliveryKey(cfgKey, creator));
    if (!raw) return null;
    const j = JSON.parse(raw) as { token: string; accounts: string[]; amounts: string[]; done: number[] };
    if (!isAccountId(j.token) || j.accounts.length !== j.amounts.length || !j.accounts.every(isAccountId)) return null;
    const progress = initialProgress(planBundle(j.accounts.length, NEAR_BUNDLE_CAPACITY)).map((c) => (j.done.includes(c.index) ? { ...c, status: "done" as const } : c));
    return { token: j.token, creator, accounts: j.accounts, amounts: j.amounts.map((a) => BigInt(a)), progress, running: false };
  } catch { return null; }
}

type Done = { kind: "live"; token: string; hash: string } | { kind: "failed"; refund: bigint; hash: string } | { kind: "pending"; token: string; hash: string };

const minutes = (s: string) => (s.trim() === "" ? 0 : Number(s));

export function NearLaunch({ cfg }: { cfg: NearConfig }) {
  const router = useRouter();
  const w = useNearWallet(cfg);
  const [tick, setTick] = useState(0);
  const bal = useNearBalance(cfg, w.accountId, tick);
  const price = useNativeUsd("NEAR");
  const px = liveUsd(price); // 0 unless a LIVE price answered (never the fixed anchor)

  const [conf, setConf] = useState<{ value?: NearFactoryConfig; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    readFactoryConfig(cfg).then((value) => { if (live) setConf({ value }); }, (e) => { if (live) setConf({ error: explainNearError(e) }); });
    return () => { live = false; };
  }, [cfg, tick]);
  const c = conf?.value;

  // ── form state ──
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [icon, setIcon] = useState("");
  const [custom, setCustom] = useState(false);
  const [vnText, setVnText] = useState("");
  const [devText, setDevText] = useState("");
  const [slip, setSlip] = useState(100);
  const [rulesOn, setRulesOn] = useState(false);
  const [snipePct, setSnipePct] = useState("");
  const [snipeMin, setSnipeMin] = useState("");
  const [allowText, setAllowText] = useState("");
  const [allowMin, setAllowMin] = useState("");
  const [maxPct, setMaxPct] = useState("");
  const [maxMin, setMaxMin] = useState("");

  const meta: NearTokenMeta = useMemo(() => ({ name, symbol, description, icon: icon.trim() === "" ? null : icon.trim(), reference: null }), [name, symbol, description, icon]);
  const metaProblem = metadataProblem(meta);

  const minVn = c ? BigInt(c.min_virtual_near) : ABS_MIN_VIRTUAL_NEAR;
  const maxVn = c ? BigInt(c.max_virtual_near) : MAX_VIRTUAL_NEAR;
  const defVn = c ? BigInt(c.default_virtual_near) : null;
  const customVn = custom ? parseUnits(vnText, 24) : null;
  const vn = custom ? customVn : defVn;
  const vnProblem = !custom ? null : customVn === null ? "Enter the starting virtual NEAR." : customVn < minVn ? `At least ${formatNear(minVn, 2)} NEAR on ${cfg.label}.` : customVn > maxVn ? `At most ${formatNear(maxVn, 0)} NEAR.` : null;

  const ownBuy = devText.trim() === "" ? 0n : parseUnits(devText, 24);
  // Bundle: the opening buy buys for the creator AND every bundle wallet (one buy, one price, in
  // the creation receipt); each wallet's exact share is delivered right after (lib/near/bundle.ts).
  const [bundleOn, setBundleOn] = useState(false);
  const [bundle, setBundle] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const bundleList = useMemo(() => (bundleOn ? bundle : []), [bundleOn, bundle]);
  // Factories since 2026-10-17: the app fee rides IN the opening buy (dev_app_fee_bps), so the
  // launch, its bundle and the fee are one transaction. 0 on older factories (fee sent after).
  const devAppBps = atomicAppFeeBps(c);
  // Factories since 2026-10-17: the platform allocation of the next launch (0 on older ones).
  const allocBps = c?.platform_alloc_bps ?? 0;
  const bq = useMemo(
    () => (vn && c && ownBuy !== null && bundleList.length > 0 ? launchBundleQuote(vn, c.fee_bps, ownBuy, bundleList.map((x) => x.amount), devAppBps, allocBps) : null),
    [vn, c, ownBuy, bundleList, devAppBps, allocBps],
  );
  const devBuy = ownBuy === null ? null : bq ? bq.devBuy : ownBuy;
  const raise = vn ? curveRaise(vn, allocBps) : null;
  const devProblem = devBuy === null ? "Enter the opening buy in NEAR, like 1 or 0.5." : raise !== null && devBuy >= raise ? `The opening buy must be below the whole curve (${formatNear(raise, 2)} NEAR).` : null;
  const devTokens = vn && devBuy && c ? devBuyTokens(vn, c.fee_bps, devBuy, devAppBps, allocBps) : 0n;
  const devAppFee = devBuy && devAppBps > 0 ? feeOn(devBuy, devAppBps) : 0n;
  const devMin = withSlippage(devTokens, slip);

  const allowlist = useMemo(() => allowText.split(/[\s,]+/).map((a) => a.trim().toLowerCase()).filter(Boolean), [allowText]);
  const rules: NearLaunchRules | null = useMemo(() => {
    if (!rulesOn) return null;
    const bps = (p: string) => Math.round(minutes(p) * 100);
    const ms = (m: string) => Math.round(minutes(m) * 60_000);
    const sb = bps(snipePct), mb = bps(maxPct);
    return {
      anti_snipe_bps: sb, anti_snipe_duration_ms: sb > 0 ? ms(snipeMin) : 0,
      allowlist, allowlist_duration_ms: allowlist.length > 0 ? ms(allowMin) : 0,
      max_buy_bps: mb, max_buy_duration_ms: mb > 0 ? ms(maxMin) : 0,
    };
  }, [rulesOn, snipePct, snipeMin, allowlist, allowMin, maxPct, maxMin]);
  const rulesBad = rules ? (Object.values(rules).some((v) => typeof v === "number" && !Number.isFinite(v)) ? "Rules must be numbers." : rulesProblem(rules)) : null;

  // creation_cost from the factory (debounced): what to attach.
  const [cost, setCost] = useState<{ key: string; value?: NearCreationCost; error?: string } | null>(null);
  const costKey = `${JSON.stringify(meta)}:${allowlist.length}:${devBuy ?? ""}:${tick}`;
  useEffect(() => {
    if (!c || metaProblem || devBuy === null) return;
    let live = true;
    const t = setTimeout(() => {
      readCreationCost(cfg, meta, rulesOn ? allowlist.length : 0, devBuy).then(
        (value) => { if (live) setCost({ key: costKey, value }); },
        (e) => { if (live) setCost({ key: costKey, error: explainNearError(e) }); },
      );
    }, 300);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [costKey, c, cfg]);
  const cur = cost && cost.key === costKey ? cost : null;
  const total = cur?.value ? BigInt(cur.value.total) : null;
  // A bundle's delivery: one 0.0025 NEAR registration per wallet, the chunks' gas, and the gas the
  // wallet prepays while a chunk is in flight (refunded a few blocks later).
  const bundleChunks = bundleList.length ? planBundle(bundleList.length, NEAR_BUNDLE_CAPACITY).chunks.length : 0;
  const bundleExtra = BigInt(bundleList.length) * HOLDER_STORAGE_DEPOSIT + BigInt(bundleChunks) * NEAR_CHUNK_FEE + (bundleChunks ? NEAR_CHUNK_GAS_HOLD : 0n);
  // The bundled wallets' NEAR is a bundle (the app's product), not the creator's own opening buy:
  // it pays the app's 0.3% fee, as one NEAR transfer to the treasury once the launch is live.
  const bundleSpend = bundleList.reduce((a, x) => a + x.amount, 0n);
  // Atomic factories: no separate transfer (the app fee is inside the opening buy, shown below).
  const bundleAppFee = devAppBps > 0 ? 0n : c && nearFeeRecipient(c.treasury) ? bulkAppFee([bundleSpend]) : 0n;
  const short = bal !== null && total !== null && bal < total + GAS_RESERVE + bundleExtra + bundleAppFee;
  const bundleProblem = !bundleOn ? null
    : bundleList.length === 0 ? "Add the bundle wallets and their NEAR amounts (or turn the bundle off)."
    : recipientsProblem(bundleList.map((x) => x.address), { payer: w.accountId, token: symbol ? expectedTokenAccount(symbol, cfg.factory) : null, refExchange: c?.ref_exchange })
      ?? (bq && bq.perWallet.some((t) => t === 0n) ? "A wallet's share rounds to 0 tokens: raise its amount." : null)
      ?? (bundleList.some((x) => x.secret) && !keysSaved ? "Download and save the burner keys first (tick the box under the wallet list)." : null);

  // Refund of an earlier failed creation, if any.
  const [refund, setRefund] = useState<bigint>(0n);
  useEffect(() => {
    if (!w.accountId || !c) { setRefund(0n); return; }
    let live = true;
    readRefundOf(cfg, w.accountId).then((r) => { if (live) setRefund(BigInt(r)); }, () => { if (live) setRefund(0n); });
    return () => { live = false; };
  }, [cfg, c, w.accountId, tick]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<Done | null>(null);

  const problem = !c ? null : c.paused ? "Launches are paused on this factory right now." : !c.code_ready ? "The factory is not ready for launches yet." : metaProblem ?? vnProblem ?? devProblem ?? rulesBad ?? bundleProblem ?? (cur?.error ? `Couldn't price the launch: ${cur.error}` : null);
  const canLaunch = !!c && !problem && !!w.accountId && !w.wrongNetwork && total !== null && !short && !busy && vn !== null && devBuy !== null;

  async function launch() {
    if (!canLaunch || !c || total === null || devBuy === null) return;
    setBusy(true);
    setError("");
    setDone(null);
    try {
      // Fresh cost and config at click time: the attachment and fee bound are what the factory says now.
      const [fresh, conf2] = await Promise.all([readCreationCost(cfg, meta, rules ? allowlist.length : 0, devBuy), readFactoryConfig(cfg)]);
      const attach = BigInt(fresh.total);
      const appNow = atomicAppFeeBps(conf2);
      const tx = createTokenTx(cfg.factory, {
        meta, virtualNear: custom ? vn : null, rules, devBuy,
        devMinTokensOut: devBuy > 0n && vn ? withSlippage(devBuyTokens(vn, conf2.fee_bps, devBuy, appNow, conf2.platform_alloc_bps ?? 0), slip) : 0n,
        maxCreateFee: BigInt(fresh.create_fee),
        devAppFeeBps: appNow,
      }, attach);
      const out = await w.send(tx);
      const hash = out.transaction?.hash ?? out.transaction_outcome?.id ?? "";
      const token = outcomeValue<string>(out) ?? expectedTokenAccount(symbol, cfg.factory);
      const evs = parseEventLogs(outcomeLogs(out, cfg.factory)).filter((e) => e.standard === "pad");
      const failed = evs.find((e) => e.event === "create_failed");
      if (failed) {
        const d = (failed.data as { refund?: string }[])?.[0];
        setDone({ kind: "failed", refund: d?.refund ? BigInt(d.refund) : 0n, hash });
      } else if (evs.some((e) => e.event === "launch")) {
        setDone({ kind: "live", token, hash });
        if (bundleList.length && ownBuy !== null && w.accountId) {
          await payBundleFee(conf2.treasury, bundleList);
          await startDelivery(token, w.accountId, ownBuy, bundleList);
        }
      } else {
        const e = await readMarketOf(cfg, token).catch(() => null);
        setDone(e?.status === "Live" ? { kind: "live", token, hash } : e?.status === "Failed" ? { kind: "failed", refund: 0n, hash } : { kind: "pending", token, hash });
        if (e?.status !== "Failed" && bundleList.length && ownBuy !== null && w.accountId) {
          if (e?.status === "Live") await payBundleFee(conf2.treasury, bundleList);
          await startDelivery(token, w.accountId, ownBuy, bundleList);
        }
      }
    } catch (e) {
      setError(explainNearError(e));
    } finally {
      setBusy(false);
      setTick((t) => t + 1);
    }
  }

  /** The app fee on the bundled wallets' part of the opening buy (the creator's own part is a curve
   *  trade: exempt), to the factory's treasury read at click time (unreadable = no fee). Only once
   *  the launch, and so that buy, is confirmed. A failure is reported; delivery goes on regardless. */
  async function payBundleFee(treasury: string, list: BundleWallet[]) {
    // Factories since 2026-10-17 took it inside the opening buy already.
    if (devAppBps > 0) return;
    const to = nearFeeRecipient(treasury);
    const fee = to ? bulkAppFee([list.reduce((a, x) => a + x.amount, 0n)]) : 0n;
    if (!to || fee <= 0n) return;
    try {
      await w.send(nearFeeTransferTx(to, fee));
    } catch (e) {
      setError(`Launched, but the ${APP_SWAP_FEE_LABEL} app fee for the bundled wallets (${formatNear(fee, 6)} NEAR) was not sent: ${explainNearError(e)}`);
    }
  }

  // ── bundle delivery ──
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  useEffect(() => {
    if (!w.accountId) return;
    setDelivery((d) => (d && d.creator === w.accountId ? d : loadDelivery(cfg.key, w.accountId!)));
  }, [cfg.key, w.accountId]);

  const runDelivery = useCallback(async (d: Delivery) => {
    const rows = d.progress.map((r) => (r.status === "done" ? r : { ...r, status: "waiting" as const, error: undefined }));
    setDelivery({ ...d, progress: rows, running: true });
    const res = await runBundleChunks(
      rows,
      (chunk, setStatus) => execDeliveryChunk(cfg, d.token, d.creator, chunk.wallets.map((i) => d.accounts[i]), chunk.wallets.map((i) => d.amounts[i]), w.send, () => setStatus("signing")),
      (p) => setDelivery((prev) => (prev ? { ...prev, progress: p } : prev)),
    );
    const next = { ...d, progress: res.progress, running: false };
    setDelivery(next);
    saveDelivery(cfg.key, next);
    setTick((t) => t + 1);
  }, [cfg, w.send]);

  /** After the launch: each wallet's exact share of what the opening buy actually returned (the
   *  creator is the market's only holder; this equals the pre-launch quote unless the factory's fee
   *  changed in between), then the delivery chunks. */
  async function startDelivery(token: string, creator: string, own: bigint, list: BundleWallet[]) {
    let got = 0n;
    for (let i = 0; i < 5 && got === 0n; i++) {
      got = await readFtBalance(cfg, token, creator).catch(() => 0n);
      if (got === 0n) await new Promise((r) => setTimeout(r, 1_500));
    }
    if (got === 0n) { setError("The market is not readable yet; resume the delivery below in a few seconds."); }
    const shares = proRata(got, [own, ...list.map((x) => x.amount)]).slice(1);
    const d: Delivery = { token, creator, accounts: list.map((x) => x.address), amounts: shares, progress: initialProgress(planBundle(list.length, NEAR_BUNDLE_CAPACITY)), running: false };
    saveDelivery(cfg.key, d);
    if (got === 0n) { setDelivery(d); return; }
    await runDelivery(d);
  }

  const projection: BundleProjection | null = useMemo(() => {
    if (!bundleOn || !bundleList.length) return null;
    if (!bq) return { pct: bundleList.map(() => null), totalPct: null, error: devProblem ?? vnProblem ?? "Waiting for the factory's curve." };
    const sh = supplyShares(bq.perWallet, TOTAL_SUPPLY);
    return {
      pct: sh.pct,
      totalPct: sh.totalPct,
      note: `All ${bundleList.length} wallets buy inside the launch transaction: your opening buy of ${formatNear(bq.devBuy, 4)} NEAR (yours + theirs, one price, before anyone else can buy) returns ${formatUnits(bq.tokens, 6, 0)} tokens; you keep ${formatUnits(bq.creatorKeeps, 6, 0)}. Then ${bundleChunks} transaction${bundleChunks === 1 ? "" : "s"} deliver each wallet's exact share (0.0025 NEAR registration per wallet, ~0.016 NEAR gas per transaction).`,
      error: bundleProblem,
    };
  }, [bundleOn, bundleList, bq, devProblem, vnProblem, bundleChunks, bundleProblem]);

  async function withdraw() {
    setBusy(true);
    setError("");
    try {
      await w.send(withdrawRefundTx(cfg.factory));
      setDone(null);
    } catch (e) {
      setError(explainNearError(e));
    } finally {
      setBusy(false);
      setTick((t) => t + 1);
    }
  }

  // Curve preview (display only).
  const split = supplySplit(allocBps);
  const startPrice = vn ? priceNear(vn, split.virtualToken) : 0;
  const startMcap = startPrice * Number(TOTAL_SUPPLY / 1_000_000n);
  const gradMcap = vn && raise !== null ? priceNear(vn + raise, split.virtualToken - split.curve) * 1e9 : 0;
  const img = iconSrc(meta.icon);

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <Link href={`/near?chain=${cfg.key}`} className="text-xs text-mut hover:text-fg">← NEAR launches</Link>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold">Launch on NEAR</h1>
          <p className="max-w-2xl text-sm text-mut">793.1M of 1B tokens sold on the curve; the rest seeds a Ref Finance pool locked forever. <LearnMore to="curve" /></p>
        </div>
        <NearChainTabs cfg={cfg} path="/near/create" />
      </header>
      {conf?.error && <p className="glass p-3 text-sm text-warn" role="alert">Couldn&apos;t read the factory ({conf.error}).</p>}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <section className="glass space-y-3 p-4" aria-labelledby="nl-token">
            <h2 id="nl-token" className="font-medium">Token</h2>
            <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-3">
              <label className="block text-sm"><span className="text-mut">Name</span>
                <input className="input mt-1" maxLength={MAX_NAME_LEN} value={name} onChange={(e) => setName(e.target.value)} placeholder="Pepe on NEAR" aria-invalid={name !== "" && !!metaProblem?.startsWith("bad name")} />
              </label>
              <label className="block text-sm"><span className="text-mut">Symbol</span>
                <input className="input mt-1 uppercase" maxLength={MAX_SYMBOL_LEN} value={symbol} onChange={(e) => setSymbol(e.target.value.replace(/\s/g, ""))} placeholder="PEPE" aria-invalid={symbol !== "" && !!metaProblem?.startsWith("bad symbol")} />
              </label>
            </div>
            <label className="block text-sm"><span className="text-mut">Description</span>
              <textarea className="input mt-1 h-20" maxLength={MAX_DESCRIPTION_LEN} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional. Plain ASCII, up to 1,000 characters." />
            </label>
            <label className="block text-sm"><span className="text-mut">Icon URL</span>
              <input className="input mt-1 font-mono text-xs" maxLength={512} value={icon} onChange={(e) => setIcon(e.target.value.trim())} placeholder="https://… or ipfs://… or ar://…" aria-invalid={icon !== "" && !validUrl(icon)} />
              <span className="mt-1 block text-xs text-mut">Optional. https, ipfs or ar only; no @ \ quotes &lt; &gt; ^ ` {"{ | }"}.</span>
            </label>
            {symbol && <p className="text-xs text-mut">Token account: <span className="font-mono">{expectedTokenAccount(symbol, cfg.factory || "factory")}</span> (or <span className="font-mono">{symbol.toLowerCase()}-&lt;n&gt;.{cfg.factory}</span> if taken)</p>}
            {metaProblem && (name || symbol || description || icon) && <p className="text-xs text-warn">{metaProblem}</p>}
          </section>

          <section className="glass space-y-3 p-4" aria-labelledby="nl-curve">
            <h2 id="nl-curve" className="font-medium">Curve</h2>
            <div className="flex gap-2 text-sm">
              {[false, true].map((v) => (
                <button key={String(v)} type="button" onClick={() => setCustom(v)} aria-pressed={custom === v}
                  className={clsx("rounded-full border px-3 py-1", custom === v ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>
                  {v ? "Custom" : `Default${defVn ? ` (${formatNear(defVn, 2)} NEAR)` : ""}`}
                </button>
              ))}
            </div>
            {custom && (
              <UsdNativeField label="Starting virtual liquidity" symbol="NEAR" nativeText={vnText} setNativeText={setVnText} px={px} priceKnown={price !== null}
                invalid={!!vnProblem}
                hint={`At least ${px > 0 ? `${usd((Number(minVn) / 1e24) * px)} (${formatNear(minVn, 2)} NEAR)` : `${formatNear(minVn, 2)} NEAR`}. It is virtual: no NEAR leaves your wallet for it. Less moves the price more per buy.`} />
            )}
            {vnProblem && <p className="text-xs text-warn">{vnProblem}</p>}
            {vn !== null && raise !== null && (
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div><dt className="text-mut">Starting market cap</dt><dd className="num">{px > 0 ? usd(startMcap * px) : "USD price unavailable"}<span className="block text-xs text-mut">{startMcap.toLocaleString("en-US", { maximumFractionDigits: 1 })} NEAR</span></dd></div>
                <div><dt className="text-mut">Raise to graduate</dt><dd className="num">{px > 0 ? usd((Number(raise) / 1e24) * px) : "USD price unavailable"}<span className="block text-xs text-mut">{formatNear(raise, 2)} NEAR</span></dd></div>
                <div><dt className="text-mut">Market cap at graduation</dt><dd className="num">{px > 0 ? usd(gradMcap * px) : "USD price unavailable"}<span className="block text-xs text-mut">{gradMcap.toLocaleString("en-US", { maximumFractionDigits: 0 })} NEAR</span></dd></div>
                <div><dt className="text-mut">Fee on every trade</dt><dd className="num">{c ? (() => { const f = nearFees(c); return `${pct(f.platformBps)} platform + ${pct(f.creatorBps)} to you`; })() : "-"}</dd></div>
              </dl>
            )}
            {c && <p className="rounded border border-acc/20 bg-acc/5 p-2 text-[11px] text-mut" role="note">{feeDisclosure(nearFees(c))}{allocBps > 0 ? ` ${allocDisclosure(allocBps)}` : ""}{typeof c.platform_share_bps === "number" ? ` ${shareDisclosure(c.platform_share_bps)}` : ""}{devAppBps > 0 ? ` App fee ${pct(devAppBps)}: this app adds it on top of the on-chain fees on every trade it makes (your opening buy included), inside the same transaction.` : ""}</p>}
          </section>

          <NativePairing chain={cfg.key} chainLabel="NEAR" symbol="NEAR" />

          <section className="glass space-y-3 p-4" aria-labelledby="nl-rules">
            <div className="flex items-center justify-between">
              <h2 id="nl-rules" className="font-medium">Launch rules</h2>
              <label className="flex items-center gap-2 text-sm text-mut"><input type="checkbox" checked={rulesOn} onChange={(e) => setRulesOn(e.target.checked)} /> Use rules</label>
            </div>
            {rulesOn ? (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-sm"><span className="text-mut">Anti-snipe premium (%)</span><input className="input mt-1" inputMode="decimal" value={snipePct} placeholder="0" onChange={(e) => setSnipePct(e.target.value.replace(/[^\d.]/g, ""))} /><span className="mt-1 block text-xs text-mut">Up to 30%, falls to 0; paid to the treasury.</span></label>
                  <label className="block text-sm"><span className="text-mut">Over (minutes)</span><input className="input mt-1" inputMode="decimal" value={snipeMin} placeholder="0" onChange={(e) => setSnipeMin(e.target.value.replace(/[^\d.]/g, ""))} /><span className="mt-1 block text-xs text-mut">Up to 60.</span></label>
                  <label className="block text-sm"><span className="text-mut">Max buy per block (% of supply)</span><input className="input mt-1" inputMode="decimal" value={maxPct} placeholder="0" onChange={(e) => setMaxPct(e.target.value.replace(/[^\d.]/g, ""))} /><span className="mt-1 block text-xs text-mut">0.1% to 100%.</span></label>
                  <label className="block text-sm"><span className="text-mut">For (minutes)</span><input className="input mt-1" inputMode="decimal" value={maxMin} placeholder="0" onChange={(e) => setMaxMin(e.target.value.replace(/[^\d.]/g, ""))} /><span className="mt-1 block text-xs text-mut">Up to 1,440 (one day).</span></label>
                </div>
                <label className="block text-sm"><span className="text-mut">Allowlist (NEAR accounts, one per line)</span>
                  <textarea className="input mt-1 h-20 font-mono text-xs" value={allowText} onChange={(e) => setAllowText(e.target.value)} spellCheck={false} placeholder="alice.testnet" />
                  <span className="mt-1 block text-xs text-mut">Only these accounts (and you) may buy until the window ends. Up to {MAX_ALLOWLIST_LEN}. {allowlist.length > 0 && `${allowlist.length} listed.`}</span>
                </label>
                {allowlist.length > 0 && (
                  <label className="block text-sm"><span className="text-mut">Allowlist window (minutes)</span><input className="input mt-1" inputMode="decimal" value={allowMin} placeholder="0" onChange={(e) => setAllowMin(e.target.value.replace(/[^\d.]/g, ""))} /><span className="mt-1 block text-xs text-mut">Up to 1,440.</span></label>
                )}
                {rulesBad && <p className="text-xs text-warn">{rulesBad}</p>}
                <p className="text-xs text-mut">Your own buys are never limited. Sells are never taxed or blocked.</p>
              </>
            ) : <p className="text-xs text-mut">Off: anyone can buy any amount from the first block.</p>}
          </section>
        </div>

        <div className="space-y-4">
          <section className="glass space-y-3 p-4" aria-labelledby="nl-go">
            <div className="flex items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {img ? <img src={img} alt="" referrerPolicy="no-referrer" className="h-12 w-12 rounded-xl object-cover" /> : <span className="grid h-12 w-12 place-items-center rounded-xl bg-acc/15 font-bold text-acc">{(symbol || "?").slice(0, 2).toUpperCase()}</span>}
              <div className="min-w-0"><h2 id="nl-go" className="truncate font-medium">{name || "Your token"} <span className="text-sm text-mut">${symbol || "SYMBOL"}</span></h2><p className="text-xs text-mut">{cfg.label}</p></div>
            </div>

            <label className="block text-sm"><span className="text-mut">Opening buy (NEAR, optional)</span>
              <input className="input mt-1" inputMode="decimal" value={devText} onChange={(e) => setDevText(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" aria-invalid={!!devProblem} />
              <span className="mt-1 block text-xs text-mut">Bought in the launch transaction itself, before anyone else can buy.</span>
            </label>
            {devProblem && <p className="text-xs text-warn">{devProblem}</p>}
            {devBuy !== null && devBuy > 0n && devTokens > 0n && (
              <div className="space-y-1 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-[11px]">
                <div className="flex justify-between"><span className="text-mut">{bq ? "The opening buy returns about" : "You receive about"}</span><span className="num">{formatUnits(devTokens, 6, 2)} {symbol || "tokens"} ({((Number(devTokens) / Number(TOTAL_SUPPLY)) * 100).toFixed(2)}%)</span></div>
                <div className="flex justify-between"><span className="text-mut">Minimum after {slip / 100}% slippage</span><span className="num">{formatUnits(devMin, 6, 2)}</span></div>
                {devAppFee > 0n && <div className="flex justify-between"><span className="text-mut">App fee {pct(devAppBps)} (inside the launch transaction)</span><span className="num">{formatNear(devAppFee, 6)} NEAR</span></div>}
                <div className="flex items-center gap-1 pt-1 text-mut">
                  <span className="mr-1">Slippage</span>
                  {SLIPPAGE.map((b) => (
                    <button key={b} type="button" onClick={() => setSlip(b)} aria-pressed={slip === b} className={clsx("rounded-md border px-1.5 py-0.5", slip === b ? "border-acc/50 bg-acc/10 text-acc" : "border-white/10 hover:text-fg")}>{b / 100}%</button>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-2 rounded-lg border border-white/[0.06] bg-white/[0.02] p-2.5">
              <label className="flex items-center justify-between gap-2 text-sm">
                <span><span className="font-medium">Bundle buy</span> <span className="text-xs text-mut">into up to 200 wallets</span></span>
                <input type="checkbox" checked={bundleOn} disabled={busy || !!delivery?.running} onChange={(e) => setBundleOn(e.target.checked)} aria-label="Bundle buy into many wallets" />
              </label>
              {bundleOn && (
                <>
                  <BundleWallets
                    chainLabel={cfg.label} native="NEAR" decimals={24} isAddress={isAccountId}
                    addressHint="1f2e…64 hex (implicit) or name.testnet" caseSensitive generate={newNearBurner} secretLabel="secret key"
                    capacity={NEAR_BUNDLE_CAPACITY} onChange={setBundle} projection={projection}
                    progress={delivery && delivery.accounts.length === bundleList.length ? delivery.progress : null}
                    keysSaved={keysSaved} onKeysSaved={setKeysSaved} disabled={busy || !!delivery?.running} fileStem={`near-${symbol || "launch"}`}
                  />
                  <p className="text-[11px] text-mut">The wallets&apos; NEAR joins your opening buy, so they buy at launch with no anti-snipe premium or max-buy limit, exactly like your own opening buy (the launch rules exempt the creator). On chain they show as transfers from your account.</p>
                  {bundleSpend > 0n && (
                    <div className="space-y-0.5 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-[11px]">
                      <div className="flex justify-between"><span className="text-mut">Bundled wallets&apos; NEAR (in the opening buy)</span><span className="num">{formatNear(bundleSpend, 4)} NEAR</span></div>
                      {devAppBps > 0
                        ? <p className="text-mut">The app fee ({pct(devAppBps)} of the whole opening buy, yours and theirs) is taken inside the launch transaction itself; the token&apos;s on-chain platform and creator fee is inside the buy too, separately.</p>
                        : <>
                          <div className="flex justify-between"><span className="text-mut">App fee {APP_SWAP_FEE_LABEL} (one transfer after the launch)</span><span className="num">{formatNear(bundleAppFee, 6)} NEAR</span></div>
                          <p className="text-mut">Your own opening buy pays no app fee. The token&apos;s on-chain platform and creator fee is inside the buy, separately.</p>
                        </>}
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="space-y-1 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-[11px]" aria-live="polite">
              <p className="label">You attach</p>
              {!cur?.value ? <p className="text-mut">{metaProblem ? "Fill in the token to price the launch." : cur?.error ?? "Asking the factory…"}</p> : (
                <>
                  <div className="flex justify-between"><span className="text-mut">Creation fee</span><span className="num">{formatNear(BigInt(cur.value.create_fee), 6)} NEAR</span></div>
                  <div className="flex justify-between"><span className="text-mut">Registry storage</span><span className="num">{formatNear(BigInt(cur.value.registry_storage), 6)} NEAR</span></div>
                  <div className="flex justify-between"><span className="text-mut">Market account (storage, graduation budget)</span><span className="num">{formatNear(BigInt(cur.value.market_deposit), 6)} NEAR</span></div>
                  {BigInt(cur.value.dev_buy) > 0n && <div className="flex justify-between"><span className="text-mut">Opening buy</span><span className="num">{formatNear(BigInt(cur.value.dev_buy), 6)} NEAR</span></div>}
                  <div className="flex justify-between border-t border-white/10 pt-1 font-medium"><span>Total</span><span className="num">{formatNear(BigInt(cur.value.total), 6)} NEAR{px > 0 && ` (${usd((Number(BigInt(cur.value.total)) / 1e24) * px)})`}</span></div>
                  <p className="text-mut">What the market does not use is refunded to you in the same transaction. Network fees are extra.</p>
                </>
              )}
            </div>

            <div className="space-y-1 rounded-lg border border-warn/30 bg-warn/5 p-2.5 text-[11px] leading-relaxed" role="note">
              <p className="text-fg">The platform can reassign this token&apos;s creator rewards and tax receiver (e.g. to the community).</p>
              <p className="text-mut">The liquidity stays locked forever; the platform can never touch it. <LearnMore to="takeover" /></p>
            </div>
            {w.accountId ? <NearAccountBar cfg={cfg} w={w} balance={bal} /> : <NearConnectList w={w} cfg={cfg} title="Connect a NEAR wallet to launch" onError={setError} />}
            {short && <p className="text-[11px] text-warn">Not enough NEAR: the launch needs {total !== null && formatNear(total + GAS_RESERVE + bundleAppFee, 4)} NEAR including gas{bundleAppFee > 0n ? " and the app fee" : ""}.</p>}
            {problem && (name || symbol || custom || devText) && <p className="rounded border border-warn/40 p-2 text-[11px] text-warn" role="alert">{problem}</p>}
            {w.accountId && (
              <button type="button" className="btn btn-primary flex w-full items-center justify-center gap-2" disabled={!canLaunch} onClick={launch}>
                {busy && <NearSpinner />}{busy ? "Confirm in your wallet…" : `Launch ${symbol ? `$${symbol}` : "token"}`}
              </button>
            )}
            {error && <p className="rounded border border-danger/40 p-2 text-[11px] text-danger" role="alert">{error}</p>}
            {done?.kind === "live" && (
              <div className="rounded border border-up/30 bg-up/5 p-2 text-[11px] text-up" role="status">
                Launched <span className="font-mono">{done.token}</span>.{" "}
                <button type="button" className="underline" onClick={() => router.push(`/near/${done.token}?chain=${cfg.key}`)}>Open the market →</button>
              </div>
            )}
            {done?.kind === "pending" && <p className="rounded border border-warn/30 p-2 text-[11px] text-warn" role="status">Sent. The market <span className="font-mono">{done.token}</span> is still being created; <Link className="underline" href={`/near/${done.token}?chain=${cfg.key}`}>open it</Link> in a few seconds.</p>}
            {delivery && (
              <div className="space-y-1.5 rounded border border-acc/30 bg-acc/[0.04] p-2 text-[11px]" role="status" aria-live="polite">
                <p className="font-medium">Bundle delivery · <span className="font-mono">{delivery.token}</span></p>
                <p className="text-mut">{delivery.progress.filter((c) => c.status === "done").reduce((a, c) => a + c.wallets.length, 0)} of {delivery.accounts.length} wallets delivered in {delivery.progress.length} transaction{delivery.progress.length === 1 ? "" : "s"}; each wallet gets its exact share of your opening buy.</p>
                <ol className="space-y-0.5">
                  {delivery.progress.map((c) => (
                    <li key={c.index} className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{c.label}</span><span className="text-mut">wallets {c.wallets[0] + 1}-{c.wallets[c.wallets.length - 1] + 1}</span>
                      <span className={clsx("ml-auto", c.status === "done" ? "text-up" : c.status === "failed" ? "text-danger" : "text-mut")}>{c.status === "not-sent" ? "not sent" : c.status}</span>
                      {c.tx && <a className="font-mono text-acc underline" href={nearExplorerUrl(cfg, "tx", c.tx)} target="_blank" rel="noreferrer">{c.tx.slice(0, 8)}…</a>}
                      {c.error && <span className="basis-full text-danger">{explainNearError(c.error)}</span>}
                    </li>
                  ))}
                </ol>
                {!delivery.running && delivery.progress.some((c) => c.status !== "done") && w.accountId === delivery.creator && (
                  <div className="flex gap-2">
                    <button type="button" className="btn btn-primary flex-1" disabled={busy || w.wrongNetwork} onClick={() => void runDelivery(delivery)}>Resume delivery</button>
                    <button type="button" className="btn flex-1" onClick={() => { try { window.localStorage.removeItem(deliveryKey(cfg.key, delivery.creator)); } catch { /* storage off */ } setDelivery(null); }}>Dismiss</button>
                  </div>
                )}
                {!delivery.running && delivery.progress.some((c) => c.status !== "done") && <p className="text-mut">Undelivered tokens stay in your account; resuming re-checks your balance and each wallet&apos;s registration first.</p>}
              </div>
            )}
            {done?.kind === "failed" && <p className="rounded border border-danger/40 p-2 text-[11px] text-danger" role="alert">The creation failed and was rolled back as a whole. {done.refund > 0n ? `${formatNear(done.refund, 6)} NEAR` : "Your deposit"} waits for you in the factory: withdraw it below.</p>}
          </section>

          {refund > 0n && (
            <section className="glass space-y-2 p-4 text-sm" aria-labelledby="nl-refund">
              <h2 id="nl-refund" className="font-medium">Refund waiting</h2>
              <p className="text-xs text-mut">A launch of yours failed and was rolled back; the factory holds {formatNear(refund, 6)} NEAR for you.</p>
              <button type="button" className="btn btn-primary w-full" disabled={busy || w.wrongNetwork} onClick={withdraw}>Withdraw {formatNear(refund, 4)} NEAR</button>
            </section>
          )}

          <section className="glass space-y-1.5 p-4 text-xs text-mut">
            <p>Fees are fixed at launch; the platform fee can only be lowered. Nobody can move the locked liquidity. <LearnMore to="near" /></p>
            {c && <p>Custom curves start at {formatNear(minVn, 2)} NEAR of virtual liquidity on this factory (the floor is fixed for the factory&apos;s life).</p>}
          </section>
        </div>
      </div>
    </div>
  );
}
