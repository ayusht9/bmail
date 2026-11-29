const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { syncIndex, searchIndex, readEmail, threadDocs, chunkText, cleanBody, ftsQuery, indexStatus } = require('../engine/rag-index.cjs');
const { createTokenizer, normalize, preTokenize } = require('../engine/rag-embed.cjs');
const { createKnowledge, createMcpHandler, createHttpHandler } = require('../engine/mcp-server.cjs');

// Deterministic bag-of-words embedder with a few synonyms, standing in for the model.
const synonyms = { invoice: 'bill', payment: 'bill', due: 'deadline', database: 'db', permissions: 'access' };
const fakeEmbedder = {
  id: 'fake@1',
  embed(text) {
    const vector = new Float32Array(64);
    for (const word of String(text).toLowerCase().match(/[a-z]+/g) || []) {
      const term = synonyms[word] || word;
      let h = 0; for (const ch of term) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      vector[h % 64] += 1;
    }
    return vector;
  },
};

function eml({ from, to = 'me@example.com', subject, date, body, messageId, inReplyTo, references }) {
  return [
    `From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Date: ${date}`, `Message-ID: <${messageId}>`,
    inReplyTo ? `In-Reply-To: <${inReplyTo}>` : null, references ? `References: ${references.map(r => `<${r}>`).join(' ')}` : null,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', body,
  ].filter(line => line !== null).join('\r\n');
}

