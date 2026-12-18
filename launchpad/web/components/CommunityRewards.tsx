"use client";
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { readContract, writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { formatUnits, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { isAddr } from "@/lib/client/lockRead";
import { tokenPad } from "@/lib/client/tokenPad";
import { withBase } from "@/lib/basePath";
import { shortAddr, fmtWei } from "@/lib/format";
import { Users } from "@/components/icons";
import {
  RECEIVER_MODES, communityPoolAbi, communityProofPath, receiverPowersAbi, type CommunityProofFile,
} from "@/lib/communityRewards";

/**
 * WHO RECEIVES THIS TOKEN'S CREATOR REVENUE, and a claim button for snapshot holders.
 *
 * Pad v3.1 lockers expose `receiverOf(token)`: the creator rewards (the creator's share of the
 * locked LP's fees) and the creator tax each go to the creator, to an address the platform named,
 * or to the token's COMMUNITY (a CommunityPool that snapshot holders claim from). Older pads have
 * no such function, and this renders nothing for them. The locked liquidity is never affected.
 */
type Row = { creatorRewards: string; creatorMode: number; taxReceiver: string; taxMode: number; pool: string };
type Claim = { epoch: number; weight: bigint; proof: Hex[]; t: bigint; q: bigint };

export function CommunityRewards({ token, symbol, quoteSymbol, quoteDecimals }: { token: string; symbol: string; quoteSymbol: string; quoteDecimals: number }) {
  const { cfg, chain } = useChain();
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [row, setRow] = useState<Row | null>(null);
  const [epochs, setEpochs] = useState(0);
  const [claims, setClaims] = useState<Claim[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!isAddr(token)) return;
    try {
      const owner = await tokenPad(cfg, token);
      const lk = owner?.wiring.locker ?? "";
      if (!isAddr(lk)) return;
      const r = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: lk as Address, abi: receiverPowersAbi, functionName: "receiverOf", args: [token as Address] })) as readonly [string, number, string, number, string];
      const next = { creatorRewards: r[0], creatorMode: Number(r[1]), taxReceiver: r[2], taxMode: Number(r[3]), pool: r[4] };
      setRow(next);
      if (!isAddr(next.pool) || /^0x0+$/.test(next.pool)) return;
      const n = Number(await readContract(wagmiConfig, { chainId: cfg.chainId, address: next.pool as Address, abi: communityPoolAbi, functionName: "epoch" }));
      setEpochs(n);
      if (!address) return;
      const mine: Claim[] = [];
      for (let e = 1; e <= n; e++) {
        const res = await fetch(withBase(communityProofPath(chain, token, e)), { cache: "no-store" });
        let file: CommunityProofFile | null = res.ok ? ((await res.json()) as CommunityProofFile) : null;
        // proofs the owner published from /dev/admin (app store), when no static copy is deployed
        if (!file) {
          const api = await fetch(withBase(`/api/evm-community?op=proof&chain=${encodeURIComponent(chain)}&token=${token}&epoch=${e}`), { cache: "no-store" });
          file = api.ok ? (((await api.json()) as { file?: CommunityProofFile }).file ?? null) : null;
        }
        if (!file) continue;
        const entry = file.holders[address.toLowerCase()];
        if (!entry) continue;
        const [t, q] = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: next.pool as Address, abi: communityPoolAbi, functionName: "claimable", args: [BigInt(e), address, BigInt(entry.weight)] })) as readonly [bigint, bigint];
        mine.push({ epoch: e, weight: BigInt(entry.weight), proof: entry.proof, t, q });
      }
      setClaims(mine);
    } catch {
      // an older pad's locker has no receiverOf: nothing to show
      setRow(null);
    }
  }, [token, cfg, chain, address]);

  useEffect(() => {
    load();
  }, [load]);

  async function claim(c: Claim) {
    if (!isConnected || !address || !row) return toast({ kind: "err", text: "Connect a wallet first." });
    setBusy(true);
    try {
      const hash = await writeContract(wagmiConfig, { chainId: cfg.chainId, address: row.pool as Address, abi: communityPoolAbi, functionName: "claim", args: [BigInt(c.epoch), address, c.weight, c.proof] });
      await waitForTransactionReceipt(wagmiConfig, { hash, chainId: cfg.chainId });
      toast({ kind: "ok", text: `Claimed epoch ${c.epoch}` });
      load();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? "Nothing to claim, or the transaction failed." });
    } finally {
      setBusy(false);
    }
  }

  if (!row) return null;
  const label = (m: number, who: string) => (RECEIVER_MODES[m] === "creator" ? `creator (${shortAddr(who)})` : RECEIVER_MODES[m] === "community" ? "the community (snapshot holders)" : `reassigned to ${shortAddr(who)}`);
  return (
    <div className="glass p-4">
      <div className="mb-1.5 flex items-center gap-2 text-sm font-bold">
        <Users size={14} className="text-acc" /> Creator revenue receivers
      </div>
      <p className="text-[11px] text-mut">
        Creator rewards (LP-fee share): <b className="text-fg">{label(row.creatorMode, row.creatorRewards)}</b>
        <br />
        Creator tax: <b className="text-fg">{label(row.taxMode, row.taxReceiver)}</b>
        <br />
        The platform can reassign these (for example to the community). The locked liquidity never moves.
      </p>
      {epochs > 0 && (
        <p className="mt-1 text-[11px] text-mut">
          Community pool <span className="font-mono">{shortAddr(row.pool)}</span>, {epochs} snapshot{epochs > 1 ? "s" : ""}.
        </p>
      )}
      {claims.map((c) => (
        <button key={c.epoch} onClick={() => claim(c)} disabled={busy || (c.t === 0n && c.q === 0n)} className="btn-primary btn-sm mt-2 w-full">
          {c.t === 0n && c.q === 0n
            ? `Epoch ${c.epoch}: nothing to claim yet`
            : `Claim epoch ${c.epoch}: ${fmtWei(c.t, 18, symbol)} + ${fmtWei(c.q, quoteDecimals, quoteSymbol)}`}
        </button>
      ))}
    </div>
  );
}
