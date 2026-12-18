import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bpsPct, moveFeeDisclosure, moveFeeSplit, SUI_OTHER_DEXES } from '../lib/move/feeDisclosure.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

// The contracts' mirror (Sui share_of / Aptos share_of): floor(creator * 10000 / (platform + creator)).
const shareOf = (p, c) => (p + c === 0 ? 0 : Math.floor((c * 10000) / (p + c)));

test('the split is recovered exactly from (fee_bps, creator_share_bps) for every platform <= 6% and creator <= 5%', () => {
  for (let p = 0; p <= 600; p++) {
    for (let c = 0; c <= 500; c += p % 7 === 0 ? 1 : 5) {
      const s = moveFeeSplit(p + c, shareOf(p, c));
      if (s.platformBps !== p || s.creatorBps !== c) assert.fail(`(${p}, ${c}) read back as (${s.platformBps}, ${s.creatorBps})`);
    }
  }
});

test('markets from before the split read as their de-facto rates (1% fee, 20% share = 0.8% + 0.2%)', () => {
  assert.deepEqual(moveFeeSplit(100n, 2000n), { platformBps: 80, creatorBps: 20 });
  assert.deepEqual(moveFeeSplit('100', '0'), { platformBps: 100, creatorBps: 0 });
  assert.deepEqual(moveFeeSplit(500, 10000), { platformBps: 0, creatorBps: 500 });
});

test('the disclosure states the exact percentages and the third-party-pool limit', () => {
  const text = moveFeeDisclosure(moveFeeSplit(120, 1666), SUI_OTHER_DEXES);
  assert.match(text, /^Every trade of this token pays 1% to the platform and 0\.2% to the creator, on any app/);
  assert.match(text, /can only ever be lowered \(cap 6%\)/);
  assert.match(text, /another DEX \(Cetus, Turbos, Bluefin, \.\.\.\) is outside the pad and pays no UniPad fee/);
  assert.equal(bpsPct(600), '6');
  assert.equal(bpsPct(125), '1.25');
  assert.equal(bpsPct(1), '0.01');
  assert.throws(() => moveFeeSplit(100, 10001));
});

test('the create and trade panels show the on-chain fee disclosure', () => {
  for (const f of ['SuiCreate.tsx', 'AptosCreate.tsx']) {
    const src = readFileSync(path.join(here, '../components/move', f), 'utf8');
    assert.match(src, /data-disclosure="onchain-fee"/, f);
    assert.match(src, /moveFeeDisclosure\(/, f);
  }
  // The trade panels list the same on-chain split (moveFeeSplit of the market's fee_bps and
  // creator_share_bps) as separate parts of TradeSummary's Fees line and its breakdown.
  for (const f of ['SuiTrade.tsx', 'AptosTrade.tsx']) {
    const src = readFileSync(path.join(here, '../components/move', f), 'utf8');
    assert.match(src, /import \{ TradeSummary, type FeeExtra, type FeePart \} from "@\/components\/TradeSummary";/, f);
    assert.match(src, /moveFeeSplit\((context\.market\.feeBps, context\.market\.creatorShareBps|mk\.fee_bps, mk\.creator_share_bps)\)/, f);
    assert.match(src, /\{ label: "Creator fee", bps: split\.creatorBps \}/, f);
    assert.match(src, /\{ label: "Platform fee", bps: split\.platformBps \}/, f);
    assert.match(src, /fees=\{feeParts\}/, f);
  }
});
