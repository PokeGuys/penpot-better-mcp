import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { extname, isAbsolute, relative, sep } from 'node:path';
import { GatewayError } from './errors.js';

export const MAX_SCRIPT_CODE_LENGTH = 100_000;

const MAX_SCRIPT_BYTES = MAX_SCRIPT_CODE_LENGTH * 4;
const NOT_ALLOWED_MESSAGE = 'Script path is not an allowed .js file inside a configured script directory. No script ran.';
const TOO_LARGE_MESSAGE = `Script and arguments exceed the ${MAX_SCRIPT_CODE_LENGTH}-character limit. No script ran.`;

function notAllowed(): GatewayError {
  return new GatewayError('SCRIPT_NOT_ALLOWED', NOT_ALLOWED_MESSAGE);
}

function tooLarge(): GatewayError {
  return new GatewayError('SCRIPT_TOO_LARGE', TOO_LARGE_MESSAGE);
}

function isInsideRoot(realRoot: string, realFile: string): boolean {
  const rel = relative(realRoot, realFile);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function buildArgsPreamble(args: Record<string, unknown> = {}): string {
  const json = JSON.stringify(args);
  if (typeof json !== 'string') throw notAllowed();
  const literal = JSON.stringify(json)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `const args = JSON.parse(${literal});\n`;
}

/** Reads a regular file with an allowed extension inside one of the allowed directories. Links cannot lead outside. */
export async function readAllowedFile(filePath: string, dirs: readonly string[], rules: {
  extensions: readonly string[]; maxBytes: number; notAllowed: () => GatewayError; tooLarge: () => GatewayError;
}): Promise<Buffer> {
  const { extensions, maxBytes, notAllowed, tooLarge } = rules;
  const allowedType = (path: string) => extensions.includes(extname(path).toLowerCase());
  if (!dirs.length || !filePath || filePath.includes('\0') || !isAbsolute(filePath) || !allowedType(filePath)) throw notAllowed();

  let realFile: string;
  try {
    realFile = await realpath(filePath);
  } catch {
    throw notAllowed();
  }
  if (!allowedType(realFile)) throw notAllowed();

  let allowed = false;
  for (const dir of dirs) {
    if (!isAbsolute(dir) || dir.includes('\0')) continue;
    let realRoot: string;
    try {
      realRoot = await realpath(dir);
    } catch {
      continue;
    }
    if (isInsideRoot(realRoot, realFile)) {
      allowed = true;
      break;
    }
  }
  if (!allowed) throw notAllowed();

  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(realFile, flags);
  } catch {
    throw notAllowed();
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw notAllowed();
    if (stat.size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 16_384;
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge();
      chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    throw notAllowed();
  } finally {
    await handle.close();
  }
}

export async function loadScriptFile(
  scriptPath: string,
  scriptDirs: readonly string[],
  args: Record<string, unknown> = {},
): Promise<string> {
  const preamble = buildArgsPreamble(args);
  const source = await readAllowedFile(scriptPath, scriptDirs, { extensions: ['.js'], maxBytes: MAX_SCRIPT_BYTES, notAllowed, tooLarge });
  const code = preamble + source.toString('utf8');
  if (code.length > MAX_SCRIPT_CODE_LENGTH) throw tooLarge();
  return code;
}
