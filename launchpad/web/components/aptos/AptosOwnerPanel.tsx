"use client";
/**
 * Aptos section of the /owner dashboard (chain `aptos` = the test deployment, `aptos-mainnet` once move-mainnet.json
 * has an entry):
 *  1. Overview: the live Config (admin, treasury, fees, curve, paused) read from the module's `config` view.
 *  2. Admin actions (the connected wallet must be the admin; the module checks it too): treasury, fee split,
 *     platform share, supply cut, launch fees, curve, pause, admin transfer, a market's creator-fee receiver. Each is
 *     simulated first and signed by the wallet.
 *  3. Mainnet publish (while no mainnet entry exists): the checked-in bytes (lib/generated/aptos-launchpad-publish.json)
 *     re-addressed to the connected wallet, simulated on MAINNET, signed only by the owner. IMMUTABLE. Afterwards: the
 *     move-mainnet.json entry to paste, then a redeploy turns Aptos mainnet on.
 * Nothing is ever signed or published by this app on its own.
 */
import { useEffect, useMemo, useState } from "react";
import { AptosWalletAdapterProvider, useWallet } from "@aptos-labs/wallet-adapter-react";
import { Network } from "@aptos-labs/ts-sdk";
import type { LaunchpadChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { AptosHubBridge } from "@/components/wallet/AptosHubBridge";
import { NetworkConnectPrompt } from "@/components/wallet/WalletButton";
import moveMainnetJson from "@/lib/generated/move-mainnet.json";
import publishBytes from "@/lib/generated/aptos-launchpad-publish.json";
import { aptosAdminCall, aptosLong, aptosMainnetEntry, aptosPublishPayload, aptosRegistryFor, type AptosAdminAction, type AptosPublishBytes } from "@/lib/aptos/ownerAdmin";
import { confirmAptosTx, explainAptosAbort } from "@/lib/move/aptosLaunchpad";
import { aptosPresimulate } from "@/lib/client/aptosPrep";

const PUB = publishBytes as unknown as AptosPublishBytes;
const NET: Record<string, Network> = { devnet: Network.DEVNET, testnet: Network.TESTNET, mainnet: Network.MAINNET };
const MAINNET_RPC = "https://api.mainnet.aptoslabs.com/v1";
const RESULT_KEY = "unipad:aptos-mainnet-publish";
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a);
const pct = (b: unknown) => `${(Number(b ?? 0) / 100).toFixed(2)}%`;
const apt = (o: unknown) => `${(Number(o ?? 0) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 4 })} APT`;

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return <div className="flex items-center justify-between gap-3 border-b border-white/5 py-1.5 text-sm last:border-0"><span className="text-mut">{k}</span><span className="text-right font-mono text-fg">{v}</span></div>;
}

async function viewConfig(rpc: string, mod: string): Promise<Record<string, unknown> | null> {
  try {
    const r = await fetch(`${rpc}/view`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ function: `${mod}::launchpad::config`, type_arguments: [], arguments: [] }), cache: "no-store" });
    const j = await r.json();
    return r.ok && Array.isArray(j) ? (j[0] as Record<string, unknown>) : null;
  } catch { return null; }
}

export function AptosOwnerPanel({ cfg }: { cfg: LaunchpadChain }) {
  const m = cfg.move!;
  const mainnetLive = !!(moveMainnetJson as { aptos: unknown }).aptos;
  const [tab, setTab] = useState<"overview" | "publish">("overview");
  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        <button className={tab === "overview" ? "btn-primary text-sm" : "btn-ghost text-sm"} onClick={() => setTab("overview")}>{cfg.label} admin</button>
        {!mainnetLive && <button className={tab === "publish" ? "btn-primary text-sm" : "btn-ghost text-sm"} onClick={() => setTab("publish")}>Aptos MAINNET publish</button>}
      </div>
      {tab === "overview"
        ? <AptosWallet key={`net-${m.network}`} network={m.network}><Overview cfg={cfg} /></AptosWallet>
        : <AptosWallet key="publish-mainnet" network="mainnet"><Publish /></AptosWallet>}
    </div>
  );
}

function AptosWallet({ network, children }: { network: string; children: React.ReactNode }) {
  return <AptosWalletAdapterProvider autoConnect dappConfig={{ network: NET[network] ?? Network.MAINNET }}><AptosHubBridge />{children}</AptosWalletAdapterProvider>;
}

