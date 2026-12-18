// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ReferralPool} from "../src/ReferralPool.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// Minimal 6-dp ERC-20 for the pool tests (Arc USDC is 6-dp).
contract MockUSDC {
    string public name = "USD Coin";
    string public symbol = "USDC";
    uint8 public decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        allowance[f][msg.sender] -= a; balanceOf[f] -= a; balanceOf[to] += a; return true;
    }
}

/**
 * The KEY check here is cross-implementation agreement: every root/leaf/proof below is produced by
 * the off-chain tree in web/lib/referralMerkle.ts (buildReferralTree over A=10, B=25, C=5.000001
 * USDC). If the contract accepts those proofs against that root — and computes the same leaf — the
 * server's proofs will verify on-chain unchanged. The vectors are pasted verbatim from that lib.
 */
contract ReferralPoolTest is Test {
    ReferralPool pool;
    MockUSDC usdc;
    address owner = address(0xA11CE);
    address constant A = 0x1111111111111111111111111111111111111111;
    address constant B = 0x2222222222222222222222222222222222222222;
    address constant C = 0x3333333333333333333333333333333333333333;

    uint256 constant MIN = 10_000_000; // 10 USDC
    // buildReferralTree([{A,10e6},{B,25e6},{C,5000001}])
    bytes32 constant ROOT = 0x8d53fd5bbb8e9141b0e687cdcd758461699c923aad1b83e2955267b4857152cd;
    bytes32 constant LEAF_A = 0x1d15e4a312875e545183187bcaad2098aa2b6999780b5c7c459ac4ec4e21de10;
    // Topped up: A raised to 30e6 (B,C unchanged)
    bytes32 constant ROOT2 = 0x4bd256324efa2f14c8f408ced44986f965da679957dde2bb4cad161ff96f4dc3;

    function setUp() public {
        usdc = new MockUSDC();
        pool = new ReferralPool(IERC20(address(usdc)), owner, MIN);
        usdc.mint(owner, 1_000_000_000);
        vm.startPrank(owner);
        usdc.approve(address(pool), type(uint256).max);
        pool.fund(100_000_000); // 100 USDC
        pool.setRoot(ROOT);
        vm.stopPrank();
    }

    function _proofA() internal pure returns (bytes32[] memory p) {
        p = new bytes32[](2);
        p[0] = 0x02a758e433652623f220a1c10132d8e9dbe097a4a27eb1fd04175e508c4d4d53;
        p[1] = 0xdcf906a9588a4a94e73fed94104681ee79cd22b155bae4f7ed7910a3515394bd;
    }
    function _proofB() internal pure returns (bytes32[] memory p) {
        p = new bytes32[](1);
        p[0] = 0x8cdbd36e2253a2ea79880306d66a1f56751c8aaebc4bf8cf0db0c17b98692479;
    }
    function _proofC() internal pure returns (bytes32[] memory p) {
        p = new bytes32[](2);
        p[0] = 0x1d15e4a312875e545183187bcaad2098aa2b6999780b5c7c459ac4ec4e21de10;
        p[1] = 0xdcf906a9588a4a94e73fed94104681ee79cd22b155bae4f7ed7910a3515394bd;
    }
    function _proofA2() internal pure returns (bytes32[] memory p) {
        p = new bytes32[](2);
        p[0] = 0x02a758e433652623f220a1c10132d8e9dbe097a4a27eb1fd04175e508c4d4d53;
        p[1] = 0xdcf906a9588a4a94e73fed94104681ee79cd22b155bae4f7ed7910a3515394bd;
    }

    /// The contract's leaf formula equals the off-chain lib's leafHash.
    function test_leafMatchesOffchain() public pure {
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(A, uint256(10_000_000)))));
        assertEq(leaf, LEAF_A, "contract leaf must match web/lib/referralMerkle.ts");
    }

    /// A claims 10 USDC with the off-chain proof against the off-chain root.
    function test_claimWithOffchainProof() public {
        vm.prank(A);
        pool.claim(10_000_000, _proofA());
        assertEq(usdc.balanceOf(A), 10_000_000);
        assertEq(pool.claimed(A), 10_000_000);
        assertEq(usdc.balanceOf(address(pool)), 90_000_000);
    }

    function test_claimB() public {
        vm.prank(B);
        pool.claim(25_000_000, _proofB());
        assertEq(usdc.balanceOf(B), 25_000_000);
    }

    /// Re-claiming the same cumulative pays nothing.
    function test_reclaimReverts() public {
        vm.prank(A);
        pool.claim(10_000_000, _proofA());
        vm.prank(A);
        vm.expectRevert(ReferralPool.NothingOwed.selector);
        pool.claim(10_000_000, _proofA());
    }

    /// C is owed 5.000001 USDC, below the 10 USDC floor.
    function test_belowMinReverts() public {
        vm.prank(C);
        vm.expectRevert(abi.encodeWithSelector(ReferralPool.BelowMinimum.selector, uint256(5_000_001), MIN));
        pool.claim(5_000_001, _proofC());
    }

    /// B's amount with A's proof (or any mismatch) fails verification.
    function test_badProofReverts() public {
        vm.prank(B);
        vm.expectRevert(ReferralPool.InvalidProof.selector);
        pool.claim(25_000_000, _proofA());
    }

    /// A caller can't claim a cumulative that isn't theirs: the leaf binds msg.sender.
    function test_wrongClaimantReverts() public {
        vm.prank(B); // B tries to use A's cumulative+proof -> leaf(B,10e6) != leaf(A,10e6)
        vm.expectRevert(ReferralPool.InvalidProof.selector);
        pool.claim(10_000_000, _proofA());
    }

    /// Topping up: owner publishes a bigger root; A claims only the delta (30 - 10 = 20).
    function test_topUpPaysDelta() public {
        vm.prank(A);
        pool.claim(10_000_000, _proofA());
        vm.prank(owner);
        pool.setRoot(ROOT2);
        vm.prank(A);
        pool.claim(30_000_000, _proofA2());
        assertEq(usdc.balanceOf(A), 30_000_000, "got the 20 USDC delta on top of the first 10");
        assertEq(pool.claimed(A), 30_000_000);
    }

    /// Only the owner can publish a root or recover funds.
    function test_onlyOwner() public {
        vm.prank(A);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, A));
        pool.setRoot(ROOT2);
        vm.prank(A);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, A));
        pool.ownerWithdraw(A, 1);
    }

    /// Owner recovers unused pool funds.
    function test_ownerWithdraw() public {
        vm.prank(owner);
        pool.ownerWithdraw(owner, 40_000_000);
        assertEq(usdc.balanceOf(address(pool)), 60_000_000);
    }

    /// claimable() view mirrors what claim() would pay.
    function test_claimableView() public {
        assertEq(pool.claimable(A, 10_000_000), 10_000_000);
        assertEq(pool.claimable(C, 5_000_001), 0, "below min reads as 0");
        vm.prank(A);
        pool.claim(10_000_000, _proofA());
        assertEq(pool.claimable(A, 10_000_000), 0, "nothing left after claiming");
    }
}
