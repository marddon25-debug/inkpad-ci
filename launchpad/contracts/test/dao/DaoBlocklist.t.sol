// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./DaoFixture.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// USDC-style quote that can blocklist: any transfer to or from a blocked address reverts.
contract BlockUSD is ERC20 {
    mapping(address => bool) public blocked;

    constructor() ERC20("Blocky USD", "BUSD") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function setBlocked(address a, bool v) external {
        blocked[a] = v;
    }

    function _update(address from, address to, uint256 v) internal override {
        require(!blocked[from] && !blocked[to], "Blocked address");
        super._update(from, to, v);
    }
}

/// Arc audit F-1 class on the DAO pad (Arc's base is USDC, which can blocklist): a fee recipient
/// the quote refuses must never make a trade revert, and a blocklisted treasury must never hold
/// up the stakers' payout. Each test fails on the pre-fix code (every push reverted the call).
contract DaoBlocklistTest is DaoFixture {
    function _makeUsdc() internal override returns (IERC20) {
        return IERC20(address(new BlockUSD()));
    }

    function _block(address a, bool v) internal {
        BlockUSD(address(usdc)).setBlocked(a, v);
    }

    function _launchTaxed() internal returns (address token) {
        Launchpad.LaunchParams memory p = Launchpad.LaunchParams(
            "Tax", "TAX", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 0, 0,
            address(0), 0, 0, 0, address(0)
        );
        vm.prank(creator);
        token = pad.launch(p);
    }

    function test_blocklistedFeeRouterNeverStopsTrading() public {
        address token = _launch();
        _block(address(fees), true);
        uint256 got = _buy(alice, token, 1_000e6); // collect reverts, plain push reverts -> escrow
        assertGt(got, 0, "buy went through");
        _sell(alice, token, got / 2);
        uint256 held = router.escrowedOf(address(fees), address(usdc));
        assertGt(held, 10e6, "both legs' fees escrowed for the FeeRouter");
        assertEq(usdc.allowance(address(router), address(fees)), 0, "no dangling allowance");

        vm.expectRevert(); // still blocked: the escrow waits
        router.claimEscrow(address(usdc), address(fees));
        _block(address(fees), false);
        router.claimEscrow(address(usdc), address(fees));
        assertEq(fees.unattributed(address(usdc)), held, "delivered, then split like any unattributed inflow");
    }

    function test_blocklistedCreatorTreasuryNeverStopsSells() public {
        address token = _launchTaxed(); // 1% creator tax, paid to the creator on sells
        uint256 got = _buy(alice, token, 1_000e6);
        _block(creator, true);
        uint256 out = _sell(alice, token, got / 2);
        assertGt(out, 0, "sell went through");
        uint256 held = router.escrowedOf(creator, address(usdc));
        assertGt(held, 0, "the creator's tax is escrowed for them");
        _block(creator, false);
        vm.prank(bob); // anyone may pay the gas; it only ever pays the creator
        router.claimEscrow(address(usdc), creator);
        assertEq(usdc.balanceOf(creator), held);
    }

    function test_blocklistedTreasuryNeverHoldsUpStakers() public {
        address token = _launch();
        _stake(alice, 1e18);
        _buy(carol, token, 10_000e6); // stakers 20, treasury 15
        _block(address(timelock), true);
        fees.distribute(address(usdc));
        assertEq(usdc.balanceOf(address(staking)), 20e6, "stakers paid");
        assertEq(fees.treasuryPending(address(usdc)), 15e6, "treasury slice stays booked");
        _assertSolvent();
        _block(address(timelock), false);
        fees.distribute(address(usdc));
        assertEq(usdc.balanceOf(address(timelock)), 15e6, "delivered once unblocked");
        assertEq(fees.treasuryPending(address(usdc)), 0);
    }
}
