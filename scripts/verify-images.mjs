import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-images-'));
process.env.AHA_DATA_DIR = path.join(temp, 'data');
fs.mkdirSync(process.env.AHA_DATA_DIR, { recursive: true });
const bundle = path.join(temp, 'modules.mjs');
await build({
  stdin: {
    contents: `
export { Store } from './packages/daemon/db.ts';
export { Discovery } from './packages/daemon/discovery.ts';
export { SessionManager } from './packages/daemon/sessions.ts';
export { TaskScheduler } from './packages/daemon/task-scheduler.ts';
export { startDaemonServer } from './packages/daemon/server.ts';
export { ClaudeRunner } from './packages/daemon/runners/claude-runner.ts';
export { launchFor } from './packages/daemon/win-proc.ts';
export { IMAGE_CHUNK_BYTES } from './packages/shared/types.ts';
`,
    resolveDir: root,
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: bundle,
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
const { Store, Discovery, SessionManager, TaskScheduler, startDaemonServer, ClaudeRunner, launchFor, IMAGE_CHUNK_BYTES } = await import(pathToFileURL(bundle).href);
const mockFile = path.join(temp, 'mock-agent.mjs');
fs.writeFileSync(mockFile, `
import readline from 'node:readline';
import crypto from 'node:crypto';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
let held;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const result = (value) => send({ jsonrpc: '2.0', id: message.id, result: value });
  if (message.method === 'initialize') {
    const initialized = { protocolVersion: 1, agentCapabilities: { loadSession: !process.argv.includes('--no-load'), promptCapabilities: { image: !process.argv.includes('--no-images') } } };
    if (process.argv.includes('--slow-init')) setTimeout(() => result(initialized), 400);
    else result(initialized);
  } else if (message.method === 'session/new' || message.method === 'session/load') {
    result({ sessionId: message.params.sessionId || 'image-session', models: { currentModelId: 'test-model', availableModels: [{ modelId: 'test-model', name: 'Test' }] } });
  } else if (message.method === 'session/set_model' || message.method === 'session/set_config_option') {
    result({});
  } else if (message.method === 'session/cancel') {
    if (held) { send({ jsonrpc: '2.0', id: held.id, result: { stopReason: 'cancelled' } }); held = undefined; }
  } else if (message.method === 'session/prompt') {
    const text = message.params.prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\\n');
    if (text === 'HOLD') { held = message; return; }
    if (text === 'REJECT') { send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Selected model rejects images' } }); return; }
    const images = message.params.prompt.filter((block) => block.type === 'image');
    const report = JSON.stringify({ text, images: images.map((block) => ({ mimeType: block.mimeType, hash: crypto.createHash('sha256').update(Buffer.from(block.data, 'base64')).digest('hex') })) });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: report } } } });
    result({ stopReason: 'end_turn' });
  } else if (message.type === 'user') {
    const report = JSON.stringify(message.message.content);
    send({ type: 'assistant', message: { content: [{ type: 'text', text: report }] } });
    send({ type: 'result', subtype: 'success' });
  }
});
`, 'utf8');

let store;
let discovery;
let sessions;
let handle;
let claude;
const updater = { getStatus: () => ({ currentVersion: '0.3.4', updateAvailable: false }), dispose() {} };

async function start() {
  store = new Store(path.join(process.env.AHA_DATA_DIR, 'aha.db'));
  store.claimScheduler();
  discovery = new Discovery(store);
  sessions = new SessionManager(store, discovery);
  const tasks = new TaskScheduler(store, sessions, discovery);
  handle = await startDaemonServer({ store, discovery, sessions, updater, tasks });
}

async function request(method, apiPath, body, expected = 200) {
  const response = await fetch(`http://127.0.0.1:${handle.info.port}${apiPath}`, {
    method,
    headers: { Authorization: `Bearer ${handle.info.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json();
  assert.equal(response.status, expected, `${method} ${apiPath}: ${JSON.stringify(result)}`);
  return result;
}

async function waitFor(sessionId, predicate) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const result = await request('GET', `/api/sessions/${sessionId}/events`);
    if (predicate(result)) return result;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Session ${sessionId} did not settle`);
}

function finished(count) {
  return (result) => result.session.status === 'ready' && result.events.filter((item) => item.event.type === 'turn_done').length >= count;
}

function reports(events) {
  return events.filter((item) => item.event.type === 'text_delta').map((item) => JSON.parse(item.event.text));
}

async function upload(bytes, name = '截图 空格.png') {
  const { attachment } = await request('POST', '/api/attachments', { name, mimeType: 'image/png', size: bytes.length });
  for (let offset = 0; offset < bytes.length; offset += IMAGE_CHUNK_BYTES) {
    const chunk = { offset, data: bytes.subarray(offset, offset + IMAGE_CHUNK_BYTES).toString('base64') };
    await request('PUT', `/api/attachments/${attachment.id}/chunks`, chunk);
    await request('PUT', `/api/attachments/${attachment.id}/chunks`, chunk);
  }
  const preview = `data:image/png;base64,${tinyImage.toString('base64')}`;
  await request('POST', `/api/attachments/${attachment.id}/complete`, { preview });
  await request('POST', `/api/attachments/${attachment.id}/complete`, { preview });
  return attachment;
}

const tinyImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN3cAAAAASUVORK5CYII=', 'base64');
const bytes = Buffer.concat([tinyImage, crypto.randomBytes(4 * 1024 * 1024 + 123)]);
const hash = crypto.createHash('sha256').update(bytes).digest('hex');

try {
  await start();
  const attachment = await upload(bytes);
  const small = await upload(tinyImage, 'small.png');
  const downloaded = [];
  let offset = 0;
  while (offset < attachment.size) {
    const chunk = await request('GET', `/api/attachments/${attachment.id}?offset=${offset}`);
    downloaded.push(Buffer.from(chunk.data, 'base64'));
    assert.ok(chunk.offset > offset);
    offset = chunk.offset;
  }
  assert.equal(crypto.createHash('sha256').update(Buffer.concat(downloaded)).digest('hex'), hash);
  await request('POST', '/api/attachments', { name: 'bad.svg', mimeType: 'image/svg+xml', size: 10 }, 400);
  await request('POST', '/api/attachments', { mimeType: 'image/png', size: 11 * 1024 * 1024 }, 400);
  const malformed = await request('POST', '/api/attachments', { name: 'invalid.png', mimeType: 'image/png', size: 5 });
  await request('POST', `/api/attachments/${malformed.attachment.id}/complete`, { preview: `data:image/png;base64,${tinyImage.toString('base64')}` }, 400);
  await request('PUT', `/api/attachments/${malformed.attachment.id}/chunks`, { offset: 1, data: Buffer.from('test').toString('base64') }, 409);
  await request('PUT', `/api/attachments/${malformed.attachment.id}/chunks`, { offset: 0, data: Buffer.from('hello').toString('base64') });
  await request('POST', `/api/attachments/${malformed.attachment.id}/complete`, { preview: `data:image/png;base64,${tinyImage.toString('base64')}` }, 400);
  await request('GET', '/api/attachments/invalid', undefined, 400);
  const ids = [attachment.id, small.id];
  await request('PUT', '/api/attachment-drafts', { key: '__new__', attachmentIds: ids });
  await request('PUT', '/api/attachment-drafts', { key: '__new__', attachmentIds: Array(6).fill(small.id) }, 400);
  console.log('[PASS] Chunked upload >4 MiB, exact original bytes, retry idempotency, size/type/count guards');

  for (const [id, args] of [['image-test', []], ['image-no-load', ['--no-load']], ['image-text-only', ['--no-images']], ['image-slow-start', ['--slow-init']]]) {
    discovery.saveCustomAgent({ id, name: id, command: process.execPath, args: [mockFile, ...args], enabled: true });
  }
  const created = await request('POST', '/api/sessions', {
    cwd: temp, agentId: 'image-test', modelId: 'default', permissionMode: 'ask', attachmentIds: [small.id],
  });
  const sessionId = created.session.id;
  let result = await waitFor(sessionId, finished(1));
  assert.equal(result.events.find((item) => item.event.type === 'turn_start').event.text, '');
  assert.equal(reports(result.events)[0].images.length, 1);
  assert.equal(result.session.supportsImages, true);
  await request('POST', `/api/sessions/${sessionId}/prompt`, { text: '', attachmentIds: ids });
  result = await waitFor(sessionId, finished(2));
  assert.equal(reports(result.events)[1].images[0].hash, hash);
  await request('POST', `/api/sessions/${sessionId}/prompt`, { text: '', attachmentIds: [] }, 400);
  console.log('[PASS] Image-only first message, multiple images, byte-identical ACP payload, legacy text compatibility');

  await request('POST', `/api/sessions/${sessionId}/prompt`, { text: 'HOLD' });
  await waitFor(sessionId, (value) => value.session.status === 'running');
  const queued = await request('POST', `/api/sessions/${sessionId}/prompt`, { text: 'QUEUED', mode: 'queue', attachmentIds: ids });
  assert.equal(queued.queuedPrompt.attachments.length, 2);
  await request('POST', `/api/sessions/${sessionId}/queue/${queued.queuedPrompt.id}/send-now`, {});
  result = await waitFor(sessionId, finished(4));
  assert.equal(reports(result.events).at(-1).images[0].hash, hash);
  assert.equal(result.session.queuedPrompts?.length ?? 0, 0);
  console.log('[PASS] Image queue, interrupt/send-now, attachment retention, no duplicate dispatch');

  await request('POST', `/api/sessions/${sessionId}/prompt`, { text: 'REJECT', attachmentIds: [small.id] });
  result = await waitFor(sessionId, finished(5));
  assert.equal(result.session.queuedPrompts.length, 1);
  assert.equal(result.session.queuedPrompts[0].attachments[0].id, small.id);
  assert.match(result.session.lastError, /rejects images/);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(sessions.getSessionEvents(sessionId).events.filter((item) => item.event.type === 'turn_start').length, 5);
  await request('DELETE', `/api/sessions/${sessionId}/queue`);
  console.log('[PASS] Provider rejection preserves image message and pauses retries');

  const noLoad = await request('POST', '/api/sessions', { cwd: temp, agentId: 'image-no-load', initialPrompt: 'REMEMBER_IMAGE', attachmentIds: [small.id] });
  const noLoadId = noLoad.session.id;
  await waitFor(noLoadId, finished(1));
  await request('POST', `/api/sessions/${noLoadId}/release`, {});
  await request('POST', `/api/sessions/${noLoadId}/prompt`, { text: 'WAKE' });
  result = await waitFor(noLoadId, finished(2));
  const wake = reports(result.events).at(-1);
  assert.match(wake.text, /REMEMBER_IMAGE/);
  assert.match(wake.text, /small.png/);
  assert.equal(wake.images.length, 1);
  console.log('[PASS] Non-loadSession wake restores summary and prior image content');

  const unsupported = await request('POST', '/api/sessions', { cwd: temp, agentId: 'image-text-only' });
  await waitFor(unsupported.session.id, (value) => value.session.status === 'ready');
  await request('POST', `/api/sessions/${unsupported.session.id}/prompt`, { text: '', attachmentIds: [small.id] }, 400);
  await request('POST', `/api/sessions/${unsupported.session.id}/prompt`, { text: 'TEXT_OK' });
  await waitFor(unsupported.session.id, finished(1));
  console.log('[PASS] Unsupported ACP image capability rejects images and still accepts text');

  const slow = await request('POST', '/api/sessions', { cwd: temp, agentId: 'image-slow-start' });
  const pendingSend = request('POST', `/api/sessions/${slow.session.id}/prompt`, { text: 'CANCEL_BEFORE_START', attachmentIds: [small.id] }, 409)
    .then(() => null, (error) => error);
  await new Promise((resolve) => setTimeout(resolve, 80));
  await request('POST', `/api/sessions/${slow.session.id}/cancel`, {});
  assert.equal(await pendingSend, null);
  assert.equal(sessions.getSessionEvents(slow.session.id).events.some((item) => item.event.type === 'turn_start'), false);
  await request('POST', `/api/sessions/${slow.session.id}/prompt`, { text: 'AFTER_CANCEL', attachmentIds: [small.id] });
  await waitFor(slow.session.id, finished(1));
  console.log('[PASS] Cancellation during image capability handshake prevents delayed dispatch');

  await request('PUT', '/api/attachment-drafts', { key: sessionId, attachmentIds: ids });
  await request('POST', `/api/sessions/${sessionId}/prompt`, { text: 'HOLD' });
  await waitFor(sessionId, (value) => value.session.status === 'running');
  const persistentQueue = await request('POST', `/api/sessions/${sessionId}/prompt`, { text: 'PERSISTED_QUEUE', mode: 'queue', attachmentIds: ids });
  await handle.close();
  store.close();
  await start();
  const draft = await request('GET', `/api/attachment-drafts?key=${sessionId}`);
  assert.equal(draft.attachments.length, 2);
  const preview = await request('GET', `/api/attachments/${small.id}/preview`);
  assert.match(preview.dataUrl, /^data:image\/png;base64,/);
  result = await request('GET', `/api/sessions/${sessionId}/events`);
  assert.equal(result.events.find((item) => item.event.type === 'turn_start').event.attachments[0].id, small.id);
  assert.equal(result.session.queuedPrompts[0].attachments[0].id, attachment.id);
  await request('POST', `/api/sessions/${sessionId}/queue/${persistentQueue.queuedPrompt.id}/send-now`, {});
  await waitFor(sessionId, (value) => value.session.status === 'ready' && reports(value.events).some((report) => report.text === 'PERSISTED_QUEUE'));
  await request('POST', `/api/sessions/${sessionId}/prompt`, { text: 'NATIVE_WAKE', attachmentIds: [small.id] });
  await waitFor(sessionId, (value) => value.session.status === 'ready' && reports(value.events).some((report) => report.text === 'NATIVE_WAKE'));
  await request('DELETE', `/api/sessions/${sessionId}`);
  assert.equal((await request('GET', `/api/attachment-drafts?key=${sessionId}`)).attachments.length, 0);
  console.log('[PASS] Active shutdown/restart keeps drafts/history/queued images/previews, native wake, session deletion clears draft');

  const orphanFile = path.join(process.env.AHA_DATA_DIR, 'attachments', `${malformed.attachment.id}.json`);
  const orphan = JSON.parse(fs.readFileSync(orphanFile, 'utf8'));
  fs.writeFileSync(orphanFile, JSON.stringify({ ...orphan, createdAt: Date.now() - 25 * 60 * 60_000 }));
  sessions.attachments.prune(new Set(ids));
  assert.equal(fs.existsSync(orphanFile), false);
  assert.equal(sessions.attachments.get(small.id).id, small.id);
  console.log('[PASS] Stale orphan upload cleanup keeps referenced original images');

  const claudeEvents = [];
  claude = new ClaudeRunner(launchFor(process.execPath, [mockFile]), { emit: (event) => claudeEvents.push(event) }, () => []);
  await claude.start({ cwd: temp, modelId: 'default', permissionMode: 'ask' });
  const payload = sessions.attachments.image(small.id);
  await claude.prompt('', [payload]);
  const content = JSON.parse(claudeEvents.find((event) => event.type === 'text_delta').text);
  assert.equal(content.length, 1);
  assert.deepEqual(content[0], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: payload.data } });
  console.log('[PASS] Claude stream-json image content has correct source/media_type/base64 fields');
  console.log('Image verification passed. All runtime data used an isolated temporary directory.');
} finally {
  await claude?.dispose();
  await handle?.close();
  store?.close();
  const resolved = fs.realpathSync(temp);
  assert.equal(path.dirname(resolved).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase());
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
