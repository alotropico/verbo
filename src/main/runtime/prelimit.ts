export const PRELIMIT_SUMMARY =
  "Execution stopped before its hard limit. Verified work is retained; overall task completion was not established.";
export class PrelimitStop extends Error {
  readonly code = "prelimit_closed";
  constructor() {
    super(PRELIMIT_SUMMARY);
    this.name = "PrelimitStop";
  }
}

export function prelimitReached(input: {
  inferences: number;
  tools: number;
  remainingMs: number;
  rounds: number;
  toolRequests: number;
}): boolean {
  return input.inferences >= 14 || input.tools >= 18 || input.remainingMs <= 180_000 || input.rounds >= 31 || input.toolRequests >= 18;
}
