// MAINNET deployment of UniPad mirrors (Uni tokens on Arc), every chain, in order, resumable.
//
//   Solana  mirror_vault ──CCIP──> Arc MirrorHub          (xStocks, stables, coins)
//   Robinhood MirrorVaultEvm ──CCIP──> Base MirrorRelay ──CCIP──> Arc MirrorHubEvm  (Robinhood Stock Tokens)
//   Arc: MirrorOracle (+ AggregatorV3 feeds), MirrorDesk v5, MirrorPegKeeper (Uniswap v4 pools)
//
//   node script/mirror-mainnet.mjs --plan       pre-flight only: config, chain ids, routers, keys, balances
//   node script/mirror-mainnet.mjs              deploy + configure (as the deployer), write the app file
//   node script/mirror-mainnet.mjs --handoff    hand every contract to the multisigs (2-step: they accept)
//
// The DEPLOYER (one EVM key for Arc/Base/Robinhood, one Solana keypair) owns everything while it is
// configured, then `--handoff` moves ownership to MIRROR_OWNER / MIRROR_SOL_OWNER (multisigs), which
// must accept. Guardians are set to MIRROR_GUARDIAN from the start. Nothing here holds a user key.
//
// env (required): MIRROR_EVM_KEY (0x…, in memory) or MIRROR_EVM_KEY_FILE (file with 0x… or PRIVATE_KEY=0x…), MIRROR_SOL_KEYPAIR (json),
//   MIRROR_OWNER, MIRROR_GUARDIAN (EVM multisigs), MIRROR_SOL_OWNER (Solana multisig, base58),
//   MIRROR_QUOTE_SIGNER (desk quote key ADDRESS), MIRROR_PRICE_REPORTER (keeper bot ADDRESS)
// env (optional): ARC_RPC_URL, BASE_RPC_URL, RH_RPC_URL, SOLANA_RPC_URL; MIRROR_ASSETS (symbols, default
//   the whole catalog); MIRROR_POOLS (symbols to open v4 pools for, default none); MIRROR_STATE;
//   MIRROR_APP_FILE; MIRROR_SOURCES (default "solana,robinhood"; "robinhood" = no Solana vault, no SOL:
//   the Arc Solana hub, the vault program and the 34 Solana assets are added by a later run that
//   includes "solana", which also plugs the new hub into the desk); MIRROR_REHEARSAL=1 (local forks: skips the mainnet chain-id/genesis guards and writes
//   nothing into the app unless MIRROR_APP_FILE says where); MIRROR_RELAY_FLOAT_WEI (default 0.01 ETH).
// Limits (USD, per asset; raw units are computed from the live price at deploy time):
//   MIRROR_MINT_CAP_USD (250000) / MIRROR_MINT_PER_DAY_USD (250000)  hub mints + vault releases
//   MIRROR_DESK_TOKEN_CAP_USD (50000) / ..._PER_DAY_USD (50000), MIRROR_DESK_CAP_USD (500000) / ..._PER_DAY_USD (1000000)
// Rehearse first: script/mirror-mainnet-rehearsal.sh (anvil forks of Arc/Base/Robinhood + a local
// Solana validator cloning the real mints).
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const sol = req("@solana/web3.js");
const { createPublicClient, createWalletClient, http, getAddress, isAddress, encodeAbiParameters, formatEther } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");

const PLAN = process.argv.includes("--plan");
const HANDOFF = process.argv.includes("--handoff");
const REHEARSAL = process.env.MIRROR_REHEARSAL === "1";
const env = (k, d) => (process.env[k] ?? "").trim() || d;
const usdEnv = (k, d) => Number(env(k, String(d)));

// ---------------------------------------------------------------- networks (Chainlink CCIP directory, mainnet)
const ARC = { id: 5042, rpc: env("ARC_RPC_URL", "https://rpc.mainnet.arc.io"), router: "0xB79791184973589c38e114D43Eb8E4588C283A18", selector: 6370580034781731079n, native: "USDC" };
const BASE = { id: 8453, rpc: env("BASE_RPC_URL", "https://mainnet.base.org"), router: "0x881e3A65B4d4a04dD529061dd0071cf975F58bCD", selector: 15971525489660198786n, native: "ETH" };
const RH = { id: 4663, rpc: env("RH_RPC_URL", "https://rpc.mainnet.chain.robinhood.com"), router: "0x06fC836cf9839B1cd891C440A0a45242DA6Ae1c9", selector: 6180753054346818345n, native: "ETH" };
const SOLANA_RPC = env("SOLANA_RPC_URL", "https://api.mainnet-beta.solana.com");
const SOLANA_SELECTOR = 124615329519749607n;
const SOLANA_MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const CCIP_ROUTER_SOL = new sol.PublicKey("Ccip842gzYHhvdDkSyi2YVCoAWPbYJoApMFzSxQroE9C");
const USDC_ARC = "0x3600000000000000000000000000000000000000";
const POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const FEE_WALLET = "0xa6274c9b22C127143B201294EDdc51C344444444";
const DESK_FEE_BPS = 30;
const T22 = new sol.PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const TOKEN = new sol.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = new sol.PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYS = sol.SystemProgram.programId;
const LOADER = new sol.PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const ORACLE_HEARTBEAT = 3600;

