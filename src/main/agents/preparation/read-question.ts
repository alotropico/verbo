import { z } from "zod";
import { actionResultSchema } from "../../../shared/action-contract";

export type ReadQuestion = { path: string; finishAfterAnswer: boolean };

/** An explicit read followed by a required boolean question establishes a dialogue phase, not another read. */
export function requestedReadQuestion(request: string): ReadQuestion | undefined {
  if (!/^use (?:the )?(?:registered )?(?:command )?files\.read\b/iu.test(request.trim())) return;
  const question = /\bthen ask me a (?:required|mandatory) (?:yes\/no|yes or no) question\b/iu.exec(request);
  if (!question) return;
  const before = request.slice(0, question.index);
  const paths = [...before.matchAll(/\b[a-z][\w-]*:\/[^\s`"<>?,;]+/giu)].map((match) => match[0]);
  const otherWork = paths.reduce((text, path) => text.replace(path, ""), before).replace(/\bfiles\.read\b/giu, "");
  if (
    paths.length !== 1 ||
    /\b[a-z]+\.[a-z][a-zA-Z]*\b/u.test(otherWork) ||
    /\b(?:write|save|create|copy|move|rename|delete|remove|open|launch|install|execute|send|publish|modify|update)\b/iu.test(otherWork)
  )
    return;
  const after = request.slice(question.index + question[0].length);
  const finishAfterAnswer =
    /\bafter i answer yes\b/iu.test(after) &&
    /\bfinish (?:the )?same request\b/iu.test(after) &&
    /\bwithout reading (?:the file|it) again\b/iu.test(after) &&
    !/\b[a-z]+\.[a-z][a-zA-Z]*\b/u.test(after) &&
    !/\b(?:write|save|create|copy|move|rename|delete|remove|open|launch|install|execute|send|publish|modify|update|search|list)\b/iu.test(
      after,
    );
  return { path: paths[0]!, finishAfterAnswer };
}

const completeRead = z.object({
  path: z.string(),
  mode: z.literal("text"),
  startLine: z.literal(1),
  truncated: z.literal(false),
  text: z.string(),
});
export function verifiesQuestionRead(path: string, value: unknown, storedReceiptId?: string): boolean {
  try {
    const checked = actionResultSchema.safeParse(typeof value === "string" ? JSON.parse(value) : value);
    if (!checked.success) return false;
    const result = checked.data;
    if (
      result.action !== "files.read" ||
      result.status !== "success" ||
      !(storedReceiptId ?? result.receiptId) ||
      result.code === "duplicate_feedback"
    )
      return false;
    if (storedReceiptId && result.receiptId && storedReceiptId !== result.receiptId) return false;
    const parsed = completeRead.safeParse(JSON.parse(result.detail ?? "{}"));
    return parsed.success && parsed.data.path === path;
  } catch {
    return false;
  }
}
