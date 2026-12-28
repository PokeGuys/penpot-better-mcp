import { z } from 'zod';

/** Finds reusable assets in the shared libraries of a team, from saved data. */
export const librarySearchSchema = z.object({
  teamId: z.string().uuid().describe('From list_documents or team-id in a workspace URL.'),
  query: z.string().trim().min(1).max(200).optional().describe('Words that must all appear in the path or name, such as "icon database". Omit to list everything.'),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(200).default(50),
});
export type LibrarySearch = z.input<typeof librarySearchSchema>;
export interface LibraryItem {
  kind: 'component' | 'color' | 'typography'; id: string; name: string; path: string; libraryId: string;
  width?: number; height?: number; color?: string; font?: string;
}

type Data = Record<string, unknown>;
const values = (value: unknown) => Object.values(value && typeof value === 'object' ? value : {}) as Data[];
const text = (value: unknown) => typeof value === 'string' ? value : '';

export function libraryItems(data: { pagesIndex: Record<string, { objects: Record<string, Data> }>; components?: unknown; colors?: unknown; typographies?: unknown },
  libraryId: string): LibraryItem[] {
  const base = (kind: LibraryItem['kind'], entry: Data) => ({ kind, id: text(entry.id), name: text(entry.name), path: text(entry.path), libraryId });
  return [
    ...values(data.components).filter(entry => !entry.deleted).map(entry => {
      const main = data.pagesIndex[text(entry.mainInstancePage)]?.objects[text(entry.mainInstanceId)];
      const size = (value: unknown) => typeof value === 'number' ? Math.round(value * 100) / 100 : undefined;
      return { ...base('component', entry), width: size(main?.width), height: size(main?.height) };
    }),
    ...values(data.colors).map(entry => ({ ...base('color', entry), color: text(entry.color) || undefined })),
    ...values(data.typographies).map(entry => ({ ...base('typography', entry),
      font: [entry.fontFamily, entry.fontWeight, entry.fontSize].filter(Boolean).join(' ') || undefined })),
  ].filter(item => item.id);
}

export function matchLibraryItems(items: LibraryItem[], query: string | undefined, offset: number, limit: number) {
  const words = query?.toLowerCase().split(/[\s/]+/).filter(Boolean) ?? [];
  const label = (item: LibraryItem) => `${item.path} / ${item.name}`;
  const found = items.filter(item => { const name = label(item).toLowerCase(); return words.every(word => name.includes(word)); })
    .sort((a, b) => label(a).localeCompare(label(b)) || a.id.localeCompare(b.id));
  const end = offset + limit;
  return { total: found.length, offset, nextOffset: end < found.length ? end : null, items: found.slice(offset, end),
    // A miss is usually a wording problem, so show which groups exist.
    ...(found.length ? {} : { paths: [...new Set(items.map(item => item.path))].sort().slice(0, 100) }) };
}
