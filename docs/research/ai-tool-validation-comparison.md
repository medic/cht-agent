# AI Coding Tool Validation Comparison

**Issue:** `medic/cht-agent#54`\
**Scope:** Industry comparison of how AI coding tools validate generated code, handle errors, surface user feedback, preview changes, and manage auto-accept/auto-run permissions—with practical recommendations for the `cht-agent` validation layer.

---

## Summary Table

| Feature | GitHub Copilot (Agent Mode) | Cursor (Agent Mode) | Aider | Continue.dev (Agent / Edit) | Sourcegraph Cody (Agentic Chat / Edit) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Automatic Linters** | Yes, in Agent mode (monitors lint & compile diagnostics and iterates; also supports linters via MCP) | Yes (reads linter errors automatically to detect and fix issues) | **Yes, by default** (built-in linters for popular languages + `--lint-cmd`; disable with `--no-auto-lint`) | Not enabled by default; can invoke linters via terminal/MCP tools in Agent mode | Manual / tool-assisted (can use Terminal tool via Agentic Chat; no built-in auto-lint loop documented) |
| **Test Execution** | Suggests & runs terminal/test commands in an iterative loop (with user approval or permission settings) | Yes (can run tests in terminal; auto-runs via YOLO mode with allow/deny lists) | Opt-in automatic (`--test-cmd` + `--auto-test`) or manual (`/test <cmd>`) | Via `run_terminal_command` tool in Agent mode (requires permission unless policy is set to Automatic) | Via Terminal tool in Agentic Chat (**always requires manual user approval**) |
| **Error Handling** | Reads compile, lint, terminal, and test output; self-iterates in a loop to fix issues until resolved | Reads linter errors and terminal exit codes; iteratively edits and re-runs until build/tests pass | Expects non-zero exit code + stdout/stderr; automatically attempts to repair failing lint/test errors | Catches tool output/errors and feeds them back into the model context so the agent decides next steps | Uses agentic retrieval to pull missing repo context before generating; users review and retry edits if needed |
| **User Feedback** | Changed-files working set, inline/multi-file diff toolbar, inline comments, Restore Checkpoint, terminal output | Composer review UX, visible terminal exit codes, background command status, persisted checkpoints | Direct terminal stdout/stderr output, prompt to add `/run` output to chat, automatic git commit messages | Explains steps in chat, shows tool calls with Continue/Cancel prompts, streams inline diffs into editor | Shows context retrieved by agent, highlights diffs in editor, clear manual approval prompts for terminal commands |
| **Auto-Accept / Auto-Run** | Configurable permission levels (`Manual` by default, `Allow all`, global auto-approval, saved approvals) | **YOLO mode** (auto-runs terminal commands with custom prompt + allow/deny lists); auto-saves edits to disk | `--auto-commits` enabled by default (`True`), `--auto-lint` on by default, `--auto-test` opt-in | Tool policies can be set to **Automatic** per tool/MCP (default prompts before every tool call) | **No auto-run for terminal** (LLM-generated commands always require manual approval) |
| **Change Preview** | Highlighted pending edits with **Keep / Undo** per hunk/file/all; Inline, Side-by-Side, or Multi-file diff editor | Diff review inside Composer with persisted checkpoints across reloads | Git-backed changes (with `--auto-commits` enabled by default) and standard CLI diff workflows | Inline diff streamed directly into the editor (accept/reject individual changes with keyboard shortcuts) | Inline diff preview on edit hotkey (`Opt+K`) with Accept / Reject controls |

---

## Tool-by-Tool Breakdown

### 1. GitHub Copilot (VS Code & Visual Studio Agent Mode)

* **Automatic Linters:** In Agent mode, Copilot responds to compile and lint errors and can invoke external linters and static analyzers through MCP servers.
* **Test Execution:** Offers terminal commands to compile, install packages, and run tests; iterates on results until the requested task completes.
* **Error Handling:** Operates in a self-iteration loop—inspecting code edit diagnostics, terminal output, and test failures, then applying follow-up edits automatically.
* **User Feedback:** Tracks edits in a pending-review **working set** (with a changed-files list/pill), provides **Restore Checkpoint** to revert to earlier requests, and supports inline diff feedback in the Agents window.
* **Auto-Accept / Auto-Run:** Defaults to **Manual** permissions for safety, while allowing configurable approval levels (`Allow all`, global auto-approval, or saved file-level approvals). Note that pending edits are already written to disk so tests run against them before pressing **Keep**.
* **Change Preview:** Offers **Inline**, **Side-by-Side**, and **Multi-file diff** views with per-change, per-file, and all-files **Keep** / **Undo** controls (no Git required for review).

