// Tron gating: nothing Tron is offered unless a network is deployed AND has a well-formed pad;
// a deploy flips it on with NEXT_PUBLIC_TRON_{NILE,MAINNET}_PAD (and friends). Tron never
// enters CHAINS (every CHAINS consumer treats non-Move chains as EVM).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const d = await import("../lib/tron/deployments.ts");

const PAD = "TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a";

test("static config: both networks configured, nothing deployed", () => {
  assert.deepEqual(d.TRON_STATIC.map((c) => c.key), ["tron-nile", "tron-mainnet"]);
  for (const c of d.TRON_STATIC) {
    assert.equal(c.deployed, false);
    assert.equal(c.pad, "");
    assert.equal(d.tronLive(c), false);
    assert.equal(c.nativeDecimals, 6);
    assert.equal(c.tokenDecimals, 18);
    assert.equal(`0x${c.chainId.toString(16)}`, c.chainIdHex);
  }
  const [nile, main] = d.TRON_STATIC;
  assert.equal(nile.chainId, 3448148188);
  assert.equal(main.chainId, 728126428);
  assert.equal(main.mainnet, true);
  assert.equal(nile.fullHost, "https://nile.trongrid.io");
  assert.equal(main.wtrx, "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR");
});

test("not live when deployed is false, or when the pad is missing / malformed", () => {
  const base = d.TRON_STATIC[0];
  assert.equal(d.tronLive({ ...base, deployed: true, pad: "" }), false);
  assert.equal(d.tronLive({ ...base, deployed: true, pad: "TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaZ" }), false);
  assert.equal(d.tronLive({ ...base, deployed: false, pad: PAD }), false);
  assert.equal(d.tronLive({ ...base, deployed: true, pad: PAD }), true);
  assert.equal(d.tronLive(null), false);
});

test("env override flips a network on; malformed values are ignored", () => {
  const on = d.tronChainsFrom({ NEXT_PUBLIC_TRON_NILE_PAD: ` ${PAD} `, NEXT_PUBLIC_TRON_NILE_ROUTER: "TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq", NEXT_PUBLIC_TRON_NILE_BUNDLER: "0xdead", NEXT_PUBLIC_TRON_NILE_FROM_BLOCK: "6500000" });
  const [nile, main] = on;
  assert.equal(nile.pad, PAD);
  assert.equal(nile.deployed, true);
  assert.equal(d.tronLive(nile), true);
  assert.equal(nile.launchRouter, "TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq");
  assert.equal(nile.bundler, "", "a non-T-address is ignored");
  assert.equal(nile.fromBlock, 6_500_000);
  assert.equal(d.tronLive(main), false, "the other network stays off");
  const bad = d.tronChainsFrom({ NEXT_PUBLIC_TRON_MAINNET_PAD: "0x689abaeeed3f0bb3585773192e23224cac25dd41", NEXT_PUBLIC_TRON_MAINNET_FROM_BLOCK: "-1" });
  assert.equal(d.tronLive(bad[1]), false);
  assert.equal(bad[1].fromBlock, 0);
  const mainOn = d.tronChainsFrom({ NEXT_PUBLIC_TRON_MAINNET_PAD: PAD });
  assert.equal(d.tronLive(mainOn[1]), true);
  assert.equal(d.tronLive(mainOn[0]), false);
});

test("explorer links (Tronscan)", () => {
  const [nile, main] = d.TRON_STATIC;
  assert.equal(d.tronExplorerUrl(main, "address", PAD), `https://tronscan.org/#/address/${PAD}`);
  assert.equal(d.tronExplorerUrl(nile, "transaction", "ab"), "https://nile.tronscan.org/#/transaction/ab");
  assert.equal(d.tronExplorerUrl(nile, "token20", PAD), `https://nile.tronscan.org/#/token20/${PAD}`);
});

test("lib/chains re-exports the Tron surface and keeps Tron out of CHAINS", async () => {
  const chains = await import("../lib/chains.ts");
  assert.equal(chains.tronChain("tron-nile")?.key, "tron-nile");
  assert.equal(chains.tronChain("tron-mainnet")?.network, "mainnet");
  assert.equal(chains.tronChain("nope"), undefined);
  assert.equal(chains.TRON_CHAINS.length, 2);
  // Unset env in the test process: nothing live.
  if (!process.env.NEXT_PUBLIC_TRON_NILE_PAD && !process.env.NEXT_PUBLIC_TRON_MAINNET_PAD) assert.equal(chains.TRON_LIVE.length, 0);
  assert.equal(chains.CHAINS.some((c) => String(c.key).startsWith("tron")), false);
  assert.equal(typeof chains.tronLive, "function");
  assert.equal(typeof chains.tronExplorerUrl, "function");
});
