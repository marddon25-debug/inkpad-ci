"use client";
// StarkTools: Vanity address. Finds a SALT that gives a Starknet contract address ending (or starting) the way you want,
// on this device, with every core (lib/starknet/vanity: windowed pedersen tables + one inversion per batch, Web
// Workers). A salt is public data: no key is generated, asked for or sent. Two modes:
//   launch    a STARKPad curve launch: the server returns the pad, token class and constructor hash for your wallet,
//             name and ticker (POST /api/starknet/curve action "vanity"); the salt is then passed to the launch.
//   contract  any deploy: through the UDC with "unique" (salt' = pedersen(your account, salt)), or deployer 0
//             (UDC not unique, or an account's own deploy_account).
// Every hit is re-derived with starknet.js before it is shown.
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { hash } from "starknet";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { postJson } from "@/lib/client/starknetTx";
import { UDC } from "@/lib/starknet/constants";
import { snAddress } from "@/lib/starknet/encode";
import { expectedTries, type SaltKind } from "@/lib/starknet/vanity/engine";
import { STARKTOOLS_LAUNCH } from "@/lib/starknet/starktools/flag";
import { StarknetConnect } from "../StarknetConnect";

interface Spec { kind: SaltKind; caller: string; deployer: string; classHash: string; ctorHash: string }
interface Found { salt: string; address: string; spec: Spec; name?: string; symbol?: string }

const input = "w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2.5 text-sm outline-none focus:border-[#EC796B]/60";
const btn = "w-full min-h-12 rounded-xl bg-[#EC796B] px-4 text-sm font-semibold text-black disabled:opacity-40";
const HEX = /^[0-9a-f]*$/;

