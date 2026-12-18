#!/usr/bin/env node
// STARKPad stocks fast lane (design S): the exact calls the OWNER signs to declare and deploy StockEscrow on Starknet.
// Prints and writes a plan. Sends nothing, holds no key, reads no key file.
//
//   node script/stockroute/sn-escrow-plan.mjs --plan script/stockroute/out/sn-plan.json \
//        --deployer <OWNER Starknet account that signs the deploy> \
//        --owner <addr> --guardian <addr> --pauser <addr> --fee-recipient <addr> --sweep-recipient <addr> \
//        [--tickers SPY,NVDA,...]   default: every 18-decimal ticker of the route B plan (never S-USDG)
//        [--fee-bps 50] [--holder-fee-bps 25] [--holder-min 2500000] [--max-order-usdc 1000]
//        [--salt <hex>] [--class-hash <hex>] [--offline] [--out script/stockroute/out/sn-escrow-plan.json]
//
// What it does before printing anything to sign:
//   1. Repeats the constructor's own argument checks (roles distinct, fee <= 1%, caps within bounds, 1..32 tokens,
//      no duplicate token or router), so a plan that would revert at deploy is refused here.
//   2. Unless --offline: READS on Starknet everything the constructor reads (mailbox domain and default hook, USDC's
//      decimals (6), the ISM's class, owner, validators and threshold, and per token: class, owner, ISM, mailbox,
//      router for domain 4663, decimals), plus what the escrow wires for ever without reading it: the zero-fee hook's
//      properties (protocol fee 0, max protocol fee 0, owner 0: nobody can ever make it charge) and $STARKPAD's
//      decimals (18: --holder-min is scaled by 1e18), and on Robinhood `routeOf(token)` for each ticker. A value that
//      could not be read REFUSES the plan: it is never assumed. With --offline the plan says in so many words that
//      nothing was read.
//   3. Computes the class hash from the Scarb build (contracts/starknet/stock_escrow/target/dev) unless --class-hash
//      is given, and from it the escrow's address (UDC, unique: only --deployer can take it).
// The escrow has no upgrade and no token listing: the token set printed here is the set for the life of the contract.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
const require = createRequire(new URL("../../../web/package.json", import.meta.url));
const { hash } = require("starknet");
const { createPublicClient, http, parseAbi, getAddress } = require("viem");

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, arr) => (x.startsWith("--") ? [...a, [x.slice(2), arr[i + 1] === undefined || arr[i + 1].startsWith("--") ? true : arr[i + 1]]] : a), []));
const need = ["plan", "deployer", "owner", "guardian", "pauser", "fee-recipient", "sweep-recipient"];
if (need.some((k) => typeof args[k] !== "string")) {
  console.error(`usage: --plan <sn-plan.json> --deployer <addr> --owner <addr> --guardian <addr> --pauser <addr> --fee-recipient <addr> --sweep-recipient <addr>\n       [--tickers A,B] [--fee-bps 50] [--holder-fee-bps 25] [--holder-min 2500000] [--max-order-usdc 1000] [--salt <hex>] [--class-hash <hex>] [--offline] [--out <file>]`);
  process.exit(1);
}
const refuse = (m) => { console.error(`REFUSED: ${m}\nNothing was written.`); process.exit(1); };
const CONTRACTS = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const PKG = `${CONTRACTS}/starknet/stock_escrow`;

// ── Starknet mainnet constants (the same as sn-deploy-plan.mjs; re-read below unless --offline) ──
const SN = {
  udc: "0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125",
  mailbox: "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8",
  strk: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
  usdc: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb",
  starkpad: "0x39db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779",
  cls: {
    messageIdMultisig: "0x46d251c80927a20d2967b0b6923ee642355c8f596ce8f9e62e910d8b972a639",
    synthetic: "0x030e4a76333c45038320b6dcd0e2327eec72983de6e16513152d97277290dc7d",
  },
  domain: 358974494,
};
const RH_DOMAIN = 4663;
const RH_VALIDATORS = ["0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", "0xa2adc5fb1ecdbb65a4ffdc92a6fb6210a5181eee", "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03", "0xc9ec22da8648563a42882dfe3dcfc004e2d1e842"];
const LIMITS = { maxFeeBps: 100, minOrder: 1_000_000n, hardMaxOrder: 25_000_000_000n, maxTokens: 32 };

