import type { Api } from "teleproto";
import { formatIsoDate, senderDisplayName } from "./format.js";
import type { ParentPreview, ThreadInfo } from "./types.js";

export interface ThreadIndexOptions {
  previews?: boolean;
}

export interface ThreadSeed {
  id: number;
  threadRootId: number | null;
}

/**
 * Streaming union-find over exported message IDs.
 *
 * Messages must be resolved oldest-first. A reply target that has not been
 * seen yet is treated as an orphan and becomes the thread root of its thread.
 * Only already-exported messages get parent previews for Markdown.
 */
export class ThreadIndex {
  private readonly parents = new Map<number, number>();
  private readonly exported = new Set<number>();
  private readonly previews = new Map<number, ParentPreview>();
  private readonly keepPreviews: boolean;

  constructor(options: ThreadIndexOptions = {}) {
    this.keepPreviews = options.previews ?? false;
  }

  /**
   * Restores the ids and thread roots of rows that are already in a resumed
   * output. Call before resolving new messages so replies across the resume
   * boundary keep the same thread columns as a clean run.
   */
  seed(records: readonly ThreadSeed[]): void {
    for (const record of records) {
      this.exported.add(record.id);
      this.parents.set(record.id, record.threadRootId ?? record.id);
    }
  }

  resolve(message: Api.Message): ThreadInfo {
    const id = message.id;
    const parentId = message.replyToMsgId;
    let threadRootId: number;
    let replyToExported: boolean | null;
    let parent: ParentPreview | undefined;

    if (parentId === undefined) {
      replyToExported = null;
      threadRootId = id;
      this.parents.set(id, id);
    } else if (this.exported.has(parentId)) {
      replyToExported = true;
      threadRootId = this.find(parentId);
      this.parents.set(id, threadRootId);
      parent = this.previews.get(parentId);
    } else {
      replyToExported = false;
      threadRootId = this.find(parentId);
      this.parents.set(id, threadRootId);
    }

    this.exported.add(id);
    if (this.keepPreviews) {
      this.previews.set(id, {
        id,
        text: message.message.replace(/\s+$/u, ""),
        date: formatIsoDate(message.date),
        senderName: senderDisplayName(message),
      });
    }

    return {
      replyToId: parentId ?? null,
      replyToExported,
      threadRootId,
      parent,
    };
  }

  private find(id: number): number {
    let root = id;
    let next = this.parents.get(root);
    while (next !== undefined && next !== root) {
      root = next;
      next = this.parents.get(root);
    }

    let current = id;
    while (current !== root) {
      const parent = this.parents.get(current);
      if (parent === undefined) break;
      this.parents.set(current, root);
      current = parent;
    }

    return root;
  }
}
