'use strict';
/*
 * Nuvio 3D — relais DLNA + armement de la 3D, extrait de nuvio-svc en v12.
 *
 * Charge a chaud par la route POST /4d du service (voir porte-4d.js). Le
 * gestionnaire d'applis VIDAA resout require() depuis /APPS et non depuis
 * /APPS/pkgs : le service ne charge donc que ce que la porte lui fournit, et
 * require() redevient utilisable ici.
 *
 * Le pare-feu du projecteur filtre tout port entrant sauf 9226, 36669 et 18400 :
 * le relais ecoute sur 0.0.0.0:8881 mais s'annonce en 127.0.0.1, seule adresse
 * que le projecteur lui-meme peut joindre. Media lit les descriptions SCPD
 * copiees mot pour mot de MiniDLNA : toute retouche les fait rejeter.
 */

var Http = null, Https = null, Fs = null, Os = null, Dgram = null, Url = null;
try { Http = require('http'); } catch (e) {}
try { Https = require('https'); } catch (e) {}
try { Fs = require('fs'); } catch (e) {}
try { Os = require('os'); } catch (e) {}
try { Dgram = require('dgram'); } catch (e) {}
try { Url = require('url'); } catch (e) {}

var MCAST = '239.255.255.250';

var DLNA = {
  port: 8881,
  uuid: 'uuid:4e757669-6f33-6403-0000-000000000011',
  ip: '', up: '', titre: 'Nuvio 3D', mime: 'video/x-matroska',
  taille: '', duree: '', resolution: '', bitrate: '', canaux: '', freq: '',
  srv: null, ssdp: null, err: null, depuis: 0, errSSDP: null,
  udp: 0, recherches: [], notifies: 0, collecteur: '',
  finale: '', flux: 0, dernier: 0, octets: 0, reprises: 0, surEvenement: null
};

var DLNA_FEATURES = 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000';
var DLNA_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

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

function dlnaBase() { return 'http://127.0.0.1:' + DLNA.port; }
function dlnaLocation() { return dlnaBase() + '/desc.xml'; }
// Adresse differente a chaque film : Media retient ce qu'il a lu par adresse.
function dlnaRes() { return dlnaBase() + '/stream/' + (DLNA.suivi || 1); }

