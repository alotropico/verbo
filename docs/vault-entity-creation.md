# Creating, finding, listing and editing vault entities

Verbo interprets the user's request, handles clarifications and presents the results. The global Alo installation reads the registry, chooses the declared rule, finds matching records and prepares any proposed change. The same code powers the standalone `alo entities` commands. Alo checks the registry again and prepares the exact write command. Verbo binds the draft to the conversation and submits that command through the usual Alo approval and receipt workflow. Edits must match the prepared file revision.

Use one registry per folder. Alo checks `system/schemas/entities.yaml`, `entities.yaml` and the legacy `system/schemas/entity-creation.yaml` in that order. The first file found supplies the rules. A malformed registry stops the operation. Save the YAML to make new types available on the next request. Ordinary notes, reminders and explicit file paths keep their existing routing.

## A complete example

```yaml
version: 1
defaults:
  fields: { id: "{uuid}", type: "{type}", schema_version: 1 }
  create_folders: true
types:
  instrument:
    aliases: [musical instrument]
    folder: Studio/Instruments
    fields: { name: "{name}" }
    variants:
      violin:
        fields: { section: strings }
  recording:
    folder: Studio/Recordings
    pattern: "{slug}/{slug}-session.md"
    fields: { title: "{name}" }
    required: [engineer]
    body: "# {name}\n\n{note}"
  performer:
    fields: { name: "{name}" }
    choose_variant: true
    variants:
      guest: { folder: Guests }
      member: { folder: Members }
```

- “Add Bluebird as a violin to my vault with a note: Check the bridge.” creates `Studio/Instruments/bluebird.md` with the type `instrument`, the name `Bluebird`, and `section: strings`.
- “Create a recording called Night Train in my Studio vault” asks for the engineer, then writes `Studio/Recordings/night-train/night-train-session.md` in the vault registered as Studio.
- “Add Sam as a performer to my vault” asks the user to choose `guest` or `member`. “Add Sam as a guest to my vault” selects the subtype directly.

Use a single-line instruction with add, save, record, or create and a vault destination. Put a type before the name or use “as a TYPE”. Use “with a note: TEXT” for a literal annotation or “with a note to not …” for an imperative warning. Use the exact choice key for a follow-up choice. For a name that starts with another type, use the explicit “NAME as a TYPE” form. Leave paths and extra operations out of structured captures.

## Looking up and editing existing records

- “List violins in my vault” lists names and paths. “How many instruments are in my vault?” counts the parent type including its variants.
- “Find the recording Night Train in my Studio vault” searches names, frontmatter aliases and IDs. “Find Night Train in my vault” checks exact filename candidates across declared types.
- “Edit the violin Bluebird in my vault: append Bridge checked.” adds a paragraph. “Update the violin Bluebird in my vault: replace body with Bridge checked.” replaces the body. Both keep the YAML header and line endings. Use a type plus one exact name, alias or ID. The regular revision and approval checks still apply.

Use a single-line English request with an explicit vault destination. Add irregular plurals to `aliases`. Lookup uses the resolved folder, filename pattern, name, type, UUID, declared schema version, required fields and variant identifiers. Other parent defaults can change after creation. For a variant, list only stable identifying keys in `match_fields` if some defaults can change. A folder alone can distinguish a variant.

Lookups run on demand without a model, background indexing or a recursive vault scan. A repeated slug such as `{slug}/{slug}-session.md` selects just the corresponding note in each directory. Verbo examines up to 4,096 directory entries and at most 512 candidate paths. It reads the first 16 KiB of each candidate for frontmatter. Partial results are labeled and cannot be used to edit. Missing or ambiguous targets also stop the edit.

## Declaration rules

| Key | Behavior |
| --- | --- |
| `version` | Use integer `1` for the declaration format. The vault's own metadata version is a separate field. |
| `types` | Map of canonical type keys. Keys use lowercase ASCII letters, digits, hyphens, and underscores, starting with a letter. |
| `defaults` | Settings inherited by every type. Types override defaults and variants override their parent. Fields merge by key and required fields accumulate. |
| `aliases` | Additional names for a type or variant. Names must be unique across the vault after ignoring case and treating spaces, hyphens, and underscores as equivalent. |
| `variants` | One level of named subtypes. The canonical type stays the same. Give each subtype its distinguishing fields or folder. |
| `match_fields` | Optional list of keys from the variant's own `fields`. Defaults to all variant fields. Use `[]` for a variant identified by folder alone. |
| `choose_variant` | Set to true to ask for a variant when the user names only the parent. Otherwise the parent can be used on its own. |
| `folder` | A vault-relative folder. Use an empty string for the root. Each resolved rule needs a folder. |
| `pattern` | Defaults to `{slug}.md`. Include `{slug}` in the pattern. A pattern may include subfolders. |
| `create_folders` | Defaults to false. Set to true to allow Alo to create missing parent folders with the file. |
| `fields` | Frontmatter keys mapped to text, numbers, booleans, or lists of those values. Set at least one value to `"{name}"`. Whole scalar placeholders `"{uuid}"`, `"{type}"`, and `"{name}"` insert a new UUID, canonical type, and supplied label. |
| `required` | List of additional text field keys. Missing values trigger a question before writing. The answer is stored as text. |
| `body` | Defaults to `"{note}"`. Supports `{name}` and `{note}`. A supplied annotation needs a slot in the body. User text is never expanded again. |

Use UTF-8 YAML up to 64 KiB, without YAML alias references or custom tags. The schema supports up to 200 types and 30 variants per type. Note content must fit the 24,000-character write limit.

Finding and listing work in a readable vault. Creation and editing also require write access. Alo checks the schema again before saving and after a clarification. For creation, an unavailable or changed schema, unknown type, conflicting custom note template, unsafe path, or occupied filename stops the write. The application does not overwrite the existing file or choose a numbered copy. It does not search the vault for every possible spelling of an existing entity. Choosing a project type creates a note only and does not register a project with any external application.
