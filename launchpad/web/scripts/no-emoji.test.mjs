// No emojis in the dapp (owner rule): icons come from components/icons.tsx (duotone, glossed 3D-style SVGs).
//  1. nowhere in the UI code: no emoji-presentation character and none of the usual text-default ones that most
//     platforms still draw as emoji (lightning, warning, lock...). Comments are skipped; the ops Telegram alert
//     (lib/server/opsWallets.ts, a message to the owner's phone, not the dapp) is the one exception.
//  2. on STARKPad's own surfaces not even pictographic arrows: external links use the ExternalLink icon.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));
function files(dir, out = []) {
  for (const f of readdirSync(join(WEB, dir))) {
    const p = join(dir, f);
    if (statSync(join(WEB, p)).isDirectory()) files(p, out);
    else if (/\.(tsx|ts)$/.test(f)) out.push(p);
  }
  return out;
}
const code = (p) => readFileSync(join(WEB, p), "utf8").split("\n").map((l, i) => [i + 1, l]).filter(([, l]) => !/^\s*(\/\/|\*|\/\*)/.test(l));
const EMOJI = /[\p{Emoji_Presentation}⚠⚡⛽✅❌⭐\u{1F512}\u{1F525}]/u;

test("no emoji anywhere in the UI code", () => {
  const bad = [];
  for (const p of [...files("components"), ...files("app"), ...files("lib")]) {
    if (p === "lib/server/opsWallets.ts") continue;
    for (const [n, l] of code(p)) if (EMOJI.test(l)) bad.push(`${p}:${n}: ${l.trim().slice(0, 90)}`);
  }
  assert.deepEqual(bad, []);
});

test("STARKPad surfaces: no pictographs at all (arrows included); external links use the icon", () => {
  const dirs = ["components/starknet", "components/terminal", "components/trade", "components/trades", "components/tools", "app/(site)/starknet", "app/(site)/terminal"];
  const bad = [];
  for (const d of dirs) for (const p of files(d)) for (const [n, l] of code(p)) {
    const hit = [...l.matchAll(/\p{Extended_Pictographic}/gu)].map((m) => m[0]).filter((c) => c !== "©" && c !== "®");
    if (hit.length) bad.push(`${p}:${n}: ${hit.join("")}`);
  }
  assert.deepEqual(bad, []);
  assert.match(readFileSync(join(WEB, "components/starknet/DiscoverSections.tsx"), "utf8"), /<Bolt size=\{11\} aria-hidden \/>\{buy\}/);
});
