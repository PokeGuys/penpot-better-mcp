import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { GatewayApi } from '../src/gateway.js';
import { createMcpServer } from '../src/server.js';

const guide = `Connect the plugin first.

# Executing Code
run rules
## Asynchronous Updates
wait rules
# Core Shape Properties and Methods
shape rules
# Layout Systems
layout rules
# Text Elements
text rules
# Asset Libraries
\`\`\`
# not a heading
\`\`\`
### Variants
variant rules
# The \`penpotMgmt\` Object
management rules

--
You have hereby read the guide.`;

async function read(text: string, args = {}) {
  const gateway = { documentation: async () => ({ content: [{ type: 'text', text }] }) } as unknown as GatewayApi;
  const server = createMcpServer(gateway), client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const result = await client.callTool({ name: 'high_level_overview', arguments: args });
    return { failed: !!result.isError, texts: (result.content as { text: string }[]).map(item => item.text), instructions: client.getInstructions() };
  } finally { await client.close(); await server.close(); }
}

test('the default guide has the core sections and lists the others', async () => {
  const { texts: [instructions, text], instructions: sent } = await read(guide);
  assert.equal(instructions, sent);
  for (const part of ['run rules', 'wait rules', 'shape rules', 'text rules', '- Layout Systems\n', '- Asset Libraries: Variants\n', '- The penpotMgmt Object'])
    assert(text.includes(part), part);
  for (const part of ['layout rules', 'variant rules', 'management rules', 'not a heading', 'Connect the plugin', 'You have hereby read'])
    assert(!text.includes(part), part);
});

test('sections match titles or topics, and unknown names return the choices', async () => {
  const { texts } = await read(guide, { sections: ['variants', 'penpotMgmt'] });
  assert.equal(texts.length, 1);
  assert(texts[0].includes('variant rules') && texts[0].includes('# not a heading') && texts[0].includes('management rules'));
  assert(texts[0].includes('open_page instead of penpot.openPage'));
  assert(!texts[0].includes('run rules') && !texts[0].includes('You have hereby read'));
  assert((await read(guide, { sections: ['Asset Libraries: Variants'] })).texts[0].includes('variant rules'));
  const unknown = await read(guide, { sections: ['Layout Systems', 'Missing'] });
  assert(unknown.failed);
  const error = JSON.parse(unknown.texts[0]);
  assert.equal(error.code, 'UNKNOWN_SECTION');
  assert(JSON.stringify(error).includes('Layout Systems'));
});

test('"all" and an unfamiliar layout return the whole guide', async () => {
  assert.equal((await read(guide, { sections: ['all'] })).texts[0], guide);
  const changed = guide.replace('# Text Elements', '# Typography');
  assert.equal((await read(changed)).texts[1], changed);
});
