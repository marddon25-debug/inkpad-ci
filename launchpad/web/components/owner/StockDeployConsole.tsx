"use client";
// STARKPad stock route B, "Day 1" deploy from the owner's own browser wallets (/owner/stocks-deploy; owner decision
// 2026-12-11: "for deployment, better give me to do it from web"). A strict wizard: one transaction at a time, each
// shown in full (chain, signer, target, calldata, decoded arguments) and estimated before it can be signed; after each,
// the success receipt, then the same read-only checks the CLI runs (sn-verify, forge `check` ported, routeb-go
// `check`, web-config). Nothing advances on red. The page never asks for or stores a private key or a seed and signs
// nothing by itself. Visible only to the STARKPad owner's Starknet account (V2.platformRecipient).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { getAccount } from "wagmi/actions";
import { getAddress, isAddress, keccak256, parseAbi, type Address, type Hex, type PublicClient } from "viem";
/** The longest one full chain read may hold the page (cold pass, both chains). */
const READ_WATCHDOG_MS = 150_000;
/** "1 d 23 h 05 min", "12 min", "now". */
const countdown = (ms: number) => {
  if (ms <= 0) return "now";
  const m = Math.floor(ms / 60_000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  return d ? `${d} d ${h} h ${String(mm).padStart(2, "0")} min` : h ? `${h} h ${String(mm).padStart(2, "0")} min` : `${Math.max(1, mm)} min`;
};
/** A wallet's own event (wagmi's injected connector: provider "connect" → onConnect → eth_accounts) rejected with a
 *  plain error object ({ code, message }): nothing in the library catches it, so it surfaced as an uncaught exception.
 *  The connect state comes from the wallet anyway; it is logged once as a warning instead. */
const isWalletEventRejection = (r: unknown) => !!r && typeof r === "object" && !(r instanceof Error) && typeof (r as { code?: unknown }).code === "number";
const OWNER_ABI = parseAbi(["function owner() view returns (address)"]);
import { wagmiConfig } from "@/lib/wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureStarknetMainnet, executeStarknet } from "@/lib/client/communityWallets";
import { walletError } from "@/lib/client/walletError";
import { V2 } from "@/lib/starknet/v2";
import { sameAddress } from "@/lib/starknet/encode";
import { STOCK_DEPLOY_FORK } from "@/lib/stockDeploy/flag";
import { seedKnown, snOwnerFor, snWalletNote, provenKey, rememberProven, reconcileProven, sanitizeProven, RELAY_OWNER_MIN_WEI, ownerInput, stepList, validateInputs, canSign, verifyArtifacts, buildTx, deriveState, mayBroadcast, sanitizeRecord, planFor, SN_MAINNET, CREATE2_DEPLOYER, snBatchIds, buildSnBatch, planAccountFact, provenPlanDeployer } from "@/lib/stockDeploy/machine.mjs";
import { capacityFromAmountOut, kyberQuoteUrl, routeCommand, capacityLabel, CHAIN_ID, DAY1_USD } from "@/lib/stockDeploy/rhRoute.mjs";
import {
  RH_PUBLIC_RPCS, rhClient, gatherFacts, create2DeployerReady, estimateEvm, explainRefusal, sendEvm, walletChainId, walletNodeMatches, switchToRobinhood, waitSn, planSnChunks, checkPlanOnChain, routeCandidate, relayCandidate,
  type Artifacts, type Derived, type Eip1193, type Env, type Fact, type Line,
} from "@/lib/stockDeploy/io";

const KEEPER_CMD = `SECRETS=$(ls -d ~/*-selfhost)/secrets.env; K=$(cast wallet new --json); printf 'STOCK_ROUTE_B_KEEPER_KEY=%s\\nSTARKNET_STOCK_ROUTE_B=1\\n' "$(echo "$K" | jq -r '.[0].private_key')" >> "$SECRETS"; echo "KEEPER=$(echo "$K" | jq -r '.[0].address')"; unset K`;
type Rec = ReturnType<typeof sanitizeRecord>;
type Inputs = { owner: string; guardian: string; pauser: string; relayOwner: string; keeper: string; feeRecipient: string; snOwner: string };

function readEnvFromUrl(): { env: Omit<Env, "artifacts">; error?: string } {
  const q = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();
  if (q.get("fork") !== "1") return { env: { fork: false, rhRpcs: RH_PUBLIC_RPCS, snRpc: null } };
  if (!STOCK_DEPLOY_FORK) return { env: { fork: false, rhRpcs: RH_PUBLIC_RPCS, snRpc: null }, error: "?fork=1 is ignored: this build has no NEXT_PUBLIC_STOCK_DEPLOY_FORK. Using MAINNET." };
  const rh = q.get("rh") ?? "", sn = q.get("sn") ?? "";
  const okUrl = (u: string) => /^https?:\/\/[^\s]+$/.test(u);
  if (!okUrl(rh) || !okUrl(sn)) return { env: { fork: true, rhRpcs: [], snRpc: null }, error: "fork mode needs ?fork=1&rh=<anvil URL>&sn=<devnet URL>" };
  return { env: { fork: true, rhRpcs: [rh], snRpc: sn } };
}
const recKey = (fork: boolean) => `starkpad:stocks-deploy:v1:${fork ? "fork" : "mainnet"}`;
const loadRec = (fork: boolean): Rec => { try { return sanitizeRecord(JSON.parse(localStorage.getItem(recKey(fork)) ?? "null")); } catch { return sanitizeRecord(null); } };
const fmtEth = (wei: bigint) => `${(Number(wei) / 1e18).toFixed(8)} ETH`;
const evmProvider = async (): Promise<Eip1193 | null> => { const c = getAccount(wagmiConfig).connector; return c ? ((await c.getProvider()) as Eip1193) : null; };

function Lines({ lines }: { lines?: Line[] }) {
  if (!lines?.length) return null;
  return (
    <ul className="mt-2 space-y-0.5 font-mono text-[11px]">
      {lines.map((l, i) => (
        <li key={i} className={l.ok === false ? "text-danger" : l.ok ? "text-up" : "text-mut"}>{l.ok === null ? "      " : l.ok ? "  ok  " : "  FAIL"} {l.what}{l.extra ? `  (${l.extra})` : ""}</li>
      ))}
    </ul>
  );
}
function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return <button type="button" className="btn-ghost btn-sm" onClick={() => { navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }); }}>{done ? "Copied" : label}</button>;
}

