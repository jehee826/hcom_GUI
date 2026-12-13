import { t } from './i18n.js';

export interface ChatAttachment {
  id: string; name: string; kind: 'image' | 'video'; mime: string; size: number;
  frames: Array<{ index: number; time: number }>;
}
interface DraftAttachment {
  key: string; name: string; kind: 'image' | 'video'; url: string; thumbnail?: string;
  status: string; record?: ChatAttachment; error?: string; abort: AbortController;
}
interface AttachmentContext {
  getProjectId(): string | null;
  getConfig(): { baseUrl: string; token: string };
  onChange(): void;
  onError(message: string): void;
}
const FORMATS: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };

function fileSize(bytes: number): string {
  return bytes < 1024 * 1024 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

export function attachmentUrl(config: { baseUrl: string; token: string }, projectId: string, attachment: ChatAttachment, thumbnail = false): string {
  const suffix = thumbnail && attachment.kind === 'video' ? '/frames/0' : '/content';
  return config.baseUrl + '/api/projects/' + encodeURIComponent(projectId) + '/attachments/' + attachment.id + suffix;
}

const MAX_MEDIA_CACHE = 64;
const MAX_MEDIA_CACHE_BYTES = 64 * 1024 * 1024;
const mediaBlobCache = new Map<string, { url: string; bytes: number }>();
let mediaBlobCacheBytes = 0;
const mediaInflight = new Map<string, Promise<{ url: string; transient: boolean } | null>>();

function evictMediaCache(incomingBytes: number): void {
  while (
    mediaBlobCache.size > 0
    && (mediaBlobCache.size >= MAX_MEDIA_CACHE || mediaBlobCacheBytes + incomingBytes > MAX_MEDIA_CACHE_BYTES)
  ) {
    const oldestKey = mediaBlobCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = mediaBlobCache.get(oldestKey);
    mediaBlobCache.delete(oldestKey);
    if (oldest) {
      mediaBlobCacheBytes = Math.max(0, mediaBlobCacheBytes - oldest.bytes);
      URL.revokeObjectURL(oldest.url);
    }
  }
}

async function loadAuthorizedMediaUrl(url: string, token: string): Promise<{ url: string; transient: boolean } | null> {
  if (url.startsWith('blob:') || url.startsWith('data:')) return { url, transient: false };
  const cached = mediaBlobCache.get(url);
  if (cached) {
    mediaBlobCache.delete(url);
    mediaBlobCache.set(url, cached);
    return { url: cached.url, transient: false };
  }
  const pending = mediaInflight.get(url);
  if (pending) return pending;
  const task = (async () => {
    try {
      const res = await fetch(url, {
        headers: { 'x-hcom-token': token },
        cache: 'no-store',
        credentials: 'omit',
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      if (blob.size > MAX_MEDIA_CACHE_BYTES) {
        return { url: objectUrl, transient: true };
      }
      evictMediaCache(blob.size);
      mediaBlobCache.set(url, { url: objectUrl, bytes: blob.size });
      mediaBlobCacheBytes += blob.size;
      return { url: objectUrl, transient: false };
    } catch {
      return null;
    } finally {
      mediaInflight.delete(url);
    }
  })();
  mediaInflight.set(url, task);
  return task;
}

let previewDialog: HTMLDialogElement | null = null;
let previewTransientUrl: string | null = null;
function previewAttachment(url: string, name: string, kind: 'image' | 'video', token?: string): void {
  if (!previewDialog) {
    previewDialog = document.createElement('dialog');
    previewDialog.className = 'attachment-preview-dialog';
    previewDialog.addEventListener('click', event => { if (event.target === previewDialog) previewDialog?.close(); });
    previewDialog.addEventListener('close', () => {
      previewDialog?.querySelector('video')?.pause();
      previewDialog?.replaceChildren();
      if (previewTransientUrl) {
        URL.revokeObjectURL(previewTransientUrl);
        previewTransientUrl = null;
      }
    });
    document.body.appendChild(previewDialog);
  }
  if (previewTransientUrl) {
    URL.revokeObjectURL(previewTransientUrl);
    previewTransientUrl = null;
  }
  const head = document.createElement('div');
  head.className = 'attachment-preview-head';
  const title = document.createElement('strong');
  title.textContent = name;
  const close = document.createElement('button');
  close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', t('닫기'));
  close.addEventListener('click', () => previewDialog?.close());
  head.append(title, close);
  const media = kind === 'video' ? document.createElement('video') : document.createElement('img');
  if (url.startsWith('blob:') || url.startsWith('data:') || !token) {
    media.src = url;
  } else {
    void loadAuthorizedMediaUrl(url, token).then(resolved => {
      if (!resolved) return;
      if (media.isConnected) {
        media.src = resolved.url;
        if (resolved.transient) previewTransientUrl = resolved.url;
      } else if (resolved.transient) {
        URL.revokeObjectURL(resolved.url);
      }
    });
  }
  if (media instanceof HTMLVideoElement) { media.controls = true; media.preload = 'metadata'; }
  else media.alt = name;
  previewDialog.replaceChildren(head, media);
  previewDialog.setAttribute('aria-label', t('{name} 미리보기', { name }));
  previewDialog.showModal();
}

export function renderMessageAttachments(records: readonly ChatAttachment[], config: { baseUrl: string; token: string }, projectId: string): HTMLElement {
  const list = document.createElement('div');
  list.className = 'message-attachments';
  for (const record of records) {
    const card = document.createElement('button');
    card.type = 'button'; card.className = 'attachment-message-card';
    card.setAttribute('aria-label', t('{name} 미리보기', { name: record.name }));
    const image = document.createElement('img');
    const thumbUrl = attachmentUrl(config, projectId, record, true);
    void loadAuthorizedMediaUrl(thumbUrl, config.token).then(resolved => {
      if (!resolved) return;
      if (resolved.transient) {
        image.addEventListener('load', () => { URL.revokeObjectURL(resolved.url); }, { once: true });
        image.addEventListener('error', () => { URL.revokeObjectURL(resolved.url); }, { once: true });
      }
      image.src = resolved.url;
    });
    image.alt = record.name; image.loading = 'lazy';
    const name = document.createElement('strong');
    name.textContent = record.name;
    const meta = document.createElement('small');
    meta.textContent = fileSize(record.size) + (record.kind === 'video' ? ' · ' + t('대표 프레임 {count}장 · 음성 제외', { count: record.frames.length }) : '');
    card.append(image, name, meta);
    card.addEventListener('click', () => previewAttachment(attachmentUrl(config, projectId, record), record.name, record.kind, config.token));
    list.appendChild(card);
  }
  return list;
}

function mediaEvent(video: HTMLVideoElement, eventName: string, signal: AbortSignal, action?: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); video.removeEventListener(eventName, done); video.removeEventListener('error', failed); signal.removeEventListener('abort', aborted); };
    const done = () => { cleanup(); resolve(); };
    const failed = () => { cleanup(); reject(new Error(t('이 동영상을 읽을 수 없습니다. MP4 또는 WebM 파일을 확인해 주세요.'))); };
    const aborted = () => { cleanup(); reject(new DOMException('Aborted', 'AbortError')); };
    const timer = setTimeout(failed, 15000);
    video.addEventListener(eventName, done, { once: true }); video.addEventListener('error', failed, { once: true });
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
    else action?.();
  });
}

