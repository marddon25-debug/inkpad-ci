"use client";
// FEE COLLECTION - what the launch earned, collected and has waiting, for everyone; the Collect buttons only for the
// token's deployer (its vault's creator / payee / marketing wallet) and the platform owner. The creator tax waits in the launch's split vault (plus what the pool's hook holds for it in tokens);
// "Collect" runs the vault's distribute(): the deployer's share is paid to them, the holders' share is CREDITED to every
// holder (their dividends - paid automatically, nobody has to claim). Platform fees the hook holds in tokens are redeemed
// to the platform wallet. Both calls can only ever pay those receivers. The keeper also does both hourly at $100+.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { parseAbi, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { quoteAmount } from "@/lib/arcQuoteFees";
import { useToast } from "@/components/Toast";
import { QuoteLogo } from "@/components/QuoteLogo";
import { kickTrades } from "@/lib/client/liveTrades";
import { bumpLiveTick } from "@/lib/client/useLiveTick";

const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;
const VAULT = parseAbi(["function distribute()"]);
const HOOK = parseAbi(["function redeemEscrow(address currency, address to) returns (uint256)"]);

type Row = {
  token: Address; symbol: string; priceUsd: number; vault: Address; hook: Address; quote: Address;
  creator: Address; payee: Address | null; marketing: Address; platform: Address;
  holdersBps: number; marketingBps: number; creatorBps: number;
  vaultUsdc: string; vaultToken: string; heldCreatorUsdc: string; heldCreatorToken: string; heldPlatformUsdc: string; heldPlatformToken: string;
  creatorSideUsd: number; platformSideUsd: number;
  /** the pool's quote (USDC, or a Uni stock on a pair); every "Usdc" raw field is in it */
  quoteSymbol?: string; quoteDecimals?: number; quoteUsd?: number;
  totalCreatorUsdc: string; totalCreatorToken: string; totalPlatformUsdc: string; totalPlatformToken: string;
};