// ---------------------------------------------------------------- state, keys, config
const stateFile = env("MIRROR_STATE", path.join(contracts, "deployments", REHEARSAL ? "mirrors-mainnet.rehearsal.json" : "mirrors-mainnet.state.json"));
mkdirSync(path.dirname(stateFile), { recursive: true });
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { sol: {}, rh: {}, gas: {} };
const save = () => writeFileSync(stateFile, JSON.stringify(st, null, 1));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const die = (m) => { console.error("STOP:", m); process.exit(1); };

const readKey = (f) => readFileSync(f, "utf8").match(/(0x[0-9a-fA-F]{64})/)?.[1] ?? die(`no 0x key in ${f}`);
// MIRROR_EVM_KEY (held in memory by a key dialog) or MIRROR_EVM_KEY_FILE.
const evmKey = /^0x[0-9a-fA-F]{64}$/.test(env("MIRROR_EVM_KEY", "")) ? env("MIRROR_EVM_KEY") : readKey(env("MIRROR_EVM_KEY_FILE") ?? die("MIRROR_EVM_KEY or MIRROR_EVM_KEY_FILE is required"));
delete process.env.MIRROR_EVM_KEY;
const SOURCES = new Set(env("MIRROR_SOURCES", "solana,robinhood").split(",").map((x) => x.trim()));
const WITH_SOL = SOURCES.has("solana");
if (!WITH_SOL && !SOURCES.has("robinhood")) die("MIRROR_SOURCES must name solana and/or robinhood");
const solKeyFile = WITH_SOL ? env("MIRROR_SOL_KEYPAIR") ?? die("MIRROR_SOL_KEYPAIR is required") : null;
const acct = privateKeyToAccount(evmKey);
const solDeployer = WITH_SOL ? sol.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(solKeyFile, "utf8")))) : null;
const addr = (k) => { const v = env(k); if (!v || !isAddress(v, { strict: false })) die(`${k} must be an EVM address`); return getAddress(v.toLowerCase()); };
const OWNER = addr("MIRROR_OWNER"), GUARDIAN = addr("MIRROR_GUARDIAN"), QUOTE_SIGNER = addr("MIRROR_QUOTE_SIGNER"), REPORTER = addr("MIRROR_PRICE_REPORTER");
const SOL_OWNER = !WITH_SOL ? null : (() => { try { return new sol.PublicKey(env("MIRROR_SOL_OWNER") ?? ""); } catch { return die("MIRROR_SOL_OWNER must be a Solana address"); } })();
const RELAY_FLOAT = BigInt(env("MIRROR_RELAY_FLOAT_WEI", String(10n ** 16n)));
const LIM = {
  mintCap: usdEnv("MIRROR_MINT_CAP_USD", 250_000), mintDay: usdEnv("MIRROR_MINT_PER_DAY_USD", 250_000),
  deskTokCap: usdEnv("MIRROR_DESK_TOKEN_CAP_USD", 50_000), deskTokDay: usdEnv("MIRROR_DESK_TOKEN_PER_DAY_USD", 50_000),
  deskCap: usdEnv("MIRROR_DESK_CAP_USD", 500_000), deskDay: usdEnv("MIRROR_DESK_PER_DAY_USD", 1_000_000),
};

