import { describe, expect, it, vi } from "vitest";
import { UpdatePhase } from "../../shared/updates";
import { createUpdateController, type UpdateDriver } from "./controller";
import { updateUnavailableReason } from "./eligibility";
import { createApplicationExitGate } from "../runtime/application-exit";

function fixture(): { driver: UpdateDriver; progress: (value: number) => void; error: (value: unknown) => void } {
  let progress: (value: number) => void = () => {},
    error: (value: unknown) => void = () => {};
  return {
    driver: {
      check: vi.fn(async () => ({ available: true, version: "1.1.0" })),
      download: vi.fn(async () => {}),
      install: vi.fn(),
      progress: (receive) => {
        progress = receive;
        return () => {};
      },
      errors: (receive) => {
        error = receive;
        return () => {};
      },
    },
    progress: (value) => progress(value),
    error: (value) => error(value),
  };
}
describe("application updates", () => {
  it("requires a checked update, verified download and explicit install, and waits for app shutdown", async () => {
    const f = fixture(),
      sequence: string[] = [];
    f.driver.download = vi.fn(async () => {
      sequence.push("download");
    });
    f.driver.install = vi.fn(() => {
      sequence.push("install");
    });
    const controller = createUpdateController({
      version: "1.0.0",
      driver: f.driver,
      beforeInstall: async () => {
        await Promise.resolve();
        sequence.push("shutdown");
      },
    });
    await controller.act("install");
    await controller.act("download");
    expect(sequence).toEqual([]);
    expect((await controller.act("check")).phase).toBe(UpdatePhase.Available);
    expect(f.driver.download).not.toHaveBeenCalled();
    expect((await controller.act("download")).canInstall).toBe(true);
    expect(f.driver.install).not.toHaveBeenCalled();
    await controller.act("install");
    await controller.act("install");
    expect(sequence).toEqual(["download", "shutdown", "install"]);
  });
  it("does not install an unverifiable download or trust a late progress event", async () => {
    const f = fixture();
    f.driver.download = vi.fn(async () => {
      f.progress(25);
      throw Object.assign(new Error("untrusted path and URL"), { code: "ERR_UPDATER_INVALID_SIGNATURE" });
    });
    const controller = createUpdateController({ version: "1.0.0", driver: f.driver });
    await controller.act("check");
    const failed = await controller.act("download");
    expect(failed).toMatchObject({
      phase: UpdatePhase.Error,
      canInstall: false,
      message: expect.stringContaining("could not be verified"),
    });
    expect(failed.message).not.toContain("untrusted path");
    f.progress(100);
    await controller.act("install");
    expect(f.driver.install).not.toHaveBeenCalled();
  });
  it("serializes requests and isolates detached renderer listeners", async () => {
    const f = fixture();
    let resolveCheck = (): void => {};
    f.driver.check = vi.fn(
      () =>
        new Promise<{ available: boolean; version: string }>((done) => {
          resolveCheck = () => done({ available: true, version: "1.1.0" });
        }),
    );
    const controller = createUpdateController({ version: "1.0.0", driver: f.driver });
    controller.subscribe(() => {
      throw new Error("renderer is gone");
    });
    const first = controller.act("check");
    await controller.act("check");
    await controller.act("download");
    expect(f.driver.check).toHaveBeenCalledTimes(1);
    expect(f.driver.download).not.toHaveBeenCalled();
    resolveCheck();
    expect((await first).phase).toBe(UpdatePhase.Available);
  });
  it("retains a verified update when active work blocks restart and can retry later", async () => {
    const f = fixture();
    let busy = true;
    const controller = createUpdateController({
      version: "1.0.0",
      driver: f.driver,
      beforeInstall: async () => {
        if (busy) throw new Error("Finish active chats.");
      },
    });
    await controller.act("check");
    await controller.act("download");
    expect(await controller.act("install")).toMatchObject({ phase: UpdatePhase.Ready, canInstall: true, message: "Finish active chats." });
    expect(f.driver.install).not.toHaveBeenCalled();
    busy = false;
    await controller.act("install");
    expect(f.driver.install).toHaveBeenCalledTimes(1);
  });
  it("requires installed Windows metadata, the intended provider and an explicit verified publisher", () => {
    const input = {
      platform: "win32" as const,
      packaged: true,
      isolated: false,
      portable: false,
      installed: true,
      metadata: "provider: github\nowner: alotropico\nrepo: verbo\npublisherName: 'CN=Fixture publisher'\n",
    };
    expect(updateUnavailableReason(input)).toBeUndefined();
    for (const changed of [
      { platform: "linux" as const },
      { packaged: false },
      { isolated: true },
      { portable: true },
      { installed: false },
      { metadata: "provider: github\nowner: alotropico\nrepo: verbo\n" },
      { metadata: input.metadata + "verifyUpdateCodeSignature: false\n" },
      { metadata: input.metadata.replace("alotropico", "invented") },
    ])
      expect(updateUnavailableReason({ ...input, ...changed })).toBeDefined();
  });
  it("blocks new turn admission once update shutdown begins", () => {
    const gate = createApplicationExitGate();
    gate.assertOpen();
    gate.begin();
    expect(() => gate.assertOpen()).toThrow("restarting");
  });
});
