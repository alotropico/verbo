import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";

vi.mock("./ollama", () => ({
  completeOllamaChat: vi.fn(),
}));

import { completeOllamaChat } from "./ollama";
import { chatPlaceholderTitle } from "../../shared/thread-title";
import { openLiveTurn, closeLiveTurn, publishLive, suggestTurnTitle } from "../runtime/turn-session";
import { generateInitialThreadTitle, generateThreadTitle } from "./thread-title";
import { ollamaChatBody } from "./ollama-turn-stream";
import { ollamaOptions } from "./ollama-options";

const completeOllamaChatMock = vi.mocked(completeOllamaChat);

describe("generateThreadTitle", () => {
  it.each([8192, 12288])(
    "uses the foreground context capacity %i with isolated short-title input",
    async (numCtx) => {
      completeOllamaChatMock.mockResolvedValue(
        "A short title with extra words",
      );
      const configured = { ...DEFAULT_CHAT_SETTINGS, numCtx };
      const title = await generateThreadTitle(
        "thread",
        [
          { role: "user", content: "first request" },
          { role: "assistant", content: "private assistant message" },
          { role: "user", content: "later request" },
        ],
        configured,
      );
      const [messages, settings] = completeOllamaChatMock.mock.calls[0]!;
      expect(ollamaOptions(settings).num_ctx).toBe(
        ollamaChatBody([], configured).options.num_ctx,
      );
      expect(settings).toMatchObject({
        model: configured.model,
        keepAlive: configured.keepAlive,
        temperature: 0.2,
        think: false,
      });
      expect(messages).toHaveLength(2);
      expect(messages[1]?.content).toBe("first request");
      expect(title.split(" ").length).toBeLessThanOrEqual(3);
      expect(title.length).toBeLessThanOrEqual(24);
      expect(configured.think).toBe(DEFAULT_CHAT_SETTINGS.think);
    },
  );
  beforeEach(() => {
    completeOllamaChatMock.mockReset();
  });

  it("counts title generation only when the model runs", async () => {
    const onUsage = vi.fn();
    completeOllamaChatMock.mockImplementationOnce(async (_messages, _settings, _signal, complete) => {
      complete?.({ prompt_eval_count: 32, eval_count: 4 });
      return "A title";
    });
    await generateThreadTitle("id", [], DEFAULT_CHAT_SETTINGS, onUsage);
    expect(onUsage).not.toHaveBeenCalled();
    await generateThreadTitle("id", [{ role: "user", content: "Write a poem" }], DEFAULT_CHAT_SETTINGS, onUsage);
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ input: 32, output: 4, estimatedTotal: false }));
  });

  it("asks Ollama with a hidden system prompt and uses the suggestion", async () => {
    completeOllamaChatMock.mockResolvedValue('" Weekend trip "');
    await expect(
      generateThreadTitle(
        "__LOCALID_abc",
        [{ role: "user", content: "Plan a trip to Lisbon" }],
        DEFAULT_CHAT_SETTINGS,
      ),
    ).resolves.toBe("Weekend trip");
    expect(completeOllamaChatMock).toHaveBeenCalledOnce();
    const [messages, settings] = completeOllamaChatMock.mock.calls[0]!;
    expect(messages[0]?.role).toBe("system");
    expect(messages[1]).toEqual({
      role: "user",
      content: "Plan a trip to Lisbon",
    });
    expect(settings.think).toBe(false);
  });

  it("keeps the id mark when the model returns nothing", async () => {
    completeOllamaChatMock.mockResolvedValue("   ");
    await expect(
      generateThreadTitle(
        "__LOCALID_abc",
        [{ role: "user", content: "Hi" }],
        DEFAULT_CHAT_SETTINGS,
      ),
    ).resolves.toBe(chatPlaceholderTitle("__LOCALID_abc"));
  });
});

describe("foreground title reuse", () => {
  const messages = [{ role: "user" as const, content: "Write down the release checklist" }];
  const live = {
    threadId: "new-chat", turnId: "turn", queueItemId: null, assistantMessageId: "answer",
    userText: messages[0]!.content, operationId: null, abort: new AbortController(),
  };

  beforeEach(() => { completeOllamaChatMock.mockReset(); });
  it.each(["before admission", "during routing", "after routing"])("shares the right draft %s", async (phase) => {
    const generate = (): Promise<string> => generateInitialThreadTitle(live.threadId, messages, DEFAULT_CHAT_SETTINGS);
    let pending = phase === "before admission" ? generate() : undefined;
    openLiveTurn(live);
    try {
      publishLive(live.turnId, { type: "turn_identity", turnId: live.turnId, threadId: live.threadId,
        userMessageId: "input", assistantMessageId: live.assistantMessageId });
      if (phase === "during routing") pending = generate();
      suggestTurnTitle(live.turnId, "Pick up the dry cleaning on Friday");
      publishLive(live.turnId, { type: "done" });
      expect(await (pending ?? generate())).toBe("Pick up the dry cleaning");
      expect(completeOllamaChatMock).not.toHaveBeenCalled();
    } finally {
      closeLiveTurn(live.turnId);
    }
  });

  it("leaves the foreground queue clear until an ordinary turn finishes", async () => {
    openLiveTurn(live);
    try {
      completeOllamaChatMock.mockResolvedValue("Release checklist");
      const pending = generateInitialThreadTitle(live.threadId, messages, DEFAULT_CHAT_SETTINGS);
      await Promise.resolve();
      expect(completeOllamaChatMock).not.toHaveBeenCalled();
      publishLive(live.turnId, { type: "done" });
      await expect(pending).resolves.toBe("Release checklist");
      expect(completeOllamaChatMock).toHaveBeenCalledOnce();
    } finally {
      closeLiveTurn(live.turnId);
    }
  });
});
