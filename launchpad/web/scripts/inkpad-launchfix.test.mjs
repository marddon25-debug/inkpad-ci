// The faults the audit of 2026-12-22 found in launching, the Bundler, the Multisender, the holders' rewards and the creator's
// fees, each played through on the made-up Ink of inkpad-launchfix-world.mjs with the app's real pages.
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { encodeFunctionData, erc20Abi, parseAbi } from "viem";
import { AIR, all, app, at, button, calm, chainOnPage, draw, E, end, files, GEL, HOOK, leave, leaveAll, makeInk, ME, PAD, pause, press, PROXY, refused, ROUTER, say, setAccount, skip, store, text, toasts, TOKEN, type, until, USDC, VAULT, VENUE, wallet, WETH } from "./inkpad-launchfix-world.mjs";

afterEach(async () => { await calm(); leaveAll(); });
after(end);
const who = (n) => `0x5eed${n.toString(16).padStart(36, "0")}`;
const low = (a) => String(a).toLowerCase();
const asked = (name) => wallet.asked.filter((q) => q.name === name);

// ── A launch ───────────────────────────────────────────────────────────────────────────────────────────────────────
/** The launch page, filled in: `buy` in the pair coin, `legs` = [wallet, tokens] of its airdrop, `pair` another coin than ETH. */
async function launchForm(C, { buy = "", legs = [], pair = "", tax = "", holders = "", symbol = "PROOF" } = {}) {
  C.api["/api/dev/price"] = { usd: 2500, live: true };
  const h = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm");
  await type(h, "data-ink-f", "Proof", "name"); await type(h, "data-ink-f", symbol, "symbol"); await type(h, "data-ink-f", "example.com", "link");
  all(h).find((e) => e.props?.type === "file").props.onChange({ target: { files: [{ type: "image/png", size: 9 }], value: "" } });
  await until(() => button(h, /^Launch on Ink$/), () => `the form is complete: ${text(h).slice(-300)}`);
  if (pair || tax) await press(h, "data-ink-adv-toggle", 30);
  if (pair) { await press(h, "data-ink-pair-open", 20); at(h, "data-ink-pair-is", pair.toLowerCase()).props.onClick(); await until(() => at(h, "data-ink-cap-note"), "the pair coin's cap"); }
  if (tax) await type(h, "data-ink-tax", tax);
  if (holders) { all(at(h, "data-ink-split")).find((e) => e.type === "input").props.onChange({ target: { value: holders } }); await pause(20); }
  if (buy) await type(h, "data-ink-pool-buy", buy);
  if (legs.length) { await type(h, "data-ink-drop-list", legs.map((l) => l.join(" ")).join("\n")); await pause(20); }
  return h;
}
const LAUNCH = /^Launch on Ink$/;
/** What ends a launch: its card (and the hand-over's end), or an error under the button. */
const over = (h) => (at(h, "data-ink-launched") && !at(h, "data-ink-send-retry")?.props.disabled) || all(h).some((e) => e.props?.role === "alert" && !/^data/.test(e.props["data-ink-launched"] ?? ""));
/** A line that breaks when the receipt of `name` is asked for the second time, for two seconds. */
function dropsAt(C, name) {
  let sent = false, n = 0, off = 0;
  wallet.says = (q) => { if (q.name === name) sent = true; };
  C.fault = (method) => { if (Date.now() < off) return "away"; if (sent && method === "eth_getTransactionReceipt" && ++n === 2) { off = Date.now() + 2_000; return "away"; } };
}

test("Launch: a line that drops while it lands does not call it failed: one token, with its page (LAUNCH-4)", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E);
  const h = await launchForm(C, { buy: "0.1" });
  dropsAt(C, "launchAt");
  await press(h, LAUNCH);
  await until(() => over(h), "an answer");
  assert.match(text(h), /\$PROOF is live on Ink/, text(h).slice(-400));
  assert.equal(C.launches().length, 1);
  assert.match(text(h), new RegExp(C.launches()[0].token));
});

test("Launch: without an answer the page says so, keeps the button shut, and goes on asking (LAUNCH-4)", async () => {
  const C = await makeInk(), h = await launchForm(C);
  let quiet = false;
  wallet.says = (q) => { if (q.name === "launchAt") quiet = true; };
  C.fault = (method) => (quiet && /Receipt/.test(method) ? { result: null } : undefined);
  await press(h, LAUNCH);
  await until(() => at(h, "data-ink-late"), "the late line", 30_000);
  assert.match(say(h, "data-ink-late"), /^Sent, Ink has not confirmed it yet\. View transaction/);
  await skip(150_000);
  assert.equal(button(h, /Landing on Ink/).props.disabled, true, "the button is shut");
  quiet = false;
  await until(() => at(h, "data-ink-launched"), "the result");
  assert.equal(C.launches().length, 1); assert.equal(asked("launchAt").length, 1);
});

test("Launch: reloaded while it is on its way, the page keeps its button shut and shows what became of it (LAUNCH-4)", async () => {
  const C = await makeInk(); let h = await launchForm(C), quiet = false;
  wallet.says = (q) => { if (q.name === "launchAt") quiet = true; };
  C.fault = (method) => (quiet && /Receipt/.test(method) ? { result: null } : undefined);
  await press(h, LAUNCH);
  await until(() => asked("launchAt").length, "the wallet is asked"); await pause(500);
  leave(h);
  h = await launchForm(C, { symbol: "OTHER" }).catch(async () => draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm"));
  assert.match(say(h, "data-ink-late"), /^Sent, Ink has not confirmed it yet\./);
  assert.equal(button(h, LAUNCH), undefined, "nothing to press");
  quiet = false;
  await until(() => at(h, "data-ink-launched"), "the result");
  assert.match(text(h), /\$PROOF is live on Ink/);
  leave(h);
  h = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm");
  await pause(5_000);
  assert.equal(at(h, "data-ink-launched"), undefined, "shown once");
});

test("Launch: the wallet's app took the page's place, and the page never heard the answer: the launch is found, not sent again (LAUNCH-4)", async () => {
  const C = await makeInk(); let h = await launchForm(C);
  wallet.says = (q, send) => { if (q.name === "launchAt") { send(); return new Promise(() => {}); } };
  await press(h, LAUNCH);
  await until(() => asked("launchAt").length, "the wallet is asked"); await pause(500);
  leave(h);
  h = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm");
  await until(() => at(h, "data-ink-launched"), "the result", 30_000);
  assert.equal(C.launches().length, 1); assert.match(text(h), new RegExp(C.launches()[0].token));
});

test("Launch: a wallet that answers with an error and has sent it all the same (LAUNCH-4)", async () => {
  const C = await makeInk(), h = await launchForm(C);
  wallet.says = (q, send) => { if (q.name === "launchAt") { send(); throw new Error("The connection to the wallet was closed."); } };
  await press(h, LAUNCH);
  await until(() => over(h), "an answer");
  assert.match(text(h), /\$PROOF is live on Ink/, text(h).slice(-400));
  assert.equal(C.launches().length, 1);
});

test("Launch: a wallet that answers with an error and sends it only later: the next press finds it (LAUNCH-4)", async () => {
  const C = await makeInk(), h = await launchForm(C);
  let late = null;
  wallet.says = (q, send) => { if (q.name === "launchAt" && !late) { late = send; throw new Error("The connection to the wallet was closed."); } };
  await press(h, LAUNCH);
  await until(() => over(h), "an answer");
  assert.equal(C.launches().length, 0); assert.match(text(h), /connection to the wallet was closed/);
  late(); await pause(3_000);
  await press(h, LAUNCH);
  await until(() => over(h) && !/connection to the wallet/.test(text(h)), "the result");
  assert.match(text(h), /\$PROOF is live on Ink/, text(h).slice(-400));
  assert.equal(C.launches().length, 1);
});

test("Launch: opened again while the wallet is still asked: a press then waits for the first launch, and the token is made once (LAUNCH-4)", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); let yes = false;
  let h = await launchForm(C);
  wallet.says = async () => { await until(() => yes, "his yes", 300_000); };
  await press(h, LAUNCH); await until(() => asked("launchAt").length === 1, "the wallet is asked"); leave(h);
  h = await launchForm(C);
  let quiet = true; C.fault = (method) => (quiet && /Receipt|getLogs/.test(method) ? { result: method === "eth_getLogs" ? [] : null } : undefined); // (and Ink is slow to say so)
  yes = true; await until(() => C.launches().length === 1, "it lands"); await pause(1_000);
  await press(h, LAUNCH); await pause(20_000);
  assert.equal(asked("launchAt").length, 1); assert.match(say(h, "data-ink-late"), /^Sent, Ink has not confirmed it yet\./); quiet = false;
  await until(() => at(h, "data-ink-launched"), () => `its page: ${text(h).slice(-400)}`);
  assert.match(text(h), /\$PROOF is live on Ink/); assert.equal(C.launches().length, 1);
});

test("Launch: a node that has not got the block yet does not turn a landed launch into a failed one (LAUNCH-5)", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E);
  const h = await launchForm(C, { buy: "0.1" });
  // whoever is asked after the token within a second and a half of its launch knows nothing of it yet
  let landed = 0;
  C.fault = (method) => { if (!landed && C.launches().length) landed = Date.now(); if (landed && Date.now() < landed + 1_500 && /call|Code|Balance/.test(method)) return "behind"; };
  await press(h, LAUNCH);
  await until(() => over(h), "an answer");
  assert.match(text(h), /\$PROOF is live on Ink/, text(h).slice(-400));
  assert.equal(C.launches().length, 1);
});

/** The rounds of questions in a row between the press and the wallet's window: every answer takes a second. */
async function rounds(C, h) {
  let asked = 0;
  wallet.says = () => { asked ||= Date.now(); };
  const began = Date.now();
  await press(h, LAUNCH);
  await until(() => asked, "the wallet's window", 90_000);
  return (asked - began) / 1_000;
}
test("Launch: what its checks ask is asked ahead and all at once, and the wallet opens at once after the press (LAUNCH-7)", async () => {
  for (const buy of ["", "0.1"]) {
    const C = await makeInk(); C.setEth(ME, 10n * E);
    const h = await launchForm(C, { buy });
    C.delay = 1_000;
    await pause(8_000);
    const n = await rounds(C, h);
    assert.ok(n < 3, `${n.toFixed(1)} rounds with ${buy || "no"} first buy (it was 22 to 25)`);
    leave(h);
  }
  const C = await makeInk(); C.delay = 1_000;
  const n = await rounds(C, await launchForm(C));
  assert.ok(n < 6.5, `${n.toFixed(1)} rounds for a press right after the last word was typed`);
});

test("Launch: a device whose clock is wrong can launch, and a node that has stopped is still found out (LAUNCH-6)", async () => {
  for (const off of [40_000, -190_000, 3_600_000]) {
    const C = await makeInk(); C.setEth(ME, 10n * E); C.chainTime = () => Date.now() + off;
    const h = await launchForm(C, { buy: "0.1" });
    await press(h, LAUNCH);
    await until(() => over(h), "an answer");
    assert.equal(C.launches().length, 1, `${off / 1000} s: ${text(h).slice(-420)}`);
    leave(h);
  }
  const C = await makeInk(); C.setEth(ME, 10n * E);
  C.fault = (method, host) => (method === "eth_getBlockByNumber" && host === GEL ? { result: { ...C.block(), timestamp: `0x${Math.floor(Date.now() / 1000 - 600).toString(16)}` } } : undefined);
  const h = await launchForm(C, { buy: "0.1" });
  await press(h, LAUNCH);
  await until(() => over(h), "an answer");
  assert.match(text(h), /latest block is stale/);
  assert.equal(wallet.asked.length, 0, "and it is said before the wallet is asked for anything");
});

