/** Named wallets tagged in holder lists (lowercase). Allocations are not tagged there (owner, 2026-11-02). */
export const HOLDER_TAGS: Readonly<Record<string, string>> = {
  "0x276bff753c71af2ef8649e568c521a08a8ef6005": "MULTISIG", // the platform Safe
};

/** Tokens whose Discover card hides the "DEV x%" chip (owner, 2026-11-02): the platform's own $UNIPAD. */
export const HIDE_DEV_CHIP: ReadonlySet<string> = new Set(["0x0374e89d05ade791ebda7633ef4a3e55d095f637"]);

/** Creators whose launches never show a DEV tag (holders list, Discover card, market strip): the owner's launch
 *  wallet (owner, 2026-11-02). Allocations are not tagged in holder lists for any token. */
export const HIDE_DEV_CREATORS: ReadonlySet<string> = new Set(["0xaca819e57522fff74386f1a8f3b64b0000000000"]);
export const hideDev = (token?: string | null, creator?: string | null) =>
  (!!token && HIDE_DEV_CHIP.has(token.toLowerCase())) || (!!creator && HIDE_DEV_CREATORS.has(creator.toLowerCase()));
