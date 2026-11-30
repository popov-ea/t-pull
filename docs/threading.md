# Conversation threading

> Part of [telegram-export](../README.md). Related: [Formats](formats.md), [Incremental and resume](incremental-resume.md), [Headless CLI](cli.md).

The **Threading** screen chooses how replies are represented. Threading is computed while messages stream oldest-first, so no second pass or persistent thread index is needed.

| Mode | JSONL, TOON and SQLite | Markdown |
|---|---|---|
| **Flat** (default) | Current behavior. `reply_to_id` is included only when selected in Fields. | Current behavior. `> Replying to #id` appears only when Reply target is selected. |
| **Nested** | Adds `reply_to_id`, `reply_to_exported` and `thread_root_id` after the selected fields. | Quotes the immediate parent; no `Replying to` line. |
| **Both** | Same automatic fields as Nested. | Keeps `> Replying to #id` and adds the quoted immediate parent. |

Automatic thread fields:

| Field | Value |
|---|---|
| `reply_to_id` | Parent message ID, or `null` for a root. |
| `reply_to_exported` | `true` when the parent is in the export, `false` for an orphan, `null` for a root. |
| `thread_root_id` | Root message ID. For an orphan, the missing parent ID. |

For example, root `#101` has `reply_to_id: null`, `reply_to_exported: null` and `thread_root_id: 101`. A reply to `#101` has `reply_to_id: 101`, `reply_to_exported: true` and `thread_root_id: 101`. A reply to a missing `#999` has `reply_to_id: 999`, `reply_to_exported: false` and `thread_root_id: 999`.

Thread roots are deterministic for the same exported message set. There is no general cross-run thread index: exporting disjoint ranges may change an orphan's root if the missing parent is included in another export. Incremental exports are the exception: JSONL, TOON and SQLite seed the thread index from the previous output, so a reply to an older message keeps the same root and `reply_to_exported: true`. Markdown has no machine-readable thread fields and keeps its existing behavior.

A three-level chain such as `101 → 102 → 104` quotes only the immediate parent (`#102`), not the whole chain. With Nested, the existing example renders:

```markdown
**Dmitry** · 2026-01-15 10:07
> **Maria** · 2026-01-15 10:03
> Thanks @alex. I'll add the notes to #planning.
16:00 works for me. See #release for the updated link.
```

With Both, the same message starts with the flat reply line:

```markdown
**Dmitry** · 2026-01-15 10:07
> Replying to #102
> **Maria** · 2026-01-15 10:03
> Thanks @alex. I'll add the notes to #planning.
16:00 works for me. See #release for the updated link.
```

The quote header includes sender and date only when those fields are selected; the parent text is always quoted. Parent text lines are prefixed with `> `. An orphan reply in Nested shows `> (message #999 was not exported)`; in Both it shows both `> Replying to #999` and `> (message #999 was not exported)`.

SQLite always adds `reply_to_exported INTEGER` and `thread_root_id INTEGER` to `messages`, indexes `reply_to_id` and `thread_root_id`, stores the mode in `export_meta.threading`, and creates a `threads` view:

| Column | Meaning |
|---|---|
| `root_id` | `thread_root_id` |
| `message_count` | Number of exported messages in the thread |
| `started_at` | Earliest `date` in the thread |
| `root_exported` | Whether `root_id` exists in `messages` |

```sql
SELECT root_id, message_count, started_at, root_exported
FROM threads
ORDER BY started_at;
```

In Flat mode `thread_root_id` and `reply_to_exported` stay `NULL`, and `threads` returns no rows. JSONL and TOON add no automatic fields in Flat mode.
