// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";

contract MockToken is ERC20 {
    constructor() ERC20("Mock", "MOCK") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// Burns 10% of every transfer.
contract FeeToken is ERC20 {
    constructor() ERC20("Fee", "FEE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 10;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}

/// On every outgoing transfer from `hookFrom`, calls `target` with `data` (reentrancy probe).
contract ReentrantToken is ERC20 {
    address public hookFrom;
    address public target;
    bytes public data;

    constructor() ERC20("Re", "RE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(address from, address target_, bytes calldata data_) external {
        hookFrom = from;
        target = target_;
        data = data_;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from == hookFrom && hookFrom != address(0)) {
            (bool ok, bytes memory ret) = target.call(data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }
}

/// Uniswap-v3-style position manager: an ERC721 whose `collect` pays fixed fees in two tokens.
contract MockPositionManager is ERC721 {
    struct CollectParams {
        uint256 tokenId;
        address recipient;
        uint128 amount0Max;
        uint128 amount1Max;
    }

    MockToken public immutable token0;
    MockToken public immutable token1;
    uint256 public lastTokenId;
    address public lastRecipient;
    uint128 public lastMax0;
    uint128 public lastMax1;
    address public lastCaller;

    constructor() ERC721("Positions", "POS") {
        token0 = new MockToken();
        token1 = new MockToken();
    }

    function mint(address to, uint256 id) external {
        _mint(to, id);
    }

    function collect(CollectParams calldata p) external payable returns (uint256 a0, uint256 a1) {
        require(_isAuthorized(ownerOf(p.tokenId), msg.sender, p.tokenId), "not approved");
        lastTokenId = p.tokenId;
        lastRecipient = p.recipient;
        lastMax0 = p.amount0Max;
        lastMax1 = p.amount1Max;
        lastCaller = msg.sender;
        a0 = 5 ether;
        a1 = 7 ether;
        token0.mint(p.recipient, a0);
        token1.mint(p.recipient, a1);
    }
}
