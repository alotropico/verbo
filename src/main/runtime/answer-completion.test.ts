import { describe, expect, it } from "vitest";
import { lookupEvidenceLimitation, missingLookupFields } from "./answer-completion";

describe("bounded lookup deliverables", () => {
  it.each(["URL", "URLs", "link", "links"])("requires an explicitly requested %s", (field) => {
    expect(missingLookupFields(`Give the official documentation ${field}.`, "Read the documentation.")).toEqual(["requested source URL"]);
    expect(missingLookupFields(`Give the official documentation ${field}.`, "https://example.org/docs")).toEqual([]);
  });
  it.each(["\n", "\r\n", "\r"])("counts fenced commands with line ending %j", (newline) => {
    const reply = ["```sh", "tool --help", "tool --version", "tool list", "```"].join(newline);
    expect(missingLookupFields("Show three CLI commands.", reply)).toEqual([]);
    expect(missingLookupFields("Show four CLI commands.", reply)).toEqual(["4 distinct command examples"]);
  });
  it("requires a requested URL and three distinct command examples", () => {
    const request = "Find the official docs URL and three CLI commands.";
    expect(missingLookupFields(request, "Read the docs. `tool --help` `tool --help`")).toEqual([
      "requested source URL",
      "3 distinct command examples",
    ]);
    expect(missingLookupFields(request, "https://example.org/docs\n`tool --help`\n```sh\ntool --version\n```\n`tool list`")).toEqual([]);
    expect(missingLookupFields(request, "https://example.org/docs\n```sh\ntool --help\ntool --version\ntool list\n```")).toEqual([]);
    expect(missingLookupFields(request, "https://example.org/docs\n```sh\ntool --help\ntool --help\ntool --help\n```")).toContain(
      "3 distinct command examples",
    );
  });
  it("does not impose a command contract on ordinary answers, and labels snippet-only evidence", () => {
    expect(missingLookupFields("Explain why commands have flags", "Flags select options.")).toEqual([]);
    expect(lookupEvidenceLimitation(["Web sources:\nhttps://example.org — Example — snippet"])).toContain("not read");
    expect(
      lookupEvidenceLimitation(["Web sources:\nhttps://example.org", "Page text of https://example.org:\nRead content"]),
    ).toBeUndefined();
    expect(lookupEvidenceLimitation(["Local result"])).toBeUndefined();
  });
});
