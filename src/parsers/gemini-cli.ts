import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import type {
  NormalizedAction,
  ParseWarning,
  Session,
  TokenUsage,
  ToolCall,
  Turn,
} from '../core/types.js';
import type {
  AgentParser,
  DiscoveredSource,
  DiscoverOptions,
  ParseContext,
  ParseResult,
} from './types.js';

const MAX_PROMPT_PREVIEW_CHARS = 200;
const MAX_TARGET_CHARS = 200;
const MAX_ERROR_SNIPPET_CHARS = 200;

/** One message in a Gemini CLI session file, as written by chatRecordingService. */
interface RawMessage {
  id: string;
  timestamp?: string;
  type?: string;
  content?: unknown;
  tokens?: RawTokens | null;
  model?: string;
  toolCalls?: RawToolCall[];
}

interface RawTokens {
  input?: number;
  output?: number;
  cached?: number;
  thoughts?: number;
  tool?: number;
  total?: number;
}

interface RawToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
  status?: string;
  result?: unknown;
}

interface PendingTurn {
  id: string;
  promptGroupId: string;
  promptPreview?: string;
  timestamp: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  accuracy: 'exact' | 'estimated';
  toolCalls: ToolCall[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 3)}...`;
}

function toIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) {
    return undefined;
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    return undefined;
  }
  return new Date(ms).toISOString();
}

function deriveProjectName(projectPath: string): string {
  if (!projectPath || projectPath === 'unknown') {
    return 'unknown';
  }
  const base = path.posix.basename(projectPath);
  return base || projectPath;
}

/** Gemini CLI stores content as a string, a single part, or a list of parts. */
function extractContentText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (isRecord(block) && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
    return parts.join('\n');
  }
  if (isRecord(content) && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

/** Map Gemini CLI's built-in tool names onto the normalized actions. */
function normalizeGeminiToolAction(toolName: string): NormalizedAction {
  switch (toolName.toLowerCase()) {
    case 'read_file':
    case 'read_many_files':
    case 'read_text_file':
      return 'read';
    case 'replace':
    case 'edit':
    case 'edit_file':
    case 'apply_patch':
      return 'edit';
    case 'write_file':
    case 'create_file':
      return 'write';
    case 'glob':
    case 'grep':
    case 'search_file_content':
    case 'list_directory':
    case 'ls':
    case 'google_web_search':
    case 'web_fetch':
      return 'search';
    case 'run_shell_command':
    case 'shell':
    case 'exec_command':
      return 'shell';
    default:
      return 'other';
  }
}

function toolCallStatus(raw: unknown): 'ok' | 'error' | 'unknown' {
  if (typeof raw !== 'string') {
    return 'unknown';
  }
  switch (raw.toLowerCase()) {
    case 'success':
    case 'completed':
    case 'ok':
      return 'ok';
    case 'error':
    case 'failed':
    case 'cancelled':
    case 'canceled':
      return 'error';
    default:
      return 'unknown';
  }
}

function extractToolTarget(
  action: NormalizedAction,
  args: Record<string, unknown> | undefined,
  normalizePath: (rawPath: string) => string,
): string | undefined {
  if (!args) {
    return undefined;
  }
  if (action === 'shell') {
    const command = args.command ?? args.cmd;
    if (typeof command === 'string' && command.trim()) {
      return truncateText(command, MAX_TARGET_CHARS);
    }
    return undefined;
  }
  if (action === 'search') {
    for (const key of ['pattern', 'query', 'regex'] as const) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) {
        return truncateText(value, MAX_TARGET_CHARS);
      }
    }
  }
  for (const key of ['file_path', 'absolute_path', 'path', 'dir_path', 'directory'] as const) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) {
      return normalizePath(value.trim());
    }
  }
  return undefined;
}

function toolOutputChars(result: unknown): number | undefined {
  if (result === undefined || result === null) {
    return undefined;
  }
  if (typeof result === 'string') {
    return result.length;
  }
  try {
    return JSON.stringify(result).length;
  } catch {
    return undefined;
  }
}

function toolErrorSnippet(result: unknown): string | undefined {
  if (result === undefined || result === null) {
    return undefined;
  }
  const text = typeof result === 'string' ? result : JSON.stringify(result);
  if (!text || !text.trim()) {
    return undefined;
  }
  return truncateText(text, MAX_ERROR_SNIPPET_CHARS);
}

function mapToolCalls(
  rawCalls: RawToolCall[] | undefined,
  lineNumber: number,
  normalizePath: (rawPath: string) => string,
): ToolCall[] {
  if (!Array.isArray(rawCalls)) {
    return [];
  }
  const calls: ToolCall[] = [];
  for (let i = 0; i < rawCalls.length; i += 1) {
    const raw = rawCalls[i];
    if (!isRecord(raw)) {
      continue;
    }
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'unknown';
    const action = normalizeGeminiToolAction(name);
    const args = isRecord(raw.args) ? raw.args : undefined;
    const status = toolCallStatus(raw.status);
    const call: ToolCall = {
      id:
        typeof raw.id === 'string' && raw.id.trim()
          ? raw.id.trim()
          : `gemini-call-${lineNumber}-${i}`,
      name,
      normalizedAction: action,
      status,
    };
    const target = extractToolTarget(action, args, normalizePath);
    if (target !== undefined) {
      call.target = target;
    }
    const inputChars = args ? JSON.stringify(args).length : undefined;
    if (inputChars !== undefined) {
      call.inputChars = inputChars;
    }
    const outputChars = toolOutputChars(raw.result);
    if (outputChars !== undefined) {
      call.outputChars = outputChars;
    }
    if (status === 'error') {
      const snippet = toolErrorSnippet(raw.result);
      if (snippet !== undefined) {
        call.errorSnippet = snippet;
      }
    }
    calls.push(call);
  }
  return calls;
}

async function collectSessionFiles(
  projectRoot: string,
  out: DiscoveredSource[],
  depth = 0,
): Promise<void> {
  if (depth > 3) {
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(projectRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(projectRoot, entry.name);
    if (entry.isDirectory()) {
      await collectSessionFiles(fullPath, out, depth + 1);
      continue;
    }
    if (!entry.isFile() || !/^session-.*\.jsonl?$/i.test(entry.name)) {
      continue;
    }
    try {
      const stat = await fsp.stat(fullPath);
      if (stat.isFile()) {
        out.push({ path: fullPath, kind: 'file', mtimeMs: stat.mtimeMs, size: stat.size });
      }
    } catch {
      // Ignore transient or unreadable files during discovery.
    }
  }
}

export const geminiCliParser: AgentParser = {
  id: 'gemini-cli',
  displayName: 'Gemini CLI',
  description:
    'Gemini CLI chat recordings (<home>/.gemini/tmp/<project>/chats/session-*.jsonl)',

  defaultLocations(
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    homeDir: string,
  ): string[] {
    const pathMod = platform === 'win32' ? path.win32 : path.posix;
    const envHome = env['GEMINI_CLI_HOME']?.trim();
    const home = envHome || homeDir;
    return [pathMod.join(home, '.gemini', 'tmp')];
  },

  async discover(opts: DiscoverOptions): Promise<DiscoveredSource[]> {
    const roots = this.defaultLocations(opts.platform, opts.env, opts.homeDir);
    const sources: DiscoveredSource[] = [];
    for (const root of roots) {
      await collectSessionFiles(root, sources);
    }
    sources.sort((a, b) => a.path.localeCompare(b.path));
    return sources;
  },

  async parse(source: DiscoveredSource, ctx: ParseContext): Promise<ParseResult> {
    const normSourcePath = ctx.normalizePath(source.path);
    const fileStem = path.posix.basename(normSourcePath).replace(/\.jsonl?$/i, '');
    const warnings: ParseWarning[] = [];

    let metaSessionId: string | undefined;
    let projectHash: string | undefined;
    let sessionKind: string | undefined;
    let firstDirectory: string | undefined;
    let metaStartTime: string | undefined;
    let metaLastUpdated: string | undefined;

    const messages = new Map<string, RawMessage>();
    const messageOrder: string[] = [];
    const applyMetadata = (record: Record<string, unknown>): void => {
      if (!metaSessionId && typeof record.sessionId === 'string' && record.sessionId.trim()) {
        metaSessionId = record.sessionId.trim();
      }
      if (!projectHash && typeof record.projectHash === 'string' && record.projectHash.trim()) {
        projectHash = record.projectHash.trim();
      }
      if (!sessionKind && typeof record.kind === 'string' && record.kind.trim()) {
        sessionKind = record.kind.trim();
      }
      if (!metaStartTime) {
        metaStartTime = toIsoTimestamp(record.startTime);
      }
      if (!metaLastUpdated) {
        metaLastUpdated = toIsoTimestamp(record.lastUpdated);
      }
      if (!firstDirectory && Array.isArray(record.directories)) {
        const dir = record.directories.find(
          (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0,
        );
        if (dir) {
          firstDirectory = dir.trim();
        }
      }
    };

    const addMessage = (raw: RawMessage): void => {
      if (!messages.has(raw.id)) {
        messageOrder.push(raw.id);
      }
      messages.set(raw.id, raw);
    };

    const ingestRecord = (record: Record<string, unknown>): void => {
      // A whole-session document (older .json files, and exported sessions).
      if (Array.isArray(record.messages)) {
        applyMetadata(record);
        for (const entry of record.messages) {
          if (isRecord(entry) && typeof entry.id === 'string' && entry.id.trim()) {
            addMessage(entry as unknown as RawMessage);
          }
        }
        return;
      }

      // Metadata updates written later in the stream.
      if (isRecord(record.$set)) {
        applyMetadata(record.$set);
        return;
      }

      // Patches to an already written message (tokens and tool results arrive this way).
      if (isRecord(record.$patch) && typeof record.id === 'string') {
        const target = messages.get(record.id);
        if (target) {
          const patch = record.$patch;
          if (isRecord(patch.tokens)) {
            target.tokens = patch.tokens as RawTokens;
          }
          if (typeof patch.model === 'string' && patch.model.trim()) {
            target.model = patch.model.trim();
          }
          if (Array.isArray(patch.toolCalls)) {
            target.toolCalls = patch.toolCalls as RawToolCall[];
          }
        }
        return;
      }

      if (typeof record.id !== 'string' || !record.id.trim()) {
        // Metadata line: sessionId/projectHash/startTime/lastUpdated.
        if (typeof record.sessionId === 'string' || typeof record.startTime === 'string') {
          applyMetadata(record);
        }
        return;
      }

      addMessage(record as unknown as RawMessage);
    };

    const stream = fs.createReadStream(source.path, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    let lineNumber = 0;
    try {
      for await (const rawLine of rl) {
        lineNumber += 1;
        const trimmed = rawLine.trim();
        if (!trimmed) {
          continue;
        }
        let record: unknown;
        try {
          record = JSON.parse(trimmed);
        } catch {
          warnings.push({
            parserId: 'gemini-cli',
            code: 'malformed-line',
            message: `Malformed JSON at line ${lineNumber}`,
            sourceFile: normSourcePath,
            line: lineNumber,
          });
          continue;
        }
        if (!isRecord(record)) {
          warnings.push({
            parserId: 'gemini-cli',
            code: 'malformed-line',
            message: `Expected JSON object at line ${lineNumber}`,
            sourceFile: normSourcePath,
            line: lineNumber,
          });
          continue;
        }
        ingestRecord(record);
      }
    } finally {
      rl.close();
      stream.destroy();
    }

    const pendingTurns: PendingTurn[] = [];
    let estimatedTurns = 0;
    let promptSeq = 0;
    let promptGroupId = 'pg-0';
    let promptPreview: string | undefined;

    for (const messageId of messageOrder) {
      const message = messages.get(messageId)!;
      const messageType = typeof message.type === 'string' ? message.type : '';
      if (messageType === 'user') {
        const text = extractContentText(message.content).trim();
        if (text) {
          promptSeq += 1;
          promptGroupId = `pg-${promptSeq}`;
          promptPreview = truncateText(text, MAX_PROMPT_PREVIEW_CHARS);
        }
        continue;
      }
      if (messageType !== 'gemini') {
        continue;
      }

      const timestamp =
        toIsoTimestamp(message.timestamp) ??
        metaLastUpdated ??
        new Date(source.mtimeMs).toISOString();
      const model =
        typeof message.model === 'string' && message.model.trim() ? message.model.trim() : 'unknown';

      // Gemini reports cached tokens inside the prompt count, and thinking tokens
      // outside the candidate count, so fold them the same way the API bills them.
      const raw = isRecord(message.tokens) ? (message.tokens as RawTokens) : undefined;
      let input: number;
      let output: number;
      let cacheRead: number;
      let accuracy: 'exact' | 'estimated' = 'exact';

      if (raw && (nonNegInt(raw.total) > 0 || nonNegInt(raw.input) > 0)) {
        cacheRead = Math.min(nonNegInt(raw.cached), nonNegInt(raw.input));
        input = Math.max(0, nonNegInt(raw.input) - cacheRead);
        output = nonNegInt(raw.output) + nonNegInt(raw.thoughts);
      } else {
        const contentChars = extractContentText(message.content).length;
        input = ctx.estimateTokensFromChars(contentChars);
        output = 0;
        cacheRead = 0;
        accuracy = 'estimated';
        estimatedTurns += 1;
      }

      pendingTurns.push({
        id: `${metaSessionId ?? fileStem}-turn-${pendingTurns.length}`,
        promptGroupId,
        ...(promptPreview !== undefined ? { promptPreview } : {}),
        timestamp,
        model,
        input,
        output,
        cacheRead,
        cacheWrite: 0,
        accuracy,
        toolCalls: mapToolCalls(message.toolCalls, pendingTurns.length, ctx.normalizePath),
      });
      promptPreview = undefined;
    }

    if (estimatedTurns > 0) {
      warnings.push({
        parserId: 'gemini-cli',
        code: 'estimated-tokens',
        message: `Estimated tokens for ${estimatedTurns} message(s) with no token counts`,
        sourceFile: normSourcePath,
      });
    }

    if (pendingTurns.length === 0) {
      return { sessions: [], warnings };
    }

    const turns: Turn[] = [];
    const distinctModels = new Set<string>();
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let allExact = true;

    for (let index = 0; index < pendingTurns.length; index += 1) {
      const pending = pendingTurns[index]!;
      const tokens: TokenUsage = {
        input: pending.input,
        output: pending.output,
        cacheRead: pending.cacheRead,
        cacheWrite: pending.cacheWrite,
        total: pending.input + pending.output + pending.cacheRead + pending.cacheWrite,
        accuracy: pending.accuracy,
      };
      if (pending.accuracy !== 'exact') {
        allExact = false;
      }
      totalInput += tokens.input;
      totalOutput += tokens.output;
      totalCacheRead += tokens.cacheRead;
      totalCacheWrite += tokens.cacheWrite;
      distinctModels.add(pending.model);

      turns.push({
        id: pending.id,
        index,
        promptGroupId: pending.promptGroupId,
        timestamp: pending.timestamp,
        model: pending.model,
        ...(pending.promptPreview !== undefined ? { promptPreview: pending.promptPreview } : {}),
        tokens,
        costUsd: 0,
        costSource: 'pricing-table',
        toolCalls: pending.toolCalls,
      });
    }

    const externalId = metaSessionId || fileStem;
    const id = crypto
      .createHash('sha256')
      .update(`gemini-cli:${externalId || normSourcePath}`)
      .digest('hex')
      .slice(0, 24);

    const chatsDir = path.posix.dirname(normSourcePath);
    const projectDir = path.posix.basename(path.posix.dirname(chatsDir));
    const projectPath = firstDirectory
      ? ctx.normalizePath(firstDirectory)
      : projectDir
        ? ctx.normalizePath(path.posix.dirname(chatsDir))
        : 'unknown';
    const projectName = projectHash ?? deriveProjectName(projectPath);

    const startedAt = metaStartTime ?? turns[0]!.timestamp;
    const endedAt = metaLastUpdated ?? turns[turns.length - 1]!.timestamp;

    const session: Session = {
      id,
      externalId,
      agent: 'gemini-cli',
      projectPath,
      projectName,
      startedAt,
      endedAt: Date.parse(endedAt) >= Date.parse(startedAt) ? endedAt : startedAt,
      models: Array.from(distinctModels),
      turns,
      totals: {
        input: totalInput,
        output: totalOutput,
        cacheRead: totalCacheRead,
        cacheWrite: totalCacheWrite,
        total: totalInput + totalOutput + totalCacheRead + totalCacheWrite,
        accuracy: allExact ? 'exact' : 'estimated',
      },
      costUsd: 0,
      accuracy: allExact ? 'exact' : 'estimated',
      costSource: 'pricing-table',
      sourceFiles: [normSourcePath],
      warnings: [...warnings],
      ...(sessionKind === 'subagent' ? { isSubagent: true } : {}),
    };

    return { sessions: [session], warnings };
  },
};
