// v5.100 : fiche client /admin (photo, jeux, heures de jeu, jeu le plus joue, achats). Lance : PORT=3999 node test_admin_users.js (demarre son propre serveur)
const { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const PORT = +process.env.PORT || 3999, DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'au-')), B = 'http://localhost:' + PORT, AD = { 'x-admin-key': 'secret123' };
let fails = 0; const ok = (n, c, x) => { console.log((c ? 'OK   ' : 'FAIL ') + n + (c ? '' : ' ' + JSON.stringify(x))); if (!c) fails++; };
async function j(m, p, b, h) { const r = await fetch(B + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, h || {}), body: b ? JSON.stringify(b) : undefined }); let x = {}; try { x = await r.json(); } catch (e) { } return [r.status, x]; }
(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env, { PORT, DATA_DIR: DIR, ADMIN_KEY: 'secret123' }), stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 1200));
  try {
    let [s, r] = await j('POST', '/v1/register', { username: 'Lea', password: 'motdepasse', question: 'Quel jeu ?', answer: 'Elden' });
    const T = { Authorization: 'Bearer ' + r.token };
    await j('POST', '/v1/me/profile', { first: 'Léa', last: 'Mba' }, T);
    await j('POST', '/v1/me/games', { games: ['Elden Ring', 'FIFA 24', 'Hades'] }, T);
    [s, r] = await j('POST', '/v1/me/playtime', { games: [{ name: 'Elden Ring', ms: 7200000, sessions: 4 }, { name: 'Hades', ms: 1800000, sessions: 2 }, { name: '', ms: 5 }, { name: 'Bad', ms: -3 }] }, T);
    ok('heures de jeu enregistrees (invalides ignorees)', s === 200 && r.games === 2 && r.total === 9000000, r);
    [s, r] = await j('POST', '/v1/me/playtime', { games: [{ name: 'Elden Ring', ms: 7200000, sessions: 4 }, { name: 'Elden Ring', ms: 100 }] }, T);
    ok('renvoyer la meme valeur ne compte pas deux fois', s === 200 && r.total === 9000000, r);
    [s, r] = await j('POST', '/v1/me/playtime', { games: [{ name: 'Elden Ring', ms: 9000000, sessions: 5 }] }, T);
    ok('le total par jeu augmente', r.total === 9000000 + 1800000, r);
    [s, r] = await j('POST', '/v1/me/playtime', { games: 'x' }, T);
    ok('liste invalide refusee', s === 400, r);
    [s, r] = await j('POST', '/v1/me/playtime', { games: [] });
    ok('playtime sans connexion refuse', s === 401, r);
    // achats : un accepte (5000 FCFA), un en attente
    await j('POST', '/v1/purchases', { kind: 'theme', item: 'Xbox', theme: 2, tx: 'TX111', amount: 5000 }, T);
    await j('POST', '/v1/purchases', { kind: 'theme', item: 'Steam', theme: 3, tx: 'TX222', amount: 3000 }, T);
    [s, r] = await j('GET', '/v1/admin/overview', null, AD);
    const pid = r.purchases.find(p => p.tx === 'TX111').id;
    await j('POST', '/v1/admin/purchase', { id: pid, action: 'accept' }, AD);
    [s, r] = await j('GET', '/v1/admin/overview', null, AD);
    const u = r.users.find(x => x.username === 'Lea');
    ok('liste des comptes : jeux, heures, achats, jeu favori', u && u.games === 3 && u.playMs === 10800000 && u.buys === 1 && u.pending === 1 && u.topGame === 'Elden Ring' && u.seen > 0, u);
    [s, r] = await j('GET', '/v1/admin/user?name=lea', null, AD);
    ok('fiche client : identite', s === 200 && r.username === 'Lea' && r.first === 'Léa' && r.last === 'Mba' && r.created > 0 && r.seen > 0, r);
    ok('fiche client : jeux possedes', r.gamesCount === 3 && r.games.includes('Hades'), r);
    ok('fiche client : jeu le plus joue + total', r.play.top.game === 'Elden Ring' && r.play.total === 10800000 && r.play.games.length === 2, r.play);
    ok('fiche client : achats et total depense', r.buys.total === 2 && r.buys.accepted === 1 && r.buys.pending === 1 && r.buys.spent.FCFA === 5000 && r.buys.items.length === 2, r.buys);
    ok('fiche client : theme debloque', r.themes.includes(2), r.themes);
    [s, r] = await j('GET', '/v1/admin/user?name=lea');
    ok('fiche client sans cle refusee', s === 403, r);
    [s, r] = await j('GET', '/v1/admin/user?name=inconnu', null, AD);
    ok('client inconnu : 404', s === 404, r);
    [s, r] = await j('GET', '/v1/admin/user?name=__proto__', null, AD);
    ok('nom special refuse proprement', s === 404, r);
    // v5.101 : plateforme, version, comptes des jeux, vocal de l'assistance
    await j('GET', '/v1/me', null, Object.assign({ 'User-Agent': 'Mozilla/5.0 Chrome/130' }, T));
    [s, r] = await j('GET', '/v1/admin/user?name=lea', null, AD);
    ok('un navigateur ne compte pas comme PC', !r.devices.pc, r.devices);
    await j('GET', '/v1/me', null, Object.assign({ 'X-App-Platform': 'android', 'X-App-Version': '5.100' }, T));
    await j('GET', '/v1/me', null, Object.assign({ 'X-App-Platform': 'windows', 'X-App-Version': '11.2' }, T));
    await j('GET', '/v1/me', null, Object.assign({ 'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 14)' }, T));
    await j('POST', '/v1/me/games', { games: ['Elden Ring#2', 'Elden Ring#1', 'Hades'] }, T);
    [s, r] = await j('GET', '/v1/admin/user?name=lea', null, AD);
    ok('android + pc avec version (conservee)', r.devices.android.version === '5.100' && r.devices.pc.version === '11.2', r.devices);
    ok('comptes par jeu', JSON.stringify(r.gameAccounts) === JSON.stringify([{ game: 'Elden Ring', accounts: [1, 2] }, { game: 'Hades', accounts: [] }]), r.gameAccounts);
    [s, r] = await j('POST', '/v1/dm', { to: 'assistante-g-ondzet', audio: 'data:audio/ogg;base64,' + Buffer.from('OggS0000000000').toString('base64'), dur: 3000 }, T);
    [s, r] = await j('GET', '/v1/admin/support/thread?user=lea', null, AD);
    const voc = r.messages && r.messages.find(m => m.audio);
    const f = voc && await fetch(B + '/uploads/' + voc.audio);
    ok('vocal de l\'assistance lisible', voc && voc.dur === 3000 && f.status === 200, r);
  } finally { srv.kill(); }
  console.log(fails ? fails + ' echec(s)' : 'Tout est OK'); process.exit(fails ? 1 : 0);
})();
