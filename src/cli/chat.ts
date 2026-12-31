import {
  loadConfig as defaultLoadConfig,
  loadCredentials as defaultLoadCredentials,
} from "../core/config.js";
import {
  loadProfilesFile,
  ProfileError,
  resolveProfile,
  resolveProfilesPath,
  type ResolvedProfile,
} from "../core/profiles.js";
import type {
  AppConfig,
  Credentials,
  GroupSummary,
} from "../core/types.js";
import { CliUsageError, type ExportArgs } from "./args.js";
import { errorMessage, type CliDeps } from "./report.js";


function candidateList(groups: readonly GroupSummary[]): string {
  if (groups.length === 0) return "  (no groups are available)";
  return groups
    .map((group) => {
      const flags = [
        group.archived ? "archived" : undefined,
        group.isForum ? "forum" : undefined,
      ].filter(Boolean);
      return (
        `  ${group.id}  ${group.title}` +
        (group.username ? `  @${group.username}` : "") +
        (flags.length > 0 ? `  [${flags.join(", ")}]` : "")
      );
    })
    .join("\n");
}

export function resolveChat(
  groups: readonly GroupSummary[],
  query: string,
): GroupSummary {
  const exactId = groups.find((group) => group.id === query);
  if (exactId) return exactId;

  if (query.startsWith("@")) {
    const username = query.slice(1).toLowerCase();
    const matches = groups.filter(
      (group) => (group.username ?? "").toLowerCase() === username,
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new CliUsageError(
        `Group query "${query}" is ambiguous. Candidates:\n` +
          candidateList(matches),
      );
    }
  }

  const exactTitles = groups.filter((group) => group.title === query);
  if (exactTitles.length === 1) return exactTitles[0];
  if (exactTitles.length > 1) {
    throw new CliUsageError(
      `Group query "${query}" is ambiguous. Candidates:\n` +
        candidateList(exactTitles),
    );
  }

  const titleMatches = groups.filter(
    (group) => group.title.toLowerCase() === query.toLowerCase(),
  );
  if (titleMatches.length === 1) return titleMatches[0];
  if (titleMatches.length > 1) {
    throw new CliUsageError(
      `Group query "${query}" is ambiguous. Candidates:\n` +
        candidateList(titleMatches),
    );
  }

  if (groups.length === 0) {
    throw new CliUsageError(
      `No group matches "${query}". No groups are available for this account.`,
    );
  }
  throw new CliUsageError(
    `No group matches "${query}". Candidates:\n${candidateList(groups)}`,
  );
}

export async function loadConfigOrFail(deps: CliDeps): Promise<AppConfig> {
  try {
    return await (deps.loadConfig ?? defaultLoadConfig)();
  } catch (error) {
    throw new CliUsageError(
      `Could not load the configuration: ${errorMessage(error)}`,
    );
  }
}

export async function loadCredentialsOrFail(
  deps: CliDeps,
): Promise<Credentials | null> {
  try {
    return await (deps.loadCredentials ?? defaultLoadCredentials)();
  } catch (error) {
    throw new CliUsageError(
      `Could not load Telegram credentials: ${errorMessage(error)} ` +
        "Run `t-pull` once to save them.",
    );
  }
}

export async function loadResolvedProfile(
  args: ExportArgs,
  cwd: string,
): Promise<ResolvedProfile | undefined> {
  if (args.profile === undefined) return undefined;
  const path = resolveProfilesPath(args.profiles, cwd);
  try {
    const file = await loadProfilesFile(path);
    return resolveProfile(file, args.profile);
  } catch (error) {
    if (error instanceof ProfileError) {
      throw new CliUsageError(error.message);
    }
    throw new CliUsageError(
      `Could not load the profiles file: ${errorMessage(error)}`,
    );
  }
}
