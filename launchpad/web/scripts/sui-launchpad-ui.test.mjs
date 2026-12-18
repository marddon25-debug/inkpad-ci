// THE SUI PANELS' SAFETY PROPERTIES, READ FROM THEIR SOURCE.
//
// The panels cannot be driven by a real wallet in CI, so what they MUST do is pinned in their code:
// the creator flow is two transactions with visible progress, resumes transaction 2 from public ids
// alone (or from the chain), builds transaction 2 from transaction 1's effects, never publishes twice
// on a lost answer, re-confirms changed launchpad terms, and signs everything through the same
// guarded path as the trade panel (explicit account, explicit `sui:<network>`, signed bytes checked,
// effects checked). The wasm patcher never enters the server bundle. (The trade panel's core signing
// checks live in client-sui-trade-safety.test.mjs.)
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const read = (rel) => readFile(new URL(rel, import.meta.url), "utf8");
const create = await read("../components/move/SuiCreate.tsx");
const trade = await read("../components/move/SuiTrade.tsx");
const bulk = await read("../components/move/SuiBulkBuy.tsx");
const lib = await read("../lib/move/suiLaunchpad.ts");

test("the creator flow is two wallet transactions with a 1 of 2 / 2 of 2 progress display", () => {
  assert.match(create, /\{i \+ 1\} of 2/);
  assert.match(create, /title: "Publish your coin"/);
  assert.match(create, /title: "Open its market"/);
  assert.match(create, /Step 1 of 2: confirm in your wallet/);
  assert.match(create, /Step 2 of 2: confirm in your wallet/);
  // Transaction 1 publishes the template patched in the browser; transaction 2 opens the market.
  assert.match(create, /const \{ tx, token \} = publishTokenTx\(lp, template, meta, who\.account\.address\);/);
  assert.match(create, /const \{ tx, openingBuy, createFee, status, plan, appFee \} = await createMarketTx\(lp, \{/);
});

test("step 1 is refused while launches are paused, and only after the supply and terms preflight", () => {
  assert.match(create, /: lpState\.paused \? "New launches are paused right now\. Trading is not affected\."/);
  assert.match(create, /const \[live, constants\] = await Promise\.all\(\[suiLaunchpadState\(lp\), suiLaunchConstants\(lp\)\]\);\s*if \(live\.paused\) \{ setConfig\(\{ value: live \}\); throw new Error/);
  assert.match(create, /if \(constants\.totalSupply !== SUI_TOTAL_SUPPLY \|\| constants\.decimals !== lp\.decimals\) throw new Error/);
  assert.match(create, /const changed = suiLaunchTermsChanged\(shown, live\);\s*if \(changed\) throw new SuiTermsChangedError\(changed, live\);/);
  // Step 2 follows the chain's rule instead: a token minted before (or in) the pause epoch launches.
  assert.match(create, /pauseBlocksCreate\(lpState, status\.pending\.mintedEpoch\)/);
  assert.match(lib, /if \(pauseBlocksCreate\(lp, pending\.mintedEpoch\)\) throw new Error/);
});

test("the terms the page showed are the terms signed: fee bound on chain, and fees/curve re-confirmed when they move", () => {
  // The terms as READ (before the supply-cut scaling of the previews) are what is re-confirmed.
  assert.match(create, /const shown = lpRead \?\? lpState;/);
  assert.match(create, /maxCreateFee: shown\.createFee, shown,/);
  assert.match(lib, /if \(lp\.createFee > p\.maxCreateFee\) throw new Error/);
  assert.match(lib, /const changed = p\.shown \? suiLaunchTermsChanged\(p\.shown, lp\) : null;\s*if \(changed\) throw new SuiTermsChangedError\(changed, lp\);/);
  assert.match(lib, /SUI_CALLS\.create\(tx, cfg\.packageId, coinType, launchpad, tx\.objectRef\(p\.pending\), tx\.gas, p\.maxCreateFee\)/);
  // A refusal shows the live terms at once (no dead end on a stale fee), in both step 1 and step 2.
  assert.equal((create.match(/if \(e instanceof SuiTermsChangedError\) setConfig\(\{ value: e\.launchpad \}\);/g) ?? []).length, 2);
  assert.match(create, /\} else \{\s*setSteps\(phase === "open" \? \["done", "error"\] : \["error", "idle"\]\);[\s\S]*?\}\s*setRefresh\(\(r\) => r \+ 1\); \/\/ re-read the launchpad/, "every failed launch re-reads the launchpad");
});

test("both transactions must be affordable before the first is signed", () => {
  // Bundled buys (paid in transaction 2) and the app fee on them are part of what must be affordable up front.
  assert.match(create, /const bundleAppFee = planned\.plan\?\.bundleAppFee \?\? 0n;/);
  assert.match(create, /const fixedNeed = prepared\.budget \+ live\.createFee \+ openingPayment \+ SUI_CREATE_GAS_RESERVE \* \(bundleLegs\.length > 0 \? 2n : 1n\) \+ suiBundleGas\(bundleLegs\.length\);\s*const needed = fixedNeed \+ bundlePayment \+ bundleAppFee;\s*if \(held < needed\) \{/);
  // The most the bundled wallets could get instead is the budget with the app fee on top (maxSpendUnder).
  assert.match(create, /suiBundleBudget\(held - fixedNeed\)/);
  assert.match(create, /if \(held < needed\) \{[\s\S]*?phase = "sign";\s*const executed = await signAndExecute\(/, "checked before the wallet opens");
});

test("transaction 2 is built from transaction 1's effects, never from predicted ids", () => {
  assert.match(create, /const out = parsePublishEffects\(lp, done, who\.account\.address, token\);/);
  assert.match(create, /await openMarket\(who, tx1\.saved, shown, label, \{ \.\.\.tx1\.out, mintedEpoch: executed\.epoch !== null \? BigInt\(executed\.epoch\) : undefined \}\);/);
  assert.match(create, /known: known \? \{ pending: known\.pending, registryCurrency: known\.registryCurrency, mintedEpoch: known\.mintedEpoch \} : undefined/);
  assert.match(create, /await waitForGasCoin\(lp, who\.account\.address, executed\);/, "transaction 2 waits for fresh gas coins");
  assert.match(create, /const market = marketIdFromEffects\(lp, executed, p\.coinType\);/);
});

test("the resume point is saved the moment transaction 1 is final, before the index catches up", () => {
  assert.match(create, /const executed = await signAndExecute\(lp, signer, who, prepared, \(done\) => \{[\s\S]*?writePending\(lp, who\.account\.address, tx1\.saved\);[\s\S]*?\}\);/);
  assert.match(lib, /const done = assertExecuted\(result\);\s*onExecuted\?\.\(done\);\s*try \{\s*await client\.core\.waitForTransaction/);
  assert.match(trade, /return executeSuiTx\(lp, signed\.bytes, signed\.signature, undefined, undefined, onExecuted\);/);
});

test("a lost answer to transaction 1 is resolved on chain, never by offering a second publish", () => {
  assert.match(create, /if \(phase === "sign" && e instanceof SuiUnconfirmedError\) \{[\s\S]*?setUnconfirmed\(\{ owner: [^}]*digest: e\.digest, round: 0 \}\);\s*setSteps\(\["checking", "idle"\]\);/);
  assert.match(lib, /throw new SuiUnconfirmedError\(explainSuiError\(sendError\), digest\);/);
  assert.match(create, /suiPublishOutcome\(lp, u\.owner, u\.digest\)/);
  // While it is being looked for, there is no way to publish again; "start over" only after 2 minutes
  // of not finding it, with the warning spelled out.
  assert.match(create, /\{unconfirmedChecking \? \([\s\S]*?\) : \([\s\S]*?you would publish a second coin[\s\S]*?It failed: start over/);
  assert.match(create, /if \(\+\+tries < 24\) timer = setTimeout\(check, 5_000\);\s*else setUnconfirmedChecking\(false\);/);
  // Effects that do not parse (tx 1 executed) are recovered the same way, from the digest.
  assert.match(create, /if \(!tx1\.saved \|\| !tx1\.out\) \{\s*setUnconfirmed\(\{ owner: [^}]*digest: executed\.digest, round: 0 \}\);/);
});

test("between the transactions only the three public ids are stored, per account, and a reload resumes transaction 2", () => {
  assert.match(create, /JSON\.stringify\(\{ packageId: p\.packageId, pendingLaunchId: p\.pendingLaunchId, coinType: p\.coinType \}\)/);
  assert.equal((create.match(/localStorage\.setItem/g) ?? []).length, 1, "one write, of exactly those ids");
  assert.match(create, /return parsePendingLaunch\(window\.localStorage\.getItem\(pendingLaunchStorageKey\(lp, owner\)\)\);/);
  assert.match(lib, /`pad:sui:pending-launch:v1:\$\{cfg\.network\}:\$\{normalizeSuiAddress\(cfg\.launchpadObject\)\}:\$\{normalizeSuiAddress\(owner\)\}`/);
  assert.match(create, /const stored = owner \? readPending\(lp, owner\) : null;/);
  assert.match(create, /suiLaunchStatus\(lp, pending\)/);
  assert.match(create, /await openMarket\(captureSigner\(signer\), pending, shown, label\);/);
  assert.match(create, /Open the market \(2 of 2\)/);
  // The chain lists this account's unfinished launches too (other browser, cleared storage).
  assert.match(create, /suiOwnedPendingLaunches\(lp, owner\)/);
  assert.match(create, /onClick=\{\(\) => adopt\(l\)\}>Finish it</);
  for (const src of [create, trade]) assert.doesNotMatch(src, /privateKey|secretKey|mnemonic|Keypair|fromSecretKey|suiprivkey/i, "no key material anywhere in the panels");
  // Bundle burners are generated in ONE place (SuiBulkBuy.tsx), handed to the shared editor for the
  // creator to download, and never stored by the page.
  assert.match(bulk, /const k = new Ed25519Keypair\(\);\s*return \{ address: k\.toSuiAddress\(\), secret: k\.getSecretKey\(\) \};/);
  for (const src of [create, trade, bulk]) assert.doesNotMatch(src, /localStorage\.setItem\([^)]*secret|sessionStorage/i);
});

test("the resume screen never dead-ends and never contradicts a launch in progress", () => {
  // A failed status read offers Check again (and is retried on its own).
  assert.match(create, /resume\.error \? \([\s\S]*?Couldn&apos;t check the launch[\s\S]*?>Check again<\/button>[\s\S]*?>Set it aside<\/button>/);
  assert.match(create, /setResume\(\{ key, error: explainSuiError\(e\) \}\);\s*timer = setTimeout\(read, 15_000\);/);
  // While a launch runs, its own progress shows, not the (lagging) chain status.
  assert.match(create, /\{busy \? \([\s\S]*?\) : !resume \? \(/);
  // The symbol comes from the chain's PendingLaunch, not the Move struct name.
  assert.match(create, /const label = status\?\.pending\?\.symbol \|\| found\?\.symbol \|\| structName\(pending\);/);
  assert.match(create, /toast\(\{ kind: "ok", text: `\$\$\{shownLabel\} is live on \$\{cfg\.label\}` \}\);/);
});

test("the launchpad read is retried, and what blocks a launch is always said", () => {
  assert.match(create, /setConfig\(\(prev\) => \(prev\?\.value \? \{ value: prev\.value, error: explainSuiError\(e\) \} : \{ error: explainSuiError\(e\) \}\)\);\s*timer = setTimeout\(read, 10_000\);/);
  assert.match(create, /\{configNote\}\s*\{wallet \?\? \(/, "shown whether or not a field was typed or a wallet connected");
});

test("both panels sign through one guarded path: explicit account, explicit chain, checked bytes, checked effects", () => {
  assert.match(create, /import \{ SuiConnectList, SuiWalletProviders, captureSigner, signAndExecute, useSuiSigner \} from "\.\/SuiTrade";/);
  assert.match(create, /const executed = await signAndExecute\(lp, signer, who, prepared\);/);
  assert.doesNotMatch(create, /signTransaction\(|signAndExecuteTransaction|executeTransaction\(/, "the creator panel never signs or executes on its own");
  assert.match(trade, /signTransaction\(\{ transaction: prepared\.json, account: who\.account, chain: s\.suiChain \}\)/);
  assert.match(trade, /assertSignedMatches\(prepared\.bytes, signed\.bytes, who\.account\.address\);\s*return executeSuiTx/);
  // The creation PTB: the fee comes out of the gas coin; the opening buy splits its payment and is
  // bounded exactly (it runs before the market is shared): min = the exact tokens, max = the exact spend.
  assert.match(create, /spend: createFee \+ \(openingBuy \? openingBuy\.payment : 0n\) \+ plan\.legs\.reduce\(\(sum, l\) => sum \+ l\.payment, 0n\) \+ appFee,/);
  assert.match(lib, /initialBuy: openingBuy \? openingBuy\.payment : 0n,/);
  assert.match(lib, /minTokensOut: openingBuy \? openingBuy\.tokensOut : 0n,/);
  assert.match(lib, /maxSuiIn: openingBuy \? quotedSpend\(openingBuy\) : 0n,/);
});

test("the trade panel shows what is being signed, keeps its last good read, and reports what executed", () => {
  // A failed 20 s refresh keeps the last market read (the transaction re-reads it at click time).
  assert.match(trade, /setCtx\(\(prev\) => \(prev\?\.value \? \{ value: prev\.value, error: explainSuiError\(e\) \} : \{ error: explainSuiError\(e\) \}\)\)/);
  assert.match(trade, /const fresh = await suiTradeContext\(lp, market, coinType\);/);
  // While signing, the figures stay those of the transaction in the wallet.
  assert.match(trade, /const read = \(\) => \{\s*if \(busyRef\.current\) return;/);
  assert.match(trade, /onChange: \(b\) => \{ if \(!busy\) setSlip\(clampSlip\(b\)\); \}/);
  // "graduated" only when the executed transaction emitted Graduated; a quote belongs to its market.
  assert.match(trade, /suiGraduatedIn\(lp, executed\) \? `Bought \$\{symbol\} · the market graduated`/);
  assert.doesNotMatch(trade, /current\.buy\?\.graduates \?/);
  // The buyer is part of the key: a launch-rules market prices the anti-snipe premium per buyer.
  assert.match(trade, /const key = `\$\{market\}:\$\{side\}:\$\{raw \?\? ""\}:\$\{tick\}:\$\{account\?\.address \?\? ""\}`;/);
  // The next trade is built from coin listings that already show this one's gas coin.
  assert.match(trade, /await waitForGasCoin\(lp, who\.account\.address, executed\)/);
});

test("the wasm bytecode patcher is loaded by the browser panel only, never by the shared library", () => {
  assert.match(create, /import\("@mysten\/move-bytecode-template"\)/);
  // Initialised from the public/ copy by a basePath-aware URL (see sui-launchpad-template.test.mjs).
  assert.match(create, /await mod\.default\(\{ module_or_path: withBase\("\/wasm\/move_bytecode_template_bg\.wasm"\) \}\);/);
  assert.doesNotMatch(lib, /from "@mysten\/move-bytecode-template"|import\("@mysten\/move-bytecode-template"\)|require\("@mysten\/move-bytecode-template"\)/);
  assert.doesNotMatch(trade, /move-bytecode-template/);
});

test("the image comes from the shared uploader, must pass the chain's icon rule, and an upload in flight blocks the launch", () => {
  assert.match(create, /import \{ uploadTokenImage \} from "@\/lib\/client\/tokenImage";/);
  assert.match(create, /const url = await uploadTokenImage\(file\);\s*if \(gen === uploadGen\.current\) setIconUrl\(url\);/);
  assert.match(create, /if \(validIconUrl\(url\)\) return null;/);
  assert.match(create, /const metaProblem = imageProblem\(iconUrl\) \?\? suiMetadataProblem\(meta\);/);
  assert.match(create, /disabled=\{busy \|\| uploading \|\| !!formBlocked\} onClick=\{launch\}/);
  assert.match(create, /\(uploading \? "Wait for the image upload to finish\." : ""\)/);
  // The form keeps inputs inside new_token's limits.
  assert.match(create, /value=\{name\} maxLength=\{32\}/);
  assert.match(create, /value=\{symbol\} maxLength=\{10\}[^\n]*replace\(\/\[\^A-Za-z0-9\]\/g, ""\)/);
});
