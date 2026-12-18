// Read-only check of a mirrors deployment made by script/mirror-mainnet.mjs: every wiring, limit, price,
// guardian and fee, read from the chains (never from the state file's word), plus real CCIP fee quotes
// for each lane. On a rehearsal fork it also runs a mint -> redeem through the REAL Arc router.
//   node script/mirror-mainnet-verify.mjs   (same env as the deploy; exits 1 on any failed check)
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const sol = req("@solana/web3.js");
const { createPublicClient, createTestClient, http, getAddress, encodeAbiParameters, formatEther } = req("viem");

const env = (k, d) => (process.env[k] ?? "").trim() || d;
const REHEARSAL = env("MIRROR_REHEARSAL") === "1";
const st = JSON.parse(readFileSync(env("MIRROR_STATE", path.join(contracts, "deployments/mirrors-mainnet.state.json")), "utf8"));
const ARC = { id: 5042, rpc: env("ARC_RPC_URL", "https://rpc.mainnet.arc.io") };
const BASE = { id: 8453, rpc: env("BASE_RPC_URL", "https://mainnet.base.org") };
const RH = { id: 4663, rpc: env("RH_RPC_URL", "https://rpc.mainnet.chain.robinhood.com") };
const conn = new sol.Connection(env("SOLANA_RPC_URL", "https://api.mainnet-beta.solana.com"), "confirmed");
const GUARDIAN = getAddress(env("MIRROR_GUARDIAN").toLowerCase());
const FEE_WALLET = "0xa6274c9b22C127143B201294EDdc51C344444444";
const pub = (n) => createPublicClient({ transport: http(n.rpc, { retryCount: 5, retryDelay: 800 }) });
const art = (dir, file, name) => JSON.parse(readFileSync(path.join(contracts, dir, file, `${name}.json`), "utf8")).abi;
const ABI = {
  hubSol: art("out", "MirrorHub.sol", "MirrorHub"), hubEvm: art("out", "MirrorHubEvm.sol", "MirrorHubEvm"),
  vault: art("out", "MirrorVaultEvm.sol", "MirrorVaultEvm"), relay: art("out", "MirrorRelay.sol", "MirrorRelay"),
  desk: art("out", "MirrorDesk.sol", "MirrorDesk"), oracle: art("out", "MirrorOracle.sol", "MirrorOracle"),
  keeper: art("out-v4", "MirrorPegKeeper.sol", "MirrorPegKeeper"), token: art("out", "MirrorToken.sol", "MirrorToken"),
};
const r = (n, address, abi, functionName, args = []) => pub(n).readContract({ address, abi, functionName, args });
const catalogFile = JSON.parse(readFileSync(path.join(web, "lib/generated/mirrors.json"), "utf8"));
// every row a deployment may have used (a ticker's Robinhood alternate included): checked when listed
const catalog = [...catalogFile.assets, ...(catalogFile.alternates ?? [])];

let fails = 0, oks = 0;
const ok = (cond, what) => { if (cond) oks++; else { fails++; console.log("FAIL", what); } };
const WITH_SOL = !!st.program;
const PROGRAM = WITH_SOL ? new sol.PublicKey(st.program) : null;
const pda = (seeds) => sol.PublicKey.findProgramAddressSync(seeds, PROGRAM)[0];
const hex32 = (pk) => "0x" + Buffer.from(pk.toBytes()).toString("hex");
const pad32 = (a) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");

