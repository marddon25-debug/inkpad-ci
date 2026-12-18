#!/usr/bin/env node
/**
 * RECORD ONE REAL RUN OF `web/lib/server/backing.ts` SO `prove-tax-row.mjs` CAN REPLAY IT.
 *
 *   ~/.foundry/bin/anvil --fork-url https://bsc-mainnet.public.blastapi.io \
 *       --fork-block-number <head-2000> --port 8681 --silent &
 *   FORK_RPC=http://127.0.0.1:8681 node script/record-backing.mjs
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────────────────
 * Section 10 of `prove-tax-row.mjs` used to render `DividendPicker` against `BSC_LIVE`, a
 * literal payload pasted in by hand and described as "the literal output of
 * lib/server/backing.ts". It was not the output of anything - it was a copy, and a copy does
 * not fail when the thing it copied changes. Deleting `payV3` from
 * `BACKING_VENUES["bsc-mainnet"]` - restoring the v2-only payable model, the exact mutation a
 * report claimed had been killed - left that proof at 643 passed, 0 failed. 1,685 lines of
 * producer had no coverage at all.
 *
 * The producer talks to a chain, and the proof must not. So the transport is recorded here,
 * once, and replayed there. `backing.ts` reaches the chain through EXACTLY ONE call shape -
 * `publicClient.readContract({ address: MULTICALL3, functionName: "aggregate3" })`, in
 * `runProbes` and `readMany` - so the cassette is a map from the hash of one `aggregate3`
 * argument list to that call's results. Nothing else is stubbed: the chain config, the asset
 * list, the batching, the retry policy, the banding, the gate and the route strings are all
 * the app's own code running for real.
 *
 * Re-record when the payout list, the venue table or the probe sizes change. The block is
 * pinned in the fixture so a reader can tell what it is a picture of.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "../../web");
const OUT = path.join(HERE, "fixtures", "backing-bsc-mainnet.json");
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8681";
const CHAIN = "bsc-mainnet";
const SIZE = "0.05";

const require = createRequire(path.join(WEB, "package.json"));
const { transform } = require("sucrase");
require("pirates").addHook(
  (code, filePath) =>
    transform(code, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", filePath }).code,
  { exts: [".ts", ".tsx", ".js", ".jsx"], ignoreNodeModules: true },
);
const Module = require("node:module");
const tsconfig = require(path.join(WEB, "tsconfig.json"));
const alias = tsconfig.compilerOptions?.paths?.["@/*"]?.[0] ?? "./*";
const aliasRoot = path.resolve(WEB, alias.replace(/\/\*$/, ""));
const resolveFn = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return resolveFn.call(this, req.startsWith("@/") ? path.join(aliasRoot, req.slice(2)) : req, ...rest);
};
const load = Module._load;
Module._load = function (req, ...rest) {
  return req === "server-only" ? {} : load.call(this, req, ...rest);
};

const { createPublicClient, http } = require("viem");
const live = createPublicClient({ transport: http(RPC) });

// ── the tape ─────────────────────────────────────────────────────────────────────────
// Keyed on the aggregate3 argument list, which is what makes a replay deterministic: the same
// batch of calls always asks the same question.
const tape = {};
const keyOf = (args) =>
  createHash("sha256")
    .update(JSON.stringify(args, (_, v) => (typeof v === "bigint" ? v.toString() : v)))
    .digest("hex")
    .slice(0, 32);

const recording = {
  async readContract(req) {
    const k = keyOf(req.args);
    const res = await live.readContract(req);
    tape[k] = res.map((r) => ({ success: r.success, returnData: r.returnData }));
    return res;
  },
};

// PATCH THE TRANSPORT, NOT THE PRODUCER. The real `clientsFor` still supplies the chain
// config, the base asset and its decimals; only `publicClient` is swapped.
const clientPath = require.resolve(path.join(WEB, "lib/server/client.ts"));
const realClient = require(clientPath);
require.cache[clientPath].exports = {
  ...realClient,
  clientsFor: (k) => ({ ...realClient.clientsFor(k), publicClient: recording }),
};

const { backingFor } = require(path.join(WEB, "lib/server/backing.ts"));

const block = await live.getBlockNumber();
const chainId = await live.getChainId();
if (chainId !== 56) {
  console.error(`${RPC} is chain ${chainId}, not 56 - refusing to record a BNB Chain fixture from it`);
  process.exit(1);
}

const t0 = Date.now();
const result = await backingFor(CHAIN, SIZE);
console.log(`priced ${result.assets.length} assets in ${Date.now() - t0}ms over ${Object.keys(tape).length} multicalls`);

mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(
  OUT,
  JSON.stringify(
    {
      _: "Recorded aggregate3 traffic for lib/server/backing.ts. Regenerate with contracts/script/record-backing.mjs.",
      chain: CHAIN,
      sizeBase: SIZE,
      block: block.toString(),
      recordedAt: new Date().toISOString(),
      calls: tape,
    },
    null,
    0,
  ),
);
console.log(`wrote ${OUT}`);
for (const a of result.assets.slice(0, 6)) console.log(`  ${a.symbol.padEnd(8)} ${a.band.padEnd(12)} ${a.route ?? ""}`);
