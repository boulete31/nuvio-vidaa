'use strict';
/*
 * nuvio-svc — service applicatif local, écrit pour ce projet.
 *
 * Enregistré dans /APPS/pkgs/serviceinfo.json comme ExtJSService. Le service
 * manager du fabricant fait : require(main) puis new Service(main), et attend
 * un EventEmitter dont start() émet 'started' avec l'id de l'entrée.
 *
 * Rôle : servir l'application Nuvio depuis 127.0.0.1, en HTTP. Cette origine
 * est de confiance pour le navigateur : ce n'est pas du mixed content, et la
 * TV garde son pipeline média matériel.
 *
 * Aucune donnée utilisateur, aucun accès réseau sortant : uniquement des
 * fichiers locaux sous /APPS/nuvio-app.
 *
 * v6 : routes d'exploration en LECTURE SEULE, boucle locale uniquement :
 * /ls?p=<chemin absolu> (contenu d'un dossier), /strings?p=&m=<motif>&o=&n=
 * (chaînes imprimables d'un fichier, filtrées), /df?p= (espace disque).
 *
 * v7 : sonde 3D en LECTURE SEULE, à la demande, dans un processus à part :
 * /3d/lance?s=<durée> démarre, /3d rend les valeurs relevées, /3d/arret stoppe.
 * Le processus principal ne charge jamais le module natif.
 *
 * v8 : /3d/mode?m=<0|2|3> coupe la 3D ou l'active (2 côte à côte, 3 haut-bas).
 * Seule clé écrite : video.enum.3d.mode. La 3D est coupée d'office quand la
 * vidéo s'arrête, quand l'appli change, à l'arrêt du service ou au délai max.
 *
 * v9 : &attente=1 arme la 3D et ne l'active qu'au démarrage de la PROCHAINE vidéo
 * (3 min au plus) : le système remet la 3D à zéro au début de chaque lecture.
 *
 * v10 : /sys/restart?c=nuvio (boucle locale + même origine + confirmation)
 * fait sortir le processus « phoenix » qui porte ce service, pour le recharger
 * depuis le disque sans coupure secteur. Le service est Persistent:true dans
 * packageinfo.json : le gestionnaire d'applis est censé le relancer aussitôt.
 * Secours en cas de non-relance : coupure secteur, comme avant.
 *
 * v11 : /sys/net?c=nuvio — diagnostic réseau (interfaces, essai de liaison du
 * port UDP 1900, indispensable à un serveur DLNA). Lecture seule, aucun envoi.
 *
 * v12 : la 3D et le relais DLNA sortent du service. Le gestionnaire d'applis
 * VIDAA resout require() depuis /APPS et non depuis /APPS/pkgs : tout
 * require('./x') dans le service le tue au chargement. Le service expose donc
 * une PORTE D'IMPORT (POST /4d) qui recoit deux sources, les ecrit dans
 * /APPS/nuvio-app et les charge avec les modules qu'il possede deja. Apres un
 * demarrage, la porte est relue depuis le disque : la 3D survit aux reboots
 * sans que le service contienne un seul require() de fichier.
 *
 * v13 : durcissement. Toute requete doit viser un Host de boucle locale
 * (127.0.0.1, localhost ou [::1], port du service) et, si elle porte un Origin
 * ou Sec-Fetch-Site, rester de meme origine (http://127.0.0.1:<port> ou
 * http://localhost:<port>). Plus d'Access-Control-Allow-Origin: *. Les routes
 * privees (exploration, depot /4d, assemblage /cat, /mkdir, relais 3D/DLNA,
 * redemarrage) exigent le jeton de session (en-tete X-Nuvio-Token), lu dans
 * l'environnement NUVIO_SVC_TOKEN, sinon dans ROOT/.svc-token (genere au
 * premier demarrage, 0600) ; GET /svc/token ne le rend qu'a une requete de
 * meme origine. Les routes utiles a l'application (statiques, /ping, /range,
 * /3d/media, /3d/plugins/*, /3d/soustitres) restent accessibles sans jeton,
 * mais seulement de la meme origine. Les fichiers caches (segment commencant
 * par un point) ne sont jamais servis ni lus par les routes de fichiers.
 * /range refuse aussi les adresses IPv6 locales, link-local, multicast et les
 * plages IPv4 non publiques.
 *
 * v14 : /3d/film rejoint les routes de l'application sans jeton (le bouton 3D
 * de Nuvio l'appelle directement depuis la page 127.0.0.1:8880) ; il reste
 * soumis au controle d'origine et a la confirmation c=nuvio de la porte.
 */

// --- porte d'import /4d (v12) ----------------------------------------------
// Le gestionnaire d'applis VIDAA resout require() depuis /APPS : le service ne
// peut donc pas require() un fichier de /APPS/nuvio-app sans mourir. La porte
// recoit les deux sources par POST /4d, les ecrit, les charge ici avec les
// modules deja obtenus, et les garde en memoire (PORTE_4D).
function preparerPorte(corps, demarrer) {
  if (!Fs) throw new Error('fs absent');
  if (!corps || !corps.nuvio3d || !corps.porte) throw new Error('corps incomplet');
  Fs.writeFileSync(ROOT + '/nuvio3d.js', corps.nuvio3d);
  Fs.writeFileSync(ROOT + '/b4d.js', corps.porte);
  // Chargement par un module fantome dont le dossier est ROOT : require() se
  // resout la-bas, comme le veut le gestionnaire d'applis pour le service.
  var Module = require('module');
  var faux = new Module(ROOT + '/porte-4d.js', null);
  faux.filename = ROOT + '/porte-4d.js';
  faux.paths = Module._nodeModulePaths(ROOT);
  var mod3d = faux.require(ROOT + '/nuvio3d.js');
  var fabrique = faux.require(ROOT + '/b4d.js');
  var porte = fabrique({
    modules: {
      http: Http, https: Https, fs: Fs, os: Os, dgram: Dgram, path: Path,
      url: require('url'), nuvio3d: mod3d,
      enfant: require('child_process'), exec: process.execPath
    },
    jeton: SVC_TOKEN
  });
  if (!porte || typeof porte.repond !== 'function') throw new Error('porte invalide');
  PORTE_4D = porte;
  PORTE_ERR = '';
  return { fichiers: ['nuvio3d.js', 'b4d.js'], nom: porte.nom };
}

var EE = null;
try { EE = require('node:events').EventEmitter; } catch (e) {
  try { EE = require('events').EventEmitter; } catch (e2) { EE = null; }
}
var Http = null, Https = null, Fs = null, Path = null, Os = null, Dgram = null, Crypto = null;
try { Http = require('http'); } catch (e) {}
try { Https = require('https'); } catch (e) {}
try { Fs = require('fs'); } catch (e) {}
try { Path = require('path'); } catch (e) {}
try { Os = require('os'); } catch (e) {}
try { Dgram = require('dgram'); } catch (e) {}
try { Crypto = require('crypto'); } catch (e) {}

var SERVICE_ID = 'nuvio-svc';
var SERVICE_VERSION = 14;
var SERVICE_BUILD = 'nuvio-svc-14';
var PORT = 8880;
var HOST = '127.0.0.1';
var ROOT = '/APPS/nuvio-app';
var PREFIX = '/app/nuvio/';
var TOKEN_FILE = ROOT + '/.svc-token';
var SVC_TOKEN = '';

// Porte chargee (3D + relais DLNA). Vide = service nu.
var PORTE_4D = null;
var PORTE_ERR = '';

function chargePorte() {
  // Appelee au demarrage : la porte vit sur le disque, on la relit.
  PORTE_4D = null;
  PORTE_ERR = '';
  if (!Fs) { PORTE_ERR = 'fs absent'; return; }
  try {
    if (!Fs.existsSync(ROOT + '/nuvio3d.js')) return;
    var mod3d = require(ROOT + '/nuvio3d.js');
    var fabrique = require(ROOT + '/b4d.js');
    var porte = fabrique({
      modules: { http: Http, https: Https, fs: Fs, os: Os, dgram: Dgram, url: require('url'), path: Path,
        nuvio3d: mod3d, enfant: require('child_process'), exec: process.execPath },
      jeton: SVC_TOKEN
    });
    if (porte && typeof porte.repond === 'function') PORTE_4D = porte;
    else PORTE_ERR = 'porte invalide';
  } catch (e) {
    PORTE_ERR = String((e && e.message) || e);
    log({ stage: 'porte', phase: 'erreur', msg: PORTE_ERR });
  }
}

var MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
};

function log(rec) {
  rec.by = SERVICE_ID;
  rec.at = Date.now();
  try {
    if (Fs) Fs.appendFileSync('/tmp/nuvio-svc.log', JSON.stringify(rec) + '\n');
  } catch (e) {}
}

function uid() {
  try { return typeof process.getuid === 'function' ? process.getuid() : -1; }
  catch (e) { return -1; }
}

