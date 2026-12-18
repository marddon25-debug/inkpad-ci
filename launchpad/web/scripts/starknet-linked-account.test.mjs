// Linked Starknet account for EVM wallets (lib/starknet/linkedAccount.ts): the address is fixed by the EVM address
// alone, signatures are EIP-191 personal_sign over the 32 hash bytes in Argent v0.4's Eip191 layout, wrong / smart-
// wallet / malleable signatures are refused before sending, and the client holds no key and is flag-gated (by source).
// Throwaway keys only; nothing touches the network (the on-chain proof is scripts/starknet-linked-proof.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./alias-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const L = await import("../lib/starknet/linkedAccount.ts");
const { privateKeyToAccount } = await import("viem/accounts");
const { hash, constants } = await import("starknet");
const { recoverAddress } = await import("viem");

const evm = privateKeyToAccount("0x" + "11".repeat(32));
const evm2 = privateKeyToAccount("0x" + "22".repeat(32));
const sign = (acct) => (bytes) => acct.signMessage({ message: { raw: bytes } });

test("address: fixed by the EVM address alone (case-insensitive), Ready v0.4 class, Eip191 owner, no guardian", () => {
  const a = L.linkedAddressForEvm(evm.address);
  assert.equal(a, L.linkedAddressForEvm(evm.address.toLowerCase()));
  assert.match(a, /^0x[0-9a-f]{64}$/);
  assert.notEqual(a, L.linkedAddressForEvm(evm2.address));
  assert.deepEqual(L.linkedCtorCalldata(evm.address), ["3", BigInt(evm.address).toString(), "1"]);
  assert.equal(L.LINKED_ACCOUNT_CLASS, "0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f");
  const again = "0x" + BigInt(hash.calculateContractAddressFromHash(BigInt(evm.address), L.LINKED_ACCOUNT_CLASS, ["3", BigInt(evm.address), "1"], 0)).toString(16).padStart(64, "0");
  assert.equal(a, again);
  const p = L.linkedDeployPayload(evm.address);
  assert.equal(p.contractAddress, a);
  assert.equal(BigInt(p.addressSalt), BigInt(evm.address));
  assert.throws(() => L.linkedAddressForEvm("0x1234"), /not an EVM address/);
});

test("signature: personal_sign over the 32 raw hash bytes, Argent Array<SignerSignature> layout, recovers to the owner", async () => {
  const h = "0x" + "0abc".repeat(15) + "12";
  const sig = await sign(evm)(L.hashBytes(h));
  const felts = await L.formatEip191Signature(evm.address, h, sig);
  assert.equal(felts.length, 8);
  assert.equal(BigInt(felts[0]), 1n); // one signer
  assert.equal(BigInt(felts[1]), 3n); // SignerSignature::Eip191
  assert.equal(BigInt(felts[2]), BigInt(evm.address));
  const r = BigInt(felts[3]) + (BigInt(felts[4]) << 128n), s = BigInt(felts[5]) + (BigInt(felts[6]) << 128n);
  const who = await recoverAddress({ hash: L.eip191Digest(h), signature: { r: "0x" + r.toString(16).padStart(64, "0"), s: "0x" + s.toString(16).padStart(64, "0"), yParity: Number(BigInt(felts[7])) } });
  assert.equal(who.toLowerCase(), evm.address.toLowerCase());
  assert.equal(L.hashBytes(1n).length, 32);
});

test("refused before sending: another key, a smart-wallet blob, a high-s signature", async () => {
  const h = "0x1234";
  await assert.rejects(L.formatEip191Signature(evm.address, h, await sign(evm2)(L.hashBytes(h))), /own address/);
  await assert.rejects(L.formatEip191Signature(evm.address, h, "0x" + "ab".repeat(200)), /smart-contract-wallet/);
  const sig = await sign(evm)(L.hashBytes(h));
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const s = BigInt("0x" + sig.slice(66, 130));
  const v = parseInt(sig.slice(130), 16);
  const flipped = sig.slice(0, 66) + (N - s).toString(16).padStart(64, "0") + (v === 27 ? "1c" : "1b");
  await assert.rejects(L.formatEip191Signature(evm.address, h, flipped), /non-canonical/);
});