const n = (x) => BigInt(x);
const felt = (x) => "0x" + n(x).toString(16);
const u256 = (x) => [felt(n(x) & ((1n << 128n) - 1n)), felt(n(x) >> 128n)];
const isFelt = (x) => { try { const v = n(x); return v > 0n && v < (1n << 251n); } catch { return false; } };

// ── arguments ──
const plan = JSON.parse(readFileSync(args.plan, "utf8"));
if (!plan || typeof plan.snRhIsm !== "string" || typeof plan.zeroFeeHook !== "string" || typeof plan.route !== "string" || !Array.isArray(plan.items)) refuse(`${args.plan} is not a route B plan (sn-deploy-plan.mjs output)`);
const roles = { owner: args.owner, guardian: args.guardian, pauser: args.pauser };
for (const [k, v] of Object.entries({ deployer: args.deployer, ...roles, "fee-recipient": args["fee-recipient"], "sweep-recipient": args["sweep-recipient"] })) if (!isFelt(v)) refuse(`--${k} is not a Starknet address`);
if (new Set(Object.values(roles).map((x) => n(x))).size !== 3) refuse("owner, guardian and pauser must be three different addresses (the constructor requires it)");
const feeBps = Number(args["fee-bps"] ?? 50);
const holderFeeBps = Number(args["holder-fee-bps"] ?? 25);
if (!Number.isInteger(feeBps) || !Number.isInteger(holderFeeBps) || holderFeeBps < 0 || holderFeeBps > feeBps || feeBps > LIMITS.maxFeeBps) refuse(`fees must satisfy 0 <= holder (${holderFeeBps}) <= standard (${feeBps}) <= ${LIMITS.maxFeeBps} bps`);
if (!/^\d+$/.test(String(args["holder-min"] ?? "2500000"))) refuse("--holder-min is a whole number of $STARKPAD");
const holderMin = n(args["holder-min"] ?? "2500000") * 10n ** 18n;
if (holderMin === 0n) refuse("--holder-min must be above 0");
if (!/^\d+$/.test(String(args["max-order-usdc"] ?? "1000"))) refuse("--max-order-usdc is a whole number of USDC");
const maxOrder = n(args["max-order-usdc"] ?? "1000") * 1_000_000n;
if (maxOrder < LIMITS.minOrder || maxOrder > LIMITS.hardMaxOrder) refuse("--max-order-usdc must be between 1 and 25000");

const stockItems = plan.items.filter((x) => x.ticker && x.ticker !== "USDG");
const wanted = typeof args.tickers === "string" ? args.tickers.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) : stockItems.map((x) => x.ticker);
const tokens = wanted.map((t) => {
  if (t === "USDG") refuse("S-USDG is never an escrow token (the escrow trades stocks against Starknet USDC)");
  const it = stockItems.find((x) => x.ticker === t);
  if (!it) refuse(`ticker ${t} is not in ${args.plan}`);
  return { ticker: t, token: felt(it.address), router: getAddress(it.router), rhToken: getAddress(it.token) };
});
if (tokens.length < 1 || tokens.length > LIMITS.maxTokens) refuse(`1 to ${LIMITS.maxTokens} tokens, got ${tokens.length}`);
if (new Set(tokens.map((t) => n(t.token))).size !== tokens.length) refuse("a token is named twice");
if (new Set(tokens.map((t) => n(t.router))).size !== tokens.length) refuse("two tokens name one Robinhood router");
if (n(plan.zeroFeeHook) === 0n || n(plan.snRhIsm) === 0n) refuse("the route B plan has no ISM or hook address");

