#!/usr/bin/env node
// SENDS ON ARC NEVER GO THROUGH dRPC. Measured 2026-09-16: its Arc endpoint accepts
// eth_sendRawTransaction, returns a hash, and never broadcasts. The relayer used to send
// through its READ transport, which the local environment points at dRPC.
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { isDrpcHost, safeArcBroadcastUrl } = await import("../lib/server/arcBroadcast.ts");

test("dRPC hosts are recognised in both of their domains", () => {
  assert.equal(isDrpcHost("https://lb.drpc.live/arc/KEY"), true);
  assert.equal(isDrpcHost("https://arc.drpc.org"), true);
  assert.equal(isDrpcHost("https://rpc.mainnet.arc.io"), false);
  assert.equal(isDrpcHost("https://notdrpc.live.example.com"), false);
  assert.equal(isDrpcHost("not a url"), false);
});

test("a dRPC broadcast URL is dropped rather than used", () => {
  assert.equal(safeArcBroadcastUrl("https://lb.drpc.live/arc/KEY"), undefined);
  assert.equal(safeArcBroadcastUrl(""), undefined);
  assert.equal(safeArcBroadcastUrl(undefined), undefined);
  assert.equal(safeArcBroadcastUrl(" https://rpc.mainnet.arc.io "), "https://rpc.mainnet.arc.io");
});

test("the relayer broadcasts through the send transport, never the read one", () => {
  const src = readFileSync(new URL("../lib/server/cctpRelayer.ts", import.meta.url), "utf8");
  assert.match(src, /createWalletClient\(\{ account: acct, chain: arcChain, transport: http\(arcBroadcastUrl\(\)/);
  assert.doesNotMatch(src, /createWalletClient\([^)]*arcRpcUrl\(\)/);
});

test("the RPC proxy's broadcast path goes through the same guard", () => {
  const src = readFileSync(new URL("../app/api/arc/rpc/route.ts", import.meta.url), "utf8");
  assert.match(src, /broadcastUrl: safeArcBroadcastUrl\(process\.env\.ARC_BROADCAST_RPC_URL\)/);
});
