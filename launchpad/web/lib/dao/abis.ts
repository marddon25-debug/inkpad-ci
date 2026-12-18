// Minimal ABIs for the platform DAO, hand-written from contracts/src/dao/*.sol and the
// OpenZeppelin 5.1 bases they extend. Only what the /governance and /rewards pages call.

export const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
] as const;

export const stakingAbi = [
  { type: "function", name: "stake", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "requestUnstake", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "getReward", stateMutability: "nonpayable", inputs: [], outputs: [{ name: "reward", type: "uint256" }] },
  { type: "function", name: "earned", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function", name: "cooling", stateMutability: "view", inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "amount", type: "uint128" }, { name: "readyAt", type: "uint64" }],
  },
  { type: "function", name: "cooldown", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "rewardToken", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "periodFinish", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "rewardRateX18", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "pendingStream", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getVotes", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "delegates", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "address" }] },
  { type: "function", name: "delegate", stateMutability: "nonpayable", inputs: [{ name: "delegatee", type: "address" }], outputs: [] },
] as const;

export const governorAbi = [
  {
    type: "event", name: "ProposalCreated", anonymous: false,
    inputs: [
      { name: "proposalId", type: "uint256", indexed: false },
      { name: "proposer", type: "address", indexed: false },
      { name: "targets", type: "address[]", indexed: false },
      { name: "values", type: "uint256[]", indexed: false },
      { name: "signatures", type: "string[]", indexed: false },
      { name: "calldatas", type: "bytes[]", indexed: false },
      { name: "voteStart", type: "uint256", indexed: false },
      { name: "voteEnd", type: "uint256", indexed: false },
      { name: "description", type: "string", indexed: false },
    ],
  },
  { type: "function", name: "state", stateMutability: "view", inputs: [{ name: "proposalId", type: "uint256" }], outputs: [{ type: "uint8" }] },
  {
    type: "function", name: "proposalVotes", stateMutability: "view", inputs: [{ name: "proposalId", type: "uint256" }],
    outputs: [{ name: "againstVotes", type: "uint256" }, { name: "forVotes", type: "uint256" }, { name: "abstainVotes", type: "uint256" }],
  },
  { type: "function", name: "proposalSnapshot", stateMutability: "view", inputs: [{ name: "proposalId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "proposalDeadline", stateMutability: "view", inputs: [{ name: "proposalId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "proposalEta", stateMutability: "view", inputs: [{ name: "proposalId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "quorum", stateMutability: "view", inputs: [{ name: "timepoint", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "quorumNumerator", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "minQuorum", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "proposalThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "votingDelay", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "votingPeriod", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "hasVoted", stateMutability: "view", inputs: [{ name: "proposalId", type: "uint256" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "getVotes", stateMutability: "view", inputs: [{ name: "account", type: "address" }, { name: "timepoint", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "castVote", stateMutability: "nonpayable", inputs: [{ name: "proposalId", type: "uint256" }, { name: "support", type: "uint8" }], outputs: [{ type: "uint256" }] },
  {
    type: "function", name: "queue", stateMutability: "nonpayable",
    inputs: [{ name: "targets", type: "address[]" }, { name: "values", type: "uint256[]" }, { name: "calldatas", type: "bytes[]" }, { name: "descriptionHash", type: "bytes32" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function", name: "execute", stateMutability: "payable",
    inputs: [{ name: "targets", type: "address[]" }, { name: "values", type: "uint256[]" }, { name: "calldatas", type: "bytes[]" }, { name: "descriptionHash", type: "bytes32" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

export const timelockAbi = [
  { type: "function", name: "getMinDelay", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

export const feeRouterAbi = [
  {
    type: "function", name: "split", stateMutability: "view", inputs: [],
    outputs: [
      { name: "creator", type: "uint16" }, { name: "holders", type: "uint16" }, { name: "referrer", type: "uint16" },
      { name: "airdrop", type: "uint16" }, { name: "stakers", type: "uint16" }, { name: "treasury", type: "uint16" },
    ],
  },
  { type: "function", name: "claimable", stateMutability: "view", inputs: [{ name: "asset", type: "address" }, { name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "claim", stateMutability: "nonpayable", inputs: [{ name: "asset", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "holderPool", stateMutability: "view", inputs: [{ name: "asset", type: "address" }, { name: "token", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "airdropPool", stateMutability: "view", inputs: [{ name: "asset", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "stakerPending", stateMutability: "view", inputs: [{ name: "asset", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "treasuryPending", stateMutability: "view", inputs: [{ name: "asset", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "owed", stateMutability: "view", inputs: [{ name: "asset", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "unattributed", stateMutability: "view", inputs: [{ name: "asset", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "totalCollected", stateMutability: "view", inputs: [{ name: "asset", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "tokenFees", stateMutability: "view", inputs: [{ name: "asset", type: "address" }, { name: "token", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "lastNotify", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "distribute", stateMutability: "nonpayable", inputs: [{ name: "asset", type: "address" }], outputs: [] },
  {
    type: "event", name: "FeeCollected", anonymous: false,
    inputs: [
      { name: "token", type: "address", indexed: true },
      { name: "trader", type: "address", indexed: true },
      { name: "asset", type: "address", indexed: true },
      { name: "amount", type: "uint256", indexed: false },
      { name: "creator", type: "address", indexed: false },
      { name: "referrer", type: "address", indexed: false },
    ],
  },
] as const;

export const referralsAbi = [
  { type: "function", name: "referrerOf", stateMutability: "view", inputs: [{ name: "trader", type: "address" }], outputs: [{ type: "address" }] },
  { type: "function", name: "referredCount", stateMutability: "view", inputs: [{ name: "referrer", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "bind", stateMutability: "nonpayable", inputs: [{ name: "referrer", type: "address" }], outputs: [] },
] as const;

export const epochDistributorAbi = [
  { type: "function", name: "epochCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function", name: "epochs", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }],
    outputs: [
      { name: "asset", type: "address" }, { name: "root", type: "bytes32" }, { name: "claimableAt", type: "uint64" },
      { name: "expiresAt", type: "uint64" }, { name: "total", type: "uint128" }, { name: "claimed", type: "uint128" },
      { name: "fromFees", type: "uint128" }, { name: "vetoed", type: "bool" }, { name: "swept", type: "bool" },
      { name: "drawHash", type: "bytes32" },
    ],
  },
  { type: "function", name: "claimed", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
  {
    type: "function", name: "claim", stateMutability: "nonpayable",
    inputs: [{ name: "id", type: "uint256" }, { name: "account", type: "address" }, { name: "amount", type: "uint256" }, { name: "proof", type: "bytes32[]" }],
    outputs: [],
  },
  {
    type: "function", name: "claimMany", stateMutability: "nonpayable",
    inputs: [{ name: "ids", type: "uint256[]" }, { name: "account", type: "address" }, { name: "amounts", type: "uint256[]" }, { name: "proofs", type: "bytes32[][]" }],
    outputs: [],
  },
] as const;

/** OpenZeppelin 5.1 VestingWallet (treasury/ops) and VestingWalletCliff (team): the ERC20
 *  overloads only. */
export const vestingAbi = [
  { type: "function", name: "releasable", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "released", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "end", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;
