/** Bounded checks for explicit lookup deliverables, not a general semantic answer verifier. */
export function missingLookupFields(request: string, reply: string): string[] {
  const missing: string[] = [];
  if (/\b(?:urls?|links?)\b/iu.test(request) && !/https?:\/\/[^\s<>]+/iu.test(reply)) missing.push("requested source URL");
  const counts: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  const count = request.match(
    /\b(one|two|three|four|five|six|seven|eight|nine|ten|[1-9]|10)\s+(?:(?:cli|terminal|shell)\s+)?commands?\b/iu,
  )?.[1];
  if (count) {
    const required = counts[count.toLowerCase()] ?? Number(count);
    const commands = new Set<string>();
    // Count explicit, distinct examples; semantic correctness still requires evidence from the lookup.
    const normalized = (value: string): string =>
      value
        .trim()
        .replace(/^\$\s*/u, "")
        .replace(/\s+/gu, " ");
    const withoutBlocks = reply.replace(/\r\n?/gu, "\n").replace(/```(?:[a-z0-9-]*)\n([\s\S]*?)```/giu, (_block, body: string) => {
      const lines = body
        .split("\n")
        .map(normalized)
        .filter((line) => line && !line.startsWith("#"));
      for (const line of lines) commands.add(line);
      return "";
    });
    for (const match of withoutBlocks.matchAll(/(?<!`)`([^`\n]+)`(?!`)/gu)) {
      const value = normalized(match[1]!);
      if (value && !/^https?:/iu.test(value)) commands.add(value);
    }
    if (commands.size < required) missing.push(`${required} distinct command examples`);
  }
  return missing;
}

export function lookupEvidenceLimitation(findings: readonly string[]): string | undefined {
  if (
    findings.some((finding) => finding.startsWith("Web sources:\n")) &&
    !findings.some((finding) => finding.startsWith("Page text of "))
  ) {
    return "Only search-result snippets were retrieved; the source pages were not read.";
  }
  return;
}
