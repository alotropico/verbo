import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aloCallSync } from "../alo/client";
import { openProfile } from "../../../../alo/src/profile/database";
import { COVERAGE_THREAD, createCaseEnv, type CaseEnv } from "./coverage-cases";

const envs: CaseEnv[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) await env.dispose();
});

const decide = (operationId: string, threadId: string, decision: "approve" | "deny" = "approve"): { status?: string; code?: string } => {
  try {
    return aloCallSync({
      method: "operations.decide",
      args: { operationId, decision },
      context: { actor: "ui", threadId, validatedThreadIds: [threadId] },
    }) as { status?: string; code?: string };
  } catch (error) {
    return { status: "error", code: String(error) };
  }
};

describe("approvals are bound to the exact operation and settle once (state matrix: approvals)", () => {
  it("rejects foreign-thread, duplicate, expired and post-cancel decisions with no effect; approval alone is not completion", async () => {
    const env = createCaseEnv("approval-state");
    envs.push(env);
    env.registerScope();
    const file = join(env.scopeDir, "draft.md");
    writeFileSync(file, "draft body");
    const request = async (find: string, replace: string): Promise<string> => {
      const pending = await env.invoke("files.edit", { path: "scope:/draft.md", mode: "replace", find, replace, expectedMatches: 1 });
      expect(pending.status).toBe("requires_confirmation");
      // The approval card decides through the owning thread, so the pending result must name it.
      expect(JSON.parse(pending.detail ?? "{}")).toEqual({ threadId: COVERAGE_THREAD });
      return pending.operationId!;
    };

    // Approval is bound to the requesting thread: a foreign thread cannot approve it.
    const first = await request("draft", "final");
    expect(decide(first, "foreign-thread").status).not.toBe("success");
    expect(readFileSync(file, "utf8")).toBe("draft body");
    // The owner approves once: exactly the reviewed change is applied.
    expect(decide(first, COVERAGE_THREAD).status).toBe("success");
    expect(readFileSync(file, "utf8")).toBe("final body");
    // A duplicate approval cannot apply it again, even after the file changes in between.
    writeFileSync(file, "draft body");
    expect(decide(first, COVERAGE_THREAD).status).not.toBe("success");
    expect(readFileSync(file, "utf8")).toBe("draft body");

    // A cancelled plan can no longer be approved.
    const cancelled = await request("draft", "cancelled");
    aloCallSync({
      method: "operations.cancel",
      args: { operationId: cancelled },
      context: { actor: "ui", threadId: COVERAGE_THREAD, validatedThreadIds: [COVERAGE_THREAD] },
    });
    expect(decide(cancelled, COVERAGE_THREAD).status).not.toBe("success");
    expect(readFileSync(file, "utf8")).toBe("draft body");

    // An expired plan is rejected.
    const expired = await request("draft", "expired");
    const profile = openProfile(process.env.VERBO_ALO_PROFILE!);
    profile.prepare("UPDATE operation_plans SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, expired);
    profile.close();
    expect(decide(expired, COVERAGE_THREAD).status).not.toBe("success");
    expect(readFileSync(file, "utf8")).toBe("draft body");

    // The pending request itself (before any decision) produced no effect and no completed receipt.
    const pending = await request("draft", "pending");
    expect(readFileSync(file, "utf8")).toBe("draft body");
    const receipts = openProfile(process.env.VERBO_ALO_PROFILE!);
    const completed = receipts.prepare("SELECT COUNT(*) AS c FROM operation_plans WHERE id = ? AND status = 'succeeded'").get(pending) as {
      c: number;
    };
    receipts.close();
    expect(completed.c).toBe(0);
    expect(existsSync(file)).toBe(true);
  }, 240_000);
});
