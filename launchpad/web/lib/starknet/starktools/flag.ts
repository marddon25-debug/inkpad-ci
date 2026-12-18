// StarkTools, the tool section inside STARKPad (/starknet/tools): OFF unless NEXT_PUBLIC_STARKTOOLS=1, so nothing changes
// on the live site until the release review turns it on. Read at build time (next.config.js passes NEXT_PUBLIC_* through).
export const STARKTOOLS = process.env.NEXT_PUBLIC_STARKTOOLS === "1";
// The two launch tools and their "Your launches" view (launch-pad, launch-ext, /api/starknet/ext-launch): a second flag,
// OFF unless NEXT_PUBLIC_STARKTOOLS_LAUNCH=1, so they stay off the live site even with StarkTools on, until the owner
// approves building them (release u66 note).
export const STARKTOOLS_LAUNCH = process.env.NEXT_PUBLIC_STARKTOOLS_LAUNCH === "1";
