"use client";
// COLLECT EVERYTHING, EVERY LAUNCH (owner 2026-11-06: "make a bundle that collect dividends or fees from all bundle
// wallets on launches on elysium"; 2026-11-09: "i need to claim all fees and everything and balance in each of the
// wallets"). The per-token panel (BundleCreatorFees) claims for the token on screen; this scans EVERY Elysium bundle this
// browser has run for the connected owner (each `bundle:set:v1:elysium-mainnet:<owner>:<token>` wallet set, plus the
// recent list), derives every wallet ever used (active + archived, plus this tab's imported keys), and reads:
//   - per launch, what each wallet is owed: holder rewards (the launch's RewardsVault or Boxa hook,
//     lib/elysium/holderRewards.ts; creator tax still waiting to be shared out gets one distribute() first), creator
//     fees (the pool hook's claimable ledger, lib/elysium/bundleClaims.ts; its HYPE side is per hook, claimed once), and
//     Volta tax shares (lib/elysium/voltaFees.ts);
//   - per wallet, its HYPE and every bundle token it holds (lib/elysium/collectEverything.ts readHoldings).
// Two actions:
//   - "Claim only": every claim, launch after launch; the HYPE stays in the wallets;
//   - "Collect everything": every claim (one burst), optionally every token sold (the bundle's sell burst, 1% fee), then
//     every token and all HYPE back to your wallet (one burst), each wallet keeping only its transfers' gas
//     (lib/elysium/collectEverything.ts). The preview shows each wallet's claimable fees and balances and the totals in
//     HYPE and $ before it starts; afterwards each wallet's row says what it claimed and sent, or why not, in words.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUnits, getAddress, isAddress, type Address, type Hex } from "viem";
import { ELYSPAD_VIEW, ELYSIUM_BUNDLE_FEE_BPS } from "@/lib/bundle/specs/elysium";
import { elysiumSendRaw, elysiumSendBatch, market, type ElysiumDetail } from "@/lib/elysium/market";
import { claimBurst, claimMany, elysiumClient, hasLedger, readOwed, type OwedWallet } from "@/lib/elysium/bundleClaims";
import { readVoltaOwed, voltaFeesOf, voltaWithdrawTx, type VoltaFees } from "@/lib/elysium/voltaFees";
import { ELYSPAD_LAUNCHPAD, claimHolderMany, distributeFrom, holderRewardsOf, pendingOf, readHolderOwed, type HolderOwed, type HolderRewards } from "@/lib/elysium/holderRewards";
import { ELYSIUM_WHYPE_ADDR, collectEverything, launchClaimRows, readHoldings, type ClaimRow, type CollectReport, type Holding } from "@/lib/elysium/collectEverything";
import { deriveWalletIdsAsync } from "@/lib/client/bundleDerive";
import { everIds, parseSet } from "@/lib/bundleWalletSet";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { DASH, fmtCompact, fmtUsd, fmtWei, shortAddr } from "@/lib/format";
import { useToast } from "@/components/Toast";

const RPC = `${ELYSPAD_VIEW}/rpc`;
/** Claims go out like the bundle's trades: through ElysPad's relay, or straight to Elysium's public node while the
 *  relayer can't pay (they all failed "relay unavailable" before; scripts/elysium-bundle-send.test.mjs). */
const send = (raw: Hex) => elysiumSendRaw(RPC, raw);
// every wallet's claims in ONE burst: they land together (owner 2026-11-08: "needs everything to land at once")
const sendBatch = (raws: readonly Hex[]) => elysiumSendBatch(RPC, raws);
const CHAIN = "elysium-mainnet";
type W = { address: Address; secret: Hex };
type Launch = {
  token: Address; symbol: string; decimals: number; wallets: W[];
  hr: HolderRewards | null; pending: bigint; rewards: HolderOwed[];
  hook: Address | null; fees: OwedWallet[];
  /** a Volta-family token: each wallet's share of its tax waiting in Volta's fee escrow (2026-11-09) */
  volta: { v: VoltaFees; rows: (W & { amount: bigint })[] } | null;
};
type TokenInfo = { address: Address; symbol: string; decimals: number; priceHype: number; priceUsd: number };
/** One scan: the launches with something owed, every wallet of every bundle, every bundle token, their balances. */
type Scan = { launches: Launch[]; wallets: W[]; tokens: TokenInfo[]; holdings: Holding[]; hypeUsd: number; gasPrice: bigint };

