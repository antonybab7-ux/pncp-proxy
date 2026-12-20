/* Intermediário (proxy) para a API do PNCP, para rodar no Render.
   - só GET, só duas rotas do pncp.gov.br
   - libera acesso (CORS) só para os sites em ORIGENS
   - tenta a conexão normal; se o certificado do PNCP for recusado,
     repete sem validar o certificado (dados públicos, só leitura)
     e avisa no cabeçalho x-tls */

const http = require('http');
const https = require('https');

const PORTA = process.env.PORT || 3000;
const PERMITIDOS = (process.env.ORIGENS || 'https://busca-pncp.pages.dev')
  .split(',').map(s => s.trim()).filter(Boolean);

const HOST = 'pncp.gov.br';
const ROTAS = {
  '/consulta/': '/api/consulta/',   // API oficial de consulta
  '/pncp/': '/api/pncp/',           // itens e arquivos de uma compra
  '/busca/': '/api/search/',        // busca por texto usada pelo portal
  '/pncp-api/': '/pncp-api/',       // caminho antigo de documentos
};

const cache = new Map();
const TTL = 5 * 60 * 1000;
const MAX = 200;

function cors(req) {
  const o = req.headers.origin || '';
  return {
    'Access-Control-Allow-Origin': PERMITIDOS.includes(o) ? o : PERMITIDOS[0],
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': 'x-upstream-status, x-tls, x-cache, content-disposition, content-type',
    'Vary': 'Origin',
  };
}

function json(res, c, status, obj) {
  res.writeHead(status, { ...c, 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function buscar(path, relaxado) {
  return new Promise((ok, er) => {
    const r = https.request({
      host: HOST, path, method: 'GET', timeout: 25000,
      rejectUnauthorized: !relaxado,
      headers: { accept: 'application/json, */*', 'user-agent': 'Mozilla/5.0 (compatible; AnalistaEditais/1.0)' },
    }, ok);
    r.on('timeout', () => r.destroy(new Error('tempo esgotado')));
    r.on('error', er);
    r.end();
  });
}

const erroCert = e => /certificate|SELF_SIGNED|UNABLE_TO_VERIFY|CERT_|issuer/i.test(((e && (e.code + ' ' + e.message)) || ''));

http.createServer(async (req, res) => {
  const c = cors(req);
  const u = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') { res.writeHead(204, c); return res.end(); }
  if (u.pathname === '/saude') return json(res, c, 200, { ok: true });
  if (req.method !== 'GET') return json(res, c, 405, { erro: 'método não permitido' });

  const pref = Object.keys(ROTAS).find(p => u.pathname.startsWith(p));
  if (!pref) return json(res, c, 404, { erro: 'rota não permitida', rotas: Object.keys(ROTAS) });

  const alvo = ROTAS[pref] + u.pathname.slice(pref.length) + u.search;
  const arquivo = /\/arquivos\//.test(u.pathname);

  const guardado = !arquivo && cache.get(alvo);
  if (guardado && Date.now() - guardado.ts < TTL) {
    res.writeHead(guardado.status, { ...c, ...guardado.headers, 'x-cache': 'hit' });
    return res.end(guardado.body);
  }

  let tls = 'ok', up;
  try {
    try { up = await buscar(alvo, false); }
    catch (e) {
      if (!erroCert(e)) throw e;
      tls = 'relaxado';
      up = await buscar(alvo, true);
    }
  } catch (e) {
    return json(res, c, 502, { erro: 'falha ao falar com o PNCP', detalhe: String((e && e.message) || e), alvo });
  }

  const hd = { 'x-upstream-status': String(up.statusCode), 'x-tls': tls };
  for (const n of ['content-type', 'content-disposition']) if (up.headers[n]) hd[n] = up.headers[n];

  if (arquivo) {
    res.writeHead(up.statusCode, { ...c, ...hd });
    return up.pipe(res);
  }

  const partes = [];
  for await (const p of up) partes.push(p);
  const body = Buffer.concat(partes);

  if (up.statusCode >= 200 && up.statusCode < 300) {
    if (cache.size >= MAX) cache.delete(cache.keys().next().value);
    cache.set(alvo, { ts: Date.now(), status: up.statusCode, headers: hd, body });
  }
  res.writeHead(up.statusCode, { ...c, ...hd });
  res.end(body);
}).listen(PORTA, () => console.log('Proxy PNCP na porta ' + PORTA));
