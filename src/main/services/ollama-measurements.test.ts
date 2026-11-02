import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import {
  createInferenceMeasurements,
  inferenceMeasurements,
} from "../runtime/prompt-eval";
import { ollamaRequestGate } from "../runtime/ollama-gate";
import { streamOllamaTurn, ollamaChatBody } from "./ollama-turn-stream";
import { generateThreadTitle } from "./thread-title";
import { generateWelcomeLine } from "./welcome-line";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Ollama payloads and completion measurements", () => {
  it("measures queued welcome work without a chat and preserves its configured snapshot", async () => {
    const payloads: ReturnType<typeof ollamaChatBody>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      return Response.json({ done: true, model: "actual-welcome", prompt_eval_count: 21, eval_count: 6, message: { content: "Leave one window open." } });
    }));
    let release!: () => void;
    const blocking = ollamaRequestGate.schedule(0, () => new Promise<void>((resolve) => { release = resolve; }));
    await Promise.resolve();
    const settings = { ...DEFAULT_CHAT_SETTINGS, numCtx: 12288 };
    const pending = generateWelcomeLine({ verb: "Stay", modifier: "curious" }, settings);
    const queued = inferenceMeasurements.list().at(-1)!;
    try {
      expect(queued).toMatchObject({ status: "queued", agentId: "welcome", work: "background" });
      expect(queued).not.toHaveProperty("threadId");
      expect(payloads).toHaveLength(0);
      settings.numCtx = 4096;
    } finally {
      release();
      await blocking;
    }
    await expect(pending).resolves.toBe("Leave one window open.");
    expect(payloads[0]).toMatchObject({ think: false, options: { num_ctx: 12288 } });
    expect(inferenceMeasurements.list().at(-1)).toMatchObject({ requestId: queued.requestId, status: "completed", model: "actual-welcome", promptTokens: 21, generatedTokens: 6 });
    expect(inferenceMeasurements.latest(undefined, "conversational")).toBeNull();
  });
  it("records each welcome rewrite as a separate measured request in the same invocation", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ done: true, prompt_eval_count: ++calls,
      message: { content: calls === 1 ? "A long thought ".repeat(15) : "Keep going." } })));
    const before = inferenceMeasurements.list().length;
    await expect(generateWelcomeLine({ verb: "Stay", modifier: "curious" }, DEFAULT_CHAT_SETTINGS)).resolves.toBe("Keep going.");
    const requests = inferenceMeasurements.list().slice(before);
    expect(requests.map((record) => record.promptTokens)).toEqual([1, 2]);
    expect(requests.every((record) => record.agentId === "welcome" && record.status === "completed" && record.work === "background")).toBe(true);
    expect(requests[0]?.invocationId).toBe(requests[1]?.invocationId);
    expect(requests[0]?.requestId).not.toBe(requests[1]?.requestId);
  });
  it("records cancelled queued welcome work without sending it to the provider", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const abort = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    let release!: () => void;
    const blocking = ollamaRequestGate.schedule(0, () => new Promise<void>((resolve) => { release = resolve; }));
    await Promise.resolve();
    try {
      const pending = generateWelcomeLine({ verb: "Stay", modifier: "curious" }, DEFAULT_CHAT_SETTINGS);
      abort.abort();
      await expect(pending).resolves.toBe("");
      expect(fetch).not.toHaveBeenCalled();
      expect(inferenceMeasurements.list().at(-1)).toMatchObject({ agentId: "welcome", status: "cancelled" });
    } finally {
      release();
      await blocking;
    }
  });
  it("retains welcome provider failures without reporting a completed inference", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    await expect(generateWelcomeLine({ verb: "Stay", modifier: "curious" }, DEFAULT_CHAT_SETTINGS)).resolves.toBe("");
    expect(inferenceMeasurements.list().at(-1)).toMatchObject({ agentId: "welcome", status: "failed" });
    expect(inferenceMeasurements.list().at(-1)?.promptTokens).toBeUndefined();
  });
  it("captures actual title/foreground payloads from a frozen snapshot through the background gate", async () => {
    const payloads: ReturnType<typeof ollamaChatBody>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) => {
        payloads.push(JSON.parse(init.body));
        return Response.json({
          done: true,
          model: "actual",
          prompt_eval_count: 33,
          message: { content: "Short title" },
        });
      }),
    );
    let release!: () => void;
    const blocking = ollamaRequestGate.schedule(
      0,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await Promise.resolve();
    const settings = { ...DEFAULT_CHAT_SETTINGS, numCtx: 12288 };
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const expected = ollamaChatBody([], settings);
    const pending = generateThreadTitle(
      "payload-chat",
      [{ role: "user", content: "one input" }],
      settings,
    );
    const queued = inferenceMeasurements.list().at(-1)!;
    expect(queued).toMatchObject({
      status: "queued",
      agentId: "title",
      work: "background",
    });
    expect(payloads).toHaveLength(0);
    expect(timeout).not.toHaveBeenCalled();
    settings.numCtx = 4096;
    release();
    await blocking;
    await expect(pending).resolves.toBe("Short title");
    expect(timeout).toHaveBeenCalledWith(20_000);
    expect(payloads[0]).toMatchObject({
      model: expected.model,
      keep_alive: expected.keep_alive,
      stream: false,
      think: false,
      options: { num_ctx: expected.options.num_ctx, temperature: 0.2 },
    });
    expect(inferenceMeasurements.list().at(-1)).toMatchObject({
      requestId: queued.requestId,
      status: "completed",
      model: "actual",
      promptTokens: 33,
    });
  });

  it.each([true, false])(
    "attributes final stream metrics when present: %s",
    async (metrics) => {
      const final = {
        done: true,
        model: "actual",
        ...(metrics
          ? { prompt_eval_count: 44, eval_count: 7, load_duration: 13 }
          : {}),
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      `${JSON.stringify({ message: { content: "reply" } })}\n${JSON.stringify(final)}\n`,
                    ),
                  );
                  controller.close();
                },
              }),
            ),
        ),
      );
      const store = createInferenceMeasurements();
      const record = store.begin({
        threadId: "a",
        invocationId: "one",
        agentId: "writer",
        model: "configured",
        numCtx: 8192,
        work: "foreground",
      });
      record.start();
      await streamOllamaTurn(
        [],
        DEFAULT_CHAT_SETTINGS,
        new AbortController().signal,
        () => undefined,
        { onCompletion: record.complete },
      );
      record.finish();
      expect(store.latest("a", "writer")).toMatchObject({
        status: "completed",
        model: "actual",
      });
      expect(store.latest("a", "writer")?.promptTokens).toBe(
        metrics ? 44 : undefined,
      );
    },
  );
});
