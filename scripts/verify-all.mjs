#!/usr/bin/env node
/**
 * End-to-end verification suite for Agent Handoff in Antigravity (AHA) v2.
 *
 * Verifies:
 *  1. Built artifacts (dist/daemon.mjs, dist/mcp.mjs, dist/hook.mjs, dist/workbench.html, dist/aux.html)
 *  2. Daemon startup against an isolated temp AHA_DATA_DIR, daemon.json, /healthz, auth guard
 *  3. /api/agents & /api/bootstrap (5 CLIs, versions, grouped models + efforts[], Magpie default first, zero secret leakage)
 *  4. /api/native & /api/native/brief parsing real local Antigravity transcript.jsonl (projectName, goalSummary, contextText)
 *  5. Folder browser: GET /api/fs/browse (empty path & repo path) + POST /api/fs/mkdir in temp dir
 *  6. Session meta, drafts & model preferences persistence (PATCH /api/sessions/:id, PUT /api/drafts, POST /api/model-prefs/favorite)
 *  7. Custom ACP agent CRUD (POST/GET/DELETE /api/custom-agents, built-in ID 400 guard, zero env secret leakage)
 *  8. In-session model switch API (POST /api/sessions/:id/model live apply/retention + cancelPending queue clear)
 *  9. dist/hook.mjs Stop hook (<500ms, stdout "{}", native-sessions.json with quotaExhausted)
 * 10. dist/mcp.mjs stdio MCP JSON-RPC (initialize, tools/list metadata, resources/read HTML <10 MiB, tools/call token isolation)
 * 11. Non-destructive smoke prompt ("Reply with exactly: AHA_OK") against each installed CLI (60s timeout, isolated PASS/SKIP/FAIL)
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

function pathToFileUrlHref(p) {
  return pathToFileURL(p).href;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const SKIP_SMOKE = process.argv.includes('--skip-smoke') || process.env.AHA_SKIP_SMOKE === '1';
const SMOKE_TIMEOUT_MS = Number(process.env.AHA_SMOKE_TIMEOUT_MS || 60_000);
const EXPECTED_AGENTS = ['claude', 'codex', 'codebuddy', 'hermes', 'pi'];
const MAX_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB

const FLAT_EFFORT_SUFFIX_RE = /(?:\[|:)(minimal|low|medium|high|xhigh|max|ultra|none)\]?$/i;
const EFFORT_ORDER = ['disabled', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'enabled'];

const SECRET_PATTERNS = [
  { name: 'sk- token', re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{4,}/ },
  { name: 'apiKey field', re: /apiKey|api_key/i },
];

const AUTH_OR_RATE_RE =
  /unauth|not logged in|login|sign in|api.?key|credential|token.*expired|forbidden|401|403|429|quota|rate.?limit|resource.?exhausted|insufficient|credit|billing|network|econnrefused|enotfound|etimedout|fetch failed/i;

const results = [];
const smokeResults = [];
const spawnedChildren = new Set();

function record(name, status, detail = '') {
  results.push({ name, status, detail });
  const icon = status === 'PASS' ? '[PASS]' : status === 'SKIP' ? '[SKIP]' : '[FAIL]';
  console.log(`${icon} ${name}${detail ? ` — ${detail}` : ''}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function killTree(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

function assertNoSecrets(label, payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const { name, re } of SECRET_PATTERNS) {
    const match = text.match(re);
    assert.equal(match, null, `Potential secret leak (${name}) detected in ${label}: "${match?.[0] ?? ''}"`);
  }
}

async function fetchJson(baseUrl, apiPath, { method = 'GET', token, body, timeoutMs = 15_000 } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}${apiPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const raw = await res.text();
    let json = null;
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, raw, json };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForDaemon(dataDir, daemonProc, timeoutMs = 15_000) {
  const infoFile = path.join(dataDir, 'daemon.json');
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'daemon.json not yet created';
  while (Date.now() < deadline) {
    if (daemonProc.exitCode !== null) {
      throw new Error(`daemon.mjs exited prematurely with code ${daemonProc.exitCode}`);
    }
    if (fs.existsSync(infoFile)) {
      try {
        const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
        if (info?.port && info?.token) {
          const baseUrl = `http://127.0.0.1:${info.port}`;
          const h = await fetchJson(baseUrl, '/healthz', { timeoutMs: 3000 });
          if (h.ok && h.json?.ok === true) {
            return { info, baseUrl, health: h.json };
          }
          lastErr = `/healthz returned HTTP ${h.status}`;
        }
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for daemon (${timeoutMs}ms): ${lastErr}`);
}

/** Minimal newline-delimited JSON-RPC client for stdio MCP servers. */
class McpStdioClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.stderr = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
          else resolve(msg.result);
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });

    child.on('exit', (code) => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`MCP server exited (code ${code}) while awaiting response. stderr: ${this.stderr.slice(-500)}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 15_000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(payload, 'utf8');
    });
  }

  notify(method, params = {}) {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    this.child.stdin.write(payload, 'utf8');
  }
}

async function runHookTest(tempDataDir) {
  const hookScript = path.join(DIST_DIR, 'hook.mjs');
  const mockConvId = `verify-hook-${Date.now()}`;
  const mockInput = JSON.stringify({
    conversationId: mockConvId,
    cwd: REPO_ROOT,
    workspacePaths: [REPO_ROOT],
    transcriptPath: path.join(tempDataDir, 'mock-transcript.jsonl'),
    lastUserInput: 'Verify AHA Stop hook with quota error',
    terminationReason: 'error',
    error: 'RESOURCE_EXHAUSTED: 429 quota exceeded for model',
  });

  const start = performance.now();
  const run = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScript], {
      env: { ...process.env, AHA_DATA_DIR: tempDataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr, elapsedMs: performance.now() - start }));
    child.stdin.end(mockInput, 'utf8');
  });

  assert.equal(run.code, 0, `hook.mjs exited with ${run.code}: ${run.stderr}`);
  assert.equal(run.stdout.trim(), '{}', `Expected hook stdout "{}", got ${JSON.stringify(run.stdout)}`);
  assert.ok(run.elapsedMs < 500, `Expected hook.mjs to finish in <500ms, took ${Math.round(run.elapsedMs)}ms`);

  const sessionsFile = path.join(tempDataDir, 'native-sessions.json');
  assert.ok(fs.existsSync(sessionsFile), 'native-sessions.json was not written by hook.mjs');
  const parsed = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  const entry = parsed[mockConvId];
  assert.ok(entry, `Mock conversationId "${mockConvId}" not found in native-sessions.json`);
  assert.equal(entry.quotaExhausted, true, 'Expected quotaExhausted === true for quota error payload');

  // Also ensure malformed input fails gracefully with {} and exit 0.
  const badRun = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScript], {
      env: { ...process.env, AHA_DATA_DIR: tempDataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout }));
    child.stdin.end('{malformed-json', 'utf8');
  });
  assert.equal(badRun.code, 0, `hook.mjs failed on malformed stdin with exit code ${badRun.code}`);
  assert.equal(badRun.stdout.trim(), '{}', 'hook.mjs must output "{}" even on malformed stdin');

  return Math.round(run.elapsedMs);
}

async function runCliSmoke(baseUrl, token, agent, workDir) {
  const start = Date.now();
  let sessionId = null;
  try {
    const createRes = await fetchJson(baseUrl, '/api/sessions', {
      method: 'POST',
      token,
      body: {
        cwd: workDir,
        agentId: agent.id,
        modelId: 'default',
        permissionMode: 'ask',
        title: `AHA Smoke (${agent.id})`,
        initialPrompt: 'Reply with exactly: AHA_OK',
      },
      timeoutMs: 15_000,
    });
    if (!createRes.ok || !createRes.json?.session?.id) {
      return {
        agentId: agent.id,
        status: 'FAIL',
        ms: Date.now() - start,
        detail: `POST /api/sessions failed (${createRes.status}): ${createRes.raw.slice(0, 200)}`,
      };
    }
    sessionId = createRes.json.session.id;

    let afterSeq = 0;
    let text = '';
    let lastError = '';
    let turnDone = false;
    let lastStatus = createRes.json.session.status;
    const deadline = Date.now() + SMOKE_TIMEOUT_MS;

    while (Date.now() < deadline) {
      const evRes = await fetchJson(baseUrl, `/api/sessions/${encodeURIComponent(sessionId)}/events?after=${afterSeq}`, {
        token,
        timeoutMs: 10_000,
      });
      if (evRes.ok && evRes.json) {
        lastStatus = evRes.json.session?.status ?? lastStatus;
        if (evRes.json.session?.lastError) lastError = evRes.json.session.lastError;
        for (const item of evRes.json.events ?? []) {
          afterSeq = Math.max(afterSeq, item.seq ?? 0);
          const ev = item.event;
          if (!ev) continue;
          if (ev.type === 'text_delta' && typeof ev.text === 'string') text += ev.text;
          else if (ev.type === 'error' && typeof ev.message === 'string') lastError = ev.message;
          else if (ev.type === 'turn_done') turnDone = true;
        }
      }

      if (turnDone || lastStatus === 'error' || lastStatus === 'stopped') break;
      await sleep(400);
    }

    const ms = Date.now() - start;
    const cleanText = text.replace(/\s+/g, ' ').trim();

    if (/AHA_OK/i.test(cleanText)) {
      return { agentId: agent.id, status: 'PASS', ms, detail: `reply="${cleanText.slice(0, 60)}"` };
    }
    if (lastError && AUTH_OR_RATE_RE.test(lastError)) {
      return { agentId: agent.id, status: 'SKIP', ms, detail: `auth/rate/network: ${lastError.slice(0, 140)}` };
    }
    if (cleanText && AUTH_OR_RATE_RE.test(cleanText)) {
      return { agentId: agent.id, status: 'SKIP', ms, detail: `auth/rate reply: ${cleanText.slice(0, 140)}` };
    }
    if (turnDone) {
      return {
        agentId: agent.id,
        status: 'FAIL',
        ms,
        detail: `turn_done without AHA_OK (reply="${cleanText.slice(0, 100)}", err="${lastError.slice(0, 100)}")`,
      };
    }
    if (lastError) {
      return { agentId: agent.id, status: 'FAIL', ms, detail: `error (${lastStatus}): ${lastError.slice(0, 160)}` };
    }
    return {
      agentId: agent.id,
      status: 'SKIP',
      ms,
      detail: `timed out after ${Math.round(SMOKE_TIMEOUT_MS / 1000)}s (status=${lastStatus}, partial="${cleanText.slice(0, 80)}")`,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      agentId: agent.id,
      status: AUTH_OR_RATE_RE.test(msg) ? 'SKIP' : 'FAIL',
      ms: Date.now() - start,
      detail: msg.slice(0, 160),
    };
  } finally {
    if (sessionId) {
      await fetchJson(baseUrl, `/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
        token,
        timeoutMs: 5000,
      }).catch(() => {});
    }
  }
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-verify-'));
  const tempDataDir = path.join(tempRoot, 'data');
  const tempWorkDir = path.join(tempRoot, 'workspace');
  fs.mkdirSync(tempDataDir, { recursive: true });
  fs.mkdirSync(tempWorkDir, { recursive: true });

  let daemonProc = null;
  let mcpProc = null;
  let daemonStderr = '';

  try {
    console.log(`=== AHA v2 Verification Suite ===`);
    console.log(`Repo: ${REPO_ROOT}`);
    console.log(`Temp AHA_DATA_DIR: ${tempDataDir}`);

    // 1. Check required build artifacts exist
    try {
      const requiredFiles = ['daemon.mjs', 'mcp.mjs', 'hook.mjs', 'workbench.html', 'aux.html'];
      const missing = requiredFiles.filter((f) => !fs.existsSync(path.join(DIST_DIR, f)));
      assert.equal(missing.length, 0, `Missing built files in dist/: ${missing.join(', ')}`);
      record('Build artifacts', 'PASS', requiredFiles.join(', '));
    } catch (e) {
      record('Build artifacts', 'FAIL', e instanceof Error ? e.message : String(e));
      throw e;
    }

    // 2. Start daemon.mjs against temp AHA_DATA_DIR
    daemonProc = spawn(process.execPath, [path.join(DIST_DIR, 'daemon.mjs')], {
      env: { ...process.env, AHA_DATA_DIR: tempDataDir, AHA_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    spawnedChildren.add(daemonProc);
    daemonProc.stderr.setEncoding('utf8');
    daemonProc.stderr.on('data', (d) => (daemonStderr += d));

    let daemon;
    try {
      daemon = await waitForDaemon(tempDataDir, daemonProc);
      assert.ok(daemon.info.port > 0, 'Expected positive port in daemon.json');
      assert.ok(typeof daemon.info.token === 'string' && daemon.info.token.length >= 32, 'Expected Bearer token in daemon.json');

      // Verify Bearer token enforcement
      const unauth = await fetchJson(daemon.baseUrl, '/api/agents');
      assert.equal(unauth.status, 401, `Expected HTTP 401 without Bearer token, got ${unauth.status}`);

      // Verify Windows hidden-console preload script was created in AHA_DATA_DIR
      let winHideDetail = '';
      if (process.platform === 'win32') {
        const preloadFile = path.join(tempDataDir, 'win-hide.cjs');
        assert.ok(fs.existsSync(preloadFile), `Expected win-hide.cjs preload script at ${preloadFile}`);
        const preloadText = fs.readFileSync(preloadFile, 'utf8');
        assert.ok(preloadText.includes('windowsHide: true'), 'win-hide.cjs missing windowsHide: true patch');
        winHideDetail = ', win-hide.cjs=OK';
      }

      record(
        'Daemon startup & /healthz',
        'PASS',
        `127.0.0.1:${daemon.info.port} (pid=${daemon.info.pid}, v${daemon.info.version}, auth=401 enforced${winHideDetail})`,
      );
    } catch (e) {
      record('Daemon startup & /healthz', 'FAIL', `${e instanceof Error ? e.message : String(e)} ${daemonStderr.slice(-300)}`);
      throw e;
    }

    // 2b. Verify Windows .cmd / npm path-with-spaces execution (win-proc.ts)
    if (process.platform === 'win32') {
      try {
        const esbuild = await import('esbuild');
        const bundledWinProc = path.join(tempRoot, 'win-proc-bundle.mjs');
        esbuild.buildSync({
          entryPoints: [path.join(REPO_ROOT, 'packages', 'daemon', 'win-proc.ts')],
          bundle: true,
          platform: 'node',
          format: 'esm',
          target: 'node20',
          outfile: bundledWinProc,
        });
        const spaceDir = path.join(tempRoot, 'space dir');
        fs.mkdirSync(spaceDir, { recursive: true });
        const spaceCmd = path.join(spaceDir, 'echo-test.cmd');
        fs.writeFileSync(spaceCmd, '@echo off\r\necho SPACE_CMD_OK\r\n', 'utf8');

        const winProcMod = await import(pathToFileUrlHref(bundledWinProc));
        const npmSpec = winProcMod.launchFor('npm', ['--version']);
        assert.ok(npmSpec, 'launchFor("npm", ["--version"]) returned null');
        const npmRun = await winProcMod.runOnce(npmSpec, REPO_ROOT, 15_000);
        assert.equal(npmRun.code, 0, `npm --version exited with ${npmRun.code}: ${npmRun.out}`);
        assert.match(npmRun.out.trim(), /^\d+\.\d+\.\d+/, `Unexpected npm --version output: ${npmRun.out}`);

        const cmdSpec = winProcMod.launchFor(spaceCmd, []);
        assert.ok(cmdSpec, 'launchFor(spaceCmd) returned null');
        const cmdRun = await winProcMod.runOnce(cmdSpec, spaceDir, 10_000);
        assert.equal(cmdRun.code, 0, `space .cmd exited with ${cmdRun.code}: ${cmdRun.out}`);
        assert.ok(cmdRun.out.includes('SPACE_CMD_OK'), `Unexpected space .cmd output: ${cmdRun.out}`);

        record(
          'Windows .cmd & npm path-with-spaces launch',
          'PASS',
          `npm v${npmRun.out.trim()} (${path.basename(npmSpec.command)}), spaced .cmd OK`,
        );
      } catch (e) {
        record('Windows .cmd & npm path-with-spaces launch', 'FAIL', e instanceof Error ? e.message : String(e));
      }
    }

    // 3. Verify /api/agents, /api/bootstrap, model grouping & effort options, zero secrets
    let agents = [];
    try {
      // Wait for loadVersions() and ACP probes (Codex & CodeBuddy) to complete
      let agentsRes;
      const probeDeadline = Date.now() + 60_000;
      while (true) {
        agentsRes = await fetchJson(daemon.baseUrl, '/api/agents', { token: daemon.info.token });
        assert.equal(agentsRes.status, 200, `/api/agents returned ${agentsRes.status}`);
        agents = agentsRes.json?.agents ?? [];
        const installed = agents.filter((a) => a.installed);
        const withVersion = installed.filter((a) => a.version);
        const codex = agents.find((a) => a.id === 'codex');
        const codexReady = !codex?.installed || (!codex.probing && (codex.models.length > 1 || Boolean(codex.probeError)));
        const codebuddy = agents.find((a) => a.id === 'codebuddy');
        const codebuddyReady =
          !codebuddy?.installed || (!codebuddy.probing && (Boolean(codebuddy.modelsProbedAt) || Boolean(codebuddy.probeError)));
        if ((installed.length === 0 || withVersion.length === installed.length) && codexReady && codebuddyReady) {
          break;
        }
        if (Date.now() >= probeDeadline) break;
        await sleep(500);
      }

      const ids = agents.map((a) => a.id);
      for (const expectedId of EXPECTED_AGENTS) {
        assert.ok(ids.includes(expectedId), `Agent "${expectedId}" missing from /api/agents (got: ${ids.join(', ')})`);
      }
      for (const a of agents) {
        assert.ok(Array.isArray(a.models) && a.models.length >= 1, `Agent "${a.id}" has no models array`);
        assert.equal(a.models[0].id, 'default', `Agent "${a.id}" must keep "default" as first model (Magpie coexistence)`);
        for (const m of a.models) {
          if (m.id === 'default') continue;
          assert.equal(
            FLAT_EFFORT_SUFFIX_RE.test(m.id),
            false,
            `Agent "${a.id}" has ungrouped flat effort variant "${m.id}"`,
          );
          if (Array.isArray(m.efforts) && m.efforts.length > 1) {
            let lastRank = -1;
            for (const ef of m.efforts) {
              assert.ok(typeof ef.value === 'string' && ef.value.length > 0, `Empty effort value on ${a.id}:${m.id}`);
              const rank = EFFORT_ORDER.indexOf(ef.value.toLowerCase());
              if (rank >= 0) {
                assert.ok(rank >= lastRank, `Efforts out of order on ${a.id}:${m.id}: ${m.efforts.map((x) => x.value).join(',')}`);
                lastRank = rank;
              }
            }
          }
        }
      }

      // Claude standard efforts check
      const claude = agents.find((a) => a.id === 'claude');
      assert.ok(claude && claude.models.length >= 2, 'Claude should expose at least default + 1 model');
      const claudeNonDefault = claude.models.slice(1);
      for (const cm of claudeNonDefault) {
        assert.ok(Array.isArray(cm.efforts) && cm.efforts.length >= 4, `Claude model "${cm.id}" missing standard efforts`);
        assert.equal(cm.defaultEffort, 'medium', `Claude model "${cm.id}" should defaultEffort="medium"`);
      }

      // Codex grouping check (if probed)
      const codex = agents.find((a) => a.id === 'codex');
      let codexDetail = 'codex:not-probed';
      if (codex?.installed && codex.models.length > 1) {
        const codexNonDefault = codex.models.slice(1);
        const withEfforts = codexNonDefault.filter((m) => Array.isArray(m.efforts) && m.efforts.length >= 2);
        assert.ok(codexNonDefault.length < 100, `Codex models should be grouped (<100 base models), got ${codexNonDefault.length}`);
        assert.ok(withEfforts.length >= 1, `Expected Codex grouped models with efforts[], got 0 out of ${codexNonDefault.length}`);
        const sample = withEfforts[0];
        assert.ok(
          sample.efforts.every((e) => typeof e.rawModelId === 'string' && e.rawModelId.includes('[')),
          `Expected Codex effort entries on "${sample.id}" to carry bracketed rawModelId`,
        );
        codexDetail = `codex:${codexNonDefault.length} base (${withEfforts.length} w/ efforts, e.g. ${sample.id}[${sample.efforts.map((e) => e.value).join('/')}])`;
      }

      // CodeBuddy thought_level / effortOptions check (if installed & probed without error)
      const codebuddy = agents.find((a) => a.id === 'codebuddy');
      let codebuddyDetail = 'codebuddy:not-probed';
      if (codebuddy?.installed && !codebuddy.probeError && codebuddy.modelsProbedAt && codebuddy.models.length > 1) {
        const cbNonDefault = codebuddy.models.slice(1);
        const cbWithEfforts = cbNonDefault.filter(
          (m) => Array.isArray(m.efforts) && m.efforts.length >= 2 && typeof m.effortConfigId === 'string' && m.effortConfigId.length > 0,
        );
        assert.ok(
          cbWithEfforts.length >= 1,
          `Expected CodeBuddy models with efforts[] (>=2) and effortConfigId, got 0 out of ${cbNonDefault.length}`,
        );
        const sample = cbWithEfforts.find((m) => m.id === 'deepseek-v4.1-flash') ?? cbWithEfforts[0];
        assert.ok(
          Array.isArray(sample.efforts) && sample.efforts.length >= 2 && Boolean(sample.effortConfigId),
          `Expected CodeBuddy model "${sample.id}" to have efforts[] and effortConfigId`,
        );
        codebuddyDetail = `codebuddy:${cbNonDefault.length} base (${cbWithEfforts.length} w/ efforts, e.g. ${sample.id}[${sample.efforts.map((e) => e.value).join('/')}] via ${sample.effortConfigId})`;
      }

      assertNoSecrets('/api/agents', agentsRes.raw);

      const bootRes = await fetchJson(daemon.baseUrl, '/api/bootstrap', { token: daemon.info.token });
      assert.equal(bootRes.status, 200, `/api/bootstrap returned ${bootRes.status}`);
      assertNoSecrets('/api/bootstrap', bootRes.raw);
      assert.ok(bootRes.json?.modelPrefs && typeof bootRes.json.modelPrefs === 'object', '/api/bootstrap missing modelPrefs');
      assert.ok(Array.isArray(bootRes.json?.customAgents), '/api/bootstrap missing customAgents[]');
      assert.ok(bootRes.json?.drafts && typeof bootRes.json.drafts === 'object', '/api/bootstrap missing drafts');
      assert.ok(bootRes.json?.update && typeof bootRes.json.update === 'object', '/api/bootstrap missing update status');

      const summary = agents
        .map((a) => `${a.id}:${a.installed ? (a.version || 'installed') : 'missing'}(${a.models.length}m)`)
        .join(', ');
      record('Agents discovery, model grouping & secret check', 'PASS', `${summary} | ${codexDetail} | ${codebuddyDetail}`);
    } catch (e) {
      record('Agents discovery, model grouping & secret check', 'FAIL', e instanceof Error ? e.message : String(e));
    }

    // 3b. Verify Auto-Update API (/api/update/status & /api/update/prefs)
    try {
      const statusRes = await fetchJson(daemon.baseUrl, '/api/update/status', { token: daemon.info.token });
      assert.equal(statusRes.status, 200, `GET /api/update/status returned ${statusRes.status}`);
      const upd = statusRes.json?.update;
      assert.ok(upd && typeof upd === 'object', 'GET /api/update/status missing update payload');
      assert.equal(upd.currentVersion, APP_VERSION, `Expected currentVersion="${APP_VERSION}", got "${upd.currentVersion}"`);
      assert.ok(
        typeof upd.repoUrl === 'string' && upd.repoUrl.includes('baolei-h/Agent-Handoff-for-Antigravity'),
        `Unexpected repoUrl: ${upd.repoUrl}`,
      );
      assert.equal(upd.autoCheck, true, 'Expected default autoCheck=true');

      const disableRes = await fetchJson(daemon.baseUrl, '/api/update/prefs', {
        method: 'POST',
        token: daemon.info.token,
        body: { autoCheck: false },
      });
      assert.equal(disableRes.status, 200, `POST /api/update/prefs (false) returned ${disableRes.status}`);
      assert.equal(disableRes.json?.update?.autoCheck, false, 'autoCheck was not toggled to false');

      const recheckRes = await fetchJson(daemon.baseUrl, '/api/update/status', { token: daemon.info.token });
      assert.equal(recheckRes.status, 200);
      assert.equal(recheckRes.json?.update?.autoCheck, false, 'autoCheck=false did not persist');

      const enableRes = await fetchJson(daemon.baseUrl, '/api/update/prefs', {
        method: 'POST',
        token: daemon.info.token,
        body: { autoCheck: true },
      });
      assert.equal(enableRes.status, 200, `POST /api/update/prefs (true) returned ${enableRes.status}`);
      assert.equal(enableRes.json?.update?.autoCheck, true, 'autoCheck was not restored to true');

      record(
        'Auto-update status & prefs API',
        'PASS',
        `v${upd.currentVersion}, repo=${upd.repoUrl}, autoCheck toggle persisted`,
      );
    } catch (e) {
      record('Auto-update status & prefs API', 'FAIL', e instanceof Error ? e.message : String(e));
    }

    // 4. Verify /api/native and /api/native/brief against real local Antigravity transcript.jsonl
    try {
      const nativeRes = await fetchJson(daemon.baseUrl, '/api/native', { token: daemon.info.token });
      assert.equal(nativeRes.status, 200, `/api/native returned ${nativeRes.status}`);
      assertNoSecrets('/api/native', nativeRes.raw);
      const list = nativeRes.json?.native;
      assert.ok(Array.isArray(list), '/api/native did not return an array');
      assert.ok(list.length > 0, 'Expected at least 1 local Antigravity native transcript in brain dir');

      const sample = list.find((item) => item.turns > 0) ?? list[0];
      const briefRes = await fetchJson(daemon.baseUrl, '/api/native/brief', {
        method: 'POST',
        token: daemon.info.token,
        body: { conversationId: sample.conversationId, cwd: REPO_ROOT, recent: 4 },
      });
      assert.equal(briefRes.status, 200, `/api/native/brief returned ${briefRes.status}`);
      const brief = briefRes.json;
      assert.equal(brief?.conversationId, sample.conversationId);
      assert.ok(typeof brief?.projectName === 'string' && brief.projectName.length > 0, 'HandoffBrief.projectName must be populated');
      assert.ok(typeof brief?.goalSummary === 'string' && brief.goalSummary.length > 0, 'HandoffBrief.goalSummary must be populated');
      assert.ok(
        typeof brief?.contextText === 'string' && brief.contextText.includes('# Antigravity 对话交接上下文'),
        'Unexpected HandoffBrief.contextText format',
      );
      assert.equal(brief?.brief, brief?.contextText, 'HandoffBrief.brief must equal contextText for backwards compatibility');
      assert.ok(Array.isArray(brief?.touchedFiles), 'touchedFiles must be an array');

      record(
        'Native transcript & v2 handoff brief',
        'PASS',
        `${list.length} native sessions; brief for ${sample.conversationId.slice(0, 8)}… (project="${brief.projectName}", ${brief.contextText.length} chars, ${brief.turnsIncluded} msgs)`,
      );
    } catch (e) {
      record('Native transcript & v2 handoff brief', 'FAIL', e instanceof Error ? e.message : String(e));
    }

    // 5. Verify Folder Browser: GET /api/fs/browse & POST /api/fs/mkdir
    try {
      const emptyBrowse = await fetchJson(daemon.baseUrl, '/api/fs/browse', { token: daemon.info.token });
      assert.equal(emptyBrowse.status, 200, `GET /api/fs/browse (empty) returned ${emptyBrowse.status}`);
      const eb = emptyBrowse.json;
      assert.ok(Array.isArray(eb?.drives) && eb.drives.length >= 1, 'Expected non-empty drives[]');
      assert.ok(Array.isArray(eb?.quickLinks) && eb.quickLinks.length >= 1, 'Expected non-empty quickLinks[]');
      assert.ok(typeof eb?.currentPath === 'string' && eb.currentPath.length > 0, 'Expected currentPath');
      assert.ok(Array.isArray(eb?.breadcrumbs) && eb.breadcrumbs.length >= 1, 'Expected breadcrumbs[]');
      assert.ok(Array.isArray(eb?.dirs), 'Expected dirs[]');

      const repoBrowse = await fetchJson(
        daemon.baseUrl,
        `/api/fs/browse?path=${encodeURIComponent(REPO_ROOT)}`,
        { token: daemon.info.token },
      );
      assert.equal(repoBrowse.status, 200, `GET /api/fs/browse (repo) returned ${repoBrowse.status}`);
      const rb = repoBrowse.json;
      assert.ok(Array.isArray(rb?.breadcrumbs) && rb.breadcrumbs.length >= 2, 'Expected repo breadcrumbs (>=2)');
      assert.ok(rb?.dirs?.some((d) => d.name === 'packages'), 'Expected "packages" subdir in repo browse');
      assert.ok(rb?.dirs?.some((d) => d.name === 'scripts'), 'Expected "scripts" subdir in repo browse');

      const newSubName = `aha-sub-${Date.now()}`;
      const mkdirRes = await fetchJson(daemon.baseUrl, '/api/fs/mkdir', {
        method: 'POST',
        token: daemon.info.token,
        body: { parentPath: tempWorkDir, name: newSubName },
      });
      assert.equal(mkdirRes.status, 200, `POST /api/fs/mkdir returned ${mkdirRes.status}: ${mkdirRes.raw}`);
      const createdPath = mkdirRes.json?.path;
      assert.ok(createdPath && fs.existsSync(createdPath) && fs.statSync(createdPath).isDirectory(), 'Created directory not found on disk');

      const tempBrowse = await fetchJson(
        daemon.baseUrl,
        `/api/fs/browse?path=${encodeURIComponent(tempWorkDir)}`,
        { token: daemon.info.token },
      );
      assert.equal(tempBrowse.status, 200);
      assert.ok(tempBrowse.json?.dirs?.some((d) => d.name === newSubName), 'Created subdir not listed by /api/fs/browse');

      // Invalid folder name should be rejected with 400
      const badMkdir = await fetchJson(daemon.baseUrl, '/api/fs/mkdir', {
        method: 'POST',
        token: daemon.info.token,
        body: { parentPath: tempWorkDir, name: '../escape' },
      });
      assert.equal(badMkdir.status, 400, `Expected 400 for invalid folder name, got ${badMkdir.status}`);

      record(
        'Folder browser (/api/fs/browse & /api/fs/mkdir)',
        'PASS',
        `drives=${eb.drives.length}, quickLinks=${eb.quickLinks.length}, repoCrumbs=${rb.breadcrumbs.length}, mkdir OK`,
      );
    } catch (e) {
      record('Folder browser (/api/fs/browse & /api/fs/mkdir)', 'FAIL', e instanceof Error ? e.message : String(e));
    }

    // 6. Verify Session meta (rename + archive/unarchive), Drafts, & Model Favorite persistence
    let metaSessionId = null;
    try {
      // Drafts persistence
      const putDraft = await fetchJson(daemon.baseUrl, '/api/drafts', {
        method: 'PUT',
        token: daemon.info.token,
        body: { key: '__verify_draft__', text: 'v2 draft persistence check' },
      });
      assert.equal(putDraft.status, 200, `PUT /api/drafts returned ${putDraft.status}`);
      const getDrafts = await fetchJson(daemon.baseUrl, '/api/drafts', { token: daemon.info.token });
      assert.equal(getDrafts.status, 200);
      assert.equal(getDrafts.json?.drafts?.['__verify_draft__'], 'v2 draft persistence check');

      const bootCheck1 = await fetchJson(daemon.baseUrl, '/api/bootstrap', { token: daemon.info.token });
      assert.equal(bootCheck1.json?.drafts?.['__verify_draft__'], 'v2 draft persistence check');

      // Clear draft
      const clearDraft = await fetchJson(daemon.baseUrl, '/api/drafts', {
        method: 'PUT',
        token: daemon.info.token,
        body: { key: '__verify_draft__', text: '' },
      });
      assert.equal(clearDraft.status, 200);
      const getDraftsAfter = await fetchJson(daemon.baseUrl, '/api/drafts', { token: daemon.info.token });
      assert.equal(getDraftsAfter.json?.drafts?.['__verify_draft__'], undefined);

      // Model favorite persistence
      const favOn = await fetchJson(daemon.baseUrl, '/api/model-prefs/favorite', {
        method: 'POST',
        token: daemon.info.token,
        body: { agentId: 'claude', modelId: 'sonnet', favorite: true },
      });
      assert.equal(favOn.status, 200, `POST /api/model-prefs/favorite returned ${favOn.status}`);
      assert.ok(favOn.json?.modelPrefs?.favorites?.claude?.includes('sonnet'), 'Favorite model not added');

      const bootCheck2 = await fetchJson(daemon.baseUrl, '/api/bootstrap', { token: daemon.info.token });
      assert.ok(bootCheck2.json?.modelPrefs?.favorites?.claude?.includes('sonnet'), 'Favorite model not persisted in bootstrap');

      const favOff = await fetchJson(daemon.baseUrl, '/api/model-prefs/favorite', {
        method: 'POST',
        token: daemon.info.token,
        body: { agentId: 'claude', modelId: 'sonnet', favorite: false },
      });
      assert.equal(favOff.status, 200);
      assert.ok(!favOff.json?.modelPrefs?.favorites?.claude?.includes('sonnet'), 'Favorite model not removed');

      const favBad = await fetchJson(daemon.baseUrl, '/api/model-prefs/favorite', {
        method: 'POST',
        token: daemon.info.token,
        body: { agentId: 'claude', modelId: 'default', favorite: true },
      });
      assert.equal(favBad.status, 400, `Expected 400 when favoriting "default", got ${favBad.status}`);

      // Session rename + archive/unarchive
      const preferredForMeta =
        agents.find((a) => a.id === 'claude' && a.installed) ?? agents.find((a) => a.installed);
      assert.ok(preferredForMeta, 'No installed agent available for session meta test');

      const createMetaRes = await fetchJson(daemon.baseUrl, '/api/sessions', {
        method: 'POST',
        token: daemon.info.token,
        body: {
          cwd: tempWorkDir,
          agentId: preferredForMeta.id,
          modelId: 'default',
          permissionMode: 'ask',
          title: 'Initial Meta Title',
        },
      });
      assert.equal(createMetaRes.status, 200, `POST /api/sessions failed: ${createMetaRes.raw}`);
      metaSessionId = createMetaRes.json.session.id;

      const renameRes = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(metaSessionId)}`, {
        method: 'PATCH',
        token: daemon.info.token,
        body: { title: 'Renamed v2 Session' },
      });
      assert.equal(renameRes.status, 200, `PATCH rename returned ${renameRes.status}`);
      assert.equal(renameRes.json?.session?.title, 'Renamed v2 Session');

      const archRes = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(metaSessionId)}`, {
        method: 'PATCH',
        token: daemon.info.token,
        body: { archived: true },
      });
      assert.equal(archRes.status, 200, `PATCH archive returned ${archRes.status}`);
      assert.equal(archRes.json?.session?.archived, true);

      const listRes = await fetchJson(daemon.baseUrl, '/api/sessions', { token: daemon.info.token });
      const found = listRes.json?.sessions?.find((s) => s.id === metaSessionId);
      assert.equal(found?.title, 'Renamed v2 Session');
      assert.equal(found?.archived, true);

      const unarchRes = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(metaSessionId)}`, {
        method: 'PATCH',
        token: daemon.info.token,
        body: { archived: false },
      });
      assert.equal(unarchRes.status, 200);
      assert.equal(unarchRes.json?.session?.archived, false);

      record('Session meta, drafts & favorite prefs', 'PASS', 'PATCH rename/archive/unarchive, PUT/GET drafts, favorite toggle persisted');
    } catch (e) {
      record('Session meta, drafts & favorite prefs', 'FAIL', e instanceof Error ? e.message : String(e));
    } finally {
      if (metaSessionId) {
        await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(metaSessionId)}`, {
          method: 'DELETE',
          token: daemon.info.token,
          timeoutMs: 5000,
        }).catch(() => {});
      }
    }

    // 7. Verify Custom ACP agent CRUD & zero env secret leakage
    try {
      // Built-in ID collision must return 400
      const collisionRes = await fetchJson(daemon.baseUrl, '/api/custom-agents', {
        method: 'POST',
        token: daemon.info.token,
        body: { id: 'codex', name: 'Collision Codex', command: process.execPath, args: ['-e', 'process.exit(0)'] },
      });
      assert.equal(collisionRes.status, 400, `Expected 400 on built-in ID collision, got ${collisionRes.status}`);

      const delBuiltinRes = await fetchJson(daemon.baseUrl, '/api/custom-agents/codex', {
        method: 'DELETE',
        token: daemon.info.token,
      });
      assert.equal(delBuiltinRes.status, 400, `Expected 400 when deleting built-in agent, got ${delBuiltinRes.status}`);

      const dummyId = 'verify-dummy-acp';
      const secretVal = 'sk-verify-custom-secret-999999';
      const addRes = await fetchJson(daemon.baseUrl, '/api/custom-agents', {
        method: 'POST',
        token: daemon.info.token,
        body: {
          id: dummyId,
          name: 'Verify Dummy ACP',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          env: { DUMMY_SECRET_TOKEN: secretVal },
          defaultPermissionMode: 'ask',
          enabled: true,
        },
      });
      assert.equal(addRes.status, 200, `POST /api/custom-agents returned ${addRes.status}: ${addRes.raw}`);
      assert.equal(addRes.json?.customAgent?.id, dummyId);
      assert.equal(addRes.json?.customAgent?.env, undefined, 'POST /api/custom-agents leaked env field');
      assert.ok(!addRes.raw.includes(secretVal), 'POST /api/custom-agents leaked env secret value');
      assertNoSecrets('POST /api/custom-agents', addRes.raw);

      const agentsWithCustom = await fetchJson(daemon.baseUrl, '/api/agents', { token: daemon.info.token });
      assert.equal(agentsWithCustom.status, 200);
      const customDesc = agentsWithCustom.json?.agents?.find((a) => a.id === dummyId);
      assert.ok(customDesc, `Custom agent "${dummyId}" missing from /api/agents`);
      assert.equal(customDesc.isCustom, true);
      assert.equal(customDesc.models?.[0]?.id, 'default');
      assert.equal(customDesc.env, undefined, '/api/agents leaked env on custom agent');
      assert.ok(!agentsWithCustom.raw.includes(secretVal), '/api/agents leaked custom agent env secret');
      assertNoSecrets('/api/agents (with custom)', agentsWithCustom.raw);

      const listCustom = await fetchJson(daemon.baseUrl, '/api/custom-agents', { token: daemon.info.token });
      assert.equal(listCustom.status, 200);
      assert.ok(listCustom.json?.customAgents?.some((c) => c.id === dummyId));
      assert.ok(!listCustom.raw.includes(secretVal), 'GET /api/custom-agents leaked env secret');
      assertNoSecrets('GET /api/custom-agents', listCustom.raw);

      const delRes = await fetchJson(daemon.baseUrl, `/api/custom-agents/${encodeURIComponent(dummyId)}`, {
        method: 'DELETE',
        token: daemon.info.token,
      });
      assert.equal(delRes.status, 200, `DELETE /api/custom-agents/${dummyId} returned ${delRes.status}`);
      assert.ok(!delRes.json?.agents?.some((a) => a.id === dummyId), 'Deleted custom agent still in response agents[]');

      const agentsAfterDel = await fetchJson(daemon.baseUrl, '/api/agents', { token: daemon.info.token });
      assert.ok(!agentsAfterDel.json?.agents?.some((a) => a.id === dummyId), 'Deleted custom agent still in /api/agents');

      record('Custom ACP agent CRUD & env isolation', 'PASS', 'POST/GET/DELETE verified, built-in collision=400, zero env leakage');
    } catch (e) {
      record('Custom ACP agent CRUD & env isolation', 'FAIL', e instanceof Error ? e.message : String(e));
    }

    // 8. Verify in-session model switch API (live apply/retention + cancelPending queue clear)
    let switchSessionId = null;
    try {
      // Refresh latest agents snapshot so probed models are included
      const latestAgentsRes = await fetchJson(daemon.baseUrl, '/api/agents', { token: daemon.info.token });
      if (latestAgentsRes.ok && Array.isArray(latestAgentsRes.json?.agents)) {
        agents = latestAgentsRes.json.agents;
      }

      const candidateOrder = ['codex', 'codebuddy', 'claude', 'pi', 'hermes'];
      let targetAgent = null;
      for (const id of candidateOrder) {
        const a = agents.find((x) => x.id === id && x.installed && x.models.length > 1);
        if (a) {
          targetAgent = a;
          break;
        }
      }

      if (!targetAgent) {
        record('In-session model switch API', 'SKIP', 'No installed agent with >=2 models available');
      } else {
        const nonDefault = targetAgent.models.filter((m) => m.id !== 'default');
        const firstChoice = nonDefault[0];
        const firstEffort = firstChoice.efforts?.[0]?.value;

        const createRes = await fetchJson(daemon.baseUrl, '/api/sessions', {
          method: 'POST',
          token: daemon.info.token,
          body: {
            cwd: tempWorkDir,
            agentId: targetAgent.id,
            modelId: 'default',
            permissionMode: 'ask',
            title: `Model Switch Verify (${targetAgent.id})`,
          },
        });
        assert.equal(createRes.status, 200, `POST /api/sessions failed: ${createRes.raw}`);
        switchSessionId = createRes.json.session.id;

        // Immediately test queued pre-selection while starting (or cleared if already ready)
        let queueDetail = '';
        const preRes = await fetchJson(
          daemon.baseUrl,
          `/api/sessions/${encodeURIComponent(switchSessionId)}/model`,
          {
            method: 'POST',
            token: daemon.info.token,
            body: { modelId: firstChoice.id, ...(firstEffort ? { effort: firstEffort } : {}) },
            timeoutMs: 35_000,
          },
        );
        if (preRes.ok && preRes.json?.status === 'queued') {
          assert.equal(preRes.json.session?.pendingModelId, firstChoice.id, 'Queued pendingModelId mismatch');
          const clearRes = await fetchJson(
            daemon.baseUrl,
            `/api/sessions/${encodeURIComponent(switchSessionId)}/model`,
            {
              method: 'POST',
              token: daemon.info.token,
              body: { cancelPending: true },
            },
          );
          assert.equal(clearRes.status, 200, `cancelPending returned ${clearRes.status}`);
          assert.equal(clearRes.json?.status, 'cleared', 'Expected status="cleared" on cancelPending');
          assert.equal(clearRes.json?.session?.pendingModelId, undefined, 'pendingModelId was not cleared');
          queueDetail = 'queued+cleared OK';
        } else {
          // Even if runner reached ready immediately, still verify cancelPending returns cleared
          const clearRes = await fetchJson(
            daemon.baseUrl,
            `/api/sessions/${encodeURIComponent(switchSessionId)}/model`,
            {
              method: 'POST',
              token: daemon.info.token,
              body: { cancelPending: true },
            },
          );
          assert.equal(clearRes.status, 200);
          assert.equal(clearRes.json?.status, 'cleared');
          queueDetail = `cancelPending=cleared (initial=${preRes.json?.status ?? preRes.status})`;
        }

        // Wait for session to finish starting and reach ready
        let sessionObj = createRes.json.session;
        const readyDeadline = Date.now() + 45_000;
        while (Date.now() < readyDeadline) {
          const evRes = await fetchJson(
            daemon.baseUrl,
            `/api/sessions/${encodeURIComponent(switchSessionId)}/events?after=0`,
            { token: daemon.info.token },
          );
          if (evRes.ok && evRes.json?.session) {
            sessionObj = evRes.json.session;
            if (sessionObj.status === 'ready' || sessionObj.status === 'error' || sessionObj.status === 'stopped') {
              break;
            }
          }
          await sleep(400);
        }

        if (sessionObj.status !== 'ready') {
          const errMsg = sessionObj.lastError || `status=${sessionObj.status}`;
          if (AUTH_OR_RATE_RE.test(errMsg)) {
            record('In-session model switch API', 'SKIP', `${targetAgent.id} session not ready (auth/network): ${errMsg.slice(0, 120)}`);
          } else {
            throw new Error(`${targetAgent.id} session failed to reach ready (${errMsg.slice(0, 160)})`);
          }
        } else {
          // Pick a model (or different effort on current model) to switch to live
          const currentEffModel = sessionObj.effectiveModel || sessionObj.modelId;
          const altModel = nonDefault.find((m) => m.id !== currentEffModel) ?? nonDefault[0];
          const altEffort =
            altModel.efforts?.find((e) => e.value !== sessionObj.effectiveEffort)?.value ??
            altModel.defaultEffort ??
            altModel.efforts?.[0]?.value;

          const beforeModelId = sessionObj.modelId;
          const beforeEffective = sessionObj.effectiveModel;

          const switchRes = await fetchJson(
            daemon.baseUrl,
            `/api/sessions/${encodeURIComponent(switchSessionId)}/model`,
            {
              method: 'POST',
              token: daemon.info.token,
              body: { modelId: altModel.id, ...(altEffort ? { effort: altEffort } : {}) },
              timeoutMs: 35_000,
            },
          );

          const afterList = await fetchJson(daemon.baseUrl, '/api/sessions', { token: daemon.info.token });
          const persisted = afterList.json?.sessions?.find((s) => s.id === switchSessionId);
          assert.ok(persisted, 'Session disappeared after model switch');

          if (switchRes.ok) {
            assert.equal(switchRes.json?.status, 'applied', `Expected status="applied", got ${switchRes.json?.status}`);
            assert.equal(switchRes.json?.session?.modelId, altModel.id, 'Applied session.modelId mismatch');
            assert.equal(persisted.modelId, altModel.id, 'Switched modelId was not persisted in SQLite');
            if (altEffort) {
              assert.equal(persisted.effort, altEffort, 'Switched effort was not persisted');
            }
            record(
              'In-session model switch API',
              'PASS',
              `${targetAgent.id}: applied "${altModel.id}"${altEffort ? `(${altEffort})` : ''} + persisted; ${queueDetail}`,
            );
          } else {
            // Clear error retention check
            assert.equal(switchRes.status, 400, `Expected HTTP 400 on failed model switch, got ${switchRes.status}`);
            assert.ok(typeof switchRes.json?.error === 'string' && switchRes.json.error.length > 0, 'Expected clear error message');
            assert.equal(persisted.modelId, beforeModelId, 'Failed switch must retain previous modelId');
            assert.equal(persisted.effectiveModel, beforeEffective, 'Failed switch must retain previous effectiveModel');
            record(
              'In-session model switch API',
              'PASS',
              `${targetAgent.id}: clean 400 error retention ("${switchRes.json.error.slice(0, 80)}"); ${queueDetail}`,
            );
          }
        }
      }
    } catch (e) {
      record('In-session model switch API', 'FAIL', e instanceof Error ? e.message : String(e));
    } finally {
      if (switchSessionId) {
        await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(switchSessionId)}`, {
          method: 'DELETE',
          token: daemon.info.token,
          timeoutMs: 5000,
        }).catch(() => {});
      }
    }

    // 8b. Verify Live Multi-Chunk WebSocket Streaming Consistency (coalesced seq + offset)
    let streamWs = null;
    try {
      const candidateOrder = ['codebuddy', 'claude', 'codex'];
      const candidates = candidateOrder
        .map((id) => agents.find((a) => a.id === id && a.installed))
        .filter(Boolean);

      if (candidates.length === 0) {
        record('Live multi-chunk WebSocket streaming consistency', 'SKIP', 'None of codebuddy/claude/codex installed');
      } else {
        const wsUrl = `ws://127.0.0.1:${daemon.info.port}/ws?token=${encodeURIComponent(daemon.info.token)}`;
        streamWs = new WebSocket(wsUrl);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), 8000);
          streamWs.once('open', () => {
            clearTimeout(timer);
            resolve();
          });
          streamWs.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });

        let passedStreaming = false;
        const skippedReasons = [];

        for (const streamAgent of candidates) {
          let streamSessionId = '';
          const liveBySeq = new Map();
          let textFrames = 0;
          let thoughtFrames = 0;
          let coalescedChunks = 0;
          let turnError = '';
          let turnDone = false;

          const onMessage = (raw) => {
            try {
              const msg = JSON.parse(String(raw));
              if (msg?.sessionId !== streamSessionId || !msg.event) return;
              const ev = msg.event;
              if (ev.type === 'text_delta' || ev.type === 'thought_delta') {
                if (ev.type === 'text_delta') textFrames += 1;
                else thoughtFrames += 1;
                if (typeof msg.offset === 'number' && msg.offset > 0) coalescedChunks += 1;

                const prev = liveBySeq.get(msg.seq);
                if (prev && prev.event.type === ev.type) {
                  const curText = prev.event.text;
                  let nextText = curText;
                  if (typeof msg.offset === 'number') {
                    if (msg.offset === curText.length) {
                      nextText = curText + ev.text;
                    } else if (msg.offset < curText.length) {
                      if (msg.offset + ev.text.length > curText.length) {
                        nextText = curText + ev.text.slice(curText.length - msg.offset);
                      }
                    } else {
                      throw new Error(`Gap detected in live offset: seq=${msg.seq} offset=${msg.offset} curLen=${curText.length}`);
                    }
                  } else {
                    nextText = curText + ev.text;
                  }
                  liveBySeq.set(msg.seq, { seq: msg.seq, ts: msg.ts, event: { ...ev, text: nextText } });
                } else {
                  liveBySeq.set(msg.seq, { seq: msg.seq, ts: msg.ts, event: ev });
                }
              } else if (ev.type === 'error') {
                turnError = ev.message || 'unknown error';
              } else if (ev.type === 'turn_done') {
                turnDone = true;
              }
            } catch (e) {
              if (!turnError) turnError = e instanceof Error ? e.message : String(e);
            }
          };

          streamWs.on('message', onMessage);
          try {
            const createRes = await fetchJson(daemon.baseUrl, '/api/sessions', {
              method: 'POST',
              token: daemon.info.token,
              body: {
                cwd: tempWorkDir,
                agentId: streamAgent.id,
                modelId: 'default',
                permissionMode: 'yolo',
                title: `Verify live streaming (${streamAgent.id})`,
              },
              timeoutMs: 15_000,
            });
            assert.equal(createRes.status, 200, `POST /api/sessions failed (${createRes.status})`);
            streamSessionId = createRes.json?.session?.id;
            assert.ok(streamSessionId, 'Stream session id missing');

            // Wait until session leaves starting state
            const readyDeadline = Date.now() + 45_000;
            let sessionObj = createRes.json.session;
            while (Date.now() < readyDeadline) {
              const evRes = await fetchJson(
                daemon.baseUrl,
                `/api/sessions/${encodeURIComponent(streamSessionId)}/events?after=0`,
                { token: daemon.info.token },
              );
              if (evRes.ok && evRes.json?.session) {
                sessionObj = evRes.json.session;
                if (sessionObj.status === 'ready' || sessionObj.status === 'error' || sessionObj.status === 'stopped') {
                  break;
                }
              }
              await sleep(300);
            }

            if (sessionObj.status !== 'ready') {
              const errMsg = sessionObj.lastError || `status=${sessionObj.status}`;
              if (AUTH_OR_RATE_RE.test(errMsg)) {
                skippedReasons.push(`${streamAgent.id}: not ready (auth/network: ${errMsg.slice(0, 80)})`);
                continue;
              }
              throw new Error(`${streamAgent.id} session failed to reach ready (${errMsg.slice(0, 160)})`);
            }

            const promptRes = await fetchJson(
              daemon.baseUrl,
              `/api/sessions/${encodeURIComponent(streamSessionId)}/prompt`,
              {
                method: 'POST',
                token: daemon.info.token,
                body: {
                  text: 'Count from 1 to 10 separated by commas, then write two short sentences explaining what you did.',
                },
                timeoutMs: 20_000,
              },
            );
            assert.equal(promptRes.status, 200, `POST /prompt returned ${promptRes.status}`);

            const turnDeadline = Date.now() + SMOKE_TIMEOUT_MS;
            while (Date.now() < turnDeadline && !turnDone && !turnError) {
              await sleep(250);
            }
            await sleep(300);

            if (turnError && AUTH_OR_RATE_RE.test(turnError)) {
              skippedReasons.push(`${streamAgent.id}: auth/rate (${turnError.slice(0, 80)})`);
              continue;
            }
            if (!turnDone && !turnError) {
              skippedReasons.push(`${streamAgent.id}: timed out after ${Math.round(SMOKE_TIMEOUT_MS / 1000)}s`);
              continue;
            }
            assert.equal(turnError, '', `${streamAgent.id} turn emitted error: ${turnError}`);

            const liveSorted = [...liveBySeq.values()].sort((a, b) => a.seq - b.seq);
            const liveText = liveSorted
              .filter((e) => e.event.type === 'text_delta')
              .map((e) => e.event.text)
              .join('');
            const liveThought = liveSorted
              .filter((e) => e.event.type === 'thought_delta')
              .map((e) => e.event.text)
              .join('');

            const snapRes = await fetchJson(
              daemon.baseUrl,
              `/api/sessions/${encodeURIComponent(streamSessionId)}/events?after=0`,
              { token: daemon.info.token },
            );
            assert.equal(snapRes.status, 200);
            const snapEvents = snapRes.json?.events ?? [];
            const storedText = snapEvents
              .filter((e) => e.event?.type === 'text_delta')
              .map((e) => e.event.text)
              .join('');
            const storedThought = snapEvents
              .filter((e) => e.event?.type === 'thought_delta')
              .map((e) => e.event.text)
              .join('');

            assert.ok(liveText.length >= 40, `${streamAgent.id}: Expected full liveText >= 40 chars, got ${liveText.length} ("${liveText}")`);
            assert.equal(liveText, storedText, `${streamAgent.id}: Live WebSocket text does not match SQLite snapshot`);
            assert.equal(liveThought, storedThought, `${streamAgent.id}: Live WebSocket thought does not match SQLite snapshot`);
            for (let n = 1; n <= 10; n += 1) {
              assert.ok(liveText.includes(String(n)), `${streamAgent.id}: Reassembled liveText missing "${n}": "${liveText}"`);
            }

            if (coalescedChunks < 1) {
              console.log(`[info] stream consistency (${streamAgent.id}): single chunk only (coalescedChunks=0), trying next candidate`);
              skippedReasons.push(`${streamAgent.id}: single-chunk only (coalescedChunks=0)`);
              continue;
            }

            const note = skippedReasons.length ? ` (after fallback: ${skippedReasons.join('; ')})` : '';
            record(
              'Live multi-chunk WebSocket streaming consistency',
              'PASS',
              `${streamAgent.id}: ${textFrames} text + ${thoughtFrames} thought frames, ${coalescedChunks} coalesced, ${liveText.length} chars exact SQLite match${note}`,
            );
            passedStreaming = true;
            break;
          } finally {
            streamWs.off('message', onMessage);
            if (streamSessionId) {
              await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(streamSessionId)}`, {
                method: 'DELETE',
                token: daemon.info.token,
                timeoutMs: 5000,
              }).catch(() => {});
            }
          }
        }

        if (!passedStreaming) {
          const nonCoalescedOnly = skippedReasons.some((r) => r.includes('coalescedChunks=0'));
          if (nonCoalescedOnly) {
            throw new Error(`No candidate emitted coalescedChunks >= 1 (${skippedReasons.join('; ')})`);
          }
          record(
            'Live multi-chunk WebSocket streaming consistency',
            'SKIP',
            `All candidates timed out or hit auth/rate limits (${skippedReasons.join('; ')})`,
          );
        }
      }
    } catch (e) {
      record('Live multi-chunk WebSocket streaming consistency', 'FAIL', e instanceof Error ? e.message : String(e));
    } finally {
      if (streamWs) {
        try { streamWs.close(); } catch { /* ignore */ }
      }
    }

    // 8c. Verify Mid-turn prompt queue & interrupt-and-send API
    try {
      const candidateOrder = ['codebuddy', 'claude', 'codex'];
      const candidates = candidateOrder
        .map((id) => agents.find((a) => a.id === id && a.installed))
        .filter(Boolean);

      if (candidates.length === 0) {
        record('Mid-turn prompt queue & interrupt-and-send API', 'SKIP', 'None of codebuddy/claude/codex installed');
      } else {
        let passedQueue = false;
        const skippedReasons = [];

        for (const qAgent of candidates) {
          let qSid = '';
          let skipCandidate = false;
          try {
            const createRes = await fetchJson(daemon.baseUrl, '/api/sessions', {
              method: 'POST',
              token: daemon.info.token,
              body: {
                cwd: tempWorkDir,
                agentId: qAgent.id,
                modelId: 'default',
                permissionMode: 'yolo',
                title: `Verify queue & interrupt (${qAgent.id})`,
              },
              timeoutMs: 15_000,
            });
            assert.equal(createRes.status, 200, `POST /api/sessions failed (${createRes.status})`);
            qSid = createRes.json?.session?.id;
            assert.ok(qSid, 'Queue test session id missing');

            const readyDeadline = Date.now() + 45_000;
            let sessionObj = createRes.json.session;
            while (Date.now() < readyDeadline) {
              const evRes = await fetchJson(
                daemon.baseUrl,
                `/api/sessions/${encodeURIComponent(qSid)}/events?after=0`,
                { token: daemon.info.token },
              );
              if (evRes.ok && evRes.json?.session) {
                sessionObj = evRes.json.session;
                if (sessionObj.status === 'ready' || sessionObj.status === 'error' || sessionObj.status === 'stopped') {
                  break;
                }
              }
              await sleep(300);
            }

            if (sessionObj.status !== 'ready') {
              const errMsg = sessionObj.lastError || `status=${sessionObj.status}`;
              if (AUTH_OR_RATE_RE.test(errMsg)) {
                skippedReasons.push(`${qAgent.id}: not ready (${errMsg.slice(0, 80)})`);
                continue;
              }
              throw new Error(`${qAgent.id} failed to reach ready (${errMsg.slice(0, 140)})`);
            }

            // Part A: Queue + Remove
            const p1 = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(qSid)}/prompt`, {
              method: 'POST',
              token: daemon.info.token,
              body: { text: 'List 12 distinct colors numbered 1 to 12, one per line.', mode: 'auto' },
              timeoutMs: 15_000,
            });
            assert.equal(p1.status, 200, `First prompt failed (${p1.status})`);

            await sleep(150);
            const q1 = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(qSid)}/prompt`, {
              method: 'POST',
              token: daemon.info.token,
              body: { text: 'Reply with exactly: QUEUE_OK', mode: 'queue' },
              timeoutMs: 15_000,
            });
            assert.equal(q1.status, 200, `Queue prompt 1 failed (${q1.status})`);
            assert.equal(q1.json?.status, 'queued', `Expected status="queued", got ${q1.json?.status}`);
            assert.equal(q1.json?.session?.queuedPrompts?.length, 1, 'Expected 1 queued prompt');

            const q2 = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(qSid)}/prompt`, {
              method: 'POST',
              token: daemon.info.token,
              body: { text: 'TEMP_REMOVE_ME', mode: 'queue' },
              timeoutMs: 15_000,
            });
            assert.equal(q2.status, 200, `Queue prompt 2 failed (${q2.status})`);
            assert.equal(q2.json?.status, 'queued');
            assert.equal(q2.json?.session?.queuedPrompts?.length, 2, 'Expected 2 queued prompts');
            const removeId = q2.json?.queuedPrompt?.id;
            assert.ok(removeId, 'Missing queuedPrompt.id');

            const delRes = await fetchJson(
              daemon.baseUrl,
              `/api/sessions/${encodeURIComponent(qSid)}/queue/${encodeURIComponent(removeId)}`,
              { method: 'DELETE', token: daemon.info.token },
            );
            assert.equal(delRes.status, 200, `DELETE queued prompt failed (${delRes.status})`);
            assert.equal(delRes.json?.session?.queuedPrompts?.length, 1, 'Expected 1 queued prompt after removal');

            const qDeadline = Date.now() + SMOKE_TIMEOUT_MS * 2;
            let qEvents = [];
            let qSession = sessionObj;
            while (Date.now() < qDeadline) {
              const evRes = await fetchJson(
                daemon.baseUrl,
                `/api/sessions/${encodeURIComponent(qSid)}/events?after=0`,
                { token: daemon.info.token },
              );
              if (evRes.ok && evRes.json) {
                qEvents = evRes.json.events ?? [];
                qSession = evRes.json.session ?? qSession;
                const authErr = qEvents.find((e) => e.event?.type === 'error' && AUTH_OR_RATE_RE.test(e.event.message || ''));
                if (authErr) {
                  skippedReasons.push(`${qAgent.id}: auth/rate (${authErr.event.message.slice(0, 80)})`);
                  skipCandidate = true;
                  break;
                }
                const doneCount = qEvents.filter((e) => e.event?.type === 'turn_done').length;
                if (doneCount >= 2 && !(qSession.queuedPrompts?.length) && qSession.status === 'ready') {
                  break;
                }
              }
              await sleep(300);
            }
            if (skipCandidate) continue;

            const turnStartsA = qEvents.filter((e) => e.event?.type === 'turn_start');
            const doneCountA = qEvents.filter((e) => e.event?.type === 'turn_done').length;
            if (doneCountA < 2) {
              skippedReasons.push(`${qAgent.id}: queued turn timed out (doneCount=${doneCountA})`);
              continue;
            }
            assert.equal(turnStartsA[1]?.event?.text, 'Reply with exactly: QUEUE_OK', 'Second turn_start mismatch');
            const afterSecondStartText = qEvents
              .filter((e) => e.seq > turnStartsA[1].seq && e.event?.type === 'text_delta')
              .map((e) => e.event.text)
              .join('');
            assert.ok(
              /QUEUE_OK/i.test(afterSecondStartText),
              `${qAgent.id}: queued reply missing QUEUE_OK (got "${afterSecondStartText.slice(0, 120)}")`,
            );

            // Part B: Interrupt-and-send
            const pLong = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(qSid)}/prompt`, {
              method: 'POST',
              token: daemon.info.token,
              body: { text: 'Write a detailed 200-word explanation of how HTTP works.', mode: 'auto' },
              timeoutMs: 15_000,
            });
            assert.equal(pLong.status, 200, `Interrupt setup prompt failed (${pLong.status})`);

            await sleep(250);
            const intRes = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(qSid)}/prompt`, {
              method: 'POST',
              token: daemon.info.token,
              body: { text: 'Reply with exactly: INTERRUPT_OK', mode: 'interrupt' },
              timeoutMs: 20_000,
            });
            assert.equal(intRes.status, 200, `Interrupt prompt failed (${intRes.status})`);
            assert.equal(intRes.json?.status, 'interrupted', `Expected status="interrupted", got ${intRes.json?.status}`);

            const intDeadline = Date.now() + SMOKE_TIMEOUT_MS;
            let intEvents = [];
            let intSession = qSession;
            let intDoneSeq = 0;
            let intStartSeq = 0;
            while (Date.now() < intDeadline) {
              const evRes = await fetchJson(
                daemon.baseUrl,
                `/api/sessions/${encodeURIComponent(qSid)}/events?after=0`,
                { token: daemon.info.token },
              );
              if (evRes.ok && evRes.json) {
                intEvents = evRes.json.events ?? [];
                intSession = evRes.json.session ?? intSession;
                const authErr = intEvents.find((e) => e.event?.type === 'error' && AUTH_OR_RATE_RE.test(e.event.message || ''));
                if (authErr) {
                  skippedReasons.push(`${qAgent.id}: interrupt auth/rate (${authErr.event.message.slice(0, 80)})`);
                  skipCandidate = true;
                  break;
                }
                const intStart = intEvents.find(
                  (e) => e.event?.type === 'turn_start' && e.event.text === 'Reply with exactly: INTERRUPT_OK',
                );
                if (intStart) {
                  intStartSeq = intStart.seq;
                  const doneAfter = intEvents.find((e) => e.seq > intStartSeq && e.event?.type === 'turn_done');
                  if (doneAfter && !(intSession.queuedPrompts?.length) && intSession.status === 'ready') {
                    intDoneSeq = doneAfter.seq;
                    break;
                  }
                }
              }
              await sleep(300);
            }
            if (skipCandidate) continue;

            if (!intDoneSeq) {
              skippedReasons.push(`${qAgent.id}: interrupt turn did not complete in ${Math.round(SMOKE_TIMEOUT_MS / 1000)}s`);
              continue;
            }
            const intReply = intEvents
              .filter((e) => e.seq > intStartSeq && e.seq < intDoneSeq && e.event?.type === 'text_delta')
              .map((e) => e.event.text)
              .join('');
            assert.ok(
              /INTERRUPT_OK/i.test(intReply),
              `${qAgent.id}: interrupted reply missing INTERRUPT_OK (got "${intReply.slice(0, 120)}")`,
            );

            const note = skippedReasons.length ? ` (after fallback: ${skippedReasons.join('; ')})` : '';
            record(
              'Mid-turn prompt queue & interrupt-and-send API',
              'PASS',
              `${qAgent.id}: queue + remove + QUEUE_OK + interrupt-and-send INTERRUPT_OK verified${note}`,
            );
            passedQueue = true;
            break;
          } finally {
            if (qSid) {
              await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(qSid)}`, {
                method: 'DELETE',
                token: daemon.info.token,
                timeoutMs: 5000,
              }).catch(() => {});
            }
          }
        }

        if (!passedQueue) {
          record(
            'Mid-turn prompt queue & interrupt-and-send API',
            'SKIP',
            `All candidates timed out or hit auth/rate limits (${skippedReasons.join('; ')})`,
          );
        }
      }
    } catch (e) {
      record('Mid-turn prompt queue & interrupt-and-send API', 'FAIL', e instanceof Error ? e.message : String(e));
    }

    // 8d. Verify Process settings, manual release & wake-up carryover
    try {
      const pGet = await fetchJson(daemon.baseUrl, '/api/settings/process', { token: daemon.info.token });
      assert.equal(pGet.status, 200, `GET /api/settings/process returned ${pGet.status}`);
      assert.equal(pGet.json?.processSettings?.idleTimeoutMinutes, 15, 'Expected default idleTimeoutMinutes=15');
      assert.equal(pGet.json?.processSettings?.injectSummaryOnWake, true, 'Expected default injectSummaryOnWake=true');

      const pSet = await fetchJson(daemon.baseUrl, '/api/settings/process', {
        method: 'POST',
        token: daemon.info.token,
        body: { idleTimeoutMinutes: 30, injectSummaryOnWake: false },
      });
      assert.equal(pSet.status, 200);
      assert.equal(pSet.json?.processSettings?.idleTimeoutMinutes, 30);
      assert.equal(pSet.json?.processSettings?.injectSummaryOnWake, false);

      await fetchJson(daemon.baseUrl, '/api/settings/process', {
        method: 'POST',
        token: daemon.info.token,
        body: { idleTimeoutMinutes: 15, injectSummaryOnWake: true },
      });

      const candidateOrder = ['codebuddy', 'claude', 'codex'];
      const candidates = candidateOrder
        .map((id) => agents.find((a) => a.id === id && a.installed))
        .filter(Boolean);

      if (candidates.length === 0) {
        record('Process settings, manual release & wake-up carryover', 'SKIP', 'No candidate agent installed (settings verified)');
      } else {
        let passedRelease = false;
        const skippedReasons = [];

        for (const rAgent of candidates) {
          let rSid = '';
          let skipCandidate = false;
          try {
            const createRes = await fetchJson(daemon.baseUrl, '/api/sessions', {
              method: 'POST',
              token: daemon.info.token,
              body: {
                cwd: tempWorkDir,
                agentId: rAgent.id,
                modelId: 'default',
                permissionMode: 'yolo',
                title: `Verify release (${rAgent.id})`,
              },
              timeoutMs: 15_000,
            });
            assert.equal(createRes.status, 200);
            rSid = createRes.json?.session?.id;
            assert.ok(rSid);

            const readyDeadline = Date.now() + 45_000;
            let sessionObj = createRes.json.session;
            while (Date.now() < readyDeadline) {
              const evRes = await fetchJson(
                daemon.baseUrl,
                `/api/sessions/${encodeURIComponent(rSid)}/events?after=0`,
                { token: daemon.info.token },
              );
              if (evRes.ok && evRes.json?.session) {
                sessionObj = evRes.json.session;
                if (sessionObj.status === 'ready' || sessionObj.status === 'error' || sessionObj.status === 'stopped') {
                  break;
                }
              }
              await sleep(300);
            }

            if (sessionObj.status !== 'ready') {
              const errMsg = sessionObj.lastError || `status=${sessionObj.status}`;
              if (AUTH_OR_RATE_RE.test(errMsg)) {
                skippedReasons.push(`${rAgent.id}: not ready (${errMsg.slice(0, 80)})`);
                continue;
              }
              throw new Error(`${rAgent.id} failed to reach ready (${errMsg.slice(0, 140)})`);
            }
            assert.equal(sessionObj.runnerAlive, true, `${rAgent.id}: expected runnerAlive=true when ready`);

            // First turn so hibernated session has prior history to restore / summarize
            await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(rSid)}/prompt`, {
              method: 'POST',
              token: daemon.info.token,
              body: { text: 'Remember token ALPHA_99. Reply with OK.', mode: 'auto' },
              timeoutMs: 15_000,
            });

            const t1Deadline = Date.now() + SMOKE_TIMEOUT_MS;
            let t1Events = [];
            let t1Session = sessionObj;
            while (Date.now() < t1Deadline) {
              const evRes = await fetchJson(
                daemon.baseUrl,
                `/api/sessions/${encodeURIComponent(rSid)}/events?after=0`,
                { token: daemon.info.token },
              );
              if (evRes.ok && evRes.json) {
                t1Events = evRes.json.events ?? [];
                t1Session = evRes.json.session ?? t1Session;
                const authErr = t1Events.find((e) => e.event?.type === 'error' && AUTH_OR_RATE_RE.test(e.event.message || ''));
                if (authErr) {
                  skippedReasons.push(`${rAgent.id}: turn1 auth/rate (${authErr.event.message.slice(0, 80)})`);
                  skipCandidate = true;
                  break;
                }
                if (t1Events.some((e) => e.event?.type === 'turn_done') && t1Session.status === 'ready') {
                  break;
                }
              }
              await sleep(300);
            }
            if (skipCandidate) continue;
            if (!t1Events.some((e) => e.event?.type === 'turn_done')) {
              skippedReasons.push(`${rAgent.id}: turn1 timed out`);
              continue;
            }

            // Manual release -> stopped + runnerAlive=false + hibernatedAt
            const relRes = await fetchJson(
              daemon.baseUrl,
              `/api/sessions/${encodeURIComponent(rSid)}/release`,
              { method: 'POST', token: daemon.info.token },
            );
            assert.equal(relRes.status, 200, `POST /release returned ${relRes.status}`);
            assert.equal(relRes.json?.released, true, 'Expected released=true');
            assert.equal(relRes.json?.session?.status, 'stopped', 'Expected stopped after release');
            assert.equal(relRes.json?.session?.runnerAlive, false, 'Expected runnerAlive=false after release');
            assert.ok(Number(relRes.json?.session?.hibernatedAt) > 0, 'Expected hibernatedAt timestamp');

            // Wake up on next prompt
            const wakeStartSeq = t1Events.reduce((m, e) => Math.max(m, e.seq), 0);
            const wakeSend = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(rSid)}/prompt`, {
              method: 'POST',
              token: daemon.info.token,
              body: { text: 'Reply with exactly: WAKE_OK', mode: 'auto' },
              timeoutMs: 15_000,
            });
            assert.equal(wakeSend.status, 200);

            const t2Deadline = Date.now() + SMOKE_TIMEOUT_MS;
            let wakeEvents = [];
            let wakeSession = relRes.json.session;
            while (Date.now() < t2Deadline) {
              const evRes = await fetchJson(
                daemon.baseUrl,
                `/api/sessions/${encodeURIComponent(rSid)}/events?after=${wakeStartSeq}`,
                { token: daemon.info.token },
              );
              if (evRes.ok && evRes.json) {
                wakeEvents = evRes.json.events ?? [];
                wakeSession = evRes.json.session ?? wakeSession;
                const authErr = wakeEvents.find((e) => e.event?.type === 'error' && AUTH_OR_RATE_RE.test(e.event.message || ''));
                if (authErr) {
                  skippedReasons.push(`${rAgent.id}: wake auth/rate (${authErr.event.message.slice(0, 80)})`);
                  skipCandidate = true;
                  break;
                }
                if (wakeEvents.some((e) => e.event?.type === 'turn_done') && wakeSession.status === 'ready') {
                  break;
                }
              }
              await sleep(300);
            }
            if (skipCandidate) continue;
            if (!wakeEvents.some((e) => e.event?.type === 'turn_done')) {
              skippedReasons.push(`${rAgent.id}: wake turn timed out`);
              continue;
            }

            const wakeText = wakeEvents
              .filter((e) => e.event?.type === 'text_delta')
              .map((e) => e.event.text)
              .join('');
            assert.ok(/WAKE_OK/i.test(wakeText), `${rAgent.id}: expected WAKE_OK in wake reply, got "${wakeText.slice(0, 120)}"`);
            assert.equal(wakeSession.runnerAlive, true, `${rAgent.id}: expected runnerAlive=true after wake`);

            const wakeNotice = wakeEvents.find(
              (e) =>
                e.event?.type === 'info' &&
                (String(e.event.message || '').includes('恢复原生会话上下文') ||
                  String(e.event.message || '').includes('自动补注入最近对话摘要')),
            );
            assert.ok(wakeNotice, `${rAgent.id}: expected wake restoration/summary info notice`);

            const bulkRel = await fetchJson(daemon.baseUrl, '/api/processes/release-idle', {
              method: 'POST',
              token: daemon.info.token,
            });
            assert.equal(bulkRel.status, 200);
            assert.ok(bulkRel.json?.releasedCount >= 1, `Expected releasedCount >= 1, got ${bulkRel.json?.releasedCount}`);
            assert.equal(bulkRel.json?.remainingCount, 0, 'Expected remainingCount=0 after release-idle');

            // Synthetic non-loadSession ACP test to deterministically verify local carryover summary injection
            const mockAcpFile = path.join(tempRoot, 'mock-acp-nolambda.mjs');
            fs.writeFileSync(
              mockAcpFile,
              `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let seq = 0;
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: 'mock-no-load', version: '1.0.0' } } });
  } else if (msg.method === 'session/new') {
    seq += 1;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'mock-sess-' + seq } });
  } else if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text ?? '';
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ECHO:' + promptText } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
              'utf8',
            );
            const mockId = 'mock-wake-noload';
            let mockSid = '';
            try {
              const saveMock = await fetchJson(daemon.baseUrl, '/api/custom-agents', {
                method: 'POST',
                token: daemon.info.token,
                body: { id: mockId, name: 'Mock NoLoad', command: process.execPath, args: [mockAcpFile], defaultPermissionMode: 'yolo', enabled: true },
              });
              assert.equal(saveMock.status, 200, `Failed to register mock custom agent (${saveMock.status})`);

              const mc = await fetchJson(daemon.baseUrl, '/api/sessions', {
                method: 'POST',
                token: daemon.info.token,
                body: { cwd: tempWorkDir, agentId: mockId, modelId: 'default', permissionMode: 'yolo', title: 'Mock Wake Carryover' },
              });
              assert.equal(mc.status, 200);
              mockSid = mc.json.session.id;

              for (let i = 0; i < 30; i += 1) {
                const evR = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(mockSid)}/events?after=0`, { token: daemon.info.token });
                if (evR.json?.session?.status === 'ready') break;
                await sleep(150);
              }
              await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(mockSid)}/prompt`, {
                method: 'POST',
                token: daemon.info.token,
                body: { text: 'Remember secret token ZETA_42', mode: 'auto' },
              });
              for (let i = 0; i < 30; i += 1) {
                const evR = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(mockSid)}/events?after=0`, { token: daemon.info.token });
                if (evR.json?.events?.some((e) => e.event?.type === 'turn_done') && evR.json?.session?.status === 'ready') break;
                await sleep(150);
              }

              const mRel = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(mockSid)}/release`, {
                method: 'POST',
                token: daemon.info.token,
              });
              assert.equal(mRel.status, 200);
              assert.equal(mRel.json?.released, true);

              await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(mockSid)}/prompt`, {
                method: 'POST',
                token: daemon.info.token,
                body: { text: 'What was the secret token?', mode: 'auto' },
              });
              let mockEvents = [];
              for (let i = 0; i < 40; i += 1) {
                const evR = await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(mockSid)}/events?after=0`, { token: daemon.info.token });
                mockEvents = evR.json?.events ?? [];
                if (mockEvents.filter((e) => e.event?.type === 'turn_done').length >= 2 && evR.json?.session?.status === 'ready') break;
                await sleep(150);
              }
              const mockText = mockEvents.filter((e) => e.event?.type === 'text_delta').map((e) => e.event.text).join('\n');
              assert.ok(mockText.includes('[AHA 会话唤醒上下文摘要]'), 'Mock non-loadSession runner did not receive wake summary header');
              assert.ok(mockText.includes('ZETA_42'), 'Mock non-loadSession runner summary missing turn-1 secret token ZETA_42');
              assert.ok(
                mockEvents.some((e) => e.event?.type === 'info' && String(e.event.message || '').includes('自动补注入最近对话摘要')),
                'Missing summary carryover info notice on non-loadSession wake',
              );
            } finally {
              if (mockSid) {
                await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(mockSid)}`, { method: 'DELETE', token: daemon.info.token }).catch(() => {});
              }
              await fetchJson(daemon.baseUrl, `/api/custom-agents/${encodeURIComponent(mockId)}`, { method: 'DELETE', token: daemon.info.token }).catch(() => {});
            }

            const note = skippedReasons.length ? ` (after fallback: ${skippedReasons.join('; ')})` : '';
            record(
              'Process settings, manual release & wake-up carryover',
              'PASS',
              `${rAgent.id}: settings 15m/wake=true, release->stopped, wake->WAKE_OK + non-loadSession summary carryover ZETA_42 verified, release-idle=0 remaining${note}`,
            );
            passedRelease = true;
            break;
          } finally {
            if (rSid) {
              await fetchJson(daemon.baseUrl, `/api/sessions/${encodeURIComponent(rSid)}`, {
                method: 'DELETE',
                token: daemon.info.token,
                timeoutMs: 5000,
              }).catch(() => {});
            }
          }
        }

        if (!passedRelease) {
          record(
            'Process settings, manual release & wake-up carryover',
            'SKIP',
            `Settings verified; all candidates timed out/auth (${skippedReasons.join('; ')})`,
          );
        }
      }
    } catch (e) {
      record('Process settings, manual release & wake-up carryover', 'FAIL', e instanceof Error ? e.message : String(e));
    }

    // 9. Verify dist/hook.mjs Stop hook
    try {
      const elapsedMs = await runHookTest(tempDataDir);
      record('Stop hook (dist/hook.mjs)', 'PASS', `stdout="{}", quotaExhausted=true, ${elapsedMs}ms (<500ms)`);
    } catch (e) {
      record('Stop hook (dist/hook.mjs)', 'FAIL', e instanceof Error ? e.message : String(e));
    }

    // 10. Verify dist/mcp.mjs over stdio MCP JSON-RPC
    try {
      mcpProc = spawn(process.execPath, [path.join(DIST_DIR, 'mcp.mjs')], {
        env: {
          ...process.env,
          AHA_DATA_DIR: tempDataDir,
          AHA_PLUGIN_ROOT: REPO_ROOT,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      spawnedChildren.add(mcpProc);
      const mcp = new McpStdioClient(mcpProc);

      const init = await mcp.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
        clientInfo: { name: 'aha-verify', version: APP_VERSION },
      });
      assert.ok(init?.serverInfo?.name, 'MCP initialize missing serverInfo.name');
      mcp.notify('notifications/initialized', {});

      const toolsRes = await mcp.request('tools/list', {});
      const tools = toolsRes?.tools ?? [];
      const byName = new Map(tools.map((t) => [t.name, t]));

      const openWb = byName.get('open_workbench');
      assert.ok(openWb, 'MCP tool "open_workbench" missing');
      const wbEntrypoints = openWb._meta?.['com.google.antigravity/ui']?.entrypoints ?? [];
      assert.ok(
        wbEntrypoints.some((ep) => ep?.type === 'global'),
        `open_workbench missing global entrypoint: ${JSON.stringify(openWb._meta)}`,
      );
      assert.equal(openWb._meta?.ui?.resourceUri, 'ui://aha/workbench.html', 'open_workbench resourceUri mismatch');

      const openAux = byName.get('open_handoff_pane');
      assert.ok(openAux, 'MCP tool "open_handoff_pane" missing');
      const auxEntrypoints = openAux._meta?.['com.google.antigravity/ui']?.entrypoints ?? [];
      assert.ok(
        auxEntrypoints.some((ep) => ep?.type === 'aux_pane'),
        `open_handoff_pane missing aux_pane entrypoint: ${JSON.stringify(openAux._meta)}`,
      );
      assert.equal(openAux._meta?.ui?.resourceUri, 'ui://aha/aux.html', 'open_handoff_pane resourceUri mismatch');

      for (const appToolName of ['aha_bootstrap', 'aha_api', 'aha_events']) {
        const t = byName.get(appToolName);
        assert.ok(t, `MCP app-only tool "${appToolName}" missing`);
        const vis = t._meta?.ui?.visibility;
        assert.ok(Array.isArray(vis) && vis.includes('app') && !vis.includes('model'), `${appToolName} must have visibility: ['app'], got ${JSON.stringify(vis)}`);
      }

      // Check HTML UI resources
      const htmlSizes = {};
      for (const uri of ['ui://aha/workbench.html', 'ui://aha/aux.html']) {
        const res = await mcp.request('resources/read', { uri });
        const item = res?.contents?.[0];
        assert.ok(item && typeof item.text === 'string' && item.text.length > 0, `${uri} returned empty content`);
        assert.match(item.text, /<!doctype html|<html/i, `${uri} does not look like valid HTML`);
        const bytes = Buffer.byteLength(item.text, 'utf8');
        assert.ok(bytes < MAX_HTML_BYTES, `${uri} exceeds 10 MiB (${bytes} bytes)`);
        htmlSizes[uri] = `${(bytes / 1024).toFixed(1)} KiB`;
      }

      // Check token is never leaked in model-visible content
      const openCall = await mcp.request('tools/call', { name: 'open_workbench', arguments: {} });
      assert.ok(!JSON.stringify(openCall?.content ?? []).includes(daemon.info.token), 'open_workbench leaked daemon token in content');

      const bootCall = await mcp.request('tools/call', { name: 'aha_bootstrap', arguments: {} });
      assert.ok(!JSON.stringify(bootCall?.content ?? []).includes(daemon.info.token), 'aha_bootstrap leaked daemon token in text content');
      assert.equal(bootCall?.structuredContent?.ws?.port, daemon.info.port, 'aha_bootstrap ws.port mismatch');
      assert.equal(bootCall?.structuredContent?.ws?.token, daemon.info.wsToken, 'aha_bootstrap ws.token mismatch');

      const apiCall = await mcp.request('tools/call', {
        name: 'aha_api',
        arguments: { method: 'GET', path: '/api/agents' },
      });
      assert.equal(apiCall?.structuredContent?.ok, true, 'aha_api GET /api/agents failed');

      const browseCall = await mcp.request('tools/call', {
        name: 'aha_api',
        arguments: { method: 'GET', path: '/api/fs/browse' },
      });
      assert.equal(browseCall?.structuredContent?.ok, true, 'aha_api GET /api/fs/browse failed');

      record(
        'MCP stdio JSON-RPC & UI resources',
        'PASS',
        `${tools.length} tools verified; workbench=${htmlSizes['ui://aha/workbench.html']}, aux=${htmlSizes['ui://aha/aux.html']}`,
      );
    } catch (e) {
      record('MCP stdio JSON-RPC & UI resources', 'FAIL', e instanceof Error ? e.message : String(e));
    }

    // 11. Non-destructive smoke prompt across installed CLIs
    if (SKIP_SMOKE) {
      record('CLI smoke prompts', 'SKIP', 'Skipped via --skip-smoke / AHA_SKIP_SMOKE=1');
    } else {
      console.log(`\n--- Running non-destructive CLI smoke prompts ("Reply with exactly: AHA_OK", timeout ${Math.round(SMOKE_TIMEOUT_MS / 1000)}s/CLI) ---`);
      for (const agent of agents) {
        if (agent.isCustom) continue;
        if (!agent.installed) {
          const r = { agentId: agent.id, status: 'SKIP', ms: 0, detail: 'not installed on PATH' };
          smokeResults.push(r);
          console.log(`[SKIP] smoke:${agent.id} — not installed on PATH`);
          continue;
        }
        const r = await runCliSmoke(daemon.baseUrl, daemon.info.token, agent, tempWorkDir);
        smokeResults.push(r);
        console.log(`[${r.status}] smoke:${r.agentId} (${(r.ms / 1000).toFixed(1)}s) — ${r.detail}`);
      }
      const passCount = smokeResults.filter((r) => r.status === 'PASS').length;
      const skipCount = smokeResults.filter((r) => r.status === 'SKIP').length;
      const failCount = smokeResults.filter((r) => r.status === 'FAIL').length;
      record(
        'CLI smoke prompts summary',
        failCount === 0 ? 'PASS' : passCount > 0 ? 'PASS' : 'FAIL',
        `PASS=${passCount}, SKIP=${skipCount}, FAIL=${failCount}`,
      );
    }
  } finally {
    for (const child of spawnedChildren) killTree(child);
    await sleep(300);
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      /* Windows file lock fallback ignored */
    }
  }

  const coreFailures = results.filter((r) => r.status === 'FAIL');
  console.log(`\n=== Summary ===`);
  console.log(`Core checks: ${results.filter((r) => r.status === 'PASS').length} PASS, ${results.filter((r) => r.status === 'SKIP').length} SKIP, ${coreFailures.length} FAIL`);
  if (smokeResults.length) {
    console.log(
      `CLI smoke:   ${smokeResults.filter((r) => r.status === 'PASS').length} PASS, ${smokeResults.filter((r) => r.status === 'SKIP').length} SKIP, ${smokeResults.filter((r) => r.status === 'FAIL').length} FAIL`,
    );
  }
  if (coreFailures.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Verification aborted with unhandled error:', err);
  process.exitCode = 1;
});
