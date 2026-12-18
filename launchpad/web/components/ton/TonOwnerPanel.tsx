"use client";
// UniPad TON owner controls, shown on /ton only to the connected factory owner: pause, fees,
// curve bounds (the LP lock can only be lengthened, never below the factory's floor), treasury,
// and "pay out" for every launch with fees waiting (ClaimFees is permissionless; it pays the
// creator and the treasury, never the caller).
import { useEffect, useState } from "react";
import { Address } from "@ton/core";
import { useTonAddress, useTonConnectUI } from "@tonconnect/ui-react";
import { claimFeesBody, setBoundsBody, setFeesBody, setPausedBody, setTreasuryBody, type TonConfig } from "@/lib/ton/core";
import { parseTon } from "@/lib/client/tonTx";
import { fmtAmount, fmtBps } from "@/lib/format";
import { withBase } from "@/lib/basePath";
import type { Cell } from "@ton/core";

interface Cfg {
  owner: string; treasury: string; paused: boolean; launches: number; minLockSeconds: number;
  fees: { tradeFeeBps: number; creatorShareBps: number; gradFeeBps: number; platformSupplyBps: number; createFee: string };
  bounds: { defaultVirtualTon: string; minVirtualTon: string; maxVirtualTon: string; lockSeconds: number };
}
interface Launch { curve: string; symbol: string; creatorFees: string; platformFees: string; graduated: boolean }
const same = (a: string, b: string) => { try { return Address.parse(a).equals(Address.parse(b)); } catch { return false; } };
const ton = (s: string) => Number(BigInt(s)) / 1e9;

