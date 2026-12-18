// STARKPad speed pass 2026-12-08, items 1, 4 and 6: code that every STARKPad page downloaded without using it.
//  1. MirrorCard (every Starknet token page) pulled StarknetOracleTrade and so starknet.js (~118 KB gzip): the card's
//     body is its own chunk now, loaded only when the mirrors answer names a mirror.
//  4. OrderAlerts + InstantRunner (~78 KB gzip after hydration, every page) mount only with a connected EVM wallet.
//  6. The 24 px footer mark was the 512 px file, preloaded at high priority: the 32 px file, lazily.
// Source pins (what a bundle holds needs a build to measure: not run here).
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
const url = (p) => new URL(`../${p}`, import.meta.url);
const read = (p) => readFileSync(url(p), "utf8");
/** Every module a file imports at load (static `import ... from`, type-only ones left out: they are erased). */
const staticImports = (s) => [...s.matchAll(/^import (?!type )[^\n]*? from "([^"]+)";/gm)].map((m) => m[1]);

test("1. MirrorCard is a light shell: one fetch, and the card's code only when that fetch names a mirror", () => {
  const shell = read("components/starknet/MirrorCard.tsx");
  assert.deepEqual(staticImports(shell).sort(), ["@/lib/basePath", "next/dynamic", "react"], "nothing heavy at load");
  assert.match(shell, /import type \{ MirrorInfo \} from "\.\/MirrorCardBody";/, "the shared shape is a type-only import (erased)");
  assert.match(shell, /const Mirror = dynamic\(\(\) => import\("\.\/MirrorCardBody"\)\.then\(\(m\) => m\.Mirror\), \{ ssr: false \}\);/);
  assert.match(shell, /fetch\(withBase\(`\/api\/starknet\/mirrors\?copy=\$\{token\}`\)\)/);
  assert.match(shell, /setM\(j\?\.mirror \?\? null\)/);
  assert.match(shell, /if \(!m\) return null;\n  return <Mirror m=\{m\} \/>;/, "no mirror in the answer: the body is never rendered, so never downloaded");
  assert.doesNotMatch(shell, /StarknetOracleTrade|oraclePools|registeredMarkets|multichain\/core/);
  const body = read("components/starknet/MirrorCardBody.tsx");
  assert.match(body, /^"use client";/);
  assert.match(body, /export function Mirror\(\{ m \}: \{ m: MirrorInfo \}\)/);
  // unchanged when a mirror exists: the same card, the same Arc-tied trade box, the same link
  assert.match(body, /import \{ StarknetOracleTrade \} from "@\/components\/multichain\/StarknetOracleTrade";/);
  assert.match(body, /const markets = useMarketList\(5042, m\.arcToken\);/);
  assert.match(body, /oraclePoolsFor\(5042, m\.arcToken, markets\)\.find\(\(p\) => p\.chainId === STARKNET_DOMAIN && BigInt\(p\.copy\) === BigInt\(m\.copy\)\) \?\? null/);
  assert.match(body, /data-testid="mirror-card"/);
  assert.match(body, /<StarknetOracleTrade e=\{tied\} homeToken=\{m\.arcToken\} symbol=\{m\.symbol\} decimals=\{m\.decimals\} homeName="Arc" \/>/);
  assert.match(body, /href=\{`\/starknet\?mirror=\$\{m\.arcToken\}#mirror`\}/);
  // the token page still mounts the shell for Starknet tokens only
  const page = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(page, /\{starknet && <MirrorCard token=\{d\.address\} \/>\}/);
  assert.doesNotMatch(page, /MirrorCardBody/, "the page never imports the body itself");
});

