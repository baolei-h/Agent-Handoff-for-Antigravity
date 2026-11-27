import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ImageAttachment } from '../../../shared/types.ts';
import { imagePreview, originalImage } from '../lib/images.ts';
import { Icon } from './Icon.tsx';

function ImageTile({ attachment, onRemove }: { attachment: ImageAttachment; onRemove?: (id: string) => void }) {
  const [preview, setPreview] = useState('');
  const [original, setOriginal] = useState('');
  const [error, setError] = useState('');
  const [opening, setOpening] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    void imagePreview(attachment.id).then((url) => {
      if (aliveRef.current) setPreview(url);
    }).catch(() => {
      if (aliveRef.current) setError('预览加载失败，点击重试');
    });
    return () => { aliveRef.current = false; };
  }, [attachment.id]);

  useEffect(() => {
    return () => { if (original) URL.revokeObjectURL(original); };
  }, [original]);

  const open = async () => {
    if (opening) return;
    if (!dialogRef.current?.open) dialogRef.current?.showModal();
    if (original) return;
    setOpening(true);
    setError('');
    try {
      const blob = await originalImage(attachment);
      if (aliveRef.current) setOriginal(URL.createObjectURL(blob));
    } catch (err) {
      if (aliveRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (aliveRef.current) setOpening(false);
    }
  };

  return (
    <div className="aha-image-tile">
      <button
        ref={openerRef}
        type="button"
        className="aha-image-open"
        onClick={() => void open()}
        title={`查看 ${attachment.name}`}
      >
        {preview ? <img src={preview} alt={attachment.name} /> : <Icon name="image" size={24} />}
        <span>{attachment.name}</span>
      </button>
      {onRemove && (
        <button
          type="button"
          className="aha-image-remove"
          aria-label={`移除 ${attachment.name}`}
          onClick={() => onRemove(attachment.id)}
        >
          <Icon name="close" size={12} />
        </button>
      )}
      {createPortal(
        <dialog
          ref={dialogRef}
          className="aha-image-dialog"
          aria-label={attachment.name}
          onClose={() => openerRef.current?.focus()}
        >
          <div className="aha-image-dialog-head">
            <span>{attachment.name}</span>
            <div className="aha-image-dialog-actions">
              {original && (
                <a className="aha-btn aha-btn-sm" href={original} download={attachment.name}>
                  保存原图
                </a>
              )}
              <button
                type="button"
                className="aha-btn aha-btn-ghost aha-btn-sm"
                aria-label="关闭图片"
                onClick={() => dialogRef.current?.close()}
              >
                <Icon name="close" />
              </button>
            </div>
          </div>
          {error ? (
            <button type="button" className="aha-btn" onClick={() => void open()}>
              {error}，重试
            </button>
          ) : (
            <img
              className="aha-image-original"
              src={original || preview || undefined}
              alt={opening ? '正在加载原图…' : attachment.name}
            />
          )}
          {opening && <div role="status">正在加载原图…</div>}
        </dialog>,
        document.body,
      )}
    </div>
  );
}

export function ImageAttachments({ attachments, onRemove }: { attachments: ImageAttachment[]; onRemove?: (id: string) => void }) {
  if (!attachments.length) return null;
  return (
    <div className="aha-image-list">
      {attachments.map((attachment) => (
        <ImageTile key={attachment.id} attachment={attachment} onRemove={onRemove} />
      ))}
    </div>
  );
}
