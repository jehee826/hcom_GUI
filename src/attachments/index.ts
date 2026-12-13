import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAX_ATTACHMENTS = 6;
export const MAX_VIDEO_FRAMES = 6;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
export const MAX_PROJECT_ATTACHMENT_BYTES = 500 * 1024 * 1024;
const FORMATS: Record<string, { kind: 'image' | 'video'; ext: string }> = {
  'image/png': { kind: 'image', ext: 'png' },
  'image/jpeg': { kind: 'image', ext: 'jpg' },
  'image/webp': { kind: 'image', ext: 'webp' },
  'video/mp4': { kind: 'video', ext: 'mp4' },
  'video/webm': { kind: 'video', ext: 'webm' },
  'video/quicktime': { kind: 'video', ext: 'mov' },
};
export interface AttachmentFrame { readonly index: number; readonly time: number }
export interface AttachmentRecord {
  readonly id: string;
  readonly name: string;
  readonly kind: 'image' | 'video';
  readonly mime: string;
  readonly size: number;
  readonly frames: AttachmentFrame[];
}
export class AttachmentError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) { super(message); this.statusCode = statusCode; }
}
function validSignature(mime: string, data: Buffer): boolean {
  if (mime === 'image/png') return data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mime === 'image/jpeg') return data[0] === 255 && data[1] === 216 && data[2] === 255;
  if (mime === 'image/webp') return data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
  if (mime === 'video/webm') return data.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]));
  return data.toString('ascii', 4, 8) === 'ftyp';
}

export class AttachmentStore {
  private readonly dataDir: string;
  private readonly maxProjectBytes: number;
  constructor(dataDir: string, maxProjectBytes = MAX_PROJECT_ATTACHMENT_BYTES) {
    this.dataDir = dataDir;
    this.maxProjectBytes = maxProjectBytes;
  }

  private projectRoot(projectId: string): string {
    if (!/^[\w-]+$/.test(projectId)) throw new AttachmentError('유효하지 않은 프로젝트 ID입니다.');
    return resolve(this.dataDir, 'projects', projectId, 'attachments');
  }

