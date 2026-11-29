const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { cosine } = require('./rag-embed.cjs');

// A derived, disposable retrieval index beside each backup. The manifest and
// .eml files stay authoritative; deleting .cache/rag.db only forces a rebuild.
let parser;
const simpleParser = (...args) => (parser ||= require('mailparser').simpleParser)(...args);
const SCHEMA_VERSION = 2;
// Header signals for insights, stored as a bitmask in docs.flags.
const FLAGS = { list: 1, bulk: 2, auto: 4, noreply: 8 };
const CHUNK_CHARS = 1000;
const CHUNK_OVERLAP = 150;
const MAX_BODY_CHARS = 120000;
const MAX_EMAIL_BYTES = 50 * 1024 * 1024;

const portable = file => String(file).replace(/\\/g, '/');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').trimStart());

// One file per platform: SQLite WAL locking does not work between Windows and a
// Linux container sharing a bind mount, so Docker and the desktop app never share it.
const indexPath = root => path.join(root, '.cache', `rag.${process.platform}.db`);

function openIndex(root) {
  const directory = path.join(root, '.cache');
  fs.mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(indexPath(root));
  db.exec('PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;');
  if (db.prepare('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) {
    db.exec(`DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS chunk_fts; DROP TABLE IF EXISTS meta;
      PRAGMA user_version=${SCHEMA_VERSION};`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, folder TEXT, file TEXT, sha256 TEXT, subject TEXT, sender TEXT,
      recipients TEXT, sent_at INTEGER, message_id TEXT, thread_key TEXT, attachments TEXT, bytes INTEGER,
      from_addr TEXT, to_addrs TEXT, cc_addrs TEXT, flags INTEGER);
    CREATE INDEX IF NOT EXISTS docs_thread ON docs(thread_key);
    CREATE INDEX IF NOT EXISTS docs_date ON docs(sent_at);
    CREATE TABLE IF NOT EXISTS chunks (id INTEGER PRIMARY KEY, doc_id TEXT, ord INTEGER, text TEXT, vec BLOB);
    CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(subject, sender, body, tokenize='porter unicode61 remove_diacritics 2');
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);`);
  return db;
}

const getMeta = (db, key) => db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null;
const setMeta = (db, key, value) => db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(key, String(value));

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
}

// Quoted reply lines repeat earlier messages; dropping them keeps rankings honest.
function cleanBody(text) {
  return String(text || '').replace(/\r\n?/g, '\n').split('\n').filter(line => !/^\s*>/.test(line)).join('\n')
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_BODY_CHARS);
}

function chunkText(text, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) {
      const breakAt = Math.max(text.lastIndexOf('\n\n', end), text.lastIndexOf('. ', end), text.lastIndexOf('\n', end));
      if (breakAt > start + size / 2) end = breakAt + 1;
    }
    chunks.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks.filter(Boolean);
}

function threadKey(mail) {
  const references = Array.isArray(mail.references) ? mail.references : mail.references ? [mail.references] : [];
  return references[0] || mail.inReplyTo || mail.messageId || null;
}

const addresses = field => (Array.isArray(field) ? field : field ? [field] : [])
  .flatMap(group => group.value || []).flatMap(entry => entry.group ? entry.group : [entry])
  .map(entry => String(entry.address || '').toLowerCase()).filter(Boolean);

// Lower-cased addresses plus mailing-list/automation header flags.
function addressing(mail) {
  const header = name => String(mail.headers?.get(name) ?? '').toLowerCase();
  const fromAddr = addresses(mail.from)[0] || '';
  let flags = 0;
  if (mail.headers?.has('list') || mail.headers?.has('list-unsubscribe') || mail.headers?.has('list-id')) flags |= FLAGS.list;
  if (/^(bulk|list|junk)$/.test(header('precedence').trim())) flags |= FLAGS.bulk;
  const auto = header('auto-submitted');
  if ((auto && auto !== 'no') || mail.headers?.has('x-autoreply') || mail.headers?.has('x-autorespond')) flags |= FLAGS.auto;
  if (/^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|notifications?|alerts?|bounce)[^@]*@/.test(fromAddr)) flags |= FLAGS.noreply;
  return { fromAddr, toAddrs: addresses(mail.to).join(' '), ccAddrs: addresses(mail.cc).join(' '), flags };
}

async function parseEmail(file) {
  if (fs.statSync(file).size > MAX_EMAIL_BYTES) return null;
  return simpleParser(fs.createReadStream(file));
}

function manifestRecords(root) {
  const file = path.join(root, 'manifest.json');
  if (!fs.existsSync(file)) return new Map();
  const manifest = readJson(file);
  const records = new Map();
  for (const [key, folder] of Object.entries(manifest.folders || {})) {
    for (const [uid, record] of Object.entries(folder.messages || {})) {
      if (record.complete === false || !record.file) continue;
      records.set(`${key}:${uid}`, { ...record, file: portable(record.file), folder: folder.name });
    }
  }
  return records;
}

function removeDoc(db, id) {
  for (const { id: chunk } of db.prepare('SELECT id FROM chunks WHERE doc_id=?').all(id)) db.prepare('DELETE FROM chunk_fts WHERE rowid=?').run(chunk);
  db.prepare('DELETE FROM chunks WHERE doc_id=?').run(id);
  db.prepare('DELETE FROM docs WHERE id=?').run(id);
}

const toBlob = vector => vector ? Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength) : null;
const fromBlob = blob => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

// Brings the index in line with the manifest. Only new or changed emails are
// parsed; removed ones are dropped. Safe to call repeatedly and concurrently.
async function syncIndex(root, { embedder = null, onProgress = () => {}, shouldStop = () => false } = {}) {
  const db = openIndex(root);
  const result = { added: 0, removed: 0, embedded: 0, skipped: 0, total: 0 };
  try {
    // Vectors from a different model are not comparable: clear them first so
    // only those are re-embedded, never freshly indexed passages.
    if (embedder && getMeta(db, 'model') !== embedder.id) transaction(db, () => { db.exec('UPDATE chunks SET vec=NULL'); setMeta(db, 'model', embedder.id); });
    const wanted = manifestRecords(root);
    const existing = new Map(db.prepare('SELECT id, sha256 FROM docs').all().map(row => [row.id, row.sha256]));
    const stale = [...existing].filter(([id, hash]) => wanted.get(id)?.sha256 !== hash).map(([id]) => id);
    if (stale.length) transaction(db, () => stale.forEach(id => removeDoc(db, id)));
    result.removed = stale.filter(id => !wanted.has(id)).length;
    const pending = [...wanted].filter(([id, record]) => existing.get(id) !== record.sha256);
    const base = path.resolve(root);
    const insertDoc = db.prepare('INSERT OR REPLACE INTO docs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insertChunk = db.prepare('INSERT INTO chunks (doc_id, ord, text, vec) VALUES (?, ?, ?, ?)');
    const insertFts = db.prepare('INSERT INTO chunk_fts (rowid, subject, sender, body) VALUES (?, ?, ?, ?)');
    let done = 0;
    for (let i = 0; i < pending.length; i += 20) {
      if (shouldStop()) break;
      const batch = [];
      for (const [id, record] of pending.slice(i, i + 20)) {
        const file = path.resolve(base, record.file);
        if (!file.startsWith(base + path.sep)) { result.skipped++; continue; }
        let mail;
        try { mail = await parseEmail(file); } catch { mail = null; }
        if (!mail) { result.skipped++; continue; }
        const subject = mail.subject || record.subject || 'No subject';
        const sender = mail.from?.text || record.sender || '';
        const recipients = [mail.to?.text, mail.cc?.text].filter(Boolean).join('; ');
        const date = mail.date && Number.isFinite(mail.date.getTime()) ? mail.date.getTime() : Date.parse(record.sentAt || record.internalDate) || null;
        const attachments = (mail.attachments || []).map(item => item.filename).filter(Boolean);
        const body = cleanBody(mail.text);
        const header = `Subject: ${subject}\nFrom: ${sender}\nTo: ${recipients}\nFolder: ${record.folder}` + (attachments.length ? `\nAttachments: ${attachments.join(', ')}` : '');
        const chunks = chunkText(body);
        if (!chunks.length) chunks.push('');
        batch.push({ id, record, subject, sender, recipients, date, attachments, header,
          messageId: mail.messageId || null, thread: threadKey(mail), ...addressing(mail),
          chunks: chunks.map(text => ({ text, vec: embedder ? embedder.embed(header + '\n' + text) : null })) });
      }
      transaction(db, () => {
        for (const doc of batch) {
          removeDoc(db, doc.id);
          insertDoc.run(doc.id, doc.record.folder, doc.record.file, doc.record.sha256, doc.subject, doc.sender, doc.recipients,
            doc.date, doc.messageId, doc.thread, JSON.stringify(doc.attachments), doc.record.bytes || null,
            doc.fromAddr, doc.toAddrs, doc.ccAddrs, doc.flags);
          doc.chunks.forEach((chunk, ord) => {
            const { lastInsertRowid } = insertChunk.run(doc.id, ord, chunk.text, toBlob(chunk.vec));
            insertFts.run(lastInsertRowid, doc.subject, doc.sender, (ord === 0 ? doc.header + '\n' : '') + chunk.text);
          });
        }
      });
      result.added += batch.length;
      done += Math.min(20, pending.length - i);
      onProgress({ done, total: pending.length });
    }
    if (embedder) {
      // Backfill vectors for emails indexed before the model was available.
      const missing = db.prepare(`SELECT c.id, c.text, c.ord, d.subject, d.sender, d.recipients, d.folder, d.attachments
        FROM chunks c JOIN docs d ON d.id=c.doc_id WHERE c.vec IS NULL`).all();
      const update = db.prepare('UPDATE chunks SET vec=? WHERE id=?');
      for (let i = 0; i < missing.length && !shouldStop(); i += 200) {
        transaction(db, () => {
          for (const row of missing.slice(i, i + 200)) {
            const attachments = JSON.parse(row.attachments || '[]');
            const header = `Subject: ${row.subject}\nFrom: ${row.sender}\nTo: ${row.recipients}\nFolder: ${row.folder}` + (attachments.length ? `\nAttachments: ${attachments.join(', ')}` : '');
            update.run(toBlob(embedder.embed(header + '\n' + row.text)), row.id);
            result.embedded++;
          }
        });
      }
    }
    if (result.added || stale.length || result.embedded) setMeta(db, 'revision', Date.now() + ':' + Math.random().toString(36).slice(2));
    setMeta(db, 'syncedAt', new Date().toISOString());
    result.total = db.prepare('SELECT count(*) AS n FROM docs').get().n;
    return result;
  } finally { db.close(); }
}

function indexStatus(root) {
  if (!fs.existsSync(indexPath(root))) return { emails: 0, chunks: 0, semantic: false, syncedAt: null };
  const db = openIndex(root);
  try {
    const chunks = db.prepare('SELECT count(*) AS n, count(vec) AS v FROM chunks').get();
    return { emails: db.prepare('SELECT count(*) AS n FROM docs').get().n, chunks: chunks.n,
      semantic: chunks.n > 0 && chunks.v === chunks.n, model: getMeta(db, 'model'), syncedAt: getMeta(db, 'syncedAt') };
  } finally { db.close(); }
}

// --- Retrieval ---
const vectorCache = new Map();
function loadVectors(db, root) {
  const revision = getMeta(db, 'revision');
  const cached = vectorCache.get(root);
  if (cached && cached.revision === revision) return cached;
  const rows = db.prepare('SELECT id, doc_id, vec FROM chunks WHERE vec IS NOT NULL').all();
  const entry = { revision, rows: rows.map(row => ({ id: Number(row.id), doc: row.doc_id, vec: fromBlob(row.vec) })) };
  vectorCache.set(root, entry);
  return entry;
}

const STOPWORDS = new Set(('a an and are as at be but by can could did do does for from had has have how i if in into is it its me my of on or our '
  + 'please show tell that the their them there these they this to was we were what when where which who whom why will with would you your about any all '
  + 'find email emails mail mails message messages give list get').split(' '));

function queryTerms(text) {
  const words = [...new Set((String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(term => term.length > 1))];
  const content = words.filter(term => !STOPWORDS.has(term));
  return (content.length ? content : words).slice(0, 32);
}

function ftsQuery(text) {
  const terms = queryTerms(text);
  return terms.length ? terms.map(term => `"${term}"`).join(' OR ') : null;
}

// Share of query terms found in the subject (prefix match approximates stemming).
function subjectCoverage(subject, terms) {
  if (!terms.length) return 0;
  const words = String(subject).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const stem = term => term.slice(0, Math.max(3, Math.min(term.length, 5)));
  return terms.filter(term => words.some(word => word === term || (term.length > 3 && word.length > 3 && stem(word) === stem(term)))).length / terms.length;
}

function docFilter(filters = {}) {
  const after = filters.after ? Date.parse(filters.after) : NaN;
  const before = filters.before ? Date.parse(filters.before) : NaN;
  const folder = filters.folder ? String(filters.folder).toLowerCase() : null;
  const from = filters.from ? String(filters.from).toLowerCase() : null;
  return doc => (!folder || String(doc.folder).toLowerCase() === folder)
    && (!from || String(doc.sender).toLowerCase().includes(from))
    && (Number.isNaN(after) || (doc.sent_at ?? -Infinity) >= after)
    && (Number.isNaN(before) || (doc.sent_at ?? Infinity) < before);
}

const snippet = (text, limit = 500) => { const clean = String(text).replace(/\s+/g, ' ').trim(); return clean.length > limit ? clean.slice(0, limit) + '…' : clean; };

// Hybrid retrieval with score fusion per email:
//   0.5 x BM25 (normalized to the best hit) + 0.4 x semantic similarity
//   (normalized over candidates) + 0.25 x subject coverage, then a mild
// recency boost. Score fusion keeps a decisive keyword match decisive, and
// per-email maxima stop long threads winning by sheer passage count.
const WEIGHTS = { keyword: 0.5, semantic: 0.4, subject: 0.25, recency: 0.05 };
function searchIndex(root, query, { embedder = null, limit = 10, filters = {}, now = Date.now() } = {}) {
  if (!fs.existsSync(indexPath(root))) return [];
  const db = openIndex(root);
  try {
    const docs = new Map(db.prepare('SELECT id, folder, subject, sender, recipients, sent_at, attachments, thread_key FROM docs').all().map(doc => [doc.id, doc]));
    const allowed = docFilter(filters);
    const candidates = new Map();
    const entry = docId => {
      if (!candidates.has(docId)) candidates.set(docId, { keyword: 0, keywordChunk: null, semantic: null, semanticChunk: null });
      return candidates.get(docId);
    };
    const terms = queryTerms(query);
    const match = ftsQuery(query);
    if (match) {
      const rows = db.prepare(`SELECT f.rowid AS id, c.doc_id AS doc, -bm25(chunk_fts, 4.0, 2.0, 1.0) AS score FROM chunk_fts f
        JOIN chunks c ON c.id=f.rowid WHERE chunk_fts MATCH ? ORDER BY bm25(chunk_fts, 4.0, 2.0, 1.0) LIMIT 500`).all(match);
      for (const row of rows) {
        const doc = docs.get(row.doc);
        if (!doc || !allowed(doc)) continue;
        const item = entry(row.doc);
        if (row.score > item.keyword) { item.keyword = row.score; item.keywordChunk = Number(row.id); }
      }
    }
    if (embedder) {
      const queryVector = embedder.embed(query);
      const best = new Map();
      for (const row of loadVectors(db, root).rows) {
        const doc = docs.get(row.doc);
        if (!doc || !allowed(doc)) continue;
        const similarity = cosine(queryVector, row.vec);
        const current = best.get(row.doc);
        if (!current || similarity > current.similarity) best.set(row.doc, { similarity, chunk: row.id });
      }
      // Keep the top semantic candidates so unrelated mail is not scored at all.
      const top = [...best].sort((a, b) => b[1].similarity - a[1].similarity).slice(0, 300);
      for (const [docId, { similarity, chunk }] of top) { const item = entry(docId); item.semantic = similarity; item.semanticChunk = chunk; }
    }
    if (!candidates.size) return [];
    const items = [...candidates];
    const maxKeyword = Math.max(0, ...items.map(([, item]) => item.keyword));
    const semantics = items.map(([, item]) => item.semantic).filter(value => value !== null);
    const minSemantic = semantics.length ? Math.min(...semantics) : 0;
    const maxSemantic = semantics.length ? Math.max(...semantics) : 0;
    const results = items.map(([docId, item]) => {
      const doc = docs.get(docId);
      const keyword = maxKeyword > 0 ? item.keyword / maxKeyword : 0;
      const semantic = item.semantic === null || maxSemantic <= minSemantic ? 0 : (item.semantic - minSemantic) / (maxSemantic - minSemantic);
      const subject = subjectCoverage(doc.subject, terms);
      const ageDays = doc.sent_at ? Math.max(0, (now - doc.sent_at) / 86400000) : 3650;
      const score = (WEIGHTS.keyword * keyword + WEIGHTS.semantic * semantic + WEIGHTS.subject * subject) * (1 + WEIGHTS.recency * Math.exp(-ageDays / 180));
      const via = [keyword > 0 && 'keyword', semantic >= 0.5 && 'semantic', subject > 0 && 'subject'].filter(Boolean);
      return { doc, score, bestChunk: item.keywordChunk ?? item.semanticChunk, via };
    }).sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(50, limit)));
    const chunkText = db.prepare('SELECT text FROM chunks WHERE id=?');
    return results.map(({ doc, score, bestChunk, via }) => ({
      id: doc.id, subject: doc.subject, from: doc.sender, to: doc.recipients, folder: doc.folder,
      date: doc.sent_at ? new Date(doc.sent_at).toISOString() : null, attachments: JSON.parse(doc.attachments || '[]'),
      score: Number(score.toFixed(4)), matchedBy: via, passage: snippet(bestChunk === null ? '' : chunkText.get(bestChunk)?.text || ''),
    }));
  } finally { db.close(); }
}

function getDoc(root, id) {
  const db = openIndex(root);
  try { return db.prepare('SELECT * FROM docs WHERE id=?').get(id) || null; } finally { db.close(); }
}

function threadDocs(root, id) {
  const db = openIndex(root);
  try {
    const doc = db.prepare('SELECT * FROM docs WHERE id=?').get(id);
    if (!doc) return [];
    const subject = String(doc.subject || '').replace(/^\s*((re|fw|fwd|aw|sv)\s*(\[\d+\])?\s*:\s*)+/i, '').trim().toLowerCase();
    const related = doc.thread_key ? db.prepare('SELECT * FROM docs WHERE thread_key=? OR message_id=?').all(doc.thread_key, doc.thread_key) : [doc];
    if (related.length <= 1 && subject) {
      for (const row of db.prepare('SELECT * FROM docs').all()) {
        const other = String(row.subject || '').replace(/^\s*((re|fw|fwd|aw|sv)\s*(\[\d+\])?\s*:\s*)+/i, '').trim().toLowerCase();
        if (other === subject && !related.some(item => item.id === row.id)) related.push(row);
      }
    }
    const first = db.prepare('SELECT text FROM chunks WHERE doc_id=? ORDER BY ord LIMIT 1');
    return related.sort((a, b) => (a.sent_at || 0) - (b.sent_at || 0))
      .map(row => ({ id: row.id, subject: row.subject, from: row.sender, to: row.recipients, folder: row.folder,
        date: row.sent_at ? new Date(row.sent_at).toISOString() : null, passage: snippet(first.get(row.id)?.text || '', 800) }));
  } finally { db.close(); }
}

async function readEmail(root, id, maxChars = 20000) {
  const doc = getDoc(root, id);
  if (!doc) return null;
  const base = fs.realpathSync(root);
  const file = fs.realpathSync(path.resolve(base, doc.file));
  if (!file.startsWith(base + path.sep) || path.extname(file).toLowerCase() !== '.eml') throw new Error('Invalid saved email path.');
  const mail = await parseEmail(file);
  const text = String(mail?.text || '').trim();
  return { id, subject: doc.subject, from: doc.sender, to: mail?.to?.text || '', cc: mail?.cc?.text || '', folder: doc.folder,
    date: doc.sent_at ? new Date(doc.sent_at).toISOString() : null, attachments: JSON.parse(doc.attachments || '[]'),
    body: text.length > maxChars ? text.slice(0, maxChars) + '\n…[truncated]' : text, truncated: text.length > maxChars };
}

module.exports = { FLAGS, indexPath, openIndex, syncIndex, indexStatus, searchIndex, readEmail, threadDocs, chunkText, cleanBody, ftsQuery, manifestRecords };
