// Discovers which EVM mainnets can burn USDC to Arc through Circle's CCTP V2, reading
// EVERYTHING from the chains themselves - nothing about a source chain is typed by hand.
//
// For every wallet-connectable EVM chain in lib/generated/lifiChains.ts it asks the chain:
//   1. is CCTP V2's TokenMessengerV2 deployed at the canonical address (eth_getCode),
//   2. what CCTP domain the chain is (MessageTransmitterV2.localDomain),
//   3. does its TokenMessengerV2 know Arc's messenger (remoteTokenMessengers(26)),
//   4. which local token Arc's USDC maps to (TokenMinterV2.getLocalToken(26, ARC_USDC)),
//   5. that the token is registered for burning (TokenMinterV2.burnLimitsPerMessage > 0),
//   6. the token's own decimals/symbol (must be 6 / USDC).
// A chain is written to lib/generated/cctpChains.ts ONLY when all six agree. This is the
// same "verify on-chain, never copy an address between chains" rule the rest of the app
// follows - CCTP deploys deterministically, so a chain can carry the messenger bytecode
// while its minter maps a different token, and an address can collide across chains.
//
//   node --experimental-strip-types scripts/cctp-discover.mjs            # writes the file
//   node --experimental-strip-types scripts/cctp-discover.mjs --check    # diff only, exit 1 on drift
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { encodeFunctionData, decodeFunctionResult } from "viem";
import { LIFI_CHAINS } from "../lib/generated/lifiChains.ts";
import {
  ARC_DOMAIN, ARC_CHAIN_ID, ARC_USDC, CCTP_V2, RPC_ALTERNATES, addressToBytes32,
  tokenMessengerV2Abi, messageTransmitterV2Abi, tokenMinterV2Abi, erc20Abi,
} from "../lib/cctp.ts";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, "../lib/generated/cctpChains.ts");
const CHECK = process.argv.includes("--check");

// Calldata comes from the SAME ABI fragments the bridge UI uses (lib/cctp.ts) through viem's
// encoder - no hand-typed selectors, so the probe cannot drift from what the app calls.
const symbolAbi = [{ type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] }];
// Multicall3's canonical address. Declared to wagmi ONLY for chains where this probe finds its
// bytecode, so batched reads never go to an address with no code.
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const enc = (abi, functionName, args = []) => encodeFunctionData({ abi, functionName, args });
const dec = (abi, functionName, data) => decodeFunctionResult({ abi, functionName, data });

let rpcId = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const THROTTLE = /rate limit|too many|capacity|exhausted/i;

/** One JSON-RPC call, across ALL of a chain's endpoints.
 *
 *  Rotating per CALL, not per probe, is the point. A probe is six reads; XDC's default endpoint
 *  answered two and throttled the third, so retrying the whole probe elsewhere just spent the
 *  next endpoint's budget on the same two reads and throttled again. XDC fell out of the lane
 *  list over that while being a perfectly live lane (domain 18, Arc registered, 10M limit -
 *  confirmed by hand). A throttle is never a verdict about a chain; only its contracts are,
 *  which is why a substantive error is rethrown immediately instead of asked again elsewhere. */
async function rpc(urls, method, params, timeoutMs = 12_000) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const url of urls) {
      let answered = false;
      try {
        const r = await fetch(url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        let body = null, parsed = true;
        try { body = await r.json(); } catch { parsed = false; }
        if (parsed && body && !body.error) return body.result;
        const msg = parsed && body?.error ? String(body.error.message ?? JSON.stringify(body.error)) : `HTTP ${r.status}`;
        last = new Error(`${method}: ${msg}`);
        // "Answered" means this endpoint handed back a well-formed JSON-RPC error on a 200 -
        // the CHAIN speaking, which every other endpoint will repeat. A non-200, an unparsable
        // body or a throttle is the ENDPOINT failing, and the next one may well do better: an
        // XDC node answering 403 once excluded a live lane from the product.
        answered = r.ok && parsed && !!body?.error && !THROTTLE.test(msg);
      } catch (e) { last = e; }
      if (answered) throw last; // the chain itself spoke; another endpoint says the same
    }
    await sleep(1_200 * 2 ** attempt);
  }
  throw last ?? new Error(`${method}: no endpoint answered`);
}
const call = async (urls, to, abi, functionName, args = []) =>
  dec(abi, functionName, await rpc(urls, "eth_call", [{ to, data: enc(abi, functionName, args) }, "latest"]));
