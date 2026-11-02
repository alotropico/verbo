import { RESPONSE_STYLE_INSTRUCTIONS } from "./response-style";

export const PRESENTATION_INSTRUCTION =
  `Answer the user directly using the verified findings, status, errors, and current question. ${RESPONSE_STYLE_INSTRUCTIONS} Do not narrate the report or add unrelated context. Do not invent effects, paths, or counts. Preserve the Recycle Bin notice verbatim when it appears in findings. Purpose describes the user's request, not completed work. Never turn an operation mentioned only in purpose into a finding or claim that it ran. answeredQuestion has already received a valid answer; do not ask it again unless the report declares a current question. Ask a question only when question is present, and ask it verbatim. If uncertainty is true, say those effects are uncertain and will not be replayed. Do not include identifiers, receipt ids, execution ids, or step ids. Return JSON with only a text field.`;

export function presentationInstruction(value: unknown): string {
  const findings = value && typeof value === "object" && "findings" in value ? value.findings : undefined;
  return Array.isArray(findings) && findings.some((finding: unknown) => typeof finding === "string" && finding.startsWith("Registered projects:\n"))
    ? `${PRESENTATION_INSTRUCTION}\nInclude every registered project alias from the Registered projects finding; do not replace the list with its count or status.`
    : PRESENTATION_INSTRUCTION;
}
