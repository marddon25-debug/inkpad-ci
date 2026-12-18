"use client";
// Deploy ElysPad's launchpad stack on Elysium (99901) from YOUR OWN wallet, one signature per transaction. The 21
// transactions are the fork rehearsal's (8/8 smokes; lib/generated/elyspadDeploy.json, lib/elysium/padDeploy.ts), with
// every address an earlier step created filled from this wallet's own receipts and the fee hook's salt mined here for
// this venue. The connected wallet becomes the pad's admin; platform fees go to 0xa627…4444 as on every chain.
// Progress is read back on chain (and remembered in this browser per wallet), so the page resumes where Elysium is.
//   1. HYPE into Elysium: Inbox.depositEth on HyperEVM (an EOA deposit arrives at the same address, minutes);
//   2. the 21 steps on Elysium (the wallet's Elysium network posts each signed tx to HyperEVM's inbox: no sequencer);
//   3. the readout: every address + the manifest rewire-elysium.py lists the chain from.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { encodeAbiParameters, encodeFunctionData, formatEther, getAddress, getContractAddress, isAddress, parseAbi, parseEther, type Address, type Hex } from "viem";
import { getPublicClient, sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { ElyspadMark } from "@/components/ElyspadSite";
import { RelayHealthCard } from "@/components/elysium/RelayHealthCard";
import { ensureChain } from "@/lib/client/exec";
import { ELYSIUM } from "@/lib/multichain/elysium";
import { ELYSIUM_STABLE_QUOTES, ELYSIUM_STOCK_QUOTES, capUnit } from "@/lib/elysium/stockQuotes";
import { manifest, recoverState, runSteps, type DeployIO, type DeployState, type Known, type Plan, type PlanStep } from "@/lib/elysium/padDeploy";

const ELY = 99901;
const HY = 999;
const INBOX = ELYSIUM.mainnet.inbox as Address;
const KEY = (a: string) => `unipad:elyspad:deploy:v1:${a.toLowerCase()}`;
const PAD = parseAbi([
  "function locker() view returns (address)", "function admin() view returns (address)", "function v3lpOff() view returns (bool)",
  "function router() view returns (address)", "function graduator() view returns (address)", "function quoteAllowed(address) view returns (bool)",
  "function mcapUnitOf(address) view returns (uint256)", "function platformSupply() view returns (address)", "function feeRecipient() view returns (address)",
  "function tokenFeeBps() view returns (uint16)",
]);
const LOCKER = parseAbi(["function communityImpl() view returns (address)"]);
const VENUE = parseAbi(["function feeRouter() view returns (address)", "function hook() view returns (address)"]);
const PS = parseAbi(["function supplyRecipient() view returns (address)", "function setSupplyRecipient(address)", "function platformSupplyBps() view returns (uint16)", "function setPlatformSupplyBps(uint16)"]);
/** Arc's launcher takes 1% of every launch's supply for the platform (ArcV4LauncherAS.platformSupplyBps() = 100, read
 *  2026-11-03); the Elysium pad's PlatformSupply started at the v3.2 default 0.5%. Owner: "fees and everything must be
 *  like the arc one". The contract caps it at 1% (MAX_PLATFORM_SUPPLY_BPS). */
const ARC_SUPPLY_BPS = 100;
const HOOK = parseAbi(["function flagsOk() view returns (bool)"]);
const INBOX_ABI = parseAbi(["function depositEth() payable returns (uint256)"]);
const SET_QUOTES = parseAbi(["function setQuotes(address[] quotes, bool allowed, uint256[] units)"]);
/** UniElysiumRouterV2 (the Boxa session's swap router: v2/v3/v4 legs + an app fee, MAX_APP_FEE_BPS-capped, to feeTo). Its
 *  artifact is copied from pushapp/elysium/contracts/out-abi; elyspad-api reads its address from ELYSIUM_ROUTER_V2. */
const ROUTER_V2 = parseAbi(["function feeTo() view returns (address)", "function MAX_APP_FEE_BPS() view returns (uint16)"]);
type StockRow = { symbol: string; address: Address; unit: bigint; whole: bigint; exists: boolean; allowed: boolean; onChainUnit: bigint; stable: boolean };

type Saved = DeployState;
const load = (who: string): Saved => { try { return JSON.parse(localStorage.getItem(KEY(who)) ?? "") as Saved; } catch { return { a: {} }; } };
const store = (who: string, s: Saved) => { try { localStorage.setItem(KEY(who), JSON.stringify(s)); } catch { /* private mode: progress is still read on chain */ } };
const pub = (chainId: number) => getPublicClient(wagmiConfig, { chainId: chainId as never })!;
const same = (x?: string, y?: string) => !!x && !!y && x.toLowerCase() === y.toLowerCase();
const hasCode = async (a?: string) => !!a && ((await pub(ELY).getCode({ address: a as Address }).catch(() => "0x")) ?? "0x") !== "0x";
const rd = async (to: string | undefined, abi: typeof PAD | typeof LOCKER | typeof VENUE, fn: string, args: unknown[] = []) =>
  to ? pub(ELY).readContract({ address: to as Address, abi, functionName: fn as never, args: args as never }).catch(() => undefined) : undefined;
/** a CALL step's setting read back, by its (test-pinned) position in the plan */
async function callDone(plan: Plan, s: PlanStep, a: Record<number, string>, lk: string | undefined): Promise<boolean> {
  const padA = a[3];
  if (s.id === 7) return same(String(await rd(lk, LOCKER, "communityImpl")), a[6]);
  if (s.id === 8) return (await rd(padA, PAD, "v3lpOff")) === true;
  if (s.id === 11) return same(String(await rd(a[10], VENUE, "feeRouter")), a[9]);
  if (s.id === 13) return same(String(await rd(a[10], VENUE, "hook")), a[12]);
  if (s.id === 14) return same(String(await rd(padA, PAD, "router")), a[10]);
  if (s.id === 15) return same(String(await rd(padA, PAD, "graduator")), a[10]);
  if (s.id === 16) return (await rd(padA, PAD, "quoteAllowed", [plan.whype])) === true && (await rd(padA, PAD, "mcapUnitOf", [plan.whype])) === 20_000_000_000_000_000n;
  return false;
}

export default function ElyspadDeployPage() {
  const { address } = useAccount();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [saved, setSaved] = useState<Saved>({ a: {} });
  const [done, setDone] = useState<Record<number, boolean>>({});
  const [locker, setLocker] = useState<string>();
  const [admin, setAdmin] = useState<string>();
  const [ps, setPs] = useState<{ address: string; recipient: string } | null>(null);
  const [bal, setBal] = useState<{ hy: bigint | null; ely: bigint | null }>({ hy: null, ely: null });
  const [dep, setDep] = useState("0.01");
  const [recipient, setRecipient] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);
  // false until this wallet's stack has been read back from Elysium (recoverState + one full check): before that the
  // list showed "2/21, next: Vault factory" for a finished pad (prod 2026-11-03), which reads as broken
  const [checked, setChecked] = useState(false);
  const [stocks, setStocks] = useState<StockRow[] | null>(null);
  const [supplyBps, setSupplyBps] = useState<number | null>(null);
  const [routerV2, setRouterV2] = useState<string | null | undefined>(undefined); // undefined: still scanning
  const seq = useRef(0); // only the latest check may write the list (an older one finishing late wrote stale "not done")

  useEffect(() => { void import("@/lib/generated/elyspadDeploy.json").then((m) => setPlan(m.default as unknown as Plan)); }, []);
  // the ONE live copy every step reads (React state lags a render behind: a Run all that read `saved` from its own
  // render could not see an address created earlier in the same run - "A9 is not known yet", 2026-11-03)
  const savedRef = useRef<Saved>({ a: {} });
  useEffect(() => { if (address) { savedRef.current = load(address); setSaved(savedRef.current); } }, [address]);
  const save = (s: Saved) => { savedRef.current = s; setSaved(s); if (address) store(address, s); };
  const fee = plan?.feeRecipient ?? "";
  const known: Known = useMemo(() => ({ a: saved.a, locker, fee }), [saved.a, locker, fee]);
  const deployerIsFee = same(address, fee);

  // what Elysium says: each step's contract exists / each setting is in place
  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    if (!plan || !address) return;
    const [hy, ely] = await Promise.all([
      pub(HY).getBalance({ address }).catch(() => null),
      pub(ELY).getBalance({ address }).catch(() => null),
    ]);
    setBal({ hy, ely });
    const a = savedRef.current.a;
    const d: Record<number, boolean> = {};
    let lk: string | undefined, ad: string | undefined, psi: { address: string; recipient: string } | null = null;
    const padA = a[3] as Address | undefined;
    if (padA && (await hasCode(padA))) {
      const r = (fn: string, args: unknown[] = []) => pub(ELY).readContract({ address: padA, abi: PAD, functionName: fn as never, args: args as never }).catch(() => undefined);
      lk = (await r("locker")) as string | undefined;
      ad = (await r("admin")) as string | undefined;
      const psA = (await r("platformSupply")) as string | undefined;
      if (psA) psi = { address: psA, recipient: String(await pub(ELY).readContract({ address: psA as Address, abi: PS, functionName: "supplyRecipient" }).catch(() => "")) };
    }
    for (const s of plan.steps) {
      if (s.kind === "create") d[s.id] = await hasCode(a[s.id]);
      else if (s.kind === "create2") d[s.id] = await hasCode(s.expect);
      else if (s.kind === "create2hook") d[s.id] = !!a[s.id] && (await hasCode(a[s.id])) && (await pub(ELY).readContract({ address: a[s.id] as Address, abi: HOOK, functionName: "flagsOk" }).catch(() => false)) === true;
      else d[s.id] = await callDone(plan, s, a, lk);
    }
    if (mine !== seq.current) return;
    setDone(d); setLocker(lk); setAdmin(ad); setPs(psi);
  }, [plan, address, saved.a, fee]);
  useEffect(() => { void refresh(); const id = setInterval(() => void refresh(), 15_000); return () => clearInterval(id); }, [refresh]);

  async function run(label: string, f: () => Promise<void>) {
    setErr(""); setBusy(label);
    try { await f(); } catch (e) { setErr(String((e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message ?? e).slice(0, 400)); }
    finally { setBusy(""); void refresh(); }
  }

  /** the chain and the wallet, for runSteps (lib/elysium/padDeploy.ts: order, resume and pending hashes live there) */
  const io = (): DeployIO => ({
    deployer: address!,
    hasCode: (a) => hasCode(a),
    padInfo: async (pad) => ({
      locker: String(await pub(ELY).readContract({ address: pad as Address, abi: PAD, functionName: "locker" })),
      admin: String(await pub(ELY).readContract({ address: pad as Address, abi: PAD, functionName: "admin" })),
    }),
    callDone: (s, st, lk) => callDone(plan!, s, st.a, lk),
    send: async (req) => {
      await ensureChain(ELY);
      // gas estimated through this site's Elysium door (+30%): an Orbit tx's gas includes its HyperEVM data cost
      const gas = await pub(ELY).estimateGas({ account: address!, ...req });
      return sendTransaction(wagmiConfig, { chainId: ELY, account: address!, ...req, value: 0n, gas: (gas * 13n) / 10n } as never);
    },
    receipt: async (hash) => {
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ELY, hash, timeout: 300_000 }).catch(() => null);
      return rc ? { status: rc.status, contractAddress: rc.contractAddress, blockNumber: rc.blockNumber } : null;
    },
    save,
    onStep: (s) => setBusy(`${s.id + 1}/21 ${s.label}…`),
  });

  /** one Elysium transaction outside the plan (the supply recipient) */
  async function elyTx(req: { to?: Address; data: Hex }) {
    const x = io();
    const h = await x.send(req);
    const rc = await x.receipt(h);
    if (!rc || rc.status !== "success") throw new Error(`Not confirmed on Elysium: ${h}`);
  }

  const next = plan?.steps.find((s) => !done[s.id]);
  const allDone = !!plan && plan.steps.every((s) => done[s.id]);
  const supplyOk = !ps || !same(ps.recipient, fee);
  /** this wallet's stack as Elysium has it (its own creations + the pad's wiring), over what this browser saved: a lost
   *  or overwritten save (v336) never makes the page redeploy what exists */
  const recover = async () => {
    if (!plan || !address) return;
    const r = await recoverState(plan, {
      deployer: address,
      nonce: () => pub(ELY).getTransactionCount({ address }),
      codeSize: async (a) => { const c = await pub(ELY).getCode({ address: a as Address }); return c && c !== "0x" ? (c.length - 2) / 2 : 0; },
      readAddress: (a, fn) => pub(ELY).readContract({ address: a as Address, abi: parseAbi([`function ${fn}() view returns (address)`]), functionName: fn as never }).then(String).catch(() => undefined),
    });
    if (Object.keys(r.a).length) save({ ...savedRef.current, a: { ...savedRef.current.a, ...r.a } });
  };
  useEffect(() => {
    setChecked(false);
    if (plan && address) void recover().catch(() => {}).then(() => refresh()).finally(() => setChecked(true));
  }, [plan, address]); // eslint-disable-line react-hooks/exhaustive-deps
  const runNext = () => next && run(`${next.id + 1}/21 ${next.label}…`, async () => { await recover(); await runSteps(plan!, io(), savedRef.current, 1); });
  const runAll = () => run("Running every remaining step (one signature each)…", async () => { await recover(); await runSteps(plan!, io(), savedRef.current); });
  const deposit = () => run("Depositing HYPE into Elysium…", async () => {
    await ensureChain(HY);
    const h = await sendTransaction(wagmiConfig, { chainId: HY, account: address!, to: INBOX, data: encodeFunctionData({ abi: INBOX_ABI, functionName: "depositEth" }), value: parseEther(dep) } as never);
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: HY, hash: h, timeout: 300_000 });
    if (rc.status !== "success") throw new Error(`Deposit reverted: ${h}`);
  });
  const setSupply = () => run("Setting the 0.5% supply recipient…", async () => {
    if (!ps || !isAddress(recipient.trim()) || same(recipient.trim(), fee)) throw new Error("Enter an address that is not the fee wallet.");
    await elyTx({ to: ps.address as Address, data: encodeFunctionData({ abi: PS, functionName: "setSupplyRecipient", args: [getAddress(recipient.trim())] }) });
  });
  /** the 10 Uni stocks as pairing assets: each on Elysium yet (its first deposit), and allowed on the pad at its unit */
  const readStocks = useCallback(async () => {
    const padA = savedRef.current.a[3];
    if (!padA) { setStocks(null); return; }
    const stable = new Set(ELYSIUM_STABLE_QUOTES.map((q) => q.address));
    setStocks(await Promise.all([...ELYSIUM_STABLE_QUOTES, ...ELYSIUM_STOCK_QUOTES].map(async (q) => ({
      symbol: q.symbol, address: q.address, unit: capUnit(q.decimals, q.priceUsd), whole: 10n ** BigInt(q.decimals), stable: stable.has(q.address),
      exists: await hasCode(q.address),
      allowed: (await rd(padA, PAD, "quoteAllowed", [q.address])) === true,
      onChainUnit: ((await rd(padA, PAD, "mcapUnitOf", [q.address])) as bigint | undefined) ?? 0n,
    }))));
  }, []);
  useEffect(() => { if (checked) void readStocks(); }, [checked, readStocks]);
  useEffect(() => {
    if (!ps?.address) { setSupplyBps(null); return; }
    void pub(ELY).readContract({ address: ps.address as Address, abi: PS, functionName: "platformSupplyBps" }).then((v) => setSupplyBps(Number(v))).catch(() => setSupplyBps(null));
  }, [ps?.address, busy]);
  const matchArcSupply = () => run("Setting the platform supply cut to 1% (as on Arc)…", async () => {
    if (!same(admin, address)) throw new Error(`Only the pad admin (${admin}) can set the supply cut.`);
    await elyTx({ to: ps!.address as Address, data: encodeFunctionData({ abi: PS, functionName: "setPlatformSupplyBps", args: [ARC_SUPPLY_BPS] }) });
  });
  // only tokens that exist on Elysium (an unminted L2 address would let a launch pair with nothing), not yet set right.
  // (mcapUnitOf reports the EFFECTIVE unit: a stored 0 - "whole units", USDC's - reads back as 10^decimals)
  const unitSet = (r: StockRow) => r.onChainUnit === r.unit || (r.unit === 0n && r.onChainUnit === r.whole);
  const toAllow = (stocks ?? []).filter((r) => r.exists && !(r.allowed && unitSet(r)));
  const allowStocks = () => run(`Allowing ${toAllow.length} stock pairs…`, async () => {
    if (!same(admin, address)) throw new Error(`Only the pad admin (${admin}) can add pairing assets.`);
    await elyTx({ to: saved.a[3] as Address, data: encodeFunctionData({ abi: SET_QUOTES, functionName: "setQuotes", args: [toAllow.map((r) => r.address), true, toAllow.map((r) => r.unit)] }) });
    await readStocks();
  });

  /** this wallet's UniElysiumRouterV2, found by its own creations (every nonce's CREATE address): code there, feeTo() the
   *  fee wallet and MAX_APP_FEE_BPS() answering. Found means never deploy again, whatever this browser remembers. */
  const findRouterV2 = useCallback(async (): Promise<string | null> => {
    if (!address || !fee) return null;
    const n = await pub(ELY).getTransactionCount({ address });
    const all = Array.from({ length: n }, (_, i) => getContractAddress({ from: address, nonce: BigInt(i) }));
    for (let i = all.length - 1; i >= 0; i -= 8) {
      const batch = all.slice(Math.max(0, i - 7), i + 1).reverse();
      const hits = await Promise.all(batch.map(async (a) => {
        if (!(await hasCode(a))) return null;
        const to = await pub(ELY).readContract({ address: a, abi: ROUTER_V2, functionName: "feeTo" }).catch(() => undefined);
        if (!same(String(to), fee)) return null;
        const max = await pub(ELY).readContract({ address: a, abi: ROUTER_V2, functionName: "MAX_APP_FEE_BPS" }).catch(() => undefined);
        return max === undefined ? null : a;
      }));
      const hit = hits.find(Boolean);
      if (hit) return hit;
    }
    return null;
  }, [address, fee]);
  useEffect(() => {
    setRouterV2(undefined);
    if (checked) void findRouterV2().then(setRouterV2).catch(() => setRouterV2(undefined));
  }, [checked, findRouterV2]);
  const deployRouterV2 = () => run("Deploying UniElysiumRouterV2…", async () => {
    if (!same(admin, address)) throw new Error(`Deploy it from the pad admin (${admin}).`);
    const found = await findRouterV2(); // a deploy that landed while the page wasn't looking
    if (found) { setRouterV2(found); return; }
    const art = (await import("@/lib/generated/uniElysiumRouterV2.json")).default as { bytecode: Hex };
    const data = (art.bytecode + encodeAbiParameters([{ type: "address" }], [getAddress(fee)]).slice(2)) as Hex;
    const x = io();
    const h = await x.send({ data });
    const rc = await x.receipt(h);
    if (!rc || rc.status !== "success" || !rc.contractAddress) throw new Error(`Not confirmed on Elysium: ${h}`);
    setRouterV2(rc.contractAddress);
  });

  const text = plan && allDone && ps ? manifest(known, { platformSupply: ps.address, fromBlock: saved.fromBlock ?? 0, minCurveVirtualBase: plan.minCurveVirtualBase }) : "";
  const fmt = (v: bigint | null) => (v == null ? "-" : `${Number(formatEther(v)).toFixed(5)} HYPE`);

  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-8">
      <header className="space-y-2">
        <h1 className="flex items-center gap-2.5 font-display text-2xl font-bold"><ElyspadMark size={36} tile /> Deploy ElysPad on Elysium</h1>
        <p className="text-sm text-mut">
          The launchpad stack (pad v3.2, its Uniswap v4 venue and fee hook, WHYPE pairing, the opening-buy bundler and the swap layer) from
          your own wallet: 21 transactions, one signature each. Your wallet becomes the pad&apos;s admin; platform fees go to {fee ? `${fee.slice(0, 6)}…${fee.slice(-4)}` : "the fee wallet"} as
          on every chain. Rehearsed on a fork of Elysium: about 0.002 HYPE in all.
        </p>
      </header>

      <RelayHealthCard />

      {!address ? <ConnectWallet /> : (
        <>
          <section className="glass space-y-3 p-4">
            <h2 className="font-semibold">1. HYPE on Elysium</h2>
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div>HyperEVM: <span className="num">{fmt(bal.hy)}</span></div>
              <div>Elysium: <span className="num">{fmt(bal.ely)}</span></div>
            </div>
            <p className="text-xs text-mut">Elysium has no public sequencer: its HYPE arrives from HyperEVM through its own bridge (Inbox.depositEth, a few minutes, to this same address). Keep ~0.005 HYPE on HyperEVM.</p>
            <div className="flex gap-2">
              <input className="input w-32" value={dep} onChange={(e) => setDep(e.target.value.replace(/[^0-9.]/g, ""))} inputMode="decimal" aria-label="HYPE to deposit" />
              <button className="btn-ghost" disabled={!!busy || !Number(dep)} onClick={deposit}>Deposit {dep} HYPE to Elysium</button>
            </div>
          </section>

          <section className="glass space-y-3 p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-semibold">2. Deploy on Elysium ({checked && plan ? `${plan.steps.filter((s) => done[s.id]).length}/21` : "reading Elysium…"})</h2>
              <div className="flex gap-2">
                <button className="btn-ghost" disabled={!checked || !!busy || !next} onClick={runNext}>Next step</button>
                <button className="btn-primary" disabled={!checked || !!busy || !next || (bal.ely ?? 0n) === 0n} onClick={runAll}>Run all</button>
              </div>
            </div>
            <p className="text-xs text-mut">The wallet adds Elysium (chain 99901) on the first step. Each step is checked on Elysium, so you can stop and come back from this wallet.</p>
            <ol className="space-y-1 text-sm">
              {plan?.steps.map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-2">
                  <span>{s.id + 1}. {s.label}</span>
                  <span className={done[s.id] ? "text-up" : "text-mut"}>{!checked ? "…" : done[s.id] ? (saved.a[s.id] ? `${saved.a[s.id].slice(0, 8)}…` : "done") : next?.id === s.id ? "next" : "-"}</span>
                </li>
              ))}
            </ol>
          </section>

          {ps && !supplyOk && (
            <section className="glass space-y-2 border-warn/40 p-4">
              <h2 className="font-semibold">Platform supply recipient</h2>
              <p className="text-xs text-mut">You deployed from the fee wallet, so the 0.5% launch-supply cut would be paid to it, which the pad must never do (the token exempts that wallet). Name another wallet of yours for it.</p>
              <div className="flex gap-2">
                <input className="input flex-1 font-mono" placeholder="0x…" value={recipient} onChange={(e) => setRecipient(e.target.value)} aria-label="Supply recipient" />
                <button className="btn-primary" disabled={!!busy} onClick={setSupply}>Set</button>
              </div>
            </section>
          )}

          {admin && !same(admin, address) && <p role="alert" className="text-sm text-warn">This wallet&apos;s saved pad belongs to {admin}: connect that wallet to continue it.</p>}
          {supplyBps !== null && (
            <section className="glass space-y-2 p-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-semibold">Platform supply cut: {supplyBps / 100}% {supplyBps === ARC_SUPPLY_BPS ? <span className="text-up">(as on Arc)</span> : <span className="text-warn">(Arc: {ARC_SUPPLY_BPS / 100}%)</span>}</h2>
                {supplyBps !== ARC_SUPPLY_BPS && <button className="btn-primary" disabled={!!busy || !same(admin, address)} onClick={matchArcSupply}>Set to {ARC_SUPPLY_BPS / 100}%</button>}
              </div>
              <p className="text-xs text-mut">The share of every new launch&apos;s supply paid to the platform in the launch transaction. Applies to launches after the change; one signature from the pad admin.</p>
            </section>
          )}

          {stocks && (
            <section className="glass space-y-3 p-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-semibold">Stablecoin and stock pairs ({stocks.filter((r) => r.allowed).length}/{stocks.length} allowed)</h2>
                <button className="btn-primary" disabled={!!busy || !toAllow.length || !same(admin, address)} onClick={allowStocks}>Allow {toAllow.length || ""} as pairs</button>
              </div>
              <p className="text-xs text-mut">USDC (Elysium&apos;s canonical-bridge USDC) and Uni stocks mirrored to Elysium. A launch paired with one opens a Uniswap v4 pool against it (direct mode). Its opening-cap unit is fixed here (Elysium has no price oracle); one signature allows every stock that is on Elysium. A stock appears once its first deposit lands (/owner/elysium).</p>
              <ul className="grid gap-1 text-sm sm:grid-cols-2">
                {stocks.map((r) => (
                  <li key={r.address} className="flex items-center justify-between gap-2">
                    <span>{r.symbol}{r.stable && <span className="ml-1.5 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-mut">Stablecoin</span>}</span>
                    <span className={r.allowed ? "text-up" : "text-mut"}>{!r.exists ? "not on Elysium yet" : r.allowed ? (unitSet(r) ? "allowed" : "allowed, unit differs") : "ready"}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {allDone && (
            <section className="glass space-y-2 p-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-semibold">Swap router (UniElysiumRouterV2)</h2>
                {routerV2 === null && <button className="btn-primary" disabled={!!busy || !same(admin, address)} onClick={deployRouterV2}>Deploy router</button>}
              </div>
              <p className="text-sm">{routerV2 === undefined ? <span className="text-mut">Looking for it on Elysium…</span> : routerV2 ? <span className="font-mono text-up">{routerV2}</span> : <span className="text-mut">Not deployed from this wallet yet.</span>}</p>
              <p className="text-xs text-mut">ElysPad&apos;s swap router across Elysium&apos;s v2, v3 and v4 pools. Its app fee follows Arc&apos;s live fee and goes to {fee ? `${fee.slice(0, 6)}…${fee.slice(-4)}` : "the fee wallet"} (capped on chain). One signature; found again from this wallet&apos;s own deploys, so it is never deployed twice.</p>
            </section>
          )}

          {busy && <p role="status" className="text-sm text-acc">{busy}</p>}
          {err && <p role="alert" className="text-sm text-danger">{err}</p>}

          {allDone && (
            <section className="glass space-y-3 p-4">
              <h2 className="font-semibold">3. Live on Elysium</h2>
              {!supplyOk ? <p className="text-sm text-warn">Set the supply recipient above first.</p> : (
                <>
                  <p className="text-sm text-mut">Send this to the release session: it lists Elysium on the launchpad from it (contracts/ops/pad-v3.2-elysium-2026-11-03/rewire-elysium.py, which re-checks every address on chain).</p>
                  <pre className="overflow-x-auto rounded-lg bg-black/40 p-3 text-[11px]">{text}</pre>
                  <button className="btn-ghost" onClick={() => { void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }}>{copied ? "Copied" : "Copy manifest"}</button>
                </>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
