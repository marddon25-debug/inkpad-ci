"use client";
/**
 * EVM PAD v3.2, PLATFORM OWNER: look up a launch, see who receives its creator streams, reassign
 * them, hand them to the community (snapshot -> publish proofs -> setCommunity), or lower its
 * platform fee. Every write is SIMULATED from the connected wallet first and only offered for
 * signing when the simulation passes; the contracts enforce ownership regardless (TimelockLocker
 * onlyOwner, LaunchToken.lowerPlatformFee = pad admin only, strictly lower).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { getAccount, readContract, signMessage, simulateContract, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { formatUnits, type Abi, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { shortAddr, fmtWei } from "@/lib/format";
import { tokenPad } from "@/lib/client/tokenPad";
import { padV32 } from "@/lib/client/padFee";
import { isAddr } from "@/lib/client/lockRead";
import { walletError } from "@/lib/client/walletError";
import { lockerAbi } from "@/lib/generated/locker.abi";
import { communityPoolAbi, receiverPowersAbi, type CommunityProofFile } from "@/lib/communityRewards";
import { LP_STATEMENT, evmRoles, lowerFeeOptions, modeLabel, parseReceiver, pctBps, publishMessage } from "@/lib/admin/padAdmin";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";

const padAbi = [
  { type: "function", name: "admin", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;
const ownerAbi = [{ type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
// LaunchToken (pad v3.2): contracts/src/LaunchToken.sol. The generated ABI predates lowerPlatformFee.
const tokenAbi = [
  { type: "function", name: "creator", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "platformFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "lowerPlatformFee", stateMutability: "nonpayable", inputs: [{ name: "v", type: "uint16" }], outputs: [] },
  { type: "error", name: "NotLaunchpad", inputs: [] },
  { type: "error", name: "FeeCap", inputs: [] },
] as const;

interface ChainState { v32: boolean; owner: string | null; admin: string | null; error?: string }
interface TokenInfo {
  token: Address; symbol: string; pad: Address; locker: Address; owner: string; admin: string; creator: string; feeBps: number;
  creatorRewards: string; creatorMode: number; taxReceiver: string; taxMode: number; pool: string | null; epoch: number;
}
interface Pending { label: string; detail: string; request: unknown; check?: string }
type Snap = { file: CommunityProofFile; holders: number; scanned: { from: number; to: number } };

const isZero = (a: string) => /^0x0+$/i.test(a);

export function EvmAdmin({ chains }: { chains: { key: string; label: string }[] }) {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [chainKey, setChainKey] = useState(chains[0]?.key ?? "");
  const cfg = useMemo(() => getChain(chainKey), [chainKey]);
  const [chainState, setChainState] = useState<ChainState | null>(null);

  // The chain's CURRENT pad: is it v3.2, and who owns it. Older pads on the same chain are older
  // code, so a chain whose current pad is not v3.2 has no v3.2 launch at all.
  useEffect(() => {
    let live = true;
    setChainState(null);
    const pad = cfg.contracts.launchpad as Address;
    const locker = cfg.contracts.locker as Address;
    if (!isAddr(pad) || !isAddr(locker)) { setChainState({ v32: false, owner: null, admin: null, error: "No v3 pad configured on this chain." }); return; }
    void (async () => {
      try {
        const { v32 } = await padV32(cfg.chainId, pad);
        const [owner, admin] = await Promise.all([
          readContract(wagmiConfig, { chainId: cfg.chainId, address: locker, abi: ownerAbi, functionName: "owner" }).catch(() => null),
          readContract(wagmiConfig, { chainId: cfg.chainId, address: pad, abi: padAbi, functionName: "admin" }).catch(() => null),
        ]);
        if (live) setChainState({ v32, owner: owner ? String(owner) : null, admin: admin ? String(admin) : null });
      } catch (e) {
        if (live) setChainState({ v32: false, owner: null, admin: null, error: walletError(e) });
      }
    })();
    return () => { live = false; };
  }, [cfg]);

  const chainRoles = evmRoles(address, chainState?.owner ?? null, chainState?.admin ?? null);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-sm text-mut" htmlFor="admin-evm-chain">Chain</label>
        <select id="admin-evm-chain" className="input w-auto py-1.5 text-sm" value={chainKey} onChange={(e) => setChainKey(e.target.value)}>
          {chains.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
        </select>
        {chainState && (
          <span className="text-xs text-mut">
            pad {shortAddr(cfg.contracts.launchpad)} · {chainState.v32 ? "v3.2" : "not v3.2"}
            {chainState.owner && <> · locker owner {shortAddr(chainState.owner)}</>}
            {chainState.admin && <> · pad admin {shortAddr(chainState.admin)}</>}
          </span>
        )}
      </div>

      {!chainState ? (
        <div className="glass p-4 text-sm text-mut">Reading {cfg.label}&apos;s pad…</div>
      ) : chainState.error ? (
        <div className="glass p-4 text-sm text-mut">{chainState.error}</div>
      ) : !chainState.v32 ? (
        <div className="glass p-4 text-sm text-mut">
          Gated off on {cfg.label}: its pad does not run pad v3.2 code (it does not answer <span className="font-mono">v3lpOff()</span>), so
          its launches have no per-launch platform fee and this page does not act on them.
        </div>
      ) : !isConnected || !address ? (
        <div className="glass space-y-2 p-4 text-sm text-mut">
          <p>Owner only. Connect the platform owner&apos;s wallet.</p>
          <ConnectWallet />
        </div>
      ) : !chainRoles.any ? (
        <div className="glass p-4 text-sm text-mut">
          Owner only. {shortAddr(address)} is neither {cfg.label}&apos;s locker owner nor its pad admin.
        </div>
      ) : (
        <TokenAdmin key={cfg.key} chainKey={cfg.key} account={address} toast={toast} />
      )}
    </div>
  );
}

function TokenAdmin({ chainKey, account, toast }: { chainKey: string; account: Address; toast: ReturnType<typeof useToast> }) {
  const cfg = getChain(chainKey);
  const [tokenText, setTokenText] = useState("");
  const [info, setInfo] = useState<TokenInfo | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [creatorTo, setCreatorTo] = useState("");
  const [taxTo, setTaxTo] = useState("");
  const [feeTo, setFeeTo] = useState<number | null>(null);
  const [excludeText, setExcludeText] = useState("");
  const [snap, setSnap] = useState<Snap | null>(null);
  const [published, setPublished] = useState<{ source: string; committed: boolean; root: string } | null>(null);

  const load = useCallback(async (raw: string) => {
    const t = raw.trim();
    setLoadErr("");
    setPending(null);
    setNote(null);
    if (!isAddr(t)) { setInfo(null); if (t) setLoadErr("Enter a token address."); return; }
    setLoading(true);
    try {
      const found = await tokenPad(cfg, t);
      if (!found) throw new Error(`No pad on ${cfg.label} launched this token.`);
      const pad = found.wiring.pad;
      const locker = found.wiring.locker;
      if (!(await padV32(cfg.chainId, pad)).v32) throw new Error("This token was launched on a pad older than v3.2: gated off.");
      const token = t as Address;
      const rd = <T,>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
        readContract(wagmiConfig, { chainId: cfg.chainId, address, abi, functionName, args } as never) as Promise<T>;
      const [owner, admin, recv, creator, fee, symbol] = await Promise.all([
        rd<string>(locker, ownerAbi as unknown as Abi, "owner"),
        rd<string>(pad, padAbi as unknown as Abi, "admin"),
        rd<readonly [string, number, string, number, string]>(locker, receiverPowersAbi as unknown as Abi, "receiverOf", [token]),
        rd<string>(token, tokenAbi as unknown as Abi, "creator"),
        rd<number>(token, tokenAbi as unknown as Abi, "platformFeeBps"),
        rd<string>(token, tokenAbi as unknown as Abi, "symbol").catch(() => ""),
      ]);
      const pool = isAddr(recv[4]) && !isZero(recv[4]) ? recv[4] : null;
      const epoch = pool ? Number(await rd<bigint>(pool as Address, communityPoolAbi as unknown as Abi, "epoch")) : 0;
      setInfo({
        token, symbol, pad, locker, owner, admin, creator, feeBps: Number(fee),
        creatorRewards: recv[0], creatorMode: Number(recv[1]), taxReceiver: recv[2], taxMode: Number(recv[3]), pool, epoch,
      });
    } catch (e) {
      setInfo(null);
      setLoadErr(walletError(e));
    } finally {
      setLoading(false);
    }
  }, [cfg]);

  const roles = evmRoles(account, info?.owner ?? null, info?.admin ?? null);

  /** Simulate from the connected wallet; offer the signature only when it passes. */
  async function prepare(label: string, call: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }, describe: (result: unknown) => { detail: string; check?: string }) {
    setBusy(label);
    setPending(null);
    setNote(null);
    try {
      const sim = await simulateContract(wagmiConfig, { chainId: cfg.chainId, account, ...call } as never) as { result: unknown; request: unknown };
      const d = describe(sim.result);
      setPending({ label, detail: d.detail, check: d.check, request: sim.request });
    } catch (e) {
      setNote({ ok: false, text: `Simulation failed, nothing to sign: ${walletError(e)}` });
    } finally {
      setBusy("");
    }
  }

  async function sign() {
    if (!pending || pending.check) return;
    setBusy("sign");
    try {
      if (getAccount(wagmiConfig).chainId !== cfg.chainId) await switchChain(wagmiConfig, { chainId: cfg.chainId });
      const hash = await writeContract(wagmiConfig, pending.request as never);
      const r = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: cfg.chainId });
      if (r.status !== "success") throw new Error(`Reverted on chain (${hash}).`);
      toast({ kind: "ok", text: `${pending.label}: done` });
      setNote({ ok: true, text: `${pending.label}: confirmed in ${hash}.` });
      setPending(null);
      setCreatorTo("");
      setTaxTo("");
      setFeeTo(null);
      if (info) await load(info.token);
    } catch (e) {
      setNote({ ok: false, text: walletError(e) });
    } finally {
      setBusy("");
    }
  }

  async function buildSnapshot() {
    if (!info) return;
    setBusy("snapshot");
    setSnap(null);
    setPublished(null);
    setNote(null);
    try {
      const exclude = excludeText.split(/[\s,]+/).filter((a) => isAddr(a)).join(",");
      const q = new URLSearchParams({ op: "snapshot", chain: cfg.key, token: info.token, ...(exclude ? { exclude } : {}) });
      const res = await fetch(withBase(`/api/evm-community?${q}`), { cache: "no-store" });
      const j = await res.json();
      if (!res.ok) throw new Error(j?.error ?? `HTTP ${res.status}`);
      setSnap(j as Snap);
      await checkPublished((j as Snap).file);
    } catch (e) {
      setNote({ ok: false, text: `Snapshot failed: ${walletError(e)}` });
    } finally {
      setBusy("");
    }
  }

  async function checkPublished(file: CommunityProofFile) {
    const q = new URLSearchParams({ op: "proof", chain: cfg.key, token: file.token, epoch: String(file.epoch) });
    const res = await fetch(withBase(`/api/evm-community?${q}`), { cache: "no-store" });
    if (res.status === 404) { setPublished(null); return; }
    const j = await res.json().catch(() => null);
    if (!res.ok || !j?.file) { setPublished(null); return; }
    setPublished({ source: j.source, committed: !!j.committed, root: String(j.file.root) });
  }

  async function publish() {
    if (!snap) return;
    setBusy("publish");
    setNote(null);
    try {
      const issuedAt = Date.now();
      const signature = await signMessage(wagmiConfig, { account, message: publishMessage(snap.file, issuedAt) });
      const res = await fetch(withBase("/api/evm-community"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chain: cfg.key, file: snap.file, issuedAt, signature }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j?.error ?? `HTTP ${res.status}`);
      await checkPublished(snap.file);
      setNote({ ok: true, text: `Proofs for epoch ${snap.file.epoch} published. Holders can claim as soon as setCommunity is confirmed.` });
    } catch (e) {
      setNote({ ok: false, text: `Publish failed: ${walletError(e)}` });
    } finally {
      setBusy("");
    }
  }

  function download() {
    if (!snap) return;
    const blob = new Blob([JSON.stringify(snap.file, null, 1) + "\n"], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `epoch-${snap.file.epoch}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1_000);
  }

  const feeOptions = info ? lowerFeeOptions(info.feeBps) : [];
  const feeLow = feeTo !== null && feeOptions.includes(feeTo) ? feeTo : (feeOptions[0] ?? null);
  const creatorParsed = parseReceiver(creatorTo, info?.locker);
  const taxParsed = parseReceiver(taxTo, info?.locker);
  const snapReady = !!snap && !!published && published.root.toLowerCase() === snap.file.root.toLowerCase();
  const explorer = (a: string) => (cfg.explorer ? `${cfg.explorer.replace(/\/$/, "")}/address/${a}` : undefined);
  const who = (a: string) => <a className="font-mono hover:text-fg" href={explorer(a)} target="_blank" rel="noreferrer">{shortAddr(a)}</a>;

  return (
    <div className="space-y-3">
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void load(tokenText); }}>
        <input className="input min-w-0 flex-1 py-1.5 font-mono text-sm" placeholder="Token address (0x…)" aria-label="Token address" value={tokenText} onChange={(e) => setTokenText(e.target.value.trim())} />
        <button type="submit" className="btn-primary btn-sm" disabled={loading}>{loading ? "Reading…" : "Look up"}</button>
      </form>
      {loadErr && <p className="text-sm text-warn">{loadErr}</p>}

      {info && (
        <>
          <div className="glass space-y-2 p-4 text-sm">
            <p className="font-semibold text-fg">{info.symbol || shortAddr(info.token)} on {cfg.label}</p>
            <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 text-xs">
              <dt className="text-mut">Creator</dt><dd>{who(info.creator)} <span className="text-mut">(fixed in the token)</span></dd>
              <dt className="text-mut">LP-fee receiver</dt><dd>{info.creatorMode === 2 ? "community pool" : who(info.creatorRewards)} <span className="text-mut">· {modeLabel(info.creatorMode)}</span></dd>
              <dt className="text-mut">Tax receiver</dt><dd>{info.taxMode === 2 ? "community pool" : who(info.taxReceiver)} <span className="text-mut">· {modeLabel(info.taxMode)}</span></dd>
              <dt className="text-mut">Community pool</dt><dd>{info.pool ? <>{who(info.pool)} <span className="text-mut">· {info.epoch} epoch{info.epoch === 1 ? "" : "s"}</span></> : <span className="text-mut">none yet</span>}</dd>
              <dt className="text-mut">Platform fee</dt><dd>{pctBps(info.feeBps)} of every trade, on chain</dd>
              <dt className="text-mut">Pad · locker</dt><dd>{who(info.pad)} · {who(info.locker)}</dd>
            </dl>
            <p className="rounded-lg border border-line p-2 text-xs text-mut">{LP_STATEMENT}</p>
            <p className="text-xs text-mut">
              Your wallet: {roles.receivers ? "locker owner (receiver powers)" : "not the locker owner"} · {roles.fee ? "pad admin (fee)" : "not the pad admin"}.
            </p>
          </div>

          {roles.receivers && (
            <div className="glass space-y-3 p-4 text-sm">
              <p className="font-semibold text-fg">Reassign the creator&apos;s streams</p>
              <p className="text-xs text-mut">
                Type an address, or <span className="font-mono">creator</span> to restore the default. Moving a stream away from the community
                closes the open epoch once neither stream points at it; what it accrued stays claimable.
              </p>
              <div className="flex gap-2">
                <input className="input min-w-0 flex-1 py-1.5 font-mono text-xs" placeholder="New LP-fee receiver" aria-label="New LP-fee receiver" value={creatorTo} onChange={(e) => setCreatorTo(e.target.value)} />
                <button type="button" className="btn-ghost btn-sm" disabled={!!busy || !creatorParsed.ok}
                  onClick={() => creatorParsed.ok && prepare("Set LP-fee receiver", { address: info.locker, abi: lockerAbi as unknown as Abi, functionName: "setCreatorReceiver", args: [info.token, creatorParsed.address] },
                    () => ({ detail: `LP-fee share of ${info.symbol || "this token"} → ${creatorParsed.restore ? "the creator (default)" : creatorParsed.address}` }))}>
                  {busy === "Set LP-fee receiver" ? "Simulating…" : "Simulate"}
                </button>
              </div>
              {creatorTo && !creatorParsed.ok && <p className="text-xs text-warn">{creatorParsed.error}</p>}
              <div className="flex gap-2">
                <input className="input min-w-0 flex-1 py-1.5 font-mono text-xs" placeholder="New tax receiver" aria-label="New tax receiver" value={taxTo} onChange={(e) => setTaxTo(e.target.value)} />
                <button type="button" className="btn-ghost btn-sm" disabled={!!busy || !taxParsed.ok}
                  onClick={() => taxParsed.ok && prepare("Set tax receiver", { address: info.locker, abi: lockerAbi as unknown as Abi, functionName: "setTaxReceiver", args: [info.token, taxParsed.address] },
                    () => ({ detail: `Creator tax of ${info.symbol || "this token"} → ${taxParsed.restore ? "the creator (default)" : taxParsed.address}` }))}>
                  {busy === "Set tax receiver" ? "Simulating…" : "Simulate"}
                </button>
              </div>
              {taxTo && !taxParsed.ok && <p className="text-xs text-warn">{taxParsed.error}</p>}
            </div>
          )}

          {roles.receivers && (
            <div className="glass space-y-3 p-4 text-sm">
              <p className="font-semibold text-fg">Community mode</p>
              <p className="text-xs text-mut">
                1. Snapshot every holder now (pools, pad, lockers, vaults and other machinery excluded). 2. Publish the merkle proofs, signed by
                this wallet, so holders can claim. 3. Commit the root on chain with <span className="font-mono">setCommunity</span>: both the
                LP-fee share and the creator tax then go to the holders, pro rata, epoch by epoch.
              </p>
              <textarea className="input min-h-[2.5rem] w-full py-1.5 font-mono text-xs" placeholder="Extra addresses to exclude (optional: exchanges, the rugging creator's wallets…)"
                aria-label="Extra addresses to exclude" value={excludeText} onChange={(e) => setExcludeText(e.target.value)} />
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={buildSnapshot}>{busy === "snapshot" ? "Scanning transfers…" : "1. Build snapshot"}</button>
                <button type="button" className="btn-ghost btn-sm" disabled={!!busy || !snap} onClick={publish}>{busy === "publish" ? "Publishing…" : "2. Sign & publish proofs"}</button>
                <button type="button" className="btn-ghost btn-sm" disabled={!snap} onClick={download}>Download proof file</button>
                <button type="button" className="btn-primary btn-sm" disabled={!!busy || !snapReady}
                  onClick={() => snap && prepare("Start community mode", { address: info.locker, abi: lockerAbi as unknown as Abi, functionName: "setCommunity", args: [info.token, snap.file.root as Hex, BigInt(snap.file.total), snap.file.snapshotRef] },
                    (r) => {
                      const [pool, epoch] = r as readonly [string, bigint];
                      return {
                        detail: `Both streams → community pool ${pool}, epoch ${epoch} (${snap.holders} holders, root ${snap.file.root.slice(0, 10)}…)`,
                        check: Number(epoch) !== snap.file.epoch ? `The chain would open epoch ${epoch}, but the snapshot is for epoch ${snap.file.epoch}: build it again.` : undefined,
                      };
                    })}>
                  {busy === "Start community mode" ? "Simulating…" : "3. Simulate setCommunity"}
                </button>
              </div>
              {snap && (
                <div className="space-y-1 text-xs text-mut">
                  <p>
                    Epoch {snap.file.epoch} · block {snap.file.snapshotBlock} · {snap.holders} holders · total {fmtWei(BigInt(snap.file.total), 18, info.symbol)}
                    {" "}· root <span className="font-mono">{snap.file.root.slice(0, 18)}…</span>
                  </p>
                  <ul className="space-y-0.5">
                    {Object.entries(snap.file.holders).sort((a, b) => (BigInt(b[1].weight) > BigInt(a[1].weight) ? 1 : -1)).slice(0, 5).map(([a, h]) => (
                      <li key={a} className="font-mono">{shortAddr(a)} · {(Number((BigInt(h.weight) * 10_000n) / BigInt(snap.file.total)) / 100).toFixed(2)}%</li>
                    ))}
                  </ul>
                  <p>
                    {published
                      ? published.root.toLowerCase() === snap.file.root.toLowerCase()
                        ? `Published (${published.source === "kv" ? "app store" : "static file"})${published.committed ? ", already committed on chain" : ""}.`
                        : "A different snapshot is published for this epoch: publish this one before committing it."
                      : "Not published yet."}
                    {" "}Static copy, if you publish with a deploy instead: <span className="font-mono">web/public/community/{cfg.key}/{snap.file.token}/epoch-{snap.file.epoch}.json</span>
                  </p>
                </div>
              )}
            </div>
          )}

          {roles.fee && (
            <div className="glass space-y-2 p-4 text-sm">
              <p className="font-semibold text-fg">Lower the platform fee</p>
              {feeOptions.length === 0 ? (
                <p className="text-xs text-mut">The platform fee is already 0%.</p>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-mut">From {pctBps(info.feeBps)} to</span>
                  <select className="input w-24 py-1 text-right font-mono text-xs" aria-label="New platform fee" value={feeLow ?? ""} onChange={(e) => setFeeTo(Number(e.target.value))}>
                    {feeOptions.map((b) => <option key={b} value={b}>{pctBps(b)}</option>)}
                  </select>
                  <button type="button" className="btn-ghost btn-sm" disabled={!!busy || feeLow === null}
                    onClick={() => feeLow !== null && prepare("Lower platform fee", { address: info.token, abi: tokenAbi as unknown as Abi, functionName: "lowerPlatformFee", args: [feeLow] },
                      () => ({ detail: `Platform fee of ${info.symbol || "this token"}: ${pctBps(info.feeBps)} → ${pctBps(feeLow)} (one way: it can never go back up)` }))}>
                    {busy === "Lower platform fee" ? "Simulating…" : "Simulate"}
                  </button>
                </div>
              )}
            </div>
          )}

          {pending && (
            <div className="glass space-y-2 border border-acc/40 p-4 text-sm">
              <p className="font-semibold text-fg">{pending.check ? "Simulation result does not match" : "Simulation passed"}: {pending.label}</p>
              <p className="break-all text-xs text-mut">{pending.detail}</p>
              {pending.check && <p className="text-xs text-warn">{pending.check}</p>}
              <div className="flex gap-2">
                <button type="button" className="btn-primary btn-sm" disabled={!!busy || !!pending.check} onClick={sign}>{busy === "sign" ? "Waiting for the wallet…" : "Sign with this wallet"}</button>
                <button type="button" className="btn-ghost btn-sm" disabled={busy === "sign"} onClick={() => setPending(null)}>Cancel</button>
              </div>
            </div>
          )}
          {note && <p className={note.ok ? "text-sm text-acc" : "text-sm text-warn"}>{note.text}</p>}
        </>
      )}
    </div>
  );
}
