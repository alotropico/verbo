/** Shared rough budget estimate: about four characters per token for Latin text. */
export function estimateTokens(text: string): number {
  return estimateTokensFromLength(text.length);
}

export function estimateTokensFromLength(characters: number): number {
  return Math.ceil(characters / 4);
}
