# Changelog

All notable changes to this plugin are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.2] - 2026-05-24

### Changed

- `manifest.json` description rewritten in English so it reads naturally to the international Obsidian community. The previous Chinese description still ships in the README.
- Description now ends with an ASCII `.` instead of a Chinese `。`, clearing the only warning from the Obsidian Community directory automated review.

## [1.0.1] - 2026-05-24

### Fixed

- Filename / display-title splitting no longer breaks on ASCII `.` — Chinese titles like "月入7.7万美元..." were being truncated to "月入7". The regex now only splits on `。！？` and newlines, matching the original 1.0.x behaviour.

## [1.0.0] - 2026-05-24

### Added

- First public release.
- Import Douyin / TikTok videos as Markdown via local backend ASR.
- Import Douyin image posts (图文) with per-image OCR.
- Import WeChat Official Account articles (full body, inline images).
- Import YouTube videos as timestamped transcripts.
- Inbox folder for "drop a file, get a note" automations.
- Optional local download of no-watermark MP4 for video posts.
- Settings tab with backend URL, API key, filename pattern, raw folder.

[1.0.0]: https://github.com/vancoder4-cyber/anycontent-obsidian-importer/releases/tag/1.0.0
[1.0.1]: https://github.com/vancoder4-cyber/anycontent-obsidian-importer/releases/tag/1.0.1
[1.0.2]: https://github.com/vancoder4-cyber/anycontent-obsidian-importer/releases/tag/1.0.2
