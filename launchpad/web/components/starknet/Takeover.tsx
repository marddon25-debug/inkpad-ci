"use client";
import { useState } from "react";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import { hexFelt, snAddress } from "@/lib/starknet/encode";
import { voyager } from "@/lib/starknet/constants";
import { shortAddr } from "@/lib/format";
import { LearnMore } from "@/components/LearnMore";

interface Shares { locker: string; adminable: boolean; owner: string; creator: string; creatorCommunity: boolean; taxReceiver: string; taxCommunity: boolean }
/** /api/starknet/rewards' `rewards` (the slice this card reads): pass it as `initial` to render
 *  before the first poll lands (e.g. from an admin page that already loaded it). */
export interface ReceiversData {
  positionId: string; tax?: { bps: number }; shares?: Shares;
  /** Fee-locker launches: STARKPad's fee on every trade, on chain (bps now / at launch), and the pool fee. */
  onchainFee?: { platformBps: number; launchPlatformBps: number; poolFeeBps: number };
}
type R = ReceiversData;
/** The lowest a fee-locker launch's platform fee can go (the contract only refuses raising it). */
const PLATFORM_FEE_FLOOR_BPS = 0;

const same = (a?: string, b?: string) => {
  try {
    return !!a && !!b && BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};

/**
 * Who earns a STARKPad launch's creator share and its tax now (a wallet, or the token's holders),
 * on its token page. On locker v5 the platform owner can reassign either, or send either to the
 * holders (community mode, streamed by the token's holder rewards); the owner's controls show to
 * the locker's owner wallet only, and every change is signed by it. Liquidity never moves: the
 * locker has no function that could move it.
 */
export function ReceiversCard({ token, admin = true, initial }: { token: string; admin?: boolean; initial?: ReceiversData | null }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState("");
  const [creatorTo, setCreatorTo] = useState("");
  const [taxTo, setTaxTo] = useState("");
  const [feeTo, setFeeTo] = useState<number | null>(null);
  // the SAME url as the token page's RewardsCard (account included when connected): one shared poll, not two requests
  const q = usePoll<{ rewards: R | null }>(withBase(`/api/starknet/rewards?token=${token}${address ? `&account=${address}` : ""}&r=${bump}`), { every: 60_000 });
  const r = q.data?.rewards ?? initial ?? undefined;
  const s = r?.shares;
  if (!r || !s) return null;
  const taxed = (r.tax?.bps ?? 0) > 0;
  const isOwner = admin && s.adminable && !!address && same(address, s.owner);
  const id = hexFelt(BigInt(r.positionId));
  const locker = hexFelt(BigInt(s.locker));
  const who = (addr: string, community: boolean) =>
    community ? <span className="font-semibold text-[#3ee08f]">Holders</span> : <a href={voyager("contract", addr)} target="_blank" rel="noreferrer" className="num hover:text-fg">{shortAddr(addr)}</a>;

  async function send(label: string, entry: string, calldata: string[], ok: string) {
    if (!conn || busy) return;
    setBusy(label);
    try {
      const hash = await executeStarknet(conn, [{ contract_address: locker, entry_point: entry, calldata }]);
      const res = await waitStarknetTx(hash);
      if (res.state === "succeeded") {
        toast({ kind: "ok", text: ok });
        setCreatorTo("");
        setTaxTo("");
        setFeeTo(null);
        setBump((b) => b + 1);
      } else if (res.state === "reverted") toast({ kind: "err", text: `Reverted${res.reason ? `: ${res.reason}` : ""} - nothing changed` });
      else toast({ kind: "info", text: `Still pending: ${voyager("tx", hash)}` });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusy("");
    }
  }
  // Fee-locker launches: the owner may lower the platform fee (the chain refuses anything else)
  const fee = r.onchainFee;
  const lowerOptions = fee ? Array.from(new Set([PLATFORM_FEE_FLOOR_BPS, ...Array.from({ length: Math.floor(fee.platformBps / 25) }, (_, i) => i * 25)])).filter((b) => b >= PLATFORM_FEE_FLOOR_BPS && b < fee.platformBps).sort((a, b) => b - a) : [];
  const feeLow = feeTo !== null && lowerOptions.includes(feeTo) ? feeTo : (lowerOptions[0] ?? null);
  const newCreator = creatorTo ? snAddress(creatorTo) : "";
  const newTax = taxTo ? snAddress(taxTo) : "";
  const bool = (b: boolean) => (b ? "0x1" : "0x0");

  return (
    <div className="glass space-y-2.5 p-4 text-xs">
      <p className="text-sm font-semibold text-fg">Fee receivers</p>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5">
        <dt className="text-mut">Creator share</dt><dd className="text-right">{who(s.creator, s.creatorCommunity)}</dd>
        {taxed && (<><dt className="text-mut">Tax</dt><dd className="text-right">{who(s.taxReceiver, s.taxCommunity)}</dd></>)}
        {fee && (<><dt className="text-mut">Platform fee, on chain</dt><dd className="num text-right">{fee.platformBps / 100}% of every trade{fee.launchPlatformBps > fee.platformBps ? ` (launched at ${fee.launchPlatformBps / 100}%)` : ""}</dd></>)}
      </dl>
      {fee && <p className="text-[10.5px] text-mut">The platform fee can only go down (to {PLATFORM_FEE_FLOOR_BPS / 100}% at the lowest), never up; the pool fee stays {fee.poolFeeBps / 100}% and what is freed goes to the creator side.</p>}
      <p className="text-[10.5px] text-mut">
        {s.adminable
          ? "STARKPad can reassign these (e.g. to the community after a takeover). \"Holders\": the share streams to whoever holds the token, pro rata, from then on. Liquidity stays locked forever."
          : "Only the creator can hand the creator share on. Liquidity stays locked forever."}
      </p>
      {isOwner && conn && (
        <div className="space-y-2 border-t border-white/[0.06] pt-2.5">
          <p className="text-[10.5px] uppercase tracking-wide text-[#EC796B]">Platform owner</p>
          <div className="flex gap-1.5">
            <input className="input min-w-0 flex-1 py-1.5 font-mono text-xs" placeholder="New creator wallet" aria-label="New creator wallet" value={creatorTo} onChange={(e) => setCreatorTo(e.target.value.trim())} />
            <button type="button" className="btn-ghost btn-sm disabled:opacity-40" disabled={!!busy || !newCreator} onClick={() => send("creator", "admin_set_creator", [id, newCreator], "Creator share reassigned")}>{busy === "creator" ? "…" : "Set"}</button>
          </div>
          {taxed && (
            <div className="flex gap-1.5">
              <input className="input min-w-0 flex-1 py-1.5 font-mono text-xs" placeholder="New tax receiver (0x0 = follow the creator)" aria-label="New tax receiver" value={taxTo} onChange={(e) => setTaxTo(e.target.value.trim())} />
              <button type="button" className="btn-ghost btn-sm disabled:opacity-40" disabled={!!busy || !(newTax || /^0x0*$/i.test(taxTo))} onClick={() => send("tax", "admin_set_tax_receiver", [id, newTax || "0x0"], "Tax receiver set")}>{busy === "tax" ? "…" : "Set"}</button>
            </div>
          )}
          <div className="flex flex-wrap gap-1.5">
            <button type="button" className="btn-ghost btn-sm disabled:opacity-40" disabled={!!busy} onClick={() => send("cc", "admin_set_community", [id, bool(!s.creatorCommunity), bool(s.taxCommunity)], s.creatorCommunity ? "Creator share back to its wallet" : "Creator share now goes to holders")}>
              {s.creatorCommunity ? "Creator share → wallet" : "Creator share → holders"}
            </button>
            {taxed && (
              <button type="button" className="btn-ghost btn-sm disabled:opacity-40" disabled={!!busy} onClick={() => send("tc", "admin_set_community", [id, bool(s.creatorCommunity), bool(!s.taxCommunity)], s.taxCommunity ? "Tax back to its wallet" : "Tax now goes to holders")}>
                {s.taxCommunity ? "Tax → wallet" : "Tax → holders"}
              </button>
            )}
          </div>
          {fee && fee.platformBps > PLATFORM_FEE_FLOOR_BPS && (
            <div className="flex items-center gap-1.5">
              <span className="text-mut">Lower platform fee to</span>
              <select className="input w-24 py-1 text-right font-mono text-xs" aria-label="New platform fee" value={feeLow ?? ""} onChange={(e) => setFeeTo(Number(e.target.value))}>
                {lowerOptions.map((b) => <option key={b} value={b}>{(b / 100).toFixed(b % 100 ? 2 : 0)}%</option>)}
              </select>
              <button type="button" className="btn-ghost btn-sm disabled:opacity-40" disabled={!!busy || feeLow === null} onClick={() => feeLow !== null && send("fee", "lower_platform_fee", [id, hexFelt(feeLow)], `Platform fee lowered to ${feeLow / 100}%`)}>{busy === "fee" ? "…" : "Lower"}</button>
            </div>
          )}
          <p className="text-[10.5px] text-mut">Each change is one transaction from this wallet (the locker&apos;s owner), recorded on chain with the old and new receiver{fee ? " or rate" : ""}.</p>
        </div>
      )}
    </div>
  );
}

/** Tools tab / the all-chain admin page, platform owner: open any launch's receivers by token
 *  address (`token` pre-fills it; `initial` renders that token's data before the first poll). */
export function TakeoverTool({ token: initialToken = "", initial }: { token?: string; initial?: ReceiversData | null } = {}) {
  const [token, setToken] = useState(initialToken);
  const t = token ? snAddress(token) : "";
  return (
    <div className="space-y-3">
      <p className="text-xs text-mut">Community takeover: reassign a launch&apos;s fee rights (locker v5 and fee locker). Liquidity is never touched. <LearnMore to="takeover" /></p>
      <input className="input py-1.5 font-mono text-xs" placeholder="Token address" aria-label="Token address" value={token} onChange={(e) => setToken(e.target.value.trim())} />
      {t && <ReceiversCard key={t} token={t} initial={initialToken && snAddress(initialToken) === t ? initial : undefined} />}
    </div>
  );
}
