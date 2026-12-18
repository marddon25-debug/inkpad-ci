// Owner 2026-12-09: "when i disconnect it, it is still shown as connected", "5 usdc is stuck", "make sure it's all safe
// and working smooth with less signatures and transactions". Pins:
//   A. ONE Solana connection (the shared wallet store) for every panel; disconnecting the STARKPad account locks it;
//      the account locks when the wallet that opened it goes away or switches; nothing reconnects silently.
//   B. a route whose last step is a Starknet swap never starts for an account that can't pay it; a coin that arrived
//      and wasn't swapped is offered back (buy with it / send it back), never a coin the user already held.
//   C. every open is ONE signature (owner 2026-12-10); the remembered address refuses a signature that changed, and a
//      never-funded account confirms once (one more signature that must match) before its first deposit.
// Throwaway keys only; nothing touches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./alias-hook.mjs", import.meta.url));
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const A = await import("../lib/starknet/autoAccount.ts");
const U = await import("../lib/starknet/unfinishedBuy.ts");
const P = await import("../lib/starknet/payCross.ts");
const V = await import("../lib/starknet/virtualAccount.ts");
const { privateKeyToAccount } = await import("viem/accounts");
const { ed25519 } = await import("@noble/curves/ed25519");

// ── A. one disconnect, everywhere ─────────────────────────────────────────────────────────────
test("A: the source wallet gone or switched locks its STARKPad account (after the reconnect window)", () => {
  const sol = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  assert.equal(A.sourceGone("solana", sol, sol, false), false);
  assert.equal(A.sourceGone("solana", sol, "Other1111111111111111111111111111111111111", false), true); // account switch
  assert.equal(A.sourceGone("solana", sol, sol.toLowerCase(), false), true); // base58 is case-sensitive
  assert.equal(A.sourceGone("solana", sol, null, true), false); // still reconnecting on load: wait
  assert.equal(A.sourceGone("solana", sol, null, false), true); // gone
  const evm = "0x" + "ab".repeat(20);
  assert.equal(A.sourceGone("evm", evm, evm.toUpperCase().replace("0X", "0x"), false), false);
  assert.equal(A.sourceGone("evm", evm, "0x" + "cd".repeat(20), false), true);
  assert.equal(A.SOURCE_SETTLE_MS > 5000, true, "longer than the wallet store's 5 s restore cap");
});

