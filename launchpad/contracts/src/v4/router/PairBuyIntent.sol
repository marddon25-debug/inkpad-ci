// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// ONE signature for a USDC buy of a token paired with a Uni stock (owner 2026-11-02: "am getting 3-4 tx to sign").
//
// The instant desk buys the stock on its home chain and mints it on Arc to a RECIPIENT. Point that recipient at
// predict(user, token, minOut, deadline) - a CREATE2 address whose init code binds those four values - and the stock
// lands where only one thing can ever happen to it: execute() deploys the intent there and its constructor spends the
// whole balance on `token` (through the token's own PadV4Venue, via its fee router when it has one) for `user`, at
// least `minOut`, before `deadline`. If the buy can't fill (floor, deadline, pool), the stock goes to `user` instead.
// Nothing can stick and nobody can redirect it: execute() is permissionless (the desk's keeper calls it right after
// the delivery; the user can too), and the venue is read from the immutable launcher, never passed in.
//
// Self-funding keeper (owner 2026-11-02: "we don't need to approve them or sign manually"): the factory is deployed
// with an immutable `keeper` and `tipBps` (hard cap 0.5%); every intent pays that share of the delivered stock to the
// keeper before buying. Both are in the intent's init code (so in the address): a caller can't raise or redirect it.

interface IERC20Lite {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
}

interface IPairLauncher {
    function venue() external view returns (address);
}

interface IPairVenue {
    function quoteOf(address token) external view returns (address);
    function feeRouter() external view returns (address);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

interface IPairFeeRouter {
    function v4Buy(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

contract PairBuyIntent {
    address public immutable launcher;
    address public immutable user;
    address public immutable token;
    uint256 public immutable minOut;
    uint256 public immutable deadline;
    address public immutable keeper;
    uint16 public immutable tipBps;

    event Bought(address indexed user, address indexed token, uint256 stockIn, uint256 tokensOut);
    event Forwarded(address indexed user, address indexed asset, uint256 amount);

    event Tipped(address indexed keeper, address indexed asset, uint256 amount);

    constructor(address launcher_, address user_, address token_, uint256 minOut_, uint256 deadline_, address keeper_, uint16 tipBps_) {
        require(tipBps_ <= 50, "tip");
        launcher = launcher_;
        user = user_;
        token = token_;
        minOut = minOut_;
        deadline = deadline_;
        keeper = keeper_;
        tipBps = tipBps_;
        _run(launcher_, user_, token_, minOut_, deadline_, keeper_, tipBps_);
    }

    /// A later delivery to the same address (or a retry): the same buy-or-forward, by anyone.
    function run() external {
        _run(launcher, user, token, minOut, deadline, keeper, tipBps);
    }

    function _run(address launcher_, address user_, address token_, uint256 minOut_, uint256 deadline_, address keeper_, uint16 tipBps_) private {
        address venue = IPairLauncher(launcher_).venue();
        address q = IPairVenue(venue).quoteOf(token_);
        if (q == address(0)) return;
        uint256 bal = IERC20Lite(q).balanceOf(address(this));
        // the keeper's gas tip, off the top of what was delivered (0 when no keeper)
        uint256 tip = keeper_ == address(0) ? 0 : (bal * tipBps_) / 10_000;
        if (tip > 0) {
            _transfer(q, keeper_, tip);
            emit Tipped(keeper_, q, tip);
            bal -= tip;
        }
        if (bal > 0 && block.timestamp <= deadline_) {
            address router;
            try IPairVenue(venue).feeRouter() returns (address r) { router = r; } catch {}
            address spender = router == address(0) ? venue : router;
            _approve(q, spender, bal);
            uint256 t0 = IERC20Lite(token_).balanceOf(address(this));
            // bought to THIS contract, then handed over: no venue/hook ever sees a recipient that differs from its caller
            bool ok;
            if (router != address(0)) {
                try IPairFeeRouter(router).v4Buy(venue, token_, bal, minOut_, address(this), deadline_) returns (uint256) { ok = true; } catch {}
            } else {
                try IPairVenue(venue).buy(token_, bal, minOut_, address(this), deadline_) returns (uint256) { ok = true; } catch {}
            }
            _approve(q, spender, 0);
            if (ok) {
                uint256 got = IERC20Lite(token_).balanceOf(address(this)) - t0;
                emit Bought(user_, token_, bal - IERC20Lite(q).balanceOf(address(this)), got);
            }
        }
        // whatever is here now belongs to the user: the tokens bought, or the stock when the buy could not fill
        _sweep(token_, user_);
        _sweep(q, user_);
    }

    function _sweep(address asset, address to) private {
        uint256 b = IERC20Lite(asset).balanceOf(address(this));
        if (b == 0) return;
        _transfer(asset, to, b);
        emit Forwarded(to, asset, b);
    }

    function _approve(address t, address s, uint256 v) private {
        (bool ok, bytes memory r) = t.call(abi.encodeWithSelector(IERC20Lite.approve.selector, s, v));
        require(ok && (r.length == 0 || abi.decode(r, (bool))), "approve");
    }

    function _transfer(address t, address to, uint256 v) private {
        (bool ok, bytes memory r) = t.call(abi.encodeWithSelector(IERC20Lite.transfer.selector, to, v));
        require(ok && (r.length == 0 || abi.decode(r, (bool))), "transfer");
    }
}

contract PairBuyIntentFactory {
    /// The Uni-stock pair launcher: the ONLY source of the venue an intent buys through.
    address public immutable launcher;
    /// The keeper that runs execute() after each delivery, and its tip (bps of the delivered stock, at most 0.5%).
    address public immutable keeper;
    uint16 public immutable tipBps;
    uint256 public constant VERSION = 2;

    event Executed(address indexed user, address indexed token, address intent);

    constructor(address launcher_, address keeper_, uint16 tipBps_) {
        require(launcher_.code.length > 0, "launcher");
        require(tipBps_ <= 50, "tip");
        launcher = launcher_;
        keeper = keeper_;
        tipBps = tipBps_;
    }

    function _initHash(address user, address token, uint256 minOut, uint256 deadline) private view returns (bytes32) {
        return keccak256(abi.encodePacked(type(PairBuyIntent).creationCode, abi.encode(launcher, user, token, minOut, deadline, keeper, tipBps)));
    }

    /// Where the desk delivers the stock for this buy.
    function predict(address user, address token, uint256 minOut, uint256 deadline) public view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(0), _initHash(user, token, minOut, deadline))))));
    }

    /// Buy (or forward) whatever was delivered to predict(...). Permissionless and repeatable.
    function execute(address user, address token, uint256 minOut, uint256 deadline) external returns (address a) {
        a = predict(user, token, minOut, deadline);
        if (a.code.length == 0) {
            PairBuyIntent d = new PairBuyIntent{salt: bytes32(0)}(launcher, user, token, minOut, deadline, keeper, tipBps);
            require(address(d) == a, "predict");
        } else {
            PairBuyIntent(a).run();
        }
        emit Executed(user, token, a);
    }
}
