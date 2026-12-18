import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const adeSettingsSchema = z.object({
  knowledgePaths: z.array(z.string()).default([]),
  defaultMaxDebateRounds: z.number().int().min(1).max(6).default(3),
  defaultMaxReviewCycles: z.number().int().min(0).max(4).default(2),
  requirePlanApproval: z.boolean().default(true),
  requireFinalApproval: z.boolean().default(true),
  approvalTimeoutMinutes: z.number().int().min(0).max(120).default(5),
  onPlanTimeout: z.enum(["auto_approve", "cancel"]).default("auto_approve"),
  onFinalTimeout: z.enum(["auto_approve", "keep_waiting"]).default("auto_approve"),
  autoCreateWorktree: z.boolean().default(true),
  autoGuardPermissions: z.boolean().default(true),
  proposerProvider: z.string().default("auto"),
  criticProvider: z.string().default("auto"),
  synthesizerProvider: z.string().default("auto"),
  executorProvider: z.string().default("auto"),
  reviewerProvider: z.string().default("auto"),
  docMaxFiles: z.number().int().min(5).max(100).default(25),
  docMaxCharsPerFile: z.number().int().min(1000).max(40000).default(12000),
  docTotalMaxChars: z.number().int().min(5000).max(150000).default(60000),
  memoryEnabled: z.boolean().default(false),
  hindsightEnabled: z.boolean().default(true),
  hindsightUrl: z.string().default("http://localhost:8888/mcp/memory/"),
  graphifyEnabled: z.boolean().default(true),
  graphifyUrl: z.string().default("http://localhost:8889/sse"),
  memoryScope: z.enum(["all_roles", "debate_only", "execution_only"]).default("all_roles"),
  defaultMaxConcurrentTasks: z.number().int().min(1).max(8).default(3),
  defaultScalingMode: z.enum(["fixed", "auto"]).default("auto"),
  defaultMaxAutoConcurrency: z.number().int().min(1).max(16).default(6),
  agentPermissionMode: z.enum(["autonomous", "guarded", "provider_default"]).default("autonomous"),
  autoApprovePermissions: z.boolean().default(true),
  specMode: z.enum(["embedded", "off"]).default("embedded"),
});

export type AdeSettings = z.infer<typeof adeSettingsSchema>;

export const adeSettings = defineSettings({
  id: "ade-config",
  scope: "host",
  version: 4,
  schema: adeSettingsSchema,
  migrate: (values) => adeSettingsSchema.parse(values ?? {}),
});
