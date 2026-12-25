# pr-review-kit

Reusable GitHub Actions mechanical PR risk gate with optional tiered Gemini 4 automated review.

## Features

- **Mechanical Risk Gate (`scripts/pr-risk-gate.mjs`):**
  - Classifies PRs into `LOW` / `MEDIUM` / `HIGH` using trusted base-commit config (`.github/pr-risk-config.json`).
  - Blocks added secrets (`private-key`, `github-token`, `github-pat`, `openai-key`, `anthropic-key`, `google-api-key`), merge conflict markers, and focused test calls.
  - Warns on skipped tests, type/lint suppressions, `|| true` in workflows/tests, code edits without test updates, UI edits without visual proof (`missing-visual-proof`), and oversized PRs (`maxCodeLines`).
  - Uses `git -c core.quotepath=false diff -z`, strict hunk tracking against header spoofing, and preserves original paths for deleted files.
- **Visual HTML PR Report & Gallery (`scripts/pr-visual-report.mjs`):**
  - Renders a self-contained, zero-script light/dark HTML5 report (`pr-visual-report.html`) uploaded as a 14-day workflow artifact.
  - Embeds Before/After HTML `<table>` image diffs for changed `.png`/`.jpg`/`.webp`/`.gif`/`.svg` assets (and optional captured screenshots via `screenshots_dir`).
  - Adds a compact KPI HTML table and collapsible Mermaid module-impact graph directly to the sticky PR comment.
  - Escapes all untrusted text and renders SVGs exclusively via `<img src="data:image/svg+xml;base64,...">` (never raw inline `<svg>`).
- **Optional Tiered AI Reviewer (`scripts/pr-ai-review.mjs`):**
  - Disabled by default (`enable_ai_review: false`) for 100% free mechanical-only mode.
  - When enabled with `GOOGLE_API_KEY`: `LOW` → `gemini-4-hydrogen`, `MEDIUM` → `gemini-4-helium`, `HIGH` → `gemini-4-carbon`.
  - Redacts secrets (including full multi-line PEM blocks) across added, removed, and context lines before sending outbound diffs.
  - Posts validated inline review comments on actual right-side diff lines and maintains one sticky summary comment.
- **Security Hardening:**
  - SHA-pinned GitHub Actions, `persist-credentials: false`, `env:`-only expression handling, trusted base-commit config and `AGENTS.md`, and fail-closed script resolution.

## Caller Workflow Example

Save as `.github/workflows/pr-auto-review.yml` in any repository and pin `ref` and `kit_ref` to a full commit SHA:

```yaml
name: Automated PR Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: write
  issues: write

concurrency:
  group: pr-auto-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    uses: LiP1042/pr-review-kit/.github/workflows/reusable-pr-auto-review.yml@<FULL_COMMIT_SHA>
    with:
      kit_repository: LiP1042/pr-review-kit
      kit_ref: <FULL_COMMIT_SHA>
      config_path: .github/pr-risk-config.json
      enable_ai_review: false
      screenshots_dir: ''
    secrets: inherit
```

## Repo Config Example (`.github/pr-risk-config.json`)

```json
{
  "highRiskPatterns": [
    "^\\.github/workflows/",
    "^\\.github/pr-risk-config\\.json$",
    "^scripts/pr-(risk-gate|ai-review)\\.mjs$",
    "(^|/)(auth|security|billing|payments?|migrations?|proxy|rbac|acl|oauth|secrets?)([./_-]|$)"
  ],
  "mediumRiskPatterns": ["^package\\.json$", "^scripts/", "^src/"],
  "codePathPatterns": ["^src/", "^server/", "^scripts/"],
  "testPathPatterns": ["(^|/)tests?/", "\\.(test|spec)\\.[cm]?[jt]sx?$"],
  "excludeFromAiDiff": [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "*.snap",
    "dist/**",
    "build/**",
    "*.png",
    "*.jpg",
    "*.jpeg",
    "*.webp",
    "*.mp4",
    "*.svg"
  ],
  "maxCodeLines": 500
}
```

## Local Tests

```bash
npm test
```
