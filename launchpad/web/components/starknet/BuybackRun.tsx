"use client";
import { useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { fmtUnits, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import { BUYBACK_GUARDS, V7, buybackButton, buybackOutcome, fmtWait } from "@/lib/starknet/v7";

type SnCall = { contract_address: string; entry_point: string; calldata: string[] };
export type BuybackInfo = { bps: number; pending: string; lastAt: number; nextAt: number; totalSpent: string; totalBurned: string; call: SnCall[] };
type R = { quote: { symbol: string; decimals: number }; pending: { quote: string }; buyback?: BuybackInfo };

/**
 * STARKPad v7 "Run buyback": collect + buyback(id) on the buyback locker. Anyone can press it (the contract pays nobody
 * and bounds the price); shows the time until the next allowed run. Renders nothing unless v7 is active
 * (NEXT_PUBLIC_STARKPAD_BUYBACK=1 + v7.json addresses) and the token is a v7 launch. Pass `r` when the caller already
 * polls /api/starknet/rewards; otherwise it polls on its own (only when v7 is active).
 */
export function BuybackRun({ token, r: given, onDone, symbol = "TOKEN", decimals = 18 }: { token: string; r?: R | null; onDone?: () => void; symbol?: string; decimals?: number }) {
  const { conn } = useStarknetWallet();
  const toast = useToast();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState(false);
  const own = usePoll<{ rewards: R | null }>(V7 && given === undefined ? withBase(`/api/starknet/rewards?token=${token}&r=${bump}`) : null, { every: 60_000 });
  const r = given === undefined ? own.data?.rewards : given;
  const b = r?.buyback;
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!b) return;
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, [b]);
  if (!V7 || !r || !b) return null;
  const s = buybackButton(b, r.pending.quote, now);

  async function run() {
    if (!conn || busy || !b) return;
    setBusy(true);
    try {
      const before = { lastAt: b.lastAt, totalSpent: b.totalSpent };
      const hash = await executeStarknet(conn, b.call);
      const res = await waitStarknetTx(hash);
      // shown only after the receipt (owner rule: nothing claimed before it landed); and only "bought" when the locker's
      // state says it bought (a buyback outside the price band succeeds without buying: audit L4)
      if (res.state === "succeeded") {
        let out: ReturnType<typeof buybackOutcome> = "unknown";
        for (let k = 0; k < 3 && out !== "bought"; k++) {
          await new Promise((r) => setTimeout(r, 6_000)); // the rewards read is cached 5 s server-side
          const j = await fetch(withBase(`/api/starknet/rewards?token=${token}&r=${Date.now()}`), { cache: "no-store" }).then((x) => x.json()).catch(() => null);
          out = buybackOutcome(before, (j?.rewards as R | null | undefined)?.buyback);
        }
        toast(out === "bought" ? { kind: "ok", text: "Buyback done: bought and burned" }
          : out === "nothing" ? { kind: "info", text: "Nothing to buy back this time: the price is outside the buyback band or no fees were kept. Only gas was spent." }
          : { kind: "info", text: "Buyback landed. Its result will show here shortly." });
      }
      else if (res.state === "reverted") toast({ kind: "err", text: `Reverted${res.reason ? `: ${res.reason}` : ""}` });
      else toast({ kind: "info", text: "Still pending" });
      setBump((x) => x + 1);
      onDone?.();
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-1.5 rounded-xl border border-white/10 p-3 text-xs" data-buyback={token}>
      <div className="flex items-baseline justify-between">
        <p className="font-semibold text-fg">Buyback &amp; burn</p>
        <span className="text-mut">{b.bps / 100}% of the base fee</span>
      </div>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
        <dt className="text-mut">Kept for the next buyback</dt><dd className="num text-right">{fmtUnits(b.pending, r.quote.decimals, 4)} {r.quote.symbol}</dd>
        <dt className="text-mut">Spent / burned so far</dt><dd className="num text-right">{fmtUnits(b.totalSpent, r.quote.decimals, 4)} {r.quote.symbol} / {fmtUnits(b.totalBurned, decimals, 0)} {symbol}</dd>
      </dl>
      <p className="text-mut">Runs on its own once $100 or more is waiting, at most every {BUYBACK_GUARDS.minIntervalSec / 60} minutes. Anyone can also run it here.</p>
      <button type="button" disabled={!conn || busy || !s.ready} onClick={() => void run()}
        title={!conn ? "Connect a Starknet wallet" : s.reason || "Anyone can run it: collects the fees, buys this token within the price guards and burns it"}
        className="min-h-[40px] w-full rounded-xl border border-white/15 text-sm font-semibold text-fg disabled:opacity-40">
        {busy ? "Confirm in your wallet…" : s.wait > 0 ? `Run buyback in ${fmtWait(s.wait)}` : "Run buyback"}
      </button>
    </div>
  );
}