### 2. Cursor (Agent Mode & Composer)

* **Automatic Linters:** Reads editor linter errors directly and attempts to resolve them automatically during agent iterations.
* **Test Execution:** Runs terminal commands including test suites and build tools (`tsc`, `npm test`, `vitest`, etc.), and monitors background commands.
* **Error Handling:** Captures terminal exit codes and build/test failures, feeding them back into the loop to fix errors iteratively until builds or tests pass.
* **User Feedback:** Surfaces changed files through the Composer review UX, tracks persisted checkpoints across editor reloads, and shows live terminal exit codes.
* **Auto-Accept / Auto-Run:** Provides **YOLO mode** (opt-in in settings), which auto-runs terminal commands guided by a user prompt, **allow list**, and **deny list**. Agent mode also auto-saves edits to disk and can apply edits across multiple locations in parallel.
* **Change Preview:** Provides a dedicated Composer review interface to inspect proposed edits alongside persisted rollback checkpoints.

### 3. Aider (CLI Pair-Programmer)

* **Automatic Linters:** **Enabled by default** (`--no-auto-lint` disables it). Ships with built-in linters for popular languages and supports custom commands via `--lint-cmd` (including per-language rules and compiled-language checks).
* **Test Execution:** Supports manual runs via `/test <cmd>` and automatic post-edit testing via `--test-cmd <cmd>` combined with `--auto-test`.
* **Error Handling:** Uses a clean Unix contract—expects failing linters or tests to print diagnostics to `stdout`/`stderr` and return a **non-zero exit code**, then automatically attempts to repair the errors.
* **User Feedback:** Streams clear CLI output from lint, test, and `/run` commands; explicitly asks the user (`y/n`) before adding manual command output back into chat context.
* **Auto-Accept / Auto-Run:** Auto-linting and `--auto-commits` are **on by default** (making every AI edit a clean, reversible Git commit). Automatic test execution (`--auto-test`) is opt-in.
* **Change Preview:** Works directly on local files backed by automatic Git commits, keeping history auditable and easy to diff or revert.

### 4. Continue.dev (Open-Source IDE Extension)

* **Automatic Linters:** No built-in auto-lint loop is enabled by default; linting can be triggered via `run_terminal_command` or connected MCP servers in Agent mode.
* **Test Execution:** Exposes `run_terminal_command` in Agent mode to run tests and workspace commands.
* **Error Handling:** Tool execution outputs and most errors are automatically caught and fed back into the LLM context so Agent mode can decide how to recover.
* **User Feedback:** Separates capabilities into three clear modes—**Chat** (no tools), **Plan** (read-only tools like `read_file`, `grep_search`, `view_diff`), and **Agent** (all read/write/execute tools). Displays explicit **Continue / Cancel** prompts before running tools and explains steps as it executes.
* **Auto-Accept / Auto-Run:** Prompts for user permission **by default** before every tool call. Individual tools or MCP tools can be switched to an **Automatic** policy (or excluded).
* **Change Preview:** Streams proposed edits as an **inline diff** directly in the editor (`Ctrl+I` / `Cmd+I` in Edit mode), allowing users to accept or reject individual hunks (e.g., `Tab` / `Escape`).

### 5. Sourcegraph Cody (Agentic Chat & Edit)

* **Automatic Linters:** Does not document a built-in automatic linter loop; validation relies on user-approved terminal invocations inside Agentic Chat.
* **Test Execution:** Agentic Chat can generate unit tests and propose terminal commands using repo search, full file retrieval, Web Browser, and OpenCtx providers.
* **Error Handling:** Focuses on **preventing** errors up front via multi-step context gathering (searching the codebase for real imports and definitions before writing code) rather than running an autonomous lint/test repair loop.
* **User Feedback:** Shows which codebase files/context were pulled to ground the answer and clearly surfaces proposed terminal commands for approval.
* **Auto-Accept / Auto-Run:** **Strictly manual for terminal execution**—LLM-generated terminal commands always require explicit user approval before running.
* **Change Preview:** Highlighting code and pressing the edit hotkey (`Opt+K`) opens an inline diff preview where the user can **accept** or **reject** the proposed change.

