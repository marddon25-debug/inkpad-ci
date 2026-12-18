// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IQuorum} from "../src/mirror/MirrorQuorum.sol";

/// Test-only: a "quorum" of one key, so the older suites keep exercising the contract paths with one vm.sign.
/// The real 2-of-N MirrorQuorum is tested in MirrorQuorum.t.sol and end to end in MirrorRoutesQuorum.t.sol.
contract OneKey is IQuorum {
    address public immutable key;
    constructor(address k) { key = k; }
    function check(bytes32 d, bytes calldata s) external view returns (bool) {
        (address a, ECDSA.RecoverError e,) = ECDSA.tryRecover(d, s);
        return e == ECDSA.RecoverError.NoError && a == key;
    }
}