// ── class hash: from --class-hash, else from the Scarb build ──
let classHash = null, classSource = null, compiledClassHash = null;
if (typeof args["class-hash"] === "string") {
  classHash = felt(args["class-hash"]);
  classSource = "--class-hash (not computed here)";
} else {
  const sierra = `${PKG}/target/dev/stock_escrow_StockEscrow.contract_class.json`;
  const casm = `${PKG}/target/dev/stock_escrow_StockEscrow.compiled_contract_class.json`;
  if (!existsSync(sierra)) refuse(`no build at ${sierra}.\nRun:  cd ${PKG} && scarb build   (or pass --class-hash <hash of the declared class>)`);
  classHash = felt(hash.computeContractClassHash(JSON.parse(readFileSync(sierra, "utf8"))));
  classSource = sierra;
  if (existsSync(casm)) { try { compiledClassHash = felt(hash.computeCompiledClassHash(JSON.parse(readFileSync(casm, "utf8")))); } catch { compiledClassHash = null; } }
}

// ── read what the constructor will read ──
const SN_RPC = process.env.SN_RPC || "https://starknet-rpc.publicnode.com";
const RH_RPC = process.env.RH_RPC || "https://robinhood.drpc.org";
const snRpc = async (method, params) => {
  for (let k = 0; k < 4; k++) {
    const r = await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
    if (r.status === 429) { await new Promise((s) => setTimeout(s, 1500 * (k + 1))); continue; }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error).slice(0, 160)}`);
    return j.result;
  }
  throw new Error("Starknet RPC throttled");
};
const call = (to, fn, cd = []) => snRpc("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map(felt) }, block_id: "latest" });
const classAt = (a) => snRpc("starknet_getClassHashAt", { block_id: "latest", contract_address: a });
const toU256 = (r, i = 0) => n(r[i]) + (n(r[i + 1]) << 128n);

const checks = [];
let read = "NOT READ (--offline): no value on Starknet or Robinhood was checked. Do not sign this plan; run it again online.";
let deployedAlready = null;
if (!args.offline) {
  const must = (cond, what) => { if (!cond) refuse(`${what}\nThe constructor would revert (or the escrow would be wired wrongly).`); checks.push(what); };
  try {
    must(Number((await call(SN.mailbox, "get_local_domain"))[0]) === SN.domain, `mailbox local domain = ${SN.domain}`);
    must(n((await call(SN.mailbox, "get_default_hook"))[0]) !== n(plan.zeroFeeHook), "zero-fee hook is not the mailbox's default (fee-charging) hook");
    must(n(await classAt(plan.zeroFeeHook)) !== 0n, "zero-fee hook is deployed");
    // the hook is immutable in the escrow: read its properties BEFORE it is wired (audit L-5)
    must(toU256(await call(plan.zeroFeeHook, "get_protocol_fee")) === 0n, "zero-fee hook protocol fee = 0");
    must(toU256(await call(plan.zeroFeeHook, "get_max_protocol_fee")) === 0n, "zero-fee hook max protocol fee = 0 (it can never charge)");
    must(n((await call(plan.zeroFeeHook, "owner"))[0]) === 0n, "zero-fee hook has no owner (nothing about it can change)");
    must(n(await classAt(plan.snRhIsm)) === n(SN.cls.messageIdMultisig), "ISM class = the pinned message-id multisig class");
    must(n((await call(plan.snRhIsm, "owner"))[0]) === 0n, "ISM has no owner");
    const vals = await call(plan.snRhIsm, "get_validators");
    must(Number(vals[0]) === 4 && vals.length === 5 && RH_VALIDATORS.every((v) => vals.slice(1).some((x) => n(x) === n(v))), "ISM validators = the four named Robinhood validators");
    must(Number((await call(plan.snRhIsm, "get_threshold"))[0]) === 3, "ISM threshold = 3");
    for (const k of ["usdc", "strk", "starkpad"]) must(n(await classAt(SN[k])) !== 0n, `${k} token is deployed at ${SN[k]}`);
    // audit L-3: the constructor asserts USDC = 6 decimals; --holder-min is scaled by 1e18, so $STARKPAD must be 18
    must(Number((await call(SN.usdc, "decimals"))[0]) === 6, "USDC has 6 decimals (the escrow's constructor requires it)");
    must(Number((await call(SN.starkpad, "decimals"))[0]) === 18, "$STARKPAD has 18 decimals (--holder-min is scaled by 1e18)");
    const rh = createPublicClient({ transport: http(RH_RPC) });
    const ROUTE_ABI = parseAbi(["function routeOf(address) view returns (address)"]);
    for (const t of tokens) {
      const s = `S-${t.ticker}`;
      must(n(await classAt(t.token)) === n(SN.cls.synthetic), `${s} class = the pinned synthetic class`);
      must(n((await call(t.token, "owner"))[0]) === 0n, `${s} has no owner (no upgrade, no hook or ISM change)`);
      must(n((await call(t.token, "interchain_security_module"))[0]) === n(plan.snRhIsm), `${s} ISM = the pinned ISM`);
      must(n((await call(t.token, "mailbox"))[0]) === n(SN.mailbox), `${s} mailbox = the Starknet mailbox`);
      must(toU256(await call(t.token, "routers", [RH_DOMAIN])) === n(t.router), `${s} router for Robinhood = ${t.router}`);
      must(Number((await call(t.token, "decimals"))[0]) === 18, `${s} has 18 decimals`);
      const onRh = await rh.readContract({ address: getAddress(plan.route), abi: ROUTE_ABI, functionName: "routeOf", args: [t.rhToken] });
      must(getAddress(onRh) === t.router, `Robinhood routeOf(${t.ticker}) = ${t.router}`);
    }
  } catch (e) {
    refuse(`could not read (${String(e.message).slice(0, 200)}). Set SN_RPC / RH_RPC, or pass --offline for a plan marked as unchecked.`);
  }
  read = `read ${new Date().toISOString()} on ${new URL(SN_RPC).host} and ${new URL(RH_RPC).host}: ${checks.length} checks, all passed`;
}

// ── constructor calldata (the order of StockEscrow's constructor) ──
const ctor = [
  SN.usdc, SN.strk, SN.mailbox, SN.cls.synthetic, felt(plan.snRhIsm), SN.cls.messageIdMultisig, felt(plan.zeroFeeHook),
  felt(args["fee-recipient"]), felt(args["sweep-recipient"]), SN.starkpad,
  felt(args.owner), felt(args.guardian), felt(args.pauser),
  felt(feeBps), felt(holderFeeBps), ...u256(holderMin), felt(maxOrder),
  felt(tokens.length), ...tokens.flatMap((t) => [t.token, ...u256(n(t.router))]),
].map(felt);
const deployerFelt = felt(args.deployer);
const salt = n(args.salt ?? "0x53746f636b457363"); // "StockEsc"
const address = felt(hash.calculateContractAddressFromHash(hash.computePedersenHash(deployerFelt, felt(salt)), classHash, ctor, SN.udc));
if (!args.offline) {
  try { deployedAlready = n(await classAt(address)); } catch (e) { deployedAlready = /not found|"code":20/i.test(String(e.message)) ? 0n : null; }
  if (deployedAlready === null) refuse("could not read whether the escrow address is already taken");
  if (deployedAlready !== 0n) console.log(`note: ${address} is ALREADY deployed (class ${felt(deployedAlready)}). Do not send the deploy again; verify it with sn-verify-escrow.mjs.`);
}

const deployCall = { to: SN.udc, fn: "deploy_contract", calldata: [classHash, felt(salt), "0x1", felt(ctor.length), ...ctor] };
const outPath = typeof args.out === "string" ? args.out : `${CONTRACTS}/script/stockroute/out/sn-escrow-plan.json`;
const outDir = outPath.replace(/\/[^/]+$/, "");
mkdirSync(outDir, { recursive: true });
const tomlPath = `${outDir}/sn-escrow-deploy.toml`;
writeFileSync(tomlPath, `# StockEscrow deploy (UDC, unique)\n# expected address ${address}\n# sncast --account <OWNER> multicall run --path ${tomlPath}\n\n[[call]]\ncall_type = "invoke"\ncontract_address = "${deployCall.to}"\nfunction = "${deployCall.fn}"\ninputs = [${deployCall.calldata.map((x) => `"${x}"`).join(", ")}]\n`);
const out = {
  what: "STARKPad StockEscrow deploy plan (design S)",
  routePlan: args.plan, route: getAddress(plan.route), deployer: deployerFelt, salt: felt(salt),
  classHash, classSource, compiledClassHash, address, read, alreadyDeployed: deployedAlready === null ? null : deployedAlready !== 0n,
  config: {
    usdc: SN.usdc, feeToken: SN.strk, mailbox: SN.mailbox, snDomain: SN.domain, syntheticClass: SN.cls.synthetic,
    snRhIsm: felt(plan.snRhIsm), ismClass: SN.cls.messageIdMultisig, zeroFeeHook: felt(plan.zeroFeeHook),
    feeRecipient: felt(args["fee-recipient"]), sweepRecipient: felt(args["sweep-recipient"]), holderToken: SN.starkpad,
    owner: felt(args.owner), guardian: felt(args.guardian), pauser: felt(args.pauser),
    feeBps, holderFeeBps, holderMin: holderMin.toString(), maxOrderUsdc: maxOrder.toString(),
  },
  tokens, constructorCalldata: ctor, deployCall, toml: tomlPath,
};
writeFileSync(outPath, JSON.stringify(out, null, 2));

