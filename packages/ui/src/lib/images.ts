import { useEffect, useSyncExternalStore } from 'react';
import {
  IMAGE_CHUNK_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_PROMPT,
  type ImageAttachment,
} from '../../../shared/types.ts';
import { ahaClient } from './client.ts';

interface ImageDraft {
  attachments: ImageAttachment[];
  loading: boolean;
  uploading: boolean;
  progress: number;
  loaded?: boolean;
  error?: string;
}

const drafts = new Map<string, ImageDraft>();
const listeners = new Set<() => void>();
const writes = new Map<string, Promise<void>>();
const previews = new Map<string, Promise<string>>();
const loads = new Map<string, Promise<void>>();

function snapshot(key: string): ImageDraft {
  if (!drafts.has(key)) drafts.set(key, { attachments: [], loading: true, uploading: false, progress: 0 });
  return drafts.get(key)!;
}

function update(key: string, patch: Partial<ImageDraft>): void {
  drafts.set(key, { ...snapshot(key), ...patch });
  for (const listener of listeners) listener();
}

function loadDraft(key: string): Promise<void> {
  const pending = loads.get(key);
  if (pending) return pending;
  update(key, { loading: true, error: undefined });
  const request = ahaClient.getAttachmentDraft(key).then((attachments) => {
    update(key, { attachments, loading: false, loaded: true });
  }).catch((error) => {
    update(key, { loading: false, error: `图片草稿读取失败。${error instanceof Error ? error.message : String(error)}` });
    throw error;
  }).finally(() => loads.delete(key));
  loads.set(key, request);
  return request;
}

async function persist(key: string, attachments: ImageAttachment[]): Promise<void> {
  update(key, { attachments, error: undefined });
  const write = (writes.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => ahaClient.setAttachmentDraft(key, attachments));
  writes.set(key, write);
  try {
    await write;
  } catch (error) {
    update(key, { error: `图片草稿保存失败，请重试。${error instanceof Error ? error.message : String(error)}` });
    throw error;
  } finally {
    if (writes.get(key) === write) writes.delete(key);
  }
}

function blobDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('无法读取图片文件'));
    reader.readAsDataURL(blob);
  });
}

async function thumbnail(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 160 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法生成图片预览');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function upload(file: File, onProgress: (value: number) => void): Promise<ImageAttachment> {
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) throw new Error('支持 PNG、JPEG、WebP 和 GIF 图片');
  if (!file.size || file.size > MAX_IMAGE_BYTES) throw new Error(`${file.name} 超过 10 MiB 或为空文件`);
  const preview = await thumbnail(file);
  const result = await ahaClient.api<{ attachment: ImageAttachment }>('POST', '/api/attachments', {
    name: file.name, mimeType: file.type, size: file.size,
  });
  const id = result.attachment.id;
  let offset = 0;
  while (offset < file.size) {
    const dataUrl = await blobDataUrl(file.slice(offset, offset + IMAGE_CHUNK_BYTES));
    const body = { offset, data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
    const chunk = await ahaClient.api<{ offset: number }>('PUT', `/api/attachments/${id}/chunks`, body);
    offset = chunk.offset;
    onProgress(Math.round(offset / file.size * 100));
  }
  const completed = await ahaClient.api<{ attachment: ImageAttachment }>('POST', `/api/attachments/${id}/complete`, { preview });
  previews.set(id, Promise.resolve(preview));
  return completed.attachment;
}

export function imagePreview(id: string): Promise<string> {
  if (!previews.has(id)) {
    const request = ahaClient.api<{ dataUrl: string }>('GET', `/api/attachments/${id}/preview`)
      .then((result) => result.dataUrl)
      .catch((error) => {
        previews.delete(id);
        throw error;
      });
    previews.set(id, request);
  }
  return previews.get(id)!;
}

export async function originalImage(attachment: ImageAttachment): Promise<Blob> {
  const chunks: ArrayBuffer[] = [];
  let offset = 0;
  while (offset < attachment.size) {
    const result = await ahaClient.api<{ data: string; offset: number; done: boolean }>('GET', `/api/attachments/${attachment.id}?offset=${offset}`);
    if (result.offset <= offset) throw new Error('图片读取未完成，请重试');
    chunks.push(Uint8Array.from(atob(result.data), (character) => character.charCodeAt(0)).buffer as ArrayBuffer);
    offset = result.offset;
  }
  return new Blob(chunks, { type: attachment.mimeType });
}

export function clipboardImages(event: React.ClipboardEvent): File[] {
  return Array.from(event.clipboardData.items)
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

export function useImageDraft(key: string) {
  const draft = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => snapshot(key),
  );

  useEffect(() => {
    if (!snapshot(key).loaded) void loadDraft(key).catch(() => undefined);
  }, [key]);

  const addFiles = async (files: File[]) => {
    if (snapshot(key).uploading || snapshot(key).loading) return;
    update(key, { uploading: true, progress: 0, error: undefined });
    try {
      if (!snapshot(key).loaded) await loadDraft(key);
      if (files.length + snapshot(key).attachments.length > MAX_IMAGES_PER_PROMPT) throw new Error('每条消息最多添加 5 张图片');
      for (const file of files) {
        const attachment = await upload(file, (progress) => update(key, { progress }));
        await persist(key, [...snapshot(key).attachments, attachment]);
      }
    } catch (error) {
      update(key, { error: error instanceof Error ? error.message : String(error) });
    } finally {
      update(key, { uploading: false });
    }
  };

  return {
    ...draft,
    busy: draft.loading || draft.uploading,
    addFiles,
    clear: () => persist(key, []),
    remove: (id: string) => persist(key, snapshot(key).attachments.filter((image) => image.id !== id)),
    retry: () => snapshot(key).loaded ? persist(key, snapshot(key).attachments) : loadDraft(key),
    restore: async (attachments: ImageAttachment[]) => {
      if (!snapshot(key).loaded) await loadDraft(key);
      const merged = [...new Map([...snapshot(key).attachments, ...attachments].map((image) => [image.id, image])).values()];
      if (merged.length > MAX_IMAGES_PER_PROMPT) throw new Error('每条消息最多添加 5 张图片');
      await persist(key, merged);
    },
  };
}
