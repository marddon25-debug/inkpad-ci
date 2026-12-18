// ONE STARKPad account per wallet, opened with ONE signature (owner 2026-12-10: "only one address for each wallet is
// allowed, and a signature can bring it up ... easy to recall the wallet and check it ... show by side what is
// holding"). Pins: the unlock texts byte for byte (changing one moves every user), one prompt per open, the remembered
// address refuses a changed signature, the confirm only before a first deposit, the text names the wallet's current
// account, no "earlier" account in the main view, the recovery row only above dust, a fee-based move reserve (a
// 0.2141 STRK account moves, leaving dust), the read-only card with no signature, and the linked-wallet guard.
// Throwaway keys only; nothing touches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./alias-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// a localStorage for the record module (node has none)
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };

const V = await import("../lib/starknet/virtualAccount.ts");
const M = await import("../lib/starknet/moveAll.ts");
const K = await import("../lib/client/knownAccounts.ts");
const C = await import("../lib/starknet/accountCard.ts");
const L = await import("../lib/starknet/linkedFlag.ts");
const { privateKeyToAccount } = await import("viem/accounts");
const { ed25519 } = await import("@noble/curves/ed25519");

const evm = privateKeyToAccount("0x" + "11".repeat(32));
const solSecret = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (u) => { let n = 0n; for (const b of u) n = n * 256n + BigInt(b); let s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; } for (const b of u) { if (b) break; s = "1" + s; } return s; };
const sol = b58(ed25519.getPublicKey(solSecret));
const hex = (u) => "0x" + Buffer.from(u).toString("hex");
const solSign = async (m) => hex(ed25519.sign(new TextEncoder().encode(m), solSecret));
const evmSign = (m) => evm.signMessage({ message: m });
const counted = (f) => { const c = { n: 0, msgs: [] }; return [c, async (m) => (c.n++, c.msgs.push(m), f(m))]; };

// ── 1. the texts, byte for byte ─────────────────────────────────────────────────────────────
const STATEMENT = "Create or open your STARKPad Starknet account. This signature is the key to that account and the funds in it: sign it only on starkpad.fun. Signing is free and sends no transaction.";
test("the Solana text (generation 2) and the EVM text are unchanged, byte for byte; so are the accounts they open", async () => {
  const owner = "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe";
  assert.equal(V.virtualMessage("solana", owner, "starkpad.fun", 2),
    `starkpad.fun wants you to sign in with your Solana account:\n${owner}\n\n${STATEMENT}\n\nURI: https://starkpad.fun\nVersion: 1\nChain ID: mainnet\nNonce: starkpadsnaccountv2\nResources:\n- https://starkpad.fun/starknet`);
  assert.equal(V.virtualMessage("evm", "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a"),
    `starkpad.fun wants you to sign in with your Ethereum account:\n0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A\n\n${STATEMENT}\n\nURI: https://starkpad.fun\nVersion: 1\nChain ID: 1\nNonce: starkpadsnaccountv1\nIssued At: 2026-12-07T00:00:00.000Z\nResources:\n- https://starkpad.fun/starknet`);
  // the first Solana text stays for the one-time recovery only, also unchanged
  assert.equal(V.virtualMessage("solana", owner, "starkpad.fun", 1),
    `starkpad.fun wants you to sign in with your Solana account:\n${owner}\n\n${STATEMENT}\n\nURI: https://starkpad.fun\nVersion: 1\nChain ID: mainnet\nNonce: starkpadsnaccountv1\nIssued At: 2026-12-07T00:00:00.000Z\nResources:\n- https://starkpad.fun/starknet`);
  assert.equal(V.defaultGen("solana"), 2);
  assert.equal(V.defaultGen("evm"), 1);
  // the derivation too: these throwaway wallets open these accounts (computed before the 2026-12-10 change)
  assert.equal(sol, "9C6hybhQ6Aycep9jaUnP6uL9ZYvDjUp1aSkFWPUFJtpj");
  assert.equal((await V.unlockVirtualAccount("solana", sol, solSign)).address, "0x0416d1bec66207ddc01fb753be7a9e29af101d1581790f20fa1a2ec6c97310f9");
  assert.equal((await V.unlockVirtualAccount("solana", sol, solSign, 1)).address, "0x050f5211ab02917688e9bbd26d2e7d6e7e5eab451f82ee5760e6a047c18ce8bb");
  assert.equal((await V.unlockVirtualAccount("evm", evm.address, evmSign)).address, "0x035f0be25541a471ff10cbbfbc1a2e1ee7b52ba9e81cd01b60a54ec5c73aab6c");
});

