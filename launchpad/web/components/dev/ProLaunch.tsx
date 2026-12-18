"use client";
import { ChainStatusChip } from "@/components/ChainStatusChip";
import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { CHAINS, SOLANA_LIVE, TRON_LIVE, NEAR_LIVE, STELLAR_LIVE, getChain } from "@/lib/chains";
import {
  MIN_START_LIQUIDITY_USD, PRESETS_KEY, afterBuys, isEvmPreset, isSolanaPreset, nativeForUsd, parsePresets, spendToReach, suiCurve, summary, upsertPreset,
  type LaunchPreset,
} from "@/lib/dev/curve";
import { SUI_CUSTOM_MIN_VIRTUAL_NATIVE, suiCustomLaunchProblem, type SuiCustomLaunch } from "@/lib/move/suiLaunchpad";
import { EvmCurveLaunch, customCurveChains } from "./EvmCurveLaunch";
import { ProStudio } from "@/lib/client/proStudio";
import { Field, num, usd, useNativeUsd, liveUsd, priceWaitText, UsdNativeField } from "./devUi";
import { STARKNET_LIVE } from "@/lib/starknet/deployments";
import { StarknetProTab } from "@/components/starknet/ChainEntries";
import { LearnMore } from "@/components/LearnMore";

const loading = () => <div className="glass p-4 text-sm text-mut">Loading the launch form…</div>;
const SuiCreate = dynamic(() => import("@/components/move/SuiCreate").then((m) => m.SuiCreate), { ssr: false, loading });
// @solana/kit and the Wallet Standard registry load only when the Solana tab opens.
const SolanaLaunch = dynamic(() => import("@/components/sol/SolanaLaunch").then((m) => m.SolanaLaunch), { ssr: false, loading });
// The TronLink adapter loads only when the Tron tab opens.
const TronLaunch = dynamic(() => import("@/components/tron/TronLaunch").then((m) => m.TronLaunch), { ssr: false, loading });
// The NEAR wallet selector loads only when the NEAR tab opens (the same form as /near/create).
const NearLaunch = dynamic(() => import("@/components/near/NearLaunch").then((m) => m.NearLaunch), { ssr: false, loading });
// The Stellar SDK and wallet modules load only when the Stellar tab opens (the same form as /stellar/create).
// Arc: the create studio itself, every setting open (lib/client/proStudio.ts).
const ArcStudio = dynamic(() => import("@/app/(site)/create/page"), { ssr: false, loading });
const StellarLaunch = dynamic(() => import("@/components/stellar/StellarLaunch").then((m) => m.StellarLaunch), { ssr: false, loading });

