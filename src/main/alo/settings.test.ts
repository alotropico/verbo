import { expect, it, vi } from "vitest";
import { aloData, createAloRootStore } from "./data-client";
import { readCommandSettingsSnapshot } from "./registry";
import { createSettingsClient } from "./settings";

it("reads stored Applications without requesting project scopes or scanning disk", async () => {
  const call = vi.fn<typeof import("./client").aloCall>().mockResolvedValue({ applications: [], projects: [{ id: "unused" }], projectImport: { enabled: false, applicationIds: [] } });
  const result = await createSettingsClient(call).entities("software");
  expect(result).toEqual({ applications: [], projects: [], projectImport: { enabled: false, applicationIds: [] } });
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0][0].method).toBe("settings.entities.read");
});

it("orders writes and whole entity snapshots without blocking the event loop", async () => {
  let release!: (value: unknown) => void;
  const call = vi
    .fn<typeof import("./client").aloCall>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValueOnce({ projects: [], applications: [] })
    .mockResolvedValueOnce({ scopes: [] })
    .mockResolvedValueOnce({ ok: true });
  const client = createSettingsClient(call);
  const first = client.save("settings.save", { aliases: ["first"] });
  const snapshot = client.entities();
  const second = client.save("settings.save", { aliases: ["second"] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(call).toHaveBeenCalledTimes(1);
  release({ ok: true });
  await Promise.all([first, snapshot, second]);
  expect(call.mock.calls.map(([input]) => input.method)).toEqual([
    "settings.save",
    "settings.entities.read",
    "settings.scopes.read",
    "settings.save",
  ]);
  expect(call.mock.calls.map(([input]) => input.context)).toEqual(
    Array.from({ length: 4 }, () => ({ actor: "ui", threadId: "alo-settings" })),
  );
  expect(call.mock.calls.every(([, signal]) => signal instanceof AbortSignal)).toBe(true);
});

it("keeps failures visible and allows subsequent saves and reset to proceed", async () => {
  const call = vi
    .fn<typeof import("./client").aloCall>()
    .mockRejectedValueOnce(new Error("Owner unavailable"))
    .mockResolvedValueOnce({ status: "error", summary: "Invalid setting" })
    .mockResolvedValueOnce({ ok: false, code: "conflict", summary: "Alias already used" })
    .mockResolvedValueOnce(undefined);
  const client = createSettingsClient(call);
  await expect(client.save("settings.save", {})).rejects.toThrow("Owner unavailable");
  await expect(client.save("settings.save", {})).rejects.toThrow("Invalid setting");
  await expect(client.save("settings.save", {})).resolves.toMatchObject({ ok: false, code: "conflict" });
  await expect(client.reset("environment.platform")).resolves.toBeUndefined();
  expect(call.mock.calls.at(-1)?.[0]).toMatchObject({ method: "settings.reset", args: { nodeId: "environment.platform" } });
});

it("retains command schema validation and recovers after an invalid snapshot", async () => {
  const call = vi
    .fn<typeof import("./client").aloCall>()
    .mockResolvedValueOnce({ nodes: "invalid" })
    .mockResolvedValueOnce({ metadata: [], nodes: [], defaults: [], entries: [] });
  const client = createSettingsClient(call);
  await expect(client.commands()).rejects.toThrow();
  await expect(client.commands()).resolves.toEqual({ metadata: [], nodes: [], defaults: [], entries: [] });
});

it("persists rapid native owner writes in order and reads the same command snapshot", async () => {
  const client = createSettingsClient();
  const first = client.save("settings.save", { nodeId: "environment.platform", version: 1, aliases: ["first-alias"] });
  const second = client.save("settings.save", { nodeId: "environment.platform", version: 1, aliases: ["latest-alias"] });
  const read = client.commands();
  expect((await first).ok).toBe(true);
  expect((await second).ok).toBe(true);
  const snapshot = await read;
  expect(snapshot).toEqual(readCommandSettingsSnapshot());
  expect(snapshot.nodes.find((node) => node.id === "environment.platform")?.aliases).toEqual(["latest-alias"]);
  await client.reset("environment.platform");
  const reset = await createSettingsClient().commands();
  expect(reset.nodes.find((node) => node.id === "environment.platform")?.aliases).toEqual(
    reset.defaults.find((node) => node.id === "environment.platform")?.aliases,
  );
}, 15000);

it("preserves durable project preferences and scope-derived write access", async () => {
  const added = createAloRootStore("registered_projects").add("settings-fixture", process.cwd());
  expect(added.ok).toBe(true);
  if (!added.ok) throw new Error(added.summary);
  expect(
    aloData<{ ok: boolean }>("settings.scopes.apply", {
      removeIds: [],
      updates: [],
      additions: [
        {
          alias: "settings-scope",
          path: process.cwd(),
          read: true,
          write: true,
          defaultSave: false,
        },
      ],
    }).ok,
  ).toBe(true);
  const client = createSettingsClient();
  expect(
    (
      await client.save("settings.project-preferences.save", {
        id: added.root.id,
        name: "Durable name",
        aliases: ["extra-alias"],
        enabled: true,
        defaultApplicationId: null,
        favoriteApplicationIds: [],
      })
    ).ok,
  ).toBe(true);
  const reopened = await createSettingsClient().entities();
  expect(reopened.projects.find((project) => project.id === added.root.id)).toMatchObject({ name: "Durable name", write: true });
}, 15000);

it("keeps application and import writes validated and durable through the async boundary", async () => {
  const client = createSettingsClient();
  expect(
    (
      await client.save("settings.applications.save", {
        name: "Async fixture",
        aliases: ["async-fixture"],
        executable: process.execPath,
        enabled: true,
        supportedTargets: ["folder"],
        supportedPlatforms: ["win32"],
        cwdPolicy: "project",
        launchArguments: [{ target: "path" }],
      })
    ).ok,
  ).toBe(true);
  const application = (await client.entities()).applications[0];
  expect(application.name).toBe("Async fixture");
  expect((await client.save("settings.project-import.save", { enabled: true, applicationIds: [application.id] })).ok).toBe(true);
  expect((await createSettingsClient().entities()).projectImport).toEqual({ enabled: true, applicationIds: [application.id] });
  expect((await client.save("settings.save", { nodeId: "environment.platform", version: 1, aliases: ["duplicate", "duplicate"] })).ok).toBe(
    false,
  );
  expect((await client.save("settings.applications.remove", { id: application.id })).ok).toBe(true);
  expect((await createSettingsClient().entities()).applications).toEqual([]);
}, 15000);
