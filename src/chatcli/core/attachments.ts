/**
 * CHAT-CLI Attachments Lifecycle Manager
 * Validates MIME & size, stores reference outside JSON commands,
 * and maps attachments to CanonicalContentBlock / ToolReadableFileRef.
 */
import {
  generateId,
  type AttachmentDTO,
  type CanonicalContentBlock,
  type StorageRef,
} from './contracts.ts';
import type { ChatCLIEventBus } from './events.ts';
import type { ChatCLIStore } from './store.ts';

const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB guard
const ALLOWED_PREFIXES = ['image/', 'text/', 'audio/', 'video/'];
const ALLOWED_EXACT = new Set([
  'application/pdf',
  'application/json',
  'application/xml',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

export interface UploadMeta {
  session_id: string;
  filename: string;
  mime_type: string;
  size: number;
  text_preview?: string;
  data_url?: string;
}

export class ChatCLIAttachments {
  private store: ChatCLIStore;
  private events: ChatCLIEventBus;

  constructor(store: ChatCLIStore, events: ChatCLIEventBus) {
    this.store = store;
    this.events = events;
  }

  validate(meta: UploadMeta): void {
    if (!meta.session_id) throw new Error('Attachment requires session_id');
    if (!meta.filename.trim()) throw new Error('Attachment filename is required');
    if (meta.size < 0 || meta.size > MAX_FILE_BYTES) {
      throw new Error(`Attachment exceeds ${MAX_FILE_BYTES / (1024 * 1024)}MB limit`);
    }
    const mime = (meta.mime_type || 'application/octet-stream').toLowerCase();
    const ok =
      ALLOWED_EXACT.has(mime) ||
      ALLOWED_PREFIXES.some((p) => mime.startsWith(p)) ||
      mime === 'application/octet-stream';
    if (!ok) {
      throw new Error(`Unsupported MIME type: ${mime}`);
    }
  }

  upload(meta: UploadMeta): AttachmentDTO {
    this.validate(meta);
    const id = generateId('att');
    const storage_ref = `local://attachments/${meta.session_id}/${id}/${encodeURIComponent(meta.filename)}`;
    const dto: AttachmentDTO = {
      id,
      session_id: meta.session_id,
      filename: meta.filename,
      mime_type: meta.mime_type || 'application/octet-stream',
      size: meta.size,
      storage_ref,
      created_at: new Date().toISOString(),
    };
    const ref: StorageRef = {
      id,
      filename: dto.filename,
      mime_type: dto.mime_type,
      size: dto.size,
      storage_ref,
      text_preview: meta.text_preview?.slice(0, 1200),
      data_url: dto.mime_type.startsWith('image/') && meta.size <= 300_000 ? meta.data_url : undefined,
    };
    const committed = this.store.saveAttachment(dto, ref);
    this.events.notifyCommitted(committed.events);
    return committed.value;
  }

  resolve(id: string): StorageRef | null {
    return this.store.resolveAttachment(id);
  }

  mapToModel(attachmentIds: string[]): CanonicalContentBlock[] {
    const blocks: CanonicalContentBlock[] = [];
    for (const id of attachmentIds) {
      const ref = this.store.resolveAttachment(id);
      if (!ref) continue;
      if (ref.mime_type.startsWith('image/')) {
        blocks.push({
          type: 'image',
          attachment_id: ref.id,
          mime_type: ref.mime_type,
          filename: ref.filename,
          preview_url: ref.data_url,
        });
      } else if (ref.mime_type === 'application/pdf') {
        blocks.push({
          type: 'document',
          attachment_id: ref.id,
          mime_type: ref.mime_type,
          filename: ref.filename,
          size: ref.size,
        });
      } else if (ref.mime_type.startsWith('text/') || ref.mime_type === 'application/json') {
        blocks.push({
          type: 'text',
          text: `[Attached ${ref.filename}]\n${ref.text_preview || '(binary text content)'}`,
        });
      } else {
        blocks.push({
          type: 'file_ref',
          attachment_id: ref.id,
          filename: ref.filename,
          mime_type: ref.mime_type,
          size: ref.size,
        });
      }
    }
    return blocks;
  }
}
