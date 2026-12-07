import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runCli, type CliIO } from '../../src/cli/commands.js';
import type { AuditFinding, OverviewMetrics, ParserStatus, SessionSummary } from '../../src/core/types.js';

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function createCaptureIO(extra: Partial<CliIO> = {}): {
  io: CliIO;
  getStdout: () => string;
  getStderr: () => string;
} {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
      ...extra,
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe('local-auditor CLI', () => {
  it('1. runs default summary command with --demo --json and returns valid OverviewMetrics across all 4 agents', async () => {
    const { io, getStdout, getStderr } = createCaptureIO();
    const exitCode = await runCli(['--demo', '--json'], io);

    expect(exitCode).toBe(0);
    expect(getStderr()).toBe('');

    const parsed = JSON.parse(getStdout()) as OverviewMetrics;
    expect(parsed.isDemo).toBe(true);
    expect(parsed.totals.sessions).toBe(9);
    expect(parsed.totals.turns).toBeGreaterThan(0);
    expect(parsed.totals.tokens.total).toBeGreaterThan(0);
    expect(parsed.totals.costUsd).toBeGreaterThan(0);
    expect(parsed.totals.wastedUsd).toBeGreaterThan(0);
    expect(parsed.accuracyBreakdown.exactSessions).toBeGreaterThan(0);
    expect(parsed.accuracyBreakdown.estimatedSessions).toBeGreaterThan(0);

    const agentIds = parsed.byAgent.map((a) => a.agent).sort();
    expect(agentIds).toEqual(['aider', 'claude-code', 'codex', 'cursor']);
    for (const row of parsed.byAgent) {
      expect(row.sessions).toBeGreaterThan(0);
    }

    expect(parsed.byProject.length).toBe(3);
    expect(parsed.byModel.length).toBeGreaterThan(0);
    expect(parsed.dailyTrend.length).toBeGreaterThan(0);
    expect(parsed.topFindings.length).toBeGreaterThanOrEqual(4);
  });

  it('2. runs audit --demo --json and returns ranked findings covering all 4 ruleIds', async () => {
    const { io, getStdout, getStderr } = createCaptureIO();
    const exitCode = await runCli(['audit', '--demo', '--json'], io);

    expect(exitCode).toBe(0);
    expect(getStderr()).toBe('');

    const parsed = JSON.parse(getStdout()) as {
      findings: AuditFinding[];
      totalWastedUsd: number;
      totalWastedTokens: number;
    };

    expect(Array.isArray(parsed.findings)).toBe(true);
    expect(parsed.findings.length).toBeGreaterThanOrEqual(4);
    expect(parsed.totalWastedUsd).toBeGreaterThan(0);
    expect(parsed.totalWastedTokens).toBeGreaterThan(0);

    const ruleIds = new Set(parsed.findings.map((f) => f.ruleId));
    expect(ruleIds.has('repeated-file-read')).toBe(true);
    expect(ruleIds.has('retry-loop')).toBe(true);
    expect(ruleIds.has('context-bloat')).toBe(true);
    expect(ruleIds.has('expensive-turn')).toBe(true);

    for (let i = 1; i < parsed.findings.length; i += 1) {
      const prev = parsed.findings[i - 1]!;
      const curr = parsed.findings[i]!;
      expect(prev.estimatedWastedUsd).toBeGreaterThanOrEqual(curr.estimatedWastedUsd);
    }
  });

  it('3. runs sessions --demo --agent claude-code --sort cost --limit 2 --json and returns <= 2 filtered cost-sorted sessions', async () => {
    const { io, getStdout, getStderr } = createCaptureIO();
    const exitCode = await runCli(
      ['sessions', '--demo', '--agent', 'claude-code', '--sort', 'cost', '--limit', '2', '--json'],
      io,
    );

    expect(exitCode).toBe(0);
    expect(getStderr()).toBe('');

    const parsed = JSON.parse(getStdout()) as {
      sessions: SessionSummary[];
      totalCount: number;
    };

    expect(parsed.totalCount).toBe(3);
    expect(parsed.sessions.length).toBeLessThanOrEqual(2);
    expect(parsed.sessions.length).toBe(2);
    expect(parsed.sessions.every((s) => s.agent === 'claude-code')).toBe(true);
    expect(parsed.sessions[0]!.costUsd).toBeGreaterThanOrEqual(parsed.sessions[1]!.costUsd);
  });

  it('4. runs --demo --redact --json without leaking raw project names or prompt text', async () => {
    const { io, getStdout, getStderr } = createCaptureIO();
    const exitCode = await runCli(['--demo', '--redact', '--json'], io);

    expect(exitCode).toBe(0);
    expect(getStderr()).toBe('');

    const raw = getStdout();
    const forbiddenStrings = [
      'api-gateway',
      'checkout-web',
      'ml-pipeline',
      '/Users/demo',
      'Audit JWT verification',
      'Stripe checkout',
      'Fix currency rounding',
      'Vectorize feature',
      'Add rate limiter',
      'Analyze full embedding',
      'Add cosine warmup',
      'Add healthcheck readiness',
      'Inspect checkout state',
    ];
    for (const needle of forbiddenStrings) {
      expect(raw).not.toContain(needle);
    }

    const parsed = JSON.parse(raw) as OverviewMetrics;
    for (const row of parsed.byProject) {
      expect(row.projectPath).toMatch(/^\[project-\d+\]$/);
      expect(row.projectName).toMatch(/^project-[0-9a-f]{6}$/);
    }
    for (const finding of parsed.topFindings) {
      expect(finding.projectName).toMatch(/^project-[0-9a-f]{6}$/);
    }

    // Also verify sessions --demo --redact --json masks project identifiers
    const sessionsCapture = createCaptureIO();
    const sessionsExit = await runCli(['sessions', '--demo', '--redact', '--json'], sessionsCapture.io);
    expect(sessionsExit).toBe(0);
    const sessionsRaw = sessionsCapture.getStdout();
    expect(sessionsRaw).not.toContain('api-gateway');
    expect(sessionsRaw).not.toContain('checkout-web');
    expect(sessionsRaw).not.toContain('ml-pipeline');
  });

  it('5. runs parsers --json and lists all 5 registered parsers', async () => {
    const { io, getStdout } = createCaptureIO();
    const exitCode = await runCli(['parsers', '--json'], io);

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(getStdout()) as { parsers: ParserStatus[] };
    expect(parsed.parsers.map((p) => p.id)).toEqual([
      'claude-code',
      'codex',
      'cursor',
      'aider',
      'gemini-cli',
    ]);
    for (const parser of parsed.parsers) {
      expect(parser.displayName.length).toBeGreaterThan(0);
      expect(Array.isArray(parser.defaultPaths)).toBe(true);
      expect(typeof parser.discoveredCount).toBe('number');
      expect(typeof parser.sessionsCount).toBe('number');
      expect(Array.isArray(parser.warnings)).toBe(true);
    }
  });

  it('renders human-readable terminal output without --json for summary, audit, sessions, and parsers', async () => {
    const summaryCap = createCaptureIO();
    expect(await runCli(['--demo'], summaryCap.io)).toBe(0);
    expect(summaryCap.getStdout()).toContain('By Agent');
    expect(summaryCap.getStdout()).toContain('By Project');
    expect(summaryCap.getStdout()).toContain('By Model');
    expect(summaryCap.getStdout()).toContain('Daily Trend');
    expect(summaryCap.getStdout()).toContain('Top Findings');

    const auditCap = createCaptureIO();
    expect(await runCli(['audit', '--demo'], auditCap.io)).toBe(0);
    expect(auditCap.getStdout()).toContain('repeated-file-read');
    expect(auditCap.getStdout()).toContain('retry-loop');

    const sessionsCap = createCaptureIO();
    expect(await runCli(['sessions', '--demo', '--limit', '3'], sessionsCap.io)).toBe(0);
    expect(sessionsCap.getStdout()).toContain('Sessions');

    const parsersCap = createCaptureIO();
    expect(await runCli(['parsers', '--demo'], parsersCap.io)).toBe(0);
    expect(parsersCap.getStdout()).toContain('claude-code');
    expect(parsersCap.getStdout()).toContain('aider');
  });

  it('handles --help, --version, unknown commands, and invalid flags cleanly', async () => {
    const helpCap = createCaptureIO();
    expect(await runCli(['--help'], helpCap.io)).toBe(0);
    expect(helpCap.getStdout()).toContain('local-auditor');

    const verCap = createCaptureIO();
    expect(await runCli(['-v'], verCap.io)).toBe(0);
    expect(verCap.getStdout().trim()).toContain('0.1.0');

    const unknownCmdCap = createCaptureIO();
    expect(await runCli(['unknown-cmd'], unknownCmdCap.io)).toBe(1);
    expect(unknownCmdCap.getStdout()).toBe('');
    expect(unknownCmdCap.getStderr()).toContain('Unknown command');

    const unknownFlagCap = createCaptureIO();
    expect(await runCli(['--no-such-flag'], unknownFlagCap.io)).toBe(1);
    expect(unknownFlagCap.getStdout()).toBe('');
    expect(unknownFlagCap.getStderr().length).toBeGreaterThan(0);

    const badSinceCap = createCaptureIO();
    expect(await runCli(['summary', '--demo', '--since', 'not-a-date'], badSinceCap.io)).toBe(1);
    expect(badSinceCap.getStdout()).toBe('');
    expect(badSinceCap.getStderr()).toContain('--since');

    const badSortCap = createCaptureIO();
    expect(await runCli(['sessions', '--demo', '--sort', 'invalid'], badSortCap.io)).toBe(1);
    expect(badSortCap.getStdout()).toBe('');
    expect(badSortCap.getStderr()).toContain('--sort');

    const badLimitCap = createCaptureIO();
    expect(await runCli(['sessions', '--demo', '--limit', '-5'], badLimitCap.io)).toBe(1);
    expect(badLimitCap.getStdout()).toBe('');
    expect(badLimitCap.getStderr()).toContain('--limit');

    const badPortCap = createCaptureIO();
    expect(await runCli(['ui', '--demo', '--port', '99999'], badPortCap.io)).toBe(1);
    expect(badPortCap.getStdout()).toBe('');
    expect(badPortCap.getStderr()).toContain('--port');
  });

  it('starts ui command on ephemeral port, respects --no-open and openBrowser, and shuts down cleanly on signal', async () => {
    const ac1 = new AbortController();
    let openCalled = false;
    const cap1 = createCaptureIO({
      signal: ac1.signal,
      openBrowser: async () => {
        openCalled = true;
      },
    });

    const runPromise1 = runCli(['ui', '--demo', '--port', '0', '--no-open'], cap1.io);
    await waitUntil(() => /Local Auditor UI running at http:\/\/127\.0\.0\.1:\d+/.test(cap1.getStdout()));
    const match1 = cap1.getStdout().match(/Local Auditor UI running at (http:\/\/127\.0\.0\.1:\d+)/);
    expect(match1).not.toBeNull();
    expect(openCalled).toBe(false);

    const res = await fetch(`${match1![1]}/api/overview`);
    expect(res.status).toBe(200);
    ac1.abort();
    expect(await runPromise1).toBe(0);

    const ac2 = new AbortController();
    let openedUrl = '';
    const cap2 = createCaptureIO({
      signal: ac2.signal,
      openBrowser: async (url) => {
        openedUrl = url;
      },
    });
    const runPromise2 = runCli(['ui', '--demo', '--port', '0'], cap2.io);
    await waitUntil(() => openedUrl.length > 0);
    expect(openedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    ac2.abort();
    expect(await runPromise2).toBe(0);
  });

  it('passes redact: true and appends ?redact=1 on ui --demo --redact', async () => {
    const ac = new AbortController();
    let openedUrl = '';
    const cap = createCaptureIO({
      signal: ac.signal,
      openBrowser: async (url) => {
        openedUrl = url;
      },
    });

    const runPromise = runCli(['ui', '--demo', '--redact', '--port', '0'], cap.io);
    await waitUntil(() => openedUrl.length > 0);
    expect(openedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?redact=1$/);

    const baseUrl = openedUrl.replace(/\/\?redact=1$/, '');
    const overviewRes = await fetch(`${baseUrl}/api/overview`);
    expect(overviewRes.status).toBe(200);
    const overviewText = await overviewRes.text();
    expect(overviewText).not.toContain('api-gateway');
    expect(overviewText).not.toContain('/Users/demo');
    const overview = JSON.parse(overviewText) as OverviewMetrics;
    expect(overview.isRedacted).toBe(true);

    ac.abort();
    expect(await runPromise).toBe(0);
  });

  it('keeps --demo --since 7d working even when wall-clock date is far in the future', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date('2028-06-01T00:00:00.000Z'),
    });
    try {
      const cap = createCaptureIO();
      const exitCode = await runCli(['--demo', '--since', '7d', '--json'], cap.io);
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(cap.getStdout()) as OverviewMetrics;
      expect(parsed.isDemo).toBe(true);
      expect(parsed.totals.sessions).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns exit code 1 with error on stderr when --pricing points to a missing or malformed file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-auditor-cli-pricing-'));
    try {
      const missingPricing = path.join(tmpDir, 'does-not-exist.json');
      const missingCap = createCaptureIO();
      const missingExit = await runCli(
        ['summary', '--scan-dir', tmpDir, '--no-cache', '--pricing', missingPricing],
        missingCap.io,
      );
      expect(missingExit).toBe(1);
      expect(missingCap.getStdout()).toBe('');
      expect(missingCap.getStderr()).toContain('Error:');

      const badPricing = path.join(tmpDir, 'bad-pricing.json');
      await fs.writeFile(badPricing, '{ invalid json', 'utf8');
      const badCap = createCaptureIO();
      const badExit = await runCli(
        ['summary', '--scan-dir', tmpDir, '--no-cache', '--pricing', badPricing],
        badCap.io,
      );
      expect(badExit).toBe(1);
      expect(badCap.getStdout()).toBe('');
      expect(badCap.getStderr()).toContain('Error:');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
