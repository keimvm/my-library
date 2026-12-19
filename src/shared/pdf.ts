import { HttpError } from './document-input.js';
import { MAX_ADMIN_PDF_BYTES } from './document-limits.js';

function readMetadata(headers: Headers): Record<string, unknown> {
  const raw = headers.get('X-My-Library-Metadata');
  if (!raw || raw.length > 32 * 1024) throw new HttpError(400, 'PDFの登録情報を確認してください');
  let metadata: unknown;
  try {
    metadata = JSON.parse(decodeURIComponent(raw));
  } catch {
    throw new HttpError(400, 'PDFの登録情報を読み取れません');
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || 'html' in metadata) {
    throw new HttpError(400, 'PDFの登録情報が正しくありません');
  }
  return metadata as Record<string, unknown>;
}

export async function readPdfUpload(request: Request) {
  const metadata = readMetadata(request.headers);
  const declared = request.headers.get('Content-Length');
  const size = metadata.sizeBytes === undefined ? Number(declared) : metadata.sizeBytes;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || !request.body) {
    throw new HttpError(400, 'PDFのサイズを確認してください');
  }
  const tooLarge = new HttpError(413, `PDFは${MAX_ADMIN_PDF_BYTES / 1024 / 1024} MiB以内にしてください`);
  const mismatch = new HttpError(400, 'PDFのサイズが一致しません。もう一度アップロードしてください');
  if (size > MAX_ADMIN_PDF_BYTES || Number(declared) > MAX_ADMIN_PDF_BYTES) throw tooLarge;
  if (declared !== null && Number(declared) !== size) throw mismatch;

  const pdf = new Uint8Array(size);
  const reader = request.body.getReader();
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const end = offset + value.byteLength;
    if (end > size) {
      await reader.cancel();
      throw end > MAX_ADMIN_PDF_BYTES ? tooLarge : mismatch;
    }
    pdf.set(value, offset);
    offset = end;
  }
  if (offset !== size) throw mismatch;
  return { metadata, content: { pdf } };
}

// Since PDF 1.5, startxref can point to a stream object instead of a classic xref table.
export function validatePdf(pdf: Uint8Array): void {
  const header = String.fromCharCode(...pdf.subarray(0, 9));
  const tail = String.fromCharCode(...pdf.subarray(-1024));
  const start = Number(/startxref\s+(\d+)\s+%%EOF[\0\t\n\f\r ]*$/.exec(tail)?.[1]);
  if (/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(header) && start > 0 && start < pdf.length) {
    const xref = String.fromCharCode(...pdf.subarray(start, start + 64));
    if (/^(?:xref|\d+\s+\d+\s+obj)\b/.test(xref)) return;
  }
  throw new HttpError(400, 'PDFの形式が正しくないか、ファイルが破損しています');
}
