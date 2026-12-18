// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {KyberCheck} from "../../src/stockroute/lib/KyberCheck.sol";

interface IFlowObserver {
    function onFlow(address token, address from, address to, uint256 amount) external;
}

/// ERC-20 with public mint and an optional observer that sees every transfer (ghost accounting in invariant tests).
contract MockToken is ERC20 {
    uint8 private immutable dec;
    address public observer;
    mapping(address => bool) public blocked;

    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) {
        dec = d;
    }

    function decimals() public view override returns (uint8) {
        return dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setObserver(address o) external {
        observer = o;
    }

    function setBlocked(address a, bool b) external {
        blocked[a] = b;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blocked[from] && !blocked[to], "blocked");
        super._update(from, to, value);
        if (observer != address(0)) IFlowObserver(observer).onFlow(address(this), from, to, value);
    }
}

interface IIsmLike {
    function verify(bytes calldata metadata, bytes calldata message) external returns (bool);
}

interface ISpecifiesIsm {
    function interchainSecurityModule() external view returns (address);
}

interface IRecipientLike {
    function handle(uint32 origin, bytes32 sender, bytes calldata body) external payable;
}

/// Hyperlane Mailbox stand-in with the real message format, the IGP's refund-to-metadata-refund-address behaviour, and
/// a `process` that asks the recipient's ISM like the real one does (recipient ISM, else the default ISM).
contract MockHypMailbox {
    uint32 public immutable localDomain;
    address public defaultIsm;
    uint256 public fee;
    uint32 public nonce;
    uint32 public inboundNonce;
    mapping(bytes32 => bool) public delivered;

    struct Sent {
        address sender;
        uint32 destination;
        bytes32 recipient;
        bytes body;
        uint256 value;
        bytes32 id;
    }

    Sent[] internal sent;

    event Dispatch(address indexed sender, uint32 indexed destination, bytes32 indexed recipient, bytes message);
    event Process(uint32 indexed origin, bytes32 indexed sender, address indexed recipient);

    constructor(uint32 d) {
        localDomain = d;
    }

    function setDefaultIsm(address i) external {
        defaultIsm = i;
    }

    function setFee(uint256 f) external {
        fee = f;
    }

    function quoteDispatch(uint32, bytes32, bytes calldata, bytes calldata, address) external view returns (uint256) {
        return fee;
    }

    function dispatch(uint32 destination, bytes32 recipient, bytes calldata body, bytes calldata metadata, address)
        external
        payable
        returns (bytes32 id)
    {
        require(msg.value >= fee, "IGP: insufficient interchain gas payment");
        bytes memory m =
            abi.encodePacked(uint8(3), nonce, localDomain, bytes32(uint256(uint160(msg.sender))), destination, recipient, body);
        nonce++;
        id = keccak256(m);
        sent.push(Sent(msg.sender, destination, recipient, body, msg.value, id));
        emit Dispatch(msg.sender, destination, recipient, m);
        uint256 over = msg.value - fee;
        if (over > 0) {
            address refund = metadata.length >= 86 ? address(bytes20(metadata[66:86])) : msg.sender;
            if (refund == address(0)) refund = msg.sender;
            (bool ok,) = refund.call{value: over}("");
            require(ok, "IGP: refund failed");
        }
    }

    function sentCount() external view returns (uint256) {
        return sent.length;
    }

    function sentAt(uint256 i) external view returns (Sent memory) {
        return sent[i];
    }

    function lastSent() external view returns (Sent memory) {
        return sent[sent.length - 1];
    }

    function process(bytes calldata metadata, bytes calldata message) public payable {
        require(uint8(message[0]) == 3, "Mailbox: bad version");
        require(uint32(bytes4(message[41:45])) == localDomain, "Mailbox: unexpected destination");
        bytes32 id = keccak256(message);
        require(!delivered[id], "Mailbox: already delivered");
        delivered[id] = true;
        address recipient = address(uint160(uint256(bytes32(message[45:77]))));
        address ism = defaultIsm;
        try ISpecifiesIsm(recipient).interchainSecurityModule() returns (address i) {
            if (i != address(0)) ism = i;
        } catch {}
        require(IIsmLike(ism).verify(metadata, message), "Mailbox: ISM verification failed");
        uint32 origin = uint32(bytes4(message[5:9]));
        bytes32 sender = bytes32(message[9:41]);
        emit Process(origin, sender, recipient);
        IRecipientLike(recipient).handle{value: msg.value}(origin, sender, message[77:]);
    }

    /// A message from another chain, in the real format.
    function messageFrom(uint32 origin, bytes32 sender, address recipient, bytes memory body) public returns (bytes memory) {
        return abi.encodePacked(
            uint8(3), inboundNonce++, origin, sender, localDomain, bytes32(uint256(uint160(recipient))), body
        );
    }

    function inbound(uint32 origin, bytes32 sender, address recipient, bytes calldata body) external returns (bytes memory m) {
        m = messageFrom(origin, sender, recipient, body);
        this.process("", m);
    }
}