type ChainTab = { key: string; label: string; ready: boolean; soon: boolean; note: string };
// The EVM tab always renders its panel: with no upgraded pad deployed it says so itself, and
// it is badged "soon" until at least one chain's pad has `curveCustom`.
// Sui MAINNET: offered only once lib/generated/move-mainnet.json holds its deployment (CHAINS has it).
const SUI_MAINNET_LIVE = CHAINS.some((c) => c.key === "sui-mainnet");
// Owner 2026-11-02: "pro launch for now needs to be only for arc" - the other tabs stay built, just not offered.
const PRO_ARC_ONLY = true;
const ALL_TABS: ChainTab[] = [
  ...(SUI_MAINNET_LIVE ? [{ key: "sui-mainnet", label: "Sui", ready: true, soon: false, note: "" }] : []),
  { key: "sui", label: "Sui testnet", ready: true, soon: false, note: "" },
  { key: "evm", label: "EVM pads", ready: true, soon: customCurveChains().length === 0, note: "" },
  // Live only once a Solana chain in lib/chains.ts is marked deployed (SOLANA_LIVE).
  { key: "solana", label: SOLANA_LIVE.length === 1 ? SOLANA_LIVE[0].label : "Solana", ready: SOLANA_LIVE.length > 0, soon: SOLANA_LIVE.length === 0,
    note: "Coming soon: this tab opens once the Solana pad is live." },
  // Live only once a Tron network in lib/tron/deployments.ts is deployed (TRON_LIVE).
  { key: "tron", label: TRON_LIVE.length === 1 ? TRON_LIVE[0].label : "Tron", ready: TRON_LIVE.length > 0, soon: TRON_LIVE.length === 0,
    note: "Coming soon: this tab opens once the Tron pad is live." },
  // Live only once a NEAR chain in lib/chains.ts is marked deployed (NEAR_LIVE).
  { key: "near", label: NEAR_LIVE.length === 1 ? NEAR_LIVE[0].label : "NEAR", ready: NEAR_LIVE.length > 0, soon: NEAR_LIVE.length === 0,
    note: "Coming soon: this tab opens once the NEAR pad is live." },
  // Live only once a Stellar chain in lib/chains.ts is marked deployed (STELLAR_LIVE).
  { key: "stellar", label: STELLAR_LIVE.length === 1 ? STELLAR_LIVE[0].label : "Stellar", ready: STELLAR_LIVE.length > 0, soon: STELLAR_LIVE.length === 0,
    note: "Coming soon: this tab opens once the Stellar pad is live." },
  // Starknet: launches run on STARKPad (/starknet), its own app; this tab links into its studio.
  { key: "starknet", label: "Starknet", ready: STARKNET_LIVE.length > 0, soon: STARKNET_LIVE.length === 0, note: "Starknet launches run on STARKPad." },
];
const CHAIN_TABS: ChainTab[] = PRO_ARC_ONLY ? [{ key: "arc", label: "Arc", ready: true, soon: false, note: "" }] : ALL_TABS;

/** Passed while the settings do not parse: SuiCreate then blocks the launch with the reason,
 *  instead of falling back to a default-curve launch the creator did not ask for. */
const INVALID: SuiCustomLaunch = { virtualNative: 0n, antiSnipeBps: 0n, antiSnipeDurationMs: 0n, allowlist: [], allowlistWindowMs: 0n, maxBuyBps: 0n, maxBuyWindowMs: 0n };
const FLOOR_SUI = Number(SUI_CUSTOM_MIN_VIRTUAL_NATIVE / 1_000_000_000n);
const SPEND_ROWS = [20, 100, 1_000, 10_000];

const blank = (virtualNative: number): LaunchPreset => ({
  name: "", chain: "sui", virtualNative, antiSnipePct: 0, antiSnipeMinutes: 0, maxBuyPct: 0, maxBuyMinutes: 0,
  allowlist: "", allowlistMinutes: 0, openingBuy: "",
});

