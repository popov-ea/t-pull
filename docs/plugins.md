# Formatter plugins

> Part of [telegram-export](../README.md). Related: [Headless CLI](cli.md), [Formats](formats.md), [Development](development.md).

Formatter plugins are an explicit, opt-in extension point for custom output formats. They are **CLI-only in this version**: the TUI never loads or executes plugin code, and a profile with `formatter` is shown in Profiles but cannot be applied there. Plugin profiles work with `telegram-export-cli export --profile <name>` and with the equivalent flags.

> **Full trust.** A formatter plugin is arbitrary local code. It runs inside the exporter process with the same permissions as your user, can read the messages being exported and can access anything else your process can. Only install or reference plugins you would run yourself. The exporter does not sandbox plugins.

## Public contract

The documented API is the `telegram-export/formatter` subpath of this package:

```ts
import {
  defineFormatter,
  type FormatterContextV1,
  type FormatterInstanceV1,
  type NormalizedMessage,
} from "telegram-export/formatter";

export const apiVersion = 1;
export const name = "csv";

export function create(context: FormatterContextV1): FormatterInstanceV1 {
  return {
    async init() {
      await context.write("id,date,text\n");
    },
    async onBatch(messages: NormalizedMessage[]) {
      for (const message of messages) {
        await context.write(`${message.id},${message.date},${JSON.stringify(message.text)}\n`);
      }
    },
    async finalize() {},
  };
}

export default defineFormatter({ apiVersion, name, create });
```

A plugin module may use named exports (`apiVersion`, `name`, `create`) or a default export object with the same fields. `apiVersion` must be `1`; a mismatch fails with exit code 2 and names the expected and actual version. `create(context, options)` is called once per export and must return an object with `onBatch` and `finalize`; `init` and `abort` are optional.

- `NormalizedMessage` is plain data: `{ id, date, text, senderId?, senderName?, replyToId?, replyToExported?, threadRootId?, editedAt?, media? }`. Redaction, media downloading and threading run before it is built, so `text`, sender fields and thread fields already contain the exported values. Message ids stay numeric even when sender ids are redacted.
- `FormatterContextV1` provides `write(text)` and `countTokens(text)`. Writes append to a partial file; the exporter renames it into place only after `finalize()` resolves. `outputPath` is the partial path and `finalPath` is the final path. Token and byte counts from writes are reported like built-in formats.
- The plugin receives all six fields with nested threading, `format: "plugin"`, `compression: "none"` and chunking off. Media entries carry the downloaded `path`, `size`, `mime` and `sha256`. Redaction exposes only `mode` and `ids`, never the replacement map.
- The interface is TypeScript-friendly but plain ESM at runtime. The package is currently private: reference the built output with `npm run build` from a checkout, or point at an installed/checked-out copy of `dist/public/formatter.js`. `examples/formatters/csv.mjs` is a complete reference implementation.

```bash
npm run build
telegram-export-cli export \
  --chat -1001234567890 \
  --output ./messages.csv \
  --formatter ./examples/formatters/csv.mjs \
  --formatter-options '{"separator":";","columns":["id","date","sender_name","text"]}'
```

Options are plugin-defined JSON. They may contain API keys or other secrets, so the exporter never logs or persists them: `optionsHash` is the SHA-256 of the canonical JSON (sorted keys) and `moduleHash` is the SHA-256 of the module file when the module is a path. The state `settings_hash`, the `.meta.json` sidecar and the `--json-logs` summary contain the module, plugin name, API version and hashes only. Invalid JSON or a plugin whose `apiVersion`, `name` or `create` is missing fails with exit code 2 before connecting to Telegram.

## Limits

Plugin exports are deliberately small in v1:

- Single file, text only. The plugin writes through `context.write`; the exporter owns the partial file and the final rename.
- No chunking, zstd compression, resume or incremental mode. `--max-tokens`, `--compression zstd`, `--resume` and `--incremental` are rejected with exit code 2; `--restart` discards a leftover partial.
- No default extension: pass `--output` explicitly (or set `output` in a profile). The path must not be a directory.
- `--preset` and `--format` cannot be combined with a plugin; the plugin defines the format. State rows and the sidecar record `format: "plugin"`.
- A plugin failure is reported with the plugin name and the export stage. The message text and options are not echoed, and the `.partial` file is kept.

The example CSV plugin writes a header in `init` and one escaped row per message in `onBatch`. It supports `separator` (default `,`) and `columns` (default `id,date,sender_id,sender_name,reply_to_id,thread_root_id,text`); available columns also include `reply_to_exported`, `edited_at` and `media_type`, `media_path`, `media_size`, `media_mime`, `media_sha256`. Quotes, commas, newlines and null values are handled. The conformance suite in `test/plugin-conformance.test.mjs` doubles as executable documentation.