function xesc(t) {
  return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Copie exacte de la description servie par MiniDLNA, que Media accepte.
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

var DLNA_CD_SCPD = '<?xml version="1.0"?>\n'
  + '<scpd xmlns="urn:schemas-upnp-org:service-1-0"><specVersion><major>1</major><minor>0</minor></specVersion><actionList><action><name>GetSearchCapabilities</name><argumentList><argument><name>SearchCaps</name><direction>out</direction><relatedStateVariable>SearchCapabilities</relatedStateVariable></argument></argumentList></action><action><name>GetSortCapabilities</name><argumentList><argument><name>SortCaps</name><direction>out</direction><relatedStateVariable>SortCapabilities</relatedStateVariable></argument></argumentList></action><action><name>GetSystemUpdateID</name><argumentList><argument><name>Id</name><direction>out</direction><relatedStateVariable>SystemUpdateID</relatedStateVariable></argument></argumentList></action><action><name>Browse</name><argumentList><argument><name>ObjectID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ObjectID</relatedStateVariable></argument><argument><name>BrowseFlag</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_BrowseFlag</relatedStateVariable></argument><argument><name>Filter</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Filter</relatedStateVariable></argument><argument><name>StartingIndex</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Index</relatedStateVariable></argument><argument><name>RequestedCount</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>SortCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SortCriteria</relatedStateVariable></argument><argument><name>Result</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Result</relatedStateVariable></argument><argument><name>NumberReturned</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>TotalMatches</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>UpdateID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_UpdateID</relatedStateVariable></argument></argumentList></action><action><name>Search</name><argumentList><argument><name>ContainerID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ObjectID</relatedStateVariable></argument><argument><name>SearchCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SearchCriteria</relatedStateVariable></argument><argument><name>Filter</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Filter</relatedStateVariable></argument><argument><name>StartingIndex</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Index</relatedStateVariable></argument><argument><name>RequestedCount</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>SortCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SortCriteria</relatedStateVariable></argument><argument><name>Result</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Result</relatedStateVariable></argument><argument><name>NumberReturned</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>TotalMatches</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument><argument><name>UpdateID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_UpdateID</relatedStateVariable></argument></argumentList></action><action><name>UpdateObject</name><argumentList><argument><name>ObjectID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ObjectID</relatedStateVariable></argument><argument><name>CurrentTagValue</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_TagValueList</relatedStateVariable></argument><argument><name>NewTagValue</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_TagValueList</relatedStateVariable></argument></argumentList></action></actionList><serviceStateTable><stateVariable sendEvents="yes"><name>TransferIDs</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_ObjectID</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Result</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_SearchCriteria</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_BrowseFlag</name><dataType>string</dataType><allowedValueList><allowedValue>BrowseMetadata</allowedValue><allowedValue>BrowseDirectChildren</allowedValue></allowedValueList></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Filter</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_SortCriteria</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Index</name><dataType>ui4</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Count</name><dataType>ui4</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_UpdateID</name><dataType>ui4</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_TagValueList</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>SearchCapabilities</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>SortCapabilities</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="yes"><name>SystemUpdateID</name><dataType>ui4</dataType></stateVariable></serviceStateTable></scpd>';

var DLNA_CM_SCPD = '<?xml version="1.0"?>\n'
  + '<scpd xmlns="urn:schemas-upnp-org:service-1-0"><specVersion><major>1</major><minor>0</minor></specVersion><actionList><action><name>GetProtocolInfo</name><argumentList><argument><name>Source</name><direction>out</direction><relatedStateVariable>SourceProtocolInfo</relatedStateVariable></argument><argument><name>Sink</name><direction>out</direction><relatedStateVariable>SinkProtocolInfo</relatedStateVariable></argument></argumentList></action><action><name>GetCurrentConnectionIDs</name><argumentList><argument><name>ConnectionIDs</name><direction>out</direction><relatedStateVariable>CurrentConnectionIDs</relatedStateVariable></argument></argumentList></action><action><name>GetCurrentConnectionInfo</name><argumentList><argument><name>ConnectionID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ConnectionID</relatedStateVariable></argument><argument><name>RcsID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_RcsID</relatedStateVariable></argument><argument><name>AVTransportID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_AVTransportID</relatedStateVariable></argument><argument><name>ProtocolInfo</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ProtocolInfo</relatedStateVariable></argument><argument><name>PeerConnectionManager</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ConnectionManager</relatedStateVariable></argument><argument><name>PeerConnectionID</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ConnectionID</relatedStateVariable></argument><argument><name>Direction</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Direction</relatedStateVariable></argument><argument><name>Status</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_ConnectionStatus</relatedStateVariable></argument></argumentList></action></actionList><serviceStateTable><stateVariable sendEvents="yes"><name>SourceProtocolInfo</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="yes"><name>SinkProtocolInfo</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="yes"><name>CurrentConnectionIDs</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_ConnectionStatus</name><dataType>string</dataType><allowedValueList><allowedValue>OK</allowedValue><allowedValue>ContentFormatMismatch</allowedValue><allowedValue>InsufficientBandwidth</allowedValue><allowedValue>UnreliableChannel</allowedValue><allowedValue>Unknown</allowedValue></allowedValueList></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_ConnectionManager</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_Direction</name><dataType>string</dataType><allowedValueList><allowedValue>Input</allowedValue><allowedValue>Output</allowedValue></allowedValueList></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_ProtocolInfo</name><dataType>string</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_ConnectionID</name><dataType>i4</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_AVTransportID</name><dataType>i4</dataType></stateVariable><stateVariable sendEvents="no"><name>A_ARG_TYPE_RcsID</name><dataType>i4</dataType></stateVariable></serviceStateTable></scpd>';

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
    return dlnaEnveloppe('<u:GetSystemUpdateIDResponse ' + ns + '><Id>' + (DLNA.suivi || 1) + '</Id></u:GetSystemUpdateIDResponse>');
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

function dlnaDit(q, detail) {
  if (!DLNA.collecteur || !Http || !Url) return;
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

function dlnaNotify(kind) {
  if (!DLNA.ssdp) return;
  if (kind === 'ssdp:alive') DLNA.annonces = (DLNA.annonces || 0) + 1;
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
    if (txt.indexOf('M-SEARCH') !== 0) return;
    var st = '';
    txt.split(/\r\n/).forEach(function (l) {
      if (/^st:/i.test(l)) st = l.slice(3).trim();
    });
    var de = ((rinfo && rinfo.address) || '?') + ':' + ((rinfo && rinfo.port) || '?');
    if (DLNA.recherches.length > 30) DLNA.recherches.shift();
    DLNA.recherches.push({ de: de, st: st, t: Date.now() });
    dlnaDit('m-search', de + ' ' + st);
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
        dlnaNotify('ssdp:alive');
        return;
      }
    } catch (e) { DLNA.errSSDP = 'multicast: ' + String((e && e.message) || e); }
    DLNA.ssdp = s;
    try { s.addMembership(MCAST); } catch (e2) { DLNA.errSSDP = 'multicast: ' + String((e2 && e2.message) || e2); }
  });
}

