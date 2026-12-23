Claude Code hook payloads used by the contract tests (`apps/cli/test/hook.test.ts`).

They follow the documented hook input schemas for Claude Code 2.1.353. Strings starting with `SECRET_CODE`
stand for file contents, diffs, command output and error text: the tests check that none of them get past the
hook's field filter. To replace a fixture with a real recording, run Claude Code with `DEVSYNC_HOOK_RECORD=<dir>`
set for the hook, then remove personal paths and content before committing it.

`real-2.1.353/` holds payloads recorded from real Claude Code 2.1.353 sessions on 2026-12-23, with paths, ids and
code replaced by placeholders. Differences from the documentation they revealed: `effort` is an object, there are
extra fields (`context_window`, `scratchpad_dir`, `session_crons`), and SessionStart has no `model`.
