import { GatewayError } from './errors.js';

export interface DocumentTarget { url: string; fileId: string; pageId?: string; }
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function documentPage(input: string, baseUrl: string, pageId?: string): DocumentTarget {
  const target = parseDocument(input, baseUrl);
  if (!pageId) return target;
  if (target.pageId && pageId.toLowerCase() !== target.pageId)
    throw new GatewayError('INVALID_PAGE', 'The supplied pageId conflicts with the URL.');
  return targetPage(target, pageId);
}

export function targetPage(target: DocumentTarget, pageId: string): DocumentTarget {
  if (!uuid.test(pageId)) throw new GatewayError('INVALID_PAGE', 'Expected a page UUID.');
  pageId = pageId.toLowerCase();
  const url = new URL(target.url);
  const [path, query] = url.hash.slice(1).split('?');
  const params = new URLSearchParams(query); params.set('page-id', pageId);
  url.hash = path + '?' + params;
  return { url: url.href, fileId: target.fileId, pageId };
}

export function parseDocument(input: string, baseUrl: string): DocumentTarget {
  let url: URL;
  try { url = new URL(input); } catch { throw new GatewayError('INVALID_URL', 'Expected an absolute Penpot file URL.'); }
  const root = new URL(baseUrl);
  if (url.origin !== root.origin || url.username || url.password) throw new GatewayError('SITE_NOT_ALLOWED', 'The URL must belong to the configured Penpot site.');
  if (url.pathname !== root.pathname && url.pathname + '/' !== root.pathname)
    throw new GatewayError('SITE_NOT_ALLOWED', 'Copy the workspace link from the configured Penpot site and subpath.');
  const [hashPath, hashQuery = '', extra] = url.hash.slice(1).split('?');
  const legacy = hashPath.match(/^\/workspace\/([^/]+)\/([^/]+)\/?$/);
  const params = new URLSearchParams();
  function set(k: string, v: string) {
    if (k === 'share-id' || (k === 'screen' && v !== 'workspace'))
      throw new GatewayError('UNSUPPORTED_LINK', 'Copy a workspace link from the editor. Viewer and share links are not supported.');
    if (!['file-id', 'team-id', 'page-id'].includes(k)) return;
    if (params.has(k) && params.get(k) !== v.toLowerCase()) throw new GatewayError('AMBIGUOUS_URL', 'The link contains conflicting IDs. Copy a fresh editor link.');
    params.set(k, v.toLowerCase());
  }
  if (extra !== undefined || (!legacy && hashPath && !/^\/workspace\/?$/.test(hashPath)))
    throw new GatewayError('UNSUPPORTED_LINK', 'Copy the workspace link from the Penpot editor.');
  if (legacy) { set('team-id', legacy[1]); set('file-id', legacy[2]); }
  url.searchParams.forEach((v,k) => set(k,v));
  new URLSearchParams(hashQuery).forEach((v,k) => set(k,v));
  const fileId = params.get('file-id');
  const teamId = params.get('team-id');
  const pageId = params.get('page-id') ?? undefined;
  if (!fileId || !uuid.test(fileId) || !teamId || !uuid.test(teamId) || (pageId !== undefined && !uuid.test(pageId))) throw new GatewayError('INVALID_DOCUMENT', 'Expected a workspace URL with valid team-id, file-id and optional page-id.');
  // targetPage also appends page-id last. The editor compares canonical URLs
  // to decide whether a handle needs a page switch.
  const query = new URLSearchParams({ 'team-id': teamId, 'file-id': fileId });
  if (pageId) query.set('page-id', pageId);
  // Both tested releases use the hash router. Accept alternate link syntax,
  // but navigate using the deployed editor route rather than passing it on.
  root.hash = '/workspace?' + query;
  return { url: root.href, fileId, pageId };
}