function useSend(rpc: string, network: string) {
  const { account, signAndSubmitTransaction, network: wnet } = useWallet();
  const toast = useToast();
  const addr = account?.address ? aptosLong(String(account.address)) ?? "" : "";
  const onNet = (wnet?.name ?? "").toLowerCase() === network;
  async function send(data: { function: `${string}::${string}::${string}`; functionArguments: unknown[] }, label: string): Promise<string | null> {
    if (!addr) { toast({ kind: "err", text: "Connect the owner's Aptos wallet." }); return null; }
    if (!onNet) { toast({ kind: "err", text: `Switch the wallet to Aptos ${network}.` }); return null; }
    const sim = await aptosPresimulate(network as "mainnet", addr, account?.publicKey, data as never);
    if (sim && !sim.ok) { toast({ kind: "err", text: `Simulation: ${explainAptosAbort(new Error(sim.error))}` }); return null; }
    try {
      const res = await signAndSubmitTransaction({ data: data as never, ...(sim?.ok ? { options: { maxGasAmount: sim.maxGas } } : {}) });
      await confirmAptosTx(rpc, res.hash);
      toast({ kind: "ok", text: `${label}: done` });
      return res.hash;
    } catch (e) { toast({ kind: "err", text: explainAptosAbort(e) }); return null; }
  }
  return { addr, onNet, send };
}

function Overview({ cfg }: { cfg: LaunchpadChain }) {
  const m = cfg.move!;
  const rpc = m.rpcUrl.replace(/\/$/, "");
  const mod = aptosLong(m.moduleAddress ?? "") ?? "";
  const [c, setC] = useState<Record<string, unknown> | null>(null);
  const [tick, setTick] = useState(0);
  const { addr, onNet, send } = useSend(rpc, m.network);
  const [f, setF] = useState<Record<string, string>>({});
  useEffect(() => { void viewConfig(rpc, mod).then(setC); }, [rpc, mod, tick]);
  const isAdmin = !!addr && !!c && aptosLong(String(c.admin ?? "")) === addr;
  const v = (k: string) => f[k] ?? "";
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setF((o) => ({ ...o, [k]: e.target.value.trim() }));
  const big = (k: string) => (/^\d+$/.test(v(k)) ? BigInt(v(k)) : null);
  async function act(a: AptosAdminAction, label: string) {
    let data;
    try { data = aptosAdminCall(mod, a); } catch (e) { alert((e as Error).message); return; }
    if (await send(data, label)) setTimeout(() => setTick((t) => t + 1), 500);
  }
  if (!addr) return <NetworkConnectPrompt network="aptos" title="Connect the owner's Aptos wallet" />;
  return (
    <div className="space-y-4">
      <div className="glass p-4">
        <p className="label mb-2">Module {short(mod)} · registry {short(aptosRegistryFor(mod))}</p>
        {!c ? <p className="text-sm text-mut">Reading the config…</p> : (
          <>
            <Row k="Admin" v={short(String(c.admin))} />
            <Row k="Treasury (platform fees)" v={short(String(c.treasury))} />
            <Row k="Platform fee / creator fee" v={`${pct(c.platform_fee_bps)} / ${pct(c.creator_fee_bps)}`} />
            <Row k="Platform share of creator fee" v={pct(c.platform_share_bps)} />
            <Row k="Supply cut" v={pct(c.supply_cut_bps)} />
            <Row k="Create / graduation fee" v={`${apt(c.create_fee)} / ${apt(c.graduation_fee)}`} />
            <Row k="Virtual APT (curve)" v={apt(c.virtual_native)} />
            <Row k="Launches paused" v={String(c.paused)} />
          </>
        )}
        <p className="mt-2 text-[11px] text-mut">{isAdmin ? "You are the admin." : `Connected ${short(addr)} is not the admin: the module refuses its calls.`}{!onNet && ` Switch the wallet to Aptos ${m.network}.`}</p>
      </div>
      {isAdmin && (
        <div className="glass space-y-3 p-4 text-sm">
          <div className="flex gap-2"><input className="input" placeholder="Treasury address" value={v("treasury")} onChange={set("treasury")} /><button className="btn-ghost text-xs" onClick={() => act({ kind: "treasury", treasury: v("treasury") }, "Treasury")}>Set</button></div>
          <div className="flex gap-2"><input className="input" placeholder="Platform fee bps (≤600)" value={v("pf")} onChange={set("pf")} /><input className="input" placeholder="Creator fee bps (≤500)" value={v("cf")} onChange={set("cf")} /><button className="btn-ghost text-xs" onClick={() => big("pf") !== null && big("cf") !== null && act({ kind: "feeSplit", platformFeeBps: big("pf")!, creatorFeeBps: big("cf")! }, "Fee split")}>Set</button></div>
          <div className="flex gap-2"><input className="input" placeholder="Platform share of creator fee bps (≤5000)" value={v("ps")} onChange={set("ps")} /><button className="btn-ghost text-xs" onClick={() => big("ps") !== null && act({ kind: "platformShare", bps: big("ps")! }, "Platform share")}>Set</button></div>
          <div className="flex gap-2"><input className="input" placeholder="Supply cut bps (≤100)" value={v("sc")} onChange={set("sc")} /><button className="btn-ghost text-xs" onClick={() => big("sc") !== null && act({ kind: "supplyCut", bps: big("sc")! }, "Supply cut")}>Set</button></div>
          <div className="flex gap-2"><input className="input" placeholder="Create fee (octas)" value={v("crf")} onChange={set("crf")} /><input className="input" placeholder="Graduation fee (octas)" value={v("gf")} onChange={set("gf")} /><button className="btn-ghost text-xs" onClick={() => big("crf") !== null && big("gf") !== null && act({ kind: "launchFees", createFee: big("crf")!, graduationFee: big("gf")! }, "Launch fees")}>Set</button></div>
          <div className="flex gap-2"><input className="input" placeholder="Market token" value={v("tok")} onChange={set("tok")} /><input className="input" placeholder="Creator-fee receiver" value={v("rcv")} onChange={set("rcv")} /><button className="btn-ghost text-xs" onClick={() => act({ kind: "creatorReceiver", token: v("tok"), receiver: v("rcv") }, "Receiver")}>Set</button></div>
          <div className="flex gap-2"><input className="input" placeholder="New admin (two-step: they accept)" value={v("adm")} onChange={set("adm")} /><button className="btn-ghost text-xs" onClick={() => act({ kind: "transferAdmin", to: v("adm") }, "Admin transfer")}>Propose</button></div>
          <button className="btn-ghost text-xs" onClick={() => act({ kind: "paused", paused: !(c?.paused === true) }, c?.paused ? "Unpause" : "Pause")}>{c?.paused ? "Unpause new launches" : "Pause new launches (trading never pauses)"}</button>
        </div>
      )}
    </div>
  );
}

