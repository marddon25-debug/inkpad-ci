"use client";
// Mounted once (components/Providers.tsx). Wires wagmi and the Starknet store into the shared
// wallet hub, runs the one quiet reconnect per page load, keeps the account values fresh, and
// renders the sheet when something opens it.
import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { createPortal } from "react-dom";
import { useAccount, useConnect, useDisconnect } from "wagmi";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { registerEvm, restoreAll } from "@/lib/client/wallets/adapters";
import { closeWalletSheet, doneRestoring, forget, getHub, report, setValues, type NetValue } from "@/lib/client/wallets/hub";
import { brandFromEthFlags, catalogEntry, walletBrand, NETWORKS, type DetectedWallet, type Network } from "@/lib/client/wallets/core";
import { useHub } from "@/lib/client/wallets/useWallets";
import { withBase } from "@/lib/basePath";
import { INKPAD_SITE } from "@/lib/inkpad/site";
import { siteNameHere } from "@/lib/site";
import { part } from "@/lib/inkpad/parts";

// The sheet (with its PnL summary) is code every page carried but only an opened sheet renders: it loads in its own
// chunk, fetched while the browser is idle after first paint so the first open is still instant.
// (INK Launcher draws its own window: components/inkpad/InkWalletSheet.tsx, on the same hub.)
const loadSheet = (): Promise<ComponentType> => (siteNameHere() === "INK Launcher"
  ? import("@/components/inkpad/InkWalletSheet").then((m) => m.InkWalletSheet)
  : import("./WalletSheet").then((m) => m.WalletSheet));

/** Where the window will stand while its code is on its way, and what stands there when it does not come. */
function Coming({ gone }: { gone: boolean }) {
  const [late, setLate] = useState(false);
  useEffect(() => { const t = setTimeout(() => setLate(true), 3_000); return () => clearTimeout(t); }, []);
  return (
    <div className="lq lq-wal" data-ink-wallet-coming={gone ? "gone" : "wait"}>
      <div className={gone ? "lq-wal-veil" : "absolute inset-0"} onClick={closeWalletSheet} aria-hidden />
      {gone ? (
        <div role="dialog" aria-modal="true" aria-label="Your wallets" className="lq-wal-in" data-at="mid">
          <div className="lq-wal-body" role="alert">
            <p className="lq-wal-none">The wallet window did not load.</p>
            <button type="button" className="lq-wal-line" onClick={() => window.location.reload()}>Load the page again</button>
            <button type="button" className="lq-wal-line" onClick={closeWalletSheet}>Close</button>
          </div>
        </div>
      ) : (
        <span role="status" aria-label="Opening your wallets" className="absolute left-1/2 top-1/2 flex min-h-[64px] min-w-[64px] -translate-x-1/2 -translate-y-1/2 items-center justify-center gap-3 rounded-full bg-[#1b0c3d] px-5 text-[14px] font-semibold shadow-[0_18px_40px_-12px_rgb(5_1_18/0.9)]">
          <span aria-hidden className="h-6 w-6 shrink-0 animate-spin rounded-full border-2 border-white border-t-transparent" />
          {late ? <span className="whitespace-nowrap">Waiting for the connection…</span> : null}
        </span>
      )}
    </div>
  );
}

