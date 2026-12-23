import { z } from 'zod';

/**
 * Claude Code hook inputs, as DevSync reads them (ARCHITECTURE §12, checked against Claude Code 2.1.353).
 * Objects are not strict: Claude Code adds fields over time, and unknown fields are dropped, never stored.
 * Tool inputs keep only what DevSync needs. Write/Edit content is never accepted: the daemon reads the file on disk.
 */

export const HOOK_EVENTS = [
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop',
  'SubagentStart', 'SubagentStop', 'PreCompact', 'SessionEnd',
] as const;
export const HookEventName = z.enum(HOOK_EVENTS);
export type HookEventName = z.infer<typeof HookEventName>;

/** CLI argument → event name (`devsync hook session-start`). */
export const HOOK_ARGS: Readonly<Record<string, HookEventName>> = {
  'session-start': 'SessionStart',
  'user-prompt': 'UserPromptSubmit',
  'pre-tool': 'PreToolUse',
  'post-tool': 'PostToolUse',
  'post-tool-failure': 'PostToolUseFailure',
  stop: 'Stop',
  'subagent-start': 'SubagentStart',
  'subagent-stop': 'SubagentStop',
  'pre-compact': 'PreCompact',
  'session-end': 'SessionEnd',
};

const Str = (max: number) => z.string().max(max);
const SessionId = z.string().min(1).max(200);

const Common = {
  session_id: SessionId,
  cwd: z.string().min(1).max(4096),
  transcript_path: Str(4096).optional(),
  model: Str(200).optional(),
  agent_id: Str(200).optional(),
  agent_type: Str(200).optional(),
};

/** The tool input fields DevSync uses. Everything else (file contents, edit strings) is dropped. */
export const HookToolInput = z
  .object({
    file_path: Str(4096).optional(),
    notebook_path: Str(4096).optional(),
    command: Str(20_000).optional(),
  })
  .catch({});

export const HookInputSchemas = {
  SessionStart: z.object({ ...Common, source: Str(50).optional() }),
  UserPromptSubmit: z.object({ ...Common, prompt: Str(100_000) }),
  PreToolUse: z.object({ ...Common, tool_name: Str(200), tool_input: HookToolInput.optional(), tool_use_id: Str(200).optional() }),
  PostToolUse: z.object({ ...Common, tool_name: Str(200), tool_input: HookToolInput.optional(), tool_use_id: Str(200).optional() }),
  PostToolUseFailure: z.object({
    ...Common, tool_name: Str(200), tool_input: HookToolInput.optional(), tool_use_id: Str(200).optional(), is_interrupt: z.boolean().optional(),
  }),
  Stop: z.object({ ...Common, last_assistant_message: Str(200_000).optional(), stop_hook_active: z.boolean().optional() }),
  SubagentStart: z.object({ ...Common }),
  SubagentStop: z.object({ ...Common, last_assistant_message: Str(200_000).optional() }),
  PreCompact: z.object({ ...Common, trigger: Str(50).optional() }),
  SessionEnd: z.object({ ...Common, reason: Str(100).optional() }),
} as const satisfies Record<HookEventName, z.ZodType>;

export type HookInput<E extends HookEventName> = z.infer<(typeof HookInputSchemas)[E]>;

/** What `devsync hook` sends to the daemon (`hook.event`). */
export const HookEventParams = z.strictObject({
  event: HookEventName,
  input: z.record(z.string(), z.unknown()),
  /** From the hook process environment: CLAUDE_CODE_SESSION_ID and CLAUDE_PID, when Claude Code sets them (R1). */
  env: z.strictObject({ claudeSessionId: SessionId.optional(), claudePid: z.int().positive().optional() }).default({}),
});
export type HookEventParams = z.infer<typeof HookEventParams>;

export interface HookResult {
  /** Text for Claude's context; only honoured for events that support it. */
  additionalContext?: string;
  /** PreToolUse only: ask the person before the tool runs (a file locked by another session). Never 'deny'. */
  permissionDecision?: 'ask';
  permissionDecisionReason?: string;
}

/** Claude Code caps injected context at 10,000 characters; DevSync stays well under it. */
export const MAX_HOOK_CONTEXT_CHARS = 8000;

/** The MCP server attaches to the daemon with what it knows about its Claude Code session. */
export const McpAttachParams = z.strictObject({
  cwd: z.string().min(1).max(4096),
  claudeSessionId: SessionId.optional(),
  claudePid: z.int().positive().optional(),
  ppid: z.int().positive().optional(),
});
export type McpAttachParams = z.infer<typeof McpAttachParams>;

export const McpCallParams = z.strictObject({
  token: z.string().min(20).max(200),
  tool: z.string().min(1).max(100),
  args: z.record(z.string(), z.unknown()).default({}),
});
export type McpCallParams = z.infer<typeof McpCallParams>;
