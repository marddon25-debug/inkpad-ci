"use client";
// /dev, Solana: launch on the UniPad Solana program (contracts/solana/pad_launch) with every
// setting exposed. Loaded only on the Solana tab (dynamic, ssr:false), so @solana/kit and the
// Wallet Standard registry never load on other pages.
//
// No money logic lives here: instructions, the opening-buy quote, the allowlist plan and the
// error sentences come from lib/sol/padSol.ts; signing and sending from lib/sol/wallet.ts.
// Every transaction is simulated before the wallet opens, except allowlist appends that need
// the init to have landed first (the RPC's preflight simulates those when they are sent).
import { Check } from "@/components/icons";
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { generateKeyPairSigner, type Address, type KeyPairSigner } from "@solana/kit";
import { SOLANA_LIVE, solanaExplorerUrl, type SolanaConfig } from "@/lib/chains";
import {
  ALLOWLIST_CHUNK, ALLOWLIST_GATE, ALLOWLIST_EXEMPT, DEFAULT_VIRTUAL_SOL, addKeyPairSignatures, sendAndConfirm, LAMPORTS_PER_SOL, MAX_ALLOWLIST_LEN, MAX_VIRTUAL_SOL, MIN_VIRTUAL_SOL, TOTAL_SUPPLY,
  allowlistCloseIx, allowlistPda, allowlistPlan, buildAllowlistStaging, buildLaunch, computeBuy, decodeAllowlist, decodeBuyQuote,
  explainSolError, formatUnits, freshMarket, graduationRaise, parseUnits, platformSupplyDisclosure, readConfig, rulesProblem, sortAllowlist,
  supplySplit, validName, validSymbol, validUri, validVirtualSol, type CreateArgs, type SolConfig,
} from "@/lib/sol/padSol";
import { prepareTx, signAndSendAll, useSolanaWallet, walletSign } from "@/lib/sol/wallet";
import { uploadSolTokenMeta, gatewayUrl } from "@/lib/sol/meta";
import { uploadTokenImage } from "@/lib/client/tokenImage";
import { afterBuys, isSolanaPreset, solCurve, spendToReach, summary, upsertPreset, type LaunchPreset } from "@/lib/dev/curve";
import { Field, num, usd, useNativeUsd } from "@/components/dev/devUi";
import { SolAccountBar, SolConnectList, SolSpinner, rpcFor, shortSol, useSolBalance } from "./SolWallet";
import { ChainLogo } from "@/components/ChainLogo";
import { LearnMore } from "@/components/LearnMore";
import { visibleInterval } from "@/lib/client/visibleInterval";

const SPEND_ROWS = [20, 100, 1_000, 10_000];
const FLOOR_SOL = Number(MIN_VIRTUAL_SOL / LAMPORTS_PER_SOL);
const DEFAULT_SOL = Number(DEFAULT_VIRTUAL_SOL / LAMPORTS_PER_SOL);
const SLIP_BPS = 100;
/** Rent-exempt minimum for `bytes` of account data at mainnet parameters ((128 + n) x 6,960). */
const rentFor = (bytes: number) => BigInt(128 + bytes) * 6_960n;
const STAGED_KEY = "pad:sol:staged:v1";

type StepState = "idle" | "active" | "done" | "error";
interface Step { key: string; title: string; note: string; state: StepState; detail?: string }

