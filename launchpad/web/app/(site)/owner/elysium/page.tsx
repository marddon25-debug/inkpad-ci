"use client";
// Mirror an Arc token to Elysium (the live chain 99901) from your own wallets: Arc -> HyperEVM over Hyperlane (the
// token's UniWarpHub route with HyperEVM as a UniWarpMember member), then HyperEVM -> Elysium over Elysium's canonical
// bridge (lib/multichain/elysium.ts). Every step is signed here by the connected wallet; its result is read back on
// chain, so the page resumes where the chains are. No keys are held anywhere.
//   1. HyperEVM: big blocks (deploys above the 2M small-block cap), the hub, UniWarpMember, the token's member;
//   2. Arc: the token's route (the home router locks on Arc);
//   3. a dust move: Arc -> HyperEVM (Hyperlane, minutes), HyperEVM -> Elysium (canonical deposit, minutes);
//   4. the check: locked on Arc = supply on HyperEVM; held by the HyperEVM gateway = supply on Elysium.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { encodeAbiParameters, erc20Abi, formatEther, formatUnits, getAddress, isAddress, maxUint256, parseAbi, parseUnits, type Address, type Hex } from "viem";
import { getPublicClient, readContract, sendTransaction, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { ensureChain } from "@/lib/client/exec";
import { setBigBlocks } from "@/lib/client/hyperBigBlocks";
import { buildSpec, hubRouterAddress, memberRouterAddress, toBytes32, HYPEREVM_DOMAIN, type RouteSpec } from "@/lib/multichain/core";
import { ELYSIUM } from "@/lib/multichain/elysium";
import { mirrorDeploymentFor } from "@/lib/mirrors";
import { ElysiumStocksBulk } from "@/components/owner/ElysiumStocksBulk";
import { FastExitDeploy } from "@/components/owner/FastExitDeploy";
import { ElysiumExitWait } from "@/components/bridge/ElysiumExitWait";
import { HUB_DEPLOYER, HUB_MAINNET, HUB_MAINNET_CHAINS, HUB_MAINNET_DEPLOY_DATA } from "@/lib/generated/uniWarpHub";
import { MEMBER_CHAINS, MEMBER_DEPLOY_DATA } from "@/lib/generated/uniWarpMember";
import { HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE } from "@/lib/generated/hyperlaneCode";

const ARC = 5042;
const HY = HYPEREVM_DOMAIN;
const E = ELYSIUM.mainnet;
const ELY = E.chainId!;
const ARC_MAILBOX = HUB_MAINNET_CHAINS.find((c) => c.domain === ARC)!.mailbox;
const MEMBER = MEMBER_CHAINS.find((c) => c.domain === HY)!;
const SMALL_BLOCK_GAS = 2_000_000n;
const KEY = "unipad:elysium:mirror:v1";

const SPEC_T = "(uint32 home, bytes32 homeToken, address deployer, string name, string symbol, uint8 decimals, uint32[] evm, (uint32 domain, bytes32 router, uint256 gas)[] ext)";
const HUB = parseAbi([`function deployRoute(bytes collateralCode, bytes syntheticCode, ${SPEC_T} spec) returns (address)`]);
const MEM = parseAbi([`function deployMember(bytes collateralCode, bytes syntheticCode, ${SPEC_T} spec) returns (address)`]);
const WARP = parseAbi(["function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)", "function quoteGasPayment(uint32 destination) view returns (uint256)"]);
const L1R = parseAbi(["function getGateway(address) view returns (address)", "function calculateL2TokenAddress(address) view returns (address)", "function outboundTransferCustomRefund(address token, address refundTo, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes data) payable returns (bytes)"]);
const L1G = parseAbi(["function getOutboundCalldata(address token, address from, address to, uint256 amount, bytes data) view returns (bytes)"]);
const INBOX = parseAbi(["function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)"]);

// big blocks are the wallet's (once); the transfer + deposit hashes are each token's own (switching tokens must not
// show another token's steps as done)
interface TokenProgress { outTx?: string; depositTx?: string }
interface Progress { token?: string; bigBlocks?: number; byToken?: Record<string, TokenProgress>; outTx?: string; depositTx?: string }
const load = (): Progress => {
  try {
    const x: Progress = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    // (a save from before byToken: its hashes were the saved token's)
    if ((x.outTx || x.depositTx) && x.token && isAddress(x.token)) {
      x.byToken = { ...x.byToken, [x.token.toLowerCase()]: { outTx: x.outTx, depositTx: x.depositTx } };
      delete x.outTx; delete x.depositTx;
    }
    return x;
  } catch { return {}; }
};
// (wagmi types writes per configured chain; these chain ids come from config, so one cast here)
const write = (a: Record<string, unknown>) => writeContract(wagmiConfig, a as never) as Promise<Hex>;
const pub = (chainId: number) => getPublicClient(wagmiConfig, { chainId: chainId as never })!;
const hasCode = async (chainId: number, a: Address) => ((await pub(chainId).getCode({ address: a }).catch(() => "0x")) ?? "0x") !== "0x";

interface Chain { hub: boolean; memberCt: boolean; member: boolean; arcRoute: boolean; arcLocked: bigint; hySupply: bigint; hyMine: bigint; escrow: bigint; elySupply: bigint; elyMine: bigint }

export default function ElysiumMirrorPage() {
  const { address } = useAccount();
  const [p, setP] = useState<Progress>({});
  const [tokenIn, setTokenIn] = useState("");
  const [meta, setMeta] = useState<{ name: string; symbol: string; decimals: number } | null>(null);
  const [c, setC] = useState<Chain | null>(null);
  const [amount, setAmount] = useState("1");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [cost, setCost] = useState<string>("");
  useEffect(() => { const x = load(); setP(x); if (x.token) setTokenIn(x.token); }, []);
  const save = (x: Progress) => { const n = { ...p, ...x }; setP(n); try { localStorage.setItem(KEY, JSON.stringify(n)); } catch { /* private mode */ } };
  const token = isAddress(tokenIn.trim()) ? getAddress(tokenIn.trim()) : null;
  const mine: TokenProgress = (token && p.byToken?.[token.toLowerCase()]) || {};
  const saveTok = (x: TokenProgress) => { if (token) save({ byToken: { ...p.byToken, [token.toLowerCase()]: { ...mine, ...x } } }); };

  useEffect(() => {
    setMeta(null);
    setC(null); // (another token: none of the last one's chain state carries over)
    if (!token) return;
    Promise.all(["name", "symbol", "decimals"].map((f) => readContract(wagmiConfig, { chainId: ARC, address: token, abi: erc20Abi, functionName: f as "name" })))
      .then(([name, symbol, decimals]) => setMeta({ name: String(name), symbol: String(symbol), decimals: Number(decimals) }))
      .catch(() => setMeta(null));
  }, [token]);

  // the route: Arc home + HyperEVM member, deployed by the connected wallet (the spec's deployer)
  const route = useMemo(() => {
    if (!token || !meta || !address) return null;
    const served = HUB_MAINNET_CHAINS.map((x) => x.domain);
    let spec: RouteSpec = buildSpec({ home: ARC, token, ...meta, deployer: address }, [ARC], [{ domain: HY, router: `0x${"11".repeat(32)}` as Hex, gas: 120_000n }], served);
    const hyR = memberRouterAddress(spec, HY, MEMBER.member as Address, MEMBER.mailbox, HYP_SYNTHETIC_CODE);
    spec = { ...spec, ext: [{ domain: HY, router: toBytes32(hyR), gas: 120_000n }] };
    return { spec, hyR, arcR: hubRouterAddress(spec, ARC, ARC_MAILBOX, HUB_MAINNET, HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE) };
  }, [token, meta, address]);

  const refresh = useCallback(async () => {
    if (!route || !token) return;
    const { hyR, arcR } = route;
    const l2Token = await readContract(wagmiConfig, { chainId: HY, address: E.l1GatewayRouter!, abi: L1R, functionName: "calculateL2TokenAddress", args: [hyR] }).catch(() => null);
    const zero = 0n;
    const bal = (chainId: number, t: Address, who: Address) => readContract(wagmiConfig, { chainId: chainId as never, address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] }).catch(() => zero);
    const sup = (chainId: number, t: Address) => readContract(wagmiConfig, { chainId: chainId as never, address: t, abi: erc20Abi, functionName: "totalSupply" }).catch(() => zero);
    const [hub, memberCt, member, arcRoute] = await Promise.all([hasCode(HY, HUB_MAINNET), hasCode(HY, MEMBER.member as Address), hasCode(HY, hyR), hasCode(ARC, arcR)]);
    const [arcLocked, hySupply, hyMine, escrow, elySupply, elyMine] = await Promise.all([
      bal(ARC, token, arcR),
      member ? sup(HY, hyR) : zero,
      member && address ? bal(HY, hyR, address) : zero,
      member ? bal(HY, hyR, E.l1StandardGateway!) : zero,
      l2Token && (await hasCode(ELY, l2Token)) ? sup(ELY, l2Token) : zero,
      l2Token && address && (await hasCode(ELY, l2Token)) ? bal(ELY, l2Token, address) : zero,
    ]);
    setC({ hub, memberCt, member, arcRoute, arcLocked, hySupply, hyMine, escrow, elySupply, elyMine });
  }, [route, token, address]);
  useEffect(() => { void refresh(); const id = setInterval(() => void refresh(), 10_000); return () => clearInterval(id); }, [refresh]);

  async function run(label: string, f: () => Promise<void>) {
    setErr(""); setBusy(label);
    try { await f(); } catch (e) { setErr(String((e as Error).message ?? e).slice(0, 300)); } finally { setBusy(""); void refresh(); }
  }
  /** a HyperEVM tx, with its gas estimated first: above the small-block cap it needs big blocks on */
  async function hyperTx(req: { to: Address; data: Hex; value?: bigint }) {
    await ensureChain(HY);
    const gas = await pub(HY).estimateGas({ account: address!, ...req });
    const price = await pub(HY).getGasPrice();
    setCost(`${(Number(gas) / 1e6).toFixed(2)}M gas ≈ ${Number(formatEther(((gas * 13n) / 10n) * price)).toFixed(5)} HYPE${gas > SMALL_BLOCK_GAS ? " (big block)" : ""}`);
    if (gas > SMALL_BLOCK_GAS && !p.bigBlocks) throw new Error(`This needs ${(Number(gas) / 1e6).toFixed(1)}M gas: turn on big blocks first (step 1a).`);
    const h = await sendTransaction(wagmiConfig, { chainId: HY, account: address!, ...req, gas: (gas * 13n) / 10n } as never);
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: HY, hash: h, timeout: 300_000 });
    if (rc.status !== "success") throw new Error(`Reverted: ${h}`);
    return h;
  }
  const DD = HUB_DEPLOYER as Address;
  const bigBlocks = () => run("Turning on big blocks…", async () => { await ensureChain(HY); await setBigBlocks(address!, true); save({ bigBlocks: Date.now() }); });
  const deployHub = () => run("Deploying the hub…", async () => { await hyperTx({ to: DD, data: HUB_MAINNET_DEPLOY_DATA as Hex }); });
  const deployMemberCt = () => run("Deploying UniWarpMember…", async () => { await hyperTx({ to: DD, data: MEMBER_DEPLOY_DATA[HY] }); });
  const deployMember = () => run("Deploying the token's member…", async () => {
    const { encodeFunctionData } = await import("viem");
    await hyperTx({ to: MEMBER.member as Address, data: encodeFunctionData({ abi: MEM, functionName: "deployMember", args: [HYP_COLLATERAL_CODE as Hex, HYP_SYNTHETIC_CODE as Hex, route!.spec as never] }) });
  });
  const deployArc = () => run("Deploying the Arc route…", async () => {
    await ensureChain(ARC);
    const h = await write({ chainId: ARC, account: address!, address: HUB_MAINNET, abi: HUB, functionName: "deployRoute", args: [HYP_COLLATERAL_CODE as Hex, HYP_SYNTHETIC_CODE as Hex, route!.spec as never] });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: h, timeout: 300_000 });
    if (rc.status !== "success") throw new Error(`Reverted: ${h}`);
  });
  const amt = (() => { try { return meta ? parseUnits(amount || "0", meta.decimals) : 0n; } catch { return 0n; } })();
  const moveOut = () => run("Sending Arc → HyperEVM…", async () => {
    const { arcR } = route!;
    await ensureChain(ARC);
    const al = await readContract(wagmiConfig, { chainId: ARC, address: token!, abi: erc20Abi, functionName: "allowance", args: [address!, arcR] });
    if (al < amt) { const a = await write({ chainId: ARC, account: address!, address: token!, abi: erc20Abi, functionName: "approve", args: [arcR, maxUint256] }); await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: a }); }
    const fee = await readContract(wagmiConfig, { chainId: ARC, address: arcR, abi: WARP, functionName: "quoteGasPayment", args: [HY] });
    setCost(`Hyperlane: ${Number(formatEther(fee)).toFixed(3)} USDC`);
    const h = await write({ chainId: ARC, account: address!, address: arcR, abi: WARP, functionName: "transferRemote", args: [HY, toBytes32(address!), amt], value: fee });
    await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: h });
    saveTok({ outTx: h });
  });
  const deposit = () => run("Depositing into Elysium…", async () => {
    const { hyR } = route!;
    const have = c?.hyMine ?? 0n;
    if (have <= 0n) throw new Error("Nothing on HyperEVM yet: wait for the Arc move to arrive.");
    await ensureChain(HY);
    const gateway = await readContract(wagmiConfig, { chainId: HY, address: E.l1GatewayRouter!, abi: L1R, functionName: "getGateway", args: [hyR] });
    const al = await readContract(wagmiConfig, { chainId: HY, address: hyR, abi: erc20Abi, functionName: "allowance", args: [address!, gateway] });
    if (al < have) { const a = await write({ chainId: HY, account: address!, address: hyR, abi: erc20Abi, functionName: "approve", args: [gateway, maxUint256] }); await waitForTransactionReceipt(wagmiConfig, { chainId: HY, hash: a }); }
    const outbound = await readContract(wagmiConfig, { chainId: HY, address: gateway, abi: L1G, functionName: "getOutboundCalldata", args: [hyR, address!, address!, have, "0x"] });
    const baseFee = (await pub(HY).getBlock()).baseFeePerGas ?? (await pub(HY).getGasPrice());
    const subFee = (await readContract(wagmiConfig, { chainId: HY, address: E.inbox!, abi: INBOX, functionName: "calculateRetryableSubmissionFee", args: [BigInt((outbound.length - 2) / 2), baseFee] })) * 3n + 1n;
    // the first deposit of a token deploys its Elysium copy: room for it; the unused part is refunded to you on Elysium
    const maxGas = 1_500_000n, gasPriceBid = ((await pub(ELY).getGasPrice()) * 3n) / 2n;
    const value = subFee + maxGas * gasPriceBid;
    setCost(`Elysium retryable: ≤ ${Number(formatEther(value)).toFixed(5)} HYPE`);
    const h = await write({ chainId: HY, account: address!, address: E.l1GatewayRouter!, abi: L1R, functionName: "outboundTransferCustomRefund", args: [hyR, address!, address!, have, maxGas, gasPriceBid, encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [subFee, "0x"])], value });
    await waitForTransactionReceipt(wagmiConfig, { chainId: HY, hash: h });
    saveTok({ depositTx: h });
  });

  const Step = ({ n, title, done, children }: { n: string; title: string; done: boolean; children?: React.ReactNode }) => (
    <div className="glass space-y-2 p-4">
      <div className="flex items-center justify-between gap-2"><b>{n}. {title}</b><span className={done ? "text-up" : "text-mut"}>{done ? "done ✓" : ""}</span></div>
      {!done && children}
    </div>
  );
  const fmt = (x: bigint) => (meta ? Number(formatUnits(x, meta.decimals)).toLocaleString() : "-");
  const btn = (label: string, f: () => void, disabled: boolean) => (
    <button type="button" className="btn-primary btn-sm disabled:opacity-40" disabled={!!busy || !address || disabled} onClick={f}>{busy && busy.startsWith(label.split(" ")[0]) ? busy : label}</button>
  );
  const okArc = c ? c.arcLocked === c.hySupply : null;
  const okEly = c ? c.escrow === c.elySupply : null;
  return (
    <main className="mx-auto max-w-xl space-y-3 px-4 py-8">
      <h1 className="font-display text-xl font-bold">Mirror an Arc token to Elysium</h1>
      <p className="text-sm text-mut">
        Arc → HyperEVM over Hyperlane (locked on Arc, minted on HyperEVM), then HyperEVM → Elysium through Elysium&apos;s own bridge. You sign each
        step from your own wallets; every contract is ownerless. Coming back out of Elysium waits Elysium&apos;s challenge period (<ElysiumExitWait /> right now).
      </p>
      <ConnectWallet />
      <div className="glass space-y-2 p-4">
        <label className="block text-[13px] font-semibold" htmlFor="ely-token">Arc token</label>
        <input id="ely-token" className="input w-full font-mono" placeholder="0x… (an Arc token you hold)" value={tokenIn} onChange={(e) => { setTokenIn(e.target.value); save({ token: e.target.value.trim() }); }} />
        {/* Uni stocks (v2, backed 1:1 on Robinhood Chain): the same mirror, one stock at a time. The stock stays locked on Arc;
            redeeming it for the real share still happens on Arc, so a copy on Elysium comes back first. */}
        <div className="flex flex-wrap gap-1.5">
          {(mirrorDeploymentFor(ARC)?.stocks ?? []).map((s) => (
            <button key={s.token} type="button" onClick={() => { setTokenIn(s.token); save({ token: s.token }); }}
              className={"rounded-full border px-2.5 py-0.5 text-[11px] " + (tokenIn.toLowerCase() === s.token.toLowerCase() ? "border-acc/50 bg-acc/15 text-fg" : "border-white/10 text-mut hover:text-fg")}>
              {s.mirrorSymbol}
            </button>
          ))}
        </div>
        {meta && route && <p className="hint">{meta.name} ({meta.symbol}) · Arc router {route.arcR.slice(0, 10)}… · HyperEVM {route.hyR.slice(0, 10)}…</p>}
      </div>
      {route && c && (
        <>
          <Step n="1a" title="HyperEVM: big blocks for your wallet" done={!!p.bigBlocks}>
            <p className="hint">The member deploy needs ≈5.6M gas; HyperEVM&apos;s small blocks take 2M. Your wallet must already be a HyperCore user (hold any Hyperliquid asset). One signature approves a one-time key that flips the switch.</p>
            <div className="flex flex-wrap gap-2">
              {btn("Turn on big blocks", () => void bigBlocks(), false)}
              {/* (Hyperliquid has no public read of the switch: one already flipped elsewhere is confirmed here) */}
              <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={() => save({ bigBlocks: Date.now() })}>It&apos;s already on</button>
            </div>
          </Step>
          <Step n="1b" title="HyperEVM: the hub (same address as on Arc)" done={c.hub}>{btn("Deploy the hub", () => void deployHub(), false)}</Step>
          <Step n="1c" title="HyperEVM: UniWarpMember" done={c.memberCt}>{btn("Deploy UniWarpMember", () => void deployMemberCt(), !c.hub)}</Step>
          <Step n="1d" title={`HyperEVM: ${meta?.symbol}'s member (ownerless)`} done={c.member}>{btn("Deploy the member", () => void deployMember(), !c.memberCt)}</Step>
          <Step n="2" title={`Arc: ${meta?.symbol}'s route (locks on Arc)`} done={c.arcRoute}>{btn("Deploy the Arc route", () => void deployArc(), !c.member)}</Step>
          <Step n="3a" title="Dust move: Arc → HyperEVM" done={c.hySupply > 0n}>
            <input className="input w-40" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount to move" /> {meta?.symbol}
            <div>{btn("Send to HyperEVM", () => void moveOut(), !c.arcRoute || amt <= 0n)}</div>
            {mine.outTx && <p className="hint">Sent ({mine.outTx.slice(0, 10)}…): Hyperlane delivers in a few minutes.</p>}
          </Step>
          <Step n="3b" title="Dust move: HyperEVM → Elysium" done={c.elySupply > 0n}>
            {btn("Deposit into Elysium", () => void deposit(), c.hyMine <= 0n)}
            {mine.depositTx && <p className="hint">Deposited ({mine.depositTx.slice(0, 10)}…): it arrives on Elysium in a few minutes.</p>}
          </Step>
          <div className="glass space-y-1 p-4 text-sm">
            <b>4. Locked = minted</b>
            <div>Arc: locked {fmt(c.arcLocked)} · HyperEVM supply {fmt(c.hySupply)} <span className={okArc ? "text-up" : "text-warn"}>{okArc ? "✓ equal" : "✗"}</span></div>
            <div>HyperEVM gateway holds {fmt(c.escrow)} · Elysium supply {fmt(c.elySupply)} <span className={okEly ? "text-up" : "text-warn"}>{okEly ? "✓ equal" : "✗"}</span></div>
            <div className="text-mut">Yours: HyperEVM {fmt(c.hyMine)} · Elysium {fmt(c.elyMine)}</div>
          </div>
        </>
      )}
      {/* the first 10 Uni stocks, all at once (components/owner/ElysiumStocksBulk.tsx) */}
      <ElysiumStocksBulk bigBlocks={!!p.bigBlocks} />
      {/* UniPad's zero-fee exit out of Elysium: deploy + the reserve (components/owner/FastExitDeploy.tsx) */}
      <FastExitDeploy />
      {cost && <p className="hint">Last cost: {cost}</p>}
      {err && <p role="alert" className="text-sm text-warn">{err}</p>}
      <p className="hint">Deploying the ElysPad launchpad on Elysium: <a className="underline" href="./elyspad">/owner/elyspad</a>.</p>
    </main>
  );
}
