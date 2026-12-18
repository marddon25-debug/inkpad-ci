"use client";
import { useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { withBase } from "@/lib/basePath";
import { useWallets } from "@/lib/client/wallets/useWallets";

// Who the connected viewer is, for SHOWING owner / deployer / KOL surfaces (/api/viewer-role).
// It grants nothing: every action behind those surfaces checks its own signature server-side.

export interface ViewerRole {
  owner: boolean;
  /** Launched a token (EVM chains, or STARKPad / UniPad Solana with those connected wallets). */
  creator: boolean;
  /** Approved on the KOL desk. */
  kol: boolean;
  /** False until the answer for the current wallets is in. */
  loaded: boolean;
}

const NONE: ViewerRole = { owner: false, creator: false, kol: false, loaded: true };
// One request per wallet pair per page view, shared by every component that asks.
const inflight = new Map<string, Promise<ViewerRole>>();

function fetchRole(evm: string, starknet: string, solana: string): Promise<ViewerRole> {
  const key = `${evm.toLowerCase()}|${starknet.toLowerCase()}|${solana}`;
  let p = inflight.get(key);
  if (!p) {
    const q = new URLSearchParams();
    if (evm) q.set("address", evm);
    if (starknet) q.set("starknet", starknet);
    if (solana) q.set("solana", solana);
    p = fetch(withBase(`/api/viewer-role?${q}`))
      .then((r) => (r.ok ? r.json() : {}))
      .then((d: Partial<ViewerRole>) => ({ owner: d.owner === true, creator: d.creator === true, kol: d.kol === true, loaded: true }))
      .catch(() => {
        inflight.delete(key); // a failed look is retried on the next mount
        return NONE;
      });
    inflight.set(key, p);
  }
  return p;
}

export function useViewerRole(): ViewerRole {
  const { address } = useAccount();
  const w = useWallets();
  const evm = address ?? "";
  const starknet = w.starknet ?? "";
  const solana = w.solana ?? "";
  const [role, setRole] = useState<ViewerRole>({ ...NONE, loaded: false });
  useEffect(() => {
    if (!evm && !starknet && !solana) return setRole(NONE);
    let live = true;
    setRole({ ...NONE, loaded: false });
    fetchRole(evm, starknet, solana).then((r) => { if (live) setRole(r); });
    return () => { live = false; };
  }, [evm, starknet, solana]);
  return role;
}

/** The KOL desk and deployer tools are for token creators, approved KOLs and the owner. */
export const seesDeployerTools = (r: ViewerRole) => r.owner || r.creator || r.kol;