const catalogFile = JSON.parse(readFileSync(path.join(web, "lib/generated/mirrors.json"), "utf8"));
const catalog = catalogFile.assets;
const ALTS = catalogFile.alternates ?? [];
const wanted = env("MIRROR_ASSETS") ? new Set(env("MIRROR_ASSETS").split(",").map((s) => s.trim().toUpperCase())) : null;
// ONE backing per ticker. Already listed = keep it. Else MIRROR_PREFER (default robinhood: no Solana
// vault needed, and Robinhood's TSLA/NVDA/AAPL/SPY… route as deep as the xStocks) when that row exists.
const PREFER = env("MIRROR_PREFER", "robinhood");
const assets = catalog.flatMap((primary) => {
  if (wanted && !wanted.has(primary.symbol.toUpperCase())) return [];
  const alt = ALTS.find((x) => x.symbol === primary.symbol && x.source === "robinhood");
  const rows = [primary, alt].filter(Boolean);
  const listed = rows.find((r) => (r.source === "solana" ? st.sol : st.rh)[r.symbol]?.token);
  if (listed) return SOURCES.has(listed.source) ? [listed] : [];
  const pick = rows.find((r) => r.source === PREFER && SOURCES.has(r.source)) ?? rows.find((r) => SOURCES.has(r.source));
  return pick ? [pick] : [];
});
const pools = (env("MIRROR_POOLS", "") || "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
if (!assets.length) die("no assets selected");

// ---------------------------------------------------------------- EVM helpers
const chainOf = (n) => ({ id: n.id, name: String(n.id), nativeCurrency: { name: n.native, symbol: n.native, decimals: 18 }, rpcUrls: { default: { http: [n.rpc] } } });
const pubs = new Map(), wals = new Map();
const pub = (n) => pubs.get(n.id) ?? pubs.set(n.id, createPublicClient({ chain: chainOf(n), transport: http(n.rpc, { retryCount: 6, retryDelay: 800 }) })).get(n.id);
const wal = (n) => wals.get(n.id) ?? wals.set(n.id, createWalletClient({ account: acct, chain: chainOf(n), transport: http(n.rpc, { retryCount: 6, retryDelay: 800 }) })).get(n.id);
const art = (dir, file, name) => JSON.parse(readFileSync(path.join(contracts, dir, file, `${name}.json`), "utf8"));
const A = {
  hubSol: art("out", "MirrorHub.sol", "MirrorHub"), hubEvm: art("out", "MirrorHubEvm.sol", "MirrorHubEvm"),
  vault: art("out", "MirrorVaultEvm.sol", "MirrorVaultEvm"), relay: art("out", "MirrorRelay.sol", "MirrorRelay"),
  desk: art("out", "MirrorDesk.sol", "MirrorDesk"), oracle: art("out", "MirrorOracle.sol", "MirrorOracle"),
  keeper: art("out-v4", "MirrorPegKeeper.sol", "MirrorPegKeeper"),
};
const gasAdd = (n, r) => { st.gas[n.id] = (BigInt(st.gas[n.id] ?? 0) + r.gasUsed * r.effectiveGasPrice).toString(); };
async function deploy(n, a, args) {
  const h = await wal(n).deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
  const r = await pub(n).waitForTransactionReceipt({ hash: h });
  if (r.status !== "success") die(`deploy reverted on ${n.id}: ${h}`);
  gasAdd(n, r); save();
  return getAddress(r.contractAddress);
}
async function call(n, address, abi, functionName, args = [], value) {
  const h = await wal(n).writeContract({ address, abi, functionName, args, ...(value !== undefined ? { value } : {}) });
  const r = await pub(n).waitForTransactionReceipt({ hash: h });
  if (r.status !== "success") die(`${functionName} reverted on ${n.id}: ${h}`);
  gasAdd(n, r); save();
  return r;
}
const read = (n, address, abi, functionName, args = []) => pub(n).readContract({ address, abi, functionName, args });
const ZERO = "0x0000000000000000000000000000000000000000";

// ---------------------------------------------------------------- Solana helpers
const conn = new sol.Connection(SOLANA_RPC, "confirmed");
const programFile = path.join(path.dirname(stateFile), REHEARSAL ? "mirror_vault-rehearsal-keypair.json" : "mirror_vault-mainnet-keypair.json");
if (WITH_SOL && !existsSync(programFile) && !PLAN) execFileSync("solana-keygen", ["new", "--no-bip39-passphrase", "-s", "-o", programFile]);
const PROGRAM = existsSync(programFile) ? sol.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(programFile, "utf8")))).publicKey : null;
const pda = (seeds) => sol.PublicKey.findProgramAddressSync(seeds, PROGRAM)[0];
const b = (s) => Buffer.from(s);
const le64 = (n) => { const x = Buffer.alloc(8); x.writeBigUInt64LE(BigInt(n)); return x; };
const le32 = (n) => { const x = Buffer.alloc(4); x.writeUInt32LE(n); return x; };
const ataOf = (owner, mint, tp) => sol.PublicKey.findProgramAddressSync([owner.toBuffer(), tp.toBuffer(), mint.toBuffer()], ATA)[0];
const hex32 = (pk) => "0x" + Buffer.from(pk.toBytes()).toString("hex");
const metas = (rows) => rows.map(([pubkey, sg, w]) => ({ pubkey, isSigner: !!sg, isWritable: !!w }));
async function send(ixs) {
  for (let i = 0; ; i++) {
    try {
      const tx = new sol.Transaction().add(...ixs);
      return await sol.sendAndConfirmTransaction(conn, tx, [solDeployer], { commitment: "confirmed" });
    } catch (e) {
      if (i >= 4 || !/blockhash|429|timed out|Too Many|fetch failed/i.test(String(e))) throw e;
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
}
// VaultInstruction tags (solana/mirror_vault/src/instruction.rs)
const IX = { Initialize: 0, AddMint: 1, TransferOwnership: 5, SetReleaseLimit: 9 };

// ---------------------------------------------------------------- prices (USD per whole RAW token)
async function solPrices(list) {
  const out = new Map();
  if (!list.length) return out;
  const p = await fetch(`https://lite-api.jup.ag/price/v3?ids=${list.map((a) => a.underlying).join(",")}`).then((r) => r.json()).catch(() => ({}));
  const accs = await conn.getMultipleParsedAccounts(list.map((a) => new sol.PublicKey(a.underlying))).catch(() => ({ value: [] }));
  // Jupiter prices a scaled-UI token (xStocks) per SHARE; one raw token is `multiplier` shares.
  const nowS = Math.floor(Date.now() / 1000);
  list.forEach((a, i) => {
    const usd = Number(p?.[a.underlying]?.usdPrice);
    if (!(usd > 0)) return;
    let m = 1;
    const e = accs.value?.[i]?.data?.parsed?.info?.extensions?.find((x) => x.extension === "scaledUiAmountConfig")?.state;
    if (e) m = Number(e.newMultiplierEffectiveTimestamp && nowS >= e.newMultiplierEffectiveTimestamp ? e.newMultiplier : e.multiplier) || 1;
    out.set(a.symbol, usd * m);
  });
  return out;
}
async function rhPrice(a) {
  const amt = 10n ** BigInt(a.decimals);
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`https://aggregator-api.kyberswap.com/robinhood/api/v1/routes?tokenIn=${a.underlying}&tokenOut=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168&amountIn=${amt}`, { headers: { "x-client-id": "unipad" } }).then((x) => x.json()).catch(() => null);
    const o = Number(r?.data?.routeSummary?.amountOut ?? 0);
    if (o > 0) return o / 1e6;
    await new Promise((res) => setTimeout(res, 500 * 2 ** i));
  }
  return 0;
}
const rawFor = (usd, price, dec) => BigInt(Math.floor((usd / price) * 1e6)) * 10n ** BigInt(dec) / 1_000_000n;

