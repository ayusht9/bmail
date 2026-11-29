const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Local, offline sentence embeddings using a static (model2vec) model: each
// WordPiece token maps to a fixed vector and a text's embedding is their mean.
// Pure JavaScript, no native runtime. Only the public model files are
// downloaded once; email content never leaves the machine.
const MODEL = {
  id: 'minishlab/potion-base-8M',
  revision: 'bf8b056651a2c21b8d2565580b8569da283cab23',
  dimensions: 256,
  files: {
    'config.json': '2a6ac0e9aaa356a68a5688070db78fc3a464fefe85d2f06a1905ce3718687553',
    'tokenizer.json': 'e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50',
    'model.safetensors': 'f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2',
  },
};
const MAX_TOKENS = 512;

function modelDirectory(base) {
  return process.env.BMAIL_MODEL_DIR || path.join(base, 'models', 'potion-base-8M');
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function modelReady(directory) {
  return Object.keys(MODEL.files).every(name => fs.existsSync(path.join(directory, name)));
}

// Downloads the pinned revision and verifies every file before it is used.
async function ensureModel(directory, fetchImpl = globalThis.fetch) {
  if (modelReady(directory)) return directory;
  fs.mkdirSync(directory, { recursive: true });
  for (const [name, expected] of Object.entries(MODEL.files)) {
    const target = path.join(directory, name);
    if (fs.existsSync(target)) continue;
    const url = `https://huggingface.co/${MODEL.id}/resolve/${MODEL.revision}/${name}`;
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`Could not download the search model (${response.status}).`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('The downloaded search model failed verification.');
    const temporary = target + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, bytes);
    fs.renameSync(temporary, target);
  }
  return directory;
}

// --- BERT (uncased) normalization, pre-tokenization and WordPiece ---
const isControl = ch => /[\p{Cc}\p{Cf}]/u.test(ch) && ch !== '\t' && ch !== '\n' && ch !== '\r';
const isPunctuation = ch => {
  const code = ch.codePointAt(0);
  return (code >= 33 && code <= 47) || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126) || /\p{P}/u.test(ch);
};
const isChinese = code => (code >= 0x4E00 && code <= 0x9FFF) || (code >= 0x3400 && code <= 0x4DBF) || (code >= 0x20000 && code <= 0x2A6DF)
  || (code >= 0x2A700 && code <= 0x2B73F) || (code >= 0x2B740 && code <= 0x2B81F) || (code >= 0x2B820 && code <= 0x2CEAF)
  || (code >= 0xF900 && code <= 0xFAFF) || (code >= 0x2F800 && code <= 0x2FA1F);

function normalize(text) {
  let out = '';
  for (const ch of String(text)) {
    const code = ch.codePointAt(0);
    if (code === 0 || code === 0xFFFD || isControl(ch)) continue;
    if (/\s/u.test(ch)) out += ' ';
    else if (isChinese(code)) out += ' ' + ch + ' ';
    else out += ch;
  }
  return out.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
}

function preTokenize(text) {
  const words = [];
  for (const piece of text.split(' ')) {
    let current = '';
    for (const ch of piece) {
      if (isPunctuation(ch)) { if (current) words.push(current); words.push(ch); current = ''; }
      else current += ch;
    }
    if (current) words.push(current);
  }
  return words;
}

function createTokenizer(spec) {
  const vocab = new Map(Object.entries(spec.model.vocab));
  const unk = vocab.get(spec.model.unk_token);
  const prefix = spec.model.continuing_subword_prefix || '##';
  const maxChars = spec.model.max_input_chars_per_word || 100;
  return function tokenize(text, limit = MAX_TOKENS) {
    const ids = [];
    for (const word of preTokenize(normalize(text))) {
      const chars = Array.from(word);
      if (chars.length > maxChars) { ids.push(unk); continue; }
      const pieces = [];
      let start = 0;
      while (start < chars.length) {
        let end = chars.length;
        let found;
        while (start < end) {
          const candidate = (start ? prefix : '') + chars.slice(start, end).join('');
          if (vocab.has(candidate)) { found = vocab.get(candidate); break; }
          end--;
        }
        if (found === undefined) { pieces.length = 0; pieces.push(unk); break; }
        pieces.push(found);
        start = end;
      }
      ids.push(...pieces);
      if (ids.length >= limit) return { ids: ids.slice(0, limit), unk };
    }
    return { ids, unk };
  };
}

function readSafetensors(file) {
  const buffer = fs.readFileSync(file);
  const headerLength = Number(buffer.readBigUInt64LE(0));
  const header = JSON.parse(buffer.subarray(8, 8 + headerLength).toString('utf8'));
  const tensor = header.embeddings;
  if (!tensor || tensor.dtype !== 'F32') throw new Error('Unsupported search model format.');
  const start = 8 + headerLength + tensor.data_offsets[0];
  const bytes = buffer.subarray(start, 8 + headerLength + tensor.data_offsets[1]);
  const copy = new Float32Array(bytes.length / 4);
  new Uint8Array(copy.buffer).set(bytes);
  return { matrix: copy, rows: tensor.shape[0], dimensions: tensor.shape[1] };
}

function loadEmbedder(directory) {
  const config = JSON.parse(fs.readFileSync(path.join(directory, 'config.json'), 'utf8'));
  const tokenize = createTokenizer(JSON.parse(fs.readFileSync(path.join(directory, 'tokenizer.json'), 'utf8')));
  const { matrix, rows, dimensions } = readSafetensors(path.join(directory, 'model.safetensors'));
  function embed(text) {
    const { ids, unk } = tokenize(text);
    const vector = new Float32Array(dimensions);
    let count = 0;
    for (const id of ids) {
      if (id === unk || id === undefined || id >= rows) continue;
      const offset = id * dimensions;
      for (let i = 0; i < dimensions; i++) vector[i] += matrix[offset + i];
      count++;
    }
    if (!count) return vector;
    let norm = 0;
    for (let i = 0; i < dimensions; i++) { vector[i] /= count; norm += vector[i] * vector[i]; }
    if (config.normalize !== false && norm > 0) {
      norm = Math.sqrt(norm);
      for (let i = 0; i < dimensions; i++) vector[i] /= norm;
    }
    return vector;
  }
  return { id: `${MODEL.id}@${MODEL.revision.slice(0, 7)}`, dimensions, embed };
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

// `node rag-embed.cjs --download <dir>` prepares the model ahead of time (Docker build).
if (require.main === module && process.argv[2] === '--download') {
  const directory = path.resolve(process.argv[3] || modelDirectory(process.cwd()));
  ensureModel(directory).then(() => {
    for (const [name, expected] of Object.entries(MODEL.files)) if (sha256(path.join(directory, name)) !== expected) throw new Error('Model verification failed: ' + name);
    console.log('Search model ready at ' + directory);
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { MODEL, modelDirectory, modelReady, ensureModel, loadEmbedder, createTokenizer, normalize, preTokenize, cosine };