test("A: every panel pays with the shared store's Solana connection (no private copy)", () => {
  const hook = read("lib/client/hubSolana.ts");
  assert.match(hook, /useSyncExternalStore\(subscribeHub, getHub, getHubServer\)/);
  assert.match(hook, /connectStdWallet\("solana", w\.name\)/);
  for (const f of ["components/starknet/bridgeInEngine.ts", "components/starknet/BridgeSecondLeg.tsx"]) {
    const s = read(f);
    assert.match(s, /useHubSolana\(\)/, f);
    assert.doesNotMatch(s, /connect as connectWallet/, `${f}: no panel-only connect`);
    assert.doesNotMatch(s, /useState<Connected \| null>/, `${f}: no private Solana state`);
  }
  assert.doesNotMatch(read("components/starknet/BridgeAny.tsx"), /connectWallet\(/);
  // the panel connect reports to the store (nav button + sheet show it, the sheet's disconnect drops it)
  const ad = read("lib/client/wallets/adapters.ts");
  assert.match(ad, /export async function connectStdWallet[\s\S]{0,400}const c = await connectStd\(net, name, false\);\s*report\(net, c\);/);
  // a disconnect clears the remembered wallet and its legacy key: nothing reconnects silently on the next load
  assert.match(ad, /async function disconnectStd[\s\S]{0,200}writeLegacy\(net, null\);/);
  assert.match(ad, /const want = \(n: Network\) => \(isWalletNetwork\(n\) \? rem\[n\]\?\.name \|\| readLegacy\(n\) : ""\);/);
  assert.match(read("lib/client/wallets/hub.ts"), /delete remembered\[net\];\s*persist\(remembered\);/);
});

test("A: disconnecting the STARKPad account locks it (memory + session copy); its source going away locks it too", () => {
  const sw = read("lib/client/starknetWallet.ts");
  assert.match(sw, /if \(was\?\.wallet\.id === VIRTUAL_WALLET_ID\) onVirtualGone\?\.\(\);/);
  assert.match(sw, /localStorage\.removeItem\(KEY\);/);
  const v = read("lib/client/virtualStarknet.ts");
  assert.match(v, /setVirtualDisconnectHook\(\(\) => \{ if \(secret \|\| info\) lockVirtualStarknet\(\); \}\);/);
  assert.match(v, /adoptVirtualStarknet\(signer\(a\.address\)\);\s*watchSource\(kind, source\);/);
  assert.match(v, /if \(sourceGone\("solana", source, h\.conns\.solana\?\.address, waiting\)\) lockVirtualStarknet\(\);/);
  assert.match(v, /if \(sourceGone\("evm", source, a\.status === "connected" \? a\.address : null, waiting\)\) lockVirtualStarknet\(\);/);
  // the lock forgets the key and the tab's encrypted copy, and can't loop through the hook
  const lock = v.slice(v.indexOf("function lockNow"), v.indexOf("/** Re-adopt the unlocked account"));
  assert.match(lock, /secret = null;/);
  assert.match(lock, /sessionStorage\.removeItem\(SESSION_KEY\)/);
  assert.match(v, /if \(locking\) return;/);
  // one short line where the user disconnects: funds are untouched
  assert.match(read("components/wallet/WalletSheet.tsx"), /data-disconnect-funds>Disconnecting only signs you out here: your funds stay in your wallets and accounts\./);
});

// ── B. never start what can't finish; offer back what didn't ─────────────────────────────────
const swapRoute = (refuel) => ({ starknetSigner: true, legs: [{ kind: "layerswap", network: "SOLANA_MAINNET", sourceToken: "USDC", destinationToken: "USDC", amount: 10, receive: 9.9, seconds: 60, ...(refuel ? { refuel } : {}) }, { kind: "avnu", sell: "0x1", buy: "0x2", sellSymbol: "USDC", buySymbol: "X", amount: "9900000", out: "1" }] });

test("B: the 22:26 run (new account, 0 STRK, swap last, no top-up) can't start; a top-up or STRK held lets it", () => {
  assert.equal(P.arrivalGasOk(swapRoute(null), 0n), false);
  assert.equal(P.arrivalGasOk(swapRoute(null), null), false); // unread balance counts as none
  assert.equal(P.arrivalGasOk(swapRoute({ amount: 10.152, symbol: "STRK" }), 0n), true);
  assert.equal(P.arrivalGasOk(swapRoute({ amount: 1, symbol: "ETH" }), 0n), false); // a top-up in another coin doesn't pay STRK fees
  assert.equal(P.arrivalGasOk(swapRoute(null), 2n * 10n ** 18n), true);
  assert.equal(P.arrivalGasOk({ starknetSigner: false, legs: [] }, 0n), true); // nothing signed on Starknet
  // the engine checks it on a fresh balance read BEFORE the first send, for every account that signs in the tab
  const eng = read("components/starknet/bridgeInEngine.ts");
  const go = eng.slice(eng.indexOf("  async function go() {"));
  const guard = go.indexOf("if (conn?.wallet.local && route.starknetSigner && !arrivalGasOk(route, 0n))");
  const refuse = go.indexOf("if (!arrivalGasOk(route, strk)) { setErr(NO_ARRIVAL_GAS); return; }");
  const firstSend = go.indexOf("setRun({ route, steps:");
  assert.ok(guard > 0 && refuse > guard && firstSend > refuse, "guard, then refusal, then the run starts");
  // and the routes offered to a new account put the ones bringing gas first
  assert.match(eng, /: auto \? gasFirst\(list, 0n\) : list/);
});

const S = "0x068a99b00d1cf0768d5d2b4d843fa0ce29a9d6546907f315f1e1757b055f408";
const USDC = U.BRIDGE_COINS[0].address;
const rec = (o = {}) => ({ starknet: S, sell: USDC, sellSymbol: "USDC", sellDecimals: 6, buy: "0x2", buySymbol: "STARKPAD", raw: "9946921", base: "0", sourceChain: "SOLANA_MAINNET", sourceKind: "solana", sourceAddress: "So1ana", at: Date.now(), ...o });
const felt = (a) => "0x" + BigInt(a).toString(16);

test("B: what waits is what THIS bridge delivered, never a coin already held", () => {
  const h = (raw) => new Map([[felt(USDC), raw]]);
  assert.equal(U.waitingFromRecords([rec()], S, h(9946921n))[0].raw, 9946921n);
  assert.equal(U.waitingFromRecords([rec({ base: "5000000" })], S, h(14946921n))[0].raw, 9946921n); // held 5 before
  assert.equal(U.waitingFromRecords([rec({ base: "5000000" })], S, h(5000000n)).length, 0); // swapped (or never came)
  assert.equal(U.waitingFromRecords([rec()], S, h(20000000n))[0].raw, 9946921n); // capped at what the bridge brought
  assert.equal(U.waitingFromRecords([rec()], "0x1234", h(9946921n)).length, 0); // another account
  const w = U.waitingFromRecords([rec()], S, h(9946921n))[0];
  assert.equal(w.sourceChain, "SOLANA_MAINNET");
  assert.equal(w.sourceAddress, "So1ana");
  assert.equal(U.waitingLine(w), "9.946921 USDC from your Solana bridge wasn't swapped into STARKPAD. It is safe in your Starknet account.");
});

test("B: records: one per account + coin, dropped when the swap lands, expired after 14 days, junk ignored", () => {
  let l = U.addArrival([], rec());
  l = U.addArrival(l, rec({ raw: "1" }));
  assert.equal(l.length, 1);
  assert.equal(l[0].raw, "1");
  assert.equal(U.dropArrival(l, S, USDC).length, 0);
  assert.equal(U.parseArrivals(JSON.stringify([rec({ at: Date.now() - U.ARRIVAL_TTL_MS - 1 })])).length, 0);
  assert.equal(U.parseArrivals("not json").length, 0);
  assert.equal(U.parseArrivals(JSON.stringify([{ starknet: S }])).length, 0);
  assert.equal(U.parseArrivals(JSON.stringify([rec()])).length, 1);
});

test("B: no record (a bridge from before records existed): a STARKPad account's USDC over $1 goes back to its own wallet", () => {
  const h = new Map([[felt(USDC), 9946921n]]);
  const src = { kind: "solana", address: "So1ana" };
  const f = U.waitingFallback(h, src, []);
  assert.equal(f.length, 1);
  assert.equal(f[0].sourceChain, "SOLANA_MAINNET");
  assert.equal(f[0].recorded, false);
  assert.equal(U.waitingFallback(h, null, []).length, 0, "only an account that knows its source wallet");
  assert.equal(U.waitingFallback(new Map([[felt(USDC), 999999n]]), src, []).length, 0, "under a dollar: no line");
  assert.equal(U.waitingFallback(h, src, U.waitingFromRecords([rec()], S, h)).length, 0, "never repeated");
  assert.equal(U.sourceNetFor("evm"), "BASE_MAINNET");
  for (const t of [U.waitingLine(f[0]), U.waitingLine(U.waitingFromRecords([rec()], S, h)[0])]) assert.doesNotMatch(t, /[–—]|\p{Extended_Pictographic}/u);
});

test("B: the finishes are the account's own: buy with it in the swap box, or the existing bridge out, prefilled", () => {
  const ui = read("components/starknet/UnfinishedBuy.tsx");
  assert.match(ui, /<BridgeOut initialNet=\{back\.sourceChain\} initialToken=\{back\.sell\} initialAmount=\{rawText\(back\.raw, back\.sellDecimals\)\} initialDest=\{back\.sourceAddress\}/);
  assert.doesNotMatch(ui, /fetch\(|postJson/, "no server call of its own");
  assert.match(read("components/starknet/SwapBox.tsx"), /\{token && <UnfinishedBuy onBuyWith=\{buyWith\} tokenAddress=\{token\.address\} \/>\}/);
  assert.match(read("components/starknet/BridgeTab.tsx"), /<UnfinishedBuy \/>/);
  const out = read("components/starknet/bridgeOutEngine.ts");
  assert.match(out, /if \(!initialDest && net\?\.type === "evm"/, "a prefilled destination is never replaced");
  const eng = read("components/starknet/bridgeInEngine.ts");
  assert.match(eng, /recordArrival\(\{ starknet: starknetTo, sell: l\.sell,/);
  assert.match(eng, /clearArrival\(starknetTo, l\.sell\);\s*step\(i, "done"\);/);
  assert.match(eng, /\} finally \{\s*endArrivalRun\(starknetTo\);/);
});

// ── C. fewer signatures, same safety ─────────────────────────────────────────────────────────
const evm = privateKeyToAccount("0x" + "11".repeat(32));
const evmSign = (m) => evm.signMessage({ message: m });
const solSecret = Uint8Array.from({ length: 32 }, (_, i) => i + 7);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (u) => { let n = 0n; for (const b of u) n = n * 256n + BigInt(b); let s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; } for (const b of u) { if (b) break; s = "1" + s; } return s; };
const solAddr = b58(ed25519.getPublicKey(solSecret));
const solSign = async (m) => "0x" + Buffer.from(ed25519.sign(new TextEncoder().encode(m), solSecret)).toString("hex");
const counted = (f) => { const c = { n: 0 }; return [c, async (m) => (c.n++, f(m))]; };

test("C: every open signs ONCE: a first open and a returning wallet (address on record)", async () => {
  const [c1, s1] = counted(solSign);
  const first = await V.unlockVirtualAccount("solana", solAddr, s1);
  assert.equal(c1.n, 1);
  assert.equal(first.matched, false);
  const [c2, s2] = counted(solSign);
  const again = await V.unlockVirtualAccount("solana", solAddr, s2, 2, first.address);
  assert.equal(c2.n, 1);
  assert.equal(again.matched, true);
  assert.equal(again.address, first.address);
  assert.equal(again.privateKey, first.privateKey);
  const [c3, s3] = counted(evmSign);
  const e = await V.unlockVirtualAccount("evm", evm.address, s3);
  const [c4, s4] = counted(evmSign);
  assert.equal((await V.unlockVirtualAccount("evm", evm.address, s4, 1, e.address)).address, e.address);
  assert.equal(c3.n + c4.n, 2);
});

test("C: a record the signature doesn't reproduce is refused (funds stay there); a wallet that signs differently never gets a deposit", async () => {
  const [c, s] = counted(solSign);
  await assert.rejects(V.unlockVirtualAccount("solana", solAddr, s, 2, "0x" + "12".repeat(32)), (e) => e instanceof V.UnstableSignatureError && /Your funds stay at your account 0x1212\.\.\.1212/.test(e.message));
  assert.equal(c.n, 1, "one signature, then refused: nothing opened at the other address");
  // non-deterministic (an MPC / randomized-k signer): its answer is the other valid form of the signature
  const known = await V.unlockVirtualAccount("evm", evm.address, evmSign);
  const sig = await evm.signMessage({ message: V.virtualMessage("evm", evm.address) });
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const r = sig.slice(2, 66), sv = BigInt("0x" + sig.slice(66, 130)), vv = parseInt(sig.slice(130), 16);
  const malleable = `0x${r}${(N - sv).toString(16).padStart(64, "0")}${(vv === 27 ? 28 : 27).toString(16)}`;
  await assert.rejects(V.unlockVirtualAccount("evm", evm.address, async () => malleable, 1, known.address), V.UnstableSignatureError);
  // first time (no record): it opens, unconfirmed, and the confirm before the first deposit catches it
  const fresh = await V.unlockVirtualAccount("evm", evm.address, async () => malleable);
  assert.equal(fresh.matched, false);
  await assert.rejects(V.confirmVirtualSignature("evm", evm.address, async () => sig, fresh.address), /signs the same message differently/);
  // the record is a public address only, read by kind + text generation + wallet; unconfirmed until a match or confirm
  const kn = read("lib/client/knownAccounts.ts");
  assert.match(kn, /const KNOWN_KEY = "starkpad:sn-account:known:v1";/);
  assert.match(kn, /m\[id\] = confirmed \? address : \{ a: address, c: 0 \};/);
  assert.doesNotMatch(kn, /privateKey|secret|sign\(/, "addresses only: no key, nothing signed here");
  assert.match(read("lib/client/virtualStarknet.ts"), /from "\.\/knownAccounts"/);
});

test("C: the arrival swap is one transaction (approval inside the multicall); notes say how many prompts", () => {
  const eng = read("components/starknet/bridgeInEngine.ts");
  assert.match(eng, /const sh = await executeStarknet\(conn!, plan\.calls\);/);
  const note = A.autoAccountNote("solana", "Phantom");
  assert.match(note, /one free signature that sends nothing; the very first time, one more confirms it before anything is sent to it/);
  assert.doesNotMatch(note, /twice/);
});

test("C: no Sign In With Solana: a connect is only a connect; the open is one plain signMessage on starkpad.fun", () => {
  const v = read("lib/client/virtualStarknet.ts");
  assert.match(v, /export const virtualAllowedHere = \(\) => typeof window !== "undefined" && isVirtualHost\(window\.location\.host\);/);
  assert.match(v, /if \(!virtualAllowedHere\(\)\) throw new Error\("Your STARKPad account opens only on starkpad\.fun\."\);/);
  assert.doesNotMatch(v, /solana:signIn|presigned|siwsMatches|signInSolana/);
  assert.match(v, /function lockNow\(\): void \{\s*stopSourceWatch\(\);\s*openedWith = null;/);
  assert.doesNotMatch(read("lib/starknet/virtualAccount.ts"), /siwsInput|siwsMatches|firstSignature/);
  const h = read("lib/client/hubSolana.ts");
  assert.doesNotMatch(h, /signIn|refused\(/);
  assert.match(h, /connectSol: \(w: FoundWallet\) => Promise<void>/);
  assert.match(h, /await connectStdWallet\("solana", w\.name\);/, "the store still records the connection");
  assert.match(read("components/starknet/bridgeInEngine.ts"), /const connectSol = connectSolana;/);
});

test("speed: a returning wallet's route is quoted for its account before it opens; sent only for the derived address", () => {
  const eng = read("components/starknet/bridgeInEngine.ts");
  assert.match(eng, /const quoteTo = starknetTo \|\| knownTo \|\| QUOTE_ONLY_TO;/);
  assert.match(eng, /quotedFor: quoteTo === QUOTE_ONLY_TO \? "" : quoteTo/);
  assert.match(eng, /if \(!route \|\| !chain \|\| !starknetTo \|\| route\.quotedFor !== starknetTo\) return;/);
  const kn = read("lib/client/knownAccounts.ts");
  assert.match(kn, /^import type \{ MessageGen, SourceKind \} from "@\/lib\/starknet\/virtualAccount";$/m, "types only: no crypto loaded by the panel");
  assert.equal((kn.match(/^import /gm) ?? []).length, 1);
});
