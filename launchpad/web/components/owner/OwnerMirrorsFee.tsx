"use client";
// Owner: the Uni stocks trading fee, on chain in both places a trade can go: MirrorDesk (quotes) and
// MirrorExpress (on-chain price, once deployed). Each setter rewrites its whole config, so the current
// quote signer / operator / fee wallet / limits are read from the chain and sent back unchanged.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { encodeFunctionData, getAddress, parseAbi, type Address, type PublicClient } from "viem";
import { getPublicClient, switchChain } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { errText, isRejection, sendWalletCalls, type WalletCall } from "@/lib/client/walletBatch";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";

type Engine = typeof import("@/lib/mirrorsDeploy");
const MAX_BPS = 100; // MirrorDesk.MAX_FEE_BPS and MirrorExpress.MAX_FEE_BPS
const deskAbi = parseAbi([
  "function feeBps() view returns (uint16)", "function quoteSigner() view returns (address)", "function feeRecipient() view returns (address)",
  "function setConfig(address quoteSigner_, address feeRecipient_, uint16 feeBps_)",
]);
const hubAbi = parseAbi(["function fastFeeBps() view returns (uint16)", "function fastFeeTo() view returns (address)", "function setFastFee(uint16 bps, address to)"]);
const exAbi = parseAbi([
  "function feeBps() view returns (uint16)", "function operator() view returns (address)", "function homeDest() view returns (address)",
  "function feeRecipient() view returns (address)", "function timeout() view returns (uint32)", "function maxOrderUsdc() view returns (uint128)",
  "function setConfig(address operator_, address homeDest_, address feeRecipient_, uint16 feeBps_, uint32 timeout_, uint128 maxOrderUsdc_)",
]);

export function OwnerMirrorsFee() {
  const { cfg } = useChain();
  const { address } = useAccount();
  const toast = useToast();
  const show = cfg.chainId === 5042;
  const [eng, setEng] = useState<Engine | null>(null);
  const [cur, setCur] = useState<{ desk: number | null; express: number | null; fast: number | null } | null>(null);
  const [bps, setBps] = useState("40");
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (show) void import("@/lib/mirrorsDeploy").then(setEng); }, [show]);
  const plan = useMemo(() => eng?.mirrorsPlan() ?? null, [eng]);
  const c = useCallback(() => getPublicClient(wagmiConfig, { chainId: 5042 }) as unknown as PublicClient, []);

  const load = useCallback(async () => {
    if (!plan) return;
    const code = await c().getCode({ address: plan.express.address }).catch(() => null);
    const hubCode = await c().getCode({ address: plan.hub.robinhood.address }).catch(() => null);
    const [d, x, f] = await Promise.all([
      c().readContract({ address: plan.desk.address, abi: deskAbi, functionName: "feeBps" }).then(Number).catch(() => null),
      code && code !== "0x" ? c().readContract({ address: plan.express.address, abi: exAbi, functionName: "feeBps" }).then(Number).catch(() => null) : Promise.resolve(null),
      hubCode && hubCode !== "0x" ? c().readContract({ address: plan.hub.robinhood.address, abi: hubAbi, functionName: "fastFeeBps" }).then(Number).catch(() => null) : Promise.resolve(null),
    ]);
    setCur({ desk: d, express: x, fast: f });
  }, [plan, c]);
  useEffect(() => { void load(); }, [load]);

  if (!show || !plan || !eng) return null;
  const isOwner = !!address && getAddress(address) === eng.OWNER;
  const want = Number(bps);
  const valid = Number.isInteger(want) && want >= 0 && want <= MAX_BPS;

  async function apply() {
    if (!plan || !valid) return;
    setBusy(true);
    try {
      await switchChain(wagmiConfig, { chainId: 5042 });
      const r = <T,>(address: Address, abi: typeof deskAbi | typeof exAbi, functionName: string) => c().readContract({ address, abi, functionName } as never) as Promise<T>;
      const calls: WalletCall[] = [];
      if (cur?.desk !== want) {
        const [signer, rec] = await Promise.all([r<Address>(plan.desk.address, deskAbi, "quoteSigner"), r<Address>(plan.desk.address, deskAbi, "feeRecipient")]);
        calls.push({ to: plan.desk.address, data: encodeFunctionData({ abi: deskAbi, functionName: "setConfig", args: [signer, rec, want] }) });
      }
      if (cur?.express !== null && cur?.express !== undefined && cur.express !== want) {
        const e = plan.express.address;
        const [op, home, rec, to, max] = await Promise.all([r<Address>(e, exAbi, "operator"), r<Address>(e, exAbi, "homeDest"), r<Address>(e, exAbi, "feeRecipient"), r<number>(e, exAbi, "timeout"), r<bigint>(e, exAbi, "maxOrderUsdc")]);
        calls.push({ to: e, data: encodeFunctionData({ abi: exAbi, functionName: "setConfig", args: [op, home, rec, want, to, max] }) });
      }
      if (cur?.fast !== null && cur?.fast !== undefined && cur.fast !== want) {
        calls.push({ to: plan.hub.robinhood.address, data: encodeFunctionData({ abi: hubAbi, functionName: "setFastFee", args: [want, eng!.OWNER] }) });
      }
      if (calls.length) await sendWalletCalls({ chainId: 5042, calls });
      toast({ kind: "ok", text: `Uni stocks fee set to ${(want / 100).toFixed(2)}%.` });
    } catch (e) {
      if (!isRejection(e)) toast({ kind: "err", text: `Set fee: ${errText(e)}` });
    } finally {
      setBusy(false);
      void load();
    }
  }

  const pct = (v: number | null | undefined) => (v === null || v === undefined ? "-" : `${(v / 100).toFixed(2)}%`);
  const same = cur?.desk === want && (cur?.express === null || cur?.express === want) && (cur?.fast === null || cur?.fast === want);
  return (
    <div className="glass mb-4 space-y-2 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">Uni stocks fee</h2>
        <span className="text-[12px] text-mut">desk {pct(cur?.desk)} · Express {cur?.express === null ? "not deployed" : pct(cur?.express)} · instant {cur?.fast === null ? "not deployed" : pct(cur?.fast)}</span>
      </div>
      <p className="hint">Charged on every Uni stock trade on the Express and on every instant (fast-mint) delivery, to the fee wallet. On chain, at most {MAX_BPS / 100}%; quotes and the trade card read it live.</p>
      <div className="flex flex-wrap items-end gap-2 text-[12px]">
        <label className="flex flex-col gap-1">
          <span className="text-mut">Fee (bps)</span>
          <input value={bps} onChange={(e) => setBps(e.target.value.replace(/[^0-9]/g, ""))} className="input w-24 text-sm font-mono" inputMode="numeric" />
        </label>
        <button type="button" disabled={!isOwner || busy || !valid || same || !cur} onClick={() => void apply()} className="btn-primary btn-sm disabled:opacity-40">
          {busy ? "Setting…" : same ? `Set to ${pct(want)} ✓` : `Set ${pct(want)}`}
        </button>
      </div>
      {!valid && <p className="text-[12px] text-warn">0 to {MAX_BPS} bps.</p>}
    </div>
  );
}
