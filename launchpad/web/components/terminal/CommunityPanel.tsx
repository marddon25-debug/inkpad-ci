"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import clsx from "clsx";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { fmtUsdCompact, shortAddr, timeAgo } from "@/lib/format";
import {
  WALLET_KINDS, WALLET_LABEL, alertsKey, communityId, communityMessage, memberDisplay, memberId, newBuys, parseAlertPrefs, parseMemberId,
  starknetTypedData, tradeKey, type AlertPrefs, type CommunityAction, type WalletKind,
} from "@/lib/community";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { connect, onWalletsChange, signCommunity, walletsFor, type Connected, type FoundWallet, type NonEvmKind } from "@/lib/client/communityWallets";
import { ExternalLink } from "@/components/icons";

interface Trade { time: number; side: "buy" | "sell"; valueUsd: number; tokenAmount: number; trader: string; txHash: string; priceUsd: number }
interface CommunityView { members: number; recent: { wallet: string; at: number }[]; joined?: boolean; full: boolean; symbol: string }

const INSTALL: Record<NonEvmKind, { name: string; url: string }[]> = {
  solana: [{ name: "Phantom", url: "https://phantom.com/download" }, { name: "Solflare", url: "https://solflare.com" }, { name: "Backpack", url: "https://backpack.app" }],
  sui: [{ name: "Slush", url: "https://slush.app" }, { name: "Suiet", url: "https://suiet.app" }, { name: "Nightly", url: "https://nightly.app" }],
  aptos: [{ name: "Petra", url: "https://petra.app" }, { name: "Nightly", url: "https://nightly.app" }, { name: "Pontem", url: "https://pontem.network/pontem-wallet" }],
  starknet: [{ name: "Ready (Argent)", url: "https://www.argent.xyz/argent-x" }, { name: "Braavos", url: "https://braavos.app" }, { name: "MetaMask", url: "https://metamask.io/download" }],
};

/** The wallet a community defaults to: the one native to the token's chain. */
const defaultKind = (chain: string): WalletKind => (chain === "solana" ? "solana" : chain === "sui-mainnet" ? "sui" : chain === "aptos-mainnet" ? "aptos" : chain === "starknet" ? "starknet" : "evm");

/**
 * A token's community on the terminal: join with an EVM, Solana, Sui, Aptos or Starknet wallet
 * signature (no transaction), member count and newest members, and buy alerts - a live list
 * here plus desktop notifications above a size the viewer picks, while the page is open.
 */
