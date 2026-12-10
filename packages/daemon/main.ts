import { Store } from './db.ts';
import { Discovery } from './discovery.ts';
import { daemonInfoPath, readJson } from './paths.ts';
import { DAEMON_VERSION, startDaemonServer, type DaemonInfo } from './server.ts';
import { SessionManager } from './sessions.ts';
import { TaskScheduler } from './task-scheduler.ts';
import { Updater } from './updater.ts';
import { ensureWinHidePreload } from './win-proc.ts';

async function isDaemonHealthy(info: DaemonInfo | null): Promise<boolean> {
  if (!info || !info.port || typeof info.port !== 'number') return false;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/healthz`, { signal: ctl.signal });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean };
    return data?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  const existing = readJson<DaemonInfo | null>(daemonInfoPath(), null);
  if (await isDaemonHealthy(existing)) {
    process.stderr.write(`[aha-daemon] already running on 127.0.0.1:${existing!.port} (pid ${existing!.pid}), exiting.\n`);
    process.exit(0);
  }

  ensureWinHidePreload();

  const store = new Store();
  store.claimScheduler();
  const discovery = new Discovery(store);
  const sessions = new SessionManager(store, discovery);
  const tasks = new TaskScheduler(store, sessions, discovery);
  let onRequestRestart: (() => void) | undefined;
  const updater = new Updater(store, DAEMON_VERSION, {
    onStatusChange: (update) => sessions.broadcastUpdateStatus(update),
    onRequestRestart: () => onRequestRestart?.(),
  });
  const handle = await startDaemonServer({ store, discovery, sessions, updater, tasks });
  tasks.start();

  process.stderr.write(
    `[aha-daemon] listening on http://127.0.0.1:${handle.info.port} (pid ${handle.info.pid}, v${handle.info.version})\n`,
  );

  const broadcastAgents = () => {
    void discovery.list().then((agents) => sessions.broadcastAgentsUpdated(agents));
  };

  // Non-blocking CLI version loading & ACP model probing.
  void discovery
    .loadVersions()
    .then(broadcastAgents)
    .catch(() => undefined);

  discovery.probeAll(false, broadcastAgents);

  let shuttingDown = false;
  const shutdown = (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`[aha-daemon] received ${sig}, shutting down...\n`);
    void handle
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };

  onRequestRestart = () => shutdown('UPDATE_RESTART');
  updater.startAutoCheck();

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    process.stderr.write(`[aha-daemon] uncaughtException: ${err?.stack || err}\n`);
  });
  process.on('unhandledRejection', (reason) => {
    process.stderr.write(`[aha-daemon] unhandledRejection: ${String(reason)}\n`);
  });
}

void main().catch((err) => {
  process.stderr.write(`[aha-daemon] fatal startup error: ${err?.stack || err}\n`);
  process.exit(1);
});
