"use client";
// "Not on this chain yet": the first person to use a tool on a chain puts its ownerless contract there in one
// transaction (same address on every chain), and it is free for everyone after.
import { useState } from "react";
import type { BulkChain } from "@/lib/bulk/chains";
import { setUp, toolAddress, type UniTool } from "@/lib/client/tools/uniTools";
import { short } from "@/components/solarc/ui";
import { errText, type useEvm } from "./kit";

export function SetUp({ c, tool, evm, onLive, onError }: { c: BulkChain; tool: UniTool; evm: ReturnType<typeof useEvm>; onLive: () => void; onError: (e: string) => void }) {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true); onError("");
    try { await setUp(evm.evm!.info, evm.evm!.address, c, tool); onLive(); } catch (e) { onError(errText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="space-y-2 rounded-xl border border-acc/25 bg-acc/[0.05] p-3">
      <p className="text-[13px] text-fg">First time on {c.name}: one setup transaction, then it is free for everyone.</p>
      <p className="text-[12px] text-mut" title="Same address on every chain, no owner">Contract <span className="num">{short(toolAddress(tool))}</span> · you pay only the network fee</p>
      <button type="button" className="btn-primary btn-sm" disabled={busy || !evm.evm} onClick={() => void go()}>{busy ? "Setting up…" : evm.evm ? `Set up on ${c.name}` : "Connect a wallet first"}</button>
    </div>
  );
}
