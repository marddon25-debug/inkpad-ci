// Aptos TEST networks get wiped (devnet roughly monthly, testnet now and then): our launchpad module and every market
// on it vanish, and each read then fails. That is not "the chain did not answer", so the API says what happened
// (an empty list plus this notice) instead of a 500 "read failed". The relaunch itself is the heal job
// (contracts/aptos/pad_launch_v3/scripts/devnet_heal.py), which republishes at the same address.

/** The words a reset shows, on the list and on a token page. */
export function aptosResetNotice(network: string): string {
  return `Aptos ${network} was reset, relaunching. The UniPad launchpad is being republished; tokens launched before the reset are gone.`;
}

/** A reset is proven only when the node answers (200) and our module is gone (404). Mainnet is never "reset". */
export function aptosResetVerdict(network: string, nodeStatus: number, moduleStatus: number): string | null {
  if (network === "mainnet") return null;
  return nodeStatus === 200 && moduleStatus === 404 ? aptosResetNotice(network) : null;
}
