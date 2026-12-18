"use client";
// $STARKPAD migration v3, the owner's sequence from his own browser wallet (/owner/migration-deploy; GO sheet section
// 4): the proof declare (4.2), the token and locker declares from the CI-pinned artifacts, the v7.1 locker deploy, the
// plan files, the launch multicall, the owner-linked addresses' approve + migrate, and the post-launch `check`.
// Every transaction is shown in full (target, entry point, calldata, what it does), simulated unsigned before its
// button can be pressed (fees live, re-simulated every 30 s), and signed only by the owner's click in the wallet.
// A step shows as done only from chain reads after a SUCCEEDED receipt; a sent hash is waited on, never re-signed.
// The calls come from the owner kit's own module (cairo/scripts/migration-v3-plan.mjs): the page and the kit can not
// differ. No key is asked for or stored; the local record holds addresses and transaction hashes only.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { declareStarknet, executeStarknet } from "@/lib/client/communityWallets";
import { walletError } from "@/lib/client/walletError";
import V2J from "@/lib/starknet/v2.json";
import { verdict, windowsOf } from "@/cairo/scripts/migration-v3-lib.mjs";
import {
  CONSOLE_MARKER, DEFAULT_RPC, KINDS, KIND_NAME, LAUNCH_CALL_LABELS, LOCKER_DEPLOY_GAS, OWNER, OWNER_LINKED, PINNED, PINNED_COMPILED, PL, SN,
  artifactFileKind, deployedAt, gasPrices, hashClass, makeIo, nonceOf, readChainFacts, readReceipt, rebuildLaunch, scaledDeclareFee, simulateOne,
  snapshotEntry, strkBalance, toWallet,
  type CallsFile, type HashedClass, type Io, type KitCall, type Kind, type Rebuilt, type SimResult,
} from "@/lib/starknet/migration/deployConsole";

const REC_KEY = "starkpad:migration-deploy:v1";
type Rec = { rpc?: string; locker?: string; txs: Record<string, string> };
const loadRec = (): Rec => {
  try {
    const r = JSON.parse(localStorage.getItem(REC_KEY) ?? "{}");
    const txs: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.txs ?? {})) if (/^[a-z0-9:_-]{1,80}$/i.test(k) && /^0x[0-9a-f]{1,64}$/i.test(String(v))) txs[k] = String(v);
    return { rpc: /^https:\/\/[^\s]+$/.test(r.rpc ?? "") ? r.rpc : undefined, locker: /^0x[0-9a-f]{1,64}$/i.test(r.locker ?? "") ? r.locker : undefined, txs };
  } catch { return { txs: {} }; }
};
const strk = (n: number | null | undefined, d = 3) => (n == null || !Number.isFinite(n) ? "-" : `${n.toFixed(d)} STRK`);
const short = (a: string) => (a ? `${a.slice(0, 10)}…${a.slice(-6)}` : "-");
const SIM_FRESH_MS = 90_000;
const LIVE_EVERY_MS = 30_000;
const SIZE_REFUSED = /413|too large|payload|body|entity/i;

function Calls({ calls, labels }: { calls: KitCall[]; labels?: string[] }) {
  return (
    <ol className="space-y-2">
      {calls.map((c, i) => (
        <li key={i} className="rounded-lg border border-white/[0.07] p-2 text-[11px]">
          <div className="font-semibold">{i + 1}. {c.entrypoint} <span className="font-mono font-normal text-mut">on {c.contractAddress}</span></div>
          {labels?.[i] && <div className="text-mut">{labels[i]}</div>}
          <div className="mt-1 break-all font-mono text-[10.5px] text-mut">[{c.calldata.join(", ")}]</div>
        </li>
      ))}
    </ol>
  );
}

function Rows({ rows }: { rows: { r: string; name: string; why?: string }[] }) {
  return (
    <ul className="space-y-0.5 font-mono text-[11px]">
      {rows.map((x, i) => <li key={i} className={x.r === "PASS" ? "text-up" : x.r === "FAIL" ? "text-danger" : "text-warn"}>{x.r.padEnd(7)} {x.name}{x.why ? `  (${x.why})` : ""}</li>)}
    </ul>
  );
}

