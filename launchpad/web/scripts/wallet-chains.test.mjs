// The wallet allowlist (lib/walletChains.ts): ONE env var decides which chains offer a wallet
// connection. Default Arc, Solana and Robinhood; every other chain is hidden from connect.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const W = await import("../lib/walletChains.ts");

const def = W.parseWalletChains(undefined);

test("default allowlist: Arc, Solana, Robinhood and the launchpad's mainnet chains", () => {
  assert.deepEqual(def, ["arc", "solana", "robinhood", "bnb", "base", "monad", "zksync", "starknet"]);
  assert.deepEqual(W.parseWalletChains(""), def);
  assert.deepEqual(W.parseWalletChains("  "), def);
});

test("allowed chain keys match by family, mainnet and testnet", () => {
  for (const k of ["arc-mainnet", "arc", "robinhood", "robinhood-testnet", "solana-mainnet", "solana-devnet",
    "bsc-mainnet", "base-mainnet", "monad-mainnet", "zksync-mainnet", "starknet"]) {
    assert.equal(W.isWalletChain(k, def), true, k);
  }
});

test("every other chain is hidden from connect", () => {
  for (const k of ["sui-mainnet", "aptos-mainnet", "ton-mainnet", "near-mainnet", "tron-mainnet",
    "stellar-mainnet", "ethereum-mainnet", "arbitrum-mainnet", "polygon-mainnet", "", null, undefined]) {
    assert.equal(W.isWalletChain(k, def), false, String(k));
  }
});

test("EVM chain ids: the allowed chains only", () => {
  for (const id of [5042, 5042002, 4663, 46630, 56, 8453, 143, 324]) assert.equal(W.isWalletChainId(id, def), true, String(id));
  for (const id of [1, 42161, 10, 137]) assert.equal(W.isWalletChainId(id, def), false, String(id));
});

test("wallet networks: EVM, Solana and Starknet offered, the rest not", () => {
  assert.deepEqual(W.walletNetworksOnly(["evm", "solana", "sui", "aptos", "starknet", "near", "stellar", "tron"], def), ["evm", "solana", "starknet"]);
  // Solana alone: no EVM connection at all.
  assert.equal(W.isWalletNetwork("evm", W.parseWalletChains("solana")), false);
});

test("adding a chain back is one entry", () => {
  const three = W.parseWalletChains("arc,solana,robinhood");
  assert.equal(W.isWalletChain("base-mainnet", three), false);
  assert.equal(W.isWalletNetwork("starknet", three), false);
  const more = W.parseWalletChains("arc,solana,robinhood,sui,base,bsc");
  assert.equal(W.isWalletChain("sui-mainnet", more), true);
  assert.equal(W.isWalletNetwork("sui", more), true);
  assert.equal(W.isWalletChain("base-mainnet", more), true);
  assert.equal(W.isWalletChain("bsc-mainnet", more), true);
  assert.equal(W.isWalletChainId(56, more), true);
  assert.equal(W.isWalletChain("aptos-mainnet", more), false);
  // unknown and duplicate entries are dropped
  assert.deepEqual(W.parseWalletChains("arc, ARC ,nonsense,solana"), ["arc", "solana"]);
});

test("the note names the allowed chains, no em dash", () => {
  assert.equal(W.walletChainsNote(W.parseWalletChains("arc,solana,robinhood")), "Wallet connection is available on Arc, Solana and Robinhood for now");
  assert.equal(W.walletChainsNote(def), "Wallet connection is available on Arc, Solana, Robinhood, BNB Chain, Base, Monad, zkSync and Starknet for now");
  assert.equal(W.walletChainsNote(["arc"]), "Wallet connection is available on Arc for now");
  assert.ok(!W.WALLET_CHAINS_NOTE.includes("—"));
});
