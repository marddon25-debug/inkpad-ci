"use client";
// $STARKPAD migration v3 page (/starknet/migrate, dark behind NEXT_PUBLIC_STARKPAD_MIGRATE=1): the connected wallet's
// snapshot amount, what it has converted and what it can still convert, ONE multicall (approve + migrate), the claim
// window read from the contract's windows() (never a hard-coded date), the 8-line holder summary and the disclosure.
// A claim shows as done only after its success receipt: "sent" is a status, never a result. Unknown values are "-".
// The button exists only when the server has checked that the contract on chain was deployed with this page's
// snapshot root, block and total and the two token addresses. Pause status shows only when a pause key exists.
import { useEffect, useState } from "react";
import Link from "next/link";
import { useToast } from "@/components/Toast";
import { setStarkpadTitle } from "@/components/starknet/StarkpadTheme";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { executeStarknet } from "@/lib/client/communityWallets";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { decimalToRawExact, fmtUnits, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useT } from "@/lib/i18n/client";
import { DASH, fmtCompact, fmtDate, fmtInt, fmtPct, shortAddr } from "@/lib/format";
import { VOYAGER, voyager } from "@/lib/starknet/constants";
import { sameAddress, snAddress } from "@/lib/starknet/encode";
import { leftOf, migratable, migrateCalls, migrateState, pctOf, tail6, uncovered, windowFacts, type MigrateState } from "@/lib/starknet/migration/calls";
import { MIGRATION_DISCLOSURE } from "@/lib/starknet/migration/disclosure";
import type { MigrationAccount, MigrationStatus } from "@/lib/server/starknet/migration";

type TFn = (en: string, vars?: Record<string, string | number>) => string;
const DEC = 18;
const tok = (raw: string | bigint | null | undefined, frac = 2) => (raw == null ? DASH : fmtUnits(raw, DEC, frac));
const big = (v: string | null | undefined) => {
  try { return v == null ? null : BigInt(v); } catch { return null; }
};
const when = (t: number | null | undefined) => (t ? fmtDate(t, { time: true }) : DASH);
const btn = "flex min-h-[44px] w-full items-center justify-center rounded-xl px-4 text-sm font-bold disabled:opacity-40";

function Stat({ label, value, sub, testid }: { label: string; value: React.ReactNode; sub?: React.ReactNode; testid: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-xl border border-white/[0.07] px-3 py-2" data-migrate-stat={testid}>
      <span className="text-[10.5px] font-semibold uppercase tracking-wide text-mut">{label}</span>
      <span className="num text-base font-semibold">{value}</span>
      {sub && <span className="text-[11px] text-mut">{sub}</span>}
    </div>
  );
}

function AddressLine({ label, address, note, t }: { label: string; address: string; note?: string; t: TFn }) {
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(address).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]" data-migrate-address={label}>
      <span className="w-32 shrink-0 text-mut">{label}</span>
      <button type="button" onClick={copy} title={address} className="rounded-md bg-white/[0.05] px-1.5 py-0.5 font-mono text-[11px] text-fg hover:bg-white/[0.1]">
        <bdi dir="ltr">{address.slice(0, 10)}…{address.slice(-6)}</bdi> <span className="text-mut">{copied ? t("copied") : t("copy")}</span>
      </button>
      <span className="text-mut">{t("ends in")} <b className="font-mono text-fg" dir="ltr">{tail6(address)}</b></span>
      <a href={`${VOYAGER}/contract/${address}`} target="_blank" rel="noreferrer" className="text-[11px] text-mut underline hover:text-fg">Voyager</a>
      {note && <span className="text-[11px] text-mut">{note}</span>}
    </div>
  );
}

