// Automatic STARKPad account for cross-chain buys (lib/starknet/autoAccount.ts, owner 2026-12-09): a payer with an
// EVM or Solana wallet and NO Starknet wallet buys without installing one; Buy opens their signature-derived STARKPad
// account, the route is quoted again for it and sent only if it still gives 99% of what was shown. On by default, a
// build-time kill switch, never displacing a Starknet wallet, Solana on the generation-2 text (no Phantom alert).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./alias-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const A = await import("../lib/starknet/autoAccount.ts");
const V = await import("../lib/starknet/virtualAccount.ts");

const base = { on: true, hasStarknetWallet: false, hostAllowed: true, chainKind: "evm", evmAddress: "0x" + "ab".repeat(20), solanaAddress: null };

test("on by default; NEXT_PUBLIC_STARKNET_AUTO_ACCOUNT=0 is the only off switch", () => {
  assert.equal(A.STARKNET_AUTO_ACCOUNT, process.env.NEXT_PUBLIC_STARKNET_AUTO_ACCOUNT !== "0");
  assert.match(read("lib/starknet/autoAccount.ts"), /process\.env\.NEXT_PUBLIC_STARKNET_AUTO_ACCOUNT !== "0"/);
  assert.equal(A.autoAccountKind({ ...base, on: false }), null);
});

test("chosen only with no Starknet wallet, on an allowed host, for the wallet that pays", () => {
  assert.equal(A.autoAccountKind(base), "evm");
  assert.equal(A.autoAccountKind({ ...base, chainKind: "solana", evmAddress: null, solanaAddress: "So1" }), "solana");
  // a connected or remembered Starknet wallet keeps today's behaviour
  assert.equal(A.autoAccountKind({ ...base, hasStarknetWallet: true }), null);
  // any other host never asks for the signature
  assert.equal(A.autoAccountKind({ ...base, hostAllowed: false }), null);
  // the paying wallet isn't connected yet, or a deposit-address chain
  assert.equal(A.autoAccountKind({ ...base, evmAddress: null }), null);
  assert.equal(A.autoAccountKind({ ...base, chainKind: "solana", solanaAddress: null }), null);
  assert.equal(A.autoAccountKind({ ...base, chainKind: "deposit" }), null);
  // paying from EVM with only Phantom connected: not the Solana account (it must be the wallet that pays)
  assert.equal(A.autoAccountKind({ ...base, evmAddress: null, solanaAddress: "So1" }), null);
});

test("the re-quote for the new account is sent only at >= 99% of what was shown", () => {
  assert.equal(A.requoteAcceptable("1000000", "1000000"), true);
  assert.equal(A.requoteAcceptable("1000000", "990000"), true);
  assert.equal(A.requoteAcceptable("1000000", "989999"), false);
  assert.equal(A.requoteAcceptable(1000n, 2000n), true);
  assert.equal(A.requoteAcceptable("0", "5"), false);
  assert.equal(A.requoteAcceptable("1000", "0"), false);
  assert.equal(A.requoteAcceptable("x", "5"), false);
});

test("the note says what happens and uses no emoji or em dash", () => {
  const n = A.autoAccountNote("solana", "Phantom");
  assert.match(n, /No Starknet wallet needed/);
  assert.match(n, /Phantom/);
  assert.match(n, /sends nothing/);
  for (const t of [n, A.autoAccountNote("evm"), A.AUTO_PRICE_MOVED]) {
    assert.doesNotMatch(t, /[–—]/);
    assert.doesNotMatch(t, /\p{Extended_Pictographic}/u);
  }
});

test("Solana opens on the generation-2 text (no Issued At: no Phantom stale-request alert)", () => {
  assert.equal(V.defaultGen("solana"), 2);
  assert.doesNotMatch(V.virtualMessage("solana", "11111111111111111111111111111111", V.VIRTUAL_DOMAIN, 2), /Issued At/);
  // the buy flow passes no `earlier`, so the default generation is used
  const eng = read("components/starknet/bridgeInEngine.ts");
  assert.match(eng, /unlockVirtualStarknet\(auto, \{ signer \}\)/);
  assert.doesNotMatch(eng, /earlier: true/);
});

test("engine: Buy opens the account, re-quotes for it, sends only within tolerance; a Starknet wallet wins", () => {
  const eng = read("components/starknet/bridgeInEngine.ts");
  assert.match(eng, /autoAccountKind\(\{ hasStarknetWallet: !!conn \|\| remembered, hostAllowed: hostOk,/);
  assert.match(eng, /hasStarknetSigner: !!conn \|\| !!auto/);
  assert.match(eng, /: auto \? gasFirst\(list, 0n\) : list/); // the route shown is one a new account can finish
  assert.match(eng, /&& !conn && !auto;/); // needsSn: no "connect a Starknet wallet" when the account opens itself
  assert.match(eng, /if \(!requoteAcceptable\(p\.receive, route\.receive\)\) \{ setErr\(AUTO_PRICE_MOVED\); return; \}/);
  assert.match(eng, /route\.quotedFor !== starknetTo\) return;\n    pendingAuto\.current = null;/);
  // the existing pre-send gas check still runs for the opened account (it is a local account)
  assert.match(eng, /if \(conn\?\.wallet\.local && route\.starknetSigner && !arrivalGasOk\(route, 0n\)\)/);
  const ui = read("components/starknet/BridgeAny.tsx");
  assert.match(ui, /onClick=\{!starknetTo && auto \? openAndBuy : go\}/);
  assert.match(ui, /data-auto-account-note/);
});

test("the key never leaves the tab: no fetch or storage of the signature or key in the unlock path", () => {
  const v = read("lib/client/virtualStarknet.ts");
  assert.match(v, /const s = o\.signer \?\? \(kind === "evm" \? await evmSigner\(\) : await solanaSigner\(\)\);/);
  const unlock = v.slice(v.indexOf("export async function unlockVirtualStarknet"), v.indexOf("export async function restoreVirtualStarknet"));
  assert.doesNotMatch(unlock, /fetch\(|localStorage|postJson/);
  assert.match(v, /virtualAllowedHere\(\)\) throw new Error\("Your STARKPad account opens only on starkpad\.fun\."\)/);
});
