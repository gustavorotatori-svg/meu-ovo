/**
 * Testes automatizados de seguranca (offline, nao destrutivo).
 * Nao cria dados reais, nao toca producao, nao ha credenciais aqui.
 *
 * Uso: node scripts/security-tests.mjs
 *   BASE_URL=http://localhost:3000
 */
const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');

let passed = 0;
let failed = 0;
const results = [];

function check(name, cond, detail) {
  const ok = !!cond;
  if (ok) passed++; else failed++;
  results.push({ name, ok, detail: detail == null ? undefined : String(detail).slice(0, 160) });
}

async function req(method, path, opts = {}) {
  const url = BASE + path;
  const init = { method, headers: { ...(opts.headers || {}) } };
  if (opts.body !== undefined) {
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    init.headers['content-type'] = opts.contentType || 'application/json';
  }
  try {
    const r = await fetch(url, init);
    const text = await r.text();
    return { status: r.status, headers: r.headers, text };
  } catch (e) {
    return { status: -1, headers: new Headers(), text: String(e).slice(0, 200), error: true };
  }
}

// reachability guard: nao contar falhas de rede como passe
let serverReachable = false;

const SQLI = ["' OR '1'='1", '" OR 1=1--', '; DROP TABLE orders;--', "1' OR '1'='1' /*"];
const NOSQLI = ['{"$gt":""}', '{"$ne":null}', '__proto__', 'constructor', 'prototype', '$where'];
const XSS = ['<script>alert(1)</script>', '"><img src=x onerror=alert(1)>', '<svg/onload=alert(1)>', 'javascript:alert(1)'];
const TRAVERSAL = ['../', '..%2f', '..\\', '%2e%2e%2f', '....//', '/etc/passwd', 'C:\\Windows\\win.ini'];

