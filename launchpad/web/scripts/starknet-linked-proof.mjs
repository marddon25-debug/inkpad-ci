// Proof for the STARKPad linked account (lib/starknet/linkedAccount.ts) on a TEST network only.
//
//   node --experimental-strip-types scripts/starknet-linked-proof.mjs simulate   # Sepolia: deploy + transfer, simulated
//   RPC=http://127.0.0.1:5050 node --experimental-strip-types scripts/starknet-linked-proof.mjs devnet
//   RPC=<mainnet rpc> SIMULATE_MAINNET=1 ... simulate   # mainnet fee measurement, simulation only (nothing is sent)
//   PROOF_EVM_KEY=<throwaway 0x key> node --experimental-strip-types scripts/starknet-linked-proof.mjs execute
//                                       # Sepolia, real: prints the linked address to fund (~2 STRK), then deploys
//                                       # it and sends 0.1 STRK, each signed through personal_sign; prints tx hashes
//                                       # starknet-devnet forked from Sepolia: real deploy + transfer, prints tx hashes
//
// A fresh throwaway EVM key is generated every run (never funded on any real network). Its personal_sign stands in
// for MetaMask: it signs the same EIP-191 bytes MetaMask's personal_sign signs. Refuses any mainnet chain id.
import { register } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
const L = await import("../lib/starknet/linkedAccount.ts");
const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
const { Account, RpcProvider, constants, transaction, CallData, cairo, num } = await import("starknet");

const mode = process.argv[2] || "simulate";
const RPC = process.env.RPC || "https://starknet-sepolia-rpc.publicnode.com";
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const provider = new RpcProvider({ nodeUrl: RPC });
const chainId = await provider.getChainId();
// Mainnet is allowed ONLY for `simulate` with SIMULATE_MAINNET=1 (starknet_simulateTransactions sends nothing; used to
// measure the real mainnet fee). Every other path refuses mainnet.
if (chainId === constants.StarknetChainId.SN_MAIN && !(mode === "simulate" && process.env.SIMULATE_MAINNET === "1")) throw new Error("refusing: mainnet");
console.log("rpc", RPC, "chain", chainId);

const evm = privateKeyToAccount(mode === "execute" && process.env.PROOF_EVM_KEY ? process.env.PROOF_EVM_KEY : generatePrivateKey());
let signatures = 0;
const personalSign = async (bytes) => { signatures++; return evm.signMessage({ message: { raw: bytes } }); };
const signer = new L.LinkedEvmSigner(evm.address, personalSign);
const address = L.linkedAddressForEvm(evm.address);
console.log("throwaway EVM", evm.address, "\nlinked Starknet", address);
const account = new Account({ provider, address, signer, cairoVersion: "1" });
const deploy = L.linkedDeployPayload(evm.address);
const to = "0x" + "5".repeat(63);

