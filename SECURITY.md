# Security policy

Report vulnerabilities privately through GitHub Security Advisories: open this repository's
**Security** tab and choose **Report a vulnerability**. Do not open a public issue containing a
session string, API hash, exported chat, redaction map, OpenAI/Qdrant key, or other sensitive
data.

## Scope

t-pull signs in with your own Telegram account and stores a session file in your private config
directory. The Telegram session file grants account access: keep the config directory private, do
not share session strings, and sign out if a session may have leaked.

The exporter is read-only toward Telegram and does not send, edit or delete messages. Exports
stay on your machine; the optional `push` command sends text only to the embedding provider and
Qdrant you configure. The core exporter has no telemetry.