/** The one-line reason the button is not there. */
function stateLine(st: MigrateState, s: MigrationStatus | null, block: number, t: TFn): string {
  const b = block ? fmtInt(block) : DASH;
  switch (st) {
    case "not-open": return t("The migration is not open yet. When it opens, this page shows the new token's address and lets you claim.");
    case "mismatch": return t("The contract on chain does not match this page's snapshot or token addresses, so this page offers nothing. Do not migrate anywhere else; wait for an announcement.");
    case "unknown": return t("Could not read the migration state right now. Nothing is offered until it can be read; try again in a moment.");
    case "not-in-snapshot": return t("This wallet held no old STARKPAD token at snapshot block {block}, so it has nothing to convert.", { block: b });
    case "bought-after": return t("This wallet holds old STARKPAD tokens but held none at snapshot block {block}. Old tokens bought after the snapshot block cannot be converted.", { block: b });
    case "closed": return s?.windows?.sweptAt
      ? t("The claim window has closed and the old tokens handed in have been sold. Nothing more can be claimed.")
      : t("The claim window has closed (it ended {date}). Nothing more can be claimed.", { date: when(s?.windows?.claimUntil) });
    case "paused": return t("Claims are paused by the pause key. Nobody can claim while paused. A pause moves no tokens; only 30 paused days in total are given back to the window.");
    case "claimed": return t("You have converted your whole snapshot amount. Nothing is left to claim.");
    case "no-balance": return t("This wallet holds no old STARKPAD tokens right now. If you moved them to another wallet after the snapshot, move them back to this wallet first.");
    case "ready": return "";
  }
}

/** The disclosure paragraph (docs/STARKPAD_MIGRATION_GO.md 6.1): fixed terms from the contract, numbers from
 *  disclosure.json (generated at launch), the pause sentences by the pause key (chain first, then the config). */
