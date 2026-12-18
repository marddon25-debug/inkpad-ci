#!/usr/bin/env node
// InitializeConfig for the Pad Solana program on DEVNET, signed by its upgrade authority (the
// devnet-only deployer key in launchpad/contracts/solana/.devnet/deployer.json, 0600). Idempotent:
// exits 0 when the config already exists. Treasury = the same devnet deployer.
//   node --experimental-strip-types scripts/sol-devnet-init.mjs
import { readFileSync } from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const sol = await import("../lib/sol/padSol.ts");
const { address, createKeyPairSignerFromBytes } = await import("@solana/kit");

const here = path.dirname(fileURLToPath(import.meta.url));
const PROGRAM = address("ENuEKmnt2awMaxLvZCDjAn2X53j1FTCkqS9dxEYMRKXx");
const RPC_URL = "https://api.devnet.solana.com";
const keyFile = path.resolve(here, "../../contracts/solana/.devnet/deployer.json");
const authority = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(keyFile, "utf8"))));
const rpc = sol.solRpc(RPC_URL);

const existing = await sol.readConfig(rpc, PROGRAM);
if (existing) { console.log("config already initialized; admin", existing.admin); process.exit(0); }
const ixs = [await sol.initializeConfigIx(PROGRAM, authority.address, authority.address)];
const lifetime = await rpc.getLatestBlockhash();
const tx = sol.compileTx(authority.address, ixs, lifetime);
const sim = await rpc.simulate(tx);
if (sim.err) throw new sol.SolTxError(sim.err, sim.logs, PROGRAM);
const signed = await sol.addKeyPairSignatures(tx, [authority.keyPair]);
const ex = await sol.sendAndConfirm(rpc, signed, lifetime, PROGRAM);
const cfg = await sol.readConfig(rpc, PROGRAM);
console.log("InitializeConfig", ex.signature, "admin", cfg?.admin, "treasury", cfg?.treasury, "feeBps", cfg?.feeBps);
