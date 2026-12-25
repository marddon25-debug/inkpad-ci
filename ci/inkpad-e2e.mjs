// INK Launcher browser e2e, CI only (GitHub Actions), on an anvil FORK of Ink mainnet with INK Launcher's pad deployed on it by
// the rehearsal (ci/rehearse-ink.sh) and the web build pointed at it (rewire.py + NEXT_PUBLIC_RPC_INK_MAINNET).
//
// The wallet is a MetaMask-shaped EIP-1193 provider injected into the page, announced over EIP-6963, that forwards
// every call to the fork; anvil signs for its own PUBLIC dev accounts (no key anywhere in this file). It answers
// MetaMask's way: 4902 for an unknown chain, accounts only after the site asked to connect.
//
// What it proves, in the real pages: every INK Launcher page renders with INK Launcher's name and no other site's; the launch form
// launches a token with the creator's buy and other wallets' buys in ONE transaction and shows it only after the receipt; the
// token page buys and sells in the token's own pool, on a phone, a tablet and a computer; the terminal lists and trades every
// token on Ink; the Bundler, the Multisender, the creator tax and the holders' rewards do what they say; the portfolio, the
// bridge and the docs pages read and render. Each step is checked on chain, not on what the page claims. Screenshots go to $SHOTS.
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(`${process.cwd()}/package.json`);
const { chromium } = require("playwright");
const { createPublicClient, http, parseAbi, formatEther, parseEther, keccak256, encodeAbiParameters, encodeFunctionData } = require("viem");

const RPC = process.env.INK_FORK_RPC || "http://127.0.0.1:8641";
const APP = process.env.APP_URL || "http://127.0.0.1:3112";
const BASE = `${APP}/launchpad`;
const SHOTS = process.env.SHOTS || "/tmp/shots";
fs.mkdirSync(SHOTS, { recursive: true });
const LOG = `${process.env.RUNNER_TEMP || "/tmp"}/e2e.log`;
const log = (...a) => { const l = a.join(" "); console.log(l); fs.appendFileSync(LOG, l + "\n"); };

// anvil's public dev accounts 1 and 2 (account 0 deployed the pad)
const ME = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const FRIEND = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const rpc = async (method, params = []) => {
  const r = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
};
const pub = createPublicClient({ transport: http(RPC) });
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function symbol() view returns (string)"]);
// the pad's real ABI, from the contracts the workflow just built (forge out/)
// The pad's ABI from a forge build: the rehearsal kit builds in its own copy of the contracts ($RUNNER_TEMP/padv32/
// rehearse-tree/launchpad-contracts), the checkout's own tree has one only if a step built there.
const ABI_ROOTS = [`${process.env.RUNNER_TEMP}/padv32/rehearse-tree/launchpad-contracts`, `${process.env.GITHUB_WORKSPACE}/launchpad/contracts`];
const abiFile = ABI_ROOTS.filter((r) => fs.existsSync(r))
  .flatMap((r) => fs.readdirSync(r).filter((d) => d.startsWith("out")).map((d) => `${r}/${d}/Launchpad.sol/Launchpad.json`))
  .find((f) => fs.existsSync(f));
// On the fork of the LIVE contracts nothing is built, so there is no ABI file: the one read that used it (a note on
// the launch's state) is skipped there. Every check reads balances, blocks and the pages, not this ABI.
const padAbi = abiFile ? JSON.parse(fs.readFileSync(abiFile, "utf8")).abi : null;
const manifest = Object.fromEntries(fs.readFileSync(`${process.env.RUNNER_TEMP}/ink-manifest.env`, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => l.split("=")));
const PAD = manifest.PAD_INK_MAINNET_launchpad;
const bal = (token, who) => pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [who] });
const graduated = async (token) => {
  if (!padAbi) return { note: "no pad ABI in this run (live-contracts fork)" };
  try { const v = await pub.readContract({ address: PAD, abi: padAbi, functionName: "getLaunch", args: [token] }); return { graduated: v.graduated, gradV2: v.gradV2, pool: v.pool }; } catch (e) { log(`getLaunch: ${e.message.slice(0, 200)}`); return null; }
};
// `start`: the network it stands on at first (Ink if left out); such a wallet has never heard of Ink and wants it added.
// `bare`: offered as window.ethereum only, as the browser inside a phone's wallet app does.
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="; // (a logo: one dot)
const SHIM = ({ rpc, me, start, bare }) => {
  // What the wallet holds of every token on Ink is one question about hundreds of contracts. The copy of the chain would fetch
  // them one by one and answer nobody meanwhile: a real node is asked, about this wallet as it is there.
  const net = window.fetch;
  window.fetch = async (u, o) => {
    if (!String(u?.url ?? u).startsWith(rpc) || !/"method":"eth_call","params":\[\{"data":"0x6370a0823160e01b/.test(typeof o?.body === "string" ? o.body.slice(0, 200) : "")) return net.call(window, u, o); // (its program's first bytes, lib/inkpad/held.ts: any other question is for the copy of the chain)
    for (const at of ["https://rpc-qnd.inkonchain.com", "https://ink.gateway.tenderly.co", "https://rpc-gel.inkonchain.com"]) {
      const r = await net.call(window, at, o).catch(() => null), said = r?.ok ? await r.clone().json().catch(() => null) : null;
      if (typeof said?.result === "string") { (window.__inkHeld = window.__inkHeld || []).push({ at, asked: (o.body.length - 420) / 40, held: (said.result.length - 2) / 128 }); return r; }
    }
    throw new TypeError("Failed to fetch");
  };
  const subs = {};
  const emit = (ev, v) => (subs[ev] || []).forEach((f) => { try { f(v); } catch {} });
  // a real wallet remembers that this site was connected; a page load must not forget it
  const KEYC = "__inkTestWalletConnected";
  let connected = false;
  try { connected = localStorage.getItem(KEYC) === "1"; } catch {}
  const remember = (v) => { connected = v; try { v ? localStorage.setItem(KEYC, "1") : localStorage.removeItem(KEYC); } catch {} };
  const KEYN = "__inkTestWalletNetwork";
  let network = start || "0xdef1", knows = !start;
  try { const n = localStorage.getItem(KEYN); if (n) { network = n; knows = true; } } catch {}
  const moveTo = (id) => { if (network === id) return; network = id; try { localStorage.setItem(KEYN, id); } catch {} emit("chainChanged", id); };
  const fwd = async (method, params) => {
    const r = await (await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params: params ?? [] }) })).json();
    if (r.error) { const e = new Error(r.error.message); e.code = r.error.code ?? -32603; e.data = r.error.data; throw e; }
    return r.result;
  };
  const provider = {
    isMetaMask: true, _metamask: { isUnlocked: async () => true },
    on: (ev, f) => { (subs[ev] = subs[ev] || []).push(f); return provider; },
    removeListener: (ev, f) => { subs[ev] = (subs[ev] || []).filter((x) => x !== f); return provider; },
    request: async ({ method, params }) => {
      switch (method) {
        case "eth_accounts": return connected ? [me] : [];
        case "eth_requestAccounts": remember(true); setTimeout(() => emit("accountsChanged", [me]), 0); return [me];
        case "wallet_requestPermissions": remember(true); return [{ parentCapability: "eth_accounts" }];
        case "wallet_getPermissions": return connected ? [{ parentCapability: "eth_accounts" }] : [];
        case "wallet_revokePermissions": remember(false); return null;
        case "eth_chainId": return network;
        case "net_version": return String(parseInt(network, 16));
        case "wallet_switchEthereumChain": {
          const to = String(params?.[0]?.chainId).toLowerCase();
          if (to === network) return null;
          if (to === "0xdef1" && knows) { await new Promise((r) => setTimeout(r, window.__inkSlow || 0)); moveTo(to); return null; }
          const e = new Error("Unrecognized chain ID"); e.code = 4902; throw e;
        }
        case "wallet_addEthereumChain": {
          (window.__inkAdded = window.__inkAdded || []).push(params?.[0]);
          await new Promise((r) => setTimeout(r, window.__inkSlow || 0)); // (a person reads it first)
          if (String(params?.[0]?.chainId).toLowerCase() === "0xdef1") { knows = true; moveTo("0xdef1"); }
          return null;
        }
        case "wallet_watchAsset": return true;
        case "eth_sendTransaction": {
          if (network !== "0xdef1") { const e = new Error(`a transaction for Ink was sent while the wallet stood on ${network}`); e.code = -32000; throw e; }
          // the test can make the wallet refuse a chosen prompt, as a person pressing Reject does:
          // window.__inkRejectAt = [2] refuses the second transaction asked for since __inkTxN was reset
          window.__inkTxN = (window.__inkTxN || 0) + 1;
          if (Array.isArray(window.__inkRejectAt) && window.__inkRejectAt.includes(window.__inkTxN)) { const e = new Error("User rejected the request."); e.code = 4001; throw e; }
          // window.__inkRejectTokenApprove = true refuses, once, the next approval of a token other than wrapped ETH
          // (the hand-over's approval after a launch, however many confirmations the launch itself took)
          if (window.__inkRejectTokenApprove && String(params?.[0]?.data || "").startsWith("0x095ea7b3") && String(params?.[0]?.to || "").toLowerCase() !== "0x4200000000000000000000000000000000000006") {
            window.__inkRejectTokenApprove = false; window.__inkTxAtReject = window.__inkTxN;
            const e = new Error("User rejected the request."); e.code = 4001; throw e;
          }
          const tx = { ...params[0], from: me };
          const sent = await fwd("eth_sendTransaction", [tx]);
          // window.__inkLose = "answer": the transaction goes out and the wallet's answer is lost on its way back, as when a
          // phone closes the line to the wallet's app; "line": and the page reaches no node for nine seconds from then on
          const lose = window.__inkLose; window.__inkLose = null;
          if (!lose) return sent;
          if (lose === "line") {
            const real = window.fetch, until = Date.now() + 9_000;
            window.fetch = (...a) => (Date.now() < until && String(a[0]?.url ?? a[0]).startsWith(rpc) ? Promise.reject(new TypeError("Failed to fetch")) : real.apply(window, a));
          }
          const e = new Error("Request timed out"); e.code = -32603; throw e;
        }
        // (what the wallet was asked to sign on this page, for the test to read)
        case "personal_sign": (window.__inkAsked = window.__inkAsked || []).push(String(params?.[0] ?? "")); return fwd(method, params);
        default: return fwd(method, params);
      }
    },
  };
  window.__inkTestWallet = provider;
  if (bare) { window.ethereum = provider; return; }
  const info = { uuid: "inkpad-e2e-wallet", name: "MetaMask", rdns: "io.metamask", icon: "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#f6851b"/></svg>') };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
};

// (the last name is spelled in pieces: it must not be written out anywhere, this file included)
const OTHER_NAMES = new RegExp("\\b(UniPad|STARKPad|ZKPad|ElysPad|" + "ARC" + "Pad)\\b");
let failures = 0;
const check = (ok, what) => { log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) failures++; };
/** For the log of a round of the Bundler that did not go through whole: how long it took and what the wallets were told, each reason once. */
const whyNot = async (page, since) => {
  const said = await page.locator('[data-desk-results] [data-leg="failed"] [title]').evaluateAll((els) => els.map((e) => e.getAttribute("title") || e.textContent || "?")).catch(() => []);
  const times = new Map(); for (const x of said) times.set(x, (times.get(x) ?? 0) + 1);
  log(`     after ${Math.round((Date.now() - since) / 1000)} s; ${times.size ? [...times].map(([x, n]) => `${n} x "${x}"`).join(", ") : "no wallet says that it failed"}`);
};

// ── a wallet's key never leaves the page (owner 2026-12-23: "so safe and cannot be leaked") ──
/** Pieces of a secret, as it is written, packed as base64 and as a number: whatever carries 24 signs of it in a row has one of them. */
const piecesOf = (secret) => {
  const h = String(secret).replace(/^0x/i, "").toLowerCase(), at = [0, 1, 2], pack = (b) => at.map((n) => Buffer.concat([Buffer.alloc(n), b]).toString("base64").slice(4, 28));
  return { hex: [...Array(Math.floor((h.length - 8) / 8)).keys()].map((i) => h.slice(i * 8, i * 8 + 16)), as: [...pack(Buffer.from(h, "hex")), ...pack(Buffer.from(h)), BigInt(`0x${h}`).toString().slice(0, 24)] };
};
/** How many of these secrets (their pieces) stand in this text, whole or in part. */
const secretsIn = (text, pieces) => { const low = text.toLowerCase(), plain = text.replace(/-/g, "+").replace(/_/g, "/"); return pieces.filter((p) => p.hex.some((x) => low.includes(x)) || p.as.some((x) => plain.includes(x))).length; };
/** Everything this browser sends from now on: the address, what is in it, what stands above it. */
const earOn = (c, pg) => {
  const ear = { n: 0, said: new Map(), hosts: () => [...new Set(ear.said.values())].filter(Boolean).sort(), with: (pieces) => [...ear.said].filter(([all]) => secretsIn(all, pieces) > 0).map(([, host]) => host) };
  const add = (u, all) => { let to = u; try { to = decodeURIComponent(u); } catch { /* as it is */ } ear.n++; ear.said.set(`${u}\n${to}\n${all}`, /^(https?|wss?):/.test(u) ? new URL(u).host : ""); };
  const on = (r) => add(r.url(), `${r.postDataBuffer()?.toString("latin1") ?? ""}\n${JSON.stringify(r.headers())}`), line = (w) => { add(w.url(), ""); w.on("framesent", (f) => add(w.url(), String(f.payload))); };
  c.on("request", on); pg.on("websocket", line);
  ear.stop = () => { c.off("request", on); pg.off("websocket", line); ear.said.clear(); };
  return ear;
};
/** All that a browser keeps of a page, and all that stands in it: its stores, cookies, databases, address, text and fields. */
const keptBy = (pg) => pg.evaluate(async () => {
  const out = [JSON.stringify([{ ...localStorage }, { ...sessionStorage }]), document.cookie, window.name, JSON.stringify(history.state ?? null), location.href, document.documentElement.outerHTML, ...[...document.querySelectorAll("input,textarea")].map((e) => e.value)];
  const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join(""), plain = (v) => JSON.stringify(v, (_, x) => (x instanceof ArrayBuffer ? hex(new Uint8Array(x)) : ArrayBuffer.isView(x) ? hex(new Uint8Array(x.buffer, x.byteOffset, x.byteLength)) : x instanceof Map || x instanceof Set ? [...x] : typeof x === "bigint" ? String(x) : x));
  for (const d of (await indexedDB.databases?.()) ?? []) {
    const db = await new Promise((r) => { const q = indexedDB.open(d.name); q.onsuccess = () => r(q.result); q.onerror = q.onblocked = () => r(null); });
    for (const s of db?.objectStoreNames ?? []) out.push(plain(await new Promise((r) => { const q = db.transaction(s).objectStore(s).getAll(); q.onsuccess = () => r(q.result); q.onerror = () => r([]); })) ?? "");
    db?.close();
  }
  for (const n of "caches" in window ? await caches.keys() : []) for (const q of await (await caches.open(n)).keys()) out.push(q.url);
  return out.join("\n");
});
/** The real clipboard, and the keys a person presses. */
const pasteInto = async (pg, field, words) => { await pg.evaluate((w) => navigator.clipboard.writeText(w), words); await field.focus(); await pg.keyboard.press("ControlOrMeta+V"); };

async function brandCheck(page, name) {
  // visible text only: comments, script bodies and hidden metadata are not what a visitor reads
  const text = await page.evaluate(() => document.body.innerText);
  const m = text.match(OTHER_NAMES);
  check(!m, `${name}: no other site's name on the page${m ? ` (found "${m[0]}")` : ""}`);
  check(/INK\s*Launcher/.test(text), `${name}: INK Launcher's name is on the page`);
  // owner 2026-12-18: no page mentions a liquidity lock or what happens to the liquidity after it
  const lk = text.match(/platform can withdraw|locked for \d+ days|locked until|liquidity lock|liquidity is locked/i);
  check(!lk, `${name}: no liquidity-lock wording on the page${lk ? ` (found "${lk[0]}")` : ""}`);
  const title = await page.title();
  check(!OTHER_NAMES.test(title), `${name}: tab title "${title}"`);
  // what a visitor does not read on the page but still meets: share cards, search results, screen readers, tooltips
  const hidden = await page.evaluate(() => [
    ...[...document.querySelectorAll("meta[content]")].map((e) => e.getAttribute("content")),
    ...[...document.querySelectorAll("[aria-label],[title],[alt],[placeholder]")].flatMap((e) => ["aria-label", "title", "alt", "placeholder"].map((k) => e.getAttribute(k))),
    ...[...document.querySelectorAll("svg title, svg desc")].map((e) => e.textContent),
  ].filter(Boolean).join("\n"));
  const hm = hidden.match(OTHER_NAMES);
  check(!hm, `${name}: no other site's name in the page's metadata, labels or tooltips${hm ? ` (found "${hm[0]}")` : ""}`);
}
// Type an opening market cap of about 5 ETH: in dollars when the form asks for dollars, else 5 of the pair coin.
// The cap sits behind the form's Advanced button, which is opened first.
// "Pair with" is the site's own list: its coins by the names people read there, and ETH picked
async function pairWithEth(pg) {
  await pg.locator("[data-ink-pair-open]").click();
  const names = (await pg.locator("[data-ink-pair-is]").allInnerTexts()).map((x) => x.trim()), at = names.indexOf("ETH");
  await pg.locator("[data-ink-pair-is]").nth(Math.max(0, at)).click();
  return names;
}
async function openAdvanced(page) {
  const adv = page.locator("[data-ink-adv-toggle]");
  if ((await adv.getAttribute("aria-expanded")) !== "true") await adv.click();
}
async function fillCap(page) {
  await openAdvanced(page);
  const cap = page.locator("[data-ink-cap]");
  // the field turns to dollars once the price read lands; give it a moment, then use whichever it is
  await waitFor(async () => (await cap.getAttribute("data-ink-cap-unit")) === "usd", 8_000, "dollar cap field").catch(() => {});
  const unit = (await cap.getAttribute("data-ink-cap-unit")) || "coin";
  await cap.fill(unit === "usd" ? "7500" : "5");
  return unit;
}

// What sticks out of the screen sideways. The INK shell clips its overflow, so the page's own width says nothing: every
// element is measured, and only one inside a scroller or a clipped picture of its own may reach past the edge.
const sticksOut = () => {
  const W = document.documentElement.clientWidth, out = [];
  const shell = (q) => !q || q === document.body || q === document.documentElement || q.id === "main-content" || q.classList.contains("lq");
  for (const el of document.querySelectorAll("header *, main *, footer *")) {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0 && (r.right > W + 1 || r.left < -1)) || getComputedStyle(el).pointerEvents === "none") continue;
    let held = false;
    for (let q = el.parentElement; !shell(q) && !held; q = q.parentElement) held = /hidden|clip|auto|scroll/.test(getComputedStyle(q).overflowX);
    // (a link, a button or a field past the edge is a fault even where its section clips it: only a scroller, the tape and the row of cards that floats by may hold one there)
    if (held && el.matches("a[href], button, input") && !el.closest("[data-ink-ticker], [data-ink-trend-row], [aria-hidden=true]")) { held = false; for (let q = el.parentElement; !shell(q) && !held; q = q.parentElement) held = /auto|scroll/.test(getComputedStyle(q).overflowX); }
    if (!held) { out.push(`${el.tagName.toLowerCase()}.${String(el.className?.baseVal ?? el.className).slice(0, 40)} ${Math.round(r.left)}..${Math.round(r.right)}`); if (out.length >= 3) break; }
  }
  return out;
};

// A word that is cut in two, or stands one letter under the other: its place was left no room. (Addresses may break.)
const piled = () => {
  const out = [], r = document.createRange(), w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  // (what is there for a screen reader only stands in a box of one pixel)
  const unseen = (e) => { for (let q = e; q && q !== document.body; q = q.parentElement) { const b = q.getBoundingClientRect(); if (getComputedStyle(q).display !== "contents" && getComputedStyle(q).position === "absolute" && b.width <= 2 && b.height <= 2) return true; } return false; };
  for (let n = w.nextNode(); n && out.length < 4; n = w.nextNode()) {
    const e = n.parentElement;
    if (!e || !e.getClientRects().length || getComputedStyle(e).visibility === "hidden" || e.closest("[aria-hidden=true], script, style, noscript, textarea") || unseen(e)) continue;
    for (const m of n.data.matchAll(/\S+/g)) {
      if (!/^[A-Za-z]{4,16}[.,:;!?]?$/.test(m[0])) continue;
      r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
      const lines = new Set([...r.getClientRects()].filter((b) => b.width > 0.5).map((b) => Math.round(b.top))).size;
      if (lines > 1) { out.push(`"${m[0]}" on ${lines} lines`); break; }
    }
  }
  return out;
};

// One screen of a page as a visitor sees it with that part in front of them, on a phone and on a computer.
async function view(page, name, sel, up = 100) {
  for (const [label, vp] of [["mobile", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
    await page.setViewportSize(vp);
    await page.evaluate(([q, u]) => { const e = q ? document.querySelector(q) : null; window.scrollTo({ top: e ? e.getBoundingClientRect().top + window.scrollY - u : 0, behavior: "instant" }); }, [sel, up]);
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${SHOTS}/${name}-${label}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

/** ETH is called ETH wherever it stands. Every page that gets its picture taken here is read for the other name as well
 *  (scripts/inkpad-eth-words.test.mjs reads the code for it). Other coins may be called "wrapped": they are. */
const LOOKS = { n: 0, wrong: [] };
async function ethWords(page, name) {
  const found = await page.evaluate(() => {
    const words = [document.body.innerText, document.title, ...[...document.querySelectorAll("[title],[aria-label],[placeholder],[alt]")].flatMap((e) => ["title", "aria-label", "placeholder", "alt"].map((a) => e.getAttribute(a) ?? ""))];
    return words.flatMap((t) => t.match(/[^\n]{0,40}(?:\bWETH\b|\bwrapped\s+eth|\bunwrap)[^\n]{0,40}/gi) ?? []).slice(0, 3);
  }).catch(() => null);
  if (!found) return;
  LOOKS.n++;
  for (const f of found) LOOKS.wrong.push(`${name}: "${f.trim()}"`);
}

async function shot(page, name) {
  for (const [label, vp] of [["mobile", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(300);
    if (label === "mobile") {
      // polish checks on the phone layout: nothing wider than the screen, no emoji, no tab for a switched-off feature
      const wide = await page.evaluate(sticksOut);
      const m = await page.evaluate(() => {
        const w = window.innerWidth;
        const text = document.body.innerText;
        const emoji = (text.match(/\p{Extended_Pictographic}/gu) || []).filter((c) => !/[\u2190-\u21ff\u2122\u00a9\u00ae]/.test(c)).slice(0, 5);
        return { page: document.documentElement.scrollWidth - w, emoji, airdrop: /\bAirdrop\b/.test(text) };
      });
      check(m.page <= 1 && wide.length === 0, `Polish ${name}: nothing overflows a 390 px phone screen${m.page > 1 || wide.length ? ` (page +${m.page}px; ${wide.join(" | ")})` : ""}`);
      check(m.emoji.length === 0, `Polish ${name}: no emoji${m.emoji.length ? ` (${m.emoji.join(" ")})` : ""}`);
      if (!process.env.NEXT_PUBLIC_INK_AIRDROP) check(!m.airdrop, `Polish ${name}: no Airdrop tab or text while the airdrop is switched off`);
    }
    await page.screenshot({ path: `${SHOTS}/${name}-${label}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}
const waitFor = async (fn, ms, what) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await new Promise((r) => setTimeout(r, 1000)); }
  throw new Error(`timed out: ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
};

async function main() {
  log(`pad ${PAD} on ${RPC}`);
  for (const a of [ME, FRIEND]) {
    await rpc("anvil_setBalance", [a, "0x56BC75E2D63100000"]); // 100 ETH
    await rpc("anvil_setCode", [a, "0x"]); // dev accounts carry EIP-7702 delegations on real chains; the fork clears them
  }
  const browser = await chromium.launch();
  const opened = browser.newContext.bind(browser);
  browser.newContext = async (how) => {
    const c = await opened(how);
    c.on("page", (pg) => { const real = pg.screenshot.bind(pg); pg.screenshot = async (o) => { await ethWords(pg, String(o?.path ?? "a picture").split("/").at(-1)); return real(o); }; });
    return c;
  };
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(SHIM, { rpc: RPC, me: ME });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text().slice(0, 300)}`); });

  // Every address of this site's own server that a page asked for and did not get: a build that serves INK alone answers
  // only the ones INK's pages use (next.config.js), so one of these is a feature that was cut off by mistake.
  const missed = new Set(), noPicture = new Set(), said = [];
  // (what nothing serves answers {"error":"not found"} here, word for word, or a web page. Other words are a route's own answer: no token at this address, no such picture)
  const watchApi = (c) => c.on("response", (r) => {
    const u = new URL(r.url()), kind = r.headers()["content-type"] || "text/html";
    if (!/\/api\//.test(u.pathname) || u.host !== new URL(BASE).host || r.status() !== 404 || /\/api\/token\/0x[0-9a-f]{40}$/i.test(u.pathname)) return;
    if (/html/.test(kind)) missed.add(u.pathname);
    else if (/json/.test(kind)) said.push(r.text().then((x) => { if (/^\s*\{\s*"error":\s*"not found"\s*\}\s*$/.test(x)) missed.add(u.pathname); }, () => {}));
    else if (u.pathname.endsWith("/api/logo")) noPicture.add(u.searchParams.get("u") ?? "-");
  });
  watchApi(ctx);

  // Each section records its own failure and the run goes on, so one run lists every failing check.
  // (INK_ONLY: a side run's rehearsal of some of them. The whole test never sets it.)
  const ONLY = process.env.INK_ONLY ? new RegExp(process.env.INK_ONLY) : null;
  const section = async (name, fn) => {
    if (ONLY && !ONLY.test(name)) return null;
    try { return await fn(); } catch (e) {
      check(false, `${name}: ${String(e?.message ?? e).split("\n")[0].slice(0, 300)}`);
      // what the page showed when the step gave up
      try {
        const said = await page.evaluate(() => [...document.querySelectorAll('[role="alert"], [role="status"], [data-ink-problem], [data-ink-send-problem], .text-down, button:disabled')].map((n) => (n.textContent || "").trim()).filter(Boolean).slice(0, 12).join(" | "));
        log(`NOTE ${name} gave up at ${page.url()}; the page said: ${said.slice(0, 900)}; wallet calls ${await page.evaluate(() => `${window.__inkTxN ?? "-"} asked, reject-approve ${window.__inkRejectTokenApprove}`)}`);
        await page.screenshot({ path: `${SHOTS}/fail-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`, fullPage: true });
      } catch { /* the page is gone */ }
      return null;
    }
  };
  const amount = () => page.locator('input[aria-label^="Amount of"]').first();
  // Measured, never claimed: SPEED lines are wall time in this CI runner against a local fork node (a real wallet
  // adds the user's own signing time; a real chain adds its block time). GAS lines are the receipt's gasUsed.
  const speed = (what, ms) => log(`SPEED ${what}: ${Math.round(ms)} ms`);
  const gasOfLast = async (what) => {
    try {
      const n = BigInt(await rpc("eth_blockNumber"));
      for (let b = n; b > n - 4n && b >= 0n; b--) {
        const blk = await rpc("eth_getBlockByNumber", ["0x" + b.toString(16), true]);
        const x = [...blk.transactions].reverse().find((t) => t.from.toLowerCase() === ME.toLowerCase());
        if (x) { const r = await rpc("eth_getTransactionReceipt", [x.hash]); log(`GAS ${what}: ${BigInt(r.gasUsed)} gas`); return; }
      }
      log(`GAS ${what}: -`);
    } catch { log(`GAS ${what}: -`); }
  };
  /** What the network took from this wallet since a block. The fork charges some eighty times what Ink does (its node asks for
   *  1 gwei on top), and a small sale by a costly way can bring less than that. */
  const tollSince = async (from) => {
    let sum = 0n;
    for (let b = from + 1n, n = BigInt(await rpc("eth_blockNumber")); b <= n; b++) {
      for (const x of (await rpc("eth_getBlockByNumber", ["0x" + b.toString(16), true])).transactions) {
        if (x.from.toLowerCase() !== ME.toLowerCase()) continue;
        const r = await rpc("eth_getTransactionReceipt", [x.hash]);
        sum += BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice) + BigInt(r.l1Fee ?? 0) + BigInt(r.operatorFee ?? 0);
      }
    }
    return sum;
  };
  let clickedAt = 0;
  const trade = async (side, value, what = side) => {
    await page.getByRole("group", { name: "Trade side" }).getByRole("button", { name: side }).click();
    const t0 = Date.now();
    await amount().fill(value);
    const submit = page.locator(side === "buy" ? "button.btn-lg.btn-primary" : "button.btn-lg.btn-danger").last();
    await waitFor(async () => submit.isEnabled(), 30_000, `${side} button enabled`);
    speed(`quote for a ${what} (amount typed to button ready)`, Date.now() - t0);
    const n0 = await asksOf(page);
    await submit.click();
    clickedAt = Date.now();
    // (a trade that loses a lot is asked about first: the button says what it loses, nothing is sent, and a second press, which is no
    // double tap, sends it)
    for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      if ((await asksOf(page)) > n0) return;
      if (/^(?:Buy|Sell) anyway/.test((await submit.innerText({ timeout: 1_000 }).catch(() => "")).trim())) {
        check((await asksOf(page)) === n0, `${what}: a trade that loses a lot is asked about before anything is sent ("${(await submit.innerText()).trim()}")`);
        await page.waitForTimeout(900);
        await submit.click();
        clickedAt = Date.now();
        return;
      }
      if (Date.now() - clickedAt > 500 && (await page.locator("[data-ink-told]").count())) return; // (what became of it is the caller's)
    }
  };
  const landed = async (what) => { speed(`${what} (click to landed on chain)`, Date.now() - clickedAt); await gasOfLast(what); };

  // A pool token paired with ETH is traded through Uniswap's own router (lib/inkpad/oneStep.ts): how often the wallet was
  // asked, and that the site's fee went to the wallet its fee router names on chain, to the last unit.
  const WETH = "0x4200000000000000000000000000000000000006", UNI = "0x112908dac86e20e7241b0927479ea3bf935d1fa0", PROXY = "0x0000000085e102724e78ecd2f45dc9ca239affad"; // (PROXY: Uniswap's own way in for a sale with one approval)
  const topic = (sig) => keccak256(new TextEncoder().encode(sig));
  const asksOf = (pg) => pg.evaluate(() => window.__inkTxN || 0), zeroAsks = (pg) => pg.evaluate(() => { window.__inkTxN = 0; });
  // What the pressed button is told while something is on its way (lib/inkpad/tradeStep.ts) and what it then says. `right`:
  // it counted every question the wallet was asked, "1 of 3" to "3 of 3", and no other.
  const listen = async (pg, label) => {
    await zeroAsks(pg);
    await pg.evaluate((t) => {
      window.__steps = []; window.__said = [];
      if (!window.__hears) { window.__hears = true; window.addEventListener("ink:trade-step", (e) => window.__steps.push(`${e.detail.stage} ${e.detail.at}/${e.detail.plan.length}`)); }
      const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim().startsWith(t));
      if (b) new MutationObserver(() => window.__said.push(b.textContent.trim())).observe(b, { childList: true, characterData: true, subtree: true });
    }, label);
  };
  const heard = async (pg) => {
    const r = await pg.evaluate(() => ({ steps: window.__steps, said: [...new Set(window.__said)] })), n = await asksOf(pg), asks = r.steps.filter((x) => x.startsWith("ask"));
    return { n, said: r.said, asks, right: n > 0 && asks.join() === Array.from({ length: n }, (_, i) => `ask ${i + 1}/${n}`).join() };
  };
  const siteFee = await (async () => {
    const at = { address: manifest.PAD_INK_MAINNET_padFeeRouter, abi: parseAbi(["function appFeeBps() view returns (uint16)", "function feeRecipient() view returns (address)"]) };
    return { bps: BigInt(await pub.readContract({ ...at, functionName: "appFeeBps" })), to: (await pub.readContract({ ...at, functionName: "feeRecipient" })).toLowerCase() };
  })().catch((e) => { log(`NOTE the site fee did not read: ${String(e.message).slice(0, 160)}`); return null; });
  /** The newest transaction this wallet sent: to whom, what the site's fee wallet got with it (ETH, which leaves no record of its own:
   *  what the wallet holds after that block less what it held before), and what a sale brought besides. `token`: ETH's token form for the fee wallet. */
  const lastOwn = async () => {
    const n = BigInt(await rpc("eth_blockNumber"));
    for (let b = n; b > n - 8n && b >= 0n; b--) {
      const blk = await rpc("eth_getBlockByNumber", ["0x" + b.toString(16), true]);
      const x = [...blk.transactions].reverse().find((t) => t.from.toLowerCase() === ME.toLowerCase());
      if (!x) continue;
      const r = await rpc("eth_getTransactionReceipt", [x.hash]), who = (t) => "0x" + t.slice(26).toLowerCase(), weth = r.logs.filter((l) => l.address.toLowerCase() === WETH);
      const sum = (l) => l.reduce((s, e) => s + BigInt(e.data), 0n), purse = async (at) => BigInt(await rpc("eth_getBalance", [siteFee.to, "0x" + at.toString(16)]));
      const all = sum(weth.filter((l) => l.topics[0] === topic("Withdrawal(address,uint256)") && who(l.topics[1]) === UNI)), fee = siteFee ? (await purse(b)) - (await purse(b - 1n)) : null;
      return {
        to: String(x.to).toLowerCase(), ok: r.status === "0x1",
        fee, out: all > 0n ? all - (fee ?? 0n) : 0n,
        token: siteFee ? sum(weth.filter((l) => l.topics[0] === topic("Transfer(address,address,uint256)") && who(l.topics[1]) === UNI && who(l.topics[2]) === siteFee.to)) : 0n,
      };
    }
    return null;
  };

  // The fork starts with nothing read, so the first list of tokens is asked for until it answers: the pages below are then
  // met as on a running site, and a list that never answers fails here by its own name.
  await section("First list", async () => {
    for (const [what, path] of [["list of tokens", "/api/tokens?chain=ink-mainnet&listed=1"], ["board's figures", "/api/ink-board"]]) {
      const t0 = Date.now();
      let last = "no answer";
      const ok = await waitFor(async () => { const r = await page.request.get(`${BASE}${path}`, { timeout: 60_000 }).catch(() => null); last = r ? `status ${r.status()}` : "no answer"; return r && r.ok(); }, 120_000, what).catch(() => false);
      speed(`first ${what} on a cold chain`, Date.now() - t0);
      check(!!ok, `First list: the ${what} answers within 120 s on a cold chain (${last})`);
    }
  });

  await section("Discover", async () => {
    await page.goto(`${BASE}/ink`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-ink-discover]").waitFor({ timeout: 60_000 });
    await page.locator("[data-ink-row], [data-ink-card], [data-ink-empty]").first().waitFor({ timeout: 60_000 });
    check(!(await page.locator("[data-ink-off]").count()), "Discover: INK Launcher is switched on in this build");
    await brandCheck(page, "Discover");
    const terms = await waitFor(async () => { const t = await page.locator("[data-ink-terms]").innerText(); return /\d+(\.\d+)?%/.test(t) ? t : null; }, 60_000, "pad terms read from chain");
    check(true, `Discover: pad terms read from the fork (${terms.replace(/\s+/g, " ").slice(0, 120)})`);
    // the site must be wired to the pad's own zero-fee pool venue (rewire writes it as the chain's router)
    // no explaining sentences on the board: the venue is a fact row beside the fees
    const hero = await waitFor(async () => { const t = (await page.locator("[data-ink-discover]").innerText()).replace(/\s+/g, " "); return /Trades on\s*\S/i.test(t) ? t : null; }, 30_000, "venue named on the board").catch(() => "");
    check(/Trades on\s*Uniswap v4/i.test(hero), `Discover: the board names where a launch trades (${(/Trades on\s*([^.]{0,20})/i.exec(hero) || [])[1] ?? "not named"})`);
    check(!/One transaction creates/.test(hero), "Discover: no description sentence under the headline");
    // (the page's own wording, without the token cards: on the fork of the live chain the board carries the two real
    // tokens launched on the curve before launches became pool only, and their cards say so truthfully)
    const own = await page.locator("[data-ink-discover]").evaluate((el) => { const c = el.cloneNode(true); c.querySelectorAll("[data-ink-row], [data-ink-card], [data-ink-trend-row]").forEach((x) => x.remove()); return c.textContent || ""; });
    check(!/bonding curve|graduat/i.test(own), "Discover: no curve or graduation wording in the page's own text (launches are pool only)");
    await shot(page, "discover");
  });

  // The header shows one Connect button (before hydration a hidden placeholder shares its label, so only a visible one is
  // clicked). The window connects by itself when exactly one wallet fits; otherwise it lists them.
  const isOn = async () => !(await page.locator('button[aria-label="Connect wallet"]:visible').count());
  const connectNow = async () => {
    const connectBtn = page.locator('button[aria-label="Connect wallet"]:visible').first();
    await connectBtn.waitFor({ state: "visible", timeout: 60_000 }).catch(() => { throw new Error("no visible Connect button in the header"); });
    const t0 = Date.now();
    await connectBtn.click();
    const pickWallet = page.getByRole("button", { name: /MetaMask/ }).first();
    await waitFor(async () => {
      if (await isOn()) return true;
      if (await pickWallet.isVisible().catch(() => false)) await pickWallet.click({ timeout: 5_000 }).catch(() => {});
      return false;
    }, 60_000, "wallet connected (header still shows Connect)");
    return Date.now() - t0;
  };
  const connected = await section("Connect", async () => {
    log(`SPEED connect (click to connected): ${await connectNow()} ms`);
    await shot(page, "connected");
    check(true, "Connect: wallet connected through the page's own connect flow");
    return true;
  });

  // INK Launcher's own wallet window on a connected wallet: what it holds, the pages it leads to, the list, the way out
  if (connected) await section("Wallet window", async () => {
    await waitFor(async () => !(await page.locator("[data-ink-wallet-sheet]").count()), 20_000, "the window closed after connecting");
    await page.locator("[data-ink-wallet] button:visible").first().click();
    const win = page.locator('[data-ink-wallet-sheet="account"]');
    await win.locator('[role="dialog"]').waitFor({ state: "visible", timeout: 30_000 });
    const said = await waitFor(async () => { const t = (await win.innerText()).replace(/\s+/g, " "); return /[0-9] ETH on Ink/.test(t) ? t : null; }, 60_000, "the balance in the window").catch(() => "");
    check(/[0-9] ETH on Ink/.test(said) && ["Portfolio", "Bridge", "Switch wallet", "Disconnect"].every((x) => said.includes(x)), `Wallet window: the ETH held on Ink, Portfolio, Bridge, Switch wallet and Disconnect are there (${said.slice(0, 160) || "balance not read"})`);
    const to = await win.locator("a[href]").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
    check(to.some((h) => /\/launchpad\/ink\/portfolio$/.test(h)) && to.some((h) => /\/launchpad\/ink\/bridge$/.test(h)) && to.every((h) => /^https:|\/launchpad\/ink(\/|$)/.test(h)), `Wallet window: its links stay on INK Launcher (${to.join(" ")})`);
    await brandCheck(page, "Wallet window");
    const inside = (loc) => loc.locator('[role="dialog"]').evaluate((e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1; });
    const small = (loc) => loc.locator('[role="dialog"]').evaluate((e) => [...e.querySelectorAll("ul a, ul button, .btn-ghost, summary")].filter((x) => { const r = x.getBoundingClientRect(); return r.height > 0 && r.height < 44; }).length);
    const bad = [];
    for (const [w, h, name] of [[1280, 900, "desktop"], [390, 844, "mobile"], [360, 640, "small"]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(700);
      if (!(await inside(win))) bad.push(`${w}x${h} leaves the screen`);
      if (await small(win)) bad.push(`${w}x${h} has ${await small(win)} small rows`);
      if (name !== "small") await page.screenshot({ path: `${SHOTS}/wallet-account-${name}.png` });
    }
    check(bad.length === 0, `Wallet window: inside the screen with full-size rows at 1280, 390 and 360 px (${bad.join("; ") || "all three"})`);
    await page.setViewportSize({ width: 390, height: 844 });
    await win.getByRole("button", { name: /Switch wallet/ }).click();
    const list = page.locator('[data-ink-wallet-sheet="connect"]');
    await list.locator('[data-wallet="metamask"]').waitFor({ state: "visible", timeout: 20_000 });
    const rows = (await list.innerText()).replace(/\s+/g, " ");
    check(/MetaMask Connected/.test(rows) && /Back to 0x/.test(rows), `Wallet window: Switch wallet lists the wallets with the connected one marked (${rows.slice(0, 160)})`);
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SHOTS}/wallet-list-mobile.png` });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SHOTS}/wallet-list-desktop.png` });
    await page.keyboard.press("Escape");
    await waitFor(async () => !(await page.locator("[data-ink-wallet-sheet]").count()), 10_000, "Escape closes the window");
    check(true, "Wallet window: Escape closes it");
    // out and back in: after Disconnect the wallets are offered again (the tick of the first connect used to stand there,
    // with nothing to press), and one tap connects
    await page.locator("[data-ink-wallet] button:visible").first().click();
    await win.getByRole("button", { name: /^Disconnect$/ }).click();
    const again = page.locator('[data-ink-wallet-sheet="connect"]').getByRole("button", { name: "Connect MetaMask" });
    const offered = await again.waitFor({ state: "visible", timeout: 15_000 }).then(() => true, () => false);
    check(offered && !(await isOn()), "Wallet window: after Disconnect the wallets are offered again");
    if (offered) await again.click();
    check(await waitFor(async () => (await isOn()) && !(await page.locator("[data-ink-wallet-sheet]").count()), 30_000, "connected again").then(() => true, () => false), "Wallet window: one tap connects the same wallet again and the window closes");
  });
  // (whatever happened to the window, the sections after it need the wallet)
  if (connected && !(await isOn())) { await page.goto(`${BASE}/ink`, { waitUntil: "networkidle" }); if (!(await isOn())) await connectNow().catch((e) => check(false, `Connect again: ${String(e?.message ?? e).split("\n")[0]}`)); }

  // Launch: straight into the token's own pool (ETH pair), the creator's buy covering one other wallet, then the hand-over
  let bornBlock = 0n; // the block of the launch, once it lands
  const token = connected ? await section("Launch", async () => {
    await page.goto(`${BASE}/ink/launch`, { waitUntil: "networkidle" });
    await brandCheck(page, "Launch");
    // an empty form asks for its first field by name, and takes you to it; it cannot be launched yet
    {
      const step = page.locator("[data-ink-next]");
      const says = await step.innerText().catch(() => "nothing");
      await step.click();
      const at = await waitFor(async () => (await page.evaluate(() => document.activeElement?.getAttribute("data-ink-f"))) || null, 5_000, "the field is reached").catch(() => null);
      check(says === "Name your token" && at === "name" && (await page.getByRole("button", { name: /^Launch on Ink$/ }).count()) === 0, `Launch: an empty form asks for the name and goes to that field (button "${says}", field "${at}")`);
    }
    await page.getByPlaceholder("Token name").fill("Ink Test Drop");
    await page.getByPlaceholder("TICKER").fill("DROP");
    // every launch carries a logo and a link: without them the form names what is missing and does not launch
    check(/add a logo/i.test(await page.locator("main").innerText()), "Launch: a token with no logo is refused, with the reason shown");
    await page.locator('input[type="file"]').first().setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: Buffer.from(PIXEL, "base64") });
    await waitFor(async () => (await page.getByRole("button", { name: "Change the logo" }).count()) > 0, 15_000, "the logo is taken");
    await page.locator("label", { hasText: /^X$/ }).locator("input").fill("@inktestdrop");
    // pool only: no way to pick a bonding curve, and no curve wording on the form
    check((await page.locator("[data-ink-market]").count()) === 0 && !/bonding curve|graduat/i.test(await page.locator("main").innerText()), "Launch: pool is the only mode, with no curve wording");
    // the simple form: token details and a first buy only; the airdrop is folded, and the pair, the cap and taxes are not there
    check((await page.locator("[data-ink-pool-buy]").count()) === 1 && (await page.locator("[data-ink-pair], [data-ink-cap], [data-ink-advanced]").count()) === 0 && (await page.locator("[data-ink-bundle] summary").count()) === 1 && !(await page.locator("[data-ink-drop-list]").isVisible()), "Launch: the form opens simple (token and first buy), the airdrop folded, the rest behind Advanced");
    check((await page.locator("[data-ink-drop-make]").count()) === 0, "Launch: a visitor's wallet is not offered to have new wallets made");
    // one tap fills in the first buy for a share of the supply, and one tap empties it
    {
      const pick = (t) => page.getByRole("button", { name: `Share of the supply: ${t}`, exact: true });
      await pick("1%").click();
      const est = await waitFor(async () => { const m = /about ([\d.]+)%/i.exec((await page.locator("[data-ink-share]").innerText()).replace(/\s+/g, " ")); return m ? Number(m[1]) : null; }, 15_000, "share picked").catch(() => null);
      const buy = await page.locator("[data-ink-pool-buy]").inputValue(), lit = await pick("1%").getAttribute("aria-pressed");
      check(est !== null && Math.abs(est - 1) < 0.02 && Number(buy) > 0 && lit === "true", `Launch: one tap on 1% fills in the first buy (${buy} ETH, about ${est}%)`);
      await pick("None").click();
      check((await page.locator("[data-ink-pool-buy]").inputValue()) === "", "Launch: one tap on None empties the first buy");
      check((await page.locator("[data-ink-todo] [data-done]").count()) === 4 && (await page.locator("[data-ink-next]").count()) === 0 && (await page.getByRole("button", { name: /^Launch on Ink$/ }).count()) === 1, "Launch: with all four things given the button launches");
    }
    await openAdvanced(page);
    const coins = await pairWithEth(page), pairedWith = await page.locator("[data-ink-pair]").getAttribute("data-ink-pair");
    check(coins.includes("ETH") && !coins.includes("WETH") && pairedWith === "ETH" && (await page.locator("[data-ink-launch-page] select").count()) === 0, `Launch: the pairing coins stand in the site's own list, ETH among them and picked (${coins.join(", ")})`);
    // the opening market cap is typed in dollars when the ETH price was read, else in the pair coin
    const capUnit = await fillCap(page);
    if (capUnit === "usd") {
      await page.getByRole("button", { name: "Opening market cap: $10K", exact: true }).click();
      const cap = await page.locator("[data-ink-cap]").inputValue();
      check(Number(cap) === 10_000, `Launch: one tap sets the opening market cap ($${cap})`);
      await fillCap(page);
    }
    check(true, `Launch: the opening market cap is typed in ${capUnit === "usd" ? "dollars" : "the pair coin (no dollar price was read in this run)"}`);
    // the share-of-supply helper: asking for 2% fills in a buy, and the form's own estimate reads back about 2%
    if (await page.locator("[data-ink-share-pct]").count()) {
      await page.locator("[data-ink-share-pct]").fill("2");
      const est = await waitFor(async () => { const t = (await page.locator("[data-ink-share]").innerText()).replace(/\s+/g, " "); const m = /about ([\d.]+)%/i.exec(t); return m ? Number(m[1]) : null; }, 15_000, "share estimate").catch(() => null);
      check(est !== null && Math.abs(est - 2) < 0.05 && Number(await page.locator("[data-ink-pool-buy]").inputValue()) > 0, `Launch: asking for 2% of the supply fills in the buy (${await page.locator("[data-ink-pool-buy]").inputValue()}), estimate ${est}%`);
    } else check(false, "Launch: the share-of-supply helper is not shown");
    await page.locator("[data-ink-pool-buy]").fill("0.05");
    if (await page.locator("[data-ink-share-pct]").count()) check((await page.locator("[data-ink-share-pct]").inputValue()) === "", "Launch: changing the buy by hand empties the share field, so it never contradicts the estimate");
    const btn = page.getByRole("button", { name: /^Launch on Ink$/ });
    if (capUnit === "usd") {
      // a market cap at which the opening buy gets next to nothing: the first press says so, and nothing is asked of the wallet. (The form
      // takes up to 5,000 ETH. And nothing here may keep the launch below from happening: everything after it needs the token)
      const cap = page.locator("[data-ink-cap]"), was = await cap.inputValue(), note = page.locator("[data-ink-opening]"), anyway = page.getByRole("button", { name: /^Launch it anyway$/ });
      await zeroAsks(page);
      await cap.fill("3000000");
      const open = await waitFor(async () => (await btn.count()) === 1 && btn.isEnabled(), 30_000, "the launch at another cap").then(() => btn.click()).then(() => true, () => false);
      const said = !open ? "the button stayed off" : await note.waitFor({ timeout: 15_000 }).then(async () => (await note.innerText()).replace(/\s+/g, " ").trim(), () => "nothing"), second = await anyway.count();
      await page.waitForTimeout(1_000);
      check(/^The opening buy of 0\.05 ETH gets about 0\.\d+% of the supply: the market cap is far too high for it\.$/.test(said) && second === 1 && (await asksOf(page)) === 0, `Launch: opening at $3,000,000 with a buy of 0.05 ETH is asked about before the wallet is ("${said}")`);
      await view(page, "launch-opening", "[data-ink-opening]", 420);
      await cap.fill(was);
      check(await waitFor(async () => (await note.count()) === 0 && (await btn.count()) === 1 && btn.isEnabled(), 30_000, "the note is gone").then(() => true, () => false), "Launch: and with the cap from before, the button launches again");
    }
    // the airdrop: a piece of a spreadsheet is pasted and a file comes to it. Its wallets are to get exactly these tokens
    const GUEST = "0x00000000000000000000000000000000000a1d01", SECOND = "0x00000000000000000000000000000000000a1d02", GIVEN = [[GUEST, 10_000_000n * 10n ** 18n], [SECOND, 25_000_005n * 10n ** 17n]];
    {
      const list = page.locator("[data-ink-drop-list]");
      await page.locator("[data-ink-bundle] summary").click();
      await list.fill(`Wallet\tAmount\n${GUEST}\t10,000,000\n`);
      const pasted = (await list.inputValue()).trim(), left = (await page.locator("[data-ink-list-said]").innerText().catch(() => "")).trim();
      await page.locator("[data-ink-bundle] [data-ink-list-file]").setInputFiles({ name: "wallets.csv", mimeType: "text/csv", buffer: Buffer.from(`address,amount\n${SECOND},2500000.5\n`) });
      const both = await waitFor(async () => { const t = (await list.inputValue()).trim(); return t.includes(SECOND) ? t : null; }, 10_000, "the file is on the list").catch(() => "nothing");
      check(pasted === `${GUEST} 10000000` && /^Left out: 1 line without a wallet\.$/.test(left) && both === `${GUEST} 10000000\n${SECOND} 2500000.5`, `Launch: the airdrop takes a pasted spreadsheet and a file ("${both.replace(/\n/g, " / ")}"; "${left}")`);
      const says = await waitFor(async () => { const t = (await page.locator("[data-ink-drop-says]").innerText()).replace(/\s+/g, " ").trim(); return / for /.test(t) ? t : null; }, 20_000, "what the airdrop costs").catch(() => "nothing");
      check(/^2 wallets get 12,500,000\.5, 1\.25% of the supply, for 0\.\d+ ETH( \(about \$[\d.,]+\))?\.$/.test(says), `Launch: the airdrop says what it gives and what that costs ("${says}")`);
      check(/checkers such as Codex can flag the token/.test(await page.locator("[data-ink-group]").innerText().catch(() => "")), "Launch: and what follows if these wallets are one's own");
      await view(page, "launch-airdrop", "[data-ink-bundle]", 120);
    }
    // a sheet whose thousands are written with a point: which number is meant is asked, and one press answers for the whole list. Then a burn
    // address: the first press names it before anything is bought for it, and one tap leaves it out. (Nothing here may keep the launch
    // below from happening)
    {
      const list = page.locator("[data-ink-drop-list]"), was = (await list.inputValue()).trim(), note = page.locator("[data-ink-drop-doubt]"), problem = page.locator("[data-ink-bundle] [data-ink-airdrop-problem]");
      const value = async () => (await list.inputValue()).trim(), words = async (l) => (await l.first().innerText({ timeout: 10_000 }).catch(() => "nothing")).replace(/\s+/g, " ").trim();
      try {
        await page.locator("[data-ink-bundle] [data-ink-list-clear]").click({ timeout: 10_000 });
        await page.locator("[data-ink-bundle] [data-ink-list-file]").setInputFiles({ name: "liste.csv", mimeType: "text/csv", buffer: Buffer.from(`Wallet;Menge\n${GUEST};500\n${SECOND};1.000\n`) });
        const asks = await words(problem);
        await page.getByRole("button", { name: "Read 1.000 as 1000", exact: true }).click({ timeout: 10_000 });
        check(asks === "Line 2: 1.000 can mean 1000 or 1. Pick one." && (await value()) === `${GUEST} 500\n${SECOND} 1000` && (await problem.count()) === 0, `Launch: thousands with a point are asked about, and one press answers ("${asks}"; the list then: "${(await value()).replace(/\n/g, " / ")}")`);
        await list.fill(`${was}\n0x000000000000000000000000000000000000dEaD 30000000`);
        await zeroAsks(page);
        const open = await waitFor(async () => (await btn.count()) === 1 && btn.isEnabled(), 30_000, "the launch with a burn address").then(() => btn.click()).then(() => true, () => false);
        const said = !open ? "the button stayed off" : await note.waitFor({ timeout: 30_000 }).then(() => words(note), () => "nothing"), second = await page.getByRole("button", { name: /^Launch it anyway$/ }).count();
        await page.waitForTimeout(1_000);
        check(/^One airdrop receiver is no wallet: ?Line 3: that is a zero \/ burn address: anything sent there is gone for good\. ?Leave it out$/.test(said) && second === 1 && (await asksOf(page)) === 0, `Launch: a burn address on the airdrop's list is named before anything is bought for it ("${said}")`);
        await view(page, "launch-burn", "[data-ink-drop-doubt]", 420);
        await page.locator("[data-ink-drop-without]").click({ timeout: 10_000 });
        check((await value()) === was && (await waitFor(async () => (await note.count()) === 0 && (await btn.count()) === 1 && btn.isEnabled(), 30_000, "the word about it is gone").then(() => true, () => false)), `Launch: and one tap leaves it out (the list then: "${(await value()).replace(/\n/g, " / ")}")`);
      } catch (e) { check(false, `Launch: the look at such lists ran to the end (${String(e?.message ?? e).split("\n")[0].slice(0, 260)})`); }
      finally { if ((await value().catch(() => "")) !== was) await list.fill(was); }
    }
    // a share of the supply that is picked is one's own, beside the airdrop
    if (await page.locator("[data-ink-share-pct]").count()) {
      await page.locator("[data-ink-share-pct]").fill("2");
      await page.waitForTimeout(400);
      const est = Number((/about ([\d.]+)%/i.exec((await page.locator("[data-ink-share]").innerText()).replace(/\s+/g, " ")) || [])[1]);
      check(Math.abs(est - 2) < 0.05, `Launch: 2% beside an airdrop is 2% for oneself (estimate ${est}%, own buy ${await page.locator("[data-ink-pool-buy]").inputValue()})`);
      await page.locator("[data-ink-pool-buy]").fill("0.05");
    }
    {
      const m = await page.locator(".lq-mint .lq-h3").evaluate((e) => ({ text: (e.textContent || "").trim(), wide: e.scrollWidth - e.clientWidth, tall: e.scrollHeight - e.clientHeight })).catch(() => null);
      check(m && m.text.length > 3 && m.wide <= 1 && m.tall <= 3, `Launch: the summary shows the whole name (${JSON.stringify(m)})`);
      const cut = await page.evaluate(() => { const l = [...document.querySelectorAll("dd")].filter((e) => e.offsetWidth); return { n: l.length, short: l.filter((e) => e.scrollWidth - e.clientWidth > 1 || getComputedStyle(e).textOverflow === "ellipsis").map((e) => e.textContent.trim().slice(0, 60)) }; });
      check(cut.n >= 8 && !cut.short.length, `Launch: and every figure whole (${cut.n} rows; ${cut.short.join(" | ") || "none cut off"})`);
    }
    check(!/Kept in your wallet/.test(await page.locator("main").innerText()), "Launch: no kept share is offered to a wallet that is not the dev's");
    await shot(page, "launch-filled");
    // the form's estimate of the supply that the first buy of 0.05 ETH gets, to compare with what lands
    const estPct = await waitFor(async () => { const m = /about ([\d.]+)%/i.exec((await page.locator("[data-ink-share]").innerText().catch(() => "")).replace(/\s+/g, " ")); return m ? Number(m[1]) : null; }, 10_000, "estimate before launch").catch(() => null);
    await waitFor(async () => btn.isEnabled(), 30_000, "launch button enabled");
    {
      const had = await rpc("eth_getBalance", [ME, "latest"]), look = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await zeroAsks(page);
      await rpc("anvil_setBalance", [ME, `0x${(3n * 10n ** 16n).toString(16)}`]);
      const poor = page.getByRole("button", { name: /^Not enough ETH$/ });
      const said = await waitFor(async () => { await look(); return (await poor.count()) === 1; }, 30_000, "too little ETH is told").then(() => true, () => false);
      check(said && !(await poor.isEnabled()) && (await asksOf(page)) === 0, `Launch: a first buy of 0.05 ETH and an airdrop in a wallet with 0.03 ETH: the button says "Not enough ETH" and nothing is asked (it shows ${(await page.locator("[data-ink-has]").first().innerText().catch(() => "nothing")).trim()})`);
      await rpc("anvil_setBalance", [ME, had]);
      check(await waitFor(async () => { await look(); return (await btn.count()) === 1 && btn.isEnabled(); }, 30_000, "the launch is offered again").then(() => true, () => false), "Launch: and it is offered again once the wallet holds enough");
      check(/cannot be changed after the launch/.test(await page.locator("[data-ink-lp-line]").innerText()), "Launch: the form says before the launch what cannot be changed after it");
    }
    const blockBefore = BigInt(await rpc("eth_blockNumber"));
    // somebody else has the home page open meanwhile: the launch has to turn up there by itself
    const other = await browser.newContext({ viewport: { width: 1280, height: 900 } }), theirs = await other.newPage();
    watchApi(other);
    await theirs.goto(`${BASE}/ink`, { waitUntil: "networkidle" }).catch(() => {});
    const board = async () => theirs.locator("[data-ink-board]").innerText().catch(() => ""), early = /DROP/.test(await board());
    let turnedUp = 0;
    const turning = waitFor(async () => (/DROP/.test(await board()) ? (turnedUp = Date.now()) : null), 120_000, "the launch on somebody else's page").catch(() => 0);
    await listen(page, "Launch on Ink");
    const tLaunch = Date.now();
    await btn.click();
    await page.locator("[data-ink-launched]").waitFor({ timeout: 240_000 });
    speed("pool launch with an opening buy for two wallets, then the hand-over (click to all landed)", Date.now() - tLaunch);
    {
      const done = Date.now();
      await turning;
      check(!early && turnedUp > 0 && turnedUp - done <= 12_000, `Launch: it stands on somebody else's open home page by itself, without a reload (${turnedUp ? `${((turnedUp - tLaunch) / 1000).toFixed(1)} s after the press` : early ? "it was there before" : "never within two minutes"})`);
      await other.close();
    }
    {
      await page.waitForTimeout(800);
      const v = await page.evaluate(() => { const r = document.querySelector("[data-ink-launched]").getBoundingClientRect(); const h = document.querySelector("[data-ink-nav] header").getBoundingClientRect(); return { top: Math.round(r.top), head: Math.round(h.bottom), bottom: Math.round(r.bottom), vh: innerHeight }; });
      check(v.top >= v.head && v.bottom <= v.vh, `Launch: the result is fully on screen once the launch lands (card ${v.top} to ${v.bottom}, header ends at ${v.head}, screen ${v.vh})`);
    }
    {
      const h = await heard(page);
      check(h.right, `Launch: the button counts the wallet's questions as they come (${h.asks.join(", ")}; the wallet was asked ${h.n} times)`);
      check(h.said.some((t) => /Landing on Ink…$/.test(t)) && !h.said.some((t) => /Getting the price/.test(t)), `Launch: the button says what it waits for (${h.said.join(" | ")})`);
    }
    const sent = (await page.locator("[data-ink-sent]").count()) > 0;
    const sendProblem = (await page.locator("[data-ink-send-problem]").count()) > 0 ? await page.locator("[data-ink-send-problem]").innerText() : "";
    check(sent && !sendProblem, `Launch: the airdrop was sent after the launch landed${sendProblem ? ` (${sendProblem.slice(0, 160)})` : ""}`);
    const t = (await page.locator("[data-ink-launched] p.num").first().innerText()).trim();
    check(/^0x[0-9a-fA-F]{40}$/.test(t), `Launch: success shown with the token address ${t}`);
    await shot(page, "launched");
    {
      // an iPhone's screen with Safari's bars: the new token and the way on to its page, without a scroll
      await page.setViewportSize({ width: 390, height: 664 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(400);
      const v = await page.evaluate(() => { const at = (q) => { const r = document.querySelector(q)?.getBoundingClientRect(); return r ? [Math.round(r.top), Math.round(r.bottom)] : null; }; return { go: at("[data-ink-launched] a.btn-primary"), bar: at("[data-ink-tabbar]"), name: at("[data-ink-launched] h2") }; });
      check(!!v.go && !!v.bar && !!v.name && v.name[0] > 60 && v.go[1] <= v.bar[0], `Launch on a phone: the token's name and "Open its page" are in view above the tab bar (name from ${v.name?.[0]}, button ${v.go?.join(" to ")}, bar from ${v.bar?.[0]})`);
      await page.screenshot({ path: `${SHOTS}/launched-iphone.png` });
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    // on chain: everybody holds tokens, and the launch with its whole opening buy landed in one transaction
    const meBal = await bal(t, ME), given = await Promise.all(GIVEN.map(([w]) => bal(t, w)));
    check(meBal > 0n, `Launch: creator holds ${formatEther(meBal)} tokens`);
    check(given.every((n, i) => n === GIVEN[i][1]), `Launch: every wallet of the airdrop holds exactly what the list says (${given.map((n) => formatEther(n)).join(", ")})`);
    const gotPct = Number((meBal * 1_000_000n) / (10n ** 27n)) / 10_000; // of the 1,000,000,000 supply
    check(estPct !== null && Math.abs(gotPct - estPct) <= Math.max(0.02, estPct * 0.03), `Launch: the form's estimate of the supply that the first buy gets matches what landed (estimated ${estPct}%, landed ${gotPct}%)`);
    const lv = await graduated(t);
    log(`NOTE launch state: ${JSON.stringify(lv, (k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    const blockAfter = BigInt(await rpc("eth_blockNumber"));
    const txs = [];
    for (let b = blockBefore + 1n; b <= blockAfter; b++) {
      const blk = await rpc("eth_getBlockByNumber", ["0x" + b.toString(16), true]);
      for (const x of blk.transactions) if (x.from.toLowerCase() === ME.toLowerCase() && x.to?.toLowerCase() === PAD.toLowerCase()) txs.push(x.hash);
    }
    check(txs.length === 1, `Launch: exactly one pad transaction from the creator, carrying the launch and the whole opening buy (${txs.length})`);
    if (txs[0]) { const r = await rpc("eth_getTransactionReceipt", [txs[0]]).catch(() => null); if (r) bornBlock = BigInt(r.blockNumber); log(`GAS pool launch with its opening buy: ${r ? BigInt(r.gasUsed) : "-"} gas`); }
    return /^0x[0-9a-fA-F]{40}$/.test(t) ? t : null;
  }) : null;
  // (the cold-server checks that follow this script load the same token)
  if (token) fs.writeFileSync(`${process.env.RUNNER_TEMP || "/tmp"}/ink-token.txt`, token);
  if (!connected) check(false, "Launch: NOT RUN (the wallet did not connect)");

  if (token) {
    await section("Token page", async () => {
      const tNav = Date.now();
      await page.goto(`${BASE}/ink/token/${token}`, { waitUntil: "commit" });
      await page.locator(`[data-ink-token="${token}"]`).waitFor({ timeout: 60_000 }).catch(() => {});
      speed("token page (navigation to the token's figures)", Date.now() - tNav);
      await page.locator(`[data-ink-token="${token}"] canvas`).first().waitFor({ timeout: 60_000 }).then(() => speed("chart (navigation to the chart drawn)", Date.now() - tNav), () => log("SPEED chart: - (no chart canvas within 60 s)"));
      await page.locator('input[aria-label^="Amount of"]').first().waitFor({ timeout: 60_000 }).then(() => speed("trade box (navigation to ready)", Date.now() - tNav), () => log("SPEED trade box: -"));
      await page.waitForLoadState("networkidle").catch(() => {});
      await brandCheck(page, "Token");
      await shot(page, "token");
      let b0 = await bal(token, ME);
      // how long a landed trade takes to show in the Trades list: from the balance change on chain (the receipt) to
      // the new row. Target 1-2 s; more than 3 s fails. Never before it landed: the count is read just before the trade.
      const rows = () => page.locator('[aria-labelledby="ink-tape"] tbody tr').count();
      const listed = async (what, before) => {
        const t0 = Date.now();
        let ok = false; // (looked at every 25 ms: with one look a second this could only ever say "0" or "1,000 ms")
        while (!(ok = (await rows()) > before) && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 25));
        const ms = Date.now() - t0;
        speed(`trades list (${what}: landed on chain to its row shown)`, ms);
        check(ok && ms <= 3_000, `Token page: the ${what} shows in the Trades list ${ok ? `${ms} ms after it landed` : "not within 30 s"} (limit 3,000 ms)`);
        if (!ok || ms > 3_000) {
          const reads = await page.evaluate(() => JSON.stringify((window.__inkTapeReads || []).slice(-24)));
          log(`NOTE slow ${what} row: the page's own reads after the trade: ${reads}`);
          const head = await pub.getBlock();
          log(`NOTE slow ${what} row: chain head ${head.number} at ${head.timestamp}, clock ${Math.floor(Date.now() / 1000)}`);
        }
        await page.evaluate(() => { window.__inkTapeReads = []; });
      };
      // (first let the list finish loading the opening buy, so a late first load is not counted as the new row)
      await waitFor(async () => (await rows()) >= 1, 60_000, "opening buy listed").catch(() => {});
      await page.waitForTimeout(2_500);
      let rowsBefore = await rows();
      await zeroAsks(page);
      await trade("buy", "0.01");
      await waitFor(async () => (await bal(token, ME)) > b0, 120_000, "pool buy landed");
      await listed("buy", rowsBefore);
      await landed("pool buy");
      check(true, "Token page: buy landed on chain (the token's own pool)");
      {
        const own = await lastOwn(), n = await asksOf(page), want = siteFee ? (parseEther("0.01") * siteFee.bps) / 10_000n : null;
        check(n === 1 && own?.ok && own.to === UNI, `One step: a buy asks the wallet once, for the trade itself (${n} asked, sent to ${own?.to ?? "-"})`);
        check(!!own && want !== null && own.fee === want, `One step: a buy pays the site's fee to its wallet, to the last unit (${own?.fee ?? "-"} wei of ${want ?? "-"}, to ${siteFee?.to ?? "-"})`);
        check(own?.token === 0n && (await bal(WETH, ME)) === 0n, "One step: a buy leaves no wrapped ETH, neither in the wallet nor with the site");
      }
      const tTape = Date.now();
      // sold twice: the first sale of a token also allows it, once and for all
      for (const [i, want] of [[1, 2], [2, 1]]) {
        b0 = await bal(token, ME);
        rowsBefore = await rows();
        await listen(page, "Sell $");
        await trade("sell", formatEther(b0 / 4n));
        await waitFor(async () => (await bal(token, ME)) < b0, 120_000, `pool sell ${i} landed`);
        await listed(i === 1 ? "sell" : "second sell", rowsBefore);
        await landed(`pool sell ${i}`);
        await page.waitForTimeout(1_500); // (long enough for a question that should not come)
        const own = await lastOwn(), h = await heard(page), n = h.n, got = own ? own.out + own.fee : 0n;
        check(h.right, `Token page: the sell button counts the wallet's questions as they come (${h.asks.join(", ")})`);
        check(n === want && own?.ok && own.to === PROXY, `One step: ${i === 1 ? "the first sale of a token asks twice (the allowance, the sale)" : "the next sale asks once"} (${n} asked, sent to ${own?.to ?? "-"})`);
        check(!!own && own.out > 0n && siteFee !== null && own.fee === (got * siteFee.bps) / 10_000n, `One step: a sale pays the site's fee to its wallet, to the last unit (${own?.fee ?? "-"} wei of ${got})`);
        check(own?.token === 0n && (await bal(WETH, ME)) === 0n, "Token page: a sell pays plain ETH, to the seller and to the site");
      }
      check(true, "Token page: sell landed on chain (the token's own pool)");
      // the launch build has orders switched off: no order tabs, no orders panel, no alert button
      if (process.env.NEXT_PUBLIC_LIVE_ORDERS !== "1") {
        const t = await page.locator("main").innerText();
        check(!/\b(Limit|TWAP|Advanced|Show my orders|browser alerts|stop-loss)\b/i.test(t) && (await page.locator("[data-ink-orders]").count()) === 0, "Token page: no order tabs or orders panel while orders are switched off");
      }
      // the landed trades show in the tape (from on-chain history, never optimistic)
      await waitFor(async () => (await page.locator('[aria-labelledby="ink-tape"] li, [aria-labelledby="ink-tape"] tr').count()) >= 2, 90_000, "tape shows landed trades");
      speed("trades list (first buy landed to both trades listed)", Date.now() - tTape);
      check(true, "Token page: landed trades in the tape");
      // every row is under the wallet that signed it, never one of the pad's own contracts (the pad records its CALLER,
      // which is the fee router for a site trade)
      const tapeText = (await page.locator('[aria-labelledby="ink-tape"]').innerText()).toLowerCase();
      const short = (x) => `${x.slice(0, 6)}…${x.slice(-4)}`.toLowerCase();
      const ours = Object.entries(manifest).filter(([k, v]) => /^PAD_INK_MAINNET_/.test(k) && /^0x[0-9a-fA-F]{40}$/.test(String(v))).map(([k, v]) => [k.replace("PAD_INK_MAINNET_", ""), String(v)]);
      const shownOurs = ours.filter(([, v]) => tapeText.includes(short(v)));
      check(shownOurs.length === 0, `Token page: no trade is listed under one of the pad's contracts (${ours.length} checked${shownOurs.length ? `; found ${shownOurs.map(([k]) => k).join(", ")}` : ""})`);
      check(tapeText.includes(short(ME)), "Token page: the trades are listed under the wallet that signed them");
    });
    // On the fork of the LIVE contracts: the owner's own launch of 18 December 2026 bought for two wallets in one
    // transaction. Each of its two buys must be listed under the wallet that received the tokens.
    if (process.env.INK_TARGET !== "fresh") await section("Bundle rows", async () => {
      const T = "0x432736fBdE322595f8CbAfa9EC4947aD96611d1B", TX = "0x4ad21531cdbb3f13a37d44c5853f75b7782489a54e471ac56903ffbe04ad00cc";
      const want = ["0xa6274c9b22c127143b201294eddc51c344444444", "0x627674e6ac2a851710500a4e9e9c499299860c8c"];
      // (the first read of a real token's history through the fork can take a while: asked again for up to two minutes)
      let lastRead = "no answer";
      const got = await waitFor(async () => {
        const res = await fetch(`${BASE}/api/token/${T}/trades?chain=ink-mainnet`);
        const j = await res.json().catch(() => ({}));
        lastRead = `status ${res.status}, ${(j.trades ?? []).length} trades${j.error ? `, error ${j.error}` : ""}${j.syncing ? ", syncing" : ""}; tx ${[...new Set((j.trades ?? []).map((t) => t.txHash.slice(0, 10)))].join(" ")}`;
        const g = (j.trades ?? []).filter((t) => t.txHash.toLowerCase() === TX && t.side === "buy").map((t) => String(t.trader).toLowerCase());
        return g.length ? g : null;
      }, 120_000, "the live launch's trades").catch(() => []);
      check(got.length === 2 && want.every((w) => got.includes(w)), `Bundle rows: the live launch's two buys are listed under the two wallets that received them (${got.join(", ") || `none read; last answer: ${lastRead}`})`);
      await page.goto(`${BASE}/ink/token/${T}`, { waitUntil: "networkidle" });
      const tape = await waitFor(async () => { const t = (await page.locator('[aria-labelledby="ink-tape"]').innerText()).toLowerCase(); return t.includes("0x6276") ? t : null; }, 60_000, "second wallet in the tape").catch(() => "");
      check(tape.includes("0x6276") && tape.includes("0xa627"), "Bundle rows: the token page lists both wallets");
      const launched = await waitFor(async () => { const t = (await page.locator("[data-ink-launched]").innerText()).trim(); return t && t !== "-" ? t : null; }, 30_000, "launch time").catch(() => "-");
      check(/2026/.test(launched), `Bundle rows: the live token shows when it launched (${launched})`);
      const live = await waitFor(async () => { const j = await (await fetch(`${BASE}/api/ink-board?_=${Date.now()}`)).json(); const x = j.stats?.[T.toLowerCase()]; return x && x.holders !== null && x.createdAt ? x : null; }, 90_000, "the live token's figures").catch(() => null);
      check(!!live && live.holders >= 1 && new Date(live.createdAt * 1000).toISOString().startsWith("2026-12-18T23:42"), `Bundle rows: the board shows the live token's holders and launch time (${live ? `${live.holders} holders, ${new Date(live.createdAt * 1000).toISOString()}` : "not read"})`);
      await shot(page, "bundle-rows-live");
    });
    await section("Larger trades", async () => {
      if (!page.url().includes(`/token/${token}`)) await page.goto(`${BASE}/ink/token/${token}`, { waitUntil: "networkidle" });
      let b0 = await bal(token, ME);
      // What a trade loses is said before anything is sent: from 10% on, or where its size alone moves the price by 3% and that costs fifty
      // dollars, it takes a second press, with the amount beside it that takes none; a buy that would lose half or more has no press at all
      {
        const go = page.locator("button[data-ink-trade-go]").last(), note = page.locator("[data-ink-loss]"), n0 = await asksOf(page);
        const says = async () => ((await note.count()) ? (await note.first().innerText()).replace(/\s+/g, " ").trim() : ""), kind = async () => ((await note.count()) ? await note.first().getAttribute("data-ink-loss") : "fine");
        await page.getByRole("group", { name: "Trade side" }).getByRole("button", { name: "buy" }).click();
        const at = async (v) => { await amount().fill(v); await page.waitForTimeout(150); await waitFor(async () => (await page.locator("#trade-panel").getAttribute("data-priced")) === "yes", 30_000, `a figure for ${v} ETH`); await page.waitForTimeout(100); return kind(); };
        let ask = "";
        for (const v of ["0.2", "0.4", "0.7", "1", "1.5", "2", "3", "5"]) if ((await at(v)) !== "fine") { ask = v; break; }
        const first = await says(), was = await kind(), label = (await go.innerText()).trim(), less = page.locator("[data-ink-less]");
        await go.dblclick(); await page.waitForTimeout(1_500);
        const button = (await go.innerText()).trim();
        check(was === "ask" && /^You pay \$[\d,.]+ and get about \$[\d,.]+ worth of \$\S+\. An amount this large moves the price against you\. Buy [\d.]+ ETH instead$/.test(first) && /^Buy anyway, lose about \d+%$/.test(button) && (await asksOf(page)) === n0, `Larger trades: a buy of ${ask || "?"} ETH that loses much for its size says so, and a double tap does not send it ("${first}", "${label}" then "${button}")`);
        await shot(page, "trade-loses");
        /** One tap takes the amount beside it: that one needs no second press. */
        const tapped = async (from) => {
          if (!(await less.count())) return check(false, `Larger trades: beside ${from} ETH stands a smaller amount`);
          await less.click(); await page.waitForTimeout(200);
          await waitFor(async () => (await page.locator("#trade-panel").getAttribute("data-priced")) === "yes", 30_000, "a figure for the smaller amount"); await page.waitForTimeout(100);
          const v = await amount().inputValue(), now = await kind(), word = (await go.innerText()).trim();
          check(Number(v) > 0 && Number(v) < Number(from) && now === "fine" && /^Buy \$/.test(word) && (await asksOf(page)) === n0, `Larger trades: one tap takes the amount beside it, and that goes out on one press (${from} ETH, then ${v} ETH: ${now}, button "${word}")`);
        };
        await tapped(ask);
        const stop = await at("12"), said = await says(), shut = (await go.innerText()).trim();
        check(stop === "stop" && /^This buy is blocked: you would pay \$[\d,.]+ and get about \$[\d,.]+ worth of \$\S+\. An amount this large moves the price against you\. Buy [\d.]+ ETH instead$/.test(said) && shut === "This buy is blocked" && !(await go.isEnabled()) && (await asksOf(page)) === n0, `Larger trades: a buy that would lose more than half is blocked ("${said}", button "${shut}")`);
        await shot(page, "trade-blocked");
        await tapped("12");
        check((await at("60")) === "stop" && !(await go.isEnabled()), "Larger trades: 60 ETH are blocked too");
        await amount().fill("");
      }
      await trade("buy", "1");
      await waitFor(async () => (await bal(token, ME)) > b0, 180_000, "larger buy landed");
      await landed("larger pool buy (1 ETH)");
      check(true, "Larger trades: a 1 ETH buy landed");
      b0 = await bal(token, ME);
      await trade("sell", formatEther(b0 / 2n));
      await waitFor(async () => (await bal(token, ME)) < b0, 180_000, "larger sell landed");
      await landed("larger pool sell (half the wallet)");
      check(true, "Larger trades: selling half the wallet landed");
      // the header follows the trade that just landed (it kept the price from before it while the chart had moved)
      const money = (t) => { const m = /\$([\d.,]+)([KMB]?)/.exec(t || ""); return m ? Number(m[1].replace(/,/g, "")) * ({ K: 1e3, M: 1e6, B: 1e9 }[m[2]] || 1) : NaN; };
      // what the landed trades say now: the market cap at the newest one's price, and the day's move between their prices
      const tape = () => page.evaluate(async ([t, bp]) => {
        const q = "chain=ink-mainnet";
        const [a, b] = await Promise.all([
          fetch(`${bp}/api/token/${t}/trades?${q}&since=${Math.floor(Date.now() / 1000) - 86_000}&fresh=1`, { cache: "no-store" }).then((r) => r.json()),
          fetch(`${bp}/api/token/${t}/market?${q}`).then((r) => r.json()),
        ]);
        const l = [...(a.trades || [])].filter((x) => x.priceBase > 0).sort((x, y) => x.time - y.time);
        const last = l[l.length - 1];
        return last && b.market ? { cap: last.priceBase * 1e9 * b.market.quoteUsd, day: (last.priceBase / l[0].priceBase - 1) * 100 } : { cap: 0, day: NaN };
      }, [token, new URL(BASE).pathname.replace(/\/$/, "")]).catch(() => ({ cap: 0, day: NaN }));
      const headerFollows = async (when) => {
        const want = await tape();
        const t0 = Date.now();
        let cap = NaN, day = NaN;
        const near = await waitFor(async () => {
          cap = money((/Market cap\s*(\$\S+)/.exec((await page.locator("[data-ink-figures]").innerText()).replace(/\s+/g, " ")) || [])[1]);
          return want.cap > 0 && Math.abs(cap / want.cap - 1) < 0.02 ? true : null;
        }, 12_000, "header follows the trade").catch(() => false);
        check(!!near, `Token page: ${when}, the header's market cap is the last trade's within seconds (header $${Math.round(cap)}, last trade $${Math.round(want.cap)}, ${Date.now() - t0} ms)`);
        const right = await waitFor(async () => {
          day = Number(((await page.locator("[data-ink-token] .lq-change").first().innerText()).match(/[-+]?[\d.,]+/) || ["NaN"])[0].replace(/,/g, ""));
          return Math.abs(day - want.day) <= Math.max(0.2, Math.abs(want.day) * 0.01) ? true : null;
        }, 12_000, "24 h change").catch(() => false);
        check(!!right, `Token page: ${when}, the 24 h change is the move between the landed trades' prices (header ${day}%, trades ${want.day.toFixed(1)}%)`);
      };
      await headerFollows("right after a trade");
      await page.reload({ waitUntil: "networkidle" });
      // (a visitor who opens the page just then got the cached price from before the trade, under a chart that had moved)
      await headerFollows("opened just after a trade");
      const tp = await page.locator("main").innerText();
      check(!/bonding curve|graduat/i.test(tp), "Token page: no curve or graduation wording on a pool token");
      // the header: the price is a real figure, the launch's logo is shown, the creator's link has its icon
      const px = await waitFor(async () => { const t = (await page.locator("[data-ink-price]").innerText()).trim(); return t && t !== "-" ? t : null; }, 30_000, "price in the header").catch(() => "");
      check(!!px, `Token page: the price is shown in the header (${px || "not shown"})`);
      check((await page.locator('header img[alt="DROP logo"]').count()) === 1, "Token page: the token's own logo is shown in the header");
      check((await page.locator('header a[aria-label="X"]').count()) === 1, "Token page: the creator's X link is shown as an icon in the header");
      // buys against sells among the landed trades (this run made 3 buys and 2 sells within the last hour)
      const win = await waitFor(async () => { const t = (await page.locator("[data-ink-windows]").innerText()).replace(/\s+/g, " "); const m = /24H\s*\S+\s*(\d+) buys\s*(\d+) sells/.exec(t); return m && Number(m[1]) >= 3 && Number(m[2]) >= 2 ? t : null; }, 30_000, "trade windows").catch(async () => (await page.locator("[data-ink-windows]").innerText().catch(() => "")).replace(/\s+/g, " "));
      const h24 = /24H\s*(\S+)\s*(\d+) buys\s*(\d+) sells/.exec(win);
      check(!!h24 && Number(h24[2]) >= 3 && Number(h24[3]) >= 2, `Token page: the 24H window counts the landed trades (${h24 ? `${h24[2]} buys, ${h24[3]} sells, ${h24[1]}` : win || "not shown"})`);
      {
        const head = (await page.locator(`[data-ink-token="${token}"]`).first().innerText()).replace(/\s+/g, " ");
        const v = (head.match(/Volume 24h (\S+)/) || [])[1] || "";
        check(/^\$[1-9]|^\$0\.[0-9]*[1-9]/.test(v), `Token page: the header's 24 h volume counts the trades just made ("${v}")`);
      }
      await shot(page, "token-after-trades");
      {
        const bl = page.locator("[data-ink-bundle-link]");
        const bh = (await bl.count()) === 1 ? await bl.getAttribute("href") : null;
        check(!!bh && bh.toLowerCase().includes(`bundle?token=${String(token).toLowerCase()}`), `Token page: a Bundle link opens the bundler on this token (${bh || "none"})`);
        const kit = await page.locator("[data-ink-maker] [data-ink-maker-tool]").evaluateAll((els) => els.map((e) => e.getAttribute("data-ink-maker-tool")));
        check(kit[0] === "Bundler" && kit.length >= 1, `Token page: the wallet that launched the token sees its deployer tools (${kit.join(", ") || "none"})`);
      }
      // The chart opens on the token's candles when its trades are hours old (live 2026-12-19: a 15m view opened on the
      // flat candles run on to now, every real candle off screen). A second page with its clock 12 h ahead, on each
      // timeframe: the view must include at least one candle that has trades.
      {
        const later = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        try {
          await later.clock.setFixedTime(new Date(Date.now() + 12 * 3600_000));
          const lp = await later.newPage();
          await lp.goto(`${BASE}/ink/token/${token}`, { waitUntil: "networkidle" });
          await lp.waitForTimeout(4000);
          const framed = () => lp.evaluate(() => {
            const h = [...document.querySelectorAll("div")].find((d) => d.__chart);
            if (!h) return { err: "no chart" };
            const fk = Object.keys(h).find((k) => k.startsWith("__reactFiber"));
            let f = h[fk], chart = null;
            for (let up = 0; f && up < 12 && !chart; up++, f = f.return) {
              let st = f.memoizedState;
              for (let i = 0; st && i < 200; i++, st = st.next) { const v = st.memoizedState; if (v && typeof v === "object" && v.current && typeof v.current.timeScale === "function") { chart = v.current; break; } }
            }
            if (!chart) return { err: "no chart instance" };
            const r = chart.timeScale().getVisibleLogicalRange();
            const bars = h.__chart.bars;
            const real = bars.map((b, i) => (b.volume > 0 ? i : -1)).filter((i) => i >= 0);
            return { tf: h.__chart.tf, n: bars.length, from: r ? r.from : null, to: r ? r.to : null, real: real.length, inView: real.filter((i) => r && i >= r.from && i <= r.to).length };
          });
          const first = await framed();
          check(!first.err && first.real > 0 && first.inView > 0, `Token page chart, trades 12 h old, first load (${first.tf || "-"}): opens with candles in view (${first.err || `${first.inView} of ${first.real} traded candles in bars ${first.from?.toFixed(1)}-${first.to?.toFixed(1)} of ${first.n}`})`);
          // (the live case was a visitor with a stored 15m pick: the same first load with that pick saved)
          {
            const pick = await later.newPage();
            await pick.addInitScript(() => { try { localStorage.setItem("chart:tf", "15m"); } catch {} });
            await pick.goto(`${BASE}/ink/token/${token}`, { waitUntil: "networkidle" });
            await pick.waitForTimeout(6000);
            const r = await pick.evaluate(() => {
              const h = [...document.querySelectorAll("div")].find((d) => d.__chart);
              if (!h) return { err: "no chart" };
              const fk = Object.keys(h).find((k) => k.startsWith("__reactFiber"));
              let f = h[fk], chart = null;
              for (let up = 0; f && up < 12 && !chart; up++, f = f.return) {
                let st = f.memoizedState;
                for (let i = 0; st && i < 200; i++, st = st.next) { const v = st.memoizedState; if (v && typeof v === "object" && v.current && typeof v.current.timeScale === "function") { chart = v.current; break; } }
              }
              if (!chart) return { err: "no chart instance" };
              const g = chart.timeScale().getVisibleLogicalRange();
              const bars = h.__chart.bars;
              const real = bars.map((b, i) => (b.volume > 0 ? i : -1)).filter((i) => i >= 0);
              return { tf: h.__chart.tf, n: bars.length, from: g ? g.from : null, to: g ? g.to : null, real: real.length, inView: real.filter((i) => g && i >= g.from && i <= g.to).length };
            });
            check(!r.err && r.real > 0 && r.inView > 0, `Token page chart, trades 12 h old, first load with a saved 15m pick (${r.tf || "-"}): opens with candles in view (${r.err || `${r.inView} of ${r.real} traded candles in bars ${r.from?.toFixed(1)}-${r.to?.toFixed(1)} of ${r.n}`})`);
            await pick.close();
          }
          const tfs = ["1m", "5m", "15m", "1h", "1d"];
          for (const k of tfs) {
            const chip = lp.getByRole("button", { name: k, exact: true }).first();
            if (!(await chip.count())) { log(`NOTE chart: no ${k} button`); continue; }
            await chip.click();
            await lp.waitForTimeout(1500);
            const r = await framed();
            check(!r.err && r.real > 0 && r.inView > 0, `Token page chart, trades 12 h old, ${k}: opens with candles in view (${r.err || `${r.inView} of ${r.real} traded candles in bars ${r.from?.toFixed(1)}-${r.to?.toFixed(1)} of ${r.n}`})`);
          }
          await shot(lp, "token-chart-12h-later");
        } catch (e) {
          check(false, `Token page chart, trades 12 h old: ${String(e).slice(0, 200)}`);
        } finally {
          await later.close();
        }
      }
      // Discover now leads with the token and lists it under Trending and on the board
      await page.goto(`${BASE}/ink`, { waitUntil: "networkidle" });
      // the board's lines carry the token's 24 h volume (the trades this run made), not a dash
      const rowVol = await waitFor(async () => { const t = (await page.locator(`[data-ink-row][href$="/token/${token}"] [data-ink-vol]`).first().innerText()).trim(); return /^\$[\d.,]+[KMB]?$/.test(t) ? t : null; }, 60_000, "24 h volume on the line").catch(() => "-");
      check(rowVol !== "-", `Discover: the token's line shows its 24 h volume (${rowVol})`);
      check((await page.locator("[data-ink-row]", { hasText: "DROP" }).first().locator('img[alt="DROP logo"]').count()) === 1, "Discover: the token's own logo is on its line");
      // (on the fork of the live pad a real token may out-trade this one, so the first card is only required to be a token)
      const lead = (await page.locator("[data-ink-trend-row] a").first().innerText().catch(() => "")).replace(/\s+/g, " ");
      check(/^\$|\$\w/.test(lead) && /market cap\s*\$/i.test(lead) && /vol 24h/i.test(lead) && /holders/i.test(lead), `Discover: the Trending carousel opens on a token with its market cap, volume and holders (${lead.slice(0, 110) || "not shown"})`);
      {
        const order = await page.evaluate(() => ["[data-ink-trend-row]", "[data-ink-deployer]", "[data-ink-board]", "[data-ink-trader]", "[data-ink-steps]", "[data-ink-fees]"].map((q) => { const e = document.querySelector(q); return e ? Math.round(e.getBoundingClientRect().top + window.scrollY) : -1; }));
        check(order.every((y, i) => y > 0 && (i === 0 || y > order[i - 1])), `Discover: Trending, the deployer's tools, the board, the trader's tools, the steps and the fees, in this order (tops ${order.join(", ")})`);
      }
      // the same tokens as cards, on one press, and the choice is kept for the next visit
      await page.locator("[data-ink-board]").getByRole("button", { name: "Grid", exact: true }).click();
      const mine = page.locator("[data-ink-card]", { hasText: "DROP" });
      await mine.first().waitFor({ timeout: 15_000 }).catch(() => {});
      check((await page.locator("[data-ink-trend-row] a").count()) >= 1 && (await mine.count()) >= 1, "Discover: there is a Trending row and the launched token is on the board");
      check((await mine.first().locator('img[alt="DROP logo"]').count()) === 1, "Discover: the token's own logo is on its card");
      const cardVol = (/Vol 24h\s*(\$[\d.,]+[KMB]?)/i.exec((await page.locator(`[data-ink-card][href$="/token/${token}"]`).first().innerText().catch(() => "")).replace(/\s+/g, " ")) || [])[1] ?? "-";
      check(cardVol !== "-", `Discover: the token's card shows its 24 h volume (${cardVol})`);
      await view(page, "discover-grid", "#markets");
      await page.reload({ waitUntil: "domcontentloaded" });
      check(await mine.first().waitFor({ timeout: 30_000 }).then(() => true, () => false), "Discover: Grid is remembered on the next visit");
      await page.locator("[data-ink-board]").getByRole("button", { name: "List", exact: true }).click();
      await page.locator("[data-ink-row]").first().waitFor({ timeout: 15_000 });
      await shot(page, "discover-with-token");
      // The home's landing sections (2026-12-21 redesign): the price line names the token, the carousel carries it,
      // the bento links every tool, the steps answer a click, and the fee example adds up from the read figures.
      {
        const tick = page.locator(`[data-ink-ticker] a[href$="/token/${token}"]`);
        check((await tick.count()) >= 1, "Home: the price line under the header lists the launched token");
        // (each coin of the line sits on a dark ground of its own: on the bare purple the violet ones went under. Measured on the page's brightest violet)
        const bead = await tick.first().evaluate((el) => {
          const lum = (c) => { const [r, g, b] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
          const num = (c) => (c.match(/[\d.]+/g) || []).map(Number), under = getComputedStyle(el, "::before"), [r, g, b, o = 1] = num(under.backgroundColor);
          const ground = [r, g, b].map((v, i) => v * o + [98, 41, 230][i] * (1 - o)), price = num(getComputedStyle(el.querySelector(".num")).color).slice(0, 3);
          return { ratio: Math.round(((lum(price) + 0.05) / (lum(ground) + 0.05)) * 10) / 10, round: parseFloat(under.borderRadius) >= 18, coin: Math.round(el.firstElementChild.getBoundingClientRect().width), high: Math.round(el.getBoundingClientRect().height) };
        });
        check(bead.ratio >= 7 && bead.round && bead.coin >= 24 && bead.high === 40, `Home: every coin of the price line stands out on a dark ground of its own (${JSON.stringify(bead)})`);
        check((await page.locator(`[data-ink-trend-row] a[href$="/token/${token}"]`).count()) >= 1, "Home: the Trending carousel carries the launched token");
        const bento = await page.locator("[data-ink-bento]").evaluateAll((els) => els.map((e) => [e.getAttribute("data-ink-bento"), e.getAttribute("href")]));
        const want = ["Launch a token", "Terminal", "Bundler", "Bridge", "Portfolio", "Tools", "Your launches"];
        const made = await page.locator("[data-ink-deployer] [data-ink-bento]").evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [e.getAttribute("data-ink-bento"), Math.round(r.width * r.height)]; }));
        check(made[0]?.[0] === "Bundler" && made.every(([, a]) => a <= made[0][1]) && /deployer\s*tools/i.test(await page.locator("[data-ink-deployer] h2").innerText()), `Home: the Bundler leads a section named Deployer tools, on its largest card (${made.map(([n, a]) => `${n} ${a}`).join(", ")})`);
        check(want.every((w) => bento.some(([n]) => n === w)), `Home: the bento links every tool (${bento.map(([n]) => n).join(", ")})`);
        let dead = [];
        for (const [n, h] of bento) { const r = await page.request.get(new URL(h, page.url()).href).catch(() => null); if (!r || r.status() >= 400) dead.push(`${n} ${r ? r.status() : "no answer"}`); }
        check(dead.length === 0, `Home: every bento link opens (${dead.join(", ") || "none dead"})`);
        check(/Up to 300 wallets/.test(await page.locator('[data-ink-bento="Bundler"]').innerText()), "Home: the Bundler's tile says how many wallets it takes");
        for (const [name, says] of [["It pays you", /Creator tax on its pool.s trades/], ["Sign it", /1,000,000,000 supply/]]) {
          await page.locator("[data-ink-steps] button", { hasText: name }).click();
          const li = page.locator('[data-ink-steps] li[data-on="1"]');
          const ok = await waitFor(async () => { const t = await li.innerText(); return t.includes(name) && says.test(t) && (await li.locator(".lq-chips").evaluate((e) => e.getBoundingClientRect().height > 10 && Number(getComputedStyle(e).opacity) > 0.9)); }, 10_000, "the step").catch(() => false);
          check(!!ok, `Home: pressing "${name}" opens that step`);
        }
        const fees = (await page.locator("[data-ink-fees]").innerText()).replace(/\s+/g, " ");
        check(/Platform fee\s*[\d.]+ ETH/.test(fees) && /Total fee\s*[\d.]+ ETH/.test(fees), `Home: the fee example adds up from the read figures (${(/Total fee\s*([^)]*\))/.exec(fees) || [])[1] ?? fees.slice(0, 120)})`);
        // the example's lines add up to its total, the site fee included
        {
          const n = (re) => { const m = re.exec(fees); return m ? Number(m[1]) : NaN; };
          const parts = [/Platform fee\s*([\d.]+) ETH/, /to the creator\s*([\d.]+) ETH/, /platform share\s*([\d.]+) ETH/, /Pool fee\s*([\d.]+) ETH/, /Site fee, on trades made here\s*([\d.]+) ETH/].map(n);
          const sum = parts.reduce((x, y) => x + y, 0), tot = n(/Total fee\s*([\d.]+) ETH/);
          check(parts.every((x) => Number.isFinite(x)) && parts[4] > 0 && Math.abs(sum - tot) < 2e-5, `Home: the fee lines, the site's own included, add up to the total (${parts.join(" + ")} = ${tot})`);
        }
        // both caps are named wherever the creator tax's cap is (utility tokens may charge more than meme tokens)
        check(/Creator tax, set at launch \(up to 2%, utility tokens 6%\)/.test(fees), `Home: the fee example names both creator tax caps (${(/Creator tax, set at launch \([^)]*\)/.exec(fees) || ["not shown"])[0]})`);
        await page.locator("[data-ink-fees]").getByRole("button", { name: "6%", exact: true }).click();
        const six = (await page.locator("[data-ink-fees]").innerText()).replace(/\s+/g, " ");
        {
          // the platform's part of a creator tax is a setting of the pad's locker (10% on a new deploy, 0% on the live one):
          // the page must show the split the chain says, whatever it is
          const locker = await pub.readContract({ address: PAD, abi: parseAbi(["function locker() view returns (address)"]), functionName: "locker" });
          const bps = Number(await pub.readContract({ address: locker, abi: parseAbi(["function platformShareBps() view returns (uint16)"]), functionName: "platformShareBps" }));
          const n = (re) => Number((re.exec(six) || [])[1]);
          const maker = n(/to the creator\s*([\d.]+) ETH/), plat = n(/platform share\s*([\d.]+) ETH/);
          check(Math.abs(plat - (0.06 * bps) / 1e4) < 1e-6 && Math.abs(maker + plat - 0.06) < 1e-6, `Home: a 6% creator tax on 1 ETH is split as the chain says, ${bps / 100}% of it to the platform (${maker} ETH to the creator, ${plat} ETH to the platform)`);
        }
        // owner 2026-12-22: Ink's purple, with "black and dark but not too much". The ground, read from the page, starts in the
        // brand's purple and goes dark down the screen, and is a violet all the way (never a grey).
        {
          const ground = await page.evaluate(() => { const c = getComputedStyle(document.documentElement); return ["--page-top", "--page-mid", "--page-bottom"].map((k) => { const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c.getPropertyValue(k).trim()); return m ? m.slice(1).map((x) => parseInt(x, 16)) : null; }); });
          check(ground.every((g) => g && g[2] > g[0] * 1.5 && g[0] > g[1]) && ground[0][2] >= 200 && ground[1][2] >= 110 && ground[2][2] <= 90, `Home: the ground runs from Ink's purple to a dark violet (${ground.map((g) => (g ? g.join(" ") : "-")).join(", ")})`);
        }
        // the open page's tab stands on its white bead from the first frame: its violet letters are never seen on the dark bar
        {
          const q = await page.context().newPage();
          await q.setViewportSize({ width: 1440, height: 900 });
          await q.addInitScript(() => {
            const seen = (window.__bead = []);
            const look = () => {
              const n = document.querySelector(".ink-toptabs"), t = n?.querySelector('[data-tab="on"]');
              if (t && seen.length < 60) {
                const b = getComputedStyle(n, "::before"), r = t.getBoundingClientRect(), x = r.left - n.getBoundingClientRect().left;
                const own = getComputedStyle(t).backgroundImage !== "none"; // (before it is measured the tab has the white itself)
                seen.push(own ? 0 : Math.round(Math.max(Math.abs(new DOMMatrix(b.transform).m41 - x), Math.abs(parseFloat(b.width) - r.width))));
              }
              requestAnimationFrame(look);
            };
            requestAnimationFrame(look);
          });
          await q.goto(`${BASE}/ink/launch`, { waitUntil: "domcontentloaded" });
          const off = await waitFor(async () => { const v = await q.evaluate(() => window.__bead); return v.length >= 30 ? v : null; }, 20_000, "the header's bead").catch(() => []);
          check(off.length >= 30 && Math.max(...off) <= 12, `Header: the open tab is on its white bead from the first frame (${off.length} frames, at most ${off.length ? Math.max(...off) : "-"} px off)`);
          await q.close();
        }
        // the hero's figures are readable in full (a label was cut to "PLATFORM FEE ON...")
        for (const [w, h] of [[390, 844], [1440, 900]]) {
          await page.setViewportSize({ width: w, height: h });
          await page.waitForTimeout(250);
          const seen = await page.evaluate(() => [...document.querySelectorAll("[data-ink-terms] b, [data-ink-terms] span")].map((e) => [e.textContent, e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "inline"]));
          const cut = seen.filter(([, c]) => c).map(([t]) => t);
          check(seen.length >= 8 && cut.length === 0, `Home: no hero figure is cut off at ${w} px (${seen.length} read, cut: ${cut.join(", ") || "none"})`);
        }
        for (const where of ["deployer", "trader"]) {
          const gaps = await page.evaluate((w) => { const g = document.querySelector(`[data-ink-${w}] [data-ink-bento]`).parentElement; const cs = getComputedStyle(g); const cols = cs.gridTemplateColumns.split(" ").length; let cells = 0; for (const c of g.children) { const r = getComputedStyle(c); const span = (v) => { const m = /span (\d+)/.exec(v); return m ? Number(m[1]) : 1; }; cells += span(r.gridColumnStart + " " + r.gridColumnEnd) * span(r.gridRowStart + " " + r.gridRowEnd); } return { cols, cells }; }, where);
          check(gaps.cells % gaps.cols === 0, `Home: the ${where}'s cards fill their grid with no empty cell (${gaps.cells} cells in ${gaps.cols} columns)`);
        }
        await view(page, "home-top", null);
        await view(page, "home-trending", "[data-ink-trend-row]", 180);
        await view(page, "home-board", "#markets");
        await view(page, "home-deployer", "[data-ink-deployer]", 60);
        await view(page, "home-tools", "[data-ink-trader]", 60);
        await view(page, "home-steps", ".lq-story", -600);
        await view(page, "home-fees", "[data-ink-fees]", 200);
        await view(page, "home-end", ".lq-end", 60);
      }
    });
    // An amount stands in the box while somebody else trades: the figure follows the market by itself, and a price that ran
    // past the least the page showed is not sent (lib/inkpad/liveQuote.ts). The other trader is an address of this fork only.
    await section("Moving price", async () => {
      // (the pad names the pool's venue itself: the address list's own "router" entry is the curve's, not this one)
      const venue = await pub.readContract({ address: PAD, abi: parseAbi(["function router() view returns (address)"]), functionName: "router" }), WHO = "0x00000000000000000000000000000000001ab0b0", E = 10n ** 18n;
      const acts = parseAbi(["function deposit() payable", "function approve(address,uint256) returns (bool)", "function buy(address,uint256,uint256,address,uint256) returns (uint256)", "function sell(address,uint256,uint256,address,uint256) returns (uint256)"]);
      await rpc("anvil_impersonateAccount", [WHO]); await rpc("anvil_setBalance", [WHO, "0x56BC75E2D63100000"]);
      const sends = async (to, functionName, args, value = 0n) => {
        const hash = await rpc("eth_sendTransaction", [{ from: WHO, to, data: encodeFunctionData({ abi: acts, functionName, args }), value: "0x" + value.toString(16), gas: "0x1e8480" }]);
        const r = await waitFor(async () => rpc("eth_getTransactionReceipt", [hash]), 30_000, `${functionName} of the other trader`);
        if (r.status !== "0x1") throw new Error(`the other trader's ${functionName} failed`);
      };
      const others = async (wei) => sends(venue, "buy", [token, wei, 0n, WHO, BigInt(Math.floor(Date.now() / 1000) + 3600)]);
      try {
        await sends(WETH, "deposit", [], 8n * E); await sends(WETH, "approve", [venue, 2n ** 256n - 1n]);
        if (!page.url().includes(`/token/${token}`)) await page.goto(`${BASE}/ink/token/${token}`, { waitUntil: "networkidle" });
        const box = page.locator("[data-trade-summary]").first(), num = (t) => { const m = /\u2248\s*([\d.,]+)\s*([KMB]?)/.exec(t.replace(/\s+/g, " ")); return m ? Number(m[1].replace(/,/g, "")) * ({ K: 1e3, M: 1e6, B: 1e9 }[m[2]] || 1) : 0; };
        const slip = (t) => Number((/Auto\s*([\d.]+)%/.exec(t.replace(/\s+/g, " ")) || [])[1] ?? NaN);
        await page.getByRole("group", { name: "Trade side" }).getByRole("button", { name: "buy" }).click();
        await amount().fill("0.05");
        const first = await waitFor(async () => { const t = await box.innerText(); return num(t) > 0 && !/estimate/.test(t) ? t : null; }, 30_000, "a first figure in the box");
        const calm = await (async () => { await page.waitForTimeout(6500); return box.innerText(); })();
        check(num(calm) === num(first) && slip(calm) <= slip(first), `Moving price: nothing moves while nobody trades (${num(first)} and ${num(calm)}, Auto ${slip(first)}% and ${slip(calm)}%)`);
        const t0 = Date.now(); await others(3n * E);
        const next = await waitFor(async () => { const t = await box.innerText(); return num(t) > 0 && num(t) < num(first) * 0.98 ? t : null; }, 20_000, "the figure to follow the market").catch(() => null);
        check(!!next, `Moving price: "You get" follows the market while the amount stands (${num(first)} to ${next ? num(next) : "the same"}${next ? `, ${Date.now() - t0} ms after the other trade` : ""})`);
        check(!!next && slip(next) > slip(first), `Moving price: Auto slippage opens while the price runs (${slip(first)}% to ${next ? slip(next) : "-"}%)`);
        // the page looks away (no more readings), the price runs, the button is pressed on the old figure
        await page.evaluate(() => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }));
        await page.waitForTimeout(1500);
        const shown = await box.innerText(); await others(4n * E); await zeroAsks(page);
        const had = await bal(token, ME), go = page.locator("[data-ink-trade-go]").first();
        await go.click();
        const said = await page.getByText(/The price moved, so nothing was bought/).first().waitFor({ timeout: 20_000 }).then(() => true, () => false);
        const after = await waitFor(async () => { const t = await box.innerText(); return num(t) > 0 && num(t) < num(shown) * 0.98 ? t : null; }, 15_000, "the new figure after the stop").catch(() => null);
        check(said && (await asksOf(page)) === 0 && (await bal(token, ME)) === had && !!after, `Moving price: a price that ran past the least shown is not sent, and the box has the new figure (${said ? "said" : "NOT said"}, ${await asksOf(page)} asked, ${num(shown)} to ${after ? num(after) : "the same"})`);
        await shot(page, "price-moved");
        await page.evaluate(() => { delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange")); });
        await waitFor(async () => go.isEnabled(), 15_000, "the button again");
        // (this one by keyboard: Enter in the amount goes on to the button, and only the next Enter presses it)
        await amount().focus(); await page.keyboard.down("Enter"); await page.keyboard.down("Enter"); await page.keyboard.up("Enter");
        const at = await page.evaluate(() => !!document.activeElement?.matches("[data-ink-trade-go]"));
        check(at && (await asksOf(page)) === 0, `Typing: Enter in the amount, held down even, goes on to the button and asks the wallet nothing (${at ? "on the button" : "NOT on the button"}, ${await asksOf(page)} asked)`);
        if (at) await page.keyboard.press("Enter"); else await go.click();
        clickedAt = Date.now();
        await waitFor(async () => (await bal(token, ME)) > had, 60_000, "the buy at the new figure");
        check((await asksOf(page)) === 1, `Moving price: the next press buys at the new figure (${await asksOf(page)} asked)`);
        // (the other trader sells it all back: the sections below find the market about where it was)
        await sends(token, "approve", [venue, 2n ** 256n - 1n]); await sends(venue, "sell", [token, await bal(token, WHO), 0n, WHO, BigInt(Math.floor(Date.now() / 1000) + 3600)]);
      } finally { await rpc("anvil_stopImpersonatingAccount", [WHO]).catch(() => {}); await page.evaluate(() => { delete document.visibilityState; }).catch(() => {}); }
    });
  } else {
    check(false, "Token page: NOT RUN (the launch gave no token)");
    check(false, "Larger trades: NOT RUN (the launch gave no token)");
  }

  // A phone in the hand: the browser inside a wallet app, on its first visit. Its wallet is offered the old way only
  // (window.ethereum), stands on Ethereum and has never heard of Ink. Every press is a real touch: the bar at the foot, the
  // box that comes up for Buy and Sell and every way out of it, a comma typed for a decimal sign, the trades on chain.
  if (connected && token) await section("Phone", async () => {
    const c = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36" });
    await c.addInitScript(SHIM, { rpc: RPC, me: ME, start: "0x1", bare: true });
    watchApi(c);
    try {
      const pg = await c.newPage(), cdp = await c.newCDPSession(pg), errs = [];
      pg.on("pageerror", (e) => errs.push(String(e).slice(0, 160)));
      // (Relay's own server is not asked here: it would answer for the real chain, not for this fork)
      await pg.route("**/api/relay", (r) => ((r.request().postDataJSON() ?? {}).op === "chains" ? r.fulfill({ json: { chains: [{ key: "ink-mainnet", chainId: 57073, label: "Ink", relay: true }] } }) : r.fulfill({ status: 503, json: { error: "Relay did not answer. Try again." } })));
      const mid = (sel) => pg.evaluate((q) => { const r = document.querySelector(q).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, sel);
      const touch = (type, at) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: at ? [at] : [] });
      const pic = (name) => pg.screenshot({ path: `${SHOTS}/${name}.png` });

      // ── the bar: lit from the moment it is touched, and each icon opens its page
      await pg.goto(`${BASE}/ink/tools`, { waitUntil: "networkidle" });
      const icon = (h) => `[data-ink-tabbar] ${h === "more" ? "[data-ink-more] > button" : `a[href$="${h}"]`} .ink-bi`;
      const lit = () => pg.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(document.querySelector("[data-ink-tabbar]").dataset.lit)))));
      await touch("touchStart", await mid(icon("/ink/portfolio")));
      const now = await lit();
      await pic("phone-bar-touched");
      await touch("touchMove", { x: 60, y: 300 }); await touch("touchEnd");
      await pg.waitForTimeout(700);
      const after = await lit();
      check(now === "/ink/portfolio" && after === "more" && /\/ink\/tools$/.test(pg.url()), `Bar: a tab lights up as it is touched, and goes out when the finger slides away without opening anything (${now}, then ${after})`);
      const slow = [], went = [];
      for (const h of ["/ink/terminal", "/ink/bundle", "/ink/launch", "/ink/bridge", "/ink/portfolio", "/ink"]) {
        const at = await mid(icon(h)), t0 = Date.now();
        await pg.touchscreen.tap(at.x, at.y);
        if (await pg.waitForURL((u) => u.pathname.endsWith(h), { timeout: 15_000 }).then(() => true, () => false)) { went.push(h); slow.push(Date.now() - t0); }
      }
      check(went.length === 6, `Bar: a tap right on each icon opens its page (${went.length} of 6; ${slow.join(", ")} ms)`);
      const more = await mid(icon("more"));
      await pg.touchscreen.tap(more.x, more.y);
      const menu = await pg.locator("[data-ink-tabbar] [data-ink-more-menu]").waitFor({ timeout: 3_000 }).then(() => true, () => false);
      check(menu, "Bar: a tap on More opens its menu");
      if (menu) { await pic("phone-more"); await pg.touchscreen.tap(more.x, more.y); }
      // (a mouse on a narrow window: a browser sends no click when what was pressed is gone by the time it is let go)
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${BASE}/ink/tools`, { waitUntil: "networkidle" });
      const press = async (h) => { const r = await page.locator(icon(h)).boundingBox(); await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2); };
      await press("more");
      const byMouse = await page.locator("[data-ink-tabbar] [data-ink-more-menu]").waitFor({ timeout: 3_000 }).then(() => true, () => false);
      await page.keyboard.press("Escape");
      await press("/ink/bridge");
      const opened = await page.waitForURL(/\/ink\/bridge(\?|$)/, { timeout: 15_000 }).then(() => true, () => false);
      check(byMouse && opened, `Bar: the same with a mouse, pressed on the icons themselves (More ${byMouse ? "opens" : "stays shut"}, Bridge ${opened ? "opens" : "stays shut"})`);
      await page.goto(`${BASE}/ink/token/${token}`, { waitUntil: "networkidle" });
      await page.locator("[data-ink-dock]").getByRole("button", { name: "Buy", exact: true }).click();
      await page.locator('#ink-trade[data-sheet="on"]').waitFor({ timeout: 5_000 });
      await page.waitForTimeout(500);
      const g = await page.locator(".ink-sheet-grip").boundingBox();
      await page.mouse.move(g.x + g.width / 2, g.y + 2); await page.mouse.down(); await page.mouse.move(g.x + g.width / 2, g.y + 230, { steps: 10 }); await page.mouse.up();
      check(await waitFor(async () => (await page.locator("#ink-trade[data-sheet]").count()) === 0, 4_000, "pulled down").then(() => true, () => false), "Trade box in a narrow window: a mouse pulls it down too");
      await page.setViewportSize({ width: 1280, height: 900 });

      // ── everything pressed gives under the finger; a pressed link shows that its page is on the way
      await pg.goto(`${BASE}/ink`, { waitUntil: "networkidle" });
      const first = await pg.locator("main a", { hasText: /^\s*Launch a token/ }).first().boundingBox(), btn = { x: first.x + first.width / 2, y: first.y + first.height / 2 };
      await touch("touchStart", btn);
      await pg.waitForTimeout(120);
      const gave = await pg.evaluate(({ x, y }) => { const e = document.elementFromPoint(x, y)?.closest("a[href],button"); return e ? getComputedStyle(e).scale : "nothing there"; }, btn);
      await touch("touchMove", { x: btn.x, y: btn.y + 120 }); await touch("touchEnd");
      check(/^[\d.]+( [\d.]+)?$/.test(gave) && gave !== "1", `Touch: a button gives as it is pressed (scale ${gave})`);
      await pg.route(/[?&]_rsc=/, async (r) => { await new Promise((k) => setTimeout(k, 1_500)); await r.continue().catch(() => {}); });
      const card = pg.locator('[data-ink-board] a[href*="/ink/token/0x"]').first(); // (the cards above the list float: the tool waits for a thing to stand still)
      await card.scrollIntoViewIfNeeded();
      await card.tap();
      const going = await pg.locator("[data-going]").count();
      await pg.waitForURL(/\/ink\/token\/0x/, { timeout: 30_000 }).catch(() => {});
      check(going === 1 && /\/ink\/token\/0x/.test(pg.url()), `Touch: a pressed link shows at once that its page is on the way (${going} marked), and the page opens`);
      await pg.unroute(/[?&]_rsc=/);

      // ── the bridge's own History, one tap there and one back
      await pg.goto(`${BASE}/ink/bridge`, { waitUntil: "networkidle" });
      const past = pg.locator("[data-ink-bridge-past]");
      await past.tap();
      const there = await past.getAttribute("aria-pressed");
      await past.tap();
      check(there === "true" && (await past.getAttribute("aria-pressed")) === "false", "Bridge: History opens with one tap and Bridge brings the form back");

      // ── Buy and Sell come up from the foot of the screen
      await pg.goto(`${BASE}/ink/token/${token}`, { waitUntil: "networkidle" });
      const dock = pg.locator("[data-ink-dock]"), sheet = pg.locator('#ink-trade[data-sheet="on"]'), go = pg.locator("[data-ink-trade-go]"), amt = pg.locator("#trade-amount");
      await dock.waitFor({ timeout: 30_000 });
      const open = async (side) => { await dock.getByRole("button", { name: side, exact: true }).tap(); await sheet.waitFor({ timeout: 5_000 }); await pg.waitForTimeout(500); };
      const gone = () => waitFor(async () => (await pg.locator("#ink-trade[data-sheet]").count()) === 0 && (await dock.count()) === 1, 3_000, "the box is away").then(() => true, () => false);
      const where = () => pg.evaluate(() => {
        const p = document.getElementById("ink-trade"), r = p.getBoundingClientRect(), g = document.querySelector("[data-ink-trade-go]")?.getBoundingClientRect(), t = g && document.elementFromPoint(g.left + g.width / 2, g.top + g.height / 2);
        return { top: Math.round(r.top), low: Math.round(innerHeight - r.bottom), role: p.getAttribute("role"), go: !!t?.closest?.("[data-ink-trade-go]") && g.bottom <= innerHeight, still: document.body.style.overflow === "hidden", side: p.querySelector('[aria-pressed="true"]')?.textContent.trim().toLowerCase() };
      });
      await open("Buy");
      await pg.locator("#ink-trade").getByRole("button", { name: /Connect wallet/i }).first().tap();
      const joined = await waitFor(async () => (await go.count()) === 1 && (await pg.locator("[data-ink-wallet-sheet]").count()) === 0, 30_000, "connected from the trade box").then(() => true, () => false);
      check(joined && (await sheet.count()) === 1, "Wallet app: connected with one tap from the trade box, no list to pick from, and the box is still there");
      const up = await where();
      check(up.role === "dialog" && up.side === "buy" && up.top >= 0 && up.low >= 0 && up.low <= 16 && up.go && up.still, `Trade box on a phone: Buy brings it up from the foot of the screen, its button in view, the page behind it still (${JSON.stringify(up)})`);
      await pic("phone-buy");
      const thumb = await pg.evaluate(() => { const h = (q) => document.querySelector(q)?.offsetHeight ?? 0; return { go: h("[data-ink-trade-go]"), sums: Math.min(...[...document.querySelectorAll("#ink-trade button")].filter((e) => /^(\d+%|Max)$/.test(e.textContent.trim())).map((e) => e.offsetHeight)), sides: Math.min(...[...document.querySelectorAll('#ink-trade [role="group"][aria-label="Trade side"] button')].map((e) => e.offsetHeight)) }; });
      check(thumb.go >= 52 && thumb.sums >= 44 && thumb.sides >= 44, `Finger sizes: in the phone's trade box the button is ${thumb.go} px high, the shares ${thumb.sums} px, buy and sell ${thumb.sides} px`);
      await amt.tap();
      await pg.keyboard.type("0,01");
      const typed = await amt.inputValue();
      check(typed === "0.01", `Typing: a comma is a decimal sign on a phone's number pad ("0,01" became "${typed}")`);
      const ring = () => pg.evaluate(() => { const a = document.getElementById("trade-amount"); return [getComputedStyle(a).boxShadow, getComputedStyle(a.closest(".amount-box")).boxShadow]; });
      const rung = await waitFor(async () => { const [bare, box] = await ring(); return bare === "none" && /255, 255, 255\) 0px 0px 0px 1\.5px/.test(box); }, 3_000, "one ring").then(() => true, () => false);
      check(rung, `Typing: one round ring around the field, no square one inside it${rung ? "" : ` (${(await ring()).join(" | ").slice(0, 200)})`}`);
      check(await pg.evaluate(() => document.documentElement.hasAttribute("data-typing")), "Typing: the bars at the foot step aside while an amount is typed");
      let had = await bal(token, ME);
      await zeroAsks(pg);
      await waitFor(async () => go.isEnabled(), 30_000, "buy button ready on the phone");
      await pic("phone-buy-typed");
      await pg.keyboard.press("Enter");
      const shut = await waitFor(async () => pg.evaluate(() => document.activeElement?.id !== "trade-amount" && !document.documentElement.hasAttribute("data-typing")), 3_000, "the number pad away").then(() => true, () => false);
      check(shut && (await asksOf(pg)) === 0 && (await amt.inputValue()) === "0.01", `Typing: the number pad's Done puts it away, keeps the amount and sends nothing${shut ? "" : " (it stayed)"}`);
      // (the side that is already picked, pressed once more, took the typed amount away: second review, PAGES2-1)
      await pg.locator("#ink-trade").getByRole("group", { name: "Trade side" }).getByRole("button", { name: "buy" }).tap();
      check((await amt.inputValue()) === "0.01", `Typing: pressing the side that is already picked keeps the amount ("${await amt.inputValue()}")`);
      {
        // the settings: every choice big enough for a thumb, the whole window on the screen, and away again by a tap beside it
        const gear = pg.locator("#ink-trade [data-slippage-gear]").first();
        await gear.locator("button").first().tap();
        const set = await gear.locator('[role="dialog"]').evaluate((d) => { const r = d.getBoundingClientRect(), b = [...d.querySelectorAll("button, input")].map((e) => e.getBoundingClientRect()); return { n: b.length, w: Math.min(...b.map((x) => Math.round(x.width))), h: Math.min(...b.map((x) => Math.round(x.height))), in: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight }; }).catch(() => null);
        await pic("phone-settings");
        check(!!set && set.n >= 5 && set.w >= 44 && set.h >= 44 && set.in, `Finger sizes: the trade settings' ${set?.n ?? "-"} choices are at least ${set?.w ?? "-"} x ${set?.h ?? "-"} px and the window stands on the screen${set?.in ? "" : " (it does NOT)"}`);
        await gear.locator("button").first().tap();
        await waitFor(async () => (await gear.locator('[role="dialog"]').count()) === 0, 3_000, "the settings away").catch(() => {});
      }
      await pg.evaluate(() => { window.__inkSlow = 2_500; });
      await go.tap();
      const told = await pg.getByText("Switch to Ink in your wallet").waitFor({ timeout: 2_300 }).then(() => true, () => false);
      await pic("phone-buy-switch");
      await waitFor(async () => (await bal(token, ME)) > had, 120_000, "the phone's buy landed");
      const added = await pg.evaluate(() => window.__inkAdded ?? []);
      check(told && added.length === 1 && added[0].chainId === "0xdef1" && /^ink/i.test(added[0].chainName) && added[0].nativeCurrency?.symbol === "ETH" && /explorer\.inkonchain\.com/.test(String(added[0].blockExplorerUrls)), `Wallet app: a wallet that stood on Ethereum is asked once to add Ink, and the button says so (${told ? "said" : "not said"}; ${JSON.stringify(added).slice(0, 260)})`);
      check((await asksOf(pg)) === 1, `Trade box on a phone: a buy is one tap and one confirmation (${await asksOf(pg)} asked)`);
      await pic("phone-buy-landed");
      check(await waitFor(async () => (await pg.locator("#ink-trade[data-sheet]").count()) === 0, 8_000, "closed by itself").then(() => true, () => false), "Trade box on a phone: it goes away by itself once the trade has landed");
      await open("Sell");
      await pg.locator("#ink-trade").getByRole("button", { name: "25%", exact: true }).tap();
      had = await bal(token, ME);
      await zeroAsks(pg);
      await waitFor(async () => go.isEnabled(), 30_000, "sell button ready on the phone");
      // (the button takes a press at once; the figure is there a tenth of a second later)
      let pays = "";
      await waitFor(async () => { pays = (await pg.locator("#ink-trade").innerText()).replace(/\s+/g, " "); return /You get ≈ [\d.,KM]+ ETH/.test(pays); }, 5_000, "the phone's figure for a sale").catch(() => {});
      check(/You get ≈ [\d.,KM]+ ETH/.test(pays), `Trade box on a phone: a sell says that it pays ETH ("${(/You get[^M]*/.exec(pays) || [""])[0].trim().slice(0, 60)}")`);
      await pic("phone-sell");
      await go.tap();
      await waitFor(async () => (await bal(token, ME)) < had, 120_000, "the phone's sell landed");
      await pg.waitForTimeout(1_500);
      check((await asksOf(pg)) === 1 && (await bal(WETH, ME)) === 0n, `Trade box on a phone: a sell is one tap and one confirmation, paid in plain ETH (${await asksOf(pg)} asked)`);
      await waitFor(async () => (await pg.locator("#ink-trade[data-sheet]").count()) === 0, 8_000, "closed by itself").catch(() => {});
      // every way out of it
      const out = [];
      for (const [how, act] of [
        ["its own button", () => pg.locator("[data-ink-sheet-x]").tap()],
        ["a tap beside it", () => pg.touchscreen.tap(195, 40)],
        ["Escape", () => pg.keyboard.press("Escape")],
        ["a pull down", async () => { const g = await mid(".ink-sheet-grip"); await touch("touchStart", g); for (let i = 1; i <= 6; i++) { await touch("touchMove", { x: g.x, y: g.y + i * 35 }); await pg.waitForTimeout(16); } await touch("touchEnd"); }],
      ]) { await open("Buy"); await act(); if (!(await gone())) { out.push(how); await pg.keyboard.press("Escape"); await gone(); } }
      check(out.length === 0 && (await pg.evaluate(() => document.body.style.overflow !== "hidden")), `Trade box on a phone: closed by its button, a tap beside it, Escape and a pull down, and the page scrolls again (${out.length ? `not by ${out.join(", ")}` : "all four"})`);
      // the address is copied also in a wallet's browser that gives a page no clipboard
      await pg.evaluate(() => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }); document.addEventListener("copy", () => { window.__copied = document.activeElement?.value ?? ""; }, { once: true }); });
      const cp = pg.getByRole("button", { name: "Copy the token address" }).first();
      await cp.tap();
      const cpSays = await cp.getByText("Copied").waitFor({ timeout: 1_400 }).then(() => true, () => false), cpTook = await pg.evaluate(() => window.__copied ?? "");
      check(cpSays && cpTook.toLowerCase() === token.toLowerCase(), `Copy: the token's address, also where a browser has no clipboard for a page (${cpSays ? "says Copied" : "says nothing"}, ${cpTook || "nothing"} taken)`);

      // ── "Pay with": the coin on Ink first, then what the wallet holds elsewhere, each with its amount
      await open("Buy");
      const pay = pg.locator("[data-pay-source] > button"), rows = pg.locator('[role="listbox"] [role="option"]');
      await pay.waitFor({ timeout: 10_000 });
      await pay.tap();
      await waitFor(async () => /ETH on Base [\d.]/.test((await rows.allInnerTexts()).join(" ").replace(/\s+/g, " ")), 20_000, "amounts from other chains").catch(() => log("NOTE Pay with: no amount came back from Base within 20 s"));
      const list = await rows.evaluateAll((els) => els.map((e) => ({ t: e.innerText.replace(/\s+/g, " ").trim(), h: Math.round(e.getBoundingClientRect().height) })));
      await pic("phone-pay-with");
      check(list.length > 8 && /^ETH on Ink [\d.]/.test(list[0]?.t ?? "") && list.slice(1, 9).some((r) => /^ETH on Base/.test(r.t)) && list.every((r) => r.h >= 44) && !list.some((r) => /Connected|Solana/.test(r.t)), `Pay with: ETH on Ink stands first with its amount, then the other chains (${list.slice(0, 5).map((r) => r.t).join(" | ")}; ${list.length} in all)`);
      // (its last rows lay under the bar at the foot of the screen)
      await rows.last().evaluate((e) => e.scrollIntoView({ block: "nearest", behavior: "instant" }));
      await pg.waitForTimeout(250);
      const foot = await rows.last().evaluate((e) => { const r = e.getBoundingClientRect(), t = document.elementFromPoint(r.left + r.width / 2, r.bottom - 6); return { t: e.innerText.replace(/\s+/g, " ").trim(), free: e.contains(t), low: Math.round(innerHeight - r.bottom) }; });
      check(foot.free && foot.low >= 0, `Pay with: the last row can be seen and pressed ("${foot.t}", ${foot.low} px above the foot of the screen${foot.free ? "" : ", covered"})`);
      await pg.keyboard.press("Escape");
      await pg.waitForTimeout(300);
      check((await rows.count()) === 0 && (await sheet.count()) === 1, "Pay with: Escape closes the list and leaves the box open");
      await pay.tap();
      await rows.filter({ hasText: "ETH on Base" }).first().tap();
      await amt.fill("0.01");
      const says = await waitFor(async () => { const t = (await pg.locator("#ink-trade button.btn-lg").last().innerText()).trim(); return /ETH on Base/.test(t) ? t : null; }, 10_000, "paying from Base").catch(() => "");
      check(/^(Pay with|Not enough) ETH on Base$/.test(says), `Pay with: choosing Base says so on the button ("${says}")`);
      await pay.tap();
      await rows.first().tap();
      await waitFor(async () => (await go.count()) === 1, 10_000, "back to ETH on Ink").catch(() => {});
      check((await go.count()) === 1, "Pay with: one tap goes back to ETH on Ink");

      // ── a launch from a phone whose wallet stands on Ethereum again, turned down there: nothing is lost of what was typed
      await pg.evaluate(() => localStorage.setItem("__inkTestWalletNetwork", "0x1"));
      await pg.goto(`${BASE}/ink/launch`, { waitUntil: "networkidle" });
      await pg.getByPlaceholder("Token name").fill("Phone Drop");
      await pg.getByPlaceholder("TICKER").fill("PHONE");
      // (an iPhone's browser cannot write WebP: asked for one it answers a PNG, and a photo as a PNG is far past what a launch can carry)
      const photo = await pg.evaluate(() => {
        const c = document.createElement("canvas"); c.width = 2400; c.height = 1800; const x = c.getContext("2d"), g = x.createLinearGradient(0, 0, 2400, 1800);
        g.addColorStop(0, "#d8743a"); g.addColorStop(0.5, "#3f7f55"); g.addColorStop(1, "#24408e"); x.fillStyle = g; x.fillRect(0, 0, 2400, 1800);
        for (let i = 0; i < 9000; i++) { x.fillStyle = `hsla(${(i * 47) % 360} 70% ${20 + ((i * 13) % 60)}% / 0.5)`; x.fillRect((i * 977) % 2400, (i * 613) % 1800, 14 + (i % 40), 10 + (i % 31)); }
        const own = HTMLCanvasElement.prototype.toDataURL, jpg = own.call(c, "image/jpeg", 0.92);
        HTMLCanvasElement.prototype.toDataURL = function (t, q) { return own.call(this, t === "image/webp" ? "image/png" : t, q); };
        return jpg.split(",")[1];
      });
      await pg.locator('input[type="file"]').first().setInputFiles({ name: "IMG_0001.jpg", mimeType: "image/jpeg", buffer: Buffer.from(photo, "base64") });
      await waitFor(async () => (await pg.getByRole("button", { name: "Change the logo" }).count()) > 0, 15_000, "the logo is taken on the phone").catch(() => {});
      const pick = await pg.getByRole("button", { name: "Change the logo" }).locator("img").first().evaluate(async (i) => { await i.decode(); return { type: i.src.slice(5, 15), chars: i.src.length, px: i.naturalWidth }; }).catch(() => ({ type: "none", chars: 0, px: 0 }));
      check(pick.type === "image/jpeg" && pick.chars > 200 && pick.chars <= 2_400 && pick.px >= 48, `Launch on an iPhone: a photo of ${Math.round(photo.length * 0.75 / 1024)} KB is taken as the logo (${pick.type}, ${pick.px} px, ${pick.chars} characters)`);
      await pg.locator("label", { hasText: /^X$/ }).locator("input").fill("@inktestdrop");
      const run = pg.getByRole("button", { name: /^Launch on Ink$/ });
      if (!(await waitFor(async () => (await run.count()) === 1 && run.isEnabled(), 12_000, "launch button on the phone").then(() => true, () => false))) { await fillCap(pg); await waitFor(async () => run.isEnabled(), 20_000, "launch button on the phone, the cap typed"); }
      await listen(pg, "Launch on Ink");
      await pg.evaluate(() => { window.__inkSlow = 2_000; window.__inkRejectAt = [1]; });
      await run.tap();
      const moved = await pg.getByRole("button", { name: "Switch to Ink in your wallet" }).waitFor({ timeout: 8_000 }).then(() => true, () => false);
      await pic("phone-launch-switch");
      const refused = await pg.locator('main [role="alert"]').first().waitFor({ timeout: 40_000 }).then(async () => (await pg.locator('main [role="alert"]').first().innerText()).trim(), () => "");
      check(moved && (await asksOf(pg)) === 1, `Launch on a phone: a wallet on another network is asked to change over first, and the button says so (${moved ? "said" : "NOT said"}; ${await asksOf(pg)} transaction asked)`);
      check(/reject|cancel|declin/i.test(refused) && (await run.count()) === 1 && (await run.isEnabled()) && (await pg.getByPlaceholder("Token name").inputValue()) === "Phone Drop", `Launch on a phone: turned down in the wallet, the form says so and keeps what was typed ("${refused.slice(0, 80)}")`);
      await pic("phone-launch-declined");
      await pg.goto(`${BASE}/ink/token/${token}`, { waitUntil: "networkidle" });
      await dock.waitFor({ timeout: 30_000 });
      await open("Buy");

      // ── the phone on its side: the same box, two columns, its button in view
      await pg.setViewportSize({ width: 844, height: 390 });
      await pg.waitForTimeout(700);
      const lying = await where();
      check(lying.role === "dialog" && lying.top >= 0 && lying.low >= 0 && lying.go, `Trade box on a phone on its side: all of it in view, its button too (${JSON.stringify(lying)})`);
      await pic("phone-side-buy");
      // ── and with the number pad open: of the screen a strip is left, and the amount, what it brings and the button all stand in it
      for (const [what, width, height, pad] of [["on its side", 767, 343, 209], ["upright, a small one", 375, 553, 260]]) {
        await pg.setViewportSize({ width, height });
        await amt.focus(); await amt.fill("0.01");
        await waitFor(async () => /≈/.test(await pg.locator("#ink-trade [data-trade-summary]").innerText()), 30_000, "a figure on the small phone").catch(() => {});
        const seen = await pg.evaluate(async (pad) => {
          const v = window.visualViewport; Object.defineProperty(v, "height", { configurable: true, get: () => innerHeight - pad }); v.dispatchEvent(new Event("resize"));
          await new Promise((r) => setTimeout(r, 700));
          const at = (q) => { const e = document.querySelector(`#ink-trade ${q}`), r = e?.getBoundingClientRect(), x = r && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!r && r.top >= 0 && r.bottom <= innerHeight - pad + 1 && !!x && (x === e || e.contains(x)) ? "in view" : r ? `${Math.round(r.top)} to ${Math.round(r.bottom)}` : "not there"; };
          return { field: at("#trade-amount"), gets: at("[data-you-get]"), go: at("[data-ink-trade-go]"), strip: innerHeight - pad };
        }, pad);
        check([seen.field, seen.gets, seen.go].every((x) => x === "in view"), `Typing on a phone ${what}: with the number pad open the amount, what it brings and the button are all in view (${JSON.stringify(seen)})`);
        await pic(`phone-pad-${width}`);
        await amt.blur();
        const back = await pg.evaluate(async () => { delete window.visualViewport.height; window.visualViewport.dispatchEvent(new Event("resize")); await new Promise((r) => setTimeout(r, 500)); const h = document.documentElement; return !h.hasAttribute("data-ink-kb") && !h.style.getPropertyValue("--ink-see") && document.getElementById("ink-trade").scrollTop === 0; });
        check(back, `Typing on a phone ${what}: the pad away, the whole box is there again`);
      }
      await pg.keyboard.press("Escape");
      check(errs.length === 0, `Phone: no page error along the way (${errs.join(" | ") || "none"})`);
    } finally { await c.close(); }
  });
  // A tablet under a finger: nothing in the chart's and the trade box's controls is too small to hit
  if (connected && token) await section("Tablet", async () => {
    const c = await browser.newContext({ viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true, storageState: await ctx.storageState() });
    await c.addInitScript(SHIM, { rpc: RPC, me: ME });
    watchApi(c);
    try {
      const pg = await c.newPage();
      await pg.goto(`${BASE}/ink/token/${token}`, { waitUntil: "networkidle" });
      await pg.locator('section[aria-label="Price chart"] canvas').first().waitFor({ timeout: 60_000 });
      await pg.waitForTimeout(1_000);
      const small = await pg.evaluate(() => [...document.querySelectorAll('section[aria-label="Price chart"] button, .trade-panel button, .trade-panel input')].filter((e) => e.offsetParent).map((e) => { const r = e.getBoundingClientRect(); return { t: (e.getAttribute("aria-label") || e.innerText || e.id).trim().slice(0, 24), w: Math.round(r.width), h: Math.round(r.height) }; }).filter((x) => x.h < 38 || x.w < 30));
      check(small.length === 0, `Tablet: the chart's and the trade box's controls are finger-sized (${small.map((x) => `${x.t} ${x.w}x${x.h}`).join(", ") || "all of them"})`);
      await pg.screenshot({ path: `${SHOTS}/tablet-token.png` });
    } finally { await c.close(); }
  });

  if (token) await section("Terminal", async () => {
    await page.goto(`${BASE}/ink/terminal?t=${token}`, { waitUntil: "networkidle" });
    await brandCheck(page, "Terminal");
    await page.locator(`[data-ink-terminal="${token.toLowerCase()}"]`).waitFor({ timeout: 60_000 });
    check(true, "Terminal: opens the token named in the link");
    await page.locator(`[data-ink-token]`).waitFor({ timeout: 60_000 });
    const rows = await page.locator("[data-ink-term-row]").count();
    check(rows >= 1, `Terminal: the token list is shown (${rows} token(s))`);
    {
      // wide screen: the trade box sits to the right of the chart; phone: straight under the chart, above the trades
      await page.setViewportSize({ width: 1440, height: 900 });
      const box = async (sel) => page.locator(sel).first().boundingBox();
      const [c, t] = [await box('section[aria-label="Price chart"]'), await box(".trade-panel")];
      check(!!c && !!t && t.x >= c.x + c.width - 1, `Terminal: on a wide screen the trade box is beside the chart (chart ends at ${c ? Math.round(c.x + c.width) : "-"}, trade box starts at ${t ? Math.round(t.x) : "-"})`);
      const cta = await page.evaluate(() => { const b = [...document.querySelectorAll(".trade-panel button")].filter((e) => e.getClientRects().length && e.getBoundingClientRect().height >= 40 && e.getBoundingClientRect().width > 200).pop(); const r = b?.getBoundingClientRect(); return r ? { text: (b.textContent || "").trim().slice(0, 40), bottom: Math.round(r.bottom + window.scrollY) } : null; });
      check(!!cta && cta.bottom <= 900, `Terminal: the trade button is on the first screen at 1440 x 900 (${cta ? `"${cta.text}" ends at ${cta.bottom}` : "not found"})`);
      await page.setViewportSize({ width: 1920, height: 1080 });
      await page.waitForTimeout(300);
      const wide = await box('section[aria-label="Price chart"]');
      check(!!wide && !!c && wide.width > c.width + 250, `Terminal: a wider screen gives the chart more room (${c ? Math.round(c.width) : "-"} px at 1440, ${wide ? Math.round(wide.width) : "-"} px at 1920)`);
      {
        // the list and the open token's header are two reads of one token: they must say the same day's move
        let two = [];
        const pctOf = async (loc) => ((await loc.innerText().catch(() => "")).match(/[-+]?[\d.,]+%/) || [""])[0];
        const same = await waitFor(async () => {
          two = [await pctOf(page.locator(`[data-ink-term-row="${token.toLowerCase()}"]`)), await pctOf(page.locator("[data-ink-token] .lq-change").first())];
          return two[0] && Math.abs(parseFloat(two[0].replace(/,/g, "")) - parseFloat(two[1].replace(/,/g, ""))) <= 0.2 ? true : null;
        }, 60_000, "the same 24 h change twice").catch(() => false);
        check(!!same, `Terminal: the list and the token's header show the same 24 h change (${two.map((x) => x || "-").join(" and ")})`);
      }
      await shot(page, "terminal-1920");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      const [c2, t2, l2] = [await box('section[aria-label="Price chart"]'), await box(".trade-panel"), await box('[aria-labelledby="ink-tape"]')];
      check(!!c2 && !!t2 && !!l2 && t2.y >= c2.y + c2.height - 1 && l2.y >= t2.y + t2.height - 1, "Terminal: on a phone the trade box comes straight after the chart, before the trades list");
      {
        // phone: price + Buy / Sell in thumb reach while the trade box is off screen; a tap opens the box on that side
        await page.evaluate(() => window.scrollTo(0, 0));
        const dock = page.locator("[data-ink-dock]");
        const shown = await dock.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false);
        const d = shown ? await dock.boundingBox() : null;
        const bar = await box("[data-ink-tabbar]");
        check(!!d && !!bar && d.y > 844 * 0.7 && bar.y - (d.y + d.height) >= 0 && bar.y - (d.y + d.height) <= 16, `Phone dock: price, Buy and Sell sit right above the tab bar (${d ? `${Math.round(d.y)} to ${Math.round(d.y + d.height)}, bar from ${bar ? Math.round(bar.y) : "-"}` : "not shown"})`);
        const txt = shown ? (await dock.innerText()).replace(/\s+/g, " ") : "";
        check(/\$DROP/.test(txt) && /\$0\.|\$[1-9]/.test(txt), `Phone dock: names the token and its live price ("${txt}")`);
        await page.screenshot({ path: `${SHOTS}/terminal-dock-phone.png` });
        if (shown) {
          await dock.getByRole("button", { name: "Sell", exact: true }).click();
          await page.waitForTimeout(1200);
          const after = await page.evaluate(() => { const p = document.getElementById("ink-trade").getBoundingClientRect(); const on = [...document.querySelectorAll('#ink-trade [aria-pressed="true"], #ink-trade [aria-selected="true"]')].map((e) => (e.textContent || "").trim().toLowerCase()); return { top: Math.round(p.top), bottom: Math.round(p.bottom), on, dock: !!document.querySelector("[data-ink-dock]") }; });
          check(after.on.includes("sell") && after.top < 844 * 0.6 && after.bottom > 0 && !after.dock, `Phone dock: Sell opens the trade box on its sell side and the dock steps aside (box from ${after.top} to ${after.bottom}, on: ${after.on.join(", ") || "nothing"}${after.dock ? ", dock still shown" : ""})`);
          await page.screenshot({ path: `${SHOTS}/terminal-dock-sell-phone.png` });
          await page.evaluate(() => window.dispatchEvent(new CustomEvent("trade:side", { detail: "buy" })));
          await page.locator("[data-ink-sheet-x]").click();
          await waitFor(async () => (await page.locator("#ink-trade[data-sheet]").count()) === 0, 5_000, "the trade box closed").catch(() => {});
        }
        const over = await page.evaluate(() => { const t = document.querySelector('[aria-labelledby="ink-tape"] .overflow-x-auto'); return t ? t.scrollWidth - t.clientWidth : null; });
        const act = await page.evaluate(() => { const r = [...document.querySelectorAll("[data-ink-actions] > *")].map((e) => { const b = e.getBoundingClientRect(); return Math.round((b.top + b.height / 2) / 4); }); return { n: r.length, rows: new Set(r).size }; }); // (centres: a link and a button may differ by a few px in height)
        check(act.n >= 3 && act.rows === 1, `Token header: its buttons sit in one row on a 390 px screen (${act.n} buttons, ${act.rows} row(s))`);
        check(over !== null && over <= 1, `Trades list: every column fits a 390 px screen (${over === null ? "no table" : `${over} px cut off`})`);
      }
      // tablets (upright and on their side) and a short laptop window: the trade box is beside the chart, nothing is cut
      // off, and while the trades scroll by either the box or the bar with the price and Buy / Sell is on the screen
      for (const [w, h] of [[820, 1180], [1180, 820], [1366, 700]]) {
        await page.setViewportSize({ width: w, height: h });
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.waitForTimeout(500);
        const [ct, tt] = [await box('section[aria-label="Price chart"]'), await box(".trade-panel")];
        check(!!ct && !!tt && tt.x >= ct.x + ct.width - 1 && Math.abs(tt.y - ct.y) <= 2, `Terminal at ${w} x ${h}: the trade box is beside the chart (chart ends at ${ct ? Math.round(ct.x + ct.width) : "-"}, trade box starts at ${tt ? Math.round(tt.x) : "-"})`);
        const cut = await page.evaluate(() => { const t = document.querySelector('[aria-labelledby="ink-tape"] .overflow-x-auto'); return { page: document.documentElement.scrollWidth - window.innerWidth, tape: t ? t.scrollWidth - t.clientWidth : 0 }; });
        check(cut.page <= 0 && cut.tape <= 1, `Terminal at ${w} x ${h}: nothing is cut off at the side (page ${cut.page} px, trades ${cut.tape} px)`);
        await page.screenshot({ path: `${SHOTS}/terminal-${w}.png` });
        // every tab of every picker is pressed in turn: its words must lie on the white bead, not beside it
        const beads = await page.evaluate(async () => {
          const off = []; let n = 0;
          for (const g of [...document.querySelectorAll(".lq-pick")].reverse()) { // (the token's own first: another order of the list may open another token)
            if (!g.offsetWidth) continue;
            const first = g.querySelector('[aria-pressed="true"]');
            for (const b of [...g.querySelectorAll("button"), ...(first ? [first] : [])]) {
              b.click();
              await new Promise((r) => setTimeout(r, 80));
              await Promise.all(g.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => {})));
              const s = getComputedStyle(g, "::before"), l = g.getBoundingClientRect().left + parseFloat(s.left), r = l + parseFloat(s.width), words = document.createRange();
              words.selectNodeContents(b);
              const t = words.getBoundingClientRect(); n++;
              if (t.left < l + 3 || t.right > r - 3) off.push(`${b.textContent.trim()} ${Math.round(t.left - l)}/${Math.round(r - t.right)}`);
            }
          }
          return { n, off };
        });
        check(beads.n >= 4 && beads.off.length === 0, `Terminal at ${w} x ${h}: a picked tab's words lie on its bead (${beads.n} presses${beads.off.length ? `, off: ${beads.off.join(", ")}` : ""})`);
        const seen = [];
        for (const part of [0.35, 0.7, 1]) {
          await page.evaluate((k) => window.scrollTo(0, (document.documentElement.scrollHeight - window.innerHeight) * k), part);
          await page.waitForTimeout(500);
          seen.push(await page.evaluate(() => { const r = document.getElementById("ink-trade").getBoundingClientRect(); return { box: Math.round((Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0)) / r.height) * 100), bar: !!document.querySelector("[data-ink-dock]"), stays: document.querySelector(".ink-side")?.dataset.stays }; }));
          if (part === 0.7) await page.screenshot({ path: `${SHOTS}/terminal-${w}-down.png` });
        }
        check(seen.every((x) => x.box >= 35 || x.bar), `Terminal at ${w} x ${h}: scrolling through the trades keeps Buy and Sell on the screen (${seen.map((x) => `${x.box}% of the box${x.bar ? " and the bar" : ""}`).join(", then ")}; column held: ${seen[0].stays})`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    const tape = await waitFor(async () => { const n = await page.locator('[aria-labelledby="ink-tape"] tbody tr').count(); return n > 0 ? n : null; }, 60_000, "trades in the terminal").catch(() => 0);
    check(tape > 0, `Terminal: the token's trades are listed (${tape})`);
    {
      // Yours: this wallet's own trades only. Holders: the largest holders, or a plain line while they cannot be read
      await page.locator('[data-ink-tape-tab="yours"]').click();
      const mine = await waitFor(async () => { const r = await page.locator('[aria-labelledby="ink-tape"] tbody tr').allInnerTexts(); return r.length ? r : null; }, 15_000, "own trades").catch(() => []);
      const s4 = `${ME.slice(0, 6)}…${ME.slice(-4)}`.toLowerCase();
      check(mine.length > 0 && mine.every((r) => r.toLowerCase().includes(s4)), `Trades list: Yours shows only this wallet's trades (${mine.length})`);
      await page.locator('[data-ink-tape-tab="holders"]').click();
      const h = await waitFor(async () => { const n = await page.locator("[data-ink-holders] li").count(); const t = await page.locator('[aria-labelledby="ink-tape"]').innerText(); return n > 0 ? `${n} listed` : /could not be read|No wallet holds/.test(t) ? "said plainly that they did not read" : null; }, 15_000, "holders tab").catch(() => "");
      check(!!h, `Trades list: Holders shows the largest holders or says they did not read (${h || "nothing shown"})`);
      {
        // counted from the token's own transfers, not from an explorer: against the balances on the chain
        await rpc("anvil_mine", ["0x4"]); // the count stops three blocks short of the head, and a fork's head only moves with a trade
        const T = token.toLowerCase(), want = async () => {
          const seen = new Set();
          for (const l of await rpc("eth_getLogs", [{ address: token, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"], fromBlock: "0x" + bornBlock.toString(16), toBlock: "latest" }])) for (const x of [1, 2]) seen.add("0x" + l.topics[x].slice(26));
          const list = await Promise.all([...seen].map(async (a) => [a, await bal(token, a)]));
          return new Map(list.filter(([, v]) => v > 0n));
        };
        const truth = await want();
        const pctOf = (a) => Number(((truth.get(a.toLowerCase()) ?? 0n) * 10n ** 9n) / 10n ** 27n) / 1e7;
        const wrong = (x) => !truth.has(x.address.toLowerCase()) || Math.abs(x.pct - pctOf(x.address)) > Math.max(0.0005, pctOf(x.address) * 0.001);
        // (the page's figure is up to 20 s old and served once more while it refreshes: right after the half-sell above it is
        // still the share from before, so the check waits for the refreshed one)
        let last = null;
        const m = await waitFor(async () => {
          const j = await (await fetch(`${BASE}/api/token/${token}/market?chain=ink-mainnet&_=${Date.now()}`)).json();
          if (!j.market || (j.market.unread || []).some((u) => /holder index/.test(u)) || !j.market.topHolders.some((x) => x.address.toLowerCase() === ME.toLowerCase())) return null;
          last = j.market;
          return last.topHolders.some(wrong) ? null : last;
        }, 60_000, "the holder count").catch(() => last);
        const off = (m?.topHolders ?? []).filter(wrong);
        const people = [...truth.keys()].filter((a) => a !== T).length;
        check(!!m && m.holders >= 2 && m.holders <= people && m.holders === Math.max(m.holders, m.topHolders.length) && off.length === 0, `Holders: every wallet listed holds exactly that share on the chain, and the count is whole (${m ? `${m.holders} holders of ${people} addresses with a balance, ${m.topHolders.length} listed, ${off.length} off${off.length ? `: ${off.slice(0, 3).map((x) => `${x.address.slice(0, 8)} ${x.pct} for ${pctOf(x.address)}`).join(", ")}` : ""}` : "not read"})`);
        const board = await waitFor(async () => { const j = await (await fetch(`${BASE}/api/ink-board?_=${Date.now()}`)).json(); const x = j.stats?.[T]; return x && x.holders !== null && x.createdAt ? x : null; }, 60_000, "the board's figures").catch(() => null);
        const bornAt = Number((await pub.getBlock({ blockNumber: bornBlock })).timestamp);
        check(!!board && board.createdAt === bornAt && Math.abs(board.holders - (m?.holders ?? -9)) <= 1, `Holders: the board shows the same count and the block the token was launched in (${board ? `${board.holders} holders, launched ${board.createdAt} for ${bornAt}` : "not read"})`);
      }
      await page.locator('[data-ink-tape-tab="trades"]').click();
    }
    check((await page.getByText("All tokens", { exact: true }).locator("visible=true").count()) === 0 || (await page.viewportSize()).width < 1024, "Terminal: no way-back link inside the terminal on a wide screen");
    // picking another token changes the view without leaving the page
    const fold = page.locator("[data-ink-term-toggle]");
    if ((await fold.isVisible()) && (await fold.getAttribute("aria-expanded")) === "false") await fold.click();
    const other = await page.locator(`[data-ink-term-row]:not([data-ink-term-row="${token.toLowerCase()}"])`).first();
    if (await other.count()) {
      const to = await other.getAttribute("data-ink-term-row");
      await other.click();
      await page.locator(`[data-ink-terminal="${to}"]`).waitFor({ timeout: 30_000 });
      check(page.url().includes(`t=${to}`) && page.url().includes("/ink/terminal"), "Terminal: picking a token switches the view and keeps the address in the link");
    } else log("NOTE Terminal: only one token is listed, so switching tokens was not exercised");
    await shot(page, "terminal");
  });

  // Every token on Ink, not only the ones launched here. The list and what a token's page says are read from the chain
  // itself (INK_MARKET_RPC); the test trades, the prices in the trade box and the trades themselves happen on the fork.
  if (token && process.env.INK_TARGET === "live") await section("All of Ink", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    // The test's node has to ask the real one for all that is older than itself, one or two such questions a second, and
    // whatever comes meanwhile stands in line behind them: the wallet's own trade took ten seconds to land, and its receipt
    // longer. A visitor's page asks nodes that have the past themselves. So here it is read from one, too.
    const forkedAt = Number((await rpc("anvil_nodeInfo", []).catch(() => null))?.forkConfig?.forkBlockNumber ?? 0), asked = [];
    const past = async (route) => {
      const body = route.request().postData() ?? "", t = Date.now();
      let q = null;
      try { q = JSON.parse(body); } catch { /* not one of the page's questions */ }
      if (q?.method !== "eth_getLogs" || !forkedAt || !(Number(q.params?.[0]?.toBlock) <= forkedAt)) return route.fallback();
      // (the last one named is the one with the logs)
      for (const url of new Set([...(process.env.INK_MARKET_RPC ?? "").split(",").reverse(), "https://rpc-qnd.inkonchain.com"].filter(Boolean))) {
        const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(20_000) }).then((x) => (x.ok ? x.text() : null), () => null);
        if (r && !/"error"\s*:/.test(r.slice(0, 300))) { asked.push(Date.now() - t); return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: r }).catch(() => {}); }
      }
      return route.fallback();
    };
    await page.route((u) => u.href.startsWith(RPC), past);
    const api = await waitFor(async () => { const r = await page.request.get(`${BASE}/api/ink-market`, { timeout: 60_000 }).catch(() => null), j = r?.ok() ? await r.json().catch(() => null) : null; return j?.rows?.length ? j : null; }, 120_000, "the list of all tokens").catch(() => null);
    check(!!api && api.rows.length >= 200, `All of Ink: the list holds the tokens of the whole chain (${api ? api.rows.length : "not read"})`);
    // (the packed list of pools ends on the day it was packed: what was launched since has to be found on the chain)
    const young = (api?.rows ?? []).filter((r) => r[8] > Date.now() / 1000 - 86_400).length;
    check(young >= 20, `All of Ink: tokens launched in the last 24 hours are in the list (${young})`);
    // (tokens whose deepest pool stands in the copy of Uniswap's manager that another launch site runs)
    const copied = { WSTRAT: "0x334c5be51a4310dcc55436416edb7e643963f977", INKCELS: "0x856f113a919221191cd95fb684e938674ac48a10", KRAKHEAD: "0x647f0ef18a847cf9ae2084efc2ecb6fb8e41e588", SENTRY: "0x33fff28d963ecd1af7bfcffd271b688a137d46b8" };
    const there = Object.keys(copied).filter((k) => (api?.rows ?? []).some((r) => r[0].toLowerCase() === copied[k]));
    check(there.length >= 1, `All of Ink: tokens that trade in the second pool manager are in the list (${there.join(", ") || "none"})`);
    // (Ink's most traded coins, which others are paid with: until 2026-12-25 the list lost them as soon as it knew what is traded in everything else)
    const big = { kBTC: "0x73e0c0d45e048d25fc26fa3159b0aa04bfa4db98", USDC: "0x2d270e6886d130d724215a266106e6832161eaed", USDT0: "0x0200c29006150606b650577bbe7b6248f58470c1" }, bigRow = (k) => (api?.rows ?? []).find((r) => r[0].toLowerCase() === big[k]);
    check(Object.keys(big).every(bigRow), `All of Ink: bitcoin and the dollars are in the list (${Object.keys(big).map((k) => `${k}: ${!bigRow(k) ? "not there" : bigRow(k)[5] === null ? "its trades are not known yet" : `$${Math.round(bigRow(k)[5]).toLocaleString("en-US")} traded today`}`).join(", ")})`);
    let t0 = Date.now();
    await page.goto(`${BASE}/ink/terminal`, { waitUntil: "commit" });
    const drawn = () => page.locator("[data-ink-term-row]").count();
    const n1 = await waitFor(async () => { const n = await drawn(); return n >= 50 ? n : null; }, 60_000, "the drawn list").catch(() => 0);
    speed("terminal (navigation to the list of every token drawn)", Date.now() - t0);
    await page.locator("[data-ink-term-list]").evaluate((e) => { e.scrollTop = e.scrollHeight; });
    const n2 = await waitFor(async () => { const n = await drawn(); return n > n1 ? n : null; }, 15_000, "more of the list").catch(() => 0);
    check(n1 >= 50 && n2 > n1, `All of Ink: the terminal lists them and draws more as the list is scrolled (${n1}, then ${n2})`);
    const row = (a) => page.locator(`[data-ink-term-row="${a}"]`), find = page.locator("[data-ink-term-search]");
    const none = await page.locator("[data-ink-term-list]").evaluate((e) => [...e.querySelectorAll("[data-ink-term-row]")].filter((r) => /Market cap -/.test(r.textContent)).length);
    // (a cap of more than ten thousand times the money in the pools is not shown: four tokens on 2026-12-23)
    check(none <= 10, `All of Ink: the listed tokens have a market cap (${none} without one)`);
    const wild = (api?.rows ?? []).filter((r) => r[6] !== null && r[7] !== null && r[6] > 10_000 * Math.max(r[7], 1)).map((r) => r[1]);
    check(!wild.length, `All of Ink: no market cap that the pools could never pay (${wild.join(", ") || "none"})`);
    await shot(page, "terminal-all");

    // found by name, opened, tested, bought in one step, sold in three and then in one, by whatever way it takes: a pool
    // with ETH, two pools through a dollar coin, two through another token of Ink, a pair of InkySwap's
    const OUT = [
      { a: "0x48041f42f403dbb5def3da39f03f444fdf89c3b2", q: "inku", what: "a pool with ETH" },
      { a: "0xcf010ba185fd6ee6027b141e2c32614d673f8258", q: "hookit", what: "through a dollar coin" },
      { a: "0x3d4acf666c0f6b4a2d1cc1b3e63375ab4bc52138", q: "0x3d4acf666c0f6b4a2d1cc1b3e63375ab4bc52138", what: "through another token" },
      { a: "0xd642b49d10cc6e1bc1c6945725667c35e0875f22", q: "purple", what: "a pair on InkySwap" },
    ], CALAMARI = "0x88b60d8d91457c297d50f3739481db10c9097e5c"; // (its router: a second house with Uniswap v4's program, lib/inkpad/swap/houses.ts)
    // the fifth: a token whose only fair way is a pool of that house. First $IINK, whose pools at Uniswap keep 85 and 89% of every trade
    // (2026-12-24); then others, should it have found a fair pool elsewhere by now. (keeps: what the pools of a way keep, in %)
    const IINK = "0x9e46c3be1376edf31ddc2a4141b264731c2f6683", waysOf = async (a) => (await page.request.get(`${BASE}/api/ink-market/${a}`, { timeout: 60_000 }).then((r) => r.json(), () => null))?.ways ?? [];
    const keeps = (w) => Math.max(0, ...(w.hops ?? []).map((h) => (h.key?.fee > 1_000_000 ? 0 : h.key?.fee ?? 0))) / 10_000;
    for (const [a, q] of [[IINK, "iink"], ["0x2e95c65e87b4d1dbc48ab0f640f043e3791c1886", "prink"], ["0x33bd4905d53472c0dccfbc0f04665537127e9250", "hornet"], ["0x4b65b6b74ab65e736714e77084f7a32df04ac80d", "yew"], ["0xd2041d0186daa6d7f0452b53e2b0fc4f3daaa857", "squid"], ["0x856f113a919221191cd95fb684e938674ac48a10", "inkcels"]]) {
      const w = await waysOf(a);
      if (w.some((x) => x.house === "calamari") && w.every((x) => x.house === "calamari" || keeps(x) > 10)) { OUT.push({ a, q, what: "a pool on Calamari" }); break; }
    }
    check(OUT.length === 5, `All of Ink: there is a token whose only fair way is a pool on Calamari ($${(OUT[4]?.q ?? "none").toUpperCase()})`);
    // the sixth: a launch that nobody has bought yet. Nothing stands at its present price, and until 2026-12-25 the page said that no exchange
    // had a pool for it. (Launches of that day and the day before, from seven launch sites: the first that still waits for its first buy)
    for (const a of ["0x7127f6486a042089cc81331ef6905d9f863963f8", "0xff1a470a25d368d9655217ad03e3e7f6964190ac", "0x736589d25d9a996cfa4cfbed09474b8243e1b738", "0x6f3c9ed8c14908f19200a1b2ce1f23d306617918", "0x7bc85e9a94c04154c9483aa265d9297768e1da14", "0x5dc4da99adb12f05557dda7cdd8e1f0baa080309", "0xf39bff43eb161e4986f3a29bec662b993f3000a1", "0x9f8cf49f19c48bdd84449b75b9a72fe136208739", "0xfda24815757f885f6e3a13a59c841477ec09ca04", "0xe7b3437c4f76d5e2c05e0aeed7306a0f098afbc6", "0x1258ad61d3f5d5ae1b07b5b46a1832d5a3887013", "0xdd9ca537b63122be3fe4b35c0cb8d6c5a5231bb9"]) {
      const m = await page.request.get(`${BASE}/api/ink-market/${a}`, { timeout: 60_000 }).then((r) => r.json(), () => null);
      if (m?.row && m.row[3] === null && m.markets?.length === 1 && m.markets[0].depth === 0) { OUT.push({ a, q: a, what: "a launch nobody has bought", fresh: true, ways: m.ways?.length ?? 0 }); break; }
    }
    check(OUT.length === 6 && OUT[5].ways === 1, `All of Ink: a launch that nobody has bought yet has a way to its pool (${OUT[5] ? `${OUT[5].a}: ${OUT[5].ways}` : "all twelve that this test knows have been bought by now: name newer ones"})`);
    // (the test presses a few hundredths of a second after typing. A trade that moves the price a lot is not sent then, before the
    // page had a figure for it: it is shown, and goes out on the next press)
    const through = async (side, done, what, wait) => {
      const word = side === "buy" ? "Buy" : "Sell", first = page.getByText(new RegExp(`(?:moves the price a lot, so nothing was sent yet\\. Check what you get, then press ${word} again|would lose a lot, so nothing was sent yet\\. Look at what you get, then press ${word} anyway)`));
      const away = page.getByText("Ink could not be reached just now. Nothing was sent. Try again.");
      for (let again = 0; ; again++) {
        await waitFor(async () => (await done()) || (await first.count()) > 0 || (again < 2 && (await away.count()) > 0), 120_000, wait);
        if (await done()) return;
        if (await first.count()) break;
        log(`NOTE All of Ink: ${what}: the test's Ink did not answer at the press; the page said so and sent nothing (${await asksOf(page)} asked), and is pressed again`);
        await page.locator(side === "buy" ? "button.btn-lg.btn-primary" : "button.btn-lg.btn-danger").last().click();
        clickedAt = Date.now();
        await page.waitForTimeout(1_000);
      }
      check((await asksOf(page)) === 0, `All of Ink: ${what} that moves the price a lot, pressed before its figure was there, is shown and not sent`);
      await page.waitForTimeout(900);
      await page.locator(side === "buy" ? "button.btn-lg.btn-primary" : "button.btn-lg.btn-danger").last().click();
      clickedAt = Date.now();
      await waitFor(done, 120_000, wait);
    };
    const feePurse = async () => (siteFee ? pub.getBalance({ address: siteFee.to }) : 0n), feeToken = async () => (siteFee ? bal(WETH, siteFee.to) : 0n);
    for (const [i, o] of OUT.entries()) await section(`All of Ink, ${o.q.startsWith("0x") ? "an address typed" : o.q}`, async () => {
      if (!page.url().includes("/ink/terminal")) await page.goto(`${BASE}/ink/terminal`, { waitUntil: "domcontentloaded" });
      await find.fill(o.q);
      await row(o.a).waitFor({ state: "visible", timeout: 60_000 });
      t0 = Date.now();
      await row(o.a).click();
      await page.locator(`[data-ink-terminal="${o.a}"] [data-ink-any]`).waitFor({ timeout: 60_000 });
      await find.fill("");
      await amount().waitFor({ timeout: 90_000 });
      const tested = await waitFor(async () => { const t = await page.locator('section[aria-label="Market"]').innerText(); return (/([\d.]+)% came back/.exec(t) || /(Refused)/.exec(t) || [])[1] ?? null; }, 90_000, "the test trade").catch(() => "-");
      speed(`${o.what}: a token picked to its test trade played through`, Date.now() - t0);
      check(Number(tested) > 50, `All of Ink: ${o.what}: a small buy and its sale were tested before anything is offered (${tested}% came back)`);
      const head = (await page.locator("[data-ink-token]").first().innerText()).replace(/\s+/g, " ");
      check(/Launched elsewhere/.test(head) && /\$[\d.]/.test(head.split("Market cap")[0]) === !o.fresh, `All of Ink: ${o.what}: ${o.fresh ? "no price is shown that nobody has paid" : "its price is shown"}, and that it was launched elsewhere ("${head.slice(0, 90)}")`);
      if (i === 0) { // (up to six buttons: address, explorer, wallet, website, X, Telegram)
        const was = page.viewportSize(), seen = [];
        for (const width of [640, 768, 820, 1024, 1180, 1280, 1366, 1440, 1536, 1920]) {
          await page.setViewportSize({ width, height: 900 });
          seen.push([width, ...await page.evaluate(() => { const r = [...document.querySelectorAll("[data-ink-actions] > *")].map((e) => { const b = e.getBoundingClientRect(); return Math.round((b.top + b.height / 2) / 4); }); return [r.length, new Set(r).size]; })]);
        }
        await page.setViewportSize(was);
        check(seen.every(([, n, lines]) => n >= 3 && lines === 1), `Token header: its buttons keep to one row on tablets, laptops and wide screens (${seen.map(([w, n, lines]) => `${w}: ${n} in ${lines}`).join(", ")})`);
      }
      const rows = () => page.locator('[aria-labelledby="ink-tape"] tbody tr').count();
      if (i === 0) { const past = await waitFor(async () => { const n = await rows(); return n >= 5 ? n : null; }, 120_000, "earlier trades").catch(() => 0); check(past >= 5, `All of Ink: trades from before are listed, read back from the chain (${past})`); await shot(page, "terminal-any"); }
      const s4 = `${ME.slice(0, 6)}…${ME.slice(-4)}`.toLowerCase();
      const mine = async (side) => (await page.locator('[aria-labelledby="ink-tape"] tbody tr').allInnerTexts()).filter((r) => r.toLowerCase().includes(s4) && r.toLowerCase().includes(side)).length;
      let held = await bal(o.a, ME);
      const fees = await feePurse(), tokenForm = await feeToken();
      await zeroAsks(page);
      await trade("buy", "0.01", `buy, ${o.what}`);
      const had = held;
      await through("buy", async () => (await bal(o.a, ME)) > had, `${o.what}: a buy`, `${o.q} bought`);
      await landed(`buy, ${o.what}`);
      const at = Date.now(), listed = await waitFor(async () => ((await mine("buy")) > 0 ? true : null), 15_000, "the own buy").catch(() => false);
      check(listed && Date.now() - at <= 3_000, `All of Ink: ${o.what}: the own buy stands in the list ${listed ? `${Date.now() - at} ms after it landed` : "not within 15 s"} (limit 3,000 ms)`);
      if (o.fresh) { const priced = await waitFor(async () => (/\$[\d.]/.test((await page.locator("[data-ink-token]").first().innerText()).replace(/\s+/g, " ")) ? true : null), 15_000, "its first price").catch(() => false); check(priced, `All of Ink: ${o.what}: after the first buy it has a price`); await shot(page, "terminal-first-buy"); }
      const own = await lastOwn(), asked = await asksOf(page);
      check(asked === 1 && !!own?.ok, `All of Ink: ${o.what}: a buy asks the wallet once (${asked} asked, sent to ${own?.to ?? "-"})`);
      // (the small exchanges' own routers have no place for a site's fee)
      const byUni = own?.to === UNI || own?.to === CALAMARI, due = byUni && siteFee ? (parseEther("0.01") * siteFee.bps) / 10_000n : 0n, paid = (await feePurse()) - fees;
      check(o.what !== "a pool on Calamari" || own?.to === CALAMARI, `All of Ink: ${o.what}: the buy goes to ${o.what === "a pool on Calamari" ? "that house's own router" : "the router of its pool"} (${own?.to ?? "-"})`);
      check(!!own && paid === due, `All of Ink: ${o.what}: ${byUni ? "the site's fee goes to its wallet, to the last unit" : "no site fee is taken"} (${paid} wei of ${due})`);
      for (const round of [1, 2]) {
        held = await bal(o.a, ME);
        const from = BigInt(await rpc("eth_blockNumber")), eth = await pub.getBalance({ address: ME }), dec = Number(await pub.readContract({ address: o.a, abi: parseAbi(["function decimals() view returns (uint8)"]), functionName: "decimals" }));
        await listen(page, "Sell $");
        await trade("sell", (Number(held / 10n ** BigInt(Math.max(0, dec - 6))) / 10 ** Math.min(6, dec) / 3).toFixed(4), `sell ${round}, ${o.what}`);
        const before = held;
        await through("sell", async () => (await bal(o.a, ME)) < before, `${o.what}: sale ${round}`, `${o.q} sold`);
        await landed(`sell ${round}, ${o.what}`);
        await page.waitForTimeout(1_200);
        const h = await heard(page), toll = await tollSince(from), got = (await pub.getBalance({ address: ME })) - eth + toll;
        check(got > 0n && toll > 0n && (await bal(WETH, ME)) === 0n, `All of Ink: ${o.what}: sale ${round} brings plain ETH (${Number(got) / 1e18} ETH, and the network took ${Number(toll) / 1e18}; wrapped ETH left: ${await bal(WETH, ME)})`);
        // (a small exchange's own router is allowed exactly what is sold, each time)
        check(round === 1 ? h.n <= 2 && h.n >= 1 : h.n === (byUni ? 1 : 2), `All of Ink: ${o.what}: sale ${round} asks the wallet ${h.n} time(s) (${h.asks.join(", ")})`);
      }
      check((await feeToken()) === tokenForm, `All of Ink: ${o.what}: the site's fee came as plain ETH, none of it wrapped`);
    });
    await section("All of Ink, a larger sale that is refused", async () => {
      // A token can let the sale of a few dollars through, which is all that the page's first test sees, and refuse a larger one. None that is
      // known on Ink does so: here the node's answer about the larger one is turned into a no. All else is as it is
      const node = (u) => u.href.startsWith(RPC); let turned = 0, small = 0;
      const strict = async (r) => {
        let q = null;
        try { q = JSON.parse(r.request().postData() ?? ""); } catch { /* no question */ }
        const blocks = q?.method === "eth_simulateV1" ? q.params?.[0]?.blockStateCalls : null, paid = blocks?.length > 1 ? blocks[0].calls.reduce((n, c) => n + BigInt(c.value ?? 0), 0n) : 0n;
        if (paid < parseEther("0.02")) { if (paid > 0n) small++; return r.fallback(); }
        const res = await r.fetch(), j = await res.json(), sale = j.result?.at(-1)?.calls?.at(-5);
        if (sale) { turned++; Object.assign(sale, { status: "0x0", returnData: "0x", error: { code: 3, message: "execution reverted" } }); }
        return r.fulfill({ response: res, json: j });
      };
      await page.route(node, strict);
      try {
        await page.goto(`${BASE}/ink/token/${OUT[0].a}`, { waitUntil: "domcontentloaded" });
        await amount().waitFor({ timeout: 90_000 });
        await zeroAsks(page);
        await amount().fill("0.05");
        const why = await waitFor(async () => { const l = page.locator('[data-ink-loss="stop"]'); return (await l.count()) ? (await l.first().innerText()).replace(/\s+/g, " ").trim() : null; }, 60_000, "the word about the larger sale").catch(() => "nothing");
        const go = page.locator("button[data-ink-trade-go]").last(), shut = (await go.count()) > 0 && !(await go.isEnabled());
        check(why === "This buy is blocked: the sale of what it brings was refused in a test. Buy less." && shut && (await asksOf(page)) === 0, `All of Ink: a token that refuses the sale of a larger amount: such a buy is not sent ("${why}", ${turned} answers turned, ${await asksOf(page)} asked)`);
        await shot(page, "token-large-sale");
        await amount().fill("0.01");
        const open = await waitFor(async () => ((await page.locator("[data-ink-loss]").count()) === 0 && (await page.locator('#trade-panel[data-priced="yes"]').count()) > 0 && (await go.isEnabled()) ? true : null), 30_000, "a smaller amount").catch(() => false);
        check(open, `All of Ink: and a small one can still be bought (${small} small tests went through)`);
        await amount().fill("");
      } finally { await page.unroute(node, strict).catch(() => {}); }
    });
    await section("All of Ink, from the home page's search", async () => {
      // the home page lists what was launched here: a search that finds nothing there goes on in the terminal, word and all
      await page.goto(`${BASE}/ink`, { waitUntil: "domcontentloaded" });
      await page.locator("[data-ink-board] input").first().fill(OUT[1].q);
      await page.locator("[data-ink-elsewhere] a").click({ timeout: 30_000 });
      await page.waitForURL((u) => u.pathname.endsWith("/ink/terminal") && u.searchParams.get("q") === OUT[1].q, { timeout: 30_000 });
      const there = await row(OUT[1].a).waitFor({ state: "visible", timeout: 60_000 }).then(() => true, () => false);
      check(there && (await find.inputValue()) === OUT[1].q, `All of Ink: a search that finds nothing on the home page goes on in the terminal ("${await find.inputValue()}", ${there ? "found" : "not found"})`);
    });
    await section("All of Ink, what cannot be traded", async () => {
      // Their pools take trades only from their own launch site: shown with the price, and no Buy button that would fail. (Anybody can open an
      // ordinary pool for such a token, and then it can be traded here, as $GLUMBO since 2026-12-25: so there are several to try)
      const THERE = ["0x00f12def20382852fb7b7cc15966e07b99fc438c", "0xbc5a98efaf45ee2b77670837a01ab89a466be76b", "0xcfad0ebdb103e5f828ad4827d91731bc959e72ef", "0x60e4ff120994500e03472da36c23d1463ee7f71f"]; let said = "";
      for (const G of THERE) {
        await page.goto(`${BASE}/ink/terminal?t=${G}`, { waitUntil: "domcontentloaded" });
        await page.locator(`[data-ink-terminal="${G}"] [data-ink-any]`).waitFor({ timeout: 60_000 });
        said = await waitFor(async () => { const l = page.locator("[data-ink-no-trade], [data-ink-closed]"); return (await l.count()) ? (await l.first().innerText()).replace(/\s+/g, " ") : (await page.getByText(/[\d.]+% came back/).count()) ? "it can be traded here now" : null; }, 90_000, "the word that it cannot be traded").catch(() => "");
        if (said !== "it can be traded here now") break;
      }
      check(/only takes trades from its own launch site|cannot be (bought|traded)/.test(said), `All of Ink: a token whose pool refuses other sites says so and offers no buy ("${said.slice(0, 120)}")`);
      await shot(page, "terminal-no-trade");
      // Tokens that led the list by volume on 2026-12-24 and 25 and pay back a thousandth of what is paid for them: they stand at its end,
      // say so, and cannot be bought. (The server tries the forty that are traded most. Sooner or later the makers of those known by name take the
      // money out and they are gone: then the others that the server has marked by itself are looked at, and the page's own test trade must agree)
      const TRAPS = ["0x93bee34ba77eae7fec44c12d22691a3a3fb1f3b6", "0x5b478f809ffc541c6709baaa54bc71586fd3d540", "0x3f2e63ec31881e86839e38d8135acf6ff49d64dc", "0xfbc256c9fbbe78a9b788c7796be192bb93dd8ab1", "0x321c7ebad5730981235cca5ae6c92c414798487a"]; let list = [];
      const marks = async () => { list = (await page.request.get(`${BASE}/api/ink-market`, { timeout: 60_000 }).then((r) => r.json(), () => null))?.rows ?? list; const l = list.filter((r) => typeof r[11] === "number").map((r) => r[0].toLowerCase()); return [...TRAPS.filter((a) => l.includes(a)), ...l.filter((a) => !TRAPS.includes(a))]; };
      const known = await waitFor(async () => { const l = await marks(); if (!l.length) await page.waitForTimeout(5_000); return l.length ? l : null; }, 200_000, "the server's own test trades").catch(() => []);
      const busiest = [...list].sort((a, b) => (b[5] ?? -1) - (a[5] ?? -1)).slice(0, 40).map((r) => r[0].toLowerCase()), due = TRAPS.filter((a) => busiest.includes(a)).length;
      if (!due && !known.length) log(`NOTE All of Ink: none of the ${TRAPS.length} tokens that are known not to sell again is among the forty busiest now, and none is marked: not looked for`);
      else check(due ? known.some((a) => TRAPS.includes(a)) : known.length >= 1, `All of Ink: the server's own test trades find the tokens that cannot be sold again (${known.length} marked, ${due} of ${TRAPS.length} known by name among the forty busiest)`);
      if (known.length) {
        await page.goto(`${BASE}/ink/terminal`, { waitUntil: "domcontentloaded" });
        await waitFor(drawn, 60_000, "the drawn list");
        const top = await page.locator("[data-ink-term-row]").evaluateAll((l) => l.slice(0, 40).filter((e) => e.querySelector("[data-ink-trap]")).length);
        await find.fill(known[0]); await row(known[0]).waitFor({ state: "visible", timeout: 60_000 });
        const mark = (await row(known[0]).locator("[data-ink-trap]").first().innerText({ timeout: 15_000 }).catch(() => "no mark")).trim();
        check(top === 0 && /^Sells for (nothing|[\d.]+%)$/.test(mark), `All of Ink: none of them stands among the first forty, and the list says what a sale brings ("${mark}", ${top} at the top)`);
        await shot(page, "terminal-trap");
        await page.goto(`${BASE}/ink/token/${known[0]}`, { waitUntil: "domcontentloaded" });
        const why = await waitFor(async () => { const l = page.locator("[data-ink-closed], [data-ink-no-trade]"); return (await l.count()) ? (await l.first().innerText()).replace(/\s+/g, " ").trim() : null; }, 90_000, "the word that it cannot be bought").catch(() => "");
        const go = page.locator("button[data-ink-trade-go]").last(), open = (await go.count()) > 0 && (await go.isEnabled()), says = (await go.count()) ? (await go.innerText()).trim() : "no button";
        check(why.length > 20 && !open, `All of Ink: such a token cannot be bought ("${why.slice(0, 200)}", button "${says}")`);
        await shot(page, "token-trap");
      }
      // The token of 2026-12-24, whose only pools at Uniswap keep 85 and 89% of every trade: it is traded in its real pool now, and by
      // none of those two
      {
        const ways = await waysOf(IINK);
        if (!ways.some((w) => w.house === "calamari")) log(`NOTE All of Ink: $IINK has no pool on Calamari any more (${ways.map((w) => `${keeps(w)}%`).join(", ") || "no way at all"}): not looked at`);
        else {
          await page.goto(`${BASE}/ink/token/${IINK}`, { waitUntil: "domcontentloaded" });
          const came = await waitFor(async () => { const t = await page.locator('section[aria-label="Market"]').innerText(); return (/([\d.]+)% came back/.exec(t) || /(Refused)/.exec(t) || [])[1] ?? null; }, 90_000, "the test trade").catch(() => "-");
          check(Number(came) > 80 && (await page.locator("[data-ink-closed]").count()) === 0, `All of Ink: the token with the two pools that keep the money is traded in its real one (${came}% came back; its ways keep ${ways.map((w) => `${keeps(w)}%`).join(", ")})`);
          await shot(page, "token-real-pool");
        }
      }
      // an address that is no token at all
      const none = `0x${"12".repeat(20)}`;
      await page.goto(`${BASE}/ink/token/${none}`, { waitUntil: "domcontentloaded" });
      check(await page.getByText("There is no token at this address.").waitFor({ timeout: 60_000 }).then(() => true, () => false), "All of Ink: an address without a token says so");
      // and a token's own page (not inside the terminal)
      await page.goto(`${BASE}/ink/token/${OUT[1].a}`, { waitUntil: "domcontentloaded" });
      await page.locator(`[data-ink-token] canvas`).first().waitFor({ timeout: 60_000 });
      check((await page.locator("[data-ink-any]").count()) === 1 && (await page.title()).includes("HKT"), `All of Ink: a token from elsewhere has a page of its own ("${await page.title()}")`);
      await shot(page, "token-any");
    });
    log(`NOTE All of Ink: the fork stands on block ${forkedAt}; ${asked.length} questions about the past went to a real node (the slowest ${Math.max(0, ...asked)} ms)`);
    await page.unroute((u) => u.href.startsWith(RPC)).catch(() => {});
    await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
  });

  // what a first visit costs on a slow phone line (1.6 Mbps down, 150 ms), and what one page change inside the app costs.
  // Figures only, compared from run to run: a CI machine's times are not a phone's, the bytes are the same everywhere.
  await section("Weight", async () => {
    for (const [name, path] of [["home", "/ink"], ["terminal", "/ink/terminal"], ...(token ? [["token", `/ink/token/${token}`]] : [])]) {
      const c = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      try {
        const pg = await c.newPage();
        const cdp = await c.newCDPSession(pg);
        const kind = new Map(), bytes = {}, letters = new Set();
        let rsc = 0;
        await cdp.send("Network.enable");
        await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: 1_600_000 / 8, uploadThroughput: 750_000 / 8 });
        cdp.on("Network.responseReceived", (e) => kind.set(e.requestId, [e.type, e.response.url]));
        cdp.on("Network.loadingFinished", (e) => { const [t, u] = kind.get(e.requestId) || ["Other", ""]; if (/[?&]_rsc=/.test(u)) rsc += e.encodedDataLength; if (t === "Font") letters.add(u); bytes[t] = (bytes[t] || 0) + e.encodedDataLength; });
        await pg.addInitScript(() => { window.__lcp = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true }); });
        // (when every letter of the home page's heading has fallen into its place)
        if (name === "home") await pg.addInitScript(() => {
          window.__stands = 0;
          const look = () => {
            const l = [...document.querySelectorAll("h1 [data-l]")];
            if (l.length && l.every((e) => { const c = getComputedStyle(e); return c.opacity === "1" && /^(none|matrix\(1, 0, 0, 1, 0, 0\))$/.test(c.transform); })) window.__stands = Math.round(performance.now()); else requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        });
        await pg.goto(`${BASE}${path}`, { waitUntil: "load", timeout: 60_000 });
        await pg.waitForTimeout(3000);
        const m = await pg.evaluate(() => ({ fcp: Math.round(performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? -1), lcp: Math.round(window.__lcp) }));
        const kb = (n) => Math.round((n || 0) / 1024);
        log(`WEIGHT ${name}: first paint ${m.fcp} ms, largest paint ${m.lcp} ms; page ${kb(bytes.Document)} KB, styles ${kb(bytes.Stylesheet)} KB, scripts ${kb(bytes.Script)} KB, fonts ${kb(bytes.Font)} KB, images ${kb(bytes.Image)} KB`);
        check(m.fcp > 0 && m.fcp < 8_000, `Weight ${name}: something is on screen within 8 s on a slow phone line (${m.fcp} ms)`);
        if (name === "home") {
          const stands = await pg.evaluate(() => window.__stands);
          check(stands > 0 && stands - m.fcp < 3_000, `Weight home: every letter of its heading stands within 3 s of the first paint (${stands ? `${stands - m.fcp} ms` : "never"})`);
        }
        check(letters.size === 1 && kb(bytes.Font) < 75, `Weight ${name}: one font file, and a small one (${letters.size}, ${kb(bytes.Font)} KB)`);
        // the page's own first questions leave while its scripts are still on their way, and each of them once
        const asked = await pg.evaluate(() => { const all = performance.getEntriesByType("resource"), api = all.filter((e) => /\/api\//.test(e.name) && e.initiatorType === "fetch"); return { done: Math.round(Math.max(0, ...all.filter((e) => /\.js(\?|$)/.test(e.name)).map((e) => e.responseEnd))), first: api.slice(0, 5).map((e) => [e.name.replace(/^.*?\/api\//, "").replace(/\?.*$/, "").replace(/0x[0-9a-fA-F]{30,}/, "0x…"), Math.round(e.startTime), e.name]) }; });
        const own = asked.first.filter(([, at]) => at < asked.done), twice = asked.first.filter(([, at, u], i) => asked.first.slice(0, i).some(([, b, v]) => v === u && at - b < 3_000));
        check(own.length >= 2 && !twice.length, `Weight ${name}: its first questions leave before its scripts are here, each once (${asked.first.map(([n, at]) => `${n} ${at} ms`).join(", ") || "none"}; the last script came at ${asked.done} ms)`);
        if (name === "home") {
          rsc = 0;
          const t0 = Date.now();
          await pg.locator('[data-ink-tabbar] a[href$="/ink/launch"]').click();
          await pg.waitForURL(/\/ink\/launch/, { timeout: 30_000 });
          const ms = Date.now() - t0;
          await pg.waitForTimeout(1500);
          log(`WEIGHT page change (home to Launch): ${ms} ms, ${kb(rsc)} KB of page data`);
        }
      } finally { await c.close(); }
    }
  });

  // A page stands there, on a slow line for seconds, before its scripts are in. What is typed into it meanwhile stays, and the
  // form knows of it (a number in plain form, though the phone's pad gave a comma).
  // A page whose own scripts come, but not a part of it that is fetched after them (the chart, the trade box, the wallet's
  // window). Without a line the part waits for one. A file that is gone (a new version of the site is out) has the page load
  // itself anew once, and not while it is being used; what stands there meanwhile is INK Launcher's own page in its own frame.
  if (token) await section("A part that does not come", async () => {
    const what = "A part that does not come";
    // (`look`: whether the test itself looks into the page. Each such look counts as a press there: Playwright asks a page with
    // `userGesture`, and the browser takes the page as used from then on)
    const open = async (path, line = true, look = true) => {
      const at = `${BASE}${path}`, named = [...new Set((await (await fetch(at)).text()).match(/\/_next\/static\/[^"'\\ )]+?\.js/g))];
      const c = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 }), pg = await c.newPage(), v = { c, pg, shut: true, line, pages: 0, refused: 0, last: 0, crash: pg.locator("[data-ink-crash]") };
      pg.on("request", (r) => { if (r.isNavigationRequest() && r.frame() === pg.mainFrame()) v.pages++; });
      await pg.route((u) => u.pathname.endsWith("/api/health"), (r) => (v.line ? r.continue() : r.abort()));
      await pg.route((u) => u.pathname.includes("/_next/static/") && u.pathname.endsWith(".js"), (r) => {
        const { pathname } = new URL(r.request().url());
        if (!v.shut || named.some((n) => pathname.endsWith(n))) return r.continue();
        v.refused++; v.last = Date.now();
        return r.abort();
      });
      await pg.goto(at, { waitUntil: "domcontentloaded" });
      if (!look) return v;
      // (a press before React has taken the page over is an ordinary link's)
      await pg.waitForFunction(() => { const a = document.querySelector("[data-ink-tabbar] a"); return !!a && Object.keys(a).some((k) => k.startsWith("__reactProps")); }, null, { timeout: 60_000 });
      return v;
    };
    const broke = (v) => v.crash.waitFor({ timeout: 60_000 }).catch(async (e) => { throw new Error(`${e.message.split("\n")[0]} (${v.refused} files refused; the page said: ${(await v.pg.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 300)})`); });
    const frame = (pg) => pg.evaluate(() => ({ look: document.documentElement.hasAttribute("data-inkpad"), bar: !!document.querySelector("[data-ink-tabbar]"), head: !!document.querySelector("[data-ink-nav]"), title: document.querySelector("[data-ink-crash] h1")?.textContent, inside: document.documentElement.scrollWidth <= innerWidth }));
    const box = (pg) => pg.locator("#trade-amount").waitFor({ state: "attached", timeout: 60_000 }).then(() => true, () => false);

    // the line is gone for a moment, just as the parts are asked for
    const l = await open(`/ink/token/${token}`, false);
    await waitFor(async () => l.refused >= 2, 30_000, "a part to be asked for");
    await l.pg.waitForTimeout(3_000);
    const held = (await l.crash.count()) === 0 && (await l.pg.locator("#trade-amount").count()) === 0;
    l.shut = false; l.line = true;
    const back = Date.now();
    check((await box(l.pg)) && held && l.pages === 1, `${what}: without a line it is waited for, and stands there ${Date.now() - back} ms after the line is back (${l.refused} files refused, ${l.pages} time loaded)`);
    await l.c.close();

    // gone for good, on a page that nobody has touched: watched by what it asks for alone, until it has long stopped asking
    const v = await open(`/ink/token/${token}`, true, false);
    await waitFor(async () => v.pages >= 2, 60_000, "the page to load itself anew");
    const before = v.refused;
    await waitFor(async () => v.refused > before && Date.now() - v.last > 10_000, 90_000, "the page to stop asking for what is gone");
    const alone = v.pages;
    await broke(v);
    await v.pg.waitForTimeout(1_000);
    const f = await frame(v.pg);
    check(alone === 2 && v.pages === 2 && (await v.crash.count()) === 1, `${what}: the page loads itself anew once and then stands still (${v.pages} times loaded, ${v.refused} files refused)`);
    check(f.look && f.bar && f.head && f.inside && /This page did not load\./.test(f.title), `${what}: the header, the tab bar and the look stay ("${f.title}", ${JSON.stringify(f)})`);
    await v.pg.screenshot({ path: `${SHOTS}/crash-mobile.png` });
    v.shut = false;
    await v.pg.locator("[data-ink-crash-again]").tap();
    check((await box(v.pg)) && (await v.crash.count()) === 0, `${what}: one press loads the whole page, trade box and all`);
    await v.c.close();

    // on the way to another page, by a press: not loaded anew by itself
    const w = await open("/ink");
    await w.pg.locator("[data-ink-tabbar]").getByRole("link", { name: "Launch" }).tap();
    await broke(w);
    await w.pg.waitForTimeout(4_000);
    const g = await frame(w.pg), said = (await w.crash.innerText()).replace(/\s+/g, " ");
    check(w.pages === 1 && g.look && g.bar && g.head, `${what}: a page in use is not loaded anew by itself (${w.pages} time loaded, "${said}")`);
    check(/Check your wallet first/.test(said) && !/Nothing was sent/i.test(said), `${what}: it claims nothing about the wallet and says where to look`);
    w.shut = false;
    await w.pg.locator("[data-ink-crash-again]").tap();
    check(await w.pg.locator("[data-ink-launch-page]").first().waitFor({ timeout: 60_000 }).then(() => true, () => false) && w.pg.url().includes("/ink/launch"), `${what}: one press brings the page that was wanted (${w.pg.url()})`);
    await w.c.close();

    // the wallet's window, which stands outside every page
    const x = await open("/ink"), coming = x.pg.locator("[data-ink-wallet-coming]"), connect = x.pg.locator("[data-ink-wallet] button:visible").first();
    await connect.tap();
    const first = await coming.getAttribute("data-ink-wallet-coming", { timeout: 30_000 }).catch(() => "");
    await x.pg.locator('[data-ink-wallet-coming="gone"]').waitFor({ timeout: 30_000 });
    const h = await frame(x.pg);
    check(first === "wait" && h.look && h.bar && h.head && (await x.crash.count()) === 0 && x.pages === 1, `${what}: the wallet window says so, and the page behind it stands (${first}, ${JSON.stringify(h)})`);
    await x.pg.waitForTimeout(500);
    await x.pg.screenshot({ path: `${SHOTS}/wallet-gone-mobile.png` });
    await x.pg.getByRole("button", { name: "Close", exact: true }).tap();
    x.shut = false;
    await connect.tap();
    check(await x.pg.locator('[data-ink-wallet-sheet="connect"] [role="dialog"]').waitFor({ timeout: 30_000 }).then(() => true, () => false), `${what}: the next press on "Connect wallet" opens it`);
    await x.c.close();

    // Pages of INK's that lean on nothing: in the place of the outermost frame when that broke (the providers in the root layout); of the
    // frame round INK's pages; of INK's crash page, when it cannot be drawn either (an error it cannot read); and for an address outside
    // the app. The first three are broken on purpose, by what each writes on <html> first; the next load finds everything whole again.
    for (const [which, how, kind] of [["the outermost frame broken", "root", "last"], ["the frame round INK's pages broken", "frame", "crash"], ["that frame and INK's crash page broken", "crash", "last"], ["an address outside the app", "lost", "lost"]]) {
      const c = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }), pg = await c.newPage();
      if (how !== "lost") await pg.addInitScript((how) => {
        if (sessionStorage.getItem("whole")) return;
        const e = new Error("broken on purpose, by the test"), no = () => { throw e; };
        if (how === "crash") Object.defineProperty(e, "message", { get() { throw new Error("nor can it be read, by the test"); } });
        if (how === "root") { const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "dataset"); Object.defineProperty(HTMLElement.prototype, "dataset", { ...d, get() { return this === document.documentElement ? new Proxy(d.get.call(this), { set: (o, k, v) => (k === "theme" ? no() : Reflect.set(o, k, v)) }) : d.get.call(this); } }); }
        else { const set = Element.prototype.setAttribute; Element.prototype.setAttribute = function (k, v) { if (k === "data-inkpad" && this === document.documentElement) no(); return set.call(this, k, v); }; }
      }, how);
      await pg.goto(how === "lost" ? new URL("/nope.b", BASE).href : `${BASE}/ink/terminal`, { waitUntil: "domcontentloaded" });
      const last = pg.locator("[data-ink-plain]");
      const there = await last.waitFor({ timeout: 60_000 }).then(() => true, () => false), said = (await (there ? last : pg.locator("body")).innerText()).replace(/\s+/g, " ").slice(0, 200);
      const g = await pg.evaluate(() => {
        const e = document.querySelector("[data-ink-plain]"), r = e?.getBoundingClientRect(), b = [...(e?.querySelectorAll("button, a") ?? [])].map((x) => x.getBoundingClientRect()), m = e?.querySelector("svg")?.getBoundingClientRect();
        return { kind: e?.closest("[data-ink-last]") ? "last" : e?.closest("[data-ink-crash]") ? "crash" : "lost", whole: !!r && innerWidth === 390 && r.width === innerWidth && r.height === innerHeight, purple: /rgb\(98, 41, 230\)/.test(e ? getComputedStyle(e).backgroundImage : ""),
          hit: b.length === 2 && b.every((x) => x.height >= 44 && x.left >= 0 && x.right <= innerWidth), mid: !!m && Math.abs(m.left + m.width / 2 - innerWidth / 2) < 1.5, over: !!e && e.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2)) };
      });
      check(there && g.kind === kind && g.whole && g.purple && g.hit && g.mid && g.over && !OTHER_NAMES.test(`${said} ${await pg.title()}`), `A page that stands alone: ${which}, it fills the screen in INK's purple (${JSON.stringify(g)}, "${said}")`);
      await pg.screenshot({ path: `${SHOTS}/alone-${how}-mobile.png` });
      if (how !== "lost") {
        check(!/Nothing was sent/i.test(said) && (how === "frame" || /Check your wallet first/.test(said)), `A page that stands alone: ${which}, it claims nothing about the wallet`);
        if (there) {
          await pg.evaluate(() => sessionStorage.setItem("whole", "1"));
          await pg.locator("[data-ink-last-again], [data-ink-crash-again]").tap();
        }
        check(there && await pg.locator("[data-ink-tabbar]").waitFor({ timeout: 60_000 }).then(() => true, () => false) && await pg.locator("#trade-amount").first().waitFor({ state: "attached", timeout: 60_000 }).then(() => true, () => false) && (await last.count()) === 0, `A page that stands alone: ${which}, one press loads the page whole again`);
      }
      await c.close();
    }
  });

  await section("Typed early", async () => {
    for (const [name, path, phone, typed] of [
      ["home", "/ink", false, [["[data-ink-board] input", "hookit"]]],
      ["launch", "/ink/launch", false, [['[data-ink-f="name"]', "Early Bird"], ['[data-ink-f="symbol"]', "EARLY"]]],
      ["multisender", "/ink/airdrop", false, [["[data-ink-airdrop-list]", "0x1111111111111111111111111111111111111111 5"]]],
      ["terminal", "/ink/terminal", false, [["[data-ink-term-search]", "purple"]]],
      ["bridge", "/ink/bridge", true, [['[data-ink-bridge] input[placeholder="0.0"]', "0,01", "0.01"]]],
    ]) {
      const c = await browser.newContext({ serviceWorkers: "block", ...(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 900 } }) });
      try {
        const pg = await c.newPage();
        let go; const come = new Promise((r) => { go = r; });
        await pg.route((u) => /\/_next\/static\/.*\.js$/.test(u.pathname), async (route) => { await come; return route.fallback().catch(() => {}); });
        await pg.goto(`${BASE}${path}`, { waitUntil: "commit" });
        const there = [];
        for (const [at, text] of typed) { const f = pg.locator(at).first(); there.push(await f.waitFor({ state: "visible", timeout: 20_000 }).then(() => true, () => false)); if (there.at(-1)) { await f.click(); await pg.keyboard.type(text, { delay: 20 }); } }
        go();
        const said = async (at) => pg.locator(at).first().evaluate((e) => { const k = Object.keys(e).find((x) => x.startsWith("__reactProps")); return k ? [e.value, e[k].value] : null; }).catch(() => null);
        await waitFor(async () => (await said(typed[0][0])) !== null, 60_000, `the ${name} page's scripts`);
        await pg.waitForTimeout(1_500);
        const kept = await Promise.all(typed.map(([at]) => said(at)));
        check(there.every(Boolean) && kept.every((k, i) => k?.[0] === (typed[i][2] ?? typed[i][1]) && k[1] === k[0]), `Typed early, ${name}: what was typed before the scripts were in stays, and the form knows of it (${kept.map((k, i) => (there[i] ? `"${typed[i][1]}": ${JSON.stringify(k)}` : "no field")).join(", ")})`);
      } finally { await c.close(); }
    }
  });

  // The moving pictures. This machine has no graphics chip, so a visitor on it keeps the still ones; ?motion=force plays
  // the same drawing on the processor, which proves that it draws and that it moves.
  await section("Moving pictures", async () => {
    const c = await browser.newContext({ viewport: { width: 1024, height: 720 } });
    try {
      const pg = await c.newPage(), bad = [], took = { n: 0, empty: [] };
      pg.on("pageerror", (e) => bad.push(String(e).slice(0, 160)));
      // every picture is looked at in the very moment it takes over from its still: it must be drawn by then, or the page blinks
      await pg.addInitScript(() => {
        window.__took = { n: 0, empty: [] };
        new MutationObserver((ms) => { for (const { target: el } of ms) {
          if (el.dataset.live !== "on" || el.__seen) continue;
          el.__seen = true; window.__took.n++;
          const w = 120, y = document.createElement("canvas"); y.width = w; y.height = w;
          const x = y.getContext("2d"); x.drawImage(el.querySelector("canvas"), 0, 0, w, w);
          const a = x.getImageData(0, 0, w, w).data; let ink = 0;
          for (let i = 3; i < a.length; i += 4) if (a[i] > 8) ink++;
          if (ink < w * w * 0.01) window.__took.empty.push(el.dataset.inkScene || "the home's first picture");
        } }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-live"] });
      });
      const tally = async () => { const r = await pg.evaluate(() => window.__took); took.n += r.n; took.empty.push(...r.empty); };
      await pg.goto(`${BASE}/ink`, { waitUntil: "load" });
      let still = 0;
      for (const where of ["deployer", "trader"]) {
        const tiles = pg.locator(`[data-ink-${where}] [data-ink-bento]`), n = await tiles.count();
        for (let i = 0; i < n; i++) {
          await tiles.nth(i).scrollIntoViewIfNeeded();
          still += await waitFor(async () => ((await tiles.nth(i).locator(".lq-still").first().evaluate((e) => e.complete && e.naturalWidth > 0 && Number(getComputedStyle(e).opacity) > 0.9)) ? 1 : null), 30_000, `still ${i} of the ${where}'s tools`).catch(() => -100);
        }
      }
      check(still >= 7, `Pictures: with no graphics chip every tool keeps its still picture (${still} shown)`);
      {
        const mark = await pg.locator("img.lq-hero-still").evaluate((e) => { const r = e.getBoundingClientRect(), box = e.closest(".lq-hero").getBoundingClientRect(); return { ok: e.complete && e.naturalWidth > 0, op: Number(getComputedStyle(e).opacity), mid: Math.round(r.left + r.width / 2 - (box.left + box.width / 2)), low: Math.round(box.bottom - r.bottom) }; }).catch(() => null);
        check(mark && mark.ok && mark.op > 0.9 && Math.abs(mark.mid) <= 1 && mark.low >= 0 && mark.low < 20, `Pictures: the home's still mark is loaded and stands in the middle, on the ground (${JSON.stringify(mark)})`);
      }
      {
        const endless = () => pg.evaluate(() => {
          const l = document.getAnimations().filter((a) => a.animationName && a.effect?.getTiming().iterations === Infinity && a.effect.target), far = (a) => { const r = a.effect.target.getBoundingClientRect(); return r.bottom < -200 || r.top > innerHeight + 200; };
          return { away: [...new Set(l.filter((a) => far(a) && a.playState === "running").map((a) => a.animationName))], resting: l.filter((a) => far(a) && a.playState === "paused").length, here: l.filter((a) => !far(a) && a.playState === "running").length };
        });
        const at = async (sel) => { await pg.evaluate((sel) => window.scrollTo({ top: sel ? document.querySelector(sel).getBoundingClientRect().top + scrollY - 100 : 0, behavior: "instant" }), sel); await pg.waitForTimeout(800);
          // (the ink in a heading's letters rests between two waves: some seconds later it runs again)
          let all = await endless(); for (let i = 0; i < 24 && !all.here; i++) { await pg.waitForTimeout(500); all = await endless(); } return all; };
        const top = await at(""), mid = await at("[data-ink-trader]");
        check(!top.away.length && !mid.away.length && top.resting >= 10 && top.here >= 1 && mid.here >= 1, `Pictures: movements that never end rest while they are out of view and play in view (top: ${JSON.stringify(top)}; at the trader's tools: ${JSON.stringify(mid)})`);
      }
      const live = async (sel, ms = 90_000) => pg.locator(sel).first().waitFor({ state: "attached", timeout: ms }).then(() => true, () => false);
      const t0 = Date.now();
      await pg.goto(`${BASE}/ink?motion=force`, { waitUntil: "load" });
      check(await live('[data-ink-sea][data-live="on"]'), `Pictures: the home's first picture is drawn live (${Date.now() - t0} ms on the processor)`);
      await pg.waitForTimeout(2500);
      await pg.screenshot({ path: `${SHOTS}/motion-home-1.png` });
      {
        // only the drawing may differ between the two frames: everything over it is hidden and every other motion stopped
        const css = await pg.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important} .lq-hero > :not([data-ink-sea]){visibility:hidden!important}" });
        await pg.waitForTimeout(400);
        const sea = pg.locator("[data-ink-sea]"), a = await sea.screenshot({ timeout: 60_000 });
        await pg.waitForTimeout(1500);
        const b = await sea.screenshot({ timeout: 60_000 });
        check(!a.equals(b), "Pictures: the ink on the home moves");
        await css.evaluate((e) => e.remove());
      }
      const moves = async (where, sel) => {
        const cv = pg.locator(sel).first();
        await cv.scrollIntoViewIfNeeded().catch(() => {});
        // (this picture, not just any on the page: a page holds several and they start in the order they are ready)
        if (!(await waitFor(async () => (await cv.getAttribute("data-live")) === "on", 60_000, `${where} live`).catch(() => false))) return check(false, `Pictures: ${where} is drawn live`);
        const frame = () => cv.locator("canvas").evaluate((e) => { const x = e.getContext("2d"), d = x ? x.getImageData(0, 0, e.width, e.height).data : []; let ink = 0, sum = 0; for (let i = 3; i < d.length; i += 4) { if (d[i] > 8) ink++; sum = (sum * 31 + d[i] + d[i - 1]) >>> 0; } return { ink: d.length ? ink / (d.length / 4) : 0, sum }; });
        const f1 = await frame();
        await pg.waitForTimeout(1200);
        const f2 = await frame();
        check(f1.ink > 0.01 && f1.sum !== f2.sum, `Pictures: ${where} is drawn live and moves (${Math.round(f1.ink * 100)}% of it inked${f1.sum === f2.sum ? ", two equal frames" : ""})`);
      };
      for (const t of ["Bundler", "Launch a token", "Your launches", "Terminal", "Bridge", "Portfolio", "Tools"]) await moves(`the ${t} tile`, `[data-ink-bento="${t}"] [data-ink-scene]`);
      await moves("the fee picture", "[data-ink-fees] [data-ink-scene]");
      await pg.screenshot({ path: `${SHOTS}/motion-home-fees.png` });
      await tally();
      for (const p of ["launch", "bundle", "bridge", "tools", "docs"]) {
        await pg.goto(`${BASE}/ink/${p}?motion=force`, { waitUntil: "load" });
        await moves(`the ${p} page's picture`, "main [data-ink-scene]");
        await pg.screenshot({ path: `${SHOTS}/motion-${p}.png` });
        await tally();
      }
      check(took.n >= 12 && took.empty.length === 0, `Pictures: each of the ${took.n} pictures was drawn when it took over from its still (empty: ${took.empty.join(", ") || "none"})`);
      check(bad.length === 0, `Pictures: no script error while they play (${bad.slice(0, 2).join(" | ") || "none"})`);
    } finally { await c.close(); }
    // a visitor who asked for less motion: nothing plays, nothing is missing
    const calm = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
    try {
      const pg = await calm.newPage();
      await pg.goto(`${BASE}/ink`, { waitUntil: "load" });
      await pg.locator("[data-ink-steps]").scrollIntoViewIfNeeded();
      await pg.waitForTimeout(2500);
      const r = await pg.evaluate(() => ({
        live: document.querySelectorAll('[data-live="on"]').length,
        playing: document.getAnimations().filter((a) => a.playState === "running").map((a) => a.animationName || a.transitionProperty || "?").slice(0, 4),
        letters: [...document.querySelectorAll("#ink-h1 [data-l]")].every((e) => Number(getComputedStyle(e).opacity) > 0.9),
        steps: [...document.querySelectorAll("[data-ink-steps] li")].filter((e) => { const x = e.querySelector(".lq-chips"); return x && x.getBoundingClientRect().height > 10 && Number(getComputedStyle(x).opacity) > 0.9; }).length,
      }));
      check(r.live === 0 && r.playing.length === 0, `Less motion: nothing plays (${r.live} live pictures, playing: ${r.playing.join(", ") || "none"})`);
      check(r.letters && r.steps === 4, `Less motion: the headline and all four steps are readable at once (${r.steps} of 4 open)`);
      await view(pg, "calm-home-steps", "[data-ink-steps]", 200);
    } finally { await calm.close(); }
  });

  // no wallet in the browser: on a phone or a tablet the window opens this page in a wallet's app, on a computer it leads to the extensions
  await section("Wallet apps", async () => {
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
    for (const [what, userAgent, touches, width, height, apps] of [
      ["an iPhone", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1", 5, 390, 844, true],
      ["an iPad, which says it is a Mac", mac, 5, 820, 1180, true],
      ["an Android tablet that asks for desktop pages", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", 10, 800, 1280, true],
      ["a Mac", mac, 0, 1280, 800, false],
    ]) {
      const c = await browser.newContext({ viewport: { width, height }, hasTouch: touches > 0, isMobile: touches > 0, userAgent });
      try {
        await c.addInitScript((n) => Object.defineProperty(Navigator.prototype, "maxTouchPoints", { configurable: true, get: () => n }), touches);
        const pg = await c.newPage();
        await pg.goto(`${BASE}/ink`, { waitUntil: "domcontentloaded" });
        await pg.locator("[data-ink-wallet] button").first().click({ timeout: 30_000 });
        const box = pg.locator("[data-ink-wallet-sheet]"), hrefs = (q) => box.locator(q).evaluateAll((a) => a.map((x) => x.href));
        const want = apps ? "a[data-handoff]" : ".lq-wal-get a";
        await box.locator(want).first().waitFor({ timeout: 15_000 }).catch(() => {});
        const [own, other] = [await hrefs(want), await hrefs(apps ? ".lq-wal-get a" : "a[data-handoff]")], page_ = `${new URL(APP).host}/launchpad/ink`;
        const lead = own.filter((h) => decodeURIComponent(decodeURIComponent(h)).includes(page_)).length;
        check(own.length >= 4 && other.length === 0 && (apps ? lead === own.length : lead === 0), `Wallet apps: ${what} without a wallet gets ${apps ? "the apps, each link opening this very page" : "the extensions"} (${own.length} links, ${lead} to this page, ${other.length} of the other kind)`);
        // (a shared rule once made the first of the two big buttons, and this window's last line, 40 px under a finger)
        const tall = await pg.evaluate(() => { const of = (q) => [...document.querySelectorAll(q)].filter((e) => e.offsetWidth).map((e) => e.offsetHeight); return { finger: matchMedia("(pointer: coarse)").matches, big: of(".lq-cta a"), rows: of("[data-ink-wallet-sheet] :is(a, button)"), tabs: of(".ink-toptab") }; });
        if (apps) check(tall.finger && tall.big.length === 2 && tall.big[0] === tall.big[1] && tall.big[0] >= 48 && tall.rows.length >= 6 && Math.min(...tall.rows) >= 44 && new Set(tall.tabs).size <= 1, `Finger sizes: on ${what} the two big buttons are equally tall (${tall.big.join(" and ")} px), every choice in the wallet window is at least 44 px (${Math.min(...tall.rows)}), the header's tabs are one height (${[...new Set(tall.tabs)].join(", ") || "none here"})`);
        if (width === 820) await pg.screenshot({ path: `${SHOTS}/tablet-wallet.png` }).catch(() => {});
      } finally { await c.close(); }
    }
  });

  // Nothing on INK's pages is smaller than 40 px to a finger: its own height, or with the unseen area a small link carries
  // (`.tap`). Links inside a sentence, the running prices and the chart library's own mark are not counted. A field for a file is
  // pressed by the button that is its label, and that one is measured.
  const thin = () => [...document.querySelectorAll("button, a[href], input:not([type=hidden]), select, summary, [role=button]")].flatMap((e) => {
    if (!e.offsetWidth || e.closest("p, li p, [data-ink-ticker], [aria-hidden=true]") || /tradingview/.test(e.href || "")) return [];
    const a = getComputedStyle(e, "::after"), more = e.classList.contains("tap") ? Math.max(0, -parseFloat(a.top) || 0) + Math.max(0, -parseFloat(a.bottom) || 0) : 0, high = ((e.type === "file" && e.closest("label")) || e).offsetHeight + more;
    return high >= 39.5 ? [] : [`${e.tagName.toLowerCase()} "${(e.getAttribute("aria-label") || e.textContent || e.type || "").trim().replace(/\s+/g, " ").slice(0, 24)}" ${Math.round(high)} px`];
  });
  await section("Finger sizes", async () => {
    const c = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      const pg = await c.newPage(), bad = [];
      let seen = 0;
      for (const p of ["", "/terminal", "/launch", "/bundle", "/bridge", "/portfolio", "/tools", "/airdrop", "/docs", ...(token ? [`/token/${token}`] : [])]) {
        await pg.goto(`${BASE}/ink${p}`, { waitUntil: "domcontentloaded" });
        await pg.locator("main h1").first().waitFor({ timeout: 60_000 }).catch(() => {});
        await pg.waitForTimeout(1500);
        seen += await pg.evaluate(() => [...document.querySelectorAll("button, a[href], input")].filter((e) => e.offsetWidth).length);
        bad.push(...(await pg.evaluate(thin)).map((t) => `${p || "home"}: ${t}`));
      }
      check(seen > 200 && bad.length === 0, `Finger sizes: nothing on the ten pages gives a finger less than 40 px (${seen} controls; ${[...new Set(bad)].slice(0, 12).join(" | ") || "none too small"})`);
    } finally { await c.close(); }
  });

  await section("Small phones", async () => {
    await page.setViewportSize({ width: 360, height: 780 });
    for (const p of ["", "/terminal", "/launch", "/bundle", "/bridge", "/portfolio", "/tools", "/docs", ...(token ? [`/token/${token}`] : [])]) {
      await page.goto(`${BASE}/ink${p}`, { waitUntil: "domcontentloaded" });
      await page.locator("main h1").first().waitFor({ timeout: 60_000 }).catch(() => {});
      await page.waitForTimeout(1500);
      const out = await page.evaluate(sticksOut);
      check(out.length === 0, `Small phones: nothing sticks out of a 360 px screen on ${p || "the home"} (${out.join(" | ") || "nothing"})`);
      const cut = {};
      for (const w of [390, 360, 320]) { await page.setViewportSize({ width: w, height: 780 }); await page.waitForTimeout(250); const x = await page.evaluate(piled); if (x.length) cut[w] = x; }
      await page.setViewportSize({ width: 360, height: 780 });
      check(!Object.keys(cut).length, `Small phones: every word on ${p || "the home"} stands in one piece at 390, 360 and 320 px (${Object.entries(cut).map(([w, x]) => `${w}: ${x.join(", ")}`).join(" | ") || "all of them"})`);
    }
    // the narrowest ones too (320 px: small phones, and those set to show everything larger): what one trades by is whole
    if (token) for (const w of [360, 320]) {
      await page.setViewportSize({ width: w, height: w === 320 ? 568 : 740 });
      await page.goto(`${BASE}/ink/token/${token}`, { waitUntil: "domcontentloaded" });
      await page.locator("[data-ink-dock]").waitFor({ state: "visible", timeout: 60_000 }).catch(() => {});
      await page.waitForTimeout(1500);
      const small = await page.evaluate(() => {
        const box = (e) => e?.getBoundingClientRect(), cut = (e) => !e || e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 4;
        const names = [...document.querySelectorAll("[data-ink-tabbar] .ink-tab-name")].map(box);
        const home = box(document.querySelector(".ink-home-link")), wallet = box(document.querySelector("[data-ink-wallet]"));
        return {
          price: cut(document.querySelector("[data-ink-dock] .lq-num")), name: cut(document.querySelector("[data-ink-token] h1")),
          gap: Math.round(Math.min(...names.slice(1).map((r, i) => r.left - names[i].right)) * 10) / 10,
          top: home && wallet ? Math.round(wallet.left - home.right) : -999, end: wallet ? Math.round(window.innerWidth - wallet.right) : -999,
          address: (document.querySelector("[data-ink-wallet] .num")?.getBoundingClientRect().width ?? 0) > 40,
          buttons: [...document.querySelectorAll("[data-ink-dock] button")].map((e) => Math.round(box(e).width)),
        };
      });
      check(!small.price && !small.name && small.gap >= 2 && small.top >= 8 && small.end >= 10 && small.address === (w >= 360) && small.buttons.length === 2 && small.buttons.every((n) => n >= 72), `Small phones: at ${w} px the price, the token's name and the bar's names are whole and apart (price ${small.price ? "CUT" : "whole"}, name ${small.name ? "CUT" : "whole"}, ${small.gap} px between names, wallet ${small.top} px from the name${small.address ? " with its address" : ""}, buttons ${small.buttons.join(" and ")} px)`);
      if (w === 320) await page.screenshot({ path: `${SHOTS}/phone-320.png` }).catch(() => {});
      const out = await page.evaluate(sticksOut);
      check(out.length === 0, `Small phones: nothing sticks out of a ${w} px screen on the token page (${out.join(" | ") || "nothing"})`);
    }
    for (const w of [344, 320]) {
      await page.setViewportSize({ width: w, height: w === 320 ? 568 : 882 });
      await page.goto(`${BASE}/ink`, { waitUntil: "domcontentloaded" });
      await page.locator(".lq-cta a").first().waitFor({ timeout: 60_000 }).catch(() => {});
      await page.waitForTimeout(1200);
      const out = await page.evaluate(sticksOut), big = await page.evaluate(() => [...document.querySelectorAll(".lq-cta a")].map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(window.innerWidth - r.right), Math.round(r.top)]; }));
      check(out.length === 0 && big.length === 2 && big[0][0] >= 6 && big[1][1] >= 6 && big[0][2] === big[1][2], `Small phones: the home page and its two big buttons are inside a ${w} px screen (${big.map((b) => `${b[0]} px left, ${b[1]} px right`).join("; ")}; ${out.join(" | ") || "nothing sticks out"})`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  // INK Launcher's own site shows nothing of the shared app's other pages, and a shared link previews as the token
  await section("Only INK Launcher", async () => {
    const http = await import("node:http");
    const root = new URL(BASE);
    const ask = (path, headers = {}) => new Promise((res, rej) => { const q = http.request({ host: root.hostname, port: root.port, path, headers: { host: "inklauncher.fun", ...headers } }, (r) => { const c = []; r.on("data", (d) => c.push(d)); r.on("end", () => res({ status: r.statusCode, to: r.headers.location || "", type: r.headers["content-type"] || "", headers: r.headers, body: Buffer.concat(c) })); }); q.on("error", rej); q.setTimeout(60_000, () => q.destroy(new Error("timeout"))); q.end(); });
    const bp = root.pathname.replace(/\/$/, "");
    const pages = ["", "/create", "/board", "/bridge", "/tools", "/bundle", "/terminal", "/portfolio", "/copytrade", "/dapps", "/otc", "/lock", "/starknet", "/docs", "/zkpad", "/swap/elysium", "/guard", ...(token ? [`/token/${token}`] : [])];
    const got = await Promise.all(pages.map(async (p) => [p || "/", await ask(bp + p)]));
    const wrong = got.filter(([, r]) => !(r.status >= 300 && r.status < 400 && new RegExp(`^(https?://[^/]+)?${bp}/ink(/|$)`).test(r.to))).map(([p, r]) => `${p} ${r.status} ${r.to}`);
    check(wrong.length === 0, `Own domain: every page of the shared app opens INK Launcher instead (${got.length} asked; ${wrong.join(", ") || "none left"})`);
    if (token) check(got[got.length - 1][1].to.toLowerCase().endsWith(`/ink/token/${token.toLowerCase()}`), `Own domain: a shared token link opens INK's page of that token (${got[got.length - 1][1].to})`);
    {
      // a dot in the address is no way past that (a name such as vitalik.eth has one); scripts/inkpad-rules.test.mjs asks for every page
      const dots = ["/u/vitalik.eth", "/token/a.b", "/terminal/a.b", "/chain/a.b", "/stocks/a.b/a.b", "/r/a.b", "/products/a.b", "/upcoming/a.b", "/near/a.b", "/starknet/l1/tx/a.b", "/zk/token/a.b"];
      const open = (await Promise.all(dots.map(async (p) => [p, await ask(bp + p)]))).filter(([, r]) => !(r.status === 307 && new RegExp(`^(https?://[^/]+)?${bp}/ink(/|$)`).test(r.to))).map(([p, r]) => `${p} ${r.status} ${r.to}`);
      check(open.length === 0, `Own domain: nor is one of them open under an address with a dot in it (${dots.length} asked; ${open.join(", ") || "none"})`);
    }
    {
      // what people type: addresses at the root of the domain, short ones and mistyped ones
      const roots = [["/launch", "/ink/launch"], ["/portfolio", "/ink/portfolio"], ["/airdrop", "/ink/airdrop"], ["/ink/launch", "/ink/launch"], ["/nope", "/ink"], ...(token ? [[`/token/${token}`, `/ink/token/${token}`], [`/${token}`, `/ink/token/${token}`]] : [])];
      const off = (await Promise.all(roots.map(async ([p, to]) => [p, to, await ask(p)]))).filter(([, to, r]) => !(r.status === 307 && r.to.replace(/^https?:\/\/[^/]+/, "").toLowerCase() === `${bp}${to}`.toLowerCase())).map(([p, , r]) => `${p} ${r.status} ${r.to}`);
      check(off.length === 0, `Own domain: short and mistyped addresses at its root lead to the right page (${roots.length} asked; ${off.join(", ") || "all right"})`);
      // outside the app's own path a name with a dot might be a file: a 404, in INK's look and with INK's link preview (on Vercel the
      // platform answers these itself, with a line of text)
      const far = await ask("/nope.b"), farSaid = far.body.toString(), farNames = ["<title>([^<]*)", 'property="og:title" content="([^"]*)', 'property="og:image" content="([^"]*)', 'name="twitter:image" content="([^"]*)'].map((x) => (new RegExp(x).exec(farSaid) || [])[1] || "none");
      check(far.status === 404 && /data-ink-plain/.test(farSaid) && /Nothing here\./.test(farSaid) && farNames.every((x) => /INK Launcher|\/ink\/card\.png/.test(x)), `Own domain: an address outside the app is a 404 in INK's look (${far.status}, ${farNames.join(" | ")})`);
      // an address that is nothing: INK's own page says so, with the status that says so to a search engine
      for (const p of ["/ink/nope", "/ink/token/0x123", "/ink/portfolio/x"]) {
        const r = await ask(bp + p), t = (/<title>([^<]*)<\/title>/.exec(r.body.toString()) || [])[1] || "";
        check(r.status === 404 && /data-ink-lost/.test(r.body.toString()) && !OTHER_NAMES.test(t) && r.body.length < 200_000, `Own domain: ${p} is INK's own "nothing here" page (${r.status}, "${t}", ${Math.round(r.body.length / 1024)} KB)`);
      }
      const closed = await ask(`${bp}/api/og/x`);
      check(closed.status === 404 && /json/.test(closed.type), `Own domain: a server address that no INK page uses is closed (${closed.status}, ${closed.type})`);
      const llms = await ask(`${bp}/llms.txt`), said = llms.body.toString();
      check(llms.status === 200 && /INK Launcher/.test(said) && !OTHER_NAMES.test(said), `Own domain: llms.txt describes INK Launcher and nothing else (${llms.status}, ${said.length} characters)`);
      // the pictures carry a mark of their own content, and are then kept by the browser for a year
      const art = (/\/ink-(?:icons|stills)\/[\w/-]+\.(?:avif|webp)\?v=[0-9a-f]+/.exec((await ask(`${bp}/ink`)).body.toString()) || [])[0], pic = art ? await ask(bp + art) : null;
      check(!!pic && pic.status === 200 && /immutable/.test(pic.headers["cache-control"] || ""), `Pictures: kept by the browser once seen (${art ?? "none found"}: ${pic?.headers["cache-control"] ?? "-"})`);
      if (token) {
        const p = `${bp}/ink/token/${token}`;
        await ask(p);
        const t0 = Date.now(), again = await ask(p);
        check(again.status === 200 && /^(HIT|STALE)$/.test(again.headers["x-nextjs-cache"] || ""), `Token page: a ready page for the next visitor (${again.headers["x-nextjs-cache"] ?? "no mark"}, ${Date.now() - t0} ms)`);
      }
    }
    {
      // the icons that browsers and wallets ask for by themselves, whatever the page names: INK's own files (that they show its
      // mark is in scripts/inkpad-site.test.mjs), under the app's address and at the root of the domain
      const files = ["favicon.ico", "favicon-16.png", "favicon-32.png", "apple-touch-icon.png", "icon.svg"]; // (the last one lies in app/)
      const off = (await Promise.all(files.map(async (f) => [f, await ask(`${bp}/${f}`)]))).filter(([f, r]) => !(r.status === 200 && r.body.equals(fs.readFileSync(`public/${f === "icon.svg" ? "inkpad-icon.svg" : f}`)))).map(([f, r]) => `${f} ${r.status}, ${r.body.length} bytes`);
      const tops = [["/favicon.ico", "/favicon.ico"], ["/apple-touch-icon.png", "/apple-touch-icon.png"], ["/apple-touch-icon-precomposed.png", "/apple-touch-icon.png"]];
      const lost = (await Promise.all(tops.map(async ([q, to]) => [q, to, await ask(q)]))).filter(([, to, r]) => !(r.status === 308 && r.to.replace(/^https?:\/\/[^/]+/, "") === `${bp}${to}`)).map(([q, , r]) => `${q} ${r.status} ${r.to}`);
      check(off.length === 0 && lost.length === 0, `Own domain: the icons nobody links to are INK's own (${[...off, ...lost].join("; ") || `${files.length} files, ${tops.length} addresses at the root`})`);
      // a link to any page previews with INK's own card
      const pages = ["", "/launch", "/terminal", "/bridge", "/bundle", "/tools", "/portfolio", "/docs", ...(process.env.NEXT_PUBLIC_INK_AIRDROP ? ["/airdrop"] : [])];
      const cards = await Promise.all(pages.map(async (q) => { const h = (await ask(`${bp}/ink${q}`)).body.toString(); return [q || "/", (/<meta property="og:image" content="([^"]*)"/.exec(h) || [])[1] || "none", (/<meta name="twitter:image" content="([^"]*)"/.exec(h) || [])[1] || "none"]; }));
      const strange = cards.filter(([, a, b]) => ![a, b].every((x) => /\/ink\/card\.png/.test(x))).map((x) => x.join(" "));
      check(strange.length === 0, `Share card: every page of INK previews with INK's own card (${strange.join("; ") || `${cards.length} pages`})`);
    }
    const [robots, map] = await Promise.all([ask(`${bp}/robots.txt`), ask(`${bp}/sitemap.xml`)]);
    const locs = [...map.body.toString().matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    check(robots.status === 200 && /Allow: \S*\/ink\b/.test(robots.body.toString()), "Own domain: robots.txt names INK's pages");
    check(locs.length >= 7 && locs.every((l) => /\/ink(\/|$)/.test(l)), `Own domain: the sitemap lists INK's pages only (${locs.length} addresses)`);
    const png = (r) => r.status === 200 && r.type.startsWith("image/png") && r.body.length > 5_000 && r.body.readUInt32BE(16) === 1200 && r.body.readUInt32BE(20) === 630;
    const site = await ask(`${bp}/ink/card.png`);
    check(png(site), `Share card: the site's card is a 1200 x 630 PNG (${site.status}, ${site.type}, ${site.body.length} bytes)`);
    if (process.env.SHOTS && png(site)) fs.writeFileSync(`${process.env.SHOTS}/card-site.png`, site.body);
    if (token) {
      const card = await ask(`${bp}/ink/token/${token}/card.png`);
      check(png(card), `Share card: the token's card is a 1200 x 630 PNG (${card.status}, ${card.type}, ${card.body.length} bytes)`);
      if (process.env.SHOTS && png(card)) fs.writeFileSync(`${process.env.SHOTS}/card-token.png`, card.body);
      // the form writes a logo as WebP, which the card's drawer cannot read by itself: the token's own picture is in the coin, not two letters
      // (dots above and below where letters would stand: the pale coin there, 220,205,248, or the logo, blue that half shows through)
      const dots = png(card) ? await page.evaluate(async (b64) => { const i = new Image(); i.src = `data:image/png;base64,${b64}`; await i.decode(); const c = document.createElement("canvas"); c.width = 1200; c.height = 630; const x = c.getContext("2d"); x.drawImage(i, 0, 0); return [[956, 136], [956, 312], [956, 224]].map(([a, b]) => [...x.getImageData(a, b, 1, 1).data].slice(0, 3)); }, card.body.toString("base64")) : [];
      check(dots.length === 3 && dots.every(([r, g, b]) => r < 160 && g < 160 && b > 200), `Share card: the token's own logo is in the coin (${dots.map((d) => d.join(",")).join(" ") || "no card"})`);
      const html = (await ask(`${bp}/ink/token/${token}`, { "user-agent": "Twitterbot/1.0" })).body.toString();
      const meta = (n, h = html) => (new RegExp(`<meta (?:property|name)="${n}" content="([^"]*)"`).exec(h) || [])[1] || "";
      const readers = ["TelegramBot (like TwitterBot)", "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)", "WhatsApp/2.23.20.0", "facebookexternalhit/1.1", "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)"];
      const blind = (await Promise.all(readers.map(async (ua) => [ua, (await ask(`${bp}/ink/token/${token}`, { "user-agent": ua })).body.toString()]))).filter(([, h]) => meta("og:title", h) !== "$DROP on INK Launcher" || !/card\.png$/.test(meta("og:image", h))).map(([ua]) => ua.split(/[/ ]/)[0]);
      // the token's name, ticker, pair and logo are in the page as it is sent: on screen before a phone has loaded any script
      const known = (h) => (/<header[^>]*data-ink-known[^>]*>([\s\S]*?)<\/header>/.exec(h) || [])[1] || "";
      const words = known(html).replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      check(/\$DROP \/ ETH/.test(words) && /<h1[^>]*>[^<]+<\/h1>/.test(known(html)) && /alt="DROP logo"/.test(known(html)) && !/\$\d/.test(words), `Token page: the name, the ticker, the pair and the logo are in the page as sent, with no figure that could be old (${words.slice(0, 120) || "nothing"})`);
      log(`NOTE Token page: the copy kept for everybody ${known((await ask(`${bp}/ink/token/${token}`, { "user-agent": "Mozilla/5.0" })).body.toString()) ? "carries the token's name too" : "was made before the token read, so it has no name yet"}`);
      check(blind.length === 0, `Share card: Telegram, Discord, WhatsApp, Facebook and Slack read the token's own title and card too (${blind.join(", ") || "all five"})`);
      check(/^\$DROP on INK Launcher$/.test(meta("og:title")) && meta("og:image").toLowerCase().endsWith(`/ink/token/${token.toLowerCase()}/card.png`) && meta("twitter:card") === "summary_large_image", `Share card: a token link previews with its ticker and card (${meta("og:title") || "no title"}, ${meta("og:image") || "no image"}, ${meta("twitter:card") || "no card"})`);
    }
  });

  await section("Tools", async () => {
    await page.goto(`${BASE}/ink/tools`, { waitUntil: "networkidle" });
    await brandCheck(page, "Tools");
    // phone: every tab is on screen, none under the wallet button and none off the edge
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const tabs = await page.evaluate(() => {
      const w = document.querySelector("[data-ink-wallet]")?.getBoundingClientRect();
      return [...document.querySelectorAll("[data-ink-tabbar] a, [data-ink-tabbar] [data-ink-more] > button")].map((a) => { const r = a.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2), n = a.querySelector(".ink-tab-name"), m = n?.getBoundingClientRect(), cut = !m || m.width < 8 || n.scrollWidth > n.clientWidth + 1 || m.left < r.left - 0.5 || m.right > r.right + 0.5; return { label: (a.textContent || "").trim(), h: Math.round(r.height), w: Math.round(r.width), cut, ok: r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5 && r.width >= 44 && r.height >= 44 && !cut && !!top && a.contains(top) && !(w && r.left < w.right && r.right > w.left && r.top < w.bottom && r.bottom > w.top) }; });
    });
    check(tabs.length === 7 && tabs.every((t) => t.ok), `Tabs: every tab is in the bar at the bottom of a 390 px screen, whole and at least 44 px (${tabs.map((t) => `${t.label} ${t.w}x${t.h}${t.cut ? " CUT" : ""}${t.ok ? "" : " HIDDEN"}`).join(", ")})`);
    {
      // the header is one short row on a phone, and the bar stays put while the page scrolls
      const h = await page.evaluate(() => document.querySelector("[data-ink-nav] header")?.getBoundingClientRect().height ?? 999);
      check(h <= 64, `Header: one row on a 390 px screen (${Math.round(h)} px high)`);
      await page.evaluate(() => window.scrollTo(0, 400));
      await page.waitForTimeout(200);
      const b = await page.evaluate(() => { const r = document.querySelector("[data-ink-tabbar]")?.getBoundingClientRect(); return r ? Math.round(window.innerHeight - r.bottom) : -1; });
      check(b >= 0 && b <= 12, `Tabs: the bar floats at the bottom edge while the page scrolls (${b} px away)`); // (a floating bar, 8 px up, since 2026-12-22)
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(200);
      const foot = await page.evaluate(() => { const p = [...document.querySelectorAll("[data-ink-footer] p")].pop()?.getBoundingClientRect(); const bar = document.querySelector("[data-ink-tabbar]")?.getBoundingClientRect(); return p && bar ? Math.round(bar.top - p.bottom) : -999; });
      check(foot >= 0, `Tabs: at the end of a page the bar covers nothing (${foot} px below the last line)`);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    // the More menu opens on a phone, every entry inside the screen, and one opens its page
    {
      await page.locator("[data-ink-more] > button:visible").click();
      await page.waitForTimeout(200);
      const items = await page.evaluate(() => [...document.querySelectorAll("[data-ink-more-menu] a")].map((a) => { const r = a.getBoundingClientRect(); return { label: (a.textContent || "").trim(), ok: r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.top >= 0 && r.bottom <= window.innerHeight + 0.5 && r.height > 0 }; }));
      check(items.length >= 2 && items.every((t) => t.ok) && items.some((t) => t.label === "Docs"), `Header: More opens on a 390 px screen with every entry on screen (${items.map((t) => `${t.label}${t.ok ? "" : " HIDDEN"}`).join(", ") || "none"})`);
      await shot(page, "header-more-phone");
      await page.setViewportSize({ width: 390, height: 844 }); // (the picture leaves a desktop-size window, where the phone's bar and its menu are not on screen)
      if (!(await page.locator("[data-ink-more-menu]:visible").count())) await page.locator("[data-ink-more] > button:visible").click();
      await page.locator("[data-ink-more-menu]:visible a", { hasText: "Docs" }).click();
      await page.waitForURL(/\/ink\/docs/, { timeout: 15000 }).catch(() => {});
      check(/\/ink\/docs/.test(page.url()) && (await page.locator("[data-ink-more-menu]").count()) === 0, `Header: a More entry opens its page and the menu closes (${page.url().replace(/^https?:\/\/[^/]+/, "")})`);
      await page.goto(`${BASE}/ink/tools`, { waitUntil: "networkidle" });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);
    {
      const row = await page.evaluate(() => { const els = [...document.querySelectorAll("[data-ink-nav] nav a, [data-ink-more] > button")].filter((e) => e.getClientRects().length > 0); const tops = new Set(els.map((e) => Math.round(e.getBoundingClientRect().top))); return { n: els.length, rows: tops.size, labels: els.map((e) => (e.textContent || "").trim().replace(/\s+/g, " ")) }; });
      check(row.rows === 1 && row.labels.includes("Bundler") && row.labels.some((l) => l.startsWith("More")), `Header: one row on a 1440 px screen with Bundler and More (${row.labels.join(", ")})`);
    }
    // tablets, from the narrowest screen with the one-row header (768 px): every tab and the wallet fit beside each other
    for (const w of [768, 820, 1024]) {
      await page.setViewportSize({ width: w, height: 1024 });
      await page.waitForTimeout(300);
      const m = await page.evaluate(() => { const els = [...document.querySelectorAll("[data-ink-nav] header nav a, [data-ink-nav] header [data-ink-more] > button")].map((e) => e.getBoundingClientRect()); const w = document.querySelector("[data-ink-wallet]").getBoundingClientRect(); return { last: Math.round(Math.max(...els.map((r) => r.right))), wallet: Math.round(w.left), end: Math.round(w.right), n: els.length, bar: document.querySelector("[data-ink-tabbar]").getClientRects().length }; });
      check(m.n === 7 && m.last <= m.wallet && m.end <= w && m.bar === 0, `Header: at ${w} px every tab fits beside the wallet (tabs end at ${m.last}, wallet from ${m.wallet} to ${m.end})`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    {
      const first = await page.locator("[data-ink-tool-group]").first().evaluate((e) => [e.getAttribute("data-ink-tool-group"), e.querySelector("[data-ink-tool]")?.getAttribute("data-ink-tool")]);
      check(first[0] === "Deployer tools" && first[1] === "Bundler" && (await page.locator('[data-ink-tool="Bundler"]').count()) === 1, `Tools: the page opens with the deployer's tools, the Bundler first (${first.join(", ")})`);
    }
    if (token) {
      // the wallet that launched the token finds it here, with every tool that works on it one tap away
      const own = page.locator(`[data-ink-yours-token="${token.toLowerCase()}"]`);
      const there = await own.waitFor({ timeout: 30_000 }).then(() => true, () => false);
      const to = there ? await own.locator("[data-ink-yours-tool]").evaluateAll((els) => els.map((e) => [e.getAttribute("data-ink-yours-tool"), e.getAttribute("href")])) : [];
      let dead = 0;
      for (const [, h] of to) { const r = await page.request.get(new URL(h, page.url()).href); if (r.status() >= 400) dead++; }
      check(there && to.some(([n, h]) => n === "Bundler" && h.toLowerCase().includes(`token=${token.toLowerCase()}`)) && dead === 0, `Tools: the wallet's own launches are listed with their tools (${to.map(([n]) => n).join(", ") || "not listed"}; ${dead} dead)`);
      await shot(page, "tools-yours");
    }
    for (const t of ["Terminal", "Bridge", "Portfolio", "Launch a token", "Docs and contracts"]) check((await page.locator(`[data-ink-tool="${t}"]`).count()) === 1, `Tools: ${t} is listed`);
    {
      const hrefs = await page.locator("[data-ink-tool]").evaluateAll((els) => els.map((e) => e.getAttribute("href")));
      let dead = 0;
      for (const hr of [...new Set(hrefs)]) { const r = await page.request.get(new URL(hr, page.url()).href); if (r.status() >= 400) dead++; }
      check(dead === 0, `Tools: every listed tool opens a live page (${hrefs.length} listed, ${dead} dead)`);
    }
    check((await page.locator('[data-ink-tool="Multisender"]').count()) === (process.env.NEXT_PUBLIC_INK_AIRDROP ? 1 : 0), "Tools: the multisender is listed when its contract is named in the build");
    await shot(page, "tools");
    // the bundler with no token named: the tokens it can load are listed, and a tap on one opens the desk on it. On its own,
    // so that a miss here never stops the round below.
    if (token) try {
      await page.goto(`${BASE}/ink/bundle`, { waitUntil: "networkidle" });
      const row = page.locator(`[data-ink-bundle-pick] a[href*="${token}" i]`).first();
      await row.waitFor({ timeout: 60_000 });
      const said = (await row.innerText()).replace(/\s+/g, " ").trim();
      check(/\$DROP/.test(said) && !/WETH|undefined|NaN/.test(said), `Bundler: the launched token can be picked from a list (${said})`);
      const odd = await page.locator("[data-ink-bundle-pick] a").evaluateAll((as) => as.filter((x) => { const r = x.getBoundingClientRect(); return r.height < 44 || r.right > innerWidth + 1; }).length);
      check(odd === 0, `Bundler: every row of the list is a full-size tap target inside the page (${odd} not)`);
      await shot(page, "bundler-pick");
      await row.click({ timeout: 15_000 });
      await page.waitForURL((u) => u.searchParams.get("token")?.toLowerCase() === token.toLowerCase(), { timeout: 30_000 });
      const box = page.locator("[data-ink-bundle-desk] input").first();
      await box.waitFor({ timeout: 60_000 });
      check((await box.inputValue()).toLowerCase() === token.toLowerCase(), "Bundler: a tap on a listed token opens the desk on that token");
      check((await page.locator("[data-ink-bundle-pick]").count()) === 0, "Bundler: the list gives way to the desk once a token is picked");
    } catch (e) { check(false, `Bundler: picking a token from the list (${String(e?.message ?? e).split("\n")[0].slice(0, 200)})`); }
    // the bundler: this pass only opens it on the launched token and looks at it (its trades are not driven yet)
    await page.goto(`${BASE}/ink/bundle${token ? `?token=${token}` : ""}`, { waitUntil: "networkidle" });
    await page.locator("[data-ink-bundle-desk] input").first().waitFor({ timeout: 60_000 });
    await brandCheck(page, "Bundler");
    const deskText = (await page.locator("[data-ink-bundle-desk]").innerText()).replace(/\s+/g, " ");
    log(`NOTE Bundler: the desk as first shown: ${deskText.slice(0, 600)}`);
    check(!/Robinhood|BNB Chain|Base\b|Monad|Solana|Starknet|Sui\b|Aptos|TON\b/.test(deskText), "Bundler: no other chain is offered on the desk");
    await shot(page, "bundler");
    // (from here on every request is written down; what the wallets' keys are is known at the end, and then they are looked through)
    const ear = earOn(ctx, page), secrets = [], barred = [];
    page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) barred.push(m.text().replace(/\s+/g, " ").slice(0, 220)); });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(BASE).origin });
    // THE FULL ROUND on the fork: unlock, fund, buy, reload and unlock again, sell, sweep; balances read from the chain
    try {
      const FEE_WALLET = "0xa6274c9b22C127143B201294EDdc51C344444444";
      const desk = page.locator("[data-ink-bundle-desk]");
      const eth = (a) => pub.getBalance({ address: a });
      const N = 20, EACH = 20_000_000_000_000_000n, BUY = 5_000_000_000_000_000n; // 0.02 ETH funded, 0.005 ETH bought, per wallet
      const TOOK = "( · (\\d+ min )?[\\d.]+ s)?"; // (at the end of the results' line: how long the run took)
      const feeBefore = await eth(FEE_WALLET);
      const unlock = async () => {
        await desk.getByLabel("Wallets", { exact: true }).fill(String(N)).catch(() => {});
        await desk.getByRole("button", { name: /Unlock bundle wallets/i }).click({ timeout: 15_000 });
        await desk.locator('label a[href*="/address/"]').nth(N - 1).waitFor({ timeout: 60_000 });
        return desk.locator('label a[href*="/address/"]').evaluateAll((as) => as.map((a) => (a.getAttribute("href") || "").split("/address/")[1].split(/[?#/]/)[0]));
      };
      const landed = async (what) => {
        const since = Date.now();
        await page.getByText(new RegExp(`Results · ${N} landed`)).first().waitFor({ timeout: 180_000 }).catch(() => {});
        const r = (await page.getByText(/Results · /).first().innerText().catch(() => "no results shown")).replace(/\s+/g, " "), whole = new RegExp(`Results · ${N} landed${TOOK}$`).test(r.trim());
        check(whole, `Bundler ${what}: all ${N} wallets landed, none failed or left in flight (${r})`);
        if (!whole) await whyNot(page, since);
        await page.waitForTimeout(1500);
      };
      /** Halfway through a run the menu's own "Bundler", and "Back" to the page before, would close the desk inside this page, and its wallets would go
       *  on sending where nobody sees it. The first of either is answered with a word, and the desk stays. `press` starts the run, `way` is done while
       *  it goes. (Every sending is held up for three seconds, so that there is a halfway. What comes back ends that. And a second press agrees for
       *  eight seconds: the next check waits for the end of them) */
      let word0 = 0;
      const halfway = async (press, way, what) => {
        await page.waitForTimeout(Math.max(0, word0 + 9_500 - Date.now()));
        const node = (u) => u.href.startsWith(RPC), slow = async (route) => { if (/eth_sendRawTransaction/.test(route.request().postData() ?? "")) await new Promise((r) => setTimeout(r, 3_000)); await route.fallback().catch(() => {}); };
        await page.route(node, slow); await press();
        const on = await page.locator("[data-desk-sending]").waitFor({ state: "attached", timeout: 60_000 }).then(() => true, () => false), did = on ? await page.evaluate(way).catch((e) => String(e?.message ?? e).slice(0, 120)) : "nothing was being sent";
        const word = await page.getByText("Your transactions are still being sent. Press again to leave.").first().waitFor({ timeout: 8_000 }).then(() => true, () => false);
        word0 = Date.now(); await page.waitForTimeout(400);
        check(did === "done" && word && page.url().includes(`token=${token}`) && (await page.locator("[data-desk-open]").count()) === 1, `Bundler: ${what} while wallets are sending is answered with a word first, and the desk stays (${did}${word ? "" : ", no word"}, ${page.url().replace(BASE, "")})`);
        return () => page.unroute(node, slow);
      };
      const ws = await unlock();
      check(ws.length === N && ws.every((a) => /^0x[0-9a-fA-F]{40}$/.test(a)) && new Set(ws).size === N, `Bundler: unlocking shows ${N} bundle wallets (${ws.join(", ")})`);
      const signed = (await page.evaluate(() => window.__inkAsked || [])).map((m) => (/^0x[0-9a-f]*$/i.test(m) ? Buffer.from(m.slice(2), "hex").toString("utf8") : m));
      check(signed.length === 2 && signed[0] === signed[1] && /^INK Launcher bundle wallets\n/.test(signed[0]) && !OTHER_NAMES.test(signed[0]), `Bundler: a browser's first unlock asks twice for one text, in INK Launcher's own words: a wallet that signs differently each time would lose its bundle (${signed.length} asked: "${(signed[0] ?? "").replace(/\s+/g, " ").slice(0, 120)}")`);
      check((await desk.locator("[data-bundle-old]").count()) === 0, "Bundler: no talk of earlier wallets in a browser that has none");
      const open = (await desk.innerText()).replace(/\s+/g, " ");
      log(`NOTE Bundler: the desk after unlocking: ${open.slice(0, 1500)}`);
      check(/leaves about 0\.000002 ETH in each wallet/.test(open), "Bundler: the desk says what a sweep leaves behind");
      // (what it says of a fee, wherever it does; the token's own figures beside it have percentages of their own)
      const fees = open.match(/\bfee \d[\d.]*%[^.]*/gi) ?? [];
      check(fees.every((f) => /^fee 1% /i.test(f)) && fees.some((f) => /^fee 1% on buys and sells, no fee to fund wallets$/i.test(f)), `Bundler: the desk states its 1% bundle fee on buys and sells and no funding fee (${fees.join(" | ") || "nothing"})`);
      check(!/Auto orders|stop-loss|take-profit/i.test(open), "Bundler: no auto-orders panel on the desk");
      await brandCheck(page, "Bundler unlocked");
      await shot(page, "bundler-unlocked");

      // fund
      const start = await Promise.all(ws.map(eth));
      const meBeforeFund = await eth(ME);
      await desk.getByLabel("Amount per wallet").fill("0.02");
      await desk.getByRole("button", { name: "Fund", exact: true }).click(); // ("Funded" picks wallets)
      await landed("fund");
      const funded = await Promise.all(ws.map(eth));
      check(funded.every((b, k) => b - start[k] === EACH), `Bundler fund: one payment gives every wallet its 0.02 ETH, to the last unit (${funded.map((b, k) => formatEther(b - start[k])).join(", ")})`);
      const fundCost = meBeforeFund - (await eth(ME)) - EACH * BigInt(N);
      check(fundCost >= 0n && fundCost < 10n ** 15n, `Bundler fund: the paying wallet spent the ${formatEther(EACH * BigInt(N))} ETH it sent plus only gas (${formatEther(fundCost)} ETH)`);
      check((await eth(FEE_WALLET)) === feeBefore, "Bundler fund: no fee was taken (the fee wallet's balance is unchanged to the wei)");

      // Export keys, the last-resort recovery: the file's keys must control exactly the wallets on the desk.
      // (the keys are read here only to derive their addresses; none is printed)
      {
        let early = false;
        const asked = () => page.evaluate(() => window.__inkAsked || []), n0 = (await asked()).length;
        const seen = () => { early = true; };
        page.on("download", seen);
        await desk.getByRole("button", { name: "Export keys", exact: true }).click();
        const sure = desk.getByRole("button", { name: "Save the keys", exact: true });
        await sure.waitFor({ timeout: 10_000 });
        await page.waitForTimeout(700);
        page.off("download", seen);
        const said = await asked();
        check(!early && said.length === n0 + 1 && said.at(-1) === said[0] && (await desk.getByText("Whoever has this file has the wallets.").count()) === 1, `Bundler export: the first press writes nothing down: the wallet signs once more, and the page says what the file is (${said.length - n0} asked)`);
        const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), sure.click()]);
        const rows = require("fs").readFileSync(await dl.path(), "utf8").trim().split("\n");
        const { privateKeyToAccount } = require("viem/accounts");
        const pairs = rows.slice(1).map((r) => r.split(","));
        check(rows[0] === "address,private_key" && pairs.length === N && pairs.every(([a, k], i) => a === ws[i] && privateKeyToAccount(k.trim()).address.toLowerCase() === a.toLowerCase()), `Bundler export: the file lists the ${N} wallets in order and each key controls its address (${dl.suggestedFilename()})`);
        // (the text a wallet signs opens all of them: its signature is as secret as the keys)
        secrets.push(...pairs.map(([, k]) => k.trim()), await rpc("personal_sign", [said[0], ME]));
      }

      const sends = (a) => pub.getTransactionCount({ address: a }), sent0 = await Promise.all(ws.map(sends));
      // What the group's buy does to the price is worked out for all of them together before the first one signs: where that costs much it
      // is asked about, and one that would lose half or more is not sent (each wallet has 2 ETH for this, and what it had again after)
      {
        const deal = async (v) => { await desk.getByLabel("Buy per wallet").fill(v); await desk.getByRole("button", { name: "Buy", exact: true }).first().click(); const l = desk.locator("[data-desk-loss], [data-desk-group]"); await l.first().waitFor({ timeout: 60_000 }).catch(() => {}); const n = desk.locator("[data-desk-loss]"); return (await n.count()) ? [await n.first().getAttribute("data-desk-loss"), (await n.first().innerText()).replace(/\s+/g, " ").trim()] : ["fine", ""]; };
        const refresh = async () => { await desk.getByRole("button", { name: "Refresh", exact: true }).click(); await page.waitForTimeout(2_500); };
        await Promise.all(ws.map((w) => rpc("anvil_setBalance", [w, "0x" + (2n * 10n ** 18n).toString(16)]))); await refresh();
        await desk.getByRole("button", { name: "Same amount", exact: true }).first().click();
        const [stop, blocked] = await deal("1.5");
        await page.waitForTimeout(900); await desk.getByRole("button", { name: "Buy", exact: true }).first().click(); await page.waitForTimeout(4_000);
        check(stop === "stop" && /^This buy is blocked: you would pay \$[\d,.]+ and get about \$[\d,.]+ worth of \$\S+\. An amount this large moves the price against you\. (Buy less\.|Buy [\d.]+ ETH each instead)$/.test(blocked) && (await Promise.all(ws.map(sends))).every((n, k) => n === sent0[k]), `Bundler: ${N} wallets with 1.5 ETH each: a group's buy that would lose more than half is not sent, however often it is pressed ("${blocked || stop}")`);
        await shot(page, "bundler-blocked");
        let ask = ["fine", ""], each = "";
        for (each of ["0.03", "0.05", "0.08", "0.12", "0.2", "0.3", "0.45"]) { ask = await deal(each); if (ask[0] !== "fine") break; }
        const button = (await desk.getByRole("button", { name: /^Buy( anyway.*)?$/ }).first().innerText()).trim();
        check(ask[0] === "ask" && /^You pay \$[\d,.]+ and get about \$[\d,.]+ worth of \$\S+\. An amount this large moves the price against you\. Buy [\d.]+ ETH each instead$/.test(ask[1]) && /^Buy anyway, lose about \d+%$/.test(button) && (await Promise.all(ws.map(sends))).every((n, k) => n === sent0[k]), `Bundler: ${each} ETH each: what the group loses together stands there before anything is sent, and the button says it ("${ask[1] || ask[0]}", "${button}")`);
        await shot(page, "bundler-loses");
        const less = desk.locator("[data-desk-less]");
        if (await less.count()) await less.first().click();
        const small = await desk.getByLabel("Buy per wallet").inputValue(), [then] = await deal(small);
        check(Number(small) > 0 && Number(small) < Number(each) && then === "fine" && (await Promise.all(ws.map(sends))).every((n, k) => n === sent0[k]), `Bundler: one tap takes the amount beside it, and nothing is said against that one (${each} ETH each, then ${small}: ${then})`);
        await desk.getByLabel("Buy per wallet").fill("0.005");
        check((await desk.locator("[data-desk-loss]").count()) === 0 && (await desk.getByRole("button", { name: "Buy", exact: true }).count()) >= 1, "Bundler: another amount: what was said about the one before is gone");
        await Promise.all(ws.map((w, k) => rpc("anvil_setBalance", [w, "0x" + funded[k].toString(16)]))); await refresh();
      }
      // buy
      await desk.getByRole("button", { name: "Same amount", exact: true }).first().click();
      await desk.getByLabel("Buy per wallet").fill("0.005");
      // A round that does not go through whole: the third wallet cannot pay (its ETH is taken down to 0.00004 on the
      // fork), so its buy does not happen while the others land. Nothing of it may be lost or stuck, and once it has
      // its ETH again a buy for that wallet alone goes through.
      {
        const W3 = ws[2];
        await rpc("anvil_setBalance", [W3, "0x" + (4n * 10n ** 13n).toString(16)]);
        await desk.getByRole("button", { name: "Refresh", exact: true }).click();
        await page.waitForTimeout(2500);
        await desk.getByRole("button", { name: "Buy", exact: true }).first().click();
        // (the first buy of a token with several wallets: what it means for the token is said, and nothing is sent before it is pressed once more)
        const anyway = desk.getByRole("button", { name: /^Buy anyway/ });
        await anyway.waitFor({ timeout: 60_000 }).catch(() => {});
        const told = (await desk.locator("[data-desk-group]").innerText({ timeout: 5_000 }).catch(() => "nothing")).replace(/\s+/g, " ").trim();
        check(/^Your wallets would hold up to [\d.<]+% of the supply\. Checkers such as Codex can flag a token that one person buys with many wallets\. pump\.fun then hides it and stops buys there\.$/.test(told), `Bundler: before the first buy with several wallets the desk says what it means for the token (${told})`);
        await page.waitForTimeout(900); // (the second half of a double tap sends nothing)
        await anyway.click({ timeout: 15_000 });
        const since = Date.now();
        await page.getByText(new RegExp(`Results · ${N - 1} landed`)).first().waitFor({ timeout: 180_000 }).catch(() => {});
        const r = (await page.getByText(/Results · /).first().innerText().catch(() => "no results shown")).replace(/\s+/g, " ").trim(), good = new RegExp(`^Results · ${N - 1} landed · 1 (failed|sat out)${TOOK}$`).test(r);
        check(good, `Bundler part-way: ${N - 1} wallets bought and the one that cannot pay is reported, not hidden (${r})`);
        if (!good) await whyNot(page, since);
        const wethOf = (a) => pub.readContract({ address: "0x4200000000000000000000000000000000000006", abi: erc20, functionName: "balanceOf", args: [a] });
        check((await eth(W3)) === 4n * 10n ** 13n && (await bal(token, W3)) === 0n && (await wethOf(W3)) === 0n, "Bundler part-way: that wallet spent nothing and holds no token and no WETH");
        await rpc("anvil_setBalance", [W3, "0x" + funded[2].toString(16)]);
        // (and at once: a trade waits for the balances that are on their way)
        await desk.getByRole("button", { name: "Refresh", exact: true }).click();
        await desk.locator('label input[type="checkbox"]').nth(2).check();
        await desk.getByRole("button", { name: "Buy", exact: true }).first().click();
        const again = Date.now();
        await page.getByText(/Results · 1 landed/).first().waitFor({ timeout: 120_000 }).catch(() => {});
        const r2 = (await page.getByText(/Results · /).first().innerText().catch(() => "no results shown")).replace(/\s+/g, " ").trim(), alone = new RegExp(`^Results · 1 landed${TOOK}$`).test(r2) && (await bal(token, W3)) > 0n;
        check(alone, `Bundler part-way: with its ETH back, a buy for that wallet alone lands (${r2})`);
        if (!alone) await whyNot(page, again);
        await desk.getByRole("button", { name: "None", exact: true }).click();
        await page.waitForTimeout(1000);
      }
      const held = await Promise.all(ws.map((a) => bal(token, a)));
      const afterBuy = await Promise.all(ws.map(eth)), sent1 = await Promise.all(ws.map(sends));
      check(sent1.every((n, k) => n - sent0[k] === 1), `Bundler buy: one transaction per wallet, the fee in it (${sent1.map((n, k) => n - sent0[k]).join(" ")})`);
      check(held.every((h) => h > 0n), `Bundler buy: every wallet holds the token (${held.map((h) => String(h / 10n ** 18n)).join(", ")})`);
      check(afterBuy.every((b, k) => funded[k] - b >= BUY && funded[k] - b < BUY + 10n ** 15n), `Bundler buy: each wallet spent 0.005 ETH, the 1% fee in it, and gas (${afterBuy.map((b, k) => formatEther(funded[k] - b)).join(", ")})`);
      // (owner 2026-12-21: the bundler charges 1%) one fee per landed buy: N wallets bought 0.005 ETH each over the two rounds
      const feeAfterBuy = await eth(FEE_WALLET);
      check(feeAfterBuy - feeBefore === (BUY / 100n) * BigInt(N), `Bundler buy: the fee wallet received exactly 1% of every landed buy (${formatEther(feeAfterBuy - feeBefore)} ETH for ${N} buys of 0.005 ETH)`);
      // what the desk makes of it, from the site's own list of trades: 0.005 ETH each, and a gain or a loss, never "-"
      // (0.0₄12 is how the site writes 0.000012)
      const plain = (s) => s.replace(/\u2212/g, "-").replace(/0([\u2080-\u2089])/g, (_, d) => "0".repeat(d.charCodeAt(0) - 0x2080)).replace(/\s+/g, " ").trim();
      const sums = async () => { const m = /P&L ([+-]?[\d.,]+|-)(?: ETH\b)?.* Bought ([\d.,]+) ETH\b.* Sold ([\d.,]+) ETH\b.* Held worth ([\d.,]+|-)(?: ETH\b)?.* Supply ([\d.]+)%/.exec(plain(await desk.locator("[data-desk-sums]").innerText())); return m && { said: m[0], gain: m[1] === "-" ? null : Number(m[1]), paid: Number(m[2]), got: Number(m[3]), worth: m[4] === "-" ? null : Number(m[4]), share: Number(m[5]) }; };
      {
        const s = await waitFor(async () => { const x = await sums(); return x && x.gain !== null && x.paid > 0.0995 ? x : null; }, 60_000, "the desk's sums").catch(sums), share = held.reduce((a, h) => a + Number(h) / 1e25, 0); // (in percent of a billion tokens)
        check(!!s && Math.abs(s.paid - 0.1) < 0.0005 && s.gain !== null && Math.abs(s.gain) < 0.03 && Math.abs(s.worth - s.paid - s.gain) < 0.001, `Bundler: the desk says what the wallets paid, what they hold is worth and the difference (${s?.said ?? "no sums"})`);
        check(!!s && Math.abs(s.share - share) < 0.06, `Bundler: the share of the supply it says they hold is the chain's (${s?.share}%, on the chain ${share.toFixed(3)}%)`);
      }
      // The data on the same page (owner 2026-12-23): the token's figures, the chart with these wallets' buys on it, every trade
      // and everybody who holds it. Each is held against the chain, or against the list it was made from. On its own, so that a
      // miss here never stops the round.
      try {
        const data = desk.locator("[data-ink-desk-data]"), low = ws.map((w) => w.toLowerCase()), us = new Set([...low, ME.toLowerCase()]), tokens = (k) => Number(held[k]) / 1e18;
        const one = (sel) => data.locator(sel).first(), tap = async (sel) => { await one(sel).click({ timeout: 15_000 }); await page.waitForTimeout(250); };
        const figs = (of) => data.locator(`[data-of="${of}"] > div`).evaluateAll((es) => Object.fromEntries(es.map((e) => [e.querySelector("dt").textContent, [...e.querySelectorAll("dd")].map((d) => d.textContent.replace(/\s+/g, " ").trim()).join(" ")])));
        // (a row by its cells' names: who, tok, coin, value, cap, pl ...; `way` is what a trade did, `at` the wallet its link leads to)
        const rowsOf = (sel) => data.locator(sel).evaluateAll((es) => es.map((e) => ({ way: e.getAttribute("data-side"), at: /0x[0-9a-fA-F]{40}/.exec(e.querySelector('a[href*="/address/"]')?.getAttribute("href") ?? "")?.[0].toLowerCase() ?? "", ...Object.fromEntries([...e.querySelectorAll("[data-c]")].map((c) => [c.getAttribute("data-c"), c.textContent.replace(/\s+/g, " ").trim()])) })));
        const tape = async () => { if (await one("[data-desk-more]").count()) await tap("[data-desk-more]"); return rowsOf("[data-desk-lists] tbody tr"); }, people = () => rowsOf("[data-desk-holders] > li");

        const market = await waitFor(async () => { const f = await figs("market"), v = Object.values(f); return v.length === 8 && v.every((x) => x && x !== "-") ? f : null; }, 90_000, "the token's figures").catch(() => figs("market"));
        check(Object.keys(market).length === 8 && Object.values(market).every((v) => v && v !== "-" && !/NaN|undefined|WETH/.test(v)), `Bundler data: the token's figures are read (${Object.entries(market).map((x) => x.join(" ")).join(", ")})`);
        const read = await (await fetch(`${BASE}/api/ink-token/${token}/holders`)).json().catch(() => ({})), has = new Map((read.rows ?? []).map(([a, n]) => [a.toLowerCase(), n])), off = low.filter((w, k) => !(Math.abs((has.get(w) ?? 0) - tokens(k)) < 0.001));
        const same = await waitFor(async () => Number((await figs("market")).Holders) === read.count, 40_000, "the count of the holders").catch(() => false);
        check(off.length === 0 && same, `Bundler data: the list of holders has every wallet with the balance the chain gives, and the page counts as many (${N - off.length} of ${N} right; ${read.count} holders, the page says ${(await figs("market")).Holders})`);
        const drawn = await waitFor(() => data.locator("#ink-desk-chart canvas").evaluateAll((es) => es.map((e) => e.getBoundingClientRect()).reduce((m, r) => (r.width > m[0] ? [Math.round(r.width), Math.round(r.height)] : m), [0, 0])).then((m) => (m[0] > 300 && m[1] > 200 ? m : null)), 60_000, "the chart drawn").catch(() => null);
        check(!!drawn && /Your buys/.test(await one("#ink-desk-chart").innerText()), `Bundler data: the chart is drawn and names the marks of the wallets' own trades (${drawn ? drawn.join(" x ") : "not drawn"})`);

        // who traded: the newest trades are these wallets' buys, by their numbers
        await one("[data-desk-lists] tbody tr").waitFor({ timeout: 60_000 });
        await tap('[data-desk-whose="mine"]');
        const mine = await tape(), buys = mine.filter((r) => low.includes(r.at));
        check(new Set(buys.map((r) => r.at)).size === N && mine.every((r) => us.has(r.at)) && buys.every((r) => r.way === "buy" && r.who.endsWith(`W${low.indexOf(r.at) + 1}`) && Math.abs(parseFloat(r.coin) - 0.005) < 0.0002 && /^\$\d/.test(r.value) && /^\$\d/.test(r.cap)), `Bundler data: "Mine" lists the ${N} buys by the wallets' numbers, each in ETH and dollars and at its market cap (${buys.length} of ${mine.length} rows, the first: ${JSON.stringify(buys[0] ?? null)})`);
        await tap('[data-desk-side="sell"]');
        const sells = await tape();
        await tap('[data-desk-side="sell"]'); await tap('[data-desk-whose="others"]');
        const others = await tape();
        await tap('[data-desk-whose="all"]');
        check(sells.every((r) => r.way === "sell" && r.at === ME.toLowerCase()) && others.every((r) => !us.has(r.at)), `Bundler data: "Sells" and "Others" leave out what they say (${sells.length} own sells, none of them by these wallets; ${others.length} trades of others)`);
        await desk.locator(`[data-desk-wallets] [data-desk-look="${ws[0]}" i]`).click({ timeout: 15_000 });
        await one("[data-desk-all]").waitFor({ timeout: 10_000 });
        const alone = await tape(), its = plain(await one("[data-desk-look-at]").innerText()), named = plain(await one("[data-desk-all]").innerText());
        await tap("[data-desk-all]");
        check(alone.length === 1 && alone[0].at === low[0] && /^W1 0x/.test(its) && /^W1 0x/.test(named) && (await tape()).length > 1, `Bundler data: a press on a wallet shows its own trades with what it holds and made, another press everybody's again (${alone.length} trade; ${its.slice(0, 180)})`);
        await view(page, "bundler-chart", "#ink-desk-chart", 90);

        // who holds it
        await tap('[data-desk-tab="holders"]');
        await one("[data-desk-holders] > li").waitFor({ timeout: 40_000 });
        const ranks = {};
        for (const r of ["winners", "losers", "newest", "longest", "left", "largest"]) { await tap(`[data-desk-rank="${r}"]`); ranks[r] = await people(); }
        const share = (r) => Number(/([\d.]+)%/.exec(r.tok ?? "")?.[1] ?? NaN), falls = ranks.largest.every((r, i, l) => !i || !(share(r) > share(l[i - 1])));
        check(ranks.winners.every((r) => /^\+/.test(r.pl)) && ranks.losers.every((r) => /^[-\u2212]\d/.test(r.pl)) && ranks.winners.length + ranks.losers.length > 0 && ranks.left.every((r) => /^0 /.test(r.tok)) && ranks.largest.length > 0 && falls, `Bundler data: each list of holders has who belongs on it, in its order (${Object.entries(ranks).map(([k, l]) => `${k} ${l.length}`).join(", ")})`);
        await tap('[data-desk-whose="mine"]');
        const own = await figs("holders"), ours = await people(), I = (await bal(token, ME)) > 0n ? 1 : 0;
        check(Number(own.Holders) === N + I && Object.values(own).every((v) => v && !/NaN|undefined|WETH/.test(v)) && ours.filter((r) => low.includes(r.at)).every((r) => Math.abs(share(r) - tokens(low.indexOf(r.at)) / 1e7) < 0.06), `Bundler data: "Mine" adds up these wallets alone, each with its share on the chain (${Object.entries(own).map((x) => x.join(" ")).join(", ")})`);
        const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), one("[data-desk-save]").click()]), sheet = fs.readFileSync(await dl.path(), "utf8").trim().split("\n"), lines = sheet.slice(1).map((l) => l.split(","));
        const right = low.filter((w, k) => { const l = lines.find((x) => x[0].toLowerCase() === w); return !!l && l[1] === `W${k + 1}` && Math.abs(Number(l[2]) - tokens(k)) < 0.001 && Math.abs(Number(l[6]) - 0.005) < 0.00005; }).length;
        check(/^address,name,tokens,/.test(sheet[0]) && lines.length === N + I && right === N && !/NaN|undefined/.test(sheet.join()), `Bundler data: the downloaded list has the same wallets with their tokens and what they paid (${dl.suggestedFilename()}, ${lines.length} rows, ${right} of ${N} right)`);
        await shot(page, "bundler-holders");
        await tap('[data-desk-whose="all"]'); await tap('[data-desk-tab="trades"]');

        // where it stands: beside the desk on a wide screen, below it on any other, and never past the edge
        const bad = [];
        for (const width of [1440, 1280, 1024, 820, 430, 375, 320]) {
          await page.setViewportSize({ width, height: 900 }); await page.waitForTimeout(500);
          const at = await page.evaluate(() => { const b = (q) => document.querySelector(q).getBoundingClientRect(), l = b("[data-desk-sums]"), r = b("#ink-desk-chart"); return { beside: r.left >= l.right, under: r.top >= l.bottom, over: document.documentElement.scrollWidth - innerWidth }; }), out = await page.evaluate(sticksOut);
          if (at.over > 1 || out.length || !(width >= 1280 ? at.beside : at.under)) bad.push(`${width} px: ${JSON.stringify(at)} ${out.join(" | ")}`);
        }
        check(bad.length === 0, `Bundler data: beside the desk from 1280 px on, below it on anything smaller, nothing past the edge (${bad.join("; ") || "seen at seven widths, 1440 to 320 px"})`);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
        await desk.locator("[data-desk-jump]").click({ timeout: 10_000 });
        const there = await waitFor(() => page.evaluate(() => { const t = document.querySelector("#ink-desk-chart").getBoundingClientRect().top; return t > -5 && t < 300 ? `${Math.round(t)} px from the top` : null; }), 8_000, "the chart in view").catch(() => "");
        check(!!there, `Bundler data: on a phone one press leads from the wallets to the chart (${there || "not in view"})`);
      } catch (e) { check(false, `Bundler data: the look at the figures, the chart, the trades and the holders ran to the end (${String(e?.message ?? e).split("\n")[0].slice(0, 260)})`); }
      finally { await page.setViewportSize({ width: 1280, height: 900 }); }
      await shot(page, "bundler-bought");

      // The site's storage is wiped in the middle (as a phone does on its own): local and session storage, IndexedDB
      // and cookies all cleared, then a reload. Nothing is left but the connected wallet's signature, and the same
      // wallets must come back from it with their funds.
      await page.context().clearCookies();
      const wiped = await page.evaluate(async () => {
        localStorage.clear(); sessionStorage.clear();
        for (const d of (await indexedDB.databases?.()) ?? []) if (d.name) indexedDB.deleteDatabase(d.name);
        return localStorage.length + sessionStorage.length;
      });
      await page.reload({ waitUntil: "networkidle" });
      check(wiped === 0 && (await page.evaluate(() => Object.keys(localStorage).filter((k) => /bundle|wallet-set|wset/i.test(k)).length)) === 0, "Bundler: the site's storage was wiped (no saved bundle wallets left in the browser)");
      {
        const cb = page.locator('button[aria-label="Connect wallet"]:visible').first();
        await page.waitForTimeout(2500);
        if (await cb.count()) {
          await cb.click();
          const pick = page.getByRole("button", { name: /MetaMask/ }).first();
          await waitFor(async () => { if (!(await page.locator('button[aria-label="Connect wallet"]:visible').count())) return true; if (await pick.isVisible().catch(() => false)) await pick.click({ timeout: 5_000 }).catch(() => {}); return false; }, 60_000, "wallet connected again after the wipe");
        }
      }
      await desk.locator("input").first().waitFor({ timeout: 60_000 });
      await desk.getByRole("button", { name: /Unlock bundle wallets/i }).waitFor({ timeout: 60_000 });
      const again = await unlock();
      check(again.join() === ws.join(), `Bundler: after the wipe the same ${N} wallets come back from the signature alone (${again.slice(0, 3).join(", ")}, ...)`);
      {
        const [e2, t2] = [await Promise.all(again.map(eth)), await Promise.all(again.map((a) => bal(token, a)))];
        check(e2.every((b, k) => b === afterBuy[k]) && t2.every((h, k) => h === held[k]), "Bundler: those wallets still hold exactly the ETH and tokens they had before the wipe");
      }

      // nobody has said how much yet, and every wallet is in it: one press would sell half of everything. It is said first, in dollars
      {
        await waitFor(async () => { const x = await sums(); return x && x.worth > 0; }, 60_000, "what the wallets hold is worth").catch(() => {});
        await desk.getByRole("button", { name: "Sell", exact: true }).first().click();
        const whole = desk.locator("[data-desk-whole]"), says = await whole.first().waitFor({ timeout: 60_000 }).then(async () => (await whole.first().innerText()).replace(/\s+/g, " ").trim(), () => "nothing");
        const button = await desk.getByRole("button", { name: `Sell from all ${N}`, exact: true }).count(), now = await Promise.all(again.map((a) => bal(token, a)));
        check(new RegExp(`^All ${N} wallets sell 50% of what they hold, about \\$[\\d,.]+\\.$`).test(says) && button >= 1 && now.every((h, k) => h === held[k]), `Bundler: a sale from all ${N} wallets with nothing chosen is said first, and sells nothing yet ("${says}")`);
        await shot(page, "bundler-whole");
      }
      // sell everything
      await desk.getByRole("button", { name: "100%", exact: true }).first().click();
      const sold = await halfway(async () => {
        await desk.getByRole("button", { name: "Sell", exact: true }).first().click();
        // (no wallet is ticked, and another part is another question: it goes on the next press, which stands for what the sale loses as well)
        const sure = desk.getByRole("button", { name: /^Sell (?:anyway|from all)/ }).first();
        await Promise.race([sure.waitFor({ timeout: 60_000 }), page.locator("[data-desk-sending]").waitFor({ state: "attached", timeout: 60_000 })]).catch(() => {});
        const asked = await sure.isVisible().catch(() => false), word = asked ? (await sure.innerText()).trim() : "nothing", says = (await desk.locator("[data-desk-whole]").first().innerText({ timeout: 2_000 }).catch(() => "nothing")).replace(/\s+/g, " ").trim();
        check(asked && new RegExp(`^All ${N} wallets sell 100% of what they hold, about \\$[\\d,.]+\\.$`).test(says) && (await Promise.all(again.map((a) => bal(token, a)))).every((h, k) => h === held[k]), `Bundler: another part of what all ${N} wallets hold is said first as well ("${says}", button "${word}")`);
        if (asked) { await page.waitForTimeout(900); await sure.click(); }
      }, () => { const a = [...document.querySelectorAll("a[href]")].find((x) => x.offsetParent !== null && x.origin === location.origin && x.pathname === location.pathname && !x.search && !x.hash); if (!a) return "no link"; a.click(); return "done"; }, "a tap on the menu's own \"Bundler\"");
      await landed("sell"); await sold();
      const left = await Promise.all(ws.map((a) => bal(token, a)));
      const afterSell = await Promise.all(ws.map(eth));
      check(left.every((h) => h === 0n), `Bundler sell: no wallet holds any of the token (${left.join(", ")})`);
      const sent2 = await Promise.all(ws.map(sends));
      check(sent2.every((n, k) => n - sent1[k] <= 2), `Bundler sell: at most two transactions per wallet the first time, one of them the allowance (${sent2.map((n, k) => n - sent1[k]).join(" ")})`);
      check(afterSell.every((b, k) => b > afterBuy[k]), `Bundler sell: every wallet got ETH back (${afterSell.map((b, k) => formatEther(b - afterBuy[k])).join(", ")})`);
      const wethAbi = erc20;
      const weth = await Promise.all(ws.map((a) => pub.readContract({ address: "0x4200000000000000000000000000000000000006", abi: wethAbi, functionName: "balanceOf", args: [a] })));
      check(weth.every((w) => w === 0n), `Bundler sell: no wallet is left holding WETH (${weth.join(", ")})`);
      const feeAfterSell = await eth(FEE_WALLET);
      {
        const sellFee = feeAfterSell - feeAfterBuy;
        const back = afterSell.reduce((a, b, k) => a + (b - afterBuy[k]), 0n);
        const share = Number(sellFee) / Number(sellFee + back);
        check(sellFee > 0n && share > 0.008 && share < 0.012, `Bundler sell: the fee wallet received 1% of what the sales returned (${formatEther(sellFee)} ETH, ${(share * 100).toFixed(2)}% of ${formatEther(sellFee + back)} ETH)`);
        // and the desk's own sums: nothing is held, and the gain is what came back less what was paid
        const s = await waitFor(async () => { const x = await sums(); return x && x.worth === 0 && x.got > 0 && x.gain !== null ? x : null; }, 60_000, "the desk's sums after the sale").catch(sums);
        check(!!s && s.worth === 0 && s.gain !== null && Math.abs(s.gain - (s.got - s.paid)) < 0.0005 && Math.abs(s.got - 99 * Number(formatEther(sellFee))) < 0.0003 && s.got > Number(formatEther(back)), `Bundler sell: the desk's gain is what the sales paid less what was paid, and the chain says the same (${s?.said ?? "no sums"}; by the 1% that the fee wallet got the sales paid ${(99 * Number(formatEther(sellFee))).toFixed(5)} ETH, and ${formatEther(back)} of it is left after the wallets' network fees)`);
      }

      // sweep back to the paying wallet
      // (to a fresh address: the desk refuses to sweep to a published test wallet, which the test's own wallet is)
      await desk.getByLabel("Sweep destination").fill(ME);
      await desk.getByRole("button", { name: "Sweep", exact: true }).first().click();
      await page.waitForTimeout(2500);
      check((await Promise.all(ws.map(eth))).every((b, k) => b === afterSell[k]), "Bundler sweep: a sweep to a published test wallet is refused and moves nothing");
      const DEST = require("viem/accounts").privateKeyToAccount(require("viem/accounts").generatePrivateKey()).address;
      for (const [what, to, says] of [["the token's own address", token, /turns ETH back/], ["an address with a typo in it", DEST.replace(/[0-9](?=[0-9a-fA-F]*$)/, (d) => String((Number(d) + 1) % 10)), /typo|not an address|mistyped|wrong/i]]) {
        await desk.getByLabel("Sweep destination").fill(to);
        await desk.getByRole("button", { name: "Sweep", exact: true }).first().click();
        const said = await page.getByText(says).first().waitFor({ timeout: 20_000 }).then(async () => (await page.getByText(says).first().innerText()).replace(/\s+/g, " ").slice(0, 160), () => "");
        await page.waitForTimeout(1500);
        check(!!said && (await Promise.all(ws.map(eth))).every((b, k) => b === afterSell[k]), `Bundler sweep: ${what} is refused with a reason and nothing moves ("${said}")`);
      }
      const meBeforeSweep = await eth(DEST);
      await desk.getByLabel("Sweep destination").fill(DEST);
      await desk.getByRole("button", { name: "Sweep", exact: true }).first().click();
      {
        const note = desk.locator("[data-desk-there]"), says = await note.waitFor({ timeout: 60_000 }).then(async () => (await note.innerText()).replace(/\s+/g, " ").trim(), () => "nothing");
        await page.waitForTimeout(900); // (the second half of a double tap sends nothing)
        check(says.includes(DEST) && /cannot be undone/.test(says) && (await Promise.all(ws.map(eth))).every((b, k) => b === afterSell[k]), `Bundler sweep: an address that is not the connected wallet's is shown in full first, and nothing moves ("${says}")`);
        await shot(page, "bundler-sweep-there");
      }
      // (the Bundler's first page lies before the desk of a token when that was picked from its list)
      await page.evaluate(() => { const at = location.href; history.replaceState(history.state, "", location.pathname); history.pushState(history.state, "", at); });
      const swept = await halfway(() => desk.getByRole("button", { name: "Sweep there", exact: true }).first().click(), () => { history.back(); return "done"; }, "\"Back\"");
      await landed("sweep"); await swept();
      const end = await Promise.all(ws.map(eth));
      const got = (await eth(DEST)) - meBeforeSweep;
      const sumBefore = afterSell.reduce((a, b) => a + b, 0n), sumEnd = end.reduce((a, b) => a + b, 0n);
      const gas = sumBefore - sumEnd - got;
      check(got > 0n && gas >= 0n && gas < 10n ** 15n, `Bundler sweep: what left the wallets arrived at the sweep address, less only gas (left ${formatEther(sumBefore - sumEnd)}, arrived ${formatEther(got)}, gas ${formatEther(gas)} ETH)`);
      check(end.every((b) => b < 3n * 10n ** 13n), `Bundler sweep: each wallet is emptied but for the gas reserve the desk states, under 0.00003 ETH (${end.map((b) => formatEther(b)).join(", ")} ETH left)`);
      check((await eth(FEE_WALLET)) === feeAfterSell, "Bundler sweep: no fee was taken (the fee wallet's balance is unchanged to the wei)");
      log(`NOTE Bundler round: ${N} wallets, funded ${formatEther(EACH * BigInt(N))} ETH, swept back ${formatEther(got)} ETH; the difference ${formatEther(EACH * BigInt(N) - got)} ETH is trading cost and gas`);
      await shot(page, "bundler-swept");

      // Wallets opened here before INK Launcher had its own text: a browser that lists such a set is offered the way to it,
      // and it opens exactly the wallets the earlier text makes (worked out here from the wallet's own signature).
      const { keccak256, concatHex, stringToHex, toHex } = require("viem");
      const earlier = JSON.parse(/BUNDLE_DERIVE_MESSAGE =\s*("(?:[^"\\]|\\.)*")/.exec(fs.readFileSync("lib/bundleDerive.ts", "utf8"))[1]);
      const tag = JSON.parse(/V2_TAG = toHex\(("[^"]+")\)/.exec(fs.readFileSync("lib/bundleDerive.ts", "utf8"))[1]);
      const seed = keccak256(await rpc("personal_sign", [stringToHex(earlier), ME]));
      const expect = [0, 1].map((i) => require("viem/accounts").privateKeyToAccount(keccak256(concatHex([stringToHex(tag), seed, token.toLowerCase(), toHex(i, { size: 8 })]))).address);
      await page.evaluate((k) => localStorage.setItem(k, JSON.stringify({ v: 1, active: ["t0", "t1"], archived: [], next: 2 })), `bundle:set:v1:ink-mainnet:${ME.toLowerCase()}:${token.toLowerCase()}`);
      await page.reload({ waitUntil: "networkidle" });
      const back = desk.locator("[data-bundle-old]");
      await back.waitFor({ timeout: 60_000 });
      await back.click();
      await desk.getByRole("button", { name: /Unlock bundle wallets/i }).click({ timeout: 15_000 });
      const links = desk.locator('label a[href*="/address/"]');
      await links.nth(1).waitFor({ timeout: 60_000 });
      const shown = await links.evaluateAll((as) => as.map((a) => (a.getAttribute("href") || "").split("/address/")[1].split(/[?#/]/)[0]));
      check(shown.join().toLowerCase() === expect.join().toLowerCase() && !ws.some((w) => shown.includes(w)), `Bundler: wallets opened with the earlier text are still reached with one tap (${shown.join(", ")})`);
      await back.click();
      check((await unlock()).join() === ws.join(), "Bundler: a second tap brings INK Launcher's own set back");
    } catch (e) { check(false, `Bundler: the full round ran to the end (${String(e?.message ?? e).slice(0, 300)})`); }
    // The same page in the hand of somebody without a wallet: an address typed in opens the desk on its data, every control is
    // large enough for a finger, and the cross leads back to the lists.
    if (token) try {
      const c = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
      watchApi(c);
      try {
        const pg = await c.newPage(), desk = pg.locator("[data-ink-bundle-desk]"), picks = desk.locator("[data-ink-bundle-pick] a"), small = [];
        await pg.goto(`${BASE}/ink/bundle`, { waitUntil: "networkidle" });
        await picks.first().waitFor({ timeout: 60_000 });
        await desk.locator("input").first().fill(token);
        await desk.getByRole("button", { name: "Load", exact: true }).tap();
        await desk.locator("[data-desk-lists] tbody tr").first().waitFor({ timeout: 60_000 });
        await desk.locator("#ink-desk-chart canvas").first().waitFor({ timeout: 60_000 });
        check((await picks.count()) === 0 && (await desk.locator("[data-desk-wallets]").count()) === 0, "Bundler on a phone: a token typed in opens on its chart and trades, without a wallet, and the lists of tokens make room");
        // (the chart's own row of small buttons as on the token's page: 38 px; a cross with the unseen edge it carries)
        const measure = async () => small.push(...(await desk.locator("button, select, .ink-x").evaluateAll((es) => es.filter((e) => e.offsetParent).map((e) => { const a = getComputedStyle(e, "::after"), edge = e.matches(".ink-x") ? -(parseFloat(a.top) + parseFloat(a.bottom)) || 0 : 0; return { t: (e.getAttribute("aria-label") || e.innerText || "?").replace(/\s+/g, " ").trim().slice(0, 24), h: Math.round(e.getBoundingClientRect().height + edge), least: e.closest("#ink-desk-chart") ? 38 : 44 }; }).filter((x) => x.h < x.least)))), wide = [];
        // (a window as tall as the page: a picture of the full page would give this browser a mouse's sizes from then on)
        const picture = async (name) => {
          await pg.setViewportSize({ width: 390, height: await pg.evaluate(() => document.documentElement.scrollHeight) }); await pg.waitForTimeout(400);
          await pg.screenshot({ path: `${SHOTS}/${name}.png` });
          await pg.setViewportSize({ width: 390, height: 844 }); await pg.waitForTimeout(300);
        };
        await measure();
        await picture("bundler-phone-trades");
        await desk.locator('[data-desk-tab="holders"]').tap();
        await desk.locator("[data-desk-holders] > li").first().waitFor({ timeout: 40_000 });
        await pg.waitForTimeout(500);
        await measure();
        await picture("bundler-phone-holders");
        for (const width of [320, 375, 430]) { await pg.setViewportSize({ width, height: 844 }); await pg.waitForTimeout(400); wide.push(...(await pg.evaluate(sticksOut)).map((x) => `${width} px: ${x}`)); }
        check(small.length === 0 && wide.length === 0, `Bundler on a phone: every control of the desk and its data is at least 44 px high and inside the screen (${[...small.map((x) => `${x.t} ${x.h} px`), ...wide].slice(0, 6).join(", ") || "all of them"})`);
        await desk.locator('[data-desk-whose="mine"]').tap();
        check(/No wallet is on this list yet/.test(await desk.locator("[data-desk-none]").innerText({ timeout: 10_000 }).catch(() => "")), "Bundler on a phone: without wallets of one's own \"Mine\" is an empty list that says so");
        await desk.locator("[data-desk-close]").tap();
        check(await picks.first().waitFor({ timeout: 60_000 }).then(() => true, () => false), "Bundler on a phone: the cross leads back to the lists of tokens");
      } finally { await c.close(); }
    } catch (e) { check(false, `Bundler on a phone: the look at the data ran to the end (${String(e?.message ?? e).split("\n")[0].slice(0, 260)})`); }
    // The visitor's own wallets on the desk: two keys made here for this run, none is printed. They come in, trade there beside
    // the others, are back after a reload with nothing but the wallet's signature, and leave when told to.
    if (token) try {
      const A = require("viem/accounts"), keys = [0, 1].map(() => A.generatePrivateKey()), own = keys.map((k) => A.privateKeyToAccount(k).address), eth = (a) => pub.getBalance({ address: a });
      const desk = page.locator("[data-ink-bundle-desk]"), rows = desk.locator("label", { has: page.locator("[data-desk-own]") }), FEE_WALLET = "0xa6274c9b22C127143B201294EDdc51C344444444";
      const names = () => rows.locator('a[href*="/address/"]').evaluateAll((as) => as.map((a) => a.getAttribute("href").split("/address/")[1].split(/[?#/]/)[0]));
      const same = (l) => [...l].sort().join() === [...own].sort().join(), press = (name) => desk.getByRole("button", { name, exact: true }).first().click({ timeout: 20_000 });
      const each = (read, good, what) => waitFor(async () => { const v = await Promise.all(own.map(read)); return v.every(good) ? v : null; }, 120_000, what).catch(() => Promise.all(own.map(read)));
      const there = () => waitFor(async () => { const l = await names(); return same(l) ? l : null; }, 60_000, "the imported wallets on the list").catch(names);
      await page.goto(`${BASE}/ink/bundle?token=${token}`, { waitUntil: "networkidle" });
      await desk.locator("[data-ink-own-open]").click({ timeout: 60_000 });
      const field = desk.locator("[data-ink-own-keys]"), go = desk.locator("[data-ink-own-go]"), waits = () => desk.locator("[data-ink-own-held]").getAttribute("data-ink-own-held", { timeout: 5_000 }).catch(() => "0");
      secrets.push(...keys);
      await field.fill(own.join("\n"));
      const no = (await desk.locator("[data-ink-own-no]").innerText({ timeout: 10_000 }).catch(() => "")).trim();
      check(/address/i.test(no) && (await go.isDisabled()), `Bundler import: a list of addresses is not taken for keys, and the page says so ("${no}")`);
      await field.fill("");
      await pasteInto(page, field, keys.join("\n"));
      const n = await waits(), how = await field.evaluate((e) => ({ off: [e.autocomplete, e.spellcheck].join(), stands: e.value.length }));
      // (a few characters typed by hand stay in the field, to be corrected: they stand there as dots. A piece of twenty and more at once is
      // a phone's keyboard putting in what was copied, and leaves the field like any paste)
      await field.fill(keys[0].slice(0, 12)); how.dots = await field.evaluate((e) => getComputedStyle(e).webkitTextSecurity); await field.fill("");
      check(n === "2" && how.dots === "disc" && how.off === "off,false" && how.stands === 0 && /^Import 2 wallets$/.test((await go.innerText()).trim()), `Bundler import: two pasted keys are counted, and neither stands in the field (${n} read, ${JSON.stringify(how)}, "${(await go.innerText()).trim()}")`);
      // closed without an import, nothing of them waits there; typed in one go they are taken out of the field all the same
      await desk.locator("[data-ink-own-open]").click(); await desk.locator("[data-ink-own-open]").click();
      const gone = (await desk.locator("[data-ink-own-held]").count()) === 0;
      await field.fill(keys[0]); const one = [await waits(), (await field.inputValue()).length];
      await pasteInto(page, field, keys.join("\n")); const two = await waits();
      check(gone && one.join() === "1,0" && two === "2", `Bundler import: "Close" lets go of what was not imported, and a key put in twice counts once (${gone ? "gone" : "still there"}, ${one.join(" in the field with length ")}, then ${two})`);
      // (from here on it is written down how long the page's one thread is held up at a time)
      await page.evaluate(() => { const l = (window.__held = []); new PerformanceObserver((o) => { for (const e of o.getEntries()) l.push(Math.round(e.duration)); }).observe({ type: "longtask" }); });
      await go.click();
      const got = await there();
      check(same(got), `Bundler import: both wallets stand on the list, marked as imported (${got.join(", ") || "none"})`);
      const all = await keptBy(page), plain = secretsIn(all, secrets.map(piecesOf));
      check(plain === 0 && (await desk.locator("[data-ink-own-keys]").count()) === 0, `Bundler import: none of ${secrets.length} secrets lies readable in the browser's stores, databases, cookies or in the page, and the field is gone (${plain} readable in ${Math.round(all.length / 1024)} KB)`);
      const pressed = Date.now(); let why = "";
      await desk.locator("[data-ink-own-clip]").click({ timeout: 40_000 }).catch((e) => { why = String(e?.message ?? e).replace(/\x1b\[\d+m/g, "").replace(/\s+/g, " ").slice(0, 900); });
      const took = Date.now() - pressed, held = await page.evaluate(() => window.__held);
      log(`NOTE Bundler import: the press on "Clear the clipboard" took ${took} ms; since the import the page was held up ${held.length} times for ${held.reduce((a, b) => a + b, 0)} ms in all, ${Math.max(0, ...held)} ms at the longest`);
      const clip = await waitFor(async () => (await page.evaluate(() => navigator.clipboard.readText())) === "", 10_000, "the clipboard empty").catch(() => false);
      check(!!clip, `Bundler import: afterwards one press empties the clipboard the keys were copied to${why ? ` (${why})` : ""}`);
      // fund, buy and sell with these two alone
      await press("Imported");
      await desk.getByLabel("Amount per wallet").fill("0.02");
      await press("Fund");
      const paid = await each(eth, (b) => b === 20_000_000_000_000_000n, "the imported wallets funded");
      check(paid.every((b) => b === 20_000_000_000_000_000n), `Bundler import: they are funded like the others (${paid.map((b) => formatEther(b)).join(", ")} ETH)`);
      const fee0 = await eth(FEE_WALLET);
      await press("Same amount");
      await desk.getByLabel("Buy per wallet").fill("0.005");
      await press("Buy");
      await desk.getByRole("button", { name: /^Buy anyway/ }).waitFor({ timeout: 60_000 });
      await page.waitForTimeout(900); // (the second half of a double tap sends nothing)
      await desk.getByRole("button", { name: /^Buy anyway/ }).click();
      const bags = await each((a) => bal(token, a), (h) => h > 0n, "the imported wallets' buys");
      check(bags.every((h) => h > 0n), `Bundler import: both buy the token (${bags.map((h) => String(h / 10n ** 18n)).join(", ")})`);
      const fee1 = await waitFor(async () => { const b = await eth(FEE_WALLET); return b > fee0 ? b : null; }, 20_000, "the 1% fee").catch(() => fee0);
      check(fee1 - fee0 === 100_000_000_000_000n, `Bundler import: the same 1% fee on their buys (${formatEther(fee1 - fee0)} ETH for two buys of 0.005 ETH)`);
      await desk.locator("[data-ink-own-open]").click();
      await view(page, "bundler-own", "[data-ink-own]", 140);
      await shot(page, "bundler-own-whole");
      // a reload: the page has forgotten the keys, the browser keeps them under the wallet's signature
      await page.reload({ waitUntil: "networkidle" });
      check((await names()).length === 0, "Bundler import: before the wallet has signed nothing of them is shown");
      await desk.getByRole("button", { name: /Unlock bundle wallets/i }).click({ timeout: 60_000 });
      const back = await there();
      check(same(back), `Bundler import: after a reload the wallet's signature brings both back (${back.join(", ") || "none"})`);
      await press("Lock");
      const shut = await waitFor(async () => (await names()).length === 0 && (await desk.getByRole("button", { name: /Unlock bundle wallets/i }).count()) === 1, 10_000, "the desk locked").catch(() => false);
      await desk.getByRole("button", { name: /Unlock bundle wallets/i }).click({ timeout: 20_000 });
      const anew = await there();
      check(!!shut && same(anew), `Bundler: "Lock" takes every wallet off the page at once, and only the wallet's signature brings them back (${shut ? "locked" : "still open"}, then ${anew.length})`);
      const before = await Promise.all(own.map(eth));
      await press("Imported"); await press("100%"); await press("Sell");
      const left = await each((a) => bal(token, a), (h) => h === 0n, "the imported wallets' sales");
      const after = await each(eth, (b) => own.every((_, i) => b !== before[i]), "the ETH of the sales"), wrapped = await Promise.all(own.map((a) => bal("0x4200000000000000000000000000000000000006", a)));
      check(left.every((h) => h === 0n) && after.every((b, i) => b > before[i]) && wrapped.every((w) => w === 0n), `Bundler import: both sell all of it for plain ETH (${after.map((b, i) => formatEther(b - before[i])).join(", ")} ETH)`);
      const DEST = A.privateKeyToAccount(A.generatePrivateKey()).address;
      await desk.getByLabel("Sweep destination").fill(DEST);
      await press("Imported"); await press("Sweep");
      await desk.locator("[data-desk-there]").waitFor({ timeout: 60_000 }); await page.waitForTimeout(900); await press("Sweep there");
      const end = await each(eth, (b) => b < 3n * 10n ** 13n, "the imported wallets swept");
      check(end.every((b) => b < 3n * 10n ** 13n) && (await eth(DEST)) > 0n, `Bundler import: they are swept like the others (${end.map((b) => formatEther(b)).join(", ")} ETH left)`);
      // and forgotten, after a second press
      await press("None");
      await desk.locator("[data-ink-own-open]").click();
      const forget = desk.locator("[data-ink-own-forget]");
      await forget.click();
      check((await names()).length === 2 && /key/i.test(await desk.locator("[data-ink-own-sure]").innerText().catch(() => "")), "Bundler import: the first press on forgetting them only says what it does");
      await forget.click();
      await waitFor(async () => (await names()).length === 0, 30_000, "the imported wallets forgotten").catch(() => {});
      const kept = await page.evaluate(() => Object.entries({ ...localStorage }).filter(([k, v]) => k.startsWith("ink:bundle:own:") && /"ct"/.test(v)).length);
      check((await names()).length === 0 && kept === 0, `Bundler import: once forgotten they are off the list and out of the browser (${kept} kept)`);
    } catch (e) { check(false, `Bundler import: the round with imported wallets ran to the end (${String(e?.message ?? e).slice(0, 300)})`); }
    // What went out all that time, and what the page's own rule lets out
    if (token) try {
      const A = require("viem/accounts"), out = ear.with(secrets.map(piecesOf)), hosts = ear.hosts(), sent = ear.n;
      const may = new Set([new URL(BASE).host, new URL(RPC).host, "rpc-gel.inkonchain.com", "rpc-qnd.inkonchain.com", "ink.gateway.tenderly.co", "ink.drpc.org", "cdn.dexscreener.com"]), odd = hosts.filter((h) => !may.has(h));
      check(secrets.length >= 23 && sent > 100 && out.length === 0, `Keys: ${sent} requests left the Bundler while ${secrets.length} secrets were in it, and none carries one, whole or in part (${out.join(", ") || "none"})`);
      check(odd.length === 0, `Keys: the Bundler speaks to this site and to Ink's nodes, and to nobody else (${hosts.join(", ")}${odd.length ? `; not meant: ${odd.join(", ")}` : ""})`);
      check(barred.length === 0, `Keys: nothing the Bundler itself does is refused by its page's rule (${barred.slice(0, 3).join(" | ") || "nothing"})`);
      const ruleOf = async (path) => (await fetch(`${BASE}${path}`)).headers.get("content-security-policy") ?? "", rule = await ruleOf("/ink/bundle"), usual = await ruleOf("/ink/terminal");
      check(/(^|; )default-src 'self';/.test(rule) && /; connect-src 'self' /.test(rule) && !/connect-src/.test(usual) && !/[ ]\*|https?:[ ;]/.test(rule), `Keys: the Bundler's page comes with a rule of its own on where it may send (${rule.slice(0, 60)}...)`);
      check(!!rule && (await ruleOf("/ink/wallets")) === rule, "Keys: the page that makes new wallets comes with the same rule");
      await page.goto(`${BASE}/ink/wallets`, { waitUntil: "networkidle" });
      const off = await page.locator("[data-ink-maker-off]").waitFor({ timeout: 30_000 }).then(async () => (await page.locator("[data-ink-maker-off]").innerText()).trim(), () => "nothing");
      check(off === "This page works with INK Launcher's own wallet only." && (await page.locator("[data-ink-maker]").count()) === 0, `Keys: and it makes none for any other wallet ("${off}")`);
      await page.goto(`${BASE}/ink/bundle?token=${token}`, { waitUntil: "networkidle" });
      const tried = await page.evaluate(async () => {
        const seen = [], to = "https://example.com/", put = (e) => { document.body.append(e); return e; };
        document.addEventListener("securitypolicyviolation", (e) => seen.push(e.effectiveDirective));
        const asked = await fetch(`${to}?k=1`, { mode: "no-cors" }).then(() => "went", () => "refused"), seenPic = await new Promise((r) => { const i = new Image(); i.onload = () => r("went"); i.onerror = () => r("refused"); i.src = `${to}k.png?k=1`; });
        try { navigator.sendBeacon(`${to}b`, "k"); } catch { /* refused */ }
        const frame = put(document.createElement("iframe")); frame.src = to;
        const code = put(document.createElement("script")); code.src = `${to}k.js`;
        const form = put(document.createElement("form")); form.method = "post"; form.action = to; form.submit();
        await new Promise((r) => setTimeout(r, 1_000)); for (const e of [frame, code, form]) e.remove();
        return { asked, seenPic, seen: [...new Set(seen)].sort() };
      });
      const all = ["connect-src", "form-action", "frame-src", "img-src", "script-src-elem"].every((d) => tried.seen.includes(d));
      check(tried.asked === "refused" && tried.seenPic === "refused" && all && page.url().startsWith(BASE), `Keys: a program that got into the Bundler's page could not send them to a place of its own: question, picture, frame, script and form are refused (${tried.asked}, ${tried.seenPic}, ${tried.seen.join(", ")})`);
      // A key in the wrong field: as it is pasted, and as a phone's keyboard puts it in
      const stray = A.generatePrivateKey(), its = [piecesOf(stray)], from = ear.n, told = page.getByText("That looks like a private key, so it was left out.");
      for (const [what, path, sel, ready] of [
        ["the Bundler's token field", "/ink/bundle", "[data-ink-bundle-desk] input", null],
        ["the terminal's search", "/ink/terminal", "[data-ink-term-search]", null],
        ["the bridge's list of wallets", "/ink/bridge", "#ib-list", () => page.locator('[data-ink-bridge-who="many"]').click({ timeout: 30_000 })],
        ["the launch form's airdrop", "/ink/launch", "[data-ink-drop-list]", () => page.locator("[data-ink-bundle] summary").click()],
      ]) {
        await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
        if (ready) await ready();
        const f = page.locator(sel).first();
        await f.waitFor({ timeout: 60_000 });
        await f.fill("");
        await pasteInto(page, f, stray);
        const said = await told.first().waitFor({ timeout: 5_000 }).then(() => true, () => false), pasted = await f.inputValue();
        await page.keyboard.insertText(stray);
        const put = await f.inputValue();
        await f.fill(stray.slice(2));
        await page.waitForTimeout(1_500);
        const filled = await f.inputValue(), stays = secretsIn(await keptBy(page), its);
        check(said && [pasted, put, filled].every((v) => v === "") && stays === 0, `Keys: a private key does not stay in ${what}, and the page says so (${said ? "said" : "not said"}; left of it: ${[pasted, put, filled].map((v) => v.length).join(", ")} signs; ${stays} kept)`);
        if (path === "/ink/bridge") await page.locator('[data-ink-bridge-who="me"]').click({ timeout: 30_000 }); // (the bridge keeps that choice for the tab: the next part opens it as a visitor finds it)
      }
      await page.evaluate(() => navigator.clipboard.writeText(""));
      const went = ear.with(its);
      check(went.length === 0, `Keys: nor does it go anywhere from there (${ear.n - from} requests, ${went.length} with it)`);
    } catch (e) { check(false, `Keys: the look at what leaves the page ran to the end (${String(e?.message ?? e).slice(0, 300)})`); }
    ear.stop();
  });

  await section("Portfolio", async () => {
    await page.goto(`${BASE}/ink/portfolio`, { waitUntil: "networkidle" });
    await brandCheck(page, "Portfolio");
    const eth = await waitFor(async () => { const t = await page.locator("[data-ink-eth]").innerText(); return /ETH/.test(t) ? t : null; }, 60_000, "ETH balance read");
    check(true, `Portfolio: ETH read (${eth})`);
    if (token) {
      await waitFor(async () => (await page.locator("[data-ink-holdings]").innerText()).includes("DROP"), 90_000, "portfolio lists the token");
      check(true, "Portfolio: lists the launched token");
      const val = await waitFor(async () => { const t = (await page.locator("[data-ink-holdings]").innerText()).replace(/\s+/g, " "); const m = /DROP.*?(\$[0-9][0-9.,]*[KMB]?)/.exec(t); return m ? m[1] : null; }, 45_000, "the token's value").catch(() => "");
      check(!!val, `Portfolio: the launched token has a dollar value (${val || "-"})`);
      // (the total waits for the wallet's balance of every token on Ink)
      const tot = await waitFor(async () => { const t = (await page.locator("[data-ink-total]").innerText()).trim(); return t !== "-" ? t : null; }, 60_000, "the total").catch(() => "-");
      const all = await page.evaluate(() => window.__inkHeld ?? []), open = await page.evaluate(() => performance.now() / 1000);
      check(all.length >= 1 && all.length <= 2 + open / 10 && all[0].asked >= 200, `Portfolio: every token on Ink was asked about in one question (${all.length} times in ${Math.round(open)} s: ${all.map((x) => `${Math.round(x.asked)} tokens at ${new URL(x.at).host}, ${x.held} held there`).join("; ") || "not asked"})`);
      const unknown = /\s-(\s|$)/.test((await page.locator("[data-ink-holdings]").innerText()).replace(/\s+/g, " "));
      check(unknown || /^\$[1-9]/.test(tot), `Portfolio: the total is shown when every value is known (${tot}${unknown ? "; a value did not read, so no total" : ""})`);
    }
    await shot(page, "portfolio");
  });

  await section("Bridge", async () => {
    await page.goto(`${BASE}/ink/bridge`, { waitUntil: "networkidle" });
    await brandCheck(page, "Bridge");
    check(/refunded, usually to your wallet on the chain you sent from/.test(await page.locator("[data-ink-bridge-refund]").innerText().catch(() => "")), "Bridge: the page says what happens to a transfer that is not filled");
    check(/[?&]to=57073(%3A|:)ETH/.test(page.url()), `Bridge: opens on ETH to Ink (${page.url()})`);
    check((await page.locator("[data-ink-bridge] h1").innerText().catch(() => "")).includes("Bridge"), "Bridge: the bridge renders");
    // a real quote for 0.01 ETH from Base to Ink, from the bridge's own provider (a live service, reached from CI). No
    // transfer is made: a bridge cannot be exercised on a fork.
    try {
      const amt = page.locator('[data-ink-bridge] input[placeholder="0.0"]').first();
      await amt.fill("0.01");
      const t0 = Date.now();
      let got = "";
      await waitFor(async () => {
        const t = (await page.locator("[data-ink-bridge]").innerText()).replace(/\s+/g, " ");
        const m = /You receive(?! \(updating)\s*([0-9][0-9.,]*)\s*([A-Za-z]+)/.exec(t);
        if (m && Number(m[1].replace(/,/g, "")) > 0) { got = `${m[1]} ${m[2]}`; return true; }
        return false;
      }, 60_000, "a bridge quote is shown");
      log(`SPEED bridge: quote shown: ${Date.now() - t0} ms`);
      const n = Number(got.split(" ")[0].replace(/,/g, ""));
      check(n > 0.009 && n <= 0.01, `Bridge: 0.01 ETH from Base quotes ${got} on Ink (within 10%)`);
      await brandCheck(page, "Bridge with a quote");
    } catch (e) {
      const t = (await page.locator("[data-ink-bridge]").innerText().catch(() => "")).replace(/\s+/g, " ");
      check(false, `Bridge: no quote for 0.01 ETH Base to Ink (${String(e.message || e).slice(0, 80)}; page says: ${t.slice(0, 200)})`);
    }
    await shot(page, "bridge");
    // to several wallets: a list of addresses, paid from the connected wallet. Nobody is asked for a private key (what a
    // transfer really does is proven in ci/inkpad-bridge-e2e.mjs, with a second chain to arrive on)
    await page.locator('[data-ink-bridge-who="many"]').click();
    const list = page.locator("#ib-list");
    await list.waitFor({ timeout: 30_000 }).catch(() => {});
    await list.fill("0x6783736314feAd880eAb2B1e7c138bDB2c7D08Bb 0.05\nnot an address").catch(() => {}); // (a wallet that belongs to nobody: the page refuses published test wallets)
    const wrong = await waitFor(async () => /Line 2|line 2/.test(await page.locator("#ib-list-say").innerText()), 10_000, "what is wrong with the list").then(() => true, () => false);
    await list.fill("").catch(() => {});
    const several = (await page.locator("[data-ink-bridge]").innerText()).replace(/\s+/g, " ");
    check(wrong && !/private key|wallet keys|secret/i.test(several), `Bridge: several wallets take a list of addresses, a wrong line is named, and nobody is asked for a key (${wrong ? "" : "the wrong line was not named; "}${several.slice(0, 120)})`);
    await brandCheck(page, "Bridge with several wallets");
    await shot(page, "bridge-bulk");
  });

  const REFS = process.env.NEXT_PUBLIC_INK_REFERRALS === "1";
  if (REFS) await section("Referrals", async () => {
    await page.goto(`${BASE}/ink/referrals`, { waitUntil: "networkidle" });
    await brandCheck(page, "Referrals");
    const link = await page.locator("[data-ink-ref-link]").inputValue();
    check(link.includes(`/launchpad/ink?ref=${ME.toLowerCase()}`), `Referrals: link lands on INK Launcher (${link})`);
    await shot(page, "referrals");
  });

  if (REFS) await section("Referral prompt", async () => {
    // a visitor who came through a referral link and connects: the wallet prompt must name INK Launcher
    const p2 = await ctx.newPage();
    const asked = [];
    await p2.exposeFunction("__inkSaw", (m) => asked.push(m));
    await p2.addInitScript(() => {
      const wrap = () => { const w = window.__inkTestWallet; if (!w || w.__wrapped) return; const r = w.request; w.request = async (a) => { if (a.method === "personal_sign") window.__inkSaw(String(a.params?.[0] ?? "")); return r(a); }; w.__wrapped = true; };
      wrap(); window.addEventListener("eip6963:requestProvider", wrap);
    });
    await p2.goto(`${BASE}/ink?ref=${FRIEND.toLowerCase()}`, { waitUntil: "networkidle" });
    if (await p2.getByRole("button", { name: /^Connect wallet$/ }).count()) {
      await p2.getByRole("button", { name: /^Connect wallet$/ }).first().click();
      await p2.getByRole("button", { name: /MetaMask/ }).first().click();
    }
    await waitFor(async () => asked.length > 0, 30_000, "a referral signature was asked for");
    const text = Buffer.from(asked[0].replace(/^0x/, ""), "hex").toString("utf8");
    check(/^INK Launcher referral\n/.test(text), `Referral prompt: names INK Launcher ("${text.split("\n")[0]}")`);
    await p2.close();
  });

  // Referrals are switched off in this build: no page, no tab, and a visitor from a ?ref= link is never asked to sign
  if (!REFS) await section("Referrals off", async () => {
    const r = await page.goto(`${BASE}/ink/referrals`, { waitUntil: "domcontentloaded" });
    check(r && r.status() === 404, `Referrals: the page is not served while the feature is off (status ${r ? r.status() : "-"})`);
    const p2 = await ctx.newPage();
    const asked = [];
    await p2.exposeFunction("__inkSaw", (m) => asked.push(m));
    await p2.addInitScript(() => {
      const wrap = () => { const w = window.__inkTestWallet; if (!w || w.__wrapped) return; const r = w.request; w.request = async (a) => { if (a.method === "personal_sign") window.__inkSaw(String(a.params?.[0] ?? "")); return r(a); }; w.__wrapped = true; };
      wrap(); window.addEventListener("eip6963:requestProvider", wrap);
    });
    await p2.goto(`${BASE}/ink?ref=${FRIEND.toLowerCase()}`, { waitUntil: "networkidle" });
    if (await p2.getByRole("button", { name: /^Connect wallet$/ }).count()) {
      await p2.getByRole("button", { name: /^Connect wallet$/ }).first().click();
      await p2.getByRole("button", { name: /MetaMask/ }).first().click();
    }
    await p2.waitForTimeout(6000);
    check(asked.length === 0, `Referrals: a visitor from a referral link is not asked to sign anything while the feature is off (${asked.length} prompts)`);
    const nav = await p2.locator("header").first().innerText().catch(() => "");
    check(!/Referrals/.test(nav), "Referrals: no tab while the feature is off");
    await p2.close();
  });

  await section("Docs", async () => {
    await page.goto(`${BASE}/ink/docs`, { waitUntil: "networkidle" });
    await brandCheck(page, "Docs");
    check((await page.locator("[data-ink-contracts]").innerText()).toLowerCase().includes(PAD.toLowerCase()), "Docs: lists the pad's address");
    const facts = await page.locator("main").innerText();
    check(!/released to the creator/i.test(facts), "Docs: no claim that liquidity is released to the creator");
    check(/Pool fee\s*0%/i.test(facts.replace(/\n+/g, " ")), `Docs: pool fee reads 0% from the venue (${(/Pool fee\s*([^\n ]+)/.exec(facts.replace(/\n+/g, " ")) || [])[1] ?? "not found"})`);
    check(!/bonding curve|graduat/i.test(facts), "Docs: no curve or graduation wording (launches are pool only)");
    await shot(page, "docs");
    if (!process.env.NEXT_PUBLIC_INK_AIRDROP) {
      const r = await page.goto(`${BASE}/ink/airdrop`, { waitUntil: "domcontentloaded" });
      check(r && r.status() === 404, `Airdrop: the page is not served while the feature is off (status ${r ? r.status() : "-"})`);
    }
  });

  // Airdrop (multisend): one token to many wallets in one transaction, through PadAirdrop. Runs when the build names
  // the contract (NEXT_PUBLIC_INK_AIRDROP); the list is the creator's own launched token to two fresh wallets.
  if (process.env.NEXT_PUBLIC_INK_AIRDROP && token) await section("Airdrop", async () => {
    const W1 = "0x00000000000000000000000000000000000a11ce", W2 = "0x0000000000000000000000000000000000000b0b";
    await page.goto(`${BASE}/ink/airdrop`, { waitUntil: "networkidle" });
    await brandCheck(page, "Airdrop");
    const have = await bal(token, ME);
    check(have > 4n * 10n ** 18n, `Airdrop: the creator holds the token to send (${Number(have / 10n ** 12n) / 1e6})`);
    await page.locator("[data-ink-airdrop-token]").fill(token);
    // a bad list is refused in words, and the button stays off
    await page.locator("[data-ink-airdrop-list]").fill(`${W1} 1\n${W1} 2`);
    await waitFor(async () => (await page.locator("[data-ink-airdrop-problem]").count()) > 0, 20_000, "the list's problem is shown");
    const problem = await page.locator("[data-ink-airdrop-problem]").innerText();
    check(/already on the list/i.test(problem) && await page.locator("[data-ink-airdrop-send]").isDisabled(), `Airdrop: a repeated wallet is refused in words and cannot be sent ("${problem.trim().slice(0, 60)}")`);
    await page.getByRole("button", { name: "Add them up", exact: true }).click({ timeout: 10_000 }).catch(() => {});
    check((await page.locator("[data-ink-airdrop-list]").inputValue()).trim() === `${W1} 3` && (await page.locator("[data-ink-airdrop-problem]").count()) === 0, `Airdrop: and one press adds its amounts up (the list now: "${(await page.locator("[data-ink-airdrop-list]").inputValue()).trim()}")`);
    // receivers that are no wallets, the token itself and a burn address: named before the wallet is asked for anything, and one tap
    // leaves them out
    {
      const list = page.locator("[data-ink-airdrop-list]"), send = page.locator("[data-ink-airdrop-send]"), doubt = page.locator("[data-ink-airdrop-doubt]");
      await list.fill(`${W1} 1\n${token} 2\n0x000000000000000000000000000000000000dEaD 3`);
      await waitFor(async () => !(await send.isDisabled()), 30_000, "the send button is ready"); await zeroAsks(page); await send.click();
      const said = await doubt.waitFor({ timeout: 60_000 }).then(async () => (await doubt.innerText()).replace(/\s+/g, " ").trim(), () => "nothing"), label = (await send.innerText()).trim();
      await page.waitForTimeout(1_000);
      check(/^2 receivers are no wallets:/.test(said) && /Line 2:/.test(said) && /Line 3:/.test(said) && label === "Send to all of them anyway" && (await asksOf(page)) === 0, `Airdrop: receivers that are no wallets are named before anything is sent ("${said.slice(0, 220)}", button "${label}")`);
      await shot(page, "airdrop-doubt");
      await page.locator("[data-ink-airdrop-without]").click({ timeout: 10_000 }).catch(() => {});
      const gone = await waitFor(async () => (await doubt.count()) === 0, 5_000, "the word about them is gone").then(() => true, () => false);
      check((await list.inputValue()).trim() === `${W1} 1` && gone, `Airdrop: one tap leaves them out (the list now: "${(await list.inputValue()).trim()}")`);
    }
    await page.locator("[data-ink-list-clear]").click({ timeout: 10_000 });
    await page.locator("[data-ink-list-file]").setInputFiles({ name: "wallets.csv", mimeType: "text/csv", buffer: Buffer.from(`wallet,amount\n${W1},1\n${W2},2.5\n`) });
    await waitFor(async () => (await page.locator("[data-ink-airdrop-list]").inputValue()).trim() === `${W1} 1\n${W2} 2.5`, 10_000, "the file is on the list");
    await waitFor(async () => !(await page.locator("[data-ink-airdrop-send]").isDisabled()), 30_000, "the send button is ready");
    const count = (await page.locator("[data-ink-airdrop-count]").innerText().catch(() => "")).trim(), total = (await page.locator("[data-ink-airdrop-total]").innerText().catch(() => "")).trim();
    check(/2/.test(count) && /3\.5/.test(total), `Airdrop: summary shows the list (wallets "${count}", total "${total}")`);
    await listen(page, (await page.locator("[data-ink-airdrop-send]").innerText()).trim());
    const t0 = Date.now();
    await page.locator("[data-ink-airdrop-send]").click();
    // "Sent" only after the success receipt (approve of exactly the total, then the send)
    try {
      await waitFor(async () => (await page.locator("[data-ink-airdrop-done]").count()) > 0, 120_000, "the airdrop landed");
    } catch (e) {
      const said = (await page.locator('[data-ink-airdrop] [role="alert"]').allInnerTexts().catch(() => [])).join(" | ");
      const button = await page.locator("[data-ink-airdrop-send]").innerText().catch(() => "-");
      throw new Error(`${e.message}; the page says: "${said.slice(0, 300)}"; button: "${button}"`);
    }
    log(`SPEED airdrop: approve + send landed and shown: ${Date.now() - t0} ms`);
    { const h = await heard(page); check(h.right && h.n === 2 && h.said.some((t) => /Landing on Ink…$/.test(t)), `Airdrop: the button counts its two questions and says when each is landing (${h.asks.join(", ")}; ${h.said.join(" | ")})`); }
    const [b1, b2, after] = await Promise.all([bal(token, W1), bal(token, W2), bal(token, ME)]);
    check(b1 === 10n ** 18n && b2 === 25n * 10n ** 17n, `Airdrop: both wallets hold exactly what the list named on chain (${Number(b1) / 1e18}, ${Number(b2) / 1e18})`);
    check(have - after === 35n * 10n ** 17n, `Airdrop: the sender spent exactly the total (${Number(have - after) / 1e18})`);
    const done = await page.locator("[data-ink-airdrop-done]").innerText();
    check(/Sent 3\.5 .* to 2 wallets/.test(done.replace(/\s+/g, " ")), `Airdrop: the page says what was sent ("${done.replace(/\s+/g, " ").trim().slice(0, 70)}")`);
    await shot(page, "airdrop");
  });

  const real = errors.filter((e) => !/favicon|Failed to load resource|WebSocket|ERR_CONNECTION_REFUSED|geckoterminal|coingecko|dexscreener|relay\.link|li\.quest|across\.to|circle\.com|blockscout|explorer\.inkonchain|example\.com/i.test(e)); // (example.com: what the Bundler's page is made to refuse, on purpose)
  check(real.length === 0, `no page errors (${real.length})${real.length ? ": " + real.slice(0, 5).join(" | ") : ""}`);
  // The dev's own launches (owner 2026-12-21: "30% airdrop only for dev"). On a pad that carries the rule, a pool launch
  // sent straight from the dev's wallet keeps 30% of the supply there, in the launch transaction, and only the bought
  // tokens are shared with the launch's other wallets. The wallet is impersonated on the fork: there is no key here.
  // The fork node stamps each block at least a second after the last, so the Bundler round's ~100 quick blocks leave
  // the fork's clock ahead of the real one, and the launch form (rightly) refuses a chain whose latest block is not
  // current. Wait for the real clock to catch up, then mine one block. A real chain has no such drift.
  const clockCaughtUp = async () => {
    const ts = Number((await pub.getBlock()).timestamp), ahead = ts - Math.floor(Date.now() / 1000);
    log(`NOTE fork clock: latest block is ${ahead} s ahead of the real clock`);
    if (ahead > 0) await new Promise((r) => setTimeout(r, (ahead + 2) * 1000));
    await rpc("evm_mine", []);
  };
  // Tokens launched before this run, on the pad that is live today. On the switch leg the site has moved on to a new pad, and
  // these must go on as before: in the list, at the chain's own price, with their trades, bought and sold from their pages.
  if (connected && token && process.env.INK_TARGET !== "fresh") await section("Tokens from before", async () => {
    const VENUE = "0xABA58478EccDEeD0d2399684fD45d9724173E8Ff", PM = "0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32";
    const POOLED = "0x99C7A1C652Ee73379b0292318603de5636187743", CURVE = "0x432736fBdE322595f8CbAfa9EC4947aD96611d1B";
    const all = ["0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", POOLED, CURVE, "0xd4F06E0bba99C5a8BE3FC1019Ac416507DD9759E"], SHOWN = "0x17057D3237Fb4848aF4b5822300b90eb253f7beF";
    const get = async (path) => (await fetch(`${BASE}${path}${path.includes("?") ? "&" : "?"}_=${Date.now()}`)).json();
    const listed = await waitFor(async () => { const l = ((await get("/api/tokens?chain=ink-mainnet&listed=1")).tokens ?? []).map((t) => t.address.toLowerCase()); return [...all, token].every((t) => l.includes(t.toLowerCase())) ? l : null; }, 90_000, "all of them in the list").catch(() => []);
    check(listed.length >= 5, `Tokens from before: the server still knows all four beside the new token (${listed.length} listed)`);
    // (owner 2026-12-23) none of the four stands on a page's list; a page of its own each still has, and its address finds it
    {
      const linked = (where) => page.locator(`${where} a[href*="/token/0x"], ${where} a[href*="token=0x"]`).evaluateAll((as) => [...new Set(as.map((a) => /0x[0-9a-fA-F]{40}/.exec(a.getAttribute("href"))?.[0].toLowerCase()).filter(Boolean))]);
      const old = (l) => all.filter((a) => l.includes(a.toLowerCase())).length, has = (l) => l.includes(token.toLowerCase());
      for (const [what, path, where] of [["the home page", "/ink", "body"], ["the Bundler's list", "/ink/bundle", '[data-ink-bundle-desk] [data-ink-bundle-pick=""]']]) {
        await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
        const l = await waitFor(async () => { const x = await linked(path === "/ink" ? "body" : "[data-ink-bundle-desk]"); return has(x) ? x : null; }, 60_000, `${what} with the new token`).catch(() => []);
        check(has(l) && old(l) === 0 && old(await linked(where)) === 0, `Tokens from before: ${what} lists the new token and none of the four (${l.length} tokens, ${old(l)} of the four)`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${BASE}/ink/terminal?t=${token}`, { waitUntil: "networkidle" });
      const rows = () => page.locator("[data-ink-term-row]").evaluateAll((es) => es.map((e) => e.getAttribute("data-ink-term-row").toLowerCase())), here = page.getByRole("button", { name: "Launched here", exact: true });
      if (await here.count()) await here.first().click();
      const own = await waitFor(async () => { const x = await rows(); return x.includes(SHOWN.toLowerCase()) ? x : null; }, 60_000, "the terminal's own list").catch(rows);
      check(has(own) && own.includes(SHOWN.toLowerCase()) && old(own) === 0, `Tokens from before: the terminal lists what was launched here without the four (${own.length} tokens, ${old(own)} of the four)`);
      await page.locator("[data-ink-term-search]").fill(POOLED);
      const found = await waitFor(async () => { const x = await rows(); return x.length === 1 && x[0] === POOLED.toLowerCase() ? x : null; }, 30_000, "one of them by its address").catch(rows);
      check(found.length === 1 && old(found) === 1, `Tokens from before: whoever pastes the address of one finds it (${found.join(", ").slice(0, 100) || "nothing"})`);
      await page.locator("[data-ink-term-search]").fill(SHOWN);
      const by = await waitFor(async () => { const x = await rows(); return x.length === 1 && x[0] === SHOWN.toLowerCase() ? x : null; }, 30_000, "a listed one by its address").catch(rows);
      check(by.length === 1, `Terminal: a token launched here is found by its address as the explorers write it (${by.length} found)`);
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    check(listed.includes(token.toLowerCase()) && all.every((x) => listed.indexOf(x.toLowerCase()) > listed.indexOf(token.toLowerCase())), `Tokens from before: the new token is listed ahead of them (place ${listed.indexOf(token.toLowerCase()) + 1}; theirs ${all.map((x) => listed.indexOf(x.toLowerCase()) + 1).join(", ")})`);
    // the pool's own price, straight from the pool manager
    const onChain = async (t) => {
      const k = await pub.readContract({ address: VENUE, abi: parseAbi(["function keyOf(address token) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))"]), functionName: "keyOf", args: [t] });
      const id = keccak256(encodeAbiParameters(["address", "address", "uint24", "int24", "address"].map((type) => ({ type })), [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));
      const word = await pub.readContract({ address: PM, abi: parseAbi(["function extsload(bytes32) view returns (bytes32)"]), functionName: "extsload", args: [keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, 6n]))] });
      const r = (Number(BigInt(word) & ((1n << 160n) - 1n)) / 2 ** 96) ** 2;
      return k.currency0.toLowerCase() === t.toLowerCase() ? r : 1 / r;
    };
    for (const [t, sort, least] of [[POOLED, "pool", 4], [CURVE, "curve", 4], [SHOWN, "listed", 1]]) {
      const kind = sort, pooled = sort !== "curve", tape = await waitFor(async () => { const l = (await get(`/api/token/${t}/trades?chain=ink-mainnet`)).trades ?? []; return l.length >= least ? l : null; }, 120_000, `the ${kind} token's trades`).catch(() => []);
      check(tape.length >= least, `Tokens from before: the ${kind} token lists its trades (${tape.length})`);
      const want = pooled ? await onChain(t) : [...tape].sort((a, b) => a.time - b.time).at(-1)?.priceBase;
      const said = await waitFor(async () => { const x = (await get(`/api/token/${t}?chain=ink-mainnet`)).token; return x?.priceBase > 0 ? x.priceBase : null; }, 60_000, `the ${kind} token's price`).catch(() => 0);
      check(want > 0 && Math.abs(said / want - 1) < 0.005, `Tokens from before: the ${kind} token shows the chain's price (site ${said}, chain ${want})`);
      const liq = await waitFor(async () => { const m = (await get(`/api/token/${t}/market?chain=ink-mainnet`)).market; return m && (pooled ? m.liquidityBase > 0 : typeof m.liquidityBase === "number" && !(m.unread ?? []).some((u) => /liquidity/i.test(u))) ? m : null; }, 60_000, `the ${kind} token's liquidity`).catch(() => null);
      // (a curve holds what its buyers paid and have not taken out again: since the evening of 2026-12-23 that is nothing here, and nothing is what the site must say)
      check(!!liq, `Tokens from before: the ${kind} token's liquidity is read (${liq ? `${liq.liquidityBase} base, ${liq.holders} holders` : "not read"})`);
      await page.goto(`${BASE}/ink/token/${t}`, { waitUntil: "networkidle" });
      await page.locator('input[aria-label^="Amount of"]').first().waitFor({ timeout: 60_000 });
      // the page's market cap and the one the price line above it gives for the same token, read in the same moment
      const caps = () => page.evaluate((a) => {
        const fig = [...document.querySelectorAll("[data-ink-figures] .lq-fig")].find((x) => /^Market cap/.test(x.textContent.trim()))?.querySelector(".lq-num")?.textContent.trim() ?? "";
        const line = [...document.querySelectorAll("[data-ink-ticker] a")].find((x) => x.getAttribute("href").toLowerCase().includes(a))?.querySelector(".num")?.textContent.trim() ?? "";
        return [fig, line];
      }, t.toLowerCase());
      const [cap0] = await caps();
      let b0 = await bal(t, ME);
      await zeroAsks(page);
      await trade("buy", "0.01");
      await waitFor(async () => (await bal(t, ME)) > b0, 120_000, `buying the ${kind} token landed`);
      const buyAsks = await asksOf(page);
      if (pooled) check(buyAsks === 1, `Tokens from before: the ${kind} token is bought with one confirmation (${buyAsks})`);
      else log(`NOTE Tokens from before: the ${kind} token's buy asked the wallet ${buyAsks} time(s)`);
      const shown = t === SHOWN, [cap1, line1] = await waitFor(async () => { const c = await caps(); return c[0] !== cap0 && (!shown || c[0] === c[1]) ? c : null; }, 5_000, "one market cap everywhere").catch(caps);
      // (a buy too small to move the figures it is written with proves nothing, and is not counted)
      if (cap1 === cap0) log(`NOTE Tokens from before: the buy did not move the ${kind} token's market cap (${cap0})`);
      if (shown) check(cap1 === line1 && /\d/.test(cap1), `Tokens from before: after the buy the price line says the ${kind} token's market cap as its page does (${cap0} before, page ${cap1}, line ${line1})`);
      else check(/\d/.test(cap1) && line1 === "", `Tokens from before: the ${kind} token's page says its market cap, and the price line does not name it (page ${cap1}, line "${line1}")`);
      b0 = await bal(t, ME);
      await trade("sell", formatEther(b0 / 2n));
      await waitFor(async () => (await bal(t, ME)) < b0, 120_000, `selling the ${kind} token landed`);
      const plain = await waitFor(async () => (await bal(WETH, ME)) === 0n, 30_000, "WETH unwrapped after the sell").then(() => true, () => false);
      check(plain, `Tokens from before: the ${kind} token was bought and sold on its page, and the sale ends in plain ETH${plain ? "" : " (wrapped ETH is left in the wallet)"}`);
      const now = await waitFor(async () => { const l = (await get(`/api/token/${t}/trades?chain=ink-mainnet`)).trades ?? []; return l.length >= tape.length + 2 ? l : null; }, 60_000, "both trades listed").catch(() => []);
      const mine = now.filter((x) => String(x.trader).toLowerCase() === ME.toLowerCase()).map((x) => x.side).sort().join(" ");
      check(now.length === tape.length + 2 && mine === "buy sell", `Tokens from before: both trades of the ${kind} token are listed under the wallet that made them (${now.length} trades, "${mine}")`);
      await shot(page, `before-${kind}`);
    }
  });
  // A phone's wallet often sends the trade and its answer never comes back to the page. Nobody may read then that nothing was
  // sent: the next press would buy a second time (second review, TRADE2-2).
  if (connected && process.env.INK_TARGET === "live") await section("An answer that is lost", async () => {
    const T = "0x99C7A1C652Ee73379b0292318603de5636187743";
    for (const [how, value, what] of [["answer", "0.004", "the wallet's answer is lost"], ["line", "0.005", "the answer is lost and no node is reached for 9 s"]]) {
      await page.goto(`${BASE}/ink/token/${T}`, { waitUntil: "networkidle" });
      await amount().waitFor({ timeout: 60_000 });
      const b0 = await bal(T, ME), n0 = Number(await rpc("eth_getTransactionCount", [ME, "latest"]));
      await zeroAsks(page);
      // every word the trade box and the pop-ups say from now on
      await page.evaluate((lose) => {
        window.__inkLose = lose; window.__words = [];
        const look = () => {
          const t = [...document.querySelectorAll("#trade-panel, .trade-panel, .ink-toast, [data-ink-told]")].map((n) => n.innerText || "").join(" | ").replace(/\s+/g, " ");
          if (t !== window.__words[window.__words.length - 1]) window.__words.push(t);
        };
        new MutationObserver(look).observe(document.body, { childList: true, characterData: true, subtree: true });
      }, how);
      await trade("buy", value);
      await waitFor(async () => (await bal(T, ME)) > b0, 60_000, "the buy whose answer was lost landed");
      const t0 = Date.now(), words = () => page.evaluate(() => window.__words);
      const told = await waitFor(async () => (await words()).find((t) => /Bought [\d.,KMB]+ \S+ . confirmed/.test(t)), 45_000, "the found buy told").catch(() => "");
      const all = await words(), wrong = all.filter((t) => /Nothing was (sent|bought)|not sent/i.test(t));
      check(wrong.length === 0, `An answer that is lost: ${what}, and the page never says that nothing was sent${wrong.length ? ` (it said: ${wrong[0].slice(0, 200)})` : ""}`);
      check(!!told, `An answer that is lost: ${what}, and the buy is found on Ink and told as bought (${told ? `${Date.now() - t0} ms after it landed` : `not within 45 s; last words: ${(all[all.length - 1] || "").slice(-260)}`})`);
      const asks = await asksOf(page), n = Number(await rpc("eth_getTransactionCount", [ME, "latest"])) - n0;
      check(asks === 1 && n === 1, `An answer that is lost: the wallet was asked once and sent one transaction (${asks} asked, ${n} sent)`);
    }
  });
  if (connected) await section("Dev's own launch", async () => {
    const DEV = "0xa6274c9b22C127143B201294EDdc51C344444444", KEPT = 300_000_000n * 10n ** 18n;
    const live = process.env.INK_TARGET === "live"; // (the pad that is live today does not carry the rule)
    await rpc("anvil_impersonateAccount", [DEV]);
    await rpc("anvil_setBalance", [DEV, "0x56BC75E2D63100000"]);
    const own = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      await own.addInitScript(SHIM, { rpc: RPC, me: DEV });
      const p = await own.newPage();
      await p.goto(`${BASE}/ink/launch`, { waitUntil: "networkidle" });
      const off = p.locator('button[aria-label="Connect wallet"]:visible').first();
      await off.waitFor({ state: "visible", timeout: 60_000 });
      await off.click();
      await waitFor(async () => {
        if (!(await p.locator('button[aria-label="Connect wallet"]:visible').count())) return true;
        const mm = p.getByRole("button", { name: /MetaMask/ }).first();
        if (await mm.isVisible().catch(() => false)) await mm.click({ timeout: 5_000 }).catch(() => {});
        return false;
      }, 60_000, "the dev's wallet connected");
      await p.getByPlaceholder("Token name").fill("Ink Dev Drop");
      await p.getByPlaceholder("TICKER").fill("DEVD");
      await p.locator('input[type="file"]').first().setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: Buffer.from(PIXEL, "base64") });
      await waitFor(async () => (await p.getByRole("button", { name: "Change the logo" }).count()) > 0, 15_000, "the logo is taken");
      await p.locator("label", { hasText: /^X$/ }).locator("input").fill("@inktestdev");
      await openAdvanced(p);
      await pairWithEth(p);
      await fillCap(p);
      await p.locator("[data-ink-pool-buy]").fill("0.05");
      await p.locator("[data-ink-bundle] summary").click();
      // three new wallets for the airdrop, made on a page of their own (owner 2026-12-23): the keys leave it as a file and in no other
      // way, and the launch form has the addresses once they were saved
      let made = [];
      {
        const MANY = 3, way = p.locator("[data-ink-drop-make]"), A = require("viem/accounts");
        await way.waitFor({ timeout: 30_000 });
        const [q] = await Promise.all([own.waitForEvent("page", { timeout: 60_000 }), way.click()]), ear = earOn(own, q);
        await q.locator("[data-ink-maker]").waitFor({ timeout: 60_000 });
        await q.locator("[data-ink-maker-many]").fill(String(MANY));
        await q.locator("[data-ink-maker-make]").click();
        await q.locator(`[data-ink-maker-made="${MANY}"]`).waitFor({ timeout: 60_000 });
        const early = await q.locator("[data-ink-maker-give]").isDisabled();
        const [dl] = await Promise.all([q.waitForEvent("download", { timeout: 30_000 }), q.locator("[data-ink-maker-save]").click()]), sheet = fs.readFileSync(await dl.path(), "utf8").trim().split("\n"), lines = sheet.slice(1).map((l) => l.split(","));
        made = lines.map(([a]) => a);
        const right = lines.filter(([a, k]) => /^0x[0-9a-f]{64}$/.test(k) && A.privateKeyToAddress(k) === a).length, secrets = lines.map(([, k]) => piecesOf(k));
        check(sheet[0] === "address,private_key" && lines.length === MANY && right === MANY && early, `New wallets: ${MANY} are made and saved with their keys (${dl.suggestedFilename()}, ${right} of ${lines.length} keys belong to their address), and before that none can go to the airdrop (${early ? "shut" : "open"})`);
        await shot(q, "wallet-maker");
        const kept = secretsIn(await keptBy(q), secrets);
        await q.locator("[data-ink-maker-give]").click();
        const came = await waitFor(async () => (await p.locator("[data-ink-drop-list]").inputValue()).trim() === made.join("\n"), 20_000, "they are on the launch form's list").then(() => true, () => false);
        const told = await waitFor(async () => (await q.locator('[data-ink-maker-given="taken"]').innerText()).trim(), 10_000, "the page says so").catch(() => "nothing");
        check(came && /^3 wallets added to the airdrop in your other tab\.$/.test(told) && (await p.locator("[data-ink-drop-brought]").count()) === 1, `New wallets: one press puts them on the launch form's list in the other tab (${came ? "there" : `the list: "${(await p.locator("[data-ink-drop-list]").inputValue()).slice(0, 80)}"`}; "${told}")`);
        check(kept === 0 && secretsIn(await keptBy(p), secrets) === 0 && ear.n > 0 && ear.with(secrets).length === 0, `New wallets: no key is kept, shown or sent (${kept} on the page or in a store, ${ear.with(secrets).length} of ${ear.n} requests)`);
        ear.stop();
        await q.close();
        await p.bringToFront();
        await p.locator("[data-ink-drop-pct]").fill("1");
        const says = await waitFor(async () => { const t = (await p.locator("[data-ink-drop-says]").innerText()).replace(/\s+/g, " ").trim(); return / for /.test(t) ? t : null; }, 20_000, "what the airdrop costs").catch(() => "nothing");
        check(/^3 wallets get 3,333,333 each, 1% of the supply, for 0\.\d+ ETH/.test(says), `New wallets: a list without amounts shares out what is picked ("${says}")`);
        await view(p, "launch-made", "[data-ink-bundle]", 120);
      }
      const said = async () => (await p.locator("main").innerText()).replace(/\s+/g, " ");
      if (live) {
        await p.waitForTimeout(3000);
        check(!/Kept in your wallet/.test(await said()), "Dev's own launch: on the pad that is live today no kept share is shown, not even to the dev");
        return;
      }
      const row = await waitFor(async () => (/Kept in your wallet\s*30% of supply/.test(await said()) ? true : null), 20_000, "the kept share's row").catch(() => null);
      check(!!row, "Dev's own launch: the summary says 30% of the supply is kept in the dev's wallet");
      const est = await waitFor(async () => { const m = /about ([\d.]+)%/i.exec((await p.locator("[data-ink-share]").innerText().catch(() => "")).replace(/\s+/g, " ")); return m ? Number(m[1]) : null; }, 10_000, "estimate").catch(() => null);
      await shot(p, "dev-launch-filled");
      await clockCaughtUp();
      const go = p.getByRole("button", { name: /^Launch on Ink$/ });
      await waitFor(async () => go.isEnabled(), 30_000, "launch button enabled");
      await go.click();
      try { await p.locator("[data-ink-launched]").waitFor({ timeout: 120_000 }); } catch (e) {
        // (the section's own report looks at the other wallet's page)
        const why = await p.evaluate(() => [...document.querySelectorAll('[role="alert"], [role="status"], [data-ink-problem], .text-down')].map((n) => (n.textContent || "").trim()).filter(Boolean).join(" | ")).catch(() => "");
        log(`NOTE Dev's own launch: the form said: ${why.slice(0, 600) || "nothing"}`);
        await p.screenshot({ path: `${SHOTS}/fail-dev-launch-form.png`, fullPage: true }).catch(() => {});
        throw e;
      }
      const t = (await p.locator("[data-ink-launched] p.num").first().innerText()).trim();
      check(/^0x[0-9a-fA-F]{40}$/.test(t), `Dev's own launch: success shown with the token address ${t}`);
      const told = (await p.locator("[data-ink-kept]").innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      check(/^300,000,000 \$DEVD \(30% of the supply\) stayed in your wallet/.test(told), `Dev's own launch: the result says what stayed in the wallet (${told || "not shown"})`);
      check((await p.locator("[data-ink-sent]").count()) > 0 && (await p.locator("[data-ink-send-problem]").count()) === 0, "Dev's own launch: the airdrop was sent after the launch landed");
      const dev = await bal(t, DEV), theirs = await Promise.all(made.map((w) => bal(t, w))), bought = dev - KEPT;
      check(dev > KEPT && made.length === 3 && theirs.every((n) => n === 3_333_333n * 10n ** 18n), `Dev's own launch: on chain the dev holds 300,000,000 and the first buy (${formatEther(dev)}), and each of the new wallets exactly its 3,333,333 (${theirs.map((n) => formatEther(n)).join(", ")})`);
      const got = Number((bought * 1_000_000n) / 10n ** 27n) / 10_000;
      check(est !== null && Math.abs(got - est) <= Math.max(0.02, est * 0.03), `Dev's own launch: the form's estimate of the supply that the first buy gets matches what landed (estimated ${est}%, landed ${got}%)`);
      await shot(p, "dev-launched");
    } finally {
      await own.close();
      await rpc("anvil_stopImpersonatingAccount", [DEV]).catch(() => {});
    }
  });
  // The airdrop with a long list from a file, uneven amounts, and the creator pressing Reject on the approval and then on the
  // send. Run last, so the second token does not disturb the checks above. (Five hundred wallets, the most that it takes, are played
  // through in web/scripts/inkpad-bulk.test.mjs: this chain reads every one of them from Ink first, one at a time)
  if (connected && token) await section("Airdrop limits", async () => {
    await clockCaughtUp();
    const N = 60, E18 = 10n ** 18n;
    const wallets = Array.from({ length: N }, (_, i) => "0x00000000000000000000000000000000b0b0" + (i + 1).toString(16).padStart(4, "0"));
    const due = (i) => 10_000n * BigInt(i + 1) * E18 + E18 / 2n; // 10,000.5 to 600,000.5 tokens, every one different
    const OWN = "0.03";
    await page.goto(`${BASE}/ink/launch`, { waitUntil: "networkidle" });
    await page.getByPlaceholder("Token name").fill("Ink Airdrop Max");
    await page.getByPlaceholder("TICKER").fill("MAXB");
    await page.locator('input[type="file"]').first().setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: Buffer.from(PIXEL, "base64") });
    await waitFor(async () => (await page.getByRole("button", { name: "Change the logo" }).count()) > 0, 15_000, "the logo is taken");
    await page.locator("label", { hasText: /^X$/ }).locator("input").fill("@inkairdropmax");
    await openAdvanced(page);
    await pairWithEth(page);
    await fillCap(page);
    await page.locator("[data-ink-pool-buy]").fill(OWN);
    await page.locator("[data-ink-bundle] summary").click();
    const btn = page.getByRole("button", { name: /^Launch on Ink$/ }), list = page.locator("[data-ink-drop-list]");
    await list.fill(Array.from({ length: 505 }, (_, i) => `0x00000000000000000000000000000000c0c0${(i + 1).toString(16).padStart(4, "0")} 1`).join("\n"));
    const much = await waitFor(async () => (await page.locator("[data-ink-airdrop-problem]").innerText()).trim(), 10_000, "505 wallets are too many").catch(() => "nothing"), keep = await page.getByRole("button", { name: "Keep the first 500", exact: true }).count();
    check(/500/.test(much) && keep === 1 && !(await btn.isEnabled()), `Airdrop limits: 505 wallets are refused in words, with one press that keeps the first 500 ("${much.slice(0, 90)}")`);
    await page.locator("[data-ink-list-clear]").click({ timeout: 10_000 });
    await page.locator("[data-ink-bundle] [data-ink-list-file]").setInputFiles({ name: "holders.csv", mimeType: "text/csv", buffer: Buffer.from(`HolderAddress,Balance\n${wallets.map((w, i) => `"${w}","${10 * (i + 1)},000.5"`).join("\n")}\n`) });
    await waitFor(async () => /^60 wallets$/.test((await page.locator("[data-ink-list-count]").innerText()).trim()), 10_000, "the file with 60 wallets is on the list");
    await shot(page, "airdrop-60-filled");
    await waitFor(async () => btn.isEnabled(), 90_000, "launch button enabled with 60 wallets");
    // 1. the launch is confirmed, the hand-over's approval is rejected
    await page.evaluate(() => { window.__inkTxN = 0; window.__inkRejectAt = []; window.__inkRejectTokenApprove = true; });
    let t0 = Date.now();
    await btn.click();
    await page.locator("[data-ink-launched]").waitFor({ timeout: 240_000 });
    speed("airdrop of 60: launch with the whole opening buy (click to landed, approval rejected)", Date.now() - t0);
    // how many confirmations the launch itself asked for (a wallet with no wrapped ETH wraps and approves first)
    log(`NOTE airdrop of 60: the launch took ${(await page.evaluate(() => window.__inkTxAtReject || 0)) - 1} wallet confirmation(s) before the hand-over's approval`);
    const t = (await page.locator("[data-ink-launched] p.num").first().innerText()).trim();
    check(/^0x[0-9a-fA-F]{40}$/.test(t), `Airdrop limits: the launch landed (${t})`);
    const received = await bal(t, ME);
    const outside = async () => (await Promise.all(wallets.map((w) => bal(t, w)))).reduce((s, n) => s + n, 0n);
    check((await page.locator("[data-ink-send-problem]").count()) === 1 && (await page.locator("[data-ink-sent]").count()) === 0, "Airdrop limits: rejecting the approval is reported, and nothing is shown as sent");
    check(received > 0n && (await outside()) === 0n, `Airdrop limits: after the rejected approval every token is still with the creator (${formatEther(received)})`);
    const retry = page.locator("[data-ink-send-retry]");
    check((await retry.count()) === 1, "Airdrop limits: a button to send again is offered");
    // 2. try again: the approval is confirmed, the send is rejected
    await page.evaluate(() => { window.__inkTxN = 0; window.__inkRejectAt = [2]; });
    t0 = Date.now();
    await retry.click();
    await waitFor(async () => (await retry.count()) === 1 && (await retry.isEnabled()) && /reject|cancel|denied|declin/i.test(await page.locator("[data-ink-send-problem]").innerText()), 120_000, "second rejection reported");
    speed("airdrop of 60: approval landed, send rejected", Date.now() - t0);
    check((await bal(t, ME)) === received && (await outside()) === 0n, "Airdrop limits: after the rejected send every token is still with the creator");
    // 3. try again: no second approval is asked for, the send lands
    await page.evaluate(() => { window.__inkTxN = 0; window.__inkRejectAt = []; });
    t0 = Date.now();
    await retry.click();
    await page.locator("[data-ink-sent]").waitFor({ timeout: 180_000 });
    speed("airdrop of 60: send to 60 wallets (click to landed)", Date.now() - t0);
    const asked = await page.evaluate(() => window.__inkTxN);
    check(asked === 1, `Airdrop limits: the last try asked for one confirmation only, the send (${asked})`);
    check((await page.locator("[data-ink-send-retry]").count()) === 0, "Airdrop limits: no send button is left once it has landed (no second send)");
    // each wallet holds exactly what the file says
    const held = await Promise.all(wallets.map((w) => bal(t, w))), wrong = held.flatMap((n, i) => (n === due(i) ? [] : [`wallet ${i + 1}: got ${formatEther(n)}, not ${formatEther(due(i))}`])), sum = held.reduce((s, n) => s + n, 0n);
    check(wrong.length === 0, `Airdrop limits: all ${N} wallets hold exactly what the list says (${N - wrong.length} of ${N}${wrong.length ? `; ${wrong.slice(0, 3).join("; ")}` : ""})`);
    const kept = await bal(t, ME);
    check(kept === received - sum, `Airdrop limits: the creator keeps the rest (${formatEther(kept)} of ${formatEther(received)}; ${formatEther(sum)} sent)`);
    await shot(page, "airdrop-60-sent");
    // The same ticker once more, as a second tab that had it filled in would ask for it: one question first, and nothing goes to the wallet
    await page.goto(`${BASE}/ink/launch`, { waitUntil: "networkidle" });
    const ticker = page.getByPlaceholder("TICKER"), twin = page.locator("[data-ink-twin]");
    await page.getByPlaceholder("Token name").fill("Ink Airdrop Max"); await ticker.fill("MAXB");
    await page.locator('input[type="file"]').first().setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: Buffer.from(PIXEL, "base64") });
    await waitFor(async () => (await page.getByRole("button", { name: "Change the logo" }).count()) > 0, 15_000, "the logo is taken again");
    await page.locator("label", { hasText: /^X$/ }).locator("input").fill("@inkairdropmax");
    await openAdvanced(page); await pairWithEth(page); await fillCap(page);
    await waitFor(async () => btn.isEnabled(), 30_000, "launch button enabled with the same ticker");
    await zeroAsks(page); await btn.click();
    const said = await waitFor(async () => (await twin.innerText()).replace(/\s+/g, " ").trim() || null, 15_000, "the question about a second $MAXB").catch(() => "nothing"), see = (await twin.locator("a").getAttribute("href", { timeout: 2_000 }).catch(() => "")) ?? "";
    await shot(page, "launch-twin");
    check(/^You already launched \$MAXB from this wallet\./.test(said) && see.toLowerCase().endsWith(t.toLowerCase()) && (await page.getByRole("button", { name: /^Launch it anyway$/ }).count()) === 1 && (await asksOf(page)) === 0, `Airdrop limits: a second token with the ticker that was just launched is asked about, with the way to the first one, and the wallet is not ("${said}")`);
    await ticker.fill("MAXC");
    check((await twin.count()) === 0 && (await btn.count()) === 1, "Airdrop limits: another ticker is launched without that question");
  });

  // The creator tax of a buy waits in the pool's hook until somebody asks for it. Before 23 December 2026 no page did: it reached
  // neither the creator nor the holders he shares it with. Two launches on the contracts that are live: one keeps its tax, one
  // shares half of it.
  if (connected && token && process.env.INK_TARGET === "live") {
    const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
    const HOOK = parseAbi(["function hook() view returns (address)", "function router() view returns (address)", "function vaultOf(address) view returns (address)",
      "function feesOf(address) view returns (uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256)", "function escrowedOfAsset(address, address) view returns (uint256)",
      "function taxTokenToHolders() view returns (bool)", "function rewardToken() view returns (address)", "function holdersBps() view returns (uint16)"]);
    const read = (address, functionName, args = []) => pub.readContract({ address, abi: HOOK, functionName, args });
    const hookOf = async () => read(await read(PAD, "router"), "hook");
    /** A launch from the form with a creator tax, part of it for holders if wanted; its address. */
    const taxed = async ({ name, ticker, holders }) => {
      await clockCaughtUp();
      await page.goto(`${BASE}/ink/launch`, { waitUntil: "networkidle" });
      await page.getByPlaceholder("Token name").fill(name);
      await page.getByPlaceholder("TICKER").fill(ticker);
      await page.locator('input[type="file"]').first().setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: Buffer.from(PIXEL, "base64") });
      await waitFor(async () => (await page.getByRole("button", { name: "Change the logo" }).count()) > 0, 15_000, "the logo is taken");
      await page.locator("label", { hasText: /^X$/ }).locator("input").fill(`@ink${ticker.toLowerCase()}`);
      await openAdvanced(page);
      await pairWithEth(page);
      await fillCap(page);
      await page.locator("[data-ink-pool-buy]").fill("0.02");
      await page.locator("[data-ink-tax]").fill("2");
      if (holders) await page.locator("[data-ink-split] label", { hasText: "To holders" }).locator("input").fill(holders);
      const go = page.getByRole("button", { name: /^Launch on Ink$/ });
      await waitFor(async () => go.isEnabled(), 30_000, "launch button enabled");
      await zeroAsks(page);
      await go.click();
      await page.locator("[data-ink-launched]").waitFor({ timeout: 240_000 });
      const t = (await page.locator("[data-ink-launched] p.num").first().innerText()).trim();
      check(/^0x[0-9a-fA-F]{40}$/.test(t), `${name}: a launch with a creator tax of 2%${holders ? `, ${holders}% of it for holders,` : ""} landed (${t})`);
      return t;
    };
    /** 0.01 ETH of it bought on its page; how much of the token arrived. */
    const buyOne = async (t) => {
      await page.goto(`${BASE}/ink/token/${t}`, { waitUntil: "networkidle" });
      const b0 = await bal(t, ME);
      await trade("buy", "0.01");
      await waitFor(async () => (await bal(t, ME)) > b0, 120_000, "buy landed");
      return (await bal(t, ME)) - b0;
    };
    const near = (a, b) => { const d = a > b ? a - b : b - a; return d * 1_000_000n <= (b > 0n ? b : 1n); };

    await section("Creator tax", async () => {
      const t = await taxed({ name: "Ink Tax Drop", ticker: "TAXD" });
      check((await page.locator("[data-ink-launched] [data-ink-share-buys]").count()) === 0, "Creator tax: a launch that keeps its tax has no further step");
      const hook = await hookOf(), kept = async () => (await read(hook, "feesOf", [t]))[5];
      const before = await kept(), got = await buyOne(t), waits = await kept();
      // (of what the pool paid out, 1% is the platform's and 2% the creator's: 97% arrived)
      check(near(waits - before, (got * 2n) / 97n), `Creator tax: 2% of what a buy got waits in the pool's hook (${formatEther(waits - before)} of ${formatEther(got)} bought)`);
      const card = page.locator("[data-ink-creator-tax]");
      const shown = await waitFor(async () => (await card.locator("[data-ink-creator-tax-waiting]").first().innerText().catch(() => "")) || null, 45_000, "the card shows it").catch(() => "");
      check(/TAXD/.test(shown), `Creator tax: the token's page shows its creator what waits for him ("${shown || "nothing"}", ${formatEther(waits)} on chain)`);
      await shot(page, "creator-tax");
      const b1 = await bal(t, ME), all = await kept();
      await zeroAsks(page);
      await card.locator("[data-ink-creator-tax-collect]").first().click();
      await waitFor(async () => (await bal(t, ME)) > b1, 60_000, "the tax came");
      const came = (await bal(t, ME)) - b1, left = await kept(), asks = await asksOf(page);
      check(came === all && left === 0n && asks === 1, `Creator tax: one confirmation brings all of it (${formatEther(came)} of ${formatEther(all)}, ${formatEther(left)} left, ${asks} asked)`);
      const says = await waitFor(async () => { const x = (await card.locator('[role="status"]').innerText().catch(() => "")).trim(); return /^Collected /.test(x) ? x : null; }, 20_000, "the card says so").catch(() => "");
      check(/^Collected [\d.,]+[KMB]? \$?TAXD/.test(says), `Creator tax: the card says what came ("${says || "nothing"}")`);
      // the tax of a sale is paid in the same moment, by the pool's hook and in ETH's token form: the page offers to collect it as ETH
      const w0 = await bal(WETH, ME), b2 = await bal(t, ME);
      await trade("sell", formatEther(b2 / 4n));
      await waitFor(async () => (await bal(t, ME)) < b2, 120_000, "sale landed");
      const tax = (await bal(WETH, ME)) - w0, own = await lastOwn();
      check(tax > 0n && !!own && near(tax, ((own.out + own.fee) * 2n) / 97n), `Creator tax: 2% of a sale is in the creator's wallet in the same moment (${formatEther(tax)} wrapped ETH, the sale paid ${own ? formatEther(own.out + own.fee) : "-"})`);
      const offer = page.locator("[data-ink-unwrap-go]").first();
      await offer.waitFor({ state: "visible", timeout: 30_000 });
      await zeroAsks(page);
      await offer.click();
      const plain = await waitFor(async () => (await bal(WETH, ME)) === 0n, 45_000, "unwrapped").then(() => true, () => false);
      check(plain && (await asksOf(page)) === 1, `Creator tax: one press turns it into plain ETH (${formatEther(await bal(WETH, ME))} wrapped ETH left)`);
    });

    await section("Holders' rewards", async () => {
      const t = await taxed({ name: "Ink Share Drop", ticker: "SHRD", holders: "50" });
      const on = await page.locator('[data-ink-launched] [data-ink-share-buys="on"]').waitFor({ timeout: 90_000 }).then(() => true, () => false);
      const vault = await read(PAD, "vaultOf", [t]), [both, coin, share] = await Promise.all([read(vault, "taxTokenToHolders"), read(vault, "rewardToken"), read(vault, "holdersBps")]);
      check(on && both === true && same(coin, t) && Number(share) === 5000, `Holders' rewards: the launch ends with the word that holders share the tax of buys too (page ${on ? "says so" : "does not say so"}, chain ${both}, ${Number(share) / 100}% for holders; ${await asksOf(page)} asked in all)`);
      await shot(page, "launched-shared");
      // (the rewards contract leaves a token's creator out as a holder: his own part comes to him in the same round. So somebody else holds)
      const some = (await bal(t, ME)) / 2n, give = await rpc("eth_sendTransaction", [{ from: ME, to: t, data: `0xa9059cbb${FRIEND.slice(2).toLowerCase().padStart(64, "0")}${some.toString(16).padStart(64, "0")}` }]);
      await waitFor(async () => (await rpc("eth_getTransactionReceipt", [give]))?.status === "0x1", 60_000, "a holder has some");
      const got = await buyOne(t), hook = await hookOf(), kept = async () => read(hook, "escrowedOfAsset", [vault, t]), waits = await kept();
      check(waits >= (got * 2n) / 97n - 1n, `Holders' rewards: the tax of a buy waits in the pool's hook for the rewards contract (${formatEther(waits)})`);
      const part = async (p) => waitFor(async () => { const c = p.locator("[data-ink-rewards-card]"), x = (await c.locator("[data-ink-rewards-mine]").innerText().catch(() => "")).trim(); return /SHRD/.test(x) && (await c.locator("[data-ink-rewards-claim]").isEnabled()) ? x : null; }, 60_000, "the card shows it").catch(() => "");
      const his = await part(page);
      check(!!his, `Holders' rewards: the creator is shown his own half ("${his || "nothing"}" of ${formatEther(waits)})`);
      await shot(page, "rewards");
      // the holder comes with his own wallet, on a phone
      const c = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      try {
        await c.addInitScript(SHIM, { rpc: RPC, me: FRIEND });
        const p = await c.newPage();
        await p.goto(`${BASE}/ink/token/${t}`, { waitUntil: "networkidle" });
        const off = p.locator('button[aria-label="Connect wallet"]:visible').first();
        await off.waitFor({ state: "visible", timeout: 60_000 });
        await off.click();
        await waitFor(async () => {
          if (!(await p.locator('button[aria-label="Connect wallet"]:visible').count())) return true;
          const mm = p.getByRole("button", { name: /MetaMask/ }).first();
          if (await mm.isVisible().catch(() => false)) await mm.click({ timeout: 5_000 }).catch(() => {});
          return false;
        }, 60_000, "the holder's wallet connected");
        const mine = await part(p), card = p.locator("[data-ink-rewards-card]"), half = (waits * 5_000n) / 10_000n;
        check(!!mine, `Holders' rewards: the token's page shows a holder what is his before anybody has shared it out ("${mine || "nothing"}", ${formatEther(half)} on chain)`);
        await card.scrollIntoViewIfNeeded();
        await p.screenshot({ path: `${process.env.SHOTS}/rewards-holder.png` }).catch(() => {});
        const b1 = await bal(t, FRIEND), b2 = await bal(t, ME);
        await zeroAsks(p);
        await card.locator("[data-ink-rewards-claim]").click();
        await waitFor(async () => (await bal(t, FRIEND)) > b1, 60_000, "the rewards came");
        const came = (await bal(t, FRIEND)) - b1, paid = (await bal(t, ME)) - b2, left = await kept(), asks = await asksOf(p);
        check(near(came, half) && left === 0n && asks === 1, `Holders' rewards: one confirmation takes the tax out of the hook, shares it out and pays the holder (${formatEther(came)} of ${formatEther(half)} came, ${formatEther(left)} left in the hook, ${asks} asked)`);
        check(near(paid, waits - half), `Holders' rewards: the creator's half reached him in the same transaction (${formatEther(paid)})`);
        const says = await waitFor(async () => { const x = (await card.locator('[role="status"]').innerText().catch(() => "")).trim(); return /^Claimed /.test(x) ? x : null; }, 20_000, "the card says so").catch(() => "");
        check(/^Claimed [\d.,]+[KMB]? \$?SHRD/.test(says), `Holders' rewards: the card says what came ("${says || "nothing"}")`);
        // the tax of a sale is paid to the rewards contract in ETH's token form: the holder's part of it is in his ETH after one press
        const held = await bal(t, ME), w0 = await bal(WETH, vault);
        await trade("sell", formatEther(held / 2n));
        await waitFor(async () => (await bal(t, ME)) < held, 120_000, "a holder's sale landed");
        const pot = (await bal(WETH, vault)) - w0, due = pot / 2n;
        const eth = await waitFor(async () => { const x = (await card.locator("[data-ink-rewards-mine]").innerText().catch(() => "")).trim(); return /ETH/.test(x) && (await card.locator("[data-ink-rewards-claim]").isEnabled()) ? x : null; }, 60_000, "his part of a sale's tax").catch(() => "");
        check(!!eth && pot > 0n && !/WETH/.test(eth), `Holders' rewards: the tax of a sale is shown to a holder as ETH ("${eth || "nothing"}", ${formatEther(due)} on chain)`);
        const e0 = await pub.getBalance({ address: FRIEND }), from = BigInt(await rpc("eth_blockNumber"));
        await zeroAsks(p);
        await card.locator("[data-ink-rewards-claim]").click();
        const done = await waitFor(async () => { const x = (await card.locator('[role="status"]').first().innerText().catch(() => "")).trim(); return /^Claimed .*ETH/.test(x) ? x : null; }, 60_000, "claimed as ETH").catch(() => "");
        let toll = 0n;
        for (let b = from + 1n, n = BigInt(await rpc("eth_blockNumber")); b <= n; b++) for (const x of (await rpc("eth_getBlockByNumber", ["0x" + b.toString(16), true])).transactions) if (same(x.from, FRIEND)) { const r = await rpc("eth_getTransactionReceipt", [x.hash]); toll += BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice) + BigInt(r.l1Fee ?? 0) + BigInt(r.operatorFee ?? 0); }
        const plus = (await pub.getBalance({ address: FRIEND })) - e0 + toll;
        check(!!done && near(plus, due) && (await bal(WETH, FRIEND)) === 0n && (await asksOf(p)) === 2, `Holders' rewards: one press brings it into his ETH, with two confirmations (${formatEther(plus)} of ${formatEther(due)} came, ${formatEther(await bal(WETH, FRIEND))} wrapped ETH left, ${await asksOf(p)} asked, "${done || "nothing"}")`);
      } finally { await c.close(); }
    });
  }

  check(LOOKS.n > 20 && LOOKS.wrong.length === 0, `Words: ETH is called ETH on every page that was looked at (${LOOKS.n} looks; ${[...new Set(LOOKS.wrong)].slice(0, 6).join(" | ") || "nothing else said"})`);
  await section("the watch for addresses that are not there", async () => {
    const c = await browser.newContext(), p = await c.newPage(), none = "/launchpad/api/nothing-here"; watchApi(c);
    try {
      await p.goto(`${BASE}/api/health`); await p.evaluate((a) => fetch(a).then((r) => r.text()), none);
      await waitFor(async () => missed.has(none) || null, 10_000, "the address that is not there was noticed").catch(() => null);
      check(missed.delete(none), "Server: the watch for missing addresses notices one that nothing serves");
    } finally { await c.close(); }
  });
  await Promise.race([Promise.all(said), new Promise((r) => setTimeout(r, 10_000))]);
  if (noPicture.size) console.log(`NOTE Server: ${noPicture.size} picture(s) were not to be had where they are kept: ${[...noPicture].slice(0, 4).join(", ")}`);
  check(missed.size === 0, `Server: every address of the site's own server that a page asked for is there (${missed.size ? `missing: ${[...missed].join(", ")}` : "none missing"})`);
  await browser.close();
  log(failures ? `E2E FAILED: ${failures} check(s)` : "E2E PASS");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { log(`E2E ERROR ${e.stack || e}`); process.exit(1); });
