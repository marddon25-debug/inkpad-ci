// A BUILT PAGE THAT IS LINKED FROM NOWHERE IS A PAGE NOBODY HAS.
//
// Five pages shipped that way: /board, /chains, /leaderboard, /lock and /terminal all
// returned 200 in production while appearing in no menu. Two of them are named in the public
// feature blurb, so the site was advertising destinations a reader could not navigate to.
//
// This fails if a page under app/ is neither in the nav nor in UNLISTED below. Adding a page
// therefore forces a decision about whether people can find it, instead of leaving it to be
// noticed months later.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const web = path.join(repo, "web");

/** Deliberately not in the nav, each with the reason it stays out. */
const UNLISTED = {
  "/rh": "Robinhood Chain pairing page, linked from /stocks (the nav's Stocks entry)",
  "/lock": "owner 2026-10-17: no LP lock mentions in the nav",
  "/arc": "the old pre-release workbench: redirects to the live Arc chain page",
  "/v4": "v4 is audit-frozen and deliberately not offered on the create page; linking it would advertise a venue we refuse to ship",
  "/terms": "linked from the footer, not the nav",
  "/mirror": "forwards to STARKPad's Mirror tab (Mirror my holdings lives on each destination's own site, owner 2026-11-03)",
  "/products": "plain product index for search and AI engines (sitemap, llms.txt); the footer links it, the nav keeps the app pages",
  "/token": "dynamic route reached from a card, never a menu",
  "/u": "dynamic profile route reached from a card",
  "/chain": "dynamic per-chain route reached from /chains",
  "/zk": "ZKPad, STARKPad's ZKsync Era launchpad (owner 2026-12-08: its own name and domain): its own site with its own header and footer (app/(zkpad)), reached on its own domain, never from this site's menu",
  "/ink": "INK Launcher, the Ink launchpad (owner 2026-12-17: its own brand): its own site with its own header and footer (app/(inkpad)), reached on its own domain, never from this site's menu",
  "/unipad": "UniPad's hub: unipad.family's home, served at / on that host by a next.config.js rewrite",
  "/terminal": "2026-10-22 cutover: the nav 'Token terminal' link now points to the real UniPad Terminal (terminal.unipad.club); next.config.js redirects /terminal (+ Arc/Solana/Starknet/Base/Ethereum token pages) there on the UniPad/Pad brands. This launchpad explorer stays reachable at /terminal for the chains the real terminal doesn't serve (TON, Tron, …).",
};

function navHrefs() {
  const src = readFileSync(path.join(web, "components/Nav.tsx"), "utf8");
  return new Set([...src.matchAll(/href:\s*"(\/[a-z0-9-]*)"/g)].map((m) => m[1]));
}

// Route groups ("(site)") don't appear in URLs: their pages count as top-level pages.
function pageDirs(base = path.join(web, "app")) {
  const out = [];
  for (const d of readdirSync(base, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name === "api" || d.name.startsWith("_") || d.name.startsWith("[")) continue;
    if (d.name.startsWith("(") && d.name.endsWith(")")) out.push(...pageDirs(path.join(base, d.name)));
    else if (existsSync(path.join(base, d.name, "page.tsx"))) out.push(d.name);
  }
  return out;
}

test("every built page is either in the nav or explicitly unlisted with a reason", () => {
  const nav = navHrefs();
  const orphans = [];
  for (const dir of pageDirs()) {
    const href = `/${dir}`;
    if (nav.has(href) || href in UNLISTED) continue;
    orphans.push(href);
  }
  assert.deepEqual(orphans, [], `built but unreachable: ${orphans.join(", ")}`);
});

test("everything the public feature blurb promises is reachable from the nav", () => {
  // The blurb is what gets pasted into Telegram and X. A URL in it that the site does not
  // link is a promise the product does not keep.
  const blurb = readFileSync(path.join(repo, "PAD_FEATURES.md"), "utf8");
  const promised = new Set(
    [...blurb.matchAll(/0xvault\.dev\/launchpad(\/[a-z0-9-]+)/g)].map((m) => m[1]),
  );
  assert.ok(promised.size >= 5, `parsed only ${promised.size} promised links`);
  const nav = navHrefs();
  const missing = [...promised].filter((h) => !nav.has(h));
  assert.deepEqual(missing, [], `promised publicly but not in the nav: ${missing.join(", ")}`);
});

test("the unlisted set does not name pages that no longer exist", () => {
  // Otherwise the exemption list becomes a place stale entries hide and the first test
  // quietly stops covering anything.
  const dirs = new Set(pageDirs().map((d) => `/${d}`));
  const dynamic = new Set(["/token", "/u", "/chain"]);
  for (const href of Object.keys(UNLISTED)) {
    if (dynamic.has(href)) continue;
    assert.ok(dirs.has(href), `${href} is exempted from the nav but has no page`);
  }
});


// withBase() IS FOR fetch() AND RAW <a>, NEVER FOR A <Link> href.
//
// Next's basePath already prefixes <Link>, the router and static assets - lib/basePath.ts
// says so in its own comment. Wrapping a Link href in it produced
// href="/launchpad/launchpad/create" on the live site: a dead link on the page's primary call
// to action, which tsc and every route smoke test passed over, because the string is valid
// and the route exists.
//
// SCOPED TO <Link> ON PURPOSE. A plain <a href={withBase("/api/...")}> is CORRECT and there
// are four of them - basePath does not touch raw anchors. The first version of this test
// matched any element and flagged all four, which would have "fixed" working code into
// 404s. Match the component, not the helper.
test("no <Link> href is wrapped in withBase()", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules") walk(f); continue; }
      if (!/\.tsx?$/.test(e.name)) continue;
      const src = readFileSync(f, "utf8");
      // <Link ... href={withBase(  - allowing attributes and newlines between the two.
      if (/<Link[^>]*?href=\{withBase\(/s.test(src)) offenders.push(path.relative(web, f));
    }
  };
  walk(path.join(web, "app"));
  walk(path.join(web, "components"));
  assert.deepEqual(offenders, [], `withBase() in a Link href double-prefixes the basePath: ${offenders.join(", ")}`);
});

