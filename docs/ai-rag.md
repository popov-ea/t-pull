# AI, LLM and RAG workflows

> Part of [telegram-export](../README.md). Related: [Chunking](chunking.md), [Presets](presets.md), [Vector push](vector-push.md), [Formats](formats.md), [Privacy](privacy.md).

The exporter prepares data; it does not call a chat model, summarize conversations or create embeddings during export. Token counting is local, and `push` is a separate command that calls only the embedding provider you choose.

## Path 1: chunk files for direct LLM context

```bash
telegram-export-cli export \
  --chat "Product community" \
  --output ./exports/product-community \
  --format toon \
  --threading nested \
  --max-tokens 8000 \
  --tokenizer o200k \
  --chunk-overlap 1
```

This writes a folder with `manifest.json` and `chunk-001.toon`, `chunk-002.toon`, ... Each chunk stays under the token budget (unless a single message is oversized), no message is split, and the manifest records token counts, message IDs, date ranges and per-chunk SHA-256. Use the OpenAI tokenizer profiles for exact GPT budgeting, or Claude/Gemini/generic profiles with a safety margin for approximate budgets.

## Path 2: SQLite or JSONL plus a vector database

```bash
# Structured source for retrieval and analysis
telegram-export-cli export \
  --chat "Product community" \
  --output ./exports/product-community.sqlite \
  --format sqlite \
  --threading nested

# One Qdrant point per message; reruns embed only new/changed messages
telegram-export-cli push \
  --input ./exports/product-community.sqlite \
  --collection product-community \
  --embeddings openai
```

`push` accepts a single JSONL or SQLite export, not a chunk folder. It stores one point per message with deterministic IDs and a content hash, so a rerun skips unchanged messages. Use `--embeddings ollama` for a local model, or `--embeddings none --embeddings-file vectors.jsonl` for precomputed vectors.

## Path 3: deterministic extraction presets

```bash
telegram-export-cli export \
  --chat "Product community" \
  --output ./exports/qa.jsonl \
  --preset qa

telegram-export-cli export \
  --chat "Product community" \
  --output ./exports/decisions.jsonl \
  --preset decisions \
  --redact strict
```

Presets replace the transcript with a small JSONL dataset: a header containing the system prompt, then QA pairs, decisions or action items with source message IDs. They are heuristic and offline; review the output before using it as training or evaluation data.

## Choosing an output

- **Python/pandas:** JSONL; each line is one object.
- **SQL and joins:** SQLite with `messages`, `messages_fts` and `threads`.
- **Long conversations within a context window:** chunked TOON or JSONL with a manifest.
- **Human reading:** Markdown.
- **Vector retrieval:** SQLite/JSONL + `push` to Qdrant.
- **Privacy:** redact before sharing or uploading; use local Ollama/BYO embeddings when text must not leave the machine.

```python
import json

with open("release-planning.jsonl", encoding="utf-8") as f:
    messages = [json.loads(line) for line in f if line.strip()]
```