function Publish() {
  const { addr, onNet, send } = useSend(MAINNET_RPC, "mainnet");
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [existing, setExisting] = useState<boolean | null>(null);
  const [result, setResult] = useState<string>(() => { try { return localStorage.getItem(RESULT_KEY) ?? ""; } catch { return ""; } });
  const payload = useMemo(() => { try { return addr ? aptosPublishPayload(PUB, addr) : null; } catch { return null; } }, [addr]);
  useEffect(() => {
    if (!addr) return;
    fetch(`${MAINNET_RPC}/accounts/${addr}/resource/0x1::code::PackageRegistry`).then(async (r) => {
      if (r.status === 404) return setExisting(false);
      const j = await r.json().catch(() => null);
      setExisting(!!j?.data?.packages?.some((p: { name: string }) => p.name === PUB.package));
    }).catch(() => setExisting(null));
  }, [addr]);
  async function publish() {
    if (!payload || !ack) return;
    setBusy(true);
    const hash = await send({ function: payload.function, functionArguments: payload.functionArguments }, "Publish");
    setBusy(false);
    if (hash) {
      const entry = JSON.stringify(aptosMainnetEntry(addr, hash));
      setResult(entry);
      try { localStorage.setItem(RESULT_KEY, entry); } catch { /* shown on screen anyway */ }
    }
  }
  if (!addr) return <NetworkConnectPrompt network="aptos" title="Connect the owner's Aptos wallet (mainnet)" />;
  return (
    <div className="glass space-y-3 p-4 text-sm">
      <p>Publishes <b>{PUB.package}</b> (IMMUTABLE) on <b>Aptos mainnet</b> from <span className="font-mono">{short(addr)}</span>. That wallet becomes the module address, the admin and the treasury (change the treasury after). The bytes are the checked-in build (code sha256 <span className="font-mono">{PUB.codeSha256.slice(0, 16)}…</span>) re-addressed to this wallet; <code>node scripts/aptos-build-publish-bytes.mjs --check</code> proves that equals a direct compile. Measured cost ≈0.16 APT (153k gas units on devnet).</p>
      <Row k="Module address" v={short(addr)} />
      <Row k="Registry" v={short(aptosRegistryFor(addr))} />
      <Row k="Wallet on mainnet" v={onNet ? "yes" : "no: switch it"} />
      <Row k="Already published from this wallet" v={existing === null ? "…" : existing ? "YES (publishing again aborts)" : "no"} />
      <label className="flex items-start gap-2 text-[12px]"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> <span>I am the platform owner. This publishes an IMMUTABLE package on Aptos mainnet with real APT; it cannot be undone or upgraded. It is simulated first.</span></label>
      <button className="btn-primary text-sm" disabled={busy || !ack || !onNet || !payload || existing === true} onClick={publish}>{busy ? "Waiting for wallet…" : "Simulate, sign & publish (mainnet)"}</button>
      {result && (
        <div className="space-y-1">
          <p className="text-[12px] text-up">Published. Put this in <code>lib/generated/move-mainnet.json</code> as <code>&quot;aptos&quot;</code>, then redeploy to turn on Aptos mainnet:</p>
          <pre className="overflow-x-auto rounded bg-black/40 p-2 text-[11px]">{result}</pre>
        </div>
      )}
    </div>
  );
}
