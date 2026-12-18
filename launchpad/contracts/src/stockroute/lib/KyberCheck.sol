// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title KyberCheck: never trust server-built KyberSwap calldata (design §4 step 2)
/// @notice Decodes `MetaAggregationRouterV2.swap(SwapExecutionParams)` calldata and requires that it swaps exactly the
///         box's `amountIn` of `tokenIn` into `tokenOut`, pays the output to the box, carries no integrator fee taker and
///         no permit. Its `minReturnAmount` is ignored: the box's own balance-delta floor is the one that counts. This
///         is defence in depth; the balance deltas alone already bound a hostile route to "delivers exactly the floor".
library KyberCheck {
    /// swap((address,address,bytes,(address,address,address[],uint256[],address[],uint256[],address,uint256,uint256,uint256,bytes),bytes))
    bytes4 internal constant SWAP = 0xe21fd0e9;

    struct SwapDescriptionV2 {
        address srcToken;
        address dstToken;
        address[] srcReceivers;
        uint256[] srcAmounts;
        address[] feeReceivers;
        uint256[] feeAmounts;
        address dstReceiver;
        uint256 amount;
        uint256 minReturnAmount;
        uint256 flags;
        bytes permit;
    }

    struct SwapExecutionParams {
        address callTarget;
        address approveTarget;
        bytes targetData;
        SwapDescriptionV2 desc;
        bytes clientData;
    }

    /// 1 selector, 2 srcToken, 3 dstToken, 4 dstReceiver, 5 amount, 6 fee receivers, 7 permit
    error KyberRoute(uint8 code);

    function check(bytes calldata route, address tokenIn, address tokenOut, address receiver, uint256 amountIn)
        internal
        pure
    {
        if (route.length < 4 || bytes4(route[:4]) != SWAP) revert KyberRoute(1);
        SwapExecutionParams memory p = abi.decode(route[4:], (SwapExecutionParams));
        SwapDescriptionV2 memory d = p.desc;
        if (d.srcToken != tokenIn) revert KyberRoute(2);
        if (d.dstToken != tokenOut) revert KyberRoute(3);
        if (d.dstReceiver != receiver) revert KyberRoute(4);
        if (d.amount != amountIn) revert KyberRoute(5);
        if (d.feeReceivers.length != 0 || d.feeAmounts.length != 0) revert KyberRoute(6);
        if (d.permit.length != 0) revert KyberRoute(7);
    }
}