// ── 2. one prompt ───────────────────────────────────────────────────────────────────────────
test("one prompt: a first open and a returning wallet each sign once (Solana and EVM)", async () => {
  const [c1, s1] = counted(solSign);
  const first = await V.unlockVirtualAccount("solana", sol, s1);
  assert.equal(c1.n, 1, "first open: one signature");
  assert.equal(first.matched, false, "nothing to compare with yet: not confirmed");
  const [c2, s2] = counted(solSign);
  const again = await V.unlockVirtualAccount("solana", sol, s2, 2, first.address);
  assert.equal(c2.n, 1, "returning: one signature");
  assert.equal(again.matched, true, "two signatures at different times agreed: confirmed");
  assert.equal(again.address, first.address);
  const [c3, s3] = counted(evmSign);
  const e = await V.unlockVirtualAccount("evm", evm.address, s3);
  const [c4, s4] = counted(evmSign);
  assert.equal((await V.unlockVirtualAccount("evm", evm.address, s4, 1, e.address)).address, e.address);
  assert.equal(c3.n + c4.n, 2);
  // the client opens with exactly one unlockVirtualAccount and no confirm in the open itself
  const v = read("lib/client/virtualStarknet.ts");
  const open = v.slice(v.indexOf("export async function unlockVirtualStarknet"), v.indexOf("/**\n * Before the FIRST deposit"));
  assert.equal((open.match(/unlockVirtualAccount\(/g) ?? []).length, 1);
  assert.doesNotMatch(open, /confirmVirtualSignature|ensureVirtualConfirmed|\.sign\(/);
  assert.match(open, /const v = await unlockVirtualAccount\(kind, s\.address, s\.sign, gen, rec\?\.address \?\? null\);/);
  // no Sign In With Solana anywhere: a connect is only a connect, the open is one plain signMessage
  assert.doesNotMatch(v, /solana:signIn|signInSolana|presigned/);
  assert.doesNotMatch(read("lib/client/hubSolana.ts"), /signIn/);
  assert.doesNotMatch(read("lib/starknet/virtualAccount.ts"), /siwsInput|siwsMatches/);
  assert.match(v, /f\.signMessage\(\{ account, message: new TextEncoder\(\)\.encode\(message\) \}\)/);
});

// ── 3. a changed signature never opens another account ──────────────────────────────────────
test("a remembered address that doesn't come out again is refused: nothing opens, the funds stay there", async () => {
  const remembered = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const [c, s] = counted(solSign);
  await assert.rejects(V.unlockVirtualAccount("solana", sol, s, 2, remembered), (e) => {
    assert.ok(e instanceof V.UnstableSignatureError);
    assert.equal(e.remembered, remembered);
    assert.match(e.message, /signed differently than last time/);
    assert.match(e.message, /Your funds stay at your account 0x0123\.\.\.cdef/);
    return true;
  });
  assert.equal(c.n, 1, "one signature, then the refusal: no fallback that would open the new address");
  // a non-deterministic EVM signer (the other valid form of the signature) misses its record the same way
  const known = await V.unlockVirtualAccount("evm", evm.address, evmSign);
  const sig = await evmSign(V.virtualMessage("evm", evm.address));
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const r = sig.slice(2, 66), sv = BigInt("0x" + sig.slice(66, 130)), vv = parseInt(sig.slice(130), 16);
  const malleable = `0x${r}${(N - sv).toString(16).padStart(64, "0")}${(vv === 27 ? 28 : 27).toString(16)}`;
  await assert.rejects(V.unlockVirtualAccount("evm", evm.address, async () => malleable, 1, known.address), V.UnstableSignatureError);
  // the client refuses through the same call and remembers nothing new on a refusal (rememberAddress comes after it)
  const v = read("lib/client/virtualStarknet.ts");
  assert.ok(v.indexOf("const v = await unlockVirtualAccount(") < v.indexOf("rememberAddress(kind, v.source, gen, v.address, confirmed);"));
});

// ── 4. the confirm, only before a first deposit ─────────────────────────────────────────────
test("the confirm signature runs only before the first deposit into an unconfirmed account", async () => {
  const acct = await V.unlockVirtualAccount("solana", sol, solSign);
  const [c, s] = counted(solSign);
  await V.confirmVirtualSignature("solana", sol, s, acct.address);
  assert.equal(c.n, 1);
  // a wallet that signs differently the second time (a valid signature in its other form) is stopped before any
  // funds arrive
  const e1 = await V.unlockVirtualAccount("evm", evm.address, evmSign);
  const sig = await evmSign(V.virtualMessage("evm", evm.address));
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const sv = BigInt("0x" + sig.slice(66, 130)), vv = parseInt(sig.slice(130), 16);
  const other = `0x${sig.slice(2, 66)}${(N - sv).toString(16).padStart(64, "0")}${(vv === 27 ? 28 : 27).toString(16)}`;
  await assert.rejects(V.confirmVirtualSignature("evm", evm.address, async () => other, e1.address), /signs the same message differently/);
  await V.confirmVirtualSignature("evm", evm.address, evmSign, e1.address);
  // records: a plain address (every record before 2026-12-10, written after a two-signature proof) is confirmed;
  // a first open is remembered unconfirmed; a match or a confirm marks it confirmed
  assert.deepEqual(K.parseKnown("0xabc"), { address: "0xabc", confirmed: true });
  assert.deepEqual(K.parseKnown({ a: "0xabc", c: 0 }), { address: "0xabc", confirmed: false });
  assert.equal(K.parseKnown("nope"), null);
  assert.equal(K.parseKnown({ a: "0xzz" }), null);
  K.rememberAddress("solana", sol, 2, acct.address, false);
  assert.deepEqual(K.knownRecord("solana", sol, 2), { address: acct.address, confirmed: false });
  K.rememberAddress("solana", sol, 2, acct.address, true);
  assert.deepEqual(K.knownRecord("solana", sol, 2), { address: acct.address, confirmed: true });
  assert.equal(K.knownAddress("solana", sol, 2), acct.address);
  assert.equal(K.knownForSource("solana", sol), acct.address);
  // the client: no-op once confirmed (or on chain); the Bridge's send and the card's copy call it; the open never does
  const v = read("lib/client/virtualStarknet.ts");
  const ens = v.slice(v.indexOf("export async function ensureVirtualConfirmed"), v.indexOf("function markConfirmed"));
  assert.match(ens, /if \(!i \|\| i\.confirmed\) return;/);
  assert.match(ens, /if \(i\.deployed === true \|\| \(await isDeployed\(\)\.catch\(\(\) => false\)\)\) return markConfirmed\(i\);/);
  assert.match(ens, /await confirmVirtualSignature\(i\.kind, i\.source, s\.sign, i\.address, i\.gen\);/);
  assert.match(v, /const confirmed = v\.matched \|\| !!rec\?\.confirmed;/);
  const eng = read("components/starknet/bridgeInEngine.ts");
  assert.match(eng, /if \(conn\?\.wallet\.id === VIRTUAL_WALLET_ID\) \{\s*try \{ await \(await import\("@\/lib\/client\/virtualStarknet"\)\)\.ensureVirtualConfirmed\(\); \}\s*catch \(e\) \{ setErr\(walletError\(e\)\); return; \}/);
  assert.ok(eng.indexOf("ensureVirtualConfirmed()") < eng.indexOf("const snBal = async"), "before anything is sent");
  const ui = read("components/starknet/VirtualWallet.tsx");
  assert.match(ui, /if \(view\.copyConfirms\) \{\s*setBusy\("confirm"\);\s*try \{ await \(await load\(\)\)\.ensureVirtualConfirmed\(\); \}/);
  // the recovery deposits into the one account: confirmed first
  const rec = read("lib/client/virtualRecover.ts");
  assert.ok(rec.indexOf("await ensureVirtualConfirmed();") > 0 && rec.indexOf("await ensureVirtualConfirmed();") < rec.indexOf("unlockVirtualAccount(\"solana\", s.address, s.sign, 1"));
});

// ── 5. the text names the account the wallet signs with ─────────────────────────────────────
test("the message names the wallet's CURRENT account; a switched wallet is refused before anything is signed", async () => {
  const other = "Other1111111111111111111111111111111111111";
  const accounts = [{ address: sol, chains: ["solana:mainnet"] }];
  assert.equal(V.currentSolanaAccount(accounts, sol).address, sol);
  assert.throws(() => V.currentSolanaAccount([{ address: other, chains: ["solana:mainnet"] }], sol), (e) => e instanceof V.AccountSwitchedError && e.current === other && /Nothing was signed/.test(e.message));
  assert.throws(() => V.currentSolanaAccount([], sol), V.AccountSwitchedError);
  // the first account on a Solana chain counts (as the wallet store reads it)
  assert.equal(V.currentSolanaAccount([{ address: other, chains: ["sui:mainnet"] }, { address: sol, chains: ["solana:mainnet"] }], sol).address, sol);
  assert.throws(() => V.assertCurrentEvm("0x" + "cd".repeat(20), evm.address), V.AccountSwitchedError);
  assert.doesNotThrow(() => V.assertCurrentEvm(evm.address.toLowerCase(), evm.address));
  // end to end: the signer re-reads the current account, the text carries exactly that address
  const signerFor = (wallet, connected) => ({ address: connected, sign: async (m) => { V.currentSolanaAccount(wallet.accounts, connected); return solSign(m); } });
  const [c, s] = counted(signerFor({ accounts }, sol).sign);
  await V.unlockVirtualAccount("solana", sol, s);
  assert.equal(c.msgs[0].split("\n")[1], sol);
  const [c2, s2] = counted(signerFor({ accounts: [{ address: other, chains: ["solana:mainnet"] }] }, sol).sign);
  await assert.rejects(V.unlockVirtualAccount("solana", sol, s2), V.AccountSwitchedError);
  assert.equal(c2.msgs.length, 1, "refused inside the signer, before the wallet is asked");
  // the client does exactly that: current account first, that account object signs, the connection is refreshed on a mismatch
  const v = read("lib/client/virtualStarknet.ts");
  const fn = v.slice(v.indexOf("function solanaSignerFor"), v.indexOf("async function solanaSigner()"));
  assert.match(fn, /try \{ account = currentSolanaAccount\(await currentAccounts\(w\), connected\); \}/);
  assert.match(fn, /checkStillConnected\(\)/);
  assert.ok(fn.indexOf("currentSolanaAccount(") < fn.indexOf("f.signMessage("));
  assert.match(v, /assertCurrentEvm\(getAccount\(wagmiConfig\)\.address, address\);/);
  assert.match(v, /feat\.connect\(\{ silent: true \}\)/, "the current account is asked silently (never a prompt)");
  // only on the exact host: the signed text names starkpad.fun
  assert.match(v, /if \(!virtualAllowedHere\(\)\) throw new Error\("Your STARKPad account opens only on starkpad\.fun\."\);/);
  assert.equal(V.isVirtualHost("www.starkpad.fun"), false);
});

// ── 6. one account in the main view ─────────────────────────────────────────────────────────
test("no earlier account in the main view: no (earlier) title, no open-earlier links, no banner; never reopened", () => {
  const ui = read("components/starknet/VirtualWallet.tsx");
  for (const gone of ["(earlier)", "Open your earlier account", "Open my earlier account", "<EarlierFunds", "function EarlierFunds", "<MoveToNew", "data-virtual-gen", "earlier-funds", "unlock(\"solana\", true)"]) assert.ok(!ui.includes(gone), gone);
  assert.doesNotMatch(ui, /unlockVirtualStarknet\([^)]*earlier/);
  const v = read("lib/client/virtualStarknet.ts");
  assert.doesNotMatch(v, /o\.earlier|earlier\?: boolean|isEarlierAccount|newAccountForEarlier|moveEarlierToNew/);
  assert.match(v, /const gen = defaultGen\(kind\);/, "the open always uses the wallet kind's one text");
  assert.match(v, /if \(box\.kind === "solana" && box\.gen !== 2\) \{ sessionStorage\.removeItem\(SESSION_KEY\); return false; \}/, "a tab copy of the old account isn't reopened");
  const sheet = read("components/wallet/WalletSheet.tsx");
  assert.doesNotMatch(sheet, /manageSn|data-manage-starkpad-account/);
  assert.match(sheet, /\{spHere && \(n === "evm" \|\| n === "solana"\) && <div className="mt-2" data-sp-under=\{n\}><StarkpadAccountCard kind=\{n\} source=\{c\.address\}/);
  assert.match(sheet, /nets\.filter\(\(n\) => !\(n === "starknet" && snVirtual && spHere\)\)/, "the same address is not listed twice");
  for (const t of [ui, sheet]) { assert.doesNotMatch(t, /[–—]/); assert.doesNotMatch(t, /\p{Extended_Pictographic}/u); }
});

// ── 7. the recovery row ─────────────────────────────────────────────────────────────────────
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const PAD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
test("the recovery row shows only above dust", () => {
  assert.equal(M.aboveDust([{ address: STRK, raw: "214100000000000000", usd: 0.02 }], STRK).length, 1, "0.2141 STRK: shown");
  assert.equal(M.aboveDust([{ address: STRK, raw: "3000000000000000", usd: 0.0004 }], STRK).length, 0, "0.003 STRK (what a move leaves): dust");
  assert.equal(M.aboveDust([{ address: STRK, raw: M.DUST_STRK.toString() }], STRK).length, 0);
  assert.equal(M.aboveDust([{ address: USDC, raw: "35000", usd: 0.035 }], STRK).length, 0, "a fee-token leftover: dust");
  assert.equal(M.aboveDust([{ address: USDC, raw: "9946921", usd: 9.95 }], STRK).length, 1);
  assert.equal(M.aboveDust([{ address: PAD, raw: "5" }], STRK).length, 1, "an unpriced token above zero still counts");
  assert.equal(M.aboveDust([{ address: PAD, raw: "0" }, { address: "nope", raw: "9" }], STRK).length, 0);
  const ui = read("components/starknet/VirtualWallet.tsx");
  assert.match(ui, /const oldWorth = oldAddr \? aboveDust\(oldBal\.value\?\.holdings \?\? \[\], STRK\.address\) : \[\];/);
  assert.match(ui, /\{kind === "solana" && oldWorth\.length > 0 && \(\s*<div[^>]*data-sp-recover-row>/);
  assert.match(ui, />Funds from before 9 Dec: <span className="num">\{holdingsText\(oldWorth\)\}<\/span>/);
  assert.match(ui, /will warn once that this old request carries an old date/, "said before the wallet opens");
  // wallets this browser doesn't remember: a small link in the menu, not on the main view
  const menu = ui.slice(ui.indexOf("{more && ("));
  assert.match(menu, /Used STARKPad before 9 Dec 2026\? Recover old funds/);
  assert.equal((ui.match(/Used STARKPad before 9 Dec 2026/g) ?? []).length, 1);
});

// ── 8. the move: fee-based reserve ──────────────────────────────────────────────────────────
const big = (c) => BigInt(c.calldata[1]) + (BigInt(c.calldata[2]) << 128n);
const TO = "0x0416d1bec66207ddc01fb753be7a9e29af101d1581790f20fa1a2ec6c97310f9", FROM = "0x050f5211ab02917688e9bbd26d2e7d6e7e5eab451f82ee5760e6a047c18ce8bb";
function fakeChain({ strk, deployed = true, fee = 2_100_000_000_000_000n, deployFee = 3_000_000_000_000_000n, noGas = false, feeToken = null }) {
  const log = [];
  const chain = { strk, deployed, log, sent: null };
  chain.io = {
    deployed: async () => chain.deployed,
    estimate: async (calls, withDeploy) => { log.push(["estimate", calls.length, withDeploy]); if (noGas) throw Object.assign(new Error("x"), { noGas: true }); return { deploy: withDeploy ? deployFee : 0n, invoke: fee }; },
    deploy: async () => { log.push(["deploy"]); chain.deployed = true; chain.strk -= deployFee; },
    strkBalance: async () => chain.strk,
    execute: async (calls) => {
      log.push(["execute", calls.length]);
      for (const c of calls) if (BigInt(c.contract_address) === BigInt(STRK)) chain.strk -= big(c);
      if (chain.strk < fee) throw new Error("the fee couldn't be paid: reverted");
      chain.strk -= fee; chain.sent = calls;
      return "0xhash";
    },
    viaFeeToken: async (d) => { log.push(["feeToken", d]); return feeToken; },
  };
  return chain;
}
test("the reserve is the dry run's fee x 1.5 (at least 0.005 STRK): a 0.2141 STRK deployed account moves, leaving dust", async () => {
  assert.equal(M.moveReserve(2_100_000_000_000_000n), M.MOVE_MIN_STRK_RESERVE, "x1.5 below the minimum: the minimum");
  assert.equal(M.moveReserve(10_000_000_000_000_000n), 15_000_000_000_000_000n);
  assert.equal(M.MOVE_MIN_STRK_RESERVE, 5_000_000_000_000_000n);
  assert.equal("MOVE_STRK_RESERVE" in M, false, "the fixed 0.3 STRK is gone");
  const c = fakeChain({ strk: 214_100_000_000_000_000n });
  const r = await M.moveEverything([{ address: STRK, raw: "214100000000000000" }], TO, FROM, STRK, c.io);
  assert.equal(r.feeIn, "STRK");
  assert.equal(r.reserve, M.MOVE_MIN_STRK_RESERVE);
  assert.equal(c.sent.length, 1);
  assert.equal(big(c.sent[0]), 214_100_000_000_000_000n - M.MOVE_MIN_STRK_RESERVE);
  assert.ok(c.strk >= 0n && c.strk <= M.DUST_STRK, `only dust left: ${c.strk}`);
  assert.equal(M.aboveDust([{ address: STRK, raw: c.strk.toString() }], STRK).length, 0, "and the row disappears");
  assert.deepEqual(c.log.map((x) => x[0]), ["estimate", "estimate", "execute"], "dry run, the final calls' dry run, one send");
  // the very case that was refused ("needs at least 0.3 STRK or 0.5 USDC"): never that message again
  assert.doesNotMatch(read("lib/starknet/moveAll.ts"), /at least 0\.3 STRK/);
});
test("move: every token, STRK last; a higher fee keeps more; an account not on chain deploys first; no STRK: the fee token", async () => {
  const c = fakeChain({ strk: 9_431_100_373_911_706_000n, fee: 10_000_000_000_000_000n });
  await M.moveEverything([{ address: STRK, raw: "9431100373911706000" }, { address: USDC, raw: "9946921" }, { address: PAD, raw: "108005099342029750000000" }, { address: "0x5", raw: "0" }], TO, FROM, STRK, c.io);
  assert.deepEqual(c.sent.map((x) => BigInt(x.contract_address)), [BigInt(USDC), BigInt(PAD), BigInt(STRK)]);
  assert.ok(c.sent.every((x) => x.entry_point === "transfer" && BigInt(x.calldata[0]) === BigInt(TO)));
  assert.equal(big(c.sent[2]), 9_431_100_373_911_706_000n - 15_000_000_000_000_000n);
  assert.ok(M.onlyTransfersTo(c.sent, TO));
  assert.equal(M.onlyTransfersTo(c.sent, FROM), false);
  // not deployed: the dry run includes the deploy, the deploy goes first, the balance is read again
  const u = fakeChain({ strk: 214_100_000_000_000_000n, deployed: false });
  await M.moveEverything([{ address: STRK, raw: "214100000000000000" }], TO, FROM, STRK, u.io);
  assert.deepEqual(u.log.map((x) => x[0]), ["estimate", "deploy", "estimate", "execute"]);
  assert.equal(u.log[0][2], true, "the first dry run simulates the deploy too");
  assert.ok(u.strk <= M.DUST_STRK);
  // STRK can't cover it: the fee token path (USDC through the fee service)
  const n = fakeChain({ strk: 1_000n, noGas: true, feeToken: "0xpm" });
  const r = await M.moveEverything([{ address: STRK, raw: "1000" }, { address: USDC, raw: "9946921" }], TO, FROM, STRK, n.io);
  assert.equal(r.feeIn, "token");
  assert.equal(r.hash, "0xpm");
  await assert.rejects(M.moveEverything([{ address: STRK, raw: "1000" }, { address: PAD, raw: "5" }], TO, FROM, STRK, fakeChain({ strk: 1_000n, noGas: true }).io), /enough in that account to pay the network fee/);
  await assert.rejects(M.moveEverything([{ address: STRK, raw: "1000" }], TO, FROM, STRK, fakeChain({ strk: 1_000n }).io), /Nothing to move/);
  // the fee token keeps its quoted fee x 1.5, never more than held
  assert.equal(M.feeTokenKeep(30_000n, 9_946_921n), 45_000n);
  assert.equal(M.feeTokenKeep(30_000n, 40_000n), 40_000n);
  assert.throws(() => M.moveAllCalls([{ address: STRK, raw: "1" }], FROM, FROM), /already your account/);
  assert.throws(() => M.moveAllCalls([{ address: STRK, raw: "1" }], "0x0", FROM), /No account to move to/);
});
test("recovery: the old key stays in memory, every call is a transfer to the one account, the fee comes from a dry run", () => {
  const r = read("lib/client/virtualRecover.ts");
  assert.match(r, /const old = await unlockVirtualAccount\("solana", s\.address, s\.sign, 1, rec\?\.address \?\? null\);/);
  assert.doesNotMatch(r, /adoptVirtualStarknet|sessionStorage|localStorage|console\.|saveSession/);
  assert.doesNotMatch(r, /rememberAddress\([^)]*privateKey/);
  assert.match(r, /if \(!onlyTransfersTo\(calls, to\)\) throw/);
  assert.match(r, /acct\.estimateFeeBulk\(\[\{ type: sn\.TransactionType\.DEPLOY_ACCOUNT, payload: deployPayload \}, \{ type: sn\.TransactionType\.INVOKE, payload: toJs\(calls\) \}\]/);
  assert.match(r, /acct\.estimateInvokeFee\(toJs\(calls\)/);
  assert.match(r, /verifyPrepared\(prep, \{ account: c\.address, calls, gas: g/, "the fee service's answer is checked before signing");
  assert.match(r, /const r = await moveEverything\(holdings, to, old\.address, STRK\.address, io\);/);
});

// ── 9. read-only card ───────────────────────────────────────────────────────────────────────
test("a remembered account shows its address and holdings with no signature; only Unlock to trade signs", () => {
  const remembered = C.accountCardView({ kind: "solana", source: sol, info: null, remembered: { address: TO, confirmed: true } });
  assert.deepEqual(remembered, { mode: "remembered", address: TO, canCopy: true, copyConfirms: false });
  const once = C.accountCardView({ kind: "solana", source: sol, info: null, remembered: { address: TO, confirmed: false } });
  assert.equal(once.address, TO, "shown");
  assert.equal(once.canCopy, false, "not offered as a deposit target before it is confirmed");
  assert.deepEqual(C.accountCardView({ kind: "solana", source: sol, info: { kind: "solana", source: sol, address: TO, confirmed: false }, remembered: null }), { mode: "open", address: TO, canCopy: true, copyConfirms: true });
  assert.equal(C.accountCardView({ kind: "evm", source: evm.address.toLowerCase(), info: { kind: "evm", source: evm.address, address: TO, confirmed: true }, remembered: null }).mode, "open");
  assert.equal(C.accountCardView({ kind: "evm", source: evm.address, info: { kind: "solana", source: sol, address: FROM, confirmed: true }, remembered: null }).mode, "new", "another wallet's open account isn't this wallet's");
  const ui = read("components/starknet/VirtualWallet.tsx");
  assert.match(ui, /const view = accountCardView\(\{ kind, source, info, remembered: rec \}\);/);
  assert.match(ui, /const bal = useStarknetBalances\(address\);/, "the holdings of the shown address, a public read");
  // the module that signs is loaded only by a click: the render path never signs
  assert.equal((ui.match(/unlockVirtualStarknet\(/g) ?? []).length, 1);
  assert.match(ui, /const unlock = async \(\) => \{[\s\S]{0,120}unlockVirtualStarknet\(kind\)/);
  assert.match(ui, /"Unlock to trade"/);
  assert.match(ui, /<Holdings list=\{held\} loading=/);
  assert.match(ui, /typeof h\.usd === "number" \? fmtUsd\(h\.usd\) : DASH/, "unknown values show -");
  assert.match(ui, /import \{ DASH, fmtAmount, fmtUsd, shortAddr \} from "@\/lib\/format";/);
  assert.match(ui, /voyager\.online\/contract\//);
  assert.doesNotMatch(ui, /console\./);
  assert.match(ui, /I understand/);
});

// ── 10. the linked wallet never gives the same EVM wallet a second address ──────────────────
test("linked EVM accounts: off, and never where the STARKPad account is offered or already exists", () => {
  for (const host of ["starkpad.fun", "localhost:3199", "127.0.0.1"]) assert.equal(L.linkedAllowed({ flag: true, optIn: true, host }), false, host);
  assert.equal(L.linkedAllowed({ flag: true, optIn: false, host: "unipad.club" }), true);
  assert.equal(L.linkedAllowed({ flag: false, optIn: false, host: "unipad.club" }), false);
  assert.equal(L.STARKNET_LINKED_WALLET, process.env.NEXT_PUBLIC_STARKNET_LINKED_WALLET === "1");
  const c = read("lib/client/linkedStarknet.ts");
  assert.match(c, /if \(!linkedEnabledHere\(\) \|\| knownAddress\("evm", a, 1\)\) return null;/);
  const ui = read("components/starknet/VirtualWallet.tsx");
  assert.match(ui, /if \(kind === "evm" && conn\?\.wallet\.id === `linked:evm:\$\{source\.toLowerCase\(\)\}`\) return null;/);
});