/// The mailbox's default ISM stand-in.
contract MockIsm {
    bool public answer = true;
    uint8 public constant moduleType = 6;
    uint256 public calls;

    function set(bool a) external {
        answer = a;
    }

    function verify(bytes calldata, bytes calldata) external returns (bool) {
        calls++;
        return answer;
    }
}

/// Kyber-shaped calldata whose venue-side behaviour is `inner`: the box's KyberCheck sees an honest swap of exactly
/// `amountIn` of `tokenIn` into `tokenOut` for `receiver`; what the venue then does is `inner`, run by KyberShim below.
/// (Audit round 2 L-3: only Kyber venues can be added, so the balance-delta tests go through the Kyber check first.)
function kyberWrap(address tokenIn, address tokenOut, uint256 amountIn, address receiver, bytes memory inner)
    pure
    returns (bytes memory)
{
    KyberCheck.SwapExecutionParams memory p;
    p.targetData = inner;
    p.desc.srcToken = tokenIn;
    p.desc.dstToken = tokenOut;
    p.desc.srcReceivers = new address[](0);
    p.desc.srcAmounts = new uint256[](0);
    p.desc.dstReceiver = receiver;
    p.desc.amount = amountIn;
    p.desc.minReturnAmount = 1;
    return abi.encodeWithSelector(KyberCheck.SWAP, p);
}

/// A venue that answers Kyber's `swap` selector and then does whatever `targetData` says, as a delegatecall to itself
/// (msg.sender stays the box): how a real Kyber executor can still misbehave after the calldata check passed.
abstract contract KyberShim {
    fallback() external payable {
        require(msg.sig == KyberCheck.SWAP, "not a Kyber swap");
        KyberCheck.SwapExecutionParams memory p = abi.decode(msg.data[4:], (KyberCheck.SwapExecutionParams));
        (bool ok, bytes memory ret) = address(this).delegatecall(p.targetData);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

/// A generic aggregator: arbitrary calldata decides what it pulls and what it pays (so tests can make it hostile).
/// Enrolled as a Kyber-kind venue behind KyberShim (round 2 L-3).
contract MockVenue is KyberShim {
    function swap(address tokenIn, address tokenOut, uint256 pull, uint256 pay, address to) external {
        if (pull != 0) IERC20(tokenIn).transferFrom(msg.sender, address(this), pull);
        if (pay != 0) MockToken(tokenOut).mint(to, pay);
    }

    /// pulls `pull` of tokenIn from `victim` (needs victim's allowance) and pays nothing
    function steal(address token, address victim, uint256 pull) external {
        IERC20(token).transferFrom(victim, address(this), pull);
    }

    function callAny(address target, bytes calldata data) external {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

/// KyberSwap MetaAggregationRouterV2 stand-in with the same `swap` selector (0xe21fd0e9): pulls desc.amount from the
/// caller, pays `desc.amount * rate / 1e18` of dstToken (scaled by `payBps`) to `payTo` (default desc.dstReceiver).
contract MockKyberRouter {
    uint256 public rate; // dst wei per src unit, 1e18-scaled
    uint256 public payBps = 10_000;
    address public payTo;
    uint256 public extraPull;

    function setRate(uint256 r) external {
        rate = r;
    }

    function setPayBps(uint256 b) external {
        payBps = b;
    }

    function setPayTo(address a) external {
        payTo = a;
    }

    function setExtraPull(uint256 x) external {
        extraPull = x;
    }

    function swap(KyberCheck.SwapExecutionParams calldata p) external payable returns (uint256 out, uint256 gas) {
        KyberCheck.SwapDescriptionV2 calldata d = p.desc;
        IERC20(d.srcToken).transferFrom(msg.sender, address(this), d.amount + extraPull);
        out = d.amount * rate / 1e18 * payBps / 10_000;
        MockToken(d.dstToken).mint(payTo == address(0) ? d.dstReceiver : payTo, out);
        gas = 0;
    }
}

/// Layerswap Depository stand-in: depositERC20 pulls `amount` (times pullBps) to `receiver` and records the call.
contract MockDepository {
    struct Dep {
        bytes32 id;
        address token;
        address receiver;
        uint256 amount;
        address from;
    }

    Dep[] internal deps;
    uint256 public pullBps = 10_000;

    event Deposited(bytes32 indexed id, address token, address receiver, uint256 amount);

    function setPullBps(uint256 b) external {
        pullBps = b;
    }

    function depositERC20(bytes32 id, address token, address receiver, uint256 amount) external {
        IERC20(token).transferFrom(msg.sender, receiver, amount * pullBps / 10_000);
        deps.push(Dep(id, token, receiver, amount, msg.sender));
        emit Deposited(id, token, receiver, amount);
    }

    function count() external view returns (uint256) {
        return deps.length;
    }

    function depAt(uint256 i) external view returns (Dep memory) {
        return deps[i];
    }
}

/// Accepts no ETH (to prove a caller that rejects the ETH refund only hurts itself).
contract EthRejecter {
    function forward(address target, bytes calldata data) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }
}
