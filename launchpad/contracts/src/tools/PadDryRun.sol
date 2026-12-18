// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title PadDryRun - a NEVER-DEPLOYED rehearsal script for a freshly deployed anti-snipe Launchpad.
/// @notice The /owner deploy page puts this contract's RUNTIME code at a scratch address with an `eth_call`
/// state override and calls `run` with a little native coin. Nothing is broadcast and nothing is paid: the node
/// executes one whole life of a curve launch against the real pad on the real chain state and hands back what
/// happened. That is the gate before the config switch: launch at the 99.9% / 10 minute cap, a whitelisted buy that
/// pays no premium, the whitelist freezing once trading starts, a normal buy that pays the premium in the quote
/// coin, and a sell that pays the base tax only.
interface IDryPad {
    struct LaunchParams {
        string name;
        string symbol;
        string metadataURI;
        uint8 mode;
        uint8 category;
        uint16 taxBps;
        uint8 lpMode;
        uint16 launchTaxBps;
        uint32 launchTaxDuration;
        address quote;
        uint32 lockDuration;
        uint16 holdersBps;
        uint16 marketingBps;
        address marketing;
    }

    function launch(LaunchParams calldata p) external returns (address token);
    function buy(address token, uint256 baseIn, uint256 minTokensOut, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 tokensIn, uint256 minBaseOut, uint256 deadline) external returns (uint256);
    function setPremiumExempt(address token, address[] calldata who, bool v) external;
    function premiumExempt(address token, address who) external view returns (bool);
    function base() external view returns (address);
    function feeRecipient() external view returns (address);
}

interface IDryBase {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

interface IDryToken {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

contract PadDryRun {
    struct Result {
        address token;
        uint256 exemptTokens; // tokens a whitelisted wallet received for `half` of the coin
        uint256 exemptFeeIn; // quote coin the fee recipient received on that buy (platform fee only)
        bool lateAddRefused; // adding to the whitelist after the first buy reverted
        bool removeWorked; // removing from the whitelist after the first buy worked
        uint256 taxedTokens; // tokens the same wallet received for the same coin once NOT whitelisted
        uint256 taxedFeeIn; // quote coin the fee recipient received on that buy (platform fee + premium)
        uint256 sellOut; // quote coin returned for selling every token held
        uint256 sellFeeIn; // quote coin the fee recipient received on the sell
    }

    /// @param launchTaxBps the anti-snipe rate to launch at (the cap, 9990, on the deploy page)
    /// @param window       its length in seconds (the cap, 600)
    function run(address pad, uint16 baseTaxBps, uint16 launchTaxBps, uint32 window)
        external
        payable
        returns (Result memory r)
    {
        IDryPad p = IDryPad(pad);
        IDryBase b = IDryBase(p.base());
        address fee = p.feeRecipient();
        uint256 half = msg.value / 2;
        b.deposit{value: msg.value}();
        b.approve(pad, type(uint256).max);

        r.token = p.launch(
            IDryPad.LaunchParams({
                name: "Dry Run",
                symbol: "DRY",
                metadataURI: "",
                mode: 1, // CURVE
                category: 0, // MEME
                taxBps: baseTaxBps,
                lpMode: 0,
                launchTaxBps: launchTaxBps,
                launchTaxDuration: window,
                quote: address(0),
                lockDuration: 0,
                holdersBps: 0,
                marketingBps: 0,
                marketing: address(0)
            })
        );

        address[] memory me = new address[](1);
        me[0] = address(this);
        p.setPremiumExempt(r.token, me, true);

        uint256 f0 = b.balanceOf(fee);
        p.buy(r.token, half, 0, block.timestamp);
        r.exemptTokens = IDryToken(r.token).balanceOf(address(this));
        r.exemptFeeIn = b.balanceOf(fee) - f0;

        address[] memory other = new address[](1);
        other[0] = address(0xBEEF);
        try p.setPremiumExempt(r.token, other, true) {}
        catch {
            r.lateAddRefused = true;
        }
        p.setPremiumExempt(r.token, me, false);
        r.removeWorked = !p.premiumExempt(r.token, address(this));

        f0 = b.balanceOf(fee);
        p.buy(r.token, msg.value - half, 0, block.timestamp);
        r.taxedTokens = IDryToken(r.token).balanceOf(address(this)) - r.exemptTokens;
        r.taxedFeeIn = b.balanceOf(fee) - f0;

        uint256 held = IDryToken(r.token).balanceOf(address(this));
        IDryToken(r.token).approve(pad, held);
        f0 = b.balanceOf(fee);
        uint256 b0 = b.balanceOf(address(this));
        p.sell(r.token, held, 0, block.timestamp);
        r.sellOut = b.balanceOf(address(this)) - b0;
        r.sellFeeIn = b.balanceOf(fee) - f0;
    }
}