function makeBackup(messages) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bmail-rag-'));
  const accountDir = path.join(base, 'accounts', 'me@example.com');
  const root = path.join(accountDir, 'backups');
  fs.mkdirSync(path.join(root, 'messages', 'INBOX'), { recursive: true });
  fs.writeFileSync(path.join(accountDir, 'backup-config.json'), JSON.stringify({ user: 'me@example.com' }));
  const manifest = { version: 1, folders: { inboxkey: { name: 'INBOX', messages: {} } } };
  const write = () => fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  const add = (uid, message, { windowsPath = false } = {}) => {
    const bytes = Buffer.from(eml(message));
    const rel = `messages/INBOX/${uid}.eml`;
    fs.writeFileSync(path.join(root, rel), bytes);
    manifest.folders.inboxkey.messages[uid] = { file: windowsPath ? rel.replace(/\//g, '\\') : rel, bytes: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'), complete: true };
    write();
  };
  messages.forEach((message, i) => add(i + 1, message, { windowsPath: i === 0 }));
  write();
  return { base, root, manifest, add, write };
}

const corpus = [
  { from: 'Billing <billing@vendor.com>', subject: 'Invoice 4471 for October', date: 'Mon, 02 Nov 2026 10:00:00 +0000', messageId: 'a1@x',
    body: 'Hello,\n\nPlease find invoice 4471 attached. Payment is due by 15 November 2026.\n\nRegards,\nBilling' },
  { from: 'HR <hr@example.com>', subject: 'Happy birthday to our colleague', date: 'Tue, 03 Nov 2026 09:00:00 +0000', messageId: 'b1@x',
    body: 'Wishing a very happy birthday to Priya from the whole team!' },
  { from: 'Ravi <ravi@example.com>', subject: 'DB access request', date: 'Wed, 11 Nov 2026 08:00:00 +0000', messageId: 'c1@x',
    body: 'Hi, I need read access to the production database for the reporting job.' },
  { from: 'Me <me@example.com>', subject: 'Re: DB access request', date: 'Wed, 11 Nov 2026 09:30:00 +0000', messageId: 'c2@x',
    inReplyTo: 'c1@x', references: ['c1@x'], body: 'Approved. Access granted until Friday.\n\n> Hi, I need read access to the production database' },
];

test('tokenizer follows BERT uncased normalization and WordPiece', () => {
  assert.equal(normalize('Héllo\u0000 Wörld'), 'hello world');
  assert.deepEqual(preTokenize('db-access, now!'), ['db', '-', 'access', ',', 'now', '!']);
  const tokenize = createTokenizer({ model: { vocab: { '[UNK]': 0, un: 1, '##aff': 2, '##able': 3, db: 4, '-': 5 }, unk_token: '[UNK]', continuing_subword_prefix: '##', max_input_chars_per_word: 100 } });
  assert.deepEqual(tokenize('Unaffable DB-xyz').ids, [1, 2, 3, 4, 5, 0]);
});

test('chunking, quote removal and keyword query building', () => {
  assert.equal(cleanBody('Answer\n> quoted line\n>> deeper\nEnd'), 'Answer\nEnd');
  const text = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} talks about something.`).join(' ');
  const chunks = chunkText(text, 300, 50);
  assert.ok(chunks.length > 3 && chunks.every(chunk => chunk.length <= 300));
  assert.equal(ftsQuery('When is "invoice" due?'), '"invoice" OR "due"', 'stopwords are dropped');
  assert.equal(ftsQuery('who is it'), '"who" OR "is" OR "it"', 'all-stopword queries keep their words');
  assert.equal(ftsQuery('?!'), null);
});

test('index syncs incrementally, ranks hybrid results, filters, and reads threads', async () => {
  const backup = makeBackup(corpus);
  const first = await syncIndex(backup.root, { embedder: fakeEmbedder });
  assert.equal(first.added, 4);
  assert.equal(first.total, 4);
  assert.equal(first.embedded, 0, 'fresh passages are embedded once, not re-embedded by the backfill');
  assert.equal((await syncIndex(backup.root, { embedder: fakeEmbedder })).added, 0, 'unchanged mail is not re-parsed');

  const bill = searchIndex(backup.root, 'when is the bill deadline', { embedder: fakeEmbedder });
  assert.equal(bill[0].subject, 'Invoice 4471 for October', 'semantic match without shared keywords');
  assert.ok(bill[0].matchedBy.includes('semantic'));
  const db = searchIndex(backup.root, 'database access', { embedder: fakeEmbedder });
  assert.match(db[0].subject, /DB access request/);
  assert.equal(searchIndex(backup.root, 'database access', { embedder: fakeEmbedder, filters: { from: 'ravi' } }).length, 1);
  assert.equal(searchIndex(backup.root, 'invoice', { filters: { after: '2026-11-05' } }).length, 0, 'date filter');
  assert.equal(searchIndex(backup.root, 'birthday')[0].subject, 'Happy birthday to our colleague', 'keyword-only mode');

  const thread = threadDocs(backup.root, db.find(hit => hit.subject === 'DB access request').id);
  assert.deepEqual(thread.map(item => item.subject), ['DB access request', 'Re: DB access request']);
  const email = await readEmail(backup.root, bill[0].id);
  assert.match(email.body, /Payment is due by 15 November/);
  assert.equal(email.from, '"Billing" <billing@vendor.com>');

  // New mail from a later backup run is picked up; removed mail disappears.
  backup.add(5, { from: 'Ops <ops@example.com>', subject: 'Server maintenance window', date: 'Sat, 28 Nov 2026 10:00:00 +0000', messageId: 'd1@x', body: 'Maintenance on Sunday 2am.' });
  delete backup.manifest.folders.inboxkey.messages[2];
  backup.write();
  const second = await syncIndex(backup.root, { embedder: fakeEmbedder });
  assert.equal(second.added, 1);
  assert.equal(second.removed, 1);
  assert.equal(searchIndex(backup.root, 'maintenance')[0].subject, 'Server maintenance window');
  assert.equal(searchIndex(backup.root, 'birthday').length, 0);
  assert.deepEqual({ emails: indexStatus(backup.root).emails, semantic: indexStatus(backup.root).semantic }, { emails: 4, semantic: true });
});

test('MCP handler speaks JSON-RPC: initialize, tools, calls, errors', async () => {
  const backup = makeBackup(corpus);
  const knowledge = createKnowledge(backup.base, { autoSync: false, embedder: fakeEmbedder });
  await knowledge.refresh();
  const handle = createMcpHandler(knowledge);
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.ok(init.result.capabilities.tools);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const tools = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(tools.result.tools.map(tool => tool.name), ['search_emails', 'get_email', 'get_thread', 'mailbox_status', 'refresh_index']);

  const search = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_emails', arguments: { query: 'invoice payment due' } } });
  const hit = search.result.structuredContent.results[0];
  assert.equal(hit.subject, 'Invoice 4471 for October');
  assert.match(hit.id, /^me@example\.com#inboxkey:1$/);
  const read = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_email', arguments: { id: hit.id } } });
  assert.match(read.result.structuredContent.body, /15 November/);
  const status = await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mailbox_status', arguments: {} } });
  assert.equal(status.result.structuredContent.accounts[0].emails, 4);
  const bad = await handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_email', arguments: { id: 'nobody@x#1' } } });
  assert.equal(bad.result.isError, true);
  assert.equal((await handle({ jsonrpc: '2.0', id: 7, method: 'nope' })).error.code, -32601);
  knowledge.close();
});

test('MCP over HTTP requires the bearer token', async () => {
  const backup = makeBackup(corpus);
  const knowledge = createKnowledge(backup.base, { autoSync: false, embedder: fakeEmbedder });
  const handleHttp = createHttpHandler(createMcpHandler(knowledge), 'secret-token');
  const server = http.createServer(handleHttp);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  try {
    assert.equal((await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json' } })).status, 401);
    assert.equal((await fetch(url, { method: 'POST', body, headers: { authorization: 'Bearer wrong' } })).status, 401);
    const ok = await fetch(url, { method: 'POST', body, headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).result.tools.length, 5);
    const note = await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), headers: { authorization: 'Bearer secret-token' } });
    assert.equal(note.status, 202);
  } finally { server.close(); knowledge.close(); }
});
