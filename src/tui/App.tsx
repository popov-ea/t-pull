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
  loadConfig,
  loadCredentials,
  saveConfig,
  saveCredentials,
} from "../core/config.js";
import { describeError } from "../core/errors.js";
import {
  findIncrementalPlan,
  supportsIncremental,
  type IncrementalPlan,
} from "../core/incremental.js";
import {
  discardResume,
  findResumePlan,
  supportsResume,
  type ResumeLookup,
  type ResumePlan,
} from "../core/resume.js";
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
import { ModeScreen } from "./screens/ModeScreen.js";
import { OutputScreen } from "./screens/OutputScreen.js";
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
  | "fields"
  | "range"
  | "format"
  | "threading"
  | "chunking"
  | "output"
  | "mode"
  | "review"
  | "resume"
  | "running"
  | "result"
  | "account"
  | "help";

const EXPORT_STAGES = new Set<Stage>([
  "topics",
  "fields",
  "range",
  "format",
  "threading",
  "chunking",
  "output",
  "mode",
  "review",
  "resume",
  "running",
]);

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
  const [range, setRange] = useState<ExportRange>({});
  const [output, setOutput] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [mode, setMode] = useState<ExportMode>("full");
  const [outcome, setOutcome] = useState<ExportOutcome | null>(null);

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

  const beginExport = useCallback(() => {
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
    setMode("full");
    setGroup(null);
    setTopicId(null);
    setTopicLabel("Entire group");
    setRange({});
    setOutput("");
    setOverwrite(false);
    setOutcome(null);
    setStage("groups");
  }, []);

  const handleGroup = useCallback((next: GroupSummary) => {
    setGroup(next);
    setTopicId(null);
    setTopicLabel("Entire group");
    setStage(next.isForum ? "topics" : "fields");
  }, []);

  const handleTopic = useCallback((topic: TopicSummary | null) => {
    setTopicId(topic ? topic.id : null);
    setTopicLabel(topic ? topic.title : "Entire group");
    setStage("fields");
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

  const handleRange = useCallback((next: ExportRange) => {
    setIncrementalError(null);
    setRunIncremental(null);
    setRange(next);
    setStage("format");
  }, []);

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
      setStage("output");
    },
    [config, fields, format, compression, threading, chunking.enabled],
  );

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
      setStage("mode");
    },
    [config, fields, format, compression, threading, chunking],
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
    setResumePlan(null);
    setResumeError(null);
    setIncrementalError(null);
    setOutcome(result);
    setStage("result");
  }, []);

  const chunked = chunking.enabled && format !== "sqlite";

  const suggestedOutput = useMemo(() => {
    if (!group || !config) return "";
    const base = topicId === null ? group.title : `${topicLabel} - ${group.title}`;
    const extension = chunked ? "" : outputExtension(format, compression);
    return defaultOutputPath(base, config.outputDir, extension);
  }, [group, config, topicId, topicLabel, format, compression, chunked]);

  const settings = useMemo<ExportSettings | null>(() => {
    if (!group) return null;
    return {
      group,
      topicId,
      topicLabel,
      fields,
      since: range.since,
      until: range.until,
      limit: range.limit,
      output,
      overwrite,
      format,
      compression,
      threading,
      chunking,
    };
  }, [
    group,
    topicId,
    topicLabel,
    fields,
    range,
    output,
    overwrite,
    format,
    compression,
    threading,
    chunking,
  ]);

  const handleReviewStart = useCallback(() => {
    if (!settings || resumeCheckInFlight.current) return;

    setResumeError(null);
    setIncrementalError(null);

    if (mode === "incremental") {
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
  }, [settings, mode]);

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
            onSelect={handleGroup}
            onBack={() => setStage("home")}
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
            onSelect={handleTopic}
            onBack={() => setStage("groups")}
            onAuthExpired={handleAuthExpired}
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
            onBack={() => setStage("fields")}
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
      case "output":
        return (
          <OutputScreen
            account={account}
            defaultPath={suggestedOutput}
            initial={output || undefined}
            format={format}
            compression={compression}
            chunking={chunking}
            chunked={chunked}
            onNext={handleOutput}
            onBack={() => setStage("chunking")}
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
            onBack={() => setStage("output")}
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
            fields={fields}
            range={range}
            output={output}
            overwrite={overwrite}
            format={format}
            compression={compression}
            threading={threading}
            chunking={chunking}
            chunked={chunked}
            mode={mode}
            busy={resumeChecking || incrementalChecking}
            error={mode === "incremental" ? incrementalError : resumeError}
            onStart={handleReviewStart}
            onBack={() => setStage("mode")}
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
            resume={mode === "full" ? runResume ?? undefined : undefined}
            incremental={
              mode === "incremental" ? runIncremental ?? undefined : undefined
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
            format={format}
            compression={compression}
            chunking={chunking}
            chunked={chunked}
            mode={mode}
            onHome={() => setStage("home")}
            onAgain={beginExport}
            onQuit={quit}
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
