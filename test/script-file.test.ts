import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { managedAccess, type Policy } from '../src/access.js';
import { privateFile } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { createHttpApp } from '../src/http.js';
import { createMcpServer } from '../src/server.js';
import type { GatewayApi } from '../src/gateway.js';
import type { SaveMode } from '../src/adapter.js';
import type { ExecuteOptions } from '../src/file-queue.js';

const execFileAsync = promisify(execFile);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (body: string) => () => Promise<unknown>;

interface ExecuteCall {
  handle: string;
  code: string;
  save: SaveMode;
  options: ExecuteOptions;
}

function makeFakeGateway(onExecute?: (call: ExecuteCall) => Promise<CallToolResult> | CallToolResult) {
  const calls: ExecuteCall[] = [];
  const unused = async (): Promise<never> => {
    throw new Error('unexpected gateway method');
  };
  const gateway: GatewayApi = {
    open: unused,
    openPage: unused,
    inspect: unused,
    flush: unused,
    export: unused,
    documentation: unused,
    closeDocument: unused,
    shutdown: async () => {},
    execute: async (handle: string, code: string, save: SaveMode = 'wait', options: ExecuteOptions = {}) => {
      const call: ExecuteCall = { handle, code, save, options };
      calls.push(call);
      if (onExecute) return await onExecute(call);
      const value = await new AsyncFunction(code)();
      return { content: [{ type: 'text', text: JSON.stringify(value) }] };
    },
  };
  return { gateway, calls };
}

