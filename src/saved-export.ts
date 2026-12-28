import { inflateRawSync } from 'node:zlib';
import { GatewayError } from './errors.js';

/** Renders saved shapes with Penpot's own exporter service, without an editor. */
export interface SavedExportOptions { shapeIds: string[]; format: 'png' | 'svg' | 'pdf'; scale: number; draft: boolean; }
export interface SavedShape { id: string; name: string; pageId: string; }

export const maxExportBytes = 24 * 1024 * 1024;
export const exportMime = { png: 'image/png', svg: 'image/svg+xml', pdf: 'application/pdf' } as const;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function unusable(): never {
  throw new GatewayError('EXPORT_FAILED', 'Penpot returned an unusable export. Export from an open document instead.');
}

// The exporter reads Transit. Every string here is a checked ID or a constant, so nothing needs escaping.
export function exportRequest(profileId: string, fileId: string, shapes: SavedShape[], { format, scale, draft }: SavedExportOptions): string {
  return JSON.stringify(['^ ', '~:cmd', '~:export-shapes', '~:wait', true, '~:profile-id', '~u' + profileId, '~:is-wasm', draft,
    '~:exports', shapes.map(({ id, pageId }) => ['^ ', '~:file-id', '~u' + fileId, '~:page-id', '~u' + pageId,
      '~:object-id', '~u' + id, '~:type', '~:' + format, '~:suffix', '', '~:scale', scale, '~:name', id])]);
}

/** Take only the asset ID from the reply. The caller builds the address on its own site. */
export function exportedAssetId(raw: Buffer): string {
  let reply: Record<string, unknown> | null;
  try { reply = JSON.parse(raw.toString('utf8')); } catch { unusable(); }
  const uri = (reply?.['~:uri'] as Record<string, unknown> | undefined)?.['~#uri'];
  const id = typeof uri === 'string' ? /\/assets\/by-id\/([^/?#]+)$/.exec(uri)?.[1] : undefined;
  return id && uuid.test(id) ? id : unusable();
}

/** Several shapes arrive as one ZIP with an entry per shape, named by its ID. */
export function unzip(zip: Buffer, limit = maxExportBytes): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  try {
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    let at = zip.readUInt32LE(end + 16), left = limit;
    for (let count = zip.readUInt16LE(end + 10); count > 0; count--) {
      if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error();
      const method = zip.readUInt16LE(at + 10), size = zip.readUInt32LE(at + 20), nameLength = zip.readUInt16LE(at + 28);
      const local = zip.readUInt32LE(at + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const packed = zip.subarray(start, start + size);
      if (packed.length !== size || (method !== 0 && method !== 8)) throw new Error();
      const data = method === 8 ? inflateRawSync(packed, { maxOutputLength: Math.max(left, 1) }) : packed;
      if ((left -= data.length) < 0) throw new Error();
      files.set(zip.toString('utf8', at + 46, at + 46 + nameLength), data);
      at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    }
  } catch { unusable(); }
  return files;
}

export function isExport(data: Buffer, format: SavedExportOptions['format']): boolean {
  if (format === 'png') return data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return format === 'pdf' ? data.subarray(0, 5).toString() === '%PDF-' : data.subarray(0, 512).toString('utf8').includes('<svg');
}