// ================================================================ pre-flight
log(`${REHEARSAL ? "REHEARSAL (local forks)" : "MAINNET"} · ${assets.length} assets · state ${path.relative(contracts, stateFile)}`);
log(`sources: ${[...SOURCES].join(" + ")}${WITH_SOL ? "" : " (no Solana vault this run)"}`);
log(`deployer EVM ${acct.address}${WITH_SOL ? ` · Solana ${solDeployer.publicKey.toBase58()} · program ${PROGRAM?.toBase58() ?? "(new)"}` : ""}`);
log(`owner ${OWNER} · guardian ${GUARDIAN}${WITH_SOL ? ` · Solana owner ${SOL_OWNER.toBase58()}` : ""} · quote signer ${QUOTE_SIGNER} · reporter ${REPORTER}`);
for (const n of [ARC, BASE, RH]) {
  const id = await pub(n).getChainId().catch(() => null);
  if (id !== n.id) die(`${n.rpc} answers chain id ${id}, expected ${n.id}`);
  const code = await pub(n).getCode({ address: n.router }).catch(() => null);
  if (!code || code === "0x") die(`no CCIP router code at ${n.router} on ${n.id}`);
  log(`chain ${n.id} ok, router has code, deployer balance ${formatEther(await pub(n).getBalance({ address: acct.address }))} ${n.native}`);
}
if (WITH_SOL) {
  const genesis = await conn.getGenesisHash().catch(() => null);
  if (!REHEARSAL && genesis !== SOLANA_MAINNET_GENESIS) die(`Solana RPC is not mainnet (genesis ${genesis})`);
  log(`Solana ${genesis === SOLANA_MAINNET_GENESIS ? "mainnet" : `local (${genesis})`}, deployer ${(await conn.getBalance(solDeployer.publicKey)) / 1e9} SOL`);
}
if (!(await pub(ARC).getCode({ address: POOL_MANAGER }))) die("no Uniswap v4 PoolManager on Arc");
for (const a of Object.values(A)) if (!a.bytecode?.object || a.bytecode.object === "0x") die("build first: forge build && FOUNDRY_PROFILE=v4 forge build src/v4/MirrorPegKeeper.sol");
const soFile = path.join(contracts, "solana/mirror_vault/target/deploy/mirror_vault.so");
if (WITH_SOL && !existsSync(soFile)) die("build the Solana program first: cargo-build-sbf in solana/mirror_vault");
if (PLAN) {
  log("plan:", assets.filter((a) => a.source === "solana").length, "Solana assets,", assets.filter((a) => a.source === "robinhood").length, "Robinhood assets, pools:", pools.join(" ") || "none");
  log("limits (USD/asset):", JSON.stringify(LIM));
  process.exit(0);
}

