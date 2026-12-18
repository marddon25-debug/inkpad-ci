"use client";
// /dev/owner "Launch supply share": the share of every new Arc launch's supply minted to the platform in
// the launch transaction, read live from each Arc launcher (Dyn, ASX, AS). One button sets it to the
// owner's rule (0.5% = 50 bps) on every launcher that is not there yet, batched through
// lib/client/walletBatch (one prompt where the wallet batches). Only each launcher's owner() can set
// it; the page checks that before offering the button. Existing tokens keep the share they launched with.
import { useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { getAccount, readContract, switchChain } from "wagmi/actions";
import { encodeFunctionData, getAddress, parseAbi, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { requireChain, arcLaunchersFor, ARC_MAINNET_CHAIN_ID, ARC_AS_LAUNCHER_MAINNET_DEFAULT, ARC_ASX_LAUNCHER_MAINNET_DEFAULT } from "@/lib/chains";
import { errText, isRejection, sendWalletCalls } from "@/lib/client/walletBatch";
import { fmtBps, shortAddr } from "@/lib/format";

const ABI = parseAbi([
  "function platformSupplyBps() view returns (uint16)",
  "function owner() view returns (address)",
  "function setPlatformSupplyBps(uint16 bps)",
]);
const TARGET_BPS = 50;

interface Row { address: Address; name: string; bps: number | null; owner: Address | null }

const nameOf = (a: string) =>
  a.toLowerCase() === ARC_ASX_LAUNCHER_MAINNET_DEFAULT.toLowerCase() ? "ASX (90-day claims)"
    : a.toLowerCase() === ARC_AS_LAUNCHER_MAINNET_DEFAULT.toLowerCase() ? "AS (anti-snipe)" : "Dyn";

export function ArcSupplyShare() {
  const { address } = useAccount();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    const cfg = requireChain("arc-mainnet");
    const launchers = arcLaunchersFor(cfg).map((a) => getAddress(a) as Address);
    setRows(await Promise.all(launchers.map(async (a) => {
      const [bps, owner] = await Promise.all([
        readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: a, abi: ABI, functionName: "platformSupplyBps" }).then(Number).catch(() => null),
        readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: a, abi: ABI, functionName: "owner" }).catch(() => null),
      ]);
      return { address: a, name: nameOf(a), bps, owner: owner as Address | null };
    })));
  }
  useEffect(() => { void load(); }, []);

  if (!rows) return <section className="glass p-4 text-sm text-mut">Reading the Arc launchers…</section>;
  const mine = (r: Row) => !!address && !!r.owner && r.owner.toLowerCase() === address.toLowerCase();
  const todo = rows.filter((r) => r.bps !== TARGET_BPS && mine(r));

  async function apply() {
    setMsg(""); setBusy(true);
    try {
      if (getAccount(wagmiConfig).chainId !== ARC_MAINNET_CHAIN_ID) await switchChain(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID });
      await sendWalletCalls({
        chainId: ARC_MAINNET_CHAIN_ID,
        calls: todo.map((r) => ({ to: r.address, data: encodeFunctionData({ abi: ABI, functionName: "setPlatformSupplyBps", args: [TARGET_BPS] }) })),
        onProgress: (d, t) => setMsg(`${d} of ${t} launchers updated`),
      });
      setMsg("Done: new Arc launches mint 0.5% of supply to the platform.");
    } catch (e) {
      setMsg(isRejection(e) ? "Cancelled in the wallet." : errText(e));
    } finally {
      setBusy(false);
      void load();
    }
  }

  return (
    <section className="glass space-y-2 p-4 text-sm">
      <h2 className="font-semibold">Launch supply share (Arc)</h2>
      <p className="text-xs text-mut">Minted to the platform in each launch transaction. Changes apply to new launches only; the contract caps it at 1%.</p>
      <table className="w-full text-xs">
        <tbody>
          {rows.map((r) => (
            <tr key={r.address} className="border-t border-line">
              <td className="py-1">{r.name} <span className="text-mut">{shortAddr(r.address)}</span></td>
              <td>{r.bps === null ? "-" : fmtBps(r.bps)}</td>
              <td className="text-mut">owner {r.owner ? shortAddr(r.owner) : "-"}{mine(r) ? " (you)" : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.every((r) => r.bps === TARGET_BPS) ? (
        <p className="text-xs text-up">All Arc launchers mint 0.5% at launch.</p>
      ) : todo.length === 0 ? (
        <p className="text-xs text-mut">Connect the launchers&apos; owner wallet to change this.</p>
      ) : (
        <button type="button" className="btn-primary btn-sm" disabled={busy} onClick={() => void apply()}>
          {busy ? "Confirm in your wallet…" : `Set 0.5% on ${todo.length} launcher${todo.length === 1 ? "" : "s"}`}
        </button>
      )}
      {msg && <p className="text-xs">{msg}</p>}
    </section>
  );
}
