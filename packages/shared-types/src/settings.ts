import { z } from 'zod';

/** Project settings stored in the cloud (project_settings.settings), editable by OWNER/ADMIN. */
export const ProjectSettings = z.strictObject({
  developersCanApprove: z.boolean().default(false),
  promptRetentionDays: z.int().min(0).max(365).default(30),
  /** Share each finished agent turn (prompt, files changed, the agent's summary) with the team automatically, for handoff. */
  shareTurns: z.boolean().default(true),
  /** Opt-in MCP tools beyond the default core set (§10, D2). */
  mcpOptInTools: z.array(z.string().min(1).max(100)).max(100).default([]),
  /** The only commands DevSync may run to verify claims (§10 notes). */
  verificationCommands: z.array(z.string().min(1).max(500)).max(50).default([]),
});
export type ProjectSettings = z.infer<typeof ProjectSettings>;