test("Launch: exactly the first buy is allowed, and nothing stays allowed; paired with another coin, no way to the Bundler is offered (LAUNCH-22, 15)", async () => {
  for (const [pair, buy, raw, left, want] of [["", "0.1", E / 10n, 0n, 1], [USDC, "50", 50_000_000n, 0n, 1], [USDC, "50", 50_000_000n, 7_000_000n, 2]]) {
    const coin = pair || WETH, C = await makeInk(), words = new Set();
    C.setEth(ME, 10n * E); C.setTok(ME, 80_000_000n, USDC); if (left) C.setAllow(ME, PAD, left, coin);
    const h = await launchForm(C, { pair, buy });
    wallet.takes = 300; wallet.says = () => { words.add(text(button(h, /in your wallet$/))); };
    await press(h, LAUNCH);
    await until(() => over(h), "an answer");
    assert.equal(C.launches().length, 1, text(h).slice(-400)); assert.equal(C.launches()[0].baseIn, raw);
    assert.deepEqual(asked("approve").map((q) => q.args[1]), want === 2 ? [0n, raw] : [raw]);
    assert.equal(C.allow(ME, PAD, coin), 0n);
    const n = wallet.asked.length;
    assert.deepEqual([...words].map((w) => w.slice(0, 6)), Array.from({ length: n }, (_, i) => `${i + 1} of ${n}`), "the button counts the wallet's questions");
    // the Bundler trades pairs with ETH only (LAUNCH-15)
    assert.equal(!!at(h, "data-ink-launched-bundle"), !pair);
    leave(h);
  }
});

test("Launch: a wallet that allows less than the first buy: said so, and nothing is launched (LAUNCH-22)", async () => {
  const C = await makeInk(); C.setTok(ME, 80_000_000n, USDC); C.setEth(ME, E);
  const h = await launchForm(C, { pair: USDC, buy: "50" });
  wallet.says = (q) => (q.name === "approve" ? C.pay({ from: ME, to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PAD, 10_000_000n] }) }) : undefined);
  await press(h, LAUNCH);
  await until(() => over(h), "an answer");
  assert.match(text(h), /Your wallet allowed less than the opening buy\./);
  assert.equal(asked("launchAt").length, 0);
});

test("Launch: a share of the supply is what arrives, with a creator tax too (LAUNCH-9)", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E);
  const h = await launchForm(C, { tax: "2" });
  await type(h, "data-ink-share-pct", "5");
  await until(() => /About 5\.0\d%/.test(text(at(h, "data-ink-share"))), "the estimate");
  await press(h, LAUNCH);
  await until(() => over(h), "an answer");
  const got = Number(C.launches()[0].out) / 1e25;
  assert.ok(Math.abs(got - 5) < 0.02, `5% picked, ${got.toFixed(3)}% received`);
  // the figures the live contracts gave for 6% (eth_simulateV1, 2026-12-22): 0.1137 ETH into a 2 ETH opening buys 5.015%
  const P = await app("lib/inkpad/pool.ts");
  assert.equal(P.inkTidyAmount(P.inkBuyForShare(2n * E, 500, 700, 30), 18), "0.1137");
  assert.ok(Math.abs(P.inkShareOfBuy(2n * E, 1_137n * 10n ** 14n, 700, 30) / 5.015 - 1) < 0.005);
});

test("Launch: a mistyped address is refused in the form, not after the launch is paid (LAUNCH-2)", async () => {
  const P = await app("lib/inkpad/pool.ts"), L = await app("lib/inkpad/launch.ts");
  const right = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", typo = "0x3c44CdDdB6a900fa2b585dd299e03d12FA4293BC", pair = { symbol: "ETH", address: WETH, decimals: 18, unit: 5n * 10n ** 14n };
  const draft = (o) => ({ ...L.INK_DRAFT, name: "Proof", symbol: "PROOF", logo: L.INK_PREVIEW_LOGO, website: "example.com", ...o }), pool = { capText: "2", buyText: "0.1" };
  const said = (o) => P.inkPoolProblem(draft(o), pool, pair, L.INK_LIMITS, ME);
  assert.match(said({ bundle: [{ wallet: typo, amountText: "0.1" }] }), /^Wallet 1 has a typo/);
  assert.match(said({ taxPct: "2", marketingPct: "50", marketingWallet: typo }), /^The marketing wallet has a typo/);
  for (const w of [right, right.toLowerCase(), `0x${right.slice(2).toUpperCase()}`]) {
    assert.equal(said({ bundle: [{ wallet: w, amountText: "0.1" }] }), "");
    assert.equal(P.inkPoolLaunchArgs(draft({ taxPct: "2", marketingPct: "50", marketingWallet: w }), pool, pair, L.INK_LIMITS, ME).args.marketing, right);
  }
});

// ── The tokens bought for other wallets ─────────────────────────────────────────────────────────────────────────────
const OTHERS = [[who(1), "8000000"], [who(2), "12000000.5"]];
/** Each other wallet got exactly what the list says, once. */
function handedOver(C) {
  const { token } = C.launches()[0];
  assert.equal(C.tok(who(1), token), 8_000_000n * E); assert.equal(C.tok(who(2), token), 120_000_005n * E / 10n);
}
test("Hand-over: a line that drops while it lands: each wallet has its share, and the page says so (LAUNCH-4, 28)", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E);
  const h = await launchForm(C, { buy: "0.05", legs: OTHERS });
  dropsAt(C, "send");
  await press(h, LAUNCH);
  await until(() => over(h), "an answer");
  assert.equal(say(h, "data-ink-sent"), "Sent to 2 other wallets.", text(h).slice(0, 700));
  assert.equal(at(h, "data-ink-send-problem"), undefined);
  handedOver(C); assert.equal(asked("send").length, 1); assert.equal(C.allow(ME, AIR, C.launches()[0].token), 0n);
});

test("Hand-over: refused, the shares are still there and only they are sent afterwards (LAUNCH-28)", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E);
  const h = await launchForm(C, { buy: "0.05", legs: OTHERS });
  let no = 1;
  wallet.says = (q) => { if (q.name === "send" && no-- > 0) throw refused(); };
  await press(h, LAUNCH);
  await until(() => over(h), "an answer");
  assert.match(say(h, "data-ink-send-problem"), /^Cancelled in your wallet\. The tokens for the other wallets are still in your wallet\.$/);
  // another account is connected: it is not asked
  setAccount("0x00000000000000000000000000000000000000b2"); await pause(50);
  await press(h, "data-ink-send-retry", 200);
  assert.match(say(h, "data-ink-send-problem"), /^Switch your wallet back to 0x0000…00a1 first\./i);
  setAccount(ME); await pause(50);
  await press(h, "data-ink-send-retry");
  await until(() => at(h, "data-ink-sent"), "the shares are sent");
  handedOver(C); assert.equal(asked("approve").filter((q) => q.to !== WETH).length, 1, "the approval stands"); assert.equal(C.launches().length, 1);
});

test("Hand-over: it ends in an error and the shares have left the wallet: the page says so, and nothing is offered again (LAUNCH-28)", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E);
  const h = await launchForm(C, { buy: "0.05", legs: OTHERS });
  wallet.says = (q) => { if (q.name !== "send") return; C.setTok(ME, 0n, C.launches()[0].token); throw new Error("Request failed"); }; // (sold from the same wallet somewhere else, say)
  await press(h, LAUNCH);
  await until(() => over(h), "an answer");
  assert.match(say(h, "data-ink-send-problem"), /Request failed\. The tokens for the other wallets are not in your wallet any more\.$/);
  assert.equal(at(h, "data-ink-send-retry"), undefined); assert.equal(asked("send").length, 1);
});

test("Hand-over: without an answer it says so and stays shut, and says who has the tokens only once it is known (LAUNCH-28)", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E);
  const h = await launchForm(C, { buy: "0.05", legs: OTHERS });
  let quiet = false;
  wallet.says = (q) => { if (q.name === "send") quiet = true; };
  C.fault = (method) => (quiet && /Receipt/.test(method) ? { result: null } : undefined);
  await press(h, LAUNCH);
  await until(() => at(h, "data-ink-launched"), "the launch's result", 60_000);
  assert.match(say(h, "data-ink-late"), /^Sent, Ink has not confirmed it yet\./);
  assert.equal(at(h, "data-ink-send-retry").props.disabled, true); assert.equal(at(h, "data-ink-send-problem"), undefined);
  await skip(130_000);
  assert.equal(at(h, "data-ink-send-problem"), undefined, "nothing is claimed that is not known");
  quiet = false;
  await until(() => at(h, "data-ink-sent"), "the answer");
  handedOver(C); assert.equal(asked("send").length, 1);
});

test("Hand-over: the page is gone while the wallet is asked for it: found again, and not sent twice (LAUNCH-4, 28)", async () => {
  for (const [sent, words] of [[true, /Sent to 2 other wallets\./], [false, /The tokens for the other wallets are still in your wallet\./]]) {
    const C = await makeInk(); C.setEth(ME, 10n * E);
    let h = await launchForm(C, { buy: "0.05", legs: OTHERS });
    wallet.says = (q, send) => { if (q.name === "send") { if (sent) send(); return new Promise(() => {}); } };
    await press(h, LAUNCH);
    await until(() => asked("send").length, "the wallet is asked for the send"); await pause(1_500);
    leave(h);
    wallet.says = null;
    h = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm");
    await until(() => at(h, "data-ink-launched"), "the launch's result", 30_000);
    assert.match(text(h), words);
    if (!sent) { await press(h, "data-ink-send-retry"); await until(() => at(h, "data-ink-sent"), "the shares are sent"); }
    handedOver(C); assert.equal(C.launches().length, 1);
    leave(h);
  }
});

// ── The Bundler ─────────────────────────────────────────────────────────────────────────────────────────────────────
/** What the site keeps in its memory for as long as the page is open is gone, as after a reload. */
async function forget() { (await app("lib/client/bundleDerive.ts")).clearBundleSeed(); await app("lib/inkpad/bundleSeed.ts").then((m) => m.forgetInkSeeds(), () => {}); }
/** The Bundler with the token loaded, on a page that was just opened. */
async function bundler({ tab = false } = {}) {
  if (!tab) await forget();
  const h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: TOKEN, only: true });
  await until(() => button(h, "Unlock bundle wallets"), () => `the token is loaded: ${text(h).slice(0, 600)}`, 20_000);
  return h;
}
/** Nothing runs in it any more. */
const free = (h) => until(() => button(h, "Refresh") && !button(h, "Refresh").props.disabled, () => `the desk is free again: ${text(h).slice(0, 900)}`, 120_000);
async function unlocked(h, n = 0) {
  if (n) await type(h, "Wallets", String(n));
  await press(h, "Unlock bundle wallets");
  await until(() => button(h, "Export keys"), () => `its wallets: ${text(h).slice(-400)} ${toasts.join(" | ")}`, 60_000); await free(h);
  return h;
}
/** The addresses of the wallets it shows, from its own "Export keys". */
async function listOf(h) { const n = files.length; await press(h, "Export keys", 20); await press(h, "Save the keys"); await until(() => files.length > n, "the file", 20_000); return files.at(-1).text.split("\n").slice(1).map((l) => l.split(",")[0]); }
/** The Bundler with `n` open wallets, `eth` and `tokens` in each. */
async function bundle(C, { n = 5, eth = E / 2n, tokens = 0n } = {}) {
  const h = await unlocked(await bundler(), n), ws = await listOf(h);
  await fill(C, h, ws, { eth, tokens });
  return { h, ws };
}
async function fill(C, h, ws, { eth, tokens }) { for (const w of ws) { C.setEth(w, eth); C.setTok(w, tokens); } await press(h, "Refresh"); await pause(300); await free(h); }
/** Buys for `eth` in each wallet, or sells `pct` of what each holds, or sweeps, and waits for the end. */
/** (the first buy of a token with several wallets is asked about and pressed once more: lib/inkpad/groupBuy.ts) */
async function goBuy(h) { await press(h, "Buy", 200); await free(h); await anyway(h, /^Buy anyway/); }
/** (a trade that is asked about first: the second press, and not the second half of a double tap) */
async function anyway(h, says) { if (!button(h, says)) return; await pause(900); await press(h, says, 200); await free(h); }
async function buy(h, eth) { if (!at(h, "Buy per wallet")) await press(h, "Same amount", 50); await type(h, "Buy per wallet", eth); await goBuy(h); }
async function sell(h, pct = 100) { await type(h, "Sell portion", String(pct)); await press(h, "Sell", 200); await free(h); await anyway(h, /^Sell (anyway|from all)/); }
async function sweep(h) { await press(h, "Sweep", 200); await free(h); }
const results = (h) => all(h).filter((e) => e.props?.["data-leg"] !== undefined).map(text);
const did = (C, name, to = VENUE) => C.log.filter((l) => l.name === name && l.to === low(to) && l.ok);
/** A bundle's trades that landed: one transaction each, through Uniswap's router. */
const orders = (C) => [...did(C, "execute", ROUTER), ...did(C, "execute", PROXY)]; // (a sale goes in through the contract that takes the tokens there)
const PUT_AWAY = /^Archive \d* ?selected$/;
const signs = (c, end = "1b") => `0x${c.repeat(128)}${end}`;

