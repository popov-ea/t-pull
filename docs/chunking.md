# Token-aware chunking

> Part of [telegram-export](../README.md). Related: [Formats](formats.md), [AI and RAG workflows](ai-rag.md), [Presets](presets.md), [Headless CLI](cli.md).

Token chunking is optional and off by default. When enabled, the output becomes a folder:

```text
release-planning-2026-01-15/
  manifest.json
  chunk-001.toon
  chunk-002.toon
  chunk-003.toon
```

- **Budget**: 4k, 8k, 16k, 32k, 64k, 128k or a custom token count.
- **Token profile**: choose the tokenizer used to measure chunks.
- **Safety margin**: 0–20% headroom for approximate profiles.
- **Overlap**: repeat the last N messages at the start of the next chunk. Overlap counts toward the budget.
- **Threading** is selected before chunking, so token costs include automatic thread fields and Markdown parent quotes. Chunks stay chronological; a thread may cross chunk boundaries.
- Each chunk is independently usable; TOON and Markdown include a header, and `manifest.json` supplies group/topic metadata for every format.
- Zstandard compresses chunks independently.
- A message is never split. If one message exceeds the budget, it is kept alone and marked `oversized` in the manifest.
- SQLite is not chunked: it stays one searchable database, and the token total is stored in `export_meta`.

## Token profiles

| Profile | Accuracy | Use |
|---|---|---|
| **OpenAI o200k** | Exact | GPT-4o / GPT-4.1 |
| **OpenAI cl100k** | Exact | GPT-4 / GPT-3.5 |
| **Claude (approx.)** | Approximate | Claude budgeting with a safety margin |
| **Gemini (approx.)** | Approximate | Gemini budgeting with a safety margin |
| **Generic estimate** | Approximate | Fast character-based estimate, conservative for Cyrillic |

The default profile is **OpenAI o200k**. Change it for Claude/Gemini or a model-independent estimate.

Tokenizers run locally in the app. They do not call an API, require an API key, or cost money. Only sending the resulting text to a paid model/API costs tokens.
