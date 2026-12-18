"use client";
// Send the Starknet claim actions as ONE multicall from the connected wallet (every STARKPad
// collect / collect_lp_fees call in a single transaction), then wait for it.
import { executeStarknet } from "@/lib/client/communityWallets";
import { waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import type { useStarknetWallet } from "@/lib/client/starknetWallet";
import type { ClaimAction, ClaimResult } from "./types";

type Conn = NonNullable<ReturnType<typeof useStarknetWallet>["conn"]>;
type SnAction = Extract<ClaimAction, { kind: "starknet" }>;

export async function runStarknetClaims(conn: Conn, actions: ClaimAction[]): Promise<ClaimResult[]> {
  const sn = actions.filter((a): a is SnAction => a.kind === "starknet");
  if (!sn.length) return [];
  const all = (ok: boolean, hash: string, error?: string): ClaimResult[] => sn.map((a) => ({ id: a.id, label: a.label, ok, hash, ...(error ? { error } : {}) }));
  let hash = "";
  try {
    hash = await executeStarknet(conn, sn.flatMap((a) => a.calls));
    const r = await waitStarknetTx(hash);
    if (r.state === "succeeded") return all(true, hash);
    if (r.state === "reverted") return all(false, hash, `Reverted${r.reason ? `: ${r.reason}` : ""}`);
    return all(false, hash, "Still pending. Check the transaction link.");
  } catch (e) {
    const m = walletError(e);
    return all(false, hash, /reject|denied|cancel|abort/i.test(m) ? "Cancelled in the wallet." : m);
  }
}