test("Bundler: a wallet that signs the same text differently each time is refused, and a steady one has the same wallets on every visit (LAUNCH-11)", async () => {
  const C = await makeInk();
  wallet.sign = (n) => signs(String(n % 10));
  let h = await bundler(); await press(h, "Unlock bundle wallets");
  await until(() => at(h, "data-bundle-shut") ?? button(h, "Export keys"), "an answer", 30_000);
  assert.equal(button(h, "Export keys"), undefined, "after a reload other wallets would open, and the money in these would be out of reach");
  assert.equal(say(h, "data-bundle-shut"), "This wallet signs differently each time, so its bundle wallets could not be opened again. Use another wallet.");
  leave(h); store.clear(); wallet.asked = [];
  // steady: asked twice in a browser that has not seen it, once afterwards
  wallet.sign = () => signs("7");
  h = await unlocked(await bundler()); assert.equal(asked("sign").length, 2); const mine = await listOf(h); leave(h); const n = asked("sign").length;
  h = await unlocked(await bundler()); assert.equal(asked("sign").length, n + 1); assert.deepEqual(await listOf(h), mine); leave(h);
  // the last byte written the other way is the same signature
  wallet.sign = () => signs("7", "00");
  h = await unlocked(await bundler()); assert.deepEqual(await listOf(h), mine, "the same wallets"); leave(h);
  // and another one than the first time opens nothing
  wallet.sign = () => signs("8");
  h = await bundler(); await press(h, "Unlock bundle wallets"); await until(() => at(h, "data-bundle-shut"), "refused", 30_000);
  assert.match(say(h, "data-bundle-shut"), /^This is not the signature that made your bundle wallets in this browser\./); leave(h);
});

test("Bundler: wallets that were made from the other spelling of a signature are still opened where they hold something (LAUNCH-11)", async () => {
  const C = await makeInk(), { deriveWalletIdsAsync } = await app("lib/client/bundleDerive.ts"), { bundleSeedFromSignature } = await app("lib/bundleDerive.ts");
  const before = (await deriveWalletIdsAsync(bundleSeedFromSignature(signs("7", "00")), TOKEN, ["t0", "t1", "t2", "t3", "t4"])).map((w) => w.address);
  wallet.sign = () => signs("7", "00");
  C.setEth(before[3], E / 100n);
  let h = await unlocked(await bundler()); assert.deepEqual(await listOf(h), before, "nobody's wallets are out of reach"); leave(h);
  C.setEth(before[3], 0n); store.clear();
  h = await unlocked(await bundler()); assert.notDeepEqual(await listOf(h), before, "empty ones are not needed: both spellings open the same wallets from now on"); leave(h);
});

test("Bundler: another account in the wallet: the page forgets the bundle wallets of the one before (LAUNCH-12)", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C);
  const short = `${ws[0].slice(0, 6)}…${ws[0].slice(-4)}`; assert.ok(text(h).includes(short));
  setAccount(who(9)); await pause(500);
  assert.ok(!text(h).includes(short), "the new account would pay into wallets that only the old one can open");
  assert.equal(button(h, "Fund"), undefined); assert.ok(button(h, "Unlock bundle wallets"));
  setAccount(ME); await pause(500); await unlocked(h); assert.deepEqual(await listOf(h), ws);
});

test("Bundler: a node takes a transaction and its answer is lost: it is sold, bought and swept once (LAUNCH-1)", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { tokens: 1_000_000n * E });
  const once = (to, value = () => true) => { let left = 1; C.lose = (tx) => low(tx.to) === low(to) && value(tx) && left-- > 0; };
  once(PROXY); await sell(h, 25);
  assert.deepEqual(ws.map((w) => C.tok(w) / E), ws.map(() => 750_000n), "a quarter is sold, not two");
  await fill(C, h, ws, { eth: E / 2n, tokens: 0n });
  C.log.length = 0; once(ROUTER); await buy(h, "0.1");
  assert.equal(orders(C).length, ws.length); assert.deepEqual(ws.map((w) => C.tok(w) / E), ws.map(() => 99_000n)); // (0.1 ETH less the 1%)
  await fill(C, h, ws, { eth: E / 2n, tokens: 0n });
  once(WETH); await buy(h, "0.1");
  assert.deepEqual(ws.map((w) => C.weth(w)), ws.map(() => 0n), "nothing is wrapped twice and left behind");
});

test("Bundler: ETH that a cut-short trade set aside is counted as ETH, and comes home with a sweep (LAUNCH-3)", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { n: 2, eth: E / 100n });
  C.setTok(ws[0], E / 2n, WETH); await press(h, "Refresh"); await pause(300); await free(h);
  assert.match(text(h), /2 wallets · 0\.52 ETH/, "it is not hidden");
  const had = C.eth(ME); await sweep(h);
  assert.equal(C.weth(ws[0]), 0n); assert.ok(C.eth(ME) - had > (E * 51n) / 100n, `${C.eth(ME) - had}`);
});

test("Bundler: a sweep moves a token whose transfers take 141,874 gas, and leaves 0.000002 ETH (LAUNCH-10, 23)", async () => {
  const C = await makeInk(); C.token(TOKEN, { transfer: 91_874n });
  const { h, ws } = await bundle(C, { tokens: 1_000n * E }); await sweep(h);
  assert.equal(C.tok(ME) / E, 5_000n, results(h).join(" / ")); assert.match(toasts.at(-1), /5 landed/);
  assert.ok(ws.every((w) => C.eth(w) < 3_000_000_000_000n), `left: ${ws.map((w) => C.eth(w))}`);
  // one that cannot be moved just now: its ETH goes, and the row says so
  C.token(TOKEN, { fixed: true }); await fill(C, h, ws, { eth: E / 10n, tokens: 1_000n * E }); await sweep(h);
  assert.ok(ws.every((w) => C.eth(w) < 3_000_000_000_000n && C.tok(w) === 1_000n * E)); assert.match(results(h)[0], /The ETH was moved, the tokens not/);
});

test("Bundler: what it calls the profit is what the wallets gained, and '-' where that cannot be told (LAUNCH-13, 25)", async () => {
  const C = await makeInk(), trades = []; C.api["/market"] = { market: { priceBase: 1e-6, quoteUsd: 2500 } }; C.api["/trades"] = { trades };
  let { h, ws } = await bundle(C);
  const all5 = () => ws.reduce((s, w) => s + C.eth(w), 0n), start = all5(), figure = async () => { leave(h); h = await unlocked(await bundler()); await pause(2_000); return /P&L ([+-]?[\d.]+(?= ETH)|-)/.exec(text(h))?.[1] ?? text(h).slice(0, 1_500); };
  await buy(h, "0.1"); const spent = orders(C).map((l) => l.from);
  // (the site's list has what a wallet paid into the market and got out of it, all that the market kept taken off)
  for (const from of spent) trades.push({ side: "buy", venue: "pool", trader: from, baseAmount: 0.099, tokenAmount: 99_000 });
  await sell(h); for (const from of spent) trades.push({ side: "sell", venue: "pool", trader: from, baseAmount: 0.099, tokenAmount: 99_000 });
  await calm(); const really = Number(all5() - start) / 1e18, says = parseFloat(await figure());
  assert.ok(really < -0.009 && Math.abs(says - really) < 0.0002, `the wallets have ${really} ETH more, the page says ${says}`);
  // tokens that were swept away are neither lost nor gained
  C.setTok(ME, 0n); await buy(h, "0.1"); for (const from of spent) trades.push({ side: "buy", venue: "pool", trader: from, baseAmount: 0.099, tokenAmount: 99_000 });
  await sweep(h); assert.equal(C.tok(ME) / E, 495_000n); assert.equal(await figure(), "-");
});

test("Bundler: without an answer the row says so, the buttons stay shut, and it goes on asking (LAUNCH-14)", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { tokens: 1_000_000n * E });
  let quiet = false; C.fault = (method) => (quiet && /Receipt/.test(method) ? { result: method === "eth_getBlockReceipts" ? [] : null } : undefined);
  await type(h, "Sell portion", "25"); await press(h, "Sell", 200); await free(h); await pause(900); quiet = true; await press(h, "Sell from all 5", 200);
  await until(() => results(h).some((r) => /Ink has not confirmed it yet/.test(r)), () => results(h).join(" / "), 60_000);
  await skip(150_000); // (longer than any wait on the site)
  assert.ok(button(h, "Sell").props.disabled && button(h, "Buy").props.disabled, "a second press would sell a second time");
  quiet = false; await free(h);
  assert.ok(results(h).every((r) => /Landed/.test(r)), results(h).join(" / ")); assert.deepEqual(ws.map((w) => C.tok(w) / E), ws.map(() => 750_000n));
});

test("Bundler: a token that trades against another coin is refused by name, before any wallet is opened (LAUNCH-15)", async () => {
  const C = await makeInk(); C.row.quote = USDC; await forget();
  const h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: TOKEN, only: true });
  await until(() => at(h, "data-bundle-refused") ?? button(h, "Unlock bundle wallets"), "an answer", 20_000);
  assert.equal(button(h, "Unlock bundle wallets"), undefined, "money for it would only have to be swept back");
  assert.equal(say(h, "data-bundle-refused"), "$launcher trades against USDC. The Bundler buys and sells with ETH only.");
  // the address of a pool somewhere else stands for its token: the same is asked about that one
  const pool = "0x00000000000000000000000000000000000900c1", other = "0x00000000000000000000000000000000000900c2", PAIR = parseAbi(["function token0() view returns (address)", "function token1() view returns (address)"]);
  C.token(other, { symbol: "OTHER" }); C.put(pool, PAIR, { token0: () => WETH, token1: () => other }); leave(h);
  const p = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: pool, only: true });
  await until(() => at(p, "data-bundle-refused") ?? button(p, "Unlock bundle wallets"), "an answer", 20_000);
  assert.match(say(p, "data-bundle-refused"), /^\$\w+ was not launched here\. The Bundler trades this site's tokens\.$/);
});

test("Bundler: on another device the wallets that hold something are found and offered (LAUNCH-16)", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { n: 12, eth: E / 10n }); C.setTok(ws[11], 5n * E); leave(h); store.clear();
  let other = await unlocked(await bundler()); assert.equal((await listOf(other)).length, 5);
  await until(() => at(other, "data-bundle-more"), "the line about the others", 30_000);
  assert.match(say(other, "data-bundle-more"), /^7 more of your wallets hold 0\.7 ETH · 5 \$launcher/);
  await press(other, "Add them"); await free(other); assert.deepEqual(await listOf(other), ws); assert.equal(at(other, "data-bundle-more"), undefined);
  // no node answers while it looks: that is not "none"
  leave(other); store.clear(); let off = false; C.fault = (method, _, [q]) => (off && method === "eth_call" && /4d2301cc/.test(q.data) ? "busy" : undefined);
  other = await bundler(); await press(other, "Unlock bundle wallets"); await until(() => button(other, "Export keys"), "its wallets"); off = true;
  await until(() => at(other, "data-bundle-more", "unread"), "it could not be told", 60_000); off = false;
  await press(other, "Look again"); await until(() => at(other, "data-bundle-more", 7), "and then it is", 30_000);
});