/** Every token this owner has an Elysium bundle for in this browser, with the wallet ids it ever used. */
export function bundleTokensOf(owner: string): { token: Address; ids: string[] }[] {
  const out = new Map<string, { token: Address; ids: string[] }>();
  try {
    const prefix = `bundle:set:v1:${CHAIN}:${owner.toLowerCase()}:`;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(prefix)) continue;
      const t = k.slice(prefix.length);
      if (!isAddress(t, { strict: false })) continue;
      out.set(t.toLowerCase(), { token: getAddress(t), ids: everIds(parseSet(localStorage.getItem(k))) });
    }
    for (const r of JSON.parse(localStorage.getItem(`bundle:recent:${CHAIN}`) || "[]") as { token: string }[]) {
      if (r?.token && isAddress(r.token, { strict: false }) && !out.has(r.token.toLowerCase())) out.set(r.token.toLowerCase(), { token: getAddress(r.token), ids: [] });
    }
  } catch { /* private window: nothing stored */ }
  return [...out.values()];
}

const hype = (v: bigint) => `${fmtCompact(Number(formatUnits(v, 18)))} HYPE`;
const hypeOf = (v: bigint) => fmtWei(v, 18, "HYPE");
const hookOf = (t: ElysiumDetail | null): Address | null => (t && t.pool.v === "v4" && t.pool.hooks && BigInt(t.pool.hooks) !== 0n ? (t.pool.hooks as Address) : null);
/** About what one claim / one transfer burns (gas units), for the preview's gas line only (the real gas is measured by
 *  each wallet's own estimate when it signs). */
const CLAIM_GAS = 150_000n, TRANSFER_GAS = 60_000n, SEND_GAS = 25_000n;

/** `bare`: inside the bundle dashboard's one "Collect" card (an inset, titled for that card). `referrer`: the owner's
 *  bound referrer (its share of the sell step's bundle fee). */
