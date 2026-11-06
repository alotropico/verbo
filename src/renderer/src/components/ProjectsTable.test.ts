import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectSettings, RegisteredApplication } from "@shared/application-registration";
import { SettingsSession } from "../runtime/settings-session";
import { SettingsSessionContext } from "../hooks/settings-session-context";
import { ConfirmationContext } from "./confirmation-context";
import { ProjectsTable } from "./ProjectsTable";

type Captured = Record<string, unknown> & {
  "aria-label"?: string;
  data?: { value: string; label: string; disabled?: boolean }[];
  onChange?: (event: unknown) => void;
};
const captured = vi.hoisted(() => ({
  switches: new Map<string, Record<string, unknown>>(),
  selects: new Map<string, Record<string, unknown>>(),
}));
vi.mock("@mantine/core", async (original) => {
  const actual = await original<typeof import("@mantine/core")>();
  return {
    ...actual,
    Switch: (props: Captured) => {
      captured.switches.set(String(props["aria-label"]), props);
      return null;
    },
    Select: (props: Captured) => {
      captured.selects.set(String(props["aria-label"]), props);
      return null;
    },
    MultiSelect: (props: Captured) => {
      captured.selects.set(String(props["aria-label"]), props);
      return null;
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  captured.switches.clear();
  captured.selects.clear();
});

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const app = (n: number, patch: Partial<RegisteredApplication> = {}): RegisteredApplication =>
  ({ id: uuid(n), name: `App ${n}`, aliases: [`app${n}`], enabled: true, supportedTargets: ["folder"], ...patch }) as RegisteredApplication;
const project = (n: number, patch: Partial<ProjectSettings> = {}): ProjectSettings =>
  ({
    id: uuid(100 + n),
    alias: `proj${n}`,
    path: `C:\\work\\project ${n}`,
    name: `Project ${n}`,
    aliases: [`proj${n}`],
    enabled: true,
    defaultApplicationId: null,
    favoriteApplicationIds: [],
    write: false,
    ...patch,
  }) as ProjectSettings;

function render(session: SettingsSession, projects: ProjectSettings[], applications: RegisteredApplication[], reload = vi.fn()): string {
  return renderToStaticMarkup(
    createElement(
      MantineProvider,
      {},
      createElement(
        SettingsSessionContext,
        { value: session },
        createElement(ConfirmationContext, { value: async () => true }, createElement(ProjectsTable, { projects, applications, reload })),
      ),
    ),
  );
}

describe("ProjectsTable", () => {
  it("renders one table with a labelled row per project and path as plain text", () => {
    const projects = [project(1), project(2), project(3)];
    const markup = render(new SettingsSession(), projects, [app(1), app(2)]);
    expect(markup.match(/<table/g)).toHaveLength(1);
    expect(markup.match(/<tbody/g)).toHaveLength(1);
    const body = markup.slice(markup.indexOf("<tbody"));
    expect(body.match(/<tr/g)).toHaveLength(6);
    expect(markup).not.toMatch(/<button[^>]*aria-expanded/);
    for (const p of projects) {
      const identity = `${p.name} (${p.alias})`;
      expect(markup).toContain(`aria-label="Display name for ${identity}"`);
      expect(markup).toContain(`aria-label="Additional aliases for ${identity}"`);
      expect(markup).toContain(`aria-label="Remove project ${identity}"`);
      for (const label of [`Available for opening: ${identity}`, `Write access: ${identity}`])
        expect(captured.switches.has(label)).toBe(true);
      for (const label of [`Default application for ${identity}`, `Favorite applications for ${identity}`])
        expect(captured.selects.has(label)).toBe(true);
      expect(markup).toContain(p.path);
      expect(markup).not.toContain(`value="${p.path}"`);
    }
  });

  it("keeps an unavailable referenced application visible and disabled", () => {
    const apps = [app(1), app(2, { enabled: false })];
    const p = project(1, { defaultApplicationId: uuid(2), favoriteApplicationIds: [uuid(1), uuid(2)] });
    render(new SettingsSession(), [p], apps);
    const label = `Default application for ${p.name} (${p.alias})`;
    expect(captured.selects.get(label)?.data).toEqual([
      { value: uuid(1), label: "App 1" },
      { value: uuid(2), label: "App 2 (unavailable)", disabled: true },
    ]);
    expect((captured.selects.get(`Favorite applications for ${p.name} (${p.alias})`)?.data as unknown[]).length).toBe(2);
  });

  it("reports a failed write change without reloading, and reloads on success", async () => {
    const session = new SettingsSession();
    const reload = vi.fn();
    const a = project(1),
      b = project(2);
    const label = `Write access: ${a.name} (${a.alias})`;
    const setWrite = vi.fn(async () => ({ ok: false as const, summary: "denied", code: "denied" }));
    vi.stubGlobal("window", { verbo: { projects: { setWrite } } });
    render(session, [a, b], [], reload);
    (captured.switches.get(label)?.onChange as ((event: unknown) => void) | undefined)?.({ currentTarget: { checked: true } });
    expect(setWrite).not.toHaveBeenCalled();
    await session.flush();
    await vi.waitFor(() => expect(session.cell(`project/${a.id}/error`, "").value).toBe("denied"));
    expect(reload).not.toHaveBeenCalled();
    expect(setWrite).toHaveBeenCalledWith({ id: a.id, write: true });
    expect(session.cell(`project/${b.id}/error`, "").value).toBe("");

    setWrite.mockResolvedValueOnce({ ok: true as never, summary: "saved", code: "" } as never);
    (captured.switches.get(label)?.onChange as ((event: unknown) => void) | undefined)?.({ currentTarget: { checked: true } });
    await session.flush();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("isolates row drafts across a reload that changes another row", () => {
    const session = new SettingsSession();
    const a = project(1),
      b = project(2);
    render(session, [a, b], []);
    const formKey = (p: ProjectSettings): string => `project/${p.id}/form`;
    const cellA = session.cell<{ values: Record<string, unknown> }>(formKey(a), () => ({ values: {} }));
    cellA.set((previous) => ({ ...previous, values: { ...previous.values, name: "Edited A" } }));
    const bBefore = session.cell(formKey(b), () => ({})).value;

    const markup = render(session, [a, { ...b, name: "B persisted rename" }], []);
    expect(cellA.value.values.name).toBe("Edited A");
    expect(markup).toContain('value="Edited A"');
    // The draft cell of row B is not rewritten by the reload.
    expect(session.cell(formKey(b), () => ({})).value).toBe(bBefore);
  });
});