async function startHttpClient(gateway: GatewayApi, scriptDirs?: string[]) {
  const token = 't'.repeat(40);
  const app = scriptDirs === undefined ? createHttpApp(gateway, token) : createHttpApp(gateway, token, scriptDirs);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  const client = new Client({ name: 'script-file-test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
  );
  return {
    endpoint,
    token,
    client,
    close: async () => {
      await client.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function parseErrorBody(result: Awaited<ReturnType<Client['callTool']>>) {
  assert.equal(result.isError, true);
  const text = (result.content as { type: string; text: string }[])[0]?.text ?? '';
  return { text, body: JSON.parse(text) as { code: string; message: string; outcomeUnknown: boolean } };
}

test('loadConfig parses GATEWAY_SCRIPT_DIRS, rejects relative entries and allows missing directories', () => {
  assert.deepEqual(loadConfig({}).scriptDirs, []);
  assert.deepEqual(loadConfig({ GATEWAY_SCRIPT_DIRS: '' }).scriptDirs, []);
  assert.deepEqual(loadConfig({ GATEWAY_SCRIPT_DIRS: ':' }).scriptDirs, []);
  assert.deepEqual(
    loadConfig({ GATEWAY_SCRIPT_DIRS: '/nonexistent/a:/nonexistent/b:' }).scriptDirs,
    ['/nonexistent/a', '/nonexistent/b'],
  );
  for (const invalid of ['relative/dir', './scripts', '../scripts', '~/scripts', '/ok:relative', '   ', '/ok/\0bad']) {
    assert.throws(() => loadConfig({ GATEWAY_SCRIPT_DIRS: invalid }), /GATEWAY_SCRIPT_DIRS/);
  }
});

test('execute_file delivers exact JSON args, re-reads fresh files and forwards execute options over real HTTP', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'script-file-ok-'));
  const allowedDir = join(tmp, 'skills');
  await mkdir(join(allowedDir, 'nested'), { recursive: true });
  const echoScript = join(allowedDir, 'nested', 'echo.js');
  await writeFile(
    echoScript,
    `return {
      json: JSON.stringify(args),
      hasTopProto: Object.hasOwn(args, '__proto__'),
      topProtoIsObject: Object.getPrototypeOf(args) === Object.prototype,
      hasNestedProto: Object.hasOwn(args.nested, '__proto__'),
      nestedProtoIsObject: Object.getPrototypeOf(args.nested) === Object.prototype,
      u2028Code: args.u2028.charCodeAt(1),
      u2029Code: args.u2029.charCodeAt(1),
      literalEscape: args.literalEscape,
      version: 1,
    };`,
  );
  const dotDotNameScript = join(allowedDir, '..leading.js');
  await writeFile(dotDotNameScript, 'return { empty: Object.keys(args).length === 0 };');
  const internalLink = join(allowedDir, 'alias.js');
  await symlink(dotDotNameScript, internalLink);

  const { gateway, calls } = makeFakeGateway();
  const session = await startHttpClient(gateway, [allowedDir]);
  const handle = randomUUID();
  const queueId = randomUUID();
  const expectedSnapshotId = 'a'.repeat(64);

  try {
    const toolList = await session.client.listTools();
    const executeFileTool = toolList.tools.find(t => t.name === 'execute_file');
    assert(executeFileTool, 'execute_file must be exposed when scriptDirs is configured');
    const props = (executeFileTool.inputSchema as { properties?: Record<string, { type?: string }> }).properties ?? {};
    assert.equal(props.args?.type, 'object');
    assert(session.client.getInstructions()?.includes('execute_file'));

    const trickyJson = JSON.stringify({
      quotes: `"double" and 'single'`,
      backticks: '`template ${1 + 1}`',
      backslash: 'a\\b\\n',
      multiline: 'line1\nline2\r\nline3',
      u2028: 'a\u2028b',
      u2029: 'c\u2029d',
      literalEscape: '\\u2028',
      nested: JSON.parse('{"__proto__":{"deep":true},"list":[1,null,false,"中文"]}'),
    }).replace('{', '{"__proto__":{"polluted":1},');
    const trickyArgs = JSON.parse(trickyJson) as Record<string, unknown>;
    assert.equal(Object.hasOwn(trickyArgs, '__proto__'), true);

    const res = await session.client.callTool({
      name: 'execute_file',
      arguments: {
        documentHandle: handle,
        path: echoScript,
        args: trickyArgs,
        save: 'deferred',
        expectedSnapshotId,
        scope: 'management',
        queueId,
      },
    });
    assert(!res.isError, JSON.stringify(res));
    const output = JSON.parse((res.content as { text: string }[])[0].text);
    assert.equal(output.json, trickyJson);
    assert.equal(output.hasTopProto, true);
    assert.equal(output.topProtoIsObject, true);
    assert.equal(output.hasNestedProto, true);
    assert.equal(output.nestedProtoIsObject, true);
    assert.equal(output.u2028Code, 0x2028);
    assert.equal(output.u2029Code, 0x2029);
    assert.equal(output.literalEscape, '\\u2028');
    assert.equal(output.version, 1);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].handle, handle);
    assert.equal(calls[0].save, 'deferred');
    assert.equal(calls[0].options.expectedSnapshotId, expectedSnapshotId);
    assert.equal(calls[0].options.scope, 'management');
    assert.equal(calls[0].options.queueId, queueId);
    assert(calls[0].options.signal instanceof AbortSignal);
    assert(!calls[0].code.includes('\u2028'));
    assert(!calls[0].code.includes('\u2029'));

    // Edit file on disk and verify fresh read without restart.
    await writeFile(echoScript, 'return { version: 2, got: args.tag };');
    const refreshed = await session.client.callTool({
      name: 'execute_file',
      arguments: { documentHandle: handle, path: echoScript, args: { tag: 'updated' } },
    });
    assert(!refreshed.isError);
    assert.deepEqual(JSON.parse((refreshed.content as { text: string }[])[0].text), { version: 2, got: 'updated' });

    // Omitted args defaults to {}, filenames starting with ".." and internal symlinks inside root work.
    for (const p of [dotDotNameScript, internalLink]) {
      const def = await session.client.callTool({ name: 'execute_file', arguments: { documentHandle: handle, path: p } });
      assert(!def.isError);
      assert.deepEqual(JSON.parse((def.content as { text: string }[])[0].text), { empty: true });
    }

    // Non-object args are rejected before dispatch.
    const countBefore = calls.length;
    for (const badArgs of [[1, 2], null, 'text', 42]) {
      const bad = await session.client.callTool({
        name: 'execute_file',
        arguments: { documentHandle: handle, path: dotDotNameScript, args: badArgs as unknown as Record<string, unknown> },
      });
      assert.equal(bad.isError, true);
    }
    assert.equal(calls.length, countBefore);
  } finally {
    await session.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('execute_file rejects outside, traversal, symlink-escape, prefix-sibling, missing and wrong-type paths before dispatch', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'script-file-sec-'));
  const allowedDir = join(tmp, 'skills');
  const siblingDir = join(tmp, 'skills-x');
  const outsideDir = join(tmp, 'outside');
  await mkdir(allowedDir, { recursive: true });
  await mkdir(siblingDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const outsideSecret = 'OUTSIDE_CANARY_SECRET_7391';
  const txtSecret = 'TXT_CANARY_SECRET_8422';
  const outsideJs = join(outsideDir, 'secret.js');
  const siblingJs = join(siblingDir, 'evil.js');
  const insideTxt = join(allowedDir, 'note.txt');
  const dirNamedJs = join(allowedDir, 'folder.js');
  const symlinkEscape = join(allowedDir, 'escape.js');
  const symlinkDirEscape = join(allowedDir, 'linkdir');
  const symlinkToTxt = join(allowedDir, 'mask.js');
  const fifoJs = join(allowedDir, 'pipe.js');

  await writeFile(outsideJs, `return "${outsideSecret}";`);
  await writeFile(siblingJs, `return "${outsideSecret}";`);
  await writeFile(insideTxt, txtSecret);
  await mkdir(dirNamedJs);
  await symlink(outsideJs, symlinkEscape);
  await symlink(outsideDir, symlinkDirEscape);
  await symlink(insideTxt, symlinkToTxt);
  let hasFifo = false;
  try {
    await execFileAsync('mkfifo', [fifoJs]);
    hasFifo = true;
  } catch {
    // Skip FIFO check only if mkfifo is unavailable on this platform.
  }

  const { gateway, calls } = makeFakeGateway();
  const session = await startHttpClient(gateway, [allowedDir]);
  const handle = randomUUID();

  try {
    const blockedPaths = [
      outsideJs,
      `${allowedDir}/../outside/secret.js`,
      symlinkEscape,
      join(symlinkDirEscape, 'secret.js'),
      siblingJs,
      insideTxt,
      symlinkToTxt,
      join(allowedDir, 'missing.js'),
      dirNamedJs,
      'relative.js',
      './relative.js',
      ...(hasFifo ? [fifoJs] : []),
    ];

    const messages = new Set<string>();
    for (const blockedPath of blockedPaths) {
      const res = await session.client.callTool({
        name: 'execute_file',
        arguments: { documentHandle: handle, path: blockedPath },
      });
      const { text, body } = parseErrorBody(res);
      assert.equal(body.code, 'SCRIPT_NOT_ALLOWED', `expected SCRIPT_NOT_ALLOWED for ${blockedPath}, got ${text}`);
      assert.equal(body.outcomeUnknown, false);
      assert.match(body.message, /no script ran/i);
      assert(!text.includes(outsideSecret), 'error must never leak outside file content');
      assert(!text.includes(txtSecret), 'error must never leak non-js file content');
      messages.add(body.message);
    }
    assert.equal(messages.size, 1, 'missing, outside and wrong-type rejections must share the exact same message');
    assert.equal(calls.length, 0, 'gateway.execute must never be called for rejected paths');
  } finally {
    await session.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('execute_file enforces the 100000-character combined limit before dispatch without leaking content', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'script-file-size-'));
  const allowedDir = join(tmp, 'skills');
  await mkdir(allowedDir, { recursive: true });

  const canary = 'LARGE_FILE_CANARY_5512';
  const probeSource = 'return 1;';
  const probeScript = join(allowedDir, 'probe.js');
  const exactScript = join(allowedDir, 'exact.js');
  const overByOneScript = join(allowedDir, 'over-by-one.js');
  const hugeScript = join(allowedDir, 'huge.js');
  const tinyScript = join(allowedDir, 'tiny.js');

  await writeFile(probeScript, probeSource);
  await writeFile(hugeScript, `// ${canary}\n` + 'x'.repeat(100000 * 4 + 1024));
  await writeFile(tinyScript, 'return args.blob.length;');

  const { gateway, calls } = makeFakeGateway();
  const session = await startHttpClient(gateway, [allowedDir]);
  const handle = randomUUID();

  try {
    // Measure actual preamble length through the real boundary, then test 100000 and 100001 literally.
    const probe = await session.client.callTool({
      name: 'execute_file',
      arguments: { documentHandle: handle, path: probeScript },
    });
    assert(!probe.isError, JSON.stringify(probe));
    const defaultPreambleLen = calls[0].code.length - probeSource.length;

    const buildExactSource = (len: number) => {
      const head = `// ${canary}\n// `;
      const tail = '\nreturn true;';
      return head + 'a'.repeat(len - head.length - tail.length) + tail;
    };
    await writeFile(exactScript, buildExactSource(100000 - defaultPreambleLen));
    await writeFile(overByOneScript, buildExactSource(100001 - defaultPreambleLen));

    // Exactly 100000 characters succeeds.
    const ok = await session.client.callTool({
      name: 'execute_file',
      arguments: { documentHandle: handle, path: exactScript },
    });
    assert(!ok.isError, JSON.stringify(ok));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].code.length, 100000);

    // 100001 characters, >400KB file, and oversized args all fail with SCRIPT_TOO_LARGE before dispatch.
    const oversizedCases = [
      { path: overByOneScript, args: {} },
      { path: hugeScript, args: {} },
      { path: tinyScript, args: { blob: 'z'.repeat(100000) } },
    ];
    for (const testCase of oversizedCases) {
      const res = await session.client.callTool({
        name: 'execute_file',
        arguments: { documentHandle: handle, ...testCase },
      });
      const { text, body } = parseErrorBody(res);
      assert.equal(body.code, 'SCRIPT_TOO_LARGE');
      assert.equal(body.outcomeUnknown, false);
      assert.match(body.message, /no script ran/i);
      assert(!text.includes(canary), 'error must never leak file content');
    }
    assert.equal(calls.length, 2, 'gateway.execute must not run for oversized scripts');
  } finally {
    await session.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('execute_file is absent for unconfigured gateways and read-only credentials even on direct tool calls', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'script-file-acl-'));
  const allowedDir = join(tmp, 'skills');
  await mkdir(allowedDir, { recursive: true });
  const okScript = join(allowedDir, 'ok.js');
  await writeFile(okScript, 'return 1;');

  // 1. Gateway with no scriptDirs configured (default empty).
  const noDirs = makeFakeGateway();
  const unconfigured = await startHttpClient(noDirs.gateway);
  try {
    const names = (await unconfigured.client.listTools()).tools.map(t => t.name);
    assert(!names.includes('execute_file'));
    assert(names.includes('execute_code'));
    const direct = await unconfigured.client.callTool({
      name: 'execute_file',
      arguments: { documentHandle: randomUUID(), path: okScript },
    });
    assert.equal(direct.isError, true);
    assert.equal(noDirs.calls.length, 0);
  } finally {
    await unconfigured.close();
  }

  // 2. Gateway with scriptDirs + managedAccess: read-only never sees or runs execute_file; downgrade removes it.
  const policyPath = join(tmp, 'access.json');
  const site = 'https://test.example';
  const readToken = randomUUID();
  const editToken = randomUUID();
  const policy: Policy = {
    site,
    profileId: randomUUID(),
    clients: [
      { name: 'reader', role: 'read', token: readToken },
      { name: 'editor', role: 'edit', token: editToken },
    ],
  };
  await privateFile(policyPath, JSON.stringify(policy));
  const managed = makeFakeGateway();
  const app = createHttpApp(managed.gateway, await managedAccess(policyPath, site), [allowedDir]);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  const connect = async (token: string) => {
    const client = new Client({ name: 'acl-test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
    );
    return client;
  };
  const readerClient = await connect(readToken);
  const editorClient = await connect(editToken);
  const toolNames = async (client: Client) => (await client.listTools()).tools.map(t => t.name);

  try {
    assert(!(await toolNames(readerClient)).includes('execute_file'));
    assert((await toolNames(editorClient)).includes('execute_file'));

    const denied = await readerClient.callTool({
      name: 'execute_file',
      arguments: { documentHandle: randomUUID(), path: okScript },
    });
    assert.equal(denied.isError, true);
    assert.equal(managed.calls.length, 0);

    const allowed = await editorClient.callTool({
      name: 'execute_file',
      arguments: { documentHandle: randomUUID(), path: okScript },
    });
    assert(!allowed.isError);
    assert.equal(managed.calls.length, 1);

    // Hot downgrade editor -> read removes execute_file immediately.
    policy.clients[1].role = 'read';
    await privateFile(policyPath, JSON.stringify(policy));
    assert(!(await toolNames(editorClient)).includes('execute_file'));
    const downgraded = await editorClient.callTool({
      name: 'execute_file',
      arguments: { documentHandle: randomUUID(), path: okScript },
    });
    assert.equal(downgraded.isError, true);
    assert.equal(managed.calls.length, 1);
  } finally {
    await readerClient.close();
    await editorClient.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('missing script directory does not block startup, other directories stay usable and mounting later works', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'script-file-missing-'));
  const missingDir = join(tmp, 'unmounted-volume', 'scripts');
  const activeDir = join(tmp, 'local-scripts');
  await mkdir(activeDir, { recursive: true });
  const localScript = join(activeDir, 'ok.js');
  await writeFile(localScript, 'return { from: "local", n: args.n };');

  const config = loadConfig({ GATEWAY_SCRIPT_DIRS: `${missingDir}:${activeDir}` });
  assert.deepEqual(config.scriptDirs, [missingDir, activeDir]);

  const { gateway, calls } = makeFakeGateway();
  const session = await startHttpClient(gateway, config.scriptDirs);
  const handle = randomUUID();

  try {
    // Active directory works while missingDir does not exist.
    const res = await session.client.callTool({
      name: 'execute_file',
      arguments: { documentHandle: handle, path: localScript, args: { n: 7 } },
    });
    assert(!res.isError);
    assert.deepEqual(JSON.parse((res.content as { text: string }[])[0].text), { from: 'local', n: 7 });

    // Path inside missingDir is rejected cleanly.
    const missingScript = join(missingDir, 'later.js');
    const denied = await session.client.callTool({
      name: 'execute_file',
      arguments: { documentHandle: handle, path: missingScript },
    });
    const { body } = parseErrorBody(denied);
    assert.equal(body.code, 'SCRIPT_NOT_ALLOWED');
    assert.equal(calls.length, 1);

    // Once the missing directory appears (e.g. external drive mounted), scripts inside it work without restart.
    await mkdir(missingDir, { recursive: true });
    await writeFile(missingScript, 'return { from: "mounted" };');
    const mounted = await session.client.callTool({
      name: 'execute_file',
      arguments: { documentHandle: handle, path: missingScript },
    });
    assert(!mounted.isError);
    assert.deepEqual(JSON.parse((mounted.content as { text: string }[])[0].text), { from: 'mounted' });
    assert.equal(calls.length, 2);
  } finally {
    await session.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('createMcpServer accepts scriptDirs directly for stdio mode', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'script-file-stdio-'));
  const allowedDir = join(tmp, 'scripts');
  await mkdir(allowedDir, { recursive: true });
  const scriptPath = join(allowedDir, 'hello.js');
  await writeFile(scriptPath, 'return { hello: args.who };');

  const without = makeFakeGateway();
  const withConfigured = makeFakeGateway();
  const serverWithout = createMcpServer(without.gateway);
  const serverWith = createMcpServer(withConfigured.gateway, undefined, undefined, false, [allowedDir]);
  const [c1, s1] = InMemoryTransport.createLinkedPair();
  const [c2, s2] = InMemoryTransport.createLinkedPair();
  const clientWithout = new Client({ name: 'stdio-without', version: '1' });
  const clientWith = new Client({ name: 'stdio-with', version: '1' });

  try {
    await Promise.all([serverWithout.connect(s1), clientWithout.connect(c1), serverWith.connect(s2), clientWith.connect(c2)]);
    assert(!(await clientWithout.listTools()).tools.some(t => t.name === 'execute_file'));
    assert((await clientWith.listTools()).tools.some(t => t.name === 'execute_file'));
    const res = await clientWith.callTool({
      name: 'execute_file',
      arguments: { documentHandle: randomUUID(), path: scriptPath, args: { who: 'stdio' } },
    });
    assert(!res.isError, JSON.stringify(res));
    assert.deepEqual(JSON.parse((res.content as { text: string }[])[0].text), { hello: 'stdio' });
    assert.equal(withConfigured.calls.length, 1);
  } finally {
    await Promise.all([clientWithout.close(), clientWith.close(), serverWithout.close(), serverWith.close()]);
    await rm(tmp, { recursive: true, force: true });
  }
});