test("Bundler: open in two tabs: a wallet that one of them added is not lost when the other saves its list (LAUNCH-17)", async () => {
  const C = await makeInk(), { h: one } = await bundle(C), two = await unlocked(await bundler({ tab: true }));
  await type(one, "Wallets to add", "5"); await press(one, "Add new"); await free(one); const added = (await listOf(one)).slice(-5);
  all(two).find((e) => e.type === "input" && e.props.type === "checkbox").props.onChange(); await pause(50);
  await press(two, PUT_AWAY); await free(two); leave(one); leave(two);
  const now = await listOf(await unlocked(await bundler()));
  assert.deepEqual(added.filter((w) => now.includes(w)), added, "money may be in them");
});

test("Bundler: funding pays every wallet or none, in one payment, and a line that drops does not call it failed (LAUNCH-4, 18)", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const { h, ws } = await bundle(C, { n: 10, eth: 0n });
  let sent = false, n = 0, off = 0, full = true; wallet.says = () => { sent = true; };
  C.fault = (method) => { if (Date.now() < off) return "away"; if (sent && /Receipt$/.test(method) && ++n === 2) { off = Date.now() + 2_000; return "away"; } };
  C.refuse = (tx) => (full && low(tx.to) === low(ws[6]) ? ((full = false), "txpool is full") : ""); // (one payment that a node turns away)
  await type(h, "Amount per wallet", "0.1"); await press(h, "Fund", 200); await free(h);
  const got = () => ws.map((w) => C.eth(w)), whole = ws.map(() => E / 10n);
  if (got().some((x) => x < E / 11n)) await press(h, "Fund", 200).then(() => free(h)); // (as its rows then ask for)
  assert.deepEqual(got(), whole); assert.equal(wallet.asked.filter((q) => q.value > 0n).length, 1, "he pays once"); assert.ok(C.eth(ME) > 9n * E - E / 100n);
  assert.match(toasts.at(-1), /10 landed/);
});

test("Bundler: no amount, or a balance that was not read, is not called an empty wallet (LAUNCH-20, 21)", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { tokens: 1_000n * E });
  await press(h, "Same amount", 50); await press(h, "Buy", 500); assert.equal(toasts.at(-1), "Set an amount first.");
  C.fault = (method, _, [q]) => (method === "eth_call" && low(q.data).includes(low(ws[1]).slice(2)) ? "busy" : undefined);
  await press(h, "Refresh"); await pause(15_000); // (every node has turned the question away)
  await type(h, "Sell portion", "100"); await press(h, "Sell", 500); await free(h);
  assert.equal(toasts.at(-1), "The balances could not be read. Try again."); assert.equal(orders(C).length, 0, results(h).join(" / "));
  C.fault = null; await sell(h); assert.equal(orders(C).length, ws.length, "it reads them itself when a node answers again");
  C.setEth(ws[0], 0n); await press(h, "Refresh"); await free(h); await type(h, "Buy per wallet", "0.01");
  await until(() => /across 4 wallets/.test(text(at(h, "data-fee-preview", "buy"))), () => `it counts those that can buy: ${text(at(h, "data-fee-preview", "buy"))}`, 10_000);
});

test("Bundler: a wallet with 0.001 ETH can buy with half of it (LAUNCH-23)", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C, { eth: E / 1000n });
  await buy(h, "0.0005"); assert.equal(orders(C).length, ws.length, `${toasts.at(-1)} ${results(h).join(" / ")}`);
  assert.match(text(h), /accepts up to 5% less/); // (LAUNCH-24)
});

test("Bundler: thirty wallets trade at the same time, and the questions fit what a public node answers (LAUNCH-26)", async () => {
  const C = await makeInk(), { h } = await bundle(C, { n: 30, tokens: 1_000n * E }), seconds = {}, questions = {};
  for (const [side, go] of [["buy", () => buy(h, "0.1")], ["sell", () => sell(h)]]) {
    await calm(); C.requests = 0; C.log.length = 0; const from = Date.now(); await go(); seconds[side] = (Date.now() - from) / 1_000; await calm(); questions[side] = C.requests;
    // (a block a second, by the clock: two on a machine with nothing else to do, four on a busy one; six and more before)
    const blocks = new Set(orders(C).map((l) => l.block)).size;
    assert.equal(orders(C).length, 30); assert.ok(blocks <= 4, `they land together (${side}: in ${blocks} blocks)`);
  }
  assert.ok(questions.buy < 500 && questions.sell < 500, JSON.stringify({ questions, seconds })); // (937 and 668 before)
});

test("Bundler: the file with the keys has the wallets that were put away as well (LAUNCH-27)", async () => {
  const C = await makeInk(), { h, ws } = await bundle(C);
  const box = (i) => all(h).filter((e) => e.type === "input" && e.props.type === "checkbox")[i];
  box(0).props.onChange(); await pause(20); box(1).props.onChange(); await pause(20); await press(h, PUT_AWAY); await free(h);
  assert.deepEqual((await listOf(h)).sort(), [...ws].sort()); assert.deepEqual(files.at(-1).text.split("\n").slice(1).map((l) => l.split(",")[2]), ["no", "no", "no", "yes", "yes"]);
});

// ── The Multisender ─────────────────────────────────────────────────────────────────────────────────────────────────
/** The Multisender with a list of `n` wallets, 1,000 tokens each. */
async function multisender(C, n = 3) {
  C.setTok(ME, 10_000_000n * E); C.setEth(ME, E);
  const h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop");
  await type(h, "data-ink-airdrop-token", TOKEN);
  await until(() => /holds/.test(text(h)), "the token is read");
  await type(h, "data-ink-airdrop-list", Array.from({ length: n }, (_, i) => `${who(i + 1)} 1000`).join("\n"));
  return h;
}
const paidTimes = (C, n = 1) => C.tok(who(n)) / (1000n * E);
/** The send is over, one way or the other. */
const resting = (h) => until(() => text(at(h, "data-ink-airdrop-send")) === "Send airdrop", () => `the end: ${text(h).slice(-400)}`, 90_000);

test("Multisender: tokens that come in while the page is open count, without a reload; those that are going out are not missed", async () => {
  const C = await makeInk(); wallet.polls = true; C.setTok(ME, 0n); C.setEth(ME, E);
  const h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop"), go = () => at(h, "data-ink-airdrop-send"), LESS = /holds less than the list adds up to/;
  await type(h, "data-ink-airdrop-token", TOKEN); await until(() => /holds 0\./.test(text(h)), () => `the token is read: ${text(h).slice(0, 500)}`);
  await type(h, "data-ink-airdrop-list", `${who(1)} 1000`); assert.equal(go().props.disabled, true); assert.match(text(h), LESS);
  C.setTok(ME, 1_500n * E); await until(() => !go().props.disabled, () => `it can be sent: ${text(h).slice(0, 700)}`, 40_000); assert.match(text(h), /holds 1,500\./); assert.doesNotMatch(text(h), LESS);
  // it lands at once, and the page hears of it half a minute later
  let from = 0, wrong = 0; wallet.says = (q) => { if (q.name === "send") from ||= Date.now(); };
  C.fault = (method) => (from && Date.now() < from + 30_000 && method === "eth_getTransactionReceipt" ? { result: null } : undefined);
  await press(h, "data-ink-airdrop-send"); await until(() => { if (LESS.test(text(h))) wrong++; return at(h, "data-ink-airdrop-done"); }, () => `it is sent: ${text(h).slice(-300)}`, 90_000);
  assert.ok(Date.now() - from >= 30_000, `the page heard of it after ${Date.now() - from} ms`); assert.equal(wrong, 0); assert.equal(paidTimes(C), 1n); assert.equal(C.tok(ME), 500n * E);
});

test("Multisender: receivers that are no wallets are named before the wallet is asked; one tap leaves them out", async () => {
  const C = await makeInk(), h = await multisender(C, 2), go = () => at(h, "data-ink-airdrop-send"), note = () => say(h, "data-ink-airdrop-doubt");
  await type(h, "data-ink-airdrop-list", [`${who(1)} 1000`, `${TOKEN} 1000`, "0x000000000000000000000000000000000000dEaD 5", `${VENUE} 7`, `${who(2)} 1000`].join("\n"));
  await press(h, "data-ink-airdrop-send"); await until(note, () => `it says something: ${text(h).slice(-500)}`, 20_000); await pause(20);
  assert.match(note(), /^3 receivers are no wallets:Line 2: the address of \$launcher itself\. What is sent there is lost\.Line 3: that is a zero \/ burn address: anything sent there is gone for good\.Line 4: a contract, not a wallet\. Tokens sent there are usually lost\.Leave them out$/);
  assert.equal(text(go()), "Send to all of them anyway"); go().props.onClick({}); await pause(30); assert.equal(wallet.asked.length, 0, "the second half of a double tap agrees to nothing");
  await press(h, "data-ink-airdrop-without"); assert.equal(at(h, "data-ink-airdrop-list").props.value, `${who(1)} 1000\n${who(2)} 1000`); assert.equal(note(), ""); assert.equal(text(go()), "Send airdrop");
  await press(h, "data-ink-airdrop-send"); await until(() => at(h, "data-ink-airdrop-done"), () => `it is sent: ${text(h).slice(-400)}`, 90_000);
  assert.match(say(h, "data-ink-airdrop-done"), /^Sent 2,000 launcher to 2 wallets\./); assert.equal(paidTimes(C, 2), 1n); assert.equal(C.tok(TOKEN), 0n);
});

test("Multisender: whoever wants to burn tokens presses again; another list is looked at anew; a node that does not answer holds nothing up", async () => {
  const C = await makeInk(), h = await multisender(C, 1), go = () => at(h, "data-ink-airdrop-send"), note = () => say(h, "data-ink-airdrop-doubt"), DEAD = "0x000000000000000000000000000000000000dEaD";
  await type(h, "data-ink-airdrop-list", `${DEAD} 5`); await press(h, "data-ink-airdrop-send"); await until(note, "the first one", 20_000); assert.equal(at(h, "data-ink-airdrop-without"), undefined, "(nothing would be left)");
  await type(h, "data-ink-airdrop-list", `${who(1)} 1000\n${DEAD} 5`); assert.equal(note(), ""); await press(h, "data-ink-airdrop-send"); await until(note, "the other list", 20_000); assert.match(note(), /^One receiver is no wallet:Line 2: .*Leave it out$/);
  await skip(1_000); await press(h, "data-ink-airdrop-send"); await until(() => at(h, "data-ink-airdrop-done"), () => `it is sent: ${text(h).slice(-400)}`, 90_000);
  assert.equal(C.tok(DEAD), 5n * E); assert.equal(paidTimes(C), 1n); leave(h);
  const D = await makeInk(), i = await multisender(D, 2); let deaf = true; D.fault = (method, _, P) => (deaf && method === "eth_call" && /^0x174dea71/.test(P[0]?.data ?? "") ? "away" : undefined);
  await press(i, "data-ink-airdrop-send"); await until(() => at(i, "data-ink-airdrop-done"), () => `it is sent: ${text(i).slice(-400)}`, 90_000); deaf = false; assert.equal(paidTimes(D, 2), 1n);
});

test("Multisender: the total stands in dollars too where the token has a price that somebody pays", async () => {
  const { packRow } = await app("lib/inkpad/market.ts"), row = (o) => ({ row: packRow({ address: low(TOKEN), symbol: "launcher", name: "launcher", image: null, price: 0.0125, change: 0, volume: 1, cap: 1, depth: 1, born: 1, line: "", ...o }) });
  const C = await makeInk(); C.api["/api/ink-market/"] = row({}); let h = await multisender(C, 2); await until(() => /about/.test(say(h, "data-ink-airdrop-total")), () => say(h, "data-ink-airdrop-total"), 20_000); assert.equal(say(h, "data-ink-airdrop-total"), "2,000 launcher (about $25.00)"); leave(h);
  C.api["/api/ink-market/"] = row({ back: 0.001 }); h = await multisender(C, 2); await pause(200); assert.equal(say(h, "data-ink-airdrop-total"), "2,000 launcher", "a trap");
});

