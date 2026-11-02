import type { FileScopeRecord } from "../../shared/files";
import type { PendingQuestion } from "../../shared/workflows";
import { isSemanticVaultAlias } from "../files/routing-inventory";

export type TargetResolutionProvenance =
  | "explicit"
  | "alias"
  | "context"
  | "default"
  | "unique-kind";

export type WorkflowTargetSnapshot = Pick<
  FileScopeRecord,
  "id" | "path" | "kind" | "read" | "write"
> & {
  resolvedBy?: TargetResolutionProvenance;
};

export function resolveWorkflowTarget(input: {
  scopes: FileScopeRecord[];
  target: string | null;
  answer?: unknown;
  prior?: unknown;
  vault: boolean;
}): {
  scope?: FileScopeRecord;
  snapshot?: WorkflowTargetSnapshot;
  question?: PendingQuestion;
} {
  const binding = input.vault ? "vault" : "target";
  const candidates = input.scopes.filter(
    (scope) => !input.vault || scope.kind === "obsidian",
  );

  const question = (text: string): { question: PendingQuestion } => ({
    question: {
      text,
      required: true,
      expected: candidates.length
        ? { type: "enum", values: candidates.map((entry) => entry.alias) }
        : { type: "text", maxLength: 200 },
      binding,
    },
  });

  const prior = input.prior as WorkflowTargetSnapshot | undefined;

  // On resume without a fresh explicit answer: strictly revalidate retained target ID and permissions
  if (prior && typeof input.answer !== "string") {
    const scope = candidates.find((entry) => entry.id === prior.id);
    if (!scope) {
      return question(
        `Choose the ${input.vault ? "vault" : "folder"} explicitly. No available target matches the retained selection.`,
      );
    }
    const snapshot: WorkflowTargetSnapshot = {
      id: scope.id,
      path: scope.path,
      kind: scope.kind,
      read: scope.read,
      write: scope.write,
      ...(prior.resolvedBy ? { resolvedBy: prior.resolvedBy } : {}),
    };
    if (
      (["id", "path", "kind", "read", "write"] as const).some(
        (key) => prior[key] !== snapshot[key],
      )
    ) {
      return question(
        "The selected target's identity or permissions changed. Choose it explicitly again before continuing.",
      );
    }
    return { scope, snapshot };
  }

  const hint = typeof input.answer === "string" ? input.answer : input.target;
  if (!input.vault && !hint) return {};

  let scope: FileScopeRecord | undefined;
  let resolvedBy: TargetResolutionProvenance | undefined;
  if (hint) {
    const text = hint.trim().toLowerCase().replace(/:$/u, "");
    const matching = candidates.filter(
      (entry) =>
        entry.id.toLowerCase() === text ||
        entry.aliases.some((alias) => alias.toLowerCase() === text),
    );
    if (matching.length > 1) {
      return question(
        `The ${input.vault ? "vault" : "folder"} name '${hint}' is ambiguous. Choose between: ${matching.map((e) => e.alias).join(", ")}.`,
      );
    }
    if (matching.length === 1) {
      scope = matching[0];
      resolvedBy =
        scope && scope.id.toLowerCase() === text ? "explicit" : "alias";
    } else if (isSemanticVaultAlias(text)) {
      const vaults = candidates.filter((entry) => entry.kind === "obsidian");
      if (vaults.length > 1) {
        return question(
          `Which vault should I use: ${vaults.map((e) => e.alias).join(", ")}?`,
        );
      }
      scope = vaults[0];
      if (scope) resolvedBy = "unique-kind";
    }
  } else if (candidates.length === 1) {
    scope = candidates[0];
    resolvedBy = "unique-kind";
  }

  if (!scope) {
    return question(
      `Choose the ${input.vault ? "vault" : "folder"} explicitly. No available target matches the retained selection.`,
    );
  }

  const snapshot: WorkflowTargetSnapshot = {
    id: scope.id,
    path: scope.path,
    kind: scope.kind,
    read: scope.read,
    write: scope.write,
    ...(resolvedBy ? { resolvedBy } : {}),
  };
  return { scope, snapshot };
}
