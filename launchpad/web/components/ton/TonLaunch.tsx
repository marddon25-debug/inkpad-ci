"use client";
// Launch a token on the UniPad TON pad: metadata hosted at /api/token-meta (TEP-64 JSON), then one
// CreateLaunch to the factory carrying the create fee, gas and an optional opening buy.
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Address } from "@ton/core";
import { TonConnectButton, useTonAddress, useTonConnectUI } from "@tonconnect/ui-react";
import { WalletChainNote } from "@/components/wallet/WalletChainNote";
import { isWalletChain } from "@/lib/walletChains";
import { CREATE_GAS, createLaunchBody, graduationRaise, quoteBuy, type TonConfig } from "@/lib/ton/core";
import { parseTon, tonSend } from "@/lib/client/tonTx";
import { uploadTokenImage } from "@/lib/client/tokenImage";
import { Field } from "@/components/dev/devUi";
import { fmtAmount, fmtBps, fmtDuration } from "@/lib/format";
import { withBase } from "@/lib/basePath";

interface FactoryView {
  paused: boolean; launches: number;
  fees: { tradeFeeBps: number; creatorShareBps: number; gradFeeBps: number; platformSupplyBps: number; createFee: string };
  bounds: { defaultVirtualTon: string; minVirtualTon: string; maxVirtualTon: string; lockSeconds: number };
}
const ton = (n: bigint) => Number(n) / 1e9;