test("Multisender: a line that drops while the send lands does not call it failed, and the list is paid once (LAUNCH-4)", async () => {
  const C = await makeInk(), h = await multisender(C);
  let sent = 0, off = 0;
  wallet.says = (q) => { if (q.name === "send") sent ||= Date.now(); };
  // the second question about the receipt finds no line, and there is none for two seconds
  let n = 0;
  C.fault = (method) => { if (Date.now() < off) return "away"; if (sent && method === "eth_getTransactionReceipt" && ++n === 2) { off = Date.now() + 2_000; return "away"; } };
  await press(h, "data-ink-airdrop-send");
  await until(() => at(h, "data-ink-airdrop-done") || at(h, "alert") || all(h).some((e) => e.props?.role === "alert"), "an answer");
  assert.match(say(h, "data-ink-airdrop-done"), /^Sent 3,000 launcher to 3 wallets\./, text(h).slice(-400));
  assert.equal(paidTimes(C), 1n);
  assert.equal(at(h, "data-ink-airdrop-list").props.value, "", "nothing is left to send");
});

test("Multisender: without an answer it says so, keeps the button shut and the list locked, and goes on asking (LAUNCH-4)", async () => {
  const C = await makeInk(), h = await multisender(C);
  let quiet = false;
  wallet.says = (q) => { if (q.name === "send") quiet = true; };
  C.fault = (method) => (quiet && /Receipt/.test(method) ? { result: null } : undefined);
  await press(h, "data-ink-airdrop-send");
  await until(() => at(h, "data-ink-late"), "the late line", 30_000);
  assert.match(say(h, "data-ink-late"), /^Sent, Ink has not confirmed it yet\. View transaction/);
  assert.match(all(at(h, "data-ink-late")).find((e) => e.type === "a").props.href, /\/tx\/0x[0-9a-f]{64}$/);
  await skip(150_000); // (longer than any wait on the site)
  assert.equal(at(h, "data-ink-airdrop-send").props.disabled, true, "the button is shut");
  assert.equal(at(h, "data-ink-airdrop-list").props.readOnly, true, "the list is locked");
  quiet = false;
  await until(() => at(h, "data-ink-airdrop-done"), "the answer");
  assert.equal(at(h, "data-ink-late"), undefined);
  assert.equal(paidTimes(C), 1n);
});

test("Multisender: a wallet that answers with an error and has sent all the same: the list counts as sent (LAUNCH-4)", async () => {
  const C = await makeInk(), h = await multisender(C);
  wallet.says = (q, send) => { if (q.name === "send") { send(); throw new Error("The connection to the wallet was closed."); } };
  await press(h, "data-ink-airdrop-send");
  await until(() => !at(h, "data-ink-airdrop-send").props.disabled || at(h, "data-ink-airdrop-done"), "an answer");
  assert.match(say(h, "data-ink-airdrop-done"), /^Sent 3,000 launcher to 3 wallets\./, text(h).slice(-500));
  assert.equal(paidTimes(C), 1n);
});

test("Multisender: a token that shares its tax with holders goes out in parts, each paid once (LAUNCH-8, CONTRACTS-7)", async () => {
  const C = await makeInk();
  C.token(TOKEN, { newHolder: 58_000n });
  const h = await multisender(C, 420), words = new Set();
  wallet.says = () => { words.add(text(at(h, "data-ink-airdrop-send"))); };
  wallet.takes = 300;
  await press(h, "data-ink-airdrop-send");
  await resting(h);
  assert.match(say(h, "data-ink-airdrop-done"), /^Sent 420,000 launcher to 420 wallets\. View transaction 1 View transaction 2/, text(h).slice(-500));
  assert.deepEqual([...words], ["1 of 3 · Allow it in your wallet", "2 of 3 · Confirm in your wallet", "3 of 3 · Confirm in your wallet"]);
  assert.deepEqual(asked("approve").map((q) => q.args[1]), [420_000n * E], "exactly the total is allowed, once");
  assert.ok(Array.from({ length: 420 }, (_, i) => paidTimes(C, i + 1)).every((n) => n === 1n), "every wallet is paid once");
  assert.ok(asked("send").every((q) => q.gas > 0n && q.gas <= 16_777_216n), "Ink takes each of them");
  assert.equal(C.allow(ME, AIR), 0n);
});

test("Multisender: a second part that is refused leaves the unpaid wallets on the list, and only those are sent to afterwards (LAUNCH-8)", async () => {
  const C = await makeInk();
  C.token(TOKEN, { newHolder: 58_000n });
  const h = await multisender(C, 420);
  let no = true;
  wallet.says = () => { if (asked("send").length === 2 && no) { no = false; throw refused(); } };
  await press(h, "data-ink-airdrop-send");
  await resting(h);
  const paid = asked("send")[0].args[1].length, rest = at(h, "data-ink-airdrop-list").props.value.split("\n");
  assert.equal(rest.length, 420 - paid); assert.equal(rest[0], `${who(paid + 1)} 1000`);
  assert.match(text(h), /You cancelled it in your wallet\. The wallets still on the list were not paid\./);
  await until(() => new RegExp(`Wallets${420 - paid}Total`).test(text(h)), "the token is read again");
  await press(h, "data-ink-airdrop-send");
  await until(() => at(h, "data-ink-airdrop-list").props.value === "", "the rest is sent", 90_000);
  assert.equal(asked("approve").length, 1, "what is left of the first approval covers it");
  assert.ok(Array.from({ length: 420 }, (_, i) => paidTimes(C, i + 1)).every((n) => n === 1n), "every wallet is paid once");
});

