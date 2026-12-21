# Pack comparator

A page for reviewing and editing language packs. It runs the apps' own pack rules ([`../language-pack-rules.js`](../language-pack-rules.js)), so a pack it shows no warnings for is one the apps accept.

**Live:** <https://cam.eltryus.design/language/comparator/>. It is a development aid: the page asks search engines not to index it, and the sitemap leaves it out.

## Columns

* **Target** (right) is the pack you edit: `Current (Editable)`, a local file, or a past commit (read-only).
* **Source** (left) is what you read it against: en.json, an older en.json commit, or an older version of the target (**Compare Prev**).
* Every check runs against the current en.json, whatever Source shows: tokens, tags, plural forms, missing keys, orphans, EN changed, export key order and the structure of dotted keys (`2.5d`).
* The address keeps your place: `?left=en.json&right=de.json&leftVer=...&rightVer=...&filter=...&key=...`.

## Review tracking

A pack's trailing `_tracking` block holds two trees, written by the comparator:

* `tree`: `1` human-reviewed, `0` LLM or waiting for review.
* `src`: per key, an 8-digit fingerprint of the English the text was made or reviewed against.

A key whose English no longer matches its fingerprint shows **EN changed**. Its `Human (1)` no longer protects it from LLM imports, LLM batches include it, and **✓ Confirm EN (1)** records the current English. Editing a text marks it `1` against the current English; **✓ Approve (1)** does the same; **↺ Mark LLM (0)** keeps the English it was made against.

A pack without `src` gets it once: set Source to the en.json commit the pack was translated against (or the current one, if the pack is in step with it), then **Tools → Stamp EN from Source**. Keys that carry a stamp keep it.

## Filters

* **To Do**: missing, failing a rule, EN changed, or not human-reviewed.
* **Missing on Target**, **Token / Tag Warnings**, **EN Changed**, **Unreviewed**, **Human Reviewed**.
* **All Draft Changes** and **Draft Conflicts**; **Change Sets**: This session, and each import, stamp or editing session.
* **Different from Source**, **Structure Diff** (keys on one side only, split dotted keys, string/plural mismatches), **Moved / Matching Keys**, **Orphans**.

## Drafts and change sets

* Edits save in this browser as a draft per pack: repository packs by locale, local files by file name. A local file is stored as well, so its draft survives a reload.
* Every import, stamp and page load's edits is a change set. Filtering by one shows its keys with the value before it under Source; **Undo Set** restores them, except keys edited again since. **↶** returns one key to the loaded pack.
* When a newer Current already holds a draft entry, the entry leaves the draft. When Current changed a key the draft also changed, the row shows **Draft conflict**: **Keep Draft**, or **↶** to take the pack's value.
* **Tools → Discard Local Draft** drops the draft; for a local file it also offers to remove the file from the browser.

## LLM batches

**Tools → Prepare Batch** picks Missing, Invalid (token / tag warnings), EN changed, Unreviewed and Orphans into one self-contained prompt: task, a reply example built from its own first entries, rules, en.json's `_schema` notes on placeholders, tags and markup, key hints, a glossary of this pack's short labels that the entries use (grouped by what they name, human-reviewed first), and the entries, one per line. An entry carries `en`, the `keep` list of tokens and tags its translation must hold, and where it applies `prevTranslation`, `prevEn` (when Source is an older en.json) and `problem`. **Copy Prompt** or **Download** (`<locale>.llm-todo.json`) give the same text.

The reply is `{ "meta": <as given>, "entries": { "<key>": "<text>" or { <plural forms> } } }`. Paste it, or load it, under **Import a Reply or Diff**; text around the JSON is ignored, and a reply cut off by the model's output limit keeps every entry before the cut. **Preview** lists every key, the ones to read first on top:

* rejected by the pack rules, or the example's `…` sent back;
* sentences of three or more words left in English (skipped while **Skip sentences left in English** is ticked);
* a different text where a human-reviewed one stands;
* the same English translated differently elsewhere in the reply or the pack (applied);
* one- or two-word texts identical to the English, often right as they are (applied);
* then add, update, move, delete, kept and unchanged.

**Apply** records a change set and shows it in the grid. **Export Rejected as Batch** makes a new batch of the rejected keys and English sentences, each with its `problem`.

Import also reads a flat `{ "<key>": value }` object and nested pack or diff JSON, with optional `_renames`, `_delete` (orphans; en.json keys only from a diff with `_tracking`) and `_tracking` (**Keep incoming `_tracking`** ticks itself for those).

## Export

* **Export Pack** downloads the whole pack in en.json key order, `_tracking` at the end, without empty values or deleted keys, dotted keys in en.json's structure. A pack exported from the live page lacks the `_projectInfo` notes the build strips: keep the repository copy's.
* **Export My Changes** downloads `<locale>.diff.json`: the changed keys, their `_tracking`, `_renames` for moved keys and `_delete` for removed ones.
* Not listed: `meta`, the pack's identity, and `output.gcode`, since G-code comments are always English.

## New language

**New…** beside Target asks for the locale tag and the native name, guesses the direction, and starts the pack in this browser. Export it to `language/<locale>.json` and list it in `CAMConfig.constants.languages` ([`../README.md`](../README.md)).

## Locally

Serve the repository ([`ARCHITECTURE.md`](../../ARCHITECTURE.md#running-locally)) and open `/language/comparator/`. Without the build's embedded data, commit lists come from the GitHub API and the translator notes from the served en.json. From `file://` en.json cannot load, so nothing can be checked.

| File | |
|---|---|
| `index.html` | The page and its Tools and Help dialogs. It loads no app code beyond `../language-pack-rules.js`. |
| `comparator-core.js` | `ComparatorCore`: flat keys, value equality, English fingerprints, `_tracking` trees, rename matching, JSON parsing, storage. |
| `comparator-sources.js` | `ComparatorSources`: shipped packs, Git history (embedded by the build), snapshot cache, local files. |
| `comparator-target.js` | `ComparatorTarget`: the edited pack, its flags and stamps, draft, change sets and export. |
| `comparator-llm.js` | `ComparatorLlm`: LLM batches, and replies or diffs planned against the target. |
| `comparator-tools.js` | `ComparatorTools`: the Tools dialog. |
| `comparator-grid.js` | `ComparatorGrid`: rows, filters, lazy cell editors, row actions. |
| `comparator.js` | `I18nComparator`: pack and version controls, filters, page state. |
| `comparator.css` | Its own styles. |