if (mode === "simulate") {
  // deploy_account then an INVOKE (STRK approve: needs no balance), both signed through personal_sign, validated by the
  // real Ready v0.4 class on Sepolia. SKIP_FEE_CHARGE: the account is never funded.
  const bounds = { l1_gas: { max_amount: 0n, max_price_per_unit: 0n }, l2_gas: { max_amount: 30_000_000n, max_price_per_unit: 20_000_000_000n }, l1_data_gas: { max_amount: 2_000n, max_price_per_unit: 100_000n } };
  const base = { version: "0x3", chainId, resourceBounds: bounds, tip: 0n, paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: "L1", feeDataAvailabilityMode: "L1" };
  const dSig = await signer.signDeployAccountTransaction({ ...base, classHash: deploy.classHash, constructorCalldata: deploy.constructorCalldata, addressSalt: deploy.addressSalt, contractAddress: address, nonce: 0n });
  const call = { contractAddress: STRK, entrypoint: "approve", calldata: CallData.compile([to, cairo.uint256(1n)]) };
  const iSig = await signer.signTransaction([call], { ...base, walletAddress: address, nonce: 1n, cairoVersion: "1" });
  const rb = (b) => ({ l1_gas: { max_amount: num.toHex(b.l1_gas.max_amount), max_price_per_unit: num.toHex(b.l1_gas.max_price_per_unit) }, l2_gas: { max_amount: num.toHex(b.l2_gas.max_amount), max_price_per_unit: num.toHex(b.l2_gas.max_price_per_unit) }, l1_data_gas: { max_amount: num.toHex(b.l1_data_gas.max_amount), max_price_per_unit: num.toHex(b.l1_data_gas.max_price_per_unit) } });
  const common = { version: "0x3", resource_bounds: rb(bounds), tip: "0x0", paymaster_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" };
  const txs = [
    { type: "DEPLOY_ACCOUNT", ...common, nonce: "0x0", signature: dSig, class_hash: deploy.classHash, contract_address_salt: deploy.addressSalt, constructor_calldata: deploy.constructorCalldata.map((x) => num.toHex(x)) },
    { type: "INVOKE", ...common, nonce: "0x1", signature: iSig, sender_address: address, calldata: transaction.getExecuteCalldata([call], "1").map((x) => num.toHex(x)), account_deployment_data: [] },
  ];
  const body = { jsonrpc: "2.0", id: 1, method: "starknet_simulateTransactions", params: { block_id: "latest", transactions: txs, simulation_flags: ["SKIP_FEE_CHARGE"] } };
  const res = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  if (res.error) { console.log("SIMULATION ERROR", JSON.stringify(res.error).slice(0, 2000)); process.exit(1); }
  for (const [i, r] of res.result.entries()) {
    const t = r.transaction_trace;
    const rev = t.execute_invocation?.revert_reason || t.constructor_invocation?.revert_reason;
    const steps = t.execution_resources?.l2_gas ?? JSON.stringify(t.execution_resources);
    console.log(`#${i} ${t.type}: ${rev ? "REVERTED " + rev : "ok"} | validate ${t.validate_invocation ? "ran" : "-"} | l2_gas ${steps} | fee ${r.fee_estimation?.overall_fee}`);
    if (rev) process.exit(1);
  }
  console.log("personal_sign prompts:", signatures, "\nSIMULATION PASSED on", chainId);
} else if (mode === "devnet" || mode === "execute") {
  // devnet: fund from devnet's predeployed account #0 (devnet's public test key, printed by devnet itself).
  // execute (Sepolia): the throwaway key comes from PROOF_EVM_KEY (a key YOU generated for this, never a real one) so
  // the address can be funded first: run once to print the address, send it ~2 Sepolia STRK, run again.
  if (mode === "devnet") {
    const pre = (await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "devnet_getPredeployedAccounts", params: {} }) })).json()).result[0];
    const funder = new Account({ provider, address: pre.address, signer: pre.private_key, cairoVersion: "1" });
    const fund = await funder.execute({ contractAddress: STRK, entrypoint: "transfer", calldata: CallData.compile([address, cairo.uint256(50n * 10n ** 18n)]) });
    await provider.waitForTransaction(fund.transaction_hash);
    console.log("fund 50 STRK      ", fund.transaction_hash);
  } else {
    const bal = BigInt((await provider.callContract({ contractAddress: STRK, entrypoint: "balance_of", calldata: [address] }))[0]);
    console.log("linked STRK balance", Number(bal) / 1e18);
    if (bal < 15n * 10n ** 17n) { console.log("Fund", address, "with ~2 Sepolia STRK, then run again with the same PROOF_EVM_KEY."); process.exit(2); }
  }
  // same path as lib/client/linkedStarknet.ts: SKIP_VALIDATE estimate + the EIP-191 validation margin, one signature
  const dEst = await account.estimateAccountDeployFee(deploy, { tip: 0n });
  const d = await account.deployAccount(deploy, { tip: 0n, resourceBounds: L.withValidateMargin(dEst.resourceBounds) });
  const dr = await provider.waitForTransaction(d.transaction_hash);
  console.log("deploy_account    ", d.transaction_hash, dr.execution_status, "fee", dr.actual_fee?.amount);
  const xfer = { contractAddress: STRK, entrypoint: "transfer", calldata: CallData.compile([to, cairo.uint256(mode === "execute" ? 10n ** 17n : 10n ** 18n)]) };
  const tEst = await account.estimateInvokeFee(xfer, { tip: 0n });
  const t = await account.execute(xfer, { tip: 0n, resourceBounds: L.withValidateMargin(tEst.resourceBounds) });
  const tr = await provider.waitForTransaction(t.transaction_hash);
  console.log("transfer 1 STRK   ", t.transaction_hash, tr.execution_status, "fee", tr.actual_fee?.amount);
  const bal = await provider.callContract({ contractAddress: STRK, entrypoint: "balance_of", calldata: [to] });
  console.log("recipient STRK wei", BigInt(bal[0]).toString());
  const cls = await provider.getClassHashAt(address);
  console.log("deployed class    ", cls, cls === L.LINKED_ACCOUNT_CLASS ? "(Ready v0.4)" : "MISMATCH");
  console.log("personal_sign prompts:", signatures);
}
