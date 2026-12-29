'use strict';
/**
 * G-Ondzet : serveur des comptes, du chat (texte + images) et des notifications (promos / codes de jeux).
 * Aucune dépendance : Node 18+ suffit.   Lancer :  ADMIN_KEY="ton-secret-long" node server.js
 * Variables : PORT (3000), DATA_DIR (./data), ADMIN_KEY (obligatoire pour la page /admin), TRUST_PROXY=1 derrière un proxy HTTPS.
 */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const UP = path.join(DATA, 'uploads');
fs.mkdirSync(UP, { recursive: true });

// ---------------------------------------------------------------- stockage (fichiers JSON, écriture atomique)
function load(name, def) { try { return JSON.parse(fs.readFileSync(path.join(DATA, name), 'utf8')); } catch (e) { return def; } }
const db = {};   // v5.24 : rempli par initDb() apres la restauration de la sauvegarde durable (voir plus bas)
function initDb() {
  Object.assign(db, {
  users: load('users.json', {}),          // clé = pseudo en minuscules
  sessions: load('sessions.json', {}),    // clé = sha256(token)
  messages: load('messages.json', []),
  notifs: load('notifs.json', []),
  friends: load('friends.json', {}),      // v5.23 : clé = pseudo en minuscules -> { f: [amis], in: [demandes reçues], out: [demandes envoyées] } (pseudos en minuscules)
  dms: load('dms.json', []),              // v5.23 : messages privés { id, from, to, text, image, ts } (pseudos en minuscules)
  groups: load('groups.json', {}),        // v5.23 : groupes { id, name, owner, members: [pseudos en minuscules], created }
  gmsgs: load('gmsgs.json', []),
  steam: load('steam.json', {}),          // v5.25 : pseudo -> [{ id, label, steamId, shared }]
  vaults: load('vaults.json', {}),        // v5.25 : pseudo -> { blob (chiffré par l'appli, illisible ici), ts }          // v5.23 : messages de groupe { id, g, user, text, image, ts }
  maccounts: load('maccounts.json', {}),  // v5.98 : pseudo en minuscules -> { blob (« Mes comptes » chiffré par l'appli, illisible ici), ts }
  trials: load('trials.json', {}),        // v5.31 : essais de thèmes -> empreinte appareil -> { thème: début (ms serveur) }
  purchases: load('purchases.json', []),  // v5.35 : achats (PIN / thème) { id, user, kind, item, theme, tx, status, ts, done } ; status = pending | accepted | refused
  unlocks: load('unlocks.json', {}),      // v5.35 : pseudo en minuscules -> [indices des thèmes débloqués]
  ugames: load('ugames.json', {}),        // v5.79 : pseudo en minuscules -> [noms des jeux que le joueur possede] (envoyes par l'appli ; affiches sur son profil, aux amis)
  plays: load('plays.json', {}),          // v5.100 : pseudo en minuscules -> { games: { nom: { ms, n, last } }, ts } (heures de jeu envoyees par l'appli)
  gunlocks: load('gunlocks.json', {}),    // v5.36 : pseudo en minuscules -> [noms des jeux débloqués (Compte Jeux)]
  coffre: load('coffre.json', null),      // v5.47 : coffre Steam CHIFFRE (la phrase secrète ne quitte jamais le navigateur de l'administrateur) { vault: {v,s,i,c}, ts, src, prev }
  catalog: load('catalog.json', { games: [], ts: 0 }),
  dlcount: load('dlcount.json', {}),       // v5.81 : nombre de telechargements par plateforme { windows: { total, versions: {'11.2': n}, days: {'2026-11-30': n}, last } }
  downloads: load('downloads.json', null),   // v5.62 : liens de telechargement par plateforme (source de verite = ce serveur) { data: {schema, apps:[...]}, ts, src }
  coffrepub: load('coffrepub.json', { on: false, auto: false, vault: null, ts: 0 }),   // v5.62 : copie CHIFFREE du coffre publiee sur /public/coffre.json (pour le site)   // v5.47 : liste des jeux (noms seulement) pour « envoyer un jeu » depuis /admin
  seq: Object.assign({ msg: 0, notif: 0, dm: 0, grp: 0, gmsg: 0, purchase: 0 }, load('seq.json', {}))
});
}
// v5.45 : une erreur imprévue (promesse rejetée, disque, réseau) est journalisée mais ne tue plus le serveur : sur Render, un processus arrêté = erreur 502 pour tous
process.on('uncaughtException', e => console.error('Erreur non interceptée :', e && e.stack || e));
process.on('unhandledRejection', e => console.error('Promesse rejetée non interceptée :', e && e.stack || e));
const dirty = new Set(); let timer = null;
function save(...names) {
  names.forEach(n => dirty.add(n));
  if (timer) return;
  timer = setTimeout(flush, 300);
}
function flush() {
  timer = null;
  for (const n of Array.from(dirty)) {
    try {
      const f = path.join(DATA, n + '.json'), tmp = f + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db[n])); fs.renameSync(tmp, f);
      ghQueue.add(n + '.json'); rQueue.add(n + '.json');
      dirty.delete(n);
    } catch (e) { console.error('écriture ' + n + '.json impossible :', e.message); timer = timer || setTimeout(flush, 5000); }   // on réessaie dans 5 s, rien n'est perdu
  }
}
process.on('SIGINT', () => { flush(); Promise.all([ghFinal(), rFinal()]).then(() => process.exit(0)); });
process.on('SIGTERM', () => { flush(); Promise.all([ghFinal(), rFinal()]).then(() => process.exit(0)); });


// ---------------------------------------------------------------- v5.24 : sauvegarde durable (GitHub)
// Sur l'offre gratuite de Render le disque est EFFACE a chaque redemarrage (le service s'endort apres 15 min) :
// comptes, sessions, amis, messages, images et vocaux disparaissaient -> les comptes « se deconnectaient tout seuls ».
// Avec GH_TOKEN + GH_REPO (depot PRIVE), chaque fichier de DATA_DIR est copie sur GitHub et restaure au demarrage.
const GH = {
  token: process.env.GH_TOKEN || '', repo: process.env.GH_REPO || '', branch: process.env.GH_BRANCH || 'main',
  dir: (process.env.GH_DIR || 'gondzet-data').replace(/^\/+|\/+$/g, ''), api: (process.env.GH_API || 'https://api.github.com').replace(/\/$/, '')
};
const GH_ON = !!(GH.token && GH.repo);
const ghQueue = new Set(), ghSha = {};   // fichiers a envoyer / sha connu sur GitHub
async function ghFetch(method, url, body, raw) {
  const r = await fetch(GH.api + url, {
    method, body: body ? JSON.stringify(body) : undefined,
    headers: Object.assign({ Authorization: 'Bearer ' + GH.token, 'User-Agent': 'g-ondzet-server', 'X-GitHub-Api-Version': '2022-11-28',
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' }, body ? { 'Content-Type': 'application/json' } : {})
  });
  return r;
}
const ghPath = rel => '/repos/' + GH.repo + '/contents/' + GH.dir + '/' + rel.split('/').map(encodeURIComponent).join('/');
async function ghRestore() {
  if (!GH_ON) { console.log('Sauvegarde durable : DESACTIVEE (GH_TOKEN / GH_REPO absents) - sur Render gratuit les donnees sont perdues au redemarrage'); return; }
  try {
    const t = await ghFetch('GET', '/repos/' + GH.repo + '/git/trees/' + encodeURIComponent(GH.branch) + '?recursive=1');
    if (t.status === 404 || t.status === 409) { console.log('Sauvegarde GitHub : depot vide, on demarre a neuf'); return; }
    if (!t.ok) throw new Error('arbre GitHub ' + t.status);
    const tree = (await t.json()).tree || [], pre = GH.dir + '/';
    const files = tree.filter(x => x.type === 'blob' && x.path.startsWith(pre)).map(x => ({ rel: x.path.slice(pre.length), sha: x.sha }))
      .filter(x => /^(?:[a-z_]+\.json|uploads\/[0-9a-f]{32}\.(?:png|jpg|gif|webp|m4a|webm|ogg))$/.test(x.rel));
    let n = 0, i = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (i < files.length) {
        const f = files[i++], dst = path.join(DATA, f.rel);
        if (f.rel.startsWith('uploads/') && fs.existsSync(dst)) { ghSha[f.rel] = f.sha; continue; }
        const r = await ghFetch('GET', ghPath(f.rel) + '?ref=' + encodeURIComponent(GH.branch), null, true);
        if (!r.ok) { console.error('restauration ' + f.rel + ' : ' + r.status); continue; }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, Buffer.from(await r.arrayBuffer())); ghSha[f.rel] = f.sha; n++;
      }
    }));
    console.log('Sauvegarde GitHub : ' + n + ' fichier(s) restaure(s)');
  } catch (e) { console.error('Restauration GitHub impossible :', e.message); }
}
let ghBusy = false;
async function ghPush() {
  if (!GH_ON || ghBusy || !ghQueue.size) return;
  ghBusy = true;
  const list = Array.from(ghQueue); list.forEach(x => ghQueue.delete(x));
  for (const rel of list) {
    try {
      const f = path.join(DATA, rel); if (!fs.existsSync(f)) continue;
      const content = fs.readFileSync(f).toString('base64');
      for (let k = 0; k < 3; k++) {
        const r = await ghFetch('PUT', ghPath(rel), { message: 'sauvegarde ' + rel, content, branch: GH.branch, sha: ghSha[rel] });
        if (r.ok) { const j = await r.json(); ghSha[rel] = j.content && j.content.sha; break; }
        if (r.status === 409 || r.status === 422) {   // sha perime ou fichier deja la : on relit son sha
          const g = await ghFetch('GET', ghPath(rel) + '?ref=' + encodeURIComponent(GH.branch));
          if (g.ok) { ghSha[rel] = (await g.json()).sha; continue; }
          delete ghSha[rel]; continue;
        }
        throw new Error('PUT ' + rel + ' : ' + r.status);
      }
    } catch (e) { console.error('sauvegarde ' + rel + ' :', e.message); ghQueue.add(rel); }
  }
  ghBusy = false;
}
setInterval(() => { flush(); ghPush().catch(() => { ghBusy = false; }); }, +process.env.GH_EVERY_MS || 20e3).unref();
async function ghFinal() { try { flush(); ghBusy = false; await ghPush(); } catch (e) { } }

// ---------------------------------------------------------------- v5.25 : sauvegarde durable GRATUITE alternative (Upstash Redis, API REST)
// Variables : UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (inutile si la sauvegarde GitHub ci-dessus est active : une seule à la fois).
// Chaque fichier (JSON, images, vocaux) est coupé en morceaux < 1 Mo (limite de l'offre gratuite) sous une clé versionnée ;
// un pointeur est changé en dernier, donc une coupure en plein envoi ne corrompt jamais la version précédente.
const R_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, ''), R_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const REMOTE = !GH_ON && /^(https:\/\/|http:\/\/localhost[:/])/.test(R_URL + '/') && !!R_TOKEN;
const RK = 'gondzet:f:', RCHUNK = 700000, rQueue = new Set();
const JSON_NAMES = ['users', 'sessions', 'messages', 'notifs', 'friends', 'dms', 'groups', 'gmsgs', 'steam', 'vaults', 'maccounts', 'trials', 'purchases', 'unlocks', 'gunlocks', 'ugames', 'plays', 'coffre', 'catalog', 'downloads', 'coffrepub', 'seq'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function rcmd(args) {
  const r = await fetch(R_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + R_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(args), signal: AbortSignal.timeout(20000) });
  let j = {}; try { j = await r.json(); } catch (e) { }
  if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
  return j.result;
}
async function rPut(rel, buf) {
  const b64 = buf.toString('base64'), n = Math.max(1, Math.ceil(b64.length / RCHUNK)), ver = Date.now().toString(36);
  for (let i = 0; i < n; i++) await rcmd(['SET', RK + rel + ':' + ver + ':' + i, b64.slice(i * RCHUNK, (i + 1) * RCHUNK)]);
  const old = await rcmd(['GET', RK + rel]);
  await rcmd(['SET', RK + rel, JSON.stringify({ ver, n })]);
  if (old) { try { const o = JSON.parse(old); for (let i = 0; i < o.n; i++) rcmd(['DEL', RK + rel + ':' + o.ver + ':' + i]).catch(() => { }); } catch (e) { } }
}
async function rGet(rel) {
  const ptr = await rcmd(['GET', RK + rel]);
  if (!ptr) return null;
  const { ver, n } = JSON.parse(ptr), parts = [];
  for (let i = 0; i < n; i++) { const c = await rcmd(['GET', RK + rel + ':' + ver + ':' + i]); if (c == null) throw new Error('morceau manquant : ' + rel); parts.push(c); }
  return Buffer.from(parts.join(''), 'base64');
}
let rReady = false, rRetry = null, rChain = Promise.resolve();
async function rLoop() {
  while (rQueue.size) {
    const rel = rQueue.values().next().value; rQueue.delete(rel);
    try { const f = path.join(DATA, rel); if (fs.existsSync(f)) await rPut(rel, fs.readFileSync(f)); }
    catch (e) {
      rQueue.add(rel); console.error('Sauvegarde Upstash impossible (' + rel + ') : ' + e.message);
      if (!rRetry) rRetry = setTimeout(() => { rRetry = null; rPush(); }, 10000);
      return;
    }
  }
}
function rPush() { if (REMOTE && rReady) rChain = rChain.then(rLoop).catch(e => console.error('Sauvegarde Upstash :', e && e.message)); return rChain; }
async function rFinal() { if (!REMOTE || !rReady) return; try { flush(); await Promise.race([rPush(), sleep(8000)]); } catch (e) { } }
async function rRestore() {
  if (!REMOTE) { if (!GH_ON) console.log('Sauvegarde Upstash : désactivée (variables absentes)'); return; }
  for (let attempt = 1; ; attempt++) {
    try {
      let n = 0;
      for (const name of JSON_NAMES) {
        const buf = await rGet(name + '.json');
        if (buf) { fs.writeFileSync(path.join(DATA, name + '.json'), buf); n++; }
        else if (fs.existsSync(path.join(DATA, name + '.json'))) rQueue.add(name + '.json');   // rien en ligne : on envoie ce qu'on a
      }
      rReady = true; rPush();
      console.log('Sauvegarde Upstash active : ' + n + ' fichier(s) restauré(s)');
      return;
    } catch (e) {
      console.error('Sauvegarde Upstash : restauration impossible (essai ' + attempt + ') : ' + e.message);
      if (attempt >= 5) { console.error('Arrêt pour ne pas écraser les données en ligne.'); process.exit(1); }
      await sleep(3000 * attempt);
    }
  }
}
setInterval(() => { if (rQueue.size) { flush(); rPush(); } }, 3000).unref();

