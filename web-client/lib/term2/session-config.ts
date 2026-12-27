import type { AssistantInstructions } from './assistant-instructions';

export type SessionApprovalMode = 'off' | 'auto' | 'unattended' | 'always';
export const SESSION_TOOL_TOGGLE_KEYS = [
  'tools.shell.enabled',
  'tools.web.enabled',
  'tools.fileRead.enabled',
  'tools.fileWrite.enabled',
  'tools.memory.enabled',
  'tools.sessions.enabled',
  'tools.skills.enabled',
  'tools.mentor.enabled',
  'tools.subagents.enabled',
  'tools.backgroundTasks.enabled',
  'tools.userInteraction.enabled',
  'tools.codeContext.enabled',
] as const;
export type SessionToolToggleKey = (typeof SESSION_TOOL_TOGGLE_KEYS)[number];
export type SessionToolToggles = Partial<Record<SessionToolToggleKey, boolean>>;

export function isSessionToolToggles(value: unknown): value is SessionToolToggles {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([key, enabled]) => SESSION_TOOL_TOGGLE_KEYS.some((allowed) => allowed === key) && typeof enabled === 'boolean',
    )
  );
}

export interface SessionConfigRecord {
  sessionId?: string;
  editedFrom?: string;
  configRevision: string;
  providerId: string;
  modelId: string;
  reasoningEffort: string;
  mode: 'standard' | 'bare' | 'pair' | 'lite' | 'plan' | 'mentor' | 'orchestrator';
  approvalMode?: SessionApprovalMode;
  toolToggles?: Record<SessionToolToggleKey, boolean>;
  /** What the chat was started with. */
  assistantInstructions?: AssistantInstructions;
  /** Text shown in the locked instructions editor when the chat inherits its profile's text. */
  defaultInstructionText?: string;
  /** The system prompt its next request starts from. */
  systemPrompt?: string;
  defaultsRevision: string | number;
  toolPolicy?: {
    allowWrite: boolean;
    autoApprove: boolean;
    allowUnsandboxed: boolean;
    sshEnabled: boolean;
    readOnlyShellUnavailable?: boolean;
    unavailableProfileTools?: readonly SessionToolToggleKey[];
  } | {
    sandbox?: 'enabled' | 'disabled';
    approval?: 'off' | 'advisory' | 'auto';
    maxParallelToolCalls?: number;
    runBudget?: Record<string, number | string>;
    compaction?: Record<string, boolean | number | string | null>;
  };
}
/** Stable caller-owned admission; retain this exact object on ambiguous retries. */
export interface SessionConfigUpdate {
  clientRequestId: string;
  expectedRevision: string;
  admission?: 'idle';
  modelSelection?: { model: string; provider: string };
  reasoningEffort?: 'default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  mode?: SessionConfigRecord['mode'];
  approvalMode?: SessionApprovalMode;
  toolToggles?: SessionToolToggles;
}
