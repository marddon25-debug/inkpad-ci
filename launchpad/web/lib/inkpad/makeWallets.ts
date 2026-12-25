// New wallets with their keys, for components/inkpad/InkWalletMaker.tsx. The browser itself makes the keys, and they stay in the page
// that asked for them: no server, no store and no address gets one. Tested in scripts/inkpad-maker.test.mjs.
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { inkKeysIn, inkOwnRead, inkSealed, type OwnWallet } from "./ownWallets";
import { INK_POOL_WALLETS_MAX } from "./pool";

/** As many as one airdrop holds. */
export const INK_MAKE_MAX = INK_POOL_WALLETS_MAX;

/** What is saved: the file that the Bundler's "Export keys" writes, and that its import box reads. */
export const inkKeysFile = (ws: readonly OwnWallet[]): string => ["address,private_key", ...ws.map((w) => `${w.address},${w.secret}`)].join("\n");

/** `n` new wallets, a few at a time so that the page stays alive. null: nobody waits for them any more. */
export async function inkMakeWallets(n: number, step: (made: number) => void, wanted: () => boolean): Promise<OwnWallet[] | null> {
  const made: OwnWallet[] = [];
  while (made.length < n) {
    const secret = generatePrivateKey();
    made.push(inkSealed({ address: privateKeyToAddress(secret), secret }));
    if (made.length % 16) continue;
    step(made.length);
    await new Promise((go) => setTimeout(go, 0));
    if (!wanted()) return null;
  }
  // (read once the way the import box will read it: the file has to give back these very wallets, before anybody pays one of them)
  const back = await inkOwnRead(inkKeysIn(inkKeysFile(made)), "");
  if (!wanted()) return null;
  if (back.wallets.length !== n || back.wallets.some((w, i) => w.address !== made[i].address || w.secret !== made[i].secret)) throw new Error("These keys could not be checked, so they were thrown away. Press again.");
  return made;
}
