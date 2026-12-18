// Solana side of the revoke app: list the wallet's SPL token delegations and clear them (Token program `Revoke`).
// Reads go through UniPad's same-origin Solana door (/api/sol-rpc): public Solana RPCs refuse browsers this call.
import { AccountRole, address, type Instruction } from "@solana/kit";
import { SOL_RPC_URL, solana } from "@/lib/client/solarc";
import { SOL_REVOKE_DATA, SOL_TOKEN_PROGRAMS, delegatesFromAccounts, type SolDelegate } from "@/lib/revoke/sol";
import { prepareTx, signAndSendAll, type SolanaWalletState } from "@/lib/sol/wallet";

/** Every live delegation on `owner`'s token accounts (both token programs). Throws when a program could not be read:
 *  a failed read is never an empty list. */
export async function solDelegates(owner: string): Promise<SolDelegate[]> {
  const out: SolDelegate[] = [];
  for (const program of SOL_TOKEN_PROGRAMS) {
    const r = await fetch(SOL_RPC_URL, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [owner, { programId: program }, { encoding: "jsonParsed" }] }) });
    const j = (await r.json().catch(() => null)) as { result?: { value?: unknown[] }; error?: { message?: string } } | null;
    if (!j?.result || !Array.isArray(j.result.value)) throw new Error(j?.error?.message ?? `Solana did not answer (HTTP ${r.status}).`);
    out.push(...delegatesFromAccounts(j.result.value, program));
  }
  return out;
}

/** Clear these delegations, up to 8 per transaction, one wallet prompt for all. Returns the confirmed signatures. */
export async function solRevoke(signer: ReturnType<SolanaWalletState["capture"]>, walletChain: string, list: readonly SolDelegate[]): Promise<string[]> {
  const rpc = solana();
  const prepared = [];
  for (let i = 0; i < list.length; i += 8) {
    const ixs: Instruction[] = list.slice(i, i + 8).map((d) => ({
      programAddress: address(d.program),
      accounts: [{ address: address(d.account), role: AccountRole.WRITABLE }, { address: signer.address, role: AccountRole.READONLY_SIGNER }],
      data: SOL_REVOKE_DATA,
    }));
    prepared.push(await prepareTx(rpc, address(list[i].program), signer.address, ixs));
  }
  const done = await signAndSendAll({ rpc, programId: address(list[0].program), walletChain, signer, prepared });
  return done.map((x) => x.signature);
}
