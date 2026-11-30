import { useApp, useInput } from "ink";
import { dirname } from "node:path";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  defaultOutputPath,
  deleteCredentials,
  expandPath,
  loadConfig,
  loadCredentials,
  saveConfig,
  saveCredentials,
} from "../core/config.js";
import { describeError } from "../core/errors.js";
import {
  ProfileError,
  emptyProfilesFile,
  loadProfilesFile,
  resolveProfile,
  resolveProfilesPath,
  saveProfilesFile,
  upsertProfile,
  type ProfilesFile,
  type ResolvedProfile,
} from "../core/profiles.js";
import {
  findIncrementalPlan,
  supportsIncremental,
  type IncrementalPlan,
} from "../core/incremental.js";
import {
  DEFAULT_MEDIA_MAX_BYTES,
  MEDIA_TYPES,
  isMediaEnabled,
  normalizeMediaTypes,
  resolveMediaDir,
  type MediaSettings,
} from "../core/media.js";
import {
  discardResume,
  findResumePlan,
  supportsResume,
  type ResumeLookup,
  type ResumePlan,
} from "../core/resume.js";
import {
  DEFAULT_PRESET_RULES_PATH,
  presetRulesHash,
  type PresetRules,
  type PresetSelection,
  type PresetSettings,
} from "../core/presets.js";
import {
  resolveRedactionsPath,
  type RedactionSettings,
} from "../core/redaction.js";
import { TelegramService } from "../core/telegram.js";
import type {
  Account,
  AppConfig,
  ChunkingSettings,
  Compression,
  Credentials,
  ExportFormat,
  ExportOutcome,
  ExportRange,
  ExportSettings,
  Field,
  GroupSummary,
  HumanError,
  ThreadingMode,
  TopicSummary,
} from "../core/types.js";
import {
  ALL_FIELDS,
  DEFAULT_CHUNKING,
  DEFAULT_FORMAT,
  DEFAULT_THREADING,
  outputExtension,
} from "../core/types.js";
import { incrementalUnsupportedReason, type ExportMode } from "./mode.js";
import { AccountScreen } from "./screens/AccountScreen.js";
import { BootScreen } from "./screens/BootScreen.js";
import { ChunkingScreen } from "./screens/ChunkingScreen.js";
import { FieldsScreen } from "./screens/FieldsScreen.js";
import { FormatScreen } from "./screens/FormatScreen.js";
import { GroupsScreen } from "./screens/GroupsScreen.js";
import { HelpScreen } from "./screens/HelpScreen.js";
import { HomeScreen } from "./screens/HomeScreen.js";
import { LoginScreen } from "./screens/LoginScreen.js";
import { MediaScreen } from "./screens/MediaScreen.js";
import { ModeScreen } from "./screens/ModeScreen.js";
import { OutputScreen } from "./screens/OutputScreen.js";
import { PresetScreen } from "./screens/PresetScreen.js";
import { PrivacyScreen } from "./screens/PrivacyScreen.js";
import { ProfilesScreen, PLUGIN_PROFILE_TUI_NOTICE, FAST_PROFILE_TUI_NOTICE } from "./screens/ProfilesScreen.js";
import { RangeScreen } from "./screens/RangeScreen.js";
import { ResultScreen } from "./screens/ResultScreen.js";
import { ResumeScreen } from "./screens/ResumeScreen.js";
import { ReviewScreen } from "./screens/ReviewScreen.js";
import { RunningScreen } from "./screens/RunningScreen.js";
import { SetupScreen } from "./screens/SetupScreen.js";
import { ThreadingScreen } from "./screens/ThreadingScreen.js";
import { TopicsScreen } from "./screens/TopicsScreen.js";

type Stage =
  | "boot"
  | "setup"
  | "login"
  | "home"
  | "groups"
  | "topics"
  | "preset"
  | "fields"
  | "range"
  | "format"
  | "threading"
  | "chunking"
  | "privacy"
  | "output"
  | "media"
  | "mode"
  | "review"
  | "resume"
  | "running"
  | "result"
  | "profiles"
  | "account"
  | "help";

const EXPORT_STAGES = new Set<Stage>([
  "topics",
  "preset",
  "fields",
  "range",
  "format",
  "threading",
  "chunking",
  "privacy",
  "output",
  "media",
  "mode",
  "review",
  "resume",
  "running",
]);

/**
 * A profile chat matches a group by exact id, by @username with an optional
 * leading @ (case-insensitive), or by exact title (case-insensitive). Anything
 * else leaves the output path alone.
 */
