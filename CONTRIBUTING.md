# Contributing

Contributions are welcome. Read the [development guide](docs/development.md) for setup, tests, CI and security reporting.

## License of contributions

By submitting a pull request, patch or other contribution, you agree that your contribution is licensed under the MIT License, the same license as this project. Do not contribute code you cannot license under these terms.

## Before opening a PR

```bash
npm ci
npm test
```

Keep changes focused, add tests for behavior changes, and keep existing output formats byte-identical when a new feature is off. Use a feature branch and describe the user-visible behavior and the checks you ran. Do not commit Telegram credentials, session strings, API keys, exported chats, redaction maps or media files.
