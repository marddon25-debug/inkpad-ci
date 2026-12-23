// Tokens launched here that stand on no list of this site (owner, 2026-12-23: the four from before $INKLAUNCH). Nothing else about
// them changes: their pages open by their address and they trade there, whoever holds one finds it in the Portfolio, and whoever
// launched one finds it among "Your launches".
const HIDDEN: ReadonlySet<string> = new Set([
  "0xd4f06e0bba99c5a8be3fc1019ac416507dd9759e", // TEST, 18 December 2026
  "0x432736fbde322595f8cbafa9ec4947ad96611d1b", // TEST, 18 December 2026
  "0x99c7a1c652ee73379b0292318603de5636187743", // launcher, 19 December 2026
  "0x27a9165a216545191ae86caaa7eb2fd9e51a3ca4", // launcher, 19 December 2026
]);
export const inkHidden = (address: string): boolean => HIDDEN.has(address.toLowerCase());

/** What a list shows of `rows`. `asked`: the address somebody looks for (lower case), who then finds that one as well. */
export const inkListed = <T extends { address: string }>(rows: readonly T[], asked = ""): T[] => rows.filter((r) => !inkHidden(r.address) || r.address.toLowerCase() === asked);
