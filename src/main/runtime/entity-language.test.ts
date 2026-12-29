import { describe, expect, it } from "vitest";
import { entityQuery, lookupCandidates, entityRequest, captureCandidates } from "./entity-language";

describe("entity language", () => {
  it.each([
    "Add the bowed strings “Café d’Or” to my Obsidian Garden vault, with a note: Check the bridge.",
    "Save Café d’Or in the Garden vault as an instrument with a note: Check the bridge.",
    "Create an instrument in the Garden vault named Café d’Or with a note: Check the bridge.",
  ])("offers possible labels and names for Alo in %s", (request) => {
    const capture = entityRequest(request)!;
    expect(capture.vault).toBe("garden");
    expect(captureCandidates(capture)).toContainEqual({
      kind: request.includes("bowed") ? "bowed strings" : "instrument",
      name: "Café d’Or",
      note: "Check the bridge.",
    });
  });

  it("keeps the user's warning with the matching name", () => {
    const request = entityRequest("Add Blue Moon as a shop to my vault with a note to not order from it again")!;
    expect(captureCandidates(request)).toEqual([{ kind: "shop", name: "Blue Moon", note: "**Do not order from Blue Moon again.**" }]);
  });

  it.each([
    ["List my habitats in the Garden vault", { kind: "habitats" }],
    ["Which isles are in my vault?", { kind: "isles" }],
    ["List island notes in my vault", { kind: "island notes" }],
    ["Show me the forests in my vault.", { kind: "forests" }],
    ["Find Blue in my vault", { name: "Blue" }],
    ["Edit survey North in my vault: append A second visit.", { kind: "survey", name: "North" }],
  ] as const)("passes the user wording to Alo for %s", (text, candidate) => {
    expect(lookupCandidates(entityQuery(text)!)).toContainEqual(candidate);
  });

  it("keeps conditions, paths, ordinary notes and extra actions out of structured capture", () => {
    const request = "Add Sol as an instrument to my vault with a note: Check.";
    for (const text of [
      "Don't " + request,
      request + " Only if I confirm.",
      request + " Delete the original.",
      request.replace("Sol", "../Sol"),
      request.replace("Sol", ""),
      request.replace("Sol", "Sol.md"),
      request.replace("my vault", "my vault's root"),
      request.replace("my vault", "Garden or Work vault"),
      "Create a note called Family in my vault",
      "Save a reminder to buy bread in my vault",
      "Add a file to my vault",
      "Create a new note in my vault",
    ])
      expect(entityRequest(text), text).toBeUndefined();
  });

  it("does not treat a normal note edit, conditional change or quoted content as an entity instruction", () => {
    for (const text of [
      "Edit my note Foo in my vault: append Text.",
      "Edit the survey North in my vault: append Yes if confirmed.",
      'Create a note with the text "Find North in my vault"',
      "List notes containing a keyword in my vault",
    ])
      expect(entityQuery(text)).toBeUndefined();
  });
});
