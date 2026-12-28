import { describe, expect, it } from "vitest";
import { historyTarget, startHistory, visit, type Page } from "./navigation-history";

const chat = (id: string | null): Page => ({ kind: "chat", id });
const settings = (tab: string, subtab?: string): Page => ({ kind: "settings", tab, subtab });
const available = (): boolean => true;

describe("navigation history", () => {
  it("separates the New chat screen from conversations, including a newly saved draft", () => {
    const initial = startHistory(null);
    expect(historyTarget(initial, -1, available)).toBeNull();
    expect(historyTarget(initial, 1, available)).toBeNull();
    const saved = visit(initial, chat("first"));
    const next = visit(visit(saved, chat("second")), chat(null));
    expect(next.entries).toEqual([chat(null), chat("first"), chat("second"), chat(null)]);
    expect(historyTarget(next, -1, available)).toBe(2);
  });

  it("records role, prompt and command selections independently and avoids duplicate visits", () => {
    const pages = [
      settings("model", "conversational"),
      settings("model", "coding"),
      settings("prompts", "coding"),
      settings("prompts", "all-notes"),
      settings("actions", "general"),
      settings("actions", "files"),
      settings("web"),
    ];
    const history = pages.reduce(visit, startHistory("first"));
    expect(history.entries).toEqual([chat("first"), ...pages]);
    expect(visit(history, settings("web"))).toBe(history);
  });

  it("preserves forward history when the runtime confirms a switch, and cuts it on a new visit", () => {
    const history = visit(visit(startHistory(null), chat("one")), settings("speech"));
    const back = { ...history, index: 1 };
    expect(historyTarget(visit(back, chat("one")), 1, available)).toBe(2);
    const branch = visit(back, chat("two"));
    expect(historyTarget(branch, 1, available)).toBeNull();
    expect(branch.entries).toEqual([chat(null), chat("one"), chat("two")]);
  });

  it("treats each Stats tab as a distinct destination between other pages", () => {
    const overview: Page = { kind: "stats", tab: "overview" };
    const performance: Page = { kind: "stats", tab: "performance" };
    const history = [overview, overview, performance, chat("slow")].reduce(visit, startHistory(null));
    expect(history.entries).toEqual([chat(null), overview, performance, chat("slow")]);
    expect(historyTarget(history, -1, available)).toBe(2);
    expect(historyTarget({ ...history, index: 1 }, 1, available)).toBe(2);
  });

  it("visits the archive and individual chats, keeping restored IDs and skipping deleted ones", () => {
    const archive: Page = { kind: "archive" };
    const history = [archive, archive, chat("first"), archive, chat("second")].reduce(visit, startHistory(null));
    expect(history.entries).toEqual([chat(null), archive, chat("first"), archive, chat("second")]);
    const atList = { ...history, index: 3 };
    expect(historyTarget(atList, -1, available)).toBe(2);
    expect(historyTarget(atList, 1, available)).toBe(4);
    expect(historyTarget(atList, -1, (id) => id !== "first")).toBe(0);
    expect(historyTarget(atList, 1, (id) => id !== "second")).toBeNull();
  });

  it("skips deleted chats and newly adjacent duplicates in both directions", () => {
    const exists = (id: string): boolean => id !== "removed";
    const history = [chat("one"), chat("removed"), chat("one")].reduce(visit, startHistory(null));
    expect(historyTarget(history, -1, exists)).toBe(0);
    expect(historyTarget({ ...history, index: 1 }, 1, exists)).toBeNull();
    expect(historyTarget(history, -1, available)).toBe(2);
  });
});
