"use client";
import { Check } from "@/components/icons";
import { withBase } from "@/lib/basePath";
import { useEffect, useMemo, useRef, useState } from "react";
import { useDisconnectWallet } from "@mysten/dapp-kit";
import type { LaunchpadChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { uploadTokenImage } from "@/lib/client/tokenImage";
import { Spinner } from "./shared";
import { SuiConnectList, SuiWalletProviders, captureSigner, signAndExecute, useSuiSigner } from "./SuiTrade";
import {
  SUI_COIN_TYPE, SUI_CREATE_GAS_RESERVE, SUI_TOTAL_SUPPLY, SuiTermsChangedError, SuiUnconfirmedError, createMarketTx, suiCustomLaunchProblem, type SuiCustomLaunch,
  explainSuiError, formatSuiAmount, listCoinObjects, marketIdFromEffects, parsePendingLaunch, parsePublishEffects, parseSuiAmount, suiAddressBalance,
  patchTemplate, pauseBlocksCreate, pendingLaunchStorageKey, prepareSuiTx, publishTokenTx, quotedSpend, suiId, suiLaunchConstants,
  suiLaunchStatus, suiLaunchTermsChanged, suiLaunchpadConfig, suiLaunchpadState, suiMetadataProblem, suiOpeningBuy,
  suiOwnedPendingLaunches, suiPublishOutcome, suiTemplateBytesFor, validIconUrl, waitForGasCoin, SUI_BUNDLE_CAPACITY, suiBundleBudget, suiBundleGas, suiLaunchPlan, type SuiLaunchPlan,
  suiAppFeeBps, suiPlatformShareBps, withSuiAppFee, suiLaunchSplit, suiSupplyCutBps,
  type BytecodeTemplate, type SuiBuyQuote, type SuiLaunchStatus, type SuiLaunchpadConfig, type SuiLaunchpadState,
  type SuiOwnedLaunch, type SuiPendingLaunch, type SuiPublished, type TokenMetadata,
} from "@/lib/move/suiLaunchpad";
import { BundleWallets, type BundleProjection } from "@/components/bundle/BundleWallets";
import { supplyShares, type BundleWallet } from "@/lib/bundle/plan";
import { SUI_SECRET_LABEL, isSuiAddress, suiBurner } from "./SuiBulkBuy";
import { realFundsNote, usdText, useMoveUsd } from "./useMoveUsd";
import { moveCommunityFeature } from "@/lib/move/communityRewards";
import { SUI_OTHER_DEXES, moveAppFeeLabel, moveFeeDisclosure, moveFeeSplit, moveShareDisclosure, moveSupplyCutDisclosure } from "@/lib/move/feeDisclosure";
import { APP_SWAP_FEE_LABEL } from "@/lib/appFee";

// ─── the wasm bytecode patcher, loaded in the browser only, once ─────────────────────────────
let templateLoad: Promise<BytecodeTemplate> | null = null;
function loadTemplate(): Promise<BytecodeTemplate> {
  templateLoad ??= import("@mysten/move-bytecode-template")
    .then(async (mod) => {
      // The wasm is served from public/ (a byte-identical copy of the package's, pinned by
      // scripts/sui-launchpad-template.test.mjs) and fetched by an explicit, basePath-aware URL.
      // The package's own default, `new URL(..., import.meta.url)`, relies on the bundler
      // rewriting that URL, which is the one piece a production basePath (/launchpad) can break.
      await mod.default({ module_or_path: withBase("/wasm/move_bytecode_template_bg.wasm") });
      return mod;
    })
    .catch((e) => {
      templateLoad = null;
      throw e;
    });
  return templateLoad;
}

// ─── the launch between its two transactions: public ids only, never a key ───────────────────
// One slot per account (and network and launchpad): only the account holding a PendingLaunch can
// finish it, and the chain lookup below finds it again if this slot is lost.
function readPending(lp: SuiLaunchpadConfig, owner: string): SuiPendingLaunch | null {
  try {
    return parsePendingLaunch(window.localStorage.getItem(pendingLaunchStorageKey(lp, owner)));
  } catch {
    return null;
  }
}
function writePending(lp: SuiLaunchpadConfig, owner: string, p: SuiPendingLaunch | null) {
  try {
    const key = pendingLaunchStorageKey(lp, owner);
    if (p) window.localStorage.setItem(key, JSON.stringify({ packageId: p.packageId, pendingLaunchId: p.pendingLaunchId, coinType: p.coinType }));
    else window.localStorage.removeItem(key);
  } catch {
    /* storage unavailable: the launch still works, and the chain lookup finds it again after a reload */
  }
}

// The chain accepts only https://, ipfs:// or ar:// icon links (`valid_icon_url`, error 17): an
// upload served from a plain-http development host cannot be stored, so say so plainly.
function imageProblem(url: string): string | null {
  if (!url) return "Add an image: upload one, or paste an https://, ipfs:// or ar:// link.";
  if (validIconUrl(url)) return null;
  if (/^http:\/\//i.test(url)) return "The chain only accepts https://, ipfs:// or ar:// image links. Paste one (an upload from a local http:// server cannot be stored).";
  return "The image link must be an https://, ipfs:// or ar:// URL of at most 512 characters, without spaces, @, quotes or <>^`{|}.";
}

const shortId = (id: string) => `${id.slice(0, 8)}…${id.slice(-4)}`;
/** The coin's Move struct name: only a fallback label (the chain's PendingLaunch holds the symbol). */
const structName = (p: SuiPendingLaunch | null) => (p ? p.coinType.split("::").pop() ?? "" : "");

type Step = "idle" | "active" | "done" | "error" | "checking";
const STEPS = [
  { title: "Publish your coin", note: "Creates the token and mints its whole supply once. Name, symbol and image can never change." },
  { title: "Open its market", note: "Registers the coin and opens its bonding-curve market, with your opening buy if you set one." },
];

function Progress({ steps, packageLink }: { steps: [Step, Step]; packageLink?: string }) {
  return (
    <ol className="space-y-1.5" aria-label="Launch progress">
      {STEPS.map((s, i) => (
        <li key={s.title} className="flex items-start gap-2.5 rounded-lg border border-white/[0.06] bg-black/20 p-2.5" aria-current={steps[i] === "active" || steps[i] === "checking" ? "step" : undefined}>
          <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full border border-white/15 text-[11px]">
            {steps[i] === "done" ? <Check size={14} className="text-up" /> : steps[i] === "active" || steps[i] === "checking" ? <Spinner /> : steps[i] === "error" ? <span className="text-warn">!</span> : i + 1}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 text-sm font-semibold">
              {s.title}
              <span className="text-[11px] font-normal text-mut">{i + 1} of 2</span>
              {i === 0 && steps[0] === "done" && packageLink && (
                <a href={packageLink} target="_blank" rel="noreferrer" className="ml-auto text-[11px] font-normal text-acc hover:underline">package ↗</a>
              )}
            </span>
            <span className="block text-[11px] leading-relaxed text-mut">
              {steps[i] === "active" ? "Confirm in your wallet…" : steps[i] === "checking" ? "Signed. Checking on chain whether it went through…" : steps[i] === "error" ? "Not finished. You can retry this step." : s.note}
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function Inner({ cfg, lp, onCreated, custom }: { cfg: LaunchpadChain; lp: SuiLaunchpadConfig; onCreated: (market: string) => void; custom?: SuiCustomLaunch | null }) {
  // Pro launch (/dev): own starting virtual SUI and launch rules through create_custom.
  const customProblem = custom ? (lp.callPackageId ? suiCustomLaunchProblem(custom) : "Custom launches are not available on this network yet.") : null;
  const m = cfg.move!;
  const signer = useSuiSigner(lp);
  const { account, wrongNetwork } = signer;
  const owner = account ? suiId(account.address) : null;
  const { mutate: disconnect } = useDisconnectWallet();
  const toast = useToast();
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [iconUrl, setIconUrl] = useState("");
  const [initialBuy, setInitialBuy] = useState("");
  const [uploading, setUploading] = useState(false);
  const uploadGen = useRef(0);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState("");
  const busyRef = useRef(false);
  const [config, setConfig] = useState<{ value?: SuiLaunchpadState; error?: string } | null>(null);
  const [pending, setPending] = useState<SuiPendingLaunch | null>(null);
  const [resume, setResume] = useState<{ key: string; status?: SuiLaunchStatus; error?: string } | null>(null);
  const [owned, setOwned] = useState<{ owner: string; list: SuiOwnedLaunch[] } | null>(null);
  // A signed transaction 1 whose answer was lost: never publish again until the chain says what happened.
  const [unconfirmed, setUnconfirmed] = useState<{ owner: string; digest: string; round: number } | null>(null);
  const [unconfirmedChecking, setUnconfirmedChecking] = useState(true);
  const [steps, setSteps] = useState<[Step, Step]>(["idle", "idle"]);
  const [created, setCreated] = useState<{ market: string; label: string } | null>(null);
  const [preview, setPreview] = useState<{ key: string; coin?: string; error?: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  // Bundled launch buys (up to 200 wallets, all inside transaction 2): the creator pays each, the
  // wallet gets the tokens. Burner keys must be saved before launching.
  const [bundleWallets, setBundleWallets] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const [editBundle, setEditBundle] = useState(false);
  const price = useMoveUsd(cfg);

  // The launchpad's live terms. A failed read is retried until it answers (and says why meanwhile);
  // a failed re-read keeps the last good terms on screen (every launch re-reads them anyway).
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      suiLaunchpadState(lp).then(
        (value) => { if (live) setConfig({ value }); },
        (e) => {
          if (!live) return;
          setConfig((prev) => (prev?.value ? { value: prev.value, error: explainSuiError(e) } : { error: explainSuiError(e) }));
          timer = setTimeout(read, 10_000);
        },
      );
    };
    read();
    return () => { live = false; clearTimeout(timer); };
  }, [lp, refresh]);

  // The platform's share of creator fees a new market starts with (packages with the share only).
  const [share, setShare] = useState<bigint | null>(null);
  useEffect(() => {
    if (!lp.appFeeEntry) return;
    let live = true;
    suiPlatformShareBps(lp).then((v) => { if (live) setShare(v); }, () => {});
    return () => { live = false; };
  }, [lp, refresh]);
  // The platform's cut of the supply a new launch takes first (packages with it; 0 otherwise): the
  // previews below run on the scaled curve, exactly as createMarketTx prices the transaction.
  const [cutBps, setCutBps] = useState<bigint>(0n);
  useEffect(() => {
    if (!lp.appFeeEntry) return;
    let live = true;
    suiSupplyCutBps(lp).then((v) => { if (live) setCutBps(v); }, () => {});
    return () => { live = false; };
  }, [lp, refresh]);
  // The app fee every buy of the launch carries inside its payment (0 on older packages, whose
  // bundles pay it on top and whose opening buy pays none).
  const appBps = suiAppFeeBps(lp);

  // This account's launch waiting for its second transaction (page closed, wallet refused): resume it.
  useEffect(() => {
    if (busyRef.current) return; // a launch in progress owns this state
    const stored = owner ? readPending(lp, owner) : null;
    setPending(stored);
    setSteps(stored ? ["done", "idle"] : ["idle", "idle"]);
  }, [lp, owner]);

  // Unfinished launches this account holds on chain (another browser, cleared storage, a lost answer).
  useEffect(() => {
    if (!owner || pending) return;
    let live = true;
    suiOwnedPendingLaunches(lp, owner).then(
      (list) => { if (live) setOwned({ owner, list }); },
      () => { if (live) setOwned({ owner, list: [] }); }, // only a convenience: the form works without it
    );
    return () => { live = false; };
  }, [lp, owner, pending, refresh]);

  const pendingKey = pending ? `${pending.pendingLaunchId}:${refresh}` : "";
  useEffect(() => {
    if (!pending) { setResume(null); return; }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const key = pendingKey;
    const read = () => {
      tries++;
      suiLaunchStatus(lp, pending).then(
        (status) => {
          if (!live) return;
          setResume({ key, status });
          // Right after step 1 the index can lag behind the chain: "not found" is re-checked on its own.
          if (!status.market && !status.pending && tries < 6) timer = setTimeout(read, 5_000);
        },
        (e) => {
          if (!live) return;
          setResume({ key, error: explainSuiError(e) });
          timer = setTimeout(read, 15_000);
        },
      );
    };
    read();
    return () => { live = false; clearTimeout(timer); };
  }, [lp, pending, pendingKey]);

  // Where a signed-but-unconfirmed transaction 1 stands, looked up by its digest every 5 s for 2 min.
  const unconfirmedKey = unconfirmed ? `${unconfirmed.owner}:${unconfirmed.digest}:${unconfirmed.round}` : "";
  useEffect(() => {
    if (!unconfirmed) return;
    const u = unconfirmed;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    setUnconfirmedChecking(true);
    const again = () => {
      if (++tries < 24) timer = setTimeout(check, 5_000);
      else setUnconfirmedChecking(false);
    };
    const check = () => {
      suiPublishOutcome(lp, u.owner, u.digest).then(
        (r) => {
          if (!live) return;
          if (r.state === "published") {
            const p: SuiPendingLaunch = { packageId: r.launch.packageId, pendingLaunchId: r.launch.pendingLaunchId, coinType: r.launch.coinType };
            writePending(lp, u.owner, p);
            setUnconfirmed(null);
            setPending(p);
            setSteps(["done", "idle"]);
            toast({ kind: "ok", text: `Step 1 went through: $${r.launch.symbol} is published. Open its market to finish.` });
          } else if (r.state === "failed") {
            setUnconfirmed(null);
            setSteps(["error", "idle"]);
            toast({ kind: "err", text: "Transaction 1 failed on chain, so nothing was published. You can launch again." });
          } else {
            again();
          }
        },
        () => { if (live) again(); },
      );
    };
    check();
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lp, unconfirmedKey]);

  const lpRead = config?.value;
  const lpState = useMemo(() => (lpRead ? suiLaunchSplit(lpRead, cutBps) : lpRead), [lpRead, cutBps]);
  const meta: TokenMetadata = { symbol, name, description, iconUrl };
  const metaProblem = imageProblem(iconUrl) ?? suiMetadataProblem(meta);
  const buyText = initialBuy.trim();
  const buyRaw = buyText === "" ? 0n : parseSuiAmount(buyText, lp.nativeDecimals);
  const opening = useMemo((): SuiBuyQuote | null => {
    if (!lpState || buyRaw === null || buyRaw <= 0n) return null;
    try { return withSuiAppFee(buyRaw, appBps, (trade) => suiOpeningBuy(custom ? { ...lpState, virtualNative: custom.virtualNative } : lpState, trade)); } catch { return null; }
  }, [lpState, buyRaw, custom, appBps]);
  // The bundle, parsed exactly, then priced in order after the opening buy (suiLaunchPlan).
  const bundleLegs = useMemo(() => bundleWallets.map((w) => ({ recipient: w.address, payment: w.amount })), [bundleWallets]);
  const planned = useMemo((): { plan: SuiLaunchPlan | null; error: string | null } => {
    if (!lpState || buyRaw === null) return { plan: null, error: null };
    try {
      return { plan: suiLaunchPlan(custom ? { ...lpState, virtualNative: custom.virtualNative } : lpState, buyRaw, bundleLegs, appBps), error: null };
    } catch (e) {
      return { plan: null, error: explainSuiError(e) };
    }
  }, [lpState, buyRaw, custom, bundleLegs, appBps]);
  const bundleProblem = (bundleLegs.length > 0 ? planned.error : null)
    || (bundleWallets.some((w) => w.secret) && !keysSaved ? "Download the bundle wallets' keys (and tick the box) before launching." : null) || "";
  // % of supply per bundled wallet, from the exact launch plan.
  const bundleProjection = useMemo((): BundleProjection | null => {
    if (!bundleWallets.length) return null;
    const legs = planned.plan?.legs;
    if (!legs || !lpState) return { pct: bundleWallets.map(() => null), totalPct: null, error: planned.error };
    const shares = supplyShares(legs.map((l) => l.tokensOut), lpState.totalSupply);
    const spend = legs.reduce((a, l) => a + quotedSpend(l), 0n);
    return {
      pct: shares.pct, totalPct: shares.totalPct, error: null,
      note: appBps > 0
        ? `Exact: ${formatSuiAmount(spend, lp.nativeDecimals, 4)} SUI (on-chain fees and the ${APP_SWAP_FEE_LABEL} app fee, ${formatSuiAmount(legs.reduce((a, l) => a + (l.appFee ?? 0n), 0n), lp.nativeDecimals, 6)} SUI, included), priced in order after your opening buy inside the market's opening transaction${planned.plan?.graduates ? "; the last wallet sells out the curve" : ""}.`
        : `Exact: ${formatSuiAmount(spend, lp.nativeDecimals, 4)} SUI (on-chain fees included) + app fee ${APP_SWAP_FEE_LABEL} ${formatSuiAmount(planned.plan?.bundleAppFee ?? 0n, lp.nativeDecimals, 6)} SUI, priced in order after your opening buy inside the market's opening transaction${planned.plan?.graduates ? "; the last wallet sells out the curve" : ""}.`,
    };
  }, [bundleWallets, planned, lpState, lp.nativeDecimals, appBps]);

  // Patch the coin template in the browser as soon as the metadata is valid: the creator sees the
  // exact coin module before anything is signed, and a patcher failure shows up here, not mid-launch.
  const previewKey = !metaProblem ? JSON.stringify(meta) : "";
  useEffect(() => {
    if (!previewKey) { setPreview(null); return; }
    let live = true;
    const timer = setTimeout(() => {
      loadTemplate().then((template) => {
        // Relinked to this launchpad's package when it is not the testnet one the template was built against.
        const token = patchTemplate(template, suiTemplateBytesFor(lp, template), meta);
        if (live) setPreview({ key: previewKey, coin: `${token.moduleName}::${token.otwName} · ${token.bytes.length} bytes` });
      }).catch((e) => { if (live) setPreview({ key: previewKey, error: explainSuiError(e) }); });
    }, 350);
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey]);

  const buyBlocked = buyRaw === null ? "The opening buy must be a SUI amount like 1 or 0.5."
    : buyRaw > 0n && (!opening || opening.tokensOut <= 0n) ? "The opening buy is too small to receive any tokens."
    : "";
  // What stops a launch regardless of the form, shown whether or not anything was typed.
  const systemBlock = !lpState ? (config?.error ? `Couldn't read the launchpad (${config.error}). Retrying…` : "")
    // Step 1 is refused while launches are paused (the coin's init cannot read the pause on chain).
    : lpState.paused ? "New launches are paused right now. Trading is not affected."
    : "";
  const formProblem = buyBlocked || bundleProblem || metaProblem || (preview?.key === previewKey && preview.error) || (uploading ? "Wait for the image upload to finish." : "");
  const formBlocked = (!lpState ? "Reading the launchpad…" : "") || systemBlock || customProblem || formProblem;
  const touched = !!(name || symbol || iconUrl || description || buyText || bundleLegs.length);

  async function onFile(file: File | undefined) {
    if (!file) return;
    const gen = ++uploadGen.current;
    setUploading(true);
    try {
      const url = await uploadTokenImage(file);
      if (gen === uploadGen.current) setIconUrl(url); // a newer upload or a typed link wins
    } catch (e) {
      if (gen === uploadGen.current) toast({ kind: "err", text: (e as Error).message });
    } finally {
      if (gen === uploadGen.current) setUploading(false);
    }
  }

  /** Transaction 2: register the coin, open the market (with the exact opening buy), share it. The
   *  launchpad terms must still be `shown` (the market keeps them for life); the creation fee may not
   *  exceed the fee shown either (max_create_fee). */
  async function openMarket(who: ReturnType<typeof captureSigner>, p: SuiPendingLaunch, shown: SuiLaunchpadState, label: string, known?: SuiPublished & { mintedEpoch?: bigint }) {
    setBusyLabel("Step 2 of 2: confirm in your wallet…");
    const { tx, openingBuy, createFee, status, plan, appFee } = await createMarketTx(lp, {
      coinType: p.coinType, pendingLaunchId: p.pendingLaunchId, sender: who.account.address, initialBuy: buyRaw ?? 0n, maxCreateFee: shown.createFee, shown,
      known: known ? { pending: known.pending, registryCurrency: known.registryCurrency, mintedEpoch: known.mintedEpoch } : undefined,
      custom: custom ?? null,
      bundle: bundleLegs,
    });
    who.check();
    // Every payment split from gas (opening buy and bundled buys; refunds come back to gas), plus the
    // app fee on the bundled buys, paid in the same transaction.
    const prepared = await prepareSuiTx(lp, tx, { sender: who.account.address, spend: createFee + (openingBuy ? openingBuy.payment : 0n) + plan.legs.reduce((sum, l) => sum + l.payment, 0n) + appFee, legs: plan.legs.length });
    const executed = await signAndExecute(lp, signer, who, prepared);
    const market = marketIdFromEffects(lp, executed, p.coinType);
    writePending(lp, who.account.address, null);
    setSteps(["done", "done"]);
    const shownLabel = status.pending?.symbol || label;
    setCreated({ market, label: shownLabel });
    toast({ kind: "ok", text: `$${shownLabel} is live on ${cfg.label}` });
    onCreated(market);
  }

  async function launch() {
    if (busyRef.current || formBlocked || !lpState) return;
    // The launchpad's terms as read (unscaled): what createMarketTx compares with the live ones.
    const shown = lpRead ?? lpState;
    const label = symbol;
    const openingPayment = buyRaw ?? 0n;
    busyRef.current = true;
    setBusy(true);
    setBusyLabel("Step 1 of 2: confirm in your wallet…");
    setSteps(["active", "idle"]);
    // Filled when transaction 1's effects arrive, before the wait for the index.
    const tx1: { saved?: SuiPendingLaunch; out?: SuiPublished } = {};
    let phase: "prepare" | "sign" | "open" = "prepare";
    let signerAddress = "";
    try {
      const who = captureSigner(signer);
      signerAddress = who.account.address;
      // Preflight: launches must be open (the coin's init cannot check), the package must mint the
      // supply this page shows, and every term shown (fees, curve) must still be the live one.
      const [live, constants] = await Promise.all([suiLaunchpadState(lp), suiLaunchConstants(lp)]);
      if (live.paused) { setConfig({ value: live }); throw new Error("New launches are paused right now. Trading is not affected."); }
      if (constants.totalSupply !== SUI_TOTAL_SUPPLY || constants.decimals !== lp.decimals) throw new Error("The launchpad's token supply is not the one this page shows. Nothing was sent.");
      const changed = suiLaunchTermsChanged(shown, live);
      if (changed) throw new SuiTermsChangedError(changed, live);
      const template = await loadTemplate();
      who.check();
      // Transaction 1 of 2: publish the patched coin module, then make its package immutable.
      const { tx, token } = publishTokenTx(lp, template, meta, who.account.address);
      const prepared = await prepareSuiTx(lp, tx, { sender: who.account.address, spend: 0n });
      // Both transactions must be affordable before the first is signed: a coin whose market cannot
      // open for lack of SUI would sit half-launched.
      // Coin objects plus the address balance (SUI held outside coin objects is spendable too).
      const [coins, ab] = await Promise.all([listCoinObjects(lp, who.account.address, SUI_COIN_TYPE), suiAddressBalance(lp, who.account.address, SUI_COIN_TYPE)]);
      const held = coins.reduce((s, c) => s + c.balance, 0n) + ab;
      const bundlePayment = bundleLegs.reduce((sum, l) => sum + l.payment, 0n);
      // The app fee on the bundled buys, as transaction 2 will carry it (0 without a bundle).
      const bundleAppFee = planned.plan?.bundleAppFee ?? 0n;
      const fixedNeed = prepared.budget + live.createFee + openingPayment + SUI_CREATE_GAS_RESERVE * (bundleLegs.length > 0 ? 2n : 1n) + suiBundleGas(bundleLegs.length);
      const needed = fixedNeed + bundlePayment + bundleAppFee;
      if (held < needed) {
        const room = bundleLegs.length && held > fixedNeed ? suiBundleBudget(held - fixedNeed) : 0n;
        throw new Error(`Launching needs about ${formatSuiAmount(needed, lp.nativeDecimals, 4)} SUI for both transactions (launch fee, opening buy${bundleLegs.length ? `, bundled buys, the ${APP_SWAP_FEE_LABEL} app fee on them` : ""} and gas); this account holds ${formatSuiAmount(held, lp.nativeDecimals, 4)} SUI.${room > 0n ? ` The bundled wallets can get at most ${formatSuiAmount(room, lp.nativeDecimals, 4)} SUI in total.` : ""} Nothing was sent.`);
      }
      phase = "sign";
      const executed = await signAndExecute(lp, signer, who, prepared, (done) => {
        // Final on chain: keep the resume point now, not after the index catches up.
        try {
          const out = parsePublishEffects(lp, done, who.account.address, token);
          tx1.out = out;
          tx1.saved = { packageId: out.packageId, pendingLaunchId: out.pending.objectId, coinType: out.coinType };
          writePending(lp, who.account.address, tx1.saved);
          setSteps(["done", "idle"]);
          setBusyLabel("Coin published. Preparing step 2…");
        } catch {
          /* found again below, from the chain, by the transaction's digest */
        }
      });
      phase = "open";
      if (!tx1.saved || !tx1.out) {
        setUnconfirmed({ owner: suiId(who.account.address) ?? who.account.address, digest: executed.digest, round: 0 });
        setSteps(["checking", "idle"]);
        return;
      }
      setPending(tx1.saved);
      setSteps(["done", "active"]);
      // Transaction 2 of 2, from the objects transaction 1 created (never predicted ids).
      await waitForGasCoin(lp, who.account.address, executed);
      await openMarket(who, tx1.saved, shown, label, { ...tx1.out, mintedEpoch: executed.epoch !== null ? BigInt(executed.epoch) : undefined });
    } catch (e) {
      if (e instanceof SuiTermsChangedError) setConfig({ value: e.launchpad });
      if (phase === "sign" && e instanceof SuiUnconfirmedError) {
        // Signed and sent, outcome unknown: look for it on chain instead of offering a second publish.
        setUnconfirmed({ owner: suiId(signerAddress) ?? signerAddress, digest: e.digest, round: 0 });
        setSteps(["checking", "idle"]);
      } else {
        setSteps(phase === "open" ? ["done", "error"] : ["error", "idle"]);
        toast({ kind: "err", text: explainSuiError(e) });
      }
      setRefresh((r) => r + 1); // re-read the launchpad (fee, pause, terms) and where the launch stands
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function finish(label: string) {
    if (busyRef.current || !pending || !lpState) return;
    // The launchpad's terms as read (unscaled): what createMarketTx compares with the live ones.
    const shown = lpRead ?? lpState;
    busyRef.current = true;
    setBusy(true);
    setSteps(["done", "active"]);
    try {
      await openMarket(captureSigner(signer), pending, shown, label);
    } catch (e) {
      if (e instanceof SuiTermsChangedError) setConfig({ value: e.launchpad });
      setSteps(["done", "error"]);
      toast({ kind: "err", text: explainSuiError(e) });
      setRefresh((r) => r + 1);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  /** Continue a launch found on chain. */
  function adopt(l: SuiOwnedLaunch) {
    if (busyRef.current || !owner) return;
    const p: SuiPendingLaunch = { packageId: l.packageId, pendingLaunchId: l.pendingLaunchId, coinType: l.coinType };
    writePending(lp, owner, p);
    setPending(p);
    setSteps(["done", "idle"]);
  }

  /** Put the launch aside on this page. The coin stays published, and the chain lookup lists it again. */
  function discard() {
    if (owner) writePending(lp, owner, null);
    setPending(null);
    setSteps(["idle", "idle"]);
  }

  const field = "input mt-1";
  const supplyText = lpState ? formatSuiAmount(lpState.totalSupply, lp.decimals, 0) : "1,000,000,000";
  const feeLine = lpState && (
    <p className="text-[11px] text-mut">
      Launch fee {formatSuiAmount(lpState.createFee, lp.nativeDecimals)} SUI · trade fee {(Number(lpState.feeBps) / 100).toFixed(2).replace(/\.?0+$/, "")}% · plus network gas for two transactions.
      {appBps > 0 ? (
        <span className="mt-1 block" data-fee="app">
          {moveAppFeeLabel(appBps)} on every buy (your opening buy and the bundled buys), on top of the trade fee, taken from each amount by the pad contract in the same transaction{planned.plan && planned.plan.appFeeInside > 0n ? `: ${formatSuiAmount(planned.plan.appFeeInside, lp.nativeDecimals, 6)} SUI` : ""}.
        </span>
      ) : bundleLegs.length > 0 && (
        <span className="mt-1 block" data-fee="app">
          App fee {APP_SWAP_FEE_LABEL} on the bundled buys: {planned.plan ? `${formatSuiAmount(planned.plan.bundleAppFee, lp.nativeDecimals, 6)} SUI` : "-"}, on top of the trade fee, paid in the same transaction. Your own opening buy pays no app fee.
        </span>
      )}
      <span className="mt-1 block rounded-lg border border-line/60 p-2 text-mut" data-disclosure="onchain-fee">{moveFeeDisclosure(moveFeeSplit(lpState.feeBps, lpState.creatorShareBps), SUI_OTHER_DEXES)}</span>
      {lp.appFeeEntry && <span className="mt-1 block rounded-lg border border-line/60 p-2 text-mut" data-disclosure="platform-share">{moveShareDisclosure(share)}</span>}
      {lp.appFeeEntry && cutBps > 0n && <span className="mt-1 block rounded-lg border border-line/60 p-2 text-mut" data-disclosure="supply-cut">{moveSupplyCutDisclosure(cutBps)}</span>}
      {realFundsNote(cfg) && <span className="mt-1 block rounded-lg border border-warn/30 bg-warn/5 p-2 text-warn">{realFundsNote(cfg)}</span>}
      {moveCommunityFeature(cfg.move) && <span className="mt-1 block rounded-lg border border-line/60 p-2 text-mut" data-disclosure="creator-rewards">The platform can reassign this token&apos;s creator rewards and tax receiver (e.g. to the community). It can never move the pool&apos;s liquidity or anyone&apos;s tokens.</span>}
    </p>
  );
  const bundleEditor = (
    <BundleWallets
      chainLabel={cfg.label} native="SUI" decimals={lp.nativeDecimals} isAddress={isSuiAddress} addressHint="0x…(64 hex)"
      generate={suiBurner} secretLabel={SUI_SECRET_LABEL} capacity={SUI_BUNDLE_CAPACITY} onChange={setBundleWallets}
      projection={bundleProjection} keysSaved={keysSaved} onKeysSaved={setKeysSaved} disabled={busy}
      fileStem={`sui-${(symbol || "launch").toLowerCase()}`} defaultCount={5}
    />
  );
  const bundleNote = (
    <p className="text-[11px] text-mut">
      You pay every wallet inside the market&apos;s opening transaction (all {SUI_BUNDLE_CAPACITY.atLaunch} fit in it), right after your opening buy and before anyone else can trade; each wallet gets exactly the tokens shown. Your buys are never limited by launch rules. A buy that sells out the curve must be the last one.
      {appBps > 0 ? `Every buy pays the app fee of ${APP_SWAP_FEE_LABEL} from its own amount, in the same transaction.` : `The bundled buys pay the app fee of ${APP_SWAP_FEE_LABEL} on top, in the same transaction.`}
    </p>
  );
  const bundleSection = (
    <details className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5" open={bundleWallets.length > 0}>
      <summary className="cursor-pointer text-xs font-semibold">Bundled buys (optional, up to {SUI_BUNDLE_CAPACITY.atLaunch} wallets)</summary>
      <div className="mt-2 space-y-1.5">{bundleEditor}{bundleNote}</div>
    </details>
  );
  // Step 2 view: the wallets chosen before step 1 stay as they were (re-opening the editor starts over).
  const pendingBundleSection = bundleWallets.length > 0 && !editBundle ? (
    <div className="space-y-1 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-[11px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">Bundled buys: {bundleWallets.length} wallets, {formatSuiAmount(bundleLegs.reduce((a, l) => a + l.payment, 0n), lp.nativeDecimals, 4)} SUI{planned.plan ? (appBps > 0 ? " (app fee included)" : ` + app fee ${formatSuiAmount(planned.plan.bundleAppFee, lp.nativeDecimals, 6)} SUI`) : ""}</span>
        <button type="button" className="text-acc hover:underline" disabled={busy} onClick={() => setEditBundle(true)}>Change</button>
      </div>
      {bundleProjection?.totalPct != null && <p className="text-mut">{bundleProjection.totalPct.toFixed(2)}% of supply · {bundleProjection.note}</p>}
    </div>
  ) : bundleSection;
  const openingInput = (unit: string) => (
    <label className="block">
      <span className="label">Your opening buy (SUI, optional)</span>
      <input className={field} inputMode="decimal" autoComplete="off" maxLength={40} disabled={busy} value={initialBuy} onChange={(e) => setInitialBuy(e.target.value.trim())} placeholder="0" aria-invalid={buyRaw === null} />
      {opening && opening.tokensOut > 0n && (
        <span className="mt-1 block text-[11px] text-mut">
          You get exactly {formatSuiAmount(opening.tokensOut, lp.decimals, 2)} {unit} for {formatSuiAmount(quotedSpend(opening), lp.nativeDecimals, 6)} SUI{price ? ` (${usdText(Number(quotedSpend(opening)) / 10 ** lp.nativeDecimals, price)})` : ""} at the opening price
          {opening.graduates ? ", which sells out the curve and graduates the market immediately (the rest of your amount is refunded in the same transaction)" : ""}. It runs inside the market&apos;s creation, so nobody can buy before you.
        </span>
      )}
    </label>
  );
  const configNote = !lpState && !config?.error ? (
    <p className="flex items-center gap-2 text-[11px] text-mut"><Spinner /> Reading the launchpad…</p>
  ) : systemBlock ? (
    <p className="text-[11px] text-warn">
      {systemBlock}{" "}
      {!lpState && <button type="button" className="text-acc hover:underline" onClick={() => setRefresh((r) => r + 1)}>Retry now</button>}
    </p>
  ) : null;
  const explorerLink = (kind: "object" | "tx", id: string) => `${m.explorer}/${kind}/${id}${m.explorerSuffix ?? ""}`;

  const wallet = !account ? (
    <SuiConnectList title="Connect a Sui wallet" />
  ) : wrongNetwork ? (
    <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] text-warn">Switch your wallet to <b>Sui {lp.network}</b> (and reconnect) to launch.</p>
  ) : null;
  const who = account ? (
    <p className="flex items-center justify-between text-[11px] text-mut">
      <span>{`From ${shortId(account.address)}`}</span>
      <button type="button" disabled={busy} onClick={() => disconnect()} className="text-acc hover:underline disabled:opacity-60">Disconnect</button>
    </p>
  ) : null;

  // ─── done (the page normally moves on to the new market by itself) ───
  if (created) {
    return (
      <div className="glass space-y-3 p-4">
        <h3 className="font-display font-bold text-acc">${created.label} is live</h3>
        <Progress steps={["done", "done"]} packageLink={pending ? explorerLink("object", pending.packageId) : undefined} />
        <button type="button" className="btn-primary w-full" onClick={() => onCreated(created.market)}>Open the market</button>
      </div>
    );
  }

  // ─── a signed transaction 1 whose answer was lost ───
  if (unconfirmed && unconfirmed.owner === owner && !pending) {
    const u = unconfirmed;
    return (
      <div className="glass space-y-3 p-4">
        <div>
          <h3 className="font-display font-bold text-acc">Checking your launch</h3>
          <p className="mt-1 text-xs leading-relaxed text-mut">
            Your wallet signed step 1, but the network&apos;s answer was lost. Publishing again could create a second coin, so this page first looks for it on chain.
          </p>
        </div>
        <Progress steps={["checking", "idle"]} />
        <p className="text-[11px] text-mut">
          Transaction <a href={explorerLink("tx", u.digest)} target="_blank" rel="noreferrer" className="num text-acc hover:underline">{shortId(u.digest)} ↗</a>
        </p>
        {unconfirmedChecking ? (
          <p className="flex items-center gap-2 text-[11px] text-mut"><Spinner /> Looking for it on chain…</p>
        ) : (
          <>
            <p className="text-[11px] text-warn">
              It has not shown up on chain yet. If your wallet lists it as successful, check again in a moment. Start over only if you are sure it failed: if it went through, you would publish a second coin.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" className="btn-ghost" onClick={() => setUnconfirmed({ ...u, round: u.round + 1 })}>Check again</button>
              <button type="button" className="btn-ghost" onClick={() => { setUnconfirmed(null); setSteps(["idle", "idle"]); setRefresh((r) => r + 1); }}>It failed: start over</button>
            </div>
          </>
        )}
      </div>
    );
  }

  // ─── a launch waiting for its second transaction ───
  if (pending) {
    const status = resume?.status;
    const pendingOwner = status?.pending?.owner ?? null;
    const mine = !!owner && pendingOwner !== null && pendingOwner === owner;
    const found = owned?.list.find((l) => l.pendingLaunchId === pending.pendingLaunchId);
    const label = status?.pending?.symbol || found?.symbol || structName(pending);
    // Step 2 is NOT blocked by a pause for a token minted before (or in) the pause epoch.
    const step2Blocked = !lpState ? (config?.error ? `Couldn't read the launchpad (${config.error}). Retrying…` : "Reading the launchpad…")
      : status?.pending && pauseBlocksCreate(lpState, status.pending.mintedEpoch) ? "New launches were paused before this token was minted, so its market cannot open until they resume."
      : buyBlocked || bundleProblem;
    return (
      <div className="glass space-y-3 p-4">
        <div>
          <h3 className="font-display font-bold text-acc">{status?.market && !busy ? "Your market is live" : `Finish launching $${label}`}</h3>
          <p className="mt-1 text-xs leading-relaxed text-mut">Your coin is published. One more transaction opens its market.</p>
        </div>
        <Progress steps={status?.market && !busy ? ["done", "done"] : steps} packageLink={explorerLink("object", pending.packageId)} />
        {busy ? (
          // The launch in progress speaks for itself; the chain status (which can lag) waits until it ends.
          <button type="button" className="btn-primary flex w-full items-center justify-center gap-2" disabled>
            <Spinner />{busyLabel || "Step 2 of 2: confirm in your wallet…"}
          </button>
        ) : !resume ? (
          <p className="flex items-center gap-2 text-[11px] text-mut"><Spinner /> Checking the launch on chain…</p>
        ) : resume.error ? (
          <>
            <p className="text-[11px] text-warn">Couldn&apos;t check the launch ({resume.error}). Retrying…</p>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" className="btn-ghost" onClick={() => setRefresh((r) => r + 1)}>Check again</button>
              <button type="button" className="btn-ghost" onClick={discard}>Set it aside</button>
            </div>
            {who}
          </>
        ) : status?.market ? (
          <>
            <p className="text-[11px] text-mut">Its market is already live.</p>
            <button type="button" className="btn-primary w-full" onClick={() => { const market = status.market!; discard(); onCreated(market); }}>Open the market</button>
          </>
        ) : !status?.pending ? (
          <>
            {/* Right after step 1 the index can lag a few seconds behind the chain: "not found" is
                re-checked on its own, and only final once the coin's market does not exist either. */}
            <p className="text-[11px] text-warn">This coin&apos;s PendingLaunch was not found and no market exists for it yet. If you just published it, check again in a moment.</p>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" className="btn-ghost" onClick={() => setRefresh((r) => r + 1)}>Check again</button>
              <button type="button" className="btn-ghost" onClick={discard}>Start a new launch</button>
            </div>
          </>
        ) : (
          <>
            {openingInput(`$${label}`)}
            {pendingBundleSection}
            {bundleProblem && <p className="text-[11px] text-warn">{bundleProblem}</p>}
            {feeLine}
            {wallet ?? (
              <>
                {!mine && <p className="text-[11px] text-warn">This launch belongs to {pendingOwner ? shortId(pendingOwner) : "another account"}. Connect that wallet to finish it.</p>}
                {step2Blocked && <p className="text-[11px] text-warn">{step2Blocked}</p>}
                <button type="button" className="btn-primary flex w-full items-center justify-center gap-2" disabled={!mine || !!step2Blocked} onClick={() => finish(label)}>
                  {steps[1] === "error" ? "Retry step 2 of 2" : "Open the market (2 of 2)"}
                </button>
                {who}
              </>
            )}
            <button type="button" className="w-full text-center text-[11px] text-mut hover:text-fg" onClick={discard}>
              Set it aside for now (the coin stays published; it is listed here again when you return)
            </button>
          </>
        )}
      </div>
    );
  }

  // ─── a new launch: both transactions in one flow ───
  const unfinished = owned && owned.owner === owner ? owned.list : [];
  return (
    <div className="glass space-y-3 p-4">
      <div>
        <h3 className="font-display font-bold text-acc">Launch on {cfg.label}</h3>
        <p className="mt-1 text-xs leading-relaxed text-mut">
          Two wallet confirmations: the first publishes your coin ({supplyText} supply, minted once, fixed forever), the second opens its market. It trades on a bonding curve and graduates into a pool whose liquidity can never be withdrawn. If the page closes in between, come back here to finish.
        </p>
      </div>
      {unfinished.length > 0 && !busy && (
        <div className="space-y-1.5 rounded-lg border border-acc/30 bg-acc/5 p-2.5 text-[11px]">
          <p className="text-mut">{unfinished.length === 1 ? "You have a published coin whose market is not open yet:" : `You have ${unfinished.length} published coins whose market is not open yet:`}</p>
          {unfinished.slice(0, 3).map((l) => (
            <div key={l.pendingLaunchId} className="flex items-center justify-between gap-2">
              <span className="truncate"><b>${l.symbol}</b> <span className="text-mut">{l.name}</span></span>
              <button type="button" className="shrink-0 text-acc hover:underline" onClick={() => adopt(l)}>Finish it</button>
            </div>
          ))}
        </div>
      )}
      <label className="block"><span className="label">Name</span><input className={field} value={name} maxLength={32} disabled={busy} onChange={(e) => setName(e.target.value)} placeholder="Sui Cat" /></label>
      <label className="block"><span className="label">Symbol</span><input className={field} value={symbol} maxLength={10} disabled={busy} onChange={(e) => setSymbol(e.target.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase())} placeholder="SCAT" /></label>
      <label className="block"><span className="label">Description (optional)</span><textarea className={`${field} min-h-[72px]`} value={description} maxLength={1000} disabled={busy} onChange={(e) => setDescription(e.target.value)} placeholder="What is this token about? (plain ASCII text)" /></label>
      <div>
        <span className="label">Image</span>
        <div className="mt-1 flex items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {iconUrl && !imageProblem(iconUrl) ? <img src={iconUrl.replace(/^ipfs:\/\//i, "https://ipfs.io/ipfs/")} alt="" className="h-14 w-14 rounded-xl object-cover" /> : <span className="grid h-14 w-14 place-items-center rounded-xl border border-dashed border-white/15 text-mut">+</span>}
          <div className="flex-1 space-y-1.5">
            <button type="button" className="btn-ghost btn-sm" disabled={uploading || busy} onClick={() => fileRef.current?.click()}>{uploading ? <><Spinner /> Uploading…</> : "Upload image"}</button>
            <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
            <input className="input text-xs" value={iconUrl} disabled={busy || uploading} onChange={(e) => { uploadGen.current++; setIconUrl(e.target.value.trim()); }} placeholder="or paste https:// / ipfs:// link" />
          </div>
        </div>
      </div>
      {openingInput(symbol ? `$${symbol}` : "tokens")}
      {bundleSection}
      {feeLine}
      {preview?.key === previewKey && preview.coin && <p className="text-[11px] text-mut">Coin module ready: <span className="num text-fg">{preview.coin}</span></p>}
      <Progress steps={steps} />
      {configNote}
      {wallet ?? (
        <>
          {!systemBlock && formProblem && touched && <p className="text-[11px] text-warn">{formProblem}</p>}
          <button type="button" className="btn-primary flex w-full items-center justify-center gap-2" disabled={busy || uploading || !!formBlocked} onClick={launch}>
            {busy && <Spinner />}{busy ? busyLabel : uploading ? "Uploading image…" : `Launch ${symbol || "token"}`}
          </button>
          {who}
        </>
      )}
    </div>
  );
}

export function SuiCreate(props: { cfg: LaunchpadChain; onCreated: (market: string) => void; custom?: SuiCustomLaunch | null }) {
  const lp = useMemo(() => suiLaunchpadConfig(props.cfg.move), [props.cfg.move]);
  if (!lp) return <p className="text-sm text-warn">This Sui launchpad is not configured.</p>;
  return (
    <SuiWalletProviders lp={lp}>
      <Inner cfg={props.cfg} lp={lp} onCreated={props.onCreated} custom={props.custom} />
    </SuiWalletProviders>
  );
}