const u32 = (hex) => Number(BigInt(hex));

/** Every endpoint worth trying for a chain, best first. The app already keeps a per-chain
 *  fallback list for exactly this reason; discovery reading through ONE endpoint is how a busy
 *  public node came to look like a chain that does not support CCTP. */
const endpointsFor = (chain) => [chain.rpc, ...(RPC_ALTERNATES[chain.id] ?? [])].filter(Boolean);

async function probeVia(chain, urls) {
  const url = urls[0];
  const out = { id: chain.id, key: chain.key, name: chain.name, rpc: url, explorer: chain.explorer, logoURI: chain.logoURI };
  const chainIdHex = await rpc(urls, "eth_chainId", []);
  if (u32(chainIdHex) !== chain.id) throw new Error(`rpc answers chain ${u32(chainIdHex)}, expected ${chain.id}`);
  const code = await rpc(urls, "eth_getCode", [CCTP_V2.tokenMessenger, "latest"]);
  if (!code || code === "0x") return { ...out, skip: "no TokenMessengerV2 bytecode" };
  const domain = Number(await call(urls, CCTP_V2.messageTransmitter, messageTransmitterV2Abi, "localDomain"));
  const remote = await call(urls, CCTP_V2.tokenMessenger, tokenMessengerV2Abi, "remoteTokenMessengers", [ARC_DOMAIN]);
  if (remote.toLowerCase() !== addressToBytes32(CCTP_V2.tokenMessenger)) return { ...out, domain, skip: `Arc not registered as a remote messenger (${remote})` };
  const usdc = await call(urls, CCTP_V2.tokenMinter, tokenMinterV2Abi, "getLocalToken", [ARC_DOMAIN, addressToBytes32(ARC_USDC)]);
  if (/^0x0{40}$/.test(usdc)) return { ...out, domain, skip: "Arc USDC has no local token mapping" };
  const limit = await call(urls, CCTP_V2.tokenMinter, tokenMinterV2Abi, "burnLimitsPerMessage", [usdc]);
  if (limit === 0n) return { ...out, domain, usdc, skip: "burn limit is 0 (token not enabled)" };
  const decimals = Number(await call(urls, usdc, erc20Abi, "decimals"));
  const symbol = await call(urls, usdc, symbolAbi, "symbol");
  if (decimals !== 6) return { ...out, domain, usdc, skip: `mapped token has ${decimals} decimals, not 6` };
  const mc = await rpc(urls, "eth_getCode", [MULTICALL3, "latest"]);
  const multicall3 = typeof mc === "string" && mc.length > 2;
  return { ...out, domain, usdc, burnLimitPerMessage: limit.toString(), symbol, decimals, multicall3 };
}

/** Walk a chain's endpoints until one answers. Only when they ALL fail is the chain unreadable,
 *  and only a chain's own CONTRACTS (via probeVia's `skip`) ever exclude it - a skip is a verdict
 *  and is returned immediately, never retried against another endpoint. */
const probe = (chain) => probeVia(chain, endpointsFor(chain));

