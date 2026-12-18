#!/usr/bin/env node
// InitializeConfig (and optionally ProposeAdmin / AcceptAdmin) for the UniPad Solana program on ANY
// cluster, signed by a keypair FILE the operator passes. Simulates by default; sends only with
// --send, and on mainnet only with --send --mainnet. Reads no key on its own. See
// contracts/solana/MAINNET.md for the full owner runbook.
//
//   node --experimental-strip-types scripts/sol-init-config.mjs --rpc URL --keypair FILE --treasury ADDR \
//        [--program ID] [--propose-admin ADDR] [--send] [--mainnet]
//   node --experimental-strip-types scripts/sol-init-config.mjs --rpc URL --accept-admin FILE [--program ID] [--send] [--mainnet]
//
// --keypair is the program's UPGRADE AUTHORITY (only it can initialize; it becomes the admin).
// --propose-admin adds ProposeAdmin(new) in the same transaction; the new admin then runs
// --accept-admin with its own keypair file (or, for a Squads vault, a custom tx: data 0x03,
// accounts [vault signer, config writable]).
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const sol = await import("../lib/sol/padSol.ts");
const { address, createKeyPairSignerFromBytes, AccountRole } = await import("@solana/kit");

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const flag = (n) => process.argv.includes(n);
const fail = (m) => { console.error(`error: ${m}`); process.exit(2); };

const RPC_URL = arg("--rpc") ?? fail("--rpc URL is required");
const PROGRAM = address(arg("--program") ?? "ENuEKmnt2awMaxLvZCDjAn2X53j1FTCkqS9dxEYMRKXx");
const SEND = flag("--send");
const loadSigner = async (file) => createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(file, "utf8"))));

const rpc = sol.solRpc(RPC_URL);
const genesis = await rpc.call("getGenesisHash", []);
const isMainnet = genesis === MAINNET_GENESIS;
if (SEND && isMainnet && !flag("--mainnet")) fail("this RPC is MAINNET: add --mainnet to send for real");
const config = await sol.configPda(PROGRAM);

async function run(signer, ixs, label) {
  const lifetime = await rpc.getLatestBlockhash();
  const tx = sol.compileTx(signer.address, ixs, lifetime);
  const sim = await rpc.simulate(tx);
  if (sim.err) throw new sol.SolTxError(sim.err, sim.logs, PROGRAM);
  console.log(`${label}: simulation OK (${sim.unitsConsumed ?? "?"} CU)`);
  if (!SEND) { console.log("dry run: nothing sent (add --send)"); return null; }
  const signed = await sol.addKeyPairSignatures(tx, [signer.keyPair]);
  const ex = await sol.sendAndConfirm(rpc, signed, lifetime, PROGRAM);
  console.log(`${label}: ${ex.signature}`);
  return ex.signature;
}

console.log(`cluster ${isMainnet ? "MAINNET" : genesis}  program ${PROGRAM}  config ${config}`);
const prog = await rpc.getAccount(PROGRAM);
if (!prog?.executable) fail("the program is not deployed at that id on this cluster");

const acceptFile = arg("--accept-admin");
if (acceptFile) {
  const signer = await loadSigner(acceptFile);
  const cfg = await sol.readConfig(rpc, PROGRAM);
  if (!cfg) fail("config not initialized yet");
  if (cfg.pendingAdmin !== signer.address) fail(`pending admin is ${cfg.pendingAdmin}, not ${signer.address}`);
  await run(signer, [{ programAddress: PROGRAM, accounts: [{ address: signer.address, role: AccountRole.READONLY_SIGNER }, { address: config, role: AccountRole.WRITABLE }], data: new Uint8Array([sol.IX.AcceptAdmin]) }], "AcceptAdmin");
} else {
  const signer = await loadSigner(arg("--keypair") ?? fail("--keypair FILE (the upgrade authority) is required"));
  const treasury = address(arg("--treasury") ?? fail("--treasury ADDR is required"));
  const existing = await sol.readConfig(rpc, PROGRAM);
  if (existing) { console.log(`config already initialized: admin ${existing.admin} treasury ${existing.treasury} feeBps ${existing.feeBps}`); process.exit(0); }
  // The loader-v3 ProgramData holds the upgrade authority at bytes 13..45 (Option<Pubkey> at 12).
  const pd = await rpc.getAccount(await sol.programDataPda(PROGRAM));
  if (!pd || pd.data[12] !== 1) fail("program has no upgrade authority (already --final?); InitializeConfig can no longer run");
  const auth = sol.addressFromBytes(pd.data.slice(13, 45));
  if (auth !== signer.address) fail(`upgrade authority is ${auth}, the keypair is ${signer.address}`);
  const ixs = [await sol.initializeConfigIx(PROGRAM, signer.address, treasury)];
  const next = arg("--propose-admin");
  if (next) {
    const data = new Uint8Array(33); data[0] = sol.IX.ProposeAdmin; data.set(sol.addressBytes(next), 1);
    ixs.push({ programAddress: PROGRAM, accounts: [{ address: signer.address, role: AccountRole.READONLY_SIGNER }, { address: config, role: AccountRole.WRITABLE }], data });
  }
  await run(signer, ixs, next ? "InitializeConfig + ProposeAdmin" : "InitializeConfig");
  const cfg = await sol.readConfig(rpc, PROGRAM);
  if (cfg) console.log(`config: admin ${cfg.admin} pendingAdmin ${cfg.pendingAdmin} treasury ${cfg.treasury} feeBps ${cfg.feeBps} creatorShareBps ${cfg.creatorShareBps}`);
}
