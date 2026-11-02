import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { streamOllamaTurn } from "./ollama-turn-stream";

afterEach(() => vi.unstubAllGlobals());

const stream = (): Response =>
  new Response(
    JSON.stringify({ message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop" }) + String.fromCharCode(10),
    { status: 200 },
  );
const call = (): Promise<unknown[]> =>
  streamOllamaTurn([{ role: "user", content: "hi" }], DEFAULT_CHAT_SETTINGS, new AbortController().signal, () => undefined);

describe("Ollama tool-call parse failures", () => {
  it.each([
    ["XML syntax error on line 3", "model_tool_call_parse"],
    ["model unavailable", "model_provider_error"],
  ])("classifies a streamed provider error (%s) without retrying", async (message, code) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: message }) + "\n"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(call()).rejects.toMatchObject({ code });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("classifies a provider tool decoder failure separately from invalid workflow output", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"error":"XML syntax error on line 3"}', { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const failure: unknown = await call().catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "model_tool_call_parse", summary: expect.stringContaining("could not decode a tool call") });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("reports a parser failure without an unbudgeted generation or sampling change", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('{"error":"XML syntax error on line 3: element <function> closed by </parameter>"}', { status: 500 }),
      )
      .mockResolvedValueOnce(stream());
    vi.stubGlobal("fetch", fetchMock);
    await expect(call()).rejects.toThrow("XML syntax error");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = (call: number): { messages: unknown; options: Record<string, unknown> } =>
      JSON.parse(String((fetchMock.mock.calls[call]![1] as { body: string }).body)) as {
        messages: unknown;
        options: Record<string, unknown>;
      };
    expect(sent(0).options.seed).toBeUndefined();
    expect(sent(0).options.temperature).toBe(DEFAULT_CHAT_SETTINGS.temperature);
  });

  it("does not retry either ordinary or tool-parser failures", async () => {
    const other = vi.fn().mockResolvedValue(new Response("boom", { status: 500 }));
    vi.stubGlobal("fetch", other);
    await expect(call()).rejects.toThrow("Ollama chat failed (500)");
    expect(other).toHaveBeenCalledTimes(1);
    const xml = vi.fn().mockImplementation(async () => new Response('{"error":"XML syntax error on line 1"}', { status: 500 }));
    vi.stubGlobal("fetch", xml);
    await expect(call()).rejects.toThrow("XML syntax error");
    expect(xml).toHaveBeenCalledTimes(1);
  });
});
