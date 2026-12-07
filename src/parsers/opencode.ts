import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  Accuracy,
  CostSource,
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

/**
 * OpenCode keeps one JSON file per session, message and part under its data
 * directory:
 *
 *   storage/session/{projectID}/{sessionID}.json
 *   storage/message/{sessionID}/{messageID}.json
 *   storage/part/{messageID}/{partID}.json
 *   storage/project/{projectID}.json
 *
 * Newer OpenCode versions move the same records into SQLite (opencode.db); the
 * JSON tree is what this parser reads, and a missing tree just means nothing is
 * discovered.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sha256Id(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 24);
}

function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 3)}...`;
}

function deriveProjectName(projectPath: string): string {
  if (!projectPath || projectPath === 'unknown') {
    return 'unknown';
  }
  const base = path.posix.basename(projectPath);
  return base || projectPath;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

/** OpenCode timestamps are Unix milliseconds (numbers) or ISO-8601 strings. */
function toIso(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
  }
  return undefined;
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** The storage root three levels above storage/session/{projectID}/{sessionID}.json. */
function storageRootForSessionFile(sessionFile: string): string {
  return path.dirname(path.dirname(path.dirname(path.resolve(sessionFile))));
}

async function listJsonFiles(dir: string): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

async function readJsonFile(
  filePath: string,
  parserId: 'opencode',
  normSourcePath: string,
  warnings: ParseWarning[],
): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    warnings.push({
      parserId,
      code: 'io-error',
      message: err instanceof Error ? err.message : String(err),
      sourceFile: normSourcePath,
    });
    return undefined;
  }
  if (!text.trim()) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    warnings.push({
      parserId,
      code: 'malformed-line',
      message: `Malformed JSON in ${path.basename(filePath)}`,
      sourceFile: normSourcePath,
    });
    return undefined;
  }
}

/** The tool a part invoked, mapped to a normalized action and target. */
function classifyTool(name: string, input: Record<string, unknown> | undefined): {
  normalizedAction: NormalizedAction;
  target?: string;
} {
  const lower = name.toLowerCase();
  const rawTarget =
    input && typeof input === 'object'
      ? pickString(input, ['filePath', 'file_path', 'path', 'pattern', 'command', 'query', 'url'])
      : undefined;

  let normalizedAction: NormalizedAction = 'other';
  if (lower.includes('read') || lower === 'view' || lower.includes('cat')) {
    normalizedAction = 'read';
  } else if (lower.includes('edit') || lower.includes('patch') || lower.includes('replace')) {
    normalizedAction = 'edit';
  } else if (lower.includes('write') || lower.includes('create')) {
    normalizedAction = 'write';
  } else if (lower.includes('grep') || lower.includes('search') || lower.includes('glob')) {
    normalizedAction = 'search';
  } else if (lower.includes('bash') || lower.includes('shell') || lower.includes('exec')) {
    normalizedAction = 'shell';
  }

  return rawTarget ? { normalizedAction, target: rawTarget } : { normalizedAction };
}

function toolStatus(raw: unknown): ToolCall['status'] {
  if (raw === 'completed') {
    return 'ok';
  }
  if (raw === 'error') {
    return 'error';
  }
  return 'unknown';
}

interface OpenCodeMessage {
  id: string;
  role: string;
  modelID?: string;
  providerID?: string;
  created: string;
  completed?: string;
  tokens?: TokenUsage;
  reportedCostUsd?: number;
  toolCalls: ToolCall[];
  textChars: number;
  firstText?: string;
}

