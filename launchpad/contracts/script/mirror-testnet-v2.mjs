// Testnet deployment of UniPad mirrors v2 (Uni names, multiplier sync, Robinhood via Base), with
// real Chainlink CCIP on every hop. Resumable: progress in solana/.devnet/mirror2/state.json.
//
//   Solana devnet  --CCIP-->  Arc testnet MirrorHub      (34 Solana assets)
//   Robinhood testnet --CCIP--> Base Sepolia MirrorRelay --CCIP--> Arc testnet MirrorHubEvm (RH assets)
//   Arc testnet MirrorDesk trades both hubs.
//
//   node script/mirror-testnet-v2.mjs
// Keys: solana/.devnet/deployer.json (devnet), arcns/contracts/.env.testnet.local (Arc testnet),
// launchpad/.env.testnet.local DEPLOYER_PRIVATE_KEY (Robinhood testnet + Base Sepolia). Testnet only.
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
const { createPublicClient, createWalletClient, http, parseAbi, getAddress, decodeEventLog, encodeAbiParameters } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");

// ---------------------------------------------------------------- networks (CCIP directory, testnet)
const ARC = { id: 5042002, rpc: "https://rpc.drpc.testnet.arc.io", router: "0xdE4E7FED43FAC37EB21aA0643d9852f75332eab8", selector: 3034092155422581607n, native: "USDC" };
const RH = { id: 46630, rpc: "https://rpc.testnet.chain.robinhood.com", router: "0x30D197C6F5bE050D5525dD94d01760FaCdB67e7C", selector: 2032988798112970440n, native: "ETH" };
const BASE = { id: 84532, rpc: "https://sepolia.base.org", router: "0xD3b06cEbF099CE7DA4AcCf578aaebFDBd6e88a93", selector: 10344971235874465080n, native: "ETH" };
const SOLANA_DEVNET_SELECTOR = 16423721717087811551n;
const DEVNET = "https://api.devnet.solana.com";
const USDC_ARC = "0x3600000000000000000000000000000000000000";
const FEE_WALLET = "0xa6274c9b22C127143B201294EDdc51C344444444";
/** Robinhood assets listed on TESTNET (Arc testnet USDC is scarce); mainnet lists the whole catalog. */
const RH_TESTNET = ["ORCL", "TSM", "MU", "INTC", "COST", "BA", "BABA", "SHOP", "RIVN", "SLV", "USO", "SGOV"];
const INVENTORY_USD = 400;
const RELAY_FLOAT = 3_000_000_000_000_000n; // 0.003 ETH on Base Sepolia

// Solana program constants (same as devnet-list.mjs)
const ROUTER = new sol.PublicKey("Ccip842gzYHhvdDkSyi2YVCoAWPbYJoApMFzSxQroE9C");
const FQ = new sol.PublicKey("FeeQPGkKDeRV1MgoYfMH6L8o3KeuYjwUZrgn4LRKfjHi");
const RMN = new sol.PublicKey("RmnXLft1mSEwDgMKu2okYuHkiazxntFFcZFrrcXxYg7");
const T22 = new sol.PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const TOKEN = new sol.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = new sol.PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WSOL = new sol.PublicKey("So11111111111111111111111111111111111111112");
const LINK = new sol.PublicKey("LinkhB3afbBKb2EQQu7s7umdZceV3wcvAUJhQAfQ23L");
const LOADER = new sol.PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const SYS = sol.SystemProgram.programId;

// ---------------------------------------------------------------- state + keys
const devnetDir = path.join(contracts, "solana/.devnet");
const v2Dir = path.join(devnetDir, "mirror2");
mkdirSync(v2Dir, { recursive: true });
const stateFile = path.join(v2Dir, "state.json");
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { sol: {}, rh: {} };
const save = () => writeFileSync(stateFile, JSON.stringify(st, null, 1));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const kp = (f) => sol.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(f, "utf8"))));
const deployer = kp(path.join(devnetDir, "deployer.json"));
const programFile = path.join(v2Dir, "program.json");
if (!existsSync(programFile)) execFileSync("solana-keygen", ["new", "--no-bip39-passphrase", "-s", "-o", programFile]);
const PROGRAM = kp(programFile).publicKey;
const arcKey = readFileSync(path.resolve(contracts, "../../arcns/contracts/.env.testnet.local"), "utf8").match(/^PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1];
const evmKey = readFileSync(path.resolve(contracts, "../.env.testnet.local"), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1];
const arcAcct = privateKeyToAccount(arcKey);
const evmAcct = privateKeyToAccount(evmKey);
const catalog = JSON.parse(readFileSync(path.join(web, "lib/generated/mirrors.json"), "utf8")).assets;
const old = JSON.parse(readFileSync(path.join(devnetDir, "mirror/assets.json"), "utf8")); // v1 test mints + desk

