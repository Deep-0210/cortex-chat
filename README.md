# <img src="app/icon.svg" width="32" height="32" alt=""> Cortex Chat

> A standalone autonomous terminal AI engineering assistant and a Next.js conversational web app. Connects to Google Gemini and OpenAI-compatible endpoints such as FreeLLMAPI, LM Studio, Ollama, vLLM, or OpenAI.

[![License: MIT](https://img.shields.io/badge/License-MIT-amber.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-v18%2B-green.svg)](https://nodejs.org/)
[![CLI Dependencies](https://img.shields.io/badge/CLI%20Dependencies-0%20(Native%20APIs)-blue.svg)](https://nodejs.org/)

---

## 🌟 Key Features

- **⚡ Zero-dependency CLI**: Built with native Node.js core modules (`http`, `https`, `readline`, `child_process`, `fs`). No `npm install` needed for core CLI!
- **💬 Next.js web app**: A browser-based AI chat with Google Gemini, streaming responses, searchable local conversation history, file attachments, Markdown rendering, and responsive light/dark themes.
- **🚀 First-Time Project Onboarding**: Interactive wizard checks your Node runtime, shell, and API credentials, prompts for your target project folder (with smart project detection), and sets up your workspace.
- **📄 Codebase Scanner & `information.md` Context**: Inspects project files, dependencies, routes, and UI components to generate an `information.md` guide used when no `cortex.md` exists.
- **🎨 Warm Terracotta TUI**: Elegant engineering terminal UI featuring warm terracotta styling, rounded cards, real-time response streaming, and side-by-side visual diffs.
- **🔄 Session Persistence & Continuity**: Automatically preserves conversation history across exits. Resume your last session on startup, name/rename sessions, and switch between past conversations anytime.
- **🛡️ 100 Autonomous Tool Turns**: High safe default of 100 tool iterations per prompt with interactive continuation prompts and graceful synthesis passes—no premature cutoffs!
- **🛠️ 8 Autonomous Native Machine Tools**:
  - `read_file`: Inspect file contents with line numbers and line ranges.
  - `write_file`: Create new files or overwrite existing ones cleanly.
  - `edit_file`: Surgical targeted string replacements with visual diffs.
  - `append_file`: Safely append logs, options, or exports.
  - `list_directory`: Explore workspace directory structures.
  - `search_files`: Regex/pattern text search across project codebases.
  - `run_command`: Execute shell/terminal commands directly.
  - `delete_file`: Remove temporary files or directories safely.
- **🧠 Collapsible Thinking / Reasoning Traces**: Real-time duration timer and collapsible reasoning traces for chain-of-thought models.
- **📁 Project Memory (`cortex.md` & `information.md`)**: `/init` creates an evidence-based `cortex.md` from inspected project files. `/memory` displays the active guide.
- **📝 Multi-Line & Clipboard Paste Buffering**: Triple quotes (`"""`), `/multiline` mode, trailing backslash (`\`), non-blocking clipboard paste buffering (allows typing additional instructions before submitting), and seamless `Ctrl+W` word deletion.
- **🔁 Connection Retries**: Retries transient network and API failures within a configurable timeout.

---

## 🚀 Quick Start

Cortex has two ways to use the same repository. Run the terminal assistant for local engineering work, or run the Next.js web app for conversational AI in your browser.

### Web app (Next.js)

Use Node.js 20.9 or newer for the web app.

```bash
git clone https://github.com/Deep-0210/cortex-chat.git
cd cortex-chat
npm install
```

Create a `.env.local` file in the repository root for the web app:

```env
GEMINI_API_KEY=your_google_gemini_api_key_here
OPENAI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
OPENAI_MODEL=auto
REASONING_EFFORT=low
WEB_CHAT_TIMEOUT_MS=240000
MONGODB_URI=mongodb://127.0.0.1:27017
MONGODB_DB=cortex_chat
```

Use `GEMINI_API_KEYS` (comma-separated) to enable key rotation. The default web model picker includes five Gemini 3.5 and newer text chat models with free-tier access, ordered from lightweight to advanced reasoning. The optional `GEMINI_MODELS` list adds supported configured models to the available automatic routes. Model catalog visibility does not guarantee quota or access on a particular API key. Selecting a specific model keeps that model during key rotation. During temporary Gemini overload (`HTTP 503 UNAVAILABLE`) or transient failures, Cortex Web uses bounded exponential backoff with jitter (`MAX_RETRIES`, default `4` additional retry rounds for web within `WEB_RETRY_MAX_MS`, default `60000` ms) alongside key/model rotation inside `WEB_CHAT_TIMEOUT_MS` (default `240000` ms, capped at `260000` ms). Auto mode falls back to another eligible healthy model on 503, while manually selected models wait and retry with their selected reasoning level. If `FALLBACK_BASE_URL`, `FALLBACK_API_KEY` (or `FALLBACK_API_KEYS`), and `FALLBACK_MODEL` (or `FALLBACK_MODELS`) are configured, Cortex Web automatically falls back to that OpenAI-compatible provider when primary availability retries are exhausted.

Reasoning options depend on the selected model, ranging from minimal to extra-high where supported. Cortex sends Gemini's native thinking level and displays the applied level, response duration, and thinking tokens. If the provider omits a dedicated reasoning-token count, Cortex estimates it from reported usage. Auto mode also takes the requested reasoning effort into account when choosing a model. See [Google's model catalog](https://ai.google.dev/gemini-api/docs/models) and [thinking settings](https://ai.google.dev/gemini-api/docs/thinking).

Start a local MongoDB instance or use a MongoDB Atlas connection string for `MONGODB_URI`. The web app defaults to the local MongoDB address when running outside Vercel. The database and conversations collection are created automatically as needed.

The database integration test can also run against a local MongoDB instance. Set `MONGODB_TEST_URI` to its connection string and run `npm test`. The test creates and removes a uniquely named disposable database.

```bash
npm run web
```

Open [http://localhost:3000](http://localhost:3000). The browser app supports streaming replies, conversation history and search, new chats, rename and deletion, Markdown and copyable code, editing, regeneration, stopping replies, text/code attachments, conversation export, model selection, and light/dark themes. On desktop, laptop, and tablet layouts, the question rail previews earlier questions on hover or tap and jumps to their messages when clicked or tapped. The rail is hidden at phone-sized widths of 600px or less. Conversations are stored in MongoDB, and the latest 40 messages are used as conversation context.

Each conversation receives a random UUID and its own `/c/<id>` address. Selecting a chat updates the URL, and reopening that URL in the same browser restores the conversation. Active replies save progress periodically, and an interrupted generation can be retried after its 45-second inactivity lease expires. An HTTP-only browser session cookie identifies the owner of each conversation. Chats remain private to that browser session unless an account system is added. Existing browser-stored chats are imported into MongoDB on first launch. Appearance and model preferences continue to be stored in the browser.

For a production build:

```bash
npm run build
npm run web:start
```

#### Deploy to Vercel

Import this repository into Vercel, select the **Next.js** framework preset, and use the repository root as the project directory. Add the Gemini environment variables shown above, along with your MongoDB Atlas `MONGODB_URI` and optional `MONGODB_DB`, in the project's environment settings, then deploy. The Gemini API key and database connection string are used by server-side API routes. For a personal deployment, enable deployment protection to restrict access to your API quota.

Enable Fluid Compute under the project's Functions settings for the chat route's 300-second maximum duration. By default the web chat has a 240-second generation deadline across model requests, retries, and tool turns, leaving time for MongoDB persistence. `WEB_CHAT_TIMEOUT_MS` can override this (up to 260000 ms). If unset, an existing `OPENAI_TIMEOUT_MS` setting is honored. The chat streams keep-alive events during longer reasoning and saves an error or partial response when the deadline is reached. See [Vercel function duration limits](https://vercel.com/docs/functions/configuring-functions/duration).

App metadata is defined in `app/layout.jsx`. The Cortex logo is available as a theme-aware SVG, a standard ICO favicon, an Apple touch icon, and a PNG used for social link previews. The main interface lives in `app/components/` and the streaming server endpoints in `pages/api/`.

### Terminal CLI

The terminal assistant runs directly on Node.js 18 or newer and needs no dependencies installed to run from a clone. Follow the configuration and CLI commands below.

### 1. Prerequisites
- **Node.js**: v18.0.0 or higher
- **LLM Endpoint**: Local or remote OpenAI-compatible API (e.g. FreeLLMAPI, LM Studio, Ollama, OpenAI).

### 2. Setup
Clone the repository:
```bash
git clone https://github.com/Deep-0210/cortex-chat.git
cd cortex-chat
```

Create a `.env` configuration file in the root folder (or copy from `.env.example`):
```bash
cp .env.example .env
```

Configure your `.env` settings:
```env
OPENAI_BASE_URL=http://localhost:3001/v1
OPENAI_API_KEY=your_api_key_here
OPENAI_MODEL=auto:fast
REASONING_EFFORT=low

# Target project workspace (relative or absolute path)
WORKING_DIR=./portfolio

MAX_TURNS=100
MAX_RETRIES=2
```

Launch the CLI:

```bash
node cli.js
```

Alternatively, run `npm start`. Both commands start the terminal assistant.

For a quick FreeLLMAPI check, run `npm run doctor` to time the model-list request.
Then run `node cli.js --model auto:fast --effort low "Reply with OK"` to test a
streamed reply using FreeLLMAPI's speed-oriented route. Existing model settings
in your environment or `.env` override the built-in default.

---

## 💻 Usage

> 📖 **Full Documentation**: Check out the comprehensive **[CLI User Guide](CLI_GUIDE.md)** for detailed walkthroughs of all options, flags, slash commands, session persistence, and machine tools.

### Interactive Terminal Assistant (Cortex CLI Mode)
Launch the interactive CLI in your workspace:
```bash
node cli.js
# or
npm run cortex
# or if linked globally: cortex
```
Running `node cli.js` displays a startup banner featuring your **currently working project name**, directory, model, git branch, and memory status, starting a brand-new session immediately without prompting for previous sessions.

### Multi-Line Input & Editing
- Press **Enter** to submit your prompt.
- Press **Ctrl+J** (or **Shift+Enter**) to insert a newline without submitting (` │ ` multiline continuation indicator).
- Press **Ctrl+W** to delete words backwards cleanly (works across continuation lines).
- Pasting multiline text automatically buffers onto continuation lines without auto-submitting, allowing you to add more info before pressing Enter.

### Project-Based Session Persistence & Resuming
All conversation sessions are strictly project-based and saved into `.session/` inside your target project directory (`<working-project>/.session/`):

```bash
# Resume by renamed session name directly
node cli.js --portfolio-ui-overhaul

# Resume by session ID
node cli.js --session-id session_1731613456

# Resume the latest session for the active project
node cli.js --session-id
# or
node cli.js --resume

# Standard flag
node cli.js --session portfolio-ui-overhaul
```

If a specified session does not exist in the selected project, Cortex CLI displays a clean notice and starts a fresh new session:
```text
⚠️ For selected project "portfolio", no session available with provided session name "my-task". Starting new session.
```

### Resume Latest Session Immediately
```bash
node cli.js --resume
# or shorthand
node cli.js -r
```

### Single-Shot Terminal Task
Execute a task directly from the command line:
```bash
node cli.js "Create a basic Express server in server.js and install express"
```

For unattended tasks that need to edit files or run commands, pass `--auto-approve` explicitly. Without a terminal, Cortex declines tool actions that require confirmation.

### Single-Shot Task with Previous Session Context
```bash
node cli.js --portfolio-auth "Now add unit tests for the auth functions"
node cli.js --session-id session_1731613456 "Summarize changes"
```

### Run Health Diagnostics
Check API credentials, model readiness, and project environment:
```bash
node cli.js --doctor
```

---

## ⚙️ CLI Options & Flags

| Flag | Shorthand | Description | Default |
| :--- | :--- | :--- | :--- |
| `--session-id [id]` | | Resume session by ID (or resume current/latest session if ID omitted) | None |
| `--<session-name>` | | Directly launch a renamed session (e.g. `node cli.js --portfolio-auth`) | None |
| `--session <name\|id>` | `-s <name\|id>` | Resume a specific session by custom name or ID | None |
| `--resume` | `-r`, `--continue` | Resume the latest conversation session immediately | Prompted if recent |
| `--new` | | Force starting a clean session without asking | None |
| `--init-project` | `--setup` | Run project setup wizard & environment check | None |
| `--init [--force]` | `--in` | Inspect the selected project and create `cortex.md` | Preserve existing guide |
| `--scan` | | Deeply inspect project files, update `information.md` & exit | None |
| `--info` | | Display current project context & architecture summary | None |
| `--max-turns <n>` | `-m <n>` | Max autonomous tool iterations per prompt | `100` |
| `--model <name>` | | Specify LLM model (e.g. `auto`, `gpt-oss-120b`, `gpt-4o`) | `.env` or `auto:fast` |
| `--effort <level>` | | Reasoning effort (`high`, `medium`, `low`, `none`, `off`) | `low` |
| `--dir <path>` | | Set target project working directory | Saved project or cwd |
| `--url <endpoint>` | | Custom base URL for LLM endpoint | `http://localhost:3001/v1` |
| `--confirm` | `-c` | Require approval for file changes, shell commands, and sensitive reads | On (default) |
| `--auto-approve` | `-y` | Automatically execute tools without asking | Off |
| `--doctor` | | Run system and API connectivity diagnostics | None |
| `--help` | `-h` | Display help screen with all flags and commands | None |

---

## ⚡ Interactive Slash Commands

While running in CLI mode, access built-in control commands:

| Command | Description |
| :--- | :--- |
| `/help` | Display interactive CLI help & command guide |
| `/session-id` | Display active session ID, name, message count, and direct restart commands |
| `/sessions` | List all saved conversation sessions with names, IDs, timestamps, and quick flags |
| `/rename <name>` | Rename active session (spaces auto-convert to hyphens `-`) |
| `/resume [name\|id]` | Switch to a session by custom name or ID (or reload latest) |
| `/new` | Start a fresh conversation session (current session is saved) |
| `/save [name]` | Save or rename the active session |
| `/turns [n]` | View or set tool iteration limit per prompt (default: 100) |
| `/scan` | Rebuild `information.md` from inspected files and keep the active conversation |
| `/info` | View foundational project context loaded from `information.md` |
| `/project` | Re-run project setup wizard and switch target project folder |
| `/init`, `/in` `[path] [--force]` | Inspect a project and create `cortex.md`; `--force` replaces an existing guide |
| `/memory` | Inspect currently loaded project guidelines and memory from `cortex.md` |
| `/compact` | Compact conversation history to optimize token usage |
| `/tokens` | Show estimated context size and token counts when the provider reports them |
| `/model [name]` | Change active LLM model dynamically |
| `/effort <level>` | Adjust reasoning effort level (`high`, `medium`, `low`, `off`) |
| `/permissions` | Switch tool confirmation mode (`auto-approve` vs `confirm`) |
| `/diff [on\|off]` | Toggle visual colored file edit diffs |
| `/git` | View current git status, branch, and recent commit history |
| `/pwd` | Print current working directory |
| `/cd <path>` | Change working directory within the session |
| `/ls [path]` | List files and directories in path |
| `/read <file>` | Inspect file contents with line numbers |
| `/doctor` | Run connection & model health checks |
| `/clear` | Clear terminal screen and reset turn history |
| `/exit` | Save active session and exit the CLI assistant |
| `!<command>` | Execute direct shell command (e.g., `!git status` or `!npm test`) |

---

## 📝 Multi-Line Prompting & Terminal Editing

Multi-line mode and interactive terminal controls are **active by default**:

1. **`ctrl+j` (small j, or `Shift+Enter`)**: Adds a new line under your active prompt with a visual `  │ ` continuation pipe.
2. **`Enter`**: Submits and executes the full prompt immediately.
3. **`Ctrl+W`**: Deletes the preceding word and trailing spaces backwards cleanly across lines.
4. **`BackSpace` on Empty Line**: Deletes the empty line and returns your cursor back to the previous line.
5. **`Ctrl+C`**: Clears the active multi-line input buffer without quitting. Press twice to exit.
6. **Clipboard Paste Buffering**: Pasting multi-line code buffers into continuation lines without auto-executing, allowing you to append additional information or instructions before pressing Enter.
7. **Explicit Block Syntax (`"""` or ```` ``` ````)**: Still supported for wrapping large code blocks or templates.

---

## 📁 Project Memory (`cortex.md`)

Run `/init` (or `/in`) to create `cortex.md`. Cortex scans the project locally, then sends a bounded scan summary and the instructions in `init-prompt.md` to the selected model in one request. Edit that prompt to change how future memory files are written. Without an API key, Cortex writes the local scan guide. Use `/memory` to read the result. To regenerate an existing guide, run `/init --force` or `node cli.js --dir "<path>" --init --force`.

`/scan` uses the same analyzer to write `information.md`, which you can read with `/info`. When `cortex.md` exists, it supplies the assistant's project context. Use `/memory` to view it.

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).
