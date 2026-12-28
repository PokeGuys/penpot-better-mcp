import { basename } from 'node:path';
import { GatewayError } from './errors.js';
import { readAllowedFile } from './script-file.js';

/** Turns an allowed local image into one Plugin script. The browser never sees a local path. */
export interface ImagePlacement { name?: string; x?: number; y?: number; width?: number; height?: number; parentId?: string; }

const extensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];
const maxImageBytes = 5 * 1024 * 1024;
const notAllowed = () => new GatewayError('IMAGE_NOT_ALLOWED',
  'Pass the absolute path of a PNG, JPEG, GIF, WebP or SVG inside a directory the server owner allowed, or copy the image there first. Nothing was imported.');
const tooLarge = () => new GatewayError('IMAGE_TOO_LARGE', 'The image exceeds 5 MiB. Shrink it first. Nothing was imported.');

// Trust the content, not the extension, so a renamed private file never leaves the machine.
function mimeType(data: Buffer): string | undefined {
  const ascii = (from: number, to: number) => data.subarray(from, to).toString('latin1');
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (ascii(0, 3) === '\xff\xd8\xff') return 'image/jpeg';
  if (/^GIF8[79]a$/.test(ascii(0, 6))) return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  const head = data.subarray(0, 4096).toString('utf8').replace(/^\uFEFF/, '').replace(/<\?xml[^>]*>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/gi, '');
  return /^\s*<svg[\s>]/i.test(head) ? 'image/svg+xml' : undefined;
}

export async function imageImportScript(path: string, dirs: readonly string[], placement: ImagePlacement): Promise<string> {
  const data = await readAllowedFile(path, dirs, { extensions, maxBytes: maxImageBytes, notAllowed, tooLarge });
  const mime = mimeType(data);
  if (!mime) throw notAllowed();
  const vector = mime === 'image/svg+xml';
  const input = JSON.stringify({ ...placement, name: placement.name ?? basename(path), mime, data: data.toString(vector ? 'utf8' : 'base64') });
  return `const input = JSON.parse(${JSON.stringify(input).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')});
const parent = input.parentId ? penpotUtils.findShapeById(input.parentId) : null;
if (input.parentId && !(parent && 'appendChild' in parent)) throw new Error('parentId is not a board or group on this page. Nothing was imported.');
let shape;
if (${vector}) {
  shape = await penpot.createShapeFromSvgWithImages(input.data);
  if (!shape) throw new Error('Penpot could not read this SVG.');
  shape.name = input.name;
  const ratio = shape.width / shape.height;
  if (input.width || input.height) shape.resize(input.width ?? input.height * ratio, input.height ?? input.width / ratio);
} else shape = await penpotUtils.importImage(input.data, input.mime, input.name, undefined, undefined, input.width, input.height);
if (parent) parent.appendChild(shape);
if (input.x !== undefined) shape.x = input.x;
if (input.y !== undefined) shape.y = input.y;
return { shapeId: shape.id, name: shape.name, type: shape.type, x: shape.x, y: shape.y, width: shape.width, height: shape.height };`;
}
