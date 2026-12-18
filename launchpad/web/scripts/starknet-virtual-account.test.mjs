// STARKPad account for EVM / Solana wallets (lib/starknet/virtualAccount.ts): the derivation is deterministic, bound to
// the domain, the message and the wallet, refuses smart-contract and non-deterministic wallets, and the key stays in the
// browser (client code checked by source). Throwaway test keys only; nothing touches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./alias-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const V = await import("../lib/starknet/virtualAccount.ts");
const { privateKeyToAccount } = await import("viem/accounts");
const { ed25519 } = await import("@noble/curves/ed25519");
const { ec, hash } = await import("starknet");

// fixed throwaway keys (never funded)
const evmKey = "0x" + "11".repeat(32);
const evm = privateKeyToAccount(evmKey);
const evm2 = privateKeyToAccount("0x" + "22".repeat(32));
const solSecret = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (u) => { let n = 0n; for (const b of u) n = n * 256n + BigInt(b); let s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; } for (const b of u) { if (b) break; s = "1" + s; } return s; };
const solAddr = b58(ed25519.getPublicKey(solSecret));
const hex = (u) => "0x" + Buffer.from(u).toString("hex");
const solSign = async (m) => hex(ed25519.sign(new TextEncoder().encode(m), solSecret));
const evmSign = (acct) => (m) => acct.signMessage({ message: m });

test("same signature -> same key and address, every time", async () => {
  const msg = V.virtualMessage("evm", evm.address);
  const sig = await evm.signMessage({ message: msg });
  const a = V.deriveVirtualAccount("evm", evm.address, sig);
  const b = V.deriveVirtualAccount("evm", evm.address.toLowerCase(), sig);
  assert.equal(a.privateKey, b.privateKey);
  assert.equal(a.address, b.address);
  // ECDSA (RFC 6979) is deterministic: signing again re-derives the same account
  const again = V.deriveVirtualAccount("evm", evm.address, await evm.signMessage({ message: msg }));
  assert.equal(again.address, a.address);
  assert.match(a.privateKey, /^0x[0-9a-f]{64}$/);
  assert.ok(BigInt(a.privateKey) > 0n && BigInt(a.privateKey) < ec.starkCurve.CURVE.n);
});

test("the address is Ready's (Argent v0.4) counterfactual account for that key", async () => {
  const sig = await evm.signMessage({ message: V.virtualMessage("evm", evm.address) });
  const a = V.deriveVirtualAccount("evm", evm.address, sig);
  const pub = ec.starkCurve.getStarkKey(a.privateKey);
  assert.equal(BigInt(a.publicKey), BigInt(pub));
  const want = hash.calculateContractAddressFromHash(pub, "0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f", ["0", pub, "1"], 0);
  assert.equal(BigInt(a.address), BigInt(want));
  assert.equal(a.classHash, V.VIRTUAL_ACCOUNT_CLASS);
});

test("a different domain or message gives a different key", async () => {
  const good = V.virtualMessage("evm", evm.address);
  const evil = V.virtualMessage("evm", evm.address, "starkpad-fun.app");
  assert.notEqual(good, evil);
  assert.match(good, /^starkpad\.fun wants you to sign in with your Ethereum account:\n0x/);
  const sGood = await evm.signMessage({ message: good });
  const sEvil = await evm.signMessage({ message: evil });
  // the phishing site's own signature opens a different account
  assert.notEqual(V.deriveVirtualAccount("evm", evm.address, sEvil, "starkpad-fun.app").address, V.deriveVirtualAccount("evm", evm.address, sGood).address);
  // the same signature under another domain tag is another key too (domain is in the derivation, not only the text)
  assert.notEqual(V.deriveVirtualAccount("evm", evm.address, sGood, "starkpad-fun.app").privateKey, V.deriveVirtualAccount("evm", evm.address, sGood).privateKey);
  // any other message's signature is another key
  const sOther = await evm.signMessage({ message: good + " " });
  assert.notEqual(V.deriveVirtualAccount("evm", evm.address, sOther).privateKey, V.deriveVirtualAccount("evm", evm.address, sGood).privateKey);
  // EVM and Solana, and two wallets, never share an account
  const s2 = await evm2.signMessage({ message: V.virtualMessage("evm", evm2.address) });
  assert.notEqual(V.deriveVirtualAccount("evm", evm2.address, s2).address, V.deriveVirtualAccount("evm", evm.address, sGood).address);
});

