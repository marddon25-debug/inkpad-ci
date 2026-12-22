"use client";
// INK Launcher's Referrals: the app's referral program (lib/client/referral.ts, /api/referral), with a link that lands on
// INK Launcher (/ink?ref=<wallet>; the INK Launcher layout stores it first-touch and binds it when the visitor connects). Trades
// made in INK Launcher's trade box are reported by the shared TradePanel, so the referrer's share accrues the same way.
// Earnings are read from the server; a figure that did not read prints "-".
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { Check, Copy } from "@/components/icons";
import { fetchReferralStats, type ReferralStats } from "@/lib/client/referral";
import { withBase } from "@/lib/basePath";
import { inkCopy } from "@/lib/inkpad/copy";
import { INKPAD } from "@/lib/inkpad/site";
import { inkReferralLink, inkOwedLines } from "@/lib/inkpad/referral";

export function InkReferrals() {
  const { address, isConnected } = useAccount();
  const [stats, setStats] = useState<ReferralStats | null>(null);
  const [failed, setFailed] = useState(false);
  const [share, setShare] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [origin, setOrigin] = useState("");
  useEffect(() => { setOrigin(window.location.origin); }, []);
  const link = address && origin ? inkReferralLink(origin, withBase(INKPAD.home), address) : "";

  const load = useCallback(async () => {
    if (!address) return;
    setFailed(false);
    const s = await fetchReferralStats(address);
    if (s) setStats(s); else { setStats(null); setFailed(true); }
  }, [address]);
  useEffect(() => { setStats(null); void load(); }, [load]);
  useEffect(() => {
    fetch(withBase("/api/referral?top"), { cache: "no-store" }).then((r) => r.json()).then((d) => { if (typeof d.tradePercent === "number") setShare(d.tradePercent); }).catch(() => {});
  }, []);

  if (!isConnected || !address) {
    return (
      <div className="card space-y-4 p-6 text-center" data-ink-referrals-connect>
        <p className="text-[14px] text-mut">Connect a wallet to get your referral link.</p>
        <ConnectNetworkButton network="evm" label="Connect a wallet" fullWidth />
      </div>
    );
  }
  const owed = stats ? inkOwedLines(stats.owed) : null;
  return (
    <div className="space-y-4" data-ink-referrals>
      <section className="card space-y-3 p-5">
        <h2 className="text-[15px] font-semibold text-fg">Your link</h2>
        <div className="flex items-center gap-2">
          <input readOnly className="input num w-full text-[12.5px]" value={link} aria-label="Your referral link" data-ink-ref-link />
          <button type="button" className="btn-ghost min-h-[44px] shrink-0 !px-3" aria-label="Copy the link"
            onClick={() => { if (link) void inkCopy(link).then((ok) => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1500); } }); }}>
            {copied ? <Check size={16} /> : <Copy size={16} />}
          </button>
        </div>
        <p className="text-[12.5px] leading-relaxed text-mut">
          Someone who opens {INKPAD.name} through your link is tied to you when they connect their wallet. You then earn {share === null ? "a share" : `${share}%`} of the app fee on every trade they make here.
        </p>
      </section>
      <section className="card grid grid-cols-2 gap-4 p-5" aria-label="Your earnings">
        <div><div className="text-[11.5px] text-mut">Trades by people you referred</div><div className="num mt-1 text-[15px] font-semibold text-fg">{stats ? stats.trades.toLocaleString("en-US") : "-"}</div></div>
        <div><div className="text-[11.5px] text-mut">Owed to you</div><div className="num mt-1 text-[15px] font-semibold text-fg">{owed === null ? "-" : owed.length ? owed.join(", ") : "Nothing yet"}</div></div>
        {failed ? <p className="col-span-2 text-[12px] text-mut">Your earnings could not be read just now.</p> : null}
      </section>
    </div>
  );
}