// --- flux ------------------------------------------------------------------
// Les liens des extensions (Lumio...) repondent 302 vers le debrideur, et leur
// HEAD ment (200, taille 0) : on n'utilise que GET + Range et on suit les
// redirections. L'adresse finale est gardee, puis redemandee si elle expire.
var UA = 'Nuvio3D/1.0 (relais DLNA)';
var RENOUVELLE = { 401: 1, 403: 1, 404: 1, 410: 1, 429: 1, 500: 1, 502: 1, 503: 1, 504: 1 };

function dlnaOuvre(url, plage, sauts, cb) {
  var u = null, fini = false, req = null;
  function rend(rep, finale) { if (fini) return; fini = true; cb(rep, req, finale); }
  try { u = Url.parse(url); } catch (e) { rend(null); return; }
  var mod = u.protocol === 'https:' ? Https : u.protocol === 'http:' ? Http : null;
  if (!mod) { rend(null); return; }
  var entetes = { 'User-Agent': UA, 'Accept': '*/*' };
  if (plage) entetes.Range = plage;
  var opt = { method: 'GET', hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.path, headers: entetes };
  // Delai pour les seuls en-tetes : une pause du film laisse la connexion muette.
  var garde = setTimeout(function () { rend(null); try { req.destroy(); } catch (e) {} }, 20000);
  try {
    req = mod.request(opt, function (rep) {
      clearTimeout(garde);
      var code = rep.statusCode || 0, vers = rep.headers.location;
      if (code >= 300 && code < 400 && vers) {
        rep.resume();
        if (sauts <= 0) { rend(null); return; }
        if (fini) return; fini = true;
        dlnaOuvre(Url.resolve(url, vers), plage, sauts - 1, cb);
        return;
      }
      if (fini) { try { rep.destroy(); } catch (e) {} return; }
      rend(rep, url);
    });
  } catch (e) { clearTimeout(garde); rend(null); return; }
  req.on('error', function () { clearTimeout(garde); rend(null); });
  req.end();
}

function dlnaAmont(plage, cb) {
  var film = DLNA.up;
  function repart() {
    dlnaOuvre(film, plage, 5, function (rep, req, finale) {
      if (rep && rep.statusCode < 300 && film === DLNA.up) DLNA.finale = finale;
      cb(rep, req);
    });
  }
  if (!DLNA.finale) { repart(); return; }
  dlnaOuvre(DLNA.finale, plage, 5, function (rep, req) {
    if (rep && !RENOUVELLE[rep.statusCode]) { cb(rep, req); return; }
    if (rep) { try { rep.destroy(); } catch (e) {} }
    DLNA.finale = '';
    repart();
  });
}

function dlnaTotal(rep) {
  var m = /\/(\d+)\s*$/.exec(String(rep.headers['content-range'] || ''));
  if (m) return Number(m[1]);
  return rep.statusCode === 200 ? Number(rep.headers['content-length'] || 0) : 0;
}

function dlnaMime(rep) {
  var chemin = '';
  try { chemin = decodeURIComponent(Url.parse(DLNA.finale || DLNA.up).pathname || ''); } catch (e) {}
  if (/\.(mp4|m4v)$/i.test(chemin)) return 'video/mp4';
  if (/\.mkv$/i.test(chemin)) return 'video/x-matroska';
  var ct = String(rep.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  return ct === 'video/mp4' ? ct : 'video/x-matroska';
}

// cb(erreur) : sans taille connue, Media n'affiche pas le film.
function dlnaProbe(cb) {
  dlnaAmont('bytes=0-0', function (rep) {
    if (!rep) { cb('film injoignable'); return; }
    var code = rep.statusCode, total = code < 300 ? dlnaTotal(rep) : 0;
    if (code < 300) DLNA.mime = dlnaMime(rep);
    try { rep.destroy(); } catch (e) {}
    if (code >= 300) { cb('film refuse (' + code + ')'); return; }
    if (!(total > 0)) { cb('taille du film inconnue'); return; }
    DLNA.taille = String(total);
    cb('');
  });
}

// Media s'ouvre des le bouton : s'annoncer toutes les 3 s jusqu'a ce qu'il ouvre
// le dossier (2 min au plus). L'annonce unique partait avant que SSDP ecoute.
function dlnaAnnonceFin() { if (DLNA.annonce) { clearInterval(DLNA.annonce); DLNA.annonce = null; } }
function dlnaAnnonce() {
  dlnaAnnonceFin();
  var n = 0;
  dlnaNotify('ssdp:alive');
  DLNA.annonce = setInterval(function () {
    if (!DLNA.srv || ++n > 40) { dlnaAnnonceFin(); return; }
    dlnaNotify('ssdp:alive');
  }, 3000);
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
    });
  } catch (e) { DLNA.err = 'demarrage: ' + String((e && e.message) || e); }
}

