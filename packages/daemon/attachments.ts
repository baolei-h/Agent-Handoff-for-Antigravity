import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  IMAGE_CHUNK_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_PROMPT,
  type ImageAttachment,
} from '../shared/types.ts';
import { atomicWriteJson, dataDir, readJson } from './paths.ts';

interface UploadRecord extends ImageAttachment {
  complete?: boolean;
}

class AttachmentError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
  }
}

function decodeBase64(value: unknown, maxBytes: number): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new AttachmentError(400, '图片分块数据无效');
  }
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length > maxBytes) throw new AttachmentError(400, '图片分块大小无效');
  return bytes;
}

function imageMime(bytes: Buffer): ImageAttachment['mimeType'] | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return undefined;
}

export class AttachmentStore {
  constructor(private readonly root = path.join(dataDir(), 'attachments')) {
    fs.mkdirSync(root, { recursive: true });
  }

  private file(id: string, suffix: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new AttachmentError(400, '附件 ID 无效');
    return path.join(this.root, `${id}.${suffix}`);
  }

  private record(id: string): UploadRecord {
    const record = readJson<UploadRecord | null>(this.file(id, 'json'), null);
    if (!record) throw new AttachmentError(404, '图片附件不存在，请重新添加');
    return record;
  }

  begin(input: { name?: unknown; mimeType?: unknown; size?: unknown }): ImageAttachment {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(String(input.mimeType))) {
      throw new AttachmentError(400, '支持 PNG、JPEG、WebP 和 GIF 图片');
    }
    if (!Number.isSafeInteger(input.size) || Number(input.size) <= 0 || Number(input.size) > MAX_IMAGE_BYTES) {
      throw new AttachmentError(400, '每张图片最多 10 MiB');
    }
    const attachment: ImageAttachment = {
      id: randomUUID(),
      name: String(input.name || 'image').replace(/^.*[\\/]/, '').replace(/[\u0000-\u001f]/g, '').slice(0, 160) || 'image',
      mimeType: input.mimeType as ImageAttachment['mimeType'],
      size: Number(input.size),
      createdAt: Date.now(),
    };
    fs.writeFileSync(this.file(attachment.id, 'part'), Buffer.alloc(0));
    atomicWriteJson(this.file(attachment.id, 'json'), attachment);
    return attachment;
  }

  append(id: string, offset: unknown, data: unknown): { offset: number } {
    const record = this.record(id);
    if (record.complete) throw new AttachmentError(409, '图片已完成上传');
    const bytes = decodeBase64(data, IMAGE_CHUNK_BYTES);
    const file = this.file(id, 'part');
    const size = fs.statSync(file).size;
    if (!Number.isSafeInteger(offset) || Number(offset) < 0 || Number(offset) + bytes.length > record.size) {
      throw new AttachmentError(400, '图片分块位置无效');
    }
    if (Number(offset) < size) {
      const previous = fs.readFileSync(file).subarray(Number(offset), Number(offset) + bytes.length);
      if (!previous.equals(bytes)) throw new AttachmentError(409, '图片分块内容冲突');
      return { offset: size };
    }
    if (offset !== size) throw new AttachmentError(409, '图片分块顺序无效，请重新添加');
    fs.appendFileSync(file, bytes);
    return { offset: size + bytes.length };
  }

  complete(id: string, preview: unknown): ImageAttachment {
    const record = this.record(id);
    if (record.complete) return this.get(id);
    const part = this.file(id, 'part');
    const bytes = fs.readFileSync(fs.existsSync(part) ? part : this.file(id, 'bin'));
    if (bytes.length !== record.size) throw new AttachmentError(400, '图片上传尚未完成');
    if (imageMime(bytes) !== record.mimeType) throw new AttachmentError(400, '图片格式与文件内容不一致');
    if (typeof preview !== 'string' || !preview.startsWith('data:image/png;base64,')) {
      throw new AttachmentError(400, '图片缩略图无效');
    }
    const thumbnail = decodeBase64(preview.slice('data:image/png;base64,'.length), IMAGE_CHUNK_BYTES);
    if (imageMime(thumbnail) !== 'image/png') throw new AttachmentError(400, '图片缩略图格式无效');
    fs.writeFileSync(this.file(id, 'preview'), thumbnail);
    if (fs.existsSync(part)) fs.renameSync(part, this.file(id, 'bin'));
    atomicWriteJson(this.file(id, 'json'), { ...record, complete: true });
    return this.get(id);
  }

  get(id: string): ImageAttachment {
    const { complete, ...attachment } = this.record(id);
    if (!complete || !fs.existsSync(this.file(id, 'bin'))) throw new AttachmentError(404, '图片尚未上传完成');
    return attachment;
  }

  resolve(ids: unknown): ImageAttachment[] {
    if (ids === undefined) return [];
    if (!Array.isArray(ids) || ids.length > MAX_IMAGES_PER_PROMPT || ids.some((id) => typeof id !== 'string')) {
      throw new AttachmentError(400, '每条消息最多添加 5 张图片');
    }
    return [...new Set(ids as string[])].map((id) => this.get(id));
  }

  preview(id: string): { dataUrl: string } {
    this.get(id);
    return { dataUrl: `data:image/png;base64,${fs.readFileSync(this.file(id, 'preview')).toString('base64')}` };
  }

  read(id: string, offset: number): { attachment: ImageAttachment; data: string; offset: number; done: boolean } {
    const attachment = this.get(id);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > attachment.size) throw new AttachmentError(400, '图片读取位置无效');
    const file = fs.openSync(this.file(id, 'bin'), 'r');
    const bytes = Buffer.alloc(Math.min(IMAGE_CHUNK_BYTES, attachment.size - offset));
    try {
      const length = fs.readSync(file, bytes, 0, bytes.length, offset);
      return { attachment, data: bytes.subarray(0, length).toString('base64'), offset: offset + length, done: offset + length === attachment.size };
    } finally {
      fs.closeSync(file);
    }
  }

  image(id: string): { type: 'image'; mimeType: ImageAttachment['mimeType']; data: string } {
    const attachment = this.get(id);
    return { type: 'image', mimeType: attachment.mimeType, data: fs.readFileSync(this.file(id, 'bin')).toString('base64') };
  }

  localPath(id: string): string {
    this.get(id);
    return this.file(id, 'bin');
  }

  prune(referenced: Set<string>): void {
    const cutoff = Date.now() - 24 * 60 * 60_000;
    for (const name of fs.readdirSync(this.root)) {
      if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
      const id = name.slice(0, -5);
      const record = readJson<UploadRecord | null>(this.file(id, 'json'), null);
      if (!record || record.createdAt >= cutoff || referenced.has(id)) continue;
      for (const suffix of ['json', 'bin', 'part', 'preview']) fs.rmSync(this.file(id, suffix), { force: true });
    }
  }
}
