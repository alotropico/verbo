import type { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it, vi } from "vitest";
import { aloDataAsync } from "../alo/data-client";
import { settingsClient } from "../alo/settings";
import { buildActionsOverview } from "./overview";

vi.mock("../alo/data-client", () => ({ aloDataAsync: vi.fn() }));
vi.mock("../alo/settings", () => ({ settingsClient: { commands: vi.fn() } }));

const database = {} as DatabaseSync;
const history = [{ actionId: "files.read", actor: "ui", status: "success", summary: "Read", createdAt: 1 }];
const hosts = [{ id: "host", alias: "repo", path: "C:/repo" }];
const projects = [{ id: "project", alias: "project", path: "C:/project" }];

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(settingsClient.commands).mockResolvedValue({
    metadata: [], defaults: [],
    nodes: [{ id: "files", description: "Files", aliases: [] }, { id: "files.read", description: "Read files", aliases: [] }],
    entries: [{ id: "files.read", kind: "read", approval: "none" }],
  });
});

it("loads only the 12 displayed recent actions without constructing catalogues or reading roots", async () => {
  vi.mocked(aloDataAsync).mockResolvedValueOnce(history);
  const result = await buildActionsOverview(database, "history");
  expect(result.history).toEqual(history);
  expect(settingsClient.commands).not.toHaveBeenCalled();
  expect(aloDataAsync).toHaveBeenCalledExactlyOnceWith("history.read", { limit: 12 });
  expect(result).toMatchObject({ catalog: [], projects: [], agsHosts: [], agsCheckConfigured: false, agsCheckPath: null });
});

it("loads AGS registrations and executable configuration without unrelated data", async () => {
  vi.mocked(aloDataAsync).mockResolvedValueOnce(hosts).mockResolvedValueOnce({ configured: true, path: "C:/ags.exe", identity: "fixture" });
  const result = await buildActionsOverview(database, "ags");
  expect(settingsClient.commands).not.toHaveBeenCalled();
  expect(vi.mocked(aloDataAsync).mock.calls.map(([method]) => method)).toEqual(["settings.ags-hosts.list", "settings.ags-check.read"]);
  expect(result).toMatchObject({ catalog: [], history: [], projects: [], agsHosts: hosts, agsCheckConfigured: true, agsCheckPath: "C:/ags.exe" });
});

it("preserves the full default overview including catalogue approval details", async () => {
  vi.mocked(aloDataAsync).mockResolvedValueOnce(history).mockResolvedValueOnce(projects).mockResolvedValueOnce(hosts)
    .mockResolvedValueOnce({ configured: true, path: "C:/ags.exe", identity: "fixture" });
  const result = await buildActionsOverview(database);
  expect(settingsClient.commands).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ history, projects, agsHosts: hosts, agsCheckConfigured: true });
  expect(result.catalog).toEqual([
    { id: "files", description: "Files", kind: "category" },
    { id: "files.read", description: "Read files", kind: "read", approval: "none" },
  ]);
  expect(aloDataAsync).toHaveBeenCalledTimes(4);
});
