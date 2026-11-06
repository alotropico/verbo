/** Retrieval cues, not a date rewrite or a jurisdiction inference. Local scope still takes precedence. */
export function requiresCurrentInformation(request: string): boolean {
  return /\b(?:latest|current(?:ly)?|today|tonight|right now|live (?:results|scores)|how (?:are|is) .{0,80}(?:elections?|midterms?|markets?|stocks?|weather).{0,30}(?:going|doing)|election results|midterm elections|ultimas noticias|resultados actuales|resultados ao vivo)\b/iu.test(
    request,
  );
}
