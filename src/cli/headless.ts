import { describeError } from "../core/errors.js";
import {
  DEFAULT_MEDIA_MAX_BYTES,
  normalizeMediaTypes,
} from "../core/media.js";
import {
  emptyProfilesFile,
  loadProfilesFile,
  ProfileError,
  profileHash,
  resolveProfilesPath,
  type ProfilesFile,
} from "../core/profiles.js";
import { TelegramService } from "../core/telegram.js";
import type { GroupSummary, TopicSummary } from "../core/types.js";
import {
  CliUsageError,
  parseExportCommand,
  parseListChatsCommand,
  parseListProfilesCommand,
  parseListTopicsCommand,
} from "./args.js";
import { loadCredentialsOrFail, resolveChat } from "./chat.js";
import {
  parsePushCommand,
  pushHelpText,
  runPushCommand,
} from "./push.js";
import {
  AUTH_HINT,
  CliFailure,
  CREDENTIAL_HINT,
  EXIT_AUTH,
  EXIT_CONFIG,
  EXIT_PARTIAL,
  EXIT_SUCCESS,
  Reporter,
  classifyServiceError,
  errorMessage,
  helpText,
  humanErrorText,
  readVersion,
  usageHuman,
  type CliDeps,
  type CliWriter,
} from "./report.js";
import { runExportCommand } from "./export-command.js";

export {
  EXIT_SUCCESS,
  EXIT_CONFIG,
  EXIT_AUTH,
  EXIT_FLOOD,
  EXIT_PARTIAL,
  type CliDeps,
  type CliWriter,
} from "./report.js";

function formatGroupTable(groups: readonly GroupSummary[]): string {
  if (groups.length === 0) return "No groups found.\n";
  const rows = groups.map((group) => ({
    id: group.id,
    title: group.title,
    username: group.username ? `@${group.username}` : "",
    flags: [
      group.archived ? "archived" : undefined,
      group.isForum ? "forum" : undefined,
    ]
      .filter(Boolean)
      .join(","),
  }));
  const idWidth = Math.max(2, ...rows.map((row) => row.id.length));
  const titleWidth = Math.max(5, ...rows.map((row) => row.title.length));
  const usernameWidth = Math.max(
    8,
    ...rows.map((row) => row.username.length),
  );
  const header =
    `${"ID".padEnd(idWidth)}  ${"TITLE".padEnd(titleWidth)}  ` +
    `${"USERNAME".padEnd(usernameWidth)}  FLAGS\n`;
  const body = rows
    .map(
      (row) =>
        `${row.id.padEnd(idWidth)}  ${row.title.padEnd(titleWidth)}  ` +
        `${row.username.padEnd(usernameWidth)}  ${row.flags}`,
    )
    .join("\n");
  return `${header}${body}\n`;
}

interface ProfileListRow {
  name: string;
  chat: string | null;
  output: string | null;
  format: string | null;
  mode: string;
  fast: boolean;
  redaction: string;
  redact_ids: string;
  media: string;
  media_types: string[];
  media_max_size: number;
  media_dir: string | null;
  preset: string;
  preset_rules: string | null;
  formatter: string | null;
  hash: string;
}

function formatProfileTable(rows: readonly ProfileListRow[]): string {
  if (rows.length === 0) return "No profiles found.\n";
  const widths = {
    name: Math.max(4, ...rows.map((row) => row.name.length)),
    chat: Math.max(4, ...rows.map((row) => (row.chat ?? "-").length)),
    format: Math.max(6, ...rows.map((row) => (row.format ?? "-").length)),
    mode: Math.max(4, ...rows.map((row) => row.mode.length)),
    fast: 4,
    redaction: Math.max(
      9,
      ...rows.map((row) => row.redaction.length),
    ),
    media: Math.max(5, ...rows.map((row) => row.media.length)),
    formatter: Math.max(
      9,
      ...rows.map((row) => (row.formatter ?? "-").length),
    ),
  };
  const header =
    `${"NAME".padEnd(widths.name)}  ${"CHAT".padEnd(widths.chat)}  ` +
    `${"FORMAT".padEnd(widths.format)}  ${"MODE".padEnd(widths.mode)}  ` +
    `${"FAST".padEnd(widths.fast)}  ` +
    `${"REDACTION".padEnd(widths.redaction)}  ` +
    `${"MEDIA".padEnd(widths.media)}  ` +
    `${"FORMATTER".padEnd(widths.formatter)}  OUTPUT\n`;
  const body = rows
    .map(
      (row) =>
        `${row.name.padEnd(widths.name)}  ` +
        `${(row.chat ?? "-").padEnd(widths.chat)}  ` +
        `${(row.format ?? "-").padEnd(widths.format)}  ` +
        `${row.mode.padEnd(widths.mode)}  ` +
        `${(row.fast ? "yes" : "-").padEnd(widths.fast)}  ` +
        `${row.redaction.padEnd(widths.redaction)}  ` +
        `${row.media.padEnd(widths.media)}  ` +
        `${(row.formatter ?? "-").padEnd(widths.formatter)}  ${row.output ?? "-"}`,
    )
    .join("\n");
  return `${header}${body}\n`;
}

