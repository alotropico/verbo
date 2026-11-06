import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionResult } from "../../shared/action-contract";
import type { ProjectProcessRequest } from "../../shared/project-process";
import { createProjectProcessOwner } from "./project-process-owner";

const owners: ReturnType<typeof createProjectProcessOwner>[] = [];
afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.shutdown();
});
function fixture(ownTree?: (pid: number) => () => void): {
  root: string;
  owner: ReturnType<typeof createProjectProcessOwner>;
  input: ProjectProcessRequest;
  execute: (value?: ProjectProcessRequest) => Promise<ActionResult>;
} {
  const root = mkdtempSync(join(tmpdir(), "verbo-process-owner-"));
  mkdirSync(join(root, "state"));
  writeFileSync(
    join(root, "dev.cjs"),
    "require('node:fs').writeFileSync('started','once'); console.log('x'.repeat(10000)); setInterval(()=>{},1000);",
  );
  const owner = createProjectProcessOwner({ directory: join(root, "state"), ...(ownTree ? { ownTree } : {}) });
  owners.push(owner);
  const input: ProjectProcessRequest = {
    phase: "prepare",
    project: { id: "project", alias: "fixture", path: root },
    configured: [{ name: "dev", executable: resolve("resources/alo/node.exe"), argv: ["dev.cjs"] }],
    action: "start",
    script: "dev",
    threadId: "thread",
    receiptId: "start-1",
  };
  const execute = async (value = input): Promise<ActionResult> => {
    const plan = (await owner.request({ ...value, phase: "prepare" })) as { snapshot: { fingerprint: string } };
    return owner.request({ ...value, phase: "execute", snapshot: plan.snapshot.fingerprint }) as Promise<ActionResult>;
  };
  return { root, owner, input, execute };
}
describe("durable configured process ownership", () => {
  it("cleans only stale owner tokens and decodes split UTF-8 output before persistence", async () => {
    const f = fixture();
    writeFileSync(
      join(f.root, "dev.cjs"),
      "process.stdout.write(Buffer.from([0xe2])); setTimeout(()=>process.stdout.write(Buffer.from([0x82,0xac])),25); setInterval(()=>{},1000)",
    );
    const started = await f.execute();
    const status = { ...f.input, action: "status" as const, script: undefined, handleId: (started.data as { handleId: string }).handleId };
    await vi.waitFor(async () => expect((await f.execute(status)).data).toMatchObject({ stdout: "€" }));
    const other = mkdtempSync(join(tmpdir(), "verbo-stale-owner-token-"));
    const stale = join(other, "process-owner-00000000-0000-4000-8000-000000000001.token");
    writeFileSync(stale, "stale");
    writeFileSync(join(other, "unrelated.token"), "keep");
    const owner = createProjectProcessOwner({ directory: other });
    owners.push(owner);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(other, "unrelated.token"))).toBe(true);
  });
  it("counts concurrent admitted starts before dispatch and retains reviewable resolved commands", async () => {
    const f = fixture();
    const configured = Array.from({ length: 9 }, (_, index) => ({ ...f.input.configured[0]!, name: `dev-${index}` }));
    const plan = await f.owner.request({ ...f.input, configured, script: "dev-0" });
    expect(plan).toMatchObject({ details: expect.stringContaining("dev.cjs") });
    const details = JSON.parse((plan as { details: string }).details);
    expect(details).toMatchObject({ cwd: f.root, executable: expect.stringMatching(/node\.exe$/iu), argv: ["dev.cjs"] });
    const results = await Promise.all(
      configured.map((script, index) => f.execute({ ...f.input, configured, script: script.name, receiptId: `limit-${index}` })),
    );
    expect(results.filter((result) => result.status === "success")).toHaveLength(8);
    expect(results.filter((result) => result.code === "process_limit")).toHaveLength(1);
  });
  it("retains an uncertain effect and never relaunches its receipt when ownership attachment fails", async () => {
    const f = fixture(() => {
      throw new Error("fixture ownership attachment failed");
    });
    const started = await f.execute();
    expect(started).toMatchObject({ status: "partial", code: "effect_uncertain", data: { handleId: expect.any(String) } });
    const replay = await f.execute();
    expect(replay).toMatchObject({ status: "partial", code: "effect_uncertain", data: { handleId: expect.any(String) } });
    expect((replay.data as { handleId: string }).handleId).toBe((started.data as { handleId: string }).handleId);
    expect(await f.execute({ ...f.input, receiptId: "new-uncertain-retry" })).toMatchObject({ code: "process_already_running" });
  });
  it("prepares without effects, starts once, bounds output, and stops only its returned handle", async () => {
    const f = fixture();
    const plan = await f.owner.request(f.input);
    expect(plan).toMatchObject({ automatic: false });
    expect(existsSync(join(f.root, "started"))).toBe(false);
    expect(await f.owner.request({ ...f.input, phase: "execute" })).toMatchObject({ status: "denied", code: "process_plan_changed" });
    const started = await f.execute();
    expect(started.status).toBe("success");
    const data = started.data as { handleId: string; pid: number };
    await vi.waitFor(() => expect(existsSync(join(f.root, "started"))).toBe(true));
    expect((await f.execute()).data).toMatchObject({ handleId: data.handleId });
    const status = { ...f.input, action: "status" as const, script: undefined, handleId: data.handleId };
    await vi.waitFor(async () => {
      const result = await f.execute(status);
      expect((result.data as { stdout: string }).stdout.length).toBe(3200);
    });
    expect(await f.execute({ ...f.input, receiptId: "another-start" })).toMatchObject({ code: "process_already_running" });
    expect(await f.owner.request({ ...status, threadId: "another-chat" })).toMatchObject({ status: "denied" });
    const stopped = await f.execute({ ...status, action: "stop", receiptId: "stop-1" });
    expect(stopped.data).toMatchObject({ state: "stopped", handleId: data.handleId });
    expect((await f.execute({ ...status, action: "stop", receiptId: "stop-2" })).data).toMatchObject({ state: "stopped" });
  });
  it("rejects unknown scripts, shell/eval arguments, traversal, and changes after approval", async () => {
    const f = fixture();
    for (const changed of [
      { script: "install" },
      { configured: [{ ...f.input.configured[0]!, argv: ["-e", "arbitrary()"] }] },
      { configured: [{ ...f.input.configured[0]!, argv: ["../outside.js"] }] },
      { configured: [{ ...f.input.configured[0]!, argv: ["dev.cjs", ">marker"] }] },
    ])
      expect(await f.owner.request({ ...f.input, ...changed })).toMatchObject({ status: "denied" });
    const plan = (await f.owner.request(f.input)) as { snapshot: { fingerprint: string } };
    writeFileSync(join(f.root, "dev.cjs"), "setInterval(()=>{},2000)");
    expect(await f.owner.request({ ...f.input, phase: "execute", snapshot: plan.snapshot.fingerprint })).toMatchObject({
      code: "process_plan_changed",
    });
    expect(existsSync(join(f.root, "started"))).toBe(false);
  });
  it("never adopts or terminates a persisted PID after restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "verbo-process-restart-"));
    const initial = createProjectProcessOwner({ directory: root });
    await initial.shutdown();
    const db = new DatabaseSync(join(root, "project-processes.sqlite"));
    const handle = "00000000-0000-4000-8000-000000000001";
    db.prepare("INSERT INTO runs(handle,project,script,thread,receipt,pid,state) VALUES(?,?,?,?,?,?,'running')").run(
      handle,
      "project",
      "dev",
      "thread",
      "old",
      process.pid,
    );
    db.close();
    const owner = createProjectProcessOwner({ directory: root });
    owners.push(owner);
    const input = {
      phase: "prepare",
      project: { id: "project", alias: "fixture", path: root },
      configured: [],
      action: "stop",
      handleId: handle,
      threadId: "thread",
      receiptId: "stop",
    };
    const plan = (await owner.request(input)) as { snapshot: { fingerprint: string } };
    expect(await owner.request({ ...input, phase: "execute", snapshot: plan.snapshot.fingerprint })).toMatchObject({
      status: "partial",
      code: "owner_restarted",
      data: { state: "interrupted", pid: process.pid },
    });
  });
  it("authenticates the local boundary and repeats its unpredictable identity", async () => {
    const f = fixture(),
      binding = await f.owner.binding();
    expect((await fetch(`${binding.baseUrl}/process`, { method: "POST", body: "{}" })).status).toBe(403);
  });
  it("stops its child and descendants during shutdown without adopting unrelated processes", async () => {
    const f = fixture();
    writeFileSync(join(f.root, "descendant.cjs"), "setInterval(()=>{},1000)");
    writeFileSync(
      join(f.root, "dev.cjs"),
      "const c=require('node:child_process').spawn(process.execPath,['descendant.cjs'],{stdio:'ignore',windowsHide:true}); require('node:fs').writeFileSync('descendant.pid',String(c.pid)); setInterval(()=>{},1000)",
    );
    const start = await f.execute();
    expect(start.status).toBe("success");
    let descendant = 0;
    await vi.waitFor(() => {
      descendant = Number(readFileSync(join(f.root, "descendant.pid"), "utf8"));
      expect(descendant).toBeGreaterThan(0);
    });
    await f.owner.shutdown();
    owners.splice(owners.indexOf(f.owner), 1);
    await vi.waitFor(() => expect(() => process.kill(descendant, 0)).toThrow());
    expect(process.kill(process.pid, 0)).toBe(true);
  });
  it("waits for an admitted in-flight launch before closing ownership", async () => {
    const f = fixture();
    const plan = (await f.owner.request(f.input)) as { snapshot: { fingerprint: string } };
    const launching = f.owner.request({ ...f.input, phase: "execute", snapshot: plan.snapshot.fingerprint });
    await f.owner.shutdown();
    owners.splice(owners.indexOf(f.owner), 1);
    const result = (await launching) as ActionResult;
    expect(result.status).toBe("success");
    const pid = (result.data as { pid: number }).pid;
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