export function TonLaunch({ cfg }: { cfg: TonConfig }) {
  const [ui] = useTonConnectUI();
  const me = useTonAddress();
  const router = useRouter();
  const [f, setF] = useState<FactoryView | null>(null);
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [virtualTon, setVirtualTon] = useState("");
  const [openBuy, setOpenBuy] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");

  useEffect(() => {
    fetch(withBase(`/api/ton?op=config&chain=${cfg.key}`), { cache: "no-store" }).then((r) => r.json()).then(setF).catch(() => setErr("The pad's settings could not be read."));
  }, [cfg.key]);

  const v = virtualTon ? parseTon(virtualTon) : f ? BigInt(f.bounds.defaultVirtualTon) : null;
  const ob = openBuy ? parseTon(openBuy) : 0n;
  const vOk = !!f && v !== null && v >= BigInt(f.bounds.minVirtualTon) && v <= BigInt(f.bounds.maxVirtualTon);
  const openTokens = f && v && ob ? quoteBuy({ virtualTon: v, sold: 0n, tonReserve: 0n, tradeFeeBps: f.fees.tradeFeeBps }, ob).tokensOut : 0n;
  const total = f && ob !== null ? BigInt(f.fees.createFee) + CREATE_GAS + ob : null;

  async function launch() {
    setErr("");
    try {
      if (!f || f.paused) throw new Error("Launching is paused.");
      if (!vOk || v === null) throw new Error("Pick a starting liquidity inside the allowed range.");
      if (ob === null) throw new Error("The opening buy is not a valid TON amount.");
      if (!file) throw new Error("Add a token image.");
      setBusy("Uploading the image…");
      const image = await uploadTokenImage(file);
      setBusy("Saving the token details…");
      const r = await fetch(withBase("/api/token-meta"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: name.trim(), symbol, description, image }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? "The token details could not be saved.");
      if (new TextEncoder().encode(j.url).length > 126) throw new Error("The metadata link is too long for TON (126 bytes).");
      setBusy("Confirm in your wallet…");
      await tonSend(ui, cfg, cfg.factory, total!, createLaunchBody({ name: name.trim(), symbol, uri: j.url, virtualTon: virtualTon ? v : 0n, openBuyTon: ob }));
      setBusy("Launching… (about 10-20 s)");
      for (let i = 0; i < 30; i++) {
        await new Promise((res) => setTimeout(res, 3000));
        const m = await fetch(withBase(`/api/ton?op=markets&chain=${cfg.key}&limit=8`), { cache: "no-store" }).then((x) => x.json()).catch(() => null);
        const mine = m?.launches?.find((x: { creator: string; symbol: string; createdAt: number }) => x.symbol === symbol && sameAddr(x.creator, me) && Date.now() / 1000 - x.createdAt < 600);
        if (mine) { router.push(`/token/${mine.curve}?chain=${cfg.key}`); return; }
      }
      setBusy("");
      setErr("Sent. It is taking longer than usual to show up; check the TON launches list in a minute.");
    } catch (e) {
      setBusy("");
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="glass space-y-4 p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Launch on {cfg.label}</h2>
        {isWalletChain("ton") ? <TonConnectButton /> : <WalletChainNote className="max-w-[16rem]" />}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name"><input className="input mt-1 w-full" maxLength={32} value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Ticker"><input className="input mt-1 w-full" maxLength={10} value={symbol} onChange={(e) => setSymbol(e.target.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase())} /></Field>
      </div>
      <Field label="Description (optional)"><textarea className="input mt-1 w-full" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
      <Field label="Image"><input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="mt-1 block w-full max-w-full text-sm file:mr-3 file:min-h-10 file:rounded-lg file:border-0 file:bg-white/10 file:px-3 file:text-fg" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Starting liquidity (virtual TON)" hint={f ? `${fmtAmount(ton(BigInt(f.bounds.minVirtualTon)))} to ${fmtAmount(ton(BigInt(f.bounds.maxVirtualTon)))} TON, default ${fmtAmount(ton(BigInt(f.bounds.defaultVirtualTon)))}. Graduates after raising ${v ? fmtAmount(ton(graduationRaise(v))) : "-"} TON.` : undefined}>
          <input className="input mt-1 w-full" inputMode="decimal" placeholder={f ? String(ton(BigInt(f.bounds.defaultVirtualTon))) : ""} value={virtualTon} onChange={(e) => setVirtualTon(e.target.value)} />
        </Field>
        <Field label="Your opening buy (TON, optional)" hint={openTokens ? `≈ ${fmtAmount(Number(openTokens) / 1e9, symbol || "tokens")}, in the same transaction` : "Bought before anyone else can trade."}>
          <input className="input mt-1 w-full" inputMode="decimal" placeholder="0" value={openBuy} onChange={(e) => setOpenBuy(e.target.value)} />
        </Field>
      </div>
      {f && (
        <ul className="space-y-1 text-xs text-mut">
          <li>Trade fee {fmtBps(f.fees.tradeFeeBps)}: {fmtBps(f.fees.creatorShareBps)} of it to you, the rest to UniPad. Anyone can push accrued fees out.</li>
          <li>{cfg.curveVersion === 2 ? `${fmtBps(f.fees.platformSupplyBps)} of supply goes to UniPad at launch.` : `${fmtBps(f.fees.platformSupplyBps)} of the supply goes to UniPad, delivered at graduation.`} The mint is closed at launch: fixed supply, no admin.</li>
          <li>At graduation the curve moves to STON.fi ({fmtBps(f.fees.gradFeeBps)} graduation fee); the pool LP is locked {fmtDuration(f.bounds.lockSeconds)}, then belongs to the UniPad platform.</li>
          {!cfg.graduationLive && <li className="text-warn">Testnet: STON.fi&apos;s testnet router is out of order, so curves here cannot graduate yet.</li>}
          <li>Total now: {total !== null ? `${fmtAmount(ton(total))} TON` : "-"} (create fee {fmtAmount(ton(BigInt(f.fees.createFee)))} + network fees 0.6, unused gas stays with the curve).</li>
        </ul>
      )}
      {err && <p className="text-sm text-down">{err}</p>}
      <button type="button" className="btn btn-primary w-full" disabled={!!busy || !me || !f || f.paused || !name.trim() || !symbol} onClick={launch}>
        {busy || (me ? "Launch" : isWalletChain("ton") ? "Connect a TON wallet to launch" : "Wallet connection not available on TON")}
      </button>
    </div>
  );
}

function sameAddr(a: string, b: string): boolean {
  try { return Address.parse(a).equals(Address.parse(b)); } catch { return false; }
}
