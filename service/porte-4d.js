'use strict';
/*
 * Porte /4d (v28) : relais DLNA, armement automatique de la 3D, casque Bluetooth et sous-titres integres. Chargee par
 * nuvio-svc (POST /4d), relue depuis /APPS/nuvio-app a chaque demarrage.
 *
 *   GET /3d/film?c=nuvio&u=&t=[&m=2|3][&d=][&r=]  choisit le film, demarre le relais
 *   GET /3d/relais                                etat du relais
 *   GET /3d/fin?c=nuvio                           arrete le relais
 *   GET /3d/media?c=nuvio                         ouvre l'appli Media (Home Assistant, sinon infrarouge)
 *   GET /3d/media/etat                            derniere ouverture : voie et resultat
 *   /3d/plugins/{health,fetch,cancel,diagnostics}  relais officiel des plugins de Nuvio
 *   GET /3d/soustitres?g=texte|image&u=&p=&a=&b=  sous-titres d'une piste MKV, de a a b secondes
 *   GET /3d/soustitres/etat                       memoire et dernier essai
 *   GET /3d/casque                                casque Bluetooth et dernier envoi a Home Assistant
 *   GET /3d/precharge                             veilleur des applis prechargees (dernier scan, envois)
 *
 * /3d, /3d/mode, /3d/lance et /3d/arret restent au service : c'est sa sonde
 * (v10) qui a ete validee. Celle de la porte v12 appelait un module 'kilby' qui
 * n'existe pas sur le projecteur. /3d/dlna est intercepte par le service et
 * decrit son ancien relais, toujours inactif : lire /3d/relais.
 */