export function ProLaunch() {
  const router = useRouter();
  const [tab, setTab] = useState(PRO_ARC_ONLY ? "arc" : SUI_MAINNET_LIVE ? "sui-mainnet" : "sui");
  const price = useNativeUsd("SUI");
  const sui = liveUsd(price); // 0 unless a LIVE price answered (never the fixed anchor)
  const [s, setS] = useState<LaunchPreset>(() => blank(FLOOR_SUI));
  const [vnText, setVnText] = useState(String(FLOOR_SUI));
  const [presets, setPresets] = useState<LaunchPreset[]>([]);
  const [presetName, setPresetName] = useState("");

  useEffect(() => {
    try { setPresets(parsePresets(localStorage.getItem(PRESETS_KEY))); } catch { /* storage off */ }
  }, []);
  const savePresets = (list: LaunchPreset[]) => {
    setPresets(list);
    try { localStorage.setItem(PRESETS_KEY, JSON.stringify(list)); } catch { /* storage off */ }
  };

  const set = <K extends keyof LaunchPreset>(k: K, v: LaunchPreset[K]) => setS((p) => ({ ...p, [k]: v }));
  const vn = num(vnText);
  const allowlist = useMemo(() => s.allowlist.split(/[\s,]+/).map((a) => a.trim()).filter(Boolean), [s.allowlist]);

  // What create_custom receives. Percentages to bps, minutes to ms; the chain re-checks all of it.
  const custom = useMemo<SuiCustomLaunch | null>(() => {
    if (!Number.isFinite(vn) || vn <= 0) return null;
    const bps = (pct: number) => BigInt(Math.round(pct * 100));
    const ms = (min: number) => BigInt(Math.round(min * 60_000));
    try {
      return {
        virtualNative: BigInt(Math.round(vn * 1e9)),
        antiSnipeBps: bps(s.antiSnipePct), antiSnipeDurationMs: s.antiSnipePct > 0 ? ms(s.antiSnipeMinutes) : 0n,
        allowlist, allowlistWindowMs: allowlist.length > 0 ? ms(s.allowlistMinutes) : 0n,
        maxBuyBps: bps(s.maxBuyPct), maxBuyWindowMs: s.maxBuyPct > 0 ? ms(s.maxBuyMinutes) : 0n,
      };
    } catch {
      return null;
    }
  }, [vn, s, allowlist]);
  const problem = !custom ? "Enter the starting virtual liquidity." : suiCustomLaunchProblem(custom);

  const curve = suiCurve(Number.isFinite(vn) && vn > 0 ? vn : FLOOR_SUI);
  const sum = sui > 0 ? summary(curve, sui) : null;
  const floorForUsd = sui > 0 ? Math.max(FLOOR_SUI, nativeForUsd(MIN_START_LIQUIDITY_USD, sui)) : FLOOR_SUI;

  const loadPreset = (p: LaunchPreset) => { setS(p); setVnText(String(p.virtualNative)); setPresetName(p.name); };
  const save = () => {
    const name = presetName.trim().slice(0, 40);
    if (!name) return;
    // Both Sui tabs share Sui presets (chain "sui"): any other key would read as an EVM preset.
    savePresets(upsertPreset(presets, { ...s, name, chain: tab === "sui-mainnet" ? "sui" : tab, virtualNative: vn }));
  };

  const active = CHAIN_TABS.find((c) => c.key === tab)!;
  const suiPresets = presets.filter((p) => !isEvmPreset(p) && !isSolanaPreset(p));
  const suiCfg = getChain(tab === "sui-mainnet" ? "sui-mainnet" : "sui");

  return (
    <div className="form-studio space-y-4">
      {!PRO_ARC_ONLY && <header className="space-y-1">
        <h1 className="font-display text-2xl font-semibold tracking-[-0.02em] sm:text-3xl">Pro launch</h1>
        <p className="max-w-2xl text-sm text-mut">
          Every launch setting in one place. <LearnMore to="launches" />
        </p>
      </header>}

      {CHAIN_TABS.length > 1 && <div className="flex flex-wrap gap-2" role="tablist" aria-label="Chain">
        {CHAIN_TABS.map((c) => (
          <button key={c.key} type="button" role="tab" aria-selected={tab === c.key} onClick={() => setTab(c.key)}
            className={clsx("rounded-full border px-3.5 py-1.5 text-sm font-medium transition", tab === c.key ? "border-acc bg-acc/10 text-acc" : "border-line text-mut hover:border-white/25 hover:text-fg")}>
            <span className="inline-flex items-center gap-1.5">{c.label}{c.soon && <ChainStatusChip badge="soon" />}</span>
          </button>
        ))}
      </div>}

      {!active.ready ? (
        <div className="glass p-4 text-sm text-mut">{active.note} <LearnMore to="networks" /></div>
      ) : tab === "arc" ? (
        <ProStudio.Provider value><ArcStudio /></ProStudio.Provider>
      ) : tab === "evm" ? (
        <EvmCurveLaunch presets={presets} savePresets={savePresets} />
      ) : tab === "solana" ? (
        <SolanaLaunch presets={presets} savePresets={savePresets} onLaunched={(mint, key) => router.push(`/token/${mint}?chain=${key}`)} />
      ) : tab === "tron" ? (
        <TronLaunch onLaunched={(token, key) => router.push(`/token/${token}?chain=${key}`)} />
      ) : tab === "near" ? (
        <NearLaunch cfg={NEAR_LIVE[0]} />
      ) : tab === "starknet" ? (
        <StarknetProTab />
      ) : tab === "stellar" ? (
        <StellarLaunch onLaunched={(token, key) => router.push(`/token/${token}?chain=${key}`)} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className="space-y-4">
            <section className="glass space-y-3 p-4" aria-labelledby="dev-liq">
              <h2 id="dev-liq" className="font-medium">Starting liquidity</h2>
              <UsdNativeField label="Virtual liquidity" symbol="SUI" nativeText={vnText} setNativeText={setVnText} px={sui} priceKnown={price !== null}
                invalid={!!problem && vn < FLOOR_SUI}
                hint={`At least ${sui > 0 ? `${usd(FLOOR_SUI * sui)} (${FLOOR_SUI.toLocaleString("en-US")} SUI)` : `${FLOOR_SUI.toLocaleString("en-US")} SUI`}. Less moves the price more per buy. It is virtual: no SUI leaves your wallet for it.`} />
              <div className="flex flex-wrap gap-2 text-xs">
                {[floorForUsd, 1_500, 3_000, 5_000].map((v, i) => (
                  <button key={i} type="button" className="rounded-lg border border-line bg-white/[0.015] px-3 py-1.5 text-[13px] text-mut transition hover:border-white/25 hover:text-fg" onClick={() => setVnText(String(v))}>
                    {i === 0 ? "Lowest" : i === 1 ? "Default" : ""} {sui > 0 ? `${usd(v * sui)} (${v.toLocaleString("en-US")} SUI)` : `${v.toLocaleString("en-US")} SUI`}
                  </button>
                ))}
              </div>
            </section>

            <section className="glass space-y-3 p-4" aria-labelledby="dev-rules">
              <h2 id="dev-rules" className="font-medium">Launch rules</h2>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Anti-snipe premium (%)" hint="Up to 30%, falls to 0; paid by snipers to the treasury.">
                  <input className="input mt-1" inputMode="decimal" value={s.antiSnipePct || ""} placeholder="0" onChange={(e) => set("antiSnipePct", Math.max(0, num(e.target.value)) || 0)} />
                </Field>
                <Field label="Over (minutes)" hint="Up to 60.">
                  <input className="input mt-1" inputMode="numeric" value={s.antiSnipeMinutes || ""} placeholder="0" onChange={(e) => set("antiSnipeMinutes", Math.max(0, num(e.target.value)) || 0)} />
                </Field>
                <Field label="Max buy per transaction (% of supply)" hint="0.1% to 100%.">
                  <input className="input mt-1" inputMode="decimal" value={s.maxBuyPct || ""} placeholder="0" onChange={(e) => set("maxBuyPct", Math.max(0, num(e.target.value)) || 0)} />
                </Field>
                <Field label="For (minutes)" hint="Up to 1,440 (one day).">
                  <input className="input mt-1" inputMode="numeric" value={s.maxBuyMinutes || ""} placeholder="0" onChange={(e) => set("maxBuyMinutes", Math.max(0, num(e.target.value)) || 0)} />
                </Field>
              </div>
              <Field label="Allowlist (Sui addresses, one per line)" hint="Only these wallets (and you) may buy until the window ends. Up to 500.">
                <textarea className="input mt-1 h-20 font-mono text-xs" value={s.allowlist} onChange={(e) => set("allowlist", e.target.value)} spellCheck={false} />
              </Field>
              {allowlist.length > 0 && (
                <Field label="Allowlist window (minutes)" hint="Up to 1,440.">
                  <input className="input mt-1" inputMode="numeric" value={s.allowlistMinutes || ""} placeholder="0" onChange={(e) => set("allowlistMinutes", Math.max(0, num(e.target.value)) || 0)} />
                </Field>
              )}
              <p className="text-xs text-mut">Your own buys are never limited. Sells are never taxed or blocked.</p>
            </section>

            <section className="glass space-y-3 p-4" aria-labelledby="dev-presets">
              <h2 id="dev-presets" className="font-medium">Presets</h2>
              <div className="flex gap-2">
                <input className="input" placeholder="Preset name" maxLength={40} value={presetName} onChange={(e) => setPresetName(e.target.value)} />
                <button type="button" className="btn btn-primary whitespace-nowrap" disabled={!presetName.trim() || !!problem} onClick={save}>Save preset</button>
              </div>
              {suiPresets.length === 0 ? <p className="text-xs text-mut">Saved presets stay in this browser. Load one to launch with it in one click.</p> : (
                <ul className="divide-y divide-line text-sm">
                  {suiPresets.map((p) => (
                    <li key={p.name} className="flex items-center justify-between gap-2 py-2">
                      <span className="min-w-0 truncate">{p.name} <span className="text-xs text-mut">· {p.virtualNative.toLocaleString("en-US")} SUI{p.antiSnipePct ? ` · ${p.antiSnipePct}% anti-snipe` : ""}{p.maxBuyPct ? ` · ${p.maxBuyPct}% max buy` : ""}</span></span>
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
            <section className="glass space-y-3 p-4" aria-labelledby="dev-preview">
              <h2 id="dev-preview" className="font-medium">What buyers will see</h2>
              {!sum ? <p className="text-sm text-mut">{priceWaitText(price, "SUI")}</p> : (
                <>
                  <dl className="grid grid-cols-2 gap-3 text-sm">
                    <div><dt className="text-mut">Starting market cap</dt><dd className="font-medium tabular-nums">{usd(sum.startMcapUsd)}</dd></div>
                    <div><dt className="text-mut">Real liquidity at start</dt><dd className="font-medium tabular-nums">$0</dd></div>
                    <div><dt className="text-mut">Raise to graduate</dt><dd className="font-medium tabular-nums">{Math.round(sum.graduationRaiseNative).toLocaleString("en-US")} SUI ({usd(sum.graduationRaiseUsd)})</dd></div>
                    <div><dt className="text-mut">Market cap at graduation</dt><dd className="font-medium tabular-nums">{usd(sum.graduationMcapUsd)}</dd></div>
                  </dl>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm tabular-nums">
                      <thead className="text-left text-xs text-mut"><tr><th className="py-1">Buyers spend</th><th>Market cap</th><th>Real liquidity</th><th>Price</th></tr></thead>
                      <tbody>
                        {SPEND_ROWS.map((spend) => {
                          const p = afterBuys(curve, sui, spend);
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
                    {Number.isFinite(spendToReach(curve, sui, 1_000_000))
                      ? `Reaching a $1M market cap takes about ${usd(spendToReach(curve, sui, 1_000_000))} of buying. `
                      : `The curve graduates at ${usd(sum.graduationMcapUsd)}; past that the locked pool prices every trade. `}
                    Sellers get SUI back along the curve.
                  </p>
                  {price && !price.live && <p className="text-xs text-warn">The SUI price could not be refreshed; USD figures use the last known value.</p>}
                </>
              )}
            </section>

            <section className="glass space-y-2 p-4 text-sm" aria-labelledby="dev-lp">
              <h2 id="dev-lp" className="font-medium">Liquidity at graduation</h2>
              <p className="text-mut">
                When the curve sells out, the market moves into its built-in pool, locked forever. <LearnMore to="locking" />
              </p>
            </section>

            {problem && <p className="rounded border border-warn/40 p-3 text-sm text-warn" role="alert">{problem}</p>}
            <SuiCreate cfg={suiCfg} custom={custom ?? INVALID} onCreated={(id) => router.push(`/token/${id}?chain=${suiCfg.key}`)} />
          </div>
        </div>
      )}
    </div>
  );
}