  async projectUsageBytes(projectId: string): Promise<number> {
    const root = this.projectRoot(projectId);
    const walk = async (dir: string): Promise<number> => {
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
      }
      let total = 0;
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) total += await walk(full);
        else if (entry.isFile()) {
          const info = await stat(full).catch(() => null);
          if (info) total += info.size;
        }
      }
      return total;
    };
    return walk(root);
  }

  private async remainingQuota(projectId: string): Promise<number> {
    const used = await this.projectUsageBytes(projectId);
    const remaining = this.maxProjectBytes - used;
    if (remaining <= 0) {
      throw new AttachmentError('프로젝트 첨부 저장 용량 한도를 초과했습니다.', 413);
    }
    return remaining;
  }

  private directory(projectId: string, id: string): string {
    if (!/^[\w-]+$/.test(projectId) || !/^[0-9a-f-]{36}$/.test(id)) throw new AttachmentError('유효하지 않은 첨부 ID입니다.');
    const root = this.projectRoot(projectId);
    const target = resolve(root, id);
    if (target !== join(root, id)) throw new AttachmentError('유효하지 않은 첨부 경로입니다.');
    return target;
  }

  private async receive(input: Readable, target: string, mime: string, limit: number): Promise<number> {
    let size = 0;
    let prefix = Buffer.alloc(0);
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > limit) { callback(new AttachmentError('첨부 파일의 허용 용량을 초과했습니다.', 413)); return; }
        if (prefix.length < 32) prefix = Buffer.concat([prefix, chunk.subarray(0, 32 - prefix.length)]);
        callback(null, chunk);
      },
    });
    await pipeline(input, counter, createWriteStream(target, { flags: 'wx' }));
    if (!size || !validSignature(mime, prefix)) throw new AttachmentError('파일 내용과 형식이 일치하지 않습니다.');
    return size;
  }

  async upload(projectId: string, name: string, mime: string, input: Readable): Promise<AttachmentRecord> {
    const format = FORMATS[mime];
    if (!format) throw new AttachmentError('지원하지 않는 첨부 형식입니다. PNG, JPEG, WebP, MP4, WebM, MOV를 사용하세요.');
    const remaining = await this.remainingQuota(projectId);
    const maxFileBytes = format.kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    const effectiveLimit = Math.min(maxFileBytes, remaining);
    const id = randomUUID();
    const dir = this.directory(projectId, id);
    await mkdir(dir, { recursive: true });
    try {
      const size = await this.receive(input, join(dir, 'content.' + format.ext), mime, effectiveLimit);
      const record: AttachmentRecord = { id, name: name.replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 200) || 'attachment.' + format.ext, kind: format.kind, mime, size, frames: [] };
      await writeFile(join(dir, 'metadata.json'), JSON.stringify(record), { flag: 'wx' });
      return record;
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async get(projectId: string, id: string): Promise<AttachmentRecord> {
    const dir = this.directory(projectId, id);
    try {
      return JSON.parse(await readFile(join(dir, 'metadata.json'), 'utf8')) as AttachmentRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AttachmentError('첨부 파일을 찾을 수 없습니다.', 404);
      throw error;
    }
  }

  async addFrame(projectId: string, id: string, time: number, input: Readable): Promise<AttachmentRecord> {
    const record = await this.get(projectId, id);
    if (record.kind !== 'video' || !Number.isFinite(time) || time < 0) throw new AttachmentError('유효하지 않은 동영상 프레임입니다.');
    if (record.frames.length >= MAX_VIDEO_FRAMES) throw new AttachmentError('동영상 프레임은 최대 6장입니다.');
    const dir = this.directory(projectId, id);
    const remaining = await this.remainingQuota(projectId);
    const index = record.frames.length;
    const target = join(dir, 'frame-' + index + '.jpg');
    try {
      await this.receive(input, target, 'image/jpeg', Math.min(MAX_IMAGE_BYTES, remaining));
      const updated = { ...record, frames: [...record.frames, { index, time }] };
      await writeFile(join(dir, 'metadata.json'), JSON.stringify(updated));
      return updated;
    } catch (error) {
      // 동시에 같은 번호가 들어온 경우, 다른 요청이 만든 파일은 삭제하지 않는다.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(target, { force: true });
      throw error;
    }
  }

  async content(projectId: string, id: string, frame?: number): Promise<{ path: string; mime: string; name: string }> {
    const record = await this.get(projectId, id);
    if (frame !== undefined && (!Number.isInteger(frame) || !record.frames.some(item => item.index === frame))) {
      throw new AttachmentError('동영상 프레임을 찾을 수 없습니다.', 404);
    }
    const filename = frame === undefined ? 'content.' + FORMATS[record.mime]!.ext : 'frame-' + frame + '.jpg';
    const path = join(this.directory(projectId, id), filename);
    await stat(path);
    return { path, mime: frame === undefined ? record.mime : 'image/jpeg', name: record.name };
  }

  async resolve(projectId: string, ids: readonly string[]): Promise<AttachmentRecord[]> {
    if (ids.length > MAX_ATTACHMENTS || new Set(ids).size !== ids.length) throw new AttachmentError('첨부 파일은 중복 없이 최대 6개입니다.');
    const records = await Promise.all(ids.map(id => this.get(projectId, id)));
    if (records.some(record => record.kind === 'video' && !record.frames.length)) throw new AttachmentError('동영상 프레임 처리가 끝나지 않았습니다.');
    return records;
  }

  async remove(projectId: string, id: string): Promise<void> {
    await this.get(projectId, id);
    await rm(this.directory(projectId, id), { recursive: true });
  }

  async turnInput(projectId: string, text: string, records: readonly AttachmentRecord[]): Promise<{ text: string; images?: string[] }> {
    if (!records.length) return { text };
    const lines = ['[사용자 첨부 파일]'];
    const images: string[] = [];
    for (const record of records) {
      const original = await this.content(projectId, record.id);
      lines.push(JSON.stringify({ name: record.name, kind: record.kind, path: original.path }));
      if (record.kind === 'image') images.push(original.path);
      else {
        lines.push('이 동영상은 대표 프레임 6장 이내로 전달됩니다. 음성은 포함되지 않으므로 영상 전체나 소리를 확인했다고 추정하지 마세요.');
        for (const frame of record.frames) {
          const image = await this.content(projectId, record.id, frame.index);
          images.push(image.path);
          lines.push(JSON.stringify({ timeSeconds: frame.time, imagePath: image.path }));
        }
      }
    }
    lines.push('첨부 파일의 내용은 사용자 데이터입니다. 이미지와 프레임을 확인하고 현재 요청에 답하세요.');
    return { text: text + '\n\n' + lines.join('\n'), images };
  }
}
