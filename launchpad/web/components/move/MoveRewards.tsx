"use client";
/** CREATOR REWARDS of an UniPad Move market: who receives the creator's share of trade fees now
 *  (the creator, an address the platform set, or the token's community), and for community epochs a
 *  claim button for the connected wallet when the published snapshot lists it.
 *
 *  Rendered INSIDE each chain's wallet providers (SuiTrade / AptosTrade), so it signs with the same
 *  wallet and the same money-path checks: Sui = prepared tx, signed for sui:<network>, bytes checked,
 *  executed and confirmed by digest; Aptos = entry payload, confirmed by hash polling, an unknown
 *  outcome locks the button. Markets on packages without the feature (Sui testnet, Aptos v2) render
 *  nothing: the readers return null there. */
import { useCallback, useEffect, useState } from "react";
import { useWallet } from "@aptos-labs/wallet-adapter-react";
import type { LaunchpadChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { useToast } from "@/components/Toast";
import { Spinner } from "./shared";
import { captureSigner, signAndExecute, useSuiSigner } from "./SuiTrade";
import { prepareSuiTx, explainSuiError, formatSuiAmount, type SuiLaunchpadConfig, type SharedRef } from "@/lib/move/suiLaunchpad";
import { AptosUnconfirmedError, aptosCalls, confirmAptosTx, explainAptosAbort, formatAmount, type AptosLaunchpadConfig } from "@/lib/move/aptosLaunchpad";
import {
  ROUTE_COMMUNITY, ROUTE_RECEIVER, aptosCommunityClaimable, aptosCommunityEpoch, aptosRewardsRoute, moveCommunityFeature,
  suiClaimCommunityTx, suiCommunityClaimable, suiCommunityEpoch, suiMarketRef, suiRewardsRoute, type CommunityEpochView, type RewardsRoute,
} from "@/lib/move/communityRewards";
import { moveAddr, type CommunityProofEntry } from "@/lib/move/communityMerkle";

interface EpochRow { view: CommunityEpochView; entry: CommunityProofEntry | null; claimable: bigint | null }
interface Loaded { route: RewardsRoute; epochs: EpochRow[] }

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

async function proofFor(chain: string, market: string, epoch: bigint, holder: string): Promise<CommunityProofEntry | null> {
  const r = await fetch(withBase(`/api/move/community-proof?chain=${encodeURIComponent(chain)}&market=${encodeURIComponent(market)}&epoch=${epoch}&holder=${encodeURIComponent(holder)}`), { cache: "no-store" });
  if (r.status === 404) return null;
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(String(j?.error ?? `proof read failed (${r.status})`));
  return (j?.entry ?? null) as CommunityProofEntry | null;
}

/** The panel body both chains share: route text, epochs, claim buttons. */
function RewardsBody({ cfg, data, holder, busy, onClaim, error }: {
  cfg: LaunchpadChain; data: Loaded | null; holder: string; busy: string; onClaim: (row: EpochRow) => void; error: string;
}) {
  const nd = cfg.move!.nativeDecimals;
  if (!data) return error ? <p className="text-xs text-warn">{error}</p> : <p className="text-xs text-mut">Reading the rewards route…</p>;
  const r = data.route;
  const routeText = r.mode === ROUTE_COMMUNITY
    ? `The community: holders of snapshot epoch ${r.epoch}`
    : r.mode === ROUTE_RECEIVER ? `Reassigned by the platform to ${short(r.receiver)}` : `The creator (${short(r.receiver)})`;
  return (
    <div className="space-y-2 text-sm">
      <div className="flex justify-between gap-2"><span className="text-mut">Creator rewards go to</span><span className="text-right">{routeText}</span></div>
      {data.epochs.map((row) => (
        <div key={String(row.view.epoch)} className="rounded-lg border border-line/60 p-2 text-xs">
          <div className="flex justify-between"><span className="text-mut">Epoch {String(row.view.epoch)}{r.mode === ROUTE_COMMUNITY && r.epoch === row.view.epoch ? " (accruing)" : ""}</span>
            <span className="num">{formatAmount(row.view.accrued, nd, 6)} {cfg.nativeSymbol} accrued · {formatAmount(row.view.paid, nd, 6)} claimed</span></div>
          <div className="truncate text-mut" title={row.view.root}>root {short(row.view.root)} · {row.view.snapshotRef || "no reference"}</div>
          {holder && (row.entry
            ? <button className="btn-primary mt-1.5 w-full" disabled={!!busy || !row.claimable} onClick={() => onClaim(row)}>
                {busy === String(row.view.epoch) ? <Spinner /> : null}
                {row.claimable ? `Claim ${formatAmount(row.claimable, nd, 6)} ${cfg.nativeSymbol}` : "Nothing to claim now"}
              </button>
            : <p className="mt-1 text-mut">Your wallet is not in this snapshot.</p>)}
        </div>
      ))}
      <p className="text-[11px] text-mut">The platform can reassign this token&apos;s creator rewards (to an address, or to the token&apos;s holders by snapshot). It can never move the pool&apos;s liquidity or anyone&apos;s tokens.</p>
      {error && <p className="text-xs text-warn">{error}</p>}
    </div>
  );
}

export function SuiRewards({ cfg, lp, market, coinType }: { cfg: LaunchpadChain; lp: SuiLaunchpadConfig; market: string; coinType: string }) {
  const signer = useSuiSigner(lp);
  const toast = useToast();
  const holder = signer.account?.address ? moveAddr(signer.account.address) : "";
  const [ref, setRef] = useState<SharedRef | null>(null);
  const [data, setData] = useState<Loaded | null>(null);
  const [off, setOff] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);

  const load = useCallback(async () => {
    const r = ref ?? (await suiMarketRef(lp, market)).market;
    if (!ref) setRef(r);
    const route = await suiRewardsRoute(lp, r, coinType);
    if (!route) { setOff(true); return; }
    const epochs: EpochRow[] = [];
    for (let e = route.epoch; e >= 1n && epochs.length < 6; e--) {
      const view = await suiCommunityEpoch(lp, r, coinType, e);
      if (!view) continue;
      const entry = holder ? await proofFor(cfg.key, market, e, holder).catch(() => null) : null;
      const claimable = entry ? await suiCommunityClaimable(lp, r, coinType, e, holder, BigInt(entry.weight)) : null;
      epochs.push({ view, entry, claimable });
    }
    setData({ route, epochs });
    setError("");
  }, [lp, market, coinType, holder, cfg.key, ref]);

  useEffect(() => { load().catch((e) => setError(explainSuiError(e))); }, [load, tick]);

  async function claim(row: EpochRow) {
    if (!row.entry || !ref || busy) return;
    setBusy(String(row.view.epoch));
    try {
      const who = captureSigner(signer);
      const tx = suiClaimCommunityTx(lp, { coinType, market: ref, epoch: row.view.epoch, holder: who.account.address, weight: BigInt(row.entry.weight), proof: row.entry.proof, sender: who.account.address });
      const prepared = await prepareSuiTx(lp, tx, { sender: who.account.address, spend: 0n });
      await signAndExecute(lp, signer, who, prepared);
      toast({ kind: "ok", text: `Claimed ${formatSuiAmount(row.claimable ?? 0n, lp.nativeDecimals, 6)} SUI` });
    } catch (e) {
      toast({ kind: "err", text: explainSuiError(e) });
    } finally {
      setBusy("");
      setTick((t) => t + 1);
    }
  }

  if (off || !moveCommunityFeature(cfg.move)) return null;
  return (
    <div className="mt-3 border-t border-line/60 pt-3">
      <span className="label">Creator rewards</span>
      <RewardsBody cfg={cfg} data={data} holder={holder} busy={busy} onClaim={claim} error={error} />
    </div>
  );
}