const dur = (s: number) => s < 1 ? "under a second" : s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172800 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 86400)} days`;
const big = (n: number) => n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
const random248 = () => { const b = crypto.getRandomValues(new Uint8Array(31)); return "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""); };

/** salt' for a spec, exactly as the deployer computes it. */
function deploySalt(s: Spec, salt: string): string {
  return s.kind === "raw" ? salt : s.kind === "pedersen" ? hash.computePedersenHash(s.caller, salt) : hash.computePoseidonHashOnElements([s.caller, salt]);
}
/** The address the chain will give (starknet.js, independent of the fast path). */
function addressOf(s: Spec, salt: string): bigint {
  const h2 = hash.computePedersenHash(hash.computePedersenHash(0, "0x535441524b4e45545f434f4e54524143545f41444452455353"), s.deployer);
  const h = hash.computePedersenHash(hash.computePedersenHash(hash.computePedersenHash(hash.computePedersenHash(h2, deploySalt(s, salt)), s.classHash), s.ctorHash), 5);
  const a = BigInt(h);
  const bound = 2n ** 251n - 256n;
  return a >= bound ? a - bound : a;
}

export function VanityTool() {
  const { address } = useStarknetWallet();
  const [mode, setMode] = useState<"launch" | "contract">("launch");
  const [suffix, setSuffix] = useState("");
  const [prefix, setPrefix] = useState("");
  const [f, setF] = useState({ name: "", symbol: "", classHash: "", calldata: "", unique: true, deployerAcct: "" });
  const [running, setRunning] = useState(false);
  const [rate, setRate] = useState(0);
  const [tried, setTried] = useState(0);
  const [err, setErr] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const workers = useRef<Worker[]>([]);
  const stop = () => { for (const w of workers.current) w.terminate(); workers.current = []; setRunning(false); };
  useEffect(() => stop, []);

  const sfx = suffix.trim().toLowerCase(), pfx = prefix.trim().toLowerCase();
  const patErr = !HEX.test(sfx) || !HEX.test(pfx) ? "Hex only: 0-9 and a-f." : pfx && !/^[0-7]/.test(pfx) ? "A start must begin with 0-7 (addresses are 251 bits)." : sfx.length + pfx.length > 10 ? "At most 10 characters in all." : "";
  const tries = expectedTries(pfx, sfx);
  const cores = typeof navigator !== "undefined" ? Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 4) - 1)) : 1;

  async function specFor(): Promise<{ spec: Spec; name?: string; symbol?: string }> {
    if (mode === "launch") {
      if (!address) throw new Error("Connect your Starknet wallet: the launch address depends on it.");
      const p = await postJson<Spec & { name: string; symbol: string }>("/api/starknet/curve", { action: "vanity", creator: address, name: f.name, symbol: f.symbol });
      return { spec: { kind: p.kind, caller: p.caller, deployer: p.deployer, classHash: p.classHash, ctorHash: p.ctorHash }, name: p.name, symbol: p.symbol };
    }
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(f.classHash.trim())) throw new Error("Class hash: a 0x hex value.");
    const cd = f.calldata.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    for (const x of cd) if (!/^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/.test(x)) throw new Error(`Constructor calldata: "${x.slice(0, 20)}" is not a felt.`);
    const ctorHash = hash.computeHashOnElements(cd);
    if (f.unique) {
      const acct = snAddress(f.deployerAcct.trim() || address || "");
      if (!acct) throw new Error("Unique deploys mix in the account that sends the deploy: connect it or paste its address.");
      return { spec: { kind: "pedersen", caller: acct, deployer: UDC, classHash: f.classHash.trim(), ctorHash } };
    }
    return { spec: { kind: "raw", caller: "0x0", deployer: "0x0", classHash: f.classHash.trim(), ctorHash } };
  }

  async function start() {
    setErr(""); setFound(null); stop();
    let s: Awaited<ReturnType<typeof specFor>>;
    try { s = await specFor(); } catch (e) { setErr((e as Error).message); return; }
    const counts = new Array(cores).fill(0), rates = new Array(cores).fill(0);
    setRunning(true); setTried(0); setRate(0);
    for (let i = 0; i < cores; i++) {
      const w = new Worker(new URL("../../../lib/starknet/vanity/vanity.worker.ts", import.meta.url), { type: "module" });
      workers.current[i] = w;
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === "progress") { counts[i] = m.tried; rates[i] = m.perSecond; setTried(counts.reduce((a, b) => a + b, 0)); setRate(rates.reduce((a, b) => a + b, 0)); return; }
        if (m.type === "error") { setErr(m.message); stop(); return; }
        if (m.type !== "found") return;
        // never trust the fast path: re-derive with starknet.js and re-check the pattern
        const a = addressOf(s.spec, m.salt);
        const hex = a.toString(16).padStart(63, "0");
        if (a !== BigInt(m.address) || !hex.endsWith(sfx) || !hex.startsWith(pfx)) { setErr("A hit did not verify and was discarded. Try again."); stop(); return; }
        stop();
        setFound({ salt: m.salt, address: "0x" + a.toString(16).padStart(64, "0"), spec: s.spec, name: s.name, symbol: s.symbol });
      };
      w.postMessage({ type: "start", spec: { ...s.spec, prefix: pfx, suffix: sfx }, start: random248() });
    }
  }

  const eta = rate > 0 ? tries / rate : null;
  const launchHref = found && found.name && found.symbol && address
    ? `/starknet/tools?tool=launch-pad&vsalt=${found.salt}&vname=${encodeURIComponent(found.name)}&vsym=${encodeURIComponent(found.symbol)}&vfor=${address}&vends=${sfx}`
    : null;
  const ready = !patErr && (sfx || pfx) && (mode === "launch" ? !!address && !!f.name.trim() && !!f.symbol.trim() : !!f.classHash.trim());

  return (
    <div className="space-y-3" data-vanity-tool={mode}>
      <div className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.07] p-1 text-sm font-semibold" role="tablist" aria-label="What to grind for">
        {([["launch", "STARKPad launch"], ["contract", "Any contract"]] as const).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={mode === k} disabled={running} onClick={() => { setMode(k); setFound(null); setErr(""); }} className={"min-h-[40px] rounded-lg " + (mode === k ? "bg-[#EC796B]/15 text-[#EC796B]" : "text-mut hover:text-fg")}>{l}</button>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1"><span className="text-[11px] text-mut">Ends with</span><input className={input + " font-mono"} value={suffix} onChange={(e) => setSuffix(e.target.value)} placeholder="e.g. cafe" maxLength={10} autoComplete="off" spellCheck={false} disabled={running} /></label>
        <label className="space-y-1"><span className="text-[11px] text-mut">Starts with (optional)</span><input className={input + " font-mono"} value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="after 0x0" maxLength={8} autoComplete="off" spellCheck={false} disabled={running} /></label>
      </div>
      {patErr ? <p className="text-[12px] text-red-300" role="alert">{patErr}</p> : (sfx || pfx) ? (
        <p className="text-[11px] text-mut">About {big(tries)} tries on average{eta !== null ? `, about ${dur(eta)} at this device's speed` : ""}. Each extra character is 16 times longer.</p>
      ) : null}

      {mode === "launch" ? (
        <>
          <div className="grid grid-cols-[1fr_7rem] gap-2">
            <label className="space-y-1"><span className="text-[11px] text-mut">Name</span><input className={input} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={32} autoComplete="off" disabled={running} /></label>
            <label className="space-y-1"><span className="text-[11px] text-mut">Ticker</span><input className={input + " uppercase"} value={f.symbol} onChange={(e) => setF({ ...f, symbol: e.target.value })} maxLength={11} autoComplete="off" disabled={running} /></label>
          </div>
          <p className="text-[11px] text-mut">The address depends on your wallet, the name and the ticker, so set them first. Changing any of them later loses the match.</p>
          {!address && <StarknetConnect />}
        </>
      ) : (
        <>
          <label className="block space-y-1"><span className="text-[11px] text-mut">Class hash</span><input className={input + " font-mono text-[12px]"} value={f.classHash} onChange={(e) => setF({ ...f, classHash: e.target.value })} placeholder="0x…" spellCheck={false} disabled={running} /></label>
          <label className="block space-y-1"><span className="text-[11px] text-mut">Constructor calldata (felts, comma or space separated; empty if none)</span><textarea className={input + " h-16 font-mono text-[12px]"} value={f.calldata} onChange={(e) => setF({ ...f, calldata: e.target.value })} spellCheck={false} disabled={running} /></label>
          <label className="flex items-center gap-2 text-[12px]"><input type="checkbox" checked={f.unique} onChange={(e) => setF({ ...f, unique: e.target.checked })} disabled={running} /> Deploy through the Universal Deployer with unique on</label>
          {f.unique ? (
            <label className="block space-y-1"><span className="text-[11px] text-mut">Account that sends the deploy</span><input className={input + " font-mono text-[12px]"} value={f.deployerAcct} onChange={(e) => setF({ ...f, deployerAcct: e.target.value })} placeholder={address ?? "0x…"} spellCheck={false} disabled={running} /></label>
          ) : (
            <p className="text-[11px] text-mut">Deployer zero: the Universal Deployer with unique off, or an account deploying itself. A wallet app may not find an account made with a custom salt; keep the salt with the key.</p>
          )}
        </>
      )}

      {running ? (
        <div className="space-y-2">
          <p className="text-[12px]" aria-live="polite">Searching on {cores} cores: {big(tried)} tried, {big(rate)}/s{eta !== null ? `, about ${dur(Math.max(0, eta - tried / Math.max(rate, 1)))} to go on average` : ""}.</p>
          <button type="button" className="w-full min-h-12 rounded-xl border border-white/10 text-sm" onClick={stop}>Stop</button>
        </div>
      ) : (
        <button type="button" className={btn} disabled={!ready} onClick={start}>Find an address</button>
      )}
      {err && <p className="text-[12px] text-red-300" role="alert">{err}</p>}

      {found && (
        <div className="space-y-2 rounded-xl border border-white/10 bg-white/[0.03] p-3" data-vanity-found>
          <p className="text-[11px] text-mut">Address (checked)</p>
          <p className="break-all font-mono text-[12px]">{found.address.slice(0, found.address.length - sfx.length)}<span className="text-[#EC796B]">{found.address.slice(found.address.length - sfx.length)}</span></p>
          <p className="text-[11px] text-mut">Salt</p>
          <p className="break-all font-mono text-[12px]">{found.salt}</p>
          <button type="button" className="text-[12px] text-mut underline" onClick={() => void navigator.clipboard?.writeText(found.salt)}>Copy salt</button>
          {mode === "launch" ? (
            STARKTOOLS_LAUNCH && launchHref
              ? <Link href={launchHref} className={btn + " inline-flex items-center justify-center"}>Launch with this address</Link>
              : <p className="text-[11px] text-mut">Launching with a chosen address opens with STARKPad&apos;s launch tool.</p>
          ) : (
            <p className="text-[11px] text-mut">{found.spec.kind === "pedersen" ? `Deploy from ${found.spec.caller.slice(0, 10)}… through the Universal Deployer with this salt and unique on, the same class and calldata.` : "Deploy with this salt, deployer zero (unique off), the same class and calldata."}</p>
          )}
        </div>
      )}
      <p className="text-[11px] text-mut">Runs on this device. A salt is public: no key is made or sent. A short ending is cosmetic and anyone can find one, so it never proves a token is real.</p>
    </div>
  );
}