function Disclosure({ pauser, days, t }: { pauser: "none" | "key" | null; days: string; t: TFn }) {
  const d = MIGRATION_DISCLOSURE;
  const p = (v: number | null) => fmtPct(v);
  const strk = (v: number | null) => (v == null ? DASH : fmtInt(Math.round(v)));
  const chg = (v: number | null) => fmtPct(v, { sign: true });
  const noPause = pauser === "none";
  const parts = [
    t("The new STARKPAD token has a supply of 1,350,000,000. Holders of the old STARKPAD token can swap 1:1, with no fee, up to their balance at the snapshot block, during the claim window; old tokens bought after that block are not covered."),
    noPause
      ? t("The claim window is a deadline: it lasts {days} days, may be extended up to 90 days after launch, and is never shortened. The team can extend it only while it is open, by at most 30 days at a time and never beyond 90 days after launch; it can not reopen a closed window.", { days })
      : t("The claim window is a deadline: it lasts {days} days unless claims are paused for more than 30 days in total, may be extended up to 90 days after launch, and is never shortened. The team can extend it only while it is open and not paused, by at most 30 days at a time and never beyond 90 days after launch (plus at most 30 days given back for time claims were paused); it can not reopen a closed window, except that a window paused before its end resumes, for the time that was left, when the pause is lifted within 30 days, and can then be extended.", { days }),
    t("An extension gives nobody a new or larger claim. There is no way to claim after the window closes."),
    t("350,000,000 new tokens (25.9% of supply) go to the team wallet at launch with no lock or vesting. The team's own old tokens, about {linked} (the owner wallet and seven addresses it funded), are migrated at launch, in the launch transaction or right after it (each address can be checked on the migration contract): together with the 350,000,000 that is {teamPct} of supply, and {circAll} of the tokens in circulation if every holder migrates ({circ70} if 70% migrate, {circ40} if 40% migrate).",
      { linked: fmtCompact(d.ownerLinkedTokens), teamPct: p(d.teamPctSupply), circAll: p(d.circulatingPct.all), circ70: p(d.circulatingPct.p70), circ40: p(d.circulatingPct.p40) }),
    t("The opening price is taken from the old pool's average price at a measuring block chosen by a rule published in advance, and can be well below the old pool's price on launch day. Until the claim window closes the new pool has no buy-side liquidity of its own: a new token can only be sold to someone who bought in the new pool first, and the pool's displayed price can be pushed far below the opening price at almost no cost."),
    t("After the window closes, anyone can trigger one sale of all migrated old tokens into the old pool; that STRK is added to the new pool as locked buy-side liquidity at and below the opening price. It is not distributed: holders reach it only by selling into it, the first sellers get the best prices, and the team's tokens can be sold into it like anyone's (sold first, the team's 350,000,000 alone would take about {bidAll} of it if every holder migrates, {bid70} at 70%, {bid40} at 40%).",
      { bidAll: p(d.bidsTeamPct.all), bid70: p(d.bidsTeamPct.p70), bid40: p(d.bidsTeamPct.p40) }),
    t("Holders who sell old tokens instead of migrating take their STRK out of the old pool first, which reduces what reaches the new pool: at the price of block {block}, if 70% migrate and all the others sell first, about {run70} STRK arrives instead of about {calm70} ({chg70}); at 40%, about {run40} instead of {calm40} ({chg40}).",
      { block: d.priceBlock ? fmtInt(d.priceBlock) : DASH, run70: strk(d.strkArrives.p70.withRun), calm70: strk(d.strkArrives.p70.withoutRun), chg70: chg(d.strkArrives.p70.changePct), run40: strk(d.strkArrives.p40.withRun), calm40: strk(d.strkArrives.p40.withoutRun), chg40: chg(d.strkArrives.p40.changePct) }),
    t("Old tokens kept after the window are not covered and their pool's price falls when the migrated tokens are sold. Tokens not claimed stay locked in the migration contract for good."),
    t("The new pool charges 4% per trade: 25% to holders, 25% to buy back and burn, 50% to the team's marketing wallet, which is the same wallet that holds the 350,000,000; like every STARKPad pool it burns half of the token-side fees and everything the buyback buys."),
    noPause
      ? t("There is no pause key: nobody can stop or delay claims or the sale.")
      : t("Claims can be paused by a pause key that is set once at launch, can never be replaced, and is not the team wallet (the migration contract shows which): its holder can pause claims at any time, as often and for as long as it chooses; a pause moves no funds and changes no terms. Paused time is added back to the claim window only when the pause began while the window was open, and at most 30 days in total. Paused time beyond that is not given back: a long pause uses up the claim window, and a pause that is never lifted ends claiming for every holder who has not claimed yet. While claims are paused, the sale of the migrated old tokens waits, but at most 30 days after the window's end, and that end may itself have moved by up to 30 days of paused time first; after that anyone can trigger the sale even while claims are paused."),
    noPause
      ? t("In every case the window ends no later than 90 days after launch, and from its end anyone can call the sale.")
      : t("In every case the window ends no later than 120 days after launch, and no later than 150 days after launch anyone can call the sale."),
    t("That is when it can be called, not a promise that it succeeds: it can still fail when the old pool can not take it, and it has no minimum price, so it sells at whatever the old pool pays at that moment. The contracts cannot be upgraded."),
  ];
  return (
    <section className="glass space-y-2 p-4 text-[13px] leading-relaxed" data-migrate-disclosure data-pauser={pauser ?? "unknown"}>
      <h2 className="font-display text-base font-semibold">{t("Disclosure")}</h2>
      <p>{parts.join(" ")}</p>
      {pauser === null && <p className="text-[11px] text-mut">{t("Whether claims can be paused is shown here once the migration contract is deployed: a separate pause key, or no pause key at all.")}</p>}
      <p className="text-[11px] text-mut">{t("Numbers marked - are not known yet; they are filled in from the real snapshot at launch.")}</p>
    </section>
  );
}

