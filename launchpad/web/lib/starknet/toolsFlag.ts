// Starknet on UniPad's shared tools (the /bundle tab and the /tools Starknet suite): OFF unless
// NEXT_PUBLIC_STARKNET_TOOLS=1. The release gate turns it on after the flows are proven (STARKPad's own pages on
// starkpad.fun are not behind it).
export const STARKNET_TOOLS = process.env.NEXT_PUBLIC_STARKNET_TOOLS === "1";
