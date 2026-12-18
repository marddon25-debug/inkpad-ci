// STARKPad stocks: deploy the Starknet relayer account (one time). Found 2026-12-15: the relayer account the keeper
// uses was never deployed ("Contract not found"), so every Starknet delivery failed at starknet_estimateFee and an
// outside relayer delivered ~30 s later. This deploys it, paid from its own STRK.
//
// Safety:
//  - The key is read from ~/unipad-selfhost/secrets.env INSIDE this script and never printed or written anywhere.
//  - It REFUSES unless the address computed from the key equals EXPECTED (the keeper's relayer address).
//  - DRY RUN by default: prints which account type matched, the estimated fee in STRK and the balance, sends nothing.
//  - With --send it asks you to type "yes", sends ONE DEPLOY_ACCOUNT transaction, waits for the receipt, prints the hash.
//
//   node scripts/stock-relayer-deploy.mjs            (dry run)
//   node scripts/stock-relayer-deploy.mjs --send     (deploy, after typing yes)
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { Account, RpcProvider, ec, hash, num } from "starknet";

const EXPECTED = "0x0154a3656bfa9bf49cdf28805896db376164657e511e58f6319c452d19da37a1";
const SECRETS = `${homedir()}/unipad-selfhost/secrets.env`;
const SN_RPC = process.env.STARKNET_RPC || "https://starknet-rpc.publicnode.com";
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const SEND = process.argv.includes("--send");

// The account types a plain private key can belong to (each class read on mainnet 2026-12-15).
const KINDS = [
  { name: "OpenZeppelin 0.8.1", classHash: "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564", ctor: (pub) => [pub] },
  { name: "OpenZeppelin 1.0", classHash: "0x061dac032f228abef9c6626f995015233097ae253a7f72d68552db02f2971b8f", ctor: (pub) => [pub] },
  { name: "Argent 0.4", classHash: "0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f", ctor: (pub) => ["0x0", pub, "0x1"] },
  { name: "Argent 0.3", classHash: "0x01a736d6ed154502257f02b1ccdf4d9d1089f80811cd6acad48e6b6a9d1f2003", ctor: (pub) => [pub, "0x0"] },
];

const norm = (a) => num.toHex(BigInt(a)).toLowerCase();
const die = (m) => { console.error(`STOP: ${m}`); process.exit(1); };

// the two settings, read here only (values never printed)
const env = readFileSync(SECRETS, "utf8");
const get = (k) => (env.match(new RegExp(`^${k}=["']?(0x[0-9a-fA-F]{1,64})["']?\\s*$`, "m")) ?? [])[1];
const key = get("MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET");
const addrSet = get("MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET");
if (!key) die("MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET is not in secrets.env.");
if (!addrSet || norm(addrSet) !== norm(EXPECTED)) die(`the relayer address in secrets.env is not ${EXPECTED}.`);

const pub = ec.starkCurve.getStarkKey(key);
const kind = KINDS.find((k) => norm(hash.calculateContractAddressFromHash(pub, k.classHash, k.ctor(pub), 0)) === norm(EXPECTED));
if (!kind) die("the key does not give this address for any standard account type. The account was probably made in a wallet app (Argent X / Braavos / Ready): open it there and send any small transaction (for example 0.01 STRK to yourself). The wallet deploys it with that transaction.");
console.log(`Key matches ${EXPECTED} as a ${kind.name} account.`);

const provider = new RpcProvider({ nodeUrl: SN_RPC });
const deployed = await provider.getClassHashAt(EXPECTED).then(() => true, () => false);
if (deployed) { console.log("Already deployed: nothing to do."); process.exit(0); }
const bal = await provider.callContract({ contractAddress: STRK, entrypoint: "balance_of", calldata: [EXPECTED] }).then((r) => BigInt(r[0]) + (BigInt(r[1] ?? 0) << 128n));
const acct = new Account({ provider, address: EXPECTED, signer: key });
const payload = { classHash: kind.classHash, constructorCalldata: kind.ctor(pub), addressSalt: pub, contractAddress: EXPECTED };
const est = await acct.estimateAccountDeployFee(payload);
const fee = BigInt(est.overall_fee ?? est.overallFee ?? 0);
const strk = (w) => (Number(w) / 1e18).toFixed(4);
console.log(`STRK balance: ${strk(bal)}   estimated deploy fee: ${strk(fee)} STRK`);
if (bal < fee * 2n) die("not enough STRK for the deploy with margin.");
if (!SEND) { console.log("DRY RUN: nothing sent. Run again with --send to deploy."); process.exit(0); }

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ans = (await rl.question(`Deploy ${EXPECTED} now (one DEPLOY_ACCOUNT, about ${strk(fee)} STRK)? Type yes: `)).trim();
rl.close();
if (ans !== "yes") die("not confirmed.");
const r = await acct.deployAccount(payload);
console.log(`sent: ${r.transaction_hash}`);
const rc = await provider.waitForTransaction(r.transaction_hash);
console.log(`done: ${r.transaction_hash} (${rc.execution_status ?? rc.finality_status ?? "accepted"})`);
console.log(`https://voyager.online/tx/${r.transaction_hash}`);
