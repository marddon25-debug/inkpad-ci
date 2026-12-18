#!/usr/bin/env node
/**
 * The shipped browser write path against the deployed BNB-testnet V2 stack on a local fork.
 * No public transaction is sent: this refuses any endpoint where Anvil account #0 does not
 * have its standard 10,000 native-coin balance.
 *
 *   anvil --fork-url https://bsc-testnet-rpc.publicnode.com --port 8697 --silent
 *   FORK_RPC=http://127.0.0.1:8697 node script/prove-bnb-testnet-app.mjs
 */
import { webcrypto } from "node:crypto";
import { register } from "node:module";

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8697";
process.env.NODE_ENV = "development";
process.env.NEXT_PUBLIC_CHAINS = "bnb-testnet";
process.env.NEXT_PUBLIC_RPC_BNB_TESTNET = RPC;
if (!globalThis.crypto) globalThis.crypto = webcrypto;

register(new URL("./lib/app-loader.mjs", import.meta.url).href);

const { createPublicClient, defineChain, formatUnits, http, parseAbi } = await import("viem");
const core = await import("wagmi/actions");
const { wagmiConfig } = await import("@/lib/wagmi");
const exec = await import("@/lib/client/exec");

const chain = defineChain({
  id: 97,
  name: "BNB Testnet fork",
  nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
const pub = createPublicClient({ chain, transport: http(RPC) });
const burner = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const native = await pub.getBalance({ address: burner });
if (native < 1_000n * 10n ** 18n || (await pub.getChainId()) !== 97) {
  throw new Error(`${RPC} is not a local Anvil fork of BNB testnet; refusing to sign`);
}

const mock = wagmiConfig.connectors.find((c) => c.id === "mock");
if (!mock) throw new Error("the development burner connector is unavailable");
const connected = await core.connect(wagmiConfig, { connector: mock });
if (connected.accounts[0].toLowerCase() !== burner.toLowerCase()) throw new Error("unexpected signer");

const WBNB = "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd";
const rules = await exec.v2QuoteRules("bnb-testnet", WBNB);
if (!rules.allowed) throw new Error("the deployed launcher no longer allows WBNB");
const amount = rules.minLiquidity > 10n ** 17n ? rules.minLiquidity : 10n ** 17n;
const launched = await exec.launchV2Client("bnb-testnet", {
  name: "App Path Proof",
  symbol: "APPROOF",
  metadataURI: JSON.stringify({ pitch: "local fork only" }),
  category: 1,
  taxBps: 200,
  lpMode: 0,
  launchTaxBps: 0,
  launchTaxDuration: 0,
  quote: WBNB,
  quoteAmount: formatUnits(amount, rules.decimals),
  lockDuration: 90 * 86400,
  holdersBps: 0,
  marketingBps: 0,
});

const tokenAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const buyQuote = await exec.quoteTrade("bnb-testnet", launched.token, "buy", "0.01");
if (buyQuote.expectedOut <= 0n) throw new Error("the app returned an empty buy quote");
const buy = await exec.tradeClient("bnb-testnet", launched.token, "buy", "0.01");
const balance = await pub.readContract({ address: launched.token, abi: tokenAbi, functionName: "balanceOf", args: [burner] });
if (balance <= 0n) throw new Error("the app buy delivered no tokens");

const sellAmount = balance / 3n;
const sellQuote = await exec.quoteTrade("bnb-testnet", launched.token, "sell", formatUnits(sellAmount, 18));
if (sellQuote.expectedOut <= 0n) throw new Error("the app returned an empty sell quote");
const sell = await exec.tradeClient("bnb-testnet", launched.token, "sell", formatUnits(sellAmount, 18));

console.log(`launch ${launched.txHash}`);
console.log(`token  ${launched.token}`);
console.log(`pair   ${launched.pair}`);
console.log(`buy    ${buy.txHash} expected=${buy.expectedOut} min=${buy.minOut}`);
console.log(`sell   ${sell.txHash} expected=${sell.expectedOut} min=${sell.minOut}`);
console.log("PASS: shipped create, direct-V2 quote, buy and sell paths completed on a local BNB-testnet fork");
