"use client";
// /dev, EVM pads: a bonding-curve launch at a creator-chosen starting virtual liquidity
// (`Launchpad.launchCurve` / `launchCurveAndBuy`). Lists ONLY chains whose current pad is marked
// `curveCustom` in the deployment config; until one is, it says so and offers nothing.
//
// No money logic lives here: the launch goes through `launchCurveClient` /
// `launchCurveAndBuyClient` in lib/client/exec.ts, which share their bodies with the create
// page's `launchClient` / `launchAndBuyClient` (chain switch, big-blocks gate, wrap + approval,
// launch guard, receipt). The form only turns inputs into those calls' parameters.
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useAccount } from "wagmi";
import { readContract } from "wagmi/actions";
import { getAddress, parseUnits, type Address } from "viem";
import clsx from "clsx";
import { wagmiConfig } from "@/lib/wagmi";
import { CHAINS, hasCustomCurve, hasCurve, v2DexName, type LaunchpadChain } from "@/lib/chains";
import { curveCustomMin, formatWei, virtualBaseProblem, CURVE_GRAD_MULTIPLE } from "@/lib/curveCustom";
import { launchCurveClient, launchCurveAndBuyClient } from "@/lib/client/exec";
import { explainWriteError } from "@/lib/client/arcSwap";
import { needsBigBlocks } from "@/lib/client/bigBlocks";
import { simulateBundle } from "@/lib/client/curveSim";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";
import {
  MIN_START_LIQUIDITY_USD, afterBuys, evmCurve, isEvmPreset, spendToReach, summary, upsertPreset, type LaunchPreset,
} from "@/lib/dev/curve";
import { Field, num, usd, useNativeUsd, liveUsd, priceWaitText, UsdNativeField } from "./devUi";
import { LearnMore } from "@/components/LearnMore";
import { DurationSelect } from "@/components/DurationSelect";

const SPEND_ROWS = [20, 100, 1_000, 10_000];
const LOCK_OPTIONS = [{ d: 90, l: "3 months" }, { d: 180, l: "6 months" }, { d: 365, l: "1 year" }, { d: 730, l: "2 years" }];
/** The create page's limits for a meme launch: creator tax up to 2%, anti-snipe up to 30% over
 *  1..10,080 minutes, and only an ELEVATED launch tax with a window is sent. */
const TAX_CAP_PCT = 2;
const LAUNCH_TAX_CAP_PCT = 30;
const MAX_WINDOW_MIN = 10_080;
/** The pad's ceiling on its trade fee (Launchpad.MAX_TRADE_FEE_BPS): the preview's fallback. */
const FEE_CEILING_BPS = 100;

/** Wei of an 18-dp amount typed in base units, or null when it does not parse. */
function weiOf(text: string): bigint | null {
  const t = text.trim();
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  try { return parseUnits(t, 18); } catch { return null; }
}
const units = (w: bigint) => Number(formatWei(w, 18));

/** The chains this panel can launch on, in CHAINS order. Exported for the tab badge. */
export const customCurveChains = (): LaunchpadChain[] => CHAINS.filter((c) => hasCustomCurve(c));

export function EvmCurveLaunch({ presets, savePresets }: { presets: LaunchPreset[]; savePresets: (list: LaunchPreset[]) => void }) {
  const router = useRouter();
  const { address, isConnected } = useAccount();
  const chains = useMemo(() => customCurveChains(), []);
  const [key, setKey] = useState(chains[0]?.key ?? "");
  // A loaded preset may name another chain: the form remounts on that chain and starts from it.
  const [loaded, setLoaded] = useState<{ preset: LaunchPreset | null; n: number }>({ preset: null, n: 0 });
  const cfg = chains.find((c) => c.key === key) ?? chains[0];

  if (!cfg) {
    return (
      <div className="glass space-y-2 p-4 text-sm text-mut" role="status">
        <p className="font-medium text-fg">The upgraded EVM pads are being deployed.</p>
        <p>
          Coming soon: each chain appears here once its upgraded pad is live. Until then, launch from the create page. <LearnMore to="networks" />
        </p>
      </div>
    );
  }
  return <EvmForm key={`${cfg.key}:${loaded.n}`} cfg={cfg} chains={chains} initial={loaded.preset?.chain === cfg.key ? loaded.preset : null}
    onChain={(k) => { setLoaded((l) => ({ preset: null, n: l.n + 1 })); setKey(k); }}
    onLoadPreset={(p) => { setLoaded((l) => ({ preset: p, n: l.n + 1 })); setKey(p.chain); }}
    presets={presets} savePresets={savePresets}
    address={address} isConnected={isConnected} onLaunched={(token) => router.push(`/token/${token}?chain=${cfg.key}`)} />;
}

