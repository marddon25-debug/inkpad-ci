// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test, Vm} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Origin} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import {PacketV1Codec} from "@layerzerolabs/lz-evm-protocol-v2/contracts/messagelib/libs/PacketV1Codec.sol";
import {UniLzFactory} from "../../../src/crosschain/lz/UniLzFactory.sol";

contract MockLaunchToken is ERC20 {
    constructor(string memory n, string memory s, uint256 supply, address to) ERC20(n, s) {
        _mint(to, supply);
    }
}

/// A pad-v3-style transfer tax: `bps` of every transfer that does not involve `exempt` is burned.
contract MockTaxToken is ERC20 {
    uint256 public immutable bps;

    constructor(uint256 bps_, uint256 supply, address to) ERC20("Tax Token", "TAX") {
        bps = bps_;
        _mint(to, supply);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value * bps / 10_000;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}

/// Review finding (2026-11-12): a fee charged to the SENDER on top of `value` (recipient gets all of it).
contract MockFeeOnTopToken is ERC20 {
    constructor(uint256 supply, address to) ERC20("Top Fee", "TOP") {
        _mint(to, supply);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) super._update(from, address(0), value * 500 / 10_000);
        super._update(from, to, value);
    }
}

interface IReceiveUln {
    function verify(bytes calldata header, bytes32 payloadHash, uint64 confirmations) external;
    function commitVerification(bytes calldata header, bytes32 payloadHash) external;
}

interface IEndpointLite {
    function lzReceive(Origin calldata origin, address receiver, bytes32 guid, bytes calldata message, bytes calldata extra)
        external
        payable;
    function delegates(address oapp) external view returns (address);
    function getSendLibrary(address oapp, uint32 eid) external view returns (address);
    function isDefaultSendLibrary(address oapp, uint32 eid) external view returns (bool);
    function getReceiveLibrary(address oapp, uint32 eid) external view returns (address, bool);
    function getConfig(address oapp, address lib, uint32 eid, uint32 configType) external view returns (bytes memory);
    function inboundPayloadHash(address receiver, uint32 srcEid, bytes32 sender, uint64 nonce) external view returns (bytes32);
}