// ================================================================ HANDOFF (separate run)
if (HANDOFF) {
  const evm = [[ARC, st.hubSol, A.hubSol], [ARC, st.hubEvm, A.hubEvm], [ARC, st.desk, A.desk], [ARC, st.oracle, A.oracle], [ARC, st.keeper, A.keeper], [BASE, st.relay, A.relay], [RH, st.rhVault, A.vault]];
  for (const [n, a, abi] of evm) {
    if (!a) continue;
    const cur = await read(n, a, abi.abi, "owner");
    if (getAddress(cur) === OWNER) { log(`${a} already owned by the multisig`); continue; }
    const pend = await read(n, a, abi.abi, "pendingOwner").catch(() => ZERO);
    if (getAddress(pend) !== OWNER) await call(n, a, abi.abi, "transferOwnership", [OWNER]);
    log(`${n.id} ${a}: pending owner ${OWNER} -> the multisig calls acceptOwnership()`);
  }
  if (WITH_SOL && st.solInit && !st.solHandoff) {
    await send([new sol.TransactionInstruction({ programId: PROGRAM, keys: metas([[solDeployer.publicKey, 1, 0], [pda([b("state")]), 0, 1]]), data: Buffer.concat([Buffer.from([IX.TransferOwnership]), SOL_OWNER.toBuffer()]) })]);
    execFileSync("solana", ["program", "set-upgrade-authority", PROGRAM.toBase58(), "--new-upgrade-authority", SOL_OWNER.toBase58(), "--skip-new-upgrade-authority-signer-check", "--keypair", solKeyFile, "--url", SOLANA_RPC], { stdio: "inherit" });
    st.solHandoff = true; save();
    log(`Solana vault: pending owner ${SOL_OWNER.toBase58()} (it sends AcceptOwnership), upgrade authority moved`);
  }
  log("handoff sent. Until each multisig accepts, the deployer still owns what it has not accepted.");
  process.exit(0);
}

// ================================================================ 1. Solana vault program
const STATE = WITH_SOL ? pda([b("state")]) : null, VAULT = WITH_SOL ? pda([b("vault")]) : null, SENDER = WITH_SOL ? pda([b("ccip_sender")]) : null;
if (WITH_SOL && !st.programDeployed) {
  execFileSync("solana", ["program", "deploy", soFile, "--program-id", programFile, "--keypair", solKeyFile, "--upgrade-authority", solKeyFile, "--url", SOLANA_RPC], { stdio: "inherit" });
  st.program = PROGRAM.toBase58(); st.programDeployed = true; save(); log("Solana mirror_vault", st.program);
}

// ================================================================ 2. Arc hubs (guardian = multisig from the start)
if (WITH_SOL && !st.hubSol) { st.hubSol = await deploy(ARC, A.hubSol, [ARC.router, SOLANA_SELECTOR, acct.address, GUARDIAN]); save(); log("Arc MirrorHub (Solana)", st.hubSol); }
if (!st.hubEvm) { st.hubEvm = await deploy(ARC, A.hubEvm, [ARC.router, BASE.selector, acct.address, GUARDIAN]); save(); log("Arc MirrorHubEvm (Robinhood via Base)", st.hubEvm); }

if (WITH_SOL && !st.solInit) {
  const data = Buffer.concat([Buffer.from([IX.Initialize]), CCIP_ROUTER_SOL.toBuffer(), le64(ARC.selector), Buffer.from(st.hubSol.slice(2), "hex"), le32(250_000)]);
  const programData = sol.PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], LOADER)[0];
  await send([new sol.TransactionInstruction({ programId: PROGRAM, keys: metas([[solDeployer.publicKey, 1, 1], [STATE, 0, 1], [SYS, 0, 0], [programData, 0, 0]]), data })]);
  st.solInit = true; save(); log("Solana vault initialized (router + hub fixed for good)");
}
if (WITH_SOL && (await read(ARC, st.hubSol, A.hubSol.abi, "remoteSender")) === "0x" + "0".repeat(64)) {
  await call(ARC, st.hubSol, A.hubSol.abi, "wireVault", [hex32(PROGRAM), hex32(SENDER), hex32(STATE), hex32(VAULT)]);
  log("Arc hub <- Solana vault wired (one-shot)");
}

