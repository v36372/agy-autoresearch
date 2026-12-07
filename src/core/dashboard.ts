import { existsSync, readFileSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import path from 'node:path';
import { applyConfigToObjectives, readConfig } from './config.ts';
import { extractAutoresearchSessionName, reconstructJsonlState } from './jsonl.ts';
import { sessionFilePath } from './paths.ts';
import { projectLog, projectObjectives } from './projection.ts';

export interface DashboardHandle {
  close: () => Promise<void>;
  notify: () => void;
  port: number;
  url: string;
}

const activeServers = new Map<string, DashboardHandle>();

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function resolvePluginRoot(): string {
  const envRoot = process.env.PLUGIN_ROOT;
  if (envRoot !== undefined && envRoot.length > 0 && existsSync(envRoot)) {
    return envRoot;
  }
  // Works both from src/core/dashboard.ts and bundled scripts/mcp-server.mjs
  const here = import.meta.dirname;
  const oneUp = path.resolve(here, '..');
  if (existsSync(path.join(oneUp, 'assets', 'template.html'))) {
    return oneUp;
  }
  const twoUp = path.resolve(here, '..', '..');
  if (existsSync(path.join(twoUp, 'assets', 'template.html'))) {
    return twoUp;
  }
  return process.cwd();
}

function loadTemplateHtml(pluginRoot: string): string {
  const templatePath = path.join(pluginRoot, 'assets', 'template.html');
  if (existsSync(templatePath)) {
    return readFileSync(templatePath, 'utf8');
  }
  return '<!doctype html><html><head><title>__AUTORESEARCH_TITLE__</title></head><body><h1>Autoresearch Dashboard</h1><p>Template not found.</p></body></html>';
}

function loadLogoDataUrl(pluginRoot: string): string {
  const webpPath = path.join(pluginRoot, 'assets', 'logo.webp');
  if (existsSync(webpPath)) {
    const bytes = readFileSync(webpPath);
    return `data:image/webp;base64,${bytes.toString('base64')}`;
  }
  const svgPath = path.join(pluginRoot, 'assets', 'logo.svg');
  if (existsSync(svgPath)) {
    const bytes = readFileSync(svgPath);
    return `data:image/svg+xml;base64,${bytes.toString('base64')}`;
  }
  return '';
}

function readJsonlText(workDir: string): string {
  const logPath = sessionFilePath(workDir, 'log');
  if (!existsSync(logPath)) {
    return '';
  }
  try {
    return readFileSync(logPath, 'utf8');
  } catch {
    return '';
  }
}

function buildViewJson(workDir: string): string {
  const jsonlText = readJsonlText(workDir);
  const view = projectLog(jsonlText);
  const reconstructed = reconstructJsonlState(jsonlText);
  const fileCfg = readConfig(workDir);
  const objectives = applyConfigToObjectives(reconstructed.objectives, fileCfg);
  const strategy = fileCfg.selectionStrategy ?? reconstructed.selectionStrategy ?? 'geomean';
  const maxRegression =
    fileCfg.maxRegressionPercent ?? reconstructed.maxRegressionPercent ?? null;

  const objectivesView = projectObjectives({
    bestDirection: reconstructed.bestDirection,
    currentSegment: reconstructed.currentSegment,
    maxRegressionPercent: maxRegression,
    metricName: reconstructed.metricName,
    metricUnit: reconstructed.metricUnit,
    objectives,
    results: reconstructed.results,
    secondaryMetrics: reconstructed.secondaryMetrics,
    selectionStrategy: strategy,
  });

  return JSON.stringify({
    ...view,
    objectives: objectivesView,
  });
}

export async function startDashboardServer(
  workDir: string,
  requestedPort = 0,
): Promise<DashboardHandle> {
  const normalizedDir = path.resolve(workDir);
  const existing = activeServers.get(normalizedDir);
  if (existing !== undefined) {
    return existing;
  }

  const pluginRoot = resolvePluginRoot();
  const templateHtml = loadTemplateHtml(pluginRoot);
  const logoDataUrl = loadLogoDataUrl(pluginRoot);
  const clients = new Set<ServerResponse>();

  const broadcastUpdate = (): void => {
    for (const res of clients) {
      if (res.writableEnded || res.destroyed) {
        clients.delete(res);
        continue;
      }
      res.write('event: jsonl-updated\ndata: {}\n\n');
    }
  };

  let watcher: FSWatcher | null = null;
  const logPath = sessionFilePath(normalizedDir, 'log');
  const watchDir = path.dirname(logPath);
  const logBasename = path.basename(logPath);
  if (existsSync(watchDir)) {
    try {
      watcher = watch(watchDir, (_eventType, filename) => {
        if (filename === null || filename === logBasename) {
          broadcastUpdate();
        }
      });
      watcher.on('error', () => {
        // Ignore transient watch errors
      });
    } catch {
      watcher = null;
    }
  }

  const keepAliveTimer = setInterval(() => {
    for (const res of clients) {
      if (res.writableEnded || res.destroyed) {
        clients.delete(res);
        continue;
      }
      res.write(': keep-alive\n\n');
    }
  }, 25_000);
  keepAliveTimer.unref();

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;

    if (pathname === '/' || pathname === '/index.html') {
      const jsonl = readJsonlText(normalizedDir);
      const title = escapeHtml(extractAutoresearchSessionName(jsonl));
      const html = templateHtml
        .replaceAll('__AUTORESEARCH_TITLE__', title)
        .replaceAll('__AUTORESEARCH_LOGO__', logoDataUrl);
      res.writeHead(200, {
        'cache-control': 'no-store',
        'content-type': 'text/html; charset=utf-8',
      });
      res.end(html);
      return;
    }

    if (pathname === '/autoresearch.jsonl') {
      const jsonl = readJsonlText(normalizedDir);
      res.writeHead(200, {
        'cache-control': 'no-store',
        'content-type': 'text/plain; charset=utf-8',
      });
      res.end(jsonl);
      return;
    }

    if (pathname === '/view.json') {
      res.writeHead(200, {
        'cache-control': 'no-store',
        'content-type': 'application/json; charset=utf-8',
      });
      res.end(buildViewJson(normalizedDir));
      return;
    }

    if (pathname === '/events') {
      res.writeHead(200, {
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'content-type': 'text/event-stream; charset=utf-8',
      });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => {
        clients.delete(res);
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : requestedPort;
  const url = `http://127.0.0.1:${port}/`;

  const handle: DashboardHandle = {
    close: async () => {
      activeServers.delete(normalizedDir);
      clearInterval(keepAliveTimer);
      watcher?.close();
      for (const client of clients) {
        client.end();
      }
      clients.clear();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
    notify: broadcastUpdate,
    port,
    url,
  };

  activeServers.set(normalizedDir, handle);
  return handle;
}

export function notifyDashboard(workDir: string): void {
  const existing = activeServers.get(path.resolve(workDir));
  existing?.notify();
}

export async function closeAllDashboards(): Promise<void> {
  const handles = [...activeServers.values()];
  await Promise.all(handles.map((h) => h.close()));
}