/// The LayerZero half a fork cannot run: the DVNs and the executor. Delivery here goes through the REAL ReceiveUln302 and
/// EndpointV2 of the destination fork: each configured DVN's own address (pranked) calls `verify`, anyone commits, anyone
/// executes `lzReceive`. A packet only lands if the route's receive config accepts exactly those DVNs.
abstract contract LzHarness is Test {
    using PacketV1Codec for bytes;

    address internal constant DET = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 internal constant PACKET_SENT = keccak256("PacketSent(bytes,bytes,address)");

    /// Deploy the factory through the deterministic deployer (as the owner page does): same address on every fork.
    function deployFactory() internal returns (UniLzFactory f) {
        bytes memory init = type(UniLzFactory).creationCode;
        address predicted = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), DET, bytes32(0), keccak256(init))))));
        if (predicted.code.length == 0) {
            (bool ok,) = DET.call(abi.encodePacked(bytes32(0), init));
            require(ok && predicted.code.length > 0, "factory deploy");
        }
        return UniLzFactory(predicted);
    }

    /// The last PacketSent of the recorded logs.
    function lastPacket() internal returns (bytes memory packet) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = logs.length; i > 0; --i) {
            if (logs[i - 1].topics.length > 0 && logs[i - 1].topics[0] == PACKET_SENT) {
                (packet,,) = abi.decode(logs[i - 1].data, (bytes, bytes, address));
                return packet;
            }
        }
        revert("no PacketSent");
    }

    function verifyWith(bytes memory packet, address recvLib, address[] memory dvns) internal {
        bytes memory header = this.headerOf(packet);
        bytes32 h = keccak256(this.payloadOf(packet));
        for (uint256 i; i < dvns.length; ++i) {
            vm.prank(dvns[i]);
            IReceiveUln(recvLib).verify(header, h, 1_000);
        }
    }

    function commit(bytes memory packet, address recvLib) internal {
        commit(packet, recvLib, false);
    }

    /// (every packet field is read BEFORE vm.expectRevert, which only watches the very next call)
    function commit(bytes memory packet, address recvLib, bool expectFail) internal {
        bytes memory header = this.headerOf(packet);
        bytes32 h = keccak256(this.payloadOf(packet));
        if (expectFail) vm.expectRevert();
        IReceiveUln(recvLib).commitVerification(header, h);
    }

    /// Same as commit/execute with an exact expected revert (not "any revert").
    function commitExpect(bytes memory packet, address recvLib, bytes memory why) internal {
        bytes memory header = this.headerOf(packet);
        bytes32 h = keccak256(this.payloadOf(packet));
        vm.expectRevert(why);
        IReceiveUln(recvLib).commitVerification(header, h);
    }

    function executeExpect(bytes memory packet, address endpoint, bytes memory why) internal {
        Origin memory o = Origin(this.srcEidOf(packet), this.senderOf(packet), this.nonceOf(packet));
        address receiver = this.receiverOf(packet);
        bytes32 guid = this.guidOf(packet);
        bytes memory message = this.messageOf(packet);
        vm.expectRevert(why);
        IEndpointLite(endpoint).lzReceive{gas: 1_000_000}(o, receiver, guid, message, "");
    }

    function execute(bytes memory packet, address endpoint) internal {
        execute(packet, endpoint, false);
    }

    function execute(bytes memory packet, address endpoint, bool expectFail) internal {
        Origin memory o = Origin(this.srcEidOf(packet), this.senderOf(packet), this.nonceOf(packet));
        address receiver = this.receiverOf(packet);
        bytes32 guid = this.guidOf(packet);
        bytes memory message = this.messageOf(packet);
        if (expectFail) vm.expectRevert();
        IEndpointLite(endpoint).lzReceive{gas: 1_000_000}(o, receiver, guid, message, "");
    }

    /// Full delivery: both DVNs verify, commit, execute.
    function deliver(bytes memory packet, address recvLib, address endpoint, address[] memory dvns) internal {
        verifyWith(packet, recvLib, dvns);
        commit(packet, recvLib);
        execute(packet, endpoint);
    }

    // calldata views over a packet (PacketV1Codec works on calldata)
    function headerOf(bytes calldata p) external pure returns (bytes memory) {
        return p.header();
    }

    function payloadOf(bytes calldata p) external pure returns (bytes memory) {
        return p.payload();
    }

    function srcEidOf(bytes calldata p) external pure returns (uint32) {
        return p.srcEid();
    }

    function senderOf(bytes calldata p) external pure returns (bytes32) {
        return p.sender();
    }

    function nonceOf(bytes calldata p) external pure returns (uint64) {
        return p.nonce();
    }

    function receiverOf(bytes calldata p) external pure returns (address) {
        return p.receiverB20();
    }

    function guidOf(bytes calldata p) external pure returns (bytes32) {
        return p.guid();
    }

    function messageOf(bytes calldata p) external pure returns (bytes memory) {
        return p.message();
    }

    /// A packet built by hand: what a compromised verifier set could try to land.
    function forgePacket(uint64 nonce, uint32 srcEid, address sender, uint32 dstEid, address receiver, bytes memory message)
        internal
        pure
        returns (bytes memory)
    {
        bytes32 guid = keccak256(abi.encodePacked(nonce, srcEid, bytes32(uint256(uint160(sender))), dstEid, bytes32(uint256(uint160(receiver)))));
        return abi.encodePacked(
            uint8(1), nonce, srcEid, bytes32(uint256(uint160(sender))), dstEid, bytes32(uint256(uint160(receiver))), guid, message
        );
    }
}
