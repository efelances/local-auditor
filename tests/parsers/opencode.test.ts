import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { estimateTokensFromChars, normalizePath } from '../../src/core/paths.js';
import { opencodeParser } from '../../src/parsers/opencode.js';
import type { DiscoveredSource, ParseContext } from '../../src/parsers/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_SESSION = path.resolve(
  __dirname,
  '../../fixtures/opencode/storage/session/proj-demo/ses_demo1.json',
);

const parseCtx: ParseContext = { estimateTokensFromChars, normalizePath };

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fsp.rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function sourceFor(filePath: string): Promise<DiscoveredSource> {
  const stat = await fsp.stat(filePath);
  return { path: filePath, kind: 'file', mtimeMs: stat.mtimeMs, size: stat.size };
}

async function tmpRoot(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'la-opencode-'));
  tmpDirs.push(dir);
  return dir;
}

describe('opencode parser', () => {
  it('points at the platform data directory', () => {
    expect(opencodeParser.defaultLocations('linux', { XDG_DATA_HOME: '/data' }, '/home/dev')).toEqual([
      path.join('/data', 'opencode', 'storage'),
    ]);
    expect(opencodeParser.defaultLocations('linux', {}, '/home/dev')).toEqual([
      path.join('/home/dev', '.local', 'share', 'opencode', 'storage'),
    ]);
    expect(opencodeParser.defaultLocations('darwin', {}, '/Users/dev')).toEqual([
      path.join('/Users/dev', 'Library', 'Application Support', 'opencode', 'storage'),
    ]);
    expect(
      opencodeParser.defaultLocations('win32', { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' }, 'C:\\Users\\dev'),
    ).toEqual([path.join('C:\\Users\\dev\\AppData\\Roaming', 'opencode', 'storage')]);
  });

  it('parses a session with its messages and tool parts', async () => {
    const result = await opencodeParser.parse(await sourceFor(FIXTURE_SESSION), parseCtx);
    expect(result.warnings).toEqual([]);
    expect(result.sessions).toHaveLength(1);

    const session = result.sessions[0]!;
    expect(session.agent).toBe('opencode');
    expect(session.externalId).toBe('ses_demo1');
    expect(session.id).toMatch(/^[a-f0-9]{16,}$/);
    expect(session.projectPath).toBe('/Users/dev/workspace/demo-repo');
    expect(session.projectName).toBe('demo-repo');
    expect(session.startedAt).toBe(new Date(1764000000000).toISOString());
    expect(session.endedAt).toBe(new Date(1764000004500).toISOString());
    expect(session.models).toEqual(['claude-sonnet-4']);
    expect(session.accuracy).toBe('exact');

    // One turn per assistant message, both in the same prompt group.
    expect(session.turns).toHaveLength(2);
    expect(session.turns[0]!.promptGroupId).toBe(session.turns[1]!.promptGroupId);
    expect(session.turns[0]!.promptPreview).toBe('Inspect src/index.ts and summarize it');
    expect(session.turns[1]!.promptPreview).toBeUndefined();

    // Reasoning tokens count as output.
    expect(session.turns[0]!.tokens).toEqual({
      input: 1200,
      output: 200,
      cacheRead: 300,
      cacheWrite: 0,
      total: 1700,
      accuracy: 'exact',
    });
    expect(session.turns[0]!.reportedCostUsd).toBe(0.0042);
    expect(session.turns[0]!.costSource).toBe('reported');
    expect(session.turns[1]!.costSource).toBe('pricing-table');

    const read = session.turns[0]!.toolCalls[0]!;
    expect(read.name).toBe('read');
    expect(read.normalizedAction).toBe('read');
    expect(read.target).toBe('/Users/dev/workspace/demo-repo/src/index.ts');
    expect(read.status).toBe('ok');
    expect(read.outputChars).toBeGreaterThan(0);

    const shell = session.turns[1]!.toolCalls[0]!;
    expect(shell.normalizedAction).toBe('shell');
    expect(shell.status).toBe('error');
    expect(shell.errorSnippet).toBe('1 test failed');

    expect(session.totals.total).toBe(
      session.totals.input + session.totals.output + session.totals.cacheRead + session.totals.cacheWrite,
    );
  });

  it('discovers sessions under a scan directory', async () => {
    const root = await tmpRoot();
    const sessionDir = path.join(root, 'storage', 'session', 'proj-x');
    await fsp.mkdir(sessionDir, { recursive: true });
    await fsp.writeFile(
      path.join(sessionDir, 'ses_x.json'),
      JSON.stringify({ id: 'ses_x', projectID: 'proj-x', time: { created: 1764000000000 } }),
    );
    await fsp.writeFile(path.join(sessionDir, 'notes.txt'), 'ignored');

    const sources = await opencodeParser.discover({
      platform: 'linux',
      env: {},
      homeDir: path.join(root, 'home'),
      scanDirs: [root],
    });
    expect(sources.map((s) => path.basename(s.path))).toEqual(['ses_x.json']);
    expect(sources[0]!.kind).toBe('file');
  });

  it('estimates tokens and warns when a message has no counts', async () => {
    const root = await tmpRoot();
    const storage = path.join(root, 'storage');
    const sessionDir = path.join(storage, 'session', 'proj-x');
    const messageDir = path.join(storage, 'message', 'ses_x');
    const partDir = path.join(storage, 'part', 'msg_1');
    await fsp.mkdir(sessionDir, { recursive: true });
    await fsp.mkdir(messageDir, { recursive: true });
    await fsp.mkdir(partDir, { recursive: true });
    await fsp.writeFile(
      path.join(sessionDir, 'ses_x.json'),
      JSON.stringify({ id: 'ses_x', projectID: 'proj-x', time: { created: 1764000000000 } }),
    );
    await fsp.writeFile(
      path.join(messageDir, 'msg_1.json'),
      JSON.stringify({ id: 'msg_1', sessionID: 'ses_x', role: 'assistant', time: { created: 1764000001000 } }),
    );
    await fsp.writeFile(
      path.join(partDir, 'prt_1.json'),
      JSON.stringify({ id: 'prt_1', messageID: 'msg_1', type: 'text', text: 'a'.repeat(400) }),
    );

    const result = await opencodeParser.parse(await sourceFor(path.join(sessionDir, 'ses_x.json')), parseCtx);
    expect(result.sessions).toHaveLength(1);
    const session = result.sessions[0]!;
    expect(session.accuracy).toBe('estimated');
    expect(session.totals.accuracy).toBe('estimated');
    expect(result.warnings.some((w) => w.code === 'estimated-tokens')).toBe(true);
    expect(session.turns[0]!.tokens.output).toBeGreaterThan(0);
  });

  it('returns no sessions for a session without messages or broken JSON', async () => {
    const root = await tmpRoot();
    const storage = path.join(root, 'storage');
    const sessionDir = path.join(storage, 'session', 'proj-x');
    await fsp.mkdir(sessionDir, { recursive: true });
    const lonely = path.join(sessionDir, 'ses_empty.json');
    await fsp.writeFile(lonely, JSON.stringify({ id: 'ses_empty', projectID: 'proj-x' }));
    const broken = path.join(sessionDir, 'ses_broken.json');
    await fsp.writeFile(broken, '{not json');

    const empty = await opencodeParser.parse(await sourceFor(lonely), parseCtx);
    expect(empty.sessions).toEqual([]);
    expect(empty.warnings.some((w) => w.code === 'malformed-line')).toBe(true);

    const bad = await opencodeParser.parse(await sourceFor(broken), parseCtx);
    expect(bad.sessions).toEqual([]);
    expect(bad.warnings.some((w) => w.code === 'malformed-line')).toBe(true);
  });
});
