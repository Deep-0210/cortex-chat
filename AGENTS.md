# Repository Guidelines

## Project Structure

Cortex CLI runs directly on Node.js 18 or newer and has no external dependencies. Both the `cortex` and `cortex-cli` commands launch `cli.js`. This file handles terminal interaction, slash commands, model requests, and tool execution. Keep project scanning, private-file filtering, and guide generation in `project-init.js`.

Tests live in `test/` and mirror the source filenames. Update `README.md` for setup changes and `CLI_GUIDE.md` when commands or interactive behavior change.

## Local Development

Run commands from the repository root. No build step is required.

- `npm start` launches an interactive session.
- `npm run doctor` runs CLI diagnostics.
- `npm test` runs the full suite with `node --test`.
- `node --test test/project-init.test.js` runs the project initialization tests alone.

For local configuration, copy `.env.example` to `.env` if you have no existing configuration. Keep credentials, local settings in `.config/`, and session history in `.session/` out of commits.

## Coding Style

Use CommonJS modules, two-space indentation, double quotes, and semicolons. Name functions and variables in camelCase, such as `analyzeProjectForInit`, and shared constants in uppercase with underscores, such as `MAX_READ_BYTES`. Prefer Node.js built-ins to preserve the zero-dependency design. No formatter or linter is configured.

## Testing Guidelines

Use `node:test` and `node:assert/strict`. Name files `<module>.test.js` and describe the expected behavior in each test name. Use temporary directories for project fixtures and a local HTTP server for simulated model responses. When changing scanning rules, test both files that should appear and private files that must stay excluded. Run the full suite before submitting. No coverage threshold is configured.

## Commits and Pull Requests

Both existing commits use a lowercase `feat:` prefix. For features, follow that pattern with a short imperative summary, such as `feat: improve project scanning`.

In pull requests, explain the user-visible change, link any related issue, and list the checks you ran. Include a sanitized terminal transcript or screenshot for interactive changes.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