function dlnaStop() {
  dlnaAnnonceFin();
  try { dlnaNotify('ssdp:byebye'); } catch (e) {}
  try { if (DLNA.ssdp) DLNA.ssdp.close(); } catch (e) {}
  try { if (DLNA.srv && DLNA.srv.close) DLNA.srv.close(); } catch (e) {}
  DLNA.ssdp = null; DLNA.srv = null;
}

function dlnaTraite(req, res) {
  var p = String(req.url || '/').split('?')[0];
  if (p.indexOf('/dlna') === 0) p = p.slice(5) || '/';
  var cli = (req.socket && req.socket.remoteAddress) || '';
  dlnaDit('http', (req.method || '') + ' ' + p);
  if (p === '/' || p === '/desc.xml' || p === '/rootDesc.xml') {
    res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
    res.end(DLNA_DESC.replace('%UDN%', DLNA.uuid));
    return;
  }
  if (p === '/ContentDir.xml') { res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' }); res.end(DLNA_CD_SCPD); return; }
  if (p === '/ConnectionMgr.xml') { res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' }); res.end(DLNA_CM_SCPD); return; }
  if (p === '/X_MS_MediaReceiverRegistrar.xml') { res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' }); res.end(DLNA_MR_SCPD); return; }
  if (p === '/stream' || p.indexOf('/stream/') === 0) { dlnaStream(req, res); return; }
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
      if (p === '/ctl/ContentDir') {
        xml = dlnaSoapContentDir(corps);
        if (corps.indexOf('BrowseDirectChildren') >= 0) dlnaSignale('parcours');
      }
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

function dlnaPlage(rng, total) {
  var m = /^bytes=(\d*)-(\d*)$/i.exec(String(rng || '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  var a, b;
  if (!m[1]) { a = Math.max(0, total - Number(m[2])); b = total - 1; }
  else { a = Number(m[1]); b = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1; }
  return a < total && a <= b ? { a: a, b: b } : { hors: true };
}

function dlnaStream(req, res) {
  var total = Number(DLNA.taille) || 0;
  if (!DLNA.up || !total) { res.writeHead(404, { 'Content-Length': '0' }); res.end(); return; }
  var p = dlnaPlage(req.headers.range, total);
  if (p && p.hors) { res.writeHead(416, { 'Content-Range': 'bytes */' + total, 'Content-Length': '0' }); res.end(); return; }
  var pos = p ? p.a : 0, fin = p ? p.b : total - 1;
  var h = {
    'Content-Type': DLNA.mime, 'Accept-Ranges': 'bytes', 'EXT': '',
    'Content-Length': String(fin - pos + 1),
    'transferMode.dlna.org': 'Streaming', 'realTimeInfo.dlna.org': 'DLNA.ORG_TLAG=*',
    'contentFeatures.dlna.org': DLNA_FEATURES
  };
  if (p) h['Content-Range'] = 'bytes ' + pos + '-' + fin + '/' + total;
  if (req.method === 'HEAD') { res.writeHead(p ? 206 : 200, h); res.end(); return; }

  var film = DLNA.up, ferme = false, courant = null, echecs = 0, envoye = false;
  dlnaLecture(1);
  function quitte() {
    if (ferme) return; ferme = true;
    dlnaLecture(-1);
    try { if (courant) courant.destroy(); } catch (e) {}
  }
  // 'close' seul ne suffit pas : d'anciens Node ne l'emettent qu'en cas de coupure
  res.on('close', quitte);
  res.on('finish', quitte);
  function abandonne() {
    if (!envoye) { envoye = true; res.writeHead(502, { 'Content-Length': '0' }); res.end(); }
    else { try { res.destroy(); } catch (e) {} }
  }
  // Coupure amont en cours de film : on reprend a l'octet pres, sans que
  // Media le voie. Les echecs ne comptent que s'ils se suivent sans donnees.
  function ouvre() {
    if (ferme) return;
    if (film !== DLNA.up) { abandonne(); return; }
    dlnaAmont('bytes=' + pos + '-' + fin, function (rep) {
      if (ferme) { if (rep) { try { rep.destroy(); } catch (e) {} } return; }
      var bon = rep && (rep.statusCode === 206 || (rep.statusCode === 200 && pos === 0));
      if (!bon) { if (rep) { try { rep.destroy(); } catch (e) {} } reprend(); return; }
      courant = rep;
      if (!envoye) { envoye = true; res.writeHead(p ? 206 : 200, h); }
      var clos = false;
      function arrive() {
        if (clos) return; clos = true;
        try { rep.destroy(); } catch (e) {}
        if (ferme) return;
        if (pos > fin) { res.end(); return; }
        reprend();
      }
      rep.on('data', function (c) {
        if (ferme || clos) return;
        if (pos + c.length > fin + 1) c = c.slice(0, fin + 1 - pos);
        if (!c.length) return;
        pos += c.length; echecs = 0; DLNA.octets += c.length;
        if (res.write(c) === false) {
          rep.pause();
          res.once('drain', function () { try { rep.resume(); } catch (e) {} });
        }
        if (pos > fin) arrive();
      });
      rep.on('end', arrive); rep.on('aborted', arrive); rep.on('error', arrive); rep.on('close', arrive);
    });
  }
  function reprend() {
    if (++echecs > 6) { abandonne(); return; }
    DLNA.reprises++;
    setTimeout(ouvre, Math.min(250 * echecs, 1500));
  }
  ouvre();
}

// Vraie nouvelle lecture = aucun flux depuis 60 s. Un saut dans le film ouvre
// aussi un flux, mais ne doit pas remettre la 3D que l'utilisateur a coupee.
function dlnaLecture(n) {
  var avant = DLNA.flux;
  DLNA.flux = Math.max(0, DLNA.flux + n);
  if (n > 0 && avant === 0 && Date.now() - DLNA.dernier > 60000) dlnaSignale('lecture');
  DLNA.dernier = Date.now();
}
function dlnaSignale(quoi) { dlnaAnnonceFin(); if (!DLNA.vu) DLNA.vu = Date.now(); try { if (DLNA.surEvenement) DLNA.surEvenement(quoi); } catch (e) {} }

module.exports = {
  DLNA: DLNA,
  version: 13,
  // rappel(quoi) : 'parcours' (Media ouvre le dossier) ou 'lecture' (film lance)
  surEvenement: function (rappel) { DLNA.surEvenement = rappel; },
  demarre: function (amont, titre, duree, resolution, collecteur) {
    DLNA.up = amont; DLNA.finale = '';
    DLNA.titre = String(titre || '').slice(0, 200) || 'Nuvio 3D';
    DLNA.duree = duree || '';
    DLNA.resolution = resolution || '';
    DLNA.collecteur = collecteur || '';
    DLNA.taille = ''; DLNA.mime = 'video/x-matroska';
    DLNA.depuis = Date.now(); DLNA.vu = 0; DLNA.annonces = 0; DLNA.dernier = 0; DLNA.octets = 0; DLNA.reprises = 0;
    DLNA.suivi = (DLNA.suivi || 0) + 1;
    return new Promise(function (ok, ko) {
      dlnaProbe(function (err) {
        if (err) { ko(new Error(err)); return; }
        dlnaStart();
        dlnaAnnonce();
        ok();
      });
    });
  },
  arrete: dlnaStop,
  etat: function () {
    return {
      version: 13, actif: !!DLNA.srv, ssdp: !!DLNA.ssdp, err: DLNA.err, errSSDP: DLNA.errSSDP,
      port: DLNA.port, titre: DLNA.titre, taille: DLNA.taille, mime: DLNA.mime,
      location: dlnaLocation(), duree: DLNA.duree,
      amont: DLNA.up ? 'defini' : '', depuis: DLNA.depuis, flux: DLNA.flux, octets: DLNA.octets,
      reprises: DLNA.reprises, udp: DLNA.udp, recherches: DLNA.recherches.slice(-5), reponses: DLNA.notifies,
      annonces: DLNA.annonces || 0, vuApresMs: DLNA.vu ? DLNA.vu - DLNA.depuis : 0
    };
  }
};