---

## Recommendations for `cht-agent`

Because `cht-agent` supports the **Community Health Toolkit (CHT)**—used in real-world public health deployments—its validation layer should balance developer velocity with **strict safety and auditability**:

1. **Default to Aider's Unix-contract validation loop (Lint first, Test second):**

   * Run lightweight, file-scoped linters automatically after every edit (like Aider's default auto-lint), expecting `stdout`/`stderr` + non-zero exit codes.
   * Make full test suites opt-in (`--auto-test` style) or scoped to affected modules so feedback stays fast without burning tokens.
   * Cap automatic repair retries (e.g., 2–3 iterations) before pausing and asking the user, preventing infinite error loops.

2. **Adopt Continue.dev's three-tier mode separation (`Chat` / `Plan` / `Agent`):**

   * Keep a read-only **Plan** mode (`read_file`, `grep_search`, `view_diff`) separate from write/execute **Agent** mode. This reduces accidental mutations when exploring unfamiliar CHT configurations.

3. **Keep terminal execution manual-by-default, with allow/deny lists (Cursor + Cody hybrid):**

   * Follow Cody and Continue.dev by requiring **explicit approval** for arbitrary terminal commands by default.
   * For power users, offer an opt-in allow-list mode modeled on Cursor's YOLO settings—explicitly **allowing** safe read/verify commands (linters, unit tests, type-checks) while **denying** destructive or network/deployment commands.

4. **Surface hunk-level diffs and clean rollback checkpoints (Copilot + Aider):**

   * Provide **Keep / Undo** controls at both the individual hunk and file level before finalizing changes (like VS Code Copilot and Continue.dev).
   * Pair edits with **checkpoint/commit rollback** (like Copilot's Restore Checkpoint or Aider's auto-commits on a feature branch) so contributors can revert safely without losing manual work.

5. **Ground context before editing (Cody's strength):**

   * Before generating CHT code or configuration changes, validate imports, schema names, and file paths against the real repository tree to avoid hallucinated references before lint/test even run.

---

## Sources

* **GitHub Copilot (VS Code & Visual Studio):**
  * Visual Studio Code Blog — *Introducing GitHub Copilot agent mode (preview)*: https://code.visualstudio.com/blogs/2025/02/24/introducing-copilot-agent-mode
  * Visual Studio Code Docs — *Review and revert agent changes*: https://code.visualstudio.com/docs/agents/run/review-code-edits
  * Visual Studio Code Docs — *AI features cheat sheet*: https://code.visualstudio.com/docs/agents/reference/ai-features-cheat-sheet
  * Visual Studio Blog — *Agent mode has arrived in preview for Visual Studio*: https://devblogs.microsoft.com/visualstudio/agent-mode-has-arrived-in-preview-for-visual-studio/
* **Cursor:**
  * Cursor Changelog (v0.44.x) — *Agent Improvements, Yolo Mode, Cursor Tab Update*: https://cursor.com/changelog/0-44-x
  * Builder.io — *How I use Cursor (+ my best tips)*: https://www.builder.io/blog/cursor-tips
* **Aider:**
  * Aider Docs — *Linting and testing*: https://aider.chat/docs/usage/lint-test.html
  * Aider Docs — *Options reference*: https://aider.chat/docs/config/options.html
* **Continue.dev:**
  * Continue Docs — *How Agent Mode Works*: https://docs.continue.dev/ide-extensions/agent/how-it-works
  * Continue Docs — *Quick Start (Agent Mode)*: https://docs.continue.dev/ide-extensions/agent/quick-start
  * Continue Docs — *Quick Start with Continue Edit*: https://docs.continue.dev/ide-extensions/edit/quick-start
  * Continue Docs — *Quick Start Tutorial*: https://docs.continue.dev/ide-extensions/quick-start
* **Sourcegraph Cody:**
  * Sourcegraph Blog — *Agentic chat - think twice, answer once*: https://sourcegraph.com/blog/introducing-agentic-chat
  * Sourcegraph Docs — *Cody quickstart*: https://sourcegraph.com/docs/cody/quickstart