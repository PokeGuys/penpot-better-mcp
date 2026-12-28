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

async function readRegularScript(filePath: string, preambleLength: number): Promise<string> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, flags);
  } catch {
    throw notAllowed();
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw notAllowed();
    if (preambleLength > MAX_SCRIPT_CODE_LENGTH || stat.size > MAX_SCRIPT_BYTES) throw tooLarge();
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 16_384;
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_SCRIPT_BYTES) throw tooLarge();
      chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total).toString('utf8');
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
  if (!scriptDirs.length || !scriptPath || scriptPath.includes('\0') || !isAbsolute(scriptPath) || extname(scriptPath) !== '.js') {
    throw notAllowed();
  }

  let realFile: string;
  try {
    realFile = await realpath(scriptPath);
  } catch {
    throw notAllowed();
  }
  if (extname(realFile) !== '.js') throw notAllowed();

  let allowed = false;
  for (const dir of scriptDirs) {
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

  const preamble = buildArgsPreamble(args);
  const source = await readRegularScript(realFile, preamble.length);
  const code = preamble + source;
  if (code.length > MAX_SCRIPT_CODE_LENGTH) throw tooLarge();
  return code;
}
