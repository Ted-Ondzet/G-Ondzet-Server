// v5.81 : nombre de telechargements par plateforme. Lancer : node test_counts.js (lance son propre serveur ; TRUST_PROXY=1 pour simuler des adresses IP differentes)
const http = require('http'), { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const PORT = 3941, SITEP = 3942, B = 'http://localhost:' + PORT, AD = { 'x-admin-key': 'secret123' };
const fake = http.createServer((req, res) => { res.statusCode = 404; res.end('no'); }).listen(SITEP);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcn-'));
const env = Object.assign({}, process.env, { PORT, DATA_DIR: dir, ADMIN_KEY: 'secret123', SITE_URL: 'http://localhost:' + SITEP, TRUST_PROXY: '1' });
let srv = spawn('node', ['server.js'], { env, stdio: 'ignore' });
let bad = 0; const ok = (n, c, d) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (c ? '' : '  ' + JSON.stringify(d))); if (!c) bad = 1; };
async function j(m, p, b, h, manual) { const r = await fetch(B + p, { method: m, redirect: manual ? 'manual' : 'follow', headers: Object.assign({ 'Content-Type': 'application/json' }, h || {}), body: b ? JSON.stringify(b) : undefined }); let x = {}; try { x = await r.json(); } catch (e) { } return [r.status, x, r]; }
const ip = n => ({ 'x-forwarded-for': '10.0.0.' + n });
const WURL = 'https://download1.mediafire.com/t/k/Setup.exe', AURL = 'https://example.org/app.apk';
async function ready() { for (let i = 0; i < 40; i++) { try { const r = await fetch(B + '/healthz'); if ((await r.json()).ready) return; } catch (e) { } await new Promise(r => setTimeout(r, 250)); } }
(async () => {
  await ready();
  await j('POST', '/v1/admin/downloads/link', { platform: 'pc', version: '11.2', url: WURL }, AD);
  await j('POST', '/v1/admin/downloads/link', { platform: 'android', version: '5.80', url: AURL }, AD);
  let [s, r] = await j('GET', '/public/versions.json');
  ok('public : 0 telechargement au depart', s === 200 && r.apps[0].platforms.windows.downloads === 0 && r.apps[0].platforms.android.downloads === 0, r);
  await j('GET', '/public/dl?platform=windows&version=11.2&json=1', null, ip(1));
  [s, r] = await j('GET', '/public/versions.json');
  ok('json=1 seul (preparation du lien) : pas compte', r.apps[0].platforms.windows.downloads === 0, r);
  await j('GET', '/public/dl?platform=pc&strict=1&version=11.2', null, ip(1), true);
  await j('GET', '/public/dl?platform=pc&strict=1&version=11.2', null, ip(1), true);
  [s, r] = await j('GET', '/public/versions.json');
  ok('redirection 302 comptee, meme IP deux fois = une seule', r.apps[0].platforms.windows.downloads === 1, r);
  await j('GET', '/public/dl?platform=windows&version=11.2', null, ip(2), true);
  await j('GET', '/public/dl?platform=windows&version=11.2&json=1&count=1', null, ip(3));
  await j('GET', '/public/dl?platform=android&version=5.80', null, ip(4), true);
  [s, r] = await j('GET', '/public/versions.json');
  ok('Windows : 3 (IP 1, 2, 3 ; count=1 compte)', r.apps[0].platforms.windows.downloads === 3, r);
  ok('Android compte a part : 1', r.apps[0].platforms.android.downloads === 1, r);
  [s, r] = await j('GET', '/v1/admin/downloads', null, AD);
  const w = r.counts && r.counts.windows;
  ok('admin : total / aujourd\'hui / 7 jours / par version', s === 200 && w.total === 3 && w.today === 3 && w.week === 3 && w.versions['11.2'] === 3 && r.counts.android.total === 1, r);
  [s, r] = await j('GET', '/v1/admin/downloads');
  ok('admin : sans cle refuse', s === 403, r);
  await new Promise(x => setTimeout(x, 800));
  srv.kill(); await new Promise(x => setTimeout(x, 300));
  srv = spawn('node', ['server.js'], { env, stdio: 'ignore' }); await ready();
  [s, r] = await j('GET', '/public/versions.json');
  ok('les chiffres survivent a un redemarrage', r.apps[0].platforms.windows.downloads === 3 && r.apps[0].platforms.android.downloads === 1, r);
  srv.kill(); fake.close(); setTimeout(() => process.exit(bad), 200);
})();
