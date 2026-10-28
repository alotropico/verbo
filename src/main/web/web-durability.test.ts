import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { openProfile } from "../../../../alo/src/profile/database";
import { createInvocationPolicy } from "../agents/policy";
import type { ActionContext } from "../capabilities/registry";
import { registryForDatabase } from "../capabilities/catalog";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { startPythonWebHost, pythonAvailable, type PythonWebHost } from "../test-support/web-host";

const rows = Array.from({ length: 8 }, (_, index) => ({
  title: `Result ${index + 1}`,
  url: `https://example.com/item-${index + 1}`,
  snippet: `Snippet ${index + 1}`,
  engine: "duckduckgo",
}));

describe.skipIf(!pythonAvailable)("durable paging and budgets across independent Alo processes (R-05/R-06 Gate 5)", () => {
  let host: PythonWebHost;
  let other: PythonWebHost | undefined;
  const databases: DatabaseSync[] = [];
  const profiles: string[] = [];

  beforeAll(async () => {
    host = await startPythonWebHost({ results: rows });
  }, 40_000);
  afterAll(async () => {
    await host?.stop();
  });
  afterEach(async () => {
    for (const database of databases.splice(0)) database.close();
    await other?.stop();
    other = undefined;
  });

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function fixture(invocationId: string) {
    const database = new DatabaseSync(":memory:");
    databases.push(database);
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Web',1,1)").run();
    const registry = registryForDatabase(database);
    const policy = createInvocationPolicy({
      id: invocationId,
      agentId: "commander",
      exposed: true,
      allowed: { modules: ["web"], actions: [] },
      discoverable: { modules: ["web"], actions: [] },
      forbidden: [],
    });
    const binding = (target: PythonWebHost = host, overrides: Record<string, unknown> = {}): NonNullable<ActionContext["webBinding"]> =>
      ({
        baseUrl: target.baseUrl,
        apiVersion: "1",
        serviceInstanceId: target.instanceId,
        tokenPath: target.tokenPath,
        settingsVersion: "abcdef0123456789abcdef",
        settings: { engines: ["duckduckgo"], timeoutMs: 4000 },
        ...overrides,
      }) as NonNullable<ActionContext["webBinding"]>;
    const invoke = (
      name: string,
      args: Record<string, unknown>,
      webBinding = binding(),
      signal?: AbortSignal,
    ): ReturnType<typeof registry.invoke> =>
      registry.invoke(name, args, { actor: "model", threadId: "thread", invocation: policy, webBinding, ...(signal ? { signal } : {}) });
    const profileFile = process.env.VERBO_ALO_PROFILE!;
    profiles.push(profileFile);
    const read = <T>(sql: string, ...params: string[]): T => {
      const handle = openProfile(profileFile);
      try {
        return handle.prepare(sql).get(...params) as T;
      } finally {
        handle.close();
      }
    };
    return { invoke, binding, read, profileFile };
  }

  it("concurrent independent child processes dispatch at most two searches and persist the counters and receipts", async () => {
    const { invoke, read } = fixture("inv-processes");
    const before = host.calls().length;
    const results = await Promise.all([0, 1, 2, 3].map(() => invoke("web.search", { query: "durable" })));
    // The service itself serves one search at a time, so a second concurrent dispatch may be answered "busy":
    // it was still dispatched and still consumed its reservation.
    const attempted = results.filter((result) => result.code !== "rate_limit_exceeded");
    expect(attempted.length).toBeLessThanOrEqual(2);
    expect(results.filter((result) => result.code === "rate_limit_exceeded")).toHaveLength(4 - attempted.length);
    expect(attempted.length).toBeGreaterThan(0);
    for (const result of attempted) expect(["success", "web_busy"]).toContain(result.status === "success" ? "success" : result.code);
    expect(host.calls().length - before).toBeLessThanOrEqual(attempted.length);
    expect(read<{ searches: number }>("SELECT searches FROM web_invocation_counters WHERE invocation_id=?", "inv-processes").searches).toBe(
      attempted.length,
    );
    // Alo's own receipt authority recorded every attempt, executed or rate-limited.
    expect(read<{ c: number }>("SELECT COUNT(*) AS c FROM command_receipts WHERE action_id='web.search'").c).toBe(4);
  }, 120_000);

  it("failed dispatches consume the allowance across processes", async () => {
    const { invoke, binding, read } = fixture("inv-failing");
    const dead = binding(host, { baseUrl: "http://127.0.0.1:9" });
    const codes: (string | undefined)[] = [];
    for (let index = 0; index < 3; index++) codes.push((await invoke("web.search", { query: "durable" }, dead)).code);
    expect(codes).toEqual(["web_service_offline", "web_service_offline", "rate_limit_exceeded"]);
    expect(read<{ searches: number }>("SELECT searches FROM web_invocation_counters WHERE invocation_id=?", "inv-failing").searches).toBe(
      2,
    );
  }, 120_000);

  it("fails closed with no network call when the budget storage is missing", async () => {
    const { invoke, profileFile } = fixture("inv-missing-storage");
    const handle = openProfile(profileFile);
    handle.exec("DROP TABLE web_invocation_counters");
    handle.close();
    const before = host.calls().length;
    const result = await invoke("web.search", { query: "durable" });
    expect(result).toMatchObject({ status: "error", code: "web_storage_unavailable" });
    expect(host.calls().length).toBe(before);
  }, 60_000);

  it("fails closed with no network call when the profile is locked", async () => {
    const { invoke, profileFile } = fixture("inv-locked");
    const before = host.calls().length;
    const holder = new DatabaseSync(profileFile);
    holder.exec("PRAGMA busy_timeout=1000; BEGIN IMMEDIATE");
    try {
      const result = await invoke("web.search", { query: "durable" });
      expect(result.status).toBe("error");
      expect(["web_storage_unavailable", "alo_unavailable"]).toContain(result.code);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    expect(host.calls().length).toBe(before);
    // Positive control with the same binding once the lock is released.
    expect((await invoke("web.search", { query: "durable" })).status).toBe("success");
  }, 90_000);

  it("a cursor can be used by only one of several concurrent processes and a restarted service is denied through the bridge", async () => {
    const { invoke, binding } = fixture("inv-cursor");
    const search = await invoke("web.search", { query: "durable", pageSize: 1 });
    const cursor = (search.data as { nextCursor: string }).nextCursor;
    const outcomes = await Promise.all([0, 1, 2].map(() => invoke("web.next", { cursor })));
    expect(outcomes.filter((outcome) => outcome.status === "success")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.code === "invalid_cursor")).toHaveLength(2);
    const rotated = (outcomes.find((outcome) => outcome.status === "success")!.data as { nextCursor: string }).nextCursor;
    other = await startPythonWebHost({ results: rows });
    expect(other.instanceId).not.toBe(host.instanceId);
    // The restarted/replaced service (new instance) cannot continue the old cursor, and the cursor is not consumed.
    expect(await invoke("web.next", { cursor: rotated }, binding(other))).toMatchObject({
      status: "error",
      code: "restarted_service_cursor",
    });
    expect(await invoke("web.next", { cursor: rotated }, binding(host))).toMatchObject({ status: "success" });
  }, 120_000);

  it("a cancelled request returns a cancelled result and never leaves an uncounted dispatch", async () => {
    const { invoke, read } = fixture("inv-cancel");
    const before = host.calls().length;
    const controller = new AbortController();
    const pending = invoke("web.search", { query: "durable" }, undefined, controller.signal);
    setTimeout(() => controller.abort(), 150);
    const result = await pending;
    expect(["cancelled", "success"]).toContain(result.status);
    const dispatched = host.calls().length - before;
    const counted =
      read<{ searches: number } | undefined>("SELECT searches FROM web_invocation_counters WHERE invocation_id=?", "inv-cancel")
        ?.searches ?? 0;
    // Whatever reached the service was reserved first (cancellation after dispatch is covered in Alo's domain suite).
    expect(counted).toBeGreaterThanOrEqual(dispatched);
  }, 60_000);
});
