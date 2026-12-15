// my-word-relay
// 「マイWord」の自動同期の中継。
// 文書データは非公開GitHubリポジトリの data/docs.json に保存する。
// 鍵（GitHubトークン）は環境変数 GITHUB_TOKEN にだけ置く。
// 利用者の合言葉は環境変数 PASSPHRASE で照合する（値はコードに書かない）。

const http = require('http');
const crypto = require('crypto');

const TOKEN = process.env.GITHUB_TOKEN;
const OWNER = process.env.GH_OWNER || 'akt8988';
const REPO = process.env.GH_REPO || 'my-word-docs';
const PASSPHRASE = process.env.PASSPHRASE || '';
const DOCS_PATH = 'data/docs.json';
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://akt8988.github.io';
const API_BASE = process.env.GH_API_BASE || 'https://api.github.com';
const PORT = process.env.PORT || 3000;

if (!TOKEN) {
  console.error('GITHUB_TOKEN is not set');
  process.exit(1);
}
if (!PASSPHRASE) {
  console.error('PASSPHRASE is not set');
  process.exit(1);
}

// ---- simple rate limit: 300 requests / hour / IP ----
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const list = (hits.get(ip) || []).filter(t => now - t < hour);
  list.push(now);
  hits.set(ip, list);
  return list.length > 300;
}

function passphraseOk(givenB64) {
  if (!givenB64) return false;
  // 合言葉は base64(UTF-8) で送られてくる。HTTPヘッダーは日本語をそのまま
  // 運べない（ブラウザ・Node双方で文字化けする）ため、この形式に統一している。
  let given;
  try { given = Buffer.from(String(givenB64), 'base64').toString('utf-8'); }
  catch { return false; }
  const a = Buffer.from(given);
  const b = Buffer.from(PASSPHRASE);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ---- GitHub Contents API ----
async function gh(path, opts = {}) {
  return fetch(`${API_BASE}${path}`, {
    ...opts,
    headers: {
      'Authorization': `Bearer ${TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'my-word-relay',
      ...(opts.headers || {}),
    },
  });
}

const EMPTY_STORE = { docs: [], deleted: [] };

async function getStore() {
  const res = await gh(`/repos/${OWNER}/${REPO}/contents/${DOCS_PATH}`);
  if (res.status === 404) return { value: EMPTY_STORE, sha: null };
  if (!res.ok) throw new Error(`GET ${DOCS_PATH} failed: ${res.status}`);
  const data = await res.json();
  const text = Buffer.from(data.content, 'base64').toString('utf-8');
  let value;
  try { value = JSON.parse(text); } catch { value = EMPTY_STORE; }
  if (!value || !Array.isArray(value.docs)) value = EMPTY_STORE;
  return { value, sha: data.sha };
}

// returns { sha } on success; throws err with .conflict=true on sha mismatch
async function putStore(value, sha) {
  const body = {
    message: 'マイWord 同期',
    content: Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf-8').toString('base64'),
  };
  if (sha) body.sha = sha;
  const res = await gh(`/repos/${OWNER}/${REPO}/contents/${DOCS_PATH}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 409 || res.status === 422) {
    const err = new Error('sha conflict');
    err.conflict = true;
    throw err;
  }
  if (!res.ok) throw new Error(`PUT ${DOCS_PATH} failed: ${res.status}`);
  const data = await res.json();
  return { sha: data.content && data.content.sha };
}

function validStore(v) {
  return v && Array.isArray(v.docs) && v.docs.every(d =>
    d && typeof d.id === 'string' && typeof d.title === 'string' &&
    typeof d.html === 'string' && typeof d.updated === 'number');
}

// ---- HTTP server ----
function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Passphrase',
    'Vary': 'Origin',
  };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > limit) { reject(new Error('too big')); req.destroy(); }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders() };
  const send = (code, obj) => { res.writeHead(code, headers); res.end(JSON.stringify(obj)); };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    res.end();
    return;
  }

  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
    send(200, { ok: true });
    return;
  }

  if (url.pathname === '/api/word/docs' && (req.method === 'GET' || req.method === 'PUT')) {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
    if (rateLimited(ip)) { send(429, { ok: false, error: 'too many requests' }); return; }
    if (!passphraseOk(req.headers['x-passphrase'])) {
      send(401, { ok: false, error: 'unauthorized' });
      return;
    }

    if (req.method === 'GET') {
      try {
        const { value, sha } = await getStore();
        send(200, { ok: true, value, sha });
      } catch (e) {
        console.error('get failed:', e.message);
        send(502, { ok: false, error: 'storage failed' });
      }
      return;
    }

    // PUT
    let parsed;
    try { parsed = JSON.parse(await readBody(req, 8 * 1024 * 1024)); }
    catch { send(400, { ok: false, error: 'invalid body' }); return; }
    if (!validStore(parsed.value)) { send(400, { ok: false, error: 'invalid store' }); return; }
    try {
      const { sha } = await putStore(parsed.value, parsed.sha || null);
      send(200, { ok: true, sha });
    } catch (e) {
      if (e.conflict) {
        try {
          const current = await getStore();
          send(409, { ok: false, error: 'conflict', value: current.value, sha: current.sha });
        } catch {
          send(409, { ok: false, error: 'conflict' });
        }
        return;
      }
      console.error('put failed:', e.message);
      send(502, { ok: false, error: 'storage failed' });
    }
    return;
  }

  send(404, { ok: false, error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`my-word-relay listening on ${PORT}`);
});
