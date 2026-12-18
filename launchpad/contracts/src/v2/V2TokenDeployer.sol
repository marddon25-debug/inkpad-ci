// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {V2LaunchToken} from "./V2LaunchToken.sol";

/// @title V2TokenDeployer
/// @notice The `V2LaunchToken` CREATE2 machinery, moved off `V2Launcher` so the token's
/// creation code stops being 14,083 bytes of the launcher's 24,576-byte budget.
///
/// ── WHY THIS IS A `library` AND NOT A CONTRACT THE LAUNCHER CALLS ────────────────────
/// Because a CALL would move the deployment, and the deployment address is load-bearing in
/// four separate ways. A public library function is invoked with DELEGATECALL, so the code
/// below executes AS the launcher: `CREATE2` is issued by the launcher's account, and inside
/// `V2LaunchToken`'s constructor `msg.sender` is still the launcher. Every one of these
/// survives verbatim, and every one of them would break under a plain external call:
///
///   1. THE TOKEN ADDRESS. CREATE2 hashes the DEPLOYER address, so deploying from a helper
///      would move every future token, and `predictToken` would have to publish the helper's
///      address instead of the launcher's.
///   2. `token.launchpad()`. Set to the constructor's `msg.sender` and the sole gate on
///      `setPair` / `setDistributor`, which the launcher calls later in the same transaction.
///      Deploy from a helper and the launcher can no longer arm its own token's tax.
///      (`LaunchTokenFactory` on the v3/v4 path exploits exactly this in REVERSE: it deploys
///      by CALL specifically so the launcher CANNOT reach `setPair`. Opposite intent, same
///      mechanism, and the reason that factory is not reusable here.)
///   3. `taxExempt[launcher]`. Written in the constructor from `msg.sender`, and the launcher
///      needs it to move the whole supply into the pair.
///   4. THE MINT. `_mint(msg.sender, supply)` sends the supply to the deployer. A helper
///      would have to hand it back, which is a token transfer this venue does not need and
///      an extra place for a fee-on-transfer surprise to land.
///
/// ── WHO CAN SWAP IT: NOBODY ─────────────────────────────────────────────────────────
/// This matters more than usual, because DELEGATECALL means this code can write the
/// launcher's storage (`admin`, `quoteConfig`, `launches`). It is not swappable: the address
/// is resolved by the LINKER and baked into `V2Launcher`'s deployed bytecode. There is no
/// setter, no constructor argument, and no storage slot holding it, so there is no key an
/// admin could turn and nothing an attacker could substitute short of replacing the launcher
/// itself. The library holds no storage of its own by construction (Solidity forbids state
/// variables in a library), so the delegated frame touches nothing.
///
/// The trade that buys is the usual one for immutability: changing the token's code means
/// deploying a new launcher, because the creation code hashed here IS the token. That is the
/// correct side to be on. The launch address a creator was quoted, the tax they published and
/// the bytecode their traders are charged by must all be the same object, and a swappable
/// deployer would make "which token does this launcher build" an admin decision.
library V2TokenDeployer {
    /// @dev Salts are namespaced per caller so nobody can squat the address another creator is
    /// about to land on. ONE implementation, called by both entry points below, because the
    /// launch path and the prediction path disagreeing is precisely the bug that would send a
    /// creator's pre-flight check to an address they never land on.
    function _salt(address caller, bytes32 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(caller, salt));
    }

    /// @param caller passed explicitly rather than read from `msg.sender`. DELEGATECALL does
    /// preserve `msg.sender`, so the two are equal on the launch path, but `predict` has no
    /// such caller and must namespace the salt identically. An explicit argument is the only
    /// way both paths can run the same line.
    function deploy(V2LaunchToken.Config memory c, address caller, bytes32 salt) public returns (address) {
        return address(new V2LaunchToken{salt: _salt(caller, salt)}(c));
    }

    /// @param deployer the account CREATE2 will be issued by, i.e. the launcher. Passed in
    /// rather than taken from `address(this)`: under DELEGATECALL those are the same address,
    /// but this function is `pure` and a compiler free to serve a `pure` library call with
    /// STATICCALL would silently start hashing the LIBRARY's address instead. Predicting an
    /// address you cannot deploy to is a failure that only shows up in production, so the one
    /// value that must not be ambiguous is the one value that is not inferred.
    function predict(V2LaunchToken.Config memory c, address deployer, address caller, bytes32 salt)
        public
        pure
        returns (address)
    {
        // `new V2LaunchToken(c)` appends exactly `abi.encode(c)` to the creation code, so this
        // preimage is the same bytes `deploy` above hands to CREATE2, reassembled by hand.
        bytes32 initCodeHash =
            keccak256(abi.encodePacked(type(V2LaunchToken).creationCode, abi.encode(c)));
        return address(
            uint160(
                uint256(
                    keccak256(abi.encodePacked(bytes1(0xFF), deployer, _salt(caller, salt), initCodeHash))
                )
            )
        );
    }
}
