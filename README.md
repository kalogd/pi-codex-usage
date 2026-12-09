# Pi Codex Usage

A [Pi](https://github.com/badlogic/pi-mono) extension that displays remaining five-hour and weekly Codex usage in the TUI footer, alongside session token totals and context usage.

## Usage

Keep `pi-codex-usage.ts` and `usage.ts` together. Add the absolute path to `pi-codex-usage.ts` to the `extensions` array in Pi's `settings.json`, or load the directory as a Pi package with `pi install /path/to/pi-codex-usage`. To try the extension for one session:

```sh
pi -e /path/to/pi-codex-usage/pi-codex-usage.ts
```

The custom footer is active for the `openai-codex` and `openai` providers. Usage is refreshed every five minutes. It requires a compatible Codex OAuth token; ordinary API keys, unavailable limits, and request failures display `--`. The extension sends the token and account ID to ChatGPT's usage endpoint. It replaces the existing footer while active, so it may conflict with other footer extensions.

## Tests

With a recent Node.js version that supports TypeScript type stripping:

```sh
npm test
```
