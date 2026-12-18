"use client";
// Deploy the Starknet FAST LANE from your own wallets (instant, trustless Arc -> Starknet; see
// web/cairo/fast_lane/src/lib.cairo and contracts/src/crosschain/UniFastLaneArc.sol). Four signatures:
//   1. Starknet: declare the FastLane class (once; ≈19 STRK);
//   2. Starknet: deploy it (mailbox, UniPad's Arc ISM, origin Arc, admin = your Starknet account);
//   3. Arc: deploy UniFastLaneArc (mailbox, hub, the Starknet lane);
//   4. Starknet: name the Arc lane on the Starknet lane (once, forever: the admin's only power).
// Progress is kept in this browser; nothing is sent anywhere but the chains.
import { useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { encodeAbiParameters, pad, type Address, type Hex } from "viem";
import { sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { hash } from "starknet";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { ConnectWallet } from "@/components/ConnectWallet";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { declareStarknet } from "@/lib/client/communityWallets";
import { sendStarknet, snCall } from "@/lib/client/multichainStarknet";
import { ensureChain } from "@/lib/client/exec";
import { STARKNET_WARP, normSn } from "@/lib/multichain/starknet";
import { hexFelt, u256 } from "@/lib/starknet/encode";
import { FASTLANE_ARC_BYTECODE, FASTLANE_CLASS_HASH, FASTLANE_COMPILED_CLASS_HASH } from "@/lib/generated/fastLane";

const ARC = 5042;
const MAILBOX_ARC: Address = "0x7f50C5776722630a0024fAE05fDe8b47571D7B39";
const HUB_ARC: Address = "0x5944E9c52e1278FFa66D42b8DEc7D643cE6b585B";
const W = STARKNET_WARP.mainnet;
const KEY = "unipad:fastlane:deploy:v1";
interface Progress { declareTx?: string; lane?: string; laneTx?: string; arcLane?: string; arcTx?: string; setTx?: string }
const load = (): Progress => { try { return JSON.parse(localStorage.getItem(KEY) ?? "{}"); } catch { return {}; } };

async function rpc<T>(method: string, params: unknown): Promise<T> {
  const r = await fetch(withBase("/api/starknet/rpc"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(String(j.error.message)), { code: j.error.code });
  return j.result as T;
}

export default function FastLaneDeployPage() {
  const { address: evm } = useAccount();
  const { conn, address: sn } = useStarknetWallet();
  const [p, setP] = useState<Progress>({});
  const [declared, setDeclared] = useState<boolean | null>(null);
  const [arcSet, setArcSet] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => { setP(load()); }, []);
  const save = (x: Progress) => { const n = { ...p, ...x }; setP(n); try { localStorage.setItem(KEY, JSON.stringify(n)); } catch { /* private mode */ } };
  useEffect(() => {
    rpc("starknet_getClass", { block_id: "latest", class_hash: FASTLANE_CLASS_HASH }).then(() => setDeclared(true)).catch(() => setDeclared(false));
  }, [p.declareTx]);
  useEffect(() => {
    if (!p.lane) return;
    snCall("mainnet", p.lane, "config").then((r) => setArcSet(BigInt(r[r.length - 2]) + (BigInt(r[r.length - 1]) << 128n) !== 0n ? "set" : "")).catch(() => setArcSet(null));
  }, [p.lane, p.setTx]);

  async function run(label: string, f: () => Promise<void>) {
    setErr(""); setBusy(label);
    try { await f(); } catch (e) { setErr(String((e as Error).message ?? e).slice(0, 300)); } finally { setBusy(""); }
  }
  const declare = () => run("Declaring…", async () => {
    if (!conn) throw new Error("Connect your Starknet wallet.");
    const cls = await (await fetch(withBase("/fastlane/FastLane.contract_class.json"))).json();
    const r = await declareStarknet(conn, cls, FASTLANE_COMPILED_CLASS_HASH);
    save({ declareTx: r.transaction_hash });
    for (let i = 0; i < 60; i++) { if (await rpc("starknet_getClass", { block_id: "latest", class_hash: FASTLANE_CLASS_HASH }).then(() => true).catch(() => false)) break; await new Promise((res) => setTimeout(res, 3000)); }
  });
  const deployLane = () => run("Deploying on Starknet…", async () => {
    if (!conn || !sn) throw new Error("Connect your Starknet wallet.");
    const salt = hexFelt(BigInt(hash.computePoseidonHash(hexFelt(BigInt(sn)), hexFelt(BigInt(Date.now())))) % (1n << 250n));
    const ctor = [hexFelt(BigInt(W.mailbox)), hexFelt(BigInt(W.ism)), hexFelt(ARC), hexFelt(BigInt(sn))];
    const lane = normSn(hash.calculateContractAddressFromHash(hash.computePedersenHash(hexFelt(BigInt(sn)), salt), FASTLANE_CLASS_HASH, ctor, W.udc));
    const tx = await sendStarknet(conn, [{ contract_address: W.udc, entry_point: "deploy_contract", calldata: [FASTLANE_CLASS_HASH, salt, "0x1", hexFelt(ctor.length), ...ctor] }]);
    save({ lane, laneTx: tx });
  });
  const deployArc = () => run("Deploying on Arc…", async () => {
    if (!evm || !p.lane) throw new Error("Connect your Arc wallet.");
    await ensureChain(ARC);
    const args = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "bytes32" }], [MAILBOX_ARC, HUB_ARC, pad(p.lane as Hex, { size: 32 })]);
    // a contract creation (no `to`): wagmi's per-chain typing can't express it
    const h = await sendTransaction(wagmiConfig, { chainId: ARC, account: evm, data: (FASTLANE_ARC_BYTECODE + args.slice(2)) as Hex } as never);
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: h });
    if (rc.status !== "success" || !rc.contractAddress) throw new Error("The Arc deploy failed.");
    save({ arcLane: rc.contractAddress, arcTx: h });
  });
  const setArc = () => run("Connecting the two lanes…", async () => {
    if (!conn || !p.lane || !p.arcLane) throw new Error("Connect your Starknet wallet.");
    const tx = await sendStarknet(conn, [{ contract_address: p.lane, entry_point: "set_arc_lane", calldata: u256(BigInt(p.arcLane)) }]);
    save({ setTx: tx });
  });

  const Step = ({ n, title, done, children }: { n: number; title: string; done: boolean; children?: React.ReactNode }) => (
    <div className="glass space-y-2 p-4">
      <div className="flex items-center justify-between"><b>{n}. {title}</b><span className={done ? "text-up" : "text-mut"}>{done ? "done ✓" : ""}</span></div>
      {!done && children}
    </div>
  );
  const all = !!(declared && p.lane && p.arcLane && (p.setTx || arcSet === "set"));
  return (
    <main className="mx-auto max-w-xl space-y-3 px-4 py-8">
      <h1 className="font-display text-xl font-bold">Deploy the Starknet fast lane</h1>
      <p className="text-sm text-mut">Instant, trustless Arc → Starknet moves. Four signatures from your own wallets: Starknet pays ≈19 STRK once to declare + a little gas; Arc a few cents.</p>
      <div className="flex flex-wrap gap-2"><StarknetConnect compact /><ConnectWallet /></div>
      <Step n={1} title="Declare the FastLane class (Starknet)" done={declared === true}>
        <button type="button" className="btn-primary btn-sm" disabled={!!busy || !conn || declared === null} onClick={() => void declare()}>{busy === "Declaring…" ? busy : "Declare (≈19 STRK)"}</button>
      </Step>
      <Step n={2} title="Deploy the Starknet lane" done={!!p.lane}>
        <button type="button" className="btn-primary btn-sm" disabled={!!busy || !conn || !declared} onClick={() => void deployLane()}>{busy === "Deploying on Starknet…" ? busy : "Deploy (Starknet)"}</button>
      </Step>
      <Step n={3} title="Deploy the Arc lane" done={!!p.arcLane}>
        <button type="button" className="btn-primary btn-sm" disabled={!!busy || !evm || !p.lane} onClick={() => void deployArc()}>{busy === "Deploying on Arc…" ? busy : "Deploy (Arc)"}</button>
      </Step>
      <Step n={4} title="Connect them (Starknet, once and for ever)" done={!!p.setTx || arcSet === "set"}>
        <button type="button" className="btn-primary btn-sm" disabled={!!busy || !conn || !p.lane || !p.arcLane} onClick={() => void setArc()}>{busy === "Connecting the two lanes…" ? busy : "Connect"}</button>
      </Step>
      {err && <p role="alert" className="text-sm text-warn">{err}</p>}
      {(p.lane || p.arcLane) && (
        <div className="glass space-y-1 p-4 font-mono text-[11px]">
          {p.lane && <div>Starknet lane: {p.lane}</div>}
          {p.arcLane && <div>Arc lane: {p.arcLane}</div>}
          {all && <p className="pt-2 font-sans text-sm text-up">Done. Send these two addresses back to Claude to switch the fast lane on.</p>}
        </div>
      )}
    </main>
  );
}
