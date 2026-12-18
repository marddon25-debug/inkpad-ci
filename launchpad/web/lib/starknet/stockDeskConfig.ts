// The deployed UniStockDesk + its stocks (lib/generated/starknet-stock-desk.json; empty until the owner deploys).
import cfg from "@/lib/generated/starknet-stock-desk.json";
import type { DeskConfig } from "./stockDesk";

export const STOCK_DESK: DeskConfig | null = (cfg as { desk?: string }).desk ? (cfg as unknown as DeskConfig) : null;
