"use client";
import type { TokenSummary } from "./TokenCard";
import { Meter } from "./ui";
import { Check, Close, Info, Users } from "./icons";
import { isUnread, UNREAD_ANTISNIPE, UNREAD_KYC } from "@/lib/unread";

/// Investor-protection panel: the on-chain safety facts + the platform's KYC
/// attestation as one scannable checklist. State is carried by shape AND colour, so
/// the risky rows are findable without reading: a failing row keeps its reason, a
/// passing row does not need one.
export function SafetyPanel({ t }: { t: TokenSummary }) {
  const devPct = t.devHoldsBps / 100;
  const devHigh = t.devHoldsBps >= 500; // 5%+ of supply held by the creator = caution
  const taxCap = t.category === "utility" ? 600 : 200;
  // WHAT A TRADE PAYS RIGHT NOW, which during the anti-snipe window is not `taxBps`.
  // `Launchpad.MAX_LAUNCH_TAX` is 3000 bps and a launch may sit there for up to seven days
  // on top of a base at the category cap, so a launch charging 30% rendered here as
  // "Tax 2.00%" with a tick and a 6/6 score - the one number on this panel a buyer converts
  // straight into money. Every other surface already quotes the live rate (the card's and
  // the board's launch-tax chips, both of /scan's tax rows, the header chip on this very
  // page); only the checklist under them did not. `currentTaxBps` is read live from the
  // token, or from the pad on a curve; 0 means "not read", and the base is the floor.
  const liveTaxBps = Math.max(t.taxBps, t.currentTaxBps || 0);
  const elevated = liveTaxBps > t.taxBps;
  // AND THE FLOOR IS NOT AN ANSWER. `Math.max` keeps an unread rate from reading as a
  // DISCOUNT, which is the failure it was written for, and it cannot do more than that: the
  // producer's fallback used to be the BASE rate, so the floor and a real reading of the base
  // were byte-identical and a launch charging 30% scored 6/6 at 2.00%. `read.ts` now says
  // when the read did not come back, and a row that rests on it is not graded at all - the
  // same rule /scan applies to every other check it could not run.
  const taxUnread = isUnread(t, UNREAD_ANTISNIPE);
  const kycUnread = isUnread(t, UNREAD_KYC);
  const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
  // A curve that has not migrated has NO LP position anywhere: the supply sits on the curve
  // in the launchpad and the disposition below has not happened yet. Saying "burned" or "not
  // locked" about it is a claim about a thing that does not exist, and "not locked" is the
  // worse of the two - it reads as "the pool can be pulled", which nobody can do to a curve.
  const preLp = t.mode === "CURVE" && !t.graduated;
  // WHICH VENUE the token trades on, and therefore who charges the tax and on which legs.
  // Both lockers are non-custodial - a v2 graduation's LP sits in `V2LpLocker` and a v3's in
  // `TimelockLocker`, and neither `unlock` pays anyone but the creator, so custody does not
  // need its own split here: a lock is a lock, and the row says so.
  const v2Venue = t.gradV2 === true;

  // `risk` is the short reason a row failed - it is the only prose here, and it only
  // ever appears on a row that costs the user money if ignored. `sev` keeps the two
  // severities distinct: amber = be careful, red = this is how you get rugged.
  /** `unknown` leaves the row OUT of both halves of the score. A denominator can carry "how
   *  many questions were answerable" or "how many questions there are", never both - the
   *  reasoning is spelled out on `ScanReport.score`, and this panel is the other surface
   *  that publishes a fraction over the same facts. */
  type Row = { ok: boolean; unknown?: boolean; sev?: "warn" | "danger"; label: string; value: string; risk?: string; tip?: string; Icon?: (p: any) => JSX.Element };
  const rows: Row[] = [
    { ok: true, label: "Launch", value: "verified", tip: "Deployed by the 0xvault.fun factory, not a copycat contract." },
    {
      ok: t.kyc,
      // The attestation registry is off-chain and fails on its own schedule. "anonymous" is
      // the safe direction for a badge and the wrong one for a sentence: it is a statement
      // about a person, and a verified creator does not become anonymous because a store was
      // unreachable for 200ms.
      unknown: kycUnread,
      sev: "warn",
      Icon: Users,
      label: "Creator",
      value: kycUnread ? "not checked" : t.kyc ? "KYC verified" : "anonymous",
      risk: kycUnread
        ? "the KYC registry did not answer - this says nothing either way"
        : t.kyc
          ? undefined
          : "identity unknown - no recourse if they disappear",
    },
    { ok: true, label: "Supply", value: "1B fixed", tip: "Minted once at launch; no mint function." },
    {
      // Two different failures, kept apart. Over the cap is a contract that is not what the
      // launchpad advertises and stays RED. An elevated launch tax is disclosed and decaying,
      // so it is amber - the same severity `lib/server/board.ts` gives its `launchtax` flag,
      // because two surfaces grading one launch differently is how a reader learns that
      // neither is load-bearing. It still costs the row its point: a buy right now really
      // does pay it.
      ok: t.taxBps <= taxCap && !elevated,
      // The cap is still graded when the live rate is missing (`taxBps` comes off the launch
      // record and is read or the token is not here at all) - but "within its cap" and "not
      // in an anti-snipe window" are two claims, and only the first one survives. So the row
      // goes unknown rather than passing on half its evidence.
      unknown: taxUnread,
      sev: t.taxBps > taxCap ? "danger" : "warn",
      label: "Tax",
      // The rate a trade pays, not the rate it will settle at. "now" is the load-bearing
      // word: without it the same 30% reads as a permanent 30% token.
      value: taxUnread ? `${pct(t.taxBps)} base` : elevated ? `${pct(liveTaxBps)} now` : pct(t.taxBps),
      risk: taxUnread
        ? `live rate didn't read - a trade can pay up to 30% in the anti-snipe window; ${pct(t.taxBps)} is the floor, not the price`
        : t.taxBps > taxCap
          ? `over the ${taxCap / 100}% cap - every trade is taxed`
          : elevated
            ? `anti-snipe tax: a trade pays ${pct(liveTaxBps)} right now, stepping down to ${pct(t.taxBps)}`
            : undefined,
      // The rate is capped on every venue; WHO PAYS IT is a property of the venue, and the row
      // used to say only the first half. R4-2: the token's constructor marked its treasury
      // exempt and the launchpad passes the CREATOR as the treasury, so on a graduated v2 pair
      // the creator sold untaxed - measured on a BNB Chain fork as 6.35% more quote out of the
      // pool per identical sale, with the holders' vault paid nothing. The exemption is gone,
      // which is what lets the v2 line below name the creator at all.
      //
      // The v3 line is the one that must NOT borrow that sentence. There the token taxes buys
      // only (a levy on the leg into a v3 pool would make every sell revert) and the sell tax
      // lives in LaunchRouter, so a seller who routes around this app pays nothing. That is by
      // design and pre-dates R4-2, and a panel that implied otherwise would be the same kind of
      // wrong this row was just fixed for.
      tip: preLp
        ? "Capped on-chain: 2% meme, 6% utility. On the curve the launchpad charges every buy and sell directly - no exempt list."
        : v2Venue
          ? `Capped on-chain: 2% meme, 6% utility. The token taxes both legs of the pair; the creator is not exempt - their exit pays the same ${pct(liveTaxBps)} yours does.`
          : "Capped on-chain: 2% meme, 6% utility. The token taxes buys off the pool; a Uniswap v3 pool can't be paid short, so this app's router charges the sell side, and a seller routing around it pays nothing.",
    },
    {
      ok: !devHigh,
      sev: "warn",
      label: "Dev holds",
      value: `${devPct.toFixed(devPct < 1 ? 2 : 1)}%`,
      risk: devHigh ? "large insider bag - dump risk" : undefined,
      tip: "Share of total supply held by the creator wallet.",
    },
  ];
  // An undecided row leaves BOTH halves of the fraction: counting it as a pass hands out a
  // point nobody earned, and counting it as a failure says this launch failed a check when
  // the truth is that nobody ran one. The count of undecided rows is published beside the
  // score instead, for the same reason /scan publishes `score.unknown`.
  const decided = rows.filter((r) => !r.unknown);
  const score = decided.filter((r) => r.ok).length;
  const undecided = rows.length - decided.length;
  const tone = score >= 5 ? { text: "text-up", fill: "bg-up" } : score >= 4 ? { text: "text-warn", fill: "bg-warn" } : { text: "text-danger", fill: "bg-danger" };

  return (
    <div className="glass p-4">
      <div className="flex items-center justify-between">
        <span className="label">Safety</span>
        <span className="flex items-center gap-2">
          <Meter value={score} total={decided.length} fill={tone.fill} />
          <span className={`num text-sm font-bold ${tone.text}`}>
            {score}/{decided.length}
          </span>
          {undecided > 0 && (
            <span className="num text-[11px] text-mut" title="Evidence didn't read - not scored either way.">
              {undecided} unknown
            </span>
          )}
        </span>
      </div>

      <ul className="mt-3 space-y-1.5 text-xs">
        {rows.map((r) => {
          // Grey, and neither a tick nor a cross: the two marks this panel has both mean a
          // decided row, and either one over an unread check is the claim being avoided.
          const tone = r.unknown ? "text-mut" : r.ok ? "text-up" : r.sev === "danger" ? "text-danger" : "text-warn";
          return (
            <li key={r.label} title={r.tip}>
              <div className="flex items-center gap-2">
                <span className={`shrink-0 ${tone}`}>{r.unknown ? <Info size={13} /> : r.ok ? <Check size={13} /> : <Close size={13} />}</span>
                {r.Icon ? <r.Icon size={12} className="shrink-0 text-mut" /> : null}
                <span className="text-mut">{r.label}</span>
                <span className={`ml-auto text-right font-semibold ${r.ok && !r.unknown ? "text-fg" : tone}`}>{r.value}</span>
              </div>
              {r.risk && <div className={`ml-[21px] text-[11px] leading-snug ${tone}`}>{r.risk}</div>}
            </li>
          );
        })}
      </ul>

      <p className="hint mt-3 flex items-start gap-1.5 border-t border-white/[0.06] pt-2">
        <Info size={11} className="mt-px shrink-0" />
        KYC is an attestation, not a guarantee. DYOR.
      </p>
    </div>
  );
}