export function WalletHost() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  // The preloaded sheet is rendered DIRECTLY once its module is here: through next/dynamic (React.lazy) the first render
  // still suspends, and React throttles revealing a resolved fallback, so the first open took ~420 ms on a phone even with
  // the chunk preloaded (2nd open ~50 ms; measured 2026-11-11).
  const [LoadedSheet, setLoadedSheet] = useState<ComponentType | null>(null);
  useEffect(() => {
    const w = window as unknown as { requestIdleCallback?: (cb: () => void) => number };
    const go = () => { part(loadSheet).then((c) => setLoadedSheet(() => c)).catch(() => {}); };
    if (w.requestIdleCallback) w.requestIdleCallback(go);
    else setTimeout(go, 2_000);
  }, []);
  const hub = useHub();
  // A press that beats the idle preload, or comes after one that failed, asks for it itself. (React keeps a part that once
  // failed as failed for good, and this one stands outside every page: without a line it took the whole site down.)
  const [gone, setGone] = useState(false), up = hub.sheet.open;
  useEffect(() => {
    if (!up || LoadedSheet) return;
    let on = true;
    setGone(false);
    part(loadSheet).then((c) => { if (on) setLoadedSheet(() => c); }, () => { if (on) setGone(true); });
    return () => { on = false; };
  }, [up, LoadedSheet]);

  // ── EVM through wagmi: ONE connection for every EVM chain. No chainId is passed at connect, so
  // connecting never asks for a network switch; each write path switches (or adds) the chain it
  // signs on, at signing time, with one prompt (lib/client/exec.ts and friends).
  const { address, connector, status } = useAccount();
  const { connectors, connectAsync } = useConnect();
  const { disconnectAsync } = useDisconnect();
  const live = useRef(connectors);
  live.current = connectors;
  const inUse = useRef(connector);
  inUse.current = connector;
  useEffect(() => {
    if (!mounted) return;
    const eth = (window as unknown as { ethereum?: Record<string, unknown> }).ethereum;
    const hasProvider = typeof eth !== "undefined";
    // EIP-6963 lists each installed wallet; the generic shim only when nothing announced itself
    // but window.ethereum exists (it would otherwise duplicate whichever wallet owns it). That
    // legacy provider is named by its own flags (isRabby, isPhantom…), not "Browser wallet".
    const legacyName = catalogEntry(brandFromEthFlags(eth) ?? "")?.name ?? "Browser wallet";
    const discovered = connectors.filter((c) => c.type === "injected" && c.id !== "injected");
    const list: DetectedWallet[] = connectors
      .filter((c) => (c.id === "injected" ? discovered.length === 0 && hasProvider : true))
      .map((c) => ({
        net: "evm" as const,
        key: c.uid,
        name: c.id === "injected" ? legacyName : c.id === "walletConnect" ? "WalletConnect" : c.name,
        icon: String((c as { icon?: string }).icon ?? ""),
        rdns: c.type === "injected" && c.id !== "injected" ? c.id : undefined,
        web: c.id === "walletConnect",
      }));
    registerEvm({
      connect: async (uid, instead) => {
        const c = live.current.find((x) => x.uid === uid), was = instead ? inUse.current : undefined;
        if (!c) throw new Error("That wallet is no longer available.");
        if (was?.uid === c.uid) await disconnectAsync(); // (wagmi refuses to connect the one in use)
        const r = await connectAsync({ connector: c });
        // (wagmi holds both until now; the last one that connected is the one in use)
        if (was && was.uid !== c.uid) await disconnectAsync({ connector: was }).catch(() => {});
        return { name: c.id === "injected" ? legacyName : c.name, icon: String((c as { icon?: string }).icon ?? ""), address: String(r.accounts[0] ?? "") };
      },
      disconnect: async () => { await disconnectAsync(); },
    }, list);
  }, [mounted, connectors, connectAsync, disconnectAsync]);

  const evmWas = useRef(false);
  useEffect(() => {
    if (status === "connected" && address && connector) {
      evmWas.current = true;
      const legacy = catalogEntry(brandFromEthFlags((window as unknown as { ethereum?: Record<string, unknown> }).ethereum) ?? "")?.name;
      const name = connector.id === "injected" ? legacy ?? "Browser wallet" : connector.name;
      report("evm", { name, brand: walletBrand(name, connector.type === "injected" ? connector.id : undefined), icon: String((connector as { icon?: string }).icon ?? ""), address });
    } else if (status === "disconnected") {
      if (evmWas.current) report("evm", null);
      evmWas.current = false;
      // Disconnected inside the extension: forget the remembered wallet once wagmi's reconnect has had its
      // turn, so every reload doesn't sit on "Reconnecting…" for seconds.
    }
    if (status === "connected" || (status === "disconnected" && mounted)) {
      // wagmi's reconnect has had its turn once it leaves "reconnecting".
      const t = setTimeout(() => doneRestoring("evm"), status === "connected" ? 0 : 1500);
      const f = status === "disconnected" ? setTimeout(() => { if (getHub().remembered?.evm && !getHub().conns.evm) forget("evm"); }, 2_000) : undefined;
      return () => { clearTimeout(t); if (f) clearTimeout(f); };
    }
  }, [status, address, connector, mounted]);

  // ── Starknet: the store every STARKPad component already shares (it reconnects itself) ──────
  const sn = useStarknetWallet();
  const snWas = useRef(false);
  useEffect(() => {
    if (sn.conn && sn.address) {
      snWas.current = true;
      report("starknet", { name: sn.conn.wallet.name, icon: sn.conn.wallet.icon, address: sn.address });
    } else if (snWas.current) {
      snWas.current = false;
      report("starknet", null);
    }
  }, [sn.conn, sn.address]);
  useEffect(() => {
    if (!mounted) return;
    restoreAll();
    const t = setTimeout(() => doneRestoring("starknet"), 3500);
    return () => clearTimeout(t);
  }, [mounted]);

  // ── What the connected accounts hold, in USD (server-read; addresses only) ───────────────────
  const readFor = useRef<Partial<Record<Network, string>>>({}); // whose the values are
  const key = useMemo(() => NETWORKS.map((n) => `${n}:${hub.conns[n]?.address ?? ""}`).join("|"), [hub.conns]);
  const sheetOpen = hub.sheet.open;
  useEffect(() => {
    if (!mounted) return;
    const nets = NETWORKS.filter((n) => hub.conns[n]);
    if (!nets.length) { setValues(null); return; }
    let alive = true;
    // One request per network, so a slow chain (Starknet's token sweep) never holds back the rest.
    const merged: Partial<Record<Network, NetValue>> = {};
    const prev = getHub().values?.nets ?? {};
    // (another account picked in the wallet: the last one's dollars are not shown beside its address)
    for (const n of nets) if (prev[n] && readFor.current[n] === hub.conns[n]!.address) merged[n] = prev[n];
    setValues({ at: Date.now(), nets: { ...merged } });
    // INK Launcher shows them in the wallet window alone: not read before it is open.
    if (INKPAD_SITE && !sheetOpen) return;
    const one = (n: Network) => fetch(withBase("/api/account-value"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ [n]: getHub().conns[n]?.address }) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: { nets?: Partial<Record<Network, NetValue>> }) => j.nets?.[n] ?? { usd: null, unread: "no answer" })
      .catch(() => ({ usd: null, unread: "value service unreachable" }) as NetValue)
      .then((v) => { if (!alive) return; merged[n] = v; readFor.current[n] = hub.conns[n]!.address; setValues({ at: Date.now(), nets: { ...merged } }); });
    const load = () => nets.forEach((n) => void one(n));
    const t = setTimeout(load, INKPAD_SITE ? 0 : 400);
    // Refresh while someone is looking at it.
    const stop = sheetOpen ? visiblePoll(load, 60_000) : null;
    return () => { alive = false; clearTimeout(t); stop?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted, key, sheetOpen]);

  if (!mounted || !hub.sheet.open) return null;
  return createPortal(LoadedSheet ? <LoadedSheet /> : <Coming gone={gone} />, document.body);
}
