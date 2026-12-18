// Shared shapes for the approvals scanner.
//
// These live in their OWN module, importable from both sides, because lib/server/approvals
// has `import "server-only"` at the top: re-exporting a type through a client module can
// retain the module reference in the client bundle, and pulling `server-only` into the
// browser throws at import time - which kills hydration for the whole page rather than
// failing visibly. Keep this file free of any server or client dependency.

export interface Approval {
  token: string;
  symbol: string;
  decimals: number;
  spender: string;
  /** Raw allowance (decimal string - it routinely exceeds Number.MAX_SAFE_INTEGER). */
  allowance: string;
  unlimited: boolean;
  /** The wallet's current balance of this token, i.e. what the approval can actually
   *  reach today. An unlimited approval on a token you no longer hold is not urgent. */
  balance: string;
  /** Set when the spender is one of this deployment's own contracts. Revoking these is
   *  allowed and safe - it just means trading here will ask for a fresh approval. */
  known?: string;
  lastBlock: number;
}

export interface ApprovalScan {
  approvals: Approval[];
  /** True when the log scan hit its bound; the list is then a subset, not the whole story. */
  truncated: boolean;
  /** False when this chain has no full-history log source, so old approvals may be
   *  invisible. Surfaced rather than hidden - an incomplete list must not read as "clean". */
  fullHistory: boolean;
}