export function MigratePanel() {
  const toast = useToast();
  const { t } = useT();
  const { address, conn } = useStarknetWallet();
  const [bump, setBump] = useState(0);
  const [phase, setPhase] = useState<"" | "wallet" | "confirming">("");
  const [amountText, setAmountText] = useState("");
  const [touched, setTouched] = useState(false);
  const [other, setOther] = useState(false);
  const [recipText, setRecipText] = useState("");
  useEffect(() => { setStarkpadTitle("Migrate $STARKPAD · STARKPad"); return () => setStarkpadTitle(""); }, []);
  // a new wallet starts from its own max again
  useEffect(() => { setTouched(false); setOther(false); setRecipText(""); }, [address]);

  const st = usePoll<MigrationStatus>(withBase(`/api/starknet/migration?r=${bump}`), { every: 30_000 });
  const me = usePoll<MigrationAccount>(address ? withBase(`/api/starknet/migration?address=${address}&r=${bump}`) : null, { every: 30_000 });
  const s = st.data;
  const a = me.data && address && sameAddress(me.data.address, address) ? me.data : null;

  // the holder's numbers (unknown stays null, never 0; a leaf whose proof did not check out is unknown)
  const entitled = a && !a.proofError ? big(a.entitled) : null;
  const claimed = a ? big(a.claimed) : null;
  const left = entitled != null && claimed != null ? leftOf(entitled, claimed) : null;
  const balance = a ? big(a.oldBalance) : null;
  const max = left != null && balance != null ? migratable(left, balance) : null;
  const extra = left != null && balance != null && entitled != null && entitled > 0n ? uncovered(left, balance) : 0n;

  const live = !!s?.live && (!a || a.live);
  const checksOk = !s || !s.live ? null : s.checks ? s.ready && (!a || a.ready) : null;
  const now = s?.now ?? Math.floor(Date.now() / 1000);
  const state: MigrateState = migrateState({ live, checksOk, windows: s?.windows ?? null, now, entitled, claimed, balance });
  const block = s?.snapshot.published ? s.snapshot.block : 0;

  useEffect(() => { if (!touched) setAmountText(max != null && max > 0n ? rawToDecimal(max, DEC) : ""); }, [max, touched]);

  const amountRaw = amountText.trim() ? decimalToRawExact(amountText, DEC) : null;
  const recipient = other ? snAddress(recipText) : address;
  const amountErr = !amountText.trim() ? "" : amountRaw == null ? t("Enter a plain number.") : amountRaw <= 0n ? t("Enter more than 0.") : max != null && amountRaw > max ? t("More than you can convert now (max {max}).", { max: tok(max) }) : "";
  const recipErr = other && recipText.trim() && !recipient ? t("Not a Starknet address.") : other && !recipText.trim() ? t("Enter the address that gets the new tokens.") : "";
  const busy = phase !== "";
  const canSend = state === "ready" && !!conn && !busy && amountRaw != null && max != null && amountRaw > 0n && amountRaw <= max && !!recipient && !amountErr && !!s && !!a && entitled != null;

  async function migrate() {
    if (!canSend || !s || !a || amountRaw == null || !recipient || entitled == null) return;
    let calls: ReturnType<typeof migrateCalls>;
    try {
      calls = migrateCalls({ oldToken: s.config.oldToken, migration: s.config.migration, recipient, amount: amountRaw, entitled, proof: a.proof });
    } catch (e) {
      toast({ kind: "err", text: e instanceof Error ? e.message : t("Could not build the transaction.") });
      return;
    }
    setPhase("wallet");
    try {
      const hash = await executeStarknet(conn!, calls);
      // sent is a status, not a result: nothing changes on the page until the receipt says it succeeded
      setPhase("confirming");
      const r = await waitStarknetTx(hash);
      if (r.state === "succeeded") {
        toast({ kind: "ok", text: t("Converted {amount} STARKPAD. The new tokens went to {to}.", { amount: tok(amountRaw), to: sameAddress(recipient, address) ? t("this wallet") : shortAddr(recipient) }) });
        setTouched(false);
        setBump((b) => b + 1);
      } else if (r.state === "reverted") toast({ kind: "err", text: r.reason ? t("Reverted: {reason}. Nothing was converted.", { reason: r.reason }) : t("Reverted. Nothing was converted.") });
      else toast({ kind: "info", text: t("Still waiting for the receipt: {link}. It shows here once it succeeds.", { link: voyager("tx", hash) }) });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? t("Cancelled.") : m });
    } finally {
      setPhase("");
    }
  }

  const tt = s?.totals ?? null, w = s?.windows ?? null, setup = s?.setup ?? null;
  const facts = w ? windowFacts(w, setup, now) : null;
  const hasPauser = setup ? !!setup.pauser : null;
  const pauserKind: "none" | "key" | null = setup ? (setup.pauser ? "key" : "none") : MIGRATION_DISCLOSURE.pauser === null ? null : MIGRATION_DISCLOSURE.pauser === "none" ? "none" : "key";
  const days = facts?.days != null ? String(facts.days) : DASH;
  const mainTotal = setup?.mainTotal ?? (s?.snapshot.published ? s.snapshot.total : null);
  const pct = tt ? pctOf(tt.migrated, mainTotal) : null;

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-0" data-migrate-page>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <Link href="/starknet" className="inline-flex min-h-10 items-center text-xs text-mut hover:text-fg">← STARKPad</Link>
          <h1 className="font-display text-xl font-semibold">{t("Migrate $STARKPAD")}</h1>
          <p className="text-[12px] text-mut">{t("Swap the old STARKPAD token for the new one, 1 for 1, up to your balance at the snapshot block.")}</p>
        </div>
        {address && <StarknetConnect compact />}
      </div>

      {/* the claim */}
      <section className="glass space-y-3 p-4" data-migrate-action data-state={address ? state : "connect"}>
        {!address ? (
          <div className="space-y-3 text-center">
            <p className="text-sm text-mut">{t("Connect the Starknet wallet that held the old STARKPAD token at the snapshot to see your amount and claim.")}</p>
            <div className="flex justify-center"><StarknetConnect /></div>
          </div>
        ) : (
          <>
            <div className="grid gap-2 sm:grid-cols-3">
              <Stat testid="snapshot" label={t("Your snapshot amount")} value={a ? (block && entitled != null ? tok(entitled) : DASH) : me.error ? DASH : "…"} sub={block ? t("at block {block}", { block: fmtInt(block) }) : t("snapshot not published yet")} />
              <Stat testid="migrated" label={t("Already converted")} value={a ? tok(claimed) : me.error ? DASH : "…"} sub={left != null ? t("{left} left of your snapshot amount", { left: tok(left) }) : undefined} />
              <Stat testid="can" label={t("You can convert now")} value={a ? tok(max) : me.error ? DASH : "…"} sub={t("Old STARKPAD in this wallet: {balance}", { balance: a ? tok(balance) : DASH })} />
            </div>
            {a?.proofError && <p className="text-[12px] text-[#EC796B]">{t("Your entry in the snapshot file could not be checked, so this page offers nothing for it. Please tell us in Telegram.")}</p>}
            {extra > 0n && <p className="text-[12px] text-mut" data-migrate-uncovered>{t("This wallet holds {extra} more old STARKPAD than your snapshot amount still covers. Those cannot be converted: old tokens bought after the snapshot block are not covered.", { extra: tok(extra) })}</p>}

            {state !== "ready" ? (
              <p className="rounded-xl border border-white/[0.07] px-3 py-2 text-sm" role="status" data-migrate-reason>{stateLine(state, s ?? null, block, t)}</p>
            ) : (
              <div className="space-y-2">
                <label className="block text-[11px] font-semibold uppercase tracking-wide text-mut" htmlFor="migrate-amount">{t("Amount of old STARKPAD to hand in")}</label>
                <div className="flex gap-2">
                  <input id="migrate-amount" inputMode="decimal" autoComplete="off" spellCheck={false} value={amountText} dir="ltr"
                    onChange={(e) => { setTouched(true); setAmountText(e.target.value.replace(/,/g, "")); }}
                    className="num min-h-[44px] w-full rounded-xl border border-white/[0.1] bg-white/[0.03] px-3 text-sm" data-migrate-amount />
                  <button type="button" onClick={() => setTouched(false)} className="min-h-[44px] shrink-0 rounded-xl border border-white/15 px-3 text-xs font-semibold">{t("Max")}</button>
                </div>
                {amountErr && <p className="text-[12px] text-[#EC796B]">{amountErr}</p>}
                <p className="text-[12px] text-mut">{t("You get the same number of new STARKPAD. Partial amounts are fine; convert the rest later, before the window ends.")}</p>

                <label className="flex items-center gap-2 text-[12px] text-mut">
                  <input type="checkbox" checked={other} onChange={(e) => setOther(e.target.checked)} data-migrate-other />
                  {t("Send the new tokens to a different address")}
                </label>
                {other && (
                  <>
                    <input aria-label={t("Address that gets the new tokens")} placeholder="0x…" autoComplete="off" spellCheck={false} value={recipText} dir="ltr" onChange={(e) => setRecipText(e.target.value.trim())}
                      className="min-h-[44px] w-full rounded-xl border border-white/[0.1] bg-white/[0.03] px-3 font-mono text-[12px]" data-migrate-recipient />
                    {recipErr ? <p className="text-[12px] text-[#EC796B]">{recipErr}</p> : <p className="text-[11px] text-mut">{t("Use a Starknet account you control. Tokens sent to a wrong address cannot be recovered.")}</p>}
                  </>
                )}

                <button type="button" disabled={!canSend} onClick={() => void migrate()} className={`${btn} bg-[#F2C94C] text-[#2a1e00]`} data-migrate-go>
                  {phase === "wallet" ? t("Confirm in your wallet…") : phase === "confirming" ? t("Sent, waiting for the receipt…") : amountRaw && !amountErr ? t("Convert {amount} STARKPAD", { amount: tok(amountRaw) }) : t("Convert STARKPAD")}
                </button>
                <p className="text-[11px] text-mut">{t("One transaction: it approves exactly this amount of old STARKPAD to the migration contract and converts it. The new tokens arrive in the same transaction.")}</p>
              </div>
            )}
          </>
        )}
      </section>

      {/* the claim window, from the contract */}
      <section className="glass space-y-3 p-4" data-migrate-window>
        <h2 className="font-display text-base font-semibold">{t("Claim window")}</h2>
        <div className="grid gap-2 sm:grid-cols-3">
          <Stat testid="opened" label={t("Opened")} value={when(facts?.start)} />
          <Stat testid="ends" label={t("Ends")} value={when(facts?.end)} sub={facts ? t("{days} days at launch, extended by {ext} days", { days, ext: fmtInt(Math.round(facts.extendedDays)) }) : undefined} />
          <Stat testid="latest" label={t("Latest possible end")} value={when(facts?.latestEnd)} />
          {hasPauser && (
            <>
              <Stat testid="paused" label={t("Paused")} value={w ? (w.paused ? t("Yes") : t("No")) : DASH} sub={w?.paused ? t("since {date}", { date: when(w.pausedAt) }) : undefined} />
              <Stat testid="sale-paused" label={t("Sale possible even if paused from")} value={when(facts?.salePausedFrom)} />
            </>
          )}
        </div>
        <p className="text-[11px] text-mut">{t("The end comes from the migration contract and only moves later: the team can extend an open window by up to 30 days at a time, never past 90 days after launch. It is never shortened, and an extension gives nobody a larger claim.")}</p>
        {hasPauser === false && <p className="text-[11px] text-mut" data-migrate-nopause>{t("There is no pause key: nobody can stop or delay claims or the sale.")}</p>}
        {hasPauser && setup && (
          <>
            <AddressLine label={t("Pause key")} address={setup.pauser} t={t} />
            <p className="text-[11px] text-mut">{t("Paused time is given back to the window only up to 30 days in total. A pause that is never lifted ends claiming for everyone who has not claimed.")}</p>
          </>
        )}
      </section>

      {/* addresses to check */}
      <section className="glass space-y-2 p-4" data-migrate-addresses>
        <h2 className="font-display text-base font-semibold">{t("Check the addresses here")}</h2>
        {s?.ready ? (
          <>
            <AddressLine label={t("New STARKPAD")} address={s.config.newToken} t={t} />
            <AddressLine label={t("Old STARKPAD")} address={s.config.oldToken} note={t("(hand this in)")} t={t} />
            <AddressLine label={t("Migration contract")} address={s.config.migration} t={t} />
          </>
        ) : (
          <>
            <p className="text-sm text-mut">{t("The new token's address appears here once the migration is open and checked on chain.")}</p>
            {s && <AddressLine label={t("Old STARKPAD")} address={s.config.oldToken} note={t("(hand this in)")} t={t} />}
          </>
        )}
        <p className="text-[11px] text-mut">{t("Verify the new token address on this page only. Any other new STARKPAD or migration site or address is not ours. This page never asks for your seed phrase.")}</p>
      </section>

      {/* progress */}
      <section className="glass space-y-3 p-4" data-migrate-progress>
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-display text-base font-semibold">{t("Progress")}</h2>
          <span className="text-[11px] text-mut">{s?.live ? t("Snapshot block {block}", { block: fmtInt(block || null) }) : t("Not open yet")}</span>
        </div>
        <div>
          <div className="flex items-baseline justify-between text-[12px]">
            <span>{t("Snapshot converted")}</span>
            <span className="num font-semibold">{pct == null ? DASH : fmtPct(pct)}</span>
          </div>
          <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-white/[0.08]"><span className="block h-full bg-[#F2C94C]" style={{ width: `${Math.min(100, pct ?? 0)}%` }} /></span>
          <span className="mt-1 block text-[11px] text-mut">{tt ? t("{done} of {total} STARKPAD", { done: tok(tt.migrated, 0), total: tok(mainTotal, 0) }) : DASH}</span>
        </div>
        <div className="grid gap-2 sm:grid-cols-3">
          <Stat testid="holders" label={t("Wallets in the snapshot")} value={s?.snapshot.published ? fmtInt(s.snapshot.count) : DASH} sub={s?.snapshot.crossHosts ? t("Rebuilt on two RPC hosts with the same root") : undefined} />
          <Stat testid="pending" label={t("Old tokens handed in, not sold yet")} value={tok(s?.pendingOld, 0)} />
          <Stat testid="bids" label={t("STRK added as locked buy liquidity")} value={tt ? `${tok(tt.strkToBids)} STRK` : DASH} sub={tt ? t("Sales: {n}", { n: fmtInt(tt.sweeps) }) : undefined} />
        </div>
      </section>

      {/* for holders: the 8 lines */}
      <section className="glass space-y-2 p-4 text-[13px] leading-relaxed" data-migrate-holders>
        <h2 className="font-display text-base font-semibold">{t("For holders")}</h2>
        <ol className="list-decimal space-y-1.5 pl-5">
          <li>{t("A new STARKPAD token replaces the old STARKPAD token, on STARKPad's own pool.")}</li>
          <li>{t("Snapshot: your old-token balance at block {block} (already mined when announced) is your limit. Old tokens bought after that block cannot be converted.", { block: block ? fmtInt(block) : DASH })}</li>
          <li>{t("You swap 1 old for 1 new, no fee, up to that balance, on this page with your own wallet.")}</li>
          <li>{t("You have {days} days from launch. The team may extend the window (never past 90 days); it is never shortened.", { days })}</li>
          <li>{t("After the window nothing more can be claimed. Unclaimed new tokens stay locked in the contract for ever.")}</li>
          <li>{t("The old tokens handed in are sold once after the window; that STRK becomes locked buy liquidity in the new pool.")}</li>
          <li>{t("The team receives 350,000,000 new tokens at launch with no lock and no vesting, and migrates its own old tokens too.")}</li>
          <li>{t("The new pool charges 4% per trade (holders 1%, buyback and burn 1%, team marketing 2%).")}</li>
        </ol>
      </section>

      <Disclosure pauser={pauserKind} days={days} t={t} />
    </div>
  );
}
