import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { estimateTokensFromChars, normalizePath } from '../../src/core/paths.js';
import { geminiCliParser } from '../../src/parsers/gemini-cli.js';
import { getBuiltInParsers, getParserById } from '../../src/parsers/registry.js';
import type { DiscoveredSource, ParseContext } from '../../src/parsers/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '../../fixtures/gemini-cli');

const parseCtx: ParseContext = {
  estimateTokensFromChars,
  normalizePath,
};

async function sourceFor(filePath: string): Promise<DiscoveredSource> {
  const stat = await fs.stat(filePath);
  return {
    path: filePath,
    kind: 'file',
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}

describe('geminiCliParser & registry', () => {
  it('registers gemini-cli in the built-in parser registry', () => {
    expect(getBuiltInParsers().map((p) => p.id)).toContain('gemini-cli');
    expect(getParserById('gemini-cli')).toBe(geminiCliParser);
  });

  it('parses a session file: turns, cached tokens, tool calls, patches and prompt groups', async () => {
    const samplePath = path.join(FIXTURES_DIR, 'session-sample.jsonl');
    const result = await geminiCliParser.parse(await sourceFor(samplePath), parseCtx);

    expect(result.sessions).toHaveLength(1);
    const session = result.sessions[0]!;

    expect(session.agent).toBe('gemini-cli');
    expect(session.externalId).toBe('7c1f0f3e-2b7a-4c1e-9d55-0a1b2c3d4e5f');
    expect(session.id).toMatch(/^[a-f0-9]{16,}$/);
    expect(session.projectName).toBe('a1b2c3d4e5f6');
    expect(session.models).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash']);
    expect(session.accuracy).toBe('exact');
    expect(session.startedAt).toBe('2026-05-01T18:34:30.869Z');
    expect(session.endedAt).toBe('2026-05-01T18:35:12.000Z');

    // Three gemini messages, the second one's token counts arriving as a $patch.
    expect(session.turns).toHaveLength(3);

    const [first, second, third] = session.turns;
    // Cached tokens are part of Gemini's prompt count, thinking tokens part of the answer.
    expect(first!.tokens).toEqual({
      input: 1000,
      output: 80,
      cacheRead: 200,
      cacheWrite: 0,
      total: 1280,
      accuracy: 'exact',
    });
    expect(second!.tokens).toEqual({
      input: 1200,
      output: 100,
      cacheRead: 400,
      cacheWrite: 0,
      total: 1700,
      accuracy: 'exact',
    });
    expect(third!.tokens.total).toBe(940);

    // One prompt group per user prompt, shared by the steps it triggered.
    expect(first!.promptGroupId).toBe('pg-1');
    expect(first!.promptPreview).toBe('Read src/app.ts and run the tests');
    expect(second!.promptGroupId).toBe('pg-1');
    expect(third!.promptGroupId).toBe('pg-2');
    expect(third!.promptPreview).toBe('Why did the test fail?');

    const readCall = first!.toolCalls[0]!;
    expect(readCall.normalizedAction).toBe('read');
    expect(readCall.target).toBe('/Users/dev/workspace/demo-app/src/app.ts');
    expect(readCall.status).toBe('ok');

    const shellCall = second!.toolCalls[0]!;
    expect(shellCall.normalizedAction).toBe('shell');
    expect(shellCall.target).toBe('npm test');
    expect(shellCall.status).toBe('error');
    expect(shellCall.errorSnippet).toContain('expected true to be false');

    expect(session.totals.total).toBe(
      session.totals.input +
        session.totals.output +
        session.totals.cacheRead +
        session.totals.cacheWrite,
    );

    const repeat = await geminiCliParser.parse(await sourceFor(samplePath), parseCtx);
    expect(repeat.sessions[0]!.id).toBe(session.id);
  });

  it('estimates tokens and warns when a message carries no token counts', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-gemini-estimate-'));
    try {
      const filePath = path.join(tmpRoot, 'session-2026-05-01T18-00-abc123.jsonl');
      await fs.writeFile(
        filePath,
        [
          JSON.stringify({
            sessionId: 'no-tokens-session',
            projectHash: 'hash123',
            startTime: '2026-05-01T18:00:00.000Z',
            lastUpdated: '2026-05-01T18:00:10.000Z',
          }),
          JSON.stringify({ id: 'u1', timestamp: '2026-05-01T18:00:01.000Z', type: 'user', content: 'hello there' }),
          JSON.stringify({ id: 'g1', timestamp: '2026-05-01T18:00:10.000Z', type: 'gemini', content: 'hi, how can I help?' }),
          '',
        ].join('\n'),
        'utf8',
      );

      const result = await geminiCliParser.parse(await sourceFor(filePath), parseCtx);
      const session = result.sessions[0]!;
      expect(session.accuracy).toBe('estimated');
      expect(session.turns[0]!.tokens.accuracy).toBe('estimated');
      expect(session.turns[0]!.tokens.input).toBeGreaterThan(0);
      expect(result.warnings.some((w) => w.code === 'estimated-tokens')).toBe(true);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reads a whole-session JSON document as well as JSONL', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-gemini-doc-'));
    try {
      const filePath = path.join(tmpRoot, 'session-legacy.json');
      await fs.writeFile(
        filePath,
        JSON.stringify({
          sessionId: 'legacy-session',
          projectHash: 'hash456',
          startTime: '2026-05-01T18:00:00.000Z',
          lastUpdated: '2026-05-01T18:00:05.000Z',
          messages: [
            { id: 'u1', timestamp: '2026-05-01T18:00:01.000Z', type: 'user', content: 'summarize the repo' },
            {
              id: 'g1',
              timestamp: '2026-05-01T18:00:05.000Z',
              type: 'gemini',
              content: 'It is a small TypeScript project.',
              model: 'gemini-2.5-pro',
              tokens: { input: 100, output: 20, cached: 0, thoughts: 0, tool: 0, total: 120 },
            },
          ],
        }),
        'utf8',
      );

      const result = await geminiCliParser.parse(await sourceFor(filePath), parseCtx);
      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]!.externalId).toBe('legacy-session');
      expect(result.sessions[0]!.turns).toHaveLength(1);
      expect(result.sessions[0]!.turns[0]!.tokens.total).toBe(120);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('discovers session files under <home>/.gemini/tmp/<project>/chats', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-gemini-discover-'));
    try {
      const chatsDir = path.join(tmpRoot, '.gemini', 'tmp', 'projecthash', 'chats');
      await fs.mkdir(chatsDir, { recursive: true });
      await fs.writeFile(path.join(chatsDir, 'session-2026-05-01T18-00-abc.jsonl'), '{}\n', 'utf8');
      await fs.writeFile(path.join(chatsDir, 'session-2026-05-01T19-00-def.json'), '{}', 'utf8');
      await fs.writeFile(path.join(chatsDir, 'notes.txt'), 'ignored', 'utf8');

      const sources = await geminiCliParser.discover({
        platform: 'linux',
        env: {},
        homeDir: tmpRoot,
        scanDirs: [],
      });

      expect(sources.map((s) => path.basename(s.path)).sort()).toEqual([
        'session-2026-05-01T18-00-abc.jsonl',
        'session-2026-05-01T19-00-def.json',
      ]);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('honours GEMINI_CLI_HOME in defaultLocations', () => {
    const locations = geminiCliParser.defaultLocations(
      'linux',
      { GEMINI_CLI_HOME: '/custom/home' },
      '/home/dev',
    );
    expect(locations).toEqual(['/custom/home/.gemini/tmp']);
  });

  it('does not throw on malformed input', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-gemini-bad-'));
    try {
      const filePath = path.join(tmpRoot, 'session-broken.jsonl');
      await fs.writeFile(filePath, '{bad json\n[1,2,3]\n', 'utf8');
      const result = await geminiCliParser.parse(await sourceFor(filePath), parseCtx);
      expect(result.sessions).toEqual([]);
      expect(result.warnings.some((w) => w.code === 'malformed-line')).toBe(true);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