test("Multisender: reloaded in the middle, the page finds out what became of the send and shows only what is left (LAUNCH-4, 8)", async () => {
  const C = await makeInk();
  C.token(TOKEN, { newHolder: 58_000n });
  let h = await multisender(C, 420), quiet = false;
  wallet.says = (q) => { if (q.name === "send") quiet = asked("send").length === 1; };
  C.fault = (method) => (quiet && /Receipt/.test(method) ? { result: null } : undefined);
  await press(h, "data-ink-airdrop-send");
  await until(() => [...store.values()].some((v) => /"hash":"0x/.test(v)), "the first part is on its way");
  leave(h);
  h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop");
  await pause(3_000);
  assert.match(say(h, "data-ink-late"), /^Sent, Ink has not confirmed it yet\./);
  assert.equal(at(h, "data-ink-airdrop-list").props.value, "", "the list may have been paid: it is not offered again");
  quiet = false;
  const paid = asked("send")[0].args[1].length;
  await until(() => at(h, "data-ink-airdrop-list").props.value, "the rest of the list");
  assert.equal(at(h, "data-ink-airdrop-list").props.value.split("\n").length, 420 - paid);
  assert.match(say(h, "data-ink-airdrop-done"), new RegExp(`to ${paid} wallets`));
  await press(h, "data-ink-airdrop-send");
  await until(() => at(h, "data-ink-airdrop-list").props.value === "", "the rest is sent", 90_000);
  assert.ok(Array.from({ length: 420 }, (_, i) => paidTimes(C, i + 1)).every((n) => n === 1n), "every wallet is paid once");
  leave(h);
  h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop");
  assert.equal(at(h, "data-ink-airdrop-token").props.value, "", "a list that is done with is forgotten");
});

test("Multisender: the page that was left hears from the wallet last: what the next page has sent since is not offered again (LAUNCH-4)", async () => {
  const C = await makeInk(); C.token(TOKEN, { newHolder: 58_000n }); // (too long a list for one transaction)
  let h = await multisender(C, 420), told = false;
  wallet.says = async (q, send) => { if (q.name !== "send" || asked("send").length > 1) return; const hash = send(); await until(() => told, "the wallet's late answer", 600_000); return hash; };
  await press(h, "data-ink-airdrop-send");
  await until(() => paidTimes(C) === 1n, "the first part lands"); leave(h);
  h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop");
  await until(() => at(h, "data-ink-airdrop-done"), () => `it is found: ${text(h).slice(-400)}`, 20_000);
  assert.equal(at(h, "data-ink-airdrop-list").props.value.split("\n").length, 420 - asked("send")[0].args[1].length, "the rest is on the list");
  await until(() => !at(h, "data-ink-airdrop-send").props.disabled, "the button");
  await press(h, "data-ink-airdrop-send");
  await until(() => at(h, "data-ink-airdrop-list").props.value === "", () => `the rest is sent: ${text(h).slice(-400)}`, 90_000);
  await resting(h); leave(h); told = true; await pause(5_000);
  h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop");
  assert.deepEqual(["token", "list"].map((x) => at(h, `data-ink-airdrop-${x}`).props.value), ["", ""], "a list that is paid does not come back");
  assert.ok(Array.from({ length: 420 }, (_, i) => paidTimes(C, i + 1)).every((n) => n === 1n), "every wallet is paid once");
});

test("Multisender: the page is gone before the wallet has answered: what it sent is found, and the list is not offered again (LAUNCH-4)", async () => {
  for (const hears of [false, true]) { // (the page was reloaded; or left for another page of the site, where its code goes on)
    const C = await makeInk(); let h = await multisender(C), yes = false;
    wallet.says = async (q, send) => { if (q.name !== "send") return; await until(() => yes, "his yes", 120_000); const hash = send(); return hears ? hash : new Promise(() => {}); };
    await press(h, "data-ink-airdrop-send");
    await until(() => asked("send").length === 1, "the wallet is asked"); leave(h); yes = true;
    await until(() => paidTimes(C) === 1n, "it lands without the page"); await pause(3_000);
    h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop");
    await until(() => at(h, "data-ink-airdrop-done"), () => `it is found (${hears}): ${text(h).slice(-400)}`, 20_000);
    assert.match(say(h, "data-ink-airdrop-done"), /^Sent 3,000 launcher to 3 wallets\. View transaction/);
    assert.equal(at(h, "data-ink-airdrop-list").props.value, "", "nothing is left to send"); leave(h);
  }
});

test("Multisender: opened again while the wallet is still asked: a press then waits for the first send, and nobody is paid twice (LAUNCH-4)", async () => {
  const C = await makeInk(); let h = await multisender(C), yes = false;
  wallet.says = async (q) => { if (q.name === "send") await until(() => yes, "his yes", 120_000); };
  await press(h, "data-ink-airdrop-send");
  await until(() => asked("send").length === 1, "the wallet is asked"); leave(h);
  h = await draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop");
  await until(() => button(h, /^Send airdrop$/) && !button(h, /^Send airdrop$/).props.disabled, "the list is there again: it is not paid yet");
  let quiet = true; C.fault = (method) => (quiet && /Receipt|getLogs/.test(method) ? { result: method === "eth_getLogs" ? [] : null } : undefined); // (and Ink is slow to say so)
  yes = true; await until(() => paidTimes(C) === 1n && [...store.values()].some((v) => /"hash":"0x/.test(v)), "the first page heard the wallet's yes");
  await press(h, "data-ink-airdrop-send"); await pause(5_000);
  assert.equal(asked("send").length, 1); quiet = false; await resting(h);
  assert.match(say(h, "data-ink-airdrop-done"), /^Sent 3,000 launcher to 3 wallets\./, text(h).slice(-500));
  assert.equal(at(h, "data-ink-airdrop-list").props.value, ""); assert.equal(paidTimes(C), 1n);
});

test("Multisender: a wallet that answers with an error and sends it only later: the next press finds it (LAUNCH-4)", async () => {
  const C = await makeInk(), h = await multisender(C); let first = true;
  wallet.says = (q, send) => { if (q.name === "send" && first) { first = false; setTimeout(send, 12_000); throw new Error("The connection to the wallet was closed."); } };
  await press(h, "data-ink-airdrop-send"); await resting(h);
  assert.match(text(h), /The connection to the wallet was closed\./); assert.equal(paidTimes(C), 0n);
  await until(() => paidTimes(C) === 1n, "it lands later");
  await press(h, "data-ink-airdrop-send"); await pause(200); await resting(h);
  assert.match(say(h, "data-ink-airdrop-done"), /^Sent 3,000 launcher to 3 wallets\./, text(h).slice(-500));
  assert.equal(paidTimes(C), 1n, "nobody is paid a second time"); assert.equal(asked("send").length, 1);
});

test("What the wallet never named is looked for from a block, also when no node says which one is the newest", async () => {
  const C = await makeInk(), { inkBlock } = await app("lib/inkpad/sent.ts"), { timeOfBlock } = await app("lib/inkpad/nodes.ts");
  assert.equal(await inkBlock(), Number(C.block().number));
  C.fault = (method) => (method === "eth_blockNumber" ? "away" : undefined);
  const n = await inkBlock(), late = Math.floor(Date.now() / 1000) - timeOfBlock(n); // (one block a second: a minute early by this device's clock)
  assert.ok(late >= 60 && late <= 70, `${late} s before now`);
});

test("Multisender: opened for one token (?token=…) it has it filled in, and a list that was left in the middle still comes first (LAUNCH-4, 8)", async () => {
  const other = `0x${"99".repeat(20)}`, open = async (t) => { window.location.search = `?token=${t}`; return draw("components/inkpad/InkAirdrop.tsx", "InkAirdrop"); };
  const field = (h, name) => at(h, `data-ink-airdrop-${name}`).props.value;
  try {
    for (const connects of ["before", "after"]) for (const t of [TOKEN, other]) { // (the wallet is there before the page has read its address, or only later)
      const C = await makeInk(); store.clear(); leave(await multisender(C));
      let h = await open("0x12"); await pause(50); assert.equal(field(h, "token"), "", "not an address"); leave(h);
      h = await open(TOKEN);
      await until(() => /holds/.test(text(h)), "the token is read"); assert.equal(field(h, "token"), TOKEN);
      await type(h, "data-ink-airdrop-list", [1, 2, 3].map((i) => `${who(i)} 1000`).join("\n"));
      let yes = false, opened = false; // (his window stands open: the wallet has looked at its account, which goes away right after)
      wallet.says = async (q, send) => { if (q.name !== "send") return; opened = true; await until(() => yes, "his yes", 120_000); send(); return new Promise(() => {}); };
      await press(h, "data-ink-airdrop-send");
      await until(() => opened, "the wallet is asked"); leave(h);
      if (connects === "after") setAccount(undefined);
      h = await open(t); await pause(100); setAccount(ME);
      await until(() => field(h, "list").split("\n").length === 3, "the list is there again"); assert.equal(field(h, "token"), TOKEN, `${connects} ${t}`);
      yes = true; await until(() => at(h, "data-ink-airdrop-done"), () => `what was sent is found: ${text(h).slice(-400)}`, 30_000);
      assert.equal(field(h, "list"), "", "the wallets that were paid are off the list"); assert.equal(paidTimes(C), 1n); leave(h);
      h = await open(t); await pause(300); assert.equal(field(h, "token"), t, "nothing is kept any more"); leave(h);
    }
  } finally { window.location.search = ""; setAccount(ME); }
});

// ── The creator tax and the holders' rewards ────────────────────────────────────────────────────────────────────────
const M = 10n ** 24n; // (a million tokens)
const CREATOR = who(7), MARKETING = who(8), HOLDER = who(5);
const taxCard = (o = {}) => draw("components/inkpad/InkCreatorTax.tsx", "InkCreatorTax", { token: TOKEN, symbol: "launcher", quoteSymbol: "ETH", ...o });
const waits = (h) => all(h).filter((e) => e.props?.["data-ink-creator-tax-waiting"] !== undefined).map(text);

test("Creator tax: what the pool keeps of the tax of buys is shown and collected; the part in ETH ends up as ETH, with a second confirmation in the same press (CONTRACTS-2)", async () => {
  for (const [token, coin, says] of [[50n * M, 0n, ["50M launcher"]], [50n * M, E / 100n, ["50M launcher", "0.01 ETH"]]]) {
    const C = await makeInk(); C.setEth(ME, E); C.keep(ME, token); C.keep(ME, coin, WETH);
    let again = 0;
    const h = await taxCard({ onDone: () => again++ });
    await until(() => at(h, "data-ink-creator-tax"), "what waits is shown");
    assert.deepEqual(waits(h), says); assert.match(text(h), /For you/);
    const had = C.eth(ME); await press(h, "Collect");
    await until(() => /^Collected /.test(all(h).filter((e) => e.props?.role === "status").map(text).join("")), () => `it is collected: ${text(h)}`);
    assert.match(text(h), new RegExp(`Collected ${says.join(" and ")}\\. View transaction`));
    assert.equal(C.tok(ME), token); assert.equal(C.weth(ME), 0n); assert.ok(C.eth(ME) - had > coin - E / 1000n && C.eth(ME) - had <= coin, `${C.eth(ME) - had} of ${coin}`); assert.equal(C.kept(ME), 0n); assert.equal(wallet.asked.length, coin ? 2 : 1);
    assert.deepEqual(waits(h), []); await until(() => again === 1, "the page is told"); await pause(1_000); assert.equal(at(h, "data-ink-unwrap"), undefined); assert.doesNotMatch(text(h), /WETH|wrap/i);
    leave(h);
  }
  // nothing waits: nothing is there
  await makeInk();
  const h = await taxCard(); await pause(2_000);
  assert.equal(at(h, "data-ink-creator-tax"), undefined);
});

test("Creator tax: the second confirmation is refused: the page says so and shows what waits; its button brings it, and nothing that the wallet had before is touched by the payout", async () => {
  const C = await makeInk(); C.setEth(ME, E); C.keep(ME, E / 100n, WETH); C.setTok(ME, E / 2n, WETH); // (half an ETH lay there already: a curve paid it)
  const h = await taxCard(); await until(() => at(h, "data-ink-creator-tax"), "what waits is shown"); assert.equal(at(h, "data-ink-unwrap"), undefined, "somebody who has collected nothing here is not told of other money");
  wallet.says = () => { if (wallet.asked.length === 2) throw refused(); }; await press(h, "Collect"); await until(() => /Collected/.test(text(h)), () => text(h));
  assert.match(text(h), /Collected 0\.01 ETH\. It waits below: one more confirmation brings it into your ETH\. View transaction/); assert.equal(wallet.asked[1].args[0], E / 100n, "it asked for what this payout brought");
  await until(() => at(h, "data-ink-unwrap"), "the row"); assert.equal(say(h, "data-ink-unwrap-held"), "0.51"); assert.match(say(h, "data-ink-unwrap"), /^0\.51 ETH to collect ?Collect$/);
  wallet.says = null; const had = C.eth(ME); await press(h, "data-ink-unwrap-go"); await until(() => /0\.51 ETH is in your balance now\./.test(text(h)), () => text(h));
  assert.equal(C.weth(ME), 0n); assert.ok(C.eth(ME) - had > E / 2n); assert.equal(at(h, "data-ink-unwrap"), undefined); assert.doesNotMatch(text(h), /WETH|wrap/i);
  leave(h);
});

test("Creator tax: the tax of sales goes to the creator with every sale, so what of it is not in the wallet's ETH yet is shown on the token's page, to the creator alone", async () => {
  const C = await makeInk(); C.setEth(ME, E); C.setTok(ME, E / 20n, WETH);
  const other = await taxCard(); await pause(2_000); assert.equal(at(other, "data-ink-creator-tax"), undefined); leave(other);
  const h = await taxCard({ own: true }); await until(() => at(h, "data-ink-unwrap"), () => `the row: ${text(h)}`); assert.equal(say(h, "data-ink-unwrap-held"), "0.05"); assert.doesNotMatch(text(h), /Nothing is waiting/);
  await press(h, "data-ink-unwrap-go"); await until(() => C.weth(ME) === 0n && /0\.05 ETH is in your balance now/.test(text(h)), () => text(h)); assert.equal(wallet.asked.length, 1); leave(h);
});

test("Creator tax: somebody else sees whom it is for, and can only pay it out to him (CONTRACTS-2)", async () => {
  const C = await makeInk(), other = "0x00000000000000000000000000000000000000B2";
  C.keep(ME, 50n * M); C.setEth(other, E); C.keep(other, 3n * M); // (he is the platform: his part waits there too)
  setAccount(other);
  const h = await taxCard();
  await until(() => waits(h).length === 2, "both parts");
  assert.match(text(h), /50M launcherFor 0x0000…00a1Pay it out3M launcherFor youCollect/i);
  await press(h, "Pay it out");
  await until(() => /Paid out 50M launcher\./.test(text(h)), () => text(h));
  assert.equal(C.tok(ME), 50n * M); assert.equal(C.tok(other), 0n);
});

test("Creator tax: refused, turned back, and a line that drops: it says what is so (CONTRACTS-2)", async () => {
  const C = await makeInk(); C.setEth(ME, E); C.keep(ME, 50n * M);
  const h = await taxCard(); await until(() => at(h, "data-ink-creator-tax"), "what waits is shown");
  wallet.says = () => { throw refused(); };
  await press(h, "Collect"); await until(() => /Cancelled in your wallet\./.test(text(h)), "cancelled");
  // somebody has collected it for him in the meantime
  wallet.says = null; C.keep(ME, 0n);
  await press(h, "Collect"); await until(() => /Nothing is waiting any more\./.test(text(h)), () => `nothing left: ${text(h)}`);
  assert.equal(wallet.asked.length, 1, "the wallet is not asked for nothing");
  C.keep(ME, 50n * M); leave(h);
  const again = await taxCard(); await until(() => at(again, "data-ink-creator-tax"), "it waits again");
  dropsAt(C, "");
  await press(again, "Collect"); await until(() => /Collected 50M launcher\./.test(text(again)), () => text(again));
  assert.equal(C.tok(ME), 50n * M);
});

test("Creator tax: the amounts are read again while it is on its way: the card stays, and says what became of it (CONTRACTS-2)", async () => {
  const C = await makeInk(); C.setEth(ME, E); C.keep(ME, 50n * M);
  const h = await taxCard({ tick: 0 }); await until(() => at(h, "data-ink-creator-tax"), "what waits is shown");
  let quiet = true; C.fault = (method) => (quiet && method === "eth_getTransactionReceipt" ? { result: null } : null);
  await press(h, "Collect"); await until(() => { C.land(); return C.kept(ME) === 0n; }, "it has landed, and no node gives its receipt");
  h.props = { ...h.props, tick: 1 }; h.render(); // (somebody has traded: the page has it look again, and nothing waits now)
  await until(() => !waits(h).length, "the amounts are gone");
  await until(() => at(h, "data-ink-late"), () => `the card is gone: ${text(h)}`, 30_000);
  assert.match(say(h, "data-ink-late"), /^Sent, Ink has not confirmed it yet\./);
  quiet = false; await until(() => /Collected 50M launcher\./.test(text(h)), () => text(h), 30_000);
  assert.equal(wallet.asked.length, 1);
});

/** The rewards card of TOKEN, as the token's page puts it there. ME holds three quarters of what counts, HOLDER one. */
async function rewards(C, o = {}, me = ME) {
  const { inkChain } = await app("components/inkpad/inkChain.ts");
  chainOnPage.cfg = { ...inkChain(), ...(o.key ? { key: o.key } : {}) };
  C.shareTax({ creator: CREATOR, marketing: MARKETING, holdersBps: 6_000, marketingBps: 1_000, shares: { [ME]: 3n * M, [HOLDER]: M }, ...o.terms });
  C.keep(VAULT, 100n * M); C.setTok(VAULT, E, WETH); C.setEth(me, E); // (the tax of buys in the hook, the tax of sales in the vault)
  setAccount(me);
  const h = await draw("components/RewardsPanel.tsx", "RewardsPanel", { vault: VAULT, quoteSymbol: "ETH", onDone: o.onDone });
  await until(() => text(h), "the card");
  return h;
}
const BOTH = { rewardToken: TOKEN, rewardAsset: TOKEN, taxTokenToHolders: true };

test("Rewards: a holder sees and claims his part before anybody has shared it out, of buys and of sales, in one press, and his ETH arrives as ETH (CONTRACTS-2, 9, 11)", async () => {
  const C = await makeInk(); let again = 0;
  const h = await rewards(C, { terms: BOTH, onDone: () => again++ });
  await until(() => /launcher/.test(say(h, "data-ink-rewards-mine")), () => `his part: ${text(h)}`);
  assert.equal(say(h, "data-ink-rewards-mine"), "0.45 ETH45M launcher"); // (60% of 1 ETH and of 100M, three quarters of it)
  assert.equal(say(h, "data-ink-rewards-waiting"), "1 ETH100M launcher");
  const had = C.eth(ME); await press(h, "Claim");
  await until(() => /Claimed/.test(text(h)), () => text(h));
  assert.match(text(h), /Claimed 0\.45 ETH and 45M launcher\. View transaction/);
  assert.equal(C.weth(ME), 0n); assert.ok(C.eth(ME) - had > (E * 449n) / 1000n && C.eth(ME) - had < (E * 45n) / 100n, `${C.eth(ME) - had}`); assert.equal(C.tok(ME), 45n * M); assert.equal(wallet.asked.length, 2);
  assert.equal(C.tok(CREATOR), 30n * M); assert.equal(C.tok(MARKETING), 10n * M); assert.equal(C.weth(CREATOR), (E * 3n) / 10n); assert.equal(C.weth(MARKETING), E / 10n);
  assert.equal(say(h, "data-ink-rewards-mine"), "0 ETH"); assert.equal(at(h, "data-ink-rewards-claim").props.disabled, true); await until(() => again === 1, "the page is told");
  // the other holder's part is there for him, and nobody else can take it
  leave(h); setAccount(HOLDER); C.setEth(HOLDER, E);
  const o = await draw("components/RewardsPanel.tsx", "RewardsPanel", { vault: VAULT, quoteSymbol: "ETH" });
  await until(() => at(o, "data-ink-rewards-claim") && !at(o, "data-ink-rewards-claim").props.disabled, "his claim");
  assert.equal(say(o, "data-ink-rewards-mine"), "0.15 ETH15M launcher");
  await press(o, "Claim"); await until(() => /Claimed/.test(text(o)), () => text(o));
  assert.equal(C.weth(HOLDER), 0n); assert.ok(C.eth(HOLDER) > E + (E * 149n) / 1000n); assert.equal(C.tok(HOLDER), 15n * M); assert.equal(C.tok(VAULT), 0n); assert.equal(C.weth(VAULT), 0n);
});

test("Rewards: Distribute collects the tax of buys first, and pays everybody his part (CONTRACTS-2)", async () => {
  const C = await makeInk(), h = await rewards(C, {}, CREATOR);
  assert.match(text(h), /Holders share the tax of sells only\./); assert.match(say(h, "data-ink-split-note"), /^The creator can change this split at any time\.$/);
  await until(() => at(h, "data-ink-rewards-share-out"), "the button");
  await press(h, "Distribute");
  await until(() => /Shared out\./.test(text(h)), () => text(h));
  assert.equal(wallet.asked.length, 2); assert.equal(C.kept(VAULT), 0n); assert.equal(C.weth(CREATOR), 0n, "his own 30% of the ETH came with it, and is ETH now"); assert.ok(C.eth(CREATOR) > E + (E * 299n) / 1000n);
  assert.equal(C.tok(CREATOR), 90n * M, "holders have no part in the tax of buys yet"); assert.equal(C.tok(MARKETING), 10n * M);
  assert.equal(C.vault().q[ME.toLowerCase()], (E * 45n) / 100n);
  assert.equal(say(h, "data-ink-rewards-waiting"), "0 ETH"); assert.equal(at(h, "data-ink-rewards-share-out").props.disabled, true);
});

test("Rewards: the creator, who has no part as a holder, sees and takes his own part with the same button", async () => {
  // holders have no part in the tax of buys: 90% of the token and 30% of the ETH are his; with it, 30% of both
  for (const [terms, says, tok] of [[{}, "0.3 ETH90M launcher", 90n], [BOTH, "0.3 ETH30M launcher", 30n]]) {
    const C = await makeInk(), h = await rewards(C, { terms }, CREATOR);
    await until(() => /launcher/.test(say(h, "data-ink-rewards-mine")), () => `his part: ${text(h)}`);
    assert.equal(say(h, "data-ink-rewards-mine"), says);
    await press(h, "Claim"); await until(() => /Claimed/.test(text(h)), () => text(h));
    assert.match(text(h), new RegExp(`Claimed 0\\.3 ETH and ${tok}M launcher\\. View transaction`));
    assert.equal(C.tok(CREATOR), tok * M); assert.equal(C.weth(CREATOR), 0n); assert.ok(C.eth(CREATOR) > E + (E * 299n) / 1000n); assert.equal(C.tok(MARKETING), 10n * M); assert.equal(wallet.asked.length, 2);
    assert.equal(say(h, "data-ink-rewards-mine"), "0 ETH"); leave(h);
  }
  // somebody who holds nothing is told so, and is not asked to claim
  const C = await makeInk(), o = await rewards(C, { terms: BOTH }, who(9));
  await until(() => say(o, "data-ink-rewards-waiting") === "1 ETH100M launcher", () => text(o));
  assert.equal(say(o, "data-ink-rewards-mine"), "0 ETH"); assert.equal(at(o, "data-ink-rewards-claim").props.disabled, true);
});

test("Rewards: the creator can give holders their part of the tax of buys, on his token's page (CONTRACTS-1)", async () => {
  const C = await makeInk(), h = await rewards(C, {}, CREATOR);
  wallet.says = () => { throw refused(); };
  await press(h, "Share the tax of buys too"); await until(() => /Cancelled in your wallet\./.test(text(h)), "refused");
  assert.match(text(h), /Holders share the tax of sells only\./);
  wallet.says = null;
  await press(h, "Share the tax of buys too"); await until(() => /Holders share the tax of buys and sells\./.test(text(h)), () => text(h));
  assert.deepEqual([C.vault().rewardToken.toLowerCase(), C.vault().taxTokenToHolders], [TOKEN.toLowerCase(), true]);
  assert.equal(button(h, "Share the tax of buys too"), undefined);
  // a holder is not offered it
  leave(h); C.shareTax({ creator: CREATOR, shares: { [ME]: M } }); setAccount(ME);
  const o = await draw("components/RewardsPanel.tsx", "RewardsPanel", { vault: VAULT, quoteSymbol: "ETH" });
  await until(() => /sells only/.test(text(o)), "the card"); assert.equal(button(o, "Share the tax of buys too"), undefined);
});

test("Rewards: a smart account's transaction, which names its wallet nowhere, is not called failed", async () => {
  const C = await makeInk(); wallet.by = who(77);
  const h = await rewards(C, {}, CREATOR); wallet.by = who(77);
  await press(h, "Share the tax of buys too"); await until(() => /tax of buys and sells|What you asked|did not/.test(text(h)), () => text(h));
  assert.match(text(h), /Holders share the tax of buys and sells\./);
  leave(h); setAccount(who(9)); C.setEth(who(9), E);
  const o = await draw("components/RewardsPanel.tsx", "RewardsPanel", { vault: VAULT, quoteSymbol: "ETH" });
  await until(() => at(o, "data-ink-rewards-share-out"), "the button");
  await press(o, "Distribute"); await until(() => /Shared out\.|did not|could not/.test(text(o)), () => text(o));
  assert.match(text(o), /Shared out\./); assert.equal(C.tok(CREATOR), 30n * M);
});

test("Rewards: on every other chain the card is the one it was", async () => {
  const C = await makeInk(), h = await rewards(C, { key: "another-chain", terms: { q: { [ME.toLowerCase()]: E / 5n }, reservedQuote: E / 5n } });
  await until(() => /0\.2 ETH/.test(text(h)), () => text(h));
  assert.match(text(h), /Tax split/); assert.match(text(h), /Your dividends/); assert.ok(button(h, "Distribute fees"));
});

test("Launch: a creator who shares his tax is asked, as the last step, to share the tax of buys too (CONTRACTS-1)", async () => {
  for (const buy of ["", "0.1"]) for (const no of [false, true]) {
    const C = await makeInk(), words = [], total = buy ? 4 : 2; C.setEth(ME, 10n * E);
    const h = await launchForm(C, { buy, tax: "2", holders: "50" });
    assert.match(text(h), /One more confirmation lets holders share the tax of buys too\./);
    wallet.takes = 300; wallet.says = (q) => { words.push(text(button(h, /in your wallet$/))); if (q.name === "setRewardToken" && no && asked("setRewardToken").length === 1) throw refused(); };
    await press(h, LAUNCH);
    await until(() => at(h, "data-ink-launched") && /tax of buys and sells|Cancelled/.test(text(h)), () => text(h).slice(-500), 30_000);
    const { token, vault } = C.launches()[0];
    assert.deepEqual(words.map((w) => w.slice(0, 6)), Array.from({ length: total }, (_, i) => `${i + 1} of ${total}`));
    assert.equal(C.vault(vault).taxTokenToHolders, !no);
    if (no) {
      assert.match(text(h), /Holders share the tax of sells only\./);
      await press(h, "Share the tax of buys too"); await until(() => /tax of buys and sells/.test(text(h)), () => text(h));
    }
    assert.deepEqual([C.vault(vault).rewardToken, C.vault(vault).taxTokenToHolders], [token, true]);
    assert.ok(asked("setRewardToken").every((q) => q.gas === 150_000n), "a gas figure of our own");
    leave(h);
  }
  // without a holders' share nothing more is asked
  const C = await makeInk(), h = await launchForm(C, { tax: "2" });
  await press(h, LAUNCH); await until(() => over(h), "the launch"); await pause(3_000);
  assert.equal(wallet.asked.length, 1); assert.equal(at(h, "data-ink-share-buys"), undefined);
});

test("Buyback: without an answer it says so and stays shut: a second press would spend a second time (LAUNCH-4)", async () => {
  process.env.NEXT_PUBLIC_INK_BURNER_FACTORY = "0x5Afe000000000000000000000000000000000Fac".toLowerCase();
  const C = await makeInk(), { INK_BURNER_ABI, INK_BURNER_FACTORY_ABI } = await app("lib/inkpad/burn.ts"), burner = `0x${"b0".padEnd(40, "0")}`;
  let runs = 0;
  C.shareTax({ creator: ME, marketing: burner, marketingBps: 10_000, holdersBps: 0 });
  C.setEth(ME, E); C.setTok(burner, E, WETH);
  C.put(process.env.NEXT_PUBLIC_INK_BURNER_FACTORY, INK_BURNER_FACTORY_ABI, { burnerOf: () => burner, predict: () => burner });
  C.put(burner, INK_BURNER_ABI, { burnBps: () => 10_000, auto_: () => false, marketingWallet: () => ME, burnedTotal: () => 0n, quoteSpentTotal: () => 0n, burnCarry: () => 0n, lastRun: () => 0n, quote: () => WETH, run: () => { runs++; return [0n, 0n]; } });
  const h = await draw("components/inkpad/InkBurnPanel.tsx", "InkBurnPanel", { token: TOKEN, vault: VAULT, symbol: "launcher", quoteSymbol: "ETH", quoteDecimals: 18, priceBase: 1e-6 });
  await until(() => button(h, /^Buy back with 1 ETH$/), () => text(h));
  let quiet = false;
  wallet.says = () => { quiet = true; };
  C.fault = (method) => (quiet && /Receipt/.test(method) ? { result: null } : undefined);
  await press(h, /^Buy back with/);
  await until(() => at(h, "data-ink-late"), "the late line", 40_000);
  assert.match(say(h, "data-ink-late"), /^Sent, Ink has not confirmed it yet\. View transaction/);
  assert.equal(at(h, "data-ink-burn-run").props.disabled, true);
  await skip(130_000);
  assert.equal(at(h, "data-ink-burn-run").props.disabled, true); assert.equal(all(h).some((e) => e.props?.role === "alert"), false, "nothing is called failed");
  quiet = false;
  await until(() => /Buyback ran\. View transaction/.test(text(h)), () => text(h));
  assert.equal(wallet.asked.length, 1);
  delete process.env.NEXT_PUBLIC_INK_BURNER_FACTORY;
});

// ── The low ones, and the words ─────────────────────────────────────────────────────────────────────────────────────
test("Launch: another pair coin empties the first buy (a number that was dollars does not become ETH), and leaves the airdrop: its amounts are tokens, and what they cost is worked out anew", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); C.token(USDC, { symbol: "USDC", decimals: 6 });
  const h = await launchForm(C, { pair: USDC, buy: "5", legs: [[who(1), "8000000"], [who(2), "2000000"]] }), list = () => at(h, "data-ink-drop-list").props.value, says = () => say(h, "data-ink-drop-says"), was = list();
  await until(() => / for /.test(says()), says, 10_000); assert.match(says(), /^2 wallets get 10,000,000, 1% of the supply, for \$51\.12\.$/); assert.match(text(h), /Your first buy\$5\.00Supply you getAbout 0\.10%Airdrop2 wallets, 1%Airdrop costs\$51\.12Paid in the launch\$56\.12/);
  await press(h, "data-ink-pair-open", 20); at(h, "data-ink-pair-is", low(WETH)).props.onClick(); await pause(50);
  assert.equal(at(h, "data-ink-pool-buy").props.value, ""); assert.equal(list(), was, "the list stays"); await until(() => /ETH/.test(says()), says, 10_000);
  assert.match(says(), /^2 wallets get 10,000,000, 1% of the supply, for 0\.0204\d* ETH \(about \$51\.07\)\.$/); assert.match(text(h), /Your first buyNoneAirdrop2 wallets, 1%Airdrop costs0\.0204\d* ETH \(about \$51\.07\)Platform share/, "and nothing is paid twice in words");
});

test("Launch: no dollar price was read and 5000 stands in the field for ETH: the first press says so, the second one launches", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); C.api["/api/dev/price"] = { usd: 0, live: false };
  const h = await draw("components/inkpad/InkLaunchForm.tsx", "InkLaunchForm"), note = () => say(h, "data-ink-opening"), open = () => button(h, LAUNCH) && !button(h, LAUNCH).props.disabled;
  for (const [k, v] of [["name", "Proof"], ["symbol", "PROOF"], ["link", "example.com"]]) await type(h, "data-ink-f", v, k);
  all(h).find((e) => e.props?.type === "file").props.onChange({ target: { files: [{ type: "image/png", size: 9 }], value: "" } });
  await until(() => at(h, "data-ink-cap")?.props["data-ink-cap-unit"] === "coin", () => `the field for the coin is brought out: ${text(h).slice(-500)}`, 90_000);
  await type(h, "data-ink-cap", "5000"); await type(h, "data-ink-pool-buy", "0.1"); await until(open, () => `it can be launched: ${text(h).slice(-500)}`, 20_000); assert.equal(note(), "");
  await press(h, LAUNCH, 30); assert.match(note(), /^This opens at a market cap of 5,000 ETH\. No dollar price could be read: the field is in ETH, not in dollars\. The opening buy of 0\.1 ETH gets about 0\.00\d% of the supply/);
  const anyway = () => button(h, /^Launch it anyway$/); anyway().props.onClick({}); await pause(30); assert.equal(wallet.asked.length, 0, "the second half of a double tap agrees to nothing");
  await type(h, "data-ink-cap", "3"); assert.equal(note(), ""); assert.ok(open(), "a cap that somebody means is not asked about"); await type(h, "data-ink-cap", "5000");
  assert.match(note(), /5,000 ETH/, "asked about before: it is said again at once"); await skip(1_000); await press(h, /^Launch it anyway$/, 30); await until(() => wallet.asked.length, () => `the wallet is asked: ${text(h).slice(-500)}`, 60_000);
});

