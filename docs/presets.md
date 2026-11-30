# Structured extraction presets

> Part of [telegram-export](../README.md). Related: [AI and RAG workflows](ai-rag.md), [Formats](formats.md), [Privacy](privacy.md), [Headless CLI](cli.md).

`--preset qa|decisions|action-items` replaces the regular transcript with a small, deterministic JSONL dataset meant for LLM prompts and RAG pipelines. Extraction is heuristic and offline: there are no LLM or network calls. The first line is a header object, every following line is one extracted item with its source message IDs.

```bash
telegram-export-cli export --chat -1001234567890 --output ./qa.jsonl --preset qa
telegram-export-cli export --chat "Release planning" --output ./decisions.jsonl --preset decisions --redact strict
telegram-export-cli export --preset action-items --chat -1001234567890 --compression zstd
```

```json
{"type":"header","schema_version":1,"preset":"qa","system_prompt":"You are given question-answer pairs extracted from a Telegram group. Use them to answer questions accurately and cite the source message IDs.","generated_at":"2026-01-15T10:00:00.000Z","rules_hash":"…","rules":{"schemaVersion":1,"qa":{"questionCues":["\\?\\s*$"],"maxGapMessages":2,"requireQuestionMark":true},"decisions":{…},"action-items":{…}},"source":{"chat_id":"-1001234567890","chat_title":"Release planning","topic_id":null},"options":{"format":"jsonl","compression":"none","fields":["id","date","sender_id","sender_name","reply_to_id","edited_at"],"threading":"nested","chunking":false,"range":{"since":null,"until":null,"limit":null},"redaction":null,"media":null}}
{"type":"qa","preset":"qa","question":"What is the release plan?","answer":"We release Friday.","question_id":1,"answer_id":2,"question_date":"2026-01-15T10:01:00.000Z","answer_date":"2026-01-15T10:02:00.000Z","question_sender":"Alex","answer_sender":"Maria","thread_root_id":1}
```

A preset always forces `format: jsonl`, all six fields and `threading: nested`, because the extractor needs ids, dates, senders and thread roots. Compression `none` and `zstd` are allowed; `--format` with a non-JSONL value, chunking (`--max-tokens` or an enabled profile/config), `--incremental` and `--resume` are rejected with exit code 2 before connecting. The output path must end with `.jsonl` (or `.jsonl.zst` for zstd); the default path uses the JSONL extension. `--restart` discards an unfinished preset partial, and `--overwrite` replaces an existing final file.

In the TUI, the **Preset** screen appears after Group and Topic. Choosing None keeps the normal export; choosing QA pairs, Decisions or Action items sets compression and validates the effective rules file before continuing to Range. The run then skips Fields, Format, Threading, Chunking and Mode. Review shows the preset name, the fixed all-fields/nested/unchunked settings and one JSONL dataset, and the output path must end with `.jsonl` or `.jsonl.zst`. A profile can select the preset and a custom rules path.

Presets are single-file only in this version: chunking is not implemented for them. A preset partial is never resumed; start a new export with `--restart` or discard it in the TUI.

Heuristics:

- `qa` pairs a question with a direct reply to it, or with the next non-question message within `maxGapMessages` (2 by default). Questions that are never answered are skipped, and questions are never paired with questions.
- `decisions` emits one item per message matching the first decision cue. The item carries up to `contextBefore` (2) preceding and `contextAfter` (1) following messages. English and Russian cues are built in (`decided`, `agreed`, `approved`, `we will`, `final`, `consensus`, `решили`, `договорились`, `согласовали`, `утвердили`, `принято`, `итог`, …).
- `action-items` emits one item per matching message with `contextBefore` (1) and `contextAfter` (0), and extracts an optional assignee from `@mention`, `assign to X`, `X, please` and Russian equivalents (`поручаю`, `назначить`, `X, пожалуйста`, …).

All matching is deterministic, in source message order; decision and action items are deduplicated by source message id. Redaction runs before extraction: item text and sender fields contain the redacted values, never raw ones, and logs and errors never include message text. QA items carry `question_media`/`answer_media`, and decision/action items carry `media` when the source message has an attachment and media downloading is enabled; the normal media flow is the only one used.

Preset rules can be overridden with a JSON file. Missing files use the defaults; provided keys override, and cue arrays replace the whole array. Unknown keys, invalid regular expressions, negative or non-integer windows and a wrong `schema_version` are configuration errors.

```json
{
  "schema_version": 1,
  "presets": {
    "qa": {
      "question_cues": ["\\?\\s*$", "\\bвопрос\\b"],
      "max_gap_messages": 2,
      "require_question_mark": true
    },
    "decisions": {
      "cues": ["\\bdecided\\b", "решили"],
      "context_before": 2,
      "context_after": 1
    },
    "action-items": {
      "cues": ["\\bplease\\b", "нужно"],
      "context_before": 1,
      "context_after": 0,
      "assignee_cues": ["@[\\p{L}\\p{N}_]{2,}", "assign(?:ed)?\\s+to\\s+([\\p{L}][\\p{L}\\p{N}_.-]*)"]
    }
  }
}
```

The resolved path is `--preset-rules`, then `TELEGRAM_EXPORT_PRESET_RULES`, then `~/.config/telegram-export/presets.json`. The effective rules are written into the header and covered by `rules_hash`; `hashSettings()` includes the preset name and rules hash only when a preset is selected, so historical hashes and non-preset outputs are unchanged. State rows store `preset` and `preset_rules_hash`, and the sidecar adds `preset: {name, rules_hash}` and `preset_schema_version: 1` only for preset runs.