async function videoFrames(file: File, signal: AbortSignal): Promise<Array<{ time: number; blob: Blob }>> {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true; video.preload = 'auto';
  try {
    await mediaEvent(video, 'loadedmetadata', signal, () => { video.src = url; });
    // 일부 WebM은 끝부분을 탐색해야 재생 시간이 확정된다.
    if (!Number.isFinite(video.duration)) await mediaEvent(video, 'seeked', signal, () => { video.currentTime = 1e10; });
    if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error(t('동영상 재생 시간을 확인할 수 없습니다.'));
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d')!;
    const frames: Array<{ time: number; blob: Blob }> = [];
    const count = Math.min(6, Math.max(1, Math.ceil(video.duration)));
    for (let index = 0; index < count; index++) {
      const time = Math.min(Math.max(0, video.duration - .05), video.duration * (index + .5) / count);
      if (Math.abs(video.currentTime - time) > .001 || video.readyState < 2) {
        await mediaEvent(video, 'seeked', signal, () => { video.currentTime = time; });
      }
      signal.throwIfAborted();
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error(t('동영상 프레임을 만들 수 없습니다.'))), 'image/jpeg', .86));
      frames.push({ time: Math.round(time * 1000) / 1000, blob });
    }
    return frames;
  } finally {
    video.pause(); video.removeAttribute('src'); video.load(); URL.revokeObjectURL(url);
  }
}

