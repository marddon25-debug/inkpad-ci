"use client";
// Token page, multi-chain tokens. PUBLIC: a small strip with the same token's price and pool on each chain it trades on.
// CREATOR / OWNER only ("Manage chains"): the launch rollout per chain - route, seed tokens moved from home, that chain's
// own pool - running step after step on its own and resuming after a closed tab, plus moving tokens between chains.
// The route is read from the chain (the hub's record on the home chain); the creator's plan arrives from the create page
// through storage (lib/multichain/rollout.ts takePending). Renders nothing for a single-chain token.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { erc20Abi, formatUnits, parseUnits, type Address, type Hex } from "viem";
import { getBalance, readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { useToast } from "@/components/Toast";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { unitsToInput } from "@/lib/format";
import { withBase } from "@/lib/basePath";
import { PLATFORM_OWNER, buildSpec, specSalt, toBytes32, weakestLink, type RouteSpec } from "@/lib/multichain/core";
import {
  MC_PENDING_EVENT, loadRollout, newRollout, nextAction, poolLabel, reconcile, keepPendingFresh, saveChosenFee, saveRollout, setPool, setStep, specFromJson, status, stepLabel, takePending, type Rollout,
} from "@/lib/multichain/rollout";
import {
  canonicalRoute, deployMember, deliveredOn, hubChain, hubOf, moveTokens, quoteMove, readRoute, routesForHomeToken, walletKnows, type RouteRead,
} from "@/lib/client/multichain";
import { nativeForPrice, poolPriceUsd, readV2Pool, seedV2Pool, v2DexFor, type PoolRead } from "@/lib/client/multichainPools";
import { nativeUsdOf } from "@/components/multichain/ChainsPicker";
import { useMarketList } from "@/lib/client/registeredMarkets";
import { SolanaMember, solanaMemberOf } from "@/components/multichain/SolanaMember";
import { GAS_TO_SOLANA, SOLANA_WARP, isSolanaDomain, programRouter, solanaRouteProblem } from "@/lib/multichain/solana";
import { loadKeys, loadMemberKeys, newMemberKeys, saveMemberKeys } from "@/lib/client/multichainSolana";
import { StarknetMember, starknetMemberOf } from "@/components/multichain/StarknetMember";
import { GAS_TO_STARKNET, STARKNET_ENABLED, STARKNET_OFF_REASON, STARKNET_WARP, dropStarknetPools, isStarknetDomain, planCopy, starknetPlanProblem, starknetRouter } from "@/lib/multichain/starknet";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { visibleInterval } from "@/lib/client/visibleInterval";
import { OracleTrade } from "@/components/multichain/OracleTrade";
import { oraclePoolsFor } from "@/lib/multichain/oraclePools";
import { lzTaken } from "@/lib/multichain/lzClient";


type Pending = { id: string; to: number; amount: string; messageId: Hex | null; state: "transit" | "done" | "slow" };
const fmt = (v: bigint | null | undefined, d: number) => (v == null ? "-" : Number(formatUnits(v, d)).toLocaleString("en-US", { maximumFractionDigits: 2 }));
const fmtPrice = (n: number | null) => (n == null || !(n > 0) ? "-" : `$${n.toLocaleString("en-US", { maximumSignificantDigits: 4 })}`);
const isRejection = (e: unknown) => /reject|denied|cancel/i.test(String((e as Error)?.message));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `openToAll` (STARKPad's Mirror tab): any connected wallet may plan and run a route for the token (its own route:
 *  the hub only lets a route's deployer turn its home on, and a Starknet copy is listed only once it checks out). */
export function MultiChainPanel({ token, homeChainId, creator, openToAll = false }: { token: string; homeChainId: number; creator?: string | null; openToAll?: boolean }) {
  const { address } = useAccount();
  const toast = useToast();
  const hub = hubOf(homeChainId);
  const [meta, setMeta] = useState<{ name: string; symbol: string; decimals: number } | null>(null);
  const [onchain, setOnchain] = useState<{ spec: RouteSpec; byCreator: boolean; others: number } | null | undefined>(undefined);
  const [rollout, setRollout] = useState<Rollout | null>(null);
  const [st, setSt] = useState<RouteRead | null>(null);
  const [pools, setPools] = useState<Record<number, { read: PoolRead | null; usd: number | null }>>({});
  const [routers, setRouters] = useState<Record<number, Address> | null>(null);
  const [homeUsd, setHomeUsd] = useState(0);
  const [oracleUsd, setOracleUsd] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState(homeChainId);
  const [to, setTo] = useState<number>(0);
  const [amount, setAmount] = useState("");
  const [fee, setFee] = useState<bigint | null>(null);
  const [busy, setBusy] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  // the Solana member checked on chain (null = none / unread); no EVM chain is turned on before it is true
  const [solOk, setSolOk] = useState<boolean | null>(null);
  // the same for a Starknet member
  const [snOk, setSnOk] = useState<boolean | null>(null);
  // a plan with Starknet waits for the creator's Starknet wallet: its account deploys the copy and fixes its address
  const { address: snAccount } = useStarknetWallet();
  const [needSn, setNeedSn] = useState(false);
  const running = useRef(false);

  const marketList = useMarketList(homeChainId, token);
  const manager = !!address && (openToAll || (!!creator && address.toLowerCase() === creator.toLowerCase()) || address.toLowerCase() === PLATFORM_OWNER);
  // one bridge per token: a token that moves over LayerZero (components/multichain/LzPanel) is never offered Hyperlane
  const [lzBlocked, setLzBlocked] = useState<boolean | null>(null);
  useEffect(() => { void lzTaken(homeChainId, token, creator).then(setLzBlocked); }, [homeChainId, token, creator]);

  // the home token's own metadata (the hub checks it against the token on the home chain)
  useEffect(() => {
    // (no hub on this network still reads it: a token with markets elsewhere shows their trade card)
    if ((!hub && oraclePoolsFor(homeChainId, token, marketList).length === 0) || !walletKnows(homeChainId)) return;
    const a = token as Address;
    Promise.all([
      readContract(wagmiConfig, { chainId: homeChainId, address: a, abi: erc20Abi, functionName: "name" }),
      readContract(wagmiConfig, { chainId: homeChainId, address: a, abi: erc20Abi, functionName: "symbol" }),
      readContract(wagmiConfig, { chainId: homeChainId, address: a, abi: erc20Abi, functionName: "decimals" }),
    ]).then(([name, symbol, decimals]) => setMeta({ name, symbol, decimals })).catch(() => {});
  }, [hub, homeChainId, token]);

  // the route on chain (the creator's first; never one with a stranger's non-EVM router)
  useEffect(() => {
    if (!hub) return;
    routesForHomeToken(homeChainId, token as Address, creator).then((found) => {
      const c = canonicalRoute(found, homeChainId, token, creator);
      setOnchain(c.route ? { spec: c.route.spec, byCreator: c.byCreator, others: found.length - 1 } : null);
    }).catch(() => setOnchain(null));
  }, [hub, homeChainId, token, creator]);

  // a plan handed over later on this page (the "Other chains" Starknet row) re-runs the take below
  const [handed, setHanded] = useState(0);
  useEffect(() => {
    const on = () => setHanded((n) => n + 1);
    window.addEventListener(MC_PENDING_EVENT, on);
    return () => window.removeEventListener(MC_PENDING_EVENT, on);
  }, []);

  // the creator's plan: saved, or just handed over by the create page
  useEffect(() => {
    if (!hub || !meta) return;
    const saved = loadRollout(hub.net, homeChainId, token);
    if (saved) {
      // owner 2026-10-29: no LP on other chains - a plan saved earlier with a pool step drops it (unless already seeded)
      const noPools = { ...saved, steps: saved.steps.map((x) => (x.pool && x.pool.state !== "seeded" ? { ...x, pool: { ...x.pool, state: "skipped" as const } } : x)) };
      saveRollout(noPools);
      setRollout(noPools);
      return;
    }
    if (!address || !manager) return;
    const peek = takePending({ home: homeChainId, name: meta.name, symbol: meta.symbol }, undefined, undefined, true);
    const wantsSn = !!peek && peek.evm.some(isStarknetDomain);
    // the picker's own check (lane + what Starknet's ISM accepts): a refused Starknet is left out, never the whole plan
    const evmOf = (q: NonNullable<typeof peek>) => [homeChainId, ...q.evm.filter((d) => !isSolanaDomain(d) && !isStarknetDomain(d))];
    const snWhy = wantsSn && !STARKNET_ENABLED && !peek!.moveOnly ? STARKNET_OFF_REASON : wantsSn
      ? starknetPlanProblem(hub.net, homeChainId, evmOf(peek!), peek!.evm.some(isSolanaDomain) ? [SOLANA_WARP[hub.net].domain] : [], hub.chains.map((c) => c.domain))
      : null;
    if (wantsSn && !snWhy && !snAccount) { setNeedSn(true); return; } // taken once the Starknet wallet connects
    setNeedSn(false);
    const p = takePending({ home: homeChainId, name: meta.name, symbol: meta.symbol });
    if (!p) return;
    saveChosenFee(homeChainId, token, p.fee);
    void (async () => {
      try {
        // A ticked Solana is an external member: its program id (a key made here, kept in this browser until the deploy)
        // goes into the spec now, before any chain is on.
        const ext = [];
        const solanaWhy = p.evm.some(isSolanaDomain) ? solanaRouteProblem(hub.net, [homeChainId, ...p.evm.filter((d) => !isSolanaDomain(d))]) : null;
        if (solanaWhy) toast({ kind: "err", text: `Solana left out: ${solanaWhy}` });
        if (p.evm.some(isSolanaDomain) && !solanaWhy) {
          const keys = loadMemberKeys(hub.net, homeChainId, token) ?? newMemberKeys();
          saveMemberKeys(hub.net, homeChainId, token, keys);
          ext.push({ domain: SOLANA_WARP[hub.net].domain, router: programRouter((await loadKeys(keys)).program), gas: GAS_TO_SOLANA });
        }
        // A ticked Starknet is an external member too: its copy's address (fixed by the creator's Starknet account and the
        // EVM side of the route) goes into the spec now; the account deploys it first, in one multicall.
        const evm = [homeChainId, ...p.evm.filter((d) => !isSolanaDomain(d) && !isStarknetDomain(d))];
        if (snWhy) toast({ kind: "err", text: `Starknet left out: ${snWhy}` });
        let starknet: Rollout["starknet"];
        if (wantsSn && !snWhy && snAccount) {
          // the spec keeps the Arc token's name (the hub checks it); a Uni stock's COPY gets its S- names inside planCopy
          const plan = planCopy(hub.net, { home: homeChainId, homeToken: token, deployer: address, ...meta, evm }, snAccount);
          ext.push({ domain: STARKNET_WARP[hub.net].domain, router: starknetRouter(plan.address), gas: GAS_TO_STARKNET });
          starknet = { account: plan.account, nonce: plan.nonce };
        }
        const spec = buildSpec({ home: homeChainId, token, ...meta, deployer: address }, evm, ext, hub.chains.map((c) => c.domain));
        const r = { ...newRollout(spec, hub.net, Date.now(), dropStarknetPools(p.poolUsd)), ...(starknet ? { starknet } : {}) };
        saveRollout(r);
        setRollout(r);
        setOpen(true);
      } catch (e) {
        toast({ kind: "err", text: (e as Error).message });
      }
    })();
  }, [hub, meta, homeChainId, token, address, manager, toast, snAccount, handed]);

  // While the plan waits for the Starknet wallet, keep the pending choice fresh: it expires an hour after it was saved,
  // and the whole plan (every chain) would go with it.
  useEffect(() => {
    if (!needSn || !hub || !meta) return;
    const keep = () => void keepPendingFresh({ home: homeChainId, name: meta.name, symbol: meta.symbol });
    keep();
    const id = setInterval(keep, 5 * 60_000);
    return () => clearInterval(id);
  }, [needSn, hub, meta, homeChainId]);

  // The creator's on-chain route wins; else the creator's saved plan; else the safe on-chain route anyone deployed.
  const spec: RouteSpec | null = useMemo(
    () => (onchain?.byCreator ? onchain.spec : rollout ? specFromJson(rollout.spec) : onchain?.spec ?? null),
    [onchain, rollout?.spec], // eslint-disable-line react-hooks/exhaustive-deps -- reconcile/setStep keep the spec reference
  );

  const load = useCallback(async () => {
    if (!spec || !hub) return;
    const r = await readRoute(spec, hub, manager ? address : undefined).catch(() => null);
    if (!r) return;
    setSt(r);
    setRouters(Object.fromEntries(r.members.map((m) => [m.domain, m.router])));
    // each remote chain's own pool, priced in USD through its gas coin
    const reads = await Promise.all(r.members.filter((m) => m.domain !== spec.home && m.live).map(async (m) => {
      const c = hubChain(m.domain);
      const [read, nusd] = await Promise.all([readV2Pool(m.domain, m.router).catch(() => null), c ? nativeUsdOf(c.native) : Promise.resolve(null)]);
      return [m.domain, { read, usd: poolPriceUsd(read, nusd, spec.decimals) }] as const;
    }));
    const byChain = Object.fromEntries(reads);
    setPools(byChain);
    setRollout((ro) => {
      if (!ro) return ro;
      const seeded = Object.fromEntries(reads.map(([d, p]) => [d, p.read ? (p.read.pair ? p.read.tokenReserve > 0n : false) : null]));
      const held = Object.fromEntries(ro.steps.filter((s) => s.pool?.tokens).map((s) => {
        const bal = r.members.find((m) => m.domain === s.domain)?.balance;
        return [s.domain, bal == null ? null : bal >= BigInt(s.pool!.tokens!)];
      }));
      const next = reconcile(ro, Object.fromEntries(r.members.map((m) => [m.domain, m.live])), seeded, held);
      saveRollout(next);
      return next;
    });
  }, [spec, hub, address, manager]);
  useEffect(() => { void load(); const id = visibleInterval(() => void load(), 15_000); return () => clearInterval(id); }, [load]);

  useEffect(() => {
    // the home pool's price (the live quote API prices UniPad launches on every hub chain it knows by key)
    const key = hubChain(homeChainId)?.key;
    if (!key) return;
    fetch(withBase(`/api/live/conditions?quote=${token}&chain=${key}`)).then((r) => r.json()).then((d) => setHomeUsd(Number(d?.quote?.priceUsd) || 0)).catch(() => {});
  }, [homeChainId, token]);

  const member = (d: number) => st?.members.find((m) => m.domain === d);
  const live = (st?.members ?? []).filter((m) => m.live).map((m) => m.domain);
  const fromId = live.includes(from) ? from : live[0] ?? from;
  const toId = to && to !== fromId && live.includes(to) ? to : live.find((d) => d !== fromId) ?? 0;
  useEffect(() => {
    setFee(null);
    if (!routers || !live.includes(fromId) || !live.includes(toId) || fromId === toId) return;
    quoteMove(fromId, toId, routers[fromId]).then(setFee).catch(() => setFee(null));
  }, [fromId, toId, routers, live.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!hub || !spec || !meta || onchain === undefined) {
    // markets on other chains with no route on this network (testnets have no Hyperlane): their trade card alone
    if ((!hub || !spec) && oraclePoolsFor(homeChainId, token, marketList).length > 0) return <OracleTrade homeChainId={homeChainId} homeToken={token} symbol={meta?.symbol ?? ""} decimals={meta?.decimals ?? 18} />;
    return null;
  }
  const decimals = spec.decimals;
  const name = (d: number) => hubChain(d)?.name ?? `Chain ${d}`;
  const native = (d: number) => hubChain(d)?.native ?? "";
  const explorer = (d: number) => hubChain(d)?.explorer ?? "";
  const ro = rollout && specSalt(specFromJson(rollout.spec)) === specSalt(spec) ? rollout : null;
  const trusted = !onchain || onchain.byCreator || !!ro;
  const act = ro ? nextAction(ro) : null;
  const homeNotMine = !!act && act.kind === "route" && act.domain === spec.home && !!address && address.toLowerCase() !== spec.deployer.toLowerCase();
  // A Solana member must check out on chain before any EVM router enrolls its program (an unchecked program id could
  // mint copies with nothing locked behind them).
  const hasSolana = !!solanaMemberOf(spec);
  const hasStarknet = !!starknetMemberOf(spec);
  const solanaFirst = ((hasSolana && solOk !== true) || (hasStarknet && snOk !== true)) && !!act && act.kind === "route";
  const solanaTurn = !!act && !spec.evm.includes(act.domain);
  const extName = act && isStarknetDomain(act.domain) ? "Starknet" : hasStarknet && !hasSolana ? "Starknet" : "Solana";
  const saveRo = (f: (r: Rollout) => Rollout) => setRollout((r) => { if (!r) return r; const n = f(r); saveRollout(n); return n; });
  async function replanSolana() {
    if (!hub || !ro || !spec || live.length) return;
    const keys = newMemberKeys();
    saveMemberKeys(hub.net, homeChainId, token, keys);
    const program = (await loadKeys(keys)).program;
    const next = { ...spec, ext: spec.ext.map((m) => (isSolanaDomain(m.domain) ? { ...m, router: programRouter(program) } : m)) };
    const poolUsd = Object.fromEntries(ro.steps.filter((x) => x.pool).map((x) => [x.domain, x.pool!.usd]));
    const r = newRollout(next, hub.net, Date.now(), poolUsd);
    saveRollout(r);
    setRollout(r);
    setSolOk(null);
  }
  // a chain with an oracle pool trades AT the home price: one number everywhere (the quote's own price when the home
  // price feed doesn't know the token)
  const oracleChains = new Set(oraclePoolsFor(homeChainId, token, marketList).map((o) => o.chainId));
  const homePrice = homeUsd > 0 ? homeUsd : oracleUsd;
  const priceOn = (d: number) => (d === spec.home || oracleChains.has(d) ? homePrice : pools[d]?.usd ?? null);

  // ── the rollout, step after step until done, a wallet "no", or a move in flight ──
  async function waitDelivery(d: number, messageId: Hex) {
    const end = Date.now() + 30 * 60_000;
    while (Date.now() < end) {
      if (await deliveredOn(d, messageId).catch(() => false)) return true;
      await sleep(3_000);
    }
    return false;
  }

  async function runSetup() {
    if (!address || !spec || !hub || !routers || running.current) return;
    running.current = true;
    let cur: { domain: number; kind: string } | null = null;
    try {
      for (let guard = 0; guard < 40; guard++) {
        const r = loadRollout(hub.net, homeChainId, token);
        const a = r ? nextAction(r) : null;
        if (!r || !a) break;
        if (!r.spec.evm.includes(a.domain)) break; // a Solana step: the Solana card below runs it
        cur = a;
        const d = a.domain;
        // fresh chain reads every step (React state in this closure is from when the run started)
        const fresh = await readRoute(spec, hub, address);
        const fm = (x: number) => fresh.members.find((m) => m.domain === x);
        if (a.kind === "route") {
          if (hasSolana && solOk !== true) throw new Error("Turn on Solana first: no other chain enrolls its program before it checks out.");
          if (hasStarknet && snOk !== true) throw new Error("Turn on Starknet first: no other chain enrolls its copy before it checks out.");
          setBusy(`Turning on ${name(d)}…`);
          saveRo((x) => setStep(x, d, { state: "sending", error: undefined }));
          try {
            const tx = await deployMember(spec, hub, d, address);
            saveRo((x) => setStep(x, d, { state: "live", tx }));
          } catch (e) {
            // AlreadyDeployed = someone turned it on already: the chain says live, carry on
            if ((await readRoute(spec, hub, address).catch(() => null))?.members.find((m) => m.domain === d)?.live) {
              saveRo((x) => setStep(x, d, { state: "live", error: undefined }));
              continue;
            }
            saveRo((x) => setStep(x, d, { state: "failed", error: isRejection(e) ? "you declined it in the wallet" : explainTradeError(e) }));
            throw e;
          }
        } else if (a.kind === "move" || a.kind === "wait") {
          const step = r.steps.find((s) => s.domain === d)!;
          let msg = step.pool?.messageId as Hex | undefined;
          if (a.kind === "move") {
            if (!(homeUsd > 0)) throw new Error("No live home price yet to size the seed; try again in a moment.");
            const tokens = parseUnits((step.pool!.usd / homeUsd).toFixed(Math.min(decimals, 6)), decimals);
            const have = fm(spec.home)?.balance ?? 0n;
            if (have < tokens) throw new Error(`You need ${fmt(tokens, decimals)} $${spec.symbol} on ${name(spec.home)} to seed ${name(d)} (you have ${fmt(have, decimals)}). Buy more, then continue.`);
            if (fresh.maxWalletActive) throw new Error(`Seeding opens once the launch's max-wallet window ends on ${name(spec.home)}.`);
            setBusy(`Moving seed tokens to ${name(d)}…`);
            const m = await moveTokens({ spec, routers, from: spec.home, to: d, amount: tokens, account: address, recipient: toBytes32(address), onStage: setBusy });
            msg = (m.messageId ?? undefined) as Hex | undefined;
            saveRo((x) => setPool(x, d, { state: "moving", tokens: tokens.toString(), moveTx: m.hash, messageId: msg }));
          }
          setBusy(`Waiting for the seed tokens to arrive on ${name(d)}…`);
          if (!msg || !(await waitDelivery(d, msg))) throw new Error("The seed tokens are still on their way. They will arrive; continue then.");
          saveRo((x) => setPool(x, d, { state: "moved" }));
          await load();
        } else {
          const step = r.steps.find((s) => s.domain === d)!;
          const copy = routers[d];
          const bal = await readContract(wagmiConfig, { chainId: d, address: copy, abi: erc20Abi, functionName: "balanceOf", args: [address] });
          const want = BigInt(step.pool!.tokens ?? "0");
          const tokens = want > 0n && bal > want ? want : bal;
          if (tokens <= 0n) throw new Error(`No ${spec.symbol} on ${name(d)} to seed with.`);
          const nusd = await nativeUsdOf(native(d));
          if (!nusd || !(homeUsd > 0)) throw new Error("No live price to open the pool at; try again in a moment.");
          const nativeWei = nativeForPrice(tokens, decimals, homeUsd, nusd);
          const nbal = (await getBalance(wagmiConfig, { chainId: d, address })).value;
          if (nbal < nativeWei) throw new Error(`You need ${Number(formatUnits(nativeWei, 18)).toLocaleString("en-US", { maximumSignificantDigits: 4 })} ${native(d)} on ${name(d)} for its side of the pool.`);
          saveRo((x) => setPool(x, d, { state: "seeding", error: undefined }));
          const tx = await seedV2Pool({ chainId: d, token: copy, tokens, nativeWei, account: address, onStage: setBusy });
          saveRo((x) => setPool(x, d, { state: "seeded", seedTx: tx }));
          toast({ kind: "ok", text: `$${spec.symbol} now trades on ${name(d)}` });
        }
        await load();
      }
    } catch (e) {
      const msg = isRejection(e) ? "you declined it in the wallet" : (e as Error)?.message ?? explainTradeError(e);
      // a move in flight stays "moving" (it will still arrive); anything else is marked failed with the reason
      const c = cur;
      const inFlight = c ? loadRollout(hub.net, homeChainId, token)?.steps.find((x) => x.domain === c.domain)?.pool?.state === "moving" : false;
      if (c && (c.kind === "move" || c.kind === "seed") && !inFlight) saveRo((x) => setPool(x, c.domain, { state: "failed", error: msg }));
      if (!isRejection(e)) toast({ kind: "err", text: msg });
    } finally {
      running.current = false;
      setBusy("");
      void load();
    }
  }

  const raw = (() => { try { return amount.trim() ? parseUnits(amount.trim(), decimals) : 0n; } catch { return 0n; } })();
  const bal = member(fromId)?.balance ?? null;
  const maxWalletBlock = fromId === spec.home && !!st?.maxWalletActive;

  async function send() {
    if (!address || !routers || !spec || raw <= 0n || !toId) return;
    setBusy("send");
    try {
      const r = await moveTokens({ spec, routers, from: fromId, to: toId, amount: raw, account: address, recipient: toBytes32(address), onStage: setBusy });
      const p: Pending = { id: r.hash, to: toId, amount: amount.trim(), messageId: r.messageId, state: "transit" };
      setPending((x) => [p, ...x].slice(0, 5));
      setAmount("");
      void load();
      if (r.messageId) void waitDelivery(p.to, r.messageId).then((ok) => {
        setPending((x) => x.map((y) => (y.id === p.id ? { ...y, state: ok ? "done" : "slow" } : y)));
        if (ok) { toast({ kind: "ok", text: `${p.amount} $${spec.symbol} arrived on ${name(p.to)}` }); void load(); }
      });
    } catch (e) {
      if (!isRejection(e)) toast({ kind: "err", text: explainTradeError(e) });
    } finally { setBusy(""); }
  }

  const weak = weakestLink(spec);
  const hubMissing = spec.evm.filter((d) => member(d)?.hub === false);
  const tradeOn = live.filter((d) => d === spec.home || oracleChains.has(d) || pools[d]?.read?.pair);

  return (
    <div className="space-y-2" data-testid="multichain-panel">
      {/* PUBLIC: the same token, its price and pool on each chain */}
      {tradeOn.length > 1 && (
        <div className="glass p-3">
          <div className="mb-1.5 flex items-center justify-between text-[11px]">
            <span className="font-semibold">Trades on {tradeOn.length} chains</span>
            <span className="text-mut">same token, one supply</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {tradeOn.map((d) => {
              const pair = d === spec.home || oracleChains.has(d) ? null : pools[d]?.read?.pair;
              const href = d === spec.home ? undefined : pair ? `${explorer(d)}/address/${pair}` : undefined;
              const body = (<><span className="text-mut">{name(d)}</span> <span className="font-mono text-fg">{fmtPrice(priceOn(d))}</span></>);
              return href
                ? <a key={d} href={href} target="_blank" rel="noreferrer" className="chip text-[11px]" title={`${name(d)} pool`}>{body} ↗</a>
                : <span key={d} className="chip border-acc/30 text-[11px]" title="This page trades here">{body}</span>;
            })}
          </div>
          <p className="mt-1.5 text-[10px] text-mut">
            {oracleChains.size > 0
              ? `One price on every chain: trades elsewhere fill at the ${name(spec.home)} price and land on ${name(spec.home)} within seconds.`
              : "Each chain has its own pool; arbitrage keeps the prices together (about 1-2%)."} The supply is anchored on {name(spec.home)}: what exists elsewhere is locked there 1:1.
          </p>
        </div>
      )}

      {/* PUBLIC: buy and sell on the wallet's chain at the home price (UniOraclePool) */}
      {oracleChains.size > 0 && <OracleTrade homeChainId={homeChainId} homeToken={token} symbol={spec.symbol} decimals={decimals} onPrice={setOracleUsd} />}

      {/* PUBLIC: a Solana member, checked on chain; the creator sets it up here first */}
      {hasSolana && (
        <div className="glass p-3">
          <SolanaMember spec={spec} homeChainId={homeChainId} token={token} routers={routers} live={live} evmAddress={address} manager={manager} onVerified={setSolOk}
            rollout={ro} saveRo={saveRo} locked={st?.locked ?? null} onReplan={replanSolana} />
        </div>
      )}

      {/* PUBLIC: a Starknet member, checked on chain; the creator sets it up here first */}
      {hasStarknet && (
        <div className="glass p-3">
          <StarknetMember spec={spec} homeChainId={homeChainId} routers={routers} live={live} evmAddress={address} manager={manager} onVerified={setSnOk}
            rollout={ro} saveRo={saveRo} locked={st?.locked ?? null} />
        </div>
      )}
      {needSn && manager && (
        <div className="glass space-y-2 p-3 text-[11px]">
          <p>Your plan includes Starknet. Connect the Starknet wallet that will set it up: its account deploys the token&apos;s Starknet copy.</p>
          <StarknetConnect compact />
        </div>
      )}

      {/* CREATOR / OWNER: setup and moves */}
      {manager && lzBlocked === false && (
        <div className="glass space-y-3 p-4">
          <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-center justify-between" aria-expanded={open}>
            <span className="font-display text-sm font-bold">Manage chains</span>
            <span className="text-[10px] text-mut">{ro ? (status(ro) === "done" ? "all set" : "setup in progress") : `${live.length} live`} {open ? "▴" : "▾"}</span>
          </button>
          {open && (<>
            {!trusted && <p className="text-[11px] text-warn">This route was set up by someone other than the token&apos;s creator. Every chain in it is still an ownerless UniPad router.</p>}
            {onchain && onchain.others > 0 && <p className="text-[11px] text-mut">{onchain.others} other route{onchain.others > 1 ? "s" : ""} exist for this token; only this one is shown.</p>}

            {ro && (
              <div className="rounded-lg border border-acc/20 bg-acc/[0.04] p-2 text-[11px]" aria-live="polite">
                <div className="mb-1 font-semibold">Setup: {ro.steps.filter((s) => s.state === "live" && (!s.pool || s.pool.state === "seeded" || s.pool.state === "skipped")).length} of {ro.steps.length} chains ready</div>
                <ol className="space-y-0.5">
                  {ro.steps.map((s) => (
                    <li key={s.domain}>
                      <span className="text-fg">{name(s.domain)}</span> <span className="text-mut">- {stepLabel(s, s.domain === spec.home)}{s.pool ? `; ${poolLabel(s.pool)}` : ""}</span>
                    </li>
                  ))}
                </ol>
                {act && (
                  <button type="button" className="btn-primary mt-2 w-full" onClick={() => void runSetup()}
                    disabled={!address || !!busy || homeNotMine || solanaFirst || solanaTurn || member(act.domain)?.hub === false || !walletKnows(act.domain)}>
                    {busy || (homeNotMine ? `Only the creator can turn on ${name(act.domain)}` : solanaTurn ? `Next step: in the ${extName} card (above)` : solanaFirst ? `Turn on ${extName} first (above)` : status(ro) === "not-started" ? "Start setup (one signature per step)" : "Continue setup")}
                  </button>
                )}
                {hubMissing.length > 0 && <p className="mt-1 text-mut">UniPad has not put its hub on {hubMissing.map(name).join(", ")} yet; those chains wait until it does.</p>}
                {ro.steps.some((s) => s.pool && !v2DexFor(s.domain)) && <p className="mt-1 text-mut">Some chains have no v2 DEX known: they hold the token without a pool.</p>}
              </div>
            )}

            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {spec.evm.map((d) => {
                const m = member(d);
                return (
                  <div key={d} className="rounded-lg border border-white/[0.07] bg-black/20 px-2 py-1.5">
                    <div className="truncate text-[11px] text-mut">{name(d)}{d === spec.home ? " · home" : ""}</div>
                    <div className="font-mono text-[13px] text-fg">{fmt(m?.balance, decimals)}</div>
                    {m?.live ? (
                      <a href={`${explorer(d)}/address/${d === spec.home ? token : m.router}`} target="_blank" rel="noreferrer" className="text-[10px] text-up">live ↗</a>
                    ) : <span className="text-[10px] text-mut">{!walletKnows(d) ? "not in this build" : m?.hub === false ? "hub not deployed" : "not on yet"}</span>}
                  </div>
                );
              })}
            </div>

            {live.length >= 2 && (<>
              <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5">
                <select aria-label="From chain" value={fromId} onChange={(e) => setFrom(Number(e.target.value))} className="input py-1.5 text-xs">
                  {live.map((d) => <option key={d} value={d}>{name(d)}</option>)}
                </select>
                <button type="button" aria-label="Swap direction" onClick={() => { const f = fromId; setFrom(toId); setTo(f); }} className="btn-ghost btn-sm px-2">⇄</button>
                <select aria-label="To chain" value={toId} onChange={(e) => setTo(Number(e.target.value))} className="input py-1.5 text-xs">
                  {live.filter((d) => d !== fromId).map((d) => <option key={d} value={d}>{name(d)}</option>)}
                </select>
              </div>
              <div className="flex gap-1.5">
                <input className="input flex-1 font-mono" inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={`${spec.symbol} to move`} />
                <button type="button" disabled={!bal} onClick={() => bal && setAmount(unitsToInput(bal, decimals))} className="btn-ghost btn-sm px-3 text-[12px] disabled:opacity-40">Max</button>
              </div>
              <div className="flex justify-between text-[11px] text-mut">
                <span>Delivery gas</span>
                <span className="font-mono">{fee === null ? "-" : `≈ ${Number(formatUnits(fee, 18)).toLocaleString("en-US", { maximumFractionDigits: 5 })} ${native(fromId)}`}</span>
              </div>
              {maxWalletBlock && <p className="text-[11px] text-mut">Moving off {name(spec.home)} opens once this launch&apos;s max-wallet window ends.</p>}
              <button type="button" className="btn-primary w-full" onClick={() => void send()}
                disabled={!address || raw <= 0n || (bal !== null && raw > bal) || !!busy || maxWalletBlock || !toId || !live.includes(fromId)}>
                {busy === "send" ? "Sending…" : `Move to ${name(toId)}`}
              </button>
              {pending.map((p) => (
                <div key={p.id} className="flex items-center justify-between text-[11px]">
                  <span className="text-mut">{p.amount} → {name(p.to)}</span>
                  {p.messageId ? (
                    <a href={`https://explorer.hyperlane.xyz/message/${p.messageId}`} target="_blank" rel="noreferrer" className={p.state === "done" ? "text-up" : "text-acc"}>
                      {p.state === "done" ? "arrived ✓" : p.state === "slow" ? "still on its way ↗" : "on its way… ↗"}
                    </a>
                  ) : <span className="text-mut">sent</span>}
                </div>
              ))}
            </>)}

            <p className="text-[10px] leading-relaxed text-mut">
              Locked 1:1 on {name(spec.home)}, minted on arrival elsewhere{st?.locked ? ` (${fmt(st.locked, decimals)} locked now)` : ""}. The routes have no owner; you own each pool&apos;s LP.
              Moves are secured by Hyperlane&apos;s validators (weakest here: {name(weak?.domain ?? 0)}, {weak?.m}-of-{weak?.n}).{spec.home === 5042 ? " Tokens held off Arc don't earn Arc dividends." : ""}
            </p>
          </>)}
        </div>
      )}
    </div>
  );
}
