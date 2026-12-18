// Local coin + chain logos (lib/coinLogos.ts): every core coin and chain is a local file that exists and is safe,
// tokens resolve by ADDRESS only (a lookalike never borrows a mark), and the shared components prefer them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { existsSync, readFileSync } from "node:fs";
register(new URL("./alias-hook.mjs", import.meta.url));
const L = await import("../lib/coinLogos.ts");
const W = await import("../lib/starknet/payWith.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const pub = (p) => new URL(`../public${p}`, import.meta.url);

test("every local logo file exists; SVGs carry no script, handlers or remote refs", () => {
  const all = [...Object.values(L.LOCAL_TOKEN), ...Object.values(L.LOCAL_CHAIN)];
  for (const p of all) {
    assert.ok(existsSync(pub(p)), p);
    if (p.endsWith(".svg")) assert.doesNotMatch(readFileSync(pub(p), "utf8"), /<script|\bon[a-z]+=|javascript:|href="https?:|<foreignObject/i, p);
  }
  for (const s of ["SOL", "ETH", "BNB", "USDC", "USDT", "DAI", "USDG", "STRK", "WBTC", "STRKBTC", "ZEC", "STARKPAD"]) assert.ok(L.LOCAL_TOKEN[s], s);
  for (const c of ["solana", "ethereum", "bnb", "base", "arbitrum", "robinhood", "arc", "starknet"]) assert.ok(L.LOCAL_CHAIN[c], c);
});

test("chains resolve from every spelling the app uses", () => {
  const c = (k, id) => L.logoChain(k, id);
  assert.equal(c("BASE_MAINNET"), "base");
  assert.equal(c("base-sepolia"), "base");
  assert.equal(c("BSC_MAINNET"), "bnb");
  assert.equal(c("bsc"), "bnb");
  assert.equal(c("ETHEREUM_MAINNET"), "ethereum");
  assert.equal(c("ARBITRUM_MAINNET"), "arbitrum");
  assert.equal(c("SOLANA_MAINNET"), "solana");
  assert.equal(c("ROBINHOOD_MAINNET"), "robinhood");
  assert.equal(c("STARKNET"), "starknet");
  assert.equal(c("starknet-sepolia"), "starknet");
  assert.equal(c("arc"), "arc");
  assert.equal(c("lifi:42161"), "arbitrum");
  assert.equal(c("whatever", 4663), "robinhood");
  assert.equal(c("POLYGON_MAINNET"), undefined, "no local file: the provider logo / drawn mark stays");
  assert.equal(c("arcadia"), undefined, "a prefix is not a match");
});

test("tokens: by address only, natives need their chain, a lookalike or unknown gets nothing", () => {
  const t = L.localTokenLogo;
  assert.equal(t("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"), L.LOCAL_TOKEN.STRK);
  assert.equal(t("0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"), L.LOCAL_TOKEN.STRK, "unpadded Starknet address");
  assert.equal(t("0x053830cfeb8162d2b672790c3cef24b44921202b968d8b49e16c366920410f8d"), undefined, "the lookalike 'STRK' gets no mark");
  assert.equal(t("0x0787150e306e6eae6e3f79dea881770e8bbff2c1b8eb490f969669ee945b3135"), L.LOCAL_TOKEN.STRKBTC);
  assert.equal(t("0x05ce53b9b68fb8e9ecab9283a96d97948914733fd6ed8d9a53a276a419497841"), L.LOCAL_TOKEN.ZEC);
  assert.equal(t("0x57912720381af14b0e5c87aa4718ed5e527eab60b3801ebf702ab09139e38b"), L.LOCAL_TOKEN.WSTETH);
  assert.equal(t("0x28d709c875c0ceac3dce7065bec5328186dc89fe254527084d1689910954b0a"), L.LOCAL_TOKEN.XSTRK);
  assert.equal(t("0x75afe6402ad5a5c20dd25e10ec3b3986acaa647b77e4ae24b0cbc9a54a27a87"), L.LOCAL_TOKEN.EKUBO);
  assert.equal(t("0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779"), L.LOCAL_TOKEN.STARKPAD);
  assert.equal(t("0x833589FCD6EDB6E08F4C7C32D4F71B54BDA02913"), L.LOCAL_TOKEN.USDC, "EVM: case-insensitive");
  assert.equal(t("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), L.LOCAL_TOKEN.USDC);
  assert.equal(t("epjfwdd5aufqssqem2qn1xzybapc8g4wegGkzwytdt1v"), undefined, "Solana: case-sensitive");
  assert.equal(t("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"), L.LOCAL_TOKEN.USDG);
  assert.equal(t("0x0000000000000000000000000000000000000000", "BSC_MAINNET"), L.LOCAL_TOKEN.BNB);
  assert.equal(t("0x0000000000000000000000000000000000000000", "BASE_MAINNET"), L.LOCAL_TOKEN.ETH);
  assert.equal(t("11111111111111111111111111111111", "SOLANA_MAINNET"), L.LOCAL_TOKEN.SOL);
  assert.equal(t("0x0000000000000000000000000000000000000000"), undefined, "a native without its chain: unknown");
  assert.equal(t("", "BASE_MAINNET"), undefined, "no address: never a native guess");
  assert.equal(t(undefined, "SOLANA_MAINNET"), undefined);
  assert.equal(t("0x1111111111111111111111111111111111111111"), undefined);
});

test("every Pay with source has a local logo; no hotlinked CDN remains in the pay catalog", () => {
  for (const s of W.PAY_SOURCES.filter((x) => x.where === "chain")) {
    assert.ok(s.logo.startsWith("/logos/"), s.key);
    assert.equal(L.localTokenLogo(s.address, s.chain), s.logo, `${s.key} resolves by address to the same file`);
  }
  for (const c of W.PAY_CHAINS) assert.ok(c.logo.startsWith("/logos/chains/"), c.key);
  assert.doesNotMatch(read("lib/starknet/payWith.ts"), /cdn\.layerswap|coinmarketcap/);
  assert.match(read("lib/starknet/logos.ts"), /STARKNET_LOGO = "\/logos\/chains\/starknet\.svg"/);
});

test("the shared components prefer local files and never render a raw <img> that can break", () => {
  assert.match(read("components/TokenAvatar.tsx"), /src = localTokenLogo\(address, chain\) \?\? src;/);
  assert.match(read("components/ChainLogo.tsx"), /if \(src\) src = localChainLogo\(chainKey, chainId\) \?\? src;/);
  const coin = read("components/CoinLogo.tsx");
  assert.match(coin, /export function CoinLogo/);
  assert.match(coin, /export function LogoImg/);
  for (const f of ["components/starknet/PayPicker.tsx", "components/starknet/BuyStocks.tsx", "components/CoinLogo.tsx"]) assert.doesNotMatch(read(f), /<img\s/, f);
  const ba = read("components/starknet/BridgeAny.tsx");
  assert.match(ba, /<RunHeader[\s\S]{0,200}from=\{\{ src: fromTok\?\.logo/, "the bridge in flight shows both coins");
  assert.match(ba, /<CoinLogo src=\{toTok\?\.logo\} address=\{toTok\?\.address\} symbol=\{run\.route\.receiveSymbol\} chain="STARKNET"/, "the arrival receipt");
  assert.match(read("components/Toast.tsx"), /t\.coin \? <span className="mt-px shrink-0"><CoinLogo/);
  assert.match(read("components/starknet/bridgeInEngine.ts"), /is in your Starknet wallet`, coin: \{/);
});