export function CommunityPanel({ chain, token, symbol, trades, txUrl }: { chain: string; token: string; symbol: string; trades: Trade[]; txUrl?: (h: string) => string }) {
  const toast = useToast();
  const { address: evmAddress } = useAccount();
  const id = useMemo(() => communityId(chain, token), [chain, token]);
  const [kind, setKind] = useState<WalletKind>(() => defaultKind(chain));
  const [wallets, setWallets] = useState<FoundWallet[]>([]);
  const [linked, setLinked] = useState<Partial<Record<NonEvmKind, Connected>>>({});
  useEffect(() => {
    if (kind === "evm") return;
    const k = kind;
    const refresh = () => setWallets(walletsFor(k));
    refresh();
    const off = onWalletsChange(refresh);
    const t = setTimeout(refresh, 1500); // extensions that inject late
    return () => { off(); clearTimeout(t); };
  }, [kind]);

  // A Starknet wallet already connected elsewhere on the page (the trade box) is reused.
  const snShared = useStarknetWallet().conn ?? undefined;
  const nonEvm = kind === "evm" ? undefined : linked[kind] ?? (kind === "starknet" && !(kind in linked) ? snShared : undefined);
  const address = kind === "evm" ? evmAddress ?? "" : nonEvm?.address ?? "";
  const me = address ? memberId(kind, address) : "";
  const q = usePoll<CommunityView>(
    id ? withBase(`/api/community?chain=${encodeURIComponent(id.chain)}&token=${encodeURIComponent(id.token)}${me ? `&me=${encodeURIComponent(me)}` : ""}`) : null,
    { every: 30000 },
  );
  const c = q.data && typeof q.data.members === "number" ? q.data : null;
  const [busy, setBusy] = useState(false);

  async function link(w: FoundWallet) {
    if (busy) return;
    setBusy(true);
    try {
      const conn = await connect(w);
      if (!memberId(w.kind, conn.address)) throw new Error(`${w.name} returned an address that isn't a ${WALLET_LABEL[w.kind]} one`);
      setLinked((l) => ({ ...l, [w.kind]: conn }));
    } catch (e) {
      const m = (e as Error)?.message ?? "";
      toast({ kind: "err", text: /reject|denied|cancel/i.test(m) ? "Connection cancelled." : m || `Couldn't connect ${w.name}.` });
    } finally {
      setBusy(false);
    }
  }

  async function act(action: CommunityAction) {
    if (!id || !address || busy) return;
    setBusy(true);
    try {
      const at = Date.now();
      const text = communityMessage({ wallet: address, walletKind: kind, chain: id.chain, token: id.token, action, at });
      const signature = kind === "evm"
        ? await signMessage(wagmiConfig, { message: text })
        : await signCommunity(nonEvm!, text, { typed: starknetTypedData(text, action, id.chain), nonce: String(at) });
      const r = await fetch(withBase("/api/community"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, chain: id.chain, token: id.token, wallet: address, walletKind: kind, at, signature, symbol }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error || "the community did not accept that");
      toast({ kind: "ok", text: action === "join" ? `You joined the $${symbol || "token"} community` : "You left the community" });
      q.refresh();
    } catch (e) {
      const m = (e as Error)?.message ?? "";
      toast({ kind: "err", text: /reject|denied|cancel/i.test(m) ? "Signature cancelled - nothing changed." : m || "Couldn't update your membership." });
    } finally {
      setBusy(false);
    }
  }

  // ── buy alerts ────────────────────────────────────────────────────────────────────────────
  const [prefs, setPrefs] = useState<AlertPrefs>({ on: false, minUsd: 100 });
  useEffect(() => {
    if (!id) return;
    try { setPrefs(parseAlertPrefs(localStorage.getItem(alertsKey(id.key)))); } catch { /* storage off */ }
  }, [id]);
  const savePrefs = (p: AlertPrefs) => {
    setPrefs(p);
    try { if (id) localStorage.setItem(alertsKey(id.key), JSON.stringify(p)); } catch { /* storage off */ }
  };
  async function toggleAlerts() {
    if (prefs.on) return savePrefs({ ...prefs, on: false });
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      try { await Notification.requestPermission(); } catch { /* the in-page list still works */ }
    }
    savePrefs({ ...prefs, on: true });
  }
  const permission = typeof Notification !== "undefined" ? Notification.permission : "unsupported";

  // Only buys that land AFTER the page opened ever notify.
  const since = useRef(Math.floor(Date.now() / 1000));
  const seen = useRef(new Set<string>());
  const [live, setLive] = useState<Trade[]>([]);
  useEffect(() => {
    const fresh = newBuys(trades, since.current, prefs.minUsd, seen.current);
    if (!fresh.length) return;
    for (const t of fresh) seen.current.add(tradeKey(t));
    setLive((l) => [...fresh.reverse(), ...l].slice(0, 6));
    if (!prefs.on) return;
    const big = fresh[0];
    const text = `${fmtUsdCompact(big.valueUsd)} buy of $${symbol || "token"}${fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ""}`;
    if (permission === "granted" && document.visibilityState !== "visible") {
      try { new Notification(text, { body: `${shortAddr(big.trader) || "a wallet"} bought ${big.tokenAmount.toLocaleString("en-US", { maximumFractionDigits: 2 })}`, tag: `buy-${id?.key}` }); } catch { /* ignore */ }
    } else {
      toast({ kind: "ok", text });
    }
  }, [trades, prefs.on, prefs.minUsd, permission, symbol, id?.key, toast]);

  if (!id) return null;
  const nonEvmKind = kind === "evm" ? null : kind;
  return (
    <div className="glass p-4 text-xs">
      <div className="mb-2 flex items-baseline justify-between">
        <div className="label">Community</div>
        <div className="num text-sm font-bold">{c ? `${c.members.toLocaleString("en-US")} ${c.members === 1 ? "member" : "members"}` : "-"}</div>
      </div>

      <div className="mb-2 flex flex-wrap items-center gap-1" role="radiogroup" aria-label="Join with">
        <span className="mr-1 text-mut">Join with</span>
        {WALLET_KINDS.map((k) => (
          <button key={k} type="button" role="radio" aria-checked={kind === k} onClick={() => setKind(k)}
            className={clsx("rounded-full border px-2 py-0.5", kind === k ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>
            {WALLET_LABEL[k]}
          </button>
        ))}
      </div>

      {!address ? (
        kind === "evm" ? (
          <div className="space-y-2">
            <p className="hint">One signature, no transaction, no gas.</p>
            <ConnectWallet fullWidth />
          </div>
        ) : wallets.length ? (
          <div className="space-y-1.5">
            {wallets.map((w) => (
              <button key={w.id} type="button" disabled={busy} onClick={() => link(w)} className="btn-ghost btn-sm flex w-full items-center justify-center gap-2">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {w.icon && /^(data:image\/|https:\/\/)/.test(w.icon) && <img src={w.icon} alt="" className="h-4 w-4 rounded" />}
                Connect {w.name}
              </button>
            ))}
            <p className="hint">Signing joins: no transaction, no gas.</p>
          </div>
        ) : (
          <p className="hint">
            No {WALLET_LABEL[kind]} wallet found in this browser. Install{" "}
            {INSTALL[nonEvmKind!].map((x, i) => (
              <span key={x.name}>{i ? (i === INSTALL[nonEvmKind!].length - 1 ? " or " : ", ") : ""}<a href={x.url} target="_blank" rel="noreferrer" className="text-acc hover:underline">{x.name}</a></span>
            ))}
            , then reload.
          </p>
        )
      ) : (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-mut">
            <span>{WALLET_LABEL[kind]} · <span className="num">{shortAddr(memberDisplay(me))}</span></span>
            {nonEvm && <button type="button" className="hover:text-fg" onClick={() => setLinked((l) => ({ ...l, [kind]: undefined }))}>switch</button>}
          </div>
          {c?.joined ? (
            <button type="button" disabled={busy} onClick={() => act("leave")} className="btn-ghost btn-sm w-full justify-center">
              {busy ? "Waiting for your wallet…" : "Joined · Leave"}
            </button>
          ) : (
            <button type="button" disabled={busy || !!c?.full} onClick={() => act("join")} className="btn-primary btn-sm w-full justify-center">
              {busy ? "Waiting for your wallet…" : c?.full ? "This community is full" : `Join the $${symbol || "token"} community`}
            </button>
          )}
          {kind === "starknet" && <p className="hint">Your Starknet account must be deployed: the account contract itself confirms the signature.</p>}
        </div>
      )}

      {c && c.recent.length > 0 && (
        <ul className="mt-3 space-y-1">
          {c.recent.slice(0, 6).map((m) => {
            const k = parseMemberId(m.wallet)?.kind;
            return (
              <li key={m.wallet} className="flex items-center justify-between gap-2">
                <span className={clsx("num truncate", me && m.wallet === me ? "text-acc" : "text-mut")}>
                  {shortAddr(memberDisplay(m.wallet))}
                  {k && k !== "evm" && <span className="ml-1 rounded border border-line px-1 text-[10px]">{WALLET_LABEL[k]}</span>}
                </span>
                <span className="shrink-0 text-mut">joined {timeAgo(Math.floor(m.at / 1000))}</span>
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-4 border-t border-line pt-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="font-semibold">Buy alerts</span>
          <button type="button" role="switch" aria-checked={prefs.on} onClick={toggleAlerts} className={clsx("rounded-full border px-2.5 py-0.5", prefs.on ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>
            {prefs.on ? "On" : "Off"}
          </button>
        </div>
        <label className="flex items-center justify-between gap-2">
          <span className="text-mut">Buys of at least</span>
          <span className="flex items-center gap-1">
            $<input className="input w-20 py-0.5 text-right text-xs" inputMode="decimal" value={prefs.minUsd} onChange={(e) => { const v = Number(e.target.value.replace(/[^\d.]/g, "")); if (Number.isFinite(v)) savePrefs({ ...prefs, minUsd: v }); }} />
          </span>
        </label>
        {prefs.on && permission === "denied" && <p className="hint mt-1 text-warn">Desktop notifications are blocked for this site; alerts show here and as toasts.</p>}
        {prefs.on && permission !== "denied" && <p className="hint mt-1">Alerts while this page is open{permission === "granted" ? ", as desktop notifications when it's in the background" : ""}.</p>}
        <ul className="mt-2 space-y-1">
          {live.length === 0 ? (
            <li className="hint">New buys of ${prefs.minUsd.toLocaleString("en-US")} or more appear here as they land.</li>
          ) : (
            live.map((t) => (
              <li key={tradeKey(t)} className="flex items-center justify-between">
                <span className="text-up">BUY {fmtUsdCompact(t.valueUsd)}</span>
                <span className="text-mut">
                  {shortAddr(t.trader) || "-"} · {timeAgo(t.time)}
                  {txUrl && t.txHash ? <a href={txUrl(t.txHash)} target="_blank" rel="noreferrer" className="ml-1 hover:text-acc" aria-label="View transaction"><ExternalLink size={11} className="inline-block align-[-1px]" aria-hidden /></a> : null}
                </span>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}