export function StockDeployConsole() {
  const parsed = useMemo(readEnvFromUrl, []);
  const fork = parsed.env.fork;
  const { address: evmAddr } = useAccount();
  const { conn: snConn, address: snAddr } = useStarknetWallet();
  const [A, setA] = useState<Artifacts | null>(null);
  const [artErr, setArtErr] = useState<string[]>([]);
  const [rec, setRec] = useState<Rec>(() => sanitizeRecord(null));
  const [form, setForm] = useState({ guardian: "", pauser: "", relayOwner: "", keeper: "", feeRecipient: "" });
  const [plan, setPlan] = useState<any | null>(null);
  const [planCheck, setPlanCheck] = useState<{ refuse?: string; deployed?: Set<string>; at?: string } | null>(null);
  const [estimate, setEstimate] = useState<{ gas: bigint; at: number; price: bigint; size: number } | { refused: string } | null>(null);
  const [derived, setDerived] = useState<Derived | null>(null);
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [prices, setPrices] = useState<Record<string, { cap: bigint; amountOut: string; at: number }>>({});
  const [relayBal, setRelayBal] = useState<bigint | null>(null);
  // steps already proven on chain in this browser, for this route + plan + inputs (machine.mjs provenKey)
  const [proven, setProven] = useState<Record<string, Fact>>({});
  const [batch, setBatch] = useState<{ ids: string[]; chunks: string[][]; fees: bigint[] } | null>(null);
  const [txEst, setTxEst] = useState<{ step: string; gas: bigint; limit: bigint; price: bigint } | { step: string; refused: string } | null>(null);
  const [wallet, setWallet] = useState<{ chainId: number | null; nodeOk: boolean | null; snChain: string | null }>({ chainId: null, nodeOk: null, snChain: null });
  const [manualRoute, setManualRoute] = useState("");
  const [manualRelayBlock, setManualRelayBlock] = useState("");
  // the route's owner, read from the route itself once it exists (2026-12-13: switching the wallet to the relay owner
  // for relay-deploy made the relay owner "the owner", so every input check failed and the relay steps were unreachable)
  const [routeOwner, setRouteOwner] = useState<{ route: string; owner: string } | null>(null);

  const env: Env | null = A && !(parsed.error && fork) ? { ...parsed.env, artifacts: A } : null;
  const client = useMemo<PublicClient | null>(() => (env && env.rhRpcs.length ? rhClient(env.rhRpcs) : null), [env?.rhRpcs.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  // the build artifacts load only on this page, and are re-hashed before anything is offered
  useEffect(() => {
    import("@/lib/generated/stockDeployArtifacts.json").then((m) => {
      const a = (m.default ?? m) as Artifacts;
      setArtErr(verifyArtifacts(a));
      setA(a);
    });
    // mainnet: a record without a route (storage cleared, another browser or site) finds the live deployment again,
    // instead of predicting a fresh route from empty role fields (2026-12-14: 0xd7ec… "estimate REFUSED", all blocked)
    const r = fork ? loadRec(fork) : seedKnown(loadRec(fork));
    if (!fork) { try { localStorage.setItem(recKey(fork), JSON.stringify(r)); } catch { /* private mode */ } }
    setRec(r);
    setForm((f) => ({ ...f, ...r.inputs }));
  }, [fork]);
  const save = useCallback((f: (r: Rec) => Rec) => setRec((cur) => { const n = sanitizeRecord(f(cur)); try { localStorage.setItem(recKey(fork), JSON.stringify(n)); } catch { /* private mode */ } return n; }), [fork]);
  // the first render's empty form must not overwrite the saved roles before they load (the form is all "" until then)
  useEffect(() => { if (Object.values(form).some(Boolean)) save((r) => ({ ...r, inputs: { ...form } })); }, [form, save]);

  // Before the route exists the owner is the connected wallet (it signs the deploy). After, it is the route's own
  // owner() on chain: switching the wallet (relay owner, another account) never changes it.
  useEffect(() => {
    if (!rec.route || !client) { setRouteOwner(null); return; }
    let live = true;
    const read = (k: number): void => {
      client.readContract({ address: rec.route as Address, abi: OWNER_ABI, functionName: "owner" })
        .then((o) => { if (live) setRouteOwner({ route: rec.route as string, owner: getAddress(o as string) }); })
        .catch(() => { if (live && k < 5) setTimeout(() => read(k + 1), 2000 * (k + 1)); });
    };
    read(0);
    return () => { live = false; };
  }, [rec.route, client]);
  const ownerAddr = ownerInput(rec.route, routeOwner, evmAddr);
  // the Starknet owner account is pinned (recorded plan deployer, else the STARKPad owner): another or no Starknet wallet
  // never changes the plan, so it never sends the walk back; only Starknet signatures need that exact account
  const snOwner = snOwnerFor({ planDeployer: rec.planDeployer, ownerAccount: V2.platformRecipient, connected: snAddr, fork });
  const snNote = snWalletNote(snOwner, snAddr);
  const inputs: Inputs = { ...form, owner: ownerAddr, snOwner };
  const pkey = useMemo(() => (plan ? provenKey({ fork, route: plan.route, plan, inputs }) : null),
    [fork, plan, inputs.owner, inputs.guardian, inputs.pauser, inputs.feeRecipient, inputs.keeper, inputs.relayOwner]); // eslint-disable-line react-hooks/exhaustive-deps
  const readProven = (k: string | null): { facts: Record<string, Fact>; planCheck?: { at: string; deployed: string[] } } => {
    if (!k) return { facts: {} };
    try { const j = JSON.parse(localStorage.getItem(k) ?? "null"); const pc = j?.planCheck; return { facts: sanitizeProven(j?.facts) as Record<string, Fact>, ...(pc && typeof pc.at === "string" && Array.isArray(pc.deployed) ? { planCheck: { at: pc.at, deployed: pc.deployed.filter((x: unknown) => typeof x === "string") } } : {}) }; } catch { return { facts: {} }; }
  };
  const writeProven = (k: string | null, facts: Record<string, Fact>, planCheckMeta?: { at: string; deployed: string[] }) => {
    if (!k) return;
    try { const cur = readProven(k); localStorage.setItem(k, JSON.stringify({ facts: sanitizeProven(facts), planCheck: planCheckMeta ?? cur.planCheck ?? null })); } catch { /* private mode */ }
  };
  useEffect(() => { setProven(readProven(pkey).facts); }, [pkey]); // eslint-disable-line react-hooks/exhaustive-deps
  const problems = validateInputs(inputs);
  const isStarkpadOwner = !!snAddr && sameAddress(snAddr, V2.platformRecipient);
  // the owner already deployed from this browser (its plan account is the STARKPad owner): switching the Starknet wallet
  // must not hide the page mid-deploy; every Starknet signature still needs the owner account (canSign)
  const visible = fork || isStarkpadOwner || (!!rec.planDeployer && sameAddress(rec.planDeployer, V2.platformRecipient));

  const route = routeCandidate({ env: env!, inputs, record: rec, plan, planCheck, estimate: null });
  // the plan follows the route (the same generator as sn-deploy-plan.mjs) and the local record's L5 rule
  useEffect(() => {
    if (!A || !route || !snOwner || problems.length) { setPlan(null); setPlanCheck(null); return; }
    const p = planFor(inputs, route, A, rec.salt ?? undefined);
    setPlan(p);
  }, [A, route, snOwner, rec.salt, problems.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // one generation per read: a read that outlives the watchdog is ignored when it finally answers
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setClock(Date.now()), 30_000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const h = (e: PromiseRejectionEvent) => { if (isWalletEventRejection(e.reason)) { e.preventDefault(); console.warn("[stock-deploy] wallet event rejected:", (e.reason as { code: number; message?: string }).code, (e.reason as { message?: string }).message ?? ""); } };
    window.addEventListener("unhandledrejection", h);
    return () => window.removeEventListener("unhandledrejection", h);
  }, []);
  const readGen = useRef(0);
  const [readSince, setReadSince] = useState(0), [tick, setTick] = useState(0);
  useEffect(() => { if (!reading) return; const t = setInterval(() => setTick(Date.now()), 1000); return () => clearInterval(t); }, [reading]);
  const inFlight = useRef(false), again = useRef(false);
  const refreshRef = useRef<null | (() => Promise<void>)>(null);
  const refresh = useCallback(async () => {
    // inputs not complete (a wallet dropped): forget the last reads, so no stale line from another account stays up
    if (problems.length) { setDerived(null); return; }
    if (!env || !client) return;
    // one read at a time: a trigger while one runs queues exactly one more (a stream of triggers used to supersede
    // every read before it finished, so "Reading…" never cleared and no watchdog counted)
    if (inFlight.current) { again.current = true; return; }
    inFlight.current = true;
    setReading(true); setReadSince(Date.now());
    const gen = ++readGen.current;
    // a rebuilt plan object loses the collision stamp the final check requires: put the check's result back on it
    if (plan && planCheck?.at && !planCheck.refuse && !plan.collisionCheck) plan.collisionCheck = planCheck.at;
    // show and remember each fact as it lands (a watchdog stop keeps everything already read)
    // the cache straight from storage, not only the state: on load the first read starts in the same render that loads
    // the cache into state, so it saw {} and re-read both chains cold (~140 s) while the cached read waited behind it
    const base: Record<string, Fact> = { ...readProven(pkey).facts, ...proven };
    let mem = base;
    const keep = (d: Derived) => {
      if (gen !== readGen.current) return;
      setDerived({ ...d, facts: { ...d.facts } });
      const np = rememberProven(mem, d.facts, new Date().toISOString()) as Record<string, Fact>;
      if (Object.keys(np).length !== Object.keys(mem).length) { mem = np; writeProven(pkey, np); }
    };
    try {
      // watchdog: a read never holds the page longer than READ_WATCHDOG_MS (each request has its own timeout too)
      const d = await Promise.race([
        gatherFacts({ env, inputs, record: rec, plan, planCheck, estimate: estimate && "gas" in estimate ? estimate : estimate, manualRelayBlock: manualRelayBlock ? Number(manualRelayBlock) : null, proven: base, onProgress: keep }, client),
        new Promise<never>((_, no) => setTimeout(() => no(new Error(`no full answer in ${READ_WATCHDOG_MS / 1000} s (a node is slow): press "Read the chains again"`)), READ_WATCHDOG_MS)),
      ]);
      if (gen !== readGen.current) return;
      keep(d);
    } catch (e) { if (gen === readGen.current) setErr(`chain read failed: ${(e as Error).message?.slice(0, 200)}`); } finally {
      // only the newest read owns the state (a forced re-read replaces one stuck in flight; the watchdog ends it)
      if (Object.keys(mem).length !== Object.keys(proven).length) setProven(mem); // what this read proved (also from storage), even when the watchdog stopped it
      if (gen === readGen.current) {
        inFlight.current = false; setReading(false);
        if (again.current) { again.current = false; setTimeout(() => void refreshRef.current?.(), 0); }
      }
    }
    const p = await evmProvider();
    if (p) setWallet((w) => ({ ...w, chainId: null, nodeOk: null }));
    if (p) { const id = await walletChainId(p).catch(() => null); setWallet((w) => ({ ...w, chainId: id })); if (id === CHAIN_ID) { const n = await walletNodeMatches(p, client); setWallet((w) => ({ ...w, nodeOk: n })); } }
    if (snConn) { const ok = await ensureStarknetMainnet(snConn).then(() => true).catch(() => false); setWallet((w) => ({ ...w, snChain: ok ? SN_MAINNET : null })); }
  }, [env, client, problems.length, inputs.owner, inputs.snOwner, rec, plan, planCheck, estimate, manualRelayBlock, snConn, proven, pkey]); // eslint-disable-line react-hooks/exhaustive-deps
  refreshRef.current = refresh;
  // a plan already checked for this route in this browser is re-checked on load (read-only), so a reload resumes
  useEffect(() => {
    if (!plan || planCheck || !rec.planRoute || !route || rec.planRoute !== route || busy) return;
    // the collision check already passed for this exact plan in this browser: reuse it (it only guards the FIRST signing;
    // every deployed address is re-proven by the sn-* steps anyway)
    const cached = readProven(pkey).planCheck;
    if (cached) { plan.collisionCheck = cached.at; setPlanCheck({ deployed: new Set(cached.deployed), at: cached.at }); return; }
    doPlan();
  }, [plan, pkey]); // eslint-disable-line react-hooks/exhaustive-deps
  // re-read the chains the moment a sent transaction resolves (2026-12-13: a confirmed Starknet step kept showing
  // "waiting for the success receipt" until "Read the chains again" was pressed, because nothing re-read the chain)
  const sentKey = Object.entries(rec.sent).map(([k, v]) => `${k}:${v.status}`).join(",");
  useEffect(() => { void refresh(); }, [A, evmAddr, snAddr, rec.route, rec.relay, plan, planCheck, estimate, sentKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // a confirmed step the last read didn't see yet (a node that was down or rate-limited): read again every 10 s until it does
  // relay-deploy waits for the relay owner's ETH: one cheap balance read every 10 s, and a full re-read once it is there
  const waitingFunds = derived?.facts?.["relay-deploy"]?.wait === true && !rec.sent["relay-deploy"] && isAddress(form.relayOwner);
  useEffect(() => {
    if (!waitingFunds || !client) return;
    let live = true;
    const tick = async () => {
      const b = await client.getBalance({ address: form.relayOwner as Address }).catch(() => null);
      if (!live) return;
      setRelayBal(b);
      if (b !== null && b >= RELAY_OWNER_MIN_WEI && !reading) void refresh();
    };
    void tick();
    const t = setInterval(tick, 10_000);
    return () => { live = false; clearInterval(t); };
  }, [waitingFunds, client, form.relayOwner, reading, refresh]);
  // the background re-check of remembered steps: one full read every 15 min while nothing else happens; a remembered step
  // is dropped only on a definitive red (machine.mjs reconcileProven), never on a failed read
  useEffect(() => {
    if (!env || !client || !Object.keys(proven).length) return;
    let live = true;
    const t = setInterval(async () => {
      if (reading || busy || problems.length) return;
      const full = await gatherFacts({ env, inputs, record: rec, plan, planCheck, estimate: null, manualRelayBlock: manualRelayBlock ? Number(manualRelayBlock) : null, proven: {} }, client).catch(() => null);
      if (!live || !full) return;
      const { proven: np, dropped } = reconcileProven(proven, full.facts) as { proven: Record<string, Fact>; dropped: string[] };
      if (dropped.length) { setProven(np); writeProven(pkey, np); setErr(`re-checked on chain: ${dropped.join(", ")} no longer green`); void refresh(); }
    }, 15 * 60_000);
    return () => { live = false; clearInterval(t); };
  }, [env, client, proven, pkey, reading, busy, problems.length, rec, plan, planCheck, manualRelayBlock, refresh]); // eslint-disable-line react-hooks/exhaustive-deps
  // ...and a check that could not read everything just now (rate-limited RPC) is read again the same way
  const confirmedUnseen = Object.entries(rec.sent).some(([id, s]) => s.status === "ok" && !derived?.facts?.[id]?.done) || Object.values(derived?.facts ?? {}).some((x) => x?.retry);
  useEffect(() => {
    if (!confirmedUnseen) return;
    const t = setInterval(() => { if (!reading) void refresh(); }, 10_000);
    return () => clearInterval(t);
  }, [confirmedUnseen, reading, refresh]);

  // the remembered steps first, then this read's facts over them: on load the page starts on the right step instead of
  // showing a stale "Now" (2026-12-14: "deploy RhKeeperRelay … confirmed: reading the chain" for ~5 s) until a read lands
  const knownFacts = { ...proven, ...(derived?.facts ?? {}) };
  const state = deriveState({ inputs, facts: knownFacts, record: rec, artifactsOk: !!A && artErr.length === 0 });
  const nothingKnown = !derived && Object.keys(proven).length === 0;
  // steps 1–36 (route, Starknet side, Day 1 routes, keeper, relay) done: the setup section folds away
  const setupDone = state.steps.find((s) => s.id === "relay-keeper")?.status === "done";
  // the cap raises: both unlock times (USDG and SPY) with a countdown
  const unlocks = (["USDG", "SPY"] as const).map((t) => ({ t, at: (knownFacts[`apply-${t}`] as Fact | undefined)?.unlockAt ?? null })).filter((u) => u.at);
  const cur = state.steps.find((s) => s.id === state.current) ?? null;
  const f = derived ? { ...derived.f, plan, caps: { USDG: capacityFromAmountOut("USDG", null, DAY1_USD), ...Object.fromEntries(Object.entries(prices).map(([t, p]) => [t, p.cap])) } } : null; // owner 2026-12-13: $250,000 per hour

  async function run(label: string, fn: () => Promise<void>) {
    setErr(""); setBusy(label);
    try { await fn(); } catch (e) {
      // the full text, always: a short friendly line first when there is one, then the wallet's / node's own words
      const full = String((e as Error)?.message ?? e), friendly = walletError(e);
      setErr(friendly && friendly !== full && !full.startsWith(friendly) ? `${friendly} (full text: ${full})` : full);
    } finally { setBusy(""); }
  }

  // ── read-only steps ──
  const doEstimate = () => run("Asking the node…", async () => {
    const tx: any = buildTx("deploy", inputs, {}, A!);
    if (!(await create2DeployerReady(client!))) { setEstimate({ refused: `the CREATE2 deployer ${CREATE2_DEPLOYER} has no code on this node: the route cannot be created this way. Do not deploy.` }); return; }
    try {
      const e = await estimateEvm(client!, { from: tx.from as Address, to: tx.to as Address, data: tx.data as Hex, value: 0n });
      setEstimate({ gas: e.gas, price: e.price, at: Date.now(), size: (tx.initcode.length - 2) / 2 });
    } catch (e) { setEstimate({ refused: `REFUSED by the node: ${explainRefusal(e, (tx.initcode.length - 2) / 2)}. Do not deploy.` }); }
  });
  // the plan's account, proven once its SnRhIsm is on chain at the plan's address: kept, so another account is refused
  useEffect(() => {
    const d = provenPlanDeployer(plan, derived?.facts);
    if (d && !rec.planDeployer) save((x) => ({ ...x, planDeployer: d }));
  }, [derived]); // eslint-disable-line react-hooks/exhaustive-deps
  const doPlan = () => run("Reading Starknet…", async () => {
    // the collision check only READS Starknet: it needs no wallet, the plan's account is pinned (snOwnerFor)
    if (!plan) { setErr("no plan yet: the route or the Starknet owner account is not known"); return; }
    const acct = planAccountFact(rec.planDeployer, snOwner);
    if (acct) { setErr(acct.reason ?? "the plan's Starknet account is not the owner account"); return; }
    if (rec.planRoute && route && rec.planRoute !== route && !rec.salt) {
      setPlanCheck({ refuse: `this browser already planned (and may have signed) the Starknet side for route ${rec.planRoute} with the same deployer and salt. The S- addresses do not depend on the route: enter a new salt below.` });
      return;
    }
    const r = await checkPlanOnChain(env!, plan);
    if ("refuse" in r && r.refuse) { setPlanCheck({ refuse: r.refuse }); return; }
    plan.collisionCheck = `read on Starknet ${new Date().toISOString()}: ${r.taken!.length ? `${r.taken!.length} address(es) already deployed, all for this route` : "all 19 addresses are free"}`;
    setPlanCheck({ deployed: r.deployed, at: plan.collisionCheck });
    // the result is in: read the chains now (never wait behind a read that started before it)
    readGen.current++; inFlight.current = false; setTimeout(() => void refreshRef.current?.(), 0);
    writeProven(pkey, proven, { at: plan.collisionCheck!, deployed: [...(r.deployed ?? [])].map(String) });
    save((x) => ({ ...x, planRoute: route }));
  });

  // a stock's cap in shares: $250,000 at Kyber's live price ($100 of USDG in, as `routes --usd` reads it)
  const readPrice = (t: string) => run(`Reading Kyber (${t})…`, async () => {
    const token = [...(plan?.items ?? []), ...(plan?.w3 ?? [])].find((x: any) => x.ticker === t)?.token;
    if (!token) throw new Error(`no planned token for ${t}`);
    let out: string | undefined;
    for (let k = 0; k < 5 && !out; k++) {
      if (k) await new Promise((r) => setTimeout(r, 4000 * k));
      const j = await fetch(kyberQuoteUrl(token), { headers: { "x-client-id": "starkpad" } }).then((r) => r.json()).catch(() => null);
      out = j?.data?.routeSummary?.amountOut;
    }
    const cap = capacityFromAmountOut(t, out, DAY1_USD) as bigint;
    setPrices((p) => ({ ...p, [t]: { cap, amountOut: out!, at: Date.now() } }));
  });

  // ── signing steps ──
  const stepObj = (id: string) => stepList().find((s) => s.id === id)!;
  const ctxNow = { evmAccount: evmAddr ?? null, evmChainId: wallet.chainId, walletNodeOk: wallet.nodeOk, snAccount: snAddr || null, snChainId: wallet.snChain };
  const estimateTx = (id: string) => run("Estimating…", async () => {
    const tx: any = buildTx(id, inputs, f!, A!);
    try { const e = await estimateEvm(client!, { from: tx.from, to: tx.to, data: tx.data, value: tx.value }); setTxEst({ step: id, gas: e.gas, limit: e.limit, price: e.price }); }
    catch (e) { setTxEst({ step: id, refused: explainRefusal(e, tx.initcode ? (tx.initcode.length - 2) / 2 : tx.to ? undefined : (tx.data.length - 2) / 2) }); }
  });
  const sign = (id: string) => run("Confirm in your wallet…", async () => {
    const step = stepObj(id);
    const can = canSign(step, inputs, ctxNow);
    if (!can.ok) throw new Error(can.reason);
    const mb = mayBroadcast(id, rec);
    if (!mb.ok) throw new Error(mb.reason);
    const tx: any = buildTx(id, inputs, f!, A!);
    if (tx.chain === "sn") {
      const h = await executeStarknet(snConn!, tx.calls, SN_MAINNET);
      save((r) => ({ ...r, sent: { ...r.sent, [id]: { hash: h, status: "sent", at: Date.now() } } }));
      const w = await waitSn(env!, h);
      save((r) => ({ ...r, sent: { ...r.sent, [id]: { hash: h, status: w.ok ? "ok" : "failed", at: Date.now() } }, blocks: w.block ? { ...r.blocks, [id]: w.block } : r.blocks }));
      if (!w.ok) throw new Error(w.reason);
    } else {
      if (!txEst || txEst.step !== id || !("gas" in txEst)) throw new Error("estimate this transaction first");
      const p = await evmProvider();
      if (!p) throw new Error("connect the EVM wallet");
      if ((await walletChainId(p)) !== CHAIN_ID) throw new Error(`the wallet left Robinhood Chain (${CHAIN_ID}): nothing was sent`);
      // the relay's creation: its address is the sender's nonce; record the nonce BEFORE signing, so a lost tab still finds
      // it. The route needs none: its CREATE2 address (tx.expect) is fixed by the owner's salt and the creation code.
      if (id === "relay-deploy") {
        const nonce = await client!.getTransactionCount({ address: tx.from, blockTag: "pending" });
        save((r) => ({ ...r, relayNonce: nonce }));
      }
      let h: Hex;
      try { h = await sendEvm(p, { from: tx.from, to: tx.to, data: tx.data, value: tx.value, gas: txEst.limit }); }
      catch (e) { throw new Error(explainRefusal(e, tx.initcode ? (tx.initcode.length - 2) / 2 : tx.to ? undefined : (tx.data.length - 2) / 2)); }
      save((r) => ({ ...r, sent: { ...r.sent, [id]: { hash: h, status: "sent", at: Date.now() } } }));
      const rc = await client!.waitForTransactionReceipt({ hash: h, timeout: 600_000 });
      const okRc = rc.status === "success";
      save((r) => ({ ...r, sent: { ...r.sent, [id]: { hash: h, status: okRc ? "ok" : "failed", at: Date.now() } }, blocks: { ...r.blocks, [id]: Number(rc.blockNumber) },
        ...(okRc && id === "deploy" ? { route: getAddress(tx.expect) } : {}), ...(okRc && id === "relay-deploy" && rc.contractAddress ? { relay: getAddress(rc.contractAddress) } : {}) }));
      if (!okRc) throw new Error(`reverted in block ${rc.blockNumber}: nothing changed; read the chain again before retrying`);
    }
    setTxEst(null);
  });
  // ── every remaining Starknet step in the fewest transactions (owner 2026-12-13); the one-step path above is unchanged ──
  const batchIds = derived ? (snBatchIds(state, derived.facts, rec) as string[]) : [];
  const batchKey = batchIds.join(",");
  useEffect(() => { if (batch && batch.ids.join(",") !== batchKey) setBatch(null); }, [batchKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const checkBatch = () => run("Asking the node how many transactions this takes…", async () => {
    if (!batchIds.length) throw new Error("no Starknet step is left to batch");
    const can = canSign(stepObj(batchIds[0]), inputs, ctxNow);
    if (!can.ok) throw new Error(can.reason);
    const p = await planSnChunks(env!, snAddr!, batchIds, (ids) => buildSnBatch(ids, inputs, f!, A!).calls);
    setBatch({ ids: batchIds, chunks: p.chunks, fees: p.fees });
  });
  const signBatch = () => run("Confirm in your wallet…", async () => {
    if (!batch || batch.ids.join(",") !== batchKey) throw new Error("the remaining steps changed: check the batch again");
    for (const ids of batch.chunks) {
      for (const id of ids) {
        const can = canSign(stepObj(id), inputs, ctxNow);
        if (!can.ok) throw new Error(can.reason);
        const mb = mayBroadcast(id, rec);
        if (!mb.ok) throw new Error(`${id}: ${mb.reason}`);
      }
      const tx = buildSnBatch(ids, inputs, f!, A!);
      const h = await executeStarknet(snConn!, tx.calls, SN_MAINNET);
      const mark = (status: "sent" | "ok" | "failed", block?: number) => save((r) => ({ ...r,
        sent: { ...r.sent, ...Object.fromEntries(ids.map((id) => [id, { hash: h, status, at: Date.now() }])) },
        blocks: block ? { ...r.blocks, ...Object.fromEntries(ids.map((id) => [id, block])) } : r.blocks }));
      mark("sent");
      const w = await waitSn(env!, h);
      mark(w.ok ? "ok" : "failed", w.block);
      // one multicall is all or nothing: a failed one changed nothing, and its steps are offered again one by one
      if (!w.ok) throw new Error(`${w.reason} (${ids.length} steps in it, none changed)`);
    }
    setBatch(null);
  });
  // a sent hash with no receipt yet (tab closed while waiting): wait for it, never sign again
  const resumePending = (id: string) => run("Waiting for the receipt…", async () => {
    const s = rec.sent[id];
    if (!s) return;
    if (stepObj(id).chain === "sn") {
      const w = await waitSn(env!, s.hash);
      save((r) => ({ ...r, sent: { ...r.sent, [id]: { ...s, status: w.ok ? "ok" : "failed" } }, blocks: w.block ? { ...r.blocks, [id]: w.block } : r.blocks }));
    } else {
      const rc = await client!.waitForTransactionReceipt({ hash: s.hash as Hex, timeout: 600_000 });
      const okRc = rc.status === "success";
      save((r) => ({ ...r, sent: { ...r.sent, [id]: { ...s, status: okRc ? "ok" : "failed" } }, blocks: { ...r.blocks, [id]: Number(rc.blockNumber) },
        ...(okRc && id === "deploy" && rc.contractAddress ? { route: getAddress(rc.contractAddress) } : {}), ...(okRc && id === "relay-deploy" && rc.contractAddress ? { relay: getAddress(rc.contractAddress) } : {}) }));
    }
  });

  // ───────────────────────── render ─────────────────────────
  if (!visible) {
    return (
      <div className="mx-auto max-w-3xl p-4">
        <div className="glass space-y-3 p-4">
          <h1 className="font-display text-lg font-bold">Stocks deploy</h1>
          <p className="text-sm text-mut">This page is for the STARKPad owner. Connect the STARKPad owner&apos;s Starknet account to continue.</p>
          <StarknetConnect compact />
          {snAddr && !isStarkpadOwner && <p className="text-[12px] text-warn">This Starknet account is not the STARKPad owner.</p>}
        </div>
      </div>
    );
  }
  const tx: any = cur && cur.signer && f && A ? (() => { try { return buildTx(cur.id, inputs, f, A); } catch (e) { return { error: (e as Error).message }; } })() : null;
  const can = cur?.signer ? canSign(cur, inputs, ctxNow) : null;
  const fact = cur ? derived?.facts?.[cur.id] : undefined;

  return (
    <div className="mx-auto max-w-4xl space-y-4 p-4">
      <div className="glass space-y-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="font-display text-lg font-bold">Stocks deploy · STARKPad stock route B: USDG + SPY, the other 15 stocks, then silver, gold and Anthropic</h1>
          <Link href="/owner" className="text-xs text-mut">Owner</Link>
        </div>
        {fork ? <p className="rounded-lg border border-warn/40 bg-warn/10 p-2 text-sm text-warn"><b>DRY RUN on forks</b>: Robinhood reads {parsed.env.rhRpcs.join(", ")}, Starknet reads {parsed.env.snRpc}. Point both wallets at the same forks.</p>
          : <p className="text-[12px] text-mut">Mainnet: Robinhood Chain {CHAIN_ID} and Starknet mainnet only. Every transaction is shown in full and estimated before your wallet asks you to sign; nothing is signed by this page. This page never asks for a private key or a seed phrase.</p>}
        {parsed.error && <p className="text-[12px] text-danger">{parsed.error}</p>}
        {A && <p className="font-mono text-[11px] text-mut">route creation code keccak {A.route.keccak} ({A.route.size} B + 608 B of arguments); expected runtime {A.route.runtime.size} B; relay creation keccak {A.relay.keccak}; collateral {A.collateral.keccak}</p>}
        {artErr.length > 0 && <p className="text-sm text-danger">Build artifacts refused: {artErr.join("; ")}. Nothing can be signed.</p>}
        <div className="flex flex-wrap items-center gap-2"><ConnectWallet /><StarknetConnect compact /><button type="button" className="btn-ghost btn-sm" onClick={() => { if (reading) { readGen.current++; inFlight.current = false; } void refresh(); }}>{reading ? "Reading… (press to restart)" : "Read the chains again"}</button></div>
      </div>

      <details className="glass space-y-2 p-4" open={!setupDone}>
        <summary className="cursor-pointer font-display font-bold">{setupDone ? "1. Setup (done): addresses and roles" : "1. Addresses and roles (once)"}</summary>
        <p className="text-[12px] text-mut">Owner = {rec.route ? <>the route&apos;s owner on chain ({ownerAddr || "reading…"}); switching the wallet (for example to the relay owner) does not change it</> : <>the connected EVM wallet ({evmAddr ?? "not connected"})</>}. Starknet owner account = the connected Starknet wallet ({snAddr || "not connected"}): every Starknet address in the plan is derived from it. Guardian, pauser and relay owner are new cold keys (each its own address); the keeper is created on the server by the one command below, which prints only its address.</p>
        <div className="grid gap-2 sm:grid-cols-2">
          {(["guardian", "pauser", "relayOwner", "feeRecipient", "keeper"] as const).map((k) => (
            <label key={k} className="text-[12px]">
              <span className="text-mut">{{ guardian: "Guardian", pauser: "Pauser", relayOwner: "Relay owner (cold key)", feeRecipient: "Fee recipient (Robinhood, permanent)", keeper: "Keeper (printed by the command below)" }[k]}</span>
              <input className="input mt-1 w-full font-mono text-xs" value={form[k]} spellCheck={false} disabled={!!rec.route && k !== "keeper" && k !== "relayOwner"} onChange={(e) => setForm({ ...form, [k]: e.target.value.trim() })} placeholder="0x…" />
            </label>
          ))}
        </div>
        {!setupDone && <div className="rounded-lg bg-white/[0.03] p-2">
          <p className="text-[12px] text-mut">Keeper key, on the server (stays command line: the key lives only in the server&apos;s secrets file). Run it once and paste the KEEPER address it prints:</p>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px]">{KEEPER_CMD}</pre>
          <Copy text={KEEPER_CMD} label="Copy command" />
        </div>}
        {problems.length > 0 && <ul className="text-[12px] text-danger">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        {!rec.route && (
          <details className="text-[12px] text-mut"><summary>Already deployed the route from another browser?</summary>
            <div className="mt-1 flex gap-2"><input className="input w-full font-mono text-xs" value={manualRoute} onChange={(e) => setManualRoute(e.target.value.trim())} placeholder="RhStockRoute address" />
              <button type="button" className="btn-ghost btn-sm" disabled={!isAddress(manualRoute)} onClick={() => save((r) => ({ ...r, route: manualRoute }))}>Use it (checked on chain)</button></div>
          </details>
        )}
      </details>

      <div className="glass p-4">
        <h2 className="mb-2 font-display font-bold">2. Steps</h2>
        <ol className="space-y-1 text-[12px]">
          {state.steps.map((s, i) => (
            <li key={s.id} className={`flex items-start gap-2 ${s.id === state.current ? "font-bold text-fg" : "text-mut"}`}>
              <span className={`w-14 shrink-0 font-mono ${s.status === "done" ? "text-up" : s.status === "red" ? "text-danger" : s.status === "pending" ? "text-warn" : ""}`}>{s.status}</span>
              <span>{i + 1}. {s.title}{rec.sent[s.id] ? <span className="ml-1 font-mono text-[10px] text-mut">{rec.sent[s.id].hash.slice(0, 12)}…</span> : null}</span>
            </li>
          ))}
        </ol>
      </div>

      {nothingKnown && rec.route && <div className="glass p-4 text-[12px] text-mut">Reading the chains…</div>}
      {cur && cur.id !== "inputs" && !(nothingKnown && rec.route) && (
        <div className="glass space-y-3 p-4">
          <h2 className="font-display font-bold">Now: {cur.title}</h2>
          {snNote && <p className="text-[12px] text-warn">{snNote}</p>}
          {cur.id.startsWith("apply-") && unlocks.length > 0 && (
            <ul className="text-[12px] text-mut">
              {unlocks.map((u) => <li key={u.t}>{u.t}: unlocks {new Date(u.at! * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC, in {countdown(u.at! * 1000 - clock)}</li>)}
            </ul>
          )}
          {cur.reason && <p className={`text-[12px] ${cur.status === "red" ? "text-danger" : "text-mut"}`}>{cur.reason}</p>}
          <Lines lines={fact?.lines} />

          {cur.id === "estimate" && (
            <div className="space-y-1 text-[12px]">
              <p className="text-mut">The route&apos;s creation code with its arguments is about 59.5 KB, over EIP-3860&apos;s standard 49,152-byte limit, which browser wallets enforce on a direct creation. So the route is created through the standard CREATE2 deployer {CREATE2_DEPLOYER}: your wallet signs a plain call to it, and the route lands at a fixed address set by your owner address and the code. Ask the node now (nothing is sent).</p>
              <button type="button" className="btn-primary btn-sm" disabled={!!busy || !client} onClick={doEstimate}>Ask the node (eth_estimateGas)</button>
              {estimate && "gas" in estimate && <p className="text-up">initcode {estimate.size} bytes; node estimate {estimate.gas.toString()} gas; at {estimate.price.toString()} wei/gas = {fmtEth(estimate.gas * estimate.price)}; the transaction gets {(estimate.gas * 130n / 100n).toString()} gas</p>}
            </div>
          )}
          {cur.id === "plan" && plan && (
            <div className="space-y-1 text-[12px]">
              <p className="text-mut">Deployer {plan.deployer}, salt {plan.salt}, route {plan.route}. SnRhIsm {plan.snRhIsm}, ZeroFeeHook {plan.zeroFeeHook}. Built by the same generator as sn-deploy-plan.mjs; the collision check reads all 19 addresses on Starknet, and every router is compared with the route&apos;s own routerAddress.</p>
              <button type="button" className="btn-primary btn-sm" disabled={!!busy} onClick={doPlan}>Check the plan on both chains</button>
              {planCheck?.at && !planCheck.refuse && <p className="text-up">Starknet check passed ({planCheck.at}). {reading ? "Now reading the Robinhood routers for each S- token…" : !fact ? "Waiting for the next chain read." : ""}</p>}
              {planCheck?.refuse && <><p className="text-danger">REFUSED: {planCheck.refuse}</p>
                <label className="block">New salt (hex): <input className="input ml-1 w-60 font-mono text-xs" defaultValue="" onBlur={(e) => /^0x[0-9a-fA-F]{1,62}$/.test(e.target.value) && save((r) => ({ ...r, salt: e.target.value }))} /></label></>}
            </div>
          )}
          {cur.id.startsWith("route-") && <p className="text-[12px] text-mut">Release cap: $250,000 per hour (owner&apos;s choice). The owner or guardian can lower it instantly (SStockGuardIsm.tighten); raising it takes 2 days.</p>}
          {cur.id.startsWith("raise-") && <p className="text-[12px] text-mut">Raises this route&apos;s release cap to $250,000 per hour. It takes effect 2 days after you sign (LOOSEN_DELAY); the guardian can cancel it until then, and either of you can lower it again instantly.</p>}
          {(cur.id.startsWith("route-") || cur.id.startsWith("raise-")) && cur.ticker && cur.ticker !== "USDG" && (() => {
            const t = cur.ticker as string, p = prices[t];
            return (
              <div className="text-[12px]">
                <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={() => readPrice(t)}>Read {t}&apos;s price (Kyber, as `routes --usd 250000`)</button>
                {p && <p className="mt-1 text-mut">{capacityLabel(t, p.cap, DAY1_USD)} (raw {p.cap.toString()}): Kyber gave {(Number(BigInt(p.amountOut) / 10n ** 12n) / 1e6).toFixed(6)} {t} for $100 at {new Date(p.at).toLocaleTimeString()} (about ${(100 / (Number(BigInt(p.amountOut) / 10n ** 12n) / 1e6)).toFixed(2)} each), so $250,000 = {(Number(p.cap / 10n ** 14n) / 1e4).toFixed(4)} {t}</p>}
              </div>
            );
          })()}
          {cur.id === "relay-deploy" && !rec.sent["relay-deploy"] && (
            <p className="text-[12px]">Fund the relay-owner wallet ({inputs.relayOwner || "?"}) with about 0.0005 ETH on Robinhood first. Balance now: {relayBal === null ? "reading…" : `${Number(relayBal) / 1e18} ETH`}{relayBal !== null && relayBal >= RELAY_OWNER_MIN_WEI ? " (enough)" : " (this step opens at 0.0003 ETH; checked every 10 s)"}</p>
          )}
          {cur.id === "final-check" && !rec.blocks["relay-deploy"] && (
            <label className="block text-[12px]">Relay deploy block (only if this browser lost it): <input className="input ml-1 w-40 font-mono text-xs" value={manualRelayBlock} onChange={(e) => setManualRelayBlock(e.target.value.replace(/\D/g, ""))} /></label>
          )}

          {cur.chain === "sn" && batchIds.length > 1 && (
            <div className="space-y-1 rounded-lg bg-white/[0.03] p-2 text-[12px]">
              <p>{batchIds.length} Starknet steps are left and none is on chain yet: they can go in one transaction (the node decides if it must be more).</p>
              {!batch ? (
                <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={checkBatch}>Check: sign all {batchIds.length} remaining Starknet steps at once</button>
              ) : (
                <>
                  <p className="text-mut">{batch.chunks.length === 1 ? "1 transaction" : `${batch.chunks.length} transactions`} ({batch.chunks.map((c) => c.length).join(" + ")} steps), node estimate about {(Number(batch.fees.reduce((a, b) => a + b, 0n)) / 1e18).toFixed(2)} STRK in all. Each is all-or-nothing; anything not green afterwards shows as its own step again.</p>
                  <button type="button" className="btn-primary btn-sm" disabled={!!busy} onClick={signBatch}>Sign all remaining Starknet steps ({batch.chunks.length === 1 ? "1 transaction" : `${batch.chunks.length} transactions`})</button>
                </>
              )}
            </div>
          )}

          {cur.status === "pending" && rec.sent[cur.id] && rec.sent[cur.id].status !== "ok" && <button type="button" className="btn-primary btn-sm" disabled={!!busy} onClick={() => resumePending(cur.id)}>Wait for the sent transaction&apos;s receipt</button>}
          {/* already confirmed: the receipt is in; what is missing is the chain read, so this re-reads (never re-sends) */}
          {cur.status === "pending" && rec.sent[cur.id]?.status === "ok" && <button type="button" className="btn-primary btn-sm" disabled={!!busy} onClick={() => { readGen.current++; inFlight.current = false; setReading(false); void refresh(); }}>Confirmed: read the chain again now</button>}

          {cur.signer && cur.status === "ready" && tx && (
            "error" in tx ? <p className="text-[12px] text-warn">{tx.error}</p> : (
              <div className="space-y-2 text-[12px]">
                <div className="rounded-lg bg-white/[0.03] p-2 font-mono text-[11px]">
                  <div>chain: {tx.chain === "sn" ? (fork ? "Starknet (devnet fork)" : "Starknet mainnet") : `Robinhood Chain ${CHAIN_ID}${fork ? " (anvil fork)" : ""}`}</div>
                  <div>signer: {tx.from} ({cur.signer === "relayOwner" ? "relay-owner wallet" : cur.signer === "snOwner" ? "Starknet owner account" : "owner wallet"})</div>
                  {tx.chain === "sn" ? (<>
                    <div>expected new address: {tx.expect} (sncast file {tx.toml})</div>
                    {tx.decoded.map((c: { to: string; fn: string; calldata: string[] }, i: number) => <div key={i} className="mt-1 break-all">{i + 1}. {c.to} . {c.fn}({c.calldata.join(", ")})</div>)}
                  </>) : (<>
                    <div>to: {tx.to ?? "(contract creation)"}{tx.value ? `, value ${fmtEth(tx.value)}` : ""}</div>
                    {tx.initcode && <div>creates RhStockRoute at {tx.expect} (CREATE2, salt {tx.salt}; initcode {(tx.initcode.length - 2) / 2} bytes)</div>}
                    <div>call: {tx.decoded.fn}</div>
                    <pre className="whitespace-pre-wrap break-all">{JSON.stringify(tx.decoded.args, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1)}</pre>
                    {tx.decoded.creationKeccak && <div>creation code keccak {tx.decoded.creationKeccak} (= the audited build)</div>}
                    <div>data ({(tx.data.length - 2) / 2} bytes, keccak {keccak256(tx.data)}):</div>
                    <details><summary>show the full calldata</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{tx.data}</pre><Copy text={tx.data} /></details>
                    {cur.id.startsWith("route-") && f?.plan && <details><summary>the same as the CLI line</summary><pre className="whitespace-pre-wrap break-all">{routeCommand(f.plan.route, [...f.plan.items, ...(f.plan.w3 ?? [])].find((x: any) => x.ticker === cur.ticker), String((f.caps as Record<string, bigint> | undefined)?.[cur.ticker as string] ?? "?"))}</pre></details>}
                  </>)}
                </div>
                {can && !can.ok && <p className="text-warn">{can.reason}</p>}
                {can && !can.ok && tx.chain === "rh" && wallet.chainId !== CHAIN_ID && <button type="button" className="btn-ghost btn-sm" onClick={() => run("Switching…", async () => { const p = await evmProvider(); if (p) await switchToRobinhood(p, env!); await refresh(); })}>Switch the wallet to Robinhood Chain</button>}
                {tx.chain === "rh" && <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={() => estimateTx(cur.id)}>Estimate on the node</button>}
                {txEst && txEst.step === cur.id && ("refused" in txEst ? <p className="text-danger">REFUSED: {txEst.refused}</p> : <p className="text-up">estimate {txEst.gas.toString()} gas, limit {txEst.limit.toString()}, about {fmtEth(txEst.gas * txEst.price)}</p>)}
                <button type="button" className="btn-primary btn-sm" disabled={!!busy || !can?.ok || (tx.chain === "rh" && !(txEst && txEst.step === cur.id && "gas" in txEst)) || !mayBroadcast(cur.id, rec).ok} onClick={() => sign(cur.id)}>
                  {busy || "Sign in the wallet"}
                </button>
              </div>
            )
          )}
          {busy && <p className="text-[12px] text-mut">{busy}</p>}
          {!busy && reading && readSince > 0 && <p className="text-[12px] text-mut">Reading the chains ({Math.max(0, Math.round((tick - readSince) / 1000))} s; stops by itself at {READ_WATCHDOG_MS / 1000} s)</p>}
          {err && <p className="text-[12px] text-danger">{err}</p>}
        </div>
      )}

      {state.current === null && derived && (
        <div className="glass space-y-2 p-4 text-[12px]">
          <h2 className="font-display font-bold">Day 1 done: ALL GREEN</h2>
          <div className="font-mono text-[11px]">
            <div>RhStockRoute {derived.f.route} (block {rec.blocks.deploy ?? "?"})</div>
            <div>SStockGuardIsm {derived.f.guard}</div>
            <div>RhKeeperRelay {derived.f.relay} (block {rec.blocks["relay-deploy"] ?? manualRelayBlock ?? "?"}), owner {inputs.relayOwner}, operator {inputs.keeper}</div>
            <div>SnRhIsm {plan?.snRhIsm} · ZeroFeeHook {plan?.zeroFeeHook}</div>
            {plan?.items.filter((x: any) => x.ticker).map((x: any) => <div key={x.ticker}>S-{x.ticker} {x.address} router {x.router}</div>)}
          </div>
          <Lines lines={derived.final} />
          {derived.webConfig && (<>
            <p>web config (web/lib/starknet/stockRouteB.json, written at switch-on, never before the release):</p>
            <pre className="max-h-64 overflow-auto rounded bg-white/[0.03] p-2 font-mono text-[11px]">{derived.webConfig}</pre>
            <Copy text={derived.webConfig} label="Copy web config" />
          </>)}
          <p className="mt-2 font-bold">What to send Claude</p>
          {(() => {
            const msg = `day 1 done (web console${fork ? ", FORK DRY RUN" : ""})\nROUTE=${derived.f.route}\nRELAY=${derived.f.relay}\nRELAY_BLOCK=${rec.blocks["relay-deploy"] ?? manualRelayBlock}\nKEEPER=${inputs.keeper}\nOWNER=${inputs.owner} GUARDIAN=${inputs.guardian} PAUSER=${inputs.pauser} RELAY_OWNER=${inputs.relayOwner} FEE_RECIPIENT=${inputs.feeRecipient}\nSN_DEPLOYER=${plan?.deployer} SN_SALT=${plan?.salt}\nDEPLOY_BLOCK=${rec.blocks.deploy}\ntx hashes: ${Object.entries(rec.sent).map(([k, v]) => `${k}=${v.hash}`).join(" ")}\n(web config JSON above; nothing else: no key, no seed)`;
            return <><pre className="whitespace-pre-wrap break-all rounded bg-white/[0.03] p-2 font-mono text-[11px]">{msg}</pre><Copy text={msg} label="Copy message" /></>;
          })()}
        </div>
      )}
    </div>
  );
}
