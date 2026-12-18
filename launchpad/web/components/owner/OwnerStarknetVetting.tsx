"use client";
// Owner: STARKPad's vetted list (lib/server/starknet/vetting.ts). Vetted tokens lead the board's Utility section with a
// "Vetted" badge. Each add / remove is signed by the platform's Starknet account (V2.platformRecipient), the same SNIP-12
// check as the KYC mark; the server refuses any other signer (403). The checklist helps decide; it never decides.
import { useEffect, useState } from "react";
import Link from "next/link";
import { withBase } from "@/lib/basePath";
import { ensureSnAuth, snAuthHeaders } from "@/lib/client/starknetConditions";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureStarknetMainnet, signCommunity } from "@/lib/client/communityWallets";
import { postJson } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import { V2 } from "@/lib/starknet/v2";
import { sameAddress } from "@/lib/starknet/encode";
import { fmtUsdCompact } from "@/lib/format";
import { VET_NOTE_MAX, vetTypedData, type VetChecklist } from "@/lib/starknet/vetting";

type Row = { token: string; symbol: string; name: string; creator: string; kind: "meme" | "utility"; createdAt: number; vet: { vetted: boolean; note: string; at: number } | null; checks: VetChecklist };

const yn = (v: boolean | null) => (v === null ? "-" : v ? "yes" : "no");
function Chip({ k, v, good }: { k: string; v: string; good: boolean | null }) {
  return <span className={`rounded-full px-1.5 py-px text-[10px] ${good === null ? "bg-white/[0.04] text-mut" : good ? "bg-[#3ee08f]/10 text-[#3ee08f]" : "bg-[#EC796B]/10 text-[#EC796B]"}`}>{k}: {v}</span>;
}

