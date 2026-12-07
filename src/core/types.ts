export type AgentId =
  | 'claude-code'
  | 'codex'
  | 'cursor'
  | 'aider'
  | 'gemini-cli'
  | (string & {});

export type Accuracy = 'exact' | 'estimated';

export type NormalizedAction = 'read' | 'edit' | 'write' | 'search' | 'shell' | 'other';

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number; // input + output + cacheRead + cacheWrite
  accuracy: Accuracy;
}

export interface ToolCall {
  id: string;
  name: string; // Raw tool name from agent log (e.g. "Read", "read_file_v2")
  normalizedAction: NormalizedAction;
  target?: string; // Normalized file path, glob pattern, or command summary
  status: 'ok' | 'error' | 'unknown';
  inputChars?: number;
  outputChars?: number;
  errorSnippet?: string;
}

export type CostSource = 'pricing-table' | 'reported' | 'estimated-model' | 'unpriced';

export interface Turn {
  id: string;
  index: number; // 0-based order within session (1 Turn = 1 assistant LLM inference step)
  promptGroupId?: string; // Shared ID grouping all inference steps triggered by one human prompt
  timestamp: string; // ISO-8601 UTC
  model: string; // Normalized model name (or "unknown")
  promptPreview?: string; // Truncated user prompt on the step that started the promptGroup (max 200 chars; masked under --redact)
  tokens: TokenUsage;
  reportedCostUsd?: number; // Optional cost logged directly by the agent (used only when pricing table cannot price the model)
  costUsd: number;
  costSource: CostSource;
  isUnpricedModel?: boolean;
  toolCalls: ToolCall[];
  durationMs?: number;
}

export interface ParseWarning {
  parserId: AgentId;
  code:
    | 'malformed-line'
    | 'missing-sqlite'
    | 'db-locked-fallback'
    | 'unpriced-model'
    | 'estimated-tokens'
    | 'io-error';
  message: string;
  sourceFile?: string;
  line?: number;
}

export interface Session {
  id: string; // Deterministic hash of (agent + sourceSessionId/sourcePath)
  externalId: string; // Original agent session/composer ID
  parentExternalId?: string; // Set when session is an isolated subagent/sidechain transcript
  isSubagent?: boolean;
  agent: AgentId;
  projectPath: string; // Canonical path or "unknown"
  projectName: string; // Basename of projectPath (or stable alias when redacted)
  startedAt: string; // ISO-8601 UTC
  endedAt: string; // ISO-8601 UTC
  models: string[]; // Distinct models used in session
  turns: Turn[];
  totals: TokenUsage; // Sum of turn tokens; 'exact' only if all turns are 'exact', else 'estimated'
  costUsd: number;
  accuracy: Accuracy; // Reflects token count accuracy ('exact' | 'estimated')
  costSource: CostSource; // 'estimated-model' or 'unpriced' if any turn used baseline/unpriced rates
  sourceFiles: string[];
  warnings: ParseWarning[];
}

export type AuditRuleId =
  | 'repeated-file-read'
  | 'retry-loop'
  | 'context-bloat'
  | 'expensive-turn';

export type Severity = 'info' | 'warn' | 'critical';

export interface AuditFinding {
  id: string;
  ruleId: AuditRuleId;
  severity: Severity;
  sessionId: string;
  agent: AgentId;
  projectName: string;
  title: string;
  summary: string;
  turnIndices: number[];
  target?: string;
  occurrences: number;
  estimatedWastedTokens: number;
  estimatedWastedUsd: number;
  accuracy: Accuracy;
  recommendation: string;
}

export interface FilterOptions {
  agents?: AgentId[];
  project?: string;
  since?: string;
  until?: string;
}

export interface OverviewTotals {
  sessions: number;
  turns: number;
  tokens: TokenUsage;
  costUsd: number;
  wastedTokens: number;
  wastedUsd: number;
  findingsCount: number;
}

export interface AccuracyBreakdown {
  exactSessions: number;
  estimatedSessions: number;
  exactTokens: number;
  estimatedTokens: number;
  exactPct: number;
  estimatedPct: number;
}

export interface AgentBreakdownRow {
  agent: AgentId;
  sessions: number;
  turns: number;
  tokens: TokenUsage;
  costUsd: number;
  wastedUsd: number;
}

export interface ProjectBreakdownRow {
  projectPath: string;
  projectName: string;
  sessions: number;
  turns: number;
  tokens: TokenUsage;
  costUsd: number;
  wastedUsd: number;
}

export interface ModelBreakdownRow {
  model: string;
  sessions: number;
  turns: number;
  tokens: TokenUsage;
  costUsd: number;
}

export interface DailyTrendPoint {
  date: string; // YYYY-MM-DD
  sessions: number;
  turns: number;
  tokens: TokenUsage;
  costUsd: number;
  wastedUsd: number;
  byAgent: Record<string, { costUsd: number; tokens: number }>;
}

export interface OverviewMetrics {
  totals: OverviewTotals;
  accuracyBreakdown: AccuracyBreakdown;
  byAgent: AgentBreakdownRow[];
  byProject: ProjectBreakdownRow[];
  byModel: ModelBreakdownRow[];
  dailyTrend: DailyTrendPoint[];
  topFindings: AuditFinding[];
  warnings: ParseWarning[];
  isDemo: boolean;
  isRedacted?: boolean;
}

export interface SessionSummary {
  id: string;
  externalId: string;
  parentExternalId?: string;
  isSubagent?: boolean;
  agent: AgentId;
  projectPath: string;
  projectName: string;
  startedAt: string;
  endedAt: string;
  models: string[];
  turnCount: number;
  totals: TokenUsage;
  costUsd: number;
  accuracy: Accuracy;
  costSource: CostSource;
  findingsCount: number;
  wastedUsd: number;
}

export interface ParserStatus {
  id: AgentId;
  displayName: string;
  description: string;
  defaultPaths: string[];
  discoveredCount: number;
  sessionsCount: number;
  warnings: ParseWarning[];
}
