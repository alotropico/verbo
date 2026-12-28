import { describe, expect, it, vi } from "vitest";
import { FALLBACK_MODEL } from "../../shared/models";
import { callGrok, checkSubscription, GROK_ARGS, GROK_MODEL, parseGrokEnvelope, subscriptionEnv } from "./grok-cli";
const auth = { isAuthenticated: true, hasAccessToken: true, hasRefreshToken: true };
const isolated = { mcpServers: [], hooks: [], plugins: [], projectInstructions: [], skills: [{ source: { type: "bundled" } }] };
const quota = { status: "ok", plan: "included", usedPercent: 20, payAsYouGo: { mode: "disabled" } };

describe("Grok CLI subscription", () => {
  it("strips credentials, disables all tools and requires verified isolation and quota", async () => {
    const env = subscriptionEnv("home", "work", { XAI_API_KEY: "x", OTHER_TOKEN: "k", GROK_HOME: "other", PATH: "ok", VERBO_ALO_PROFILE: "secret" });
    expect(Object.keys(env).sort()).toEqual(["GROK_HOME", "HOME", "PATH", "USERPROFILE"]);
    expect(GROK_ARGS[GROK_ARGS.indexOf("--model") + 1]).toBe(FALLBACK_MODEL.id);
    expect(GROK_ARGS[GROK_ARGS.indexOf("--effort") + 1]).toBe(FALLBACK_MODEL.effort);
    expect(GROK_ARGS.slice(GROK_ARGS.indexOf("--tools"), GROK_ARGS.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
    const run = vi.fn().mockResolvedValueOnce(auth).mockResolvedValueOnce(isolated).mockResolvedValueOnce(quota);
    await checkSubscription(run);
    expect(run.mock.calls.map(([args]) => args[0])).toEqual(["whoami", "inspect", "usage"]);
  });
  it.each([
    [{ ...auth, isAuthenticated: false }, isolated, quota],
    [auth, { ...isolated, hooks: ["run"] }, quota],
    [auth, { ...isolated, plugins: ["plugin"] }, quota],
    [auth, { ...isolated, skills: [{ source: { type: "local" } }] }, quota],
    [auth, isolated, { ...quota, usedPercent: 75 }],
    [auth, isolated, { ...quota, partialFailure: true }],
    [auth, isolated, { ...quota, payAsYouGo: { mode: "enabled", limitCents: 50 } }],
  ])("fails closed for account, extension or billing changes %#", async (a, b, c) => {
    await expect(checkSubscription(vi.fn().mockResolvedValueOnce(a).mockResolvedValueOnce(b).mockResolvedValueOnce(c))).rejects.toThrow();
  });
  it("rejects unexpected model, native tools and error responses", () => {
    const good = { type: "result", model: GROK_MODEL, result: "{}", reasoning_effort: FALLBACK_MODEL.effort };
    expect(parseGrokEnvelope({ ...good, usage: { total_tokens: 90, output_tokens: 20 } }).prompt).toBe(70);
    expect(parseGrokEnvelope({ ...good, modelUsage: { [GROK_MODEL]: { inputTokens: 42, outputTokens: 12 } } })).toMatchObject({ prompt: 42, generated: 12 });
    for (const bad of [{ model: "other" }, { tool_calls: [{}] }, { is_error: true }, { reasoning_effort: "high" }])
      expect(() => parseGrokEnvelope({ ...good, ...bad })).toThrow();
  });
  it.runIf(process.env.VERBO_TEST_GROK_LIVE === "1")("returns a single isolated JSON result from the installed CLI", async () => {
    const result = await callGrok('Return exactly one JSON object with the string field "color" naming the color of a clear daytime sky. No tools, no markdown.', AbortSignal.timeout(50_000), () => true);
    expect(JSON.parse(result.text).color.toLowerCase()).toContain("blue");
  }, 55_000);
});
