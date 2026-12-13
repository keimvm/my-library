export interface ProjectSummary {
  id: string;
  name: string;
  documentCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentSummary {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  summary: string;
  tags: string[];
  source: string | null;
  viewerUrl: string;
  version: number;
  sizeBytes: number;
  isFavorite: boolean;
  isRead: boolean;
  isUnread: boolean;
  readVersionAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Set while the document is in the trash; null for live documents. */
  deletedAt: string | null;
  /** When the daily purge permanently removes a trashed document; null for live documents. */
  purgeAt: string | null;
  snippet?: string;
}

export interface DocumentRow {
  id: string;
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
}

export interface CreateDocumentPayload {
  project: string;
  title: string;
  html: string;
  summary?: string;
  tags?: string[];
  source?: string;
}

export interface UpdateDocumentPayload {
  expectedVersion?: number;
  project?: string;
  title?: string;
  html?: string;
  summary?: string;
  tags?: string[];
}

export interface DocumentHtmlEdit {
  oldStr: string;
  newStr: string;
}

export interface EditDocumentPayload {
  expectedVersion: number;
  edits: DocumentHtmlEdit[];
  project?: string;
  title?: string;
  summary?: string;
  tags?: string[];
}

export interface DocumentWriteResult {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  summary: string;
  tags: string[];
  source: string | null;
  viewerUrl: string;
  version: number;
  createdAt: string;
  updatedAt: string;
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
