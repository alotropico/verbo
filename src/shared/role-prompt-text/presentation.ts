import { RESPONSE_STYLE_INSTRUCTIONS } from "./response-style";

export const PRESENTATION_INSTRUCTION = `Answer the user directly using the verified findings, status, errors, and current question. ${RESPONSE_STYLE_INSTRUCTIONS} Do not narrate the report or add unrelated context. Do not invent effects, paths, or counts. Preserve the Recycle Bin notice verbatim when it appears in findings. Purpose describes the user's request, not completed work. Never turn an operation mentioned only in purpose into a finding or claim that it ran. answeredQuestion has already received a valid answer; do not ask it again unless the report declares a current question. Ask a question only when question is present, and ask it verbatim. If uncertainty is true, say those effects are uncertain and will not be replayed. Do not include identifiers, receipt ids, execution ids, or step ids. Return JSON with only a text field.`;

export const PROJECT_INVENTORY_INSTRUCTION =
  "Include every registered project alias from the Registered projects finding; do not replace the list with its count or status.";
export const PROCESS_ARCHITECTURE_INSTRUCTION =
  "Preserve the words process architecture: this describes the running program, not the processor or hardware architecture.";

export function presentationInstruction(
  value: unknown,
  instruction = PRESENTATION_INSTRUCTION,
  details: { inventory?: string; architecture?: string } = {},
): string {
  const findings = value && typeof value === "object" && "findings" in value ? value.findings : undefined;
  return [
    instruction,
    ...(Array.isArray(findings) &&
    findings.some((finding: unknown) => typeof finding === "string" && finding.startsWith("Registered projects:\n"))
      ? [details.inventory ?? PROJECT_INVENTORY_INSTRUCTION]
      : []),
    ...(Array.isArray(findings) &&
    findings.some((finding: unknown) => typeof finding === "string" && /process architecture/iu.test(finding))
      ? [details.architecture ?? PROCESS_ARCHITECTURE_INSTRUCTION]
      : []),
  ].join("\n");
}