// DISCOVER + PORTFOLIO, AND FOUR SHORT GROUPS (owner 2026-11-01: "pages and sections ... separated and less bulky").
//
// The header is Discover, Launch, DeFi, Tools, Community, Portfolio. Each group is its own menu and the tab row above
// every page of the group (SectionTabs), so no single sheet lists thirty pages. Swap and Bridge lead DeFi.
test("the header is Discover + Portfolio and four groups led by their main page", () => {
  const src = readFileSync(path.join(web, "components/Nav.tsx"), "utf8");
  const primary = src.match(/const PRIMARY: NavLink\[\] = \[([\s\S]*?)\n\];/);
  assert.ok(primary, "PRIMARY is gone from Nav.tsx");
  assert.deepEqual([...primary[1].matchAll(/href: "([^"]+)"/g)].map((m) => m[1]), ["/", "/portfolio"]);
  const more = src.match(/const MORE: NavSection\[\] = \[([\s\S]*?)\n\];/);
  assert.ok(more, "the grouped sections are gone");
  const titles = [...more[1].matchAll(/title: "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(titles, ["Launch", "DeFi", "Tools", "Community", "Owner"]);
  const first = (t) => more[1].split(`title: "${t}"`)[1].match(/href: "([^"]+)"/)[1];
  assert.equal(first("Launch"), "/create");
  assert.equal(first("DeFi"), "/swap");
  assert.match(more[1].split('title: "DeFi"')[1].split("title:")[0], /href: "\/bridge"/, "Bridge must stay in DeFi");
  assert.match(more[1], /href: "\/stocks", label: "Stocks"/, "Stocks must stay one click away");
  for (const h of ["/", "/portfolio"]) assert.doesNotMatch(more[1], new RegExp(`href: "${h.replace(/\//g, "\\/")}"`), `${h} is listed twice`);
  assert.match(src, /export function SectionTabs\(/, "the per-section tab row is gone");
  assert.match(readFileSync(path.join(web, "app/(site)/layout.tsx"), "utf8"), /<SectionTabs \/>/, "the layout no longer renders the section tabs");
  // STARKPad: its own five, its tools behind its own More.
  const stark = src.match(/const STARKPAD_LINKS: NavLink\[\] = \[([\s\S]*?)\n\];/);
  assert.ok(stark, "STARKPAD_LINKS is gone");
  assert.equal([...stark[1].matchAll(/href:/g)].length, 5, "STARKPad's header should hold five entries");
  assert.match(src, /const STARKPAD_MORE: NavSection\[\]/);
});

test("owner and admin links are only shown to the owner wallet", () => {
  const src = readFileSync(path.join(web, "components/Nav.tsx"), "utf8");
  assert.match(src, /href: "\/owner", label: "Owner", owner: true/);
  assert.match(src, /href: "\/admin", label: "Admin", owner: true/);
  assert.match(src, /!l\.owner \|\| owner/, "owner links are no longer filtered by the viewer role");
  const api = readFileSync(path.join(web, "app/api/viewer-role/route.ts"), "utf8");
  assert.match(api, /PLATFORM_OWNER/);
});


// THE CHAIN SWITCHER IS OPTIONAL, NOT GONE.
//
// It was once disabled behind NEXT_PUBLIC_SHOW_CHAIN_SWITCHER=1 (unset in production), which left
// no way at all to change chain. Now the main flow needs no chain chosen first: Discover lists
// every network, a token page opens on its own network, Launch starts with "Pick a network",
// Swap picks one in the page, the bridge picks per transfer, the portfolio shows them all. So the
// header switcher is suppressed on those routes and stays on the chain-scoped tools behind More.
test("the chain switcher is off on the main flow and on for the chain-scoped tools", () => {
  const src = readFileSync(path.join(web, "components/Nav.tsx"), "utf8");
  assert.doesNotMatch(src, /NEXT_PUBLIC_SHOW_CHAIN_SWITCHER/, "the switcher is behind an env flag again");
  const set = src.match(/NO_CHAIN_SWITCHER_ON = new Set\(\[([^\]]*)\]\)/);
  assert.ok(set, "NO_CHAIN_SWITCHER_ON is gone");
  const routes = [...set[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  for (const r of ["/", "/create", "/swap", "/bridge", "/portfolio", "/token"]) assert.ok(routes.includes(r), `${r} should not need the global switcher`);
  for (const r of ["/leaderboard", "/lock", "/dao", "/owner", "/scan"]) assert.ok(!routes.includes(r), `${r} reads one chain and must keep the switcher`);
  assert.match(src, /<ChainSwitcher \/>/, "the switcher no longer renders anywhere");
  // It must stay reachable by keyboard and screen reader, and show the chain NAME.
  assert.match(src, /aria-label=\{`Network: \$\{cfg\.label\}`\}/, "the switcher lost its accessible name");
  assert.match(src, /aria-haspopup="menu"/, "the switcher lost aria-haspopup");
  assert.match(src, /truncate md:inline">\{cfg\.label\}/, "the chain name is hidden again below lg");
});
