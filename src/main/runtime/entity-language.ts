type Request = {
  vault?: string;
  prefix: string;
  label?: string;
  kind?: string;
  note: string;
  imperative: boolean;
};

// Capture only a standalone vault instruction. No type vocabulary comes from the application.
// Resolve prefix forms against the selected vault later, longest declared label first.
export function entityRequest(request: string): Request | undefined {
  if (request.length > 2000 || /[\r\n]/u.test(request)) return;
  const command = /^(?:please +)?(?:add|save|record|create) +(.+)$/iu.exec(request.trim())?.[1];
  if (!command || /\b(?:if|unless|instead|and then|do not save|don['’]t save)\b/iu.test(command)) return;
  if (/(?:\band\b|[.!?;]) +(?:please +)?(?:add|delete|move|save|create|rename|send|wait|ask|do not|don['’]t)\b/iu.test(command)) return;
  const annotation = /,? +with +(?:a +)?note( +to +| +(?:that|saying) +| *: *)(.+)$/iu.exec(command);
  const subject = annotation ? command.slice(0, annotation.index) : command;
  const destination =
    / +(?:to|into|in) +(?:(?:my|mi|the) +)?(?:obsidian +)?(?:([\p{L}\p{N}_-]+) +)?vault(?= +(?:as|called|named) |[.!]?$)/iu.exec(subject);
  if (!destination) return;
  const description = subject.replace(destination[0], "").trim().replace(/[.!]$/u, "");
  if (/^as +|\b(?:vault|template|folder|path)\b|\.md\b|[\\/]/iu.test(description)) return;
  const suffix = /^(.+?) +as +(?:(?:an?|the) +)?(.+)$/iu.exec(description);
  const prefix = description.replace(/^(?:an?|the) +(?:new +)?/iu, "");
  const ordinary = /^(?:(?:new|quick|literal) +)?(?:notes?|reminders?|files?|checklists?|to-?dos?)\b/iu;
  if (suffix ? ordinary.test(suffix[2]!) : ordinary.test(prefix)) return;
  if (!suffix && !/^\S+ +\S/u.test(prefix)) return;
  return {
    vault: destination[1]?.toLowerCase(),
    prefix,
    label: suffix?.[1],
    kind: suffix?.[2],
    note: annotation?.[2]?.trim() ?? "",
    imperative: annotation?.[1]?.trim().toLowerCase() === "to",
  };
}

function annotationText(note: string, name: string): string {
  const warning = /^(?:do +not|don['’]t|not) +(.+)$/iu.exec(note);
  if (!warning) return note;
  const action = warning[1]!.replace(/\bfrom it\b/iu, () => "from " + name).replace(/[.!]?$/u, ".");
  return "**Do not " + action + "**";
}

// These are possible readings of the user's sentence, longest label first.
// Alo chooses a declared label and supplies all field and placement decisions.
export function captureCandidates(request: Request): Candidate[] {
  const candidate = (kind: string, label: string): Candidate => {
    const name = unquote(label);
    return { kind, name, note: request.imperative ? annotationText(request.note, name) : request.note };
  };
  if (request.kind && request.label) return [candidate(request.kind, request.label)];
  return prefixes(request.prefix).map(({ kind, name }) => candidate(kind, name));
}

type Mutation = { mode: "append" | "replace"; text: string };
type Query = { subject: string; vault?: string; namedVault: boolean; change?: Mutation; list: boolean; count: boolean };
function unquote(text: string): string {
  return text.trim().replace(/^(?:"([^"]+)"|“([^”]+)”)$/u, "$1$2");
}

// Keep the destination outside the annotation. Questions, conditional edits,
// explicit paths and ordinary note operations stay on their normal routes.
export function entityQuery(request: string): Query | undefined {
  if (request.length > 2400 || /[\r\n]/u.test(request)) return;
  const command = /^(?:please +)?(list|show(?: me)?|which|what|how many|count|find|locate|look up|edit|update|change) +(.+)$/iu.exec(
    request.trim(),
  );
  if (!command) return;
  const verb = command[1]!.toLowerCase();
  const editing = /^(?:edit|update|change)$/u.test(verb);
  let subject = command[2]!;
  let change: Mutation | undefined;
  if (editing) {
    const parts =
      /^(.+?)(?:,? +with +(?:a +)?note *: *| *[:,] +(?:append|add)(?: +(?:a +)?note)? *:? +| +(?:to|and) +append +| *[:,] +replace +(?:the +)?(?:body|text|note) +with +| +(?:body|text) +to +)(.+)$/iu.exec(
        subject,
      );
    if (!parts || /\b(?:if|unless|and then|instead)\b/iu.test(subject)) return;
    const instruction = subject.slice(parts[1]!.length, -parts[2]!.length);
    const text = unquote(parts[2]!);
    if (!text || /^(?:---|\.\.\.)/u.test(text)) return;
    change = { mode: /replace|(?:body|text) +to/iu.test(instruction) ? "replace" : "append", text };
    subject = parts[1]!;
  }
  subject = subject.replace(/[.?!]$/u, "").trim();
  const destination = /(?:^| +)(?:(?:in|from|of|inside) +)?(?:(?:my|mi|the) +)?(?:obsidian +)?(?:([\p{L}\p{N}_-]+) +)?vault$/iu.exec(
    subject,
  );
  if (destination) subject = subject.slice(0, destination.index).trim();
  subject = subject
    .replace(/^(?:are +)?(?:all +)?(?:of +)?(?:(?:my|the|an?) +)?/iu, "")
    .replace(/ +(?:are|are there|do i have|i have|there are|are saved|are listed)$/iu, "")
    .trim();
  if (
    !subject ||
    subject.length > 240 ||
    /^notes?\b/iu.test(subject) ||
    /[\\/:]|\b(?:vault|folder|file|containing|mentioning|about|matching)\b|\.md\b/iu.test(subject)
  )
    return;
  return {
    subject,
    vault: destination?.[1]?.toLowerCase(),
    namedVault: Boolean(destination),
    change,
    list: /^(?:list|which|what|how many|count)$/u.test(verb),
    count: /^(?:how many|count)$/u.test(verb),
  };
}

type Candidate = { kind?: string; name?: string; note?: string };
function prefixes(subject: string): { kind: string; name: string }[] {
  const words = subject.split(/ +/u);
  const options: { kind: string; name: string }[] = [];
  for (let i = Math.min(words.length - 1, 64); i > 0; i--) {
    const kind = words.slice(0, i).join(" ");
    if (kind.length <= 240)
      options.push({
        kind,
        name: unquote(
          words
            .slice(i)
            .join(" ")
            .replace(/^(?:called|named) +/iu, ""),
        ),
      });
  }
  return options;
}

export function lookupCandidates(query: Query): Candidate[] {
  const options: Candidate[] = query.change ? [] : [{ kind: query.subject }];
  if (query.list) return options;
  const suffix = /^(.+?) +as +(?:an? +)?(.+)$/iu.exec(query.subject);
  if (suffix) return [...options, { kind: suffix[2], name: unquote(suffix[1]!) }];
  options.push(...prefixes(query.subject));
  if (query.namedVault && !query.change) options.push({ name: unquote(query.subject) });
  return options;
}

export function entitySummary(scan: { partial: boolean; items: { name: string; path: string }[] }, vault: string, count: boolean): string {
  const label = scan.items.length === 1 ? "matching entity" : "matching entities";
  const summary = (scan.partial ? "Partial results. " : "") + scan.items.length + " " + label + " in " + vault + ".";
  if (count || !scan.items.length) return summary;
  return [
    summary,
    ...scan.items.map((entry) => "- " + entry.name.replace(/[\\\x60*_[\]<>]/gu, "\\$&") + " (" + vault + ":/" + entry.path + ")"),
  ].join("\n");
}