/** One transaction: shows what it is, simulates it (live), signs on click, waits for the receipt. */
function TxStep(props: {
  id: string; n: string; title: string; done: boolean | null; doneText?: string; blocked: string | null; io: Io; rec: Rec; setTx: (id: string, h: string | null) => void;
  simulate: (() => Promise<SimResult>) | null; sign: () => Promise<string>; onConfirmed: () => void; estimateNote?: string | null; allowSizeOverride?: boolean; children?: React.ReactNode;
  /** Re-simulate when this changes (the inputs the transaction is built from). */
  simKey?: string;
}) {
  const { id, done, blocked, io, rec, setTx, simulate, sign, onConfirmed } = props;
  void onConfirmed;
  const [sim, setSim] = useState<SimResult | null>(null);
  const [simErr, setSimErr] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [override, setOverride] = useState(false);
  const [rc, setRc] = useState<{ state: string; reason?: string } | null>(null);
  const sent = rec.txs[id] ?? null;
  // the latest simulate / onConfirmed without re-running the effects on every render (they are inline closures)
  const simRef = useRef(simulate);
  simRef.current = simulate;
  const confRef = useRef(onConfirmed);
  confRef.current = onConfirmed;
  const hasSim = !!simulate;
  const run = useCallback(async () => {
    const f = simRef.current;
    if (!f) return;
    try { setSim(await f()); setSimErr(""); } catch (e) { setSim(null); setSimErr(String((e as Error).message ?? e).slice(0, 400)); }
  }, []);
  // live: re-simulate every 30 s while the step is open, unblocked and not sent
  useEffect(() => {
    if (done || blocked || sent || !hasSim) return;
    void run();
    const t = setInterval(() => void run(), LIVE_EVERY_MS);
    return () => clearInterval(t);
  }, [done, blocked, sent, hasSim, run, props.simKey]);
  // a sent hash: wait for its receipt (never re-sign while it is pending)
  useEffect(() => {
    if (!sent || done) return;
    let stop = false;
    const tick = async () => {
      const r = await readReceipt(io, sent);
      if (stop) return;
      setRc(r);
      if (r.state === "succeeded") { confRef.current(); return; }
      if (r.state === "reverted") return;
      setTimeout(() => void tick(), 3000);
    };
    void tick();
    return () => { stop = true; };
  }, [sent, done, io]);
  const sizeRefused = !!simErr && SIZE_REFUSED.test(simErr);
  const simOk = !!sim?.ok && Date.now() - sim.at < SIM_FRESH_MS;
  const canSign = !done && !blocked && !busy && (!sent || rc?.state === "reverted") && (simOk || (props.allowSizeOverride && sizeRefused && override));
  const doSign = async () => {
    setErr(""); setBusy("Confirm in your wallet…");
    try { const h = await sign(); setRc(null); setTx(id, h); } catch (e) { setErr(walletError(e)); } finally { setBusy(""); }
  };
  return (
    <section className="glass space-y-2 p-4" data-step={id} data-done={done ? "1" : "0"}>
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="font-semibold">{props.n}. {props.title}</h2>
        <span className={done ? "text-up text-sm" : "text-mut text-sm"}>{done === null ? "reading…" : done ? props.doneText ?? "done (read on chain)" : ""}</span>
      </div>
      {props.children}
      {!done && (
        <>
          {blocked && <p className="text-[12px] text-warn">Not yet: {blocked}</p>}
          {simulate && !blocked && (
            <div className="rounded-lg border border-white/[0.07] p-2 text-[12px]">
              <b>Simulation</b> (unsigned, SKIP_VALIDATE, re-run every 30 s):{" "}
              {sim ? <span className={sim.ok ? "text-up" : "text-danger"}>{sim.line}; fee {strk(sim.fee)} ({Math.round((Date.now() - sim.at) / 1000)} s ago)</span> : simErr ? <span className="text-danger">{simErr}</span> : "running…"}
              {props.estimateNote && <div className="text-mut">{props.estimateNote}</div>}
              <button type="button" className="btn-ghost btn-sm ml-2" onClick={() => void run()}>Simulate again</button>
              {props.allowSizeOverride && sizeRefused && (
                <label className="mt-1 flex items-center gap-2 text-warn">
                  <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
                  This RPC refused the request size, so it could not simulate. Sign anyway (the wallet prices it again before it sends), or pick an RPC that takes bodies over 1 MB above.
                </label>
              )}
            </div>
          )}
          {sent && <p className="text-[12px]">Sent <span className="font-mono">{sent}</span>: {rc?.state === "reverted" ? <span className="text-danger">REVERTED{rc.reason ? `: ${rc.reason.slice(0, 300)}` : ""}. Nothing changed; simulate again before re-signing.</span> : "waiting for the receipt. It shows as done only after it succeeds."}</p>}
          <button type="button" className="btn-primary btn-sm" disabled={!canSign} onClick={() => void doSign()} data-sign={id}>{busy || "Sign in wallet"}</button>
          {err && <p className="text-[12px] text-danger">{err}</p>}
        </>
      )}
    </section>
  );
}

