export interface ProjectSummary {
  id: string;
  name: string;
  documentCount: number;
  createdAt: string;
  updatedAt: string;
}

export type DocumentFormat = 'html' | 'pdf';

interface DocumentInfo {
  id: string;
  format: DocumentFormat;
  projectId: string;
  projectName: string;
  title: string;
  summary: string;
  tags: string[];
  source: string | null;
  viewerUrl: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentSummary extends DocumentInfo {
  sizeBytes: number;
  isFavorite: boolean;
  isRead: boolean;
  isUnread: boolean;
  readVersionAt: string | null;
  /** Set while the document is in the trash; null for live documents. */
  deletedAt: string | null;
  trashGeneration: number;
  /** When the daily purge permanently removes a trashed document; null for live documents. */
  purgeAt: string | null;
  snippet?: string;
}

export interface DocumentRow {
  id: string;
  format: DocumentFormat;
  project_id: string;
  project_name: string;
  title: string;
  summary?: string | null;
  tags_json?: string | null;
  source?: string | null;
  /** Keyword searches only: a window of search_text around the earliest match (for snippets), NULL if none. */
  search_text?: string | null;
  r2_key: string;
  content_sha256: string;
  size_bytes: number;
  version: number;
  is_favorite: number;
  read_version_at: string | null;
  read_state_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  trash_generation: number;
}

interface DocumentMetadata {
  project: string;
  title: string;
  summary?: string;
  tags?: string[];
}

export type DocumentContent =
  | { html: string; pdf?: never }
  | { pdf: Uint8Array<ArrayBuffer>; html?: never };

export type CreateDocumentPayload = DocumentMetadata & DocumentContent & { source?: string };

export type UpdateDocumentPayload = Partial<DocumentMetadata> & Partial<DocumentContent> & {
  expectedVersion?: number;
};

export interface DocumentHtmlEdit {
  oldStr: string;
  newStr: string;
}

export interface EditDocumentPayload extends Partial<DocumentMetadata> {
  expectedVersion: number;
  edits: DocumentHtmlEdit[];
}

export interface DocumentWriteResult extends DocumentInfo {
  created: boolean;
}

export interface DocumentContentResult {
  document: DocumentSummary;
  html: string;
}

export interface DocumentStatePatch {
  isRead?: boolean;
  isFavorite?: boolean;
  /** `updatedAt` of the version the owner marked read; a newer revision stays unread. */
  readUpdatedAt?: string;
}

export interface MoveDocumentPayload {
  projectId?: string;
  projectName?: string;
}

export type AuthMode = 'cloudflare-access' | 'local-dev';