// ---------------------------------------------------------------- EVM helpers
const chainOf = (n) => ({ id: n.id, name: String(n.id), nativeCurrency: { name: n.native, symbol: n.native, decimals: 18 }, rpcUrls: { default: { http: [n.rpc] } } });
const pub = (n) => createPublicClient({ chain: chainOf(n), transport: http(n.rpc) });
const wal = (n, a) => createWalletClient({ account: a, chain: chainOf(n), transport: http(n.rpc) });
const art = (file, name) => JSON.parse(readFileSync(path.join(contracts, "out", file, `${name}.json`), "utf8"));
async function deploy(n, acct, file, name, args) {
  const a = art(file, name);
  const h = await wal(n, acct).deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
  const r = await pub(n).waitForTransactionReceipt({ hash: h });
  if (r.status !== "success") throw new Error(`${name} deploy reverted ${h}`);
  return getAddress(r.contractAddress);
}
async function call(n, acct, address, abi, functionName, args = [], value) {
  const h = await wal(n, acct).writeContract({ address, abi, functionName, args, ...(value !== undefined ? { value } : {}) });
  const r = await pub(n).waitForTransactionReceipt({ hash: h });
  if (r.status !== "success") throw new Error(`${functionName} reverted ${h}`);
  return r;
}
const read = (n, address, abi, functionName, args = []) => pub(n).readContract({ address, abi, functionName, args });
const hubSolAbi = art("MirrorHub.sol", "MirrorHub").abi;
const hubEvmAbi = art("MirrorHubEvm.sol", "MirrorHubEvm").abi;
const vaultAbi = art("MirrorVaultEvm.sol", "MirrorVaultEvm").abi;
const relayAbi = art("MirrorRelay.sol", "MirrorRelay").abi;
const deskAbi = art("MirrorDesk.sol", "MirrorDesk").abi;
const tokAbi = art("TestStockToken.sol", "TestStockToken").abi;
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);

// ---------------------------------------------------------------- Solana helpers
const conn = new sol.Connection(DEVNET, "confirmed");
const pda = (seeds, prog = PROGRAM) => sol.PublicKey.findProgramAddressSync(seeds, prog)[0];
const b = (s) => Buffer.from(s);
const le64 = (n) => { const x = Buffer.alloc(8); x.writeBigUInt64LE(BigInt(n)); return x; };
const le32 = (n) => { const x = Buffer.alloc(4); x.writeUInt32LE(n); return x; };
const ata = (owner, mint, tp) => sol.PublicKey.findProgramAddressSync([owner.toBuffer(), tp.toBuffer(), mint.toBuffer()], ATA)[0];
const hex32 = (pk) => "0x" + Buffer.from(pk.toBytes()).toString("hex");
const STATE = pda([b("state")]), VAULT = pda([b("vault")]), SENDER = pda([b("ccip_sender")]);
async function send(ixs, signers = [], cu = 0) {
  const tx = new sol.Transaction();
  if (cu) tx.add(sol.ComputeBudgetProgram.setComputeUnitLimit({ units: cu }));
  tx.add(...ixs);
  for (let i = 0; ; i++) {
    try { return await sol.sendAndConfirmTransaction(conn, tx, [deployer, ...signers], { commitment: "confirmed" }); }
    catch (e) { if (i >= 3 || !/blockhash|429|timed out|Too Many/i.test(String(e))) throw e; await sleep(3000); }
  }
}
const ccipAccounts = () => {
  const nonce = pda([b("nonce"), le64(ARC.selector), SENDER.toBuffer()], ROUTER);
  const billing = pda([b("fee_billing_signer")], ROUTER);
  return [
    [pda([b("config")], ROUTER), 0, 0], [pda([b("dest_chain_state"), le64(ARC.selector)], ROUTER), 0, 1], [nonce, 0, 1],
    [TOKEN, 0, 0], [WSOL, 0, 0], [SYS, 0, 0], [ata(billing, WSOL, TOKEN), 0, 1], [billing, 0, 0],
    [FQ, 0, 0], [pda([b("config")], FQ), 0, 0], [pda([b("dest_chain"), le64(ARC.selector)], FQ), 0, 0],
    [pda([b("fee_billing_token_config"), WSOL.toBuffer()], FQ), 0, 0], [pda([b("fee_billing_token_config"), LINK.toBuffer()], FQ), 0, 0],
    [RMN, 0, 0], [pda([b("curses")], RMN), 0, 0], [pda([b("config")], RMN), 0, 0],
  ];
};
const metas = (rows) => rows.map(([pubkey, sg, w]) => ({ pubkey, isSigner: !!sg, isWritable: !!w }));