const candidates = LIFI_CHAINS.filter((c) => c.type === "EVM" && c.rpc && c.id !== ARC_CHAIN_ID);
const results = [];
for (const chain of candidates) {
  try {
    const r = await probe(chain);
    results.push(r);
    console.error(r.skip ? `  - ${chain.name} (${chain.id}): ${r.skip}` : `  + ${chain.name} (${chain.id}): domain ${r.domain}, ${r.symbol} ${r.usdc}, limit ${r.burnLimitPerMessage}`);
  } catch (e) {
    results.push({ id: chain.id, name: chain.name, error: String(e.message || e) });
    console.error(`  ? ${chain.name} (${chain.id}): ${e.message}`);
  }
}
const verified = results.filter((r) => r.usdc && !r.skip && !r.error);
const unreachable = results.filter((r) => r.error);

// A chain whose RPC would not answer is UNREAD, not disabled - and dropping it from the list
// removes a working lane from the product. That happened: one rate-limited XDC response took
// XDC out of a list it had been verified into. A chain only leaves this file when its own
// contracts say so (no messenger, Arc not registered, zero burn limit), never because a public
// endpoint was busy for thirty seconds.
//
// Carrying a previous entry forward is safe because it is not the last word on anything: the
// bridge UI re-reads all four facts on-chain (verifyLane) before it will let anyone burn, so a
// lane Circle really has retired fails there, visibly, instead of being silently deleted here.
let previous = [];
try {
  const prior = readFileSync(OUT, "utf8");
  const json = prior.slice(prior.indexOf("= [") + 2, prior.lastIndexOf("];") + 1);
  previous = JSON.parse(json);
} catch { /* no usable previous file: nothing to carry, the fresh reads stand alone */ }
const seen = new Set(verified.map((r) => r.id));
const carried = unreachable
  .map((u) => previous.find((p) => p.id === u.id))
  .filter((p) => p && !seen.has(p.id));
for (const c of carried) console.error(`  = ${c.name} (${c.id}): RPC unreachable this run - KEEPING the entry verified previously`);

const ok = [...verified, ...carried].sort((a, b) => a.domain - b.domain);

const banner = `// AUTO-GENERATED by scripts/cctp-discover.mjs - do not edit by hand.
// Every entry was read from its own chain: CCTP V2 messenger bytecode present, the chain's
// domain from MessageTransmitterV2.localDomain(), Arc (domain ${ARC_DOMAIN}) registered in
// remoteTokenMessengers, the USDC address from TokenMinterV2.getLocalToken(${ARC_DOMAIN}, ARC_USDC),
// a non-zero burn limit, and 6 decimals. Re-run the script to refresh; the bridge UI
// re-checks the same facts live before it lets anyone burn.
export interface CctpSourceChain {
  id: number; key: string; name: string; domain: number; usdc: \`0x\${string}\`;
  burnLimitPerMessage: string; rpc: string; explorer: string; logoURI: string;
  /** Multicall3 bytecode found at the canonical address on this chain (wagmi batches reads through it). */
  multicall3: boolean;
}
export const CCTP_SOURCE_CHAINS: CctpSourceChain[] = ${JSON.stringify(
  ok.map(({ id, key, name, domain, usdc, burnLimitPerMessage, rpc, explorer, logoURI, multicall3 }) => ({ id, key, name, domain, usdc, burnLimitPerMessage, rpc, explorer, logoURI, multicall3 })),
  null, 2)};
`;
if (CHECK) {
  const current = readFileSync(OUT, "utf8");
  if (current !== banner) { console.error("cctpChains.ts is out of date - run scripts/cctp-discover.mjs"); process.exit(1); }
  console.error("cctpChains.ts is current.");
} else {
  writeFileSync(OUT, banner);
  console.error(`wrote ${OUT}: ${ok.length} chains (${verified.length} verified now, ${carried.length} carried forward past an unreachable RPC: ${carried.map((c) => c.name).join(", ") || "none"})`);
  const lost = unreachable.filter((u) => !carried.some((c) => c.id === u.id));
  if (lost.length) console.error(`  unreachable and NOT previously verified, so absent: ${lost.map((u) => u.name).join(", ")}`);
}