test("Launch: a burn address on the airdrop's list is named before anything is bought for it; one tap leaves it out, and whoever means it presses again", async () => {
  const DEAD = "0x000000000000000000000000000000000000dEaD", legs = [[DEAD, "30000000"], [who(1), "8000000"]], typed = legs.map((l) => l.join(" ")).join("\n");
  const C = await makeInk(); C.setEth(ME, 10n * E); const h = await launchForm(C, { buy: "0.05", legs }), note = () => say(h, "data-ink-drop-doubt"), open = (b) => until(() => button(h, b) && !button(h, b).props.disabled, () => `it can be pressed: ${text(h).slice(-500)}`, 20_000), ANYWAY = /^Launch it anyway$/;
  await open(LAUNCH); assert.equal(note(), ""); await press(h, LAUNCH); await until(note, () => `it says something: ${text(h).slice(-500)}`, 20_000); await pause(20);
  assert.equal(note(), "One airdrop receiver is no wallet:Line 1: that is a zero / burn address: anything sent there is gone for good.Leave it out"); await open(ANYWAY); button(h, ANYWAY).props.onClick({}); await pause(30); assert.equal(wallet.asked.length, 0, "the second half of a double tap agrees to nothing");
  await press(h, "data-ink-drop-without", 20); assert.equal(at(h, "data-ink-drop-list").props.value, `${who(1)} 8000000`); assert.equal(note(), ""); assert.ok(button(h, LAUNCH)); assert.equal(button(h, ANYWAY), undefined);
  // another list is another question
  await type(h, "data-ink-drop-list", `${who(2)} 5\n${typed}`); assert.equal(note(), ""); await open(LAUNCH); await press(h, LAUNCH); await until(note, "the other list", 20_000); assert.match(note(), /^One airdrop receiver is no wallet:Line 2: /); assert.equal(wallet.asked.length, 0);
  await skip(1_000); await open(ANYWAY); await press(h, ANYWAY, 30); await until(() => at(h, "data-ink-sent"), () => `it launches: ${text(h).slice(-500)}`, 120_000); assert.equal(C.launches().length, 1); assert.equal(C.tok(DEAD, C.launches()[0].token), 30_000_000n * E); assert.equal(C.tok(who(1), C.launches()[0].token), 8_000_000n * E); leave(h);
  // nobody else on the list: there is nothing to leave out; and a list of wallets goes out with one press
  const D = await makeInk(); D.setEth(ME, 10n * E); const i = await launchForm(D, { buy: "0.05", legs: [legs[0]] }); await until(() => !button(i, LAUNCH).props.disabled, "the form", 20_000); await press(i, LAUNCH); await until(() => say(i, "data-ink-drop-doubt"), "the question", 20_000); assert.equal(at(i, "data-ink-drop-without"), undefined);
  await type(i, "data-ink-drop-list", legs[1].join(" ")); await until(() => !button(i, LAUNCH).props.disabled, "the form", 20_000); await press(i, LAUNCH); await until(() => at(i, "data-ink-sent"), () => `it launches: ${text(i).slice(-500)}`, 120_000); assert.equal(D.launches().length, 1);
});