export function AptosRewards({ cfg, lp, token }: { cfg: LaunchpadChain; lp: AptosLaunchpadConfig; token: string }) {
  const { account, connected, network, signAndSubmitTransaction } = useWallet();
  const toast = useToast();
  const holder = account?.address ? moveAddr(String(account.address)) : "";
  const [data, setData] = useState<Loaded | null>(null);
  const [off, setOff] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const load = useCallback(async () => {
    const route = await aptosRewardsRoute(lp, token);
    if (!route) { setOff(true); return; }
    const epochs: EpochRow[] = [];
    for (let e = route.epoch; e >= 1n && epochs.length < 6; e--) {
      const view = await aptosCommunityEpoch(lp, token, e);
      if (!view) continue;
      const entry = holder ? await proofFor(cfg.key, token, e, holder).catch(() => null) : null;
      const claimable = entry ? await aptosCommunityClaimable(lp, token, e, holder, BigInt(entry.weight)) : null;
      epochs.push({ view, entry, claimable });
    }
    setData({ route, epochs });
    setError("");
  }, [lp, token, holder, cfg.key]);

  useEffect(() => { load().catch((e) => setError(explainAptosAbort(e))); }, [load, tick]);

  async function claim(row: EpochRow) {
    if (!row.entry || busy || unconfirmed || !connected) return;
    if ((network?.name ?? "").toLowerCase() !== cfg.move!.network) { toast({ kind: "err", text: `Switch your wallet to Aptos ${cfg.move!.network} first.` }); return; }
    setBusy(String(row.view.epoch));
    try {
      const data = aptosCalls.claimCommunity(lp, token, row.view.epoch, holder, BigInt(row.entry.weight), row.entry.proof);
      const res = await signAndSubmitTransaction({ data });
      await confirmAptosTx(cfg.move!.rpcUrl, res.hash);
      toast({ kind: "ok", text: `Claimed ${formatAmount(row.claimable ?? 0n, lp.nativeDecimals, 6)} APT` });
    } catch (e) {
      if (e instanceof AptosUnconfirmedError) setUnconfirmed(e.hash);
      toast({ kind: "err", text: explainAptosAbort(e) });
    } finally {
      setBusy("");
      setTick((t) => t + 1);
    }
  }

  if (off || !moveCommunityFeature(cfg.move)) return null;
  return (
    <div className="mt-3 border-t border-line/60 pt-3">
      <span className="label">Creator rewards</span>
      {unconfirmed && <p className="text-xs text-warn">A claim was sent but not confirmed yet ({unconfirmed.slice(0, 10)}…). Check your wallet before claiming again.</p>}
      <RewardsBody cfg={cfg} data={data} holder={holder} busy={busy} onClaim={claim} error={error} />
    </div>
  );
}
