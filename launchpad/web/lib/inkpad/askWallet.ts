// wagmi's write, telling the pressed button when the wallet is asked and when it has answered (tradeStep.ts).
import { writeContract } from "wagmi/actions";
import { telling } from "./tradeStep";
export const askWrite = telling(writeContract);