test("Launch: a wallet that cannot be paid is refused by name while the form is filled in, before the wallet is asked (CONTRACTS-10)", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E);
  const h = await launchForm(C, { tax: "2", buy: "0.05", legs: [[who(1), "8000000"], [TOKEN, "12000000"]] });
  await until(() => /Line 2 cannot be paid: it is a contract that turns ETH back\. Use another wallet\./.test(text(h)), () => text(h).slice(-700), 5_000);
  assert.equal(button(h, LAUNCH).props.disabled, true); await press(h, "Take out this wallet", 20); assert.equal(at(h, "data-ink-drop-list").props.value, `${who(1)} 8000000`);
  await until(() => !button(h, LAUNCH).props.disabled, "it can be launched now"); assert.doesNotMatch(text(h), /cannot be paid/);
  leave(h);
  // a marketing wallet that the pair's coin refuses would stop every holder's rewards; and no node answers while it is typed
  const D = await makeInk(); D.setEth(ME, 10n * E); D.token(USDC, { symbol: "USDC", decimals: 6, blocks: [low(who(66))] });
  const m = await launchForm(D, { pair: USDC, tax: "2", holders: "50" }), [, pct, to] = all(at(m, "data-ink-split")).filter((e) => e.type === "input");
  D.fault = (method, _, [q]) => (method === "eth_call" && low(q.data).includes(low(who(66)).slice(2)) ? "away" : undefined);
  pct.props.onChange({ target: { value: "10" } }); to.props.onChange({ target: { value: who(66) } });
  await pause(3_000); assert.equal(button(m, LAUNCH).props.disabled, false, "nobody said that it cannot be paid");
  D.fault = null;
  await press(m, LAUNCH); await until(() => over(m), "an answer");
  assert.match(text(m), /The marketing wallet cannot be paid: USDC refuses it\. Use another wallet\./); assert.equal(wallet.asked.length, 0); assert.equal(D.launches().length, 0);
});

test("Links: an X sign leads to X and a Telegram sign to Telegram, and a link is whole or not there (LAUNCH-19)", async () => {
  const L = await app("lib/inkpad/launch.ts"), { parseMeta } = await app("lib/server/read.ts");
  const page = (socials) => parseMeta(`data:application/json;utf8,${JSON.stringify({ socials })}`).socials;
  const draft = { ...L.INK_DRAFT, name: "Proof", symbol: "PROOF", logo: L.INK_PREVIEW_LOGO }, long = `shop.example/${"p".repeat(178)}?ref=1234`; // (201 characters with https://)
  for (const [k, url] of [["twitter", "https://claim.example/login"], ["twitter", "https://x.com@claim.example/"], ["twitter", "https://notx.com/a"], ["telegram", "https://t-me.example/join"], ["website", `https://${long}`]]) {
    assert.equal(L.inkLink(k, url), null, url); assert.deepEqual(page({ [k]: url }), {}, `${url} on the page`);
  }
  assert.equal(L.inkLink("website", long), null);
  assert.equal(L.inkBasicsProblem({ ...draft, website: long }), "The website link is too long.");
  assert.equal(L.inkBasicsProblem({ ...draft, twitter: "https://claim.example/login" }), "The X link must lead to x.com.");
  assert.equal(L.inkBasicsProblem({ ...draft, telegram: "https://t-me.example/join" }), "The Telegram link must lead to t.me.");
  for (const [k, typed, url] of [["twitter", "@proof", "https://x.com/proof"], ["twitter", "x.com/proof", "https://x.com/proof"], ["twitter", "https://www.twitter.com/proof", "https://www.twitter.com/proof"], ["telegram", "t.me/+AbCdEf123", "https://t.me/+AbCdEf123"], ["telegram", "@proof", "https://t.me/proof"], ["website", "example.com", "https://example.com"]]) {
    assert.equal(L.inkLink(k, typed), url); assert.deepEqual(page({ [k]: url }), { [k]: url }); assert.equal(L.inkBasicsProblem({ ...draft, [k]: typed }), "");
  }
});

test("Words: what the platform can do with a creator's tax, where the first tokens trade, and every contract the site uses (CONTRACTS-4, PAGES-18, LAUNCH-16)", async () => {
  const { inkChain } = await app("components/inkpad/inkChain.ts");
  await makeInk(); chainOnPage.cfg = inkChain();
  const h = await draw("app/(inkpad)/ink/docs/page.tsx", "default");
  await until(() => new RegExp(HOOK, "i").test(text(h)) && /0% now/.test(text(h)), () => text(h).slice(-1_500), 20_000);
  assert.match(text(h), /Platform share of creator tax0% now\. The platform can change it, and who is paid/); assert.doesNotMatch(text(h), /at most (half|50%)|Every token trades/);
  assert.match(text(h), /The first ones trade on the launchpad contract instead\./);
  const c = inkChain().contracts, list = text(at(h, "data-ink-contracts"));
  for (const a of [c.launchpad, c.router, c.padFeeRouter, c.locker, c.platformSupply, AIR, HOOK]) assert.match(list, new RegExp(a, "i"));
  assert.ok(all(h).some((e) => e.props?.href === "/ink/bundle?old=1"), "the way to the bundle wallets from before");
  leave(h);
  const { inkLlmsText } = await app("lib/inkpad/llms.ts");
  assert.match(inkLlmsText(), /- Those that launches and trades use, with links: /); assert.doesNotMatch(inkLlmsText(), /All of them/);
  const t = await launchForm(await makeInk(), { tax: "2" });
  await until(() => /Paid to you\. The platform can take a share of it \(none of it now\), or pay it to another wallet\./.test(text(t)), () => text(t).slice(0, 2_000), 20_000);
});
