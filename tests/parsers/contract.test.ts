import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { estimateTokensFromChars, normalizePath } from '../../src/core/paths.js';
import type { AgentId } from '../../src/core/types.js';
import { getBuiltInParsers, getParserById } from '../../src/parsers/registry.js';
import type { DiscoveredSource, ParseContext } from '../../src/parsers/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_ROOT = path.resolve(__dirname, '../../fixtures');

const parseCtx: ParseContext = {
  estimateTokensFromChars,
  normalizePath,
};

function isValidIsoTimestamp(ts: string): boolean {
  if (!ts) return false;
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return false;
  return new Date(ms).toISOString() === ts;
}

async function sourceFor(filePath: string, kind: 'file' | 'sqlite'): Promise<DiscoveredSource> {
  const stat = await fs.stat(filePath);
  return {
    path: filePath,
    kind,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}

function seedCursorGoldenDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cursorDiskKV (
        key TEXT PRIMARY KEY,
        value BLOB
      );
    `);
    const stmt = db.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)');
    const entries: Array<{ key: string; value: unknown }> = [
      {
        key: 'composerData:golden-comp-1',
        value: {
          composerId: 'golden-comp-1',
          createdAt: '2026-11-26T10:00:00.000Z',
          modelConfig: { modelName: 'claude-3-5-sonnet' },
          trackedGitRepos: ['/Users/dev/workspace/golden-repo'],
          fullConversationHeadersOnly: [
            { bubbleId: 'b1', type: 1 },
            { bubbleId: 'b2', type: 2 },
          ],
        },
      },
      {
        key: 'bubbleId:golden-comp-1:b1',
        value: {
          bubbleId: 'b1',
          type: 1,
          createdAt: '2026-11-26T10:00:01.000Z',
          text: 'Inspect src/index.ts and summarize',
        },
      },
      {
        key: 'bubbleId:golden-comp-1:b2',
        value: {
          bubbleId: 'b2',
          type: 2,
          createdAt: '2026-11-26T10:00:04.000Z',
          modelInfo: { modelName: 'claude-3-5-sonnet' },
          tokenCount: { inputTokens: 1100, outputTokens: 220 },
          text: 'Summarized src/index.ts.',
          toolFormerData: {
            toolCallId: 'tc-1',
            name: 'read_file_v2',
            status: 'completed',
            rawArgs: JSON.stringify({ target_file: '/Users/dev/workspace/golden-repo/src/index.ts' }),
            result: JSON.stringify({ contents: 'export const ok = true;' }),
          },
        },
      },
    ];
    for (const entry of entries) {
      stmt.run(entry.key, JSON.stringify(entry.value));
    }
  } finally {
    db.close();
  }
}

async function resolveGoldenSourcesForParser(
  parserId: AgentId,
  tmpRoot: string,
): Promise<DiscoveredSource[]> {
  switch (parserId) {
    case 'claude-code':
      return [
        await sourceFor(path.join(FIXTURES_ROOT, 'claude-code', 'main-session.jsonl'), 'file'),
      ];
    case 'codex':
      return [
        await sourceFor(path.join(FIXTURES_ROOT, 'codex', 'rollout-sample.jsonl'), 'file'),
      ];
    case 'cursor': {
      const dbPath = path.join(tmpRoot, 'cursor-state.vscdb');
      seedCursorGoldenDb(dbPath);
      return [await sourceFor(dbPath, 'sqlite')];
    }
    case 'opencode':
      return [
        await sourceFor(
          path.join(FIXTURES_ROOT, 'opencode', 'storage', 'session', 'proj-demo', 'ses_demo1.json'),
          'file',
        ),
      ];
    case 'aider':
      return [
        await sourceFor(path.join(FIXTURES_ROOT, 'aider', '.aider.chat.history.md'), 'file'),
        await sourceFor(path.join(FIXTURES_ROOT, 'aider', '.aider.analytics.jsonl'), 'file'),
      ];
    default:
      throw new Error(`No golden fixture configured for built-in parser "${parserId}"`);
  }
}

describe('Golden Parser Contract Test Suite', () => {
  it('covers all 5 expected v1 built-in parsers', () => {
    const ids = getBuiltInParsers().map((p) => p.id);
    expect(ids).toEqual(['claude-code', 'codex', 'cursor', 'aider', 'opencode']);
  });

  for (const parser of getBuiltInParsers()) {
    describe(`contract: ${parser.id}`, () => {
      it('exposes valid metadata and defaultLocations', () => {
        expect(parser.id.length).toBeGreaterThan(0);
        expect(parser.displayName.length).toBeGreaterThan(0);
        expect(parser.description.length).toBeGreaterThan(0);
        expect(getParserById(parser.id)).toBe(parser);

        const locations = parser.defaultLocations(process.platform, process.env, os.homedir());
        expect(Array.isArray(locations)).toBe(true);
        expect(locations.length).toBeGreaterThan(0);
      });

      it('parses golden fixture(s) satisfying all Session, Turn, TokenUsage, and determinism invariants', async () => {
        const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), `la-contract-${parser.id}-`));
        try {
          const sources = await resolveGoldenSourcesForParser(parser.id, tmpRoot);
          expect(sources.length).toBeGreaterThan(0);

          for (const source of sources) {
            const first = await parser.parse(source, parseCtx);
            const second = await parser.parse(source, parseCtx);

            expect(first.sessions.length).toBeGreaterThan(0);
            expect(second.sessions).toHaveLength(first.sessions.length);

            for (let sIdx = 0; sIdx < first.sessions.length; sIdx += 1) {
              const session = first.sessions[sIdx]!;
              const repeated = second.sessions[sIdx]!;

              expect(session.agent).toBe(parser.id);
              expect(session.id).toMatch(/^[a-f0-9]{16,}$/);
              expect(session.id).toBe(repeated.id);
              expect(session.externalId.length).toBeGreaterThan(0);
              expect(session.projectPath.length).toBeGreaterThan(0);
              expect(session.projectName.length).toBeGreaterThan(0);
              expect(session.sourceFiles.length).toBeGreaterThan(0);
              expect(session.models.length).toBeGreaterThan(0);
              expect(session.turns.length).toBeGreaterThan(0);

              expect(isValidIsoTimestamp(session.startedAt)).toBe(true);
              expect(isValidIsoTimestamp(session.endedAt)).toBe(true);
              expect(Date.parse(session.startedAt)).toBeLessThanOrEqual(
                Date.parse(session.endedAt),
              );

              expect(['exact', 'estimated']).toContain(session.accuracy);
              expect(session.totals.accuracy).toBe(session.accuracy);
              expect(session.totals.total).toBe(
                session.totals.input +
                  session.totals.output +
                  session.totals.cacheRead +
                  session.totals.cacheWrite,
              );

              let sumInput = 0;
              let sumOutput = 0;
              let sumCacheRead = 0;
              let sumCacheWrite = 0;
              let hasEstimatedTurn = false;

              for (let tIdx = 0; tIdx < session.turns.length; tIdx += 1) {
                const turn = session.turns[tIdx]!;
                expect(turn.index).toBe(tIdx);
                expect(isValidIsoTimestamp(turn.timestamp)).toBe(true);
                expect(turn.model.length).toBeGreaterThan(0);
                expect(['exact', 'estimated']).toContain(turn.tokens.accuracy);

                if (turn.tokens.accuracy === 'estimated') {
                  hasEstimatedTurn = true;
                }

                expect(turn.tokens.input).toBeGreaterThanOrEqual(0);
                expect(turn.tokens.output).toBeGreaterThanOrEqual(0);
                expect(turn.tokens.cacheRead).toBeGreaterThanOrEqual(0);
                expect(turn.tokens.cacheWrite).toBeGreaterThanOrEqual(0);
                expect(turn.tokens.total).toBe(
                  turn.tokens.input +
                    turn.tokens.output +
                    turn.tokens.cacheRead +
                    turn.tokens.cacheWrite,
                );

                sumInput += turn.tokens.input;
                sumOutput += turn.tokens.output;
                sumCacheRead += turn.tokens.cacheRead;
                sumCacheWrite += turn.tokens.cacheWrite;

                for (const tc of turn.toolCalls) {
                  expect(tc.id.length).toBeGreaterThan(0);
                  expect(tc.name.length).toBeGreaterThan(0);
                  expect(['read', 'edit', 'write', 'search', 'shell', 'other']).toContain(
                    tc.normalizedAction,
                  );
                  expect(['ok', 'error', 'unknown']).toContain(tc.status);
                }
              }

              expect(session.totals.input).toBe(sumInput);
              expect(session.totals.output).toBe(sumOutput);
              expect(session.totals.cacheRead).toBe(sumCacheRead);
              expect(session.totals.cacheWrite).toBe(sumCacheWrite);
              expect(session.accuracy).toBe(hasEstimatedTurn ? 'estimated' : 'exact');

              if (hasEstimatedTurn) {
                expect(session.warnings.some((w) => w.code === 'estimated-tokens')).toBe(true);
              }
            }
          }
        } finally {
          await fs.rm(tmpRoot, { recursive: true, force: true });
        }
      });

      it('does not throw on empty or garbage files', async () => {
        const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), `la-contract-bad-${parser.id}-`));
        try {
          const emptyFile = path.join(tmpRoot, 'empty.dat');
          const garbageFile = path.join(tmpRoot, 'garbage.dat');
          await fs.writeFile(emptyFile, '', 'utf8');
          await fs.writeFile(garbageFile, '<<<not valid data>>>\n{bad json\n\x00\x01\x02', 'utf8');

          const kind = parser.id === 'cursor' ? 'sqlite' : 'file';
          const emptyRes = await parser.parse(await sourceFor(emptyFile, kind), parseCtx);
          expect(emptyRes.sessions).toEqual([]);
          expect(Array.isArray(emptyRes.warnings)).toBe(true);

          const garbageRes = await parser.parse(await sourceFor(garbageFile, kind), parseCtx);
          expect(garbageRes.sessions).toEqual([]);
          expect(Array.isArray(garbageRes.warnings)).toBe(true);
        } finally {
          await fs.rm(tmpRoot, { recursive: true, force: true });
        }
      });
    });
  }
});