const prices = await fetch(`https://lite-api.jup.ag/price/v3?ids=${catalog.filter((a) => a.source === "solana").map((a) => a.underlying).join(",")}`).then((r) => r.json()).catch(() => ({}));
async function rhPrice(token) {
  const r = await fetch(`https://aggregator-api.kyberswap.com/robinhood/api/v1/routes?tokenIn=${token}&tokenOut=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168&amountIn=${10n ** 18n}`, { headers: { "x-client-id": "unipad" } }).then((x) => x.json()).catch(() => null);
  return Number(r?.data?.routeSummary?.amountOut ?? 0) / 1e6;
}

log(`Solana program v2 ${PROGRAM.toBase58()} | Arc ${arcAcct.address} | RH/Base ${evmAcct.address}`);

// ================================================================ 1. Arc hubs
if (!st.hubSol) {
  st.hubSol = await deploy(ARC, arcAcct, "MirrorHub.sol", "MirrorHub", [ARC.router, SOLANA_DEVNET_SELECTOR, arcAcct.address, arcAcct.address]);
  save(); log("Arc MirrorHub (Solana)", st.hubSol);
}
if (!st.hubEvm) {
  st.hubEvm = await deploy(ARC, arcAcct, "MirrorHubEvm.sol", "MirrorHubEvm", [ARC.router, BASE.selector, arcAcct.address, arcAcct.address]);
  save(); log("Arc MirrorHubEvm (Robinhood via Base)", st.hubEvm);
}

// ================================================================ 2. Solana program v2
if (!st.programDeployed) {
  execFileSync("solana", ["program", "deploy", path.join(contracts, "solana/mirror_vault/target/deploy/mirror_vault.so"), "--program-id", programFile, "--keypair", path.join(devnetDir, "deployer.json"), "--upgrade-authority", path.join(devnetDir, "deployer.json"), "--url", DEVNET], { stdio: "inherit" });
  st.programDeployed = true; save();
}
if (!st.solInit) {
  const data = Buffer.concat([Buffer.from([0]), ROUTER.toBuffer(), le64(ARC.selector), Buffer.from(st.hubSol.slice(2), "hex"), le32(250_000)]);
  await send([new sol.TransactionInstruction({ programId: PROGRAM, keys: metas([[deployer.publicKey, 1, 1], [STATE, 0, 1], [SYS, 0, 0], [sol.PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], LOADER)[0], 0, 0]]), data })]);
  st.solInit = true; save(); log("vault v2 initialized");
}
if (!st.hubSolWired) {
  await call(ARC, arcAcct, st.hubSol, hubSolAbi, "wireVault", [hex32(PROGRAM), hex32(SENDER), hex32(STATE), hex32(VAULT)]);
  st.hubSolWired = true; save();
}

// ================================================================ 3. Robinhood route
if (!st.rhVault) {
  st.rhVault = await deploy(RH, evmAcct, "MirrorVaultEvm.sol", "MirrorVaultEvm", [RH.router, BASE.selector, evmAcct.address]);
  save(); log("Robinhood MirrorVaultEvm", st.rhVault);
}
if (!st.relay) {
  st.relay = await deploy(BASE, evmAcct, "MirrorRelay.sol", "MirrorRelay", [BASE.router, RH.selector, ARC.selector, evmAcct.address]);
  save(); log("Base MirrorRelay", st.relay);
}
if (!st.wired) {
  if (!(await read(RH, st.rhVault, vaultAbi, "relay")) || (await read(RH, st.rhVault, vaultAbi, "relay")) === "0x0000000000000000000000000000000000000000") await call(RH, evmAcct, st.rhVault, vaultAbi, "wireRelay", [st.relay]);
  if ((await read(BASE, st.relay, relayAbi, "vault")) === "0x0000000000000000000000000000000000000000") await call(BASE, evmAcct, st.relay, relayAbi, "wire", [st.rhVault, st.hubEvm]);
  if ((await read(ARC, st.hubEvm, hubEvmAbi, "relay")) === "0x0000000000000000000000000000000000000000") await call(ARC, arcAcct, st.hubEvm, hubEvmAbi, "wireRelay", [st.relay]);
  st.wired = true; save(); log("Robinhood <-> Base <-> Arc wired (one-shot)");
}
const float = await pub(BASE).getBalance({ address: st.relay });
if (float < RELAY_FLOAT) await wal(BASE, evmAcct).sendTransaction({ to: st.relay, value: RELAY_FLOAT - float }).then((h) => pub(BASE).waitForTransactionReceipt({ hash: h }));

