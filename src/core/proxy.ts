import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HttpProxyTransport,
  MTProxyTransport,
  SocksTransport,
  type Transport,
} from "teleproto";
import { userProxyPath } from "./config.js";

export type ProxyType = "none" | "socks4" | "socks5" | "http" | "https" | "mtproxy";

export interface ProxyConfig {
  type: Exclude<ProxyType, "none">;
  host: string;
  port: number;
  username?: string;
  password?: string;
  secret?: string;
}

const moduleDir = dirname(fileURLToPath(import.meta.url));
export const projectProxyPath = join(moduleDir, "..", "..", "proxy.json");

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function parseProxyConfig(
  value: unknown,
  source = "proxy.json",
): ProxyConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${source}: expected a JSON object.`);
  }

  const raw = value as Record<string, unknown>;
  const type = raw.type;
  if (type === "none") return null;
  if (
    type !== "socks4" &&
    type !== "socks5" &&
    type !== "http" &&
    type !== "https" &&
    type !== "mtproxy"
  ) {
    throw new Error(
      `${source}: type must be one of none, socks4, socks5, http, https or mtproxy.`,
    );
  }

  const host = typeof raw.host === "string" ? raw.host.trim() : "";
  if (!host) throw new Error(`${source}: host is required.`);

  const port = raw.port;
  if (
    typeof port !== "number" ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error(`${source}: port must be an integer between 1 and 65535.`);
  }

  const result: ProxyConfig = { type, host, port };

  if (type === "mtproxy") {
    const secret = typeof raw.secret === "string" ? raw.secret.trim() : "";
    if (!secret) throw new Error(`${source}: secret is required for mtproxy.`);
    result.secret = secret;
    return result;
  }

  const username = nonEmpty(raw.username);
  const password = nonEmpty(raw.password);
  if (username !== undefined) result.username = username;
  if (password !== undefined) result.password = password;

  return result;
}

export async function loadProxyConfig(): Promise<ProxyConfig | null> {
  const explicit = process.env.TELEGRAM_PROXY_FILE?.trim();
  const candidates = explicit
    ? [resolve(explicit)]
    : [projectProxyPath, userProxyPath];

  for (const path of candidates) {
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (explicit) throw new Error(`Proxy config not found: ${path}`);
        continue;
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      throw new Error(
        `Proxy config ${path} is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    return parseProxyConfig(parsed, path);
  }

  return null;
}

export function createProxyTransport(proxy: ProxyConfig): Transport {
  switch (proxy.type) {
    case "socks5":
      return new SocksTransport({
        host: proxy.host,
        port: proxy.port,
        version: 5,
        username: proxy.username,
        password: proxy.password,
      });
    case "socks4":
      return new SocksTransport({
        host: proxy.host,
        port: proxy.port,
        version: 4,
      });
    case "http":
      return new HttpProxyTransport({
        host: proxy.host,
        port: proxy.port,
        username: proxy.username,
        password: proxy.password,
      });
    case "https":
      return new HttpProxyTransport({
        host: proxy.host,
        port: proxy.port,
        username: proxy.username,
        password: proxy.password,
        tls: true,
      });
    case "mtproxy":
      return new MTProxyTransport({
        host: proxy.host,
        port: proxy.port,
        secret: proxy.secret ?? "",
      });
  }
}

export function proxyDescription(proxy: ProxyConfig | null | undefined): string {
  if (!proxy) return "direct";
  const label =
    proxy.type === "socks5"
      ? "SOCKS5"
      : proxy.type === "socks4"
        ? "SOCKS4"
        : proxy.type === "http"
          ? "HTTP"
          : proxy.type === "https"
            ? "HTTPS"
            : "MTProxy";
  return `${label} ${proxy.host}:${proxy.port}`;
}