test("LinkedEvmSigner: holds no key, its public key is the EVM address, signs invoke + deploy + typed data through the injected wallet", async () => {
  let asked = 0;
  const signer = new L.LinkedEvmSigner(evm.address, (b) => { asked++; return sign(evm)(b); });
  assert.equal(BigInt(await signer.getPubKey()), BigInt(evm.address));
  const address = L.linkedAddressForEvm(evm.address);
  const base = { version: "0x3", chainId: constants.StarknetChainId.SN_SEPOLIA, resourceBounds: { l1_gas: { max_amount: 0n, max_price_per_unit: 0n }, l2_gas: { max_amount: 1n, max_price_per_unit: 1n }, l1_data_gas: { max_amount: 1n, max_price_per_unit: 1n } }, tip: 0n, paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: "L1", feeDataAvailabilityMode: "L1" };
  const inv = await signer.signTransaction([{ contractAddress: "0x1", entrypoint: "transfer", calldata: ["0x2", "0x3", "0x0"] }], { ...base, walletAddress: address, nonce: 1n, cairoVersion: "1" });
  const p = L.linkedDeployPayload(evm.address);
  const dep = await signer.signDeployAccountTransaction({ ...base, classHash: p.classHash, constructorCalldata: p.constructorCalldata, addressSalt: p.addressSalt, contractAddress: address, nonce: 0n });
  const td = await signer.signMessage({ types: { StarknetDomain: [{ name: "name", type: "shortstring" }, { name: "version", type: "shortstring" }, { name: "chainId", type: "shortstring" }, { name: "revision", type: "shortstring" }], Membership: [{ name: "who", type: "felt" }] }, primaryType: "Membership", domain: { name: "STARKPad", version: "1", chainId: "SN_SEPOLIA", revision: "1" }, message: { who: "0x1" } }, address);
  for (const s of [inv, dep, td]) { assert.equal(s.length, 8); assert.equal(BigInt(s[1]), 3n); }
  assert.equal(asked, 3);
  assert.ok(!("pk" in signer) || signer.pk === "0x1", "no real key");
});

test("fee bounds: the on-chain EIP-191 check (measured ~23-26M L2 gas) is added back to SKIP_VALIDATE estimates", () => {
  const b = L.withValidateMargin({ l1_gas: { max_amount: 0n, max_price_per_unit: 1n }, l2_gas: { max_amount: 1_600_000n, max_price_per_unit: 9n }, l1_data_gas: { max_amount: 300n, max_price_per_unit: 2n } });
  assert.equal(b.l2_gas.max_amount, 1_600_000n + L.LINKED_VALIDATE_L2_GAS);
  assert.ok(L.LINKED_VALIDATE_L2_GAS >= 26_000_000n);
  assert.equal(b.l2_gas.max_price_per_unit, 9n);
});

test("client: off by default, no key stored, safe to adopt, every route reads the connected wallet", () => {
  const flag = read("lib/starknet/linkedFlag.ts");
  assert.match(flag, /NEXT_PUBLIC_STARKNET_LINKED_WALLET === "1"/);
  assert.match(flag, /getItem\(LINKED_TEST_KEY\) === "1"/); // per-browser test opt-in only
  const c = read("lib/client/linkedStarknet.ts");
  assert.doesNotMatch(c, /sessionStorage|indexedDB|privateKey|console\.(log|info)/);
  assert.match(c, /localStorage\.setItem\(SOL_KEY/); // the Solana map holds public addresses only
  assert.match(c, /reviewCalls\(/); // unknown call lists go through STARKPad's review sheet before the wallet popup
  assert.match(c, /TYPED_OK\.has/);
  assert.match(c, /Starknet Mainnet only/);
  // never offered to smart-contract wallets (their funds would be stuck): injected only, no code (7702 allowed), fail closed
  assert.match(c, /acct\.connector\?\.type !== "injected"\) return false/);
  assert.match(c, /!code\.toLowerCase\(\)\.startsWith\("0xef0100"\)\) return false/);
  assert.match(c, /catch \{\n    return false;/);
  // a returning user's own Starknet wallet is never displaced
  assert.match(c, /\(!cur && !!rememberedStarknetWalletId\(\)\)/);
  // funds are sent to it only after the wallet proved it can sign
  assert.match(read("components/starknet/bridgeInEngine.ts"), /startsWith\("linked:evm:"\)\) \{\n      try \{ await \(await import\("@\/lib\/client\/linkedStarknet"\)\)\.ensureLinkedProven\(\); \}\n      catch \(e\) \{ setErr\(String\(\(e as Error\)\?\.message \?\? e\)\); return; \}/);
  const comp = read("components/starknet/LinkedStarknet.tsx");
  assert.match(comp, /const on = enabled && starkpad;/);
  assert.match(comp, /if \(!enabled\) return null;/);
  assert.match(read("components/starknet/bridgeInEngine.ts"), /useStarknetWallet\(\)/);
  assert.match(read("lib/client/starknetWallet.ts"), /if \(id !== VIRTUAL_WALLET_ID\) return c;/);
});