export function OwnerStarknetVetting() {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [holders, setHolders] = useState<Record<string, number | null>>({});
  const [local, setLocal] = useState<Record<string, Row["vet"]>>({});
  const [all, setAll] = useState(false);
  const isOwner = !!address && sameAddress(address, V2.platformRecipient);
  // The owner's view (every mark, creator-site checks) needs the platform account's signed capability (x-sn-cond-auth,
  // ~30 min, kept in this tab); without it the server answers the public view (marks in the holders' window left out).
  const [, setAuthTick] = useState(0);
  const authHeader = isOwner ? snAuthHeaders(address)["x-sn-cond-auth"] ?? "" : "";
  const q = useVettingRows(bump, authHeader);
  const rows = (q.data?.rows ?? []).map((r) => (r.token in local ? { ...r, vet: local[r.token] } : r));
  const shown = rows.filter((r) => all || r.kind === "utility" || r.vet?.vetted);

  async function mark(r: Row, vet: boolean) {
    if (!conn || busy) return;
    setBusy(r.token);
    try {
      await ensureStarknetMainnet(conn);
      const at = Date.now();
      const note = vet ? (notes[r.token] ?? r.vet?.note ?? "").slice(0, VET_NOTE_MAX) : "";
      const signature = await signCommunity(conn, "", { typed: vetTypedData(r.token, vet, note, at), nonce: "" });
      const res = await postJson<{ vet: { vetted: boolean; note: string; at: number } }>("/api/starknet/launches", { token: r.token, vet, note, at, signature });
      setLocal((m) => ({ ...m, [r.token]: res.vet }));
      toast({ kind: "ok", text: vet ? `$${r.symbol} vetted` : `$${r.symbol} removed from the vetted list` });
      setBump((b) => b + 1);
    } catch (e) {
      toast({ kind: "err", text: walletError(e) });
    } finally {
      setBusy("");
    }
  }
  async function unlock() {
    if (!conn || !address || busy) return;
    setBusy("auth");
    try { await ensureStarknetMainnet(conn); await ensureSnAuth(conn, address); setAuthTick((n) => n + 1); }
    catch (e) { toast({ kind: "err", text: walletError(e) }); }
    finally { setBusy(""); }
  }
  async function readHolders(token: string) {
    setHolders((h) => ({ ...h, [token]: null }));
    const j = await fetch(withBase(`/api/starknet/holders?token=${token}`)).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    setHolders((h) => ({ ...h, [token]: typeof j?.count === "number" ? j.count : -1 }));
  }

  return (
    <div className="mt-4 border-t border-white/[0.06] pt-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Vetted utility tokens</h3>
        <label className="flex items-center gap-1.5 text-[11px] text-mut"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> show memes too</label>
      </div>
      <p className="mb-2 text-[11px] text-mut">Vetted tokens lead the board&apos;s Utility section with a Vetted badge. {isOwner ? "Each change is signed by the platform account." : "Connect the platform Starknet account to vet."}</p>
      {isOwner && !q.owner && <button type="button" onClick={unlock} disabled={!!busy} className="mb-2 rounded-lg border border-white/10 px-2 py-1 text-[11px] hover:bg-white/[0.04] disabled:opacity-50">Sign to see every mark (incl. the holders&apos; early window) and the site checks</button>}
      {!q.data && !q.error ? <p className="text-[11px] text-mut">Reading…</p> : q.error && !q.data ? <p className="text-[11px] text-danger">Couldn&apos;t read the launches. Retrying…</p> : !shown.length ? <p className="text-[11px] text-mut">No utility launches yet.</p> : (
        <ul className="divide-y divide-white/[0.05] text-[12px]">
          {shown.map((r) => {
            const c = r.checks, vetted = !!r.vet?.vetted, h = holders[r.token];
            return (
              <li key={r.token} className="space-y-1.5 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5">
                    <Link prefetch={false} href={`/terminal/${r.token}?chain=starknet`} className="font-semibold text-acc hover:underline">${r.symbol}</Link>
                    <span className="text-mut">{r.name} · {r.kind}</span>
                    {vetted && <span className="rounded-full border border-[#EC796B]/60 px-1.5 py-px text-[9px] font-bold uppercase text-[#EC796B]">Vetted</span>}
                  </span>
                  {isOwner && (
                    <span className="flex items-center gap-1.5">
                      <input aria-label={`Note for ${r.symbol}`} maxLength={VET_NOTE_MAX} placeholder="Short note" value={notes[r.token] ?? r.vet?.note ?? ""} onChange={(e) => setNotes((n) => ({ ...n, [r.token]: e.target.value }))} className="w-44 rounded-lg border border-white/[0.08] bg-transparent px-2 py-1 text-[11px]" />
                      <button type="button" disabled={!!busy} onClick={() => void mark(r, true)} className="rounded-lg border border-white/15 px-2.5 py-1 text-[11px] font-semibold text-fg disabled:opacity-40">{busy === r.token ? "…" : vetted ? "Save note" : "Vet"}</button>
                      {vetted && <button type="button" disabled={!!busy} onClick={() => void mark(r, false)} className="rounded-lg px-2 py-1 text-[11px] text-mut hover:text-fg disabled:opacity-40">Remove</button>}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap gap-1">
                  <Chip k="LP locked" v={yn(c.lpLocked)} good={c.lpLocked} />
                  <Chip k="Website" v={!c.website ? "no" : c.websiteReachable === null ? "-" : c.websiteReachable ? "reachable" : "unreachable"} good={c.website ? c.websiteReachable : false} />
                  <Chip k="Socials" v={yn(c.socials)} good={c.socials} />
                  <Chip k="24h vol" v={c.vol24Usd === null ? "-" : fmtUsdCompact(c.vol24Usd)} good={c.vol24Usd === null ? null : c.vol24Usd > 0} />
                  <Chip k="24h trades" v={c.trades24h === null ? "-" : String(c.trades24h)} good={c.trades24h === null ? null : c.trades24h > 0} />
                  <button type="button" onClick={() => void readHolders(r.token)} className="contents"><Chip k="Holders" v={h === undefined ? "check" : h === null ? "…" : h < 0 ? "-" : String(h)} good={h === undefined || h === null || h < 0 ? null : h > 0} /></button>
                  <Chip k="Creator's other launches" v={c.creatorLaunches === null ? "-" : String(c.creatorLaunches)} good={null} />
                  <Chip k="Look-alike ticker" v={c.lookalike ? `like ${c.lookalike}` : "none"} good={!c.lookalike} />
                  <Chip k="STARKPad token" v={yn(c.starkpadToken)} good={c.starkpadToken} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** The vetting rows, read fresh (never the route cache) on open, after each save (`bump`) and every 5 min. `header`: the
 *  owner's capability; the answer says whether the server accepted it (`owner`). */
function useVettingRows(bump: number, header: string): { data: { rows: Row[] } | null; error: string; owner: boolean } {
  const [st, setSt] = useState<{ data: { rows: Row[] } | null; error: string; owner: boolean }>({ data: null, error: "", owner: false });
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(withBase("/api/starknet/launches?vetting=1"), { cache: "no-store", headers: header ? { "x-sn-cond-auth": header } : {} })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`request failed (${r.status})`))))
        .then((d: { rows?: Row[]; owner?: boolean }) => { if (alive) setSt({ data: { rows: d.rows ?? [] }, error: "", owner: d.owner === true }); })
        .catch((e: unknown) => { if (alive) setSt((x) => ({ ...x, error: String((e as Error)?.message ?? e) })); });
    void load();
    const id = setInterval(load, 300_000);
    return () => { alive = false; clearInterval(id); };
  }, [bump, header]);
  return st;
}
