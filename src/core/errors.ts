import type { HumanError } from "./types.js";

const AUTH_FATAL = new Set([
  "AUTH_KEY_UNREGISTERED",
  "AUTH_KEY_DUPLICATED",
  "SESSION_REVOKED",
  "USER_DEACTIVATED_BAN",
]);

const RETRYABLE_LOGIN = new Set([
  "PHONE_CODE_INVALID",
  "PHONE_CODE_EMPTY",
  "PHONE_CODE_EXPIRED",
  "PHONE_NUMBER_INVALID",
  "PHONE_PASSWORD_INVALID",
  "PASSWORD_HASH_INVALID",
  "SRP_ID_INVALID",
]);

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { errorMessage?: unknown; message?: unknown };
  if (typeof candidate.errorMessage === "string") return candidate.errorMessage;
  if (typeof candidate.message === "string") {
    const match = /^([A-Z][A-Z0-9_]+)/.exec(candidate.message);
    if (match) return match[1];
  }
  return undefined;
}

export function describeError(error: unknown): HumanError {
  const code = errorCode(error);
  const rawMessage =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  const flood = /FLOOD_WAIT_(\d+)/.exec(code ?? rawMessage);

  if (flood) {
    const seconds = Number(flood[1]);
    return {
      message: "Telegram asked this client to slow down.",
      hint: `Wait ${seconds} second${seconds === 1 ? "" : "s"} and try again.`,
      code,
      fatalAuth: false,
    };
  }

  if (code && AUTH_FATAL.has(code)) {
    return {
      message: "This Telegram session is no longer valid.",
      hint: "Sign in again from the account screen.",
      code,
      fatalAuth: true,
    };
  }

  const known: Record<string, HumanError> = {
    PHONE_CODE_INVALID: {
      message: "The login code is incorrect.",
      hint: "Check the code in Telegram and try again.",
      code,
      fatalAuth: false,
    },
    PHONE_CODE_EMPTY: {
      message: "The login code is empty.",
      hint: "Enter the code Telegram sent you.",
      code,
      fatalAuth: false,
    },
    PHONE_CODE_EXPIRED: {
      message: "The login code has expired.",
      hint: "Request a new code by entering your phone number again.",
      code,
      fatalAuth: false,
    },
    PHONE_NUMBER_INVALID: {
      message: "Telegram rejected the phone number.",
      hint: "Use the international format, for example +79991234567.",
      code,
      fatalAuth: false,
    },
    PHONE_PASSWORD_INVALID: {
      message: "The two-step verification password is incorrect.",
      hint: "Try again or check the password in Telegram settings.",
      code,
      fatalAuth: false,
    },
    PASSWORD_HASH_INVALID: {
      message: "The two-step verification password is incorrect.",
      hint: "Try again or check the password in Telegram settings.",
      code,
      fatalAuth: false,
    },
    SESSION_PASSWORD_NEEDED: {
      message: "This account uses two-step verification.",
      hint: "Enter the password when prompted.",
      code,
      fatalAuth: false,
    },
    API_ID_INVALID: {
      message: "Telegram rejected the API ID.",
      hint: "Check the API ID and hash from my.telegram.org.",
      code,
      fatalAuth: false,
    },
    API_ID_PUBLISHED_FLOOD: {
      message: "This API ID is used by too many clients.",
      hint: "Create a separate application at my.telegram.org.",
      code,
      fatalAuth: false,
    },
    PEER_ID_INVALID: {
      message: "The group is not available to this account.",
      hint: "Refresh the group list or check that you are still a member.",
      code,
      fatalAuth: false,
    },
    CHANNEL_PRIVATE: {
      message: "This group is private.",
      hint: "Join the group from this account before exporting.",
      code,
      fatalAuth: false,
    },
    CHAT_FORUM_DISABLED: {
      message: "This group does not have topics enabled.",
      hint: "Export the whole group instead.",
      code,
      fatalAuth: false,
    },
    TOPIC_ID_INVALID: {
      message: "The selected topic no longer exists.",
      hint: "Reload the topic list and choose another topic.",
      code,
      fatalAuth: false,
    },
    CHAT_ADMIN_REQUIRED: {
      message: "Telegram requires administrator rights for this action.",
      hint: "Try exporting the whole group instead.",
      code,
      fatalAuth: false,
    },
    AUTH_USER_CANCEL: {
      message: "Sign-in was cancelled.",
      code,
      fatalAuth: false,
    },
  };

  if (code && known[code]) return known[code];

  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|CONNECTION_|TIMEOUT/.test(rawMessage)) {
    return {
      message: "Cannot reach Telegram.",
      hint: "Check your network connection and try again.",
      code,
      fatalAuth: false,
    };
  }

  return {
    message: rawMessage || "Unknown error.",
    hint: undefined,
    code,
    fatalAuth: false,
  };
}

export function isRetryableLoginError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && RETRYABLE_LOGIN.has(code);
}

export function isAuthCancel(error: unknown): boolean {
  const code = errorCode(error);
  return code === "AUTH_USER_CANCEL" || (error instanceof Error && error.message === "AUTH_USER_CANCEL");
}
