// v5.80 : l'appli PC demande /public/dl?platform=pc&strict=1&version=... ; « pc » = « windows », « 11.2.0 » = « 11.2 ». Lancer : node test_pc.js (lance son propre serveur)
const http = require('http'), { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const PORT = 3931, SITEP = 3932, B = 'http://localhost:' + PORT, AD = { 'x-admin-key': 'secret123' };
const fake = http.createServer((req, res) => { res.statusCode = 404; res.end('no'); }).listen(SITEP);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpc-'));
const srv = spawn('node', ['server.js'], { env: Object.assign({}, process.env, { PORT, DATA_DIR: dir, ADMIN_KEY: 'secret123', SITE_URL: 'http://localhost:' + SITEP }), stdio: 'ignore' });
let bad = 0; const ok = (n, c, d) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (c ? '' : '  ' + JSON.stringify(d))); if (!c) bad = 1; };
async function j(m, p, b, h, manual) { const r = await fetch(B + p, { method: m, redirect: manual ? 'manual' : 'follow', headers: Object.assign({ 'Content-Type': 'application/json' }, h || {}), body: b ? JSON.stringify(b) : undefined }); let x = {}; try { x = await r.json(); } catch (e) { } return [r.status, x, r]; }
const URL_PC = 'https://download948.mediafire.com/token/4ausca0824o3am8/G-Ondzet-Now-Setup.exe', SHA = 'da23dab07f19811b5acc83dc42cd57e559c3e6288ae761472bcce54451a9ba90';
(async () => {
  for (let i = 0; i < 40; i++) { try { const r = await fetch(B + '/healthz'); if ((await r.json()).ready) break; } catch (e) { } await new Promise(r => setTimeout(r, 250)); }
  let [s, r] = await j('POST', '/v1/admin/downloads/link', { platform: 'pc', version: '11.2', url: URL_PC, sha256: SHA, notes: 'PC 11.2' }, AD);
  ok('publication avec platform=pc : range dans « windows »', s === 200 && r.platform === 'windows' && r.apps[0].platforms.windows.latest === '11.2' && !r.apps[0].platforms.pc, r);
  [s, r] = await j('GET', '/public/versions.json');
  const w = r.apps[0].platforms.windows;
  ok('/public/versions.json : windows 11.2 avec lien + SHA-256', s === 200 && w.latest === '11.2' && w.versions[0].url === URL_PC && w.versions[0].sha256 === SHA, r);
  [s, r] = await j('GET', '/public/dl?platform=pc&strict=1&version=11.2&json=1');
  ok('/public/dl?platform=pc (comme l\'appli PC) : adresse directe', s === 200 && r.url === URL_PC && r.platform === 'windows' && r.sha256 === SHA, r);
  [s, r] = await j('GET', '/public/dl?platform=pc&strict=1&version=11.2.0&json=1');
  ok('version 11.2.0 = 11.2', s === 200 && r.version === '11.2' && r.url === URL_PC, r);
  [s, r] = await j('GET', '/public/dl?platform=windows&version=11.2&json=1');
  ok('platform=windows (site) toujours accepte', s === 200 && r.url === URL_PC, r);
  let h; [s, r, h] = await j('GET', '/public/dl?platform=pc&strict=1&version=11.2', null, null, true);
  ok('sans json : redirection 302 vers le fichier', s === 302 && h.headers.get('location') === URL_PC, { s, loc: h.headers.get('location') });
  [s, r] = await j('GET', '/public/dl?platform=pc&version=9.9&json=1');
  ok('version inconnue : 404', s === 404, r);
  [s, r] = await j('POST', '/v1/admin/downloads/delete', { platform: 'pc', version: '11.2' }, AD);
  ok('retrait avec platform=pc', s === 200 && r.apps[0].platforms.windows.versions.length === 0, r);
  srv.kill(); fake.close(); setTimeout(() => process.exit(bad), 200);
})();