// ---------------------------------------------------------------- outils
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function hashSecret(secret, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const h = crypto.scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 });
  return { salt: salt.toString('hex'), hash: h.toString('hex') };
}
function checkSecret(secret, rec) {
  const h = Buffer.from(hashSecret(secret, rec.salt).hash, 'hex'), x = Buffer.from(rec.hash, 'hex');
  return h.length === x.length && crypto.timingSafeEqual(h, x);
}
const normAnswer = a => String(a).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const FAKE_Q = ['Quel est le nom de votre premier animal ?', 'Quel est votre jeu préféré ?', 'Dans quelle ville êtes-vous né(e) ?'];
function fakeQuestion(u) { return FAKE_Q[parseInt(sha('q|' + u).slice(0, 4), 16) % FAKE_Q.length]; }
function safeEq(a, b) { const x = Buffer.from(sha(a)), y = Buffer.from(sha(b)); return crypto.timingSafeEqual(x, y); }

const hits = new Map();   // limiteur : clé -> [horodatages]
function limited(key, max, windowMs) {
  const now = Date.now(), l = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (l.length >= max) { hits.set(key, l); return true; }
  l.push(now); hits.set(key, l); return false;
}
setInterval(() => { const now = Date.now(); for (const [k, l] of hits) if (!l.some(t => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();

function ipOf(req) { return (TRUST_PROXY && req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?'; }
function send(res, code, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }, extra));
  res.end(body);
}
class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }
function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new HttpErr(413, 'Trop volumineux')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new HttpErr(400, 'JSON invalide')); } });
    req.on('error', reject);
  });
}
const str = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.trim().length <= max ? v.trim() : null;

function newSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[sha(token)] = { user: username, ts: Date.now() };
  save('sessions'); return token;
}
function auth(req) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '');
  const s = m && db.sessions[sha(m[1])];
  if (!s) throw new HttpErr(401, 'Connexion requise');
  const u = db.users[s.user.toLowerCase()];
  if (!u) throw new HttpErr(401, 'Connexion requise');
  if (u.banned) throw new HttpErr(403, 'Compte suspendu');
  const now = Date.now(), changed = trackDevice(u, req, now); if (changed || !u.seen || now - u.seen > 60e3) { u.seen = now; save('users'); }   // v5.100 : derniere activite (affichee dans /admin)
  return u;
}
// v5.101 : plateforme (android / pc) et version de l'appli, par client. L'appli envoie « X-App-Platform » et « X-App-Version ».
// Sans ces en-tetes, seule la plateforme est deduite d'un User-Agent propre a une appli ; un navigateur (/chat) n'est jamais compte.
// en ligne = une demande de l'appli depuis moins de 2 min 30 (signal toutes les 45 s, note au plus une fois par minute)
const isOnline = name => { const u = db.users[String(name).toLowerCase()]; return !!(u && u.seen && Date.now() - u.seen < 150e3); };
function deviceOf(req) {
  const ua = String(req.headers['user-agent'] || '');
  let pf = String(req.headers['x-app-platform'] || '').toLowerCase();
  if (pf === 'windows') pf = 'pc';
  if (pf !== 'android' && pf !== 'pc') pf = /^(Dalvik|okhttp)\//i.test(ua) ? 'android' : /\bElectron\//.test(ua) ? 'pc' : '';
  const v = String(req.headers['x-app-version'] || '').trim();
  return pf ? { pf, version: /^[0-9A-Za-z._+-]{1,30}$/.test(v) ? v : '' } : null;
}
function trackDevice(u, req, now) {
  const d = deviceOf(req);
  if (!d) return false;
  const all = u.devices || (u.devices = {}), old = all[d.pf];
  if (old && (!d.version || d.version === old.version) && now - old.seen <= 60e3) return false;
  all[d.pf] = { version: d.version || (old && old.version) || '', seen: now };
  return true;
}
// v5.101 : pour chaque jeu possede, les numeros de compte connus (« Jeu#2 » = Compte 2)
function gameAccountsOf(k) {
  const by = new Map();
  for (const g of [].concat(db.ugames[k] || [], db.gunlocks[k] || [])) {
    const s = String(g || ''), m = /#(\d+)$/.exec(s), n = s.replace(/#\d+$/, '').trim(), key = n.toLowerCase();
    if (!n) continue;
    const e = by.get(key) || by.set(key, { game: n, accounts: new Set() }).get(key);
    if (m) e.accounts.add(+m[1]);
  }
  return [...by.values()].map(e => ({ game: e.game, accounts: [...e.accounts].sort((a, b) => a - b) }))
    .sort((a, b) => a.game.localeCompare(b.game, 'fr', { sensitivity: 'base' }));
}
function admin(req) {
  if (!ADMIN_KEY) throw new HttpErr(503, 'ADMIN_KEY non définie sur le serveur');
  // v5.35 : seuls les ECHECS comptent (la page /admin se rafraichit toute seule toutes les 8 s) ; 20 echecs en 10 min = blocage, meme avec la bonne cle
  const k = 'adm|' + ipOf(req), now = Date.now();
  if ((hits.get(k) || []).filter(t => now - t < 600e3).length >= 20) throw new HttpErr(429, 'Trop d\'essais');
  if (!safeEq(String(req.headers['x-admin-key'] || ''), ADMIN_KEY)) { limited(k, 20, 600e3); throw new HttpErr(403, 'Clé administrateur incorrecte'); }
}
// v5.46 : evenements pour l'appli G-Ondzet Admin (achats, nouveaux comptes, messages du chat)
function adminEvents(after, now) {
  const ev = [];
  for (let i = db.purchases.length - 1; i >= 0 && db.purchases[i].ts > after; i--) {
    const p = db.purchases[i]; if (p.ts > now) continue;
    const what = p.kind === 'theme' ? 'le thème « ' + p.item + ' »' : p.kind === 'pin' ? 'le code PIN de « ' + p.item + ' »' : 'le jeu « ' + p.item + ' »' + (p.acc ? ' — Compte ' + p.acc : '');
    ev.push({ id: 'p' + p.id, type: 'purchase', ts: p.ts, title: '🛒 Nouvel achat · ' + p.user, text: p.user + ' veut ' + what + (p.tx ? ' · ID ' + p.tx : p.image ? ' · photo de la transaction jointe' : '') });
  }
  for (let i = db.messages.length - 1; i >= 0 && db.messages[i].ts > after; i--) {
    const m = db.messages[i]; if (m.ts > now) continue;
    ev.push({ id: 'm' + m.id, type: 'message', ts: m.ts, title: '💬 Chat · ' + m.user, text: m.text || (m.audio ? '(message vocal)' : '(image)') });
  }
  for (const u of Object.values(db.users)) if (u.created > after && u.created <= now) ev.push({ id: 'u' + u.name, type: 'user', ts: u.created, title: '👤 Nouveau compte', text: u.name });
  return ev.sort((a, b) => a.ts - b.ts).slice(-30);
}
// v5.47 : site vitrine (versions.json = infos de telechargement, comptes.html = coffre Steam chiffre)
const SITE_URL = (process.env.SITE_URL || 'https://headless-txoacprvfyt-tedondzet-1409.wix-site-host.com').replace(/\/+$/, '');
async function siteGet(p) {
  let r;
  try { r = await fetch(SITE_URL + p, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(12000) }); }
  catch (e) { throw new HttpErr(502, 'Site injoignable : ' + SITE_URL); }
  if (!r.ok) throw new HttpErr(502, 'Le site a répondu ' + r.status + ' pour ' + p);
  return r.text();
}
const vaultOk = v => !!v && typeof v === 'object' && typeof v.s === 'string' && typeof v.i === 'string' && typeof v.c === 'string' && v.c.length > 20 && v.c.length < 900000 && v.s.length < 100 && v.i.length < 100;
const vaultClean = v => ({ v: 1, s: v.s, i: v.i, c: v.c });
async function vaultFromSite() {
  const html = await siteGet('/comptes.html');
  const m = /var\s+VAULT\s*=\s*(\{[^;]*?\})\s*;/.exec(html);
  if (!m) throw new HttpErr(502, 'Coffre introuvable dans comptes.html (variable VAULT)');
  let v; try { v = JSON.parse(m[1]); } catch (e) { throw new HttpErr(502, 'Coffre illisible dans comptes.html'); }
  if (!vaultOk(v)) throw new HttpErr(502, 'Coffre invalide dans comptes.html');
  return vaultClean(v);
}
function setCoffre(vault, src) {   // garde UNE version precedente (bouton « Annuler la derniere sauvegarde »)
  db.coffre = { vault, ts: Date.now(), src, prev: db.coffre && db.coffre.vault ? { vault: db.coffre.vault, ts: db.coffre.ts } : null };
  save('coffre');
  if (db.coffrepub.on && db.coffrepub.auto) publishCoffre();
}
// v5.62 : publication du coffre CHIFFRE sur /public/coffre.json (le site l'affiche ; sans la phrase secrete il reste illisible)
function publishCoffre() { db.coffrepub = { on: true, auto: !!db.coffrepub.auto, vault: db.coffre.vault, ts: Date.now() }; save('coffrepub'); }
const pubOut = () => ({ on: !!db.coffrepub.on, auto: !!db.coffrepub.auto, ts: db.coffrepub.ts || 0, same: !!(db.coffrepub.on && db.coffre && db.coffre.vault && db.coffrepub.vault && db.coffrepub.vault.c === db.coffre.vault.c) });
const coffreOut = () => Object.assign(db.coffre && db.coffre.vault ? { vault: db.coffre.vault, ts: db.coffre.ts, src: db.coffre.src || '', hasPrev: !!db.coffre.prev } : { vault: null, ts: 0, src: '', hasPrev: false }, { pub: pubOut() });
// v5.62 : liens de telechargement (par application et par plateforme) geres ici, publies sur /public/versions.json (meme format que versions.json du site)
const PF_RE = /^[a-z0-9_-]{2,20}$/;
// v5.80 : l'appli PC demande /public/dl?platform=pc (et le site garde la cle « windows ») : « pc » = « windows ». « 11.2 » = « 11.2.0 » = « 11.02 » pour la comparaison des versions.
const PF_ALIAS = { pc: 'windows', win: 'windows', win32: 'windows', win64: 'windows' };
const pfName = v => { v = String(v == null ? '' : v).toLowerCase().trim(); return PF_ALIAS[v] || v; };
const verNums = v => String(v == null ? '' : v).replace(/^v/i, '').split(/[.\-_]/).map(x => parseInt(x, 10) || 0);
function verSame(a, b) { const x = verNums(a), y = verNums(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return false; return true; }
const clip = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n) : '';
const httpsUrl = v => { if (typeof v !== 'string' || v.length > 2000) return null; try { return new URL(v.trim()).protocol === 'https:' ? v.trim() : null; } catch (e) { return null; } };
function dlSanitize(j) {   // garde les champs inconnus du site, nettoie les champs connus
  const apps = (Array.isArray(j && j.apps) ? j.apps : []).slice(0, 20).map(a => {
    a = a && typeof a === 'object' ? a : {};
    const platforms = {};
    for (const k of Object.keys(a.platforms || {}).slice(0, 20)) {
      if (!PF_RE.test(k)) continue;
      const p = a.platforms[k] || {};
      const versions = (Array.isArray(p.versions) ? p.versions : []).slice(0, 200).map(v => { v = v && typeof v === 'object' ? v : {}; return Object.assign({}, v, { version: clip(String(v.version == null ? '' : v.version), 30), date: clip(v.date, 30), notes: clip(v.notes, 300), url: httpsUrl(v.url), sha256: /^[0-9a-f]{64}$/i.test(v.sha256 || '') ? v.sha256.toLowerCase() : '' }); }).filter(v => v.version);
      platforms[k] = Object.assign({}, p, { latest: clip(String(p.latest == null ? '' : p.latest), 30) || null, versions });
    }
    return Object.assign({}, a, { id: clip(a.id, 40) || 'app', name: clip(a.name, 80) || 'Application', platforms });
  });
  return Object.assign({}, j && typeof j === 'object' ? j : {}, { schema: 1, apps });
}
const dlEmpty = () => ({ schema: 1, apps: [{ id: 'g-ondzet-now', name: 'G-Ondzet Now', platforms: { android: { latest: null, versions: [] }, ios: { latest: null, versions: [] }, windows: { latest: null, versions: [] } } }] });
async function dlFromSite() { return dlSanitize(JSON.parse(await siteGet('/versions.json?t=' + Date.now()))); }
async function dlData() {   // au premier acces : reprend versions.json du site (comme le coffre), sinon une liste vide
  if (!db.downloads || !db.downloads.data) {
    let data = null, src = 'site';
    try { data = await dlFromSite(); } catch (e) { /* site injoignable ou sans versions.json */ }
    if (!data || !data.apps.length) { data = dlEmpty(); src = 'vide'; }
    db.downloads = { data, ts: Date.now(), src }; save('downloads');
  }
  return db.downloads;
}
const dlTouch = (d, src) => { d.ts = Date.now(); d.src = src || 'admin'; save('downloads'); };
function dlApp(data, id) {
  if (!data.apps.length) data.apps.push(dlEmpty().apps[0]);
  const a = id ? data.apps.find(x => x.id === id) : data.apps[0];
  if (!a) throw new HttpErr(404, 'Application introuvable');
  return a;
}
// <dl-resolve>
// v5.63 : lien de telechargement DIRECT. Les liens MediaFire / Google Drive / Dropbox ouvrent une page web : le serveur lit cette page, en tire l'adresse du vrai fichier et redirige dessus (site et appli telechargent le fichier sans passer par la page).
// Seuls les liens deja enregistres dans la liste des telechargements sont resolus (jamais une adresse donnee par le visiteur).
const UA_WEB = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const htmlDec = t => String(t).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x2F;/gi, '/');
function driveId(u) {
  const m = /\/file\/d\/([\w-]{10,})/.exec(u.pathname);
  if (m) return m[1];
  const id = (u.searchParams.get('id') || '').trim();
  return /^[\w-]{10,}$/.test(id) ? id : null;
}
function parseDriveForm(html) {   // page « impossible d'analyser ce fichier » (gros fichiers) : le formulaire contient les vrais parametres
  const f = /<form[^>]+action="(https:\/\/drive\.usercontent\.google\.com\/download)"[^>]*>([\s\S]*?)<\/form>/i.exec(html);
  if (!f) return null;
  const q = new URLSearchParams(), re = /<input[^>]*>/gi;
  let m;
  while ((m = re.exec(f[2]))) {
    const n = /name="([^"]+)"/.exec(m[0]), v = /value="([^"]*)"/.exec(m[0]);
    if (n) q.set(n[1], v ? htmlDec(v[1]) : '');
  }
  return q.has('id') ? f[1] + '?' + q.toString() : null;
}
function parseMediafire(html) {   // v5.80 : bouton « Download » (lien en clair, brouille en base64, ou cache dans le JavaScript de la page)
  html = String(html || '');
  const sc = /data-scrambled-url=["']([A-Za-z0-9+\/=]+)["']/.exec(html);
  if (sc) { try { const u = Buffer.from(sc[1], 'base64').toString('utf8'); if (/^https:\/\/download[0-9]*\.mediafire\.com\//i.test(u)) return u; } catch (e) { } }
  const t = html.replace(/\\\//g, '/');
  const m = /https?:\/\/download[0-9]*\.mediafire\.com\/[^"'\s<>\\]+/i.exec(t);
  return m ? htmlDec(m[0]).replace(/^http:/, 'https:') : null;
}
function mfKey(u) {   // cle du fichier MediaFire : /file/<cle>/..., /file_premium/<cle>, /view/<cle>, /?<cle>
  const m = /\/(?:file|file_premium|view|download)\/([a-z0-9]{8,})/i.exec(u.pathname);
  if (m) return m[1];
  const q = /^\??([a-z0-9]{8,})$/i.exec(u.search || '');
  return q ? q[1] : null;
}
const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
async function resolveMediafire(src, log) {
  const u = new URL(src), key = mfKey(u);
  // 1) API publique de MediaFire (pas de page web, pas de publicite)
  if (key) {
    try {
      const r = await fetch('https://www.mediafire.com/api/1.5/file/get_links.php?quick_key=' + key + '&link_type=direct_download&response_format=json', { headers: { 'User-Agent': UA_PC }, signal: AbortSignal.timeout(12000) });
      const j = await r.json().catch(() => null), l = j && j.response && j.response.links && j.response.links[0];
      const d = l && (l.direct_download || l.normal_download);
      log.push({ step: 'api', status: r.status, result: j && j.response ? j.response.result : null, message: j && j.response ? j.response.message || '' : '' });
      if (d && /^https:\/\/download[0-9]*\.mediafire\.com\//i.test(d)) return d;
    } catch (e) { log.push({ step: 'api', error: String(e.message || e) }); }
  }
  // 2) lecture de la page (mobile puis PC), en suivant les redirections
  const pages = [src]; if (key) pages.push('https://www.mediafire.com/file/' + key);
  for (const pg of pages) for (const ua of [UA_PC, UA_WEB]) {
    try {
      const r = await fetch(pg, { redirect: 'follow', headers: { 'User-Agent': ua, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9', 'Referer': 'https://www.mediafire.com/' }, signal: AbortSignal.timeout(15000) });
      if (/^https:\/\/download[0-9]*\.mediafire\.com\//i.test(r.url)) return r.url;   // MediaFire a deja redirige vers le fichier
      const html = await r.text(), d = parseMediafire(html);
      log.push({ step: 'page', ua: ua === UA_PC ? 'pc' : 'mobile', status: r.status, size: html.length, title: ((/<title>([^<]*)/i.exec(html) || [])[1] || '').trim().slice(0, 80) });
      if (d) return d;
    } catch (e) { log.push({ step: 'page', error: String(e.message || e) }); }
  }
  return null;
}
const DIRECT_CACHE = new Map();
async function resolveDirect(src) {
  const hit = DIRECT_CACHE.get(src);
  if (hit && Date.now() - hit.ts < 10 * 60e3) return hit.url;
  let u; try { u = new URL(src); } catch (e) { return src; }
  const host = u.hostname.toLowerCase();
  let out = src;
  if (host === 'drive.google.com' || host === 'docs.google.com' || host === 'drive.usercontent.google.com') {
    const id = driveId(u);
    if (!id) throw new HttpErr(502, 'Lien Google Drive non reconnu (il faut un lien de fichier partagé « Tous les utilisateurs disposant du lien »)');
    out = 'https://drive.usercontent.google.com/download?id=' + id + '&export=download&confirm=t';
    const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 15000);
    try {   // gros fichier : Google renvoie une page d'avertissement avec le formulaire de confirmation
      const r = await fetch(out, { headers: { 'User-Agent': UA_WEB }, signal: ac.signal });
      if (/text\/html/i.test(r.headers.get('content-type') || '')) { const f = parseDriveForm(await r.text()); if (f) out = f; }
      else ac.abort();
    } catch (e) { /* Google injoignable : on garde l'adresse confirm=t */ }
    clearTimeout(tm);
  } else if (/(^|\.)mediafire\.com$/.test(host) && !/^download[0-9]*\./.test(host)) {
    const log = [];
    out = await resolveMediafire(src, log);
    if (!out) { const e = new HttpErr(502, 'Lien direct MediaFire introuvable (fichier supprimé, lien de dossier, ou MediaFire bloque le serveur)'); e.log = log; throw e; }
  } else if (/(^|\.)dropbox\.com$/.test(host)) {
    u.searchParams.set('dl', '1'); out = u.toString();
  }
  if (DIRECT_CACHE.size > 200) DIRECT_CACHE.clear();
  DIRECT_CACHE.set(src, { url: out, ts: Date.now() });
  return out;
}
// </dl-resolve>
// v5.81 : nombre de telechargements par plateforme. Un telechargement = une demande de /public/dl qui redirige vers le fichier (appli Android, appli PC en secours, bouton du site si le site ajoute &count=1 a json=1).
// Une meme adresse IP n'est comptee qu'une fois par version et par 30 minutes (les relances automatiques de l'appli ne gonflent pas le chiffre).
const dayKey = t => new Date(t).toISOString().slice(0, 10);
function dlCountHit(req, pf, version) {
  if (limited('dlc|' + ipOf(req) + '|' + pf + '|' + version, 1, 1800e3)) return false;
  const c = db.dlcount[pf] || (db.dlcount[pf] = { total: 0, versions: {}, days: {}, last: 0 }), now = Date.now(), dk = dayKey(now);
  c.total++; c.versions[version] = (c.versions[version] || 0) + 1; c.days[dk] = (c.days[dk] || 0) + 1; c.last = now;
  const ks = Object.keys(c.days).sort(); while (ks.length > 62) delete c.days[ks.shift()];
  save('dlcount'); return true;
}
function dlCounts() {
  const out = {}, now = Date.now(), today = dayKey(now), week = []; for (let i = 0; i < 7; i++) week.push(dayKey(now - i * 864e5));
  for (const [pf, c] of Object.entries(db.dlcount || {})) { const d = c.days || {}; out[pf] = { total: c.total || 0, today: d[today] || 0, week: week.reduce((n, k) => n + (d[k] || 0), 0), last: c.last || 0, versions: c.versions || {} }; }
  return out;
}
// /public/versions.json : meme format que le site + « downloads » (total) sur chaque plateforme de la premiere application ; la liste enregistree n'est pas modifiee
const dlPublic = data => Object.assign({}, data, { apps: data.apps.map((a, i) => i ? a : Object.assign({}, a, { platforms: Object.fromEntries(Object.entries(a.platforms || {}).map(([k, p]) => [k, Object.assign({}, p, { downloads: ((db.dlcount || {})[k] || {}).total || 0 })])) })) });
const dlOut = d => ({ ts: d.ts, src: d.src || '', apps: d.data.apps, counts: dlCounts() });
const pub = u => ({ username: u.name, avatar: avatarUrl(u) });
// v5.100 : fiche client pour /admin (photo, jeux possedes, heures de jeu, jeu le plus joue, achats...)
function gamesOf(k) {
  const seen = new Set(), out = [];
  for (const g of [].concat(db.ugames[k] || [], db.gunlocks[k] || [])) {
    const n = String(g || '').replace(/#\d+$/, '').trim(), key = n.toLowerCase();
    if (n && !seen.has(key)) { seen.add(key); out.push(n); }
  }
  return out.sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }));
}
function playOf(k) {
  const r = db.plays[k], list = [];
  if (r && r.games) for (const n of Object.keys(r.games)) { const g = r.games[n]; list.push({ game: n, ms: g.ms || 0, sessions: g.n || 0, last: g.last || 0 }); }
  list.sort((a, b) => b.ms - a.ms);
  return { total: list.reduce((t, g) => t + g.ms, 0), sessions: list.reduce((t, g) => t + g.sessions, 0), top: list[0] || null, games: list, ts: (r && r.ts) || 0 };
}
function buysOf(k) {
  const L = db.purchases.filter(p => lc(p.user) === k), c = { total: L.length, pending: 0, accepted: 0, refused: 0, spent: {}, last: 0, items: [] };
  for (const p of L) {
    c[p.status] = (c[p.status] || 0) + 1; if (p.ts > c.last) c.last = p.ts;
    if (p.status === 'accepted' && p.amount) c.spent[p.cur || 'FCFA'] = Math.round(((c.spent[p.cur || 'FCFA'] || 0) + p.amount) * 100) / 100;
  }
  c.items = L.slice().sort((a, b) => b.ts - a.ts).slice(0, 30).map(p => ({ id: p.id, kind: p.kind, item: p.item, acc: p.acc || null, status: p.status, amount: p.amount || null, cur: p.cur || '', method: p.method || '', ts: p.ts }));
  return c;
}

// v5.23 : amis / groupes
const dn = k => (db.users[k] ? db.users[k].name : k);                                   // pseudo affiché
const frk = k => db.friends[k] || (db.friends[k] = { f: [], in: [], out: [] });          // fiche d'amis d'un pseudo (minuscules)
const fr = u => frk(u.name.toLowerCase());
// v5.96 : ASSISTANCE G-Ondzet = un compte special, toujours « ami » de tous les clients. La messagerie d'assistance est la MEME que les messages prives (table dms) :
// chaque message envoye a l'assistance est donc range sur le profil du client (from = client, to = assistante) ; la reponse part de l'assistante vers ce client.
// Sa photo de profil = le logo de l'assistante (PNG ci-dessous, ecrit dans /uploads au premier usage).
const ASSIST = 'assistante-g-ondzet', ASSIST_AV = 'a551574a0c0de0f0a551574a0c0de0f0.png';
const ASSIST_LOGO = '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';
function assist() {
  let r = db.users[ASSIST], ch = false;
  if (!r) { r = db.users[ASSIST] = { name: 'Assistante-G-Ondzet', pw: hashSecret(crypto.randomBytes(24).toString('hex')), question: '-', ans: hashSecret('-'), created: Date.now(), banned: false, bot: 1 }; ch = true; }
  if (r.avatar !== ASSIST_AV) { r.avatar = ASSIST_AV; ch = true; }
  try {
    const f = path.join(UP, ASSIST_AV);
    if (!fs.existsSync(f)) { fs.mkdirSync(UP, { recursive: true }); fs.writeFileSync(f, Buffer.from(ASSIST_LOGO, 'base64')); ghQueue.add('uploads/' + ASSIST_AV); rQueue.add('uploads/' + ASSIST_AV); }
  } catch (e) { }
  if (ch) save('users');
  return r;
}
const canDm = (u, k) => k === ASSIST || fr(u).f.includes(k);
function becomeFriends(a, b) {
  const x = frk(a), y = frk(b), del = (l, v) => { const i = l.indexOf(v); if (i >= 0) l.splice(i, 1) };
  [[x, b], [y, a]].forEach(([r, v]) => { del(r.in, v); del(r.out, v); if (!r.f.includes(v)) r.f.push(v) });
}
const gpub = g => ({ id: g.id, name: g.name, owner: dn(g.owner), members: g.members.map(dn) });

// ---------------------------------------------------------------- images
const MAGIC = [
  ['png', b => b.length > 8 && b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['jpg', b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['gif', b => b.length > 6 && /^GIF8[79]a$/.test(b.slice(0, 6).toString('latin1'))],
  ['webp', b => b.length > 12 && b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP']
];
const MIME = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', m4a: 'audio/mp4', webm: 'audio/webm', ogg: 'audio/ogg' };
function saveImage(dataUrl) {
  const m = /^data:image\/[a-z+.-]+;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) throw new HttpErr(400, 'Image invalide');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 3 * 1024 * 1024) throw new HttpErr(413, 'Image trop lourde (3 Mo max)');
  const t = MAGIC.find(x => x[1](buf));
  if (!t) throw new HttpErr(400, 'Format accepté : PNG, JPEG, GIF, WebP');
  const name = crypto.randomBytes(16).toString('hex') + '.' + t[0];
  fs.writeFileSync(path.join(UP, name), buf); ghQueue.add('uploads/' + name); rQueue.add('uploads/' + name);
  return name;
}
// v5.24 : messages vocaux (m4a / webm / ogg, 1,5 Mo max, 60 s max)
const AMAGIC = [
  ['m4a', b => b.length > 12 && b.slice(4, 8).toString('latin1') === 'ftyp'],
  ['webm', b => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3],
  ['ogg', b => b.length > 4 && b.slice(0, 4).toString('latin1') === 'OggS']
];
function saveAudio(dataUrl) {
  const m = /^data:audio\/[a-z0-9+.-]+(?:;codecs=[a-z0-9.,]+)?;base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl || '');
  if (!m) throw new HttpErr(400, 'Message vocal invalide');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 1.5 * 1024 * 1024) throw new HttpErr(413, 'Message vocal trop long (60 s max)');
  const t = AMAGIC.find(x => x[1](buf));
  if (!t) throw new HttpErr(400, 'Format vocal non reconnu');
  const name = crypto.randomBytes(16).toString('hex') + '.' + t[0];
  fs.writeFileSync(path.join(UP, name), buf); ghQueue.add('uploads/' + name); rQueue.add('uploads/' + name);
  return name;
}
// v5.44 : photo de profil du compte, en forme REDUITE (bulle ronde, ~128 px, quelques Ko), gardee sur le serveur et renvoyee a chaque connexion
const AVATAR_MAX = 600 * 1024;   // v5.80 : photos 1024 px (page Profil sans flou) ; avant 150 Ko
// (ancienne valeur : 150 * 1024)   // taille maximale du data URL recu (l'appli envoie ~5-10 Ko)
function setAvatar(u, dataUrl) {
  const old = u.avatar || '';
  if (!dataUrl) u.avatar = '';
  else {
    if (typeof dataUrl !== 'string' || dataUrl.length > AVATAR_MAX) throw new HttpErr(413, 'Photo de profil trop lourde');
    u.avatar = saveImage(dataUrl);
  }
  if (old && old !== u.avatar) fs.unlink(path.join(UP, old), () => {});
  save('users');
}
const avatarUrl = u => u.avatar ? '/uploads/' + u.avatar : '';
const durOf = v => Math.max(0, Math.min(60000, Math.round(+v || 0)));

// ---------------------------------------------------------------- routes API
const USER_RE = /^[A-Za-z0-9_.-]{3,20}$/;
// v5.37 : clé de déblocage d'un jeu : « Nom#2 » (compte 2 de ce jeu) ou « Nom » seul (ancien format = tous les comptes du jeu)
const gameKey = (name, acc) => acc ? name + '#' + acc : name;
const THEME_NAMES = ['NVIDIA', 'PlayStation 5', 'Xbox', 'Steam', 'PlayStation 4', 'Switch 2', 'Steam Old'];
// ---------------------------------------------------------------- v5.25 : mes comptes Steam (liste lisible) + coffre chiffré (illisible par le serveur)
function steamIdOf(v) {
  v = String(v || '').trim();
  const m = /^https?:\/\/steamcommunity\.com\/(?:id|profiles)\/([A-Za-z0-9_-]{2,32}|\d{17})\/?$/i.exec(v);
  if (m) v = m[1];
  return /^\d{17}$/.test(v) || /^[A-Za-z0-9_-]{2,32}$/.test(v) ? v : null;
}
const cleanLabel = v => typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40) : '';

// ---------------------------------------------------------------- v5.56 : partage de partie GeForce NOW (signalisation WebRTC hote <-> ami)
// Salles gardees EN MEMOIRE seulement (jamais ecrites sur disque) : { id, host, guest, game, state, t, seq, msgs }.
// state : invited -> live -> ended | declined. Le flux video et la manette passent directement entre les deux telephones (WebRTC), pas par ce serveur.
const rooms = new Map();
const lc = s => String(s || '').toLowerCase();
function roomFor(u, id) {
  const r = rooms.get(String(id || ''));
  if (!r || (lc(r.host) !== lc(u.name) && lc(r.guest) !== lc(u.name))) throw new HttpErr(404, 'Partie introuvable');
  return r;
}
setInterval(() => {
  const n = Date.now();
  for (const [k, r] of rooms) {
    const old = r.state === 'ended' || r.state === 'declined' ? n - r.t > 120e3 : r.state === 'invited' ? n - r.t > 10 * 60e3 : n - r.t > 8 * 3600e3;
    if (old) rooms.delete(k);
  }
}, 60e3).unref();

// ---------------------------------------------------------------- v5.61 : appels vocaux entre amis (signalisation WebRTC)
// En memoire seulement. state : ringing -> live -> ended | declined. Le son passe directement entre les deux telephones.
const calls = new Map();
const callOver = c => c.state === 'ended' || c.state === 'declined';
function callEnd(c, state) { c.state = state || 'ended'; c.t = Date.now(); }
function callSweep() {
  const n = Date.now();
  for (const [k, c] of calls) {
    if (callOver(c)) { if (n - c.t > 60e3) calls.delete(k); }
    else if (c.state === 'ringing' ? n - c.t > 45e3 : n - Math.min(c.seen.a, c.seen.b) > 45e3) callEnd(c);   // sans reponse, ou un des deux a disparu
  }
}
setInterval(callSweep, 5e3).unref();
function callFor(u, id) {
  callSweep();
  const c = calls.get(String(id || ''));
  if (!c || (lc(c.from) !== lc(u.name) && lc(c.to) !== lc(u.name))) throw new HttpErr(404, 'Appel introuvable');
  c.seen[lc(c.from) === lc(u.name) ? 'a' : 'b'] = Date.now();
  return c;
}

// v6.18 : modifications / suppressions de messages : journal en memoire envoye aux clients (champ « ops ») pour qu'ils mettent leur liste a jour
const msgOps = [];
function opsFor(kind, scope, after) {
  if (!after) return [];
  const lim = Date.now() - 3 * 864e5;
  return msgOps.filter(o => o.k === kind && o.s === scope && o.t > lim).slice(-100).map(o => o.del ? { id: o.id, del: 1 } : { id: o.id, text: o.text });
}
const routes = {
  // v5.61 : photos de profil d'autres joueurs (amis, messages, groupes, recherche) : { avatars: { pseudo_minuscule: '/uploads/…' ou '' } }
  'GET /v1/avatars': async (req, res, url) => {
    const u = auth(req);
    if (limited('avs|' + u.name, 120, 60e3)) throw new HttpErr(429, 'Doucement');
    const out = {};
    String(url.searchParams.get('names') || '').split(',').slice(0, 100).forEach(n => {
      const k = lc(n.trim());
      if (k && Object.prototype.hasOwnProperty.call(db.users, k)) out[k] = db.users[k].banned ? '' : avatarUrl(db.users[k]);
    });
    send(res, 200, { avatars: out });
  },
  'POST /v1/call/invite': async (req, res) => {
    const u = auth(req), mk = lc(u.name);
    if (limited('call|' + mk, 10, 60e3)) throw new HttpErr(429, 'Doucement : trop d\'appels');
    const b = await readJson(req, 2e3), k = lc(String(b.to || '').trim());
    if (!fr(u).f.includes(k)) throw new HttpErr(403, 'Ce joueur n\'est pas dans tes amis');
    callSweep();
    for (const c of calls.values()) {
      if (callOver(c)) continue;
      const who = [lc(c.from), lc(c.to)];
      if (who.includes(mk)) throw new HttpErr(409, 'Tu as déjà un appel en cours');
      if (who.includes(k)) throw new HttpErr(409, dn(k) + ' est déjà en appel');
    }
    const id = crypto.randomBytes(12).toString('hex'), n = Date.now();
    calls.set(id, { id, from: u.name, to: dn(k), state: 'ringing', t: n, seen: { a: n, b: n }, seq: 0, msgs: [] });
    send(res, 201, { call: id, to: dn(k) });
  },
  'GET /v1/call/poll': async (req, res) => {
    const mk = lc(auth(req).name);
    callSweep();
    const c = [...calls.values()].find(x => x.state === 'ringing' && lc(x.to) === mk);
    send(res, 200, { incoming: c ? { call: c.id, from: c.from } : null });
  },
  'POST /v1/call/accept': async (req, res) => {
    const u = auth(req), c = callFor(u, (await readJson(req, 2e3)).call);
    if (lc(c.to) !== lc(u.name) || c.state !== 'ringing') throw new HttpErr(409, 'Appel terminé');
    c.state = 'live'; c.t = Date.now(); c.seen = { a: c.t, b: c.t };
    send(res, 200, { state: c.state });
  },
  'POST /v1/call/end': async (req, res) => {
    const u = auth(req), c = callFor(u, (await readJson(req, 2e3)).call);
    if (!callOver(c)) callEnd(c, c.state === 'ringing' && lc(c.to) === lc(u.name) ? 'declined' : 'ended');
    send(res, 200, { state: c.state });
  },
  'POST /v1/call/signal': async (req, res) => {
    const u = auth(req), b = await readJson(req, 60e3), c = callFor(u, b.call);
    if (c.state !== 'live') throw new HttpErr(409, 'Appel terminé');
    if (!['offer', 'answer', 'ice'].includes(b.kind) || typeof b.data !== 'string' || b.data.length > 40000) throw new HttpErr(400, 'Signal invalide');
    if (c.msgs.length >= 200) throw new HttpErr(429, 'Trop de signaux');
    c.msgs.push({ id: ++c.seq, from: lc(u.name), kind: b.kind, data: b.data });
    send(res, 201, { id: c.seq });
  },
  'GET /v1/call/signal': async (req, res, url) => {
    const u = auth(req), c = callFor(u, url.searchParams.get('call')), after = +url.searchParams.get('after') || 0;
    send(res, 200, { state: c.state, msgs: c.msgs.filter(m => m.id > after && m.from !== lc(u.name)).map(m => ({ id: m.id, kind: m.kind, data: m.data })) });
  },
  // v5.31 : essai gratuit de 7 jours des thèmes payants, lié à l'APPAREIL (survit à l'effacement des données de l'appli)
  'POST /v1/trials/sync': async (req, res) => {
    if (limited('trial|' + ipOf(req), 60, 600e3)) throw new HttpErr(429, 'Trop d\'essais');
    const b = await readJson(req, 2e3), dev = String(b.device || '');
    if (!/^[0-9a-f]{64}$/.test(dev)) throw new HttpErr(400, 'Appareil invalide');
    const rec = db.trials[dev] || (db.trials[dev] = {}), now = Date.now();
    const th = Number.isInteger(b.start) ? b.start : -1;
    if (th >= 1 && th <= 6 && !rec[th]) { rec[th] = now; save('trials'); }   // le serveur fixe la date : l'horloge du téléphone n'est pas crue
    send(res, 200, { now, trials: rec });
  },
  'POST /v1/register': async (req, res) => {
    if (limited('reg|' + ipOf(req), 10, 3600e3)) throw new HttpErr(429, 'Trop de créations de compte, réessaie plus tard');
    const b = await readJson(req, 700e3);   // v5.44 : la demande peut contenir la photo de profil (v5.80 : 1024 px, 700 Ko max)
    const name = str(b.username, 3, 20), pass = typeof b.password === 'string' ? b.password : '';
    const q = str(b.question, 3, 120), a = str(b.answer, 2, 120);
    if (!name || !USER_RE.test(name)) throw new HttpErr(400, 'Nom d\'utilisateur : 3 à 20 caractères (lettres, chiffres, _ . -)');
    if (pass.length < 6 || pass.length > 200) throw new HttpErr(400, 'Mot de passe : 6 caractères minimum');
    if (!q || !a) throw new HttpErr(400, 'Question et réponse secrètes obligatoires');
    if (db.users[name.toLowerCase()]) throw new HttpErr(409, 'Ce nom d\'utilisateur est déjà pris');
    const rec = db.users[name.toLowerCase()] = { name, pw: hashSecret(pass), question: q, ans: hashSecret(normAnswer(a)), created: Date.now(), banned: false };
    if (b.avatar) { try { setAvatar(rec, b.avatar); } catch (e) { rec.avatar = ''; } }   // une photo invalide ne bloque pas la création du compte
    save('users');
    send(res, 201, { token: newSession(name), username: name, avatar: avatarUrl(rec) });
  },
  'POST /v1/login': async (req, res) => {
    const b = await readJson(req, 20e3), key = String(b.username || '').toLowerCase();
    if (limited('log|' + ipOf(req), 30, 600e3) || limited('logu|' + key, 10, 600e3)) throw new HttpErr(429, 'Trop d\'essais, réessaie dans quelques minutes');
    const u = db.users[key];
    const ok = u && typeof b.password === 'string' && checkSecret(b.password, u.pw);
    if (!ok) throw new HttpErr(401, 'Nom d\'utilisateur ou mot de passe incorrect');
    if (u.banned) throw new HttpErr(403, 'Compte suspendu');
    send(res, 200, { token: newSession(u.name), username: u.name, avatar: avatarUrl(u) });
  },
  'POST /v1/logout': async (req, res) => {
    const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '');
    if (m) { delete db.sessions[sha(m[1])]; save('sessions'); }
    send(res, 200, { ok: true });
  },
  'GET /v1/me': async (req, res) => send(res, 200, pub(auth(req))),
  'POST /v1/me/ping': async (req, res) => { auth(req); send(res, 200, { ok: true }); },   // presence : auth() note la derniere activite
  // v5.44 : changer / retirer la photo de profil (image = data URL JPEG/PNG réduit ; image absente ou vide = retirer)
  'POST /v1/me/avatar': async (req, res) => {
    const u = auth(req);
    if (limited('av|' + u.name.toLowerCase(), 30, 3600e3)) throw new HttpErr(429, 'Trop de changements de photo, réessaie plus tard');
    const b = await readJson(req, 700e3);   // v5.80 : 200 Ko -> 700 Ko
    setAvatar(u, b.image || '');
    send(res, 200, { avatar: avatarUrl(u) });
  },
  // v5.98 : « Mes comptes » de l'appli sauvegardés dans le compte G-Ondzet (bloc chiffré par l'appli : le serveur ne peut pas le lire)
  'GET /v1/me/accounts': async (req, res) => {
    const u = auth(req), r = db.maccounts[u.name.toLowerCase()];
    send(res, 200, r ? { blob: r.blob, ts: r.ts } : { blob: '', ts: 0 });
  },
  'POST /v1/me/accounts': async (req, res) => {
    const u = auth(req);
    if (limited('macc|' + u.name.toLowerCase(), 120, 3600e3)) throw new HttpErr(429, 'Trop de sauvegardes, réessaie plus tard');
    const b = await readJson(req, 200e3);
    if (typeof b.blob !== 'string' || b.blob.length > 150e3) throw new HttpErr(400, 'Données invalides');
    const rec = db.maccounts[u.name.toLowerCase()] = { blob: b.blob, ts: Date.now() };
    save('maccounts');
    send(res, 200, { ok: true, ts: rec.ts });
  },
  // mot de passe oublié : 1) la question  2) la réponse + nouveau mot de passe
  'POST /v1/recover/question': async (req, res) => {
    if (limited('rq|' + ipOf(req), 20, 3600e3)) throw new HttpErr(429, 'Trop d\'essais');
    const b = await readJson(req, 5e3), key = String(b.username || '').toLowerCase(), u = db.users[key];
    send(res, 200, { question: u && !u.banned ? u.question : fakeQuestion(key) });   // même forme de réponse si le compte n'existe pas
  },
  'POST /v1/recover/reset': async (req, res) => {
    const b = await readJson(req, 10e3), key = String(b.username || '').toLowerCase();
    if (limited('rr|' + ipOf(req), 10, 3600e3) || limited('rru|' + key, 5, 3600e3)) throw new HttpErr(429, 'Trop d\'essais, réessaie dans une heure');
    const u = db.users[key], np = typeof b.newPassword === 'string' ? b.newPassword : '';
    if (np.length < 6 || np.length > 200) throw new HttpErr(400, 'Nouveau mot de passe : 6 caractères minimum');
    if (!u || u.banned || typeof b.answer !== 'string' || !checkSecret(normAnswer(b.answer), u.ans)) throw new HttpErr(401, 'Réponse incorrecte');
    u.pw = hashSecret(np);
    for (const k of Object.keys(db.sessions)) if (db.sessions[k].user.toLowerCase() === key) delete db.sessions[k];
    save('users', 'sessions');
    send(res, 200, { token: newSession(u.name), username: u.name, avatar: avatarUrl(u) });
  },

  // chat
  'GET /v1/chat': async (req, res, url) => {
    auth(req);
    const after = +url.searchParams.get('after') || 0;
    let l = db.messages.filter(m => m.id > after);
    if (!after) l = l.slice(-100);
    send(res, 200, { messages: l.slice(0, 200), ops: opsFor('global', '', after) });
  },
  'POST /v1/chat': async (req, res) => {
    const u = auth(req);
    if (limited('chat|' + u.name, 20, 60e3)) throw new HttpErr(429, 'Doucement : trop de messages');
    const b = await readJson(req, 5 * 1024 * 1024);
    const text = typeof b.text === 'string' ? b.text.trim().slice(0, 1000) : '';
    const image = b.image ? saveImage(b.image) : null, audio = b.audio ? saveAudio(b.audio) : null;
    if (!text && !image && !audio) throw new HttpErr(400, 'Message vide');
    const m = { id: ++db.seq.msg, user: u.name, text, image, ts: Date.now() };
    if (audio) { m.audio = audio; m.dur = durOf(b.dur); }
    db.messages.push(m);
    if (db.messages.length > 2000) db.messages.splice(0, db.messages.length - 2000);
    save('messages', 'seq');
    send(res, 201, m);
  },

  // ---- v5.23 : amis, messages privés, groupes ----
  'GET /v1/friends': async (req, res) => {
    const u = auth(req), me = fr(u);
    assist();
    const online = {}; for (const x of me.f) if (x !== ASSIST) online[lc(x)] = isOnline(x);
    send(res, 200, { online, friends: [dn(ASSIST)].concat(me.f.filter(x => x !== ASSIST).map(dn)), incoming: me.in.map(dn), outgoing: me.out.map(dn) });
  },
  // v5.78 : boite de reception legere pour les bannieres de l'appli : nouveaux messages prives / de groupe + demandes d'amis recues.
  // dm / gm = dernier id deja vu par l'appli ; absent ou negatif = premiere fois : on ne renvoie que les derniers id (aucun ancien message).
  'GET /v1/inbox': async (req, res, url) => {
    const u = auth(req), mk = lc(u.name), me = fr(u);
    const last = n => { const v = url.searchParams.get(n); return v !== null && v !== '' && +v >= 0 ? +v : -1 };
    const adm = last('dm'), agm = last('gm');
    const brief = m => ({ text: String(m.text || '').slice(0, 120), image: !!m.image, audio: !!m.audio });
    const dm = adm < 0 ? [] : db.dms.filter(m => m.id > adm && m.to === mk && m.from !== mk).slice(0, 20)
      .map(m => Object.assign({ id: m.id, user: dn(m.from) }, brief(m)));
    const gm = agm < 0 ? [] : db.gmsgs.filter(m => m.id > agm && lc(m.user) !== mk && db.groups[m.g] && db.groups[m.g].members.includes(mk)).slice(0, 20)
      .map(m => Object.assign({ id: m.id, user: m.user, group: db.groups[m.g].name }, brief(m)));
    send(res, 200, { dm, gm, dmMax: db.seq.dm || 0, gmMax: db.seq.gmsg || 0, incoming: me.in.map(dn) });
  },
  // v5.79 : profil d'un joueur. Toi et tes amis : infos completes (prenom, nom, anciennete, nombre d'amis, jeux possedes) ; les autres : pseudo, photo, anciennete seulement.
  'GET /v1/profile': async (req, res, url) => {
    const u = auth(req), mk = lc(u.name), k = lc(url.searchParams.get('name'));
    if (limited('prf|' + mk, 120, 60e3)) throw new HttpErr(429, 'Doucement');
    const t = Object.prototype.hasOwnProperty.call(db.users, k) ? db.users[k] : null;
    if (!t || (t.banned && k !== mk)) throw new HttpErr(404, 'Joueur introuvable');
    const me = fr(u), rel = k === mk ? 'me' : me.f.includes(k) ? 'friend' : me.in.includes(k) ? 'incoming' : me.out.includes(k) ? 'outgoing' : 'none';
    const out = { name: t.name, avatar: avatarUrl(t), created: t.created || 0, rel };
    if (rel === 'me' || rel === 'friend') {
      const seen = new Set(), games = [];
      for (const g of [].concat(db.ugames[k] || [], db.gunlocks[k] || [])) {
        const n = String(g || '').replace(/#\d+$/, '').trim(), key = n.toLowerCase();
        if (n && !seen.has(key)) { seen.add(key); games.push(n); }
      }
      games.sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }));
      Object.assign(out, { first: t.first || '', last: t.last || '', friends: frk(k).f.length, games, online: k === mk || isOnline(k) });
    }
    send(res, 200, out);
  },
  // v5.79 : prenom / nom affiches sur le profil (modifiables dans Mon compte)
  'POST /v1/me/profile': async (req, res) => {
    const u = auth(req);
    if (limited('mp|' + lc(u.name), 30, 3600e3)) throw new HttpErr(429, 'Trop de changements, reessaie plus tard');
    const b = await readJson(req, 2e3), clean = v => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 30);
    u.first = clean(b.first); u.last = clean(b.last);
    save('users');
    send(res, 200, { first: u.first, last: u.last });
  },
  // v5.79 : l'appli envoie la liste (noms) des jeux que le joueur possede (jeux obtenus + Mes comptes) ; ses amis la voient sur son profil
  'POST /v1/me/games': async (req, res) => {
    const u = auth(req), k = lc(u.name);
    if (limited('mg|' + k, 60, 3600e3)) throw new HttpErr(429, 'Trop de mises a jour, reessaie plus tard');
    const b = await readJson(req, 60e3);
    if (!Array.isArray(b.games)) throw new HttpErr(400, 'Liste de jeux invalide');
    const seen = new Set(), out = [];
    for (const g of b.games.slice(0, 400)) {
      const n = String(g || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80), key = n.toLowerCase();
      if (n && !seen.has(key)) { seen.add(key); out.push(n); }
    }
    db.ugames[k] = out; save('ugames');
    send(res, 200, { count: out.length });
  },
  // demande d'ami (si l'autre t'avait déjà demandé : vous devenez amis directement)
  'POST /v1/friends/request': async (req, res) => {
    const u = auth(req);
    if (limited('frq|' + u.name, 20, 60e3)) throw new HttpErr(429, 'Doucement : trop de demandes');
    const b = await readJson(req, 2e3), k = String(b.name || '').trim().toLowerCase(), t = db.users[k];
    if (!t) throw new HttpErr(404, 'Aucun joueur de ce nom');
    const mk = u.name.toLowerCase();
    if (k === mk) throw new HttpErr(400, 'Tu ne peux pas t\'ajouter toi-même');
    const me = fr(u), ot = fr(t);
    if (me.f.includes(k)) return send(res, 200, { status: 'friends', name: t.name });
    if (me.in.includes(k)) { becomeFriends(mk, k); save('friends'); return send(res, 200, { status: 'friends', name: t.name }); }
    if (!me.out.includes(k)) { me.out.push(k); ot.in.push(mk); save('friends'); }
    send(res, 200, { status: 'pending', name: t.name });
  },
  'POST /v1/friends/accept': async (req, res) => {
    const u = auth(req), b = await readJson(req, 2e3), k = String(b.name || '').trim().toLowerCase(), mk = u.name.toLowerCase();
    if (!fr(u).in.includes(k)) throw new HttpErr(404, 'Aucune demande de ce joueur');
    becomeFriends(mk, k); save('friends');
    send(res, 200, { status: 'friends', name: dn(k) });
  },
  // refuse une demande, annule la tienne ou retire un ami
  'POST /v1/friends/remove': async (req, res) => {
    const u = auth(req), b = await readJson(req, 2e3), k = String(b.name || '').trim().toLowerCase(), mk = u.name.toLowerCase();
    const me = fr(u), ot = frk(k), del = (l, x) => { const i = l.indexOf(x); if (i >= 0) l.splice(i, 1) };
    del(me.f, k); del(me.in, k); del(me.out, k); del(ot.f, mk); del(ot.in, mk); del(ot.out, mk);
    save('friends'); send(res, 200, { ok: true });
  },
  // v5.24 : recherche de joueurs par morceau de pseudo (2 lettres min.) + lien avec toi : friend / incoming / outgoing / none
  'GET /v1/users': async (req, res, url) => {
    const u = auth(req), q = String(url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 20), mk = u.name.toLowerCase();
    if (q.length < 2) throw new HttpErr(400, 'Écris au moins 2 lettres');
    if (limited('usr|' + u.name, 40, 60e3)) throw new HttpErr(429, 'Doucement : trop de recherches');
    const me = fr(u), out = [];
    for (const k of Object.keys(db.users)) {
      if (k === mk || k === ASSIST || db.users[k].banned || !k.includes(q)) continue;
      out.push({ name: db.users[k].name, rel: me.f.includes(k) ? 'friend' : me.in.includes(k) ? 'incoming' : me.out.includes(k) ? 'outgoing' : 'none', s: k.startsWith(q) ? 0 : 1 });
    }
    out.sort((a, b) => a.s - b.s || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    send(res, 200, { users: out.slice(0, 20).map(x => ({ name: x.name, rel: x.rel })) });
  },
  'GET /v1/dm': async (req, res, url) => {
    const u = auth(req), mk = u.name.toLowerCase(), k = String(url.searchParams.get('with') || '').toLowerCase(), after = +url.searchParams.get('after') || 0;
    assist(); if (!canDm(u, k)) throw new HttpErr(403, 'Ce joueur n\'est pas dans tes amis');
    let l = db.dms.filter(m => m.id > after && ((m.from === mk && m.to === k) || (m.from === k && m.to === mk)));
    if (!after) l = l.slice(-100);
    send(res, 200, { messages: l.slice(0, 200).map(m => ({ id: m.id, user: dn(m.from), text: m.text, image: m.image, audio: m.audio, dur: m.dur, ts: m.ts, edited: m.edited ? 1 : 0 })), ops: opsFor('dm', [mk, k].sort().join('|'), after) });
  },
  'POST /v1/dm': async (req, res) => {
    const u = auth(req), mk = u.name.toLowerCase();
    if (limited('dm|' + u.name, 30, 60e3)) throw new HttpErr(429, 'Doucement : trop de messages');
    const b = await readJson(req, 5 * 1024 * 1024), k = String(b.to || '').toLowerCase();
    assist(); if (!canDm(u, k)) throw new HttpErr(403, 'Ce joueur n\'est pas dans tes amis');
    const text = typeof b.text === 'string' ? b.text.trim().slice(0, 1000) : '', image = b.image ? saveImage(b.image) : null, audio = b.audio ? saveAudio(b.audio) : null;
    if (!text && !image && !audio) throw new HttpErr(400, 'Message vide');
    const m = { id: ++db.seq.dm, from: mk, to: k, text, image, ts: Date.now() };
    if (audio) { m.audio = audio; m.dur = durOf(b.dur); }
    db.dms.push(m);
    if (db.dms.length > 5000) db.dms.splice(0, db.dms.length - 5000);
    save('dms', 'seq');
    send(res, 201, { id: m.id, user: u.name, text, image, audio: m.audio, dur: m.dur, ts: m.ts });
  },
  // v6.18 : modifier ou supprimer UN DE SES messages { kind: 'dm' | 'group' | 'global', id, action: 'edit' | 'delete', text }
  'POST /v1/msg': async (req, res) => {
    const u = auth(req), mk = u.name.toLowerCase();
    if (limited('mop|' + u.name, 60, 60e3)) throw new HttpErr(429, 'Doucement : trop d\'actions');
    const b = await readJson(req, 10e3), id = +b.id, kind = String(b.kind || ''), action = String(b.action || '');
    if (!id || (action !== 'edit' && action !== 'delete')) throw new HttpErr(400, 'Requête invalide');
    let arr, key, mine;
    if (kind === 'dm') { arr = db.dms; key = 'dms'; mine = m => m.from === mk; }
    else if (kind === 'group') { arr = db.gmsgs; key = 'gmsgs'; mine = m => String(m.user || '').toLowerCase() === mk; }
    else if (kind === 'global') { arr = db.messages; key = 'messages'; mine = m => String(m.user || '').toLowerCase() === mk; }
    else throw new HttpErr(400, 'Requête invalide');
    const i = arr.findIndex(m => m.id === id && mine(m));
    if (i < 0) throw new HttpErr(404, 'Introuvable');
    const m = arr[i];
    const scope = kind === 'dm' ? [m.from, m.to].sort().join('|') : kind === 'group' ? String(m.g) : '';
    if (action === 'delete') {
      arr.splice(i, 1);
      if (m.image) fs.unlink(path.join(UP, m.image), () => { });
      if (m.audio) fs.unlink(path.join(UP, m.audio), () => { });
      msgOps.push({ k: kind, s: scope, id, del: 1, t: Date.now() });
    } else {
      const text = typeof b.text === 'string' ? b.text.trim().slice(0, 1000) : '';
      if (!text) throw new HttpErr(400, 'Message vide');
      m.text = text; m.edited = 1;
      msgOps.push({ k: kind, s: scope, id, text, t: Date.now() });
    }
    if (msgOps.length > 2000) msgOps.splice(0, msgOps.length - 2000);
    save(key);
    send(res, 200, { ok: true });
  },
  'GET /v1/groups': async (req, res) => {
    const u = auth(req), mk = u.name.toLowerCase();
    send(res, 200, { groups: Object.values(db.groups).filter(g => g.members.includes(mk)).map(gpub) });
  },
  // crée un groupe : { name, members: [amis] }
  'POST /v1/groups': async (req, res) => {
    const u = auth(req), mk = u.name.toLowerCase(), me = fr(u);
    if (limited('grp|' + u.name, 10, 600e3)) throw new HttpErr(429, 'Trop de groupes créés');
    const b = await readJson(req, 5e3), name = String(b.name || '').trim().slice(0, 30);
    if (name.length < 2) throw new HttpErr(400, 'Donne un nom au groupe (2 caractères min.)');
    const list = Array.isArray(b.members) ? b.members.map(x => String(x).toLowerCase()) : [];
    const mem = [mk];
    list.forEach(k => { if (!mem.includes(k)) { if (!me.f.includes(k)) throw new HttpErr(403, (dn(k) || k) + ' n\'est pas dans tes amis'); mem.push(k) } });
    if (mem.length > 20) throw new HttpErr(400, '20 membres maximum');
    const g = { id: ++db.seq.grp, name, owner: mk, members: mem, created: Date.now() };
    db.groups[g.id] = g; save('groups', 'seq');
    send(res, 201, gpub(g));
  },
  'POST /v1/groups/add': async (req, res) => {
    const u = auth(req), b = await readJson(req, 2e3), g = db.groups[+b.id], k = String(b.name || '').toLowerCase();
    if (!g || !g.members.includes(u.name.toLowerCase())) throw new HttpErr(404, 'Groupe introuvable');
    if (!fr(u).f.includes(k)) throw new HttpErr(403, 'Ce joueur n\'est pas dans tes amis');
    if (!g.members.includes(k)) { if (g.members.length >= 20) throw new HttpErr(400, '20 membres maximum'); g.members.push(k); save('groups') }
    send(res, 200, gpub(g));
  },
  'POST /v1/groups/leave': async (req, res) => {
    const u = auth(req), mk = u.name.toLowerCase(), b = await readJson(req, 2e3), g = db.groups[+b.id];
    if (!g || !g.members.includes(mk)) throw new HttpErr(404, 'Groupe introuvable');
    g.members = g.members.filter(x => x !== mk);
    if (!g.members.length) { delete db.groups[g.id]; db.gmsgs = db.gmsgs.filter(m => m.g !== g.id); save('groups', 'gmsgs'); }
    else { if (g.owner === mk) g.owner = g.members[0]; save('groups'); }
    send(res, 200, { ok: true });
  },
  'GET /v1/group': async (req, res, url) => {
    const u = auth(req), g = db.groups[+url.searchParams.get('id')], after = +url.searchParams.get('after') || 0;
    if (!g || !g.members.includes(u.name.toLowerCase())) throw new HttpErr(404, 'Groupe introuvable');
    let l = db.gmsgs.filter(m => m.g === g.id && m.id > after);
    if (!after) l = l.slice(-100);
    send(res, 200, { group: gpub(g), messages: l.slice(0, 200).map(m => ({ id: m.id, user: m.user, text: m.text, image: m.image, audio: m.audio, dur: m.dur, ts: m.ts, edited: m.edited ? 1 : 0 })), ops: opsFor('group', String(g.id), after) });
  },
  'POST /v1/group': async (req, res) => {
    const u = auth(req);
    if (limited('gm|' + u.name, 30, 60e3)) throw new HttpErr(429, 'Doucement : trop de messages');
    const b = await readJson(req, 5 * 1024 * 1024), g = db.groups[+b.id];
    if (!g || !g.members.includes(u.name.toLowerCase())) throw new HttpErr(404, 'Groupe introuvable');
    const text = typeof b.text === 'string' ? b.text.trim().slice(0, 1000) : '', image = b.image ? saveImage(b.image) : null, audio = b.audio ? saveAudio(b.audio) : null;
    if (!text && !image && !audio) throw new HttpErr(400, 'Message vide');
    const m = { id: ++db.seq.gmsg, g: g.id, user: u.name, text, image, ts: Date.now() };
    if (audio) { m.audio = audio; m.dur = durOf(b.dur); }
    db.gmsgs.push(m);
    if (db.gmsgs.length > 5000) db.gmsgs.splice(0, db.gmsgs.length - 5000);
    save('gmsgs', 'seq');
    send(res, 201, { id: m.id, user: u.name, text, image, audio: m.audio, dur: m.dur, ts: m.ts });
  },

  // notifications (promos, codes) : visibles par tous, par un pseudo précis, ou par un thème précis

  // ---- v5.25 : comptes Steam et coffre
  'GET /v1/steam': async (req, res) => {
    const me = auth(req).name.toLowerCase();
    send(res, 200, { accounts: db.steam[me] || [], vault: db.vaults[me] ? { has: true, ts: db.vaults[me].ts } : { has: false } });
  },
  'POST /v1/steam': async (req, res) => {
    const me = auth(req).name.toLowerCase(), b = await readJson(req, 20e3);
    if (!Array.isArray(b.accounts) || b.accounts.length > 5) throw new HttpErr(400, '5 comptes Steam maximum');
    const out = b.accounts.map(a => {
      const label = cleanLabel(a && a.label), sid = steamIdOf(a && a.steamId);
      if (!label) throw new HttpErr(400, 'Donne un nom à chaque compte');
      if (!sid) throw new HttpErr(400, 'Identifiant Steam invalide (SteamID64, nom de profil ou lien steamcommunity.com)');
      return { id: /^[0-9a-f]{8}$/.test(String(a.id)) ? a.id : crypto.randomBytes(4).toString('hex'), label, steamId: sid, shared: a.shared === true };
    });
    db.steam[me] = out; save('steam');
    send(res, 200, { accounts: out });
  },
  'GET /v1/steam/friend': async (req, res, url) => {   // comptes que l'ami a choisi de partager
    const u = auth(req), o = String(url.searchParams.get('username') || '').trim().toLowerCase();
    if (!db.users[o]) throw new HttpErr(404, 'Utilisateur introuvable');
    if (!fr(u).f.includes(o)) throw new HttpErr(403, 'Réservé à tes amis');
    send(res, 200, { username: db.users[o].name, accounts: (db.steam[o] || []).filter(a => a.shared).map(a => ({ label: a.label, steamId: a.steamId })) });
  },
  'GET /v1/vault': async (req, res) => {
    const v = db.vaults[auth(req).name.toLowerCase()];
    if (!v) throw new HttpErr(404, 'Aucun coffre');
    send(res, 200, v);
  },
  'POST /v1/vault': async (req, res) => {   // l'appli envoie le coffre DÉJÀ chiffré ; le serveur ne le déchiffre jamais
    const me = auth(req).name.toLowerCase();
    if (limited('vault|' + me, 30, 3600e3)) throw new HttpErr(429, 'Trop de sauvegardes, réessaie plus tard');
    const b = await readJson(req, 200e3);
    if (typeof b.blob !== 'string' || !b.blob.length || b.blob.length > 131072) throw new HttpErr(400, 'Coffre invalide (128 Ko max)');
    db.vaults[me] = { blob: b.blob, ts: Date.now() }; save('vaults');
    send(res, 200, { ts: db.vaults[me].ts });
  },
  'POST /v1/vault/delete': async (req, res) => {
    const me = auth(req).name.toLowerCase();
    delete db.vaults[me]; save('vaults');
    send(res, 200, { ok: true });
  },

  // ---- v5.35 : achats (code PIN / thème). Le client envoie sa preuve MoMo ; l'administrateur l'accepte depuis /admin.
  'POST /v1/purchases': async (req, res) => {
    const u = auth(req);
    if (limited('buy|' + u.name.toLowerCase(), 12, 3600e3)) throw new HttpErr(429, 'Trop de demandes, réessaie plus tard');
    const b = await readJson(req, 5 * 1024 * 1024);   // v5.39 : la demande peut contenir la photo de la transaction (data URL JPEG/PNG, 3 Mo max une fois décodée)
    const kind = b.kind === 'game' ? 'game' : b.kind === 'pin' ? 'pin' : b.kind === 'theme' ? 'theme' : null;   // v5.36 : « game » = bouton Obtenir (plus de PIN) ; « pin » gardé seulement pour les anciennes versions de l'appli
    const item = str(b.item, 1, 120), txIn = str(b.tx, 4, 60);
    if (!kind) throw new HttpErr(400, 'Type d\'achat invalide');
    if (!item) throw new HttpErr(400, 'Article manquant');
    // v5.39 : preuve = photo de la transaction (prise ou importée). L'identifiant écrit reste accepté pour les anciennes versions de l'appli.
    if (!b.image && !txIn) throw new HttpErr(400, 'Photo de la transaction manquante');
    let theme = null;
    if (kind === 'theme') {
      theme = Number.isInteger(b.theme) ? b.theme : THEME_NAMES.findIndex(n => n.toLowerCase() === item.toLowerCase());
      if (!(theme >= 1 && theme <= 6)) throw new HttpErr(400, 'Thème invalide');
    }
    const clean = x => x.replace(/[\u0000-\u001f<>]/g, '');
    // v5.37 : un jeu peut avoir plusieurs comptes dans le coffre (« Compte 1 », « Compte 2 »...) : acc = numéro du compte (1-99), comme sur le site Coffre Steam
    const acc = kind === 'game' && Number.isInteger(b.acc) && b.acc >= 1 && b.acc <= 99 ? b.acc : null;
    if (kind === 'game') {   // jeu (ou compte du jeu) déjà débloqué : rien à faire
      const have = db.gunlocks[u.name.toLowerCase()] || [], key = gameKey(clean(item), acc).toLowerCase();
      if (have.some(g => g.toLowerCase() === key || g.toLowerCase() === clean(item).toLowerCase())) return send(res, 200, { status: 'accepted', already: true });
    }
    const tx = txIn ? clean(txIn) : '';
    const dup = !b.image && db.purchases.find(p => p.user.toLowerCase() === u.name.toLowerCase() && p.kind === kind && p.item === clean(item) && (p.acc || null) === acc && (p.tx || '').toLowerCase() === tx.toLowerCase() && p.status === 'pending');
    if (dup) return send(res, 200, { id: dup.id, status: dup.status });
    const image = b.image ? saveImage(b.image) : null;   // v5.39 : photo enregistrée comme les images du chat (/uploads/...), affichée dans /admin
    const note = typeof b.note === 'string' ? clean(b.note).slice(0, 200) : '';
    // v5.94 : méthode de paiement (momo = MTN MoMo Pay en FCFA ; binance = USDT sur BSC / BEP20) + montant affiché à l'administrateur
    const method = b.method === 'binance' ? 'binance' : 'momo', cur = method === 'binance' ? 'USDT' : 'FCFA';
    const amount = Number.isFinite(+b.amount) && +b.amount > 0 && +b.amount < 1e6 ? Math.round(+b.amount * 100) / 100 : null;
    const p = { id: ++db.seq.purchase, user: u.name, kind, item: clean(item), acc, theme, tx, image, note, method, cur, amount, status: 'pending', ts: Date.now() };
    db.purchases.push(p);
    if (db.purchases.length > 2000) db.purchases.splice(0, db.purchases.length - 2000);
    save('purchases', 'seq');
    send(res, 201, { id: p.id, status: p.status });
  },
  'GET /v1/purchases/mine': async (req, res) => {   // mes achats + thèmes débloqués (l'appli s'en sert pour restaurer les thèmes après une réinstallation)
    const u = auth(req), k = u.name.toLowerCase();
    send(res, 200, {
      themes: db.unlocks[k] || [],
      games: db.gunlocks[k] || [],   // v5.36 : jeux débloqués (l'appli les restaure après réinstallation)
      purchases: db.purchases.filter(p => p.user.toLowerCase() === k).slice(-30).map(p => ({ id: p.id, kind: p.kind, item: p.item, acc: p.acc || null, status: p.status, ts: p.ts }))
    });
  },

  // ---- v5.56 : partage de partie (l'hote invite un ami ; l'ami voit la partie et joue avec sa manette / ses touches)
  'POST /v1/share/invite': async (req, res) => {
    const u = auth(req);
    if (limited('shi|' + lc(u.name), 20, 600e3)) throw new HttpErr(429, 'Trop d\'invitations, réessaie dans quelques minutes');
    const b = await readJson(req, 4e3), k = lc(b.to), t = db.users[k];
    if (!t || t.banned) throw new HttpErr(404, 'Ami introuvable');
    if (!frk(lc(u.name)).f.includes(k)) throw new HttpErr(403, 'Tu ne peux inviter que tes amis');
    for (const [id, r] of rooms) if (lc(r.host) === lc(u.name) && r.state !== 'ended' && r.state !== 'declined') { r.state = 'ended'; r.t = Date.now(); }   // une seule partie partagee a la fois
    const game = typeof b.game === 'string' ? b.game.replace(/[\u0000-\u001f<>]/g, '').slice(0, 80) : '';
    const r = { id: crypto.randomBytes(8).toString('hex'), host: u.name, guest: t.name, game, state: 'invited', t: Date.now(), seq: 0, msgs: [] };
    rooms.set(r.id, r);
    db.notifs.push({ id: ++db.seq.notif, kind: 'share', title: '🎮 ' + u.name + ' t\'invite à jouer', body: 'Ouvre G-Ondzet Now pour voir sa partie GeForce NOW' + (game ? ' (' + game + ')' : '') + ' et jouer avec lui.', code: '', to: t.name, theme: '', ts: Date.now() });
    if (db.notifs.length > 3000) db.notifs.splice(0, db.notifs.length - 3000);
    save('notifs', 'seq');
    send(res, 201, { room: r.id, state: r.state, guest: t.name });
  },
  'GET /v1/share/poll': async (req, res) => {
    const u = auth(req), me = lc(u.name), invites = [], mine = [];
    for (const r of rooms.values()) {
      if (r.state === 'invited' && lc(r.guest) === me) invites.push({ room: r.id, host: r.host, game: r.game, ts: r.t });
      if (lc(r.host) === me || lc(r.guest) === me) mine.push({ room: r.id, role: lc(r.host) === me ? 'host' : 'guest', host: r.host, guest: r.guest, state: r.state });
    }
    send(res, 200, { invites, rooms: mine });
  },
  'GET /v1/share/room': async (req, res, url) => {
    const r = roomFor(auth(req), url.searchParams.get('id'));
    send(res, 200, { room: r.id, host: r.host, guest: r.guest, game: r.game, state: r.state });
  },
  'POST /v1/share/accept': async (req, res) => {
    const u = auth(req), b = await readJson(req, 2e3), r = roomFor(u, b.room);
    if (lc(r.guest) !== lc(u.name) || r.state !== 'invited') throw new HttpErr(409, 'Invitation expirée');
    r.state = 'live'; r.t = Date.now();
    send(res, 200, { room: r.id, host: r.host, game: r.game, state: r.state });
  },
  'POST /v1/share/decline': async (req, res) => {
    const u = auth(req), b = await readJson(req, 2e3), r = roomFor(u, b.room);
    if (lc(r.guest) === lc(u.name) && r.state === 'invited') { r.state = 'declined'; r.t = Date.now(); }
    send(res, 200, { state: r.state });
  },
  'POST /v1/share/end': async (req, res) => {
    const u = auth(req), b = await readJson(req, 2e3), r = roomFor(u, b.room);
    if (r.state !== 'ended' && r.state !== 'declined') { r.state = 'ended'; r.t = Date.now(); }
    send(res, 200, { state: r.state });
  },
  // signalisation WebRTC : offre / reponse / candidats ICE, dans les deux sens
  'POST /v1/share/signal': async (req, res) => {
    const u = auth(req), b = await readJson(req, 40e3), r = roomFor(u, b.room);
    if (r.state !== 'live' && r.state !== 'invited') throw new HttpErr(409, 'Partie terminée');
    const kind = ['offer', 'answer', 'ice', 'bye'].includes(b.kind) ? b.kind : null;
    if (!kind || typeof b.data !== 'string' || b.data.length > 30000) throw new HttpErr(400, 'Signal invalide');
    if (r.msgs.length > 400) r.msgs.splice(0, r.msgs.length - 400);
    r.msgs.push({ id: ++r.seq, to: lc(r.host) === lc(u.name) ? lc(r.guest) : lc(r.host), kind, data: b.data });
    send(res, 201, { id: r.seq });
  },
  'GET /v1/share/signal': async (req, res, url) => {
    const u = auth(req), r = roomFor(u, url.searchParams.get('room')), after = +url.searchParams.get('after') || 0;
    send(res, 200, { state: r.state, msgs: r.msgs.filter(m => m.id > after && m.to === lc(u.name)).map(m => ({ id: m.id, kind: m.kind, data: m.data })) });
  },

  'GET /v1/notifications': async (req, res, url) => {
    const u = auth(req), after = +url.searchParams.get('after') || 0, th = url.searchParams.get('theme');
    const l = db.notifs.filter(n => n.id > after && (!n.to || n.to.toLowerCase() === u.name.toLowerCase())
      && (n.theme == null || th == null || String(n.theme) === th)).slice(-50);   // v5.35 : sans ?theme= on renvoie tout (l'appli filtre) ; avant, un message vise sur un theme n'arrivait jamais
    send(res, 200, { notifications: l, vaultTs: (db.coffre && db.coffre.ts) || 0 });
  },

  // administrateur
  'POST /v1/admin/notify': async (req, res) => {
    admin(req);
    const b = await readJson(req, 20e3);
    if (b.kind === 'game') {   // v5.47 : « Code de jeu » = le client OBTIENT le jeu tout de suite (meme mecanisme qu'un achat accepte : notification « unlock » appliquee par l'appli)
      const game = str(b.game, 1, 120), toName = String(b.to || '').trim();
      if (!game) throw new HttpErr(400, 'Choisis un jeu dans la liste');
      if (!toName) throw new HttpErr(400, 'Indique le pseudo du client qui reçoit le jeu');
      const user = db.users[toName.toLowerCase()];
      if (!user) throw new HttpErr(404, 'Utilisateur introuvable : ' + toName);
      const accN = +b.acc, acc = Number.isInteger(accN) && accN >= 1 && accN <= 99 ? accN : null;
      const name = game.replace(/[\u0000-\u001f<>]/g, ''), k = user.name.toLowerCase(), l = db.gunlocks[k] || (db.gunlocks[k] = []), gk = gameKey(name, acc);
      if (!l.some(g => g.toLowerCase() === gk.toLowerCase())) l.push(gk);
      const note = typeof b.body === 'string' ? b.body.replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 300) : '';
      const n = { id: ++db.seq.notif, kind: 'unlock', title: 'Jeu offert : ' + name + (acc ? ' — Compte ' + acc : ''), body: note || 'Ton jeu est débloqué : va dans Compte Jeux et touche « Ajouter ».', code: null, to: user.name, theme: null, ts: Date.now(), unlockGame: name, unlockAcc: acc };
      db.notifs.push(n); save('notifs', 'gunlocks', 'seq');
      return send(res, 201, n);
    }
    const kind = b.kind === 'code' ? 'code' : 'promo', title = str(b.title, 1, 80), body = typeof b.body === 'string' ? b.body.trim().slice(0, 600) : '';
    const code = kind === 'code' ? str(b.code, 1, 200) : null;
    if (!title) throw new HttpErr(400, 'Titre obligatoire');
    if (kind === 'code' && !code) throw new HttpErr(400, 'Le code est obligatoire');
    let to = null;
    if (b.to && String(b.to).trim()) { to = String(b.to).trim(); if (!db.users[to.toLowerCase()]) throw new HttpErr(404, 'Utilisateur introuvable : ' + to); to = db.users[to.toLowerCase()].name; }
    const theme = b.theme === '' || b.theme == null ? null : +b.theme;
    if (theme != null && !(theme >= 0 && theme <= 6)) throw new HttpErr(400, 'Thème invalide');
    const n = { id: ++db.seq.notif, kind, title, body, code, to, theme, ts: Date.now() };
    db.notifs.push(n); save('notifs', 'seq');
    send(res, 201, n);
  },
  // v5.46 : appli G-Ondzet Admin. Requete « longue » : le serveur la garde ouverte (25 s max) et repond des qu'un evenement arrive.
  // after=0 (ou absent) : ne renvoie que le curseur « now » (l'appli ne rejoue pas l'ancien historique).
  'GET /v1/admin/events': async (req, res, url) => {
    admin(req);
    const pending = () => db.purchases.filter(p => p.status === 'pending').length;
    const after = +url.searchParams.get('after') || 0, wait = Math.min(25, Math.max(0, +url.searchParams.get('wait') || 0)), t0 = Date.now();
    if (after <= 0) return send(res, 200, { events: [], now: Date.now(), pending: pending() });
    let ev, now;
    for (;;) {
      now = Date.now(); ev = adminEvents(after, now);
      if (ev.length || now - t0 >= wait * 1000 || req.destroyed) break;
      await sleep(1000);
    }
    send(res, 200, { events: ev, now, pending: pending() });
  },
  // v5.47 / v5.62 : liens de telechargement de l'application. Source de verite = ce serveur (publie sur /public/versions.json) ; au premier acces ils sont repris de versions.json du site.
  'GET /v1/admin/downloads': async (req, res) => {
    admin(req);
    send(res, 200, Object.assign({ site: SITE_URL }, dlOut(await dlData())));
  },
  // ajoute une version OU remplace le lien d'une version existante, pour une plateforme (android, ios, windows, macos, linux...)
  'POST /v1/admin/downloads/link': async (req, res) => {
    admin(req);
    const b = await readJson(req, 20e3), d = await dlData();
    const pf = pfName(b.platform);
    if (!PF_RE.test(pf)) throw new HttpErr(400, 'Plateforme invalide (2 à 20 lettres minuscules, chiffres, - ou _)');
    const url = httpsUrl(b.url);
    if (!url) throw new HttpErr(400, 'Lien invalide : une adresse https://… est obligatoire');
    let sha = null;
    if (b.sha256 !== undefined) { sha = String(b.sha256 || '').trim().toLowerCase(); if (sha && !/^[0-9a-f]{64}$/.test(sha)) throw new HttpErr(400, 'SHA-256 invalide (64 caractères hexadécimaux)'); }
    const app = dlApp(d.data, b.app ? String(b.app) : '');
    const p = app.platforms[pf] || (app.platforms[pf] = { latest: null, versions: [] });
    const version = clip(String(b.version == null ? '' : b.version), 30) || p.latest;
    if (!version) throw new HttpErr(400, 'Indique le numéro de version');
    let v = p.versions.find(x => x.version === version);
    const replaced = !!v;
    if (!v) { v = { version, date: new Date().toISOString().slice(0, 10), notes: '', url: null, sha256: '' }; p.versions.push(v); }
    v.url = url;
    if (b.date !== undefined) v.date = clip(String(b.date || ''), 30);
    if (b.notes !== undefined) v.notes = clip(String(b.notes || ''), 300);
    if (sha !== null) v.sha256 = sha;
    if (b.latest === true || (b.latest !== false && (!replaced || !p.latest))) p.latest = version;
    dlTouch(d);
    send(res, 200, Object.assign({ ok: true, replaced, platform: pf, version, latest: p.latest }, dlOut(d)));
  },
  // retire une version d'une plateforme (sans « version » : retire toute la plateforme)
  'POST /v1/admin/downloads/delete': async (req, res) => {
    admin(req);
    const b = await readJson(req, 5e3), d = await dlData();
    const pf = pfName(b.platform), app = dlApp(d.data, b.app ? String(b.app) : ''), p = app.platforms[pf];
    if (!p) throw new HttpErr(404, 'Plateforme introuvable');
    if (b.version === undefined || b.version === null || b.version === '') delete app.platforms[pf];
    else {
      const i = p.versions.findIndex(x => x.version === String(b.version));
      if (i < 0) throw new HttpErr(404, 'Version introuvable');
      p.versions.splice(i, 1);
      if (p.latest === String(b.version)) p.latest = p.versions.length ? p.versions[p.versions.length - 1].version : null;
    }
    dlTouch(d);
    send(res, 200, Object.assign({ ok: true }, dlOut(d)));
  },
  // remplace toute la liste du serveur par celle de versions.json du site
  'POST /v1/admin/downloads/import': async (req, res) => {
    admin(req);
    const data = await dlFromSite();
    db.downloads = { data, ts: Date.now(), src: 'site' }; save('downloads');
    send(res, 200, Object.assign({ site: SITE_URL }, dlOut(db.downloads)));
  },
  // v5.62.1 : compare ce que le serveur publie avec ce que le site Wix affiche reellement (versions.json du site). Le serveur ne peut PAS modifier le site : si les deux different, la page de telechargement lit encore l'ancien fichier.
  'GET /v1/admin/downloads/check': async (req, res) => {
    admin(req);
    const d = await dlData(), out = { site: SITE_URL, reachable: false, inSync: false, diffs: [] };
    let sj = null;
    try { sj = dlSanitize(JSON.parse(await siteGet('/versions.json?t=' + Date.now()))); out.reachable = true; } catch (e) { out.error = e.message || 'Site injoignable'; }
    if (sj) {
      const sa = sj.apps[0] || { platforms: {} }, la = d.data.apps[0] || { platforms: {} };
      const cur = p => { const v = p && ((p.versions || []).find(x => x.version === p.latest) || (p.versions || [])[(p.versions || []).length - 1]); return { latest: p && p.latest || null, url: v && v.url || null }; };
      for (const k of new Set(Object.keys(la.platforms).concat(Object.keys(sa.platforms)))) {
        const a = cur(la.platforms[k]), b = cur(sa.platforms[k]);
        if (a.latest !== b.latest || a.url !== b.url) out.diffs.push({ platform: k, server: a, site: b });
      }
      out.inSync = !out.diffs.length;
    }
    send(res, 200, out);
  },
  // v5.63 : /public/dl?platform=android[&version=5.77.5][&json=1][&strict=1] -> redirige vers le FICHIER (MediaFire / Drive resolus). json=1 : renvoie l'adresse directe. strict=1 : erreur si le lien direct est introuvable (sinon on renvoie vers le lien enregistre).
  'GET /public/dl': async (req, res, url) => {
    const q = url.searchParams, pf = pfName(q.get('platform'));
    if (!PF_RE.test(pf)) throw new HttpErr(400, 'Plateforme invalide');
    const d = await dlData(), app = dlApp(d.data, q.get('app') ? String(q.get('app')) : ''), p = app.platforms[pf];
    if (!p) throw new HttpErr(404, 'Plateforme introuvable');
    const ver = q.get('version') ? String(q.get('version')) : p.latest;
    const v = (p.versions || []).find(x => x.version === ver) || (q.get('version') ? (p.versions || []).find(x => verSame(x.version, ver)) : (p.versions || [])[(p.versions || []).length - 1]);
    if (!v || !v.url) throw new HttpErr(404, 'Aucun lien publié pour cette version');
    let direct = v.url, ok = true;
    try { direct = await resolveDirect(v.url); }
    catch (e) {
      if (q.get('debug') === '1') return send(res, 200, { ok: false, platform: pf, version: v.version, source: v.url, error: e.message, steps: e.log || [] }, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      if (q.get('strict') === '1' || q.get('json') === '1') throw e; ok = false;
    }
    if (q.get('debug') === '1') return send(res, 200, { ok: true, platform: pf, version: v.version, source: v.url, url: direct }, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    if (q.get('json') !== '1' || q.get('count') === '1') dlCountHit(req, pf, v.version);   // v5.81 : json=1 seul = simple preparation du lien (pas un telechargement)
    if (q.get('json') === '1') return send(res, 200, { platform: pf, version: v.version, url: direct, source: v.url, sha256: v.sha256 || '' }, { 'Access-Control-Allow-Origin': '*' });
    res.writeHead(302, { Location: direct, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'X-Direct': ok ? '1' : '0' });
    res.end();
  },
  // v5.62 : donnees publiques lues par le site (CORS ouvert, aucune information privee)
  'GET /public/versions.json': async (req, res) => { send(res, 200, dlPublic((await dlData()).data), PUB_HEADERS); },
  // v5.79.4 : coffre CHIFFRE lu directement par l'appli (toujours la derniere sauvegarde de l'admin, sans publication sur le site)
  'GET /v1/shopvault': async (req, res) => {
    if (!db.coffre || !vaultOk(db.coffre.vault)) throw new HttpErr(404, 'Aucun coffre sur le serveur');
    send(res, 200, vaultClean(db.coffre.vault));
  },
  'GET /public/coffre.json': async (req, res) => {
    if (!db.coffrepub.on || !vaultOk(db.coffrepub.vault)) throw new HttpErr(404, 'Aucun coffre publié');
    send(res, 200, vaultClean(db.coffrepub.vault), PUB_HEADERS);
  },
  // v5.47 : coffre Steam chiffre. Le serveur ne voit jamais la phrase secrete : le navigateur dechiffre / rechiffre.
  'GET /v1/admin/coffre': async (req, res) => {
    admin(req);
    if (!db.coffre || !db.coffre.vault) { try { setCoffre(await vaultFromSite(), 'site'); } catch (e) { /* pas de coffre sur le site : l'admin pourra l'importer a la main */ } }
    send(res, 200, coffreOut());
  },
  'POST /v1/admin/coffre': async (req, res) => {
    admin(req);
    const b = await readJson(req, 1.2e6);
    if (!vaultOk(b.vault)) throw new HttpErr(400, 'Coffre invalide');
    setCoffre(vaultClean(b.vault), 'admin');
    send(res, 200, coffreOut());
  },
  'POST /v1/admin/coffre/import': async (req, res) => {   // remplace le coffre du serveur par celui de la page comptes.html du site
    admin(req);
    setCoffre(await vaultFromSite(), 'site');
    send(res, 200, coffreOut());
  },
  'POST /v1/admin/coffre/undo': async (req, res) => {
    admin(req);
    if (!db.coffre || !db.coffre.prev) throw new HttpErr(404, 'Aucune version précédente');
    const cur = { vault: db.coffre.vault, ts: db.coffre.ts };
    db.coffre = { vault: db.coffre.prev.vault, ts: Date.now(), src: 'undo', prev: cur }; save('coffre');
    if (db.coffrepub.on && db.coffrepub.auto) publishCoffre();
    send(res, 200, coffreOut());
  },
  // v5.62 : publier (ou retirer) la copie chiffree du coffre sur /public/coffre.json ; auto = republier a chaque modification
  'POST /v1/admin/coffre/publish': async (req, res) => {
    admin(req);
    const b = await readJson(req, 2e3);
    if (b.auto !== undefined) db.coffrepub.auto = b.auto === true;
    if (b.on === false) db.coffrepub = { on: false, auto: db.coffrepub.auto, vault: null, ts: 0 };
    else if (b.on === true || b.auto === true) {
      if (!db.coffre || !db.coffre.vault) throw new HttpErr(404, 'Aucun coffre à publier');
      publishCoffre();
    }
    save('coffrepub');
    send(res, 200, coffreOut());
  },
  'GET /v1/admin/catalog': async (req, res) => { admin(req); send(res, 200, db.catalog); },
  'POST /v1/admin/catalog': async (req, res) => {
    admin(req);
    const b = await readJson(req, 600e3);
    if (!Array.isArray(b.games) || b.games.length > 5000) throw new HttpErr(400, 'Liste invalide (5000 jeux max)');
    const seen = new Set(), games = [];
    for (const x of b.games) {
      const g = x && typeof x.g === 'string' ? x.g.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 120) : '';
      if (!g || seen.has(g.toLowerCase())) continue;
      seen.add(g.toLowerCase());
      games.push({ g, n: Number.isInteger(x.n) && x.n >= 1 && x.n <= 99 ? x.n : 1, f: x.f === 'yes' || x.f === 'no' ? x.f : '' });
    }
    games.sort((a, c) => a.g.localeCompare(c.g, 'fr', { sensitivity: 'base' }));
    db.catalog = { games, ts: Date.now() }; save('catalog');
    send(res, 200, { count: games.length, ts: db.catalog.ts });
  },
  // v5.96 : assistance. Liste des clients qui ont ecrit, avec leur profil ; fil d'un client ; reponse de l'assistante.
  'GET /v1/admin/support': async (req, res) => {
    admin(req); assist();
    const by = {};
    for (const m of db.dms) {
      if (m.del || (m.to !== ASSIST && m.from !== ASSIST)) continue;
      const c = m.to === ASSIST ? m.from : m.to, e = by[c] || (by[c] = { n: 0, last: 0, text: '', fromClient: false });
      e.n++; if (m.ts >= e.last) { e.last = m.ts; e.text = m.text || (m.image ? '(image)' : m.audio ? '(vocal)' : ''); e.fromClient = m.to === ASSIST; }
    }
    const out = Object.keys(by).map(c => { const r = db.users[c] || {}; return { username: dn(c), created: r.created || 0, banned: !!r.banned, avatar: avatarUrl(r), count: by[c].n, last: by[c].last, text: by[c].text, waiting: by[c].fromClient }; });
    out.sort((a, b) => (b.waiting - a.waiting) || b.last - a.last);
    send(res, 200, { clients: out });
  },
  'GET /v1/admin/support/thread': async (req, res, url) => {
    admin(req); const k = lc(url.searchParams.get('user')), r = db.users[k];
    if (!r) throw new HttpErr(404, 'Client introuvable');
    const l = db.dms.filter(m => !m.del && ((m.from === k && m.to === ASSIST) || (m.from === ASSIST && m.to === k))).slice(-200);
    send(res, 200, { profile: { username: r.name, created: r.created, banned: !!r.banned, avatar: avatarUrl(r), devices: r.devices || {} }, messages: l.map(m => ({ id: m.id, from: m.from === ASSIST ? 'assistante' : 'client', text: m.text, image: m.image, audio: m.audio, dur: m.dur, ts: m.ts })) });
  },
  'POST /v1/admin/support/reply': async (req, res) => {
    admin(req); assist(); const b = await readJson(req, 16 * 1024), k = lc(b.user), text = typeof b.text === 'string' ? b.text.trim().slice(0, 1000) : '';
    if (!db.users[k] || k === ASSIST) throw new HttpErr(404, 'Client introuvable');
    if (!text) throw new HttpErr(400, 'Message vide');
    const m = { id: ++db.seq.dm, from: ASSIST, to: k, text, image: null, ts: Date.now() };
    db.dms.push(m); save('dms', 'seq'); send(res, 201, { id: m.id, ts: m.ts });
  },
  // v5.100 : l'appli envoie ses heures de jeu (TOTAL cumule par jeu, en ms : renvoyer deux fois la meme valeur ne compte pas deux fois)
  'POST /v1/me/playtime': async (req, res) => {
    const u = auth(req), k = lc(u.name);
    if (limited('pt|' + k, 120, 3600e3)) throw new HttpErr(429, 'Trop de mises a jour, reessaie plus tard');
    const b = await readJson(req, 60e3);
    if (!Array.isArray(b.games)) throw new HttpErr(400, 'Liste invalide');
    const r = db.plays[k] || (db.plays[k] = { games: {}, ts: 0 }), now = Date.now();
    for (const x of b.games.slice(0, 400)) {
      const n = String(x && x.name || '').replace(/[\u0000-\u001f<>]/g, '').replace(/#\d+$/, '').trim().slice(0, 80), ms = Math.round(+x.ms);
      if (!n || !Number.isFinite(ms) || ms < 0 || ms > 1e10) continue;
      const g = r.games[n] || (r.games[n] = { ms: 0, n: 0, last: 0 }), ses = Math.round(+x.sessions);
      if (ms > g.ms) { g.ms = ms; g.last = now; }
      if (Number.isFinite(ses) && ses > g.n && ses < 1e6) g.n = ses;
    }
    r.ts = now; save('plays');
    send(res, 200, { games: Object.keys(r.games).length, total: playOf(k).total });
  },
  'GET /v1/admin/user': async (req, res, url) => {
    admin(req); const k = lc(url.searchParams.get('name')), t = Object.prototype.hasOwnProperty.call(db.users, k) ? db.users[k] : null;
    if (!t) throw new HttpErr(404, 'Client introuvable');
    const f = frk(k), games = gamesOf(k), pl = playOf(k), st = db.steam[k];
    send(res, 200, {
      username: t.name, avatar: avatarUrl(t), first: t.first || '', last: t.last || '', created: t.created || 0, seen: t.seen || 0, banned: !!t.banned,
      friends: f.f.filter(x => x !== ASSIST).length, games, gamesCount: games.length, unlockedGames: (db.gunlocks[k] || []).length, themes: db.unlocks[k] || [],
      steamAccounts: Array.isArray(st) ? st.length : 0, devices: t.devices || {}, gameAccounts: gameAccountsOf(k), play: pl, buys: buysOf(k),
      messages: db.messages.filter(m => lc(m.user) === k).length, dms: db.dms.filter(m => !m.del && m.from === k).length
    });
  },
  'GET /v1/admin/overview': async (req, res) => {
    admin(req);
    send(res, 200, {
      users: Object.values(db.users).filter(u => !u.bot).map(u => { const k = lc(u.name), b = buysOf(k), pl = playOf(k); return { username: u.name, created: u.created, banned: !!u.banned, avatar: avatarUrl(u), seen: u.seen || 0, devices: u.devices || {}, games: gamesOf(k).length, playMs: pl.total, topGame: pl.top ? pl.top.game : '', buys: b.accepted, pending: b.pending }; }).sort((a, b) => b.created - a.created),
      notifications: db.notifs.slice(-100).reverse(), messages: db.messages.slice(-100).reverse(),
      purchases: db.purchases.slice().sort((a, b) => (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) || b.ts - a.ts).slice(0, 100)
    });
  },
  // v5.35 : accepter / refuser un achat. PIN accepté = le code part dans une notification (kind « code ») à ce client seulement ;
  // thème accepté = thème débloqué sur le compte + notification « unlock » que l'appli applique toute seule.
  'POST /v1/admin/purchase': async (req, res) => {
    admin(req);
    const b = await readJson(req, 5e3), p = db.purchases.find(x => x.id === +b.id);
    if (!p) throw new HttpErr(404, 'Achat introuvable');
    if (p.status !== 'pending') throw new HttpErr(409, 'Achat déjà traité');
    const user = db.users[p.user.toLowerCase()];
    if (!user) throw new HttpErr(404, 'Compte du client introuvable');
    const push = n => { db.notifs.push(Object.assign({ id: ++db.seq.notif, body: '', code: null, to: user.name, theme: null, ts: Date.now() }, n)); };
    if (b.action === 'refuse') {
      p.status = 'refused'; p.done = Date.now();
      push({ kind: 'promo', title: 'Achat non validé : ' + p.item + (p.acc ? ' — Compte ' + p.acc : ''), body: 'Ton paiement n\'a pas pu être vérifié. Contacte le vendeur avec la preuve de ta transaction' + (p.tx ? ' (identifiant : ' + p.tx + ')' : '') + '.' });
    } else if (b.action === 'accept') {
      if (p.kind === 'game') {   // v5.36 : jeu accepté = débloqué sur le compte + notification « unlock » que l'appli applique toute seule (aucun PIN)
        const k = user.name.toLowerCase(), l = db.gunlocks[k] || (db.gunlocks[k] = []), key = gameKey(p.item, p.acc);
        if (!l.some(g => g.toLowerCase() === key.toLowerCase())) l.push(key);
        p.status = 'accepted'; p.done = Date.now();
        const lab = p.item + (p.acc ? ' — Compte ' + p.acc : '');
        push({ kind: 'unlock', title: 'Jeu débloqué : ' + lab, body: 'Ton achat est confirmé. Le jeu est maintenant débloqué : va dans Compte Jeux et touche « Ajouter ».', unlockGame: p.item, unlockAcc: p.acc || null });
        save('gunlocks');
      } else if (p.kind === 'pin') {
        const pin = str(b.pin, 1, 200);
        if (!pin) throw new HttpErr(400, 'Saisis le code PIN à envoyer au client');
        p.status = 'accepted'; p.done = Date.now();
        push({ kind: 'code', title: 'Code PIN : ' + p.item, body: 'Ton achat est confirmé. Voici ton code PIN.', code: pin });
      } else {
        const k = user.name.toLowerCase(), l = db.unlocks[k] || (db.unlocks[k] = []);
        if (!l.includes(p.theme)) l.push(p.theme);
        p.status = 'accepted'; p.done = Date.now();
        push({ kind: 'unlock', title: 'Thème débloqué : ' + p.item, body: 'Ton achat est confirmé. Le thème est maintenant à toi.', unlockTheme: p.theme });
        save('unlocks');
      }
    } else throw new HttpErr(400, 'Action invalide');
    save('purchases', 'notifs', 'seq');
    send(res, 200, { ok: true, status: p.status });
  },
  'POST /v1/admin/ban': async (req, res) => {
    admin(req);
    const b = await readJson(req, 5e3), u = db.users[String(b.username || '').toLowerCase()];
    if (!u) throw new HttpErr(404, 'Utilisateur introuvable');
    u.banned = !!b.banned;
    if (u.banned) for (const k of Object.keys(db.sessions)) if (db.sessions[k].user.toLowerCase() === u.name.toLowerCase()) delete db.sessions[k];
    save('users', 'sessions'); send(res, 200, { ok: true });
  }
};
// DELETE /v1/admin/messages/:id  et  /v1/admin/notifications/:id
function adminDelete(req, res, p) {
  admin(req);
  const id = +p.split('/').pop();
  if (p.startsWith('/v1/admin/messages/')) {
    const i = db.messages.findIndex(m => m.id === id);
    if (i < 0) throw new HttpErr(404, 'Introuvable');
    const m = db.messages.splice(i, 1)[0];
    if (m.image) fs.unlink(path.join(UP, m.image), () => { });
    if (m.audio) fs.unlink(path.join(UP, m.audio), () => { });
    save('messages');
  } else {
    const i = db.notifs.findIndex(n => n.id === id);
    if (i < 0) throw new HttpErr(404, 'Introuvable');
    db.notifs.splice(i, 1); save('notifs');
  }
  send(res, 200, { ok: true });
}

// ---------------------------------------------------------------- serveur HTTP
const PUB_HEADERS = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=30' };   // v5.62 : /public/* lisible depuis le site (aucune donnee privee)
const PAGES = { '/chat': 'chat.html', '/admin': 'admin.html' };
const FRAME_OK = (process.env.CHAT_FRAME_ANCESTORS || '').split(/[\s,]+/)
  .map(o => { const m = /^(https:\/\/(\*\.)?[a-z0-9.-]+(:\d+)?)(\/.*)?$/i.exec(o); return m ? m[1] : ''; }).filter(Boolean).join(' ');   // origines https seulement (un « / » final est toléré)
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

const CSP_CHAT = CSP.replace("frame-ancestors 'none'", 'frame-ancestors ' + (FRAME_OK || "'none'"));   // /chat peut être intégré dans ton site ; /admin jamais
let isReady = false, ready = Promise.resolve();   // v5.45 : vrai quand la sauvegarde durable est restaurée et la base chargée
function startServer() {
const srv = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    if (req.method === 'OPTIONS' && p.startsWith('/public/')) { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' }); return res.end(); }
    if (p === '/healthz') return send(res, 200, { ok: true, ready: isReady, version: '5.101' });   // v5.45 : pour la « Health Check Path » de Render et pour réveiller le service
    if (!isReady && !PAGES[p] && p !== '/') {
      // v5.45 : le serveur écoute dès le démarrage ; pendant la restauration (quelques dizaines de secondes sur Render gratuit) les demandes ATTENDENT au lieu de recevoir une erreur 502
      await Promise.race([ready, sleep(50000)]);
      if (!isReady) throw new HttpErr(503, 'Le serveur démarre, réessaie dans quelques secondes');
    }
    if (req.method === 'GET' && (p === '/' || PAGES[p])) {
      if (p === '/') { res.writeHead(302, { Location: '/chat' }); return res.end(); }
      const html = fs.readFileSync(path.join(__dirname, 'public', PAGES[p]));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': p === '/chat' ? CSP_CHAT : CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    if (req.method === 'GET' && /^\/uploads\/[0-9a-f]{32}\.(png|jpg|gif|webp|m4a|webm|ogg)$/.test(p)) {
      const f = path.join(UP, path.basename(p));
      if (!fs.existsSync(f)) {
        const b = REMOTE ? await rGet('uploads/' + path.basename(f)).catch(() => null) : null;
        if (!b) throw new HttpErr(404, 'Introuvable');
        fs.writeFileSync(f, b);
      }
      const size = fs.statSync(f).size, hd = { 'Content-Type': MIME[path.extname(f).slice(1)], 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Security-Policy': "default-src 'none'", 'Accept-Ranges': 'bytes' };
      const rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (rg && (rg[1] || rg[2])) {
        const st = rg[1] ? +rg[1] : Math.max(0, size - +rg[2]), en = rg[1] && rg[2] ? Math.min(+rg[2], size - 1) : size - 1;
        if (st > en || st >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
        res.writeHead(206, Object.assign(hd, { 'Content-Range': 'bytes ' + st + '-' + en + '/' + size, 'Content-Length': en - st + 1 }));
        return fs.createReadStream(f, { start: st, end: en }).pipe(res);
      }
      res.writeHead(200, Object.assign(hd, { 'Content-Length': size }));
      return fs.createReadStream(f).pipe(res);
    }
    if (req.method === 'DELETE' && /^\/v1\/admin\/(messages|notifications)\/\d+$/.test(p)) return adminDelete(req, res, p);
    const h = routes[req.method + ' ' + p];
    if (!h) throw new HttpErr(404, 'Introuvable');
    await h(req, res, url);
  } catch (e) {
    if (res.headersSent) return res.end();
    const cors = req.url.startsWith('/public/') ? { 'Access-Control-Allow-Origin': '*' } : undefined;
    if (e instanceof HttpErr) send(res, e.code, { error: e.message }, cors);
    else { console.error(e); send(res, 500, { error: 'Erreur serveur' }); }
  }
});
// v5.45 : le proxy de Render garde les connexions ouvertes plus longtemps que les 5 s par défaut de Node ; sans cela il réutilise une connexion déjà fermée -> erreur 502 au hasard
srv.keepAliveTimeout = 120e3; srv.headersTimeout = 125e3; srv.requestTimeout = 120e3;
srv.on('clientError', (e, sock) => { try { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (x) { } });
srv.listen(PORT, () => console.log('G-Ondzet serveur sur le port ' + PORT + (ADMIN_KEY ? '' : '  (ADMIN_KEY absente : /admin désactivée)')));
}
// restauration de la sauvegarde durable AVANT de lire les fichiers JSON, puis ecoute
startServer();   // v5.45 : écoute tout de suite (plus de 502 pendant la restauration)
ready = ghRestore().catch(e => console.error(e)).then(rRestore).catch(e => console.error(e)).then(() => { initDb(); isReady = true; }).catch(e => { console.error('Démarrage :', e); });