test("the message is SIWE-shaped with every field fixed (no time, no random nonce)", () => {
  const m = V.virtualMessage("evm", evm.address);
  assert.equal(m, V.virtualMessage("evm", evm.address));
  for (const f of ["URI: https://starkpad.fun", "Version: 1", "Chain ID: 1", "Nonce: starkpadsnaccountv1", "Issued At: 2026-12-07T00:00:00.000Z"]) assert.ok(m.includes(f), f);
  assert.ok(m.includes(evm.address), "checksummed address");
  assert.match(m, /sign it only on starkpad\.fun/);
  const s = V.virtualMessage("solana", solAddr);
  assert.match(s, /^starkpad\.fun wants you to sign in with your Solana account:\n/);
  assert.ok(s.includes("Chain ID: mainnet"));
});

test("unlock: signs once, verifies, derives (EVM and Solana)", async () => {
  let n = 0;
  const a = await V.unlockVirtualAccount("evm", evm.address, (m) => (n++, evmSign(evm)(m)));
  assert.equal(n, 1);
  const sig = await evm.signMessage({ message: V.virtualMessage("evm", evm.address) });
  assert.equal(a.address, V.deriveVirtualAccount("evm", evm.address, sig).address);
  const s = await V.unlockVirtualAccount("solana", solAddr, solSign);
  assert.equal(s.kind, "solana");
  assert.equal(s.address, (await V.unlockVirtualAccount("solana", solAddr, solSign)).address);
  assert.notEqual(s.address, a.address);
});