export function MigrationDeployConsole({ wallets }: { wallets: string[] }) {
  const { conn, address } = useStarknetWallet();
  const [rec, setRec] = useState<Rec>({ txs: {} });
  useEffect(() => { setRec(loadRec()); }, []);
  const save = useCallback((f: (r: Rec) => Rec) => setRec((r) => { const n = f(r); try { localStorage.setItem(REC_KEY, JSON.stringify(n)); } catch { /* private mode */ } return n; }), []);
  const setTx = useCallback((id: string, h: string | null) => save((r) => { const txs = { ...r.txs }; if (h) txs[id] = h; else delete txs[id]; return { ...r, txs }; }), [save]);
  const [rpcText, setRpcText] = useState("");
  const rpcUrl = rec.rpc ?? DEFAULT_RPC;
  const io = useMemo(() => makeIo(rpcUrl), [rpcUrl]);
  const [bump, setBump] = useState(0);
  const refresh = useCallback(() => setBump((b) => b + 1), []);
  const isOwner = !!address && PL.same(address, OWNER);

  // live: gas prices, the connected account's STRK, which classes are declared
  const [gas, setGas] = useState<{ block: number; l2: bigint; l1: bigint; l1Data: bigint } | null>(null);
  const [bal, setBal] = useState<bigint | null>(null);
  const [declared, setDeclared] = useState<Record<Kind, boolean | null>>({ migration: null, token: null, locker: null });
  const [readErr, setReadErr] = useState("");
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const [g, d] = await Promise.all([gasPrices(io), Promise.all(KINDS.map((k) => io.classExists(PINNED[k])))]);
        if (stop) return;
        setGas(g); setDeclared({ migration: d[0], token: d[1], locker: d[2] }); setReadErr("");
      } catch (e) { if (!stop) setReadErr(String((e as Error).message ?? e).slice(0, 300)); }
      if (address) strkBalance(io, address).then((b) => !stop && setBal(b), () => !stop && setBal(null));
    };
    void tick();
    const t = setInterval(() => void tick(), LIVE_EVERY_MS);
    return () => { stop = true; clearInterval(t); };
  }, [io, address, bump]);
  const l2 = gas ? Number(gas.l2) : null;

  // ---- artifacts (the six CI files), hashed here; nothing unpinned can be declared ----
  const [arts, setArts] = useState<Partial<Record<Kind, HashedClass>>>({});
  const [artNote, setArtNote] = useState("");
  const onArtifacts = async (files: FileList | null) => {
    if (!files?.length) return;
    setArtNote("Hashing the class files in this browser…");
    const by: Partial<Record<Kind, { sierra?: string; casm?: string }>> = {};
    for (const f of Array.from(files)) { const k = artifactFileKind(f.name); if (k) (by[k.kind] ??= {})[k.part] = await f.text(); }
    await new Promise((r) => setTimeout(r, 0));
    const out: Partial<Record<Kind, HashedClass>> = {};
    for (const k of KINDS) if (by[k]) out[k] = hashClass(k, by[k]!.sierra ?? null, by[k]!.casm ?? null);
    setArts((a) => ({ ...a, ...out }));
    setArtNote(`${Object.keys(out).length} class(es) read.`);
  };

  const declareStep = (kind: Kind, n: string, title: string, intro: React.ReactNode) => {
    const a = arts[kind];
    const blocked = !conn ? "connect a Starknet wallet" : !a ? "load the CI class files (step 1)" : !a.ok ? `REFUSED: ${a.why}` : null;
    return (
      <TxStep key={kind} id={`declare:${kind}`} n={n} title={title} done={declared[kind]} doneText={`declared: ${PINNED[kind]}`} blocked={blocked} simKey={`${address}:${a?.classHash ?? ""}`} io={io} rec={rec} setTx={setTx} onConfirmed={refresh}
        allowSizeOverride estimateNote={`Measured in CI at 21.86 Gfri: ${DECLARE_MEASURED_TEXT(kind)}; at today's L2 gas price (${l2 ? (l2 / 1e9).toFixed(2) : "-"} Gfri): about ${strk(scaledDeclareFee(kind, l2), 2)}.`}
        simulate={a?.ok && address ? async () => simulateOne(io, PL.simDeclareTx({ sender: address, nonce: await nonceOf(io, address), compiledClassHash: PINNED_COMPILED[kind], contract: a.contract as any })) : null}
        sign={async () => (await declareStarknet(conn!, a!.contract as any, PINNED_COMPILED[kind])).transaction_hash}>
        {intro}
        <p className="font-mono text-[11px] text-mut">class {PINNED[kind]} / compiled {PINNED_COMPILED[kind]}{a ? ` / ${(a.bytes / 1024).toFixed(0)} KB` : ""} / signer {short(address)}</p>
      </TxStep>
    );
  };

  // ---- locker deploy ----
  const [early, setEarly] = useState("0x0");
  const [minBps, setMinBps] = useState("100");
  const [maxBps, setMaxBps] = useState("600");
  const lockerPlan = useMemo(() => {
    if (!address) return { err: "connect the deployer's wallet" };
    try {
      const ctor = PL.lockerCtor({ owner: OWNER, platform: OWNER, minBps: Number(minBps), maxBps: Number(maxBps), v2: V2J, earlySigner: early.trim() });
      return PL.lockerDeploy(SN, { deployer: address, ctor, udc: V2J.udc });
    } catch (e) { return { err: String((e as Error).message ?? e) }; }
  }, [address, early, minBps, maxBps]);
  const locker = rec.locker ?? ("address" in lockerPlan ? lockerPlan.address : "");
  const [lockerSt, setLockerSt] = useState<any | null>(null);
  useEffect(() => { if (!locker) { setLockerSt(null); return; } PL.lockerStatus(io, { locker, owner: OWNER }).then(setLockerSt, () => setLockerSt(null)); }, [io, locker, bump]);
  const lockerOk = !!lockerSt && lockerSt.lockerIsPinnedV71 === true && lockerSt.platform?.recipientIsOwner === true && lockerSt.config?.coreIsEkubo === true && lockerSt.config?.tokenClassIsPinned === true;
  const [lockerText, setLockerText] = useState("");

  // ---- plan files + the rebuild ----
  const [snap, setSnap] = useState<any | null>(null);
  const [file, setFile] = useState<CallsFile | null>(null);
  const [fileErr, setFileErr] = useState("");
  const [rb, setRb] = useState<Rebuilt | null>(null);
  const readJson = async (f: File | undefined, set: (v: any) => void) => { if (!f) return; try { set(JSON.parse(await f.text())); setFileErr(""); } catch { setFileErr(`${f.name}: not JSON`); } };
  const verifyPlan = useCallback(async () => {
    if (!file || !snap) return null;
    const chain = await readChainFacts(io, file.plan.locker);
    const r = rebuildLaunch(file, snap, chain, V2J.udc);
    setRb(r);
    return r;
  }, [file, snap, io]);
  useEffect(() => {
    const go = () => void verifyPlan().catch((e) => setFileErr(String((e as Error).message ?? e)));
    go();
    const t = setInterval(go, LIVE_EVERY_MS);
    return () => clearInterval(t);
  }, [verifyPlan, bump]);
  const migration = rb?.migration || file?.plan?.migration || "";
  const [launched, setLaunched] = useState<boolean | null>(null);
  useEffect(() => { if (!migration) { setLaunched(null); return; } io.classAt(migration).then((c) => setLaunched(PL.same(c, PINNED.migration)), (e) => setLaunched(e?.code === 20 ? false : null)); }, [io, migration, bump]);

  // ---- linked addresses ----
  const [linked, setLinked] = useState<any[]>([]);
  useEffect(() => {
    if (!snap || !migration) { setLinked([]); return; }
    let stop = false;
    Promise.all(OWNER_LINKED.map(async (l: { address: string; note: string }) => {
      const e = snapshotEntry(snap, l.address);
      if (!e) return { address: PL.pad64(l.address), note: l.note, status: "NOT IN THE SNAPSHOT: nothing to migrate", done: true };
      const [b, dep, c] = await Promise.all([io.call(PL.OLD, "balance_of", [l.address]), deployedAt(io, l.address).catch(() => null), launched ? io.call(migration, "claimed", [l.address]) : Promise.resolve(["0x0", "0x0"])]);
      const row = PL.linkedPlanRow({ link: { address: PL.pad64(l.address), note: l.note }, snap, held: PL.U(b[0], b[1]), deployed: !!dep, owner: OWNER, migration });
      return { ...row, claimed: PL.U(c[0], c[1]), done: PL.U(c[0], c[1]) >= e.amount };
    })).then((r) => !stop && setLinked(r), () => !stop && setLinked([]));
    return () => { stop = true; };
  }, [io, snap, migration, launched, bump]);

  // ---- check ----
  const [check, setCheck] = useState<{ rows: any[]; line: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const runCheck = async () => {
    if (!file || !snap || !migration) return;
    setChecking(true);
    try {
      const rows = await PL.checkRows(io, {
        migration: PL.pad64(migration), locker: PL.pad64(file.plan.locker), owner: OWNER, windowOwner: PL.addrOrZero(file.plan.windowOwner, OWNER), marketing: PL.MARKETING_WALLET,
        claimDays: Number(file.plan.claimDays), pauserArg: String(file.plan.pauser), bidLower: BigInt(String(file.plan.bidLower).replace(/^-/, "")), openArg: String(file.plan.openTick).replace(/^-/, ""),
        linked: OWNER_LINKED.map((l: { address: string }) => ({ address: PL.pad64(l.address) })), loadSnap: () => snap,
      });
      setCheck({ rows, line: verdict(rows).line });
    } catch (e) { setCheck({ rows: [], line: `UNREAD: ${String((e as Error).message ?? e).slice(0, 200)}` }); } finally { setChecking(false); }
  };
  const [win, setWin] = useState<ReturnType<typeof windowsOf> | null>(null);
  useEffect(() => { if (!launched || !migration) { setWin(null); return; } io.call(migration, "windows").then((w) => setWin(windowsOf(w)), () => setWin(null)); }, [io, migration, launched, bump]);

  const lockerGasFee = gas ? Number(LOCKER_DEPLOY_GAS.l1 * gas.l1 + LOCKER_DEPLOY_GAS.l1Data * gas.l1Data + LOCKER_DEPLOY_GAS.l2 * gas.l2) / 1e18 : null;
  const launchSim = useCallback(async () => { const r = await verifyPlan(); if (!r?.ok) throw new Error(`plan refused: ${r?.why.join("; ") ?? "files missing"}`); return simulateOne(io, PL.simInvokeTx(SN, { sender: OWNER, nonce: await nonceOf(io, OWNER), calls: r.calls })); }, [verifyPlan, io]);
  const ref = useRef<HTMLInputElement>(null);

  return (
    <main className="mx-auto max-w-3xl space-y-3 px-4 py-8" data-migration-deploy-console>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="font-display text-xl font-bold">$STARKPAD migration v3: owner deploy</h1>
          <p className="text-[12px] text-mut">GO sheet section 4, one transaction at a time from your own wallet. Nothing is signed or sent unless you press a button and confirm it in the wallet.</p>
          <p className="font-mono text-[10.5px] text-mut" data-marker>{CONSOLE_MARKER}</p>
        </div>
        <StarknetConnect compact />
      </div>

      <section className="glass space-y-2 p-4 text-[12px]">
        <div>Connected: <span className="font-mono">{address || "-"}</span> {isOwner ? <b className="text-up">owner wallet</b> : address ? <span className="text-warn">not the owner wallet (declares and the locker deploy only; the launch needs the owner wallet)</span> : null}</div>
        <div>STRK in this account: {bal == null ? "-" : strk(Number(bal) / 1e18, 2)} · L2 gas {l2 ? `${(l2 / 1e9).toFixed(2)} Gfri` : "-"} at block {gas?.block ?? "-"} (live, every 30 s)</div>
        <div className="flex flex-wrap items-center gap-2">RPC for reads and simulations: <span className="font-mono">{rpcUrl}</span>
          <input className="min-h-[32px] flex-1 rounded-lg border border-white/[0.1] bg-white/[0.03] px-2 font-mono text-[11px]" placeholder="https://… (needs bodies over 1 MB to simulate the locker declare)" value={rpcText} onChange={(e) => setRpcText(e.target.value.trim())} />
          <button type="button" className="btn-ghost btn-sm" disabled={!/^https:\/\/[^\s]+$/.test(rpcText)} onClick={() => save((r) => ({ ...r, rpc: rpcText }))}>Use</button>
        </div>
        {readErr && <p className="text-danger">Chain read failed: {readErr}. Nothing is shown as done until it reads.</p>}
        <p className="text-mut">Allowed accounts on this page: {wallets.length} (the owner wallet, its seven linked addresses, and MIGRATION_DEPLOY_CONSOLE_WALLETS).</p>
      </section>

      <section className="glass space-y-2 p-4 text-[12px]" data-step="artifacts">
        <h2 className="font-semibold">1. The CI class files</h2>
        <p className="text-mut">Pick the six files of the downloaded CI artifact <span className="font-mono">migration-classes</span> (run 48875334034 or a later green one). Each is hashed here; anything whose class hash or compiled class hash is not pinned is refused.</p>
        <input ref={ref} type="file" multiple accept=".json,application/json" onChange={(e) => void onArtifacts(e.target.files)} />
        {artNote && <p className="text-mut">{artNote}</p>}
        <ul className="font-mono text-[11px]">
          {KINDS.map((k) => { const a = arts[k]; return <li key={k} className={!a ? "text-mut" : a.ok ? "text-up" : "text-danger"}>{!a ? "-     " : a.ok ? "PASS  " : "FAIL  "} {KIND_NAME[k]}: {a ? `${a.classHash ?? "-"} / ${a.compiledClassHash ?? "-"}${a.why ? `  (${a.why})` : ""}` : "not loaded"}</li>; })}
        </ul>
      </section>

      {declareStep("migration", "2", "Proof declare: StarkpadMigrationV3 alone (GO 4.2)", <p className="text-[12px] text-mut">Declare this one first, alone, before more STRK is committed. A declared class has no owner and grants nothing, so a throwaway deployer that holds no authority may sign it (connect it; it must be on the allowed list). Success proves mainnet takes these Sierra 1.10 classes and their compiled hash. A refusal at the gateway costs nothing.</p>)}
      {declareStep("token", "3", "Declare StarkPadTokenV7", null)}
      {declareStep("locker", "4", "Declare StarkPadBuybackLocker v7.1", <p className="text-[12px] text-mut">1.1 MB request: publicnode refuses bodies this large. Use an RPC that accepts it for the simulation; the wallet sends it through its own RPC.</p>)}

      <TxStep id="locker" n="5" title="Deploy the v7.1 locker" simKey={"address" in lockerPlan ? lockerPlan.address : ""} done={locker ? lockerOk : false} doneText={`locker ${short(locker)}: pinned class, recipient = owner, Ekubo core, pinned token class`} io={io} rec={rec} setTx={setTx} onConfirmed={refresh}
        blocked={!conn ? "connect a Starknet wallet" : !declared.locker ? "the locker class is not declared" : !declared.token ? "the token class is not declared" : "err" in lockerPlan ? lockerPlan.err : rec.locker && !("address" in lockerPlan && PL.same(rec.locker, lockerPlan.address)) ? "a locker address is already recorded below; clear it to deploy a new one" : null}
        estimateNote={`From the devnet-fork gas of deploy-v7.mjs priced at today's gas: about ${strk(lockerGasFee)}.`}
        simulate={"address" in lockerPlan && address && declared.locker ? async () => simulateOne(io, PL.simInvokeTx(SN, { sender: address, nonce: await nonceOf(io, address), calls: [lockerPlan.call] })) : null}
        sign={async () => { if (!("address" in lockerPlan)) throw new Error(lockerPlan.err); save((r) => ({ ...r, locker: lockerPlan.address })); return executeStarknet(conn!, toWallet([lockerPlan.call])); }}>
        <div className="grid gap-2 text-[12px] sm:grid-cols-3">
          <label>Early-buy signer (EVM address of the permit key, or 0x0)<input className="w-full rounded border border-white/10 bg-white/[0.03] px-2 font-mono" value={early} onChange={(e) => setEarly(e.target.value)} /></label>
          <label>Platform fee min (bps)<input className="w-full rounded border border-white/10 bg-white/[0.03] px-2" value={minBps} onChange={(e) => setMinBps(e.target.value)} /></label>
          <label>max (bps, at most 600)<input className="w-full rounded border border-white/10 bg-white/[0.03] px-2" value={maxBps} onChange={(e) => setMaxBps(e.target.value)} /></label>
        </div>
        <p className="text-[11px] text-mut">Owner = platform recipient = the owner wallet {short(OWNER)}; wiring from lib/starknet/v2.json (deploy-v7.mjs's constructor). The address depends on the deployer: {"address" in lockerPlan ? <span className="font-mono">{lockerPlan.address}</span> : "-"}.</p>
        {"address" in lockerPlan && <Calls calls={[lockerPlan.call]} labels={["UDC deploy StarkPadBuybackLocker v7.1 (salt StarkPadBuyback7, unique to the deployer)"]} />}
        <div className="flex flex-wrap items-center gap-2 text-[12px]">Recorded locker: <span className="font-mono">{rec.locker ?? "-"}</span>
          <input className="min-h-[30px] flex-1 rounded border border-white/10 bg-white/[0.03] px-2 font-mono text-[11px]" placeholder="0x… (an already deployed locker)" value={lockerText} onChange={(e) => setLockerText(e.target.value.trim())} />
          <button type="button" className="btn-ghost btn-sm" disabled={!/^0x[0-9a-fA-F]{1,64}$/.test(lockerText)} onClick={() => save((r) => ({ ...r, locker: PL.pad64(lockerText) }))}>Use</button>
          {rec.locker && <button type="button" className="btn-ghost btn-sm" onClick={() => save((r) => ({ ...r, locker: undefined }))}>Clear</button>}
        </div>
        {lockerSt && <pre className="overflow-x-auto text-[10.5px] text-mut">{JSON.stringify(lockerSt, null, 1)}</pre>}
      </TxStep>

      <section className="glass space-y-2 p-4 text-[12px]" data-step="plan">
        <h2 className="font-semibold">6. The plan files</h2>
        <p className="text-mut">Load the published snapshot (<span className="font-mono">snap.json</span>, built at block B on two RPC hosts) and the kit's <span className="font-mono">plan --calls-out calls.json</span>. The page rebuilds the whole launch from them and the chain with the kit's own code and refuses unless every call is identical; it re-reads the launch id, the fee range and the old pool's spot every 30 s.</p>
        <div className="flex flex-wrap gap-4">
          <label>snap.json <input type="file" accept=".json" onChange={(e) => void readJson(e.target.files?.[0], setSnap)} /></label>
          <label>calls.json <input type="file" accept=".json" onChange={(e) => void readJson(e.target.files?.[0], setFile)} /></label>
        </div>
        {fileErr && <p className="text-danger">{fileErr}</p>}
        {snap && <p>Snapshot: block {snap.block}, root <span className="font-mono">{short(String(snap.root))}</span>, {snap.count} holders, total {String(snap.total)} raw</p>}
        {file && <p>Plan: locker {short(file.plan?.locker)}, opening {file.plan?.openTick}, bid lower {file.plan?.bidLower}, {String(file.plan?.claimDays)} days, pauser {short(String(file.plan?.pauser))}, window owner {short(String(file.plan?.windowOwner))}, launch id {String(file.plan?.launchId)}</p>}
        {rb && (rb.ok ? <p className="text-up">REBUILT: all {rb.calls.length} calls identical to calls.json. {rb.notes.join("; ")}</p> : <ul className="text-danger">{rb.why.map((w, i) => <li key={i}>REFUSED: {w}</li>)}</ul>)}
      </section>

      <TxStep id="launch" n="7" title="The launch multicall (ONE transaction from the owner wallet)" simKey={rb?.ok ? `${rb.migration}:${rb.calls.length}` : ""} done={launched} doneText={`migration deployed at ${short(migration)}`} io={io} rec={rec} setTx={setTx} onConfirmed={refresh}
        blocked={!conn ? "connect the owner wallet" : !isOwner ? "the launch must be signed by the owner wallet (UDC addresses, set_fee_range, launch and set_bid depend on it)" : !rb ? "load and verify the plan files (step 6)" : !rb.ok ? rb.why.join("; ") : null}
        simulate={rb?.ok && isOwner ? launchSim : null}
        estimateNote="Send within minutes of planning: a launch by anyone else first moves the launch id and the whole multicall reverts (nothing lost: re-plan)."
        sign={async () => { const r = await verifyPlan(); if (!r?.ok) throw new Error(`plan refused: ${r?.why.join("; ")}`); return executeStarknet(conn!, toWallet(r.calls)); }}>
        {rb?.ok && <Calls calls={rb.calls} labels={LAUNCH_CALL_LABELS} />}
        {rb?.ok && <p className="text-[12px]">New token <span className="font-mono">{rb.newToken}</span>, migration <span className="font-mono">{rb.migration}</span></p>}
      </TxStep>

      <section className="glass space-y-2 p-4 text-[12px]" data-step="linked">
        <h2 className="font-semibold">8. The owner-linked addresses (each from its own wallet, right after the launch)</h2>
        <p className="text-mut">migrate takes the caller's own leaf, so each address signs its own approve + migrate. Connect each one in turn. An undeployed account is deployed by its wallet with this first transaction; a wallet that derives another address can not claim it.</p>
        {!linked.length && <p className="text-mut">Shown once the plan files are loaded.</p>}
        {linked.filter((l) => !PL.same(l.address, OWNER)).map((l) => (
          <TxStep key={l.address} id={`linked:${l.address}`} n="8" title={`${short(l.address)} (${l.note})`} done={l.done} doneText={l.entitled ? `migrated ${String(l.claimed / 10n ** 18n)} of ${String(l.entitled / 10n ** 18n)}` : l.status} io={io} rec={rec} setTx={setTx} onConfirmed={refresh}
            blocked={!launched ? "after the launch lands" : !l.calls ? l.status : !address || !PL.same(address, l.address) ? `connect ${short(l.address)}` : null}
            simulate={launched && l.calls && address && PL.same(address, l.address) ? async () => simulateOne(io, PL.simInvokeTx(SN, { sender: l.address, nonce: await nonceOf(io, l.address).catch(() => "0x0"), calls: l.calls })) : null}
            sign={() => executeStarknet(conn!, toWallet(l.calls))}>
            <p className="text-[11px]">{l.status}{l.warning ? `; ${l.warning}` : ""}{l.accountDeployed === false ? " (account not deployed: its simulation can not pass until the wallet deploys it)" : ""}</p>
            {l.calls && <Calls calls={l.calls} labels={["old.approve(migration, amount)", "migration.migrate(amount, leaf, proof, itself)"]} />}
          </TxStep>
        ))}
      </section>

      <section className="glass space-y-2 p-4 text-[12px]" data-step="check">
        <h2 className="font-semibold">9. Check (the kit's `check`, same rows)</h2>
        <p className="text-mut">Every row must be PASS. FAIL or UNREAD is never a pass. Publish the output.</p>
        <button type="button" className="btn-primary btn-sm" disabled={!launched || checking} onClick={() => void runCheck()}>{checking ? "Reading…" : "Run check"}</button>
        {check && <><Rows rows={check.rows} /><p className={check.line === "ALL READ, ALL PASS" ? "font-semibold text-up" : "font-semibold text-danger"}>{check.line}</p></>}
        {win && <p className="text-mut">Claim window (windows()): opened {new Date(win.start * 1000).toISOString()}, ends {new Date(win.claimUntil * 1000).toISOString()}, extend cap {new Date(win.extendCap * 1000).toISOString()}, paused {win.paused ? "yes" : "no"}, swept {win.sweptAt ? "yes" : "no"}.</p>}
      </section>
    </main>
  );
}

const DECLARE_MEASURED_TEXT = (k: Kind) => ({ migration: "32.64 STRK", token: "42.89 STRK", locker: "60.63 STRK" })[k];