console.log("STARKPad StockEscrow: deploy plan (nothing was sent)\n");
console.log(`checks        ${read}`);
console.log(`class hash    ${classHash}   (${classSource})`);
if (compiledClassHash) console.log(`casm hash     ${compiledClassHash}`);
console.log(`escrow        ${address}   (UDC unique: deployer ${deployerFelt}, salt ${felt(salt)})`);
console.log(`owner         ${felt(args.owner)}\nguardian      ${felt(args.guardian)}\npauser        ${felt(args.pauser)}`);
console.log(`fee recipient ${felt(args["fee-recipient"])}   (immutable)\nsweep to      ${felt(args["sweep-recipient"])}   (immutable, stray tokens only)`);
console.log(`fees          ${feeBps / 100}% standard, ${holderFeeBps / 100}% for holders of ${holderMin / 10n ** 18n} $STARKPAD (hard cap 1%)`);
console.log(`per-order cap ${maxOrder / 1_000_000n} USDC (hard ceiling 25000)`);
console.log(`tokens (${tokens.length}, fixed for the life of the contract):`);
for (const t of tokens) console.log(`  S-${t.ticker.padEnd(6)} ${t.token}  <- Robinhood router ${t.router}`);
console.log("\nThe owner signs two transactions, in this order:");
console.log(`  1. declare (once per class; skip if ${classHash} is already declared):`);
console.log(`       cd ${PKG} && scarb build && sncast --account <OWNER> declare --contract-name StockEscrow`);
console.log("     The class hash sncast prints must equal the one above. If it differs, stop and plan again.");
console.log(`  2. deploy:  sncast --account <OWNER> multicall run --path ${tomlPath}`);
console.log("     raw call:");
console.log(`       to       ${deployCall.to}\n       function ${deployCall.fn}\n       calldata ${deployCall.calldata.join(" ")}`);
console.log("\nAfter the deploy, instant mode stays OFF until these calls (STOCKS_DESIGN_S_BUILD_NOTES.md, Audit fix changes):");
console.log("  owner:  set_inventory_solver(<hot solver account>, <cold address: a wallet with recovery>)");
console.log("  cold:   set_quote_key(<stark key of the quote server>), set_token_swap_limits(token, per_swap, hourly) per ticker,");
console.log("          optionally set_band_key(<band bot>), set_swap_limits(...); then the band bot refreshes set_price_band per ticker");
console.log(`\nThen verify, read-only:  node script/stockroute/sn-verify-escrow.mjs --escrow-plan ${outPath} --instant <instant.json> --desk ... --desk-sweep-to ... --lane ...`);
console.log(`plan written: ${outPath}`);
if (args.offline) console.log("\nWARNING: --offline. Nothing on any chain was read. This plan is NOT checked and must not be signed as is.");
