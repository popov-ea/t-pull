import bigInt from "big-integer";
import { Api, TelegramClient } from "teleproto";
import { Logger, LogLevel } from "teleproto/extensions/Logger";
import { StringSession } from "teleproto/sessions";
import { deleteSession, readSession, writeSession } from "./config.js";
import { createProxyTransport, type ProxyConfig } from "./proxy.js";
import type {
  Account,
  Credentials,
  GroupSummary,
  TopicSummary,
} from "./types.js";

export interface LoginCallbacks {
  phoneNumber: () => Promise<string>;
  phoneCode: () => Promise<string>;
  password: (hint?: string) => Promise<string>;
  onError: (error: Error) => Promise<boolean> | void;
}

function messageTopicRoot(message: Api.TypeMessage): number | undefined {
  if (
    message instanceof Api.MessageService &&
    message.action instanceof Api.MessageActionTopicCreate
  ) {
    return message.id;
  }

  const reply = (message as { replyTo?: Api.TypeMessageReplyHeader }).replyTo;
  if (reply instanceof Api.MessageReplyHeader) {
    const top = reply.replyToTopId ?? reply.replyToMsgId;
    if (reply.forumTopic && top) return top;
  }
  return undefined;
}

function lastMessageForTopic(
  messages: Api.TypeMessage[],
  topic: Api.ForumTopic,
): { id: number; date: number } | undefined {
  let best: { id: number; date: number } | undefined;

  for (const message of messages) {
    if (!(message instanceof Api.Message) && !(message instanceof Api.MessageService)) continue;
    if (typeof message.id !== "number" || typeof message.date !== "number") continue;

    const root = messageTopicRoot(message);
    const matches = topic.id === 1 ? root === undefined || root === 1 : root === topic.id;
    if (!matches) continue;

    if (!best || message.id > best.id) {
      best = { id: message.id, date: message.date };
    }
  }

  return best;
}

export class TelegramService {
  private constructor(
    readonly client: TelegramClient,
    private readonly session: StringSession,
  ) {}

  static async create(
    credentials: Credentials,
    proxy?: ProxyConfig | null,
  ): Promise<TelegramService> {
    const saved = (await readSession()).trim();
    let session: StringSession;
    try {
      session = new StringSession(saved);
    } catch {
      await deleteSession();
      session = new StringSession("");
    }
    const logger = new Logger(LogLevel.NONE);
    const transport = proxy ? createProxyTransport(proxy) : undefined;
    const client = new TelegramClient(session, credentials.apiId, credentials.apiHash, {
      connectionRetries: 5,
      floodSleepThreshold: 300,
      baseLogger: logger,
      ...(transport ? { transport } : {}),
    });
    try {
      await client.connect();
      return new TelegramService(client, session);
    } catch (error) {
      await client.disconnect();
      if (proxy) {
        throw new Error(
          `Could not connect to Telegram through the configured proxy (${proxy.host}:${proxy.port}): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      throw error;
    }
  }

  async isAuthorized(): Promise<boolean> {
    return this.client.checkAuthorization();
  }

  async login(callbacks: LoginCallbacks): Promise<void> {
    await this.client.start(callbacks);
  }

  async saveSession(): Promise<void> {
    await writeSession(this.session.save());
  }

  async me(): Promise<Account> {
    const user = await this.client.getMe();
    if (!(user instanceof Api.User)) {
      throw new Error("Telegram did not return the signed-in account.");
    }
    const name = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
    return {
      id: user.id.toString(),
      name: name || user.username || "Telegram account",
      username: user.username,
      phone: user.phone,
    };
  }

  async groups(): Promise<GroupSummary[]> {
    const [main, archived] = await Promise.all([
      this.client.getDialogs({ archived: false }),
      this.client.getDialogs({ archived: true }).catch(() => []),
    ]);
    const seen = new Set<string>();
    const result: GroupSummary[] = [];

    for (const dialog of [...main, ...archived]) {
      if (!dialog.isGroup || !dialog.id) continue;
      const id = dialog.id.toString();
      if (seen.has(id)) continue;
      seen.add(id);

      const entity = dialog.entity;
      const isChannel = entity instanceof Api.Channel;
      result.push({
        id,
        title: dialog.title ?? dialog.name ?? "Untitled group",
        username: isChannel ? entity.username : undefined,
        archived: Boolean(dialog.archived),
        isForum: isChannel && Boolean(entity.forum),
        dialog,
      });
    }

    return result;
  }

  async topics(group: GroupSummary): Promise<TopicSummary[]> {
    const peer = group.dialog.inputEntity;
    const topics: TopicSummary[] = [];
    const seen = new Set<number>();
    const cursors = new Set<string>();
    let offsetDate = 0;
    let offsetId = 0;
    let offsetTopic = 0;

    for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
      const page = await this.client.getForumTopics(peer, {
        offsetDate,
        offsetId,
        offsetTopic,
        limit: 100,
      });

      if (page.topics.length === 0) break;

      for (const topic of page.topics) {
        if (!(topic instanceof Api.ForumTopic) || seen.has(topic.id)) continue;
        seen.add(topic.id);
        topics.push({
          id: topic.id,
          title: topic.title || (topic.id === 1 ? "General" : `Topic ${topic.id}`),
          pinned: Boolean(topic.pinned),
          closed: Boolean(topic.closed),
        });
      }

      if (page.count > 0 && seen.size >= page.count) break;

      const last = [...page.topics]
        .reverse()
        .find((topic): topic is Api.ForumTopic => topic instanceof Api.ForumTopic);
      if (!last) break;

      const lastMessage = lastMessageForTopic(page.messages, last);
      const nextDate = lastMessage?.date ?? last.date;
      const nextId = lastMessage?.id ?? 0;
      const nextTopic = last.id;
      const cursor = `${nextDate}:${nextId}:${nextTopic}`;

      if (cursors.has(cursor)) break;
      cursors.add(cursor);

      if (nextDate === offsetDate && nextId === offsetId && nextTopic === offsetTopic) break;

      offsetDate = nextDate;
      offsetId = nextId;
      offsetTopic = nextTopic;
    }

    return topics;
  }

  async estimate(group: GroupSummary, topicId: number | null): Promise<number | undefined> {
    try {
      const peer = group.dialog.inputEntity;
      const result =
        topicId !== null && topicId !== 1
          ? await this.client.invoke(
              new Api.messages.GetReplies({
                peer,
                msgId: topicId,
                offsetId: 0,
                offsetDate: 0,
                addOffset: 0,
                limit: 1,
                maxId: 0,
                minId: 0,
                hash: bigInt.zero,
              }),
            )
          : await this.client.invoke(
              new Api.messages.GetHistory({
                peer,
                limit: 1,
                offsetDate: 0,
                offsetId: 0,
                minId: 0,
                maxId: 0,
                addOffset: 0,
                hash: bigInt.zero,
              }),
            );
      return "count" in result ? result.count : undefined;
    } catch {
      return undefined;
    }
  }

  async logout(): Promise<void> {
    try {
      await this.client.logOut();
    } finally {
      await deleteSession();
    }
  }

  async resetSession(): Promise<void> {
    await deleteSession();
    this.session.delete();
    try {
      await this.client.disconnect();
    } catch {
      // The connection may already be closed.
    }
  }

  async close(): Promise<void> {
    await this.client.disconnect();
  }
}