// ================================================================ 4. desk v4 (both hubs)
if (!st.desk) {
  st.desk = await deploy(ARC, arcAcct, "MirrorDesk.sol", "MirrorDesk", [USDC_ARC, [st.hubSol, st.hubEvm], arcAcct.address, arcAcct.address, FEE_WALLET, 30]);
  save(); log("Arc MirrorDesk v4", st.desk);
}
if (!st.usdcMoved) {
  // Reclaim the v3 desk's USDC: half funds Arc gas for the listings, half the new desk's sell side.
  const oldDesk = old.desk;
  const u = await read(ARC, USDC_ARC, erc20, "balanceOf", [oldDesk]);
  if (u > 0n) await call(ARC, arcAcct, oldDesk, deskAbi, "withdraw", [USDC_ARC, arcAcct.address, u]);
  await call(ARC, arcAcct, USDC_ARC, erc20, "transfer", [st.desk, u / 2n]);
  st.usdcMoved = true; save(); log("desk USDC", Number(u / 2n) / 1e6);
}

// ================================================================ 5. Solana assets (reuse the v1 test mints)
for (const a of catalog.filter((x) => x.source === "solana")) {
  const s = (st.sol[a.symbol] ??= { mint: old.assets[a.symbol]?.mint });
  if (!s.mint) { log(a.symbol, "no v1 test mint; skipped"); continue; }
  const tp = a.tokenProgram === T22.toBase58() ? T22 : TOKEN;
  const MINT = new sol.PublicKey(s.mint);
  const VAULT_ATA = ata(VAULT, MINT, tp);
  if (!s.added) {
    await send([new sol.TransactionInstruction({ programId: PROGRAM, keys: metas([
      [deployer.publicKey, 1, 1], [STATE, 0, 0], [pda([b("mint"), MINT.toBuffer()]), 0, 1], [MINT, 0, 0],
      [VAULT, 0, 0], [VAULT_ATA, 0, 1], [tp, 0, 0], [ATA, 0, 0], [SYS, 0, 0]]), data: Buffer.from([1]) })]);
    s.added = true; save();
  }
  if (!s.token) {
    await call(ARC, arcAcct, st.hubSol, hubSolAbi, "listStock", [`${a.mirrorName} (testnet)`, a.mirrorSymbol, a.decimals, hex32(MINT), hex32(VAULT_ATA), hex32(tp)]);
    s.token = getAddress(await read(ARC, st.hubSol, hubSolAbi, "mirrorOf", [hex32(MINT)]));
    save(); log(a.mirrorSymbol, s.token);
  }
  if (a.open && !s.open) { await call(ARC, arcAcct, st.desk, deskAbi, "setOpen", [s.token, true]); s.open = true; save(); }
  if (!s.depositSig) {
    const usd = Number(prices[a.underlying]?.usdPrice);
    if (!(usd > 0)) { log(a.symbol, "no price; no inventory"); continue; }
    const units = BigInt(Math.max(1, Math.floor((INVENTORY_USD / usd) * 10 ** a.decimals)));
    const mine = ata(deployer.publicKey, MINT, tp);
    const have = BigInt((await conn.getTokenAccountBalance(mine)).value.amount);
    if (have < units) await send([new sol.TransactionInstruction({ programId: tp, keys: metas([[MINT, 0, 1], [mine, 0, 1], [deployer.publicKey, 1, 0]]), data: Buffer.concat([Buffer.from([7]), le64(units * 2n - have)]) })]);
    const keys = metas([[deployer.publicKey, 1, 1], [STATE, 0, 1], [pda([b("mint"), MINT.toBuffer()]), 0, 0], [MINT, 0, 0], [mine, 0, 1], [VAULT_ATA, 0, 1], [tp, 0, 0], [SENDER, 0, 1], [SYS, 0, 0], [ROUTER, 0, 0], ...ccipAccounts()]);
    s.depositSig = await send([new sol.TransactionInstruction({ programId: PROGRAM, keys, data: Buffer.concat([Buffer.from([7]), le64(units), Buffer.from(st.desk.slice(2), "hex"), le64(50_000_000n)]) })], [], 300_000);
    s.inventory = units.toString(); save();
  }
}