// ================================================================ 3. Robinhood route
if (!st.rhVault) { st.rhVault = await deploy(RH, A.vault, [RH.router, BASE.selector, acct.address]); save(); log("Robinhood MirrorVaultEvm", st.rhVault); }
if (!st.relay) { st.relay = await deploy(BASE, A.relay, [BASE.router, RH.selector, ARC.selector, acct.address]); save(); log("Base MirrorRelay", st.relay); }
if ((await read(RH, st.rhVault, A.vault.abi, "relay")) === ZERO) await call(RH, st.rhVault, A.vault.abi, "wireRelay", [st.relay]);
if ((await read(BASE, st.relay, A.relay.abi, "vault")) === ZERO) await call(BASE, st.relay, A.relay.abi, "wire", [st.rhVault, st.hubEvm]);
if ((await read(ARC, st.hubEvm, A.hubEvm.abi, "remoteSender")) === "0x" + "0".repeat(64)) await call(ARC, st.hubEvm, A.hubEvm.abi, "wireRelay", [st.relay]);
if (getAddress(await read(RH, st.rhVault, A.vault.abi, "guardian")) !== GUARDIAN) await call(RH, st.rhVault, A.vault.abi, "setGuardian", [GUARDIAN]);
const float = await pub(BASE).getBalance({ address: st.relay });
if (float < RELAY_FLOAT) {
  const h = await wal(BASE).sendTransaction({ to: st.relay, value: RELAY_FLOAT - float });
  gasAdd(BASE, await pub(BASE).waitForTransactionReceipt({ hash: h }));
  log("relay float topped up to", formatEther(RELAY_FLOAT), "ETH");
}
log("Robinhood <-> Base <-> Arc wired");

// ================================================================ 4. prices
const solList = assets.filter((a) => a.source === "solana"), rhList = assets.filter((a) => a.source === "robinhood");
const price = await solPrices(solList);
for (const a of rhList) price.set(a.symbol, await rhPrice(a));
const unpriced = assets.filter((a) => !(price.get(a.symbol) > 0)).map((a) => a.symbol);
if (unpriced.length) log("NO PRICE (listed, but limits/oracle wait for a re-run):", unpriced.join(" "));

// ================================================================ 5. assets: vault side + hub listing + limits
for (const a of solList) {
  const s = (st.sol[a.symbol] ??= {});
  const MINT = new sol.PublicKey(a.underlying);
  const tp = (await conn.getAccountInfo(MINT))?.owner;
  if (!tp || !(tp.equals(T22) || tp.equals(TOKEN))) { log(a.symbol, "mint not found / not a token program; skipped"); continue; }
  const CFG = pda([b("mint"), MINT.toBuffer()]);
  const VAULT_ATA = ataOf(VAULT, MINT, tp);
  if (!s.added) {
    await send([new sol.TransactionInstruction({ programId: PROGRAM, keys: metas([
      [solDeployer.publicKey, 1, 1], [STATE, 0, 0], [CFG, 0, 1], [MINT, 0, 0], [VAULT, 0, 0], [VAULT_ATA, 0, 1], [tp, 0, 0], [ATA, 0, 0], [SYS, 0, 0]]), data: Buffer.from([IX.AddMint]) })]);
    s.added = true; save();
  }
  const p = price.get(a.symbol);
  if (!s.releaseLimit && p > 0) {
    const cap = rawFor(LIM.mintCap, p, a.decimals), rate = rawFor(LIM.mintDay, p, a.decimals) / 86_400n;
    await send([new sol.TransactionInstruction({ programId: PROGRAM, keys: metas([[solDeployer.publicKey, 1, 1], [STATE, 0, 0], [CFG, 0, 1], [SYS, 0, 0]]), data: Buffer.concat([Buffer.from([IX.SetReleaseLimit]), le64(cap), le64(rate > 0n ? rate : 1n)]) })]);
    s.releaseLimit = cap.toString(); save();
  }
  if (!s.token) {
    await call(ARC, st.hubSol, A.hubSol.abi, "listStock", [a.mirrorName, a.mirrorSymbol, a.decimals, hex32(MINT), hex32(VAULT_ATA), hex32(tp), hex32(CFG)]);
    s.token = getAddress(await read(ARC, st.hubSol, A.hubSol.abi, "mirrorOf", [hex32(MINT)])); save();
    log(a.mirrorSymbol, s.token);
  }
  if (!s.mintLimit && p > 0) {
    const cap = rawFor(LIM.mintCap, p, a.decimals), rate = rawFor(LIM.mintDay, p, a.decimals) / 86_400n;
    await call(ARC, st.hubSol, A.hubSol.abi, "setMintLimit", [s.token, cap, rate > 0n ? rate : 1n]);
    s.mintLimit = cap.toString(); save();
  }
}
for (const a of rhList) {
  const s = (st.rh[a.symbol] ??= {});
  const p = price.get(a.symbol);
  if (!s.listedVault) { await call(RH, st.rhVault, A.vault.abi, "listToken", [getAddress(a.underlying), 10n ** BigInt(a.decimals) / 1000n]); s.listedVault = true; save(); }
  if (!s.releaseLimit && p > 0) {
    const cap = rawFor(LIM.mintCap, p, a.decimals), rate = rawFor(LIM.mintDay, p, a.decimals) / 86_400n;
    await call(RH, st.rhVault, A.vault.abi, "setReleaseLimit", [getAddress(a.underlying), cap, rate > 0n ? rate : 1n]);
    s.releaseLimit = cap.toString(); save();
  }
  if (!s.token) {
    await call(ARC, st.hubEvm, A.hubEvm.abi, "listStock", [a.mirrorName, a.mirrorSymbol, a.decimals, getAddress(a.underlying)]);
    s.token = getAddress(await read(ARC, st.hubEvm, A.hubEvm.abi, "mirrorOf", [encodeAbiParameters([{ type: "address" }], [getAddress(a.underlying)])])); save();
    log(a.mirrorSymbol, s.token, "(Robinhood via Base)");
  }
  if (!s.mintLimit && p > 0) {
    const cap = rawFor(LIM.mintCap, p, a.decimals), rate = rawFor(LIM.mintDay, p, a.decimals) / 86_400n;
    await call(ARC, st.hubEvm, A.hubEvm.abi, "setMintLimit", [s.token, cap, rate > 0n ? rate : 1n]);
    s.mintLimit = cap.toString(); save();
  }
  if (!s.minRedeem) { await call(ARC, st.hubEvm, A.hubEvm.abi, "setMinRedeem", [s.token, 10n ** BigInt(a.decimals) / 1000n]); s.minRedeem = true; save(); }
}
const listed = assets.map((a) => ({ a, s: (a.source === "solana" ? st.sol : st.rh)[a.symbol] })).filter((x) => x.s?.token);
const tokens = listed.map((x) => x.s.token);

