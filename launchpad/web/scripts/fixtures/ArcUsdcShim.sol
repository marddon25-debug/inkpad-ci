// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
/// Test-only stand-in for Arc's 0x3600 USDC on an anvil fork: the real one moves native balance through a precompile
/// anvil lacks. Every holder's starting balance is its forked native balance / 1e12 (read lazily on first touch).
contract ArcUsdcShim {
    uint256[10] private _head; // slots 0-9: the forked FiatToken's own fields, untouched
    /// slot 10, the SAME slot as Arc USDC's allowance mapping: approvals already on chain still count, and an eth_call
    /// allowance override (lib/arcUsdcAllowance.ts) works on the fork as it does on Arc
    mapping(address => mapping(address => uint256)) public allowance;
    uint256[1000] private _gap; // keep balances clear of the forked token's other mappings
    mapping(address => uint256) private b;
    mapping(address => bool) private seen;
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    function name() external pure returns (string memory) { return "USDC"; }
    function symbol() external pure returns (string memory) { return "USDC"; }
    function decimals() external pure returns (uint8) { return 6; }
    function totalSupply() external pure returns (uint256) { return 1e18; }
    function balanceOf(address a) public view returns (uint256) { return seen[a] ? b[a] : a.balance / 1e12; }
    function _touch(address a) internal { if (!seen[a]) { b[a] = a.balance / 1e12; seen[a] = true; } }
    function _move(address f, address t, uint256 v) internal {
        _touch(f); _touch(t);
        require(b[f] >= v, "ERC20: transfer amount exceeds balance");
        unchecked { b[f] -= v; } b[t] += v;
        emit Transfer(f, t, v);
    }
    function transfer(address t, uint256 v) external returns (bool) { _move(msg.sender, t, v); return true; }
    function approve(address s, uint256 v) external returns (bool) { allowance[msg.sender][s] = v; emit Approval(msg.sender, s, v); return true; }
    function transferFrom(address f, address t, uint256 v) external returns (bool) {
        uint256 a = allowance[f][msg.sender];
        require(a >= v, "ERC20: insufficient allowance");
        if (a != type(uint256).max) allowance[f][msg.sender] = a - v;
        _move(f, t, v); return true;
    }
    // EIP-2612 with Arc USDC's own domain (name "USDC", version "2": the same DOMAIN_SEPARATOR as 0x3600 on Arc mainnet,
    // 0x9405…df84 at chain 5042), so a permit signed by the app verifies here exactly as it does on chain
    mapping(address => uint256) public nonces;
    bytes32 private constant PERMIT_TYPEHASH = keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(abi.encode(keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"), keccak256("USDC"), keccak256("2"), block.chainid, address(this)));
    }
    function permit(address o, address s, uint256 v, uint256 deadline, uint8 pv, bytes32 r, bytes32 ps) external {
        require(block.timestamp <= deadline, "FiatTokenV2: permit is expired");
        bytes32 h = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), keccak256(abi.encode(PERMIT_TYPEHASH, o, s, v, nonces[o]++, deadline))));
        address signer = ecrecover(h, pv, r, ps);
        require(signer != address(0) && signer == o, "EIP2612: invalid signature");
        allowance[o][s] = v; emit Approval(o, s, v);
    }
    /// test helper: credit `a` (on top of its lazy start)
    function mint(address a, uint256 v) external { _touch(a); b[a] += v; emit Transfer(address(0), a, v); }
}
