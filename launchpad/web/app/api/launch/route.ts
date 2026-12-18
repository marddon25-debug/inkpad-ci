import { NextResponse } from "next/server";
import { launch } from "@/lib/server/actions";
import { probeUtility, sanitizeLogo, type Socials } from "@/lib/server/read";
import { getSector, sectorCategory, SECTORS } from "@/lib/sectors";
import { requireChain, quotesFor, requiresConnectedWallet } from "@/lib/chains";
import { apiFail, readJsonCapped, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

function cleanSocials(raw: any): Socials {
  const s: Socials = {};
  if (raw && typeof raw === "object") {
    for (const k of ["twitter", "telegram", "discord", "website"] as const) {
      const v = raw[k];
      if (typeof v === "string" && /^https?:\/\/.+/i.test(v.trim())) s[k] = v.trim().slice(0, 200);
    }
  }
  return s;
}

export async function POST(req: Request) {
  try {
    // Launch signs an on-chain tx with the shared server dev wallet (fallback path);
    // bound anon spam so a visitor can't burn its gas or flood the chain.
    if (!rateLimit(`launch:${callerIp(req)}`, 8)) {
      return NextResponse.json({ error: "Too many launches - slow down." }, { status: 429 });
    }
    // 64KB cap: everything above is small except the optional creator logo, a
    // client-resized raster data-URI (kept well under ~36KB by the upload UI).
    const { chain, name, symbol, description, mode, sector, utilityUrl, taxBps, lpMode, launchTaxBps, launchTaxDurationSec, quote, socials, lockDays, holdersBps, marketingBps, marketing, pitch, logo } = await readJsonCapped(req, 65536);
    if (!name || !symbol) return NextResponse.json({ error: "name and symbol required" }, { status: 400 });
    if (mode !== "V3LP" && mode !== "CURVE") return NextResponse.json({ error: "invalid mode" }, { status: 400 });
    const cc = requireChain(chain); // hard 400 on a mistyped chain
    // The create page already hides this path off a local node, but the browser is not the
    // boundary: a direct POST would deploy from the SHARED dev key, making the PLATFORM the
    // creator - the caller could never own the token, its fee stream or its locked LP, and
    // there is no way to reassign any of that after the fact. Refuse instead.
    if (requiresConnectedWallet(cc)) {
      return NextResponse.json({ error: `Connect a wallet to launch on ${cc.label}.` }, { status: 403 });
    }
    // Resolve the LP pairing (quote) asset against the chain's allowlist.
    const quotes = quotesFor(cc);
    const baseAddr = cc.contracts.weth.toLowerCase();
    let quoteAddr = "";
    if (quote != null && quote !== "") {
      const match = quotes.find((q) => q.address.toLowerCase() === String(quote).toLowerCase());
      if (!match) return NextResponse.json({ error: "invalid quote asset" }, { status: 400 });
      quoteAddr = match.address;
    }
    if (mode === "CURVE" && quoteAddr && quoteAddr.toLowerCase() !== baseAddr) {
      return NextResponse.json({ error: "Bonding-curve tokens must pair in the base asset." }, { status: 400 });
    }
    const cleanedSocials = cleanSocials(socials);
    // Reject a misspelled/stale sector rather than silently coercing it to "meme"
    // (which would dodge the utility-link gate and use the lower tax cap).
    if (sector != null && sector !== "" && !SECTORS.some((sx) => sx.id === sector)) {
      return NextResponse.json({ error: "invalid sector" }, { status: 400 });
    }
    const sec = getSector(sector).id; // empty/undefined still defaults to meme
    const cat = sectorCategory(sec); // meme sector -> meme tier, else utility tier
    const cap = cat === "utility" ? 600 : 200;
    const tax = Math.max(0, Math.min(cap, Math.round(Number(taxBps) || 0)));
    const lp = lpMode === "burn" ? "burn" : "lock";
    // Launch tax must be STRICTLY greater than base (else the contract's
    // `(launchTaxBps > taxBps) == (launchTaxDuration > 0)` invariant reverts with "lt/dur").
    // A value in (0, base] means "off" - zero it AND its duration together.
    const rawLaunch = Math.round(Number(launchTaxBps) || 0);
    const launchTax = rawLaunch > tax ? Math.min(3000, rawLaunch) : 0; // MAX_LAUNCH_TAX = 3000 (30%)
    const launchDur = launchTax > 0 ? Math.max(0, Math.min(604800, Math.round(Number(launchTaxDurationSec) || 0))) : 0;
    const url = typeof utilityUrl === "string" ? utilityUrl.trim().slice(0, 200) : "";
    const desc = typeof description === "string" ? description.trim().slice(0, 500) : "";
    // LP lock: creator picks days; contract floors to 3 months (LOCK mode only). Cap 4y.
    const lockSec = lpMode === "burn" ? 0 : Math.min(1461, Math.max(0, Math.round(Number(lockDays) || 0))) * 86400;
    // Fee split (bps of the creator tax): holders + marketing, remainder → creator.
    const hBps = Math.max(0, Math.min(10000, Math.round(Number(holdersBps) || 0)));
    const mBps = Math.max(0, Math.min(10000, Math.round(Number(marketingBps) || 0)));
    if (hBps + mBps > 10000) return NextResponse.json({ error: "holders + marketing split can't exceed 100%" }, { status: 400 });
    const mkt = typeof marketing === "string" && /^0x[0-9a-fA-F]{40}$/.test(marketing.trim()) ? marketing.trim() : "";

    // Utility tokens must ship a working product: require a reachable link.
    if (cat === "utility") {
      if (!/^https?:\/\/.+/i.test(url)) {
        return NextResponse.json({ error: "Utility tokens need a project link (https://…)." }, { status: 400 });
      }
      if (!(await probeUtility(url))) {
        return NextResponse.json({ error: "That utility link isn't reachable - it must be live to launch." }, { status: 400 });
      }
    }
    const res = await launch(
      cc.key,
      String(name),
      String(symbol),
      desc,
      mode,
      cat,
      tax,
      lp,
      launchDur > 0 ? launchTax : 0,
      launchTax > 0 ? launchDur : 0,
      sec,
      cat === "utility" ? url : "",
      quoteAddr,
      cleanedSocials,
      lockSec,
      hBps,
      mBps,
      mkt,
      typeof pitch === "string" ? pitch.trim().slice(0, 1500) : "",
      sanitizeLogo(logo),
    );
    return NextResponse.json(res);
  } catch (e: any) {
    return apiFail("launch", e);
  }
}