function EvmForm({ cfg, chains, initial, onChain, onLoadPreset, presets, savePresets, address, isConnected, onLaunched }: {
  cfg: LaunchpadChain; chains: LaunchpadChain[]; initial: LaunchPreset | null;
  onChain: (k: string) => void; onLoadPreset: (p: LaunchPreset) => void;
  presets: LaunchPreset[]; savePresets: (list: LaunchPreset[]) => void;
  address?: Address; isConnected: boolean; onLaunched: (token: string) => void;
}) {
  const sym = cfg.baseSymbol;
  const min = curveCustomMin(cfg)!; // the chain is listed only when this is set
  const price = useNativeUsd(cfg.nativeSymbol);
  const px = liveUsd(price); // 0 unless a LIVE price answered (never the fixed anchor)
  const [feeBps, setFeeBps] = useState(FEE_CEILING_BPS);
  useEffect(() => {
    let off = false;
    readContract(wagmiConfig, { chainId: cfg.chainId, address: getAddress(cfg.contracts.launchpad), abi: launchpadAbi, functionName: "tradeFeeBps" })
      .then((v) => { if (!off && Number(v) >= 0 && Number(v) <= FEE_CEILING_BPS) setFeeBps(Number(v)); })
      .catch(() => {}); // display only: the ceiling is the conservative preview
    return () => { off = true; };
  }, [cfg.chainId, cfg.contracts.launchpad]);

  const p0 = initial;
  const [vbText, setVbText] = useState(() => (p0 ? (p0.virtualBaseWei ? formatWei(BigInt(p0.virtualBaseWei)) : String(p0.virtualNative)) : formatWei(min)));
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [taxPct, setTaxPct] = useState(p0?.taxPct ?? 0);
  const [launchTaxPct, setLaunchTaxPct] = useState(p0?.antiSnipePct ?? 0);
  const [launchMin, setLaunchMin] = useState(p0?.antiSnipeMinutes || 10);
  const [lpMode, setLpMode] = useState<"lock" | "burn">(p0?.lpMode ?? "lock");
  const [lockDays, setLockDays] = useState(p0?.lockDays && LOCK_OPTIONS.some((o) => o.d === p0.lockDays) ? p0.lockDays : 90);
  const [openingBuy, setOpeningBuy] = useState(p0?.openingBuy ?? "");
  const [presetName, setPresetName] = useState(p0?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const vb = weiOf(vbText);
  const vbProblem = vb === null ? "Enter the starting virtual liquidity." : virtualBaseProblem(vb, min, sym);
  const openingWei = openingBuy.trim() === "" ? 0n : weiOf(openingBuy);
  const taxBps = Math.round(Math.min(TAX_CAP_PCT, Math.max(0, taxPct)) * 100);
  const launchTaxBps = Math.round(Math.min(LAUNCH_TAX_CAP_PCT, Math.max(0, launchTaxPct)) * 100);
  const antiSnipeOn = launchTaxBps > taxBps;
  const windowMin = Math.min(MAX_WINDOW_MIN, Math.max(1, Math.round(launchMin) || 1));

  const problem = vbProblem
    || (openingWei === null ? "The opening buy is not a valid amount." : "")
    || (taxPct > TAX_CAP_PCT ? `Creator tax is at most ${TAX_CAP_PCT}%.` : "")
    || (launchTaxPct > LAUNCH_TAX_CAP_PCT ? `The anti-snipe tax is at most ${LAUNCH_TAX_CAP_PCT}%.` : "")
    || (!name.trim() || !symbol.trim() ? "Name the token and give it a ticker." : "")
    || (symbol.trim().length > 10 ? "Keep the ticker to 10 characters." : "");

  const vbUnits = vb !== null && vb > 0n ? units(vb) : units(min);
  const curve = evmCurve(vbUnits, feeBps);
  const sum = px > 0 ? summary(curve, px) : null;
  const opening = vb !== null && !vbProblem && openingWei && openingWei > 0n
    ? simulateBundle([openingWei], feeBps, taxBps, vb)
    : null;
  const floorForUsd = px > 0 ? Math.max(units(min), Math.ceil((MIN_START_LIQUIDITY_USD / px) * 1e4) / 1e4) : units(min);
  const graduatesOnV2 = !!(cfg.contracts.curveGraduator && cfg.contracts.curveGraduator.trim());
  const venue = graduatesOnV2 ? `a ${v2DexName(cfg)} pair` : `a ${cfg.dex} pool`;

  const evmPresets = presets.filter((p) => isEvmPreset(p) && chains.some((c) => c.key === p.chain));
  const loadPreset = (p: LaunchPreset) => onLoadPreset(p); // remounts the form, on the preset's chain
  const save = () => {
    const n = presetName.trim().slice(0, 40);
    if (!n || vb === null || vbProblem) return;
    savePresets(upsertPreset(presets, {
      name: n, chain: cfg.key, virtualNative: vbUnits, virtualBaseWei: vb.toString(),
      antiSnipePct: launchTaxPct, antiSnipeMinutes: windowMin, maxBuyPct: 0, maxBuyMinutes: 0, allowlist: "", allowlistMinutes: 0,
      openingBuy: openingBuy.trim(), taxPct, lpMode, lockDays,
    }));
  };

  async function launch() {
    if (problem || vb === null || openingWei === null || !address) return;
    setBusy(true);
    setError("");
    try {
      const meta = { description: description.trim(), sector: "meme", utilityUrl: "" };
      // Only an ELEVATED launch tax with a window is valid, exactly as the create page sends it.
      const lb = antiSnipeOn ? Math.min(3000, launchTaxBps) : 0;
      const common = {
        name: name.trim(), symbol: symbol.trim().toUpperCase(),
        metadataURI: `data:application/json;utf8,${JSON.stringify(meta)}`,
        category: 0 as const, taxBps, lpMode: (lpMode === "burn" ? 1 : 0) as 0 | 1,
        launchTaxBps: lb, launchTaxDuration: lb > 0 ? windowMin * 60 : 0,
        lockDuration: lpMode === "lock" ? lockDays * 86400 : 0,
        holdersBps: 0, marketingBps: 0, marketing: "", virtualBase: vb,
      };
      const r = openingWei > 0n
        ? await launchCurveAndBuyClient(cfg.key, { ...common, recipients: [getAddress(address)], amounts: [openingWei] })
        : await launchCurveClient(cfg.key, common);
      onLaunched(r.token);
    } catch (e) {
      setError(explainWriteError(e, cfg.key));
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="space-y-4">
        <section className="glass space-y-3 p-4" aria-labelledby="evm-chain">
          <h2 id="evm-chain" className="font-medium">Chain</h2>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="EVM chain">
            {chains.map((c) => (
              <button key={c.key} type="button" role="radio" aria-checked={c.key === cfg.key} onClick={() => onChain(c.key)}
                className={clsx("rounded-full border px-3.5 py-1.5 text-sm font-medium transition", c.key === cfg.key ? "border-acc bg-acc/10 text-acc" : "border-line text-mut hover:border-white/25 hover:text-fg")}>
                {c.label}
              </button>
            ))}
          </div>
          {!hasCurve(cfg) && (
            <p className="text-xs text-mut">The standard curve is off on {cfg.label} (it opens at 2 {sym}). Here you set the opening yourself.</p>
          )}
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="evm-liq">
          <h2 id="evm-liq" className="font-medium">Starting liquidity</h2>
          <UsdNativeField label="Virtual liquidity" symbol={sym} nativeText={vbText} setNativeText={setVbText} px={px} priceKnown={price !== null}
            invalid={!!vbProblem} decimals={8}
            hint={`At least ${px > 0 ? `${usd(units(min) * px)} (${formatWei(min)} ${sym})` : `${formatWei(min)} ${sym}`}. Less moves the price more per buy. It is virtual: no ${sym} leaves your wallet for it. The curve graduates once ${CURVE_GRAD_MULTIPLE}x this has been raised.`} />
          <div className="flex flex-wrap gap-2 text-xs">
            {[...new Set([units(min), floorForUsd, floorForUsd * 3, floorForUsd * 5])].map((v, i) => (
              <button key={i} type="button" className="rounded-lg border border-line bg-white/[0.015] px-3 py-1.5 text-[13px] text-mut transition hover:border-white/25 hover:text-fg" onClick={() => setVbText(String(Number(v.toPrecision(9))))}>
                {i === 0 ? "Lowest " : ""}{px > 0 ? `${usd(v * px)} (${Number(v.toPrecision(6)).toLocaleString("en-US")} ${sym})` : `${Number(v.toPrecision(6)).toLocaleString("en-US")} ${sym}`}
              </button>
            ))}
          </div>
          {vbProblem && vb !== null && <p className="text-xs text-warn">{vbProblem}</p>}
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="evm-token">
          <h2 id="evm-token" className="font-medium">Token</h2>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name"><input className="input mt-1" maxLength={64} value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Ticker"><input className="input mt-1 uppercase" maxLength={10} value={symbol} onChange={(e) => setSymbol(e.target.value.replace(/\s/g, ""))} /></Field>
          </div>
          <Field label="Description (optional)">
            <textarea className="input mt-1 h-16 text-sm" maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <Field label={`Opening buy (${sym}, optional)`} hint="Bought for you in the same transaction as the launch, so nobody buys before you.">
            <input className="input mt-1" inputMode="decimal" value={openingBuy} placeholder="0" onChange={(e) => setOpeningBuy(e.target.value.replace(/[^\d.]/g, ""))} />
          </Field>
          {opening && <p className="text-xs text-mut">Gets about {opening.totalPctOfSupply.toFixed(2)}% of supply{opening.filledCurve ? " and fills the curve (it graduates in the same transaction)" : ""}.</p>}
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="evm-rules">
          <h2 id="evm-rules" className="font-medium">Launch rules</h2>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Creator tax (%)" hint={`Up to ${TAX_CAP_PCT}%, on every buy and sell, to you.`}>
              <input className="input mt-1" inputMode="decimal" value={taxPct || ""} placeholder="0" onChange={(e) => setTaxPct(Math.max(0, num(e.target.value)) || 0)} />
            </Field>
            <div />
            <Field label="Anti-snipe launch tax (%)" hint={`Up to ${LAUNCH_TAX_CAP_PCT}%, falls to the creator tax. Off unless above it.`}>
              <input className="input mt-1" inputMode="decimal" value={launchTaxPct || ""} placeholder="0" onChange={(e) => setLaunchTaxPct(Math.max(0, num(e.target.value)) || 0)} />
            </Field>
            <Field label="Over (minutes)" hint="1 to 10,080.">
              <input className="input mt-1" inputMode="numeric" value={launchMin || ""} placeholder="10" onChange={(e) => setLaunchMin(Math.max(0, num(e.target.value)) || 0)} />
            </Field>
          </div>
          <p className="text-xs text-mut">
            {antiSnipeOn ? `Buys pay ${launchTaxBps / 100}% falling to ${taxBps / 100}% over ${windowMin} minutes. ` : "No anti-snipe tax. "}
            Max buy and allowlist windows are set through the allowlisted presale on the create page, which opens the standard
            curve, so they are not available with a custom starting liquidity.
          </p>
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="evm-presets">
          <h2 id="evm-presets" className="font-medium">Presets</h2>
          <div className="flex gap-2">
            <input className="input" placeholder="Preset name" maxLength={40} value={presetName} onChange={(e) => setPresetName(e.target.value)} />
            <button type="button" className="btn btn-primary whitespace-nowrap" disabled={!presetName.trim() || !!vbProblem} onClick={save}>Save preset</button>
          </div>
          {evmPresets.length === 0 ? <p className="text-xs text-mut">Saved presets stay in this browser, with the chain they were made for.</p> : (
            <ul className="divide-y divide-line text-sm">
              {evmPresets.map((p) => (
                <li key={p.name} className="flex items-center justify-between gap-2 py-2">
                  <span className="min-w-0 truncate">{p.name} <span className="text-xs text-mut">· {chains.find((c) => c.key === p.chain)?.label} · {p.virtualBaseWei ? formatWei(BigInt(p.virtualBaseWei)) : p.virtualNative} {chains.find((c) => c.key === p.chain)?.baseSymbol}{p.antiSnipePct ? ` · ${p.antiSnipePct}% anti-snipe` : ""}</span></span>
                  <span className="flex shrink-0 gap-2">
                    <button type="button" className="text-acc hover:underline" onClick={() => loadPreset(p)}>Load</button>
                    <button type="button" className="text-mut hover:text-danger" onClick={() => savePresets(presets.filter((x) => x.name !== p.name))}>Delete</button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="space-y-4">
        <section className="glass space-y-3 p-4" aria-labelledby="evm-preview">
          <h2 id="evm-preview" className="font-medium">What buyers will see</h2>
          {!sum ? <p className="text-sm text-mut">{priceWaitText(price, cfg.nativeSymbol)}</p> : (
            <>
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div><dt className="text-mut">Starting market cap</dt><dd className="font-medium tabular-nums">{usd(sum.startMcapUsd)}</dd></div>
                <div><dt className="text-mut">Real liquidity at start</dt><dd className="font-medium tabular-nums">$0</dd></div>
                <div><dt className="text-mut">Raise to graduate</dt><dd className="font-medium tabular-nums">{Number(sum.graduationRaiseNative.toPrecision(6)).toLocaleString("en-US")} {sym} ({usd(sum.graduationRaiseUsd)})</dd></div>
                <div><dt className="text-mut">Market cap at graduation</dt><dd className="font-medium tabular-nums">{usd(sum.graduationMcapUsd)}</dd></div>
              </dl>
              <div className="overflow-x-auto">
                <table className="w-full text-sm tabular-nums">
                  <thead className="text-left text-xs text-mut"><tr><th className="py-1">Buyers spend</th><th>Market cap</th><th>Real liquidity</th><th>Price</th></tr></thead>
                  <tbody>
                    {SPEND_ROWS.map((spend) => {
                      const p = afterBuys(curve, px, spend);
                      return (
                        <tr key={spend} className="border-t border-line">
                          <td className="py-1">{usd(spend)}</td>
                          <td>{usd(p.mcapUsd)}</td>
                          <td>{usd(p.realUsd)}</td>
                          <td>{p.graduated ? "graduated" : `${p.multiple.toFixed(p.multiple < 10 ? 2 : 0)}×`}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-mut">
                {Number.isFinite(spendToReach(curve, px, 1_000_000))
                  ? `Reaching a $1M market cap takes about ${usd(spendToReach(curve, px, 1_000_000))} of buying. `
                  : `The curve graduates at ${usd(sum.graduationMcapUsd)}; past that the pool prices every trade. `}
                Figures include the {feeBps / 100}% trade fee{taxBps > 0 ? "; the creator tax is taken in tokens on top" : ""}.
              </p>
              {price && !price.live && <p className="text-xs text-warn">The {cfg.nativeSymbol} price could not be refreshed; USD figures use the last known value.</p>}
            </>
          )}
        </section>

        <section className="glass space-y-3 p-4 text-sm" aria-labelledby="evm-lp">
          <h2 id="evm-lp" className="font-medium">Liquidity at graduation</h2>
          <p className="text-mut">
            At {CURVE_GRAD_MULTIPLE}x its starting liquidity the market moves into {venue}. Your choice below cannot be changed after launch. <LearnMore to="locking" />
          </p>
          <div className="grid grid-cols-2 gap-2">
            {(["lock", "burn"] as const).map((m) => (
              <button key={m} type="button" aria-pressed={lpMode === m} onClick={() => setLpMode(m)}
                className={clsx("rounded-xl border p-3 text-left", lpMode === m ? "border-acc/60 bg-acc/5" : "border-line hover:border-fg/30")}>
                <div className="font-medium">{m === "lock" ? "Lock LP" : "Burn LP"}</div>
                <div className="mt-0.5 text-xs text-mut">{m === "lock" ? "Locked for the period you pick, then released to you." : "Sent to a dead address. Nobody can pull it."}</div>
              </button>
            ))}
          </div>
          {lpMode === "lock" && (
            <DurationSelect className="max-w-xs" label="LP lock length" presets={LOCK_OPTIONS.map((o) => o.d)}
              value={{ kind: "preset", days: lockDays }} onChange={(v) => v.kind === "preset" && setLockDays(v.days)}
              summary={() => "Counted from graduation, then released to you."} />
          )}
        </section>

        {needsBigBlocks(cfg.chainId) && (
          <p className="rounded border border-line p-3 text-xs text-mut">
            A launch on {cfg.label} needs big blocks on for your wallet. It is checked before anything is sent.
          </p>
        )}
        {problem && <p className="rounded border border-warn/40 p-3 text-sm text-warn" role="alert">{problem}</p>}
        {error && <p className="rounded border border-danger/40 p-3 text-sm text-danger" role="alert">{error}</p>}
        <button type="button" className="btn btn-primary btn-lg w-full" disabled={!!problem || busy || !isConnected} onClick={launch}>
          {busy ? "Confirm in your wallet…" : !isConnected ? "Connect a wallet to launch" : `Launch on ${cfg.label}`}
        </button>
        {/* The fee line beside the button: the same figures the preview above uses. */}
        <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[12px] text-mut" aria-label="Launch summary">
          <span>Trade fee <b className="font-mono font-semibold text-fg">{feeBps / 100}%</b></span>
          <span aria-hidden className="text-white/20">·</span>
          <span>Creator tax <b className="font-mono font-semibold text-fg">{taxBps / 100}%</b></span>
          <span aria-hidden className="text-white/20">·</span>
          <span>{lpMode === "burn" ? "LP burns at graduation" : `LP locks ${lockDays} days at graduation`}</span>
        </div>
        <p className="text-xs text-mut">
          {openingWei && openingWei > 0n
            ? `Your wallet wraps and approves the opening buy if needed, then signs one launch transaction (launchCurveAndBuy).`
            : `Your wallet signs one launch transaction (launchCurve).`}
        </p>
      </div>
    </div>
  );
}
