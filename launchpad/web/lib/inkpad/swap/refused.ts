// Whether an error is the wallet's owner saying no. Any other error may hide a transaction that went out. No imports.
export const refusedByOwner = (e: unknown): boolean => {
  for (let x = e as { code?: number; name?: string; message?: string; cause?: unknown } | undefined, n = 0; x && n < 6; x = x.cause as typeof x, n++) {
    if (x.code === 4001 || x.code === 5000 || x.name === "UserRejectedRequestError" || /user (rejected|denied|cancel)|rejected by (the )?user|user declined/i.test(String(x.message ?? ""))) return true;
  }
  return false;
};