function groupMatchesChat(group: GroupSummary, chat: string): boolean {
  const query = chat.trim();
  if (!query) return false;
  if (group.id === query) return true;

  const username = query.startsWith("@") ? query.slice(1) : query;
  if (
    group.username &&
    group.username.toLowerCase() === username.toLowerCase()
  ) {
    return true;
  }
  return group.title.trim().toLowerCase() === query.toLowerCase();
}

export function App() {
  const { exit } = useApp();

  const [stage, setStage] = useState<Stage>("boot");
  const [bootStatus, setBootStatus] = useState("Loading configuration...");
  const [bootError, setBootError] = useState<HumanError | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);

  const [config, setConfig] = useState<AppConfig | null>(null);
  const [service, setService] = useState<TelegramService | null>(null);
  const [account, setAccount] = useState<Account | null>(null);

  const [group, setGroup] = useState<GroupSummary | null>(null);
  const [topicId, setTopicId] = useState<number | null>(null);
  const [topicLabel, setTopicLabel] = useState("Entire group");
  const [fields, setFields] = useState<Field[]>([]);
  const [format, setFormat] = useState<ExportFormat>(DEFAULT_FORMAT);
  const [compression, setCompression] = useState<Compression>("none");
  const [threading, setThreading] = useState<ThreadingMode>(DEFAULT_THREADING);
  const [chunking, setChunking] = useState<ChunkingSettings>(DEFAULT_CHUNKING);
  const [redaction, setRedaction] = useState<RedactionSettings>({
    mode: "none",
    ids: "none",
  });
  const [media, setMedia] = useState<MediaSettings>({
    mode: "none",
    types: [...MEDIA_TYPES],
    maxBytes: DEFAULT_MEDIA_MAX_BYTES,
  });
  const [range, setRange] = useState<ExportRange>({});
  const [output, setOutput] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [mode, setMode] = useState<ExportMode>("full");
  const [preset, setPreset] = useState<PresetSelection>("none");
  const [presetRulesPath, setPresetRulesPath] = useState<string | undefined>(
    undefined,
  );
  const [presetSettings, setPresetSettings] = useState<PresetSettings | null>(
    null,
  );
  const [outcome, setOutcome] = useState<ExportOutcome | null>(null);
  const [appliedProfile, setAppliedProfile] = useState<ResolvedProfile | null>(
    null,
  );
  const [runProfile, setRunProfile] = useState<ResolvedProfile | null>(null);
  const [profileOutput, setProfileOutput] = useState<string | null>(null);
  const [preferredTopicId, setPreferredTopicId] = useState<number | null>(null);
  const [groupsQuery, setGroupsQuery] = useState("");
  const profilesPath = useMemo(() => resolveProfilesPath(), []);

  // Presets replace the normal export with one JSONL dataset. The review and
  // the run always use these effective values, even when the user came from a
  // profile that still carries unused fields, format or threading settings.
  const presetActive = preset !== "none";
  const effectiveFormat: ExportFormat = presetActive ? "jsonl" : format;
  const effectiveFields: Field[] = presetActive ? ALL_FIELDS : fields;
  const effectiveThreading: ThreadingMode = presetActive ? "nested" : threading;
  const effectiveChunking: ChunkingSettings = presetActive
    ? { ...chunking, enabled: false }
    : chunking;
  const effectiveMode: ExportMode = presetActive ? "full" : mode;
  const chunked =
    !presetActive && effectiveChunking.enabled && effectiveFormat !== "sqlite";

  const [resumePlan, setResumePlan] = useState<ResumeLookup | null>(null);
  const [resumeChecking, setResumeChecking] = useState(false);
  const [resumeBusy, setResumeBusy] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [runResume, setRunResume] = useState<ResumePlan | null>(null);
  const [runIncremental, setRunIncremental] = useState<IncrementalPlan | null>(
    null,
  );
  const [incrementalChecking, setIncrementalChecking] = useState(false);
  const [incrementalError, setIncrementalError] = useState<string | null>(null);
  const resumeCheckToken = useRef(0);
  const resumeCheckInFlight = useRef(false);
  const resumeActionInFlight = useRef(false);

  const quit = useCallback(() => {
    exit();
  }, [exit]);

  const retryBoot = useCallback(() => {
    setStage("boot");
    setBootAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setBootError(null);
    setBootStatus("Loading configuration...");

    void (async () => {
      try {
        const [loadedConfig, loadedCredentials] = await Promise.all([
          loadConfig(),
          loadCredentials(),
        ]);
        if (cancelled) return;

        setConfig(loadedConfig);
        setFields(loadedConfig.fields);
        setFormat(loadedConfig.format);
        setCompression(loadedConfig.compression);
        setThreading(loadedConfig.threading);
        setChunking(loadedConfig.chunking);

        if (!loadedCredentials) {
          setStage("setup");
          return;
        }

        setBootStatus("Connecting to Telegram...");
        const created = await TelegramService.create(loadedCredentials);
        if (cancelled) {
          await created.close();
          return;
        }
        setService(created);

        setBootStatus("Checking the saved session...");
        if (await created.isAuthorized()) {
          const me = await created.me();
          if (cancelled) return;
          setAccount(me);
          setStage("home");
        } else {
          setStage("login");
        }
      } catch (error) {
        if (cancelled) return;
        setBootError(describeError(error));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [bootAttempt]);

  useEffect(() => {
    if (!service) return;
    return () => {
      void service.close().catch(() => undefined);
    };
  }, [service]);

  useInput(
    (input, key) => {
      if (key.ctrl && input === "c") quit();
    },
    { isActive: stage !== "running" },
  );

  useEffect(() => {
    if (stage === "result" && !outcome) setStage("home");
    if (stage === "resume" && !resumePlan) setStage("review");
    if (EXPORT_STAGES.has(stage) && !group) setStage("groups");
  }, [stage, outcome, group, resumePlan]);

  const handleSetup = useCallback(async (next: Credentials): Promise<string | null> => {
    try {
      await saveCredentials(next);
    } catch (error) {
      return describeError(error).message;
    }
    setStage("boot");
    setBootAttempt((value) => value + 1);
    return null;
  }, []);

  const handleLoggedIn = useCallback((next: Account) => {
    setAccount(next);
    setStage("home");
  }, []);

  const handleAuthExpired = useCallback(() => {
    void (async () => {
      try {
        await service?.resetSession();
      } catch {
        // The session is unusable either way.
      }
      setAccount(null);
      setStage("login");
    })();
  }, [service]);

  const handleSignedOut = useCallback(() => {
    setAccount(null);
    setStage("login");
  }, []);

  const handleReconfigure = useCallback(() => {
    void (async () => {
      try {
        await deleteCredentials();
      } catch {
        // The setup screen can still overwrite the stored values.
      }
      setStage("setup");
    })();
  }, []);

  const resetExportRun = useCallback(() => {
    resumeCheckToken.current += 1;
    resumeCheckInFlight.current = false;
    resumeActionInFlight.current = false;
    setResumePlan(null);
    setResumeChecking(false);
    setResumeBusy(false);
    setResumeError(null);
    setRunResume(null);
    setRunIncremental(null);
    setIncrementalChecking(false);
    setIncrementalError(null);
    setGroup(null);
    setTopicId(null);
    setTopicLabel("Entire group");
    setOutcome(null);
  }, []);

  const beginExport = useCallback(() => {
    resetExportRun();
    setMode("full");
    // A manual export never inherits a preset selected for a previous run; a
    // profile sets one explicitly in applyProfile.
    setPreset("none");
    setPresetRulesPath(undefined);
    setPresetSettings(null);
    setRange({});
    setOutput("");
    setOverwrite(false);
    setRedaction({ mode: "none", ids: "none" });
    // Start a manual export with media off so a previous choice cannot trigger
    // unexpected downloads. Profiles set media explicitly when they are applied.
    setMedia({
      mode: "none",
      types: [...MEDIA_TYPES],
      maxBytes: DEFAULT_MEDIA_MAX_BYTES,
    });
    setAppliedProfile(null);
    setRunProfile(null);
    setProfileOutput(null);
    setPreferredTopicId(null);
    setGroupsQuery("");
    setStage("groups");
  }, [resetExportRun]);

  const applyProfile = useCallback(
    (profile: ResolvedProfile) => {
      // Plugin formatters execute arbitrary local code. The TUI never runs
      // them; the CLI and profile flow support them explicitly.
      if (profile.formatter !== undefined) {
        throw new Error(PLUGIN_PROFILE_TUI_NOTICE);
      }
      // Fast mode is advanced and risky, with no TUI toggle in v1.
      if (profile.fast === true) {
        throw new Error(FAST_PROFILE_TUI_NOTICE);
      }
      const profilePreset = profile.preset ?? "none";
      resetExportRun();

      if (profile.fields === "all") {
        setFields([...ALL_FIELDS]);
      } else if (profile.fields !== undefined) {
        const selected = new Set(profile.fields);
        setFields(ALL_FIELDS.filter((field) => selected.has(field)));
      }
      if (profile.format !== undefined) setFormat(profile.format);
      if (profile.compression !== undefined) {
        setCompression(profile.compression);
      }
      if (profile.threading !== undefined) setThreading(profile.threading);
      setRedaction({
        mode: profile.redact ?? "none",
        ids: profile.redactIds ?? "none",
        ...(profile.redactions !== undefined
          ? { mapPath: expandPath(profile.redactions, process.cwd()) }
          : {}),
      });
      setMedia({
        mode: profile.media ?? "none",
        types: normalizeMediaTypes(profile.media ?? "none", profile.mediaTypes),
        maxBytes: profile.mediaMaxSize ?? DEFAULT_MEDIA_MAX_BYTES,
        ...(profile.mediaDir !== undefined
          ? { dir: expandPath(profile.mediaDir, process.cwd()) }
          : {}),
      });

      setChunking((current) => {
        const enabled =
          profile.chunking === false
            ? false
            : profile.maxTokens !== undefined
              ? true
              : profile.chunking === true
                ? true
                : current.enabled;
        return {
          enabled,
          budget: profile.maxTokens ?? current.budget,
          tokenProfile: profile.tokenizer ?? current.tokenProfile,
          safetyMargin: profile.safetyMargin ?? current.safetyMargin,
          overlapMessages: profile.chunkOverlap ?? current.overlapMessages,
        };
      });

      setRange({
        since: profile.since,
        until: profile.until,
        limit: profile.limit,
      });
      setOutput("");
      setOverwrite(profile.overwrite ?? false);
      setPreset(profilePreset);
      setPresetRulesPath(
        profile.presetRules !== undefined
          ? expandPath(profile.presetRules, process.cwd())
          : undefined,
      );
      // The preset screen loads and validates the rules before the run, so a
      // previous run's settings must not leak into the new one.
      setPresetSettings(null);
      if (profilePreset !== "none") {
        setMode("full");
        setChunking((current) => ({ ...current, enabled: false }));
      } else {
        setMode(profile.incremental === true ? "incremental" : "full");
      }
      setAppliedProfile(profile);
      setRunProfile(profile);
      setProfileOutput(
        profile.output !== undefined
          ? expandPath(profile.output, process.cwd())
          : null,
      );
      setPreferredTopicId(profile.topic ?? null);
      setGroupsQuery(profile.chat ?? "");
      setStage("groups");
    },
    [resetExportRun],
  );

  const handleGroup = useCallback(
    (next: GroupSummary) => {
      const profile = appliedProfile;
      const matched =
        profile !== null &&
        profile.chat !== undefined &&
        groupMatchesChat(next, profile.chat);
      if (matched) {
        setOutput(profileOutput ?? "");
        setPreferredTopicId(profile.topic ?? null);
      } else {
        setOutput("");
        setPreferredTopicId(null);
      }
      setAppliedProfile(null);
      setProfileOutput(null);
      setGroupsQuery("");
      setGroup(next);
      setTopicId(null);
      setTopicLabel("Entire group");
      setStage(next.isForum ? "topics" : "preset");
    },
    [appliedProfile, profileOutput],
  );

  const handleGroupsBack = useCallback(() => {
    setAppliedProfile(null);
    setProfileOutput(null);
    setPreferredTopicId(null);
    setGroupsQuery("");
    setStage("home");
  }, []);

  const handleSaveProfile = useCallback(
    async (name: string): Promise<{ updated: boolean }> => {
      if (!group) {
        throw new Error("Choose a group before saving a profile.");
      }

      const path = profilesPath;
      let file: ProfilesFile;
      try {
        file = await loadProfilesFile(path);
      } catch (error) {
        if (error instanceof ProfileError && error.reason === "missing") {
          file = emptyProfilesFile(path);
        } else {
          throw error;
        }
      }

      const trimmed = name.trim();
      const updated = Object.hasOwn(file.profiles, trimmed);
      const profile = {
        chat: group.id,
        output,
        format: effectiveFormat,
        fields: [...effectiveFields],
        compression,
        threading: effectiveThreading,
        ...(topicId !== null ? { topic: topicId } : {}),
        ...(range.since ? { since: range.since } : {}),
        ...(range.until ? { until: range.until } : {}),
        ...(range.limit !== undefined ? { limit: range.limit } : {}),
        ...(overwrite && effectiveMode === "full" ? { overwrite: true } : {}),
        ...(effectiveChunking.enabled
          ? { maxTokens: effectiveChunking.budget, chunking: true }
          : { chunking: false }),
        tokenizer: effectiveChunking.tokenProfile,
        safetyMargin: effectiveChunking.safetyMargin,
        chunkOverlap: effectiveChunking.overlapMessages,
        ...(redaction.mode !== "none" ? { redact: redaction.mode } : {}),
        ...(redaction.ids !== "none" ? { redactIds: redaction.ids } : {}),
        ...(redaction.mapPath !== undefined &&
        (redaction.mode !== "none" || redaction.ids !== "none")
          ? { redactions: redaction.mapPath }
          : {}),
        ...(media.mode !== "none"
          ? {
              media: media.mode,
              mediaTypes: [...media.types],
              mediaMaxSize: media.maxBytes,
              ...(media.dir !== undefined ? { mediaDir: media.dir } : {}),
            }
          : {}),
        ...(effectiveMode === "incremental" ? { incremental: true } : {}),
        ...(presetActive
          ? {
              preset,
              ...(presetRulesPath !== undefined &&
              presetRulesPath !== DEFAULT_PRESET_RULES_PATH
                ? { presetRules: presetRulesPath }
                : {}),
            }
          : {}),
      };

      let next: ProfilesFile;
      try {
        next = upsertProfile(file, trimmed, profile);
        await saveProfilesFile(path, next);
      } catch (error) {
        if (error instanceof ProfileError) throw error;
        throw new Error(
          `Could not save the profile: ${describeError(error).message}`,
        );
      }
      // The export that follows this save was configured by the profile that
      // was just written, so record its provenance on the run.
      setRunProfile(resolveProfile(next, trimmed));
      return { updated };
    },
    [
      group,
      topicId,
      output,
      effectiveFormat,
      effectiveFields,
      compression,
      effectiveThreading,
      overwrite,
      effectiveMode,
      effectiveChunking,
      redaction,
      media,
      range,
      profilesPath,
      preset,
      presetActive,
      presetRulesPath,
    ],
  );

  const handleTopic = useCallback((topic: TopicSummary | null) => {
    setTopicId(topic ? topic.id : null);
    setTopicLabel(topic ? topic.title : "Entire group");
    setPreferredTopicId(null);
    setStage("preset");
  }, []);

  const handleFields = useCallback(
    (next: Field[]) => {
      setIncrementalError(null);
      setRunIncremental(null);
      setFields(next);
      if (config) {
        const nextConfig: AppConfig = {
          outputDir: config.outputDir,
          fields: next,
          format,
          compression,
          threading,
          chunking,
        };
        setConfig(nextConfig);
        void saveConfig(nextConfig).catch(() => undefined);
      }
      setStage("range");
    },
    [config, format, compression, threading, chunking],
  );

  const handleRange = useCallback(
    (next: ExportRange) => {
      setIncrementalError(null);
      setRunIncremental(null);
      setRange(next);
      setStage(presetActive ? "privacy" : "format");
    },
    [presetActive],
  );

  const handlePreset = useCallback(
    (
      selection: PresetSelection,
      nextCompression: Compression,
      rules?: PresetRules,
    ) => {
      setPreset(selection);
      setResumePlan(null);
      setResumeError(null);
      setRunResume(null);
      setRunIncremental(null);
      setIncrementalError(null);

      // Activation changes the effective format, and Zstandard changes the
      // suggested extension. Drop a path chosen for the other mode so the
      // Output screen starts from the matching suggestion. Switching between
      // presets keeps the path because both are single-file JSONL.
      const activationChanged = (preset === "none") !== (selection === "none");
      const compressionChanged =
        selection !== "none" && nextCompression !== compression;
      if (activationChanged || compressionChanged) setOutput("");

      if (selection === "none") {
        setPresetRulesPath(undefined);
        setPresetSettings(null);
        setStage("fields");
        return;
      }

      setCompression(nextCompression);
      setMode("full");
      setPresetSettings(
        rules !== undefined
          ? {
              name: selection,
              rules,
              rulesHash: presetRulesHash(rules),
            }
          : null,
      );
      setStage("range");
    },
    [compression, preset],
  );

  const handleFormat = useCallback(
    (nextFormat: ExportFormat, nextCompression: Compression) => {
      setIncrementalError(null);
      setRunIncremental(null);
      if (nextFormat !== format || nextCompression !== compression) {
        setOutput("");
      }
      setFormat(nextFormat);
      setCompression(nextCompression);
      if (config) {
        const nextConfig: AppConfig = {
          outputDir: config.outputDir,
          fields,
          format: nextFormat,
          compression: nextCompression,
          threading,
          chunking,
        };
        setConfig(nextConfig);
        void saveConfig(nextConfig).catch(() => undefined);
      }
      setStage("threading");
    },
    [config, fields, format, compression, threading, chunking],
  );

  const handleThreading = useCallback(
    (next: ThreadingMode) => {
      setIncrementalError(null);
      setRunIncremental(null);
      setThreading(next);
      if (config) {
        const nextConfig: AppConfig = {
          outputDir: config.outputDir,
          fields,
          format,
          compression,
          threading: next,
          chunking,
        };
        setConfig(nextConfig);
        void saveConfig(nextConfig).catch(() => undefined);
      }
      setStage("chunking");
    },
    [config, fields, format, compression, chunking],
  );

  const handleChunking = useCallback(
    (next: ChunkingSettings) => {
      setIncrementalError(null);
      setRunIncremental(null);
      if (next.enabled !== chunking.enabled) {
        setOutput("");
      }
      setChunking(next);
      if (config) {
        const nextConfig: AppConfig = {
          outputDir: config.outputDir,
          fields,
          format,
          compression,
          threading,
          chunking: next,
        };
        setConfig(nextConfig);
        void saveConfig(nextConfig).catch(() => undefined);
      }
      setStage("privacy");
    },
    [config, fields, format, compression, threading, chunking.enabled],
  );

  const handlePrivacy = useCallback((next: RedactionSettings) => {
    setRedaction(next);
    setStage("output");
  }, []);

  const handleOutput = useCallback(
    (next: { output: string; overwrite: boolean }) => {
      setResumePlan(null);
      setResumeError(null);
      setRunResume(null);
      setRunIncremental(null);
      setIncrementalError(null);
      setOutput(next.output);
      setOverwrite(next.overwrite);
      if (config) {
        const nextConfig: AppConfig = {
          outputDir: dirname(next.output),
          fields,
          format,
          compression,
          threading,
          chunking,
        };
        setConfig(nextConfig);
        void saveConfig(nextConfig).catch(() => undefined);
      }
      setStage("media");
    },
    [config, fields, format, compression, threading, chunking],
  );

  const handleMedia = useCallback(
    (next: MediaSettings) => {
      setMedia(next);
      setStage(presetActive ? "review" : "mode");
    },
    [presetActive],
  );

  const handleMode = useCallback((next: ExportMode) => {
    setMode(next);
    setRunIncremental(null);
    setRunResume(null);
    setResumePlan(null);
    setIncrementalError(null);
    setResumeError(null);
    setStage("review");
  }, []);

  const handleDone = useCallback((result: ExportOutcome) => {
    setRunResume(null);
    setRunIncremental(null);
    setRunProfile(null);
    setResumePlan(null);
    setResumeError(null);
    setIncrementalError(null);
    setOutcome(result);
    setStage("result");
  }, []);

  const suggestedOutput = useMemo(() => {
    if (!group || !config) return "";
    const base = topicId === null ? group.title : `${topicLabel} - ${group.title}`;
    const extension = chunked
      ? ""
      : outputExtension(effectiveFormat, compression);
    return defaultOutputPath(base, config.outputDir, extension);
  }, [
    group,
    config,
    topicId,
    topicLabel,
    effectiveFormat,
    compression,
    chunked,
  ]);

  const settings = useMemo<ExportSettings | null>(() => {
    if (!group) return null;
    return {
      group,
      topicId,
      topicLabel,
      fields: effectiveFields,
      since: range.since,
      until: range.until,
      limit: range.limit,
      output,
      overwrite,
      format: effectiveFormat,
      compression,
      threading: effectiveThreading,
      chunking: effectiveChunking,
      redaction,
      ...(presetActive && presetSettings !== null
        ? { preset: presetSettings }
        : {}),
      ...(media.mode !== "none" ? { media } : {}),
    };
  }, [
    group,
    topicId,
    topicLabel,
    effectiveFields,
    range,
    output,
    overwrite,
    effectiveFormat,
    compression,
    effectiveThreading,
    effectiveChunking,
    redaction,
    media,
    presetActive,
    presetSettings,
  ]);

  const handleReviewStart = useCallback(() => {
    if (!settings || resumeCheckInFlight.current) return;

    setResumeError(null);
    setIncrementalError(null);

    if (effectiveMode === "incremental") {
      setResumePlan(null);
      setRunResume(null);
      setRunIncremental(null);

      if (!supportsIncremental(settings)) {
        setIncrementalChecking(false);
        setIncrementalError(
          "Incremental exports require an uncompressed single-file output with chunking disabled.",
        );
        return;
      }

      const token = resumeCheckToken.current + 1;
      resumeCheckToken.current = token;
      resumeCheckInFlight.current = true;
      setIncrementalChecking(true);

      void (async () => {
        try {
          const plan = await findIncrementalPlan(settings, settings.output);
          if (resumeCheckToken.current !== token) return;
          if (!plan) {
            setIncrementalError(
              "No completed export was found for this output. Run a full export first.",
            );
            return;
          }
          if (!plan.available) {
            setRunIncremental(null);
            setIncrementalError(
              [plan.reason, ...plan.warnings].filter(Boolean).join("\n"),
            );
            return;
          }
          setRunIncremental(plan);
          setResumePlan(null);
          setRunResume(null);
          setStage("running");
        } catch (error) {
          if (resumeCheckToken.current !== token) return;
          setIncrementalError(describeError(error).message);
        } finally {
          if (resumeCheckToken.current === token) {
            resumeCheckInFlight.current = false;
            setIncrementalChecking(false);
          }
        }
      })();
      return;
    }

    setRunIncremental(null);
    if (!supportsResume(settings)) {
      setResumePlan(null);
      setRunResume(null);
      setStage("running");
      return;
    }

    const token = resumeCheckToken.current + 1;
    resumeCheckToken.current = token;
    resumeCheckInFlight.current = true;
    setResumeChecking(true);

    void (async () => {
      try {
        const plan = await findResumePlan(settings, settings.output);
        if (resumeCheckToken.current !== token) return;
        if (plan) {
          setResumePlan(plan);
          setStage("resume");
        } else {
          setResumePlan(null);
          setRunResume(null);
          setStage("running");
        }
      } catch (error) {
        if (resumeCheckToken.current !== token) return;
        setResumeError(describeError(error).message);
      } finally {
        if (resumeCheckToken.current === token) {
          resumeCheckInFlight.current = false;
          setResumeChecking(false);
        }
      }
    })();
  }, [settings, effectiveMode]);

  const handleResume = useCallback(() => {
    if (!resumePlan || resumePlan.status !== "available") return;
    if (resumeActionInFlight.current) return;
    setRunResume(resumePlan);
    setResumePlan(null);
    setResumeError(null);
    setStage("running");
  }, [resumePlan]);

  const handleStartOver = useCallback(() => {
    if (!resumePlan || resumeActionInFlight.current) return;
    const plan = resumePlan;
    resumeActionInFlight.current = true;
    setResumeBusy(true);
    setResumeError(null);

    void (async () => {
      try {
        await discardResume(plan);
        setRunResume(null);
        setResumePlan(null);
        setStage("running");
      } catch (error) {
        setResumeError(describeError(error).message);
      } finally {
        resumeActionInFlight.current = false;
        setResumeBusy(false);
      }
    })();
  }, [resumePlan]);

  const handleResumeBack = useCallback(() => {
    resumeCheckToken.current += 1;
    resumeCheckInFlight.current = false;
    setResumePlan(null);
    setResumeError(null);
    setResumeChecking(false);
    setStage("review");
  }, []);

  const renderStage = (): ReactNode => {
    if (stage === "boot") {
      return (
        <BootScreen status={bootStatus} error={bootError} onRetry={retryBoot} onQuit={quit} />
      );
    }

    if (stage === "setup") {
      return <SetupScreen onSave={handleSetup} onQuit={quit} />;
    }

    if (!service) {
      return (
        <BootScreen
          status="Connecting to Telegram..."
          error={null}
          onRetry={retryBoot}
          onQuit={quit}
        />
      );
    }

    if (stage === "login" || !account) {
      return (
        <LoginScreen
          service={service}
          onLoggedIn={handleLoggedIn}
          onReconfigure={handleReconfigure}
          onQuit={quit}
        />
      );
    }

    switch (stage) {
      case "home":
        return (
          <HomeScreen
            account={account}
            onExport={beginExport}
            onProfiles={() => setStage("profiles")}
            onAccount={() => setStage("account")}
            onHelp={() => setStage("help")}
            onQuit={quit}
          />
        );
      case "groups":
        return (
          <GroupsScreen
            service={service}
            account={account}
            initialQuery={groupsQuery || undefined}
            onSelect={handleGroup}
            onBack={handleGroupsBack}
            onAuthExpired={handleAuthExpired}
          />
        );
      case "topics":
        if (!group) return null;
        return (
          <TopicsScreen
            service={service}
            account={account}
            group={group}
            initialTopicId={preferredTopicId ?? undefined}
            onSelect={handleTopic}
            onBack={() => setStage("groups")}
            onAuthExpired={handleAuthExpired}
          />
        );
      case "preset":
        if (!group) return null;
        return (
          <PresetScreen
            account={account}
            initial={preset}
            rulesPath={presetRulesPath ?? ""}
            initialCompression={compression}
            onNext={handlePreset}
            onBack={() => setStage(group.isForum ? "topics" : "groups")}
          />
        );
      case "fields":
        if (!group) return null;
        return (
          <FieldsScreen
            account={account}
            initial={fields}
            onNext={handleFields}
            onBack={() => setStage(group.isForum ? "topics" : "groups")}
          />
        );
      case "range":
        return (
          <RangeScreen
            account={account}
            initial={range}
            onNext={handleRange}
            onBack={() => setStage(presetActive ? "preset" : "fields")}
          />
        );
      case "format":
        return (
          <FormatScreen
            account={account}
            initialFormat={format}
            initialCompression={compression}
            onNext={handleFormat}
            onBack={() => setStage("range")}
          />
        );
      case "threading":
        return (
          <ThreadingScreen
            account={account}
            initial={threading}
            onNext={handleThreading}
            onBack={() => setStage("format")}
          />
        );
      case "chunking":
        return (
          <ChunkingScreen
            account={account}
            format={format}
            initial={chunking}
            onNext={handleChunking}
            onBack={() => setStage("threading")}
          />
        );
      case "privacy":
        return (
          <PrivacyScreen
            account={account}
            initial={redaction}
            mapPath={resolveRedactionsPath(redaction.mapPath)}
            onNext={handlePrivacy}
            onBack={() => setStage(presetActive ? "range" : "chunking")}
          />
        );
      case "output":
        return (
          <OutputScreen
            account={account}
            defaultPath={suggestedOutput}
            initial={output || undefined}
            format={effectiveFormat}
            compression={compression}
            chunking={effectiveChunking}
            chunked={chunked}
            preset={preset}
            onNext={handleOutput}
            onBack={() => setStage("privacy")}
          />
        );
      case "media":
        return (
          <MediaScreen
            account={account}
            initial={media}
            output={output}
            onNext={handleMedia}
            onBack={() => setStage("output")}
          />
        );
      case "mode": {
        const unsupportedReason = incrementalUnsupportedReason({
          format,
          compression,
          chunking,
        });
        return (
          <ModeScreen
            account={account}
            initial={mode}
            supported={unsupportedReason === null}
            unsupportedReason={unsupportedReason ?? undefined}
            onNext={handleMode}
            onBack={() => setStage("media")}
          />
        );
      }
      case "review":
        if (!group) return null;
        return (
          <ReviewScreen
            account={account}
            group={group}
            topicId={topicId}
            topicLabel={topicLabel}
            fields={effectiveFields}
            range={range}
            output={output}
            overwrite={overwrite}
            format={effectiveFormat}
            compression={compression}
            threading={effectiveThreading}
            chunking={effectiveChunking}
            redaction={redaction}
            media={media}
            chunked={chunked}
            mode={effectiveMode}
            preset={preset}
            busy={resumeChecking || incrementalChecking}
            error={
              effectiveMode === "incremental" ? incrementalError : resumeError
            }
            onStart={handleReviewStart}
            onBack={() => setStage(presetActive ? "media" : "mode")}
            onSaveProfile={handleSaveProfile}
            profilesPathLabel={profilesPath}
          />
        );
      case "resume":
        if (!resumePlan) return null;
        return (
          <ResumeScreen
            account={account}
            plan={resumePlan}
            busy={resumeBusy}
            error={resumeError}
            onResume={handleResume}
            onStartOver={handleStartOver}
            onBack={handleResumeBack}
          />
        );
      case "running":
        if (!settings) return null;
        return (
          <RunningScreen
            service={service}
            account={account}
            settings={settings}
            resume={effectiveMode === "full" ? runResume ?? undefined : undefined}
            incremental={
              effectiveMode === "incremental"
                ? runIncremental ?? undefined
                : undefined
            }
            profile={
              runProfile
                ? { name: runProfile.name, hash: runProfile.hash }
                : undefined
            }
            onDone={handleDone}
          />
        );
      case "result":
        if (!outcome) return null;
        return (
          <ResultScreen
            account={account}
            outcome={outcome}
            format={effectiveFormat}
            compression={compression}
            chunking={effectiveChunking}
            chunked={chunked}
            mode={effectiveMode}
            preset={preset}
            mediaDir={
              isMediaEnabled(media) ? resolveMediaDir(media, output) : undefined
            }
            onHome={() => setStage("home")}
            onAgain={beginExport}
            onQuit={quit}
          />
        );
      case "profiles":
        return (
          <ProfilesScreen
            account={account}
            profilesPath={profilesPath}
            onApply={applyProfile}
            onBack={() => setStage("home")}
          />
        );
      case "account":
        return (
          <AccountScreen
            account={account}
            service={service}
            onBack={() => setStage("home")}
            onSignedOut={handleSignedOut}
          />
        );
      case "help":
        return <HelpScreen account={account} onBack={() => setStage("home")} />;
      default:
        return null;
    }
  };

  return <>{renderStage()}</>;
}
