# 📖 Cortex CLI — Complete User Guide

> **`cortex-cli`** (`cli.js`) is a zero-dependency, standalone autonomous AI software engineering agent. It operates directly on your machine through an interactive terminal interface, autonomously reading, editing, creating, and debugging codebases using native tools.

---

## 📑 Table of Contents

1. [Prerequisites & Quick Setup](#1-prerequisites--quick-setup)
2. [First-Time Onboarding & Project Setup](#2-first-time-onboarding--project-setup)
3. [Launching the CLI](#3-launching-the-cli)
4. [CLI Command-Line Options (Flags)](#4-cli-command-line-options-flags)
5. [Session Persistence & Continuity](#5-session-persistence--continuity)
6. [Autonomous Tool Execution & Iteration Limits](#6-autonomous-tool-execution--iteration-limits)
7. [Interactive Slash Commands](#7-interactive-slash-commands)
8. [Multi-Line Prompts, Pasting & Terminal Editing](#8-multi-line-prompts-pasting--terminal-editing)
9. [Direct Shell Execution (`!<command>`)](#9-direct-shell-execution-command)
10. [Autonomous Machine Tools Reference](#10-autonomous-machine-tools-reference)
11. [Project Memory (`cortex.md`) & Knowledge Base (`information.md`)](#11-project-memory-cortexmd--knowledge-base-informationmd)
12. [Troubleshooting, Connection Resilience & Diagnostics](#12-troubleshooting-connection-resilience--diagnostics)

---

## 1. Prerequisites & Quick Setup

For the Next.js browser interface, see the [Web app setup in the README](README.md#web-app-nextjs). CLI commands below continue to use `cli.js` and the root `.env`. The web app uses `.env.local` or Vercel environment variables, and its conversation history is stored in MongoDB independently of CLI project sessions.

### System Requirements
- **Node.js**: v18.0.0 or higher (Native `fetch`, `AbortController`, and modern `readline` support).
- **Operating System**: Windows (PowerShell / Command Prompt / Terminal), macOS, or Linux.
- **LLM Endpoint**: Any OpenAI-compatible API endpoint (e.g., FreeLLMAPI, LM Studio, Ollama, vLLM, OpenRouter, or OpenAI).

### Configuration (`.env`)
Create or edit `.env` in the `cortex-cli` directory:

```env
# FreeLLMAPI or OpenAI-compatible endpoint
OPENAI_BASE_URL=http://localhost:3001/v1

# API Key (freellmapi-... or sk-...)
OPENAI_API_KEY=freellmapi-your-api-key-here

# Default Model (e.g. gpt-oss-120b, gemini-3.8-flash, auto)
OPENAI_MODEL=auto:fast

# Reasoning Effort (high | medium | low | none | off)
REASONING_EFFORT=low

# Target Working Project Directory (Path to your project workspace)
# Supports absolute path or relative path from CLI folder (e.g. ./portfolio or ../portfolio)
WORKING_DIR=./portfolio
# Alternatively:
# PROJECT_DIR=./portfolio

# Max autonomous tool iterations per prompt (default: 100)
MAX_TURNS=100

# Connection retries for transient network drops (default: 2)
MAX_RETRIES=2
```

### Project Workspace Resolution Hierarchy
How does Cortex CLI determine which project you want to work on?
1. **CLI Flag (`--dir <path>`)**: Explicit target directory passed at runtime (highest priority).
2. **Environment Variable / `.env` (`WORKING_DIR` or `PROJECT_DIR`)**: Configured path in `.env`.
3. **Saved Configuration (`setup.json`)**: The selected project is saved in the user's Cortex configuration directory under `%APPDATA%` on Windows or `$XDG_CONFIG_HOME` on macOS and Linux. The default on macOS and Linux is `~/.config`.
4. **Interactive Setup Wizard**: If running interactively for the first time without `.env` or saved config, the CLI checks `process.cwd()` for project directories containing `package.json` or `.git` (e.g., `./portfolio`) and prompts you to select one.
5. **Fallback**: Defaults to current working directory (`process.cwd()`).

> **Note**: You can also pass your API key directly on the command line:
> ```bash
> node cli.js freellmapi-your-api-key-here
> ```

---

## 2. First-Time Onboarding & Project Setup

When you launch `node cli.js` (or `cortex`) for the first time, the CLI automatically launches an interactive **3-step onboarding wizard**:

```text
╭────────────────────────────────────────────────────────────────────────╮
│  C>_ Cortex CLI — Initial Project Setup & Environment Check           │
│  Configuring your engineering workspace and AI context                 │
╰────────────────────────────────────────────────────────────────────────╯

Step 1: Environment Check
  Node.js:      v20.x.x (win32-x64)
  Shell:        PowerShell
  API Endpoint: http://localhost:3001/v1
  Active Model: auto (effort: high)
  API Key:      ✔ Detected (freellmapi-5...1276)

Step 2: Project Workspace Selection
Specify the project folder where you want Cortex CLI to read, build, and edit code.

  Detected local projects in current directory:
    [1] ./portfolio (Node/JS Project)
    [2] . (Current directory: D:\Deep\Radix\Portfolio)

  Choose an option (1-2) or enter custom path [default: 1]: 1
  ✔ Active project folder set to: D:\Deep\Radix\Portfolio\portfolio

Step 3: Deep Project File Inspection & Knowledge Base
  Scanning and carefully inspecting all project files...
  ✔ Inspected 25 files (2,650 lines of code).
  ✔ Detected Stack: Next.js (16.4.5), React (19.0.0), Tailwind CSS, TypeScript
  ✔ Mapped Routes: /, /about, /contact, /experience, /projects, /skills
  ✔ Created foundational context file: D:\Deep\Radix\Portfolio\portfolio\information.md
  This file will automatically provide architectural context for all new sessions.

✨ Project setup complete! Starting Cortex CLI session...
```

### What Happens Behind the Scenes?
1. **Environment Verification**: Verifies your Node.js runtime, OS shell, FreeLLMAPI/OpenAI endpoint, and detects your API credentials.
2. **Project Folder Selection**: Lets you pick any local project folder (or detects subprojects like Next.js, Express, React, etc.). The choice is saved into `.session/setup.json` inside your working project.
3. **Deep Codebase Inspection**: A recursive file walker inspects all configuration files (`package.json`, `tsconfig.json`, `next.config.*`), maps out all application routes and API endpoints, inspects UI components, and calculates codebase metrics—while cleanly ignoring `node_modules`, `.git`, `.next`, lockfiles, and binaries.
4. **`information.md` Generation**: Synthesizes a structured architectural guide inside your project root.
5. **Initial AI Context Foundation**: The contents of `information.md` are used as initial context when no `cortex.md` guide exists.

> 💡 **Re-running Setup**: You can re-run this setup anytime with `node cli.js --init-project` or with the in-session `/project` command.

---

## 3. Launching the CLI

### 1. Interactive REPL Mode (Recommended)
Start an interactive engineering session:
```bash
node cli.js
```

When Cortex CLI starts, it presents a startup banner with your **currently working project name**, directory, git branch, model, and memory status:
```text
╭──────────────────────────────────────────────────────────────────────────╮
│  C>_ Cortex CLI (v1.0.0)                                                 │
│  Project: cortex-cli                                                     │
│  Dir: cortex-cli  |  Git: main  |  Approvals: confirm         │
│  Model: gpt-oss-120b  |  Effort: high  |  Max Turns: 100                 │
│  Memory: ✔ cortex.md                                                     │
╰──────────────────────────────────────────────────────────────────────────╯
Prompt: Enter to send, ctrl+j (or Shift+Enter) for new line, /help for commands.

╭─ cortex-cli [main] (gpt-oss-120b)
╰─❯ 
```

### 2. Configure / Re-scan Project Workspace
Run the first-time setup or switch project folders:
```bash
node cli.js --init-project
```

### 3. Scan & Generate `information.md` Directly
Deeply inspect the project and refresh `information.md` without starting a chat session:
```bash
node cli.js --scan
# or for a specific directory
node cli.js --dir "D:\Projects\MyPortfolio" --scan
```

### 4. Inspect Current Project Context
View the architectural summary loaded from `information.md`:
```bash
node cli.js --info
```

### 5. Resume Session by ID or Current Session
Reopen your exact session by ID, or resume the latest session with full chat history and context:
```bash
# Resume by explicit session ID
node cli.js --session-id session_1731613456

# Resume the active/latest session immediately without prompts
node cli.js --session-id
```

### 6. Resume Session Directly by Renamed Name
Launch any renamed session directly using `--<session-name>` or `--session <name>`:
```bash
# Direct flag using the session's name
node cli.js --portfolio-auth

# Or standard flag
node cli.js --session portfolio-auth
```

### 7. Resume Latest Session
Pick up right where you left off from your last session:
```bash
node cli.js --resume
# or shorthand
node cli.js -r
```

### 8. Force a Clean New Session
Bypass resume prompts and start completely fresh:
```bash
node cli.js --new
```

### 9. Single-Shot Task Execution
Run a specific task from your terminal and exit once completed:
```bash
node cli.js "Run npm test and fix any failing unit tests"

# Or run single-shot in an existing session's context:
node cli.js --session-id session_1731613456 "Summarize changes"
node cli.js --portfolio-auth "Add login unit tests"
```

### 10. Target Specific Working Directory
Point the agent at any project on your computer:
```bash
node cli.js --dir "D:\Projects\MyPortfolio"
```

### 11. Run Diagnostic Health Check
Verify network connectivity, API key, model health, and project memory:
```bash
node cli.js --doctor
```

---

## 4. CLI Command-Line Options (Flags)

| Option / Flag | Shorthand | Description | Default |
| :--- | :--- | :--- | :--- |
| `--session-id [id]` | | Resume session by ID (or resume current/latest session if ID omitted) | None |
| `--<session-name>` | | Directly launch a renamed session (e.g. `node cli.js --portfolio-auth`) | None |
| `--session <name\|id>` | `-s <name\|id>` | Resume a specific session by custom name or session ID | None |
| `--resume` | `-r`, `--continue` | Immediately resumes the latest conversation session | Prompted if recent |
| `--new` | | Force a clean, fresh session without asking to resume | None |
| `--init-project` | `--setup` | Run project setup wizard & environment check | None |
| `--init [--force]` | `--in` | Inspect the selected project and create `cortex.md` | Preserve existing guide |
| `--scan` | | Deeply inspect project files, update `information.md` & exit | None |
| `--info` | | Display current project context & architecture summary | None |
| `--model <name>` | | Specify the LLM model (e.g. `auto`, `gpt-oss-120b`, `gpt-4o`) | `.env` or `auto:fast` |
| `--effort <level>` | | Reasoning effort (`high`, `medium`, `low`, `none`, `off`) | `low` |
| `--max-turns <n>` | `-m <n>` | Maximum tool execution turns allowed per prompt | `100` |
| `--dir <path>` | | Set the target project directory | Saved project or cwd |
| `--url <endpoint>` | | Custom base URL for the LLM endpoint | `http://localhost:3001/v1` |
| `--confirm` | `-c` | Require approval for file changes, shell commands, and sensitive reads | On (default) |
| `--auto-approve` | `-y` | Automatically execute tools without asking confirmation; required for unattended tool actions | Off |
| `--doctor` | | Run system and API connectivity diagnostics | None |
| `--help` | `-h` | Display help screen with all flags and commands | None |

---

## 5. Project-Based Sessions, Renaming & Continuity

`cli.js` features strictly **project-based session persistence**: every session is saved directly into `.session/` inside your active project directory (`<working-project>/.session/`).

### Instant Fresh Start by Default
When you run `node cli.js` without session flags, the CLI immediately starts a brand-new session. It does **not** interrupt you with prompts asking to resume previous sessions.

### Resuming Sessions (Project-Based)
To resume a previous conversation session, pass the session name or ID:
```bash
# 1. Resume directly by renamed session name
node cli.js --portfolio-ui-overhaul

# 2. Resume by specific Session ID
node cli.js --session-id session_1731613456

# 3. Resume by standard --session flag
node cli.js --session portfolio-ui-overhaul

# 4. Resume the latest session for the active project
node cli.js --session-id
# or
node cli.js --resume
```

### Missing Session Handling & Graceful Fallback
If you specify a session name or ID that does not exist in the selected project, the CLI does not crash; it prints a clean notice and starts a fresh new session:
```text
⚠️ For selected project "portfolio", no session available with provided session name "different-session". Starting new session.
```

### Automatic Space-to-Hyphen Formatting
When renaming a session with spaces (e.g. `/rename my cool feature`), the CLI automatically replaces spaces with `-` (`my-cool-feature`), saves it into your project's `.session/` folder, and immediately prints the exact commands to restart it:
```text
✔ Session renamed to: "my-cool-feature" (session_1731613456)

Use any of these commands to start/resume this session:
  node cli.js --my-cool-feature
  node cli.js --session-id session_1731613456
  node cli.js --session my-cool-feature
  (Inside CLI: /resume "my-cool-feature")
```

### Getting Current Session ID (`/session-id`)
Type `/session-id` anytime in the REPL:
```text
● Active Session Information:
  Session ID:          session_1731613456
  Session Name:        "my-cool-feature"
  Messages in Context: 14
  Project Directory:   D:\Deep\Radix\Portfolio\portfolio

Use any of these commands from terminal to open this session:
  node cli.js --session-id session_1731613456
  node cli.js --session-id (resumes current/latest session)
  node cli.js --my-cool-feature
  node cli.js --session my-cool-feature
```

### Autosave
- **Turn-by-turn**: The session is automatically saved after every prompt and tool completion to `.session/<sessionId>.json` inside your active working project.
- **Safe Exit**: Pressing `Ctrl+C` or typing `/exit` safely flushes the active session state to disk.

### Managing & Renaming Sessions in the REPL
- `/session-id`: Display active session ID, title, message count, and direct launch commands.
- `/rename <name>`: Rename the active session (spaces auto-convert to `-`).
- `/rename <old_name_or_id> -> <new_name>`: Rename another saved session.
- `/resume <name_or_id>`: Continue any session by name or ID.
- `/sessions`: Display all saved past sessions with names, IDs, timestamps, message counts, and launch flags.
- `/new`: Start a brand-new conversation (your current session is safely saved).
- `/save [name]`: Save the active session or update its name.

---

## 6. Autonomous Tool Execution & Iteration Limits

When you give the agent an instruction, it autonomously analyzes the task, selects appropriate tools, executes them, analyzes their output, and continues until the task is complete.

### Safe Turn Limit (Hardcoded to 100)
- Previously hardcoded limits of 20 or 25 turns caused abrupt cutoffs during large code modifications.
- The limit is now **100 turns**, which provides ample room for deep exploration, multi-file edits, builds, and test runs.

### Interactive Extension Prompt
If a very complex workflow approaches the 100-turn limit, the CLI does **not** crash or abort. Instead, it asks:
```text
⚠️ Reached tool iteration limit (100 turns).
Continue execution for another 100 turns? [Y/n]: 
```
- Pressing **Enter** (`Y`) grants an additional 100 turns and seamlessly keeps working.
- Answering **No** (`N`) triggers a graceful **synthesis pass**: Cortex summarizes all work accomplished, changes made to files, and recommended next steps before ending the prompt cleanly.

---

## 7. Interactive Slash Commands

Type these commands directly inside the interactive prompt:

### Session & Continuity
| Command | Description |
| :--- | :--- |
| `/sessions` or `/history` | List all saved past sessions with names, IDs, message counts, and timestamps |
| `/rename <name>` | Rename the active conversation session (e.g. `/rename portfolio-auth`) |
| `/resume [name\|id]` or `/load` | Resume latest session or switch to a session by custom name or ID |
| `/new` or `/reset` | Save current session and start a clean, fresh conversation |
| `/save [name]` | Save or rename the active session with a custom name |
| `/clear` | Clear terminal output and reset turn history for this session |

### Model & Configuration
| Command | Description |
| :--- | :--- |
| `/model [name]` | View or dynamically switch the active LLM model (e.g. `/model gpt-4o`) |
| `/keys [next\|n]` | View configured API key pool, cooldowns, or switch active account |
| `/effort <level>` | Set reasoning effort (`high`, `medium`, `low`, `none`, `off`) |
| `/thinking [on\|off]` | Toggle between compact (`Thought for X.Xs`) and expanded thinking traces |
| `/steps` | Display the active task progress checklist |
| `/turns [n]` | View or change tool iteration limit (e.g. `/turns 150`) |
| `/permissions` | Toggle approval mode between `auto` and `confirm` |
| `/diff [on\|off]` | Toggle visual colored side-by-side git diffs for file edits |
| `/tokens` or `/stats` | View model info, estimated context size, and any token totals reported by the provider |

### Project & Codebase Inspection
| Command | Description |
| :--- | :--- |
| `/scan` or `/reindex` | Rebuild `information.md` from inspected files and keep the active conversation |
| `/info` or `/context` | View foundational project context loaded from `information.md` |
| `/project` or `/setup` | Re-run project setup wizard and switch target project folder |
| `/init` or `/in` `[path] [--force]` | Inspect a project and create `cortex.md`; `--force` replaces an existing guide |
| `/memory` | Inspect currently loaded project guidelines and memory from `cortex.md` |
| `/compact` | Compact conversation history into a concise summary to conserve tokens |
| `/git` | Show git branch, working tree changes, and recent commit history |
| `/pwd` or `/cwd` | Print current working directory |
| `/cd <path>` | Change working directory within the session |
| `/ls [path]` | Quick directory file listing |
| `/read <file>` | Inspect file contents with line numbers |
| `/doctor` | Run connection and environment health diagnostics |
| `/exit`, `/quit`, `/q` | Save active session and exit the CLI |
| `!<command>` | Execute a shell command directly (see below) |

---

## 8. Multi-Line Prompts, Pasting & Terminal Editing (Active by Default)

Multi-line mode and interactive terminal controls are **built directly into the default CLI input flow**. You no longer need to type special block modes or commands to write multi-line instructions:

### 1. Default Flow: `ctrl+j` for New Line, `Enter` to Send
- **Press `ctrl+j`** (small j, or **`Shift+Enter`** / **`Alt+Enter`**): Inserts a new line into your active prompt with a visual continuation pipe (`  │ `).
- **Press `Enter`**: Submits and executes the prompt.
- **Press `Ctrl+W`**: Deletes the preceding word and trailing spaces backwards cleanly across lines.
- **Press `BackSpace` on an empty line**: Deletes the empty line and returns your cursor back to the previous line.
- **Press `Ctrl+C`**: Clears the active multi-line input buffer without exiting the CLI. Press twice in succession to exit.
- **Up / Down Arrow Recall**: Single-line prompt architecture ensures clean history navigation and typing without cursor jumps or screen corruption.

```text
╭─ portfolio [main] (gemini-3.8-flash)
╰─❯ Please inspect the component architecture:            <-- Press ctrl+j
  │ 1. Verify if Navbar and Footer are Server Components   <-- Press ctrl+j
  │ 2. Ensure ContactForm has 'use client'                 <-- Press Enter to send!
```

### 2. Intelligent Clipboard Paste Buffering
Whenever you paste multi-line code or text from your clipboard, the CLI automatically detects the incoming stream and buffers the lines into continuation prompts (`  │ `) **without premature auto-execution**.
- You can review the pasted code.
- You can append additional instructions or context on the last line.
- You can edit with `Ctrl+W` or add more lines with `Ctrl+J`.
- The prompt executes strictly when you press **`Enter`**.

### 3. Optional Explicit Block Modes (Alternative)
For very large scripts or markdown templates, explicit block delimiters remain available:
- **Block Delimiters (`"""` or ```` ``` ````)**: Start with `"""`, type/paste your code across lines, and close with `"""`.
- **Dedicated Mode (`/multiline` or `/paste`)**: Enter block mode, type your prompt, then type `/submit` on a new line to send.
- **Trailing Backslash (`\`)**: End any line with a trailing backslash to continue on the next line.

---

## 9. Direct Shell Execution (`!<command>`)

Run native operating system commands directly from within the CLI without leaving your session or consuming LLM tokens:

```text
╭─ Portfolio (auto)
╰─❯ !git status

╭─ Portfolio (auto)
╰─❯ !npm test

╭─ Portfolio (auto)
╰─❯ !dir /B
```

---

## 10. Autonomous Machine Tools Reference

The agent autonomously utilizes 8 built-in machine tools:

1. **`read_file`**: Reads target file content with line numbers. Supports `start_line` and `end_line` ranges for large files.
2. **`write_file`**: Creates new files or completely rewrites existing files. Automatically ensures parent directories exist.
3. **`edit_file`**: Surgical text replacements using precise `target` and `replacement` string matching.
4. **`append_file`**: Appends lines or code blocks to the end of a file.
5. **`list_directory`**: Explores directory hierarchies, files, subfolders, and file sizes.
6. **`search_files`**: Recursive regex and string matching across the codebase to locate function definitions or references.
7. **`run_command`**: Runs terminal shell commands (PowerShell on Windows, bash on Linux/macOS) and captures exit codes, stdout, and stderr.
8. **`delete_file`**: Deletes files or directories safely (protected against critical system directories).

---

## 11. Project Memory (`cortex.md`) & Knowledge Base (`information.md`)

Cortex CLI can generate project memory from files it inspects:

### 1. Project Memory (`cortex.md`)
- **Memory generation** — `/init` and `/in` scan the project locally. With an API key, Cortex sends the selected model the bundled `init-prompt.md` and a bounded summary of project evidence, including paths, entry points, dependencies, and script names. The request excludes chat history and tool access. Cortex saves the completed Markdown reply. Without an API key it writes the local scan guide. A provider error leaves an existing file intact.
- **Target and replacement**: `/init <path>` selects another project. An existing guide is preserved unless you pass `--force`. From a shell, use `node cli.js --dir <path> --init --force`.
- **Default Memory**: Loaded into the agent's system prompt in new sessions. When present, it takes precedence over `information.md`.
- **Inspect Anytime**: Run `/memory` to view active project memory.

### 2. Foundational Architecture Guide (`information.md`)
- **Auto-Generated**: Created during first-run setup or via `/scan` / `node cli.js --scan`.
- **Inspection**: Uses the same analyzer as `/init` for package manifests, local imports, Next.js file routes, tests, and configuration.
- **Automatic Context Injection**: Loaded into the agent's system prompt when no `cortex.md` is present.
- **Inspect Anytime**: Run `/info` or `node cli.js --info` to inspect the loaded context.

---

## 12. Troubleshooting, Connection Resilience & Diagnostics

### Run Health Diagnostics
If you experience connection problems or model errors, run:
```bash
node cli.js --doctor
```
The command checks the model list endpoint, reports whether it lists the selected model, and shows the local project and Git branch. It uses a model list request, so verifying chat generation requires a chat request.

### Connection Retries and Timeouts
When network disruptions, Wi-Fi drops, or server reloads occur:
- **Progressive Retries**: Automatically retries up to twice by default, with delays of 1.5 and 2 seconds. A longer HTTP `Retry-After` takes precedence. If the delay exceeds the remaining request timeout, Cortex reports the API error immediately. Set `MAX_RETRIES` in your environment or `.env` to change the limit.
- **Chat Timeout**: Set `OPENAI_TIMEOUT_MS` to change the 120,000 ms default for each chat request cycle, including retries and streaming.
- **Live Terminal Indicators**: Displays real-time progress: `⏳ Connection dropped (<reason>). Retrying (n/2) in <x>s...`.
- **Fallback to `auto`**: With `MAX_RETRIES` set to 3 or more, on the third transient HTTP retry, the CLI tries the provider's `auto` model for that reply. Subsequent prompts start with the selected model.
- **History Integrity Cleanup**: If an outage persists through the configured retries, the CLI cleanly pops the un-responded user prompt (`history.pop()`) and returns to the interactive prompt (`╰─❯ `) without crashing or corrupting conversation context.
