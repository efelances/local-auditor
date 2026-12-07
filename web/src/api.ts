import type {
  AgentId,
  AuditFinding,
  AuditRuleId,
  OverviewMetrics,
  ParserStatus,
  Session,
  SessionSummary,
  Severity,
} from '../../src/core/types.js';

export type DateRangePreset = '7d' | '30d' | 'all';

export interface DashboardFilters {
  range: DateRangePreset;
  agents: AgentId[];
  project: string;
  redact: boolean;
}

export type SessionSortField = 'cost' | 'date' | 'tokens' | 'findings';
export type SortOrder = 'asc' | 'desc';

export interface SessionsResponse {
  sessions: SessionSummary[];
  totalCount: number;
}

export interface SessionDetailResponse {
  session: Session;
  findings: AuditFinding[];
}

export interface FindingsResponse {
  findings: AuditFinding[];
  totalWastedUsd: number;
  totalWastedTokens: number;
}

export interface ParsersResponse {
  parsers: ParserStatus[];
}

export interface RescanResponse {
  ok: boolean;
  isDemo: boolean;
  sessionsCount: number;
  findingsCount: number;
  warningsCount: number;
}

export const KNOWN_AGENTS: AgentId[] = [
  'claude-code',
  'codex',
  'cursor',
  'aider',
  'gemini-cli',
];

export const AGENT_META: Record<
  string,
  { label: string; color: string; badgeClass: string; dotClass: string }
> = {
  'claude-code': {
    label: 'Claude Code',
    color: '#f59e0b',
    badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    dotClass: 'bg-amber-400',
  },
  codex: {
    label: 'Codex CLI',
    color: '#10b981',
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    dotClass: 'bg-emerald-400',
  },
  cursor: {
    label: 'Cursor',
    color: '#38bdf8',
    badgeClass: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
    dotClass: 'bg-sky-400',
  },
  aider: {
    label: 'Aider',
    color: '#a78bfa',
    badgeClass: 'bg-violet-500/15 text-violet-300 border-violet-500/30',
    dotClass: 'bg-violet-400',
  },
  'gemini-cli': {
    label: 'Gemini CLI',
    color: '#fb7185',
    badgeClass: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    dotClass: 'bg-rose-400',
  },
};

export function getAgentMeta(agent: string) {
  return (
    AGENT_META[agent] ?? {
      label: agent,
      color: '#94a3b8',
      badgeClass: 'bg-zinc-700/40 text-zinc-300 border-zinc-600/40',
      dotClass: 'bg-zinc-400',
    }
  );
}

export const RULE_LABELS: Record<AuditRuleId, string> = {
  'repeated-file-read': 'Repeated File Read',
  'retry-loop': 'Retry Loop',
  'context-bloat': 'Context Bloat',
  'expensive-turn': 'Expensive Turn',
};

export const SEVERITY_STYLES: Record<Severity, string> = {
  critical: 'bg-rose-500/15 text-rose-300 border-rose-500/35',
  warn: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
  info: 'bg-sky-500/15 text-sky-300 border-sky-500/35',
};

function buildFilterSearchParams(
  filters: DashboardFilters,
  extra?: Record<string, string | number | undefined>,
): string {
  const params = new URLSearchParams();
  if (filters.agents.length > 0) {
    params.set('agent', filters.agents.join(','));
  }
  if (filters.project.trim()) {
    params.set('project', filters.project.trim());
  }
  if (filters.range === '7d' || filters.range === '30d') {
    params.set('since', filters.range);
  }
  if (filters.redact) {
    params.set('redact', '1');
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined && String(value).length > 0) {
        params.set(key, String(value));
      }
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const errBody = (await res.json()) as { error?: string };
      if (errBody?.error) {
        message = errBody.error;
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export function fetchOverview(filters: DashboardFilters): Promise<OverviewMetrics> {
  return fetchJson<OverviewMetrics>(`/api/overview${buildFilterSearchParams(filters)}`);
}

export function fetchSessions(
  filters: DashboardFilters,
  opts?: { sort?: SessionSortField; order?: SortOrder; limit?: number; offset?: number },
): Promise<SessionsResponse> {
  return fetchJson<SessionsResponse>(
    `/api/sessions${buildFilterSearchParams(filters, {
      sort: opts?.sort,
      order: opts?.order,
      limit: opts?.limit,
      offset: opts?.offset,
    })}`,
  );
}

export function fetchSessionDetail(id: string, redact: boolean): Promise<SessionDetailResponse> {
  const qs = redact ? '?redact=1' : '';
  return fetchJson<SessionDetailResponse>(`/api/sessions/${encodeURIComponent(id)}${qs}`);
}

export function fetchFindings(
  filters: DashboardFilters,
  opts?: { ruleId?: AuditRuleId | 'all'; severity?: Severity | 'all' },
): Promise<FindingsResponse> {
  return fetchJson<FindingsResponse>(
    `/api/findings${buildFilterSearchParams(filters, {
      ruleId: opts?.ruleId && opts.ruleId !== 'all' ? opts.ruleId : undefined,
      severity: opts?.severity && opts.severity !== 'all' ? opts.severity : undefined,
    })}`,
  );
}

export function fetchParsers(filters: DashboardFilters): Promise<ParsersResponse> {
  const params = new URLSearchParams();
  if (filters.agents.length > 0) {
    params.set('agent', filters.agents.join(','));
  }
  if (filters.redact) {
    params.set('redact', '1');
  }
  const qs = params.toString();
  return fetchJson<ParsersResponse>(`/api/parsers${qs ? `?${qs}` : ''}`);
}

export function postRescan(nocache = false): Promise<RescanResponse> {
  const qs = nocache ? '?nocache=1' : '';
  return fetchJson<RescanResponse>(`/api/rescan${qs}`, { method: 'POST' });
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  if (value > 0 && value < 0.01) {
    return `$${value.toFixed(4)}`;
  }
  return `$${value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`;
  }
  return value.toLocaleString('en-US');
}

export function formatTokensExact(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return Math.round(value).toLocaleString('en-US');
}

export function formatDateShort(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return new Date(ts).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function formatDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return new Date(ts).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  }) + ' UTC';
}

export function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}