module.exports = function (ctx) {
  var Http = ctx.modules.http, mod3d = ctx.modules.nuvio3d;

  // Optional home automation hooks. Configure them through environment
  // variables; with no host set, the integration is disabled.
  var CONF = (typeof process !== "undefined" && process.env) || {};
  var HA = {
    host: CONF.NUVIO_HA_HOST || "",
    port: Number(CONF.NUVIO_HA_PORT || 8123),
    media: CONF.NUVIO_HA_WEBHOOK_MEDIA || "nuvio_media",
    headset: CONF.NUVIO_HA_WEBHOOK_HEADSET || "nuvio_headset",
    preload: CONF.NUVIO_HA_WEBHOOK_PRELOAD || "nuvio_preloaded_apps"
  };
  var IR = {
    host: CONF.NUVIO_IR_HOST || "",
    port: Number(CONF.NUVIO_IR_PORT || 8089),
    body: CONF.NUVIO_IR_BODY || ""
  };

  function json(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }
  function param(req, nom, defaut) {
    var m = new RegExp('[?&]' + nom + '=([^&]*)').exec(String(req.url || ''));
    if (!m) return defaut;
    try { return decodeURIComponent(m[1]); } catch (e) { return defaut; }
  }
  function memeOrigine(req) {
    var site = req.headers && req.headers['sec-fetch-site'];
    return !site || site === 'same-origin';
  }

  // --- armement ---------------------------------------------------------------
  // Media ouvre le dossier ou lance le film : on arme a ce moment-la, plutot
  // que d'obliger a le faire dans les 3 minutes suivant le bouton.
  var mode = 2, armement = { quand: 0, pourquoi: '', resultat: '' }, enCours = false;
  function service(chemin, cb) {
    var fini = false;
    function rend(o) { if (fini) return; fini = true; cb(o); }
    try {
      var entetes = {};
      if (ctx.jeton) entetes['x-nuvio-token'] = ctx.jeton;
      var rq = Http.get({ host: '127.0.0.1', port: 8880, path: chemin, headers: entetes }, function (rp) {
        var t = '';
        rp.on('data', function (c) { t += c; });
        rp.on('end', function () { try { rend(JSON.parse(t)); } catch (e) { rend(null); } });
      });
      rq.on('error', function () { rend(null); });
      rq.setTimeout(8000, function () { try { rq.destroy(); } catch (e) {} rend(null); });
    } catch (e) { rend(null); }
  }
  function arme(pourquoi) {
    if (enCours) return;
    enCours = true;
    service('/3d', function (e) {
      // une sonde attend deja une video, ou tient la 3D : ne rien relancer
      if (e && e.actif && e.mode) { enCours = false; return; }
      service('/3d/mode?m=' + mode + '&attente=1', function (r) {
        enCours = false;
        armement = { quand: Date.now(), pourquoi: pourquoi, resultat: r ? (r.ok ? 'ok' : String(r.error || 'refus')) : 'service muet' };
      });
    });
  }
  mod3d.surEvenement(arme);

  // --- film et relais -------------------------------------------------------
  function film(req, res) {
    if (!memeOrigine(req)) { json(res, 403, { ok: false, error: 'origine refusee' }); return; }
    if (param(req, 'c', '') !== 'nuvio') { json(res, 400, { ok: false, error: 'confirmation requise: c=nuvio' }); return; }
    var amont = param(req, 'u', '');
    if (!/^https?:\/\/[^\s]+$/i.test(amont)) { json(res, 400, { ok: false, error: 'u = adresse http(s)' }); return; }
    mode = param(req, 'm', '2') === '3' ? 3 : 2;
    mod3d.demarre(amont, param(req, 't', ''), param(req, 'd', ''), param(req, 'r', ''), param(req, 'e', ''))
      .then(function () {
        var e = mod3d.etat();
        json(res, 200, { ok: true, titre: e.titre, taille: e.taille, mime: e.mime, location: e.location, port: e.port, duree: e.duree });
      }, function (err) { json(res, 500, { ok: false, error: String((err && err.message) || err) }); });
  }

  // --- ouvrir Media -----------------------------------------------------------
  // 1. An optional home automation webhook sends the network KEY_MEDIA key.
  // 2. Otherwise an optional IR bridge sends a saved IR command.
  // The webhook may answer 200 even if nothing opens. The only reliable sign is
  // Media replacing the Nuvio page, which cuts the pending request. No cut = fallback.
  var HUB = { host: IR.host, port: IR.port, corps: IR.body };
  var ATTENTE_MEDIA = 3500, media = { quand: 0, voie: '', resultat: '' };
  function ouvreMedia(req, res) {
    var parti = false, secouru = false, minuteurMedia = null;
    function note(voie, resultat) { media = { quand: Date.now(), voie: voie, resultat: String(resultat).slice(0, 120) }; }
    function rend(code, o) { if (parti) return; parti = true; json(res, code, o); }
    function infrarouge(pourquoi) {
      if (parti || secouru) return;
      secouru = true;
      clearTimeout(minuteurMedia);
      if (!HUB.host) { note('infrarouge', 'non configure'); rend(503, { ok: false, error: 'IR bridge not configured' }); return; }
      note('infrarouge', 'envoi apres : ' + pourquoi);
      requete({ host: HUB.host, port: HUB.port, path: '/api/ir-send', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': HUB.corps.length } }, HUB.corps, function (err, code, t) {
        var o = null; try { o = JSON.parse(t); } catch (e) {}
        if (!err && code === 200 && !(o && o.ok === false)) { note('infrarouge', 'ok apres : ' + pourquoi); rend(200, { ok: true, voie: 'infrarouge' }); return; }
        note('infrarouge', 'echec hub ' + (err || code));
        rend(502, { ok: false, error: 'hub : ' + String(err || (o && (o.error || o.message)) || code).slice(0, 120) });
      });
    }
    res.on('close', function () {
      if (parti) return;
      parti = true;
      clearTimeout(minuteurMedia);
      if (!secouru) note('reseau', 'ok');
    });
    minuteurMedia = setTimeout(function () { infrarouge('Media pas ouvert'); }, ATTENTE_MEDIA);
    if (!HA.host) { infrarouge('Home Assistant non configure'); return; }
    requete({ host: HA.host, port: HA.port, path: '/api/webhook/' + HA.media, method: 'POST',
      headers: { 'Content-Length': 0 } }, undefined, function (err, code) {
      if (err || code !== 200) infrarouge('Home Assistant ' + (err || code));
    });
  }

  // --- plugins de Nuvio ------------------------------------------------------
  // Fichier officiel services/plugin-http.cjs, charge au premier usage et appele
  // sans ouvrir de port : la page ne peut joindre que ce service. Reserve a elle.
  var FICHIER_PLUGINS = '/APPS/nuvio-app/plugin-http.js';
  var ROUTES_PLUGINS = /^\/(health|capabilities|diagnostics|fetch|cancel|cache\/clear)$/;
  var plugins = null;
  function relaisPlugins(req, res, u) {
    var route = u.slice('/3d/plugins'.length);
    if (!memeOrigine(req)) { json(res, 403, { returnValue: false, errorText: 'origine refusee' }); return; }
    if (!ROUTES_PLUGINS.test(route)) { json(res, 404, { returnValue: false, errorText: 'route inconnue' }); return; }
    try {
      if (!plugins) plugins = require(FICHIER_PLUGINS).createPluginHttpServer({ port: 8880, logger: null });
      req.url = route;
      plugins.emit('request', req, res);
    } catch (e) {
      json(res, 503, { returnValue: false, errorText: 'relais des plugins : ' + String((e && e.message) || e).slice(0, 120) });
    }
  }

  // --- sous-titres integres ----------------------------------------------------
  // Fichier officiel services/webos/src/bitmapSubtitles.js (LG et Samsung), charge
  // au premier usage. p = numero de piste Matroska.
  var FICHIER_ST = '/APPS/nuvio-app/soustitres.js', st = null, stEtat = { demandes: 0, erreur: '', ms: 0 };
  // Il tourne dans un processus A PART : le 19/12, pendant Avatar, le processus commun
  // de VIDAA (phoenix) est tombe avec tous ses services. Ici, une panne ne tue que
  // l'enfant, relance a la demande suivante, et arrete apres 5 min sans demande.
  // L'enfant resout le lien de Lumio une seule fois (une requete par replique) et garde
  // 3 connexions. Coupure ou lien expire : lien et connexions refaits, un second essai.
  function enfantSousTitres() {
    var LIEN_VALIDE = 600000, liens = {}, agents = {}, modules = { http: require('http'), https: require('https') };
    function agentSt(nom) {
      if (!agents[nom]) agents[nom] = new modules[nom].Agent({ keepAlive: true, maxSockets: 3, maxFreeSockets: 3, timeout: 20000 });
      return agents[nom];
    }
    function avecAgent(nom) {
      var m = modules[nom];
      return { Agent: m.Agent, request: function (o, cb) { if (!o.agent) o.agent = agentSt(nom); return m.request(o, cb); } };
    }
    var mod = { exports: {} };
    new Function('require', 'module', 'exports', '__dirname', require('fs').readFileSync(process.env.NUVIO_ST, 'utf8'))(function (nom) {
      return modules[nom] ? avecAgent(nom) : require(nom);
    }, mod, mod.exports, '/APPS/nuvio-app');
    var st = mod.exports;
    function resout(u, sauts) {
      return new Promise(function (ok, ko) {
        var nom = /^https:/i.test(u) ? 'https' : 'http';
        var rq = modules[nom].get(u, { agent: agentSt(nom), headers: { Range: 'bytes=0-0', 'User-Agent': 'NuvioTV/bitmap-subtitles' } }, function (rp) {
          var vers = rp.statusCode >= 300 && rp.statusCode < 400 && rp.headers.location;
          rp.on('error', ko);
          if (!vers) { if (rp.statusCode === 206) rp.resume(); else rp.destroy(); ok(u); return; }
          rp.resume();
          if (sauts <= 0) { ko(new Error('trop de redirections')); return; }
          try { resout(new URL(vers, u).href, sauts - 1).then(ok, ko); } catch (e) { ko(e); }
        });
        rq.setTimeout(5000, function () { rq.destroy(new Error('lien muet')); });
        rq.on('error', ko);
      });
    }
    function lien(u) {
      var l = liens[u];
      if (l && Date.now() - l.quand < LIEN_VALIDE) return l.promesse;
      liens = {};
      liens[u] = { quand: Date.now(), promesse: resout(u, 5) };
      return liens[u].promesse;
    }
    function extrait(q) {
      return lien(q.u).then(function (direct) {
        var o = { url: direct, trackNumber: q.p, startSeconds: q.a, endSeconds: q.b };
        return q.g === 'image' ? st.getBitmapSubtitleWindow(o) : st.getEmbeddedTextSubtitleWindow(o);
      });
    }
    process.on('disconnect', function () { process.exit(0); });
    var derniere = 0;
    process.on('message', function (q) {
      var reprise = 0;
      derniere = q.n;
      extrait(q).catch(function (e) {
        if ((e && e.code === 'REQUEST_SUPERSEDED') || q.n !== derniere) throw e;
        // Sans detruire les anciennes connexions : d'autres demandes s'en servent.
        reprise = 1; delete liens[q.u]; agents = {};
        return extrait(q);
      }).then(function (r) {
        process.send({ n: q.n, reprise: reprise, corps: JSON.stringify(r), rss: process.memoryUsage().rss });
      }, function (e) {
        process.send({ n: q.n, reprise: reprise, code: String((e && e.code) || 'SOUS_TITRES'), texte: String((e && e.message) || e).slice(0, 200), rss: process.memoryUsage().rss });
      });
    });
  }
  var ST_DELAI = 25000, ST_REPOS = 300000, ST_MEMOIRE = 150e6, stEnfant = null, stAttente = {}, stNumero = 0, stRepos = null;
  function finEnfant(e, cause) {
    if (stEnfant !== e) return;
    stEnfant = null; clearTimeout(stRepos);
    var a = stAttente; stAttente = {};
    Object.keys(a).forEach(function (n) { a[n]({ code: 'ENFANT_ARRETE', texte: cause }); });
  }
  function lanceEnfant() {
    var env = Object.assign({}, process.env, { NUVIO_ST: FICHIER_ST });
    var e = ctx.modules.enfant.spawn(ctx.modules.exec, ['--max-old-space-size=64', '-e', '(' + enfantSousTitres + ')()'],
      { env: env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    var plainte = '';
    stEtat.lancements = (stEtat.lancements || 0) + 1;
    e.stderr.on('data', function (d) { plainte = (plainte + d).slice(-1500); });
    e.stderr.on('error', function () {});
    e.on('error', function (x) { finEnfant(e, String((x && x.message) || x)); });
    e.on('exit', function (code, signal) {
      if (stEnfant === e) {
        stEtat.arrets = (stEtat.arrets || 0) + 1;
        stEtat.plainte = (code + '/' + signal + ' ' + plainte.replace(/https?:\/\/\S+/g, 'URL')).slice(0, 900);
      }
      finEnfant(e, 'extracteur arrete');
    });
    e.on('message', function (m) {
      if (m.rss) stEtat.rss = m.rss;
      stEtat.reprises = (stEtat.reprises || 0) + (m.reprise || 0);
      var f = stAttente[m.n]; delete stAttente[m.n]; if (f) f(m);
      // Trop gros : recycle des qu'il ne fait plus rien.
      if (m.rss > ST_MEMOIRE && !Object.keys(stAttente).length) arreteEnfant('memoire');
    });
    return e;
  }
  function arreteEnfant(cause) {
    var e = stEnfant; if (!e) return;
    finEnfant(e, cause);
    try { e.kill('SIGKILL'); } catch (x) {}
  }
  function sousTitres(req, res) {
    var t0 = Date.now(), u = param(req, 'u', ''), n = ++stNumero, garde = null;
    function rend(m) {
      clearTimeout(garde);
      if (m.corps) {
        stEtat.ms = Date.now() - t0;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(m.corps), 'Cache-Control': 'no-store' });
        res.end(m.corps); return;
      }
      stEtat.erreur = m.code;
      json(res, 422, { returnValue: false, errorCode: m.code, errorText: m.texte });
    }
    if (!memeOrigine(req)) { json(res, 403, { returnValue: false, errorText: 'origine refusee' }); return; }
    if (!/^https?:\/\/[^\s]+$/i.test(u)) { json(res, 400, { returnValue: false, errorText: 'u = adresse http(s)' }); return; }
    stEtat.demandes++;
    stAttente[n] = rend;
    try {
      if (!stEnfant) stEnfant = lanceEnfant();
      clearTimeout(stRepos);
      stRepos = setTimeout(function () { arreteEnfant('repos'); }, ST_REPOS);
      garde = setTimeout(function () { arreteEnfant('sans reponse'); }, ST_DELAI);
      stEnfant.send({ n: n, u: u, g: param(req, 'g', ''), p: Number(param(req, 'p', '0')),
        a: Number(param(req, 'a', '0')), b: Number(param(req, 'b', '120')) }, function (e) {
        var f = stAttente[n]; if (e && f) { delete stAttente[n]; f({ code: 'ENFANT_ARRETE', texte: String(e.message) }); }
      });
    } catch (e) { delete stAttente[n]; rend({ code: 'SOUS_TITRES', texte: String((e && e.message) || e).slice(0, 200) }); }
  }

  // --- memoire par processus, lecture seule, a la demande ---
  // mo = memoire actuelle ; record = plus haut atteint depuis le lancement du processus.
  // La memoire partagee est comptee dans chaque processus : la somme depasse le total reel.
  function processus() {
    var fs = ctx.modules.fs, liste = [], refuses = 0;
    fs.readdirSync('/proc').forEach(function (pid) {
      if (!/^\d+$/.test(pid)) return;
      try {
        var t = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
        var v = function (cle) { var m = new RegExp('^' + cle + ':\\s+(\\d+)', 'm').exec(t); return m ? Number(m[1]) : 0; };
        var rss = v('VmRSS'); if (!rss) return;
        var cmd = '';
        try {
          var mots = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
          var type = mots.filter(function (x) { return /^--type=/.test(x); })[0] || '';
          var script = mots.slice(1).filter(function (x) { return /\.js$/.test(x); })[0] || '';
          // Programme, type et script seulement : les autres arguments peuvent contenir une adresse.
          cmd = [mots[0].split('/').pop().slice(0, 40), type.slice(0, 40), script.split('/').pop().slice(0, 40)].filter(Boolean).join(' ');
        } catch (e) {}
        liste.push({ pid: Number(pid), nom: (/^Name:\s+(.+)$/m.exec(t) || [])[1] || '?', cmd: cmd, uid: v('Uid'),
          mo: Math.round(rss / 102.4) / 10, record: Math.round(v('VmHWM') / 102.4) / 10,
          prive: Math.round(v('RssAnon') / 102.4) / 10, echange: Math.round(v('VmSwap') / 102.4) / 10 });
      } catch (e) { if (e && e.code !== 'ENOENT' && e.code !== 'ESRCH') refuses++; }
    });
    liste.sort(function (x, y) { return y.mo - x.mo; });
    return { ok: true, nombre: liste.length, refuses: refuses, processus: liste.slice(0, 60) };
  }

  // --- casque Bluetooth -------------------------------------------------------
  // Lit bluetoothDeviceList (type 4 = casque, deviceStatus 2 = connecte) et
  // previent Home Assistant : a chaque changement, puis rappel toutes les 15 s
  // (HA remet l'etat a zero quand le projecteur s'eteint). Lecture en echec :
  // rien n'est envoye. Aucune erreur ne doit sortir d'ici : elle tuerait le service.
  var TV = { host: '127.0.0.1', port: 9009 };
  var LECTURE = 5000, RAPPEL = 15000;
  var casque = { connecte: null, nom: '', lu: 0, envoye: 0, envoi: '', erreur: '' }, occupe = 0;
  function requete(opt, corps, cb) {
    var fini = false, rq;
    function rend(err, code, t) { if (fini) return; fini = true; cb(err, code, t); }
    try {
      rq = Http.request(opt, function (rp) {
        var t = '';
        rp.on('data', function (c) { if (t.length < 65536) t += c; });
        rp.on('end', function () { rend('', rp.statusCode, t); });
        rp.on('error', function () { rend('coupure'); });
      });
      rq.on('error', function (e) { rend(String((e && e.code) || e)); });
      rq.setTimeout(4000, function () { rend('delai'); try { rq.destroy(); } catch (e) {} });
      rq.end(corps);
    } catch (e) { rend(String((e && e.message) || e)); }
  }
  function previent() {
    if (!HA.host) return;
    var corps = JSON.stringify({ connecte: casque.connecte });
    requete({ host: HA.host, port: HA.port, path: '/api/webhook/' + HA.headset, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': corps.length } }, corps, function (err, code) {
      casque.envoi = err || String(code);
      // en echec, envoye reste a 0 : nouvel essai a la lecture suivante
      casque.envoye = !err && code === 200 ? Date.now() : 0;
    });
  }
  function litCasque() {
    var t0 = Date.now();
    if (occupe && t0 - occupe < 20000) return;
    occupe = t0;
    requete({ host: TV.host, port: TV.port, path: '/service/basic/tvinfo?api=bluetoothDeviceList&args=%7B%7D',
      headers: { identifier: '' } }, undefined, function (err, code, t) {
      occupe = 0;
      try {
        if (err || code !== 200) throw new Error(err || 'http ' + code);
        var brut = JSON.parse(t).msg.bluetoothDeviceList;
        if (!Array.isArray(brut)) throw new Error('liste absente');
        var liste = brut.length && brut[0] ? JSON.parse(brut[0]) : [];
        var c = liste.filter(function (a) { return String(a.deviceType) === '4' && String(a.deviceStatus) === '2'; })[0];
        var change = casque.connecte !== !!c;
        casque.connecte = !!c; casque.nom = c ? String(c.deviceName) : ''; casque.lu = Date.now(); casque.erreur = '';
        if (change || Date.now() - casque.envoye >= RAPPEL) previent();
      } catch (e) { casque.erreur = String((e && e.message) || e).slice(0, 120); }
    });
  }
  // un depot par /4d recharge la porte sans arreter l'ancienne
  if (global.nuvioCasque) clearInterval(global.nuvioCasque);
  var minuteur = global.nuvioCasque = setInterval(litCasque, LECTURE);

  // --- applis prechargees : veilleur au reveil, au boot, filet toutes les 10 min ---
  // Check reel de /proc (uid stable + comm), sans dependance a Nuvio a l'ecran.
  // Tout est en try/catch et les minuteurs sont unref : rien ne doit sortir d'ici.
  // Seul Prime (1018) ou Netflix (1001, hors nfxdevsplash) declenche le webhook HA ;
  // YouTube (321) est signale mais non fermable sans root.
  var PRE_TIC = 2000, PRE_VEILLE = 300000, PRE_COOLDOWN = 300000, PRE_RETRY = 60000;
  var PRE_REVEIL = [0, 10000, 30000, 60000], PRE_BOOT = [0, 15000, 30000, 60000, 120000];
  var pre = { apps: { prime: false, netflix: false, youtube: false }, noms: [], scans: 0, reveils: 0,
    dernierScan: 0, envois: 0, dernierEnvoi: 0, envoi: '', erreur: '', prochain: 0, presents: false, enCours: false, enScan: false, envoisEpisode: 0 };
  var rafalePre = [];
  function sansRetenir(t) { if (t && typeof t.unref === 'function') t.unref(); return t; }
  function scanPre() {
    if (pre.enScan) return;            // jamais deux scans a la fois
    pre.enScan = true;
    var apps = { prime: false, netflix: false, youtube: false }, noms = [], pids;
    try { pids = ctx.modules.fs.readdirSync('/proc').filter(function (d) { return /^[0-9]+$/.test(d); }); }
    catch (e) { pre.erreur = String((e && e.message) || e).slice(0, 120); pre.enScan = false; return; }
    var i = 0;
    function lot() {
      // Lecture par petits lots en rendant la main a Node entre chaque :
      // le scan ne bloque jamais la boucle d'evenements, meme pendant un film.
      try {
        for (var fin = Math.min(i + 25, pids.length); i < fin; i++) {
          var d = pids[i];
          try {
            var comm = String(ctx.modules.fs.readFileSync('/proc/' + d + '/comm', 'utf8')).trim();
            var st = String(ctx.modules.fs.readFileSync('/proc/' + d + '/status', 'utf8'));
            var m = /^Uid:\s+(\d+)/m.exec(st);
            if (!m) continue;
            var uid = Number(m[1]), l = comm.toLowerCase();
            var estPrime = uid === 1018 || /ignition|amazon/.test(l);
            var estNetflix = uid === 1001 && /netflix/.test(l) && !/nfxdevsplash/.test(l);
            var estYoutube = uid === 321 || /youtube/.test(l);
            if (estPrime) apps.prime = true;
            if (estNetflix) apps.netflix = true;
            if (estYoutube) apps.youtube = true;
            if ((estPrime || estNetflix) && noms.length < 8) noms.push(d + ':' + comm + ':' + uid);
          } catch (e) {}
        }
      } catch (e) { pre.erreur = String((e && e.message) || e).slice(0, 120); }
      if (i < pids.length) { sansRetenir(setTimeout(lot, 0)); return; }  // on rend la main, on reprend au prochain tour
      pre.enScan = false;
      pre.scans++; pre.dernierScan = Date.now(); pre.apps = apps; pre.noms = noms;
      var present = apps.prime || apps.netflix;
      if (!present) { pre.presents = false; pre.envoisEpisode = 0; return; }  // vraiment disparus : on arrete
      if (!pre.presents) { pre.presents = true; pre.prochain = 0; pre.envoisEpisode = 0; }  // (re)apparus : push immediat
      if (!pre.enCours && Date.now() >= (pre.prochain || 0)) envoiePre();
    }
    lot();
  }
  function envoiePre() {
    if (!HA.host) return;
    pre.enCours = true; pre.envois++; pre.envoisEpisode++;
    var corps = JSON.stringify({ prime: pre.apps.prime, netflix: pre.apps.netflix, youtube: pre.apps.youtube,
      noms: pre.noms, quand: new Date().toISOString() });
    requete({ host: HA.host, port: HA.port, path: '/api/webhook/' + HA.preload, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(corps) } }, corps,
      function (err, code) {
        pre.enCours = false;
        pre.dernierEnvoi = Date.now(); pre.envoi = err || String(code);
        // HTTP 200 = "HA a recu", pas "applis tuees" : on repousse vite (60 s) et c'est
        // le prochain scan qui, s'il ne les voit plus, arrete. On n'allonge a 5 min
        // qu'apres 5 essais dans le meme episode (securite anti-martelage).
        pre.prochain = Date.now() + (pre.envoisEpisode >= 5 ? PRE_COOLDOWN : PRE_RETRY);
      });
  }
  function lanceRafalePre(delais) {
    while (rafalePre.length) { try { clearTimeout(rafalePre.pop()); } catch (e) {} }
    delais.forEach(function (d) {
      rafalePre.push(sansRetenir(setTimeout(function () {
        try { scanPre(); } catch (e) { pre.erreur = String((e && e.message) || e).slice(0, 120); }
      }, d)));
    });
  }
  var dernierTicPre = Date.now();
  function ticPre() {
    try {
      var t = Date.now(), ecart = t - dernierTicPre; dernierTicPre = t;
      if (ecart > PRE_TIC * 3) {
        // saut d'horloge = reveil (processus suspendu) : rafale de reveil
        pre.reveils++; lanceRafalePre(PRE_REVEIL);
      } else if (pre.dernierScan && t - pre.dernierScan >= PRE_VEILLE) {
        scanPre(); // filet toutes les 10 min
      }
    } catch (e) { pre.erreur = String((e && e.message) || e).slice(0, 120); }
  }
  if (global.nuvioPre) clearInterval(global.nuvioPre);
  if (global.nuvioPreRafale && global.nuvioPreRafale.forEach) {
    try { global.nuvioPreRafale.forEach(function (t) { clearTimeout(t); }); } catch (e) {}
  }
  var minuteurPre = sansRetenir(global.nuvioPre = setInterval(ticPre, PRE_TIC));
  global.nuvioPreRafale = rafalePre;
  lanceRafalePre(PRE_BOOT); // rafale de boot (ou de depot), puis filet toutes les 10 min

  return {
    nom: 'nuvio-3d-28',
    repond: function (req, res, u) {
      if (u === '/3d/film') { film(req, res); return true; }
      if (u === '/3d/relais') {
        var e = mod3d.etat();
        e.ok = true; e.mode = mode; e.armement = armement;
        json(res, 200, e);
        return true;
      }
      if (u.indexOf('/3d/plugins/') === 0) { relaisPlugins(req, res, u); return true; }
      if (u === '/3d/soustitres') { sousTitres(req, res); return true; }
      if (u === '/3d/processus') { json(res, 200, processus()); return true; }
      if (u === '/3d/memoire') {
        // RAM du projecteur en Mo, lecture seule.
        var mo = {};
        try {
          ctx.modules.fs.readFileSync('/proc/meminfo', 'utf8').split('\n').forEach(function (l) {
            var m = /^(MemTotal|MemFree|MemAvailable|Cached|SwapTotal|SwapFree|CmaTotal|CmaFree):\s+(\d+)/.exec(l);
            if (m) mo[m[1]] = Math.round(Number(m[2]) / 1024);
          });
          json(res, 200, { ok: true, mo: mo, service: Math.round(process.memoryUsage().rss / 1048576), extracteur: stEnfant && stEtat.rss ? Math.round(stEtat.rss / 1048576) : 0 });
        } catch (e) { json(res, 200, { ok: false, error: String((e && e.code) || e) }); }
        return true;
      }
      if (u === '/3d/soustitres/etat') { json(res, 200, { ok: true, node: process.version, memoire: process.memoryUsage(), etat: stEtat }); return true; }
      if (u === '/3d/casque') { json(res, 200, { ok: true, casque: casque }); return true; }
      if (u === '/3d/precharge') { json(res, 200, { ok: true, pre: pre }); return true; }
      if (u === '/3d/media/etat') { json(res, 200, { ok: true, media: media }); return true; }
      if (u === '/3d/media') {
        if (!memeOrigine(req)) { json(res, 403, { ok: false, error: 'origine refusee' }); return true; }
        if (param(req, 'c', '') !== 'nuvio') { json(res, 400, { ok: false, error: 'confirmation requise: c=nuvio' }); return true; }
        ouvreMedia(req, res);
        return true;
      }
      if (u === '/3d/fin') {
        if (!memeOrigine(req)) { json(res, 403, { ok: false, error: 'origine refusee' }); return true; }
        if (param(req, 'c', '') !== 'nuvio') { json(res, 400, { ok: false, error: 'confirmation requise: c=nuvio' }); return true; }
        mod3d.arrete(); json(res, 200, { ok: true });
        return true;
      }
      return false;
    },
    arrete: function () {
      arreteEnfant('arret'); clearInterval(minuteur); clearInterval(minuteurPre);
      while (rafalePre.length) { try { clearTimeout(rafalePre.pop()); } catch (e) {} }
      if (plugins) plugins.emit('close'); mod3d.arrete();
    }
  };
};