async function runListChatsCommand(
  json: boolean,
  deps: CliDeps,
  stdout: CliWriter,
  stderr: CliWriter,
): Promise<number> {
  let service: TelegramService | undefined;
  try {
    const credentials = await loadCredentialsOrFail(deps);
    if (!credentials) {
      throw new CliUsageError(
        `Telegram API credentials are missing. ${CREDENTIAL_HINT}`,
      );
    }

    try {
      service = await (
        deps.createService ?? TelegramService.create
      )(credentials);
    } catch (error) {
      throw classifyServiceError(error, "startup");
    }

    let authorized: boolean;
    try {
      authorized = await service.isAuthorized();
    } catch (error) {
      throw classifyServiceError(error, "runtime");
    }
    if (!authorized) {
      throw new CliFailure(EXIT_AUTH, {
        message: "Not signed in to Telegram.",
        hint: AUTH_HINT,
        fatalAuth: true,
      });
    }

    let groups: GroupSummary[];
    try {
      groups = await service.groups();
    } catch (error) {
      throw classifyServiceError(error, "runtime");
    }

    if (json) {
      stdout.write(
        `${JSON.stringify(
          groups.map((group) => ({
            id: group.id,
            title: group.title,
            username: group.username ?? null,
            archived: group.archived,
            is_forum: group.isForum,
          })),
          null,
          2,
        )}\n`,
      );
    } else {
      // Stdout is reserved for machine-readable output. The human table goes
      // to stderr, like progress and diagnostics.
      stderr.write(formatGroupTable(groups));
    }
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr.write(humanErrorText(usageHuman(error.message)));
      return EXIT_CONFIG;
    }
    if (error instanceof CliFailure) {
      stderr.write(humanErrorText(error.human, error.partialPath));
      return error.exitCode;
    }
    const human = describeError(error);
    stderr.write(humanErrorText(human));
    return service === undefined ? EXIT_CONFIG : EXIT_PARTIAL;
  } finally {
    if (service) {
      try {
        await service.close();
      } catch {
        // Closing never changes the command outcome.
      }
    }
  }
}

async function runListTopicsCommand(
  chat: string,
  json: boolean,
  deps: CliDeps,
  stdout: CliWriter,
  stderr: CliWriter,
): Promise<number> {
  let service: TelegramService | undefined;
  try {
    const credentials = await loadCredentialsOrFail(deps);
    if (!credentials) {
      throw new CliUsageError(
        `Telegram API credentials are missing. ${CREDENTIAL_HINT}`,
      );
    }

    try {
      service = await (
        deps.createService ?? TelegramService.create
      )(credentials);
    } catch (error) {
      throw classifyServiceError(error, "startup");
    }

    let authorized: boolean;
    try {
      authorized = await service.isAuthorized();
    } catch (error) {
      throw classifyServiceError(error, "runtime");
    }
    if (!authorized) {
      throw new CliFailure(EXIT_AUTH, {
        message: "Not signed in to Telegram.",
        hint: AUTH_HINT,
        fatalAuth: true,
      });
    }

    let groups: GroupSummary[];
    try {
      groups = await service.groups();
    } catch (error) {
      throw classifyServiceError(error, "runtime");
    }

    const group = resolveChat(groups, chat);
    if (!group.isForum) {
      throw new CliUsageError(
        `"${group.title}" is not a forum group; it has no topics.`,
      );
    }

    let topics: TopicSummary[];
    try {
      topics = await service.topics(group);
    } catch (error) {
      throw classifyServiceError(error, "runtime");
    }

    if (json) {
      stdout.write(
        `${JSON.stringify(
          {
            chat_id: group.id,
            chat_title: group.title,
            username: group.username ?? null,
            is_forum: true,
            topics: topics.map((topic) => ({
              id: topic.id,
              title: topic.title,
              pinned: topic.pinned,
              closed: topic.closed,
            })),
          },
          null,
          2,
        )}\n`,
      );
    } else if (topics.length === 0) {
      stderr.write("No topics found.\n");
    } else {
      stderr.write(
        `${topics
          .map(
            (topic) =>
              `${topic.id}\t${topic.title}` +
              (topic.pinned ? " [pinned]" : "") +
              (topic.closed ? " [closed]" : ""),
          )
          .join("\n")}\n`,
      );
    }
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr.write(humanErrorText(usageHuman(error.message)));
      return EXIT_CONFIG;
    }
    if (error instanceof CliFailure) {
      stderr.write(humanErrorText(error.human, error.partialPath));
      return error.exitCode;
    }
    const human = describeError(error);
    stderr.write(humanErrorText(human));
    return service === undefined ? EXIT_CONFIG : EXIT_PARTIAL;
  } finally {
    if (service) {
      try {
        await service.close();
      } catch {
        // Closing never changes the command outcome.
      }
    }
  }
}