// ---------------------------------------------------------------- wiring
if (WITH_SOL) {
  ok((await r(ARC, st.hubSol, ABI.hubSol, "remoteSender")) === hex32(pda([Buffer.from("ccip_sender")])), "Arc hub accepts only the Solana vault's sender PDA");
  ok((await r(ARC, st.hubSol, ABI.hubSol, "solanaProgram")) === hex32(PROGRAM), "Arc hub releases to the vault program");
}
ok((await r(ARC, st.hubEvm, ABI.hubEvm, "remoteSender")).toLowerCase() === pad32(st.relay), "Arc hubEvm accepts only the Base relay");
ok(getAddress(await r(BASE, st.relay, ABI.relay, "vault")) === st.rhVault && getAddress(await r(BASE, st.relay, ABI.relay, "hub")) === st.hubEvm, "relay wired vault <-> hubEvm");
ok(getAddress(await r(RH, st.rhVault, ABI.vault, "relay")) === st.relay, "Robinhood vault answers only the relay");
const stAcc = WITH_SOL ? await conn.getAccountInfo(pda([Buffer.from("state")])) : null;
if (WITH_SOL) ok(stAcc && stAcc.owner.equals(PROGRAM), "Solana vault state exists");
if (stAcc) {
  const d = stAcc.data; // version u8, owner, pending, router (32 each), arc_selector u64, arc_hub [20]
  ok(new sol.PublicKey(d.subarray(65, 97)).toBase58() === "Ccip842gzYHhvdDkSyi2YVCoAWPbYJoApMFzSxQroE9C", "Solana vault router = Chainlink CCIP router");
  ok("0x" + Buffer.from(d.subarray(105, 125)).toString("hex") === st.hubSol.toLowerCase(), "Solana vault hub = Arc MirrorHub");
}
// ---------------------------------------------------------------- guardians + desk config
for (const [n, a, abi, nm] of [...(WITH_SOL ? [[ARC, st.hubSol, ABI.hubSol, "hub"]] : []), [ARC, st.hubEvm, ABI.hubEvm, "hubEvm"], [ARC, st.oracle, ABI.oracle, "oracle"], [ARC, st.keeper, ABI.keeper, "keeper"], [RH, st.rhVault, ABI.vault, "vault"]]) {
  ok(getAddress(await r(n, a, abi, "guardian")) === GUARDIAN, `${nm} guardian = multisig`);
}
ok(getAddress(await r(ARC, st.desk, ABI.desk, "oracle")) === st.oracle, "desk reads the oracle");
ok(getAddress(await r(ARC, st.desk, ABI.desk, "feeRecipient")) === FEE_WALLET && [30, 40].includes(Number(await r(ARC, st.desk, ABI.desk, "feeBps"))), "desk fee 0.30% (deploy) / 0.40% (owner, 2026-10-29) to the fee wallet");
ok((!WITH_SOL || (await r(ARC, st.desk, ABI.desk, "hubs", [st.hubSol]))) && (await r(ARC, st.desk, ABI.desk, "hubs", [st.hubEvm])), "desk trades every deployed hub");
ok(getAddress(await r(ARC, st.keeper, ABI.keeper, "oracle")) === st.oracle, "keeper reads the oracle");

// ---------------------------------------------------------------- every mirror
let n = 0;
for (const a of catalog) {
  const s = (a.source === "solana" ? st.sol : st.rh)[a.symbol];
  if (!s?.token) continue;
  n++;
  const hub = a.source === "solana" ? st.hubSol : st.hubEvm;
  const [dec, sym, under, mint, [, , fresh], tradable] = await Promise.all([
    r(ARC, s.token, ABI.token, "decimals"), r(ARC, s.token, ABI.token, "symbol"), r(ARC, s.token, ABI.token, "underlying"),
    r(ARC, hub, a.source === "solana" ? ABI.hubSol : ABI.hubEvm, "mintLimitAvailable", [s.token]),
    r(ARC, st.oracle, ABI.oracle, "priceOf", [s.token]), r(ARC, st.desk, ABI.desk, "tradable", [s.token]),
  ]);
  ok(Number(dec) === a.decimals && sym === a.mirrorSymbol, `${a.mirrorSymbol}: decimals/symbol match the real token`);
  ok(under.toLowerCase() === (a.source === "solana" ? hex32(new sol.PublicKey(a.underlying)) : pad32(a.underlying)), `${a.mirrorSymbol}: mirrors the catalog's real token`);
  ok(mint > 0n, `${a.mirrorSymbol}: mint limit set`);
  ok(fresh, `${a.mirrorSymbol}: oracle price fresh`);
  ok(tradable > 0n, `${a.mirrorSymbol}: desk limit set`);
  if (a.source === "solana") {
    const cfg = await conn.getAccountInfo(pda([Buffer.from("mint"), new sol.PublicKey(a.underlying).toBuffer()]));
    ok(cfg && cfg.data.length >= 99 + 57 && cfg.data[99] === 1, `${a.mirrorSymbol}: Solana release limit set`);
  } else {
    ok((await r(RH, st.rhVault, ABI.vault, "releaseLimitAvailable", [getAddress(a.underlying)])) > 0n, `${a.mirrorSymbol}: Robinhood release limit set`);
  }
}
console.log(`${n} mirrors checked`);

// ---------------------------------------------------------------- real CCIP fee quotes, every lane
const any = (src) => catalog.find((a) => a.source === src && (src === "solana" ? st.sol : st.rh)[a.symbol]?.token);
const sa = any("solana"), ra = any("robinhood");
if (sa) {
  const t = st.sol[sa.symbol].token;
  const fee = await r(ARC, st.hubSol, ABI.hubSol, "quoteRedeem", [t, 10n ** BigInt(sa.decimals), hex32(new sol.PublicKey(sa.underlying))]);
  ok(fee > 0n, "Arc -> Solana release quotes on the real router");
  console.log(`Arc -> Solana release fee: ${formatEther(fee)} USDC`);
}
if (ra) {
  const dep = await r(RH, st.rhVault, ABI.vault, "quoteDeposit", [getAddress(ra.underlying), 10n ** BigInt(ra.decimals), st.desk]);
  const mintMsg = encodeAbiParameters([{ type: "uint8" }, { type: "bytes32" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }], [1, pad32(ra.underlying), st.desk, 10n ** BigInt(ra.decimals), 0n]);
  const [toHub, toVault] = await r(BASE, st.relay, ABI.relay, "quoteForward", [mintMsg]);
  const rel = await r(ARC, st.hubEvm, ABI.hubEvm, "quoteRedeemTo", [st.rh[ra.symbol].token, 10n ** BigInt(ra.decimals), st.desk]);
  ok(dep > 0n && toHub > 0n && toVault > 0n && rel > 0n, "Robinhood <-> Base <-> Arc lanes quote on the real routers");
  console.log(`fees: RH->Base ${formatEther(dep)} ETH, Base->Arc ${formatEther(toHub)} ETH, Base->RH ${formatEther(toVault)} ETH, Arc->Base ${formatEther(rel)} USDC`);
}