// ================================================================ 6. oracle (first prices by the deployer as owner)
if (!st.oracle) { st.oracle = await deploy(ARC, A.oracle, [acct.address, GUARDIAN, REPORTER]); save(); log("MirrorOracle", st.oracle); }
const unconfigured = [];
for (const t of tokens) { const f = await read(ARC, st.oracle, A.oracle.abi, "feeds", [t]); if (Number(f[5]) === 0) unconfigured.push(t); }
if (unconfigured.length) await call(ARC, st.oracle, A.oracle.abi, "configure", [unconfigured, ORACLE_HEARTBEAT]);
const firsts = [];
for (const { a, s } of listed) {
  const p = price.get(a.symbol);
  if (!(p > 0)) continue;
  const [cur] = await read(ARC, st.oracle, A.oracle.abi, "priceOf", [s.token]);
  if (cur === 0n) firsts.push([s.token, BigInt(Math.round(p * 1e8))]);
}
const nowS = BigInt(Math.floor(Date.now() / 1000) - 5);
for (let i = 0; i < firsts.length; i += 30) {
  const c = firsts.slice(i, i + 30);
  await call(ARC, st.oracle, A.oracle.abi, "confirmPrices", [c.map((x) => x[0]), c.map((x) => x[1]), c.map(() => nowS)]);
}
if (firsts.length) log("first prices confirmed:", firsts.length);
st.feeds ??= {};
for (const { a, s } of listed) {
  if (st.feeds[a.symbol] || !(price.get(a.symbol) > 0)) continue;
  await call(ARC, st.oracle, A.oracle.abi, "deployFeed", [s.token, `${a.mirrorSymbol} / USD`]);
  st.feeds[a.symbol] = await read(ARC, st.oracle, A.oracle.abi, "feedOf", [s.token]); save();
}