async function runListProfilesCommand(
  json: boolean,
  profilesPath: string | undefined,
  stdout: CliWriter,
  stderr: CliWriter,
  cwd: string,
): Promise<number> {
  try {
    const path = resolveProfilesPath(profilesPath, cwd);
    let file: ProfilesFile;
    try {
      file = await loadProfilesFile(path);
    } catch (error) {
      // A profiles file that does not exist is an empty profile set for this
      // listing. --profile still reports it as a missing file.
      if (error instanceof ProfileError && error.reason === "missing") {
        file = emptyProfilesFile(path);
      } else {
        throw error;
      }
    }

    const rows: ProfileListRow[] = Object.values(file.profiles)
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((profile) => ({
        name: profile.name,
        chat: profile.chat ?? null,
        output: profile.output ?? null,
        format: profile.format ?? null,
        mode:
          profile.incremental === true
            ? "incremental"
            : profile.resume === true
              ? "resume"
              : "full",
        fast: profile.fast === true,
        redaction:
          profile.redact === undefined || profile.redact === "none"
            ? "none"
            : profile.redact,
        redact_ids: profile.redactIds ?? "none",
        media: profile.media ?? "none",
        media_types: normalizeMediaTypes(
          profile.media ?? "none",
          profile.mediaTypes,
        ),
        media_max_size: profile.mediaMaxSize ?? DEFAULT_MEDIA_MAX_BYTES,
        media_dir: profile.mediaDir ?? null,
        preset: profile.preset ?? "none",
        preset_rules: profile.presetRules ?? null,
        formatter: profile.formatter?.module ?? null,
        hash: profileHash(profile),
      }));

    if (json) {
      stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    } else {
      stderr.write(formatProfileTable(rows));
    }
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr.write(humanErrorText(usageHuman(error.message)));
      return EXIT_CONFIG;
    }
    if (error instanceof ProfileError) {
      stderr.write(humanErrorText(usageHuman(error.message)));
      return EXIT_CONFIG;
    }
    stderr.write(`Error: ${errorMessage(error)}\n`);
    return 1;
  }
}

/**
 * Runs the headless CLI and returns a stable exit code. The caller (the
 * dist/headless.js wrapper) maps it to process.exitCode.
 */
export async function runCli(
  argv: readonly string[],
  deps: CliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const cwd = deps.cwd ?? process.cwd();

  try {
    const [command, ...rest] = argv;

    if (command === undefined) {
      stderr.write(helpText());
      return EXIT_CONFIG;
    }
    if (command === "--help" || command === "-h") {
      stdout.write(helpText());
      return EXIT_SUCCESS;
    }
    if (command === "--version" || command === "-v") {
      stdout.write(`${readVersion()}\n`);
      return EXIT_SUCCESS;
    }

    if (command === "push") {
      const parsed = parsePushCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(pushHelpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runPushCommand(parsed.args, stdout, stderr, {
        cwd,
        ...(deps.env === undefined ? {} : { env: deps.env }),
      });
    }

    if (command === "export") {
      const parsed = parseExportCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runExportCommand(parsed.args, deps, stdout, stderr, cwd);
    }

    if (command === "list-chats") {
      const parsed = parseListChatsCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runListChatsCommand(parsed.json, deps, stdout, stderr);
    }

    if (command === "list-topics") {
      const parsed = parseListTopicsCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runListTopicsCommand(
        parsed.chat,
        parsed.json,
        deps,
        stdout,
        stderr,
      );
    }

    if (command === "list-profiles") {
      const parsed = parseListProfilesCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runListProfilesCommand(
        parsed.json,
        parsed.profiles,
        stdout,
        stderr,
        cwd,
      );
    }

    throw new CliUsageError(
      `Unknown command: ${command}. Expected "export", "push", "list-chats", ` +
        `"list-topics" or "list-profiles".`,
    );
  } catch (error) {
    if (error instanceof CliUsageError) {
      const reporter = new Reporter(
        argv.includes("--json-logs") ? "json" : "human",
        false,
        stderr,
      );
      reporter.error(usageHuman(error.message), EXIT_CONFIG);
      return EXIT_CONFIG;
    }
    const message = errorMessage(error);
    stderr.write(`Unexpected error: ${message}\n`);
    return 1;
  }
}
