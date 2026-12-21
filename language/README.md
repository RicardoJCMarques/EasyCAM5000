# Language packs

The interface text of both apps: one JSON pack per language. [`language-manager.js`](./language-manager.js) (`ROOT.i18n`) loads them and words every string; [`language-pack-rules.js`](./language-pack-rules.js) (`PackRules`) holds the rules a pack must keep, shared by the apps, the custom-file check and the comparator.

| File | |
|---|---|
| `en.json` | English: the complete reference every pack is checked against. Its `_schema` block is the format, written for translators. |
| `<locale>.json` | A translation. A key it leaves out shows in English. Its optional trailing `_tracking` block holds `tree` (`1` human-reviewed, `0` LLM or unreviewed) and `src` (per key, a fingerprint of the English the text was made or reviewed against); the comparator writes both. |
| `language-manager.js` | Loading, lookup with fallbacks, plurals, lists, static markup. |
| `language-pack-rules.js` | Tokens, tags, plurals and empty values: what makes a string fit its English text. |
| [`comparator/`](./comparator/README.md) | A page for reviewing and editing packs side by side with English, live at <https://cam.eltryus.design/language/comparator/>. |

## How a pack is used

* `CAMConfig.constants.languages` in `config.js` lists the languages the picker offers, each named in its own language. A listed pack is fetched when it is chosen; `ar.json` ships unlisted until right-to-left support exists.
* A lookup walks a chain: the chosen pack, its `meta.fallback`, its base language when listed (`pt` for `pt-BR`), then English. In each pack, `apps.<app>.<key>` is tried before `<key>`, so the apps can word one thing differently.
* English is embedded in both apps; every pack, English included, also ships as a file. Top-level `_` keys (`_projectInfo`, `_schema`, `_tracking`) are ignored at runtime and stripped by the production build.
* `?lang=<locale>` picks a language and saves it. `?lang=en-XA` shows a pseudo-locale for one visit: any text still plain on screen bypasses the pack.
* G-code comments (`output.gcode`) are always English: a control reads them. SVG comments follow the interface language.
* `[...i18n.reported]` in the console lists every missing key the session met.

## What a translation keeps

Each string keeps the shape of its English text. The details, with examples, are in en.json's `_schema`.

* **Tokens.** Every `{name}` and `{name:unit}`, written the same; their order is free. `{app}` may be added or left out. `{{name}}` prints `{name}` and takes no value.
* **Tags.** `<name>words</name>`: translate the words, keep the tags. `<name/>`: move it where the grammar needs it, never drop it. Text shown as markup keeps only `<strong>`, `<em>`, `<code>` and `<br/>`.
* **Plurals.** An object of the CLDR forms the language uses (`zero`, `one`, `two`, `few`, `many`, `other`; `other` is required), allowed wherever the English text receives `{count}`. A form may leave `{count}` out.
* **No empty strings.** Leave the key out and English shows.
* **Keys** say what the text is for, and never change once shipped. A key English lacks is a defect.

## Reviewing or adding a language

1. Open the comparator with the pack on the right, for example <https://cam.eltryus.design/language/comparator/?right=de.json>, and filter **To Do**. Packs without `_tracking` work directly.
2. Once per pack, record the English it was translated against: set Source to that en.json commit (or the current one, if the pack is in step), then **Tools → Stamp EN from Source**. From then on **EN Changed** lists the keys whose English moved.
3. Moved keys: set Source to the older en.json, filter **Moved / Matching Keys** and use **Move Here**, then **Prune Orphans**. LLM work: **Tools → Prepare Batch**, give the prompt or file to an LLM, paste the reply back, **Preview** and **Apply**; the grid then shows that change set to approve, edit, ↶ or **Undo Set**.
4. Review with **✓ Approve (1)**, **↺ Mark LLM (0)** and **✓ Confirm EN (1)**, then read the rest against the app in that language.
5. **Export Pack** for the whole pack, or **Export My Changes** for a diff, and send it, for example in a [Discussion](https://github.com/RicardoJCMarques/EasyCAM5000/discussions).
6. To try it in the app first, give its `meta.locale` a private tag (`de-x-test`) and drop it onto either app as a custom file ([`core/CUSTOM.md`](../core/CUSTOM.md)). **New…** in the comparator starts a pack for a language that does not ship yet.

A new language also needs its file, `language/<locale>.json`, whose `meta` gives `kind` (`language`), `locale` (the file name), `name`, `dir` and `fallback`, and an entry in `CAMConfig.constants.languages`. The build stops when a listed locale has no file.