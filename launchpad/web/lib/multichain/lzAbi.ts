// ABIs of the UniPad LayerZero route (contracts/src/crosschain/lz) and the LayerZero EndpointV2 reads the web needs.
import { parseAbi } from "viem";

const SPEC = "(uint256 homeChainId, address homeToken, address creator, string name, string symbol, uint256 supply, uint256[] chains, uint256 limit, uint256 window)";

export const LZ_FACTORY_ABI = parseAbi([
  `function create(${SPEC} spec) returns (address)`,
  `function checkSpec(${SPEC} spec) view`,
  `function saltOf(${SPEC} spec) pure returns (bytes32)`,
  `function routeAddress(${SPEC} spec, uint256 chainId) view returns (address)`,
  "function routesOf(address key) view returns (bytes32[])",
  "function routesBy(address key, address creator) view returns (bytes32[])",
  "function oappOf(bytes32 salt) view returns (address)",
  "function saltOfOApp(address oapp) view returns (bytes32)",
  "function createdAt(bytes32 salt) view returns (uint256)",
  "function chainCount() pure returns (uint256)",
  "function chainAt(uint256 i) pure returns ((uint256 chainId, uint32 eid, address endpoint, address sendLib, address receiveLib, address executor, address dvnLzLabs, address dvnTwinstake, uint64 confirmations))",
  "function ADAPTER_HASH() view returns (bytes32)",
  "function OFT_HASH() view returns (bytes32)",
  `event RouteCreated(address indexed key, bytes32 indexed salt, address indexed oapp, bool home, ${SPEC} spec)`,
]);

export const LZ_OFT_ABI = parseAbi([
  "struct SendParam { uint32 dstEid; bytes32 to; uint256 amountLD; uint256 minAmountLD; bytes extraOptions; bytes composeMsg; bytes oftCmd; }",
  "struct MessagingFee { uint256 nativeFee; uint256 lzTokenFee; }",
  "struct MessagingReceipt { bytes32 guid; uint64 nonce; MessagingFee fee; }",
  "struct OFTReceipt { uint256 amountSentLD; uint256 amountReceivedLD; }",
  "function quoteSend(SendParam sendParam, bool payInLzToken) view returns (MessagingFee)",
  "function send(SendParam sendParam, MessagingFee fee, address refundAddress) payable returns (MessagingReceipt, OFTReceipt)",
  "function peers(uint32 eid) view returns (bytes32)",
  "function owner() view returns (address)",
  "function token() view returns (address)",
  "function outboundAvailable(uint32 eid) view returns (uint256)",
  "function inboundAvailable(uint32 eid) view returns (uint256)",
  "function RATE_LIMIT() view returns (uint256)",
  "function RATE_WINDOW() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);

export const LZ_ENDPOINT_ABI = parseAbi([
  "event PacketSent(bytes encodedPayload, bytes options, address sendLibrary)",
  "function lzReceive((uint32 srcEid, bytes32 sender, uint64 nonce) origin, address receiver, bytes32 guid, bytes message, bytes extraData) payable",
  "function delegates(address oapp) view returns (address)",
  "function lazyInboundNonce(address receiver, uint32 srcEid, bytes32 sender) view returns (uint64)",
  "function inboundPayloadHash(address receiver, uint32 srcEid, bytes32 sender, uint64 nonce) view returns (bytes32)",
  "function getSendLibrary(address oapp, uint32 eid) view returns (address)",
  "function isDefaultSendLibrary(address oapp, uint32 eid) view returns (bool)",
  "function getConfig(address oapp, address lib, uint32 eid, uint32 configType) view returns (bytes)",
]);

export const ULN_CONFIG_PARAMS = [{ type: "tuple", components: [
  { name: "confirmations", type: "uint64" }, { name: "requiredDVNCount", type: "uint8" }, { name: "optionalDVNCount", type: "uint8" },
  { name: "optionalDVNThreshold", type: "uint8" }, { name: "requiredDVNs", type: "address[]" }, { name: "optionalDVNs", type: "address[]" },
] }] as const;
