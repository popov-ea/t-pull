# Interactive TUI

> Part of [telegram-export](../README.md). Related: [Profiles](profiles.md), [Headless CLI](cli.md), [Formats](formats.md), [Privacy](privacy.md).

## Screens and flow

The flow is:

```
Home → Group → Topic (forums only) → Preset → Fields → Range → Format → Threading → Chunking → Privacy → Output → Media → Mode → Review → Running → Result
```

Choosing a preset on the **Preset** screen skips Fields, Format, Threading, Chunking and Mode, so that run goes Preset → Range → Privacy → Output → Media → Review.

- **Group** lists groups and supergroups, including archived ones. Type to filter by title, username, or ID.
- **Topic** appears for groups with topics enabled. Choose a topic or **Entire group**. The General topic is listed as a normal topic.
- **Preset** chooses None, QA pairs, Decisions or Action items. None keeps the normal export. A preset replaces the transcript with a single JSONL dataset: a header line with a system prompt, then one item per extraction. The screen shows the effective rules path and a note that the cues can be overridden in that JSON file; the path is not edited there. Compression can be None or Zstandard. Presets force all six fields, JSONL and nested threading, ignore Fields, Format and Threading, and cannot be chunked, resumed or extended incrementally. Range, Privacy, Output and Media still apply. The output path must end with `.jsonl` (or `.jsonl.zst` with Zstandard).
- **Fields** selects the metadata to include. `text` is always exported. Presets skip this screen and always use all six fields.
- **Range** optionally sets a `since` date, an `until` date, and a maximum message count. Dates are UTC and inclusive. Leave a field empty for no restriction.
- **Format** chooses TOON (default), JSONL, Markdown or SQLite. Each option shows what it is best for. Use Space on the Compression row to enable Zstandard. Presets skip this screen and force JSONL; compression is chosen on the Preset screen.
- **Threading** chooses Flat (current behavior), Nested or Both. Nested/Both add automatic thread fields to structured formats and quote immediate parents in Markdown.
- **Chunking** optionally splits text exports under a token budget, repeats the last N messages for context, and writes a manifest for RAG.
- **Privacy** optionally redacts message text and sender IDs. Text modes are None, Basic (best-effort email, phone, IBAN, card numbers and token-bearing URLs) and Strict (also display names and usernames of senders seen in the export, and @mentions). Sender ID modes are None, Hash (a stable salted hash) and Placeholder (`<USER_n>`). The screen shows the effective map path and creates or updates the map with mode `0600` before you continue, because the map contains the original values. It also warns that redaction is best-effort. The path is not edited here; a profile can preset it along with both modes.
- **Output** sets the file or folder path; the extension follows the selected format. `~` expands to your home directory, and missing folders are created. If the path already exists, the app asks before replacing it.
- **Media** chooses None, Photos or All. Photos downloads photos only; All enables the Photo, Video, Audio and Document toggles, and at least one type stays selected. When media is on, the maximum declared file size cycles through 10 MB, 50 MB, 200 MB and 1 GB. The screen shows the effective directory and creates or validates it when you continue, so an unusable path fails before Mode or Review. The default is the sibling `<output>.media`; the path is not edited here, but a profile can preset it along with the mode, types and size.
- **Mode** chooses Full export or Incremental append. Incremental append requires an uncompressed single-file output with chunking off and a completed export with the same chat, settings and path. Edited messages are skipped until edit history exists.
- **Review** shows the full configuration, including the mode. Nothing is written until you press Enter. Press `s` to save the current settings as a named profile.
- **Running** shows progress and can be cancelled with Esc or Ctrl+C.

**Home → Profiles** loads saved settings. Applying a profile fills fields, format, compression, threading, chunking, a structured preset and its rules path, redaction (text mode, sender ID mode and map path), media downloads, range, overwrite and mode, then starts the export flow at **Group**. The profile chat is used as the initial group search, and the output path plus forum topic are applied only when you choose the group that matches that chat. Otherwise the normal suggested output is used and the topic is not preselected. Profiles are stored in `~/.config/telegram-export/profiles.json` by default (or `TELEGRAM_EXPORT_PROFILES`), and the CLI can use the same file with `--profile`.

Saving from Review writes or replaces the named profile. Saving an existing name updates it in place and the Review screen says `Updated profile <name>.`; a new name says `Saved profile <name>.` The TUI never deletes profiles; edit the JSON file to remove one. A profile can select a structured extraction preset: the Profiles screen shows its name, applying it opens the Preset screen with that selection, and saving from Review writes `preset` plus a custom `preset_rules` path when one is set.

## Keyboard shortcuts

| Key | Action |
|---|---|
| `↑` `↓` | Move between items or fields |
| `←` `→` | Cycle the media mode or maximum size on the Media screen; cycle a Privacy setting |
| `Enter` | Select, continue, start, or cycle a setting |
| `Esc` | Go back; while exporting, cancel |
| `Space` | Toggle a metadata field or a media type; toggle compression on the Format screen; cycle a Media or Privacy setting |
| `a` / `n` | Select all / no metadata fields |
| `q` | Quit from the home screen or result screen |
| `?` | Open help from the home screen |
| `Ctrl+C` | Quit, except while exporting, where it cancels the export |
| `c` | On a sign-in error, erase stored API credentials and open setup |
