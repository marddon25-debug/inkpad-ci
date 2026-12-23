// What only sending needs: viem's preparing of a transaction and its waiting for a receipt. It comes by itself, after the box is
// drawn (lib/client/sending.ts): import it from nowhere else, or it is in the first load again.
export { sendTransaction, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
