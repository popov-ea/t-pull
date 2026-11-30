import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProxyTransport,
  loadProxyConfig,
  parseProxyConfig,
  proxyDescription,
} from "../dist/core/proxy.js";

test("proxy config parsing accepts supported types", () => {
  assert.equal(parseProxyConfig({ type: "none" }), null);

  const socks = parseProxyConfig({
    type: "socks5",
    host: "127.0.0.1",
    port: 1080,
    username: "user",
    password: "pass",
  });
  assert.deepEqual(socks, {
    type: "socks5",
    host: "127.0.0.1",
    port: 1080,
    username: "user",
    password: "pass",
  });

  const mtproxy = parseProxyConfig({
    type: "mtproxy",
    host: "proxy.example.com",
    port: 443,
    secret: "0123456789abcdef0123456789abcdef",
  });
  assert.equal(mtproxy?.type, "mtproxy");
  assert.equal(mtproxy?.secret, "0123456789abcdef0123456789abcdef");
});

test("proxy config parsing rejects malformed values", () => {
  assert.throws(() => parseProxyConfig({ type: "unknown" }), /type must be/);
  assert.throws(() => parseProxyConfig({ type: "socks5", host: "", port: 1080 }), /host/);
  assert.throws(() => parseProxyConfig({ type: "socks5", host: "localhost", port: 0 }), /port/);
  assert.throws(() => parseProxyConfig({ type: "mtproxy", host: "localhost", port: 443 }), /secret/);
});

test("proxy descriptions hide credentials", () => {
  assert.equal(proxyDescription(null), "direct");
  assert.equal(
    proxyDescription({ type: "socks5", host: "127.0.0.1", port: 1080, username: "u", password: "p" }),
    "SOCKS5 127.0.0.1:1080",
  );
  assert.equal(
    proxyDescription({ type: "https", host: "proxy.example.com", port: 8443 }),
    "HTTPS proxy.example.com:8443",
  );
});

test("proxy transports are created for every supported type", () => {
  const socks = createProxyTransport({ type: "socks5", host: "127.0.0.1", port: 1080 });
  assert.equal(socks.constructor.name, "SocksTransport");

  const socks4 = createProxyTransport({ type: "socks4", host: "127.0.0.1", port: 1080 });
  assert.equal(socks4.constructor.name, "SocksTransport");

  const http = createProxyTransport({ type: "http", host: "127.0.0.1", port: 8080 });
  assert.equal(http.constructor.name, "HttpProxyTransport");

  const https = createProxyTransport({ type: "https", host: "127.0.0.1", port: 8443 });
  assert.equal(https.constructor.name, "HttpProxyTransport");

  const mtproxy = createProxyTransport({
    type: "mtproxy",
    host: "127.0.0.1",
    port: 443,
    secret: "0123456789abcdef0123456789abcdef",
  });
  assert.equal(mtproxy.constructor.name, "MTProxyTransport");
});

test("loadProxyConfig reads an explicit TELEGRAM_PROXY_FILE", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-proxy-"));
  const path = join(dir, "proxy.json");
  await writeFile(
    path,
    JSON.stringify({ type: "socks5", host: "127.0.0.1", port: 1080 }),
  );
  const previous = process.env.TELEGRAM_PROXY_FILE;
  process.env.TELEGRAM_PROXY_FILE = path;

  try {
    const config = await loadProxyConfig();
    assert.equal(config?.type, "socks5");
    assert.equal(config?.port, 1080);
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_PROXY_FILE;
    else process.env.TELEGRAM_PROXY_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadProxyConfig reports a missing explicit file", async () => {
  const previous = process.env.TELEGRAM_PROXY_FILE;
  process.env.TELEGRAM_PROXY_FILE = "/nonexistent/telegram-export-proxy.json";

  try {
    await assert.rejects(() => loadProxyConfig(), /Proxy config not found/);
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_PROXY_FILE;
    else process.env.TELEGRAM_PROXY_FILE = previous;
  }
});
