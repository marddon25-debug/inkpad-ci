"use client";
// "1% of the supply to the platform" on the token page (owner decision 2026-10-17), read from the chain:
//   - pad v3.2: the pad's PlatformSupply stamp (`platformSupplyOf`), and for a curve launch whether the
//     cut is still HELD (until graduation) or was released; after graduation anyone can release it
//     (`release(token)`, permissionless, pays only the platform's supply recipient);
//   - a direct V2Launcher / ArcV4Launcher launch: the launcher's own stamp, paid at launch.
// Pads without it (live v3 / v3.1) render nothing. Nothing is sent automatically: the release is a
// separate transaction anyone may choose to pay for.
import { useCallback, useEffect, useState } from "react";
import { formatUnits, getAddress, type Address } from "viem";
import { useAccount } from "wagmi";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain, v2LauncherFor } from "@/lib/chains";
import { arcTokenLauncher } from "@/lib/client/arcTokenLauncher";
import { v2LauncherAbi } from "@/lib/generated/v2Launcher.abi";
import { tokenPad } from "@/lib/client/tokenPad";
import {
  launcherTokenPlatformSupply, padPlatformSupply, releasePlatformSupply, tokenPlatformSupply,
} from "@/lib/client/feeRouter";
import {
  canReleasePlatformSupply, platformSupplyAmount, platformSupplyState, platformSupplyStatusLine, type PlatformSupplyState,
} from "@/lib/feeRouter";
import { useToast } from "@/components/Toast";
import { fmtAllocPct } from "@/lib/arcAllocations";

export type PlatformSupplyRead = { state: PlatformSupplyState; bps: number; held: bigint; ps: Address | null };

/** The platform's share of the supply, read from the chain (null = none / not read). */
export function usePlatformSupply(chainKey: string, token: string, arcLaunched?: boolean, enabled = true) {
  const [r, setR] = useState<PlatformSupplyRead | null>(null);
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    let live = true;
    const cfg = getChain(chainKey);
    if (!enabled || cfg.kind === "move") { setR(null); return; }
    (async (): Promise<PlatformSupplyRead | null> => {
      const t = getAddress(token) as Address;
      if (arcLaunched) {
        // The token's OWN launcher (AS or Dyn), by getLaunch(token).
        const launcher = (await arcTokenLauncher(t, cfg))?.launcher ?? null;
        const bps = launcher ? await launcherTokenPlatformSupply(cfg.chainId, launcher, t) : null;
        return bps ? { state: "paid", bps, held: 0n, ps: null } : null;
      }
      const v2 = v2LauncherFor(cfg);
      if (v2) {
        const pair = await readContract(wagmiConfig, { chainId: cfg.chainId, address: v2 as Address, abi: v2LauncherAbi, functionName: "pairOf", args: [t] }).catch(() => null);
        if (pair && !/^0x0{40}$/i.test(pair as string)) {
          const bps = await launcherTokenPlatformSupply(cfg.chainId, v2, t);
          return bps ? { state: "paid", bps, held: 0n, ps: null } : null;
        }
      }
      const found = await tokenPad(cfg, t);
      if (!found) return null;
      const ps = await padPlatformSupply(cfg.chainId, found.wiring.pad);
      if (!ps) return null; // live v3 / v3.1 pad: nothing new to show
      const s = await tokenPlatformSupply(cfg.chainId, ps, t);
      if (!s) return null;
      const graduated = Boolean(found.launch.graduated);
      return { state: platformSupplyState({ ...s, graduated }), bps: s.bps, held: s.held, ps };
    })()
      .then((v) => { if (live) setR(v); })
      .catch(() => { if (live) setR(null); });
    return () => { live = false; };
  }, [chainKey, token, arcLaunched, enabled, nonce]);

  return { r, refresh };
}

export function PlatformSupplyCard({ chainKey, token, symbol, arcLaunched }: { chainKey: string; token: string; symbol: string; arcLaunched?: boolean }) {
  const { isConnected } = useAccount();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const { r, refresh } = usePlatformSupply(chainKey, token, arcLaunched);

  const line = r ? platformSupplyStatusLine(r.state, r.bps) : null;
  if (!r || !line) return null;
  const amount = r.held > 0n ? r.held : platformSupplyAmount(r.bps);
  const tokens = Number(formatUnits(amount, 18)).toLocaleString("en-US", { maximumFractionDigits: 0 });
  const releasable = canReleasePlatformSupply({ stamped: true, bps: r.bps, held: r.held, graduated: r.state === "releasable" });

  async function release() {
    if (!r?.ps) return;
    setBusy(true);
    try {
      const cfg = getChain(chainKey);
      await releasePlatformSupply(cfg.chainId, r.ps, getAddress(token) as Address);
      toast({ kind: "ok", text: `Released ${tokens} $${symbol} to the platform.` });
      refresh();
    } catch (e) {
      const m = e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message : String(e);
      toast({ kind: "err", text: m.slice(0, 200) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="glass p-4 text-sm" aria-label="Platform allocation" title={line}>
      <div className="flex items-center justify-between">
        <span className="label">Platform</span>
        <span className="num font-bold">{r.state === "zero" ? "0%" : fmtAllocPct(r.bps)}</span>
      </div>
      {r.state !== "zero" && (
        <p className="mt-1 text-[11px] text-mut">
          {tokens} ${symbol} · {r.state === "held" ? "locked until graduation" : r.state === "releasable" ? "ready to release" : "paid at launch"}
        </p>
      )}
      {releasable && (
        <button type="button" className="btn-ghost btn-sm mt-3 w-full" disabled={!isConnected || busy} onClick={release}>
          {busy ? "Releasing…" : isConnected ? "Release platform allocation" : "Connect a wallet to release"}
        </button>
      )}
    </div>
  );
}