/** Reads the messages of one session, with their parts, in creation order. */
async function loadMessages(
  root: string,
  sessionID: string,
  ctx: ParseContext,
  normSourcePath: string,
  warnings: ParseWarning[],
  sourceFiles: string[],
): Promise<OpenCodeMessage[]> {
  const messageDir = path.join(root, 'message', sessionID);
  const files = await listJsonFiles(messageDir);
  const out: OpenCodeMessage[] = [];

  for (const file of files) {
    const raw = await readJsonFile(file, 'opencode', normSourcePath, warnings);
    if (!isRecord(raw)) {
      continue;
    }
    const id = pickString(raw, ['id']) ?? path.basename(file, '.json');
    const role = pickString(raw, ['role']) ?? 'unknown';
    const time = isRecord(raw.time) ? raw.time : {};
    const created = toIso(time.created) ?? new Date(fs.statSync(file).mtimeMs).toISOString();
    const completed = toIso(time.completed);
    sourceFiles.push(ctx.normalizePath(file));

    const toolCalls: ToolCall[] = [];
    let textChars = 0;
    let firstText: string | undefined;

    const partDir = path.join(root, 'part', id);
    for (const partFile of await listJsonFiles(partDir)) {
      const part = await readJsonFile(partFile, 'opencode', normSourcePath, warnings);
      if (!isRecord(part)) {
        continue;
      }
      const type = pickString(part, ['type']);
      if (type === 'text' || type === 'reasoning') {
        const text = typeof part.text === 'string' ? part.text : '';
        textChars += text.length;
        if (type === 'text' && firstText === undefined && text.trim()) {
          firstText = text;
        }
        continue;
      }
      if (type !== 'tool' && type !== 'tool-invocation') {
        continue;
      }
      const name = pickString(part, ['tool']) ?? 'tool';
      const state = isRecord(part.state) ? part.state : {};
      const input = isRecord(state.input) ? state.input : undefined;
      const classified = classifyTool(name, input);
      const output = typeof state.output === 'string' ? state.output : '';
      const errorSnippet = typeof state.error === 'string' ? state.error : undefined;
      toolCalls.push({
        id: pickString(part, ['callID', 'id']) ?? `${id}-tc${toolCalls.length}`,
        name,
        normalizedAction: classified.normalizedAction,
        ...(classified.target ? { target: ctx.normalizePath(classified.target) } : {}),
        status: toolStatus(state.status),
        ...(input ? { inputChars: JSON.stringify(input).length } : {}),
        ...(output ? { outputChars: output.length } : {}),
        ...(errorSnippet ? { errorSnippet: errorSnippet.slice(0, 200) } : {}),
      });
    }

    let tokens: TokenUsage | undefined;
    const rawTokens = isRecord(raw.tokens) ? raw.tokens : undefined;
    if (rawTokens) {
      const input = toCount(rawTokens.input);
      // Reasoning tokens are output the model generated, so they count as output.
      const output = toCount(rawTokens.output) + toCount(rawTokens.reasoning);
      const cacheRead = toCount(rawTokens.cacheRead);
      const cacheWrite = toCount(rawTokens.cacheWrite);
      tokens = {
        input,
        output,
        cacheRead,
        cacheWrite,
        total: input + output + cacheRead + cacheWrite,
        accuracy: 'exact',
      };
    }

    const cost = typeof raw.cost === 'number' && Number.isFinite(raw.cost) && raw.cost >= 0
      ? raw.cost
      : undefined;

    out.push({
      id,
      role,
      ...(pickString(raw, ['modelID']) ? { modelID: pickString(raw, ['modelID'])! } : {}),
      ...(pickString(raw, ['providerID']) ? { providerID: pickString(raw, ['providerID'])! } : {}),
      created,
      ...(completed ? { completed } : {}),
      ...(tokens ? { tokens } : {}),
      ...(cost !== undefined ? { reportedCostUsd: cost } : {}),
      toolCalls,
      textChars,
      ...(firstText !== undefined ? { firstText } : {}),
    });
  }

  out.sort((a, b) => {
    const cmp = a.created.localeCompare(b.created);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
  return out;
}

/** The project's working directory, from storage/project/{projectID}.json. */
async function loadProjectPath(
  root: string,
  projectID: string | undefined,
  ctx: ParseContext,
): Promise<string> {
  if (!projectID) {
    return 'unknown';
  }
  const file = path.join(root, 'project', `${projectID}.json`);
  try {
    const raw = JSON.parse(await fsp.readFile(file, 'utf8')) as unknown;
    if (isRecord(raw)) {
      const dir = pickString(raw, ['worktree', 'directory', 'path', 'root']);
      if (dir) {
        return ctx.normalizePath(dir);
      }
    }
  } catch {
    // A missing or unreadable project file just leaves the path unknown.
  }
  return 'unknown';
}

function emptyTokens(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, accuracy: 'estimated' };
}

export const opencodeParser: AgentParser = {
  id: 'opencode',
  displayName: 'OpenCode',
  description: 'OpenCode session storage (storage/session, storage/message, storage/part JSON tree)',

  defaultLocations(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, homeDir: string): string[] {
    if (platform === 'darwin') {
      return [path.join(homeDir, 'Library', 'Application Support', 'opencode', 'storage')];
    }
    if (platform === 'win32') {
      const appData = env.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming');
      return [path.join(appData, 'opencode', 'storage')];
    }
    const dataHome = env.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share');
    return [path.join(dataHome, 'opencode', 'storage')];
  },

  async discover(opts: DiscoverOptions): Promise<DiscoveredSource[]> {
    const roots = [...this.defaultLocations(opts.platform, opts.env, opts.homeDir), ...opts.scanDirs];
    const seen = new Set<string>();
    const sources: DiscoveredSource[] = [];

    for (const root of roots) {
      const candidates = path.basename(root) === 'session'
        ? [root]
        : [path.join(root, 'session'), path.join(root, 'storage', 'session')];
      for (const sessionDir of candidates) {
        let projects: fs.Dirent[];
        try {
          projects = await fsp.readdir(sessionDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const project of projects) {
          if (!project.isDirectory()) {
            continue;
          }
          for (const file of await listJsonFiles(path.join(sessionDir, project.name))) {
            const key = path.resolve(file).toLowerCase();
            if (seen.has(key)) {
              continue;
            }
            seen.add(key);
            try {
              const stat = await fsp.stat(file);
              sources.push({ path: file, kind: 'file', mtimeMs: stat.mtimeMs, size: stat.size });
            } catch {
              // Skip files that disappear while scanning.
            }
          }
        }
      }
    }

    sources.sort((a, b) => a.path.localeCompare(b.path));
    return sources;
  },

  async parse(source: DiscoveredSource, ctx: ParseContext): Promise<ParseResult> {
    const normSourcePath = ctx.normalizePath(source.path);
    const warnings: ParseWarning[] = [];

    let raw: unknown;
    try {
      const text = await fsp.readFile(source.path, 'utf8');
      raw = text.trim() ? (JSON.parse(text) as unknown) : undefined;
    } catch (err) {
      if (err instanceof SyntaxError) {
        warnings.push({
          parserId: 'opencode',
          code: 'malformed-line',
          message: `Malformed JSON in ${path.basename(source.path)}`,
          sourceFile: normSourcePath,
        });
      } else {
        warnings.push({
          parserId: 'opencode',
          code: 'io-error',
          message: err instanceof Error ? err.message : String(err),
          sourceFile: normSourcePath,
        });
      }
      return { sessions: [], warnings };
    }

    if (!isRecord(raw)) {
      return { sessions: [], warnings };
    }

    const externalId = pickString(raw, ['id']) ?? path.basename(source.path, '.json');
    const root = storageRootForSessionFile(source.path);
    const projectID = pickString(raw, ['projectID']);
    const projectPath = await loadProjectPath(root, projectID, ctx);
    const sourceFiles = [normSourcePath];
    const messages = await loadMessages(root, externalId, ctx, normSourcePath, warnings, sourceFiles);

    if (messages.length === 0) {
      warnings.push({
        parserId: 'opencode',
        code: 'malformed-line',
        message: `No messages found for session "${externalId}"`,
        sourceFile: normSourcePath,
      });
      return { sessions: [], warnings };
    }

    const sessionTime = isRecord(raw.time) ? raw.time : {};
    const startedAt = toIso(sessionTime.created) ?? messages[0]!.created;

    const turns: Turn[] = [];
    let groupIndex = -1;
    let groupPromptPreview: string | undefined;
    let pendingPromptPreview: string | undefined;

    for (const message of messages) {
      if (message.role === 'user') {
        groupIndex += 1;
        groupPromptPreview = message.firstText
          ? truncateText(message.firstText, MAX_PROMPT_PREVIEW_CHARS)
          : undefined;
        pendingPromptPreview = groupPromptPreview;
        continue;
      }
      if (message.role !== 'assistant') {
        continue;
      }
      if (groupIndex < 0) {
        groupIndex = 0;
      }

      let tokens = message.tokens;
      if (!tokens) {
        const estInput = ctx.estimateTokensFromChars(pendingPromptPreview?.length ?? 0);
        const estOutput = ctx.estimateTokensFromChars(message.textChars);
        tokens = {
          input: estInput,
          output: estOutput,
          cacheRead: 0,
          cacheWrite: 0,
          total: estInput + estOutput,
          accuracy: 'estimated',
        };
        warnings.push({
          parserId: 'opencode',
          code: 'estimated-tokens',
          message: `Message "${message.id}" has no token counts; tokens were estimated from character counts.`,
          sourceFile: normSourcePath,
        });
      }

      const costSource: CostSource = message.reportedCostUsd !== undefined ? 'reported' : 'pricing-table';
      const model = message.modelID ?? 'unknown';

      turns.push({
        id: `${externalId}-turn-${turns.length}`,
        index: turns.length,
        promptGroupId: `${externalId}-pg-${groupIndex}`,
        timestamp: message.created,
        model,
        ...(pendingPromptPreview !== undefined ? { promptPreview: pendingPromptPreview } : {}),
        tokens,
        ...(message.reportedCostUsd !== undefined ? { reportedCostUsd: message.reportedCostUsd } : {}),
        costUsd: message.reportedCostUsd ?? 0,
        costSource,
        toolCalls: message.toolCalls,
      });
      pendingPromptPreview = undefined;
    }

    if (turns.length === 0) {
      return { sessions: [], warnings };
    }

    let totals = emptyTokens();
    let hasEstimated = false;
    let hasReported = false;
    const models = new Set<string>();
    for (const turn of turns) {
      totals = {
        input: totals.input + turn.tokens.input,
        output: totals.output + turn.tokens.output,
        cacheRead: totals.cacheRead + turn.tokens.cacheRead,
        cacheWrite: totals.cacheWrite + turn.tokens.cacheWrite,
        total: totals.total + turn.tokens.total,
        accuracy: 'exact',
      };
      hasEstimated = hasEstimated || turn.tokens.accuracy === 'estimated';
      hasReported = hasReported || turn.costSource === 'reported';
      models.add(turn.model);
    }

    const accuracy: Accuracy = hasEstimated ? 'estimated' : 'exact';
    totals.accuracy = accuracy;
    const endedAt = toIso(sessionTime.updated) ?? turns[turns.length - 1]!.timestamp;

    const session: Session = {
      id: sha256Id(`opencode:${externalId}`),
      externalId,
      agent: 'opencode',
      projectPath,
      projectName: deriveProjectName(projectPath),
      startedAt,
      endedAt,
      models: Array.from(models),
      turns,
      totals,
      costUsd: turns.reduce((sum, turn) => sum + turn.costUsd, 0),
      accuracy,
      costSource: hasReported ? 'reported' : 'pricing-table',
      sourceFiles,
      warnings: warnings.filter((w) => w.code === 'estimated-tokens'),
    };

    return { sessions: [session], warnings };
  },
};