test("smart-contract wallets are refused (ERC-1271 / ERC-6492 signatures, non-recovering signatures)", async () => {
  const msg = V.virtualMessage("evm", evm.address);
  // a Safe / Coinbase Smart Wallet answers a long ABI blob, not 65 bytes
  const blob = "0x" + "ab".repeat(200);
  await assert.rejects(V.unlockVirtualAccount("evm", evm.address, async () => blob), /smart-contract wallet/);
  // a 6492 wrapper ends in the magic suffix and is longer than 65 bytes
  await assert.rejects(V.verifySourceSignature("evm", evm.address, msg, "0x" + "00".repeat(96) + "6492649264926492649264926492649264926492649264926492649264926492"), /smart-contract wallet/);
  // 65 bytes that recover to ANOTHER address (a delegated / contract signer) is refused too
  const other = await evm2.signMessage({ message: msg });
  await assert.rejects(V.verifySourceSignature("evm", evm.address, msg, other), /doesn't come from its own address/);
  // a wrong Solana signature
  await assert.rejects(V.verifySourceSignature("solana", solAddr, msg, hex(new Uint8Array(64))), /doesn't verify/);
});

test("non-deterministic wallets are refused (a later signature differs from the remembered account's)", async () => {
  const msg = V.virtualMessage("evm", evm.address);
  const real = await evm.signMessage({ message: msg });
  // same signer, but a later answer differs (an MPC / randomized-k signer): flip s to its other valid form
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const r = real.slice(2, 66), s = BigInt("0x" + real.slice(66, 130)), v = parseInt(real.slice(130), 16);
  const malleable = `0x${r}${(n - s).toString(16).padStart(64, "0")}${(v === 27 ? 28 : 27).toString(16)}`;
  const first = await V.unlockVirtualAccount("evm", evm.address, async () => real);
  // a later open against the remembered address, and the confirm before a first deposit, both refuse it
  await assert.rejects(V.unlockVirtualAccount("evm", evm.address, async () => malleable, 1, first.address), V.UnstableSignatureError);
  await assert.rejects(V.confirmVirtualSignature("evm", evm.address, async () => malleable, first.address), /signs the same message differently/);
  assert.throws(() => V.assertDeterministic(real, malleable), /differently/);
  assert.doesNotThrow(() => V.assertDeterministic(real, real.toUpperCase().replace("0X", "0x")));
});

test("bad inputs are refused", () => {
  assert.throws(() => V.virtualMessage("evm", "0x1234"), /not an EVM address/);
  assert.throws(() => V.virtualMessage("solana", "0OIl"), /not a Solana address/);
  assert.throws(() => V.deriveVirtualAccount("evm", evm.address, "nope"), /bad signature/);
});

test("only starkpad.fun (and local dev) offers the account", () => {
  for (const h of ["starkpad.fun", "STARKPAD.FUN:443", "localhost:3199", "127.0.0.1"]) assert.equal(V.isVirtualHost(h), true, h);
  for (const h of ["www.starkpad.fun", "starkpad.fun.evil.io", "unipad.club", "starkpad-fun.app", "evilstarkpad.fun"]) assert.equal(V.isVirtualHost(h), false, h);
});

test("export text names the address, the key and the class, with the warning", () => {
  const acct = V.accountForKey("0x" + "33".repeat(31));
  const t = V.exportText(acct);
  assert.ok(t.includes(acct.address) && t.includes(acct.privateKey) && t.includes(V.VIRTUAL_ACCOUNT_CLASS));
  assert.match(t, /Never share it/);
});

test("client: the key never reaches the server, a log or plain storage", () => {
  const c = read("lib/client/virtualStarknet.ts");
  // no fetch/postJson of anything but the Starknet RPC relay (address-only reads and signed transactions)
  assert.doesNotMatch(c, /console\.(log|info|warn|error|debug)/);
  assert.doesNotMatch(c, /localStorage\.setItem/);
  assert.doesNotMatch(c, /postJson\(/);
  assert.match(c, /sessionStorage\.setItem\(SESSION_KEY/);
  assert.match(c, /extractable: false|false, \["encrypt", "decrypt"\]/);
  assert.match(c, /isVirtualHost\(/);
  // the private key is not in any request body: only the relay's RpcProvider sees signed transactions
  assert.doesNotMatch(c, /JSON\.stringify\([^)]*privateKey/);
  const ui = read("components/starknet/VirtualWallet.tsx");
  assert.doesNotMatch(ui, /console\./);
  assert.match(ui, /I understand/);
});

test("wallet layer: a local signer executes without a popup; nothing else changes for real wallets", () => {
  const w = read("lib/client/communityWallets.ts");
  assert.match(w, /if \(c\.wallet\.local\) return c\.wallet\.local\.execute\(calls, chainId\);/);
  assert.match(w, /local\?: LocalStarknetSigner;/);
});

// ── Solana generation 2 (owner 2026-12-08: "solve for me phantom pop-up alert") ───────────────────────────────────
// Phantom reads a SIWS text whose "Issued At" is more than ten minutes old as a stale request and shows an alert on
// every unlock. The key must come from a FIXED text, so the fix is a text with no date at all.
test("Solana generation 2: no Issued At (nothing for the wallet to date-check), still SIWS-shaped and bound to starkpad.fun", () => {
  const v1 = V.virtualMessage("solana", solAddr);
  const v2 = V.virtualMessage("solana", solAddr, "starkpad.fun", 2);
  assert.ok(v1.includes("Issued At: 2026-12-07T00:00:00.000Z"), "the first text is unchanged, byte for byte");
  assert.ok(v1.includes("Nonce: starkpadsnaccountv1"));
  assert.doesNotMatch(v2, /Issued At|Expiration Time|Not Before/, "no time field of any kind");
  assert.match(v2, /^starkpad\.fun wants you to sign in with your Solana account:\n/);
  assert.equal(v2.split("\n")[1], solAddr, "the address on its own line");
  for (const f of ["URI: https://starkpad.fun", "Version: 1", "Chain ID: mainnet", "Nonce: starkpadsnaccountv2", "Resources:\n- https://starkpad.fun/starknet"]) assert.ok(v2.includes(f), f);
  assert.match(v2, /sign it only on starkpad\.fun/);
  assert.equal(v2, V.virtualMessage("solana", solAddr, "starkpad.fun", 2), "fixed: the same text every time");
  // the optional SIWS fields come in the order the format gives them (URI, Version, Chain ID, Nonce, ..., Resources)
  const order = ["URI:", "Version:", "Chain ID:", "Nonce:", "Resources:"].map((k) => v2.indexOf("\n" + k));
  assert.deepEqual(order, [...order].sort((a, b) => a - b)); assert.ok(order.every((x) => x > 0));
  assert.match(v2.match(/Nonce: (\S+)/)[1], /^[a-zA-Z0-9]{8,}$/, "SIWS: an alphanumeric nonce of 8+ characters");
  // another domain is another text (a look-alike site cannot ask for this one)
  assert.notEqual(V.virtualMessage("solana", solAddr, "starkpad-fun.app", 2), v2);
});

test("generations are separate accounts; the first one stays reachable; EVM has exactly one", async () => {
  assert.equal(V.defaultGen("solana"), 2); assert.equal(V.defaultGen("evm"), 1);
  const now = await V.unlockVirtualAccount("solana", solAddr, solSign);
  const two = await V.unlockVirtualAccount("solana", solAddr, solSign, 2);
  const one = await V.unlockVirtualAccount("solana", solAddr, solSign, 1);
  assert.equal(now.address, two.address, "Solana opens generation 2 by default");
  assert.notEqual(one.address, two.address); assert.notEqual(one.privateKey, two.privateKey);
  // the earlier account is exactly the account the first text always gave
  const s1 = await solSign(V.virtualMessage("solana", solAddr));
  assert.equal(one.address, V.deriveVirtualAccount("solana", solAddr, s1).address);
  assert.equal(one.address, V.deriveVirtualAccount("solana", solAddr, s1, "starkpad.fun", 1).address);
  const s2 = await solSign(V.virtualMessage("solana", solAddr, "starkpad.fun", 2));
  assert.equal(two.address, V.deriveVirtualAccount("solana", solAddr, s2, "starkpad.fun", 2).address);
  // a signature of one text never opens the other generation's account
  assert.notEqual(V.deriveVirtualAccount("solana", solAddr, s1, "starkpad.fun", 2).address, two.address);
  assert.notEqual(V.deriveVirtualAccount("solana", solAddr, s2, "starkpad.fun", 1).address, one.address);
  // each generation signs its own text once and nothing else
  const seen = [];
  await V.unlockVirtualAccount("solana", solAddr, (m) => (seen.push(m), solSign(m)), 2);
  assert.equal(seen.length, 1); assert.doesNotMatch(seen[0], /Issued At/);
  const old = [];
  await V.unlockVirtualAccount("solana", solAddr, (m) => (old.push(m), solSign(m)), 1);
  assert.equal(old.length, 1); assert.match(old[0], /Issued At: 2026-12-07T00:00:00\.000Z/);
  // EVM: asking for 2 is still the one EVM text and the one EVM account
  assert.equal(V.virtualMessage("evm", evm.address, "starkpad.fun", 2), V.virtualMessage("evm", evm.address));
  const e1 = await V.unlockVirtualAccount("evm", evm.address, evmSign(evm));
  const e2 = await V.unlockVirtualAccount("evm", evm.address, evmSign(evm), 2);
  assert.equal(e1.address, e2.address);
  const sig = await evm.signMessage({ message: V.virtualMessage("evm", evm.address) });
  assert.equal(V.deriveVirtualAccount("evm", evm.address, sig, "starkpad.fun", 2).address, V.deriveVirtualAccount("evm", evm.address, sig).address);
  // a generation-2 open never accepts the generation-1 account as its record (and the reverse)
  await assert.rejects(V.unlockVirtualAccount("solana", solAddr, solSign, 2, one.address), V.UnstableSignatureError);
  await assert.rejects(V.unlockVirtualAccount("solana", solAddr, solSign, 1, two.address), V.UnstableSignatureError);
  // a signature over another text is refused before anything is derived
  await assert.rejects(V.unlockVirtualAccount("solana", solAddr, async (m) => hex(ed25519.sign(new TextEncoder().encode(m + " "), solSecret)), 2), /doesn't verify/);
});

test("one account per wallet: the open always uses the kind's one text; a tab copy of the old Solana account isn't reopened", () => {
  const c = read("lib/client/virtualStarknet.ts");
  assert.match(c, /const gen = defaultGen\(kind\);/);
  assert.match(c, /const v = await unlockVirtualAccount\(kind, s\.address, s\.sign, gen, rec\?\.address \?\? null\);[\s\S]{0,120}rememberAddress\(kind, v\.source, gen, v\.address, confirmed\);\s*await open\(v\.kind, v\.source, v\.privateKey, gen, confirmed\);/);
  assert.match(c, /address: info\.address, gen: info\.gen \}\)\);/, "saved with the session copy");
  assert.match(c, /if \(box\.kind === "solana" && box\.gen !== 2\) \{ sessionStorage\.removeItem\(SESSION_KEY\); return false; \}/, "the old account is reached only through Recover");
  assert.match(c, /if \(BigInt\(accountForKey\(pk\)\.address\) !== BigInt\(box\.address\)\) return false;/, "the restored key must still be the saved account");
  assert.doesNotMatch(c, /o\.earlier/);
  const ui = read("components/starknet/VirtualWallet.tsx");
  assert.doesNotMatch(ui, /Open your earlier account|data-virtual-gen/);
  assert.match(ui, /unlockVirtualStarknet\(kind\)/, "the card opens the wallet's one account");
  assert.doesNotMatch(ui, /unlock\("evm", true\)/, "EVM has no earlier account");
});
