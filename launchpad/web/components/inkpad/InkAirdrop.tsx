"use client";
// INK Launcher's Airdrop: a developer sends one token to many wallets in one transaction (PadAirdrop, no fee, no
// owner), or in as few as it takes. The list is read into exact amounts by lib/inkpad/airdrop.ts; the wallet approves exactly
// the list's total (never an unlimited allowance) and then signs the send (lib/inkpad/multisend.ts). "Sent" is shown only after
// the send's success receipt, and until Ink has answered the list is locked: a second press can never pay it twice.
// A list is remembered from its press on (lib/inkpad/sendBook.ts): after a reload, or in another tab, whoever was not paid is on it
// again, and what the wallet was asked for and never answered is looked for on Ink as long as this page is open.
// Receivers that are no wallets (the token itself, a pool, a burn address) are named at the press, before the wallet is asked for
// anything: the next press sends to them too, or they are left out (lib/inkpad/receivers.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { readContract } from "wagmi/actions";
import { erc20Abi, formatUnits, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { execNow, loadExec } from "@/lib/client/tradeConsts";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { chainSaidNo } from "@/lib/server/chainAnswer";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { ExternalLink } from "@/components/icons";
import { INKPAD } from "@/lib/inkpad/site";
import { INK_AIRDROP_MAX, inkAirdropAddress, inkAirdropArgs, inkAirdropBlocker, inkAirdropParse } from "@/lib/inkpad/airdrop";
import { withBase } from "@/lib/basePath";
import { dollars } from "@/lib/inkpad/dollars";
import { openRow, type PackedRow } from "@/lib/inkpad/market";
import { inkDoubts, inkWithout, type InkDoubt } from "@/lib/inkpad/receivers";
import { INK_BUSY_TAB, INK_FAILED, INK_NOT_KNOWN, INK_OLDER, inkPartDone, inkSendList, inkSendLock } from "@/lib/inkpad/multisend";
import { inkAfter, inkAskedOf, inkCompare, inkDropList, inkKeptSend, inkKeptSends, inkLanded, inkNamed, inkNotSent, inkOnKept, inkRowsOf, inkToldDone, inkUnpaid, type InkPaid, type InkSendKept } from "@/lib/inkpad/sendBook";
import { inkAlone, INK_GIVE_UP_MS, inkLookFor, inkRefused, inkUnnamed, type InkRead } from "@/lib/inkpad/sent";
import { isNotSeenYet } from "@/lib/inkpad/swap/receipt";
import { newTrade } from "@/lib/inkpad/tradeStep";
import { tooSoon } from "@/lib/inkpad/twice";
import { inkChain, inkTxUrl } from "./inkChain";
import { InkLate } from "./InkLate";
import { useInkLeft } from "./useInkLeft";
import { useTradeStep } from "./useTradeStep";

const LABEL = "block text-[12.5px] font-medium text-fg/90";
const HINT = "mt-1 block text-[11.5px] leading-relaxed text-mut";
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const show = (raw: bigint, decimals: number) => Number(formatUnits(raw, decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 });

interface Tok { symbol: string; decimals: number; balance: bigint | null }
/** What has landed: one transaction, or the parts of a long list. (null: it landed under another hash than the wallet named.) */
interface Done { hashes: (Hex | null)[]; wallets: number; total: bigint; symbol: string; decimals: number }
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function InkAirdrop() {
  const cfg = inkChain();
  const air = inkAirdropAddress();
  const { address, isConnected } = useAccount();
  const [token, setToken] = useState("");
  const [tok, setTok] = useState<Tok | null>(null);
  const [tokError, setTokError] = useState("");
  const [text, setText] = useState("");
  const [each, setEach] = useState("");
  const [busy, setBusy] = useState(false);
  const says = useTradeStep(busy, "Getting ready…"); // what the send waits for, on its button
  const [error, setError] = useState("");
  const [done, setDone] = useState<Done | null>(null);
  const [late, setLate] = useState<Hex | null>(null); // sent, and Ink has not answered for a while
  const [held, setHeld] = useState(false); // (sent before this page was loaded, and not known yet)
  const [twice, setTwice] = useState(false); // (the wallet may show an older request beside this one)
  const [rest, setRest] = useState(0); // (so many wallets of another list wait until this one is sent)
  const [round, setRound] = useState(0), again = () => setRound((n) => n + 1);
  const [doubt, setDoubt] = useState<{ of: InkDoubt[]; at: number } | null>(null); // (receivers that are no wallets, as the last press found them)
  useEffect(() => { setDoubt(null); }, [text, token, address]);
  const [usd, setUsd] = useState(0); // (dollars for one of this token, 0 = not known)
  const sending = useRef(false), taps = useRef(0), { left, gone } = useInkLeft();
  /** the kept list that stands in the fields, as this page last knew it (another tab may have sent some of it since) */
  const copy = useRef<{ owner: string; k: InkSendKept } | null>(null);
  const fields = useRef({ token: "", text: "", each: "" }), named = useRef("");
  fields.current = { token, text, each };
  /** Nobody has typed anything here (a token that only the page's address names, or that a finished list left behind, is not typed). */
  const untouched = () => !fields.current.text.trim() && ["", named.current].includes(fields.current.token);
  const fill = (owner: string, k: InkSendKept) => { copy.current = { owner, k }; fields.current = k; setToken(k.token); setText(k.text); setEach(k.each); };
  // /ink/airdrop?token=0x… opens for that token. (A list that was kept goes first, below.)
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("token") ?? "";
    if (ADDR.test(t)) { named.current = t; setToken((was) => was || t); }
  }, []);
  /** Wallets that are paid go off the list that stands here. false: none of them was on it. */
  function takeOff({ token: t, decimals }: Pick<InkSendKept, "token" | "decimals">, p: InkPaid): boolean {
    const now = fields.current, was = copy.current;
    if (was && same(was.k.token, t)) copy.current = { ...was, k: inkAfter(was.k, p) };
    const text = same(now.token, t) ? inkUnpaid({ ...now, decimals }, p.lines) : now.text;
    if (text === now.text) return false;
    fields.current = { ...now, text }; setText(text);
    if (!text) named.current = now.token;
    return true;
  }
  /** What was paid without this page: it is said, too. (What the last press ended with is out of date by then.) */
  const say = (k: InkSendKept, p: InkPaid) => { setError(""); setDone({ hashes: p.hashes, wallets: p.wallets, total: p.total, symbol: k.symbol, decimals: k.decimals }); takeOff(k, p); };

  // What this wallet was not through with when a page was left or reloaded, or its line broke: what was on its way is asked after,
  // and the wallets that were not paid come back into the list. Until that is known the list stays empty and the button shut: it
  // may have been paid.
  useEffect(() => {
    if (!cfg || !air || !address || busy) return;
    const owner = address, by = (k: InkSendKept) => ({ owner, air, token: k.token as Hex }), k = inkKeptSend(owner), q = k?.sent;
    let live = true, unsaid = false, late: ReturnType<typeof setTimeout> | undefined;
    const goOn = () => { if (k?.text && untouched()) fill(owner, k); setRest(k?.text && copy.current?.k.id !== k.id ? inkRowsOf(k).length : 0); };
    if (k?.done) {
      if (Date.now() - k.at < INK_GIVE_UP_MS) setDone({ ...k.done, total: BigInt(k.done.total), symbol: k.symbol, decimals: k.decimals });
      inkToldDone(owner, k.id);
    }
    if (k && inkNamed(q)) {
      setLate(q.hash); setHeld(true); setRest(0);
      late = setTimeout(again, q.at + INK_GIVE_UP_MS - Date.now());
      void inkPartDone(by(k), q, k.decimals).then((end) => {
        if (!live) return;
        if (end.ok) say(k, inkLanded(owner, k, q, end.hash)); else { inkNotSent(owner, q.key); setError(INK_FAILED); }
        again();
      }, () => { unsaid = true; if (live) { setError(INK_NOT_KNOWN); setLate(null); setHeld(false); goOn(); } });
    } else goOn();

    // Some of it may have been paid since: by a request that was never answered (it can land as long as it stands open in the wallet),
    // by one that no node said anything about, or from another tab.
    const reads = new Map<string, InkRead>();
    void (async () => {
      for (const began = Date.now(); live; await new Promise((r) => setTimeout(r, Date.now() - began < 120_000 ? 4_000 : 20_000))) {
        const first = !reads.size, open = document.hidden && !first ? [] : inkKeptSends(owner).filter((x) => inkAskedOf(x).some((y) => !y.twice && (unsaid || !inkNamed(y))) || (first && x.text && !x.sent));
        for (const x of new Map(open.map((y) => [y.token.toLowerCase(), y])).values()) {
          const read = reads.get(x.token.toLowerCase()) ?? { since: Infinity, to: 0, logs: [] };
          reads.set(x.token.toLowerCase(), read);
          const p = await inkCompare(by(x), copy.current && same(copy.current.owner, owner) ? copy.current.k : null, { read, left: () => left.current }).catch(() => null);
          if (p && live) { say(x, p); again(); return; }
        }
      }
    })();
    let looking = false;
    const deaf = inkOnKept(owner, () => {
      const was = copy.current, now = was && same(was.owner, owner) ? inkKeptSends(owner).find((x) => x.id === was.k.id) : null;
      if (!was || now === null) return;
      // (what that tab asks for is looked for from here, too: it may have changed the list)
      if (now) was.k = { ...was.k, sent: undefined, open: [...new Map([...inkAskedOf(was.k), ...inkAskedOf(now)].map((y) => [y.key, y])).values()] };
      if (looking || now?.text === was.k.text) return;
      looking = true;
      void inkLookFor(() => inkCompare(by(was.k), was.k, { left: () => left.current })).catch(() => null).then((p) => { looking = false; if (p && live) { say(was.k, p); again(); } });
    });
    return () => { live = false; clearTimeout(late); deaf(); setLate(null); setHeld(false); };
  }, [cfg, air, address, busy, round]); // eslint-disable-line react-hooks/exhaustive-deps -- (the rest is read as it is at that moment)

  // the token's own symbol, decimals and the connected wallet's balance, read from the chain
  useEffect(() => {
    setTok(null); setTokError("");
    if (!cfg || !ADDR.test(token)) return;
    let live = true, tries = 0;
    let later: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const a = token as `0x${string}`;
        const [symbol, decimals] = await Promise.all([
          readContract(wagmiConfig, { chainId: cfg.chainId, address: a, abi: erc20Abi, functionName: "symbol" }),
          readContract(wagmiConfig, { chainId: cfg.chainId, address: a, abi: erc20Abi, functionName: "decimals" }),
        ]);
        let balance: bigint | null = null;
        if (address) {
          try { balance = await readContract(wagmiConfig, { chainId: cfg.chainId, address: a, abi: erc20Abi, functionName: "balanceOf", args: [address] }); } catch { balance = null; }
        }
        if (live) { setTokError(""); setTok({ symbol: String(symbol), decimals: Number(decimals), balance }); }
      } catch (e) {
        if (!live) return;
        // (only the chain can say it is no token; a node that did not answer is asked again)
        const no = chainSaidNo(e);
        setTokError(no ? "That address is not a token on Ink." : "Could not read that token just now.");
        if (!no && ++tries <= 5) later = setTimeout(() => void read(), 2_000 * tries);
      }
    };
    void read();
    return () => { live = false; clearTimeout(later); };
  }, [cfg, token, address, done]);
  // what one of them costs, so that the total can be told in dollars: "100 for every wallet" is something else once the token is changed
  useEffect(() => {
    setUsd(0);
    if (!cfg || !ADDR.test(token)) return;
    let live = true;
    fetch(withBase(`/api/ink-market/${token.toLowerCase()}`)).then((r) => (r.ok ? r.json() : null)).then((j: { row?: PackedRow } | null) => {
      const row = j?.row ? openRow(j.row) : null;
      // (a trap has a price that nobody is paid)
      if (live && row && row.back === undefined && row.price !== null && row.price > 0) setUsd(row.price);
    }).catch(() => { /* the total stays without it */ });
    return () => { live = false; };
  }, [cfg, token]);
  // Tokens may come in while the page is open: what the wallet holds is read again now and then, and on coming back to the page.
  // (Not while a list is sent: what has gone out already is not missing.)
  const tokenKnown = !!tok;
  useEffect(() => {
    if (!cfg || !address || !tokenKnown || busy) return;
    let live = true;
    const stop = visiblePoll(() => void readContract(wagmiConfig, { chainId: cfg.chainId, address: token as Hex, abi: erc20Abi, functionName: "balanceOf", args: [address] })
      .then((b) => { if (live) setTok((t) => (t && t.balance !== b ? { ...t, balance: b } : t)); }, () => { /* the next one */ }), 12_000);
    return () => { live = false; stop(); };
  }, [cfg, token, address, tokenKnown, busy]);

  // (a list is looked through before its token is known, too)
  const list = useMemo(() => inkAirdropParse(text, tok?.decimals ?? 18, each), [tok, text, each]);
  const blocker = inkAirdropBlocker(list, tok?.balance ?? null);
  const args = tok && !blocker ? inkAirdropArgs(token, list) : null;
  const typed = text.trim().length > 0, nameless = !ADDR.test(token) && !busy && !held;
  const tokenField = useRef<HTMLInputElement>(null);
  useEffect(() => { if (tok) void loadExec().catch(() => { /* the press asks for it again */ }); }, [tok]);

  async function send() {
    if (!cfg || !air || !address || !tok || !args || sending.current || held) return;
    if (doubt && tooSoon(taps, doubt.at)) return;
    setError(""); setDone(null); setRest(0); setBusy(true); newTrade();
    sending.current = true;
    const { symbol, decimals } = tok, owner = address, was = copy.current, mine = !!was && same(was.owner, owner) && same(was.k.token, token);
    const k = { id: mine ? was.k.id : Date.now() * 1_000 + Math.floor(Math.random() * 1_000), token, symbol, decimals, text, each };
    const landed: Done = { hashes: [], wallets: 0, total: 0n, symbol, decimals };
    try {
      if (!doubt) {
        const of = await inkDoubts(list.rows, { address: token, symbol });
        if (of.length) { setDoubt({ of, at: Date.now() }); return; }
      }
      const { ensureChain } = await execNow();
      const free = await inkAlone(inkSendLock(owner, token), gone.current, async () => {
        const end = await inkSendList({ chainId: cfg.chainId, owner, air }, k, was, {
          // (a page that was left asks nothing more: the one that is opened next has the rest of the list)
          ready: async () => { if (left.current) throw new Error("left"); await ensureChain(cfg.chainId); },
          left: () => left.current, late: setLate, twice: () => setTwice(true),
          // (what stood here for another wallet, or as another token's list, is this one now)
          kept: () => { if (was && !mine) inkDropList(was.owner, was.k.id); const now = inkKeptSends(owner).find((x) => x.id === k.id); copy.current = now ? { owner, k: now } : null; },
          paid: (p, before) => {
            landed.hashes.push(...p.hashes); landed.wallets += p.wallets; landed.total += p.total;
            setDone({ ...landed, hashes: [...landed.hashes] });
            if (!takeOff(k, p) && before) setError(`${inkKeptSends(owner).some((x) => p.ids.has(x.id) && x.text) ? "Part of your" : "Your"} last list was sent. Look through this one before you send it.`);
          },
        });
        if (end === "first") setError(INK_OLDER);
      });
      if (!free) setError(INK_BUSY_TAB);
    } catch (e) {
      const m = inkRefused(e) ? "You cancelled it in your wallet. Nothing was sent." : (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 240);
      setError(!landed.wallets || inkUnnamed(e) || isNotSeenYet(e) || m === INK_NOT_KNOWN ? m : `${m.replace(" Nothing was sent.", "")} The wallets still on the list were not paid.`);
    } finally {
      sending.current = false;
      setLate(null); setTwice(false); setBusy(false);
    }
  }

  /** The list as it stands in the field from now on. (Emptied: nobody wants the rest of it sent any more. What another tab has sent of it
   *  by now is still looked for.) */
  const typeList = (next: string) => {
    setText(next); setDone(null);
    const was = copy.current;
    if (!was || next.trim()) return;
    if (inkKeptSends(was.owner).some((x) => x.id === was.k.id && x.text === was.k.text)) was.k = { ...was.k, text: "" };
    inkDropList(was.owner, was.k.id);
  };

  if (!air) {
    return (
      <div className="card p-6 text-center" role="status" data-ink-airdrop-off>
        <p className="text-[15px] font-semibold text-fg">The airdrop tool is not switched on yet.</p>
        <p className="mt-2 text-[13px] leading-relaxed text-mut">Its contract has not been deployed on {INKPAD.chainLabel}. Nothing can be sent from this page until it is.</p>
      </div>
    );
  }

  return (
    <div className="space-y-5" data-ink-airdrop>
      <section className="card space-y-4 p-5" aria-label="Token">
        <label className="block"><span className={LABEL}>Token address</span>
          <input className="input mt-1 w-full font-mono text-[13px]" autoComplete="off" spellCheck={false} placeholder="0x..." ref={tokenField} value={token} readOnly={busy} onChange={(e) => { setToken(e.target.value.trim()); setDone(null); }} data-ink-airdrop-token />
          <span className={HINT}>
            {tokError ? <span className="text-down">{tokError}</span>
              : tok ? `${tok.symbol}. Your wallet holds ${tok.balance === null ? "-" : show(tok.balance, tok.decimals)}.`
              : "The token you want to send, on Ink."}
          </span>
        </label>
      </section>

      <section className="card space-y-4 p-5" aria-label="Wallets">
        <label className="block"><span className={LABEL}>Wallets and amounts</span>
          <textarea className="input mt-1 !min-h-[180px] w-full font-mono text-[12.5px] leading-relaxed" spellCheck={false} placeholder={"0xWallet 1000\n0xWallet 250.5"} value={text} readOnly={busy} onChange={(e) => typeList(e.target.value)} data-ink-airdrop-list />
          <span className={HINT}>One wallet per line, then the amount. Up to {INK_AIRDROP_MAX} wallets in one airdrop.</span>
        </label>
        <label className="block sm:max-w-xs"><span className={LABEL}>Same amount for every wallet</span>
          <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" placeholder="Optional" value={each} readOnly={busy} onChange={(e) => setEach(e.target.value.replace(/[^\d.]/g, ""))} data-ink-airdrop-each />
          <span className={HINT}>Used for lines that have a wallet and no amount.</span>
        </label>
      </section>

      <section className="card space-y-3 p-5" aria-label="Summary">
        <dl className="space-y-2 text-[13.5px]">
          <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">Wallets</dt><dd className="font-semibold text-fg" data-ink-airdrop-count>{!list.problem ? list.rows.length.toLocaleString("en-US") : "-"}</dd></div>
          <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">Total to send</dt><dd className="font-semibold text-fg" data-ink-airdrop-total>{tok && !list.problem ? `${show(list.total, tok.decimals)} ${tok.symbol}${Number(formatUnits(list.total, tok.decimals)) * usd >= 0.01 ? ` (about ${dollars(Number(formatUnits(list.total, tok.decimals)) * usd)})` : ""}` : "-"}</dd></div>
          <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">Fee</dt><dd className="font-semibold text-fg">None, only network gas</dd></div>
        </dl>
        {typed && blocker ? <p className="text-[12.5px] text-down" role="alert" data-ink-airdrop-problem>{blocker}</p> : null}
        {doubt && !busy ? (
          <div className="space-y-1 rounded-xl border border-warn/40 px-3 py-2.5 text-[12.5px] leading-relaxed text-warn" role="alert" data-ink-airdrop-doubt>
            <p className="font-semibold">{doubt.of.length === 1 ? "One receiver is no wallet:" : `${doubt.of.length.toLocaleString("en-US")} receivers are no wallets:`}</p>
            <ul className="space-y-1">{doubt.of.slice(0, 4).map((x) => <li key={x.line}>Line {x.line}: {x.why}</li>)}</ul>
            {doubt.of.length > 4 ? <p>And {(doubt.of.length - 4).toLocaleString("en-US")} more.</p> : null}
            {doubt.of.length < list.rows.length ? <button type="button" className="min-h-[32px] font-semibold underline underline-offset-2 [@media(pointer:coarse)]:min-h-[44px]" onClick={() => typeList(inkWithout(text, doubt.of.map((x) => x.line)))} data-ink-airdrop-without>Leave {doubt.of.length === 1 ? "it" : "them"} out</button> : null}
          </div>
        ) : null}
        {error ? <p className="text-[12.5px] text-down" role="alert">{error}</p> : null}
        {twice ? <p className="text-[12.5px] text-mut" role="status" data-ink-airdrop-twice>Your wallet may show this request twice. Confirm one of them.</p> : null}
        <InkLate hash={late} />
        {rest && typed && !busy ? <p className="text-[12.5px] text-mut" role="status" data-ink-airdrop-rest>{rest === 1 ? "1 wallet of your last list was not paid yet. It comes" : `${rest.toLocaleString("en-US")} wallets of your last list were not paid yet. They come`} back here once this list is sent.</p> : null}
        {!isConnected
          ? <ConnectNetworkButton network="evm" label="Connect a wallet" fullWidth />
          : <button type="button" className="btn-primary min-h-[48px] w-full" disabled={(!args && !nameless) || busy || held} onClick={nameless ? () => tokenField.current?.focus() : send} data-ink-airdrop-send>{busy ? says ?? "Getting ready…" : held ? "Landing on Ink…" : nameless ? "Enter the token's address" : doubt ? "Send to all of them anyway" : "Send airdrop"}</button>}
        {done ? (
          <p className="text-[13px] text-up" role="status" data-ink-airdrop-done>
            Sent {show(done.total, done.decimals)} {done.symbol} to {done.wallets.toLocaleString("en-US")} {done.wallets === 1 ? "wallet" : "wallets"}.{" "}
            {done.hashes.map((h, i) => (h ? <a key={h} href={inkTxUrl(cfg, h)} target="_blank" rel="noopener noreferrer" className="mr-2 inline-flex items-center gap-1 underline">View transaction{done.hashes.length > 1 ? ` ${i + 1}` : ""} <ExternalLink className="h-3.5 w-3.5" /></a> : null))}
          </p>
        ) : null}
        <p className={HINT}>
          Your wallet first approves exactly the total, then signs one transaction that pays every wallet, or a few for a very long list. If any line is wrong the whole transaction is refused and nothing in it is sent. A token with a transfer tax delivers each amount less that tax.
        </p>
      </section>
    </div>
  );
}