function Steps({ steps }: { steps: Step[] }) {
  return (
    <ol className="space-y-1.5" aria-label="Launch progress">
      {steps.map((s, i) => (
        <li key={s.key} className="flex items-start gap-2.5 rounded-lg border border-white/[0.06] bg-black/20 p-2.5" aria-current={s.state === "active" ? "step" : undefined}>
          <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full border border-white/15 text-[11px]">
            {s.state === "done" ? <Check size={14} className="text-up" /> : s.state === "active" ? <SolSpinner /> : s.state === "error" ? <span className="text-warn">!</span> : i + 1}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold">{s.title}</span>
            <span className="block text-[11px] leading-relaxed text-mut">{s.detail ?? s.note}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

export function SolanaLaunch({ presets, savePresets, onLaunched }: { presets: LaunchPreset[]; savePresets: (list: LaunchPreset[]) => void; onLaunched: (mint: string, chainKey: string) => void }) {
  const [key, setKey] = useState(SOLANA_LIVE[0]?.key ?? "");
  const [n, setN] = useState(0);
  const [loaded, setLoaded] = useState<LaunchPreset | null>(null);
  const cfg = SOLANA_LIVE.find((c) => c.key === key) ?? SOLANA_LIVE[0];
  if (!cfg) return null;
  return <SolForm key={`${cfg.key}:${n}`} cfg={cfg} initial={loaded}
    onChain={(k) => { setLoaded(null); setKey(k); setN((x) => x + 1); }}
    onLoadPreset={(p) => { setLoaded(p); if (SOLANA_LIVE.some((c) => c.key === p.chain)) setKey(p.chain); setN((x) => x + 1); }}
    presets={presets} savePresets={savePresets} onLaunched={(m) => onLaunched(m, cfg.key)} />;
}

function SolForm({ cfg, initial, onChain, onLoadPreset, presets, savePresets, onLaunched }: {
  cfg: SolanaConfig; initial: LaunchPreset | null; onChain: (k: string) => void; onLoadPreset: (p: LaunchPreset) => void;
  presets: LaunchPreset[]; savePresets: (list: LaunchPreset[]) => void; onLaunched: (mint: string) => void;
}) {
  const programId = cfg.programId as Address;
  const rpc = rpcFor(cfg);
  const w = useSolanaWallet(cfg.walletChain);
  const [tick, setTick] = useState(0);
  const balance = useSolBalance(cfg, w.address, tick);
  const price = useNativeUsd("SOL");
  const px = price?.usd ?? 0;

  // The launchpad config: fee rate, create fee, graduation fee, paused. Re-read every minute.
  const [conf, setConf] = useState<{ value?: SolConfig | null; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => readConfig(rpc, programId).then((value) => { if (live) setConf({ value }); }, (e) => { if (live) setConf((p) => ({ value: p?.value, error: explainSolError(e) })); });
    read();
    const t = visibleInterval(read, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [rpc, programId]);
  const config = conf?.value ?? null;

  const p0 = initial;
  const [vsText, setVsText] = useState(() => (p0 ? (p0.virtualSolLamports ? formatUnits(BigInt(p0.virtualSolLamports), 9).replace(/,/g, "") : String(p0.virtualNative)) : String(DEFAULT_SOL)));
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [image, setImage] = useState("");
  const [uriMode, setUriMode] = useState<"host" | "own">("host");
  const [ownUri, setOwnUri] = useState("");
  const [uploading, setUploading] = useState(false);
  const [antiPct, setAntiPct] = useState(p0?.antiSnipePct ?? 0);
  const [antiMin, setAntiMin] = useState(p0?.antiSnipeMinutes ?? 0);
  const [maxPct, setMaxPct] = useState(p0?.maxBuyPct ?? 0);
  const [maxMin, setMaxMin] = useState(p0?.maxBuyMinutes ?? 0);
  const [allowText, setAllowText] = useState(p0?.allowlist ?? "");
  const [allowMin, setAllowMin] = useState(p0?.allowlistMinutes ?? 0);
  // How the allowlist acts: GATE (only listed may buy), EXEMPT (listed skip the anti-snipe tax), or both.
  const [allowMode, setAllowMode] = useState<number>(p0?.allowlistMode ?? ALLOWLIST_GATE);
  const [openingBuy, setOpeningBuy] = useState(p0?.openingBuy ?? "");
  const [presetName, setPresetName] = useState(p0?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [steps, setSteps] = useState<Step[] | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // The launch's mint keypair lives in memory for the whole flow (it co-signs the allowlist init
  // and the create), so a retry after a failure reuses it and the staged allowlist.
  const mintRef = useRef<KeyPairSigner | null>(null);

  const vs = parseUnits(vsText, 9);
  const vsProblem = vs === null ? "Enter the starting virtual liquidity in SOL."
    : vs < MIN_VIRTUAL_SOL ? `The starting virtual liquidity is at least ${FLOOR_SOL} SOL${px > 0 ? ` (about ${usd(FLOOR_SOL * px)})` : ""}.`
      : vs > MAX_VIRTUAL_SOL ? "The starting virtual liquidity is at most 5,000 SOL."
        : config && !validVirtualSol(vs, config.graduationFee, supplySplit(config.platformSupplyBps).curve, supplySplit(config.platformSupplyBps).virtualToken) ? "This virtual liquidity is too small for the launchpad's graduation fee." : "";
  const vsSol = vs !== null && !vsProblem ? Number(vs) / 1e9 : FLOOR_SOL;

  const lines = useMemo(() => allowText.split(/[\s,]+/).map((a) => a.trim()).filter(Boolean), [allowText]);
  const { sorted: allowlist, invalid } = useMemo(() => sortAllowlist(lines), [lines]);
  const allowOn = allowlist.length > 0;
  const bps = (pct: number) => BigInt(Math.round(pct * 100));
  const secs = (min: number) => BigInt(Math.round(min * 60));
  const rules = {
    antiSnipeBps: bps(antiPct), antiSnipeDurationS: antiPct > 0 ? secs(antiMin) : 0n,
    allowlistDurationS: allowOn ? secs(allowMin) : 0n,
    allowlistMode: allowOn ? allowMode : 0,
    maxBuyBps: bps(maxPct), maxBuyDurationS: maxPct > 0 ? secs(maxMin) : 0n,
  };
  const rulesErr = invalid.length ? `Not Solana addresses: ${invalid.slice(0, 3).join(", ")}${invalid.length > 3 ? "…" : ""}`
    : allowlist.length > MAX_ALLOWLIST_LEN ? `The allowlist holds at most ${MAX_ALLOWLIST_LEN} addresses (you have ${allowlist.length}).`
      : allowOn && allowMin <= 0 ? "Set the allowlist window in minutes (up to 1,440)."
        : rulesProblem(rules, allowlist.length);

  const openLamports = openingBuy.trim() === "" ? 0n : parseUnits(openingBuy, 9);
  const opening = useMemo(() => {
    if (!config || vs === null || vsProblem || !openLamports) return null;
    try { return computeBuy(freshMarket({ virtualSol: vs, feeBps: config.feeBps, platformSupplyBps: config.platformSupplyBps }), openLamports, 0n); } catch { return null; }
  }, [config, vs, vsProblem, openLamports]);

  const uri = uriMode === "own" ? ownUri.trim() : "";
  const metaProblem = !validName(name.trim()) ? "Name: 1 to 32 plain characters, no double spaces."
    : !validSymbol(symbol.trim()) ? "Ticker: 1 to 10 letters or digits."
      : uriMode === "own" ? (validUri(uri) ? "" : "The metadata link must be an https://, ipfs:// or ar:// URL of at most 200 characters.")
        : !image ? "Add an image: upload one, or paste an https://, ipfs:// or ar:// link."
          : !/^(https|ipfs|ar):\/\//i.test(image) ? "The image link must be https://, ipfs:// or ar:// (an upload from a local http:// server cannot be used; paste a link or your own metadata URL)." : "";
  const problem = !config ? (conf?.value === null ? `The launchpad on ${cfg.label} is not initialized yet.` : conf?.error ?? "Reading the launchpad…")
    : config.paused ? "Launching is paused on this launchpad right now."
      : vsProblem || rulesErr || (openLamports === null ? "The opening buy is not a valid SOL amount." : "") || metaProblem || (uploading ? "Wait for the image upload to finish." : "");

  const curve = { ...solCurve(vsSol, config ? Number(config.feeBps) : 100), curveSupply: Number(supplySplit(config?.platformSupplyBps ?? 0n).curve) / 1e6, virtualToken: Number(supplySplit(config?.platformSupplyBps ?? 0n).virtualToken) / 1e6 };
  const sum = px > 0 ? summary(curve, px) : null;
  // The platform supply (config, default 0.5%) is minted to UniPad's treasury in the create itself;
  // the curve sells the rest of its allocation, so the raise uses this launch's curve supply.
  const platformBps = config?.platformSupplyBps ?? 0n;
  const split = supplySplit(platformBps);
  const platformLine = platformSupplyDisclosure(platformBps);
  const raise = graduationRaise(vs !== null && !vsProblem ? vs : MIN_VIRTUAL_SOL, split.curve, split.virtualToken);
  const createFee = config?.createFee ?? 0n;
  const allowRent = allowOn ? rentFor(80 + 32 * allowlist.length) : 0n;
  // Rents: market + mint + vault (~0.0105 SOL), the treasury's token account when there is a
  // platform supply, and the creator's own token account for an opening buy (0.00207 SOL each).
  const treasuryAtaRent = platformBps > 0n ? 2_074_080n : 0n;
  const cost = createFee + (openLamports ?? 0n) + 10_470_000n + treasuryAtaRent + allowRent + (opening ? 2_074_080n : 0n);
  const short = balance !== null && balance < cost + 50_000n;

  // An allowlist staged by an abandoned launch (page reloaded): offer to close it for its rent.
  const [stale, setStale] = useState<{ mint: Address; len: number; lamports: bigint } | null>(null);
  useEffect(() => {
    if (!w.address) { setStale(null); return; }
    let live = true;
    let rec: { mint?: string; creator?: string; key?: string } | null = null;
    try { rec = JSON.parse(localStorage.getItem(STAGED_KEY) ?? "null"); } catch { /* none */ }
    if (!rec?.mint || rec.creator !== w.address || rec.key !== cfg.key || rec.mint === mintRef.current?.address) { setStale(null); return; }
    void (async () => {
      const a = await rpc.getAccount(await allowlistPda(programId, rec!.mint as Address)).catch(() => null);
      if (!live) return;
      if (!a || a.owner !== programId) { try { localStorage.removeItem(STAGED_KEY); } catch { /* */ } setStale(null); return; }
      const al = decodeAllowlist(a.data);
      setStale(al.sealed ? null : { mint: rec!.mint as Address, len: al.len, lamports: a.lamports });
    })();
    return () => { live = false; };
  }, [w.address, cfg.key, rpc, programId, tick]);

  async function closeStale() {
    if (!stale || busy) return;
    setBusy(true);
    setError("");
    try {
      const who = w.capture();
      const prepared = await prepareTx(rpc, programId, who.address, [await allowlistCloseIx(programId, who.address, stale.mint)]);
      await signAndSendAll({ rpc, programId, walletChain: cfg.walletChain, signer: who, prepared: [prepared] });
      try { localStorage.removeItem(STAGED_KEY); } catch { /* */ }
      setStale(null);
    } catch (e) {
      setError(explainSolError(e));
    } finally {
      setBusy(false);
      setTick((t) => t + 1);
    }
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    setError("");
    try { setImage(await uploadTokenImage(file)); } catch (e) { setError(e instanceof Error ? e.message : "The image could not be uploaded."); } finally { setUploading(false); }
  }

  const save = () => {
    const nm = presetName.trim().slice(0, 40);
    if (!nm || vs === null || vsProblem) return;
    savePresets(upsertPreset(presets, {
      name: nm, chain: cfg.key, virtualNative: vsSol, virtualSolLamports: vs.toString(),
      antiSnipePct: antiPct, antiSnipeMinutes: antiMin, maxBuyPct: maxPct, maxBuyMinutes: maxMin,
      allowlist: allowText, allowlistMinutes: allowMin, allowlistMode: allowMode, openingBuy: openingBuy.trim(),
    }));
  };

  const mark = (k: string, state: StepState, detail?: string) => setSteps((ss) => ss?.map((s) => (s.key === k ? { ...s, state, detail } : s)) ?? null);

  async function launch() {
    if (problem || busy || vs === null || !config || openLamports === null) return;
    setBusy(true);
    setError("");
    const plan: Step[] = [
      ...(uriMode === "host" ? [{ key: "meta", title: "Save the token metadata", note: "Name, ticker, description and image as the JSON wallets read from the mint's link.", state: "idle" as StepState }] : []),
      ...(allowOn ? [{ key: "stage", title: `Stage the allowlist (${allowlist.length} addresses)`, note: `1 + ${Math.ceil(allowlist.length / ALLOWLIST_CHUNK)} small transactions, signed in one wallet prompt and sent in order.`, state: "idle" as StepState }] : []),
      { key: "launch", title: "Create the token and its market", note: opening ? "One transaction: the mint, the market and your opening buy (nobody can buy before you). Simulated before your wallet opens." : "One transaction: the mint and the market. Simulated before your wallet opens.", state: "idle" },
    ];
    setSteps(plan);
    let at = "";
    try {
      const who = w.capture();
      const creator = who.address;
      // 1. Metadata link.
      let link = uri;
      if (uriMode === "host") {
        at = "meta";
        mark("meta", "active");
        link = await uploadSolTokenMeta({ name: name.trim(), symbol: symbol.trim(), description: description.trim(), image });
        if (!validUri(link)) throw new Error(`The hosted metadata link (${link}) is not https or is longer than 200 characters; this server cannot host it. Paste your own link instead.`);
        mark("meta", "done", link);
      }
      const mint = mintRef.current ?? (mintRef.current = await generateKeyPairSigner());
      // 2. Allowlist staging (resumes from whatever this mint already has staged).
      if (allowOn) {
        at = "stage";
        mark("stage", "active", "Reading what is already staged…");
        const pda = await allowlistPda(programId, mint.address);
        const acct = await rpc.getAccount(pda);
        const existing = acct && acct.owner === programId ? decodeAllowlist(acct.data) : null;
        if (existing && (existing.sealed || existing.authority !== creator)) { mintRef.current = null; throw new Error("This launch's allowlist was already used. Start again: a new mint will be generated."); }
        const chunks = allowlistPlan(allowlist, existing?.entries ?? []);
        if (!chunks) { mintRef.current = null; throw new Error("A different allowlist is staged for this launch. Start again: a new mint will be generated."); }
        const batches = await buildAllowlistStaging(programId, creator, mint.address, chunks, !existing);
        if (batches.length) {
          const lifetime = await rpc.getLatestBlockhash();
          who.check();
          const prepared = [];
          for (const [i, ixs] of batches.entries()) prepared.push(await prepareTx(rpc, programId, creator, ixs, { simulate: i === 0, lifetime }));
          try { localStorage.setItem(STAGED_KEY, JSON.stringify({ mint: mint.address, creator, key: cfg.key })); } catch { /* */ }
          mark("stage", "active", `Confirm ${batches.length} transaction${batches.length > 1 ? "s" : ""} in your wallet…`);
          await signAndSendAll({
            rpc, programId, walletChain: cfg.walletChain, signer: who, prepared,
            extraSigners: batches.map((_, i) => (i === 0 && !existing ? [mint.keyPair] : undefined)),
            onDone: (i) => mark("stage", "active", `${i + 1} of ${batches.length} confirmed…`),
          });
        }
        const check = decodeAllowlist((await rpc.getAccount(pda))!.data);
        if (check.len !== allowlist.length || check.entries.some((e, i) => e !== allowlist[i])) throw new Error("The staged allowlist does not match the list you entered. Nothing was launched.");
        mark("stage", "done", `${check.len} addresses staged, sorted as the program requires.`);
      }
      // 3. Create + ATA + opening buy, simulated, signed by the wallet and the mint keypair.
      at = "launch";
      mark("launch", "active", "Simulating…");
      const fresh = await readConfig(rpc, programId);
      if (!fresh) throw new Error("The launchpad config could not be read.");
      if (fresh.paused) throw new Error("Launching was paused meanwhile. Nothing was sent.");
      if (fresh.createFee > config.createFee) throw new Error(`The launch fee rose to ${formatUnits(fresh.createFee, 9)} SOL. Review it and try again.`);
      if (fresh.platformSupplyBps !== config.platformSupplyBps) throw new Error(`UniPad's share of the supply changed to ${Number(fresh.platformSupplyBps) / 100}% since you opened this page. Review it and try again.`);
      const args: CreateArgs = { name: name.trim(), symbol: symbol.trim(), uri: link, virtualSol: vs, maxCreateFee: config.createFee, ...rules };
      const lp = await buildLaunch({ programId, creator, mint: mint.address, args, config: fresh, openingBuyLamports: openLamports, slipBps: SLIP_BPS });
      const prepared = await prepareTx(rpc, programId, creator, lp.instructions);
      mark("launch", "active", `Simulated OK (${prepared.unitsConsumed?.toLocaleString("en-US") ?? "?"} compute units). Confirm in your wallet…`);
      const [walletSigned] = await walletSign(who, cfg.walletChain, [prepared.tx]);
      const signed = await addKeyPairSignatures(walletSigned, [mint.keyPair]);
      mark("launch", "active", "Sent. Waiting for confirmation…");
      const ex = await sendAndConfirm(rpc, signed, prepared.lifetime, programId);
      const bought = ex.returnData && opening ? decodeBuyQuote(ex.returnData) : null;
      mark("launch", "done", `Launched${bought ? `, and bought ${formatUnits(bought.tokensOut, 6, 0)} ${args.symbol} for ${formatUnits(bought.solIn + bought.fee, 9, 6)} SOL` : ""}. Transaction ${shortSol(ex.signature)}.`);
      try { localStorage.removeItem(STAGED_KEY); } catch { /* */ }
      mintRef.current = null;
      onLaunched(mint.address);
    } catch (e) {
      if (at) mark(at, "error");
      setError(explainSolError(e));
      setBusy(false);
      setTick((t) => t + 1);
    }
  }

  const solPresets = presets.filter(isSolanaPreset);
  const openPct = opening ? (Number(opening.tokensOut) / Number(TOTAL_SUPPLY)) * 100 : 0;

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="space-y-4">
        <section className="glass space-y-3 p-4" aria-labelledby="sol-wallet">
          <h2 id="sol-wallet" className="font-medium">Network and wallet</h2>
          {SOLANA_LIVE.length > 1 && (
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Solana network">
              {SOLANA_LIVE.map((c) => (
                <button key={c.key} type="button" role="radio" aria-checked={c.key === cfg.key} onClick={() => onChain(c.key)}
                  className={clsx("inline-flex items-center gap-1.5 rounded-full border py-1 pl-1.5 pr-3 text-sm", c.key === cfg.key ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}><ChainLogo bare chainKey={c.key} label={c.label} size={16} />{c.label}</button>
              ))}
            </div>
          )}
          {w.address ? <SolAccountBar cfg={cfg} w={w} balance={balance} /> : <SolConnectList w={w} title="Connect a Solana wallet" onError={setError} />}
          {config && (
            <p className="text-xs text-mut">
              {cfg.label} · trade fee {Number(config.feeBps) / 100}%{config.creatorShareBps > 0n ? ` (${Number(config.creatorShareBps) / 100}% of it to you)` : ""} · launch fee {formatUnits(config.createFee, 9)} SOL
              {config.graduationFee > 0n ? ` · graduation fee ${formatUnits(config.graduationFee, 9)} SOL` : ""}
            </p>
          )}
          {platformLine && (
            <p className="text-xs text-mut" data-testid="sol-platform-supply">
              {platformLine} It is minted to UniPad&apos;s treasury in the launch transaction itself, counts as already sold, and can be sold back on the curve like any holder&apos;s tokens.
            </p>
          )}
          {stale && (
            <p className="rounded border border-line p-2.5 text-xs text-mut">
              An allowlist you staged earlier ({stale.len} addresses) was never used by a launch. {" "}
              <button type="button" className="text-acc hover:underline" disabled={busy} onClick={closeStale}>Close it and get {formatUnits(stale.lamports, 9, 4)} SOL rent back</button>
            </p>
          )}
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="sol-liq">
          <h2 id="sol-liq" className="font-medium">Starting liquidity</h2>
          <Field label="Virtual liquidity (SOL)"
            hint={`At least ${FLOOR_SOL} SOL${px > 0 ? ` (about ${usd(FLOOR_SOL * px)})` : ""}, at most 5,000. Less moves the price more per buy. It is virtual: no SOL leaves your wallet for it.`}>
            <input className="input mt-1" inputMode="decimal" value={vsText} onChange={(e) => setVsText(e.target.value.replace(/[^\d.]/g, ""))} aria-invalid={!!vsProblem} />
          </Field>
          <div className="flex flex-wrap gap-2 text-xs">
            {[FLOOR_SOL, DEFAULT_SOL, 100, 500].map((v, i) => (
              <button key={v} type="button" className="rounded border border-line px-2 py-1 text-mut hover:text-fg" onClick={() => setVsText(String(v))}>
                {i === 0 ? "Lowest " : i === 1 ? "Default " : ""}{v.toLocaleString("en-US")} SOL{px > 0 ? ` (${usd(v * px)})` : ""}
              </button>
            ))}
          </div>
          {vsProblem && vs !== null && <p className="text-xs text-warn">{vsProblem}</p>}
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="sol-token">
          <h2 id="sol-token" className="font-medium">Token</h2>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name" hint="Up to 32 plain characters."><input className="input mt-1" maxLength={32} value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Ticker" hint="Up to 10 letters or digits."><input className="input mt-1 uppercase" maxLength={10} value={symbol} onChange={(e) => setSymbol(e.target.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase())} /></Field>
          </div>
          <div className="flex gap-2 text-xs" role="radiogroup" aria-label="Metadata">
            {([["host", "Image + description (hosted here)"], ["own", "My own metadata link"]] as const).map(([m, l]) => (
              <button key={m} type="button" role="radio" aria-checked={uriMode === m} onClick={() => setUriMode(m)}
                className={clsx("rounded-full border px-3 py-1", uriMode === m ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>{l}</button>
            ))}
          </div>
          {uriMode === "host" ? (
            <>
              <Field label="Description (optional)"><textarea className="input mt-1 h-16 text-sm" maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
              <div className="flex items-center gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {image && /^(https?|ipfs|ar):\/\//i.test(image) ? <img src={gatewayUrl(image)} alt="" className="h-14 w-14 rounded-xl object-cover" /> : <span className="grid h-14 w-14 place-items-center rounded-xl border border-dashed border-white/15 text-mut">+</span>}
                <div className="min-w-0 flex-1 space-y-1">
                  <button type="button" className="btn-ghost btn-sm" disabled={uploading || busy} onClick={() => fileRef.current?.click()}>{uploading ? <><SolSpinner /> Uploading…</> : "Upload image"}</button>
                  <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
                  <input className="input text-xs" placeholder="or paste an https://, ipfs:// or ar:// image link" value={image} onChange={(e) => setImage(e.target.value.trim())} />
                </div>
              </div>
              <p className="text-xs text-mut">The site stores {"{"}name, ticker, description, image{"}"} as a small JSON file and puts its link in the mint, where wallets and explorers read it. Name, ticker and link can never change after launch.</p>
            </>
          ) : (
            <Field label="Metadata link (stored in the mint)" hint="https://, ipfs:// or ar://, at most 200 characters: a JSON file with name, symbol, description and image, or an image.">
              <input className="input mt-1 font-mono text-xs" value={ownUri} onChange={(e) => setOwnUri(e.target.value.trim())} />
            </Field>
          )}
          <Field label="Opening buy (SOL, optional)" hint="Bought for you in the launch transaction itself, so nobody can buy before you. Your buys are never limited by the launch rules.">
            <input className="input mt-1" inputMode="decimal" value={openingBuy} placeholder="0" onChange={(e) => setOpeningBuy(e.target.value.replace(/[^\d.]/g, ""))} />
          </Field>
          {opening && <p className="text-xs text-mut">Buys {formatUnits(opening.tokensOut, 6, 0)} tokens ({openPct.toFixed(2)}% of supply) for {formatUnits(opening.solIn, 9, 6)} SOL plus a {formatUnits(opening.fee, 9, 6)} SOL fee{opening.graduates ? ", and fills the curve: the market graduates in the same transaction" : ""}.</p>}
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="sol-rules">
          <h2 id="sol-rules" className="font-medium">Launch rules</h2>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Anti-snipe premium (%)" hint="Up to 99.9%, falls to 0 over the window; paid in SOL by early buyers to the treasury, never in the token. Try 50%.">
              <input className="input mt-1" inputMode="decimal" value={antiPct || ""} placeholder="0" onChange={(e) => setAntiPct(Math.max(0, num(e.target.value)) || 0)} />
            </Field>
            <Field label="Over (minutes)" hint="Up to 10 minutes.">
              <input className="input mt-1" inputMode="decimal" value={antiMin || ""} placeholder="0" onChange={(e) => setAntiMin(Math.max(0, num(e.target.value)) || 0)} />
            </Field>
            <Field label="Max buy per transaction (% of supply)" hint="0.1% to 100%.">
              <input className="input mt-1" inputMode="decimal" value={maxPct || ""} placeholder="0" onChange={(e) => setMaxPct(Math.max(0, num(e.target.value)) || 0)} />
            </Field>
            <Field label="For (minutes)" hint="Up to 1,440 (one day).">
              <input className="input mt-1" inputMode="decimal" value={maxMin || ""} placeholder="0" onChange={(e) => setMaxMin(Math.max(0, num(e.target.value)) || 0)} />
            </Field>
          </div>
          <Field label="Allowlist (Solana addresses, one per line)" hint={`${allowMode & ALLOWLIST_EXEMPT && !(allowMode & ALLOWLIST_GATE) ? "These wallets skip the anti-snipe tax; anyone may buy." : allowMode & ALLOWLIST_EXEMPT ? "Only these wallets (and you) may buy in the window, and they skip the anti-snipe tax." : "Only these wallets (and you) may buy until the window ends."} Up to ${MAX_ALLOWLIST_LEN}.`}>
            <textarea className="input mt-1 h-20 font-mono text-xs" value={allowText} onChange={(e) => setAllowText(e.target.value)} spellCheck={false} />
          </Field>
          {(allowOn || invalid.length > 0) && (
            <>
              <Field label="Allowlist does" hint="What being on the list means. Exempt needs an anti-snipe premium and a window at least as long as it.">
                <select className="input mt-1" value={allowMode} onChange={(e) => setAllowMode(Number(e.target.value))}>
                  <option value={ALLOWLIST_GATE}>Gate — only listed wallets may buy in the window</option>
                  <option value={ALLOWLIST_EXEMPT}>Exempt — listed wallets skip the anti-snipe tax (anyone may buy)</option>
                  <option value={ALLOWLIST_GATE | ALLOWLIST_EXEMPT}>Both — gated to the list, and they skip the tax</option>
                </select>
              </Field>
              <Field label="Allowlist window (minutes)" hint="Up to 1,440.">
                <input className="input mt-1" inputMode="decimal" value={allowMin || ""} placeholder="0" onChange={(e) => setAllowMin(Math.max(0, num(e.target.value)) || 0)} />
              </Field>
              <p className="text-xs text-mut">
                {allowlist.length} unique address{allowlist.length === 1 ? "" : "es"}{invalid.length ? `, ${invalid.length} not valid` : ""}. Staged before the launch in {1 + Math.ceil(allowlist.length / ALLOWLIST_CHUNK)} transactions
                (rent {formatUnits(allowRent, 9, 5)} SOL, refundable after the window).
              </p>
            </>
          )}
          {rulesErr && <p className="text-xs text-warn">{rulesErr}</p>}
          <p className="text-xs text-mut">Your own buys are never limited. Sells are never taxed or blocked. Rule windows start when the launch lands.</p>
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="sol-presets">
          <h2 id="sol-presets" className="font-medium">Presets</h2>
          <div className="flex gap-2">
            <input className="input" placeholder="Preset name" maxLength={40} value={presetName} onChange={(e) => setPresetName(e.target.value)} />
            <button type="button" className="btn btn-primary whitespace-nowrap" disabled={!presetName.trim() || !!vsProblem} onClick={save}>Save preset</button>
          </div>
          {solPresets.length === 0 ? <p className="text-xs text-mut">Saved presets stay in this browser. Load one to launch with it in one click.</p> : (
            <ul className="divide-y divide-line text-sm">
              {solPresets.map((p) => (
                <li key={p.name} className="flex items-center justify-between gap-2 py-2">
                  <span className="min-w-0 truncate">{p.name} <span className="text-xs text-mut">· {p.virtualNative.toLocaleString("en-US")} SOL{p.antiSnipePct ? ` · ${p.antiSnipePct}% anti-snipe` : ""}{p.maxBuyPct ? ` · ${p.maxBuyPct}% max buy` : ""}{p.allowlist.trim() ? " · allowlist" : ""}</span></span>
                  <span className="flex shrink-0 gap-2">
                    <button type="button" className="text-acc hover:underline" onClick={() => onLoadPreset(p)}>Load</button>
                    <button type="button" className="text-mut hover:text-danger" onClick={() => savePresets(presets.filter((x) => x.name !== p.name))}>Delete</button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="space-y-4">
        <section className="glass space-y-3 p-4" aria-labelledby="sol-preview">
          <h2 id="sol-preview" className="font-medium">What buyers will see</h2>
          {!sum ? <p className="text-sm text-mut">Reading the SOL price…</p> : (
            <>
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div><dt className="text-mut">Starting market cap</dt><dd className="font-medium tabular-nums">{usd(sum.startMcapUsd)}</dd></div>
                <div><dt className="text-mut">Real liquidity at start</dt><dd className="font-medium tabular-nums">$0</dd></div>
                <div><dt className="text-mut">Raise to graduate</dt><dd className="font-medium tabular-nums">{formatUnits(raise, 9, 2)} SOL ({usd(sum.graduationRaiseUsd)})</dd></div>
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
                  : `The curve graduates at ${usd(sum.graduationMcapUsd)}; past that the locked pool prices every trade. `}
                Figures include the {config ? Number(config.feeBps) / 100 : 1}% trade fee{antiPct > 0 ? "; early buyers also pay the anti-snipe premium" : ""}.
              </p>
              {price && !price.live && <p className="text-xs text-warn">The SOL price could not be refreshed; USD figures use the last known value.</p>}
            </>
          )}
        </section>

        <section className="glass space-y-2 p-4 text-sm" aria-labelledby="sol-lp">
          <h2 id="sol-lp" className="font-medium">Liquidity at graduation</h2>
          <p className="text-mut">
            The last curve token moves the market into its built-in pool, locked forever. <LearnMore to="locking" />
          </p>
        </section>

        {w.address && !problem && (
          <p className="text-xs text-mut">
            This launch costs about {formatUnits(cost, 9, 4)} SOL: {openLamports ? `${formatUnits(openLamports, 9)} opening buy, ` : ""}
            {createFee > 0n ? `${formatUnits(createFee, 9)} launch fee, ` : ""}about 0.0105 SOL rent for the mint and market
            {treasuryAtaRent > 0n ? ", 0.002 SOL for UniPad's token account (it receives the platform supply)" : ""}
            {allowOn ? `, ${formatUnits(allowRent, 9, 4)} allowlist rent` : ""}{opening ? ", 0.002 SOL for your token account" : ""}, plus network fees.
          </p>
        )}
        {short && <p className="text-xs text-warn">Your wallet holds less SOL than this launch needs.</p>}
        {problem && <p className="rounded border border-warn/40 p-3 text-sm text-warn" role="alert">{problem}</p>}
        {steps && <Steps steps={steps} />}
        {error && <p className="rounded border border-danger/40 p-3 text-sm text-danger" role="alert">{error}</p>}
        <button type="button" className="btn btn-primary w-full" disabled={!!problem || busy || !w.address || w.wrongNetwork} onClick={launch}>
          {busy ? <span className="inline-flex items-center gap-2"><SolSpinner /> Launching…</span> : !w.address ? "Connect a Solana wallet to launch" : `Launch ${symbol.trim() || "token"} on ${cfg.label}`}
        </button>
        <p className="text-xs text-mut">
          {allowOn ? "Your wallet signs twice: once for the allowlist staging, once for the launch." : "Your wallet signs once."} A fresh mint
          address is generated in this browser and co-signs the launch; keep this page open until it finishes.
          {" "}<a className="text-acc hover:underline" href={solanaExplorerUrl(cfg, "address", cfg.programId)} target="_blank" rel="noreferrer">Program ↗</a>
        </p>
      </div>
    </div>
  );
}