// ================================================================ 6. Robinhood assets
for (const sym of RH_TESTNET) {
  const a = catalog.find((x) => x.source === "robinhood" && x.symbol === sym);
  if (!a) { log(sym, "not in the catalog"); continue; }
  const s = (st.rh[sym] ??= {});
  if (!s.token0) {
    s.token0 = await deploy(RH, evmAcct, "TestStockToken.sol", "TestStockToken", [`${a.name} (testnet)`, sym, 10n ** 30n]);
    save();
  }
  if (!s.listedVault) { await call(RH, evmAcct, st.rhVault, vaultAbi, "listToken", [s.token0, 10n ** 15n]); s.listedVault = true; save(); }
  if (!s.token) {
    await call(ARC, arcAcct, st.hubEvm, hubEvmAbi, "listStock", [`${a.mirrorName} (testnet)`, a.mirrorSymbol, 18, s.token0]);
    s.token = getAddress(await read(ARC, st.hubEvm, hubEvmAbi, "mirrorOf", [encodeAbiParameters([{ type: "address" }], [s.token0])]));
    save(); log(a.mirrorSymbol, s.token, "(Robinhood via Base)");
  }
  if (!s.depositTx) {
    const usd = await rhPrice(a.underlying);
    if (!(usd > 0)) { log(sym, "no price; no inventory"); continue; }
    const units = BigInt(Math.floor((INVENTORY_USD / usd) * 1e6)) * 10n ** 12n;
    await call(RH, evmAcct, s.token0, erc20, "approve", [st.rhVault, units]);
    const fee = await read(RH, st.rhVault, vaultAbi, "quoteDeposit", [s.token0, units, st.desk]);
    const r = await call(RH, evmAcct, st.rhVault, vaultAbi, "deposit", [s.token0, units, st.desk], fee + fee / 5n);
    s.depositTx = r.transactionHash; s.inventory = units.toString(); save();
    log(sym, "deposit", Number(units) / 1e18, "via Base");
  }
}

// ================================================================ 7. app view + wait for the mints
function writeApp() {
  const assets = {};
  for (const a of catalog) {
    const s = a.source === "solana" ? st.sol[a.symbol] : st.rh[a.symbol];
    if (s?.token) assets[a.symbol] = { token: s.token, underlying: a.source === "solana" ? s.mint : s.token0 };
  }
  writeFileSync(path.join(web, "lib/generated/mirrors-testnet.json"), JSON.stringify({
    chainId: ARC.id, hubs: { solana: st.hubSol, robinhood: st.hubEvm }, desk: st.desk, usdc: USDC_ARC,
    reserves: { solana: { cluster: "devnet", program: PROGRAM.toBase58() }, robinhood: { chainId: RH.id, vault: st.rhVault, rpc: RH.rpc } },
    assets,
  }, null, 1) + "\n");
  return Object.keys(assets).length;
}
log("app view:", writeApp(), "mirrors");
log("waiting for the inventory mints on Arc (Solana: minutes; Robinhood via Base: L2 finality, ~20-60 min) ...");
for (let i = 0; i < 240; i++) {
  let pending = [];
  for (const [src, set] of [["sol", st.sol], ["rh", st.rh]]) {
    for (const [sym, s] of Object.entries(set)) {
      if (!s.token || !s.inventory || s.minted) continue;
      const bal = await read(ARC, s.token, erc20, "balanceOf", [st.desk]).catch(() => 0n);
      if (bal >= BigInt(s.inventory)) { s.minted = true; save(); log(sym, "stocked on Arc", src === "rh" ? "(2 hops)" : ""); } else pending.push(sym);
    }
  }
  if (!pending.length) break;
  if (i % 6 === 0) log("pending:", pending.join(" "));
  await sleep(30_000);
}
log("done");