// ---------------------------------------------------------------- fork only: a mint and a redeem through the real Arc router
if (REHEARSAL && sa) {
  const test = createTestClient({ mode: "anvil", transport: http(ARC.rpc) });
  const router = await r(ARC, st.hubSol, ABI.hubSol, "router");
  const who = "0x000000000000000000000000000000000000dEaD";
  await test.impersonateAccount({ address: router });
  await test.setBalance({ address: router, value: 10n ** 20n });
  const t = st.sol[sa.symbol].token, amt = 10n ** BigInt(sa.decimals);
  const msg = { messageId: "0x" + "11".repeat(32), sourceChainSelector: 124615329519749607n, sender: hex32(pda([Buffer.from("ccip_sender")])),
    data: encodeAbiParameters([{ type: "uint8" }, { type: "bytes32" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }], [1, hex32(new sol.PublicKey(sa.underlying)), who, amt, 1n]), destTokenAmounts: [] };
  const { createWalletClient } = req("viem");
  const w = (account) => createWalletClient({ account, chain: { id: 5042, name: "arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [ARC.rpc] } } }, transport: http(ARC.rpc) });
  let h = await w(router).writeContract({ address: st.hubSol, abi: ABI.hubSol, functionName: "ccipReceive", args: [msg] });
  ok((await pub(ARC).waitForTransactionReceipt({ hash: h })).status === "success" && (await r(ARC, t, ABI.token, "balanceOf", [who])) === amt, "fork: a CCIP MINT from the vault mints on Arc");
  await test.impersonateAccount({ address: who });
  await test.setBalance({ address: who, value: 10n ** 20n });
  const fee = await r(ARC, st.hubSol, ABI.hubSol, "quoteRedeem", [t, amt, hex32(new sol.PublicKey(sa.underlying))]);
  h = await w(who).writeContract({ address: st.hubSol, abi: ABI.hubSol, functionName: "redeem", args: [t, amt, hex32(new sol.PublicKey(sa.underlying))], value: fee });
  ok((await pub(ARC).waitForTransactionReceipt({ hash: h })).status === "success" && (await r(ARC, t, ABI.token, "totalSupply")) === 0n, "fork: redeem burns and sends RELEASE through the real Arc router");
}

// ---------------------------------------------------------------- fork only: the Robinhood route's hub, the same way
if (REHEARSAL && ra) {
  const { createWalletClient } = req("viem");
  const test = createTestClient({ mode: "anvil", transport: http(ARC.rpc) });
  const w = (account) => createWalletClient({ account, chain: { id: 5042, name: "arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [ARC.rpc] } } }, transport: http(ARC.rpc) });
  const router = await r(ARC, st.hubEvm, ABI.hubEvm, "router");
  const who = "0x000000000000000000000000000000000000bEEF";
  await test.impersonateAccount({ address: router });
  await test.setBalance({ address: router, value: 10n ** 20n });
  const t = st.rh[ra.symbol].token, amt = 10n ** BigInt(ra.decimals);
  const msg = { messageId: "0x" + "22".repeat(32), sourceChainSelector: 15971525489660198786n, sender: pad32(st.relay),
    data: encodeAbiParameters([{ type: "uint8" }, { type: "bytes32" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }], [1, pad32(ra.underlying), who, amt, 1n]), destTokenAmounts: [] };
  let h = await w(router).writeContract({ address: st.hubEvm, abi: ABI.hubEvm, functionName: "ccipReceive", args: [msg] });
  ok((await pub(ARC).waitForTransactionReceipt({ hash: h })).status === "success" && (await r(ARC, t, ABI.token, "balanceOf", [who])) === amt, "fork: a relayed MINT from the Robinhood vault mints on Arc");
  await test.impersonateAccount({ address: who });
  await test.setBalance({ address: who, value: 10n ** 20n });
  const fee = await r(ARC, st.hubEvm, ABI.hubEvm, "quoteRedeemTo", [t, amt, who]);
  h = await w(who).writeContract({ address: st.hubEvm, abi: ABI.hubEvm, functionName: "redeem", args: [t, amt, who], value: fee });
  ok((await pub(ARC).waitForTransactionReceipt({ hash: h })).status === "success" && (await r(ARC, t, ABI.token, "balanceOf", [who])) === 0n, "fork: redeem burns and sends RELEASE to Base through the real Arc router");
}

console.log(`${oks} checks passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
