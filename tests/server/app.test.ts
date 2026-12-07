import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuditorServer } from '../../src/server/app.js';

interface RawResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('local auditor HTTP server', () => {
  const runningServers: Array<{ stop(): Promise<void> }> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (runningServers.length > 0) {
      const srv = runningServers.pop();
      if (srv) {
        await srv.stop();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('serves all demo REST API endpoints with expected shapes and 404 on unknown routes/sessions', async () => {
    const instance = createAuditorServer({ port: 0, isDemo: true });
    runningServers.push(instance);
    const { url, port } = await instance.start();

    expect(url).toBe(`http://127.0.0.1:${port}`);
    expect(port).toBeGreaterThan(0);

    // GET /api/overview
    const overviewRes = await fetch(`${url}/api/overview`);
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      isDemo: boolean;
      totals: { sessions: number; turns: number; costUsd: number; wastedUsd: number; findingsCount: number };
      byAgent: Array<{ agent: string }>;
      byProject: Array<{ projectName: string }>;
      byModel: Array<{ model: string }>;
      dailyTrend: Array<{ date: string }>;
      topFindings: Array<{ id: string }>;
      warnings: Array<{ code: string }>;
      accuracyBreakdown: { exactSessions: number; estimatedSessions: number };
    };
    expect(overview.isDemo).toBe(true);
    expect(overview.totals.sessions).toBe(9);
    expect(overview.totals.findingsCount).toBeGreaterThanOrEqual(4);
    expect(overview.byAgent.map((a) => a.agent).sort()).toEqual([
      'aider',
      'claude-code',
      'codex',
      'cursor',
    ]);
    expect(overview.byProject.length).toBe(3);
    expect(overview.byModel.length).toBeGreaterThan(0);
    expect(overview.dailyTrend.length).toBeGreaterThan(0);
    expect(overview.topFindings.length).toBeGreaterThanOrEqual(4);

    // GET /api/sessions
    const sessionsRes = await fetch(`${url}/api/sessions?sort=cost&order=desc&limit=3&offset=1`);
    expect(sessionsRes.status).toBe(200);
    const sessionsPayload = (await sessionsRes.json()) as {
      sessions: Array<{
        id: string;
        agent: string;
        turnCount: number;
        costUsd: number;
        findingsCount: number;
        wastedUsd: number;
      }>;
      totalCount: number;
    };
    expect(sessionsPayload.totalCount).toBe(9);
    expect(sessionsPayload.sessions).toHaveLength(3);
    expect(sessionsPayload.sessions[0]!.costUsd).toBeGreaterThanOrEqual(
      sessionsPayload.sessions[1]!.costUsd,
    );

    // GET /api/sessions/:id
    const detailRes = await fetch(`${url}/api/sessions/demo-claude-repeated-read`);
    expect(detailRes.status).toBe(200);
    const detailPayload = (await detailRes.json()) as {
      session: { id: string; agent: string; turns: unknown[] };
      findings: Array<{ ruleId: string; sessionId: string }>;
    };
    expect(detailPayload.session.id).toBe('demo-claude-repeated-read');
    expect(detailPayload.session.turns.length).toBe(7);
    expect(detailPayload.findings.some((f) => f.ruleId === 'repeated-file-read')).toBe(true);

    // Unknown session ID -> 404 JSON
    const missingSessionRes = await fetch(`${url}/api/sessions/non-existent-session-id`);
    expect(missingSessionRes.status).toBe(404);
    const missingSessionBody = (await missingSessionRes.json()) as { error: string };
    expect(missingSessionBody.error).toBeTruthy();

    // GET /api/findings
    const findingsRes = await fetch(`${url}/api/findings?ruleId=retry-loop&severity=critical`);
    expect(findingsRes.status).toBe(200);
    const findingsPayload = (await findingsRes.json()) as {
      findings: Array<{ ruleId: string; severity: string; estimatedWastedUsd: number }>;
      totalWastedUsd: number;
      totalWastedTokens: number;
    };
    expect(findingsPayload.findings.length).toBeGreaterThanOrEqual(1);
    expect(findingsPayload.findings.every((f) => f.ruleId === 'retry-loop' && f.severity === 'critical')).toBe(
      true,
    );
    expect(findingsPayload.totalWastedUsd).toBeGreaterThan(0);
    expect(findingsPayload.totalWastedTokens).toBeGreaterThan(0);

    // GET /api/parsers
    const parsersRes = await fetch(`${url}/api/parsers`);
    expect(parsersRes.status).toBe(200);
    const parsersPayload = (await parsersRes.json()) as {
      parsers: Array<{ id: string; sessionsCount: number; defaultPaths: string[] }>;
    };
    expect(parsersPayload.parsers.map((p) => p.id)).toEqual([
      'claude-code',
      'codex',
      'cursor',
      'aider',
      'gemini-cli',
    ]);
    const totalParserSessions = parsersPayload.parsers.reduce((sum, p) => sum + p.sessionsCount, 0);
    expect(totalParserSessions).toBe(9);

    // POST /api/rescan
    const rescanRes = await fetch(`${url}/api/rescan?nocache=1`, { method: 'POST' });
    expect(rescanRes.status).toBe(200);
    const rescanPayload = (await rescanRes.json()) as {
      ok: boolean;
      sessionsCount: number;
      findingsCount: number;
    };
    expect(rescanPayload.ok).toBe(true);
    expect(rescanPayload.sessionsCount).toBe(9);
    expect(rescanPayload.findingsCount).toBeGreaterThanOrEqual(4);

    // Unknown /api/* route -> 404 JSON
    const unknownApiRes = await fetch(`${url}/api/does-not-exist`);
    expect(unknownApiRes.status).toBe(404);
    expect(unknownApiRes.headers.get('content-type')).toContain('application/json');
  });

  it('honors query filters and masks sensitive fields when redact=1', async () => {
    const instance = createAuditorServer({ port: 0, isDemo: true });
    runningServers.push(instance);
    const { url } = await instance.start();

    // Filter by agent=claude-code
    const filteredOverviewRes = await fetch(`${url}/api/overview?agent=claude-code`);
    expect(filteredOverviewRes.status).toBe(200);
    const filteredOverview = (await filteredOverviewRes.json()) as {
      totals: { sessions: number };
      byAgent: Array<{ agent: string }>;
    };
    expect(filteredOverview.totals.sessions).toBe(3);
    expect(filteredOverview.byAgent.map((a) => a.agent)).toEqual(['claude-code']);

    // Filtered out session detail returns 404
    const filteredOutDetail = await fetch(`${url}/api/sessions/demo-claude-repeated-read?agent=codex`);
    expect(filteredOutDetail.status).toBe(404);

    // Redact=1 masks projectPath, projectName, promptPreview, and target
    const redactedSessionsRes = await fetch(`${url}/api/sessions?agent=claude-code&redact=1`);
    expect(redactedSessionsRes.status).toBe(200);
    const redactedSessions = (await redactedSessionsRes.json()) as {
      sessions: Array<{ id: string; projectPath: string; projectName: string }>;
    };
    expect(redactedSessions.sessions.length).toBe(3);
    for (const s of redactedSessions.sessions) {
      expect(s.projectPath).toMatch(/^\[project-\d+\]$/);
      expect(s.projectName).toMatch(/^project-[0-9a-f]{6}$/);
    }

    const redactedDetailRes = await fetch(
      `${url}/api/sessions/demo-claude-repeated-read?redact=1`,
    );
    expect(redactedDetailRes.status).toBe(200);
    const redactedDetail = (await redactedDetailRes.json()) as {
      session: {
        projectPath: string;
        projectName: string;
        sourceFiles: string[];
        turns: Array<{
          promptPreview?: string;
          toolCalls: Array<{ target?: string }>;
        }>;
      };
      findings: Array<{ projectName: string; target?: string; summary: string }>;
    };
    expect(redactedDetail.session.projectPath).toMatch(/^\[project-\d+\]$/);
    expect(redactedDetail.session.projectName).toMatch(/^project-[0-9a-f]{6}$/);
    expect(redactedDetail.session.turns[0]?.promptPreview).toBe('[redacted]');
    expect(redactedDetail.session.turns[0]?.toolCalls[0]?.target).toBe('<repo>/.../auth.ts');
    expect(redactedDetail.session.sourceFiles[0]).not.toContain('/Users/demo');
    expect(redactedDetail.findings[0]?.summary).not.toContain('/Users/demo');

    // Invalid date filter -> 400 JSON
    const badFilterRes = await fetch(`${url}/api/overview?since=not-a-valid-date`);
    expect(badFilterRes.status).toBe(400);
  });

  it('rejects non-local Host headers and path traversal attempts with 403', async () => {
    const staticDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-auditor-web-'));
    tempDirs.push(staticDir);
    await fs.writeFile(path.join(staticDir, 'index.html'), '<html><body>Dashboard</body></html>');

    const instance = createAuditorServer({ port: 0, isDemo: true, staticDir });
    runningServers.push(instance);
    const { port } = await instance.start();

    // Non-local Host header
    const evilHostRes = await rawHttpRequest({
      port,
      path: '/api/overview',
      headers: { Host: 'evil.example.com' },
    });
    expect(evilHostRes.statusCode).toBe(403);

    // Missing Host header (HTTP/1.0 over raw socket so Node client doesn't auto-inject Host)
    const missingHostStatus = await new Promise<number>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET /api/overview HTTP/1.0\r\nConnection: close\r\n\r\n');
      });
      let raw = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        raw += chunk;
      });
      socket.on('end', () => {
        const match = raw.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        resolve(match ? Number(match[1]) : 0);
      });
      socket.on('error', reject);
    });
    expect(missingHostStatus).toBe(403);

    // Localhost Host header is allowed
    const localhostRes = await rawHttpRequest({
      port,
      path: '/api/overview',
      headers: { Host: `localhost:${port}` },
    });
    expect(localhostRes.statusCode).toBe(200);

    // Raw path traversal
    const traversalRes = await rawHttpRequest({
      port,
      path: '/../../package.json',
      headers: { Host: `127.0.0.1:${port}` },
    });
    expect(traversalRes.statusCode).toBe(403);

    // Encoded path traversal
    const encodedTraversalRes = await rawHttpRequest({
      port,
      path: '/%2e%2e/%2e%2e/package.json',
      headers: { Host: `127.0.0.1:${port}` },
    });
    expect(encodedTraversalRes.statusCode).toBe(403);
  });

  it('serves static assets with MIME types, SPA fallback, and clean fallback when dist/web is missing', async () => {
    const staticDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-auditor-static-'));
    tempDirs.push(staticDir);
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><title>Auditor</title>');
    await fs.mkdir(path.join(staticDir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(staticDir, 'assets', 'main.js'), 'console.log("ok");');
    await fs.writeFile(path.join(staticDir, 'assets', 'app.css'), 'body { color: #000; }');

    const srvWithWeb = createAuditorServer({ port: 0, isDemo: true, staticDir });
    runningServers.push(srvWithWeb);
    const { url: webUrl } = await srvWithWeb.start();

    const indexRes = await fetch(`${webUrl}/`);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get('content-type')).toContain('text/html');
    expect(await indexRes.text()).toContain('Auditor');

    const jsRes = await fetch(`${webUrl}/assets/main.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('application/javascript');

    const cssRes = await fetch(`${webUrl}/assets/app.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-type')).toContain('text/css');

    // SPA fallback for client-side route
    const spaRes = await fetch(`${webUrl}/sessions/demo-claude-repeated-read`);
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get('content-type')).toContain('text/html');
    expect(await spaRes.text()).toContain('Auditor');

    // Missing /api/* still returns 404 JSON even with SPA fallback enabled
    const api404 = await fetch(`${webUrl}/api/missing`);
    expect(api404.status).toBe(404);
    expect(api404.headers.get('content-type')).toContain('application/json');

    // Missing staticDir returns clean 404/503 fallback
    const missingDir = path.join(os.tmpdir(), 'local-auditor-nonexistent-web-dir-xyz');
    const srvNoWeb = createAuditorServer({ port: 0, isDemo: true, staticDir: missingDir });
    runningServers.push(srvNoWeb);
    const { url: noWebUrl } = await srvNoWeb.start();

    const noWebRes = await fetch(`${noWebUrl}/`);
    expect([404, 503]).toContain(noWebRes.status);
    const noWebBody = await noWebRes.text();
    expect(noWebBody.toLowerCase()).toContain('dist/web');
  });

  it('enforces redaction across all API endpoints when redact: true even without ?redact=1', async () => {
    const instance = createAuditorServer({ port: 0, isDemo: true, redact: true });
    runningServers.push(instance);
    const { url } = await instance.start();

    const overviewRes = await fetch(`${url}/api/overview`);
    expect(overviewRes.status).toBe(200);
    const overviewRaw = await overviewRes.text();
    expect(overviewRaw).not.toContain('api-gateway');
    expect(overviewRaw).not.toContain('checkout-web');
    expect(overviewRaw).not.toContain('ml-pipeline');
    expect(overviewRaw).not.toContain('/Users/demo');
    const overview = JSON.parse(overviewRaw) as {
      isRedacted?: boolean;
      byProject: Array<{ projectPath: string; projectName: string }>;
    };
    expect(overview.isRedacted).toBe(true);
    for (const p of overview.byProject) {
      expect(p.projectPath).toMatch(/^\[project-\d+\]$/);
      expect(p.projectName).toMatch(/^project-[0-9a-f]{6}$/);
    }

    // Even explicit ?redact=0 cannot bypass server-level redact: true
    const sessionsRes = await fetch(`${url}/api/sessions?redact=0`);
    expect(sessionsRes.status).toBe(200);
    const sessionsRaw = await sessionsRes.text();
    expect(sessionsRaw).not.toContain('api-gateway');
    expect(sessionsRaw).not.toContain('/Users/demo');

    const detailRes = await fetch(`${url}/api/sessions/demo-claude-repeated-read`);
    expect(detailRes.status).toBe(200);
    const detailRaw = await detailRes.text();
    expect(detailRaw).not.toContain('Audit JWT verification');
    expect(detailRaw).not.toContain('/Users/demo');
  });

  it('redacts non-home paths and standalone project names in /api/overview and /api/parsers warnings', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'la-srv-redact-'));
    tempDirs.push(tmpDir);
    const repoDir = path.join(tmpDir, 'secret-client-repo');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(
      path.join(repoDir, '.aider.chat.history.md'),
      [
        '# aider chat started at 2026-11-26 10:00:00',
        '',
        '#### Fix secret-client-repo issue',
        '',
        'Updated src/app.ts.',
        '',
      ].join('\n'),
      'utf8',
    );

    const instance = createAuditorServer({
      port: 0,
      scanDirs: [tmpDir],
      noCache: true,
    });
    runningServers.push(instance);
    const { url } = await instance.start();

    const overviewRes = await fetch(`${url}/api/overview?redact=1`);
    expect(overviewRes.status).toBe(200);
    const overviewRaw = await overviewRes.text();
    expect(overviewRaw).not.toContain('secret-client-repo');
    expect(overviewRaw).not.toContain(tmpDir.replace(/\\/g, '/'));

    const parsersRes = await fetch(`${url}/api/parsers?agent=aider&redact=1`);
    expect(parsersRes.status).toBe(200);
    const parsersRaw = await parsersRes.text();
    expect(parsersRaw).not.toContain('secret-client-repo');
    expect(parsersRaw).not.toContain(tmpDir.replace(/\\/g, '/'));
  });

  it('evaluates demo ?since=7d relative to DEMO_REFERENCE_DATE even with future system time', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date('2028-06-01T00:00:00.000Z'),
    });
    try {
      const instance = createAuditorServer({ port: 0, isDemo: true });
      runningServers.push(instance);
      const { url } = await instance.start();

      const res = await fetch(`${url}/api/overview?since=7d`);
      expect(res.status).toBe(200);
      const overview = (await res.json()) as { isDemo: boolean; totals: { sessions: number } };
      expect(overview.isDemo).toBe(true);
      expect(overview.totals.sessions).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });
});
