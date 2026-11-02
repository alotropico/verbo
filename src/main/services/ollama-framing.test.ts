import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { streamOllamaTurn } from "./ollama-turn-stream";
import { aggregateOllamaToolStream } from "./ollama-tool-stream";

afterEach(() => vi.unstubAllGlobals());
const read = (): Promise<unknown[]> =>
  streamOllamaTurn([{ role: "user", content: "fixture" }], DEFAULT_CHAT_SETTINGS, new AbortController().signal, () => undefined);

it("accepts a complete final JSON frame at EOF without a trailing newline, including split UTF-8", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ message: { content: "café" }, done: true }));
  const split = bytes.indexOf(0xc3) + 1;
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.subarray(0, split));
            controller.enqueue(bytes.subarray(split));
            controller.close();
          },
        }),
      ),
    ),
  );
  expect(aggregateOllamaToolStream(await read())).toMatchObject({ content: "café", done: true, malformed: 0 });
});

it("classifies an unterminated provider-error frame and never retries", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('{"error":"XML syntax error on line 3"}'));
  vi.stubGlobal("fetch", fetch);
  await expect(read()).rejects.toMatchObject({ code: "model_tool_call_parse" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("retains malformed final data and treats missing completion as incomplete", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"message":{"content":"partial"}}\n{')));
  expect(aggregateOllamaToolStream(await read())).toMatchObject({ content: "partial", done: false, malformed: 1 });
});
