import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { miniaturePair, miniaturePairs, miniatureSwatches } from "../../shared/miniature-palette";
import { generateMiniaturePng, miniaturePrompt } from "./image-generation";

it("requests one bold silhouette with a stable pair of contrasting colors", () => {
  const request = miniaturePrompt("Vault Root Folders", 0);
  expect(request.prompt).toContain("midnight blue file folder on a plain golden yellow background");
  expect(request.prompt).toContain("two-color");
  expect(request.prompt).toContain("one big bold silhouette, centered with a clear margin");
  expect(request.negative_prompt).toContain("pattern");
  expect(request.negative_prompt).toContain("fine details");
  expect(request.negative_prompt).toContain("cropped edges");
  expect(miniaturePrompt("Vault Root Folders", 0)).toEqual(request);
  expect(miniaturePrompt("Fix last section", 1).prompt).toContain("deep teal wrench on a plain pale mint background");
});

it("uses recognizable symbols for tasks and placeholder marks while preserving other subjects", () => {
  expect(miniaturePrompt("‡÷××⋆", 2).prompt).toContain("speech bubble");
  expect(miniaturePrompt("Physics concepts", 3).prompt).toContain("atom");
  expect(miniaturePrompt("Blue heron", 4).prompt).toContain("Blue heron");
  expect(miniaturePrompt("青い鳥", 5).prompt).toContain("青い鳥");
});

it("cycles through distinct, high-contrast ink and paper combinations", () => {
  function luminance(hex: string): number {
    const linear = (start: number): number => {
      const value = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
  }
  expect(new Set(miniaturePairs.map((pair) => pair.join("/"))).size).toBe(18);
  for (const [index, [ink, paper]] of miniaturePairs.entries()) {
    expect(miniaturePair(index + miniaturePairs.length)).toEqual([ink, paper]);
    const contrast = (luminance(miniatureSwatches[paper]) + 0.05) / (luminance(miniatureSwatches[ink]) + 0.05);
    expect(contrast).toBeGreaterThanOrEqual(7);
    expect(miniaturePrompt("Cat", index).prompt).toContain(`${ink} Cat on a plain ${paper} background`);
  }
});

function fixture(script: string): void {
  const entry = join(dirname(process.env.VERBO_ALO_PROFILE!), "image-worker.cjs");
  writeFileSync(entry, script);
  vi.stubEnv("VERBO_ALO_ENTRY", entry);
}

it("sends the title as one JSON request over stdin, never as CLI arguments", async () => {
  const title = 'River "fox"\n--profile other.sqlite';
  fixture(`
    const assert = require("node:assert/strict");
    assert.deepEqual(process.argv.slice(2), ["image-generation", "serve", "--device", "cpu", "--profile", process.env.VERBO_ALO_PROFILE]);
    assert.equal(process.env.CUDA_VISIBLE_DEVICES, "-1");
    assert.equal(process.env.OMP_THREAD_LIMIT, "2");
    if (process.platform === "win32") {
      const os = require("node:os");
      assert.equal(os.getPriority(), os.constants.priority.PRIORITY_BELOW_NORMAL);
      const koffi = require(${JSON.stringify(createRequire(import.meta.url).resolve("koffi"))});
      const query = koffi.load("kernel32.dll").func("bool __stdcall QueryInformationJobObject(void *, uint32, void *, uint32, void *)");
      const limits = new Uint32Array(2);
      assert(query(null, 15, limits, limits.byteLength, null));
      assert.deepEqual([...limits], [5, 1500]);
    }
    const input = require("node:fs").readFileSync(0, "utf8").trim();
    assert.equal(input.split("\\n").length, 1);
    const request = JSON.parse(input);
    assert(request.prompt.includes(${JSON.stringify(title)}));
    assert.equal(request.cmd, "generate");
    assert.equal(request.steps, 4);
    assert.equal(request.prompt, ${JSON.stringify(miniaturePrompt(title, 9).prompt)});
    assert.equal(request.negative_prompt, ${JSON.stringify(miniaturePrompt(title, 9).negative_prompt)});
    assert.equal(request.resolution, "512x512");
    assert.equal(request.out, undefined);
    assert.equal(request.seed, undefined);
    console.log(JSON.stringify({ok:true, mime_type:"image/png", width:512, height:512,
      png_base64:"iVBORw0KGgoAAAANSUhEUgAAAgAAAAIAAQAAAADcA+lXAAAANklEQVR4nO3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB8G4IAAAHSeInwAAAAAElFTkSuQmCC"}));
  `);
  const png = await generateMiniaturePng(title, 9, new AbortController().signal);
  expect(png.readUInt32BE(16)).toBe(512);
});

it("rejects a non-image result", async () => {
  fixture(`console.log(JSON.stringify({ok:true, mime_type:"image/png", width:512, height:512, png_base64:"YmFk"}));`);
  await expect(generateMiniaturePng("Forest", 9, new AbortController().signal)).rejects.toThrow("Invalid miniature PNG");
});
