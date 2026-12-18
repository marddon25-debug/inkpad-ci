"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { formatEther } from "viem";
import { useAccount } from "wagmi";
import { getChain } from "@/lib/chains";
import { Countdown } from "@/components/Countdown";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { Bolt, Check, ExternalLink } from "@/components/icons";
import { InfoTip, ProgressBar } from "@/components/ui";
import {
  getPresaleView, contributedOf, claimableOf, allocationOf, isWhitelisted,
  contributeClient, finalizeClient, claimClient, emergencyRefundClient,
  setWhitelistClient, openToPublicClient, whitelistChunkFor, type PresaleView,
} from "@/lib/client/presale";
import { parseAddressList } from "@/lib/addressList";
import { timeAgo } from "@/lib/format";

const REFUND_GRACE = 7 * 86400; // matches PresaleVault.REFUND_GRACE

const fmt = (wei: bigint, dp = 4) => {
  const n = Number(formatEther(wei));
  return n === 0 ? "0" : n < 0.0001 ? n.toExponential(2) : n.toLocaleString("en-US", { maximumFractionDigits: dp });
};
const fmtTok = (wei: bigint) => Number(formatEther(wei)).toLocaleString("en-US", { maximumFractionDigits: 0 });

export function PresalePanel({ chainKey, presaleId, symbol }: { chainKey: string; presaleId: string; symbol: string }) {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const cfg = getChain(chainKey);
  const sym = cfg.nativeSymbol;

  const [v, setV] = useState<PresaleView | null>(null);
  const [mine, setMine] = useState<{ contributed: bigint; claimable: bigint; alloc: bigint }>({ contributed: 0n, claimable: 0n, alloc: 0n });
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  // undefined = not read yet. Starting at `true` briefly enabled Contribute for a wallet
  // that is not on the list, so the first click failed on-chain instead of in the UI.
  const [allowed, setAllowed] = useState<boolean | undefined>(undefined);
  const [wlOpen, setWlOpen] = useState(false); // dev: allowlist manager expanded
  const [wlText, setWlText] = useState("");

  const load = useCallback(async () => {
    try {
      const view = await getPresaleView(chainKey, presaleId);
      setV(view);
      if (address) {
        const [c, cl, al, wlOk] = await Promise.all([
          contributedOf(chainKey, presaleId, address),
          view.finalized ? claimableOf(chainKey, presaleId, address) : Promise.resolve(0n),
          view.finalized ? allocationOf(chainKey, presaleId, address) : Promise.resolve(0n),
          view.whitelistOnly ? isWhitelisted(chainKey, presaleId, address) : Promise.resolve(true),
        ]);
        setMine({ contributed: c, claimable: cl, alloc: al });
        setAllowed(wlOk);
      }
    } catch (e: any) {
      setErr(e?.shortMessage ?? e?.message ?? "Failed to load presale");
    }
  }, [chainKey, presaleId, address]);

  useEffect(() => { load(); }, [load]);
  // light polling so raise/arrival/vesting updates without a manual refresh - but skip
  // hidden tabs, and stop once the presale is finalized AND fully vested (nothing changes).
  useEffect(() => {
    const rampEnd = v?.finalized ? v.finalizedAt + v.unlockRamp : Infinity;
    if (v?.finalized && Date.now() / 1000 >= rampEnd) return;
    const t = setInterval(() => { if (!document.hidden) load(); }, 12_000);
    return () => clearInterval(t);
  }, [load, v?.finalized, v?.finalizedAt, v?.unlockRamp]);

  if (err && !v) return <div className="glass mt-4 border-danger/40 p-4 text-sm text-danger">Presale: {err}</div>;
  if (!v) return <div className="glass mt-4 h-40 animate-pulse p-5" />;

  const now = Math.floor(Date.now() / 1000);
  // A presale that fills its hard cap BEFORE the deadline is finalize-able immediately and
  // rejects further contributions - treat it as "finalizing", not still "open".
  const full = v.baseHardcap > 0n && v.totalRaised >= v.baseHardcap;
  const open = !v.finalized && now < v.deadline && !full;
  const ready = !v.finalized && (now >= v.deadline || full);
  const pct = v.baseHardcap > 0n ? Math.min(100, Number((v.totalRaised * 10000n) / v.baseHardcap) / 100) : 0;
  const isDev = !!address && address.toLowerCase() === v.dev.toLowerCase();
  const blocked = v.whitelistOnly && !!address && allowed !== true; // not on the list, or not read yet
  const wl = parseAddressList(wlText);
  const avgPriceWei = v.finalized && v.reservedTokens > 0n ? (v.totalRaised * 10n ** 18n) / v.reservedTokens : 0n;

  const act = async (fn: () => Promise<any>, tag: string, okMsg: string) => {
    setBusy(tag); setErr("");
    try { await fn(); toast({ kind: "ok", text: okMsg }); await load(); }
    catch (e: any) { toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Failed" }); }
    finally { setBusy(""); }
  };

  return (
    <div className="glass mt-4 space-y-4 p-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2"><Bolt size={16} className="text-acc" /><h2 className="font-display font-bold">Fair-launch presale</h2></div>
        <span className={v.finalized ? "chip-ok" : open ? "chip border-acc/40 bg-acc/10 text-acc" : "chip-warn"}>
          {v.finalized ? "Launched" : open ? "Open" : "Finalizing"}
        </span>
      </div>

      {/* raise progress - the headline number of this panel, so it reads as one */}
      <div>
        <div className="mb-1.5 flex items-baseline justify-between gap-2">
          <span className="num text-xl font-bold text-fg">
            {fmt(v.totalRaised)} <span className="text-sm font-semibold text-mut">/ {fmt(v.baseHardcap)} {sym}</span>
          </span>
          <span className="num text-sm font-bold text-acc">{pct.toFixed(1)}%</span>
        </div>
        <ProgressBar bps={pct * 100} className="h-2.5" />
        <div className="hint mt-1.5 flex justify-between">
          <span>raised</span>
          <span>{(v.reservedBps / 100).toFixed(0)}% of supply reserved</span>
        </div>
      </div>

      {/* key facts grid */}
      <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3 lg:grid-cols-5">
        {/* Once finalized the contribution deadline is history - showing a live countdown
            to it under a "Launched" label reads as "launching soon", which is wrong. */}
        <Fact
          label={v.finalized ? "Launched" : "Closes"}
          value={
            v.finalized
              ? <span className="font-mono text-fg">{v.finalizedAt ? timeAgo(v.finalizedAt) : "done"}</span>
              : <Countdown to={v.deadline} className="font-mono text-fg" live="now" />
          }
        />
        <Fact label="Per-wallet cap" value={v.perWalletCap > 0n ? `${fmt(v.perWalletCap)} ${sym}` : "none"} tip="The most any one wallet can contribute." />
        <Fact label="Unlock ramp" value={v.unlockRamp > 0 ? `${Math.round(v.unlockRamp / 60)} min` : "instant"} tip="Presale tokens unlock linearly over this window after launch." />
        <Fact label="Open buy cap" value={v.maxBuyWindow > 0 ? `${(v.maxBuyBps / 100).toFixed(2)}% / ${Math.round(v.maxBuyWindow / 60)}m` : "none"} tip="Max share of supply one wallet can buy on the open market." />
        <Fact label="Access" value={v.whitelistOnly ? <span className="text-acc">{v.whitelistCount.toLocaleString("en-US")} allowlisted</span> : "open to all"} />
      </div>

      {/* ============ DEV: manage the allowlist ============ */}
      {isDev && !v.finalized && (
        <div className="rounded-lg border border-acc/20 bg-acc/[0.03] p-3">
          <button type="button" onClick={() => setWlOpen((o) => !o)} className="flex w-full items-center justify-between text-xs font-semibold text-acc">
            <span>Allowlist {v.whitelistOnly ? `· ${v.whitelistCount.toLocaleString("en-US")} wallets` : "· off (open to all)"}</span>
            <span className="text-mut">{wlOpen ? "hide" : "manage"}</span>
          </button>
          {wlOpen && (
            <div className="mt-3 space-y-2">
              <textarea className="input min-h-[84px] font-mono text-[11px]" value={wlText} onChange={(e) => setWlText(e.target.value)}
                placeholder={"0xAbC…  (one per line, or a CSV column)"} />
              <div className="flex flex-wrap items-center gap-2">
                <label className="btn-ghost cursor-pointer text-xs focus-within:ring-2 focus-within:ring-acc/60">
                  Upload CSV / TXT
                  <input type="file" accept=".csv,.txt,text/csv,text/plain" className="sr-only"
                    onChange={async (e) => {
                      const f = e.target.files?.[0]; e.currentTarget.value = "";
                      if (!f) return;
                      if (f.size > 2 * 1024 * 1024) return toast({ kind: "err", text: "Wallet list too large - keep it under 2MB." });
                      const text = await f.text();
                      setWlText((prev) => (prev.trim() ? `${prev.trim()}\n${text}` : text));
                    }} />
                </label>
                <span className="font-mono text-xs"><b className={wl.valid.length ? "text-acc" : "text-mut"}>{wl.valid.length}</b> <span className="text-mut">wallets</span></span>
                {wl.invalidCount > 0 && <span className="text-[11px] text-danger">{wl.invalidCount} invalid skipped</span>}
                {wl.duplicates > 0 && <span className="text-[11px] text-mut">{wl.duplicates} duplicate{wl.duplicates > 1 ? "s" : ""} dropped</span>}
              </div>
              <div className="flex flex-wrap gap-2">
                <button className="btn-primary flex-1 text-xs" disabled={!!busy || wl.valid.length === 0}
                  onClick={() => act(async () => {
                    await setWhitelistClient(chainKey, presaleId, wl.valid, true, (done, total, b, bs) => setBusy(`wl:${b}/${bs} (${done}/${total})`));
                    setWlText("");
                  }, "wl", `Added ${wl.valid.length} wallet${wl.valid.length > 1 ? "s" : ""}.`)}>
                  {busy === "wl" ? "Adding…" : busy.startsWith("wl:") ? `Adding ${busy.slice(3)}…` : `Add ${wl.valid.length || ""} to allowlist`}
                </button>
                <button className="btn-ghost text-xs text-danger" disabled={!!busy || wl.valid.length === 0}
                  onClick={() => act(async () => {
                    await setWhitelistClient(chainKey, presaleId, wl.valid, false);
                    setWlText("");
                  }, "wlrm", "Removed from the allowlist.")}>
                  {busy === "wlrm" ? "Removing…" : "Remove"}
                </button>
              </div>
              {wl.valid.length > whitelistChunkFor(cfg.chainId) && (
                <p className="hint">Sent as {Math.ceil(wl.valid.length / whitelistChunkFor(cfg.chainId))} transactions ({whitelistChunkFor(cfg.chainId)} wallets each).</p>
              )}
              {v.whitelistOnly && (
                <button className="btn-ghost btn-sm w-full" disabled={!!busy}
                  onClick={() => act(() => openToPublicClient(chainKey, presaleId), "open", "The presale is now open to everyone.")}>
                  {busy === "open" ? "Opening…" : "Open to everyone (permanent)"}
                </button>
              )}
              <p className="hint">Removing blocks new deposits, existing contributions still vest and claim.</p>
            </div>
          )}
        </div>
      )}

      {/* ============ OPEN: contribute ============ */}
      {open && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <input inputMode="decimal" placeholder={`0.0 ${sym}`} value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, "").replace(/^0+(?=\d)/, "").replace(/(\..*)\./g, "$1"))}
              className="input flex-1 font-mono" />
            {isConnected ? (
              <button onClick={() => act(() => contributeClient(chainKey, presaleId, amount), "buy", "Contributed to the presale.")}
                disabled={!!busy || !amount || Number(amount) <= 0 || blocked}
                className="btn-primary whitespace-nowrap">{busy === "buy" ? "Contributing…" : blocked ? "Not allowlisted" : "Contribute"}</button>
            ) : null}
          </div>
          {!isConnected && <ConnectWallet />}
          {blocked && (
            <p className="rounded-lg border border-warn/30 bg-warn/[0.06] p-2.5 text-[11px] leading-snug text-warn">
              Allowlist only - <b>{shortWallet(address)}</b> is not on it. Ask the team to add it ({v.whitelistCount.toLocaleString("en-US")} approved).
            </p>
          )}
          {v.whitelistOnly && isConnected && allowed === true && (
            <p className="text-[11px] text-up"><Check size={9} className="mr-0.5 inline" />Wallet allowlisted.</p>
          )}
          {address && mine.contributed > 0n && (
            <p className="hint">Contributed <b className="text-fg">{fmt(mine.contributed)} {sym}</b> · anything over the cap is refunded automatically.</p>
          )}
        </div>
      )}

      {/* ============ READY: anyone can finalize ============ */}
      {ready && (
        <div className="space-y-2">
          <p className="text-xs text-mut">
            {full && now < v.deadline ? "Hard cap reached" : "Window closed"} - anyone can finalize.
            <InfoTip className="ml-1 inline-block align-[-1px]" text="Finalizing launches the token and buys the reserved allocation atomically." />
          </p>
          {isConnected ? (
            <button onClick={() => act(() => finalizeClient(chainKey, presaleId), "fin", "Launched - the token is live.")}
              disabled={!!busy} className="btn-primary w-full">{busy === "fin" ? "Launching…" : "Finalize & launch"}</button>
          ) : <ConnectWallet />}
          {/* stuck-funds valve: if finalize can never succeed, contributors withdraw after the grace */}
          {isConnected && now >= v.deadline + REFUND_GRACE && mine.contributed > 0n && (
            <button onClick={() => act(() => emergencyRefundClient(chainKey, presaleId), "refund", "Refunded your deposit.")}
              disabled={!!busy} className="btn-ghost w-full text-danger">
              {busy === "refund" ? "Refunding…" : `Withdraw my ${fmt(mine.contributed)} ${sym}`}
            </button>
          )}
        </div>
      )}

      {/* ============ FINALIZED: claim ============ */}
      {v.finalized && (
        <div className="space-y-3">
          {/* the trade link is the full-width button below - no duplicate tile here */}
          <div className="grid grid-cols-2 gap-2 text-xs">
            <Fact label="Avg entry price" value={<span className="num">{fmt(avgPriceWei, 8)} {sym}</span>} />
            <Fact label="Distributed" value={<span className="num">{fmtTok(v.reservedTokens)} {symbol}</span>} />
          </div>
          {address && mine.alloc > 0n ? (
            <div className="rounded-lg border border-up/20 bg-up/[0.04] p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="text-mut">Your allocation</span>
                <span className="num text-fg">{fmtTok(mine.alloc)} {symbol}</span>
              </div>
              <div className="mt-1 flex items-center justify-between text-xs">
                <span className="text-mut">Claimable now</span>
                <span className="num text-up">{fmtTok(mine.claimable)} {symbol}</span>
              </div>
              {isConnected && (
                <button onClick={() => act(() => claimClient(chainKey, presaleId), "claim", "Claimed your tokens.")}
                  disabled={!!busy || mine.claimable === 0n} className="btn-primary mt-2 w-full">
                  {busy === "claim" ? "Claiming…" : mine.claimable > 0n ? "Claim" : (v.unlockRamp > 0 && now < v.finalizedAt + v.unlockRamp ? "Vesting…" : "Fully claimed")}
                </button>
              )}
              {v.unlockRamp > 0 && <p className="hint mt-1.5">Unlocks linearly over {Math.round(v.unlockRamp / 60)} min.</p>}
            </div>
          ) : address ? (
            <p className="hint">You didn’t contribute to this presale.</p>
          ) : <ConnectWallet />}
          {v.token && v.token !== "0x0000000000000000000000000000000000000000" && (
            <Link href={`/token/${v.token}`} className="btn-ghost w-full justify-center"><ExternalLink size={14} /> Trade ${symbol}</Link>
          )}
        </div>
      )}

      {/* The one line that says how this is fair. The detail behind it is a tooltip,
          not a paragraph. */}
      <p className="hint flex items-center justify-center gap-1 text-center">
        <Check size={9} className="shrink-0 text-up" />
        On-chain escrow · one shared price · no team pre-mint
        <InfoTip text="Pooled buy fires atomically at launch, no sniper front-runs it, every contributor gets the same average entry. The raise seeds liquidity; later public buyers pay the higher curve price." />
      </p>
    </div>
  );
}

const shortWallet = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");

function Fact({ label, value, tip }: { label: string; value: React.ReactNode; tip?: string }) {
  return (
    <div className="tile">
      <div className="label flex items-center gap-1">
        {label}
        {tip && <InfoTip text={tip} />}
      </div>
      <div className="mt-0.5 text-sm font-medium">{value}</div>
    </div>
  );
}