export class AttachmentComposer {
  private readonly context: AttachmentContext;
  private readonly drafts = new Map<string, DraftAttachment[]>();
  private readonly sending = new Set<string>();
  constructor(context: AttachmentContext) { this.context = context; }

  hasFiles(projectId: string | null): boolean { return Boolean(projectId && this.drafts.get(projectId)?.length); }
  isBlocked(projectId: string | null): boolean {
    return Boolean(projectId && (this.sending.has(projectId) || this.drafts.get(projectId)?.some(item => !item.record)));
  }
  records(projectId: string): ChatAttachment[] { return (this.drafts.get(projectId) ?? []).flatMap(item => item.record ? [item.record] : []); }
  setSending(projectId: string, value: boolean): void {
    if (value) this.sending.add(projectId); else this.sending.delete(projectId);
    this.changed();
  }
  private changed(): void { this.render(); this.context.onChange(); }

  mount(): void {
    const input = document.getElementById('attachmentInput') as HTMLInputElement;
    document.getElementById('attachBtn')!.addEventListener('click', () => input.click());
    input.addEventListener('change', () => { if (input.files) this.addFiles([...input.files]); input.value = ''; });
    const card = document.getElementById('composerCard')!;
    card.addEventListener('dragover', event => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault(); card.classList.add('is-file-dragover');
    });
    card.addEventListener('dragleave', event => { if (!card.contains(event.relatedTarget as Node | null)) card.classList.remove('is-file-dragover'); });
    card.addEventListener('drop', event => {
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault(); card.classList.remove('is-file-dragover');
      this.addFiles([...event.dataTransfer.files]);
    });
    document.getElementById('promptInput')!.addEventListener('paste', event => {
      const files = [...(event.clipboardData?.files ?? [])];
      if (!files.length) return;
      event.preventDefault(); this.addFiles(files);
    });
    this.render();
  }

  addFiles(files: File[]): void {
    const projectId = this.context.getProjectId();
    if (!projectId || this.sending.has(projectId)) return;
    const list = this.drafts.get(projectId) ?? [];
    this.drafts.set(projectId, list);
    for (const file of files) {
      if (list.length >= 6) { this.context.onError(t('첨부 파일은 최대 6개입니다.')); break; }
      const mime = file.type || FORMATS[file.name.split('.').at(-1)?.toLowerCase() ?? ''] || '';
      if (!Object.values(FORMATS).includes(mime)) { this.context.onError(t('PNG, JPEG, WebP, MP4, WebM, MOV 파일을 첨부하세요.')); continue; }
      const kind = mime.startsWith('video/') ? 'video' : 'image';
      if (file.size > (kind === 'video' ? 100 : 20) * 1024 * 1024) { this.context.onError(t('사진은 20MB, 동영상은 100MB까지 첨부할 수 있습니다.')); continue; }
      const draft: DraftAttachment = { key: crypto.randomUUID(), name: file.name, kind, url: URL.createObjectURL(file), status: t('첨부 준비 중…'), abort: new AbortController() };
      list.push(draft);
      void this.prepare(projectId, draft, file, mime);
    }
    this.changed();
  }

  private async upload(projectId: string, suffix: string, body: Blob, mime: string, signal: AbortSignal): Promise<ChatAttachment> {
    const config = this.context.getConfig();
    const response = await fetch(config.baseUrl + '/api/projects/' + encodeURIComponent(projectId) + '/attachments' + suffix, {
      method: 'POST', headers: { 'x-hcom-token': config.token, 'content-type': mime }, body, signal, credentials: 'omit',
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || t('첨부 파일을 업로드하지 못했습니다.'));
    return data.attachment as ChatAttachment;
  }

  private async prepare(projectId: string, draft: DraftAttachment, file: File, mime: string): Promise<void> {
    let uploadedId: string | undefined;
    try {
      const signal = draft.abort.signal;
      const frames = draft.kind === 'video' ? await videoFrames(file, signal) : [];
      if (draft.kind === 'image') { const bitmap = await createImageBitmap(file); bitmap.close(); }
      signal.throwIfAborted();
      if (frames[0]) draft.thumbnail = URL.createObjectURL(frames[0].blob);
      draft.status = t('업로드 중…'); this.changed();
      let record = await this.upload(projectId, '?name=' + encodeURIComponent(file.name), file, mime, signal);
      uploadedId = record.id;
      for (const frame of frames) record = await this.upload(projectId, '/' + record.id + '/frames?time=' + frame.time, frame.blob, 'image/jpeg', signal);
      signal.throwIfAborted();
      draft.record = record; draft.status = fileSize(record.size);
    } catch (error) {
      if (uploadedId) void this.removeUploaded(projectId, uploadedId);
      if (!draft.abort.signal.aborted) {
        draft.error = error instanceof Error ? error.message : t('첨부 파일을 준비하지 못했습니다.');
        draft.status = t('첨부 실패');
        this.context.onError(draft.error);
      }
    } finally { this.changed(); }
  }

  private async removeUploaded(projectId: string, id: string): Promise<void> {
    const config = this.context.getConfig();
    await fetch(config.baseUrl + '/api/projects/' + encodeURIComponent(projectId) + '/attachments/' + id, {
      method: 'DELETE', headers: { 'x-hcom-token': config.token }, credentials: 'omit',
    }).catch(() => {});
  }
  clear(projectId: string, deleteUploaded = false): void {
    for (const item of this.drafts.get(projectId) ?? []) {
      item.abort.abort(); URL.revokeObjectURL(item.url);
      if (item.thumbnail) URL.revokeObjectURL(item.thumbnail);
      if (deleteUploaded && item.record) void this.removeUploaded(projectId, item.record.id);
    }
    this.drafts.delete(projectId); this.changed();
  }
  render(): void {
    const list = document.getElementById('composerAttachments');
    if (!list) return;
    const projectId = this.context.getProjectId();
    const drafts = projectId ? this.drafts.get(projectId) ?? [] : [];
    list.replaceChildren(); list.hidden = !drafts.length;
    const hint = document.getElementById('attachmentHint')!;
    hint.hidden = !drafts.length;
    hint.textContent = drafts.some(item => item.kind === 'video')
      ? t('동영상은 최대 6개 대표 프레임으로 전달하며 음성은 포함하지 않습니다.')
      : t('최대 6개 · 사진 20MB · 동영상 100MB');
    const button = document.getElementById('attachBtn') as HTMLButtonElement;
    button.disabled = !projectId || this.sending.has(projectId) || drafts.length >= 6;
    for (const draft of drafts) {
      const chip = document.createElement('div');
      chip.className = 'attachment-draft' + (draft.error ? ' is-error' : '');
      chip.dataset.attachmentKey = draft.key;
      const preview = document.createElement('button');
      preview.type = 'button'; preview.className = 'attachment-draft-preview';
      preview.setAttribute('aria-label', t('{name} 미리보기', { name: draft.name }));
      const thumbnail = draft.kind === 'image' ? draft.url : draft.thumbnail;
      if (thumbnail) { const image = document.createElement('img'); image.src = thumbnail; image.alt = draft.name; preview.appendChild(image); }
      else preview.textContent = t('동영상');
      preview.addEventListener('click', () => previewAttachment(draft.url, draft.name, draft.kind));
      const meta = document.createElement('div');
      const name = document.createElement('strong'); name.textContent = draft.name;
      const status = document.createElement('small'); status.textContent = draft.status;
      status.title = draft.error ?? draft.status;
      meta.append(name, status);
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'attachment-remove'; remove.textContent = '×';
      remove.setAttribute('aria-label', t('{name} 첨부 삭제', { name: draft.name }));
      remove.disabled = Boolean(projectId && this.sending.has(projectId));
      remove.addEventListener('click', () => {
        draft.abort.abort(); URL.revokeObjectURL(draft.url);
        if (draft.thumbnail) URL.revokeObjectURL(draft.thumbnail);
        this.drafts.set(projectId!, drafts.filter(item => item !== draft));
        if (draft.record) void this.removeUploaded(projectId!, draft.record.id);
        this.changed();
      });
      chip.append(preview, meta, remove); list.appendChild(chip);
    }
  }
}