export function TonOwnerPanel({ cfg }: { cfg: TonConfig }) {
  const [ui] = useTonConnectUI();
  const me = useTonAddress();
  const [c, setC] = useState<Cfg | null>(null);
  const [launches, setLaunches] = useState<Launch[]>([]);
  const [form, setForm] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const load = () => {
    fetch(withBase(`/api/ton?op=config&chain=${cfg.key}`), { cache: "no-store" }).then((r) => r.json()).then(setC).catch(() => {});
    fetch(withBase(`/api/ton?op=markets&chain=${cfg.key}&limit=48`), { cache: "no-store" }).then((r) => r.json()).then((j) => setLaunches(j.launches ?? [])).catch(() => {});
  };
  useEffect(load, [cfg.key]);
  if (!c || !me || !same(me, c.owner)) return null;

  const f = (k: string, d: string | number) => form[k] ?? String(d);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((x) => ({ ...x, [k]: e.target.value }));
  const waiting = launches.filter((l) => BigInt(l.creatorFees) >= 10_000_000n || BigInt(l.platformFees) >= 10_000_000n);

  async function send(messages: { to: string; amount: bigint; body: Cell }[], done: string) {
    setMsg(""); setBusy(true);
    try {
      if (ui.account?.chain !== cfg.tonConnectChain) throw new Error(`Switch your wallet to ${cfg.label}.`);
      for (let i = 0; i < messages.length; i += 4) {
        await ui.sendTransaction({
          validUntil: Math.floor(Date.now() / 1000) + 300, network: cfg.tonConnectChain,
          messages: messages.slice(i, i + 4).map((m) => ({ address: m.to, amount: m.amount.toString(), payload: m.body.toBoc().toString("base64") })),
        });
      }
      setMsg(`${done} Sent; the page refreshes in a few seconds.`);
      setTimeout(load, 8000);
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }
  const toFactory = (body: Cell) => [{ to: cfg.factory, amount: 50_000_000n, body }];
  const n = (k: string, d: number) => Number(f(k, d));
  const t = (k: string, d: string) => parseTon(f(k, ton(d)));

  return (
    <section className="glass space-y-3 p-4 text-sm">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Owner · {cfg.label}</h2>
        <span className="text-xs text-mut">{c.launches} launches · treasury {c.treasury.slice(0, 6)}…{c.treasury.slice(-4)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span>{c.paused ? "Launching is PAUSED." : "Launching is open."}</span>
        <button type="button" className="btn-ghost text-xs" disabled={busy} onClick={() => send(toFactory(setPausedBody(!c.paused)), c.paused ? "Unpause." : "Pause.")}>{c.paused ? "Unpause" : "Pause new launches"}</button>
      </div>
      <div className="grid gap-2 sm:grid-cols-5">
        <label>Trade fee bps<input className="input w-full" value={f("tf", c.fees.tradeFeeBps)} onChange={set("tf")} /></label>
        <label>Creator share bps<input className="input w-full" value={f("cs", c.fees.creatorShareBps)} onChange={set("cs")} /></label>
        <label>Grad fee bps<input className="input w-full" value={f("gf", c.fees.gradFeeBps)} onChange={set("gf")} /></label>
        <label>Supply cut bps<input className="input w-full" value={f("ps", c.fees.platformSupplyBps)} onChange={set("ps")} /></label>
        <label>Create fee TON<input className="input w-full" value={f("cf", ton(c.fees.createFee))} onChange={set("cf")} /></label>
      </div>
      <button type="button" className="btn-ghost text-xs" disabled={busy || t("cf", c.fees.createFee) === null} onClick={() => send(toFactory(setFeesBody({
        tradeFeeBps: n("tf", c.fees.tradeFeeBps), creatorShareBps: n("cs", c.fees.creatorShareBps), gradFeeBps: n("gf", c.fees.gradFeeBps),
        platformSupplyBps: n("ps", c.fees.platformSupplyBps), createFee: t("cf", c.fees.createFee)!,
      })), "Fees updated (new launches only).")}>Set fees</button>
      <p className="text-xs text-mut">Caps in the contract: trade fee ≤ {fmtBps(500)}, graduation fee ≤ {fmtBps(1000)}, supply cut ≤ {fmtBps(100)}, create fee ≤ 10 TON.</p>
      <div className="grid gap-2 sm:grid-cols-4">
        <label>Default virtual TON<input className="input w-full" value={f("dv", ton(c.bounds.defaultVirtualTon))} onChange={set("dv")} /></label>
        <label>Min virtual TON<input className="input w-full" value={f("mn", ton(c.bounds.minVirtualTon))} onChange={set("mn")} /></label>
        <label>Max virtual TON<input className="input w-full" value={f("mx", ton(c.bounds.maxVirtualTon))} onChange={set("mx")} /></label>
        <label>LP lock days (≥ {Math.ceil(c.minLockSeconds / 86400)})<input className="input w-full" value={f("ld", c.bounds.lockSeconds / 86400)} onChange={set("ld")} /></label>
      </div>
      <button type="button" className="btn-ghost text-xs" disabled={busy} onClick={() => {
        const dv = t("dv", c.bounds.defaultVirtualTon), mn = t("mn", c.bounds.minVirtualTon), mx = t("mx", c.bounds.maxVirtualTon);
        if (dv === null || mn === null || mx === null) { setMsg("Enter TON amounts."); return; }
        send(toFactory(setBoundsBody({ defaultVirtualTon: dv, minVirtualTon: mn, maxVirtualTon: mx, lockSeconds: Math.round(n("ld", c.bounds.lockSeconds / 86400) * 86400) })), "Bounds updated.");
      }}>Set bounds</button>
      <div className="flex gap-2">
        <input className="input flex-1" placeholder="New treasury address" value={form.tr ?? ""} onChange={set("tr")} />
        <button type="button" className="btn-ghost text-xs" disabled={busy || !form.tr} onClick={() => { try { send(toFactory(setTreasuryBody(form.tr!)), "Treasury set (new launches)."); } catch { setMsg("That is not a TON address."); } }}>Set treasury</button>
      </div>
      <div className="flex items-center gap-2 border-t border-line pt-3">
        <span>{waiting.length} launches have fees waiting ({fmtAmount(waiting.reduce((s, l) => s + ton(l.creatorFees) + ton(l.platformFees), 0), "TON")}).</span>
        <button type="button" className="btn-ghost text-xs" disabled={busy || waiting.length === 0} onClick={() => send(waiting.map((l) => ({ to: l.curve, amount: 50_000_000n, body: claimFeesBody() })), "Fees paid out.")}>Pay out all</button>
      </div>
      {msg && <p className="text-xs">{msg}</p>}
    </section>
  );
}