test("4. the order overlays mount (and download) only with a connected EVM wallet; the AI chat is left as it was", () => {
  const lazy = read("components/LazyOverlays.tsx");
  assert.deepEqual(staticImports(lazy).sort(), ["next/dynamic", "wagmi"], "the overlays themselves are never imported at load");
  assert.match(lazy, /const OrderAlertsLazy = dynamic\(\(\) => import\("@\/components\/account\/OrderAlerts"\)\.then\(\(m\) => m\.OrderAlerts\), \{ ssr: false \}\);/);
  assert.match(lazy, /const InstantRunnerLazy = dynamic\(\(\) => import\("@\/components\/orders\/Instant"\)\.then\(\(m\) => m\.InstantRunner\), \{ ssr: false \}\);/);
  assert.match(lazy, /export function OrderAlerts\(\) \{\n  return useAccount\(\)\.address \? <OrderAlertsLazy \/> : null;\n\}/);
  assert.match(lazy, /export function InstantRunner\(\) \{\n  return useAccount\(\)\.address \? <InstantRunnerLazy \/> : null;\n\}/);
  assert.match(lazy, /export const AiTradeChat = dynamic\(\(\) => import\("@\/components\/ai\/AiTradeChat"\)\.then\(\(m\) => m\.AiTradeChat\), \{ ssr: false \}\);/, "not gated: it shows without a wallet");
  // why the gate loses nothing: both overlays start from wagmi's address and do nothing without one
  const alerts = read("components/account/OrderAlerts.tsx");
  assert.match(alerts, /const \{ address \} = useAccount\(\);\n  const l = useConditions\(LIVE_ORDERS_ENABLED && address \? address : undefined, 15000\);/);
  assert.match(alerts, /if \(!LIVE_ORDERS_ENABLED \|\| !show\.length\) return null;/);
  const instant = read("components/orders/Instant.tsx");
  assert.match(instant, /export function InstantRunner\(\) \{\n  const w = useInstantWallet\(\);/);
  assert.match(instant, /const \{ address \} = useAccount\(\);[^]*?return instantWallet\(address\);/);
  assert.match(read("lib/client/instant.ts"), /export const instantWallet = \(owner\?: string \| null\): InstantWallet \| null => \(owner \? wallets\.get\(owner\.toLowerCase\(\)\) \?\? null : null\);/);
  assert.match(read("components/ai/AiTradeChat.tsx"), /wallet: address \?\? null/, "the chat works with no wallet: gating it would hide its button");
  // the address is unset on the server and on the first client render, so the gate cannot change the hydrated HTML
  assert.match(read("lib/wagmi.ts"), /^\s*ssr: true,$/m);
  const layout = read("app/(site)/layout.tsx");
  assert.match(layout, /import \{ OrderAlerts, AiTradeChat, InstantRunner \} from "@\/components\/LazyOverlays";/);
  for (const tag of ["<OrderAlerts />", "<InstantRunner />", "<AiTradeChat />"]) assert.ok(layout.includes(tag), tag);
});

test("6. the footer mark: the 32 px file, lazily; the full-size logo stays in the listing facts", () => {
  const block = read("components/starknet/StarkpadTokenBlock.tsx");
  assert.match(block, /<img src=\{withBase\("\/starkpad-32\.png"\)\} alt="\$STARKPAD logo" width=\{24\} height=\{24\} loading="lazy" decoding="async" className="rounded-md" \/>/);
  assert.equal((block.match(/<img /g) ?? []).length, 1);
  assert.doesNotMatch(block, /<img [^>]*starkpad-512/, "an eager <img> of the 512 px file is preloaded at high priority");
  assert.match(block, /\{!compact && <link itemProp="logo" href=\{withBase\("\/starkpad-512\.png"\)\} \/>\}/, "crawlers still read the full-size logo (a link is not fetched)");
  // the small file is really there and really 32 x 32 (PNG IHDR)
  assert.ok(existsSync(url("public/starkpad-32.png")));
  const png = readFileSync(url("public/starkpad-32.png"));
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [32, 32]);
  assert.ok(png.length < 2_000, `${png.length} bytes`);
});
