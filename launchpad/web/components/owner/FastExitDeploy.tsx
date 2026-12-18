"use client";
// Owner card: deploy UniPad's zero-fee Elysium fast exit (lib/bridge/fastExit.ts) from the connected wallet, and see
// where its reserve stands. Six ordinary transactions, three per chain, each read back from the chain so the card
// resumes where the chains are:
//   1. the deployer (through the standard CREATE2 deployer, so it has one address on HyperEVM and Elysium)
//   2. deployNext: the HYPE half      3. deployNext: the USDC half
// The deployer accepts only the exact compiled contracts (contracts/elysium-fastexit, UniFastExitDeployer.sol) and
// builds their settings itself, so the wallet that pays the gas chooses nothing and holds no rights afterwards: the
// contracts have no owner. Nothing here handles a key. The reserve's key is a server secret the owner sets
// (FASTEXIT_FILLER_KEY); this card only shows its address and limits.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { encodeFunctionData, formatEther, formatUnits, parseAbi, type Address, type Hex } from "viem";
import { getPublicClient, sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { ensureChain } from "@/lib/client/exec";
import { withBase } from "@/lib/basePath";
import { FAST_EXIT_DEPLOYER, FAST_EXIT_PAIRS, type FastAsset } from "@/lib/bridge/fastExit";
import { ELYSIUM_ID, HYPEREVM_ID } from "@/lib/bridge/elysium";

const DEPLOYER_ABI = parseAbi(["function deployed() view returns (uint256)", "function deployNext(bytes creationCode) returns (address)"]);
const CHAINS = [{ id: HYPEREVM_ID, name: "HyperEVM" }, { id: ELYSIUM_ID, name: "Elysium" }] as const;
const SMALL_BLOCK_GAS = 2_000_000n;
const pub = (chainId: number) => getPublicClient(wagmiConfig, { chainId: chainId as never })!;
const hasCode = async (chainId: number, address: Address) => ((await pub(chainId).getCode({ address })) ?? "0x").length > 2;

/** How many of a chain's three steps are done: 0 nothing, 1 the deployer, 2 + the HYPE half, 3 + the USDC half. */
async function stepsDone(chainId: number): Promise<number> {
  if (!(await hasCode(chainId, FAST_EXIT_DEPLOYER))) return 0;
  const n = Number(await pub(chainId).readContract({ address: FAST_EXIT_DEPLOYER, abi: DEPLOYER_ABI, functionName: "deployed" }));
  return 1 + Math.min(2, n);
}

interface Reserve { address: string | null; key?: "none" | "invalid" | "ok"; mode: string; lastTickAt: number; lastError: string | null; owner?: string; cycleS?: number | null; assets: Partial<Record<FastAsset, { code?: string; caps: { perOrder: string; daily: string; maxAway: string; perRecipient: string }; away: string; paid24h: string; pendingExits: number }>> }
const STEP_NAMES = ["the deployer", "the HYPE contract", "the USDC contract"];

export function FastExitDeploy() {
  const { address } = useAccount();
  const [done, setDone] = useState<Record<number, number> | null>(null);
  const [reserve, setReserve] = useState<Reserve | null>(null);
  const [bal, setBal] = useState<{ hype: bigint; usdc: bigint } | null>(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [last, setLast] = useState("");

  const refresh = useCallback(async () => {
    try { setDone(Object.fromEntries(await Promise.all(CHAINS.map(async (c) => [c.id, await stepsDone(c.id)] as const)))); } catch { /* keep the last read */ }
    const r = (await fetch(withBase("/api/elysium/fastexit/reserve"), { cache: "no-store" }).then((x) => (x.ok ? x.json() : null)).catch(() => null)) as Reserve | null;
    setReserve(r);
    if (r?.address) {
      const a = r.address as Address, usdc = FAST_EXIT_PAIRS.USDC.l1Token!;
      const [hype, u] = await Promise.all([
        pub(HYPEREVM_ID).getBalance({ address: a }).catch(() => 0n),
        pub(HYPEREVM_ID).readContract({ address: usdc, abi: parseAbi(["function balanceOf(address) view returns (uint256)"]), functionName: "balanceOf", args: [a] }).catch(() => 0n),
      ]);
      setBal({ hype, usdc: u as bigint });
    }
  }, []);
  useEffect(() => { void refresh(); const id = setInterval(() => void refresh(), 15_000); return () => clearInterval(id); }, [refresh]);

  async function next(chainId: number, name: string) {
    if (!address || !done) return;
    const step = done[chainId];
    setErr(""); setBusy(`${name}: deploying ${STEP_NAMES[step]}…`);
    try {
      // the bytecode is ~47 KB: loaded only when the owner actually deploys
      const G = await import("@/lib/generated/fastExitDeploy");
      if (G.FAST_EXIT_DEPLOYER.toLowerCase() !== FAST_EXIT_DEPLOYER.toLowerCase()) throw new Error("The generated deploy data doesn't match the addresses the site uses. Nothing sent.");
      await ensureChain(chainId);
      if (!(await hasCode(chainId, G.FAST_EXIT_CREATE2_DEPLOYER as Address))) throw new Error(`The standard CREATE2 deployer isn't on ${name}. Nothing sent.`);
      const req: { to: Address; data: Hex } = step === 0
        ? { to: G.FAST_EXIT_CREATE2_DEPLOYER as Address, data: G.FAST_EXIT_DEPLOYER_DATA as Hex }
        : { to: FAST_EXIT_DEPLOYER, data: encodeFunctionData({ abi: DEPLOYER_ABI, functionName: "deployNext", args: [G.FAST_EXIT_CREATION_CODE[chainId][step - 1]] }) };
      const gas = await pub(chainId).estimateGas({ account: address, ...req });
      if (chainId === HYPEREVM_ID && (gas * 12n) / 10n > SMALL_BLOCK_GAS) throw new Error(`This step estimates ${(Number(gas) / 1e6).toFixed(2)}M gas, above HyperEVM's 2M small block. Nothing sent.`);
      const price = await pub(chainId).getGasPrice();
      const h = await sendTransaction(wagmiConfig, { chainId, account: address, ...req, gas: (gas * 12n) / 10n } as never);
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: chainId as never, hash: h, timeout: 300_000 });
      if (rc.status !== "success") throw new Error(`Reverted: ${h}`);
      setLast(`${name}: ${STEP_NAMES[step]} deployed, ${(Number(rc.gasUsed) / 1e6).toFixed(2)}M gas ≈ ${Number(formatEther(rc.gasUsed * price)).toFixed(5)} HYPE (${h.slice(0, 10)}…)`);
    } catch (e) { setErr(String((e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message ?? e).slice(0, 300)); } finally { setBusy(""); void refresh(); }
  }

  const allDone = !!done && CHAINS.every((c) => done[c.id] === 3);
  const amt = (a: FastAsset, v: string) => `${Number(formatUnits(BigInt(v), FAST_EXIT_PAIRS[a].decimals)).toLocaleString(undefined, { maximumFractionDigits: 4 })} ${a}`;
  return (
    <section className="card space-y-2.5 p-4">
      <h2 className="font-display text-base font-bold">Zero-fee exit from Elysium (fast exit)</h2>
      <p className="text-sm text-mut">
        People leaving Elysium lock HYPE or USDC in a contract there; UniPad&apos;s reserve pays them the same amount on HyperEVM within seconds and
        gets the locked amount back through Elysium&apos;s own exit. No fee is taken anywhere. The contracts have no owner: this wallet only pays
        the deploy gas (about 0.0003 HYPE on HyperEVM, about 0.003 HYPE on Elysium).
      </p>
      {!address ? <ConnectWallet /> : !done ? <p className="hint">Reading both chains…</p> : (
        <div className="space-y-1.5">
          {CHAINS.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="w-24 font-semibold">{c.name}</span>
              <span className="text-mut">{done[c.id]} of 3 deployed</span>
              {done[c.id] < 3 && (
                <button type="button" className="btn-primary btn-sm disabled:opacity-40" disabled={!!busy} onClick={() => void next(c.id, c.name)}>
                  Deploy {STEP_NAMES[done[c.id]]}
                </button>
              )}
            </div>
          ))}
          <p className="hint break-all">
            HYPE contract (both chains): {FAST_EXIT_PAIRS.HYPE.address}<br />USDC contract (both chains): {FAST_EXIT_PAIRS.USDC.address}
          </p>
          {allDone && <p className="text-sm text-acc">Both chains are deployed. The bridge page offers the free fast exit by itself once a reserve is running.</p>}
          {(["HYPE", "USDC"] as FastAsset[]).map((a) => reserve?.assets[a]?.code === "mismatch"
            ? <p key={a} role="alert" className="text-sm text-warn">The code at the {a} address is NOT the reviewed contract on at least one chain. It is not used: nothing is paid and the page doesn&apos;t offer it.</p>
            : reserve?.assets[a]?.code === "ok" ? <p key={a} className="hint">{a}: the code on both chains matches the reviewed contracts.</p> : null)}
        </div>
      )}
      {busy && <p className="hint" role="status">{busy}</p>}
      {last && <p className="hint">{last}</p>}
      {err && <p role="alert" className="text-sm text-warn">{err}</p>}

      <div className="space-y-1 border-t border-white/10 pt-2.5 text-sm">
        <div className="font-semibold">The reserve</div>
        {reserve?.key === "invalid" ? (
          <p role="alert" className="text-warn">
            Filler key set but invalid: the server secret FASTEXIT_FILLER_KEY is there, but it isn&apos;t a private key (64 hex characters, with or
            without 0x), so the reserve is off and the bridge page doesn&apos;t offer the fast exit. Set it again to a fresh wallet&apos;s key.
            Nothing was sent anywhere, and no funds are at risk.
          </p>
        ) : !reserve?.address ? (
          <p className="text-mut">
            No reserve is running. Set the server secret FASTEXIT_FILLER_KEY to a fresh wallet&apos;s key (a wallet used for nothing else), then send
            that wallet HYPE (and USDC, to pay USDC exits) on HyperEVM. Until then exits still work, but only when someone depositing into Elysium
            happens to pay them.
          </p>
        ) : (
          <>
            <p className="break-all text-mut">Wallet {reserve.address} · {reserve.mode === "run" ? "paying" : reserve.mode === "pause" ? "paused (no new payouts)" : reserve.mode === "sweep" ? "sweeping to the owner wallet" : "off"}{reserve.lastTickAt ? ` · last pass ${Math.max(0, Math.round((Date.now() - reserve.lastTickAt) / 1000))} s ago` : " · no pass yet"}</p>
            {bal && <p className="text-mut">On HyperEVM now: {Number(formatEther(bal.hype)).toFixed(4)} HYPE · {Number(formatUnits(bal.usdc, 6)).toFixed(2)} USDC. Send inventory to this wallet on HyperEVM (chain 999).</p>}
            {(["HYPE", "USDC"] as FastAsset[]).map((a) => {
              const x = reserve.assets[a];
              return x ? <p key={a} className="text-mut">{a}: pays orders up to {amt(a, x.caps.perOrder)}, at most {amt(a, x.caps.daily)} per 24 h and {amt(a, x.caps.maxAway)} away at once. Paid in the last 24 h: {amt(a, x.paid24h)}. Away now: {amt(a, x.away)} ({x.pendingExits} withdrawal{x.pendingExits === 1 ? "" : "s"} waiting to be claimed).</p> : null;
            })}
            <p className="text-mut">The way home takes {reserve.cycleS ? `about ${(reserve.cycleS / 3600).toFixed(0)} hours right now (Elysium's challenge period, read from the rollup every hour)` : "an unread time (assumed a week until it is read)"}; the 24 h limit above already allows for it.</p>
            {reserve.lastError && <p className="text-warn">Last problem: {reserve.lastError}</p>}
            <p className="hint">Limits are server secrets (FASTEXIT_HYPE_PER_ORDER, _DAILY, _MAX_AWAY, _PER_RECIPIENT, and the same for USDC). FASTEXIT_FILLER=pause stops new payouts at once; money already on its way home keeps coming. FASTEXIT_FILLER=sweep also sends everything the wallet holds on HyperEVM to the owner wallet {reserve.owner ?? ""}, and nowhere else.</p>
          </>
        )}
      </div>
    </section>
  );
}