async function main() {
  // ---------- 0. Reachability (falha dura se servidor down) ----------
  const probe = await req('GET', '/api/health');
  serverReachable = probe.status === 200;
  check('server reachable (GET /api/health 200)', serverReachable, probe.status);
  if (!serverReachable) {
    console.log('\nSERVIDOR INDISPONIVEL — abortando (nao conta como teste de seguranca aprovado).');
    console.log(results.map(r => (r.ok ? 'PASS' : 'FAIL') + '  ' + r.name).join('\n'));
    process.exit(3);
  }

  // ---------- 1. Security headers + CSP ----------
  const home = await req('GET', '/');
  check('GET / returns 200', home.status === 200, home.status);
  const h = home.headers;
  const csp = (h.get('content-security-policy') || '');
  check('CSP present', csp.length > 0);
  check("CSP default-src 'self'", csp.includes("default-src 'self'"));
  check("CSP script-src no 'unsafe-inline'", !/script-src[^;]*unsafe-inline/.test(csp), csp.match(/script-src[^;]*/)?.[0]);
  check("CSP script-src-attr 'none'", /script-src-attr 'none'/.test(csp));
  check("CSP worker-src present", /worker-src/.test(csp));
  check("CSP frame-ancestors 'none'", /frame-ancestors 'none'/.test(csp));
  check("CSP object-src 'none'", /object-src 'none'/.test(csp));
  check("CSP base-uri 'self'", /base-uri 'self'/.test(csp));
  check("CSP form-action", /form-action/.test(csp));
  check('X-Content-Type-Options nosniff', (h.get('x-content-type-options') || '') === 'nosniff');
  check('X-Frame-Options present', !!h.get('x-frame-options'));
  check('Referrer-Policy present', !!h.get('referrer-policy'));
  check('Strict-Transport-Security present', !!h.get('strict-transport-security'));
  check('Cross-Origin-Opener-Policy present', !!h.get('cross-origin-opener-policy'));
  check('X-Powered-By not exposed', !h.get('x-powered-by'));

  // ---------- 2. No secret exposure in responses ----------
  const noSecrets = (txt) => !/(BEGIN (RSA )?PRIVATE KEY|-----BEGIN|"private_key"|service_account|GMAIL_APP_PASSWORD|GEMINI_API_KEY\s*[:=]\s*\S|API_SECRET_KEY\s*[:=]\s*\S|FIREBASE_SERVICE_ACCOUNT_KEY\s*[:=]\s*\S|x-api-key\s*[:=]\s*\S)/i.test(txt);
  check('home has no secrets', noSecrets(home.text));
  const health = await req('GET', '/api/health');
  check('GET /api/health 200', health.status === 200, health.status);
  check('/api/health no env/secret leakage', !/env\s*[:{]|private|secret|key|token|password/i.test(health.text.replace(/"status"/, '')), health.text.slice(0, 120));
  check('/api/health has no env object', !/"env"\s*:/.test(health.text));

  // ---------- 3. AuthN / AuthZ (negative tests) ----------
  const ai = await req('POST', '/api/ai/generate-menu', { body: { cuisine: 'x', restaurantName: 'y' } });
  check('POST /api/ai/generate-menu no-auth -> 401', ai.status === 401, ai.status);
  const aiParse = await req('POST', '/api/ai/parse-menu', { body: {} });
  check('POST /api/ai/parse-menu no-auth -> 401', aiParse.status === 401, aiParse.status);
  const aiProd = await req('POST', '/api/ai/generate-product', { body: {} });
  check('POST /api/ai/generate-product no-auth -> 401', aiProd.status === 401, aiProd.status);
  const accExp = await req('GET', '/api/account/export');
  check('GET /api/account/export no-auth -> 401', accExp.status === 401, accExp.status);
  const accDel = await req('DELETE', '/api/account/data');
  check('DELETE /api/account/data no-auth -> 401', accDel.status === 401, accDel.status);
  const reeng = await req('POST', '/api/notifications/reengage', { body: {} });
  check('POST /api/notifications/reengage no-key -> not 200', reeng.status !== 200, reeng.status);
  const hook = await req('POST', '/api/whatsapp/webhook', { body: {} });
  check('POST /api/whatsapp/webhook no-secret -> 401', hook.status === 401, hook.status);
  const blog = await req('GET', '/api/blog/news');
  // Blog e newsletter sao publicos por design: as paginas publicas os consomem
  // sem API key. O que importa e nao vazar segredo/stack nem gravar lixo: email
  // invalido deve ser rejeitado (400) antes de qualquer escrita.
  check('GET /api/blog/news public -> no secrets/stack', noSecrets(blog.text) && !/\n\s*at\s+\w|node_modules|webpack/.test(blog.text), blog.status);
  const nl = await req('POST', '/api/newsletter/subscribe', { body: { email: 'not-an-email' } });
  check('POST /api/newsletter/subscribe invalid email -> 400', nl.status === 400, nl.status);
  // invalid token must not pass
  const badTok = await req('GET', '/api/account/export', { headers: { authorization: 'Bearer not.a.real.token' } });
  check('GET /api/account/export invalid token -> 401', badTok.status === 401, badTok.status);
  const badKey = await req('POST', '/api/notifications/reengage', { headers: { 'x-api-key': 'definitely-wrong' }, body: {} });
  check('reengage wrong x-api-key -> not 200', badKey.status !== 200, badKey.status);
  const cron = await req('GET', '/api/cron/health');
  // /api/cron/health vive no serverless (server/api.ts) protegido por Bearer timingSafeEqual;
  // no server.ts local nao existe e cai no SPA fallback. Em ambos, NAO vaza secret e NAO concede acesso.
  check('GET /api/cron/health no-secret', noSecrets(cron.text), cron.status + ' noSecrets');

  // ---------- 4. No server-bundle / dotfile exposure ----------
  for (const p of ['/server.cjs', '/dist/server.cjs', '/api/index.js', '/.env', '/.env.production', '/.git/config', '/.gitignore', '/firebase-applet-config.json']) {
    const r = await req('GET', p);
    check('not exposing ' + p, r.status !== 200 || /<!doctype html/i.test(r.text) || noSecrets(r.text), r.status);
  }

  // ---------- 5. CORS restrictive ----------
  const evil = await req('GET', '/api/health', { headers: { origin: 'https://evil.example.com' } });
  const acao = evil.headers.get('access-control-allow-origin') || '';
  check('CORS not wildcard *', acao !== '*', acao);
  check('CORS does not reflect evil origin', !acao.includes('evil.example.com'), acao);
  const pre = await req('OPTIONS', '/api/ai/generate-menu', { headers: { origin: 'https://evil.example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,authorization' } });
  const preAcao = pre.headers.get('access-control-allow-origin') || '';
  check('CORS preflight not evil origin', !preAcao.includes('evil.example.com') && preAcao !== '*', preAcao);
  check('CORS no credentials', !(pre.headers.get('access-control-allow-credentials') === 'true'));

  // ---------- 6. Malformed input safe ----------
  const badJson = await req('POST', '/api/ai/generate-menu', { body: '{not json', contentType: 'application/json' });
  check('invalid JSON not 500/stack', badJson.status !== 500 && !/\n\s*at\s+\w|node_modules|stack/i.test(badJson.text), badJson.status + ' ' + badJson.text.slice(0, 60));
  const noStack = (txt) => !/\n\s*at\s+\w|node_modules|webpack/.test(txt);

  // ---------- 7. Injection safety (XSS / SQLi / NoSQLi / traversal) ----------
  for (const payload of [...SQLI, ...NOSQLI, ...XSS, ...TRAVERSAL]) {
    const inBody = await req('POST', '/api/ai/generate-menu', { body: { cuisine: payload, restaurantName: payload } });
    check('injection in body not 500 + no stack: ' + payload.slice(0, 24), inBody.status !== 500 && noStack(inBody.text), inBody.status);
    const inQuery = await req('GET', '/api/health?q=' + encodeURIComponent(payload));
    check('injection in query not 500 + no stack', inQuery.status !== 500 && noStack(inQuery.text), inQuery.status);
  }
  // prototype pollution attempt in JSON body
  const proto = await req('POST', '/api/ai/generate-menu', { body: '{"__proto__":{"isAdmin":true},"constructor":{"prototype":{"x":1}},"cuisine":"a","restaurantName":"b"}' });
  check('__proto__/constructor not 500 + no stack', proto.status !== 500 && noStack(proto.text), proto.status);
  // path traversal in URL
  const trav = await req('GET', '/' + '../'.repeat(8) + 'etc/passwd');
  check('path traversal in URL not exposing files', !/root:.*:0:0|for 16-bit app|\[boot loader\]/i.test(trav.text));

  // ---------- 8. Mass assignment hints (unknown fields ignored by rules; server uses allow-lists) ----------
  // Hitting unauthenticated protected endpoints with injected role/admin fields still fails.
  const mass = await req('POST', '/api/ai/generate-menu', { body: { cuisine: 'a', restaurantName: 'b', role: 'admin', admin: true, isAdmin: true, permissions: ['*'], userId: 'someone-else' } });
  check('mass-assignment fields do not grant access (no-auth still blocked)', mass.status !== 200, mass.status);

  // ---------- Summary ----------
  console.log('\n=== SECURITY TESTS ===');
  for (const r of results) {
    console.log((r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail ? '   [' + r.detail + ']' : ''));
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + results.length + ' total');
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
