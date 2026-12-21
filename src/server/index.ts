import { spawn } from 'node:child_process';
import { sessionEnvironment } from '../session-env.ts';
import { createUsageSettings } from './usage-settings.ts';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { statSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { AttachmentError, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } from '../attachments/index.ts';
import express, { type NextFunction, type Request, type Response } from 'express';
import { canonicalizePath } from '../projects/git.ts';
import type { EnrichedProjectEvent, LiveProgressEvent, ProjectManager, SideQuestionSettings } from '../runtime/index.ts';
import type { AiEngine, StoredCodexSandboxMode, WorkerPermissionMode } from '../store/index.ts';
import { createDiagnosticsLoader, deriveRoleCapabilities, type CliDiagnostics } from './diagnostics.ts';
import { createCliUpdateManager, type CliUpdateKey, type CliUpdateManager } from './cli-updates.ts';
import { listProjectSlashCommands, searchProjectFiles } from './autocomplete.ts';
import { createModelCatalogLoader, type ModelCatalog } from './models.ts';
import { buildProvidersFromCodexSnapshot, createUsageLoader, type CodexRateLimitsSnapshot, type LoadedUsageData, type ProviderUsageSnapshot, type UsageSnapshot } from './usage.ts';

export interface GuiServerOptions {
  readonly manager: ProjectManager;
  readonly appVersion: string;
  readonly staticDir?: string;
  readonly port?: number;
  readonly token?: string;
  readonly codexCommand?: string;
  readonly getDiagnostics?: (refresh?: boolean) => CliDiagnostics | Promise<CliDiagnostics>;
  readonly getModels?: (refresh?: boolean) => Promise<ModelCatalog>;
  readonly getUsage?: (refresh?: boolean) => CodexRateLimitsSnapshot | LoadedUsageData | Promise<CodexRateLimitsSnapshot | LoadedUsageData>;
  readonly cliUpdates?: CliUpdateManager;
  readonly uploadRateLimit?: { readonly maxRequests: number; readonly windowMs: number };
}

export interface GuiServerHandle {
  readonly server: Server;
  readonly port: number;
  readonly baseUrl: string;
  readonly token: string;
  close(): Promise<void>;
}

async function launchExternalProjectApp(folderPath: string, target: 'folder'): Promise<void> {
  if (target === 'folder') {
    const resolvedDir = canonicalizePath(folderPath);
    let stats;
    try {
      stats = statSync(resolvedDir);
    } catch {
      throw new Error(`프로젝트 폴더를 찾을 수 없습니다: ${folderPath}`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`폴더 경로가 아닙니다: ${folderPath}`);
    }
    const cmd = process.platform === 'win32'
      ? 'explorer.exe'
      : process.platform === 'darwin'
        ? 'open'
        : 'xdg-open';
    await new Promise<void>((resolve, reject) => {
      const child = spawn(cmd, [resolvedDir], { detached: true, stdio: 'ignore', windowsHide: false, env: sessionEnvironment(process.env) });
      child.once('error', err => reject(err));
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
    return;
  }
}

function safeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isAllowedHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    const parsed = new URL(`http://${host}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/') return false;
    const hostname = parsed.hostname.toLowerCase();
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  } catch {
    return false;
  }
}

function isAllowedOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true;
  if (origin === 'null' || !host) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') return false;
    return parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function statusCodeForError(error: unknown): number {
  if (error instanceof AttachmentError) return error.statusCode;
  const message = error instanceof Error ? error.message : String(error);
  if (/현재 조정할 수 있는 작업이 없습니다|현재 작업 조정을 지원하지 않습니다/.test(message)) return 409;
  if (/등록되지 않은|찾을 수 없습니다/.test(message)) return 404;
  if (/이미 같은 (?:Git 저장소|프로젝트 폴더)|진행 중인|(?:답변|승인) 대기 상태가 아닌/.test(message)) return 409;
  if (/다른 프로젝트|다른 Git 저장소|재사용할 수 없습니다|프로젝트 밖/.test(message)) return 403;
  if (/필요합니다|비어 있습니다|절대 경로|상대 경로|유효하지 않은|지원하지 않습니다/.test(message)) return 400;
  return 500;
}

function sendError(res: Response, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  res.status(statusCodeForError(error)).json({ error: message });
}

function paramString(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parseAfterSeq(req: Request): number {
  const raw = req.header('last-event-id') ?? queryString(req.query.afterSeq) ?? '0';
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

const HIGH_FREQUENCY_WORKER_PROGRESS_KINDS = new Set([
  'reasoning',
  'answer_streaming',
  'command_output',
]);

function isHighFrequencyWorkerLiveEvent(event: LiveProgressEvent): boolean {
  if (event.kind !== 'request.progress' && event.kind !== 'worker.progress') return false;
  return event.entry?.source === 'worker' && HIGH_FREQUENCY_WORKER_PROGRESS_KINDS.has(event.entry.kind);
}

function attachmentIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string')) throw new AttachmentError('유효하지 않은 첨부 목록입니다.');
  return value as string[];
}

export async function startGuiServer(options: GuiServerOptions): Promise<GuiServerHandle> {
  const app = express();
  const token = options.token ?? randomBytes(24).toString('hex');
  const manager = options.manager;
  const usageAccess = createUsageSettings(manager.dataDir);
  const uploadWindowMs = options.uploadRateLimit?.windowMs ?? 60_000;
  const uploadMaxRequests = options.uploadRateLimit?.maxRequests ?? 60;
  const uploadTimestamps: number[] = [];
  const checkUploadRateLimit = (): void => {
    const now = Date.now();
    while (uploadTimestamps.length > 0 && now - uploadTimestamps[0]! >= uploadWindowMs) {
      uploadTimestamps.shift();
    }
    if (uploadTimestamps.length >= uploadMaxRequests) {
      throw new AttachmentError('첨부 업로드 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.', 429);
    }
    uploadTimestamps.push(now);
  };
  const diagnostics = options.getDiagnostics ?? createDiagnosticsLoader(options.codexCommand);
  const getModels = options.getModels ?? createModelCatalogLoader(
    options.codexCommand,
    5 * 60_000,
    join(manager.dataDir, 'models-cache.json'),
  );
  const getUsage = options.getUsage ?? createUsageLoader(options.codexCommand, 30_000, usageAccess.get);
  const cliUpdates = options.cliUpdates ?? createCliUpdateManager({ getDiagnostics: diagnostics });
  // 실제 서버 기동 시 백그라운드로 CLI 모델 카탈로그를 미리 워밍업해 첫 클릭부터 즉시 표시한다.
  if (!options.getModels) {
    void getModels(false).catch(() => {});
  }
  const sseClients = new Set<Response>();

  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'",
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!isAllowedHost(req.header('host'))) {
      res.status(403).json({ error: '허용되지 않은 Host 헤더 요청입니다.' });
      return;
    }
    next();
  });

  // 모든 API는 동일 포트 루프백 Origin 검증과 헤더 토큰 인증만 허용한다(포트 간 공유되는 쿠키·URL 토큰 미사용).
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isAllowedOrigin(req.header('origin'), req.header('host'))) {
      res.status(403).json({ error: '허용되지 않은 Origin 요청입니다.' });
      return;
    }
    const secFetchSite = req.header('sec-fetch-site');
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      res.status(403).json({ error: '허용되지 않은 교차 출처 요청입니다.' });
      return;
    }
    const headerToken = req.header('x-hcom-token')
      ?? (req.header('authorization')?.startsWith('Bearer ') ? req.header('authorization')!.slice(7) : undefined);
    if (!safeTokenEqual(headerToken, token)) {
      res.status(401).json({ error: '인증 토큰이 유효하지 않습니다.' });
      return;
    }
    next();
  });

  app.use('/api', express.json({ limit: '1mb' }), (
    error: { status?: number; statusCode?: number } | undefined, _req: Request, res: Response, next: NextFunction,
  ) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const suppliedStatus = error?.status ?? error?.statusCode;
    const status = typeof suppliedStatus === 'number' && Number.isInteger(suppliedStatus)
      && suppliedStatus >= 400 && suppliedStatus < 500 ? suppliedStatus : 500;
    const message = status >= 500 ? '요청 본문을 처리하지 못했습니다.' : '요청 본문 형식이 올바르지 않습니다.';
    res.status(status).json({ error: status === 413 ? '요청 본문이 최대 크기를 초과했습니다.' : message });
  });

  app.get('/api/usage/access', (_req, res) => { res.json(usageAccess.get()); });
  app.patch('/api/usage/access', (req, res) => {
    const body = req.body;
    if (!body || typeof body.claude !== 'boolean' || typeof body.gemini !== 'boolean') {
      res.status(400).json({ error: '공급자별 사용량 조회 동의가 필요합니다.' }); return;
    }
    try {
      usageAccess.set({ claude: body.claude, gemini: body.gemini });
      res.json(usageAccess.get());
    } catch (error) { sendError(res, error); }
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, version: options.appVersion, dataDir: manager.dataDir });
  });

  app.post('/api/projects/:projectId/attachments', async (req, res) => {
    try {
      checkUploadRateLimit();
      const projectId = paramString(req.params.projectId);
      manager.getProjectSnapshot(projectId);
      const mime = (req.header('content-type') ?? '').split(';')[0]!.toLowerCase();
      const limit = mime.startsWith('video/') ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
      const contentLength = Number(req.header('content-length'));
      if (contentLength > limit) throw new AttachmentError('첨부 파일의 허용 용량을 초과했습니다.', 413);
      const expectedBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined;
      const record = await manager.attachments.upload(projectId, queryString(req.query.name) ?? 'attachment', mime, req, expectedBytes);
      res.status(201).json({ attachment: record });
    } catch (error) { sendError(res, error); }
  });

  app.post('/api/projects/:projectId/attachments/:attachmentId/frames', async (req, res) => {
    try {
      checkUploadRateLimit();
      const projectId = paramString(req.params.projectId);
      const id = paramString(req.params.attachmentId);
      manager.getProjectSnapshot(projectId);
      if (manager.store.isAttachmentReferenced(projectId, id)) throw new AttachmentError('전송된 첨부 파일은 변경할 수 없습니다.', 409);
      const contentLength = Number(req.header('content-length'));
      const expectedBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined;
      const record = await manager.attachments.addFrame(projectId, id, Number(req.query.time), req, expectedBytes);
      res.status(201).json({ attachment: record });
    } catch (error) { sendError(res, error); }
  });

  for (const route of ['/api/projects/:projectId/attachments/:attachmentId/content', '/api/projects/:projectId/attachments/:attachmentId/frames/:frameIndex']) {
    app.get(route, async (req, res) => {
      try {
        const projectId = paramString(req.params.projectId);
        manager.getProjectSnapshot(projectId);
        const index = req.params.frameIndex === undefined ? undefined : Number(paramString(req.params.frameIndex));
        const file = await manager.attachments.content(projectId, paramString(req.params.attachmentId), index);
        res.setHeader('Content-Type', file.mime);
        res.setHeader('Content-Disposition', "inline; filename*=UTF-8''" + encodeURIComponent(file.name));
        res.sendFile(file.path);
      } catch (error) { sendError(res, error); }
    });
  }

  app.delete('/api/projects/:projectId/attachments/:attachmentId', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const id = paramString(req.params.attachmentId);
      manager.getProjectSnapshot(projectId);
      if (manager.store.isAttachmentReferenced(projectId, id)) throw new AttachmentError('대화에 저장된 첨부 파일은 삭제할 수 없습니다.', 409);
      await manager.attachments.remove(projectId, id);
      res.json({ ok: true });
    } catch (error) { sendError(res, error); }
  });

  app.get('/api/settings', (_req, res) => {
    try {
      res.json({ language: manager.store.getAppLanguage(), messageDelivery: manager.store.getMessageDelivery() });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.patch('/api/settings', (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const language = body.language;
      const delivery = body.messageDelivery;
      if ((language === undefined && delivery === undefined) || (language !== undefined && language !== 'ko' && language !== 'en')
        || (delivery !== undefined && delivery !== 'queue' && delivery !== 'steer')) {
        res.status(400).json({ error: '유효하지 않은 앱 설정입니다.' });
        return;
      }
      if (language !== undefined) manager.store.setAppLanguage(language);
      if (delivery !== undefined) manager.store.setMessageDelivery(delivery);
      res.json({ language: manager.store.getAppLanguage(), messageDelivery: manager.store.getMessageDelivery() });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/diagnostics', async (req, res) => {
    try {
      const refresh = queryString(req.query.refresh) === '1' || queryString(req.query.refresh) === 'true';
      const data = await diagnostics(refresh);
      res.json({
        ...data,
        capabilities: data.capabilities ?? deriveRoleCapabilities(data),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/cli-updates', async (req, res) => {
    try {
      const refresh = queryString(req.query.refresh) === '1' || queryString(req.query.refresh) === 'true';
      const data = await cliUpdates.check(refresh);
      res.json(data);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/cli-updates/:cli/update', async (req, res) => {
    try {
      const cli = paramString(req.params.cli).trim().toLowerCase();
      if (cli !== 'codex' && cli !== 'hcom' && cli !== 'agy') {
        res.status(400).json({ error: `지원하지 않는 CLI 대상입니다: ${cli}` });
        return;
      }
      const targetVersion = typeof req.body?.targetVersion === 'string' ? req.body.targetVersion.trim() : undefined;
      const result = await cliUpdates.update(cli as CliUpdateKey, targetVersion);
      const badRequest = !result.ok && /일치하지 않습니다|승인이 필요합니다/.test(result.message);
      res.status(result.ok ? 200 : (badRequest ? 400 : 500)).json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/models', async (req, res) => {
    try {
      const refresh = queryString(req.query.refresh) === '1' || queryString(req.query.refresh) === 'true';
      const catalog = await getModels(refresh);
      res.json(catalog);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/usage', async (req, res) => {
    try {
      const refresh = queryString(req.query.refresh) === '1' || queryString(req.query.refresh) === 'true';
      const projectId = queryString(req.query.projectId) ?? manager.getSelectedProjectId();
      const raw = await getUsage(refresh);
      const loaded: LoadedUsageData = 'providers' in raw
        ? raw
        : { codex: raw, providers: buildProvidersFromCodexSnapshot(raw) };
      const sessionTokens = projectId ? manager.getProjectTokenUsage(projectId) : {};
      const providers: ProviderUsageSnapshot[] = loaded.providers
        .filter(p => p.connected)
        .map(p => ({
          ...p,
          ...(p.id === 'codex' || p.id === 'agy' ? { sessionTokens: sessionTokens[p.id] ?? null } : {}),
        }));
      const payload: UsageSnapshot = {
        codex: loaded.codex,
        providers,
        sessionTokens,
        fetchedAt: new Date().toISOString(),
      };
      res.json(payload);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    sseClients.add(res);

    const unsubscribe = manager.subscribeEvents(event => {
      if (res.writableEnded) return;
      res.write(`event: project.event\ndata: ${JSON.stringify({
        seq: event.seq,
        projectId: event.projectId,
        kind: event.kind,
        delta: event.delta,
        createdAt: event.createdAt,
      })}\n\n`);
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n');
    }, 25_000);
    heartbeat.unref();

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      sseClients.delete(res);
    });
  });

  app.get('/api/projects', (_req, res) => {
    try {
      res.json({
        projects: manager.listProjects(),
        sections: manager.listSections(),
        selectedProjectId: manager.getSelectedProjectId(),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/sections', (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) {
        res.status(400).json({ error: '섹션 이름이 필요합니다.' });
        return;
      }
      const section = manager.createSection(name);
      res.status(201).json({ section });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.patch('/api/sections/:sectionId', (req, res) => {
    try {
      const sectionId = paramString(req.params.sectionId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const section = manager.updateSection(sectionId, {
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(typeof body.collapsed === 'boolean' ? { collapsed: body.collapsed } : {}),
        ...(typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder) ? { sortOrder: body.sortOrder } : {}),
      });
      res.json({ section });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.delete('/api/sections/:sectionId', (req, res) => {
    try {
      const sectionId = paramString(req.params.sectionId);
      manager.deleteSection(sectionId);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.patch('/api/projects/:projectId/section', (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const sectionId = body.sectionId === null
        ? null
        : typeof body.sectionId === 'string' && body.sectionId.trim()
          ? body.sectionId.trim()
          : undefined;
      if (sectionId === undefined) {
        res.status(400).json({ error: 'sectionId(문자열 또는 null)가 필요합니다.' });
        return;
      }
      const snapshot = manager.setProjectSection(projectId, sectionId);
      res.json({ snapshot });
    } catch (error) {
      sendError(res, error);
    }
  });


  app.post('/api/projects', (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const folderPath = typeof body.folderPath === 'string' ? body.folderPath.trim() : '';
      const name = typeof body.name === 'string' ? body.name.trim() : undefined;
      if (!folderPath) {
        res.status(400).json({ error: '프로젝트 폴더 경로가 필요합니다.' });
        return;
      }
      const snapshot = manager.registerProject(folderPath, name ? { name } : undefined);
      res.status(201).json({ snapshot });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.patch('/api/projects/:projectId', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const name = typeof body.name === 'string' ? body.name.trim() : undefined;
      const folderPath = typeof body.folderPath === 'string' ? body.folderPath.trim() : undefined;
      if (body.name !== undefined && !name) {
        res.status(400).json({ error: '프로젝트 이름이 비어 있습니다.' });
        return;
      }
      if (body.folderPath !== undefined && !folderPath) {
        res.status(400).json({ error: '프로젝트 폴더 경로가 필요합니다.' });
        return;
      }
      if (name === undefined && folderPath === undefined) {
        res.status(400).json({ error: '변경할 프로젝트 이름 또는 폴더 경로가 필요합니다.' });
        return;
      }
      let snapshot = manager.getProjectSnapshot(projectId);
      if (name !== undefined) {
        snapshot = await manager.renameProject(projectId, name);
      }
      if (folderPath !== undefined) {
        snapshot = await manager.assignProjectFolder(projectId, folderPath);
      }
      res.json({ snapshot, codexTitlePending: Boolean(manager.store.pendingCodexTitle(projectId)) });
    } catch (error) {
      sendError(res, error);
    }
  });
  app.delete('/api/projects/:projectId', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const result = await manager.deleteProject(projectId);
      res.json({ ok: true, deletedProjectId: result.deletedProjectId, selectedProjectId: result.nextSelectedProjectId });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/projects/:projectId/codex/sessions', async (req, res) => {
    try { res.json(await manager.listCodexSessions(paramString(req.params.projectId), queryString(req.query.cursor))); }
    catch (error) { sendError(res, error); }
  });
  app.post('/api/projects/:projectId/codex/sessions/import', async (req, res) => {
    try {
      const threadId = typeof req.body?.threadId === 'string' ? req.body.threadId : '';
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)) { res.status(400).json({ error: '유효하지 않은 Codex 세션 ID입니다.' }); return; }
      res.json(await manager.importCodexSession(paramString(req.params.projectId), threadId));
    } catch (error) { sendError(res, error); }
  });

  app.post('/api/projects/:projectId/compact', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const result = await manager.compactProjectSession(projectId);
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  });


  app.post('/api/projects/:projectId/select', (req, res) => {
    try {
      const snapshot = manager.selectProject(paramString(req.params.projectId));
      res.json({ snapshot });
    } catch (error) {
      sendError(res, error);
    }
  });


  app.get('/api/projects/:projectId', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const snapshot = manager.getProjectSnapshot(projectId);
      const rawLimit = Number.parseInt(queryString(req.query.limit) ?? '30', 10);
      const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 30;
      const page = manager.listRequestsPage(projectId, { limit });
      const requestIds = page.requests.map(r => r.requestId);
      const delegations = manager.listDelegationsForRequests(projectId, requestIds);
      const progressByRequest = manager.getProgressForRequests(projectId, requestIds);
      const hcomParticipants = manager.getCachedHcomParticipants(projectId);
      const latestSeq = manager.getLatestEventSeq(projectId);
      res.json({
        snapshot,
        requests: page.requests,
        delegations,
        progressByRequest,
        hcomParticipants,
        latestSeq,
        hasMoreRequests: page.hasMore,
        totalRequests: page.total,
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/projects/:projectId/commands', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const snapshot = manager.getProjectSnapshot(projectId);
      const cwd = snapshot.codex.cwd || snapshot.project.rootPath;
      const refresh = queryString(req.query.refresh) === '1' || queryString(req.query.refresh) === 'true';
      const commands = await listProjectSlashCommands(cwd, snapshot.codex.aiEngine, { refresh });
      res.json({ engine: snapshot.codex.aiEngine, commands });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/projects/:projectId/files', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const snapshot = manager.getProjectSnapshot(projectId);
      const cwd = snapshot.codex.cwd || snapshot.project.rootPath;
      const q = queryString(req.query.q) ?? '';
      const rawLimit = Number.parseInt(queryString(req.query.limit) ?? '25', 10);
      const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(50, rawLimit) : 25;
      const files = await searchProjectFiles(cwd, q, limit);
      res.json({ files });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/btw', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      if (body.chatId !== undefined && (typeof body.chatId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(body.chatId))) {
        res.status(400).json({ error: '유효하지 않은 사이드 채팅 ID입니다.' });
        return;
      }
      const chatId = body.chatId as string | undefined;
      const question = typeof body.question === 'string' ? body.question.trim() : '';
      if (!question) {
        res.status(400).json({ error: '사이드 질문 내용(question)이 필요합니다.' });
        return;
      }
      const settings: {
        aiEngine?: SideQuestionSettings['aiEngine'];
        model?: string | null;
        reasoningEffort?: string | null;
        serviceTier?: 'priority' | null;
      } = {};
      if (body.aiEngine !== undefined) {
        if (body.aiEngine !== 'codex' && body.aiEngine !== 'agy') {
          res.status(400).json({ error: '유효하지 않은 사이드 채팅 AI입니다.' });
          return;
        }
        settings.aiEngine = body.aiEngine;
      }
      if (body.model !== undefined) {
        if (body.model !== null && (typeof body.model !== 'string' || !body.model.trim()
          || body.model.length > 256 || /[\s\u0000-\u001f]/.test(body.model.trim()))) {
          res.status(400).json({ error: '유효하지 않은 사이드 채팅 모델입니다.' });
          return;
        }
        settings.model = typeof body.model === 'string' ? body.model.trim() : null;
      }
      if (body.reasoningEffort !== undefined) {
        if (body.reasoningEffort !== null && (typeof body.reasoningEffort !== 'string'
          || !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(body.reasoningEffort))) {
          res.status(400).json({ error: '유효하지 않은 사이드 채팅 추론 강도입니다.' });
          return;
        }
        settings.reasoningEffort = body.reasoningEffort as string | null;
      }
      if (body.serviceTier !== undefined) {
        if (body.serviceTier !== null && body.serviceTier !== 'priority') {
          res.status(400).json({ error: '유효하지 않은 사이드 채팅 처리 속도입니다.' });
          return;
        }
        settings.serviceTier = body.serviceTier as 'priority' | null;
      }
      const rawHistory = Array.isArray(body.history) ? body.history : [];
      const history = rawHistory
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map(item => ({
          question: typeof item.question === 'string' ? item.question : '',
          answer: typeof item.answer === 'string' ? item.answer : '',
        }))
        .filter(item => item.question.trim() && item.answer.trim());
      res.once('close', () => {
        if (!res.writableEnded && chatId) {
          void manager.closeSideQuestion(projectId, chatId).catch(error => console.warn('사이드 채팅 연결 종료 정리 실패:', error));
        }
      });
      const result = await manager.askSideQuestion(projectId, question, history, settings, chatId);
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.delete('/api/projects/:projectId/btw/:chatId', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const chatId = paramString(req.params.chatId);
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(chatId)) {
        res.status(400).json({ error: '유효하지 않은 사이드 채팅 ID입니다.' });
        return;
      }
      manager.getProjectSnapshot(projectId);
      await manager.closeSideQuestion(projectId, chatId);
      res.json({ closed: true });
    } catch (error) { sendError(res, error); }
  });

  app.get('/api/projects/:projectId/requests', (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const rawLimit = Number.parseInt(queryString(req.query.limit) ?? '30', 10);
      const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 30;
      const beforeCreatedAt = queryString(req.query.beforeCreatedAt);
      const beforeRequestId = queryString(req.query.beforeRequestId);
      const page = manager.listRequestsPage(projectId, { limit, beforeCreatedAt, beforeRequestId });
      const requestIds = page.requests.map(r => r.requestId);
      const delegations = manager.listDelegationsForRequests(projectId, requestIds);
      const progressByRequest = manager.getProgressForRequests(projectId, requestIds);
      res.json({
        requests: page.requests,
        delegations,
        progressByRequest,
        hasMoreRequests: page.hasMore,
        totalRequests: page.total,
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.patch('/api/projects/:projectId/codex/settings', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      if ('customInstructions' in body) {
        res.status(400).json({ error: '프로젝트 지침 설정은 더 이상 지원하지 않습니다.' });
        return;
      }
      const rawEngine = typeof body.aiEngine === 'string' ? body.aiEngine.trim() : undefined;
      if (rawEngine !== undefined && rawEngine !== 'codex' && rawEngine !== 'agy') {
        res.status(400).json({ error: '유효하지 않은 오케스트레이터 AI 종류입니다.' });
        return;
      }
      const rawSandbox = typeof body.sandboxMode === 'string' ? body.sandboxMode.trim() : undefined;
      if (rawSandbox !== undefined && rawSandbox !== 'read-only' && rawSandbox !== 'workspace-write' && rawSandbox !== 'danger-full-access') {
        res.status(400).json({ error: '유효하지 않은 오케스트레이터 권한 모드입니다.' });
        return;
      }
      const rawServiceTier = body.serviceTier === null
        ? null
        : typeof body.serviceTier === 'string'
          ? (body.serviceTier.trim() === 'priority' || body.serviceTier.trim() === 'fast' ? 'priority' : null)
          : undefined;
      if (rawEngine) {
        await manager.switchOrchestratorEngine(projectId, rawEngine as AiEngine);
      }
      const hasOtherPatch = body.model !== undefined
        || body.reasoningEffort !== undefined
        || rawServiceTier !== undefined
        || rawSandbox !== undefined;
      const codex = hasOtherPatch
        ? manager.updateCodexSettings(projectId, {
          ...(body.model === null || typeof body.model === 'string' ? { model: body.model } : {}),
          ...(body.reasoningEffort === null || typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {}),
          ...(rawServiceTier !== undefined ? { serviceTier: rawServiceTier } : {}),
          ...(rawSandbox ? { sandboxMode: rawSandbox as StoredCodexSandboxMode } : {}),
        })
        : manager.getProjectSnapshot(projectId).codex;
      res.json({ codex });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/start', async (req, res) => {
    try {
      const snapshot = await manager.startProject(paramString(req.params.projectId));
      res.json({ snapshot });
    } catch (error) {
      sendError(res, error);
    }
  });


  app.post('/api/projects/:projectId/stop', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      await manager.shutdownProject(projectId);
      res.json({ snapshot: manager.getProjectSnapshot(projectId) });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/workers', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const requestKey = typeof body.requestKey === 'string' ? body.requestKey.trim() : '';
      const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
      const model = body.model === null || typeof body.model === 'string' ? body.model : undefined;
      const reasoningEffort = body.reasoningEffort === null || typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined;
      const rawEngine = typeof body.aiEngine === 'string' ? body.aiEngine.trim() : undefined;
      if (rawEngine !== undefined && rawEngine !== 'agy' && rawEngine !== 'codex') {
        res.status(400).json({ error: '유효하지 않은 워커 AI 종류입니다.' });
        return;
      }
      const rawPerm = typeof body.permissionMode === 'string' ? body.permissionMode.trim() : undefined;
      if (rawPerm !== undefined && rawPerm !== 'always-proceed' && rawPerm !== 'ask' && rawPerm !== 'read-only') {
        res.status(400).json({ error: '유효하지 않은 워커 권한 모드입니다.' });
        return;
      }
      const start = typeof body.start === 'boolean' ? body.start : true;
      const worker = await manager.addWorker(projectId, {
        name,
        requestKey,
        cwd,
        aiEngine: rawEngine as AiEngine | undefined,
        model,
        reasoningEffort,
        permissionMode: rawPerm as WorkerPermissionMode | undefined,
        start,
      });
      res.status(201).json({ worker });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.patch('/api/projects/:projectId/workers/:workerId/settings', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const workerId = paramString(req.params.workerId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const rawEngine = typeof body.aiEngine === 'string' ? body.aiEngine.trim() : undefined;
      if (rawEngine !== undefined && rawEngine !== 'agy' && rawEngine !== 'codex') {
        res.status(400).json({ error: '유효하지 않은 워커 AI 종류입니다.' });
        return;
      }
      const rawPerm = typeof body.permissionMode === 'string' ? body.permissionMode.trim() : undefined;
      if (rawPerm !== undefined && rawPerm !== 'always-proceed' && rawPerm !== 'ask' && rawPerm !== 'read-only') {
        res.status(400).json({ error: '유효하지 않은 워커 권한 모드입니다.' });
        return;
      }
      const rawName = typeof body.name === 'string' ? body.name.trim() : undefined;
      if (body.name !== undefined && !rawName) {
        res.status(400).json({ error: '워커 이름이 비어 있습니다.' });
        return;
      }
      const worker = await manager.updateWorkerSettings(projectId, workerId, {
        ...(rawName !== undefined ? { name: rawName } : {}),
        ...(rawEngine ? { aiEngine: rawEngine as AiEngine } : {}),
        ...(body.model === null || typeof body.model === 'string' ? { model: body.model } : {}),
        ...(body.reasoningEffort === null || typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {}),
        ...(rawPerm ? { permissionMode: rawPerm as WorkerPermissionMode } : {}),
        ...(typeof body.applyNow === 'boolean' ? { applyNow: body.applyNow } : {}),
      });
      res.json({ worker });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/projects/:projectId/workers/:workerId/logs', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const workerId = paramString(req.params.workerId);
      const rawLast = Number.parseInt(queryString(req.query.last) ?? '8', 10);
      const last = Number.isSafeInteger(rawLast) && rawLast > 0 ? rawLast : 8;
      const logs = await manager.getWorkerLogs(projectId, workerId, last);
      res.json(logs);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/workers/:workerId/input', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const workerId = paramString(req.params.workerId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const decision = body.decision === 'approve' || body.decision === 'deny' ? body.decision : undefined;
      if (!decision) {
        res.status(400).json({ error: 'decision은 approve 또는 deny여야 합니다.' });
        return;
      }
      const worker = await manager.injectWorkerInput(projectId, workerId, decision);
      res.json({ worker });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/workers/:workerId/start', async (req, res) => {
    try {
      const worker = await manager.startWorker(paramString(req.params.projectId), paramString(req.params.workerId));
      res.json({ worker });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/workers/:workerId/stop', async (req, res) => {
    try {
      const worker = await manager.stopWorker(paramString(req.params.projectId), paramString(req.params.workerId));
      res.json({ worker });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/workers/:workerId/messages', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const workerId = paramString(req.params.workerId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const ids = attachmentIds(body.attachmentIds);
      if (!requestId || (!prompt && !ids.length)) {
        res.status(400).json({ error: 'requestId와 prompt가 필요합니다.' });
        return;
      }
      // 없는 프로젝트·워커나 다른 프로젝트 워커는 접수 전 4xx로 거절한다.
      manager.validateWorkerTarget(projectId, workerId);
      const existing = manager.getRequest(projectId, requestId);
      if (existing) {
        res.status(200).json({ request: existing, deduplicated: true });
        return;
      }
      const attachments = ids.length ? await manager.attachments.resolve(projectId, ids) : [];
      const runPromise = manager.sendDirectWorkerMessage(projectId, workerId, requestId, prompt, attachments);
      runPromise.catch(() => {});
      const accepted = manager.getRequest(projectId, requestId);
      res.status(202).json({ request: accepted, deduplicated: false });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/worktree', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const worktreePath = typeof body.worktreePath === 'string' ? body.worktreePath.trim() : '';
      const target = body.target === 'codex'
        ? 'codex' as const
        : body.target && typeof body.target === 'object' && typeof (body.target as Record<string, unknown>).workerId === 'string'
          ? { workerId: String((body.target as Record<string, unknown>).workerId) }
          : undefined;
      if (!target || !worktreePath) {
        res.status(400).json({ error: 'target과 worktreePath가 필요합니다.' });
        return;
      }
      const snapshot = await manager.switchWorktree(projectId, target, worktreePath);
      res.json({ snapshot });
    } catch (error) {
      sendError(res, error);
    }
  });


  app.post('/api/projects/:projectId/requests', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const ids = attachmentIds(body.attachmentIds);
      if (!requestId || (!prompt && !ids.length)) {
        res.status(400).json({ error: 'requestId와 prompt가 필요합니다.' });
        return;
      }
      const existing = manager.getRequest(projectId, requestId);
      if (existing) {
        res.status(200).json({ request: existing, deduplicated: true });
        return;
      }
      // submitRequest가 동기적으로 acceptRequest를 기록한 뒤 비동기 턴을 실행한다.
      manager.getProjectSnapshot(projectId);
      const attachments = ids.length ? await manager.attachments.resolve(projectId, ids) : [];
      const runPromise = manager.submitRequest(projectId, requestId, prompt, attachments);
      runPromise.catch(() => {});
      const accepted = manager.getRequest(projectId, requestId);
      res.status(202).json({ request: accepted, deduplicated: false });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/requests/:requestId/steer', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const requestId = paramString(req.params.requestId);
      const body = req.body ?? {};
      const replyKey = typeof body.replyKey === 'string' ? body.replyKey.trim() : '';
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const ids = attachmentIds(body.attachmentIds);
      const attachments = ids.length ? await manager.attachments.resolve(projectId, ids) : [];
      res.json(await manager.steerRequest(projectId, requestId, replyKey, prompt, attachments));
    } catch (error) { sendError(res, error); }
  });

  app.get('/api/projects/:projectId/requests/:requestId', (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const requestId = paramString(req.params.requestId);
      const request = manager.getRequest(projectId, requestId);
      if (!request) {
        res.status(404).json({ error: '요청을 찾을 수 없습니다.' });
        return;
      }
      const delegations = manager.listDelegations(projectId, requestId);
      res.json({ request, delegations });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/requests/:requestId/reply', (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const requestId = paramString(req.params.requestId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const replyKey = typeof body.replyKey === 'string' ? body.replyKey.trim() : '';
      const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
      if (!replyKey || !answer) {
        res.status(400).json({ error: 'replyKey와 답변 내용(answer)이 필요합니다.' });
        return;
      }
      const existing = manager.getRequest(projectId, requestId);
      if (!existing) {
        res.status(404).json({ error: '요청을 찾을 수 없습니다.' });
        return;
      }
      if (existing.userReplies.some(entry => entry.replyKey === replyKey)) {
        res.status(200).json({ request: existing, deduplicated: true });
        return;
      }
      if (existing.status !== 'waiting_user') {
        res.status(409).json({ error: `사용자 답변 대기 상태가 아닌 요청입니다 (${existing.status}).` });
        return;
      }
      const runPromise = manager.replyToRequest(projectId, requestId, replyKey, answer);
      runPromise.catch(() => {});
      const updated = manager.getRequest(projectId, requestId);
      res.status(202).json({ request: updated, deduplicated: false });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/requests/:requestId/approval', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const requestId = paramString(req.params.requestId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const decision = body.decision === 'approve' || body.decision === 'deny' ? body.decision : undefined;
      if (!decision) {
        res.status(400).json({ error: 'decision은 approve 또는 deny여야 합니다.' });
        return;
      }
      if (body.approvalId !== undefined && typeof body.approvalId !== 'string') {
        res.status(400).json({ error: 'approvalId는 문자열이어야 합니다.' });
        return;
      }
      const request = await manager.resolveWorkerApproval(projectId, requestId, decision, body.approvalId);
      res.json({ request });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/requests/:requestId/cancel', async (req, res) => {
    try {
      const request = await manager.cancelRequest(paramString(req.params.projectId), paramString(req.params.requestId));
      res.json({ request });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/requests/:requestId/resume', (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const requestId = paramString(req.params.requestId);
      const existing = manager.getRequest(projectId, requestId);
      if (!existing) {
        res.status(404).json({ error: '요청을 찾을 수 없습니다.' });
        return;
      }
      const runPromise = manager.resumePendingRequest(projectId, requestId);
      runPromise.catch(() => {});
      res.status(202).json({ request: existing });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/projects/:projectId/handoff', (_req, res) => {
    res.status(405).json({ error: 'PATCH 메서드를 사용해 주세요.' });
  });

  app.post('/api/projects/:projectId/open', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const snap = manager.getProjectSnapshot(projectId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const target = body.target === 'folder' ? 'folder' : undefined;
      if (!target) {
        res.status(400).json({ error: 'target은 folder여야 합니다.' });
        return;
      }
      await launchExternalProjectApp(snap.project.rootPath, target);
      res.json({ ok: true, target });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/projects/:projectId/file-diff', async (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const relPath = queryString(req.query.path) ?? '';
      if (!relPath) {
        res.status(400).json({ error: '파일 경로(path)가 필요합니다.' });
        return;
      }
      const preview = await manager.readProjectFileDiffAsync(projectId, relPath);
      res.json(preview);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.patch('/api/projects/:projectId/handoff', (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const handoff = manager.updateHandoff(projectId, {
        ...(typeof body.goal === 'string' ? { goal: body.goal } : {}),
        ...(Array.isArray(body.designDocs) ? { designDocs: body.designDocs.filter((d): d is string => typeof d === 'string') } : {}),
        ...(typeof body.testCommand === 'string' || body.testCommand === null ? { testCommand: body.testCommand } : {}),
        ...(typeof body.testResult === 'string' ? { testResult: body.testResult } : {}),
        ...(typeof body.nextSteps === 'string' ? { nextSteps: body.nextSteps } : {}),
      });
      res.json({ handoff });
    } catch (error) {
      sendError(res, error);
    }
  });

  const projectSseStreams = new Map<string, { readonly projectId: string; setMinimized: (minimized: boolean, revision: number) => void }>();

  app.post('/api/projects/:projectId/events/visibility', (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      manager.getProjectSnapshot(projectId);
      const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
      const streamId = typeof body.streamId === 'string' ? body.streamId.trim() : '';
      const revision = body.revision;
      if (!streamId || streamId.length > 128 || typeof body.hidden !== 'boolean'
        || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
        res.status(400).json({ error: '유효한 streamId와 hidden 여부가 필요합니다.' });
        return;
      }
      const stream = projectSseStreams.get(streamId);
      if (!stream || stream.projectId !== projectId) {
        res.json({ ok: true, active: false, hidden: body.hidden });
        return;
      }
      stream.setMinimized(body.hidden, revision);
      res.json({ ok: true, active: true, hidden: body.hidden });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/projects/:projectId/events', (req, res) => {
    try {
      const projectId = paramString(req.params.projectId);
      manager.getProjectSnapshot(projectId);
      const afterSeq = parseAfterSeq(req);
      const rawStreamId = queryString(req.query.streamId)?.trim();
      const streamId = rawStreamId && rawStreamId.length <= 128 ? rawStreamId : undefined;
      let minimized = queryString(req.query.minimized) === '1' || queryString(req.query.minimized) === 'true';
      let visibilityRevision = Number(queryString(req.query.visibilityRevision) ?? '0');
      if (!Number.isSafeInteger(visibilityRevision) || visibilityRevision < 0) visibilityRevision = 0;
      const streamEntry = streamId ? {
        projectId,
        setMinimized: (next: boolean, revision: number) => {
          if (revision <= visibilityRevision) return;
          visibilityRevision = revision;
          minimized = next;
        },
      } : undefined;
      if (streamId && streamEntry) {
        projectSseStreams.set(streamId, streamEntry);
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      sseClients.add(res);

      let lastSent = afterSeq;
      const writeEvent = (event: EnrichedProjectEvent): void => {
        if (res.writableEnded || event.projectId !== projectId || event.seq <= lastSent) return;
        lastSent = event.seq;
        res.write(`id: ${event.seq}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
      };

      const buffered: EnrichedProjectEvent[] = [];
      let replaying = true;
      const unsubscribe = manager.subscribeEvents(event => {
        if (event.projectId !== projectId) return;
        if (replaying) buffered.push(event);
        else writeEvent(event);
      });
      const unsubscribeLive = manager.subscribeLive(liveEvent => {
        if (liveEvent.projectId !== projectId || res.writableEnded) return;
        // 창이 최소화된 구독에는 worker 고빈도 출력 조각만 억제하고 상태·승인·일반 진행·usage는 유지한다.
        if (minimized && isHighFrequencyWorkerLiveEvent(liveEvent)) return;
        res.write(`event: ${liveEvent.kind}\ndata: ${JSON.stringify(liveEvent)}\n\n`);
      });

      const sessionTokens = manager.getProjectTokenUsage(projectId);
      res.write(`event: usage.updated\ndata: ${JSON.stringify({ projectId, sessionTokens })}\n\n`);

      for (const past of manager.listProjectEvents(projectId, afterSeq)) {
        writeEvent(past);
      }
      replaying = false;
      for (const live of buffered) {
        writeEvent(live);
      }

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': keepalive\n\n');
      }, 25_000);
      heartbeat.unref();

      req.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
        unsubscribeLive();
        sseClients.delete(res);
        if (streamId && streamEntry && projectSseStreams.get(streamId) === streamEntry) {
          projectSseStreams.delete(streamId);
        }
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  if (options.staticDir) {
    app.use(express.static(options.staticDir));
  }

  const server = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(options.port ?? 0, '127.0.0.1', () => resolve(srv));
    srv.once('error', reject);
  });
  // 클라이언트(브라우저·undici) keep-alive 풀보다 서버 타임아웃을 넉넉히 두어 5초 유휴 직후 ECONNRESET 경합을 방지한다.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  const address = server.address() as AddressInfo;
  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    server,
    port,
    baseUrl,
    token,
    async close(): Promise<void> {
      for (const client of sseClients) {
        try { client.end(); } catch {}
      }
      sseClients.clear();
      await new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()));
      });
    },
  };
}