// --- v13 : durcissement (Host, Origin, jeton de session) -------------------
function originesOk() {
  return ['http://127.0.0.1:' + PORT, 'http://localhost:' + PORT];
}
function hoteOk(req) {
  var h = String((req.headers && req.headers.host) || '').toLowerCase().trim();
  return h === '127.0.0.1:' + PORT || h === 'localhost:' + PORT || h === '[::1]:' + PORT;
}
function origineOk(req) {
  var o = String((req.headers && req.headers.origin) || '').toLowerCase().trim();
  if (!o) return true;
  return originesOk().indexOf(o) >= 0;
}
function siteOk(req) {
  var s = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase().trim();
  return !s || s === 'same-origin' || s === 'none';
}
function jetonDe(req) {
  var h = req.headers && (req.headers['x-nuvio-token'] || req.headers['x-svc-token']);
  if (h) return String(h).trim();
  var m = /[?&]tok=([^&]*)/.exec(String(req.url || ''));
  if (!m) return '';
  try { return decodeURIComponent(m[1]); } catch (e) { return ''; }
}
function jetonOk(req) {
  if (!SVC_TOKEN) return false;
  var donne = jetonDe(req);
  if (!donne) return false;
  var a = Buffer.from(donne), b = Buffer.from(SVC_TOKEN);
  if (a.length !== b.length) return false;
  try {
    if (Crypto && Crypto.timingSafeEqual) return Crypto.timingSafeEqual(a, b);
    return donne === SVC_TOKEN;
  } catch (e) { return false; }
}
function chargeJeton() {
  if (SVC_TOKEN) return SVC_TOKEN;
  var env = String((process.env && process.env.NUVIO_SVC_TOKEN) || '').trim();
  if (/^[A-Za-z0-9_.-]{16,128}$/.test(env)) { SVC_TOKEN = env; return SVC_TOKEN; }
  try {
    if (Fs) {
      var lu = String(Fs.readFileSync(TOKEN_FILE, 'utf8')).trim();
      if (/^[A-Za-z0-9_-]{16,128}$/.test(lu)) { SVC_TOKEN = lu; return SVC_TOKEN; }
    }
  } catch (e) {}
  var t = '';
  try { if (Crypto) t = Crypto.randomBytes(24).toString('hex'); } catch (e) { t = ''; }
  if (!t) t = (String(Date.now()) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).replace(/[^A-Za-z0-9]/g, '').slice(0, 48);
  SVC_TOKEN = t;
  try {
    if (Fs) {
      Fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 384 });
      try { Fs.chmodSync(TOKEN_FILE, 384); } catch (e) {}
    }
  } catch (e) {}
  log({ stage: 'token', r: 'cree' });
  return SVC_TOKEN;
}
// Routes utiles a l'application Nuvio, sans jeton mais de meme origine seulement.
function routePublique(u) {
  if (u === '/ping' || u === '/' || u === '') return true;
  if (u === '/range') return true;
  if (u === '/3d/media') return true;
  if (u === '/3d/film') return true;
  if (u.indexOf('/3d/plugins/') === 0) return true;
  if (u === '/3d/soustitres') return true;
  if (u.indexOf(PREFIX) === 0) return true;
  return false;
}

function json(res, code, value) {
  var body = JSON.stringify(value);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function texte(res, code, value) {
  res.writeHead(code, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(value),
    'Cache-Control': 'no-store'
  });
  res.end(value);
}

function sur(res, statut, corps, type) {
  res.writeHead(statut, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(corps),
    'Cache-Control': 'no-cache'
  });
  res.end(corps);
}

// Résout un chemin demandé sous ROOT, en refusant toute remontée.
function fichier(rel) {
  if (!Fs || !Path) return null;
  var propre = String(rel || '').replace(/\\/g, '/');
  if (propre.indexOf('\0') >= 0) return null;
  var morceaux = propre.split('/');
  for (var i = 0; i < morceaux.length; i++) {
    if (morceaux[i].charAt(0) === '.') return null;
  }
  var plein = Path.join(ROOT, propre);
  var racine = Path.resolve(ROOT) + '/';
  var cible = Path.resolve(plein);
  if (cible + '/' === racine) cible = cible + '/' + 'index.html';
  if (cible.indexOf(racine) !== 0 && cible !== Path.resolve(ROOT)) return null;
  return cible;
}

function sertFichier(req, res, rel) {
  var cible = fichier(rel);
  if (!cible) { texte(res, 403, 'chemin interdit'); return; }
  Fs.stat(cible, function (err, st) {
    if (err || !st.isFile()) {
      if (!Path.extname(cible)) {
        return sertFichier(req, res, String(rel).replace(/\/?$/, '/') + 'index.html');
      }
      texte(res, 404, 'fichier absent: ' + rel);
      return;
    }
    var ext = String(Path.extname(cible)).toLowerCase();
    var type = MIME[ext] || 'application/octet-stream';
    // Les bundles portent un nom hache : une revalidation suffit. Le document
    // d'entree, lui, ne doit jamais etre resserti depuis un cache, sinon la
    // tuile peut ouvrir un index.html qui reference un build disparu.
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': st.size,
      'Cache-Control': (ext === '.html' || ext === '.htm') ? 'no-store' : 'no-cache'
    });
    if (req.method === 'HEAD') { res.end(); return; }
    Fs.createReadStream(cible).on('error', function () {
      try { res.end(); } catch (e) {}
    }).pipe(res);
  });
}

// Proxy de plages pour la sonde conteneur de l'application.
// L'application est servie en http://127.0.0.1:8880 : un fetch direct vers un
// hébergeur sans en-tête CORS échoue. Cette route reste sur la boucle locale et
// ne relaie que des plages bornées vers des hôtes https publics connus.
function hoteInterdit(hostname) {
  var h = String(hostname || '').toLowerCase();
  if (h.charAt(0) === '[' && h.charAt(h.length - 1) === ']') h = h.slice(1, -1);
  if (!h) return true;
  if (h === 'localhost' || h.slice(-10) === '.localhost') return true;
  if (h.indexOf(':') >= 0) {
    // IPv6 : n'accepter que l'unicast global (2000::/3) ; refuse boucle
    // locale, non specifie, mapped IPv4, lien local, unique local, multicast.
    return !/^[23][0-9a-f]{0,3}:/i.test(h);
  }
  if (h.indexOf('.') < 0) return true;
  if (/\.(local|internal|lan|home\.arpa|localdomain)$/i.test(h)) return true;
  var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    var a = +m[1], b = +m[2], c = +m[3], d = +m[4];
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19 || b === 51)) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true;
    return false;
  }
  return false;
}

