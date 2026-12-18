// Sends what's left in the mainnet dust test wallets back to addresses the owner names. The owner runs it:
//   node scripts/refund-dust.mjs <starknet-address> [arc-address]
// Starknet: all STRK on the dust account (0x031d…94c3) minus a fee margin. Arc: all USDC on 0x1507…e461 minus gas.
// Keys come from launchpad/contracts/crosschain/.starknet-mainnet-dust/account.json and launchpad/.env.mainnet-dust.local.
import { readFileSync } from "node:fs";
import { Account, RpcProvider, CallData, uint256 } from "starknet";
import { createPublicClient, createWalletClient, http, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const [snDest, arcDest] = process.argv.slice(2);
if (!/^0x[0-9a-fA-F]{1,64}$/.test(snDest ?? "")) throw new Error("usage: node scripts/refund-dust.mjs <starknet-address> [arc-address]");
if (arcDest && !/^0x[0-9a-fA-F]{40}$/.test(arcDest)) throw new Error("arc address must be 0x + 40 hex");

const root = new URL("../../", import.meta.url);
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const SN_ACCOUNT = "0x031d8d647c960637e4da07f4cb96b65a368aedd6c3201f9c3274fe2d917f94c3";

const provider = new RpcProvider({ nodeUrl: "https://starknet-rpc.publicnode.com" });
const snKey = JSON.parse(readFileSync(new URL("contracts/crosschain/.starknet-mainnet-dust/account.json", root), "utf8")).privateKey;
const acct = new Account({ provider, address: SN_ACCOUNT, signer: snKey });
const [lo, hi] = (await provider.callContract({ contractAddress: STRK, entrypoint: "balance_of", calldata: [SN_ACCOUNT] })).map(BigInt);
const bal = lo + (hi << 128n);
const margin = 2n * 10n ** 18n; // 2 STRK covers the transfer fee with room
if (bal > margin) {
  const amount = bal - margin;
  const { transaction_hash } = await acct.execute({ contractAddress: STRK, entrypoint: "transfer", calldata: CallData.compile({ recipient: snDest, amount: uint256.bnToUint256(amount) }) });
  await provider.waitForTransaction(transaction_hash);
  console.log(`Starknet: sent ${formatEther(amount)} STRK to ${snDest}: ${transaction_hash}`);
} else console.log(`Starknet: only ${formatEther(bal)} STRK, nothing to send`);

if (arcDest) {
  const key = readFileSync(new URL(".env.mainnet-dust.local", root), "utf8").match(/^DUST_EVM_KEY=(0x[0-9a-fA-F]{64})/m)[1];
  const account = privateKeyToAccount(key);
  const chain = { id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.mainnet.arc.io"] } } };
  const pc = createPublicClient({ chain, transport: http() });
  const wc = createWalletClient({ chain, account, transport: http() });
  const [b, gp] = await Promise.all([pc.getBalance({ address: account.address }), pc.getGasPrice()]);
  const fee = 21_000n * gp * 2n;
  if (b > fee) {
    const hash = await wc.sendTransaction({ to: arcDest, value: b - fee, gas: 21_000n, gasPrice: gp });
    await pc.waitForTransactionReceipt({ hash });
    console.log(`Arc: sent ${formatEther(b - fee)} USDC to ${arcDest}: ${hash}`);
  } else console.log(`Arc: only ${formatEther(b)} USDC, nothing to send`);
}
