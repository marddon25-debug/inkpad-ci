"use client";
// TON token pages (UniPad TON curve). For the creator: the shared card (claimable, why not, one
// TonConnect transaction). For everyone else: the public "Fees waiting" line TonMarket showed before,
// unchanged (anyone may pay the fees out; it only ever pays the creator and the platform).
import { useMemo } from "react";
import type { TonConnectUI } from "@tonconnect/ui-react";
import { Address } from "@ton/core";
import { tonExplorer, type TonConfig } from "@/lib/ton/core";
import { fmtAmount } from "@/lib/format";
import { fromTonMarket } from "@/lib/client/creatorFees/ton";
import { runTonClaims } from "@/lib/client/creatorFees/runTon";
import { CreatorFeesCard } from "./CreatorFeesCard";

const sameTon = (a: string, b: string) => {
  try { return Address.parse(a).equals(Address.parse(b)); } catch { return a === b; }
};
const n9 = (s: string | bigint) => Number(BigInt(s)) / 1e9;

export function TonCreatorFees({ cfg, m, me, ui, tonUsd, busy, onPublicClaim, onDone }: {
  cfg: TonConfig;
  m: { curve: string; symbol: string; creator: string; creatorFees: string; platformFees: string; graduated: boolean };
  me: string; ui: TonConnectUI; tonUsd: number | null; busy: boolean;
  /** TonMarket's own "Pay them out" (public line). */
  onPublicClaim: () => void;
  onDone?: () => void;
}) {
  const view = useMemo(() => fromTonMarket({
    chain: cfg.key, curve: m.curve, symbol: m.symbol, creator: m.creator, creatorFees: BigInt(m.creatorFees), graduated: m.graduated,
    tonUsd, wallet: me, same: sameTon,
  }), [cfg.key, m.curve, m.symbol, m.creator, m.creatorFees, m.graduated, tonUsd, me]);
  if (view.isRecipient) {
    return (
      <CreatorFeesCard
        view={view}
        run={(actions) => runTonClaims(ui, cfg, actions)}
        txUrl={(r) => tonExplorer(cfg, r.id.replace(/^claim:/, ""))}
        onDone={onDone}
      />
    );
  }
  const fees = n9(m.creatorFees) + n9(m.platformFees);
  return (
    <div className="border-t border-line pt-3 text-xs text-mut">
      Fees waiting: {fmtAmount(fees, "TON")} (creator {fmtAmount(n9(m.creatorFees), "TON")}).
      {fees > 0.01 && me && <button type="button" className="ml-2 underline" disabled={busy} onClick={onPublicClaim}>Pay them out</button>}
    </div>
  );
}
