import os from 'node:os';
import { SessionCache } from '../core/cache.js';
import {
  estimateTokensFromChars,
  getCacheDir,
  getConfigDir,
  normalizePath,
} from '../core/paths.js';
import { applyPricingToSession, loadPricingCatalog } from '../core/pricing.js';
import type { AgentId, ParseWarning, ParserStatus, Session } from '../core/types.js';
import { aiderParser } from './aider.js';
import { claudeCodeParser } from './claude-code.js';
import { codexParser } from './codex.js';
import { cursorParser } from './cursor.js';
import { geminiCliParser } from './gemini-cli.js';
import type { AgentParser, DiscoveredSource, ParseContext } from './types.js';

export interface ScanOptions {
  agents?: AgentId[];
  scanDirs?: string[];
  pricingPath?: string;
  noCache?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

const BUILT_IN_PARSERS: AgentParser[] = [
  claudeCodeParser,
  codexParser,
  cursorParser,
  aiderParser,
  geminiCliParser,
];

export function getBuiltInParsers(): AgentParser[] {
  return [...BUILT_IN_PARSERS];
}

export function getParserById(id: string): AgentParser | undefined {
  return BUILT_IN_PARSERS.find((parser) => parser.id === id);
}

function warningKey(w: ParseWarning): string {
  return `${w.parserId}|${w.code}|${w.sourceFile ?? ''}|${w.line ?? ''}|${w.message}`;
}

export async function scanLocalSessions(opts?: ScanOptions): Promise<{
  sessions: Session[];
  warnings: ParseWarning[];
  parserStatuses: ParserStatus[];
}> {
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const homeDir = opts?.homeDir ?? os.homedir();
  const scanDirs = opts?.scanDirs ?? [process.cwd()];

  const allowedAgents =
    opts?.agents && opts.agents.length > 0 ? new Set<AgentId>(opts.agents) : null;
  const activeParsers = allowedAgents
    ? BUILT_IN_PARSERS.filter((parser) => allowedAgents.has(parser.id))
    : BUILT_IN_PARSERS;

  const catalog = await loadPricingCatalog(
    opts?.pricingPath,
    getConfigDir(platform, env, homeDir),
  );

  const cache = opts?.noCache
    ? null
    : new SessionCache(getCacheDir(platform, env, homeDir), '2');
  if (cache) {
    await cache.load();
  }

  const parseCtx: ParseContext = {
    estimateTokensFromChars,
    normalizePath,
  };

  const sessions: Session[] = [];
  const allWarnings: ParseWarning[] = [];
  const parserStatuses: ParserStatus[] = [];

  for (const parser of activeParsers) {
    const parserWarnings: ParseWarning[] = [];
    const seenWarningKeys = new Set<string>();
    const addWarning = (w: ParseWarning): void => {
      const key = warningKey(w);
      if (!seenWarningKeys.has(key)) {
        seenWarningKeys.add(key);
        parserWarnings.push(w);
        allWarnings.push(w);
      }
    };

    let sources: DiscoveredSource[] = [];
    try {
      sources = await parser.discover({ platform, env, homeDir, scanDirs });
    } catch (err) {
      addWarning({
        parserId: parser.id,
        code: 'io-error',
        message: err instanceof Error ? err.message : String(err),
      });
    }

    let parserSessionsCount = 0;

    for (const source of sources) {
      const cached = cache ? cache.getEntry(parser.id, source) : null;
      if (cached) {
        for (const w of cached.warnings) {
          addWarning(w);
        }
        for (const cachedSession of cached.sessions) {
          const priced = applyPricingToSession(cachedSession, catalog);
          sessions.push(priced);
          parserSessionsCount += 1;
          for (const w of priced.warnings) {
            addWarning(w);
          }
        }
        continue;
      }

      try {
        const result = await parser.parse(source, parseCtx);
        if (cache) {
          cache.set(parser.id, source, result.sessions, result.warnings);
        }
        for (const w of result.warnings) {
          addWarning(w);
        }
        for (const rawSession of result.sessions) {
          const priced = applyPricingToSession(rawSession, catalog);
          sessions.push(priced);
          parserSessionsCount += 1;
          for (const w of priced.warnings) {
            addWarning(w);
          }
        }
      } catch (err) {
        addWarning({
          parserId: parser.id,
          code: 'io-error',
          message: err instanceof Error ? err.message : String(err),
          sourceFile: normalizePath(source.path),
        });
      }
    }

    parserStatuses.push({
      id: parser.id,
      displayName: parser.displayName,
      description: parser.description,
      defaultPaths: parser.defaultLocations(platform, env, homeDir),
      discoveredCount: sources.length,
      sessionsCount: parserSessionsCount,
      warnings: parserWarnings,
    });
  }

  if (cache) {
    try {
      await cache.save();
    } catch (err) {
      allWarnings.push({
        parserId: 'cache',
        code: 'io-error',
        message: `Failed to save session cache: ${err instanceof Error ? err.message : String(err)}`,
        sourceFile: normalizePath(cache.filePath),
      });
    }
  }

  sessions.sort((a, b) => {
    const timeCmp = b.startedAt.localeCompare(a.startedAt);
    return timeCmp !== 0 ? timeCmp : a.id.localeCompare(b.id);
  });

  return {
    sessions,
    warnings: allWarnings,
    parserStatuses,
  };
}