function proxyPlage(req, res) {
  if (!Https) { json(res, 500, { ok: false, error: 'https indisponible' }); return; }
  var q = String(req.url || '');
  var mu = /[?&]u=([^&]*)/.exec(q);
  var mo = /[?&]o=([^&]*)/.exec(q);
  var mn = /[?&]n=([^&]*)/.exec(q);
  var url = mu ? decodeURIComponent(mu[1]) : '';
  var offset = mo ? Math.max(0, Math.floor(Number(decodeURIComponent(mo[1])))) : 0;
  var taille = mn ? Math.floor(Number(decodeURIComponent(mn[1]))) : 65536;
  if (!/^https:\/\//i.test(url)) { json(res, 400, { ok: false, error: 'url' }); return; }
  if (!Number.isFinite(offset)) offset = 0;
  if (!Number.isFinite(taille) || taille <= 0) taille = 65536;
  if (taille > 4 * 1024 * 1024) taille = 4 * 1024 * 1024;
  var cible;
  try { cible = new URL(url); } catch (e) { json(res, 400, { ok: false, error: 'url' }); return; }
  if (hoteInterdit(cible.hostname)) { json(res, 403, { ok: false, error: 'hote interdit' }); return; }
  var fin = offset + taille - 1;
  var essais = 0;
  function suivre(u) {
    essais += 1;
    if (essais > 6) { texte(res, 502, 'trop de redirections'); return; }
    var requete;
    try {
      requete = Https.request(u, {
        method: 'GET',
        headers: {
          'Range': 'bytes=' + offset + '-' + fin,
          'Accept-Encoding': 'identity',
          'User-Agent': 'nuvio-svc/4'
        },
        timeout: 20000
      }, function (rep) {
        var code = Number(rep.statusCode || 0);
        if (code >= 300 && code < 400 && rep.headers && rep.headers.location) {
          var suite;
          try { suite = new URL(rep.headers.location, u); } catch (e) { texte(res, 502, 'redirection invalide'); return; }
          if (!/^https:/i.test(suite.href) || hoteInterdit(suite.hostname)) { texte(res, 403, 'redirection interdite'); return; }
          rep.resume();
          suivre(suite.href);
          return;
        }
        if (code >= 400) { rep.resume(); texte(res, 502, 'amont ' + code); return; }
        var entetes = {
          'Content-Type': rep.headers['content-type'] || 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store'
        };
        if (rep.headers['content-range']) entetes['Content-Range'] = rep.headers['content-range'];
        if (rep.headers['content-length']) entetes['Content-Length'] = rep.headers['content-length'];
        res.writeHead(code === 206 ? 206 : 200, entetes);
        rep.pipe(res);
      });
      requete.on('timeout', function () { try { requete.destroy(new Error('timeout')); } catch (e) {} });
      requete.on('error', function (e) { try { texte(res, 502, 'amont: ' + ((e && e.message) || 'erreur')); } catch (e2) {} });
      requete.end();
    } catch (e) { texte(res, 500, 'proxy: ' + ((e && e.message) || 'erreur')); }
  }
  log({ stage: 'range', host: cible.hostname, offset: offset, taille: taille });
  suivre(url);
}

// --- v6 : exploration en lecture seule (aucune écriture) -------------------
function absolu(req) {
  var m = /[?&]p=([^&]*)/.exec(String(req.url || ''));
  var p = '';
  try { p = m ? decodeURIComponent(m[1]) : ''; } catch (e) { p = ''; }
  if (!p || p.charAt(0) !== '/' || p.indexOf('\0') >= 0) return null;
  return Path ? Path.resolve(p) : p;
}
function param(req, nom, defaut) {
  var m = new RegExp('[?&]' + nom + '=([^&]*)').exec(String(req.url || ''));
  if (!m) return defaut;
  try { return decodeURIComponent(m[1]); } catch (e) { return defaut; }
}
function routeLs(req, res) {
  var p = absolu(req);
  if (!p || !Fs) { json(res, 400, { ok: false, error: 'chemin absolu requis' }); return; }
  try {
    var noms = Fs.readdirSync(p);
    var out = [];
    for (var i = 0; i < noms.length && i < 2000; i++) {
      var e = { n: noms[i] };
      try {
        var st = Fs.lstatSync(Path.join(p, noms[i]));
        e.t = st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : st.isFile() ? 'f' : 'o';
        e.s = st.size; e.m = (st.mode & 4095).toString(8); e.u = st.uid;
        if (e.t === 'l') { try { e.to = Fs.readlinkSync(Path.join(p, noms[i])); } catch (x) {} }
      } catch (x) { e.err = String(x && x.code || x); }
      out.push(e);
    }
    json(res, 200, { ok: true, path: p, uid: uid(), n: noms.length, entries: out });
  } catch (e) {
    json(res, 200, { ok: false, path: p, uid: uid(), error: String((e && e.code) || (e && e.message) || e) });
  }
}
function routeStrings(req, res) {
  var p = absolu(req);
  if (!p || !Fs) { json(res, 400, { ok: false, error: 'chemin absolu requis' }); return; }
  var motif = param(req, 'm', '');
  var re = null;
  try { re = motif ? new RegExp(motif, 'i') : null; } catch (e) { json(res, 400, { ok: false, error: 'motif' }); return; }
  var off = Math.max(0, Number(param(req, 'o', '0')) || 0);
  var lim = Math.min(Math.max(1, Number(param(req, 'n', '8388608')) || 8388608), 64 * 1024 * 1024);
  var min = Math.max(3, Math.min(64, Number(param(req, 'l', '5')) || 5));
  var max = Math.min(Number(param(req, 'x', '3000')) || 3000, 20000);
  var fd = null;
  try {
    var st = Fs.statSync(p);
    fd = Fs.openSync(p, 'r');
    var buf = Buffer.alloc(65536), pos = off, fin = Math.min(st.size, off + lim);
    var cur = '', vus = {}, out = [];
    while (pos < fin && out.length < max) {
      var n = Fs.readSync(fd, buf, 0, Math.min(buf.length, fin - pos), pos);
      if (n <= 0) break;
      for (var i = 0; i < n; i++) {
        var c = buf[i];
        if (c >= 32 && c < 127) { cur += String.fromCharCode(c); continue; }
        if (cur.length >= min && (!re || re.test(cur)) && !vus[cur]) { vus[cur] = 1; out.push(cur.slice(0, 400)); if (out.length >= max) break; }
        cur = '';
      }
      pos += n;
    }
    if (cur.length >= min && (!re || re.test(cur)) && !vus[cur] && out.length < max) out.push(cur.slice(0, 400));
    json(res, 200, { ok: true, path: p, size: st.size, from: off, to: pos, done: pos >= st.size, count: out.length, strings: out });
  } catch (e) {
    json(res, 200, { ok: false, path: p, uid: uid(), error: String((e && e.code) || (e && e.message) || e) });
  } finally {
    if (fd !== null) { try { Fs.closeSync(fd); } catch (e) {} }
  }
}
function routeDf(req, res) {
  var p = absolu(req) || '/APPS';
  try {
    if (typeof Fs.statfsSync !== 'function') { json(res, 200, { ok: false, error: 'statfs indisponible' }); return; }
    var s = Fs.statfsSync(p);
    json(res, 200, { ok: true, path: p, bsize: s.bsize, blocks: s.blocks, bfree: s.bfree, bavail: s.bavail,
      totalMo: Math.round(s.blocks * s.bsize / 1048576), libreMo: Math.round(s.bavail * s.bsize / 1048576) });
  } catch (e) { json(res, 200, { ok: false, path: p, error: String((e && e.code) || (e && e.message) || e) }); }
}

// --- Sonde 3D (lecture seule) -------------------------------------------
var TVINFO_NODE = '/APPS/pkgs/tv.vidaa.jsservice.basic/CHA/services/tvinfo/build/Release/tvinfo.node';
var CLES_3D = [
  ['int', 'kilby.sl2.i32.video.brightness'],            // témoin : lisible par tvinfo
  ['int', 'kilby.sl2.i32.video.3d.supported'],
  ['int', 'kilby.sl2.i32.video.3d.mode.exist'],
  ['int', 'kilby.sl2.i32.video.enum.3d.mode'],
  ['int', 'kilby.sl2.i32.video.format.3d'],
  ['int', 'kilby.sl2.i32.video.allm.mode.enable'],
  ['int', 'kilby.sl2.i32.video.info.main.available'],
  ['string', 'kilby.sl2.str.video.format.info'],
  ['string', 'kilby.sl2.str.servicemode.videoinfo.3dformat'],
  ['string', 'kilby.sl2.str.servicemode.videoinfo.source']
];
var CLE_MODE = 'kilby.sl2.i32.video.enum.3d.mode';
var CLE_VIDEO = 'kilby.sl2.i32.video.info.main.available';
var CLE_APPLI = 'kilby.sl2.str.source.app.status';
CLES_3D.push(['string', CLE_APPLI]);
// Mode demandé : variable dédiée, ou décimale de la durée (x.2, x.3 ; x.4, x.5
// = les mêmes avec attente ; x.9 = couper)
// quand la sonde est lancée par une v7 encore en mémoire, qui ne passe que la durée.
function modeDemande() {
  var m = process.env.NUVIO_3D_MODE;
  if (m === '0' || m === '2' || m === '3') return Number(m);
  var d = Math.round((Number(process.env.NUVIO_SONDE3D_S) % 1) * 10);
  return d === 2 || d === 4 ? 2 : d === 3 || d === 5 ? 3 : d === 9 ? 0 : null;
}
function attenteDemandee() {
  if (process.env.NUVIO_3D_MODE !== undefined) return process.env.NUVIO_3D_ATTENTE === '1';
  var d = Math.round((Number(process.env.NUVIO_SONDE3D_S) % 1) * 10);
  return d === 4 || d === 5;
}
function dureeSonde(sec, mode) { return Math.min(Math.max(Number(sec) || 10, 5), mode ? 18000 : 1800) * 1000; }
function sonde3d() {
  var mode = modeDemande();
  var duree = dureeSonde(process.env.NUVIO_SONDE3D_S, mode);
  var natif = null, fini = false, pose = false;
  function dit(o) { o.t = Date.now(); try { process.stdout.write(JSON.stringify(o) + '\n'); } catch (e) {} }
  function lit(type, cle) {
    try { var v = JSON.parse(natif.get(type, cle))[cle]; return v === undefined ? null : v; }
    catch (e) { return 'ERR ' + String((e && e.message) || e).slice(0, 80); }
  }
  function ecritMode(n) {
    if (n !== 0 && n !== 2 && n !== 3) return;
    var r; try { r = natif.set('int', CLE_MODE, String(n)); } catch (e) { r = 'ERR ' + String((e && e.message) || e).slice(0, 80); }
    dit({ ecrit: n, retour: r });
  }
  function sort(code) {
    if (fini) return; fini = true;
    if (pose) { pose = false; ecritMode(0); }
    setTimeout(function () {
      if (natif && mode !== null) dit({ modeFinal: lit('int', CLE_MODE) });
      try { if (natif) natif.destroyBizProxy(); } catch (e) {}
      setTimeout(function () { process.exit(code); }, 200);
    }, mode === null ? 0 : 500);
  }
  process.on('SIGTERM', function () { sort(0); });
  process.on('uncaughtException', function (e) { dit({ erreur: String((e && e.message) || e) }); sort(1); });
  setTimeout(function () { dit({ etape: 'fin' }); sort(0); }, duree);
  var vu = '';
  function releve() {
    var v = {};
    CLES_3D.forEach(function (c) { v[c[1]] = lit(c[0], c[1]); });
    var s = JSON.stringify(v);
    if (s !== vu) { vu = s; dit({ valeurs: v }); }
    return v;
  }
  function appli(v) {
    try { var a = JSON.parse(v[CLE_APPLI]); return a && a.appId ? a.appId + '/' + a.appStatus : null; } catch (e) { return null; }
  }
  function boucleLecture() { if (fini) return; releve(); setTimeout(boucleLecture, 2000); }
  function attendVideo() {
    var t0 = Date.now(), libre = false, suite = 0;
    dit({ etape: 'attente de la prochaine video' });
    (function tour() {
      if (fini) return;
      var v = releve();
      if (v[CLE_VIDEO] !== 1) { libre = true; suite = 0; }
      else if (libre && ++suite >= 4) { dit({ etape: 'video demarree' }); demarreMode(true); return; }
      if (Date.now() - t0 > 180000) { dit({ refus: 'aucune nouvelle video' }); sort(0); return; }
      setTimeout(tour, 1000);
    }());
  }
  function demarreMode(attendue) {
    var v = releve(), depart = appli(v);
    if (mode === 0) { ecritMode(0); sort(0); return; }
    if (v['kilby.sl2.i32.video.3d.supported'] !== 1 || v['kilby.sl2.i32.video.3d.mode.exist'] !== 1) {
      dit({ refus: '3D non disponible' }); sort(0); return;
    }
    if (v[CLE_VIDEO] !== 1) { dit({ refus: 'aucune video en lecture' }); sort(0); return; }
    if (!depart && !attendue) { dit({ refus: 'appli ouverte inconnue' }); sort(0); return; }
    pose = true; ecritMode(mode);
    var t0 = Date.now(), confirme = false, sansVideo = 0, autreAppli = 0;
    (function garde() {
      if (fini) return;
      setTimeout(function () {
        if (fini) return;
        var w = releve(), m = w[CLE_MODE];
        if (m === mode && !confirme) { confirme = true; dit({ etape: '3D active', mode: m }); }
        if (confirme && m === 0) { pose = false; dit({ etape: '3D coupee ailleurs' }); sort(0); return; }
        if (!confirme && Date.now() - t0 > 4000) { dit({ refus: 'mode non pris', lu: m }); sort(0); return; }
        sansVideo = w[CLE_VIDEO] === 1 ? 0 : sansVideo + 1;
        autreAppli = appli(w) === depart ? 0 : autreAppli + 1;
        if (autreAppli >= 2) { dit({ etape: 'appli changee' }); sort(0); return; }
        if (sansVideo >= 4) { dit({ etape: 'video arretee' }); sort(0); return; }
        garde();
      }, 1000);
    }());
  }
  try {
    natif = require(process.env.NUVIO_SONDE3D_NODE || TVINFO_NODE);
    dit({ etape: 'module charge', version: SERVICE_VERSION, mode: mode });
    natif.startBizListener(function () {});
    natif.init(CLES_3D.map(function (c) { return c[1] + (c[1] === CLE_MODE && mode !== null ? '/rw' : '/r'); }), function (err) {
      if (err) { dit({ erreur: 'init: ' + String((err && err.message) || err) }); sort(1); return; }
      dit({ etape: 'init ok' });
      if (mode === null) boucleLecture(); else if (mode && attenteDemandee()) attendVideo(); else demarreMode();
    });
  } catch (e) { dit({ erreur: String((e && e.message) || e) }); sort(1); }
}
var S3D = { enfant: null, lignes: [], debut: 0, code: null, mode: null };
function note3d(x) { if (S3D.lignes.length < 400) S3D.lignes.push(String(x).slice(0, 3000)); }
function arrete3d() {
  var c = S3D.enfant;
  if (!c) return false;
  try { c.kill('SIGTERM'); } catch (e) {}
  setTimeout(function () { if (S3D.enfant === c) { try { c.kill('SIGKILL'); } catch (e) {} } }, 2000);
  return true;
}
function secours3d(n) {
  if (n > 5) { note3d('coupure de secours abandonnee'); return; }
  setTimeout(function () {
    if (S3D.enfant) return;
    var avant = S3D.lignes.slice(-60);
    try { lance3d(5, 0, n); S3D.lignes = avant.concat('coupure de secours ' + n); } catch (e) {}
  }, n === 1 ? 0 : 1500);
}
function lance3d(sec, mode, essai, attente) {
  essai = essai || 0;
  var env = {};
  for (var k in process.env) env[k] = process.env[k];
  env.NUVIO_SONDE3D = '1';
  env.NUVIO_SONDE3D_S = String(Math.floor(Number(sec)) || 10);
  if (mode === null) delete env.NUVIO_3D_MODE; else env.NUVIO_3D_MODE = String(mode);
  env.NUVIO_3D_ATTENTE = attente ? '1' : '0';
  var c = require('child_process').spawn(process.execPath, ['--max-old-space-size=48', __filename], {
    env: env, cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe']
  });
  S3D.enfant = c; S3D.lignes = []; S3D.debut = Date.now(); S3D.code = null; S3D.mode = mode;
  // sonde figée : arrêt forcé par le parent, 5 s après la durée demandée
  var garde = setTimeout(function () { if (S3D.enfant === c) arrete3d(); }, dureeSonde(env.NUVIO_SONDE3D_S, mode) + 5000);
  var reste = '', fini = false;
  c.stdout.on('data', function (d) {
    reste += String(d);
    var l = reste.split('\n'); reste = l.pop().slice(-4000);
    l.forEach(function (x) { if (x.charAt(0) === '{') note3d(x); });
  });
  c.stderr.on('data', function (d) { note3d('stderr ' + String(d).slice(0, 300)); });
  function termine(code) {
    if (fini) return; fini = true;
    clearTimeout(garde);
    if (S3D.enfant !== c) return;
    S3D.enfant = null; S3D.code = code;
    // la sonde qui tenait la 3D est morte sans la couper : on la coupe
    // (jusqu'à 5 essais espacés, si la coupure échoue elle aussi)
    if (mode !== null && code !== 0) secours3d(mode ? 1 : essai + 1);
  }
  c.on('error', function (e) { note3d('lancement ' + String((e && e.message) || e)); termine('erreur'); });
  c.on('exit', function (code, sig) { termine(code === null ? String(sig) : code); });
  return c.pid || 0;
}
function route3d(req, res, u) {
  if (u === '/3d') {
    json(res, 200, { ok: true, actif: !!S3D.enfant, mode: S3D.enfant ? S3D.mode : null, debut: S3D.debut,
      maintenant: Date.now(), code: S3D.code, lignes: S3D.lignes });
    return;
  }
  if (u === '/3d/arret') { json(res, 200, { ok: true, arrete: arrete3d() }); return; }
  if (u !== '/3d/lance' && u !== '/3d/mode') { texte(res, 404, 'route inconnue: ' + u); return; }
  var mode = null;
  if (u === '/3d/mode') {
    // seules nos pages (même origine) peuvent changer le mode
    var site = req.headers && req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin') { json(res, 403, { ok: false, error: 'origine refusee' }); return; }
    var m = param(req, 'm', '');
    if (m !== '0' && m !== '2' && m !== '3') { json(res, 400, { ok: false, error: 'm = 0, 2 ou 3' }); return; }
    mode = Number(m);
  }
  var sec = param(req, 's', mode ? '18000' : '10');
  function go() {
    try { json(res, 200, { ok: true, pid: lance3d(sec, mode, 0, param(req, 'attente', '') === '1') }); }
    catch (e) { S3D.enfant = null; json(res, 200, { ok: false, error: String((e && e.message) || e) }); }
  }
  if (!S3D.enfant) { go(); return; }
  if (mode === null) { json(res, 200, { ok: false, error: 'sonde deja active' }); return; }
  arrete3d();
  var essais = 0;
  (function attend() {
    if (!S3D.enfant) { go(); return; }
    if (++essais > 40) { json(res, 200, { ok: false, error: 'sonde precedente non arretee' }); return; }
    setTimeout(attend, 100);
  }());
}

// ===== v11 : relais DLNA « Nuvio 3D » ---------------------------------------
// Présente UN film dans l'appli Média du projecteur, sans le copier : le flux
// distant est relayé par morceaux (Range). Le service est le seul intermédiaire.
// Rien ne démarre avant l'appel /3d/film ; le lien amont ne reste qu'en mémoire.
//
// Écart assumé avec la v10 : le serveur applicatif continue d'écouter sur
// 127.0.0.1:8880 (origine de confiance du navigateur). Le relais DLNA, lui,
// écoute sur 0.0.0.0:8881 et n'expose que /desc.xml, /stream et les actions
// SOAP. Rien d'autre n'est joignable depuis le réseau.

var Url = null;
try { Url = require('url'); } catch (e) {}

var DLNA = {
  port: 8881,
  uuid: 'uuid:4e757669-6f33-6403-0000-000000000011',
  ip: '', up: '', titre: 'Nuvio 3D', mime: 'video/x-matroska',
  taille: '', duree: '', resolution: '', bitrate: '', canaux: '', freq: '',
  srv: null, ssdp: null, err: null, depuis: 0, errSSDP: null,
  // Compteurs de diagnostic SSDP : qui nous cherche, et avec quel type.
  udp: 0, recherches: [], notifies: 0,
  // Diagnostic temporaire : adresse d'un collecteur (ex. http://192.0.2.10:8202).
  // Sert a voir depuis l'exterieur ce que Media envoie ; vide = desactive.
  collecteur: ''
};
var MCAST = '239.255.255.250';

function dlnaDit(q, detail) {
  if (!DLNA.collecteur || !Http) return;
  var u = null;
  try { u = Url.parse(DLNA.collecteur); } catch (e) { return; }
  if (!u) return;
  var chemin = '/evt?q=' + encodeURIComponent(q) + '&d=' + encodeURIComponent(String(detail || '').slice(0, 300));
  try {
    var rq = Http.get({ host: u.hostname, port: u.port || 80, path: chemin, timeout: 3000 }, function (rp) { rp.resume(); });
    rq.on('error', function () {});
    rq.on('timeout', function () { try { rq.destroy(); } catch (e) {} });
  } catch (e) {}
}
// Icone minimale (PNG 1x1) : MiniDLNA en sert, et Media peut abandonner un
// serveur dont l'icone repond 404.
var DLNA_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
var DLNA_FEATURES = 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000';

function dlnaIp() {
  if (DLNA.ip) return DLNA.ip;
  var ip = '';
  try {
    var ifs = Os ? Os.networkInterfaces() : {};
    Object.keys(ifs).forEach(function (n) {
      if (ip) return;
      (ifs[n] || []).forEach(function (a) {
        if (!ip && a && !a.internal && (a.family === 'IPv4' || a.family === 4)) ip = a.address;
      });
    });
  } catch (e) {}
  DLNA.ip = ip || '127.0.0.1';
  return DLNA.ip;
}

// Le pare-feu du projecteur filtre les ports entrants : on lie le relais sur
// 0.0.0.0:8881 mais il n'est joignable QUE depuis le projecteur lui-meme (le
// trafic vers sa propre adresse ne quitte pas la machine). L'URL annoncee en
// SSDP porte donc l'adresse LAN : Media n'accepte pas une LOCATION 127.0.0.1,
// il l'a prouve le 13/12 (description demandee, puis rien).
function dlnaBase() { return 'http://127.0.0.1:' + DLNA.port; }
function dlnaLocation() { return dlnaBase() + '/desc.xml'; }
function dlnaRes() { return dlnaBase() + '/stream'; }

function xesc(t) {
  return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

var DLNA_DESC = '<?xml version="1.0"?>\n'
  + '<root xmlns="urn:schemas-upnp-org:device-1-0"><specVersion><major>1</major><minor>0</minor></specVersion><device>'
  + '<deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType>'
  + '<friendlyName>Nuvio 3D</friendlyName>'
  + '<manufacturer>Justin Maggard</manufacturer>'
  + '<manufacturerURL>http://www.netgear.com/</manufacturerURL>'
  + '<modelDescription>MiniDLNA on Alpine Linux</modelDescription>'
  + '<modelName>Windows Media Connect compatible (MiniDLNA)</modelName>'
  + '<modelNumber>1.3.3</modelNumber>'
  + '<modelURL>https://www.alpinelinux.org</modelURL>'
  + '<serialNumber>00000000</serialNumber>'
  + '<UDN>%UDN%</UDN>'
  + '<dlna:X_DLNADOC xmlns:dlna="urn:schemas-dlna-org:device-1-0">DMS-1.50</dlna:X_DLNADOC>'
  + '<presentationURL>/</presentationURL>'
  + '<iconList>'
  + '<icon><mimetype>image/png</mimetype><width>48</width><height>48</height><depth>24</depth><url>/icons/sm.png</url></icon>'
  + '<icon><mimetype>image/png</mimetype><width>120</width><height>120</height><depth>24</depth><url>/icons/lrg.png</url></icon>'
  + '<icon><mimetype>image/jpeg</mimetype><width>48</width><height>48</height><depth>24</depth><url>/icons/sm.jpg</url></icon>'
  + '<icon><mimetype>image/jpeg</mimetype><width>120</width><height>120</height><depth>24</depth><url>/icons/lrg.jpg</url></icon>'
  + '</iconList>'
  + '<serviceList>'
  + '<service><serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType>'
  + '<serviceId>urn:upnp-org:serviceId:ContentDirectory</serviceId>'
  + '<controlURL>/ctl/ContentDir</controlURL><eventSubURL>/evt/ContentDir</eventSubURL>'
  + '<SCPDURL>/ContentDir.xml</SCPDURL></service>'
  + '<service><serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>'
  + '<serviceId>urn:upnp-org:serviceId:ConnectionManager</serviceId>'
  + '<controlURL>/ctl/ConnectionMgr</controlURL><eventSubURL>/evt/ConnectionMgr</eventSubURL>'
  + '<SCPDURL>/ConnectionMgr.xml</SCPDURL></service>'
  + '<service><serviceType>urn:microsoft.com:service:X_MS_MediaReceiverRegistrar:1</serviceType>'
  + '<serviceId>urn:microsoft.com:serviceId:X_MS_MediaReceiverRegistrar</serviceId>'
  + '<controlURL>/ctl/X_MS_MediaReceiverRegistrar</controlURL>'
  + '<eventSubURL>/evt/X_MS_MediaReceiverRegistrar</eventSubURL>'
  + '<SCPDURL>/X_MS_MediaReceiverRegistrar.xml</SCPDURL></service>'
  + '</serviceList></device></root>';

// Copie exacte de la description servie par MiniDLNA, que Media accepte.
var DLNA_CD_SCPD = '<?xml version="1.0"?>\n'
  + '<scpd xmlns="urn:schemas-upnp-org:service-1-0"><specVersion><major>1</major><minor>0</minor></specVersion><actionList><action><name>GetSearchCapabilities</name><argumentList><argument><name>SearchCaps</name><direction>out</direction><relatedStateVariable>SearchCapabilities</relatedStateVariable></argument></argumentList></action><action><name>GetSortCapabilities</name><argumentList><argument><name>SortCaps</name><direction>out</direction><relatedStateVariable>SortCapabilities</relatedStateVariable></argument></argumentList></action><action><name>GetSystemUpdateID</name><argumentList><argument><name>Id</name><direction>out</direction><relatedStateVariable>SystemUpdateID</relatedStateVariable></argument></argumentList></action><action><name>Browse</name><argumentList><argument><name>ObjectID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ObjectID</relatedStateVariable></argument><argument><name>BrowseFlag</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_BrowseFlag</relatedStateVariable></argument><argument><name>Filter</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Filter</relatedStateVariable></argument><argument><name>StartingIndex</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Index</relatedStateVariable></argument><argument><name>RequestedCount</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>SortCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SortCriteria</relatedStateVariable></argument><argument><name>Result</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Result</relatedStateVariable></argument><argument><name>NumberReturned</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>TotalMatches</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>UpdateID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_UpdateID</relatedStateVariable></argument></argumentList></action><action><name>Search</name><argumentList><argument><name>ContainerID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ObjectID</relatedStateVariable></argument><argument><name>SearchCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SearchCriteria</relatedStateVariable></argument><argument><name>Filter</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Filter</relatedStateVariable></argument><argument><name>StartingIndex</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Index</relatedStateVariable></argument><argument><name>RequestedCount</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>SortCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SortCriteria</relatedStateVariable></argument><argument><name>Result</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Result</relatedStateVariable></argument><argument><name>NumberReturned</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>TotalMatches</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>UpdateID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_UpdateID</relatedStateVariable></argument></argumentList></action><action><name>UpdateObject</name><argumentList><argument><name>ObjectID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ObjectID</relatedStateVariable></argument><argument><name>CurrentTagValue</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_TagValueList</relatedStateVariable></argument><argument><name>NewTagValue</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_TagValueList</relatedStateVariable></argument></argumentList></action></actionList><serviceStateTable><stateVariable sendEvents="yes"><name>TransferIDs</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_ObjectID</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Result</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_SearchCriteria</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_BrowseFlag</name><dataType>string</dataType><allowedValueList><allowedValue>BrowseMetadata</allowedValue><allowedValue>BrowseDirectChildren</allowedValue></allowedValueList></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Filter</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_SortCriteria</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Index</name><dataType>ui4</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Count</name><dataType>ui4</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_UpdateID</name><dataType>ui4</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_TagValueList</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>SearchCapabilities</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>SortCapabilities</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="yes"><name>SystemUpdateID</name><dataType>ui4</dataType></stateVariable></serviceStateTable></scpd>';


// Copie exacte de la description servie par MiniDLNA, que Media accepte.
var DLNA_CM_SCPD = '<?xml version="1.0"?>\n'
  + '<scpd xmlns="urn:schemas-upnp-org:service-1-0"><specVersion><major>1</major><minor>0</minor></specVersion><actionList><action><name>GetProtocolInfo</name><argumentList><argument><name>Source</name><direction>out</direction><relatedStateVariable>SourceProtocolInfo</relatedStateVariable></argument><argument><name>Sink</name><direction>out</direction><relatedStateVariable>SinkProtocolInfo</relatedStateVariable></argument></argumentList></action><action><name>GetCurrentConnectionIDs</name><argumentList><argument><name>ConnectionIDs</name><direction>out</direction><relatedStateVariable>CurrentConnectionIDs</relatedStateVariable></argument></argumentList></action><action><name>GetCurrentConnectionInfo</name><argumentList><argument><name>ConnectionID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ConnectionID</relatedStateVariable></argument><argument><name>RcsID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_RcsID</relatedStateVariable></argument><argument><name>AVTransportID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_AVTransportID</relatedStateVariable></argument><argument><name>ProtocolInfo</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ProtocolInfo</relatedStateVariable></argument><argument><name>PeerConnectionManager</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ConnectionManager</relatedStateVariable></argument><argument><name>PeerConnectionID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ConnectionID</relatedStateVariable></argument><argument><name>Direction</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Direction</relatedStateVariable></argument><argument><name>Status</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ConnectionStatus</relatedStateVariable></argument></argumentList></action></actionList><serviceStateTable><stateVariable sendEvents="yes"><name>SourceProtocolInfo</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="yes"><name>SinkProtocolInfo</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="yes"><name>CurrentConnectionIDs</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_ConnectionStatus</name><dataType>string</dataType><allowedValueList><allowedValue>OK</allowedValue><allowedValue>ContentFormatMismatch</allowedValue><allowedValue>InsufficientBandwidth</allowedValue><allowedValue>UnreliableChannel</allowedValue><allowedValue>Unknown</allowedValue></allowedValueList></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_ConnectionManager</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Direction</name><dataType>string</dataType><allowedValueList><allowedValue>Input</allowedValue><allowedValue>Output</allowedValue></allowedValueList></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_ProtocolInfo</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_ConnectionID</name><dataType>i4</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_AVTransportID</name><dataType>i4</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_RcsID</name><dataType>i4</dataType></stateVariable></serviceStateTable></scpd>';


// Copie exacte de la description servie par MiniDLNA, que Media accepte.
var DLNA_MR_SCPD = '<?xml version="1.0"?>\n'
  + '<scpd xmlns="urn:schemas-upnp-org:service-1-0"><specVersion><major>1</major><minor>0</minor></specVersion><actionList><action><name>IsAuthorized</name><argumentList><argument><name>DeviceID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_DeviceID</relatedStateVariable></argument><argument><name>Result</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Result</relatedStateVariable></argument></argumentList></action><action><name>IsValidated</name><argumentList><argument><name>DeviceID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_DeviceID</relatedStateVariable></argument><argument><name>Result</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Result</relatedStateVariable></argument></argumentList></action><action><name>RegisterDevice</name><argumentList><argument><name>RegistrationReqMsg</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_RegistrationReqMsg</relatedStateVariable></argument><argument><name>RegistrationRespMsg</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_RegistrationRespMsg</relatedStateVariable></argument></argumentList></action></actionList><serviceStateTable><stateVariable sendEvents="no"><name>A_ARG_TYPE_DeviceID</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_RegistrationReqMsg</name><dataType>bin.base64</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_RegistrationRespMsg</name><dataType>bin.base64</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Result</name><dataType>int</dataType></stateVariable><stateVariable sendEvents="yes"><name>AuthorizationDeniedUpdateID</name><dataType>ui4</dataType></stateVariable><stateVariable sendEvents="yes"><name>AuthorizationGrantedUpdateID</name><dataType>ui4</dataType></stateVariable><stateVariable sendEvents="yes"><name>ValidationRevokedUpdateID</name><dataType>ui4</dataType></stateVariable><stateVariable sendEvents="yes"><name>ValidationSucceededUpdateID</name><dataType>ui4</dataType></stateVariable></serviceStateTable></scpd>';


function dlnaDidlItem() {
  var attrs = 'protocolInfo="http-get:*:' + DLNA.mime + ':*"';
  if (DLNA.taille) attrs += ' size="' + DLNA.taille + '"';
  if (DLNA.duree) attrs += ' duration="' + DLNA.duree + '"';
  if (DLNA.resolution) attrs += ' resolution="' + DLNA.resolution + '"';
  if (DLNA.bitrate) attrs += ' bitrate="' + DLNA.bitrate + '"';
  if (DLNA.canaux) attrs += ' nrAudioChannels="' + DLNA.canaux + '"';
  if (DLNA.freq) attrs += ' sampleFrequency="' + DLNA.freq + '"';
  return '<item id="1" parentID="0" restricted="1">'
    + '<dc:title>' + xesc(DLNA.titre) + '</dc:title>'
    + '<upnp:class>object.item.videoItem</upnp:class>'
    + '<res ' + attrs + '>' + xesc(dlnaRes()) + '</res></item>';
}

function dlnaDidlContainer() {
  return '<container id="0" parentID="-1" restricted="1" childCount="1">'
    + '<dc:title>Nuvio 3D</dc:title>'
    + '<upnp:class>object.container.storageFolder</upnp:class></container>';
}

var DIDL_HEAD = '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" '
  + 'xmlns:dc="http://purl.org/dc/elements/1.1/" '
  + 'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" '
  + 'xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/">';

function dlnaEnveloppe(inner) {
  return '<?xml version="1.0"?>'
    + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
    + 's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
    + inner + '</s:Body></s:Envelope>';
}

function dlnaValeur(body, tag) {
  var m = new RegExp('<(?:\\w+:)?' + tag + '>([\\s\\S]*?)</(?:\\w+:)?' + tag + '>').exec(body);
  return m ? m[1] : '';
}

function dlnaSoapContentDir(body) {
  var ns = 'xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1"';
  if (body.indexOf('GetSystemUpdateID') >= 0) {
    return dlnaEnveloppe('<u:GetSystemUpdateIDResponse ' + ns + '><Id>1</Id></u:GetSystemUpdateIDResponse>');
  }
  if (body.indexOf('GetSortCapabilities') >= 0) {
    return dlnaEnveloppe('<u:GetSortCapabilitiesResponse ' + ns + '><SortCaps></SortCaps></u:GetSortCapabilitiesResponse>');
  }
  if (body.indexOf('GetSearchCapabilities') >= 0) {
    return dlnaEnveloppe('<u:GetSearchCapabilitiesResponse ' + ns + '><SearchCaps></SearchCaps></u:GetSearchCapabilitiesResponse>');
  }
  var obj = dlnaValeur(body, 'ObjectID').trim() || '0';
  var flag = dlnaValeur(body, 'BrowseFlag').trim() || 'BrowseDirectChildren';
  var didl, n, tot;
  if (flag === 'BrowseMetadata') {
    if (obj === '1') { didl = dlnaDidlItem(); n = 1; tot = 1; }
    else { didl = dlnaDidlContainer(); n = 1; tot = 1; }
  } else {
    if (obj === '0') { didl = dlnaDidlItem(); n = 1; tot = 1; }
    else { didl = ''; n = 0; tot = 0; }
  }
  var result = DIDL_HEAD + didl + '</DIDL-Lite>';
  return dlnaEnveloppe('<u:BrowseResponse ' + ns + '>'
    + '<Result>' + xesc(result) + '</Result>'
    + '<NumberReturned>' + n + '</NumberReturned>'
    + '<TotalMatches>' + tot + '</TotalMatches>'
    + '<UpdateID>1</UpdateID></u:BrowseResponse>');
}

function dlnaSoapProtocolInfo() {
  return dlnaEnveloppe('<u:GetProtocolInfoResponse xmlns:u="urn:schemas-upnp-org:service:ConnectionManager:1">'
    + '<Source>http-get:*:' + DLNA.mime + ':*</Source><Sink></Sink>'
    + '</u:GetProtocolInfoResponse>');
}

function dlnaSoapMr(body) {
  var act = 'IsAuthorized', extra = '<Result>1</Result>';
  if (body.indexOf('IsValidated') >= 0) { act = 'IsValidated'; }
  else if (body.indexOf('RegisterDevice') >= 0) { act = 'RegisterDevice'; extra = '<RegistrationRespMsg></RegistrationRespMsg>'; }
  return dlnaEnveloppe('<u:' + act + 'Response xmlns:u="urn:microsoft.com:service:X_MS_MediaReceiverRegistrar:1">'
    + extra + '</u:' + act + 'Response>');
}

// --- SSDP ------------------------------------------------------------------
var DLNA_TYPES = ['upnp:rootdevice', 'urn:schemas-upnp-org:device:MediaServer:1',
  'urn:schemas-upnp-org:service:ContentDirectory:1',
  'urn:schemas-upnp-org:service:ConnectionManager:1'];

function dlnaUsn(t) { return t === DLNA.uuid ? DLNA.uuid : (DLNA.uuid + '::' + t); }

function dlnaNotify(kind) {
  if (!DLNA.ssdp) return;
  var entetes = DLNA_TYPES.concat([DLNA.uuid]);
  for (var i = 0; i < entetes.length; i++) {
    var t = entetes[i];
    var msg = 'NOTIFY * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\n'
      + 'CACHE-CONTROL: max-age=1800\r\nLOCATION: ' + dlnaLocation() + '\r\n'
      + 'SERVER: Linux/1.0 UPnP/1.0 Nuvio3D/1.0\r\n'
      + 'NT: ' + t + '\r\nNTS: ' + kind + '\r\nUSN: ' + dlnaUsn(t) + '\r\n'
      + 'Content-Length: 0\r\n\r\n';
    var buf = Buffer.from(msg, 'utf8');
    try { DLNA.ssdp.send(buf, 0, buf.length, 1900, MCAST); } catch (e) {}
  }
}

function dlnaSsdpStart() {
  if (DLNA.ssdp || !Dgram) return;
  var s = null;
  try { s = Dgram.createSocket({ type: 'udp4', reuseAddr: true }); }
  catch (e) { DLNA.errSSDP = 'creation: ' + String((e && e.message) || e); return; }
  s.on('error', function (e) {
    DLNA.errSSDP = 'ecoute: ' + String((e && e.code) || '') + ' ' + String((e && e.message) || '');
    try { s.close(); } catch (x) {}
    DLNA.ssdp = null;
  });
  s.on('message', function (msg, rinfo) {
    DLNA.udp = (DLNA.udp || 0) + 1;
    var txt = msg.toString('utf8');
    dlnaDit('udp', (rinfo && rinfo.address) + ' ' + txt.replace(/\r\n/g, ' | '));
    if (txt.indexOf('M-SEARCH') !== 0) return;
    var st = '';
    txt.split(/\r\n/).forEach(function (l) {
      if (/^st:/i.test(l)) st = l.slice(3).trim();
    });
    var de = ((rinfo && rinfo.address) || '?') + ':' + ((rinfo && rinfo.port) || '?');
    if (DLNA.recherches.length > 30) DLNA.recherches.shift();
    DLNA.recherches.push({ de: de, st: st, t: Date.now() });
    log({ stage: 'dlna', q: 'm-search', de: de, st: st || '-' });
    if (!st) return;
    var dest = (rinfo && rinfo.address) || MCAST;
    var port = (rinfo && rinfo.port) || 1900;
    var rep = st === 'ssdp:all' ? DLNA_TYPES.concat([DLNA.uuid])
      : (DLNA_TYPES.indexOf(st) >= 0 || st === DLNA.uuid) ? [st] : [];
    rep.forEach(function (t) {
      var r = 'HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\n'
        + 'DATE: ' + new Date().toUTCString() + '\r\nEXT:\r\nLOCATION: ' + dlnaLocation() + '\r\n'
        + 'SERVER: Linux/1.0 UPnP/1.0 Nuvio3D/1.0\r\nST: ' + t + '\r\nUSN: ' + dlnaUsn(t)
        + '\r\nContent-Length: 0\r\n\r\n';
      var b = Buffer.from(r, 'utf8');
      try { s.send(b, 0, b.length, port, dest); DLNA.notifies = (DLNA.notifies || 0) + 1; } catch (e) {}
    });
  });
  s.bind(1900, function () {
    try { s.setMulticastTTL(2); } catch (e) {}
    try {
      if (Os) {
        DLNA.ssdp = s;
        s.addMembership(MCAST, dlnaIp());
        return;
      }
    } catch (e) { DLNA.errSSDP = 'multicast: ' + String((e && e.message) || e); }
    DLNA.ssdp = s;
    try { s.addMembership(MCAST); } catch (e2) { DLNA.errSSDP = 'multicast: ' + String((e2 && e2.message) || e2); }
  });
}

// --- flux ------------------------------------------------------------------
function dlnaOuvre(url, methode, entetes, cb) {
  var u = null;
  try { u = Url.parse(url); } catch (e) { cb(null); return; }
  var mod = u.protocol === 'https:' ? Https : Http;
  if (!mod) { cb(null); return; }
  var opt = { method: methode, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.path, headers: entetes || {} };
  var req;
  try { req = mod.request(opt, function (rep) { cb(rep, req); }); }
  catch (e) { cb(null); return; }
  req.on('error', function () { cb(null); });
  req.setTimeout(30000, function () { try { req.destroy(); } catch (e) {} });
  req.end();
}

function dlnaProbe(cb) {
  var entetes = { 'User-Agent': 'Nuvio3D/1.0 (relais DLNA)', 'Accept': '*/*' };
  dlnaOuvre(DLNA.up, 'HEAD', entetes, function (rep) {
    if (rep) {
      var ct = String(rep.headers['content-type'] || '').split(';')[0].trim();
      var n = rep.headers['content-length'];
      rep.resume();
      if (n) DLNA.taille = String(n);
      if (ct && ct.indexOf('video/') === 0) DLNA.mime = ct;
      if (DLNA.taille) { cb(); return; }
    }
    var e2 = { 'User-Agent': 'Nuvio3D/1.0 (relais DLNA)', 'Range': 'bytes=0-0' };
    dlnaOuvre(DLNA.up, 'GET', e2, function (rep2) {
      if (rep2) {
        var cr = String(rep2.headers['content-range'] || '');
        if (cr.indexOf('/') > 0) DLNA.taille = cr.split('/')[1];
        rep2.resume();
      }
      cb();
    });
  });
}

function dlnaStart() {
  if (DLNA.srv || !Http) return;
  try {
    DLNA.srv = Http.createServer(function (req, res) {
      try { dlnaTraite(req, res); } catch (e) { try { res.writeHead(500); res.end(); } catch (x) {} }
    });
    DLNA.srv.on('error', function (e) {
      DLNA.err = 'http: ' + String((e && e.code) || '') + ' ' + String((e && e.message) || '');
      DLNA.srv = null;
    });
    DLNA.srv.listen(DLNA.port, '0.0.0.0', function () {
      dlnaSsdpStart();
      dlnaNotify('ssdp:alive');
    });
  } catch (e) { DLNA.err = 'demarrage: ' + String((e && e.message) || e); }
}

function dlnaStop() {
  try { dlnaNotify('ssdp:byebye'); } catch (e) {}
  try { if (DLNA.ssdp) DLNA.ssdp.close(); } catch (e) {}
  try { if (DLNA.srv && DLNA.srv.close) DLNA.srv.close(); } catch (e) {}
  DLNA.ssdp = null; DLNA.srv = null;
}

function dlnaTraite(req, res) {
  // Les URL annoncees en SSDP sont prefixees /dlna : on retire ce prefixe pour
  // garder les chemins UPnP habituels (/desc.xml, /ctl/ContentDir, /stream).
  var p = String(req.url || '/').split('?')[0];
  if (p.indexOf('/dlna') === 0) p = p.slice(5) || '/';
  var cli = (req.socket && req.socket.remoteAddress) || '';
  dlnaDit('http', (req.method || '') + ' ' + p);
  if (p === '/' || p === '/desc.xml' || p === '/rootDesc.xml') {
    res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
    res.end(DLNA_DESC.replace('%UDN%', DLNA.uuid));
    log({ stage: 'dlna', q: 'desc', from: cli });
    return;
  }
  if (p === '/ContentDir.xml') { res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' }); res.end(DLNA_CD_SCPD); return; }
  if (p === '/ConnectionMgr.xml') { res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' }); res.end(DLNA_CM_SCPD); return; }
  if (p === '/X_MS_MediaReceiverRegistrar.xml') { res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' }); res.end(DLNA_MR_SCPD); return; }
  if (p === '/stream') { dlnaStream(req, res); return; }
  if (p.indexOf('/icons/') === 0) {
    res.writeHead(200, { 'Content-Type': /\.jpe?g$/i.test(p) ? 'image/jpeg' : 'image/png', 'Content-Length': DLNA_PNG.length });
    res.end(DLNA_PNG);
    return;
  }
  if (req.method === 'POST') {
    var corps = '';
    req.on('data', function (c) { if (corps.length < 200000) corps += c; });
    req.on('end', function () {
      var xml;
      if (p === '/ctl/ContentDir') xml = dlnaSoapContentDir(corps);
      else if (p === '/ctl/ConnectionMgr') xml = dlnaSoapProtocolInfo();
      else if (p === '/ctl/X_MS_MediaReceiverRegistrar') xml = dlnaSoapMr(corps);
      else { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
      res.end(xml);
    });
    return;
  }
  if (req.method === 'SUBSCRIBE') {
    res.writeHead(200, { 'SID': 'uuid:0', 'TIMEOUT': 'Second-1800', 'Content-Length': '0' });
    res.end();
    return;
  }
  res.writeHead(404, { 'Content-Length': '0' });
  res.end();
}

function dlnaStream(req, res) {
  if (!DLNA.up) { res.writeHead(404, { 'Content-Length': '0' }); res.end(); return; }
  var entetes = { 'User-Agent': 'Nuvio3D/1.0 (relais DLNA)', 'Accept': '*/*' };
  var rng = String(req.headers.range || '');
  if (rng) entetes.Range = rng;
  dlnaOuvre(DLNA.up, req.method === 'HEAD' ? 'HEAD' : 'GET', entetes, function (rep) {
    if (!rep) { res.writeHead(502, { 'Content-Length': '0' }); res.end(); return; }
    var code = rep.statusCode || 200;
    var h = {
      'Content-Type': DLNA.mime,
      'Accept-Ranges': 'bytes',
      'EXT': '',
      'transferMode.dlna.org': 'Streaming',
      'realTimeInfo.dlna.org': 'DLNA.ORG_TLAG=*',
      'contentFeatures.dlna.org': DLNA_FEATURES
    };
    if (rep.headers['content-length']) h['Content-Length'] = rep.headers['content-length'];
    if (rep.headers['content-range']) h['Content-Range'] = rep.headers['content-range'];
    var partiel = rng && (rep.headers['content-range'] || code === 206);
    res.writeHead(partiel ? 206 : 200, h);
    log({ stage: 'dlna', q: 'stream', range: rng || '-', code: code, taille: h['Content-Length'] || '?' });
    if (req.method === 'HEAD') { try { rep.destroy(); } catch (e) {} res.end(); return; }
    rep.pipe(res);
    rep.on('error', function () { try { res.end(); } catch (e) {} });
    res.on('close', function () { try { rep.destroy(); } catch (e) {} });
  });
}

function traite(req, res) {
  var u = String(req.url || '/');
  var q = u.indexOf('?');
  if (q >= 0) u = u.slice(0, q);
  // v13 : controle Host puis Origin / Sec-Fetch-Site sur toutes les routes.
  if (!hoteOk(req)) { json(res, 403, { ok: false, error: 'hote refuse' }); return; }
  if (!origineOk(req) || !siteOk(req)) { json(res, 403, { ok: false, error: 'origine refusee' }); return; }
  if (u === '/svc/token') {
    var siteT = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase().trim();
    if (siteT !== 'same-origin') { json(res, 403, { ok: false, error: 'origine refusee' }); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 405, { ok: false, error: 'methode refusee' }); return; }
    json(res, 200, { ok: true, token: SVC_TOKEN });
    return;
  }
  if (!routePublique(u) && !jetonOk(req)) {
    log({ stage: 'auth', r: 'refus', u: u.slice(0, 80) });
    json(res, 401, { ok: false, error: 'jeton requis' });
    return;
  }
  if (u === '/4d' && !(req.method === 'POST' && param(req, 'c', '') === 'nuvio')) {
    // v11 : porte d'import. Extraite en fichiers separes parce que le
    // gestionnaire d'applis VIDAA resout require() depuis /APPS, et non depuis
    // /APPS/pkgs. Le service ne charge que ce que le POST fournit.
    json(res, 200, { ok: true, porte: 'nuvio-svc' });
    return;
  }
  if (u === '/4d' && req.method === 'POST') {
    var siteP = req.headers && req.headers['sec-fetch-site'];
    if (siteP && siteP !== 'same-origin') { json(res, 403, { ok: false, error: 'origine refusee' }); return; }
    if (param(req, 'c', '') !== 'nuvio') { json(res, 400, { ok: false, error: 'confirmation requise: c=nuvio' }); return; }
    var corpsP = '';
    req.on('data', function (c) { if (corpsP.length < 400000) corpsP += c; });
    req.on('end', function () {
      try {
        var corps = JSON.parse(corpsP);
        if (corps && corps.action === 'lit') {
          // Relit un fichier de /APPS/nuvio-app : le service est le seul canal
          // fiable vers le disque (les autres tronquent ou sont filtres).
          json(res, 200, { ok: true, b64: Fs.readFileSync(fichier(corps.f || '') || '', 'base64') });
          return;
        }
        var n = preparerPorte(corps || {}, param(req, 'd', '') === '1');
        json(res, 200, { ok: true, depose: n });
      } catch (e) {
        json(res, 400, { ok: false, error: String((e && e.message) || e) });
      }
    });
    return;
  }
  if (u === '/ping') {
    json(res, 200, {
      ok: true, service: SERVICE_ID, version: SERVICE_VERSION,
      build: SERVICE_BUILD, appKey: 'nuvio', uid: uid(), port: PORT
    });
    return;
  }
  if (u === '/' || u === '') {
    sur(res, 200,
      '<!doctype html><meta charset="utf-8"><title>nuvio-svc</title>'
      + '<body style="background:#0b0d11;color:#e8ecf3;font-family:Arial;padding:40px">'
      + '<h1>nuvio-svc</h1><p>service actif — version ' + SERVICE_VERSION + '</p>'
      + '<p><a style="color:#f0b429" href="/ping">/ping</a> · '
      + '<a style="color:#f0b429" href="' + PREFIX + '">/app/nuvio/</a> · '
      + '<a style="color:#f0b429" href="' + PREFIX + 'go?p=v155">fiche 1.5.5</a></p>'
      + '<p style="color:#8b93a1">Entree stable : <code>' + PREFIX + 'go?p=v155</code></p>',
      'text/html; charset=utf-8');
    return;
  }
  if (u === '/mkdir') {
    var m = /[?&]p=([^&]*)/.exec(String(req.url || ''));
    var demande = m ? decodeURIComponent(m[1]) : '';
    var cible = fichier(demande || '.');
    if (!cible) { json(res, 403, { ok: false, error: 'chemin interdit' }); return; }
    try {
      if (Fs) Fs.mkdirSync(cible, { recursive: true });
      json(res, 200, { ok: true, path: cible });
    } catch (e) {
      json(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
    return;
  }
  if (u === '/ls') { routeLs(req, res); return; }
  if (u === '/strings') { routeStrings(req, res); return; }
  if (u === '/df') { routeDf(req, res); return; }
  if (u === '/sys/net') {
    // v11 : diagnostic réseau, lecture seule. Sert à savoir si le service peut
    // tenir un serveur DLNA (UDP 1900 est un port privilégié, uid 314 ici).
    var siteN = req.headers && req.headers['sec-fetch-site'];
    if (siteN && siteN !== 'same-origin') { json(res, 403, { ok: false, error: 'origine refusee' }); return; }
    if (param(req, 'c', '') !== 'nuvio') { json(res, 400, { ok: false, error: 'confirmation requise: c=nuvio' }); return; }
    var infos = [];
    try {
      var ifs = Os && Os.networkInterfaces ? Os.networkInterfaces() : {};
      Object.keys(ifs).forEach(function (n) {
        (ifs[n] || []).forEach(function (a) {
          if (a && (a.family === 'IPv4' || a.family === 4)) {
            infos.push({ n: n, adresse: a.address, interne: !!a.internal, mac: a.mac });
          }
        });
      });
    } catch (e) { infos = [{ erreur: String((e && e.message) || e) }]; }
    var essais = {};
    var ports = [1900, 1903, 8881];
    var restants = ports.length;
    if (!Dgram) { json(res, 200, { ok: true, uid: uid(), dgram: 'absent', interfaces: infos }); return; }
    function fini() {
      if (--restants > 0) return;
      json(res, 200, { ok: true, uid: uid(), version: SERVICE_VERSION, interfaces: infos, ports: essais });
    }
    ports.forEach(function (port) {
      var s = null;
      try { s = Dgram.createSocket({ type: 'udp4', reuseAddr: true }); }
      catch (e) { essais[port] = 'creation: ' + String((e && e.message) || e); fini(); return; }
      var conclu = false;
      function done(v) { if (conclu) return; conclu = true; essais[port] = v; try { s.close(); } catch (e) {} fini(); }
      s.on('error', function (e) { done('erreur ' + String((e && e.code) || '') + ' ' + String((e && e.message) || '')); });
      try { s.bind(port, '0.0.0.0', function () { done('ok'); }); }
      catch (e) { done('exception ' + String((e && e.message) || e)); }
      setTimeout(function () { done('delai'); }, 1500);
    });
    return;
  }
  if (u === '/sys/restart') {
    // v10 : relance du service (processus phoenix) sans coupure secteur.
    // Boucle locale (le serveur n'écoute que 127.0.0.1) + même origine +
    // confirmation c=nuvio, pour qu'aucune page tierce ne puisse le déclencher.
    var site = req.headers && req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin') { json(res, 403, { ok: false, error: 'origine refusee' }); return; }
    if (param(req, 'c', '') !== 'nuvio') { json(res, 400, { ok: false, error: 'confirmation requise: c=nuvio' }); return; }
    var delai = Math.min(Math.max(Number(param(req, 'ms', '700')) || 700, 100), 5000);
    var pid = -1; try { pid = process.pid; } catch (e) {}
    log({ stage: 'restart', phase: 'demande', uid: uid(), pid: pid, delai: delai });
    json(res, 200, { ok: true, action: 'restart', version: SERVICE_VERSION, pid: pid, delai: delai });
    try { arrete3d(); } catch (e) {}
    setTimeout(function () {
      try { log({ stage: 'restart', phase: 'exit', pid: pid }); } catch (e) {}
      try { process.exit(0); } catch (e) {}
    }, delai);
    return;
  }
  if (false && u === '/3d/film') {
    // v11 : choisit le film présenté par le relais DLNA et démarre le relais.
    // L'adresse amont reste en mémoire, n'est jamais journalisée ni renvoyée.
    var siteF = req.headers && req.headers['sec-fetch-site'];
    if (siteF && siteF !== 'same-origin') { json(res, 403, { ok: false, error: 'origine refusee' }); return; }
    if (param(req, 'c', '') !== 'nuvio') { json(res, 400, { ok: false, error: 'confirmation requise: c=nuvio' }); return; }
    var amont = param(req, 'u', '');
    if (!/^https?:\/\/[^\s]+$/i.test(amont)) { json(res, 400, { ok: false, error: 'u = adresse http(s)' }); return; }
    DLNA.up = amont;
    DLNA.titre = param(req, 't', 'Nuvio 3D').slice(0, 200) || 'Nuvio 3D';
    DLNA.duree = param(req, 'd', '');
    DLNA.resolution = param(req, 'r', '');
    DLNA.taille = '';
    DLNA.mime = /\.mp4(\?|$)/i.test(amont) ? 'video/mp4' : 'video/x-matroska';
    DLNA.depuis = Date.now();
    DLNA.collecteur = param(req, 'e', '') || DLNA.collecteur;
    dlnaStart();
    dlnaProbe(function () {
      log({ stage: 'dlna', q: 'film', port: DLNA.port, taille: DLNA.taille || '?' });
      json(res, 200, { ok: true, titre: DLNA.titre, taille: DLNA.taille, mime: DLNA.mime,
        location: dlnaLocation(), port: DLNA.port, duree: DLNA.duree });
    });
    return;
  }
  if (u === '/3d/dlna') {
    json(res, 200, { ok: true, actif: !!DLNA.srv, ssdp: !!DLNA.ssdp, err: DLNA.err, errSSDP: DLNA.errSSDP,
      ip: dlnaIp(), port: DLNA.port, titre: DLNA.titre, taille: DLNA.taille, mime: DLNA.mime,
      amont: DLNA.up ? 'defini' : '', depuis: DLNA.depuis,
      udp: DLNA.udp, recherches: DLNA.recherches, reponses: DLNA.notifies,
      collecteur: DLNA.collecteur || '' });
    return;
  }
  if (u === '/3d/selftest') {
    // v11 : le service s'interroge lui-même sur 127.0.0.1:8881, sans passer par
    // un navigateur ni par le réseau. Distingue « pas d'écoute » de « filtré ».
    if (!Http) { json(res, 200, { ok: false, error: 'http absent' }); return; }
    var t0 = Date.now(), fini = false;
    var minuteur = setTimeout(function () {
      if (fini) return; fini = true;
      json(res, 200, { ok: false, etape: 'delai', ms: Date.now() - t0 });
    }, 5000);
    try {
      var rq = Http.get({ host: '127.0.0.1', port: DLNA.port, path: '/desc.xml', timeout: 4000 }, function (rp) {
        var n = 0, premier = '';
        rp.on('data', function (c) { n += c.length; if (!premier) premier = c.toString('utf8', 0, 40); });
        rp.on('end', function () {
          if (fini) return; fini = true; clearTimeout(minuteur);
          json(res, 200, { ok: true, code: rp.statusCode, octets: n, debut: premier, ms: Date.now() - t0 });
        });
      });
      rq.on('error', function (e) {
        if (fini) return; fini = true; clearTimeout(minuteur);
        json(res, 200, { ok: false, etape: 'erreur', code: String((e && e.code) || ''), msg: String((e && e.message) || e) });
      });
      rq.on('timeout', function () { try { rq.destroy(); } catch (e) {} });
    } catch (e) {
      if (!fini) { fini = true; clearTimeout(minuteur); json(res, 200, { ok: false, etape: 'exception', msg: String((e && e.message) || e) }); }
    }
    return;
  }
  if (u === '/3d' || u.indexOf('/3d/') === 0 || u.indexOf('/dlna') === 0) {
    if (PORTE_4D) {
      var pris = false;
      try { pris = PORTE_4D.repond(req, res, u) === true; } catch (e) { PORTE_ERR = String((e && e.message) || e); }
      if (pris) return;
    }
    if (u === '/dlna' || u.indexOf('/dlna/') === 0) { json(res, 503, { ok: false, error: 'porte 3D absente', detail: PORTE_ERR }); return; }
    // La porte est la seule a gerer le relais : sans elle, aucune reponse 3D
    // ne doit partir d'ailleurs (l'ancienne route du service faussait les tests).
    if (!PORTE_4D) { json(res, 503, { ok: false, error: 'porte 3D absente', detail: PORTE_ERR }); return; }
    route3d(req, res, u);
    return;
  }
  if (u === '/range') {
    proxyPlage(req, res);
    return;
  }
  if (u === '/stat') {
    var ps = /[?&]p=([^&]*)/.exec(String(req.url || ''));
    var rel2 = ps ? decodeURIComponent(ps[1]) : '';
    var f2 = fichier(rel2);
    if (!f2 || !Fs) { json(res, 400, { ok: false, error: 'chemin' }); return; }
    Fs.stat(f2, function (e, st) {
      if (e || !st.isFile()) { json(res, 200, { ok: false, exists: false, path: rel2 }); return; }
      json(res, 200, { ok: true, exists: true, path: rel2, size: st.size });
    });
    return;
  }
  if (u === '/cat') {
    // Assemble des morceaux deja deposes : /cat?parts=_p0,_p1&out=app.bundle.js
    var qs = String(req.url || '');
    var mp = /[?&]parts=([^&]*)/.exec(qs);
    var mo = /[?&]out=([^&]*)/.exec(qs);
    var liste = mp ? decodeURIComponent(mp[1]).split(',').filter(Boolean) : [];
    var sortie = mo ? decodeURIComponent(mo[1]) : '';
    var dest = fichier(sortie);
    if (!Fs || !liste.length || !dest) { json(res, 400, { ok: false, error: 'arguments' }); return; }
    try {
      var morceaux = [];
      var total = 0;
      for (var ii = 0; ii < liste.length; ii++) {
        var pf = fichier(liste[ii]);
        if (!pf) throw new Error('morceau interdit: ' + liste[ii]);
        var buf = Fs.readFileSync(pf);
        morceaux.push(buf);
        total += buf.length;
      }
      var assemble = Buffer.concat(morceaux, total);
      Fs.writeFileSync(dest, assemble);
      json(res, 200, { ok: true, out: sortie, size: assemble.length, parts: liste.length });
    } catch (e) {
      json(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
    return;
  }
  if (u === PREFIX + 'go' || u === PREFIX + 'go/') {
    // Entree stable pour la tuile : l'URL de la tuile est figee par le
    // lanceur, donc elle ne peut pas porter de version. On redirige vers
    // index.html avec un parametre unique pour garantir un document frais.
    var mg = /[?&]p=([^&]*)/.exec(String(req.url || ''));
    var sous = '';
    try { sous = mg ? decodeURIComponent(mg[1]) : ''; } catch (e) { sous = ''; }
    if (!/^[A-Za-z0-9._-]*$/.test(sous) || sous.indexOf('..') >= 0) sous = '';
    var dossier = sous ? sous.replace(/\/+$/, '') + '/' : '';
    var entree = PREFIX + dossier + 'index.html';
    if (Fs) {
      var existe = false;
      try { existe = !!(fichier(dossier + 'index.html') && Fs.existsSync(fichier(dossier + 'index.html'))); } catch (e) { existe = false; }
      if (!existe) entree = PREFIX + 'index.html';
    }
    var cible2 = entree + '?ts=' + Date.now();
    res.writeHead(302, {
      'Location': cible2,
      'Content-Length': 0,
      'Cache-Control': 'no-store'
    });
    res.end();
    log({ stage: 'go', from: sous || '.', to: cible2 });
    return;
  }
  if (u.indexOf(PREFIX) === 0) {
    sertFichier(req, res, u.slice(PREFIX.length));
    return;
  }
  texte(res, 404, 'route inconnue: ' + u);
}

function NuvioSvc(entry) {
  if (EE && EE.call) EE.call(this); else this._events = {};
  this.entry = entry;
  this.id = SERVICE_ID;
  this.background = true;
  this.supportedAPI = [];
  this.demarre = false;
  this.serveur = null;
}
NuvioSvc.prototype = Object.create(EE ? EE.prototype : Object.prototype);
NuvioSvc.prototype.constructor = NuvioSvc;

NuvioSvc.prototype.isWorking = function () { return this.demarre; };
NuvioSvc.prototype.hasListener = function () { return false; };
NuvioSvc.prototype.register = function () { return true; };
NuvioSvc.prototype.unregister = function () {};
NuvioSvc.prototype.callAPI = function () { return false; };

NuvioSvc.prototype.start = function () {
  var self = this;
  if (this.demarre) { this.emit('started', this.id); return Promise.resolve(); }
  if (!Http) {
    log({ stage: 'start', r: 'http-missing' });
    this.emit('started', this.id);
    return Promise.resolve();
  }
  try {
    if (Fs && Path) { try { Fs.mkdirSync(ROOT, { recursive: true }); } catch (e) {} }
    chargeJeton();
    this.serveur = Http.createServer(function (req, res) {
      try { traite(req, res); }
      catch (e) { try { texte(res, 500, 'erreur: ' + (e && e.message)); } catch (e2) {} }
    });
    this.serveur.on('error', function (e) {
      log({ stage: 'error', msg: String((e && e.message) || e) });
      self.emit('started', self.id);
    });
    this.serveur.listen(PORT, HOST, function () {
      self.demarre = true;
      chargePorte();
      log({ stage: 'spawn', r: 'started', port: PORT, uid: uid(), version: SERVICE_VERSION });
      self.emit('started', self.id);
    });
  } catch (e) {
    log({ stage: 'start', r: 'exception', msg: String((e && e.message) || e) });
    this.emit('started', this.id);
  }
  return Promise.resolve();
};

NuvioSvc.prototype.stop = function () {
  try { arrete3d(); } catch (e) {}
  try { if (PORTE_4D && PORTE_4D.arrete) PORTE_4D.arrete(); } catch (e) {}
  try { dlnaStop(); } catch (e) {}
  try { if (this.serveur) this.serveur.close(); } catch (e) {}
  this.demarre = false;
  this.emit('stopped', this.id);
  return Promise.resolve();
};

module.exports = NuvioSvc;
if (process.env.NUVIO_SONDE3D === '1') sonde3d();