export function BundleCollectAll({ owner, seed, imported, onUnlock, bare = false, referrer = null }: { owner: Address; seed: Hex | null; imported: () => readonly W[]; onUnlock: () => void; bare?: boolean; referrer?: Address | null }) {
  const toast = useToast();
  const [data, setData] = useState<Scan | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState<string | null>(null); // progress line while collecting
  const [sell, setSell] = useState(false); // Collect everything: tokens are kept (sent to you) unless this is on
  const [report, setReport] = useState<CollectReport | null>(null);
  const launches = data?.launches ?? null;

  const scan = useCallback(async (): Promise<Scan> => {
    const empty: Scan = { launches: [], wallets: [], tokens: [], holdings: [], hypeUsd: 0, gasPrice: 0n };
    if (!seed) return empty;
    setScanning(true);
    try {
      const sets = bundleTokensOf(owner);
      // every wallet ever used on any launch: legacy (l…) and imported (x…) wallets are the same on every token, so each
      // launch is read for its own wallets plus all of those
      const ext = new Map<string, W>();
      for (const w of imported()) ext.set(w.address.toLowerCase(), { address: getAddress(w.address), secret: w.secret });
      const own = new Map<string, W[]>();
      for (const s of sets) {
        const ws = (await deriveWalletIdsAsync(seed, s.token, s.ids)).map((d) => ({ id: d.id, address: getAddress(d.address), secret: d.secret }));
        for (const d of ws) if (d.id[0] === "l") ext.set(d.address.toLowerCase(), { address: d.address, secret: d.secret });
        own.set(s.token.toLowerCase(), ws.filter((d) => d.id[0] === "t").map(({ address, secret }) => ({ address, secret })));
      }
      const all = new Map<string, W>();
      for (const ws of own.values()) for (const w of ws) all.set(w.address.toLowerCase(), w);
      for (const w of ext.values()) all.set(w.address.toLowerCase(), w);
      const wallets = [...all.values()];
      const seenHype = new Set<string>(); // `${hook}:${wallet}`: a hook's HYPE ledger is claimed once
      const out: Launch[] = [];
      const tokens: TokenInfo[] = [];
      let hypeUsd = 0;
      const read = await Promise.all(sets.map(async (s) => {
        const [t, hr] = await Promise.all([
          market<ElysiumDetail>(`token/${s.token}`).catch(() => null),
          holderRewardsOf(RPC, ELYSPAD_LAUNCHPAD, s.token).catch(() => null),
        ]);
        tokens.push({ address: s.token, symbol: t?.symbol ?? shortAddr(s.token), decimals: t?.decimals ?? 18, priceHype: Number(t?.priceHype) || 0, priceUsd: Number(t?.priceUsd) || 0 });
        if (!hypeUsd && t) hypeUsd = Number(t.hypeUsd) || (t.priceHype > 0 ? t.priceUsd / t.priceHype : 0);
        const hook = hookOf(t);
        const [ledger, vf] = await Promise.all([hook ? hasLedger(RPC, hook) : Promise.resolve(false), t ? voltaFeesOf(elysiumClient(RPC), s.token, t.pool).catch(() => null) : Promise.resolve(null)]);
        if (!hr && !ledger && !vf) return null;
        const byAddr = new Map<string, W>();
        for (const w of [...(own.get(s.token.toLowerCase()) ?? []), ...ext.values()]) byAddr.set(w.address.toLowerCase(), w);
        const lw = [...byAddr.values()];
        if (!lw.length) return null;
        const [rewards, pending, fees, vOwed] = await Promise.all([
          hr ? readHolderOwed(RPC, hr, lw).then((r) => r.filter((x) => x.amount > 0n)) : Promise.resolve([]),
          hr ? pendingOf(RPC, hr).catch(() => 0n) : Promise.resolve(0n),
          ledger && hook ? readOwed(RPC, hook, s.token, lw) : Promise.resolve([] as OwedWallet[]),
          vf ? readVoltaOwed(elysiumClient(RPC), vf, lw.map((w) => w.address)) : Promise.resolve([] as (bigint | null)[]),
        ]);
        const volta = vf ? { v: vf, rows: lw.flatMap((w, i) => (vOwed[i] && vOwed[i]! > 0n ? [{ ...w, amount: vOwed[i]! }] : [])) } : null;
        return { token: s.token, symbol: t?.symbol ?? shortAddr(s.token), decimals: t?.decimals ?? 18, wallets: lw, hr, pending, rewards, hook: ledger ? hook : null, fees, volta } as Launch;
      }));
      for (const l of read) {
        if (!l) continue;
        l.fees = l.fees.map((f) => {
          const k = `${l.hook!.toLowerCase()}:${f.address.toLowerCase()}`;
          if (f.hype > 0n && seenHype.has(k)) return { ...f, hype: 0n };
          if (f.hype > 0n) seenHype.add(k);
          return f;
        }).filter((f) => f.hype > 0n || f.token > 0n);
        // a launch shows when something is owed, or tax is waiting AND a bundle wallet holds a share of it
        if (l.rewards.length || l.fees.length || l.pending > 0n || l.volta?.rows.length) out.push(l);
      }
      const c = elysiumClient(RPC);
      const [holdings, gasPrice] = await Promise.all([
        readHoldings(c, wallets, [...tokens.map((t) => t.address), ELYSIUM_WHYPE_ADDR]).catch(() => wallets.map((w) => ({ address: w.address, hype: 0n, tokens: {}, ok: false }))),
        c.getGasPrice().catch(() => 0n),
      ]);
      const res: Scan = { launches: out, wallets, tokens, holdings, hypeUsd, gasPrice };
      setData(res);
      return res;
    } finally { setScanning(false); }
  }, [seed, owner, imported]);

  /** Claim only: every launch's claims, the HYPE stays in the wallets. */
  const collect = async () => {
    let list = launches ?? (await scan()).launches;
    if (!list.length) { toast({ kind: "ok", text: "Nothing to collect on any of your Elysium launches." }); return; }
    let okN = 0;
    const failed: { address: Address; error: unknown }[] = [];
    try {
      // 1) share out waiting creator tax, so it becomes claimable this same run
      const shared = list.filter((l) => l.hr && l.pending > 0n);
      for (const l of shared) {
        setBusy(`Sharing out ${l.symbol} rewards…`);
        await distributeFrom(RPC, l.hr!, l.wallets[0], send).catch((error) => failed.push({ address: l.wallets[0].address, error }));
      }
      if (shared.length) list = (await scan()).launches;
      // 2) every launch, one after another
      for (const l of list) {
        if (l.hr && l.rewards.length) {
          setBusy(`Claiming ${l.symbol} holder rewards (${l.rewards.length} wallets)…`);
          const r = await claimHolderMany(RPC, l.hr, l.rewards, 24, send, sendBatch);
          okN += r.ok.length; failed.push(...r.failed);
        }
        if (l.hook && l.fees.length) {
          setBusy(`Claiming ${l.symbol} creator fees (${l.fees.length} wallets)…`);
          const r = await claimMany(RPC, l.fees, l.hook, l.token, 24, send, sendBatch);
          okN += r.ok.length; failed.push(...r.failed);
        }
        if (l.volta?.rows.length) {
          const v = l.volta.v;
          setBusy(`Claiming ${l.symbol} tax from Volta's escrow (${l.volta.rows.length} wallets)…`);
          const r = await claimBurst(RPC, l.volta.rows.map((w) => ({ address: w.address, secret: w.secret, txs: [voltaWithdrawTx(v, w.address)] })), sendBatch, send);
          okN += r.ok.length; failed.push(...r.failed);
        }
      }
      if (okN) toast({ kind: "ok", text: `Collected ${okN} claim${okN === 1 ? "" : "s"} across ${list.length} launch${list.length === 1 ? "" : "es"}. Use Collect everything to bring the HYPE home.` });
      if (failed.length) toast({ kind: "err", text: `${failed.length} claim${failed.length === 1 ? "" : "s"} failed. ${shortAddr(failed[0].address)}: ${explainTradeError(failed[0].error) || "error"}` });
    } finally {
      setBusy(null);
      await scan().catch(() => {});
    }
  };

  /** Every launch's claims as rows (one per wallet per kind), what they pay, for the one claims burst. */
  const claimRows = (list: readonly Launch[]): ClaimRow[] => list.flatMap(launchClaimRows);

  /** Collect everything: every claim (one burst), sell (optional), then every token and all HYPE to your wallet. */
  const everything = async () => {
    if (!seed) { onUnlock(); return; }
    setReport(null);
    try {
      let sc = data ?? (await scan());
      // share out waiting creator tax first, so it is claimed in this same run
      const shared = sc.launches.filter((l) => l.hr && l.pending > 0n);
      for (const l of shared) {
        setBusy(`Sharing out ${l.symbol} rewards…`);
        await distributeFrom(RPC, l.hr!, l.wallets[0], send).catch(() => {});
      }
      if (shared.length) sc = await scan();
      const claims = claimRows(sc.launches);
      const owedSet = new Set(claims.map((c) => c.address.toLowerCase()));
      // only wallets with something in or owed (an unread one counts: it is checked when the sweep reads it)
      const wallets = sc.wallets.filter((w) => {
        const h = sc.holdings.find((x) => x.address.toLowerCase() === w.address.toLowerCase());
        return !h || !h.ok || h.hype > 0n || Object.keys(h.tokens).length > 0 || owedSet.has(w.address.toLowerCase());
      });
      if (!wallets.length) { toast({ kind: "ok", text: "Every bundle wallet is already empty and owed nothing." }); return; }
      const ad = (await import("@/lib/client/bundle/elysiumAdapter")).elysiumAdapter;
      const rep = await collectEverything({
        to: owner, wallets, tokens: sc.tokens.map((t) => t.address), claims, sell, feeBps: ELYSIUM_BUNDLE_FEE_BPS, referrer,
        claim: (items) => claimBurst(RPC, items, sendBatch, send),
        holdings: (ws, ts) => readHoldings(elysiumClient(RPC), ws, ts),
        trade: (p) => ad.trade(p), sweep: (p) => ad.sweep(p), onStep: setBusy,
      });
      setReport(rep);
      const tokN = Object.keys(rep.sweptTokens).length;
      toast({ kind: rep.failed ? "err" : "ok", text: `Claimed ${hypeOf(rep.claimedHype)}, sent ${hypeOf(rep.sweptHype)}${tokN ? ` + ${tokN} token${tokN === 1 ? "" : "s"}` : ""} to your wallet.${rep.failed ? ` ${rep.failed} wallet${rep.failed === 1 ? "" : "s"} had a problem: see each row.` : ""}` });
    } catch (e) {
      toast({ kind: "err", text: explainTradeError(e) || "Collect everything failed." });
    } finally {
      setBusy(null);
      await scan().catch(() => {});
    }
  };

  // ── the preview: per wallet what it is owed and holds, and the totals in HYPE and $ ──
  const tokenBy = useMemo(() => new Map((data?.tokens ?? []).map((t) => [t.address.toLowerCase(), t])), [data]);
  const symOf = (t: string) => (t.toLowerCase() === ELYSIUM_WHYPE_ADDR ? "WHYPE" : tokenBy.get(t.toLowerCase())?.symbol ?? shortAddr(t));
  const decOf = (t: string) => tokenBy.get(t.toLowerCase())?.decimals ?? 18;
  const hypeValOf = (t: string, v: bigint) => (t.toLowerCase() === ELYSIUM_WHYPE_ADDR ? Number(formatUnits(v, 18)) : Number(formatUnits(v, decOf(t))) * (tokenBy.get(t.toLowerCase())?.priceHype ?? 0));
  const preview = useMemo(() => {
    if (!data) return null;
    const owed = new Map<string, { hype: bigint; tokens: Record<string, bigint>; claims: number }>();
    for (const c of claimRows(data.launches)) {
      const k = c.address.toLowerCase();
      const m = owed.get(k) ?? { hype: 0n, tokens: {}, claims: 0 };
      m.hype += c.hype; m.claims += c.txs.length;
      for (const [t, v] of Object.entries(c.tokens ?? {})) m.tokens[t] = (m.tokens[t] ?? 0n) + v;
      owed.set(k, m);
    }
    const rows = data.wallets.map((w) => {
      const h = data.holdings.find((x) => x.address.toLowerCase() === w.address.toLowerCase());
      const o = owed.get(w.address.toLowerCase());
      const tokens: Record<string, bigint> = { ...(h?.tokens ?? {}) };
      for (const [t, v] of Object.entries(o?.tokens ?? {})) tokens[t] = (tokens[t] ?? 0n) + v;
      const txs = (o?.claims ?? 0), moves = Object.keys(tokens).length;
      const gas = BigInt(txs) * CLAIM_GAS + BigInt(moves) * TRANSFER_GAS + SEND_GAS;
      const tokHype = Object.entries(tokens).reduce((s, [t, v]) => s + hypeValOf(t, v), 0);
      const valHype = Number(formatUnits((o?.hype ?? 0n) + (h?.hype ?? 0n), 18)) + tokHype;
      return { address: w.address, ok: h?.ok ?? false, owed: o?.hype ?? 0n, hype: h?.hype ?? 0n, tokens, gas, valHype };
    }).filter((r) => !r.ok || r.owed > 0n || r.hype > 0n || Object.keys(r.tokens).length > 0).sort((a, b) => b.valHype - a.valHype);
    const owedT = rows.reduce((s, r) => s + r.owed, 0n), hypeT = rows.reduce((s, r) => s + r.hype, 0n);
    const gasT = rows.reduce((s, r) => s + r.gas, 0n) * data.gasPrice;
    const tokensT: Record<string, bigint> = {};
    for (const r of rows) for (const [t, v] of Object.entries(r.tokens)) tokensT[t] = (tokensT[t] ?? 0n) + v;
    const tokHype = Object.entries(tokensT).reduce((s, [t, v]) => s + hypeValOf(t, v), 0);
    // what lands in your wallet: the claims + the wallets' HYPE - the gas, and the tokens (or about their HYPE, sold)
    const netHype = Number(formatUnits(owedT + hypeT > gasT ? owedT + hypeT - gasT : 0n, 18));
    // WHYPE isn't sold (it is sent as it is); every other token at its price, less the bundle fee
    const whype = Number(formatUnits(tokensT[ELYSIUM_WHYPE_ADDR] ?? 0n, 18));
    const sellHype = (tokHype - whype) * (1 - ELYSIUM_BUNDLE_FEE_BPS / 10_000) + whype;
    return { rows, owedT, hypeT, gasT, tokensT, tokHype, netHype, sellHype, empty: data.wallets.length - rows.length };
  }, [data, tokenBy]); // eslint-disable-line react-hooks/exhaustive-deps
  const usd = (h: number) => (data?.hypeUsd ? fmtUsd(h * data.hypeUsd) : DASH);
  const tokList = (m: Record<string, bigint>) => Object.entries(m).map(([t, v]) => fmtWei(v, decOf(t), symOf(t))).join(" + ");
  const resultOf = useMemo(() => new Map((report?.rows ?? []).map((r) => [r.address.toLowerCase(), r])), [report]);
  const resultText = (a: string): { text: string; bad: boolean } | null => {
    const r = resultOf.get(a.toLowerCase());
    if (!r) return null;
    const parts: string[] = [];
    let bad = false;
    if (r.claimError) { bad = true; parts.push(`claim failed: ${explainTradeError(r.claimError) || "error"}`); }
    else if (r.claimed > 0n || Object.keys(r.claimedTokens).length) parts.push(`claimed ${hypeOf(r.claimed)}`);
    for (const s of r.sold) { if (!s.ok) { bad = true; parts.push(`${symOf(s.token)} sell failed: ${s.note ?? "error"}`); } else parts.push(`sold ${symOf(s.token)}`); }
    if (r.sweepError) { bad = true; parts.push(`sweep failed: ${r.sweepError}`); }
    else if (r.sweptHype > 0n || Object.keys(r.sweptTokens).length) parts.push(`sent ${[r.sweptHype > 0n ? hypeOf(r.sweptHype) : "", tokList(r.sweptTokens)].filter(Boolean).join(" + ")}`);
    if (r.note) parts.push(r.note);
    return { text: parts.join(" · ") || "nothing to move", bad };
  };

  const totHype = (launches ?? []).reduce((s, l) => s + l.rewards.reduce((a, r) => a + r.amount, 0n) + l.fees.reduce((a, f) => a + f.hype, 0n) + (l.volta?.rows ?? []).reduce((a, r) => a + r.amount, 0n), 0n);
  const claims = (launches ?? []).reduce((s, l) => s + l.rewards.length + l.fees.length + (l.volta?.rows.length ?? 0), 0);
  // scan by itself once the wallets are unlocked (owner 2026-11-09: the claims "are not shown" behind a Scan press)
  const autoScanned = useRef<Hex | null>(null);
  useEffect(() => { if (seed && autoScanned.current !== seed) { autoScanned.current = seed; void scan().catch(() => {}); } }, [seed, scan]);
  const nothing = !!preview && !preview.rows.length;
  return (
    <div className={`${bare ? "rounded-xl border border-white/[0.06] bg-black/20" : "glass border-up/30"} space-y-2 p-3 text-[12px]`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-semibold text-fg">{bare ? "Every bundle you ran" : "Claim creator fees and dividends, every launch"}</div>
        {!seed ? (
          <button type="button" className="btn btn-primary btn-sm" onClick={onUnlock}>Unlock to scan</button>
        ) : (
          <div className="flex gap-1.5">
            <button type="button" className="btn-ghost btn-sm" disabled={scanning || !!busy} onClick={() => void scan()}>{scanning ? "Scanning…" : data ? "Rescan" : "Scan"}</button>
            <button type="button" className="btn-ghost btn-sm" disabled={scanning || !!busy || (launches !== null && !launches.length)} onClick={() => void collect()} title="Every claim on every launch; the HYPE stays in the wallets">
              {launches ? `Claim only (${claims})` : "Claim only"}
            </button>
          </div>
        )}
      </div>
      <p className="text-mut">
        Holder dividends, creator fees and tax shares (ElysPad, Boxa-style hooks, Volta) owed to every wallet of every Elysium bundle you ran in this browser. Each wallet pays its own gas in HYPE.
      </p>
      {busy && <p className="text-acc">{busy}</p>}
      {!seed && <p className="text-mut">Unlock your bundle wallets to check what they are owed and hold.</p>}
      {seed && !data && !scanning && <p className="text-mut">Checking every launch… (nothing moves until you press a button)</p>}
      {scanning && !data && <p className="text-mut">Checking every wallet of every bundle you ran…</p>}
      {launches && !launches.length && <p className="text-mut"><span className="font-mono text-fg">0 HYPE</span> owed right now on any of your launches: nothing to claim yet.</p>}
      {launches && launches.length > 0 && (
        <>
          <p className="font-mono text-up">{hype(totHype)} owed{launches.some((l) => l.fees.some((f) => f.token > 0n)) ? " + tokens" : ""}</p>
          <ul className="max-h-56 space-y-1 overflow-y-auto">
            {launches.map((l) => {
              const r = l.rewards.reduce((a, x) => a + x.amount, 0n), fh = l.fees.reduce((a, f) => a + f.hype, 0n), ft = l.fees.reduce((a, f) => a + f.token, 0n), vt = (l.volta?.rows ?? []).reduce((a, x) => a + x.amount, 0n);
              const parts = [r > 0n && `rewards ${hype(r)}`, fh > 0n && `fees ${hype(fh)}`, vt > 0n && `tax ${hype(vt)}`, ft > 0n && `${fmtCompact(Number(formatUnits(ft, l.decimals)))} ${l.symbol}`, l.pending > 0n && `${hype(l.pending)} to share out`].filter(Boolean);
              return (
                <li key={l.token} className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] px-2 py-1">
                  <span className="font-semibold text-fg">${l.symbol} <span className="font-mono font-normal text-mut">{shortAddr(l.token)}</span></span>
                  <span className="text-right font-mono text-up">{parts.join(" · ")}</span>
                </li>
              );
            })}
          </ul>
        </>
      )}

      {/* COLLECT EVERYTHING: claims + (sell) + every token and all HYPE to your wallet */}
      {seed && preview && (
        <div className="space-y-2 rounded-xl border border-up/20 bg-up/[0.03] p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[13px] font-semibold text-fg">Collect everything to your wallet</div>
            <div className="flex items-center gap-1 rounded-lg border border-white/[0.08] p-0.5 text-[11px]" role="radiogroup" aria-label="Tokens">
              <button type="button" role="radio" aria-checked={!sell} disabled={!!busy} onClick={() => setSell(false)} className={`rounded-md px-2 py-0.5 ${!sell ? "bg-white/[0.08] text-fg" : "text-mut"}`}>Keep tokens</button>
              <button type="button" role="radio" aria-checked={sell} disabled={!!busy} onClick={() => setSell(true)} className={`rounded-md px-2 py-0.5 ${sell ? "bg-white/[0.08] text-fg" : "text-mut"}`}>Sell tokens for HYPE</button>
            </div>
          </div>
          {nothing ? (
            <p className="text-mut">Every bundle wallet is empty and owed nothing.</p>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-[11.5px] sm:grid-cols-4">
                <span className="text-mut">Claimable</span><span className="text-right text-up sm:text-left">{hypeOf(preview.owedT)}</span>
                <span className="text-mut">HYPE in wallets</span><span className="text-right sm:text-left">{hypeOf(preview.hypeT)}</span>
                <span className="text-mut">Tokens</span><span className="text-right sm:text-left">{Object.keys(preview.tokensT).length ? `${tokList(preview.tokensT)} (${usd(preview.tokHype)})` : "none"}</span>
                <span className="text-mut">Gas, about</span><span className="text-right sm:text-left">{preview.gasT > 0n ? hypeOf(preview.gasT) : DASH}</span>
              </div>
              <p className="font-mono text-[13px] text-up">
                You receive about {fmtWei(BigInt(Math.floor((preview.netHype + (sell ? preview.sellHype : 0)) * 1e18)), 18, "HYPE")} ({usd(preview.netHype + (sell ? preview.sellHype : 0))})
                {!sell && Object.keys(preview.tokensT).length ? ` + the tokens (${usd(preview.tokHype)})` : ""}
              </p>
              {sell && Object.keys(preview.tokensT).length > 0 && <p className="text-[11px] text-mut">Selling uses the bundle&apos;s sell ({ELYSIUM_BUNDLE_FEE_BPS / 100}% fee); the HYPE it returns is an estimate before price impact.</p>}
              <div className="max-h-64 overflow-auto rounded-lg border border-white/[0.06]">
                <table className="w-full text-[11px]">
                  <thead className="sticky top-0 bg-black/60 text-mut">
                    <tr><th className="px-2 py-1 text-left font-normal">Wallet</th><th className="px-2 py-1 text-right font-normal">Claimable</th><th className="px-2 py-1 text-right font-normal">HYPE</th><th className="px-2 py-1 text-left font-normal">Tokens</th><th className="px-2 py-1 text-right font-normal">Value</th>{report && <th className="px-2 py-1 text-left font-normal">Result</th>}</tr>
                  </thead>
                  <tbody className="font-mono">
                    {preview.rows.map((r) => {
                      const res = report ? resultText(r.address) : null;
                      return (
                        <tr key={r.address} className="border-t border-white/[0.04]">
                          <td className="px-2 py-1 text-fg">{shortAddr(r.address)}</td>
                          <td className="px-2 py-1 text-right text-up">{r.owed > 0n ? hypeOf(r.owed) : DASH}</td>
                          <td className="px-2 py-1 text-right">{r.ok ? hypeOf(r.hype) : DASH}</td>
                          <td className="px-2 py-1">{Object.keys(r.tokens).length ? tokList(r.tokens) : DASH}</td>
                          <td className="px-2 py-1 text-right">{usd(r.valHype)}</td>
                          {report && <td className={`px-2 py-1 font-sans ${res?.bad ? "text-down" : "text-up"}`}>{res?.text ?? DASH}</td>}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {preview.empty > 0 && <p className="text-[11px] text-mut">{preview.empty} empty wallet{preview.empty === 1 ? "" : "s"} not shown.</p>}
              {report && (
                <p className={`font-mono text-[12px] ${report.failed ? "text-down" : "text-up"}`}>
                  Done: claimed {hypeOf(report.claimedHype)}, sent {hypeOf(report.sweptHype)} ({usd(Number(formatUnits(report.sweptHype, 18)))}){Object.keys(report.sweptTokens).length ? ` + ${tokList(report.sweptTokens)}` : ""} to {shortAddr(owner)}.{report.failed ? ` ${report.failed} wallet${report.failed === 1 ? "" : "s"} had a problem (see Result).` : ""}
                </p>
              )}
              <button type="button" className="btn btn-primary w-full" disabled={scanning || !!busy} onClick={() => void everything()}>
                {busy ? "Collecting…" : `Collect everything (${preview.rows.length} wallet${preview.rows.length === 1 ? "" : "s"})`}
              </button>
              <p className="text-[11px] text-mut">Claims every fee, {sell ? "sells every token, " : ""}then sends {sell ? "" : "every token and "}all HYPE to {shortAddr(owner)}. Each wallet keeps only the gas of its own transfers, so a later claim needs a gas top up first.</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