const tok = (raw: string | bigint) => Number(BigInt(raw) / 10n ** 12n) / 1e6;
const fmt = (n: number, d = 2) => n.toLocaleString("en-US", { maximumFractionDigits: d });
const fmtTok = (n: number) => (n >= 1e6 ? `${fmt(n / 1e6)}M` : n >= 1e3 ? `${fmt(n / 1e3, 1)}K` : fmt(n));
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export function TaxCollectCard({ token, taxBps }: { token: string; /** the token's creator tax; 0 = no tax, so no split to explain */ taxBps?: number }) {
  const { address } = useAccount();
  const toast = useToast();
  const [row, setRow] = useState<Row | null>(null);
  const [owner, setOwner] = useState("");
  const [busy, setBusy] = useState<"" | "creator" | "platform">("");

  // When the creator tax was last collected: the vault's latest Distributed event (/api/arc/dividends activity).
  const [lastAt, setLastAt] = useState<number | null | undefined>(undefined);
  // Everyone sees what this launch earned and what is waiting (owner 2026-11-02: "the collections" clear on the token
  // page); only the deployer and the platform owner get the Collect buttons. The read is the server's cached tax index.
  const load = useCallback(() => {
    fetch(withBase(`/api/arc/tax?token=${token}`), { cache: "no-store" }).then((r) => r.json())
      .then((d) => { setRow(d?.rows?.[0] ?? null); setOwner(String(d?.owner ?? "")); }).catch(() => {});
    fetch(withBase(`/api/arc/dividends?token=${token}`)).then((r) => r.json())
      .then((d) => setLastAt(Math.max(0, ...((d?.tokens?.[0]?.activity ?? []) as { kind: string; at: number }[]).filter((a) => a.kind === "distributed").map((a) => a.at)) || null))
      .catch(() => setLastAt(null));
  }, [token]);
  useEffect(() => {
    load();
    const id = setInterval(() => { if (document.visibilityState === "visible") load(); }, 30_000);
    return () => clearInterval(id);
  }, [load]);

  const isDeployer = !!row && (same(address, row.creator) || same(address, row.payee) || same(address, row.marketing));
  const isOwner = same(address, owner) || (!!row && same(address, row.platform));
  if (!row) return null;

  // Quote-side amounts in the pool's own quote: USDC, or the Uni stock a pair trades against (fees stay in the stock).
  const qSym = row.quoteSymbol ?? "USDC";
  const qDec = row.quoteDecimals ?? 6;
  const qUsd = row.quoteUsd ?? 1;
  const isStock = qSym !== "USDC";
  const usdc = (raw: string | bigint) => quoteAmount(raw, qDec);
  const qFmt = (n: number) => isStock ? `${fmt(n, 6)} ${qSym}${qUsd > 0 ? ` ≈ $${fmt(n * qUsd)}` : ""}` : `${fmt(n)} USDC`;
  const creatorUsdc = usdc(BigInt(row.vaultUsdc) + BigInt(row.heldCreatorUsdc));
  const creatorTok = tok(BigInt(row.vaultToken) + BigInt(row.heldCreatorToken));
  const platUsdc = usdc(row.heldPlatformUsdc);
  const platTok = tok(row.heldPlatformToken);
  const noTax = taxBps === 0 && BigInt(row.totalCreatorUsdc) === 0n && BigInt(row.totalCreatorToken) === 0n;

  const send = async (kind: "creator" | "platform") => {
    if (!address) return;
    setBusy(kind);
    try {
      await ensureChain(CHAIN_ID);
      const hashes: `0x${string}`[] = [];
      if (kind === "creator") {
        hashes.push(await writeContract(wagmiConfig, { chainId: CHAIN_ID, account: address, address: row.vault, abi: VAULT, functionName: "distribute" }));
      } else {
        for (const [cur, held] of [[row.token, row.heldPlatformToken], [row.quote, row.heldPlatformUsdc]] as const) {
          if (BigInt(held) === 0n) continue;
          hashes.push(await writeContract(wagmiConfig, { chainId: CHAIN_ID, account: address, address: row.hook, abi: HOOK, functionName: "redeemEscrow", args: [cur, row.platform] }));
        }
      }
      for (const hash of hashes) {
        const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: CHAIN_ID, hash, pollingInterval: 300 });
        if (rc.status !== "success") throw new Error("The transaction reverted.");
      }
      toast({ kind: "ok", text: kind === "creator" ? "Creator tax collected - holders' share credited to them" : "Platform fees collected" });
      bumpLiveTick(); kickTrades(); load();
    } catch (e: any) {
      if (!/reject|denied|cancel/i.test(String(e?.message ?? ""))) toast({ kind: "err", text: e?.shortMessage ?? e?.message?.slice(0, 140) ?? "Collect failed." });
    } finally { setBusy(""); }
  };

  // Earned (lifetime) / collected / waiting, quote side in the pool's own asset plus the token side.
  const earnedQ = usdc(row.totalCreatorUsdc), earnedT = tok(row.totalCreatorToken);
  const collectedQ = Math.max(0, earnedQ - creatorUsdc), collectedT = Math.max(0, earnedT - creatorTok);
  const asset = (q: number, t: number) => (
    <span className="flex flex-col items-end">
      <span className="flex items-center gap-1.5 font-mono text-[13px] text-fg">{isStock && <QuoteLogo address={row.quote} symbol={qSym} size={14} />}{fmt(q, isStock ? 6 : 2)} {qSym}</span>
      <span className="font-mono text-[10px] text-mut">{t > 0 ? `+ ${fmtTok(t)} $${row.symbol} · ` : ""}≈ ${fmt(q * qUsd + t * row.priceUsd)}</span>
    </span>
  );
  const when = lastAt === undefined ? "…" : lastAt ? new Date(lastAt * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Not yet";
  return (
    <div className="glass space-y-3 p-4">
      <div className="flex items-center justify-between">
        <span className="font-display text-sm font-bold">Fee collection</span>
        {taxBps !== undefined && <span className="text-[11px] text-mut">Creator tax {taxBps / 100}%</span>}
      </div>
      {noTax ? (
        <p className="flex items-start gap-1.5 text-[12px] leading-relaxed text-mut">{isStock && <QuoteLogo address={row.quote} symbol={qSym} size={14} className="mt-0.5 shrink-0" />}<span>No creator tax on this token.{isStock ? ` Fees are paid and kept in ${qSym}.` : ""}</span></p>
      ) : (
        <>
          <div className="space-y-2 text-[12px]">
            <div className="flex items-start justify-between gap-3"><span className="text-mut">Earned</span>{asset(earnedQ, earnedT)}</div>
            <div className="flex items-start justify-between gap-3"><span className="text-mut">Collected</span>{asset(collectedQ, collectedT)}</div>
            <div className="flex items-start justify-between gap-3"><span className="text-mut">Waiting</span>{asset(creatorUsdc, creatorTok)}</div>
            <div className="flex items-center justify-between gap-3"><span className="text-mut">Last collected</span><span className="font-mono text-[12px] text-fg">{when}</span></div>
          </div>
          <p className="text-[11px] leading-relaxed text-mut">
            Split: holders {row.holdersBps / 100}%, marketing {row.marketingBps / 100}%, creator {row.creatorBps / 100}%. Collected automatically every hour once $100 is waiting.{isStock ? ` Paid and kept in ${qSym}.` : ""}
          </p>
          {isDeployer && (
            <button type="button" disabled={!!busy || row.creatorSideUsd <= 0} onClick={() => void send("creator")} className="btn-primary w-full py-2 text-[13px] disabled:opacity-40">
              {busy === "creator" ? "Collecting…" : "Collect creator tax"}
            </button>
          )}
        </>
      )}
      {isOwner && (
        <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
          <div className="flex items-start justify-between gap-2">
            <span className="text-[12px] text-mut">Platform fees held</span>
            {asset(platUsdc, platTok)}
          </div>
          <button type="button" disabled={!!busy || row.platformSideUsd <= 0} onClick={() => void send("platform")} className="btn-ghost mt-2.5 w-full py-2 text-[13px] disabled:opacity-40">
            {busy === "platform" ? "Collecting…" : "Collect platform fees"}
          </button>
          <div className="mt-1.5 text-[10px] text-mut">Lifetime: {qFmt(usdc(row.totalPlatformUsdc))} + {fmtTok(tok(row.totalPlatformToken))} ${row.symbol}</div>
        </div>
      )}
    </div>
  );
}