// ================================================================ 7. desk v5
if (!st.desk) { st.desk = await deploy(ARC, A.desk, [USDC_ARC, [st.hubSol, st.hubEvm].filter(Boolean), acct.address, QUOTE_SIGNER, FEE_WALLET, DESK_FEE_BPS, st.oracle]); save(); log("MirrorDesk v5", st.desk); }
if (!st.deskLimits) {
  const usdc = (usd) => BigInt(Math.round(usd * 1e6));
  for (let i = 0; i < tokens.length; i += 40) await call(ARC, st.desk, A.desk.abi, "setTokenLimit", [tokens.slice(i, i + 40), usdc(LIM.deskTokCap), usdc(LIM.deskTokDay) / 86_400n]);
  await call(ARC, st.desk, A.desk.abi, "setDeskLimit", [usdc(LIM.deskCap), usdc(LIM.deskDay) / 86_400n]);
  const open = listed.filter((x) => x.a.open).map((x) => x.s.token);
  if (open.length) await call(ARC, st.desk, A.desk.abi, "setOpen", [open, true]);
  st.deskLimits = true; save(); log("desk limits + open mirrors set");
}

// A later run that adds Solana plugs its hub into the desk that already trades the Robinhood one.
if (st.hubSol && !(await read(ARC, st.desk, A.desk.abi, "hubs", [st.hubSol]))) { await call(ARC, st.desk, A.desk.abi, "setHub", [st.hubSol, true]); log("desk now trades the Solana hub too"); }
st.deskLimitsFor ??= {};
const unlimited = listed.filter((x) => !st.deskLimitsFor[x.s.token]).map((x) => x.s.token);
if (st.deskLimits && unlimited.length && unlimited.length < tokens.length) {
  const usdc = (usd) => BigInt(Math.round(usd * 1e6));
  for (let i = 0; i < unlimited.length; i += 40) await call(ARC, st.desk, A.desk.abi, "setTokenLimit", [unlimited.slice(i, i + 40), usdc(LIM.deskTokCap), usdc(LIM.deskTokDay) / 86_400n]);
  const open = listed.filter((x) => x.a.open && unlimited.includes(x.s.token)).map((x) => x.s.token);
  if (open.length) await call(ARC, st.desk, A.desk.abi, "setOpen", [open, true]);
  log("desk limits set for", unlimited.length, "new mirrors");
}
for (const t of tokens) st.deskLimitsFor[t] = true;
save();

// ================================================================ 8. peg keeper + pools (opened at the oracle price; liquidity is funded after)
if (!st.keeper) { st.keeper = await deploy(ARC, A.keeper, [POOL_MANAGER, USDC_ARC, st.oracle, acct.address, GUARDIAN]); save(); log("MirrorPegKeeper", st.keeper); }
if (!st.keeperCfg) {
  await call(ARC, st.keeper, A.keeper.abi, "setParams", [30, 10_000_000_000n]); // past 0.30%, <= $10k a call
  await call(ARC, st.keeper, A.keeper.abi, "setFlowLimit", [100_000_000_000n, 2_000_000n]); // $100k, +$172.8k/day
  st.keeperCfg = true; save();
}
st.pools ??= {};
for (const sym of pools) {
  const x = listed.find((y) => y.a.symbol.toUpperCase() === sym);
  if (!x || st.pools[sym]) continue;
  await call(ARC, st.keeper, A.keeper.abi, "setMarket", [x.s.token, 500, 10]);
  await call(ARC, st.keeper, A.keeper.abi, "initializePool", [x.s.token]);
  st.pools[sym] = true; save(); log(sym, "pool opened at the oracle price (fund the keeper, then modifyLiquidity)");
}

// ================================================================ 9. app file
const appFile = env("MIRROR_APP_FILE", REHEARSAL ? null : path.join(web, "lib/generated/mirrors-mainnet.json"));
const app = {
  chainId: ARC.id, hubs: Object.fromEntries(Object.entries({ solana: st.hubSol, robinhood: st.hubEvm }).filter(([, v]) => v)), desk: st.desk, usdc: USDC_ARC,
  oracle: st.oracle, keeper: st.keeper, poolManager: getAddress(POOL_MANAGER),
  reserves: { ...(st.program ? { solana: { cluster: "mainnet", program: st.program } } : {}), robinhood: { chainId: RH.id, vault: st.rhVault } },
  // every mirror ever listed (a run for one source keeps the other's)
  assets: Object.fromEntries([...catalog, ...ALTS].map((a) => [a, (a.source === "solana" ? st.sol : st.rh)[a.symbol]]).filter(([, s]) => s?.token).map(([a, s]) => [a.symbol, { token: s.token, underlying: a.underlying, source: a.source }])),
};
if (appFile) { writeFileSync(appFile, JSON.stringify(app, null, 1) + "\n"); log("app file:", appFile); }
const spent = Object.entries(st.gas).map(([id, w]) => `${id}: ${formatEther(BigInt(w))}`).join(" · ");
log(`done: ${listed.length} mirrors. gas spent (native) ${spent}`);
log("next: seed desk inventory (deposits into the vaults), fund pools, run script/mirror-keeper.mjs, then --handoff.");
