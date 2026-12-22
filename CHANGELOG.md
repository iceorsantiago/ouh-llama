# Changelog

All notable changes to Ouh Llama are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-22

First release.

### Added

- Desktop chat for the Ollama models on this computer. It talks only to Ollama on `127.0.0.1:11434` and keeps chats as files in your home folder.
- Four modes (Instant, Everyday, Everyday · Think, High Effort) on the qwen3.5 models, with an offer to install a missing model.
- Streaming replies with stop, retry, "thinking" blocks, image input and sanitized Markdown.
- Agent mode: a local model can list, read, find, write, edit and trash files and run commands, with an approval card before every command and a hard refusal of `sudo`.
- Crash-safe storage: atomic writes, `.bak` copies, daily snapshots, schema migrations and explicit recovery choices.
- Chat search, export to Markdown or JSON, themes (system, light, dark, day and night hours, sunrise and sunset) and the llama mascot.
- Linux packages: a `.deb`, an AppImage and a zip, each published with SHA256 checksums.

[0.1.0]: https://github.com/iceorsantiago/ouh-llama/releases/tag/v0.1.0
