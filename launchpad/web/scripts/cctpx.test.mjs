// lib/cctpx.ts: the call builders every Circle CCTP path uses (Uni stocks, $UNIPAD, launched tokens). The encodings
// must match the live mainnet CrossChainTokenService (selectors checked there 2026-09-27 / 2026-11-03).
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));

test("cctpx: register, deploy and transfer calls hit the service with the live selectors", async () => {
  const m = await import("../lib/cctpx.ts");
  const token = "0xc2FFBCFB814163d7E237d93449E32a04f6AB6c5C";
  const me = "0xa6274c9b22C127143B201294EDdc51C344444444";
  const r = m.registerCall(token);
  assert.equal(r.to, m.CCTS);
  assert.equal(r.data.slice(0, 10), "0x9591cc6d"); // registerOwnerlessToken(address)
  assert.equal(r.value, 0n);
  const d = m.deployRemoteCall(token, 6, "0x01", 95_205_000_000_000_000n, me);
  assert.equal(d.data.slice(0, 10), "0xfaf2dc5e"); // deployRemoteOwnerlessToken(address,uint32,(bytes,address))
  assert.equal(d.value, 95_205_000_000_000_000n);
  assert.throws(() => m.deployRemoteCall(token, 6, "0x", 1n, me));
  assert.throws(() => m.deployRemoteCall(token, 6, "0x01", 0n, me));
  const id = "0x23eae00da554c1102e31cadbdccaa1091c8c893187c42f2a433635a6f638dfe0";
  const t = m.transferCall({ tokenId: id, amount: 10n ** 18n, destinationDomain: 6, recipient: me, signedQuote: "0x01", fee: 5n, refundTo: me });
  assert.equal(t.value, 5n);
  // the recipient goes in as 20 packed bytes, never an ABI-padded word
  assert.ok(t.data.toLowerCase().includes(me.slice(2).toLowerCase()));
  assert.throws(() => m.transferCall({ tokenId: id, amount: 0n, destinationDomain: 6, recipient: me, signedQuote: "0x01", fee: 0n, refundTo: me }));
  assert.throws(() => m.transferCall({ tokenId: "0x12", amount: 1n, destinationDomain: 6, recipient: me, signedQuote: "0x01", fee: 0n, refundTo: me }));
});

test("cctpx: only UniPad's own lanes are quoted; the default chains are OP, Base and Arbitrum", async () => {
  const m = await import("../lib/cctpx.ts");
  assert.ok(m.isQuoteDomain(26) && m.isQuoteDomain(6) && m.isQuoteDomain(0));
  assert.ok(!m.isQuoteDomain(5) && !m.isQuoteDomain(99));
  assert.deepEqual([...m.DEFAULT_DOMAINS].map((x) => m.destinationOf(x).name), ["OP Mainnet", "Base", "Arbitrum"]);
  const deploy = JSON.parse(m.quoteBody("deploy"));
  assert.equal(deploy.requests[0].params.msgType, "DeployTokenMessage");
  const fwd = JSON.parse(m.quoteBody("transfer", { amount: 7n, forwardTo: "0xa6274c9b22C127143B201294EDdc51C344444444" }));
  assert.equal(fwd.amount, "7");
  assert.equal(fwd.requests[0].type, "FORWARD");
});
