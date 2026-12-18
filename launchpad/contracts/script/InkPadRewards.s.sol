// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// INK Launcher, REHEARSAL ONLY (CI on an anvil fork of Ink mainnet; it launches tokens, so it never runs live).
// The creator-tax split on the zero-fee v4 pool: a launch that routes its creator tax to a marketing wallet and to
// holders (LaunchParams.holdersBps / marketingBps / marketing) gets a RewardsVault; after graduation the pool's hook
// pays the creator's cut to that vault, `distribute()` (anyone may call it) splits it, and a holder claims.
//   1. the launch has a vault with the split asked for;
//   2. trades on the graduated pool (a buy and a sell) bring tax into the vault;
//   3. distribute() pays the marketing wallet;
//   4. a holder who never called anything is owed a dividend in the pair coin and claimFor pays it.
// Every check is a require: a failure stops the CI run. Every figure is printed.

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWrappedR { function deposit() external payable; }
interface IVenueR {
    function poolManager() external view returns (address);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}
interface IVaultR {
    function holdersBps() external view returns (uint16);
    function marketingBps() external view returns (uint16);
    function marketing() external view returns (address);
    function distribute() external;
    function redeemClaims(address poolManager) external;
    function withdrawableOf(address) external view returns (uint256);
    function claimFor(address holder) external;
}

contract InkPadRewards is Script {
    uint16 constant TAX = 200; // 2% creator tax
    uint16 constant HOLDERS = 5000; // half of it to holders
    uint16 constant MARKETING = 3000; // 30% of it to the marketing wallet

    function _p(address mkt) internal pure returns (Launchpad.LaunchParams memory) {
        return Launchpad.LaunchParams(
            "InkPad Rewards", "INKREW", "data:,", Launchpad.Mode.CURVE, Launchpad.Category.MEME, TAX, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, HOLDERS, MARKETING, mkt
        );
    }

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("PAD"));
        require(block.chainid == 57073, "not an Ink fork");
        address me = vm.addr(pk);
        address mkt = vm.addr(0xA11CE5); // a plain wallet nobody else pays
        address holder = vm.addr(0xB0B5); // a holder who only receives
        address base = address(pad.base());
        IVenueR venue = IVenueR(address(pad.graduator()));

        vm.startBroadcast(pk);
        address token = pad.launch(_p(mkt));
        IWrappedR(base).deposit{value: pad.GRAD_BASE_TARGET() * 2 + 1 ether}();
        IERC20(base).approve(address(pad), type(uint256).max);
        IERC20(base).approve(address(venue), type(uint256).max);
        pad.buy(token, pad.GRAD_BASE_TARGET() * 2, 1, block.timestamp + 600); // graduates
        vm.stopBroadcast();
        require(pad.getLaunch(token).graduated, "did not graduate");
        IVaultR vault = IVaultR(pad.vaultOf(token));
        require(address(vault) != address(0), "the launch has no rewards vault");
        require(vault.holdersBps() == HOLDERS && vault.marketingBps() == MARKETING && vault.marketing() == mkt, "the vault's split is not the one asked for");
        console2.log("REWARDS vault ok", address(vault));

        // 2. a buy for the holder and a sell by the creator on the graduated pool
        vm.startBroadcast(pk);
        venue.buy(token, 0.2 ether, 1, holder, block.timestamp + 600);
        IERC20(token).approve(address(venue), type(uint256).max);
        venue.sell(token, IERC20(token).balanceOf(me) / 5, 1, me, block.timestamp + 600);
        vm.stopBroadcast();
        require(IERC20(token).balanceOf(holder) > 0, "the holder got no tokens");
        // a cut the hook could not pay in kind waits as a PoolManager claim: the vault redeems it (anyone may call)
        vm.startBroadcast(pk);
        try vault.redeemClaims(venue.poolManager()) {} catch {}
        vm.stopBroadcast();
        uint256 vTok = IERC20(token).balanceOf(address(vault));
        uint256 vQuo = IERC20(base).balanceOf(address(vault));
        console2.log("  vault holds token", vTok);
        console2.log("  vault holds quote", vQuo);
        require(vTok + vQuo > 0, "trades on the pool brought no creator tax into the vault");
        require(vQuo > 0, "the sell's tax did not reach the vault in the pair coin");

        // 3. distribute (permissionless) pays the marketing wallet
        vm.startBroadcast(pk);
        vault.distribute();
        vm.stopBroadcast();
        uint256 mTok = IERC20(token).balanceOf(mkt);
        uint256 mQuo = IERC20(base).balanceOf(mkt);
        console2.log("  marketing got token", mTok);
        console2.log("  marketing got quote", mQuo);
        require(mQuo == (vQuo * MARKETING) / 10000, "marketing's share of the pair-coin tax is not 30%");
        require(mTok == (vTok * MARKETING) / 10000, "marketing's share of the token tax is not 30%");
        console2.log("REWARDS marketing ok");

        // 4. the holder is owed a dividend in the pair coin; anyone can pay it out to them
        uint256 owed = vault.withdrawableOf(holder);
        console2.log("  holder owed", owed);
        require(owed > 0, "the holder is owed no dividend");
        uint256 h0 = IERC20(base).balanceOf(holder);
        vm.startBroadcast(pk);
        vault.claimFor(holder);
        vm.stopBroadcast();
        require(IERC20(base).balanceOf(holder) - h0 == owed, "claimFor did not pay the holder what was owed");
        console2.log("REWARDS dividend ok");
        console2.log("REWARDS PASS ink-mainnet");
    }
}
