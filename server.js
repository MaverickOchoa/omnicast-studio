const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const dns = require('dns');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;
const PUBLIC_DIR = path.join(__dirname, 'public');
const BUNDLED_DATA_DIR = path.join(__dirname, 'data');
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR || BUNDLED_DATA_DIR;
const DB_FILE = path.join(DATA_DIR, 'database.json');
// Store uploaded videos & images INSIDE DATA_DIR so they persist permanently on Railway Volume (/app/data)!
const UPLOADS_VIDEOS_DIR = path.join(DATA_DIR, 'uploads', 'videos');
const UPLOADS_IMAGES_DIR = path.join(DATA_DIR, 'uploads', 'images');
const LEGACY_UPLOADS_VIDEOS_DIR = path.join(PUBLIC_DIR, 'uploads', 'videos');
const LEGACY_UPLOADS_IMAGES_DIR = path.join(PUBLIC_DIR, 'uploads', 'images');
const TV_HLS_DIR = path.join(PUBLIC_DIR, 'tv-hls');

// Ensure persistent database & video/image upload directories exist
try {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(UPLOADS_VIDEOS_DIR)) fs.mkdirSync(UPLOADS_VIDEOS_DIR, { recursive: true });
  if (!fs.existsSync(UPLOADS_IMAGES_DIR)) fs.mkdirSync(UPLOADS_IMAGES_DIR, { recursive: true });
  if (!fs.existsSync(TV_HLS_DIR)) fs.mkdirSync(TV_HLS_DIR, { recursive: true });
  // Non-destructive migration of any bundled legacy uploads into persistent volume
  [[LEGACY_UPLOADS_VIDEOS_DIR, UPLOADS_VIDEOS_DIR], [LEGACY_UPLOADS_IMAGES_DIR, UPLOADS_IMAGES_DIR]].forEach(([srcDir, dstDir]) => {
    if (srcDir !== dstDir && fs.existsSync(srcDir)) {
      fs.readdirSync(srcDir).forEach(f => {
        const s = path.join(srcDir, f);
        const d = path.join(dstDir, f);
        try {
          if (fs.statSync(s).isFile() && !fs.existsSync(d)) fs.copyFileSync(s, d);
        } catch (e) {}
      });
    }
  });
} catch (dirErr) {
  console.warn('Warning creating data/uploads dirs:', dirErr.message);
}

// Persistent HMAC-SHA256 secret for signed authentication tokens
const SESSION_SECRET_FILE = path.join(DATA_DIR, '.session_secret');
let SESSION_SECRET = process.env.SESSION_SECRET || '';
if (!SESSION_SECRET) {
  try {
    if (fs.existsSync(SESSION_SECRET_FILE)) {
      SESSION_SECRET = fs.readFileSync(SESSION_SECRET_FILE, 'utf8').trim();
    }
    if (!SESSION_SECRET) {
      SESSION_SECRET = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(SESSION_SECRET_FILE, SESSION_SECRET, { mode: 0o600 });
    }
  } catch (e) {
    SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  }
}

function signAuthToken(account) {
  const payloadObj = {
    id: account.id,
    username: account.username,
    churchId: account.churchId || null,
    orgId: account.orgId || null,
    isSuperAdmin: Boolean(account.isSuperAdmin),
    isOrgAdmin: Boolean(account.isOrgAdmin),
    isChurchAdmin: Boolean(account.isChurchAdmin),
    isSubUser: Boolean(account.isSubUser),
    allowedTabs: account.allowedTabs || null,
    iat: Date.now()
  };
  const body = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyAuthToken(req) {
  try {
    const authHeader = req.headers && (req.headers.authorization || req.headers.Authorization);
    if (!authHeader || !String(authHeader).startsWith('Bearer ')) return null;
    const token = String(authHeader).slice(7).trim();
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(parts[0]).digest('base64url');
    if (parts[1].length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(parts[1]), Buffer.from(expectedSig))) return null;
    return JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
}

function sanitizeDbForViewer(dbObj, authUser) {
  const isSuper = Boolean(authUser && authUser.isSuperAdmin);
  const isOrg = Boolean(authUser && authUser.isOrgAdmin);
  const isChurchAdm = Boolean(authUser && authUser.isChurchAdmin);

  const safeOrgs = (dbObj.organizations || []).map(o => {
    const copy = Object.assign({}, o);
    const canSeeOrgPwd = isSuper || (isOrg && authUser.orgId === o.id);
    if (!canSeeOrgPwd) delete copy.password;
    return copy;
  });

  const safeChurches = (dbObj.churches || []).map(c => {
    const copy = Object.assign({}, c);
    const canSeeChurchPwd = isSuper || (isOrg && authUser.orgId === c.orgId);
    if (!canSeeChurchPwd) delete copy.password;
    if (Array.isArray(c.subUsers)) {
      const canSeeSubPwds = isSuper || (isOrg && authUser.orgId === c.orgId) || (isChurchAdm && authUser.churchId === c.id);
      copy.subUsers = c.subUsers.map(su => {
        const sc = Object.assign({}, su);
        if (!canSeeSubPwds) delete sc.password;
        return sc;
      });
    }
    return copy;
  });

  return {
    libraryItems: dbObj.libraryItems || [],
    layer3Videos: dbObj.layer3Videos || [],
    organizations: safeOrgs,
    churches: safeChurches,
    updatedAt: dbObj.updatedAt
  };
}

// On Linux/Docker/Railway, expand PATH and pre-unpack standalone static FFmpeg binary at startup
if (process.platform !== 'win32') {
  const extraPaths = [
    path.join(__dirname, 'bin', 'ffmpeg'),
    '/root/.nix-profile/bin',
    '/nix/var/nix/profiles/default/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin'
  ];
  process.env.PATH = `${extraPaths.join(':')}:${process.env.PATH || ''}`;
  try {
    ensureLinuxFfmpegBinary();
  } catch (e) {
    console.warn('[OmniCast Setup] Linux FFmpeg pre-unpack warning:', e.message);
  }
}

process.on('uncaughtException', (err) => {
  console.error('[OmniCast Server UncaughtException]:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[OmniCast Server UnhandledRejection]:', reason);
});

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg'
};

// Persistent Database Helper (data/database.json)
let persistentDb = {
  libraryItems: [],
  layer3Videos: [],
  organizations: [],
  churches: [],
  streamingConfig: {
    youtube: { enabled: true, url: 'rtmp://a.rtmp.youtube.com/live2', key: '' },
    facebook: { enabled: true, url: 'rtmps://rtmp-api.facebook.com:443/rtmp/', key: '' },
    localTest: false
  },
  updatedAt: null
};

function loadPersistentDatabase() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      const bundledDb = path.join(BUNDLED_DATA_DIR, 'database.json');
      if (bundledDb !== DB_FILE && fs.existsSync(bundledDb)) {
        fs.copyFileSync(bundledDb, DB_FILE);
        console.log('[OmniCast DB] Seeded empty volume database from bundled database.json');
      }
    }
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.libraryItems)) persistentDb.libraryItems = parsed.libraryItems;
        if (Array.isArray(parsed.layer3Videos)) persistentDb.layer3Videos = parsed.layer3Videos;
        if (Array.isArray(parsed.organizations)) persistentDb.organizations = parsed.organizations;
        if (Array.isArray(parsed.churches)) persistentDb.churches = parsed.churches;
        if (parsed.streamingConfig) {
          persistentDb.streamingConfig = Object.assign({
            youtube: { enabled: true, url: 'rtmp://a.rtmp.youtube.com/live2', key: '' },
            facebook: { enabled: true, url: 'rtmps://rtmp-api.facebook.com:443/rtmp/', key: '' },
            localTest: false
          }, parsed.streamingConfig);
          if (persistentDb.streamingConfig.facebook && typeof persistentDb.streamingConfig.facebook.key === 'string') {
            persistentDb.streamingConfig.facebook.key = sanitizeStreamKey(persistentDb.streamingConfig.facebook.key);
          }
          if (persistentDb.streamingConfig.youtube && typeof persistentDb.streamingConfig.youtube.key === 'string') {
            persistentDb.streamingConfig.youtube.key = sanitizeStreamKey(persistentDb.streamingConfig.youtube.key);
          }
        }
        if (Array.isArray(parsed.diskVideos)) persistentDb.diskVideos = parsed.diskVideos;
        persistentDb.updatedAt = parsed.updatedAt || new Date().toISOString();
      }
    }
  } catch (e) {
    console.warn('[OmniCast DB] Error reading database.json:', e.message);
  }

  // Seed default Multi-Tenant organizations and churches if not present
  if (!persistentDb.organizations || persistentDb.organizations.length === 0) {
    persistentDb.organizations = [
      {
        id: 'org-alianza',
        name: 'Alianza Cristiana Nacional',
        slug: 'alianza',
        adminEmail: 'red@alianzacristiana.org',
        username: 'alianza',
        password: 'admin',
        headquarters: 'Ciudad de México',
        phone: '+52 55 1234 5678',
        plan: 'Enterprise Multi-Sede',
        createdAt: '2026-01-15'
      },
      {
        id: 'org-imec',
        name: 'IGLESIA MEXICANA DEL EVANGELIO DE CRISTO',
        slug: 'imec',
        adminEmail: 'huttmanochoa@gmail.com',
        username: 'Huttman Ochoa',
        password: 'YoYo158087',
        headquarters: 'IMEC',
        phone: '5530746982',
        plan: 'Enterprise Multi-Sede (Sedes Ilimitadas + CDN Global)',
        createdAt: '2026-11-15'
      }
    ];
  } else {
    // Garantizar que IMEC exista permanentemente
    if (!persistentDb.organizations.some(o => o.id === 'org-imec' || o.slug === 'imec')) {
      persistentDb.organizations.push({
        id: 'org-imec',
        name: 'IGLESIA MEXICANA DEL EVANGELIO DE CRISTO',
        slug: 'imec',
        adminEmail: 'huttmanochoa@gmail.com',
        username: 'Huttman Ochoa',
        password: 'YoYo158087',
        headquarters: 'IMEC',
        phone: '5530746982',
        plan: 'Enterprise Multi-Sede (Sedes Ilimitadas + CDN Global)',
        createdAt: '2026-11-15'
      });
    }
  }

  if (!persistentDb.churches || persistentDb.churches.length === 0) {
    persistentDb.churches = [
      {
        id: 'church-gdl',
        name: 'Campus Guadalajara Norte',
        type: 'branch', // 'branch' = pertenece a organización, 'independent' = iglesia sola
        orgId: 'org-alianza',
        orgName: 'Alianza Cristiana Nacional',
        city: 'Guadalajara, Jalisco',
        email: 'gdl@iglesianacional.org',
        username: 'gdl',
        password: 'gdl',
        operator: 'Carlos M.',
        role: 'Master de Sede Filial',
        status: 'active'
      },
      {
        id: 'church-mty',
        name: 'Campus Monterrey Sur',
        type: 'branch',
        orgId: 'org-alianza',
        orgName: 'Alianza Cristiana Nacional',
        city: 'Monterrey, Nuevo León',
        email: 'mty@iglesianacional.org',
        username: 'mty',
        password: 'mty',
        operator: 'Jorge T.',
        role: 'Master de Sede Filial',
        status: 'active'
      },
      {
        id: 'church-hebron',
        name: 'Hebron',
        type: 'branch',
        orgId: 'org-imec',
        orgName: 'IGLESIA MEXICANA DEL EVANGELIO DE CRISTO',
        city: 'Zapopan, Jalisco',
        email: 'hebron@imec.org',
        username: 'hebron',
        password: 'YoYo158087',
        operator: 'Pastor Roberto G.',
        role: 'Master de Sede Filial',
        status: 'active'
      }
    ];
  } else {
    // Asegurar que Hebrón esté vinculada a IMEC con credenciales correctas y nombre limpio
    const hebron = persistentDb.churches.find(c => c.id === 'church-hebron' || c.username === 'hebron');
    if (hebron) {
      hebron.name = 'Hebron';
      hebron.type = 'branch';
      hebron.orgId = 'org-imec';
      hebron.orgName = 'IGLESIA MEXICANA DEL EVANGELIO DE CRISTO';
      hebron.role = 'Master de Sede Filial';
      if (!hebron.password || hebron.password === '123') {
        hebron.password = 'YoYo158087';
      }
    }
  }

  if (!persistentDb.streamingConfig) {
    persistentDb.streamingConfig = {
      youtube: { enabled: true, url: 'rtmp://a.rtmp.youtube.com/live2', key: '' },
      facebook: { enabled: true, url: 'rtmps://rtmp-api.facebook.com:443/rtmp/', key: '' },
      localTest: false
    };
  }

  return persistentDb;
}

function savePersistentDatabase() {
  try {
    persistentDb.updatedAt = new Date().toISOString();
    fs.writeFileSync(DB_FILE, JSON.stringify(persistentDb, null, 2), 'utf8');
  } catch (e) {
    console.warn('[OmniCast DB] Error writing database.json:', e.message);
  }
}

loadPersistentDatabase();

// =========================================================================
// =========================================================================
// REINA-VALERA 1960 & REINA-VALERA 1909 (ANTIGUA) CANONICAL BIBLE ENGINE (66 BOOKS)
// =========================================================================
let bibleRvr1960 = null;
let bibleRva1909 = null;

const BIBLE_CANDIDATES = [
  path.join(__dirname, 'assets', 'bible_rvr1960.json'),
  path.join(DATA_DIR, 'bible_rvr1960.json'),
  path.join(BUNDLED_DATA_DIR, 'bible_rvr1960.json')
];
const BIBLE_FILE = BIBLE_CANDIDATES.find(p => fs.existsSync(p)) || BIBLE_CANDIDATES[0];
try {
  if (fs.existsSync(BIBLE_FILE)) {
    bibleRvr1960 = JSON.parse(fs.readFileSync(BIBLE_FILE, 'utf8'));
    console.log(`  📖 Base Bíblica RVR1960 cargada (${path.basename(path.dirname(BIBLE_FILE))}): ${Object.keys(bibleRvr1960).length} libros listos`);
  }
} catch (e) {
  console.warn('[OmniCast Bible] Warning loading bible_rvr1960.json:', e.message);
}

const BIBLE_1909_CANDIDATES = [
  path.join(__dirname, 'assets', 'bible_rva1909.json'),
  path.join(DATA_DIR, 'bible_rva1909.json'),
  path.join(BUNDLED_DATA_DIR, 'bible_rva1909.json')
];
const BIBLE_1909_FILE = BIBLE_1909_CANDIDATES.find(p => fs.existsSync(p)) || BIBLE_1909_CANDIDATES[0];
try {
  if (fs.existsSync(BIBLE_1909_FILE)) {
    bibleRva1909 = JSON.parse(fs.readFileSync(BIBLE_1909_FILE, 'utf8'));
    console.log(`  📜 Base Bíblica RVA1909 (Antigua) cargada (${path.basename(path.dirname(BIBLE_1909_FILE))}): ${Object.keys(bibleRva1909).length} libros listos`);
  }
} catch (e) {
  console.warn('[OmniCast Bible] Warning loading bible_rva1909.json:', e.message);
}

function resolveServerBibleDataset(rawVer) {
  const v = String(rawVer || 'rvr1960').toLowerCase().trim();
  if (v === 'rva1909' || v === 'rv1909' || v === '1909' || v.includes('antigua')) {
    return { key: 'rva1909', label: 'Reina-Valera 1909', db: bibleRva1909 || bibleRvr1960 };
  }
  return { key: 'rvr1960', label: 'Reina-Valera 1960', db: bibleRvr1960 };
}

// =========================================================================
// STRONG'S CONCORDANCE & LEXICON ENGINE (14,197 HEBREW & GREEK ENTRIES ES)
// =========================================================================
const STRONG_DICT_CANDIDATES = [
  path.join(__dirname, 'assets', 'strong_dictionary_es.json'),
  path.join(__dirname, 'public', 'strong_dictionary_es.json'),
  path.join(DATA_DIR, 'strong_dictionary_es.json')
];
const STRONG_DICT_FILE = STRONG_DICT_CANDIDATES.find(p => fs.existsSync(p)) || STRONG_DICT_CANDIDATES[0];
let strongDictMap = null;
let strongSearchIndex = null;

const STRONG_FEATURED_IDS = [
  'H7965', 'H2617', 'G5485', 'G26', 'G3056', 'G1411',
  'G1849', 'H430', 'H3068', 'H7307', 'H1285', 'G4102',
  'G1515', 'G4991', 'G3341', 'G1577', 'G2842', 'G3875',
  'G4487', 'H3519', 'G1391', 'H1984', 'H7812', 'G5055'
];

function normalizeStrongSearchToken(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[ʼʻ'’`\-]/g, '')
    .toLowerCase()
    .trim();
}

function buildStrongPhoneticKey(normStr) {
  return String(normStr || '')
    .replace(/ch/g, 'j')
    .replace(/kh/g, 'j')
    .replace(/^h(?=[aeiou])/, 'j')
    .replace(/ph/g, 'f')
    .replace(/th/g, 't')
    .replace(/sh/g, 's')
    .replace(/y/g, 'i')
    .replace(/ou/g, 'u')
    .replace(/ow/g, 'o')
    .replace(/uw/g, 'u')
    .replace(/(.)\1+/g, '$1');
}

function ensureStrongDictionaryLoaded() {
  if (strongDictMap && strongSearchIndex) return true;
  try {
    if (!fs.existsSync(STRONG_DICT_FILE)) return false;
    strongDictMap = JSON.parse(fs.readFileSync(STRONG_DICT_FILE, 'utf8'));
    const idx = [];
    for (const [id, rec] of Object.entries(strongDictMap)) {
      const lang = id.charAt(0) === 'H' ? 'H' : 'G';
      const num = parseInt(id.slice(1), 10) || 0;
      const pron = rec.p || '';
      const translit = rec.x || '';
      const def = rec.d || '';
      const words = Array.isArray(rec.w) ? rec.w : [];
      const normPron = normalizeStrongSearchToken(pron);
      const normTrans = normalizeStrongSearchToken(translit);
      const upsilonPron = normPron.replace(/y/g, 'u');
      const upsilonTrans = normTrans.replace(/y/g, 'u');
      const phonPron = buildStrongPhoneticKey(normPron);
      const phonTrans = buildStrongPhoneticKey(normTrans);
      const normWords = words.map(w => normalizeStrongSearchToken(w)).filter(Boolean);
      const normDef = normalizeStrongSearchToken(def);
      idx.push({
        id,
        lang,
        num,
        lemma: rec.l || '',
        pron,
        translit,
        def,
        words,
        count: Number(rec.c || 0),
        ref: rec.r || '',
        normPron,
        normTrans,
        upsilonPron,
        upsilonTrans,
        phonPron,
        phonTrans,
        normWords,
        normDef
      });
    }
    strongSearchIndex = idx;
    console.log(`  📜 Léxico Strong ES cargado bajo demanda: ${idx.length} códigos listos`);
    return true;
  } catch (e) {
    console.warn('[OmniCast Strong] Error loading strong_dictionary_es.json:', e.message);
    return false;
  }
}

function serializeStrongEntry(item) {
  return {
    id: item.id,
    lang: item.lang,
    langLabel: item.lang === 'H' ? 'Hebreo (AT)' : 'Griego (NT)',
    num: item.num,
    lemma: item.lemma,
    pron: item.pron,
    translit: item.translit,
    def: item.def,
    words: item.words,
    count: item.count,
    ref: item.ref
  };
}

function searchStrongDictionary(rawQuery, langFilter = 'all', limit = 30) {
  if (!ensureStrongDictionaryLoaded()) return [];
  const lf = String(langFilter || 'all').toUpperCase();
  const maxItems = Math.max(1, Math.min(80, parseInt(limit, 10) || 30));
  const qTrim = String(rawQuery || '').trim();

  if (!qTrim) {
    const out = [];
    for (const fid of STRONG_FEATURED_IDS) {
      if (lf === 'H' && !fid.startsWith('H')) continue;
      if (lf === 'G' && !fid.startsWith('G')) continue;
      const rec = strongDictMap[fid];
      if (!rec) continue;
      const found = strongSearchIndex.find(x => x.id === fid);
      if (found) out.push(serializeStrongEntry(found));
      if (out.length >= maxItems) break;
    }
    return out;
  }

  // 1. Check direct Strong code e.g. H7965, G5485, g0026, or bare number 7965
  const codeMatch = qTrim.match(/^([hHgG])[\s\-]*0*(\d{1,4})$/);
  const numOnlyMatch = qTrim.match(/^0*(\d{1,4})$/);
  const scored = [];

  if (codeMatch) {
    const exactPrefix = codeMatch[1].toUpperCase();
    const targetNum = parseInt(codeMatch[2], 10);
    const exactId = `${exactPrefix}${targetNum}`;
    for (const item of strongSearchIndex) {
      if (lf === 'H' && item.lang !== 'H') continue;
      if (lf === 'G' && item.lang !== 'G') continue;
      if (item.id === exactId) {
        scored.push({ item, score: 100000 });
      } else if (item.lang === exactPrefix && String(item.num).startsWith(String(targetNum))) {
        scored.push({ item, score: 40000 - item.num + Math.min(500, item.count) });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, maxItems).map(s => serializeStrongEntry(s.item));
  }

  if (numOnlyMatch) {
    const targetNum = parseInt(numOnlyMatch[1], 10);
    for (const item of strongSearchIndex) {
      if (lf === 'H' && item.lang !== 'H') continue;
      if (lf === 'G' && item.lang !== 'G') continue;
      if (item.num === targetNum) {
        scored.push({ item, score: 90000 + Math.min(5000, item.count) });
      } else if (String(item.num).startsWith(String(targetNum)) && String(targetNum).length >= 3) {
        scored.push({ item, score: 30000 - item.num + Math.min(500, item.count) });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, maxItems).map(s => serializeStrongEntry(s.item));
  }

  const qNorm = normalizeStrongSearchToken(qTrim);
  const qPhon = buildStrongPhoneticKey(qNorm);
  const qTokens = qNorm.split(/\s+/).filter(Boolean);
  const wordBoundaryRe = qNorm.length >= 2 ? new RegExp(`(?:^|[^a-z0-9])${qNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`) : null;

  for (const item of strongSearchIndex) {
    if (lf === 'H' && item.lang !== 'H') continue;
    if (lf === 'G' && item.lang !== 'G') continue;

    let score = 0;
    const freqBoost = Math.min(2500, Math.round(Math.log1p(item.count) * 320));

    // Original Hebrew/Greek script direct match
    if (item.lemma && item.lemma.includes(qTrim)) {
      score = Math.max(score, 95000 + freqBoost);
    }

    // Exact or phonetic transliteration / pronunciation match
    if (qNorm && (item.normPron === qNorm || item.normTrans === qNorm || item.upsilonPron === qNorm || item.upsilonTrans === qNorm)) {
      score = Math.max(score, 85000 + freqBoost);
    } else if (qPhon.length >= 3 && (item.phonPron === qPhon || item.phonTrans === qPhon)) {
      score = Math.max(score, 80000 + freqBoost);
    } else if (qNorm.length >= 3 && (item.normPron.startsWith(qNorm) || item.normTrans.startsWith(qNorm) || item.upsilonPron.startsWith(qNorm) || item.upsilonTrans.startsWith(qNorm))) {
      score = Math.max(score, 62000 + freqBoost);
    } else if (qPhon.length >= 4 && (item.phonPron.startsWith(qPhon) || item.phonTrans.startsWith(qPhon))) {
      score = Math.max(score, 58000 + freqBoost);
    }

    // Spanish mapped Reina-Valera / Vine primary words
    if (qNorm) {
      const exactWordIdx = item.normWords.indexOf(qNorm);
      if (exactWordIdx === 0) {
        score = Math.max(score, 76000 + freqBoost);
      } else if (exactWordIdx > 0) {
        score = Math.max(score, 70000 - (exactWordIdx * 800) + freqBoost);
      } else if (qNorm.length >= 4 && item.normWords.some(w => w.startsWith(qNorm))) {
        score = Math.max(score, 52000 + freqBoost);
      }
    }

    // Spanish definition match
    if (qNorm && item.normDef) {
      if (item.normDef.startsWith(qNorm + ',') || item.normDef.startsWith(qNorm + ' ') || item.normDef === qNorm) {
        score = Math.max(score, 74000 + freqBoost);
      } else if (wordBoundaryRe && wordBoundaryRe.test(item.normDef)) {
        score = Math.max(score, 48000 + freqBoost);
      } else if (qTokens.length > 1 && qTokens.every(tok => tok.length >= 2 && item.normDef.includes(tok))) {
        score = Math.max(score, 44000 + freqBoost);
      } else if (qNorm.length >= 4 && item.normDef.includes(qNorm)) {
        score = Math.max(score, 32000 + freqBoost);
      }
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.item.count - a.item.count);
  return scored.slice(0, maxItems).map(s => serializeStrongEntry(s.item));
}

function buildStrongVisualCardLines(strongObj) {
  const sid = String((strongObj && strongObj.id) || '').toUpperCase().trim();
  const lemma = String((strongObj && strongObj.lemma) || '').trim();
  const pron = String((strongObj && strongObj.pron) || '').trim();
  let def = String((strongObj && strongObj.def) || '').trim();
  // Remove trailing ASCII parens so projector/pad Bible-version stripper never strips anything
  def = def.replace(/\s*\([A-Za-z0-9\s\-\.]+\)\s*$/, '').trim();
  if (def.length > 115) {
    def = def.slice(0, 112).replace(/\s+\S*$/, '').replace(/[,;:\.]+$/, '') + '...';
  }
  const headParts = [];
  if (lemma) headParts.push(lemma);
  if (pron) headParts.push(`(${pron})`);
  const leftHead = headParts.join(' ');
  const line1 = leftHead ? `${leftHead} • STRONG ${sid}` : `STRONG ${sid}`;
  return { text: line1, subText: def };
}

const BIBLE_BOOK_ALIASES = {
  'gen': 'genesis', 'genesis': 'genesis', 'génesis': 'genesis',
  'exo': 'exodo', 'exodo': 'exodo', 'éxodo': 'exodo',
  'lev': 'levitico', 'levitico': 'levitico', 'levítico': 'levitico',
  'num': 'numeros', 'numeros': 'numeros', 'números': 'numeros',
  'deu': 'deuteronomio', 'deuteronomio': 'deuteronomio', 'dt': 'deuteronomio',
  'jos': 'josue', 'josue': 'josue', 'josué': 'josue',
  'jue': 'jueces', 'jueces': 'jueces',
  'rut': 'rut', 'ruth': 'rut',
  '1sam': '1samuel', '1 sam': '1samuel', '1 samuel': '1samuel', '1samuel': '1samuel',
  '2sam': '2samuel', '2 sam': '2samuel', '2 samuel': '2samuel', '2samuel': '2samuel',
  '1rey': '1reyes', '1 rey': '1reyes', '1 reyes': '1reyes', '1reyes': '1reyes',
  '2rey': '2reyes', '2 rey': '2reyes', '2 reyes': '2reyes', '2reyes': '2reyes',
  '1cro': '1cronicas', '1 cro': '1cronicas', '1 cronicas': '1cronicas', '1crónicas': '1cronicas',
  '2cro': '2cronicas', '2 cro': '2cronicas', '2 cronicas': '2cronicas', '2crónicas': '2cronicas',
  'esd': 'esdras', 'esdras': 'esdras',
  'neh': 'nehemias', 'nehemias': 'nehemias', 'nehemías': 'nehemias',
  'est': 'ester', 'ester': 'ester',
  'job': 'job',
  'sal': 'salmos', 'salmo': 'salmos', 'salmos': 'salmos', 'ps': 'salmos', 'psalm': 'salmos', 'psalms': 'salmos',
  'pro': 'proverbios', 'pr': 'proverbios', 'proverbios': 'proverbios', 'prov': 'proverbios',
  'ecl': 'eclesiastes', 'eclesiastes': 'eclesiastes', 'eclesiastés': 'eclesiastes',
  'cnt': 'cantares', 'cantar': 'cantares', 'cantares': 'cantares',
  'isa': 'isaias', 'isaias': 'isaias', 'isaías': 'isaias',
  'jer': 'jeremias', 'jeremias': 'jeremias', 'jeremías': 'jeremias',
  'lam': 'lamentaciones', 'lamentaciones': 'lamentaciones',
  'eze': 'ezequiel', 'ezequiel': 'ezequiel',
  'dan': 'daniel', 'daniel': 'daniel',
  'ose': 'oseas', 'oseas': 'oseas',
  'joe': 'joel', 'joel': 'joel',
  'amo': 'amos', 'amos': 'amos', 'amós': 'amos',
  'abd': 'abdias', 'abdias': 'abdias', 'abdías': 'abdias',
  'jon': 'jonas', 'jonas': 'jonas', 'jonás': 'jonas',
  'miq': 'miqueas', 'miqueas': 'miqueas',
  'nah': 'nahum', 'nahum': 'nahum', 'nahúm': 'nahum',
  'hab': 'habacuc', 'habacuc': 'habacuc',
  'sof': 'sofonias', 'sofonias': 'sofonias', 'sofonías': 'sofonias',
  'hag': 'hageo', 'hageo': 'hageo',
  'zac': 'zacarias', 'zacarias': 'zacarias', 'zacarías': 'zacarias',
  'mal': 'malaquias', 'malaquias': 'malaquias', 'malaquías': 'malaquias',
  'mat': 'mateo', 'mateo': 'mateo', 'mt': 'mateo',
  'mar': 'marcos', 'marcos': 'marcos', 'mc': 'marcos',
  'luc': 'lucas', 'lucas': 'lucas', 'lc': 'lucas',
  'jua': 'juan', 'juan': 'juan', 'jn': 'juan',
  'hec': 'hechos', 'hechos': 'hechos', 'hch': 'hechos',
  'rom': 'romanos', 'romanos': 'romanos', 'ro': 'romanos',
  '1cor': '1corintios', '1 cor': '1corintios', '1 corintios': '1corintios', '1 co': '1corintios', '1co': '1corintios',
  '2cor': '2corintios', '2 cor': '2corintios', '2 corintios': '2corintios', '2 co': '2corintios', '2co': '2corintios',
  'gal': 'galatas', 'galatas': 'galatas', 'gálatas': 'galatas',
  'efe': 'efesios', 'efesios': 'efesios',
  'fil': 'filipenses', 'filipenses': 'filipenses', 'flp': 'filipenses',
  'col': 'colosenses', 'colosenses': 'colosenses',
  '1tes': '1tesalonicenses', '1 tes': '1tesalonicenses', '1 tesalonicenses': '1tesalonicenses',
  '2tes': '2tesalonicenses', '2 tes': '2tesalonicenses', '2 tesalonicenses': '2tesalonicenses',
  '1tim': '1timoteo', '1 tim': '1timoteo', '1 timoteo': '1timoteo',
  '2tim': '2timoteo', '2 tim': '2timoteo', '2 timoteo': '2timoteo',
  'tit': 'tito', 'tito': 'tito',
  'flm': 'filemon', 'filemon': 'filemon', 'filemón': 'filemon',
  'heb': 'hebreos', 'hebreos': 'hebreos',
  'stg': 'santiago', 'santiago': 'santiago', 'jac': 'santiago',
  '1ped': '1pedro', '1 ped': '1pedro', '1 pedro': '1pedro', '1 pe': '1pedro', '1pe': '1pedro',
  '2ped': '2pedro', '2 ped': '2pedro', '2 pedro': '2pedro', '2 pe': '2pedro', '2pe': '2pedro',
  '1jua': '1juan', '1 jua': '1juan', '1 juan': '1juan', '1 jn': '1juan', '1jn': '1juan',
  '2jua': '2juan', '2 jua': '2juan', '2 juan': '2juan', '2 jn': '2juan', '2jn': '2juan',
  '3jua': '3juan', '3 jua': '3juan', '3 juan': '3juan', '3 jn': '3juan', '3jn': '3juan',
  'jud': 'judas', 'judas': 'judas',
  'apo': 'apocalipsis', 'apocalipsis': 'apocalipsis', 'apoc': 'apocalipsis', 'rev': 'apocalipsis'
};

const BIBLE_CANONICAL_NAMES = {
  genesis: 'Génesis', exodo: 'Éxodo', levitico: 'Levítico', numeros: 'Números', deuteronomio: 'Deuteronomio',
  josue: 'Josué', jueces: 'Jueces', rut: 'Rut', '1samuel': '1 Samuel', '2samuel': '2 Samuel',
  '1reyes': '1 Reyes', '2reyes': '2 Reyes', '1cronicas': '1 Crónicas', '2cronicas': '2 Crónicas',
  esdras: 'Esdras', nehemias: 'Nehemías', ester: 'Ester', job: 'Job', salmos: 'Salmos',
  proverbios: 'Proverbios', eclesiastes: 'Eclesiastés', cantares: 'Cantares', isaias: 'Isaías',
  jeremias: 'Jeremías', lamentaciones: 'Lamentaciones', ezequiel: 'Ezequiel', daniel: 'Daniel',
  oseas: 'Oseas', joel: 'Joel', amos: 'Amós', abdias: 'Abdías', jonas: 'Jonás', miqueas: 'Miqueas',
  nahum: 'Nahúm', habacuc: 'Habacuc', sofonias: 'Sofonías', hageo: 'Hageo', zacarias: 'Zacarías',
  malaquias: 'Malaquías', mateo: 'Mateo', marcos: 'Marcos', lucas: 'Lucas', juan: 'Juan',
  hechos: 'Hechos', romanos: 'Romanos', '1corintios': '1 Corintios', '2corintios': '2 Corintios',
  galatas: 'Gálatas', efesios: 'Efesios', filipenses: 'Filipenses', colosenses: 'Colosenses',
  '1tesalonicenses': '1 Tesalonicenses', '2tesalonicenses': '2 Tesalonicenses',
  '1timoteo': '1 Timoteo', '2timoteo': '2 Timoteo', tito: 'Tito', filemon: 'Filemón',
  hebreos: 'Hebreos', santiago: 'Santiago', '1pedro': '1 Pedro', '2pedro': '2 Pedro',
  '1juan': '1 Juan', '2juan': '2 Juan', '3juan': '3 Juan', judas: 'Judas', apocalipsis: 'Apocalipsis'
};

function parseBibleCitation(query) {
  if (!query || typeof query !== 'string') return null;
  let q = query.trim().toLowerCase().replace(/[.,;]/g, ':').replace(/::+/g, ':');
  const m = q.match(/^([1-3]?\s*[a-záéíóúñ]+)\s*(\d+)(?:\s*:\s*(\d+)(?:\s*-\s*(\d+))?)?$/i);
  if (!m) return null;
  const rawBook = m[1].replace(/\s+/g, ' ').trim();
  const chapter = parseInt(m[2], 10);
  const startVerse = m[3] ? parseInt(m[3], 10) : 1;
  const endVerse = m[4] ? parseInt(m[4], 10) : startVerse;
  
  let bookKey = BIBLE_BOOK_ALIASES[rawBook] || BIBLE_BOOK_ALIASES[rawBook.replace(/\s+/g, '')];
  if (!bookKey) {
    const clean = rawBook.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, '');
    bookKey = BIBLE_BOOK_ALIASES[clean];
  }
  return { bookKey, chapter, startVerse, endVerse };
}

// Auto-reparación en arranque: actualiza capítulos/versículos guardados previamente como "Reina-Valera 1909"
// que tenían texto de 1960 para que contengan el texto auténtico de la Versión Antigua 1909 (y limpia '/n' residuales).
(function repairSavedBibleItemsOnBoot() {
  try {
    if (!persistentDb || !Array.isArray(persistentDb.libraryItems)) return;
    let changed = false;
    persistentDb.libraryItems.forEach(item => {
      if (!item || item.category !== 'biblia' || !Array.isArray(item.slides)) return;

      // 1. Limpiar posibles '/n' literales en cualquier pasaje guardado
      item.slides.forEach(sl => {
        if (sl && typeof sl.text === 'string' && sl.text.includes('/n')) {
          sl.text = sl.text.replace(/\s*\/n\s*/g, ' ').replace(/\s+/g, ' ').trim();
          changed = true;
        }
      });

      // 2. Si el elemento es Reina-Valera 1909, regenerar sus versículos desde bibleRva1909 real
      if (bibleRva1909 && String(item.author || '').includes('1909')) {
        const rawTitle = String(item.title || '')
          .replace(/\s*\([^)]*\)\s*/g, ' ')
          .replace(/\bcompleto\b/ig, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const isFullChap = /\bcompleto\b/i.test(String(item.title || '')) || !rawTitle.includes(':');
        const parsed = parseBibleCitation(rawTitle);
        if (parsed && parsed.bookKey && bibleRva1909[parsed.bookKey]) {
          const chapArr = bibleRva1909[parsed.bookKey][parsed.chapter - 1];
          const bookName = BIBLE_CANONICAL_NAMES[parsed.bookKey] || parsed.bookKey;
          if (Array.isArray(chapArr) && chapArr.length > 0) {
            if (isFullChap) {
              const newSlides = [
                { text: '', subText: '', badge: '', isClean: true, label: '⬛ Pantalla Limpia' },
                ...chapArr.map((vTxt, idx) => ({
                  text: `"${vTxt}"`,
                  subText: `${bookName} ${parsed.chapter}:${idx + 1}`,
                  badge: ''
                }))
              ];
              if (JSON.stringify(item.slides) !== JSON.stringify(newSlides)) {
                item.slides = newSlides;
                changed = true;
              }
            } else {
              const s = Math.max(1, parsed.startVerse);
              const e = Math.min(chapArr.length, parsed.endVerse);
              const slice = chapArr.slice(s - 1, e);
              if (slice.length > 0) {
                const hasBlankFirst = Boolean(item.slides[0] && item.slides[0].isClean);
                const rebuilt = slice.map((vTxt, idx) => ({
                  text: `"${vTxt}"`,
                  subText: `${bookName} ${parsed.chapter}:${s + idx}`,
                  badge: ''
                }));
                const finalSlides = hasBlankFirst
                  ? [{ text: '', subText: '', badge: '', isClean: true, label: '⬛ Pantalla Limpia' }, ...rebuilt]
                  : rebuilt;
                if (JSON.stringify(item.slides) !== JSON.stringify(finalSlides)) {
                  item.slides = finalSlides;
                  changed = true;
                }
              }
            }
          }
        }
      }
    });
    if (changed) {
      savePersistentDatabase();
      console.log('  📜 Pasajes guardados de Reina-Valera 1909 reparados automáticamente con texto auténtico Versión Antigua.');
    }
  } catch (e) {
    console.warn('[OmniCast Bible Repair] Warning:', e.message);
  }
})();

// Global Studio State per Church / Branch (Multi-Sede Signal & Room Isolation)
const churchStates = new Map();

function createDefaultStudioState(churchId = 'default') {
  return {
    churchId,
    itemIndex: 0,
    slideIndex: 0,
    isBlackout: false,
    timerSeconds: 2100, // 35 min default
    timerRunning: false,
    stageMessage: '',
    theme: 'purple',
    tvMode: 'LOBBY', // 'LOBBY' | 'SERVICE' | 'ANNOUNCEMENTS'
    tvAlert: '',
    tvServiceLive: false,
    lastServiceRecap: null,
    layer1: null,
    currentSlidePayload: null,
    libraryItems: persistentDb.libraryItems.length > 0 ? JSON.parse(JSON.stringify(persistentDb.libraryItems)) : []
  };
}

let studioState = createDefaultStudioState('default');
churchStates.set('default', studioState);

function getChurchState(churchId) {
  const cid = (churchId && String(churchId).trim()) ? String(churchId).trim() : 'default';
  if (!churchStates.has(cid)) {
    churchStates.set(cid, createDefaultStudioState(cid));
  }
  return churchStates.get(cid);
}

// Mobile Cameras & WebRTC State per Church
const churchCamStates = new Map();

function createDefaultCamState() {
  return {
    mobileCamsState: {
      1: { connected: false, name: 'Cámara 1 (Púlpito)', battery: null, fps: 30, res: '1080p', tally: 'IDLE', lastPing: 0 },
      2: { connected: false, name: 'Cámara 2 (Altar)', battery: null, fps: 30, res: '1080p', tally: 'IDLE', lastPing: 0 },
      3: { connected: false, name: 'Cámara 3 (Músicos)', battery: null, fps: 30, res: '1080p', tally: 'IDLE', lastPing: 0 },
      4: { connected: false, name: 'Cámara 4 (Móvil)', battery: null, fps: 30, res: '1080p', tally: 'IDLE', lastPing: 0 },
      5: { connected: false, name: 'Cámara 5 (Auxiliar)', battery: null, fps: 30, res: '1080p', tally: 'IDLE', lastPing: 0 }
    },
    currentTallyState: { programCam: 0, previewCam: 0 },
    camSignalsForStudio: [],
    camSignalsForPhones: { 1: [], 2: [], 3: [], 4: [], 5: [] },
    mobileCamLatestFrames: { 1: null, 2: null, 3: null, 4: null, 5: null }
  };
}

let defaultCamState = createDefaultCamState();
churchCamStates.set('default', defaultCamState);

function getChurchCamState(churchId) {
  const cid = (churchId && String(churchId).trim()) ? String(churchId).trim() : 'default';
  if (!churchCamStates.has(cid)) {
    churchCamStates.set(cid, createDefaultCamState());
  }
  return churchCamStates.get(cid);
}

let mobileCamsState = defaultCamState.mobileCamsState;
let currentTallyState = defaultCamState.currentTallyState;
const camSignalsForStudio = defaultCamState.camSignalsForStudio;
const camSignalsForPhones = defaultCamState.camSignalsForPhones;
const mobileCamLatestFrames = defaultCamState.mobileCamLatestFrames;

// Master RTMP / RTMPS Live Streaming State (Facebook Live & YouTube Live Multi-Destination)
let liveStreamState = {
  isStreaming: false,
  startTime: null,
  destinations: {
    youtube: { enabled: false, url: '', key: '' },
    facebook: { enabled: false, url: '', key: '' }
  },
  stats: {
    fps: 0,
    bitrate: 0,
    speed: '1x',
    totalBytes: 0,
    droppedFrames: 0,
    error: null
  }
};

let activeCloudflareTunnelUrl = '';
try {
  const initTunnelFile = path.join(__dirname, 'data', 'public_tunnel.json');
  if (fs.existsSync(initTunnelFile)) {
    const initTunnel = JSON.parse(fs.readFileSync(initTunnelFile, 'utf8'));
    if (initTunnel && initTunnel.active && initTunnel.url) {
      activeCloudflareTunnelUrl = initTunnel.url;
    }
  }
} catch (e) {}
let activeFfmpegProcess = null;
let activeStreamWebSocket = null;
let activeTvFfmpegProcess = null;
let tvFramePumpTimer = null;
let tvAudioPumpTimer = null;
let tvFmp4InitSegment = null;
let tvLatestFragment = null;
let tvFmp4Mime = 'video/mp4; codecs="avc1.42E01F, mp4a.40.2"';
let tvFragmentCount = 0;
const tvStreamClients = new Set();

// Connected SSE clients segmented by church (churchId -> Set of res)
const sseClientsByChurch = new Map();

function getChurchClients(churchId) {
  const cid = (churchId && String(churchId).trim()) ? String(churchId).trim() : 'default';
  if (!sseClientsByChurch.has(cid)) {
    sseClientsByChurch.set(cid, new Set());
  }
  return sseClientsByChurch.get(cid);
}

function broadcastSSE(event, data, targetChurchId = null) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  if (targetChurchId && targetChurchId !== '*') {
    const clients = sseClientsByChurch.get(targetChurchId);
    if (clients) {
      for (const client of clients) {
        try {
          client.write(payload);
        } catch (e) {
          clients.delete(client);
        }
      }
    }
  } else {
    // Broadcast to all churches
    for (const [, clients] of sseClientsByChurch.entries()) {
      for (const client of clients) {
        try {
          client.write(payload);
        } catch (e) {
          clients.delete(client);
        }
      }
    }
  }
}

// Background timer ticker per church
setInterval(() => {
  for (const [cid, st] of churchStates.entries()) {
    if (st.timerRunning && st.timerSeconds > 0) {
      st.timerSeconds--;
      broadcastSSE('timer', { seconds: st.timerSeconds, running: true }, cid);
    } else if (st.timerRunning && st.timerSeconds === 0) {
      st.timerRunning = false;
      broadcastSSE('timer', { seconds: 0, running: false }, cid);
    }
  }
}, 1000);

// SSE Keepalive Heartbeat: prevents Cloudflare tunnels, NAT routers, and Chrome from dropping idle connections
setInterval(() => {
  for (const [, clients] of sseClientsByChurch.entries()) {
    for (const client of clients) {
      try {
        client.write(': keepalive\n\n');
      } catch (e) {
        clients.delete(client);
      }
    }
  }
}, 10000);

function getLocalIpAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const k in interfaces) {
    for (const k2 in interfaces[k]) {
      const address = interfaces[k][k2];
      if (address.family === 'IPv4' && !address.internal) {
        addresses.push(address.address);
      }
    }
  }
  return addresses;
}

// Master Request Handler (shared by both HTTP and HTTPS listeners)
const requestHandler = (req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Org-Id, X-Church-Id');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  const parsedUrl = req.url.split('?')[0];

  // API 1: Local Network Info & Cloudflare / Public HTTPS Domain Details
  if (parsedUrl === '/api/info') {
    const ips = getLocalIpAddresses();
    const primaryIp = ips[0] || 'localhost';
    if (!activeCloudflareTunnelUrl) {
      try {
        const tFile = path.join(__dirname, 'data', 'public_tunnel.json');
        if (fs.existsSync(tFile)) {
          const tData = JSON.parse(fs.readFileSync(tFile, 'utf8'));
          if (tData.active && tData.url) activeCloudflareTunnelUrl = tData.url;
        }
      } catch (e) {}
    }
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const reqHostname = reqHost.split(':')[0].toLowerCase();
    const isPrivateOrLocalHost = !reqHostname ||
      reqHostname === 'localhost' ||
      reqHostname === '127.0.0.1' ||
      reqHostname === '::1' ||
      reqHostname.endsWith('.local') ||
      /^10\./.test(reqHostname) ||
      /^192\.168\./.test(reqHostname) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(reqHostname);
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const isPublicHttpsHost = !isPrivateOrLocalHost && (forwardedProto === 'https' || Boolean(process.env.RAILWAY_ENVIRONMENT) || Boolean(req.connection && req.connection.encrypted));
    const publicOrigin = isPublicHttpsHost ? `https://${reqHost}` : null;
    const publicUrl = activeCloudflareTunnelUrl || publicOrigin || null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      primaryIp,
      port: PORT,
      httpsPort: HTTPS_PORT,
      allIps: ips,
      publicOrigin,
      tunnelUrl: publicUrl,
      isTunnelActive: Boolean(publicUrl),
      remoteUrl: publicUrl ? `${publicUrl}/remote.html` : `http://${primaryIp}:${PORT}/remote.html`,
      localRemoteUrl: `http://${primaryIp}:${PORT}/remote.html`,
      stageUrl: publicUrl ? `${publicUrl}/stage.html` : `http://${primaryIp}:${PORT}/stage.html`,
      projectorUrl: `http://${primaryIp}:${PORT}/projector.html`,
      tvUrl: publicUrl ? `${publicUrl}/tv.html?room=Cuneros&mode=service` : `http://${primaryIp}:${PORT}/tv.html?room=Cuneros&mode=service`,
      localTvUrl: `http://${primaryIp}:${PORT}/tv.html?room=Cuneros&mode=service`,
      camUrls: {
        1: publicUrl ? `${publicUrl}/cam.html?id=1` : `http://${primaryIp}:${PORT}/cam.html?id=1`,
        2: publicUrl ? `${publicUrl}/cam.html?id=2` : `http://${primaryIp}:${PORT}/cam.html?id=2`,
        3: publicUrl ? `${publicUrl}/cam.html?id=3` : `http://${primaryIp}:${PORT}/cam.html?id=3`,
        4: publicUrl ? `${publicUrl}/cam.html?id=4` : `http://${primaryIp}:${PORT}/cam.html?id=4`
      },
      camHttpsUrls: {
        1: publicUrl ? `${publicUrl}/cam.html?id=1` : `https://${primaryIp}:${HTTPS_PORT}/cam.html?id=1`,
        2: publicUrl ? `${publicUrl}/cam.html?id=2` : `https://${primaryIp}:${HTTPS_PORT}/cam.html?id=2`,
        3: publicUrl ? `${publicUrl}/cam.html?id=3` : `https://${primaryIp}:${HTTPS_PORT}/cam.html?id=3`,
        4: publicUrl ? `${publicUrl}/cam.html?id=4` : `https://${primaryIp}:${HTTPS_PORT}/cam.html?id=4`
      }
    }));
    return;
  }

  // API 1.5: Cloudflare Tunnel Status & Registration
  if (parsedUrl === '/api/tunnel' && req.method === 'GET') {
    if (!activeCloudflareTunnelUrl) {
      try {
        const tFile = path.join(__dirname, 'data', 'public_tunnel.json');
        if (fs.existsSync(tFile)) {
          const tData = JSON.parse(fs.readFileSync(tFile, 'utf8'));
          if (tData.active && tData.url) activeCloudflareTunnelUrl = tData.url;
        }
      } catch (e) {}
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      active: Boolean(activeCloudflareTunnelUrl),
      url: activeCloudflareTunnelUrl || '',
      remoteUrl: activeCloudflareTunnelUrl ? `${activeCloudflareTunnelUrl}/remote.html` : '',
      stageUrl: activeCloudflareTunnelUrl ? `${activeCloudflareTunnelUrl}/stage.html` : '',
      tvUrl: activeCloudflareTunnelUrl ? `${activeCloudflareTunnelUrl}/tv.html?room=Cuneros&mode=service` : '',
      camUrl: activeCloudflareTunnelUrl ? `${activeCloudflareTunnelUrl}/cam.html?id=1` : ''
    }));
    return;
  }

  if (parsedUrl === '/api/tunnel/register' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        activeCloudflareTunnelUrl = payload.active ? (payload.url || '') : '';
        broadcastSSE('tunnel_update', { url: activeCloudflareTunnelUrl, active: Boolean(activeCloudflareTunnelUrl) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, active: Boolean(activeCloudflareTunnelUrl), url: activeCloudflareTunnelUrl }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API 2: Server-Sent Events (Live WiFi Push to phones/iPads/Studio per church)
  if (parsedUrl === '/api/events') {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const churchId = fullUrl.searchParams.get('church') || 'default';
    const clients = getChurchClients(churchId);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    while (clients.size >= 50) {
      const oldest = clients.values().next().value;
      if (!oldest) break;
      clients.delete(oldest);
      try { oldest.end(); } catch (e) {}
    }
    clients.add(res);

    // Send immediate current state for this church
    const st = getChurchState(churchId);
    const camSt = getChurchCamState(churchId);
    res.write(`event: state\ndata: ${JSON.stringify(st)}\n\n`);
    res.write(`event: cam_tally\ndata: ${JSON.stringify(camSt.currentTallyState)}\n\n`);
    if (st.layer1) {
      res.write(`event: layer1_update\ndata: ${JSON.stringify(st.layer1)}\n\n`);
    }
    if (st.currentSlidePayload) {
      res.write(`event: slide_payload\ndata: ${JSON.stringify(st.currentSlidePayload)}\n\n`);
    }

    req.on('close', () => {
      clients.delete(res);
    });
    return;
  }

  // API 3: Get Current State
  if (parsedUrl === '/api/state' && req.method === 'GET') {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const churchId = fullUrl.searchParams.get('church') || 'default';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getChurchState(churchId)));
    return;
  }

  // API 4: Sync Studio State from main index.html
  if (parsedUrl === '/api/sync' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        const churchId = payload.churchId || 'default';
        const st = getChurchState(churchId);

        if (typeof payload.itemIndex === 'number') st.itemIndex = payload.itemIndex;
        if (typeof payload.slideIndex === 'number') st.slideIndex = payload.slideIndex;
        if (typeof payload.isBlackout === 'boolean') st.isBlackout = payload.isBlackout;
        if (typeof payload.theme === 'string') st.theme = payload.theme;
        if (Array.isArray(payload.libraryItems)) {
          st.libraryItems = payload.libraryItems;
          if (payload.persistDb) {
            persistentDb.libraryItems = payload.libraryItems;
            savePersistentDatabase();
          }
        }
        if (payload.currentSlidePayload) {
          st.currentSlidePayload = payload.currentSlidePayload;
          broadcastSSE('slide_payload', payload.currentSlidePayload, churchId);
        }

        const lightweightState = {
          churchId,
          itemIndex: st.itemIndex,
          slideIndex: st.slideIndex,
          isBlackout: st.isBlackout,
          theme: st.theme,
          currentSlidePayload: st.currentSlidePayload,
          layer1: st.layer1,
          rundown: st.rundown
        };
        if (Array.isArray(payload.libraryItems)) {
          lightweightState.libraryItems = st.libraryItems;
        }
        broadcastSSE('state', lightweightState, churchId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // API 4.2: Capa 1 State Sync (Logos & Portadas for network projectors & stage screens)
  if (parsedUrl === '/api/layer1' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const churchId = payload.churchId || 'default';
        const st = getChurchState(churchId);
        st.layer1 = payload;
        broadcastSSE('layer1_update', payload, churchId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // API 4.5: Master Video Transport Control (Play, Pause, Restart, Seek, Loop, Mute across all screens)
  if (parsedUrl === '/api/video-control' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const cmd = JSON.parse(body);
        if (cmd) {
          const churchId = cmd.churchId || 'default';
          const st = getChurchState(churchId);
          if (st.currentSlidePayload) {
            st.currentSlidePayload.videoAction = cmd.action;
            if (typeof cmd.time === 'number') st.currentSlidePayload.currentTime = cmd.time;
            if (typeof cmd.loop === 'boolean') st.currentSlidePayload.videoLoop = cmd.loop;
            if (typeof cmd.muted === 'boolean') st.currentSlidePayload.videoMuted = cmd.muted;
            if (cmd.videoUrl) st.currentSlidePayload.videoUrl = cmd.videoUrl;
          }
          broadcastSSE('video_control', cmd, churchId);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // API 5: Receive Actions from Mobile Remote (Next slide, Prev slide, Timer, etc.)
  if (parsedUrl === '/api/action' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const churchId = data.churchId || 'default';
        const st = getChurchState(churchId);
        const action = data.action;

        if (action === 'next_slide') {
          st.isBlackout = false;
          const currentItem = st.libraryItems[st.itemIndex];
          if (currentItem && currentItem.slides) {
            if (st.slideIndex < currentItem.slides.length - 1) {
              st.slideIndex++;
            } else if (st.itemIndex < st.libraryItems.length - 1) {
              st.itemIndex++;
              st.slideIndex = 0;
            }
          }
        } else if (action === 'prev_slide') {
          st.isBlackout = false;
          if (st.slideIndex > 0) {
            st.slideIndex--;
          } else if (st.itemIndex > 0) {
            st.itemIndex--;
            const prevItem = st.libraryItems[st.itemIndex];
            st.slideIndex = (prevItem && prevItem.slides) ? prevItem.slides.length - 1 : 0;
          }
        } else if (action === 'set_slide') {
          st.isBlackout = false;
          if (typeof data.itemIndex === 'number') st.itemIndex = data.itemIndex;
          if (typeof data.slideIndex === 'number') st.slideIndex = data.slideIndex;
        } else if (action === 'blackout') {
          st.isBlackout = (typeof data.isBlackout === 'boolean') ? data.isBlackout : !st.isBlackout;
        } else if (action === 'timer_start') {
          st.timerRunning = true;
        } else if (action === 'timer_pause') {
          st.timerRunning = false;
        } else if (action === 'timer_reset') {
          st.timerSeconds = typeof data.seconds === 'number' ? data.seconds : 2100;
          st.timerRunning = false;
        } else if (action === 'timer_adjust') {
          const delta = typeof data.delta === 'number' ? data.delta : 0;
          st.timerSeconds = Math.max(0, st.timerSeconds + delta);
        } else if (action === 'stage_message') {
          st.stageMessage = data.message || '';
        } else if (action === 'set_tv_mode') {
          st.tvMode = data.mode || 'LOBBY';
        } else if (action === 'set_tv_alert') {
          st.tvAlert = data.alert || '';
        } else if (action === 'set_tv_service_live') {
          const nextActive = Boolean(data.active);
          st.tvServiceLive = nextActive;
          if (nextActive) {
            startTvFfmpegBroadcast();
          } else {
            stopTvFfmpegBroadcast();
          }
        }

        const isSlideMutation = (action === 'next_slide' || action === 'prev_slide' || action === 'set_slide' || action === 'blackout');
        const stateEventPayload = isSlideMutation
          ? st
          : {
              churchId,
              timerSeconds: st.timerSeconds,
              timerRunning: st.timerRunning,
              stageMessage: st.stageMessage,
              tvMode: st.tvMode,
              tvAlert: st.tvAlert,
              tvServiceLive: st.tvServiceLive
            };
        broadcastSSE('state', stateEventPayload, churchId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, state: st }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // =========================================================================
  // OMNICAST MOBILE CAM: WEBRTC SIGNALING & TALLY ENDPOINTS
  // =========================================================================

  // Endpoint: Exchange WebRTC Signal (Offer / Answer / ICE Candidate)
  if (parsedUrl === '/api/cam/signal' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const sig = JSON.parse(body);
        const churchId = sig.churchId || 'default';
        const camSt = getChurchCamState(churchId);
        const camId = parseInt(sig.camId || 1, 10);

        // De-mDNS any .local candidates ONLY on local LAN (never overwrite with Docker internal IP on Railway/cloud)
        const reqHostSig = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0].toLowerCase();
        const isLocalLanHost = !process.env.RAILWAY_ENVIRONMENT && (
          !reqHostSig ||
          reqHostSig === 'localhost' ||
          reqHostSig === '127.0.0.1' ||
          reqHostSig.endsWith('.local') ||
          /^10\./.test(reqHostSig) ||
          /^192\.168\./.test(reqHostSig) ||
          /^172\.(1[6-9]|2\d|3[0-1])\./.test(reqHostSig)
        );
        if (isLocalLanHost) {
          const primaryIp = getLocalIpAddresses()[0] || '127.0.0.1';
          const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').replace(/^.*:/, '');
          const targetIp = (sig.from === 'phone') ? (clientIp || primaryIp) : primaryIp;

          if (sig.candidate && typeof sig.candidate.candidate === 'string') {
            sig.candidate.candidate = sig.candidate.candidate.replace(/[a-f0-9-]+\.local/gi, targetIp);
          }
          if (sig.sdp && typeof sig.sdp.sdp === 'string') {
            sig.sdp.sdp = sig.sdp.sdp.replace(/[a-f0-9-]+\.local/gi, targetIp);
          }
        }

        if (sig.from === 'phone') {
          camSt.camSignalsForStudio.push(sig);
          broadcastSSE('cam_signal', sig, churchId);
        } else if (sig.from === 'studio') {
          if (!camSt.camSignalsForPhones[camId]) camSt.camSignalsForPhones[camId] = [];
          camSt.camSignalsForPhones[camId].push(sig);
          broadcastSSE('cam_signal', sig, churchId);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Endpoint: Direct HTTPS POST Frame Ingest (zero-fail video stream from phone)
  if (parsedUrl === '/api/cam/frame' && req.method === 'POST') {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const churchId = fullUrl.searchParams.get('church') || 'default';
    const camSt = getChurchCamState(churchId);
    const camId = parseInt(fullUrl.searchParams.get('cam') || '1', 10);
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const buffer = Buffer.concat(chunks);
      if (buffer.length > 0) {
        camSt.mobileCamLatestFrames[camId] = buffer;
        if (camSt.mobileCamsState[camId]) {
          camSt.mobileCamsState[camId].connected = true;
          camSt.mobileCamsState[camId].lastPing = Date.now();
        }
        const recKey = `${churchId}_${camId}`;
        const recs = mobileCamReceiversMap.get(recKey);
        if (recs && recs.size > 0) {
          for (const r of recs) {
            if (r.readyState === WebSocket.OPEN) {
              r.send(buffer, { binary: true });
            }
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    return;
  }

  // Endpoint: Fetch Latest Frame (polling fallback for studio canvas)
  if (parsedUrl === '/api/cam/frame' && req.method === 'GET') {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const churchId = fullUrl.searchParams.get('church') || 'default';
    const camSt = getChurchCamState(churchId);
    const camId = parseInt(fullUrl.searchParams.get('cam') || '1', 10);
    const buf = camSt.mobileCamLatestFrames[camId];
    if (buf && buf.length > 0) {
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Content-Length': buf.length
      });
      res.end(buf);
    } else {
      res.writeHead(204);
      res.end();
    }
    return;
  }

  // Endpoint: Poll WebRTC Signals & Tally Status
  if (parsedUrl === '/api/cam/poll' && req.method === 'GET') {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const churchId = fullUrl.searchParams.get('church') || 'default';
    const camSt = getChurchCamState(churchId);
    const camId = parseInt(fullUrl.searchParams.get('id') || '1', 10);
    const from = fullUrl.searchParams.get('from') || 'phone';

    let signals = [];
    if (from === 'phone') {
      // Phone is asking for signals from studio
      signals = camSt.camSignalsForPhones[camId] || [];
      camSt.camSignalsForPhones[camId] = [];
    } else {
      // Studio is asking for signals from phones
      signals = camSt.camSignalsForStudio.splice(0, camSt.camSignalsForStudio.length);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      signals,
      tally: camSt.currentTallyState,
      cams: camSt.mobileCamsState
    }));
    return;
  }

  // Endpoint: Update Mobile Camera Telemetry (Battery, Device Name, etc.)
  if (parsedUrl === '/api/cam/status' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const status = JSON.parse(body);
        const churchId = status.churchId || 'default';
        const camSt = getChurchCamState(churchId);
        const camId = parseInt(status.camId || 1, 10);
        if (camSt.mobileCamsState[camId]) {
          camSt.mobileCamsState[camId].connected = true;
          camSt.mobileCamsState[camId].lastPing = Date.now();
          if (status.battery !== undefined) camSt.mobileCamsState[camId].battery = status.battery;
          if (status.facingMode) camSt.mobileCamsState[camId].facingMode = status.facingMode;
          if (status.userAgent) camSt.mobileCamsState[camId].userAgent = status.userAgent;
        }
        broadcastSSE('cam_status', { camId, status: camSt.mobileCamsState[camId] }, churchId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Endpoint: Request Phone to Renegotiate/Re-send Offer
  if (parsedUrl === '/api/cam/renegotiate' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const churchId = payload.churchId || 'default';
        const camSt = getChurchCamState(churchId);
        const targetCams = (payload.camId === 'all' || !payload.camId) ? [1, 2, 3, 4] : [parseInt(payload.camId, 10)];
        targetCams.forEach(id => {
          if (!camSt.camSignalsForPhones[id]) camSt.camSignalsForPhones[id] = [];
          camSt.camSignalsForPhones[id].push({ type: 'renegotiate', camId: id });
        });
        broadcastSSE('cam_renegotiate', payload, churchId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Endpoint: Update Live Tally from Studio
  if (parsedUrl === '/api/cam/tally' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const tally = JSON.parse(body);
        const churchId = tally.churchId || 'default';
        const camSt = getChurchCamState(churchId);
        camSt.currentTallyState.programCam = parseInt(tally.programCam || 0, 10);
        camSt.currentTallyState.previewCam = parseInt(tally.previewCam || 0, 10);
        broadcastSSE('cam_tally', camSt.currentTallyState, churchId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, tally: camSt.currentTallyState }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // API 6: Service Recap (Post-Culto & CCLI Licensing Audit)
  if (parsedUrl === '/api/recap') {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(studioState.lastServiceRecap || { status: 'empty' }));
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        try {
          const recapData = JSON.parse(body);
          studioState.lastServiceRecap = recapData;
          broadcastSSE('recap', recapData);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, message: 'Recap guardado en servidor' }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
  }
  // =========================================================================
  // MASTER RTMP / RTMPS LIVE STREAMING PIPELINE (FACEBOOK LIVE & YOUTUBE LIVE)
  // Endpoint: Local Smart TV Service Broadcast Status
  if (parsedUrl === '/api/tv/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      active: Boolean(studioState.tvServiceLive && activeTvFfmpegProcess),
      tvMode: studioState.tvMode,
      clients: tvStreamClients.size,
      hasInit: Boolean(tvFmp4InitSegment),
      mime: tvFmp4Mime,
      fragments: tvFragmentCount,
      hlsUrl: '/tv-hls/live.m3u8'
    }));
    return;
  }

  // Endpoint: Get Live Streaming Status & Real Telemetry
  if (parsedUrl === '/api/stream/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      isStreaming: liveStreamState.isStreaming,
      startTime: liveStreamState.startTime,
      stats: liveStreamState.stats,
      destinations: liveStreamState.destinations,
      hasFfmpeg: hasFfmpeg(),
      ffmpegPath: getFfmpegPath(),
      platform: process.platform
    }));
    return;
  }

  // Endpoint: Fetch Current Stream Frame being sent to FFmpeg (Instant Live Inspection)
  if (parsedUrl === '/api/stream/frame' && req.method === 'GET') {
    if (currentFrameJpeg && currentFrameJpeg.length > 100) {
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Content-Length': currentFrameJpeg.length
      });
      res.end(currentFrameJpeg);
    } else {
      res.writeHead(204);
      res.end();
    }
    return;
  }

  // Endpoint: Client-Side Stream Diagnostic Logger
  if (parsedUrl === '/api/stream/client-log' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        console.log(`[Client Stream Log] ${data.event}:`, JSON.stringify(data.details || {}));
      } catch (e) {
        console.log('[Client Stream Log Raw]:', body);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // Endpoint: Start Live RTMP/RTMPS Stream via FFmpeg (HTTP Compatibility)
  if (parsedUrl === '/api/stream/start' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const dest = JSON.parse(body || '{}');
        const yt = dest.youtube || {};
        const fb = dest.facebook || {};
        const targetNames = [];
        const resolvedFb = resolveLatestFacebookKey(fb.key);
        if (fb.enabled && resolvedFb) {
          targetNames.push('Facebook Live');
          if (!fb.key) fb.key = resolvedFb;
        }
        const resolvedYt = resolveLatestYouTubeKey(yt.key);
        if (!dest.localTest && yt.enabled && resolvedYt) {
          targetNames.push('YouTube Live');
          if (!yt.key) yt.key = resolvedYt;
        }
        if (dest.localTest) {
          targetNames.push('Prueba Local');
        }
        if (targetNames.length === 0) {
          const errPayload = JSON.stringify({ error: 'No hay destinos de transmisión con clave válida configurada. Ingresa tu clave en Ajustes > Destinos.' });
          res.writeHead(400, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(errPayload) });
          res.end(errPayload);
          return;
        }

        // Send HTTP 200 response FIRST before spawning FFmpeg so child_process.spawn on Windows
        // never inherits the open HTTP socket handle or delays the response to the browser!
        const okPayload = JSON.stringify({
          success: true,
          message: `Transmisión iniciada exitosamente a ${targetNames.join(' y ')}`,
          destinations: targetNames
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(okPayload),
          'Cache-Control': 'no-cache'
        });
        res.end(okPayload);

        setTimeout(() => {
          startFfmpegStream(dest, null);
        }, 10);
      } catch (err) {
        const errPayload = JSON.stringify({ error: err.message });
        res.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(errPayload) });
        res.end(errPayload);
      }
    });
    return;
  }

  // Endpoint: Stop Live Stream (HTTP Fallback)
  if (parsedUrl === '/api/stream/stop' && req.method === 'POST') {
    const okPayload = JSON.stringify({ success: true, stopped: true });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(okPayload) });
    res.end(okPayload);
    setTimeout(() => stopFfmpegStream(), 5);
    return;
  }

  // Endpoint: Ingest Live Binary Stream Chunks (HTTP Compatibility)
  if (parsedUrl === '/api/stream/chunk' && req.method === 'POST') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const buffer = Buffer.concat(chunks);
      if (buffer.length > 0) {
        writeChunkToFfmpeg(buffer, 'HTTP');
      }
      const okPayload = JSON.stringify({ ok: true, bytes: liveStreamState.stats.totalBytes });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(okPayload) });
      res.end(okPayload);
    });
    return;
  }

  // Endpoint: Verify RTMP Targets Health (Diagnostic Tool for Facebook & YouTube)
  if (parsedUrl === '/api/stream/verify-targets' && req.method === 'GET') {
    loadPersistentDatabase();
    const cfg = persistentDb.streamingConfig || {};
    const fb = cfg.facebook || {};
    const yt = cfg.youtube || {};
    const resolvedFb = resolveLatestFacebookKey(fb.key);
    const resolvedYt = resolveLatestYouTubeKey(yt.key);

    const report = {
      success: true,
      ffmpeg: {
        available: hasFfmpeg(),
        path: getFfmpegPath(),
        platform: process.platform
      },
      facebook: {
        enabled: Boolean(fb.enabled),
        configured: Boolean(resolvedFb),
        keyMasked: resolvedFb ? `${resolvedFb.substring(0, 7)}...${resolvedFb.substring(resolvedFb.length - 4)}` : null,
        url: (fb.url || 'rtmps://rtmp-api.facebook.com:443/rtmp/').trim(),
        status: resolvedFb ? 'Listo para transmitir' : 'Falta ingresar la clave de Facebook Live'
      },
      youtube: {
        enabled: Boolean(yt.enabled),
        configured: Boolean(resolvedYt),
        keyMasked: resolvedYt ? `${resolvedYt.substring(0, 4)}...${resolvedYt.substring(resolvedYt.length - 4)}` : null,
        url: (yt.url || 'rtmp://a.rtmp.youtube.com/live2').trim(),
        status: resolvedYt ? 'Listo para transmitir' : 'Falta ingresar la clave de YouTube Live en Ajustes > Destinos'
      }
    };
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(report));
    return;
  }

  // Endpoint: Get Recent FFmpeg Streaming Logs
  if (parsedUrl === '/api/stream/logs' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({
      success: true,
      isStreaming: liveStreamState.isStreaming,
      stats: liveStreamState.stats,
      logs: recentFfmpegLogs
    }));
    return;
  }

  // Endpoint: Test FFmpeg Live Pipeline (Diagnostic test to verify RTMP handshake or null encoding)
  if (parsedUrl === '/api/stream/test-pipeline' && req.method === 'GET') {
    (async () => {
      loadPersistentDatabase();
      const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const mode = fullUrl.searchParams.get('mode') || 'live';
      const cfg = persistentDb.streamingConfig || {};
      const fb = cfg.facebook || {};
      const yt = cfg.youtube || {};
      const resolvedFb = resolveLatestFacebookKey(fb.key);
      const resolvedYt = resolveLatestYouTubeKey(yt.key);
      const ffmpegPath = getFfmpegPath();

      if (!hasFfmpeg()) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'FFmpeg no disponible en este servidor', logs: [] }));
        return;
      }

      let outFormat = ['-f', 'flv'];
      let targetUrl = '';
      let targetName = 'Facebook Live';

      if (mode === 'null') {
        outFormat = ['-f', 'null', '-'];
        targetUrl = '';
        targetName = 'Codificador x264/AAC Local (Sin red)';
      } else {
        const wantTarget = (fullUrl.searchParams.get('target') || '').toLowerCase();
        const fbTarget = (resolvedFb && !resolvedFb.startsWith('fb-test-key') && resolvedFb !== 'FB-1049284729184712-live')
          ? {
              name: 'Facebook Live',
              url: (fb.url || 'rtmps://rtmp-api.facebook.com:443/rtmp/').endsWith('/')
                ? `${fb.url || 'rtmps://rtmp-api.facebook.com:443/rtmp/'}${resolvedFb}`
                : `${fb.url || 'rtmps://rtmp-api.facebook.com:443/rtmp/'}/${resolvedFb}`
            }
          : null;
        const ytTarget = (resolvedYt && !resolvedYt.startsWith('yt-test-key') && resolvedYt !== 'yt-live-9382-7712-4412-omni')
          ? {
              name: 'YouTube Live',
              url: (yt.url || 'rtmp://a.rtmp.youtube.com/live2').endsWith('/')
                ? `${yt.url || 'rtmp://a.rtmp.youtube.com/live2'}${resolvedYt}`
                : `${yt.url || 'rtmp://a.rtmp.youtube.com/live2'}/${resolvedYt}`
            }
          : null;
        const testTarget = wantTarget === 'youtube' ? ytTarget
          : wantTarget === 'facebook' ? fbTarget
          : (fbTarget || ytTarget);

        if (!testTarget) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'No hay ninguna clave válida configurada para Facebook ni YouTube.', logs: [] }));
          return;
        }
        targetName = testTarget.name;
        targetUrl = testTarget.url;
      }

      let testRelay = null;
      if (targetUrl && (targetUrl.startsWith('rtmps://') || targetUrl.startsWith('rtmp://'))) {
        testRelay = await createLocalTlsRtmpRelay(targetUrl);
        targetUrl = testRelay.url;
      }

      const testArgs = [
        '-thread_queue_size', '1024',
        '-f', 'lavfi',
        '-i', 'color=c=blue:s=1280x720:r=30',
        '-f', 'lavfi',
        '-i', 'anullsrc=r=44100:cl=stereo',
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-tune', 'zerolatency',
        '-threads', '2',
        '-b:v', '2000k',
        '-pix_fmt', 'yuv420p',
        '-g', '60',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ar', '44100',
        '-t', '3',
        '-rw_timeout', '15000000',
        ...outFormat
      ];
      if (targetUrl) testArgs.push(targetUrl);

      const testLogs = [];
      console.log(`[Diagnostic Pipeline] Testing 3s live stream (${targetName})...`);
      const proc = spawn(ffmpegPath, testArgs);
      proc.stderr.on('data', d => {
        const lines = d.toString().split(/\r?\n/).filter(Boolean);
        for (const l of lines) {
          testLogs.push(l.trim());
          addFfmpegLog(`[Test] ${l.trim()}`);
        }
      });
      proc.on('close', (code, signal) => {
        if (testRelay) {
          try { testRelay.close(); } catch (e) {}
        }
        const connected = code === 0 || testLogs.some(l => l.includes('Output #0') || l.includes('frame='));
        console.log(`[Diagnostic Pipeline] Test ended: code=${code}, signal=${signal}, connected=${connected}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: connected,
          code,
          signal,
          target: targetName,
          logs: testLogs
        }));
      });
      proc.on('error', err => {
        if (testRelay) {
          try { testRelay.close(); } catch (e) {}
        }
        console.error('[Diagnostic Pipeline Error]:', err.message);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message, logs: testLogs }));
      });
    })().catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    });
    return;
  }

  // Endpoint: Get Persistent Streaming Config (Shared across all connected devices)
  if (parsedUrl === '/api/stream/config' && req.method === 'GET') {
    loadPersistentDatabase();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ success: true, config: persistentDb.streamingConfig }));
    return;
  }

  // Endpoint: Save Persistent Streaming Config (Shared across all connected devices)
  if (parsedUrl === '/api/stream/config' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        // Ignore legacy un-reloaded tabs stuck in the old 350ms auto-post loop (which lack payload.v >= 2)
        if (!payload.v || payload.v < 2) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, config: persistentDb.streamingConfig, ignoredLegacyLoop: true }));
          return;
        }
        if (payload.facebook && typeof payload.facebook.key === 'string') payload.facebook.key = sanitizeStreamKey(payload.facebook.key);
        if (payload.youtube && typeof payload.youtube.key === 'string') payload.youtube.key = sanitizeStreamKey(payload.youtube.key);
        persistentDb.streamingConfig = {
          youtube: payload.youtube || persistentDb.streamingConfig.youtube,
          facebook: payload.facebook || persistentDb.streamingConfig.facebook,
          localTest: Boolean(payload.localTest)
        };
        savePersistentDatabase();
        broadcastSSE('streaming_config_update', persistentDb.streamingConfig);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, config: persistentDb.streamingConfig }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Endpoint: Same-Origin HTTP 206 Byte-Range Proxy for Google Drive MP4 Videos
  // Allows <video> + WebAudio (createMediaElementSource) + Canvas drawImage to stream Google Drive videos live to Facebook & YouTube
  if (parsedUrl === '/api/proxy/gdrive' && (req.method === 'GET' || req.method === 'HEAD')) {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const fileId = (fullUrl.searchParams.get('id') || '').trim();
    if (!fileId || !/^[A-Za-z0-9_-]+$/.test(fileId)) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid Google Drive file ID');
      return;
    }
    const targetDriveUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
    const fetchDriveStream = (urlToFetch, redirectsLeft = 4) => {
      const reqHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      };
      if (req.headers.range) {
        reqHeaders['Range'] = req.headers.range;
      }
      const upstreamReq = https.get(urlToFetch, { rejectUnauthorized: false, headers: reqHeaders }, (upRes) => {
        if ([301, 302, 303, 307, 308].includes(upRes.statusCode) && upRes.headers.location && redirectsLeft > 0) {
          upRes.resume();
          fetchDriveStream(upRes.headers.location, redirectsLeft - 1);
          return;
        }
        const outHeaders = {
          'Content-Type': upRes.headers['content-type'] || 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
          'Cache-Control': 'public, max-age=3600'
        };
        if (upRes.headers['content-length']) outHeaders['Content-Length'] = upRes.headers['content-length'];
        if (upRes.headers['content-range']) outHeaders['Content-Range'] = upRes.headers['content-range'];
        res.writeHead(upRes.statusCode || 200, outHeaders);
        if (req.method === 'HEAD') {
          upRes.resume();
          res.end();
          return;
        }
        upRes.pipe(res);
        req.on('close', () => {
          try { upRes.destroy(); } catch (e) {}
        });
      });
      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end('Upstream Google Drive stream error: ' + err.message);
        }
      });
    };
    fetchDriveStream(targetDriveUrl);
    return;
  }

  // =========================================================================
  // CANONICAL BIBLE RVR1960 API ENDPOINTS
  // =========================================================================

  // Endpoint: Raw Bible JSON datasets (RVR1960 & RVA1909 Antigua)
  if ((parsedUrl === '/data/bible_rvr1960.json' || parsedUrl === '/bible_rvr1960.json') && req.method === 'GET') {
    if (fs.existsSync(BIBLE_FILE)) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
      fs.createReadStream(BIBLE_FILE).pipe(res);
      return;
    }
  }
  if ((parsedUrl === '/data/bible_rva1909.json' || parsedUrl === '/bible_rva1909.json') && req.method === 'GET') {
    if (fs.existsSync(BIBLE_1909_FILE)) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
      fs.createReadStream(BIBLE_1909_FILE).pipe(res);
      return;
    }
  }

  // =========================================================================
  // STRONG'S CONCORDANCE & LEXICON API ENDPOINTS (HEBREW & GREEK IN SPANISH)
  // =========================================================================
  if ((parsedUrl === '/data/strong_dictionary_es.json' || parsedUrl === '/strong_dictionary_es.json') && req.method === 'GET') {
    if (fs.existsSync(STRONG_DICT_FILE)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      fs.createReadStream(STRONG_DICT_FILE).pipe(res);
      return;
    }
  }

  if (parsedUrl === '/api/strong/search' && req.method === 'GET') {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const q = fullUrl.searchParams.get('q') || '';
    const lang = fullUrl.searchParams.get('lang') || 'all';
    const limit = parseInt(fullUrl.searchParams.get('limit') || '30', 10);
    const results = searchStrongDictionary(q, lang, limit);
    const payload = JSON.stringify({
      success: true,
      query: q,
      lang,
      count: results.length,
      results
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(payload);
    return;
  }

  if (parsedUrl === '/api/strong/entry' && req.method === 'GET') {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const rawId = String(fullUrl.searchParams.get('id') || '').trim().toUpperCase();
    const m = rawId.match(/^([HG])0*(\d{1,4})$/);
    const normId = m ? `${m[1]}${parseInt(m[2], 10)}` : rawId;
    ensureStrongDictionaryLoaded();
    const found = strongSearchIndex ? strongSearchIndex.find(x => x.id === normId) : null;
    if (!found) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: false, error: 'Código Strong no encontrado' }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(JSON.stringify({ success: true, entry: serializeStrongEntry(found) }));
    return;
  }

  // Endpoint: Get Complete Bible Chapter (supports version=rvr1960 | rva1909)
  if (parsedUrl === '/api/bible/chapter' && req.method === 'GET') {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const rawBook = (fullUrl.searchParams.get('book') || 'juan').toLowerCase().trim();
    const chapterNum = parseInt(fullUrl.searchParams.get('chapter') || '1', 10);
    const { key: verKey, label: verLabel, db: targetBibleDb } = resolveServerBibleDataset(fullUrl.searchParams.get('version'));
    
    let bookKey = BIBLE_BOOK_ALIASES[rawBook] || BIBLE_BOOK_ALIASES[rawBook.replace(/\s+/g, '')];
    if (!bookKey) {
      const clean = rawBook.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, '');
      bookKey = BIBLE_BOOK_ALIASES[clean] || 'juan';
    }

    const bookName = BIBLE_CANONICAL_NAMES[bookKey] || bookKey;
    let verses = [];
    if (targetBibleDb && targetBibleDb[bookKey]) {
      const chapIdx = Math.max(0, Math.min(targetBibleDb[bookKey].length - 1, chapterNum - 1));
      verses = targetBibleDb[bookKey][chapIdx] || [];
    }

    const payload = JSON.stringify({
      success: true,
      version: verKey,
      versionLabel: verLabel,
      bookKey,
      bookName,
      chapter: chapterNum,
      totalChapters: (targetBibleDb && targetBibleDb[bookKey]) ? targetBibleDb[bookKey].length : 0,
      verses: verses.map((text, idx) => ({ num: idx + 1, text }))
    });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
    res.end(payload);
    return;
  }

  // Endpoint: Search / Parse Bible Verse by Citation (e.g., "Juan 3:16", "Salmos 23:1-3")
  if (parsedUrl === '/api/bible/verse' && req.method === 'GET') {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const query = fullUrl.searchParams.get('query') || fullUrl.searchParams.get('q') || 'Juan 3:16';
    const { key: verKey, label: verLabel, db: targetBibleDb } = resolveServerBibleDataset(fullUrl.searchParams.get('version'));
    
    const parsed = parseBibleCitation(query);
    if (!parsed || !targetBibleDb || !targetBibleDb[parsed.bookKey]) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Pasaje no encontrado', query }));
      return;
    }

    const chapArr = targetBibleDb[parsed.bookKey][parsed.chapter - 1];
    if (!chapArr) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: `El capítulo ${parsed.chapter} no existe en ${parsed.bookKey}`, query }));
      return;
    }

    const start = Math.max(1, parsed.startVerse);
    const end = Math.min(chapArr.length, parsed.endVerse);
    const selectedVerses = chapArr.slice(start - 1, end);
    const bookName = BIBLE_CANONICAL_NAMES[parsed.bookKey] || parsed.bookKey;
    const refStr = start === end ? `${bookName} ${parsed.chapter}:${start}` : `${bookName} ${parsed.chapter}:${start}-${end}`;

    const text = selectedVerses.join(' ');
    const payload = JSON.stringify({
      success: true,
      version: verKey,
      versionLabel: verLabel,
      citation: refStr,
      title: refStr.toUpperCase(),
      text,
      subText: `${refStr} (${verLabel})`,
      badge: refStr.toUpperCase(),
      bookKey: parsed.bookKey,
      chapter: parsed.chapter,
      startVerse: start,
      endVerse: end,
      verses: selectedVerses.map((t, i) => ({ num: start + i, text: t }))
    });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
    res.end(payload);
    return;
  }

  // Endpoint: Get All 66 Bible Books Metadata
  if (parsedUrl === '/api/bible/books' && req.method === 'GET') {
    const books = Object.keys(BIBLE_CANONICAL_NAMES).map(key => {
      const chaps = (bibleRvr1960 && bibleRvr1960[key]) ? bibleRvr1960[key].length : 0;
      return {
        id: key,
        name: BIBLE_CANONICAL_NAMES[key],
        chapters: chaps
      };
    });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' });
    res.end(JSON.stringify({ success: true, books }));
    return;
  }

  // =========================================================================
  // PERSISTENT DATABASE & MEDIA / VIDEO UPLOAD ENGINE (LETRAS & VIDEOS)
  // =========================================================================

  // =========================================================================
  // ROLE-BASED ACCESS CONTROL & AUTHENTICATION API (/api/auth/* & subusers)
  // =========================================================================
  const normalizeAuthStr = (v) => String(v || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  function buildAuthSessionForUser(inputUser, inputPwd, skipPasswordCheck = false) {
    loadPersistentDatabase();
    const uRaw = String(inputUser || '').trim().toLowerCase();
    const uNorm = normalizeAuthStr(uRaw);
    const p = String(inputPwd || '').trim();
    if (!uRaw) return { ok: false, status: 400, error: 'Ingresa tu usuario.' };
    if (!skipPasswordCheck && !p) return { ok: false, status: 401, error: 'Ingresa tu contraseña.' };

    // 1. Super Admin
    const superAdminAliases = ['admin', 'oficinas', 'oficina', 'hq', 'master', 'bunker', 'superadmin', 'admin@iglesianacional.org'];
    if (superAdminAliases.includes(uRaw) || uRaw.includes('superadmin')) {
      const validSuperPwds = [process.env.SUPERADMIN_PASSWORD, 'YoYo158087'].filter(Boolean);
      if (skipPasswordCheck || validSuperPwds.includes(p)) {
        return {
          ok: true,
          account: {
            id: 'super-admin',
            username: 'admin',
            email: 'admin@iglesianacional.org',
            name: '🏛️ Búnker Super Admin (Master Global)',
            shortName: 'Super Admin',
            operator: 'Super Admin',
            role: 'SUPER ADMINISTRADOR GLOBAL',
            avatar: 'SA',
            avatarBg: 'from-amber-500 to-yellow-600',
            dotColor: 'w-2 h-2 rounded-full bg-amber-400 animate-pulse',
            isSuperAdmin: true,
            isOrgAdmin: false,
            isChurch: false,
            isChurchAdmin: false,
            isSubUser: false,
            allowedTabs: null,
            defaultTab: 'hq',
            isMusicianOnly: false,
            tenantKey: 'hq'
          }
        };
      }
      return { ok: false, status: 401, error: 'Contraseña incorrecta para Super Admin.' };
    }

    // 2. Organization Admin
    const orgs = persistentDb.organizations || [];
    const matchedOrg = orgs.find(o => {
      return normalizeAuthStr(o.username) === uNorm ||
             String(o.adminEmail || '').trim().toLowerCase() === uRaw ||
             normalizeAuthStr(o.slug) === uNorm ||
             String(o.id || '').trim().toLowerCase() === uRaw ||
             normalizeAuthStr(o.name) === uNorm;
    });
    if (matchedOrg) {
      const expectedPwd = String(matchedOrg.password || '').trim();
      if (skipPasswordCheck || (expectedPwd && p === expectedPwd) || (!expectedPwd && p === 'YoYo158087')) {
        return {
          ok: true,
          account: {
            id: matchedOrg.id,
            orgId: matchedOrg.id,
            orgName: matchedOrg.name,
            username: matchedOrg.username,
            email: matchedOrg.adminEmail,
            name: `🏢 ${matchedOrg.name}`,
            shortName: matchedOrg.name,
            operator: matchedOrg.adminEmail || matchedOrg.username,
            role: `ORGANIZACIÓN: ${matchedOrg.name}`,
            avatar: (matchedOrg.name || 'OR').substring(0, 2).toUpperCase(),
            avatarBg: 'from-blue-600 to-indigo-700',
            dotColor: 'w-2 h-2 rounded-full bg-sky-400',
            isSuperAdmin: false,
            isOrgAdmin: true,
            isChurch: false,
            isChurchAdmin: false,
            isSubUser: false,
            allowedTabs: null,
            defaultTab: 'hq',
            isMusicianOnly: false,
            tenantKey: matchedOrg.slug || matchedOrg.id
          }
        };
      }
      return { ok: false, status: 401, error: 'Contraseña incorrecta para esta Organización.' };
    }

    // 3. Church Sub-User (Operadores por rol: hebron.letras, hebron.switcher, hebron.musicos, etc.)
    const allChurches = persistentDb.churches || [];
    for (const ch of allChurches) {
      const subUsers = Array.isArray(ch.subUsers) ? ch.subUsers : [];
      const matchedSub = subUsers.find(su =>
        normalizeAuthStr(su.username) === uNorm ||
        (su.email && String(su.email).trim().toLowerCase() === uRaw)
      );
      if (matchedSub) {
        if (matchedSub.active === false) {
          return { ok: false, status: 403, error: 'Este usuario está desactivado por el administrador de la iglesia.' };
        }
        const expectedSubPwd = String(matchedSub.password || '').trim();
        if (skipPasswordCheck || (expectedSubPwd && p === expectedSubPwd)) {
          const allowedTabs = Array.isArray(matchedSub.allowedTabs) && matchedSub.allowedTabs.length > 0
            ? matchedSub.allowedTabs
            : (matchedSub.roleKey ? [matchedSub.roleKey] : ['letras']);
          const isMusicianOnly = Boolean(matchedSub.isMusicianOnly || (allowedTabs.length === 1 && allowedTabs[0] === 'musicos'));
          const defaultTab = matchedSub.defaultTab || allowedTabs[0] || 'letras';
          const roleLabel = matchedSub.roleLabel || matchedSub.displayName || matchedSub.roleKey || 'Operador';
          return {
            ok: true,
            account: {
              id: matchedSub.id || `sub-${ch.id}-${matchedSub.username}`,
              subUserId: matchedSub.id || `sub-${ch.id}-${matchedSub.username}`,
              churchId: ch.id,
              type: ch.type,
              orgId: ch.orgId || null,
              orgName: ch.orgName || '',
              username: matchedSub.username,
              email: matchedSub.email || ch.email || '',
              name: ch.name,
              shortName: ch.name,
              operator: matchedSub.displayName || roleLabel,
              role: `🔒 ${roleLabel}`,
              roleKey: matchedSub.roleKey || defaultTab,
              roleLabel: roleLabel,
              avatar: (matchedSub.displayName || roleLabel || 'OP').substring(0, 2).toUpperCase(),
              avatarBg: isMusicianOnly ? 'from-purple-600 to-indigo-600' : 'from-amber-500 to-orange-600',
              dotColor: isMusicianOnly ? 'w-2 h-2 rounded-full bg-purple-400' : 'w-2 h-2 rounded-full bg-amber-400',
              isSuperAdmin: false,
              isOrgAdmin: false,
              isChurch: true,
              isChurchAdmin: false,
              isSubUser: true,
              allowedTabs: allowedTabs,
              defaultTab: defaultTab,
              isMusicianOnly: isMusicianOnly,
              tenantKey: ch.id
            }
          };
        }
        return { ok: false, status: 401, error: 'Contraseña incorrecta.' };
      }
    }

    // 4. Church Principal Admin (ej: hebron) -> Acceso TOTAL a toda su iglesia + Gestor de Sub-Usuarios
    const matchedChurch = allChurches.find(c => {
      return normalizeAuthStr(c.username) === uNorm ||
             String(c.email || '').trim().toLowerCase() === uRaw ||
             String(c.id || '').trim().toLowerCase() === uRaw ||
             normalizeAuthStr(c.name) === uNorm;
    });
    if (matchedChurch) {
      const expectedChurchPwd = String(matchedChurch.password || '').trim();
      if (skipPasswordCheck || (expectedChurchPwd && p === expectedChurchPwd)) {
        const isBranch = matchedChurch.type === 'branch';
        return {
          ok: true,
          account: {
            id: matchedChurch.id,
            churchId: matchedChurch.id,
            type: matchedChurch.type,
            orgId: matchedChurch.orgId || null,
            orgName: matchedChurch.orgName || '',
            username: matchedChurch.username,
            email: matchedChurch.email,
            name: matchedChurch.name,
            shortName: matchedChurch.name,
            operator: matchedChurch.operator || 'Admin de Iglesia',
            role: isBranch ? `Admin Sede (${matchedChurch.orgName || 'Red'})` : 'Admin de Iglesia',
            avatar: (matchedChurch.name || 'IG').substring(0, 2).toUpperCase(),
            avatarBg: isBranch ? 'from-sky-500 to-blue-600' : 'from-emerald-500 to-teal-600',
            dotColor: 'w-2 h-2 rounded-full bg-emerald-400',
            isSuperAdmin: false,
            isOrgAdmin: false,
            isChurch: true,
            isChurchAdmin: true,
            isSubUser: false,
            allowedTabs: null,
            defaultTab: 'letras',
            isMusicianOnly: false,
            tenantKey: matchedChurch.id
          }
        };
      }
      return { ok: false, status: 401, error: 'Contraseña incorrecta para esta Iglesia.' };
    }

    return { ok: false, status: 401, error: 'Usuario no encontrado. Verifica tus credenciales.' };
  }

  if (parsedUrl === '/api/auth/login' && req.method === 'POST') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const result = buildAuthSessionForUser(data.username, data.password, false);
        if (!result.ok) {
          res.writeHead(result.status || 401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: result.error }));
          return;
        }
        const token = signAuthToken(result.account);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, account: result.account, token }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Solicitud inválida' }));
      }
    });
    return;
  }

  if (parsedUrl === '/api/auth/verify' && req.method === 'POST') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const lookup = data.username || data.email || data.id;
        const result = buildAuthSessionForUser(lookup, '', true);
        if (!result.ok) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ valid: false, error: result.error }));
          return;
        }
        const token = signAuthToken(result.account);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ valid: true, account: result.account, token }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ valid: false, error: err.message }));
      }
    });
    return;
  }

  if (parsedUrl === '/api/church/subusers' && req.method === 'POST') {
    const authUser = verifyAuthToken(req);
    if (!authUser) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Sesión requerida para administrar usuarios.' }));
      return;
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const churchId = String(data.churchId || '').trim();
        if (!churchId || !Array.isArray(data.subUsers)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'churchId y subUsers son requeridos' }));
          return;
        }
        loadPersistentDatabase();
        const ch = (persistentDb.churches || []).find(c => c.id === churchId || c.username === churchId);
        if (!ch) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Iglesia no encontrada' }));
          return;
        }
        const canManage = authUser.isSuperAdmin ||
          (authUser.isOrgAdmin && authUser.orgId && authUser.orgId === ch.orgId) ||
          (authUser.isChurchAdmin && authUser.churchId === ch.id);
        if (!canManage) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Sin permiso para modificar usuarios de esta iglesia.' }));
          return;
        }
        ch.subUsers = data.subUsers.map((su, idx) => ({
          id: su.id || `sub-${ch.id}-${Date.now()}-${idx}`,
          username: String(su.username || '').trim(),
          password: String(su.password || '').trim(),
          displayName: String(su.displayName || su.roleLabel || 'Operador').trim(),
          roleKey: String(su.roleKey || 'letras').trim(),
          roleLabel: String(su.roleLabel || su.displayName || 'Operador').trim(),
          allowedTabs: Array.isArray(su.allowedTabs) && su.allowedTabs.length ? su.allowedTabs : [String(su.roleKey || 'letras')],
          defaultTab: String(su.defaultTab || (Array.isArray(su.allowedTabs) && su.allowedTabs[0]) || 'letras'),
          isMusicianOnly: Boolean(su.isMusicianOnly || (Array.isArray(su.allowedTabs) && su.allowedTabs.length === 1 && su.allowedTabs[0] === 'musicos')),
          active: su.active !== false
        })).filter(su => su.username.length > 0 && su.password.length > 0);

        savePersistentDatabase();
        broadcastSSE('db_update', sanitizeDbForViewer(persistentDb, null));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, churchId: ch.id, subUsers: ch.subUsers }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Endpoint: Get Persistent Database (Lyrics, Bible, Uploaded Videos, Layer 3 Videos)
  if (parsedUrl === '/api/db' && req.method === 'GET') {
    loadPersistentDatabase();
    // Also scan uploads/videos directory to ensure any uploaded .mp4/.webm/.mov is indexed
    let diskVideos = [];
    try {
      if (fs.existsSync(UPLOADS_VIDEOS_DIR)) {
        const files = fs.readdirSync(UPLOADS_VIDEOS_DIR);
        diskVideos = files.filter(f => /\.(mp4|webm|mov|mkv)$/i.test(f)).map(f => {
          const st = fs.statSync(path.join(UPLOADS_VIDEOS_DIR, f));
          return {
            filename: f,
            url: `/uploads/videos/${encodeURIComponent(f)}`,
            sizeBytes: st.size,
            createdAt: st.mtime
          };
        });
      }
    } catch (e) {}

    const authUser = verifyAuthToken(req);
    const safeDb = sanitizeDbForViewer(persistentDb, authUser);
    const payload = JSON.stringify({
      libraryItems: safeDb.libraryItems,
      layer3Videos: safeDb.layer3Videos,
      organizations: safeDb.organizations,
      churches: safeDb.churches,
      diskVideos,
      updatedAt: safeDb.updatedAt
    });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(payload);
    return;
  }

  function isBunkerOwnedSongServer(item) {
    if (!item) return false;
    if (item.category === 'medios' || item.isVideo || item.isImage || item.imageUrl || item.category === 'biblia') return false;
    if (item.origin === 'bunker') return true;
    if (item.origin === 'church') return false;
    if (item.isSystemGlobal === true) return true;
    const id = String(item.id || '');
    if (id.startsWith('song-hq-') || /^song-[1-9]\d?$/.test(id)) return true;
    const sc = String(item.scope || '').toUpperCase();
    if (sc.includes('NACIONAL') || sc.includes('OFICIAL') || sc.includes('GLOBAL') || sc.includes('RED') || sc.includes('🏢') || sc.includes('👑')) return true;
    if (item.targetOrgId && !item.targetChurchId) return true;
    return false;
  }

  // Endpoint: Save / Sync Persistent Database (Songs, Lyrics, Videos, Organizations, Churches)
  if (parsedUrl === '/api/db/save' && req.method === 'POST') {
    const authUser = verifyAuthToken(req);
    if (!authUser) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Autenticación requerida para guardar cambios.' }));
      return;
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        const data = JSON.parse(body || '{}');
        if (Array.isArray(data.libraryItems)) {
          if (authUser.isSuperAdmin || authUser.isOrgAdmin) {
            persistentDb.libraryItems = data.libraryItems;
          } else {
            const existingBunkerById = new Map();
            (persistentDb.libraryItems || []).forEach(it => {
              if (isBunkerOwnedSongServer(it)) existingBunkerById.set(it.id, it);
            });
            const seenBunkerIds = new Set();
            const mergedItems = [];
            data.libraryItems.forEach(it => {
              if (!it) return;
              if (existingBunkerById.has(it.id)) {
                mergedItems.push(existingBunkerById.get(it.id));
                seenBunkerIds.add(it.id);
              } else if (isBunkerOwnedSongServer(it)) {
                mergedItems.push(Object.assign({}, it, {
                  origin: 'church',
                  scope: '📍 SEDE LOCAL',
                  isSystemGlobal: false,
                  targetChurchId: authUser.churchId || authUser.id || it.targetChurchId || null
                }));
              } else {
                mergedItems.push(it);
              }
            });
            existingBunkerById.forEach((origItem, origId) => {
              if (!seenBunkerIds.has(origId)) mergedItems.push(origItem);
            });
            persistentDb.libraryItems = mergedItems;
          }
          studioState.libraryItems = persistentDb.libraryItems;
        }
        if (Array.isArray(data.layer3Videos)) {
          persistentDb.layer3Videos = data.layer3Videos;
        }
        // Solo SuperAdmin / OrgAdmin pueden modificar organizations/churches y SIEMPRE preservando passwords/subUsers existentes si vienen ocultos
        if (Array.isArray(data.organizations) && (authUser.isSuperAdmin || authUser.isOrgAdmin)) {
          const prevOrgs = persistentDb.organizations || [];
          persistentDb.organizations = data.organizations.map(o => {
            const prev = prevOrgs.find(p => p.id === o.id);
            const merged = Object.assign({}, o);
            if ((!merged.password || !String(merged.password).trim()) && prev && prev.password) {
              merged.password = prev.password;
            }
            return merged;
          });
        }
        if (Array.isArray(data.churches) && (authUser.isSuperAdmin || authUser.isOrgAdmin)) {
          const prevChurches = persistentDb.churches || [];
          persistentDb.churches = data.churches.map(c => {
            const prev = prevChurches.find(p => p.id === c.id);
            const merged = Object.assign({}, c);
            if ((!merged.password || !String(merged.password).trim()) && prev && prev.password) {
              merged.password = prev.password;
            }
            if (Array.isArray(merged.subUsers)) {
              const prevSubs = (prev && Array.isArray(prev.subUsers)) ? prev.subUsers : [];
              merged.subUsers = merged.subUsers.map(su => {
                const pSub = prevSubs.find(ps => ps.id === su.id || ps.username === su.username);
                const sMerged = Object.assign({}, su);
                if ((!sMerged.password || !String(sMerged.password).trim()) && pSub && pSub.password) {
                  sMerged.password = pSub.password;
                }
                return sMerged;
              });
            } else if (prev && Array.isArray(prev.subUsers)) {
              merged.subUsers = prev.subUsers;
            }
            return merged;
          });
        }
        savePersistentDatabase();
        broadcastSSE('db_update', sanitizeDbForViewer(persistentDb, null));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          count: persistentDb.libraryItems.length,
          updatedAt: persistentDb.updatedAt
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Endpoint: Delete an Item (Song or Video) from Persistent Database
  if (parsedUrl === '/api/db/delete' && req.method === 'POST') {
    const authUser = verifyAuthToken(req);
    if (!authUser || (authUser.isSubUser && authUser.isMusicianOnly)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Autenticación requerida para eliminar elementos.' }));
      return;
    }
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        const targetId = data.id;
        if (!targetId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Falta ID del elemento a eliminar' }));
          return;
        }

        const itemToDelete = persistentDb.libraryItems.find(i => i.id === targetId);
        if (itemToDelete && isBunkerOwnedSongServer(itemToDelete) && !(authUser.isSuperAdmin || authUser.isOrgAdmin)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Las canciones oficiales del Búnker son de solo lectura y no pueden eliminarse desde una iglesia.' }));
          return;
        }
        if (itemToDelete && itemToDelete.videoUrl && itemToDelete.videoUrl.startsWith('/uploads/videos/') && data.deleteFile !== false) {
          try {
            const filename = decodeURIComponent(itemToDelete.videoUrl.replace('/uploads/videos/', ''));
            const safePath = path.join(UPLOADS_VIDEOS_DIR, path.basename(filename));
            if (fs.existsSync(safePath)) fs.unlinkSync(safePath);
          } catch (delErr) {}
        }
        if (itemToDelete && itemToDelete.imageUrl && itemToDelete.imageUrl.startsWith('/uploads/images/') && data.deleteFile !== false) {
          try {
            const filename = decodeURIComponent(itemToDelete.imageUrl.replace('/uploads/images/', ''));
            const safePath = path.join(UPLOADS_IMAGES_DIR, path.basename(filename));
            if (fs.existsSync(safePath)) fs.unlinkSync(safePath);
          } catch (delErr) {}
        }

        persistentDb.libraryItems = persistentDb.libraryItems.filter(i => i.id !== targetId);
        persistentDb.layer3Videos = persistentDb.layer3Videos.filter(v => v.id !== targetId);
        studioState.libraryItems = persistentDb.libraryItems;
        savePersistentDatabase();

        broadcastSSE('db_update', {
          libraryItems: persistentDb.libraryItems,
          layer3Videos: persistentDb.layer3Videos,
          updatedAt: persistentDb.updatedAt
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, libraryItems: persistentDb.libraryItems, layer3Videos: persistentDb.layer3Videos }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Endpoint: Stream Upload of Binary Video File (.mp4, .webm, .mov) to Disk & Database
  if (parsedUrl === '/api/upload/video' && req.method === 'POST') {
    try {
      const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const rawFilename = fullUrl.searchParams.get('filename') || 'video.mp4';
      const title = (fullUrl.searchParams.get('title') || rawFilename.replace(/\.[^/.]+$/, '')).trim();
      const author = (fullUrl.searchParams.get('author') || 'Video Proyección HD').trim();
      const scope = (fullUrl.searchParams.get('scope') || '📍 SEDE LOCAL').trim();
      const durationSec = parseFloat(fullUrl.searchParams.get('duration') || '120') || 120;
      const targetOrgId = fullUrl.searchParams.get('targetOrgId') || fullUrl.searchParams.get('orgId') || req.headers['x-org-id'] || null;
      const targetChurchId = fullUrl.searchParams.get('targetChurchId') || fullUrl.searchParams.get('churchId') || req.headers['x-church-id'] || null;
      const expiresAt = fullUrl.searchParams.get('expiresAt') || null;
      const priority = fullUrl.searchParams.get('priority') || 'alta';
      const campaignType = fullUrl.searchParams.get('campaignType') || 'campaña';

      const ext = path.extname(rawFilename).toLowerCase() || '.mp4';
      const baseSafe = path.basename(rawFilename, ext).replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 60) || 'video';
      const finalFilename = `${Date.now()}_${baseSafe}${ext}`;
      const destPath = path.join(UPLOADS_VIDEOS_DIR, finalFilename);

      const writeStream = fs.createWriteStream(destPath);
      let uploadedBytes = 0;

      req.on('data', chunk => {
        uploadedBytes += chunk.length;
      });

      req.pipe(writeStream);

      writeStream.on('finish', () => {
        const videoUrl = `/uploads/videos/${finalFilename}`;
        const mins = Math.floor(durationSec / 60);
        const secs = Math.floor(durationSec % 60);
        const durationFormatted = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
        const sizeMb = (uploadedBytes / (1024 * 1024)).toFixed(1);

        const newVideoItem = {
          id: `media-${Date.now()}`,
          category: 'medios',
          isVideo: true,
          videoUrl: videoUrl,
          filename: finalFilename,
          sizeMb: sizeMb,
          duration: Math.round(durationSec),
          durationFormatted: durationFormatted,
          title: title,
          author: `${author} (${durationFormatted} • ${sizeMb} MB)`,
          scope: scope,
          targetOrgId: targetOrgId,
          targetChurchId: targetChurchId,
          expiresAt: expiresAt,
          priority: priority,
          campaignType: campaignType,
          slides: [
            {
              text: title,
              subText: `Video HD (${durationFormatted}) • Listo para Proyectar y Transmitir`,
              badge: '🎬 VIDEO HD'
            }
          ]
        };

        loadPersistentDatabase();
        persistentDb.libraryItems.unshift(newVideoItem);
        for (const [, cSt] of churchStates.entries()) {
          if (cSt && typeof cSt.itemIndex === 'number') cSt.itemIndex += 1;
          if (cSt) cSt.libraryItems = persistentDb.libraryItems;
        }
        persistentDb.layer3Videos.push({
          id: newVideoItem.id,
          title: title,
          scope: scope,
          videoUrl: videoUrl,
          duration: Math.round(durationSec),
          durationFormatted: durationFormatted,
          sizeMb: sizeMb,
          targetOrgId: targetOrgId,
          targetChurchId: targetChurchId
        });
        studioState.libraryItems = persistentDb.libraryItems;
        savePersistentDatabase();

        broadcastSSE('db_update', {
          libraryItems: persistentDb.libraryItems,
          layer3Videos: persistentDb.layer3Videos,
          updatedAt: persistentDb.updatedAt
        });

        console.log(`[OmniCast Video Upload] Saved ${finalFilename} (${sizeMb} MB) -> ${videoUrl}`);
        if (ext === '.mp4' && hasFfmpeg()) {
          try {
            const ffPath = getFfmpegPath();
            const fastTempPath = `${destPath}.faststart.mp4`;
            const ffRemux = spawn(ffPath, ['-y', '-i', destPath, '-c', 'copy', '-movflags', '+faststart', fastTempPath], { stdio: 'ignore' });
            ffRemux.on('close', (code) => {
              try {
                if (code === 0 && fs.existsSync(fastTempPath) && fs.statSync(fastTempPath).size > 0) {
                  fs.renameSync(fastTempPath, destPath);
                  console.log(`[OmniCast Video Upload] Applied +faststart moov optimization to ${finalFilename}`);
                } else if (fs.existsSync(fastTempPath)) {
                  fs.unlinkSync(fastTempPath);
                }
              } catch (remuxErr) {
                try { if (fs.existsSync(fastTempPath)) fs.unlinkSync(fastTempPath); } catch (e) {}
              }
            });
            ffRemux.on('error', () => {
              try { if (fs.existsSync(fastTempPath)) fs.unlinkSync(fastTempPath); } catch (e) {}
            });
          } catch (e) {}
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          videoUrl,
          item: newVideoItem,
          libraryItems: persistentDb.libraryItems,
          layer3Videos: persistentDb.layer3Videos
        }));
      });

      writeStream.on('error', (err) => {
        console.error('[OmniCast Video Upload Error]:', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // Endpoint: Stream Upload of Binary Image File (.png, .jpg, .jpeg, .webp, .svg) for Logos, Portadas & Loops Multimedia
  if (parsedUrl === '/api/upload/image' && req.method === 'POST') {
    try {
      const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const rawFilename = fullUrl.searchParams.get('filename') || 'image.png';
      const title = (fullUrl.searchParams.get('title') || 'Fondo / Imagen HD').trim();
      const author = (fullUrl.searchParams.get('author') || 'Imagen Local HD').trim();
      const scope = (fullUrl.searchParams.get('scope') || '📍 SEDE LOCAL').trim();
      const targetOrgId = fullUrl.searchParams.get('targetOrgId') || fullUrl.searchParams.get('orgId') || req.headers['x-org-id'] || null;
      const targetChurchId = fullUrl.searchParams.get('targetChurchId') || fullUrl.searchParams.get('churchId') || req.headers['x-church-id'] || null;
      const addToLibrary = fullUrl.searchParams.get('addToLibrary') === 'true' || fullUrl.searchParams.has('title');

      const ext = path.extname(rawFilename).toLowerCase() || '.png';
      const baseSafe = path.basename(rawFilename, ext).replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 60) || 'image';
      const finalFilename = `${Date.now()}_${baseSafe}${ext}`;
      const destPath = path.join(UPLOADS_IMAGES_DIR, finalFilename);

      const writeStream = fs.createWriteStream(destPath);
      req.pipe(writeStream);

      writeStream.on('finish', () => {
        const imageUrl = `/uploads/images/${finalFilename}`;
        let newImageItem = null;

        if (addToLibrary) {
          newImageItem = {
            id: `media-${Date.now()}`,
            category: 'medios',
            isImage: true,
            imageUrl: imageUrl,
            filename: finalFilename,
            title: title,
            author: `${author} • Imagen HD`,
            scope: scope,
            targetOrgId: targetOrgId,
            targetChurchId: targetChurchId,
            slides: [
              {
                text: title,
                subText: 'Fondo / Imagen HD • Listo para Proyectar',
                badge: '🖼️ IMAGEN HD'
              }
            ]
          };

          loadPersistentDatabase();
          persistentDb.libraryItems.unshift(newImageItem);
          for (const [, cSt] of churchStates.entries()) {
            if (cSt && typeof cSt.itemIndex === 'number') cSt.itemIndex += 1;
            if (cSt) cSt.libraryItems = persistentDb.libraryItems;
          }
          studioState.libraryItems = persistentDb.libraryItems;
          savePersistentDatabase();

          broadcastSSE('db_update', {
            libraryItems: persistentDb.libraryItems,
            updatedAt: persistentDb.updatedAt
          });
        }

        const payload = JSON.stringify({
          success: true,
          url: imageUrl,
          filename: finalFilename,
          item: newImageItem,
          libraryItems: persistentDb.libraryItems
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Access-Control-Allow-Origin': '*'
        });
        res.end(payload);
        console.log(`[OmniCast Image Upload] Saved ${finalFilename} -> ${imageUrl} (multimedia: ${Boolean(addToLibrary)})`);
      });

      writeStream.on('error', (err) => {
        const payload = JSON.stringify({ success: false, error: err.message });
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(payload);
      });
    } catch (err) {
      const payload = JSON.stringify({ success: false, error: err.message });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(payload);
    }
    return;
  }

  // Endpoint: Same-Origin Thumbnail Proxy for YouTube videos (prevents Canvas CORS tainting during RTMP broadcast)
  if (parsedUrl === '/api/proxy/yt-thumb' && (req.method === 'GET' || req.method === 'HEAD')) {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const ytId = parseYouTubeId(fullUrl.searchParams.get('id') || fullUrl.searchParams.get('url') || '');
    if (!ytId) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid YouTube ID');
      return;
    }
    const thumbUrl = `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
    const upReq = https.get(thumbUrl, { rejectUnauthorized: false, headers: { 'User-Agent': 'Mozilla/5.0' } }, (upRes) => {
      res.writeHead(upRes.statusCode || 200, {
        'Content-Type': upRes.headers['content-type'] || 'image/jpeg',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=3600'
      });
      if (req.method === 'HEAD') {
        upRes.resume();
        res.end();
        return;
      }
      upRes.pipe(res);
    });
    upReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Error fetching YouTube thumbnail: ' + err.message);
      }
    });
    return;
  }

  // Endpoint: Fetch YouTube oEmbed metadata (title & author) without API key
  if (parsedUrl === '/api/youtube/oembed' && req.method === 'GET') {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const ytId = parseYouTubeId(fullUrl.searchParams.get('id') || fullUrl.searchParams.get('url') || '');
    if (!ytId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Invalid YouTube URL or ID' }));
      return;
    }
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${ytId}`)}&format=json`;
    const upReq = https.get(oembedUrl, { rejectUnauthorized: false, maxHeaderSize: 65536, headers: { 'User-Agent': 'Mozilla/5.0' } }, (upRes) => {
      let body = '';
      upRes.on('data', c => body += c);
      upRes.on('end', () => {
        try {
          const info = JSON.parse(body);
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            success: true,
            ytId,
            title: info.title || `Video YouTube (${ytId})`,
            author_name: info.author_name || 'YouTube',
            thumbnail_url: `/api/proxy/yt-thumb?id=${ytId}`
          }));
        } catch (e) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, ytId, title: `Video YouTube (${ytId})`, thumbnail_url: `/api/proxy/yt-thumb?id=${ytId}` }));
        }
      });
    });
    upReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, ytId, title: `Video YouTube (${ytId})`, thumbnail_url: `/api/proxy/yt-thumb?id=${ytId}` }));
      }
    });
    return;
  }

  // Endpoint: Same-Origin HTTP 206 Proxy & Extractor for YouTube Videos (enables real H.264 video + AAC audio in WebAudio CH 4)
  if (parsedUrl === '/api/proxy/youtube-mp4' && (req.method === 'GET' || req.method === 'HEAD')) {
    const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const ytId = parseYouTubeId(fullUrl.searchParams.get('id') || fullUrl.searchParams.get('url') || '');
    if (!ytId) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid YouTube ID');
      return;
    }
    ensureYouTubeMp4Cached(ytId).then((result) => {
      if (!result || !result.filePath || !fs.existsSync(result.filePath)) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('No se pudo extraer el video MP4 de YouTube');
        return;
      }
      serveMp4FileWithRange(req, res, result.filePath);
    }).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('YouTube proxy error: ' + (err && err.message ? err.message : 'unknown'));
      }
    });
    return;
  }

  // Endpoint: Import YouTube video URL (extracts & muxes real H.264 + AAC MP4 via Innertube + FFmpeg or yt-dlp fallback)
  if (parsedUrl === '/api/youtube/import' && req.method === 'POST') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const ytId = parseYouTubeId(body.ytId || body.url || '');
        if (!ytId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Enlace de YouTube no válido' }));
          return;
        }

        const canonicalWatchUrl = `https://www.youtube.com/watch?v=${ytId}`;
        const scope = (body.scope || '📍 SEDE LOCAL').trim();
        const targetOrgId = body.targetOrgId || req.headers['x-org-id'] || null;
        const targetChurchId = body.targetChurchId || req.headers['x-church-id'] || null;
        const requestedTitle = (body.title || '').trim();
        const thumbUrl = `/api/proxy/yt-thumb?id=${ytId}`;

        const cached = await ensureYouTubeMp4Cached(ytId).catch(() => null);
        const mode = (cached && cached.filePath && fs.existsSync(cached.filePath)) ? 'mp4' : 'embed';
        const videoUrl = mode === 'mp4' ? `/uploads/videos/yt_${ytId}.mp4` : canonicalWatchUrl;
        const sizeMb = (cached && cached.sizeMb) ? cached.sizeMb : undefined;
        const durationSec = (cached && cached.durationSec > 0) ? Math.round(cached.durationSec) : 180;
        const title = requestedTitle || (cached && cached.title) || `Video YouTube (${ytId})`;
        const mins = Math.floor(durationSec / 60);
        const secs = Math.floor(durationSec % 60);
        const durationFormatted = mode === 'mp4' ? `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}` : 'YOUTUBE';

        loadPersistentDatabase();
        const newId = `media-yt-${Date.now()}`;
        const newVideoItem = {
          id: newId,
          category: 'medios',
          isVideo: true,
          videoUrl: videoUrl,
          youtubeId: ytId,
          thumbUrl: thumbUrl,
          duration: durationSec,
          durationFormatted: durationFormatted,
          sizeMb: sizeMb,
          title: title,
          author: mode === 'mp4' ? `YouTube MP4 HD (${durationFormatted}${sizeMb ? ' • ' + sizeMb + ' MB' : ''})` : 'YouTube Enlace / Proxy',
          scope: scope,
          targetOrgId: targetOrgId,
          targetChurchId: targetChurchId,
          slides: [
            {
              text: title,
              subText: mode === 'mp4' ? `Video MP4 con Audio (${durationFormatted}) • Proyector y Transmisión` : 'Enlace YouTube • Proyector y Transmisión',
              badge: mode === 'mp4' ? '🎬 YOUTUBE MP4' : '▶️ YOUTUBE'
            }
          ]
        };

        persistentDb.libraryItems.unshift(newVideoItem);
        for (const [, cSt] of churchStates.entries()) {
          if (cSt && typeof cSt.itemIndex === 'number') cSt.itemIndex += 1;
          if (cSt) cSt.libraryItems = persistentDb.libraryItems;
        }
        persistentDb.layer3Videos.push({
          id: newVideoItem.id,
          title: title,
          scope: scope,
          videoUrl: videoUrl,
          youtubeId: ytId,
          thumbUrl: thumbUrl,
          duration: durationSec,
          durationFormatted: durationFormatted,
          sizeMb: sizeMb,
          targetOrgId: targetOrgId,
          targetChurchId: targetChurchId
        });
        studioState.libraryItems = persistentDb.libraryItems;
        savePersistentDatabase();

        broadcastSSE('db_update', {
          libraryItems: persistentDb.libraryItems,
          layer3Videos: persistentDb.layer3Videos,
          updatedAt: persistentDb.updatedAt
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          mode,
          videoUrl,
          youtubeId: ytId,
          item: newVideoItem,
          libraryItems: persistentDb.libraryItems,
          layer3Videos: persistentDb.layer3Videos
        }));
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: err.message }));
        }
      }
    });
    return;
  }

  // Static File Serving (with HTTP 206 Range support for smooth MP4/WebM HTML5 Video playback)
  let reqPath = decodeURIComponent(parsedUrl);
  if (reqPath === '/' || reqPath === '') {
    reqPath = '/index.html';
  } else if (reqPath === '/app' || reqPath === '/studio') {
    reqPath = '/app.html';
  } else if (reqPath === '/login') {
    reqPath = '/app.html';
  } else if (reqPath === '/pad' || reqPath === '/pizarra' || reqPath === '/tablet') {
    reqPath = '/pad.html';
  } else if (reqPath === '/musico' || reqPath === '/musicos' || reqPath === '/chords' || reqPath === '/acordes') {
    reqPath = '/musico.html';
  }

  let filePath = path.join(PUBLIC_DIR, reqPath);
  if (reqPath.startsWith('/uploads/')) {
    const volumeCandidate = path.join(DATA_DIR, reqPath);
    if (volumeCandidate.startsWith(path.join(DATA_DIR, 'uploads')) && fs.existsSync(volumeCandidate)) {
      filePath = volumeCandidate;
    }
  }

  // Security: prevent path traversal
  const inPublic = filePath.startsWith(PUBLIC_DIR);
  const inDataUploads = filePath.startsWith(path.join(DATA_DIR, 'uploads'));
  if (!inPublic && !inDataUploads) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('403 Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      const ytMissingMatch = reqPath.match(/^\/uploads\/videos\/yt_([\w-]{11})\.mp4$/);
      if (ytMissingMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        ensureYouTubeMp4Cached(ytMissingMatch[1]).then((result) => {
          if (result && result.filePath && fs.existsSync(result.filePath)) {
            serveMp4FileWithRange(req, res, result.filePath);
          } else if (!res.headersSent) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('404 Not Found');
          }
        }).catch(() => {
          if (!res.headersSent) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('404 Not Found');
          }
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const range = req.headers.range;

    if (range && /\.(mp4|webm|mov|mkv|mp3|wav|ogg)$/i.test(ext)) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10) || 0;
      const end = parts[1] ? parseInt(parts[1], 10) : stats.size - 1;
      const chunksize = (end - start) + 1;

      const isMediaRange = /\.(mp4|webm|mov|mkv|mp3|wav|ogg)$/i.test(ext);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stats.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': contentType,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, HEAD',
        'Access-Control-Allow-Headers': 'Content-Type, Range',
        'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        'Cache-Control': isMediaRange ? 'public, max-age=3600' : 'no-store'
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end });
      stream.pipe(res);
      return;
    }

    const isMedia = /\.(mp4|webm|mov|mkv|mp3|wav|ogg|png|jpe?g|webp|gif|svg)$/i.test(ext);
    const headers = {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, HEAD',
      'Access-Control-Allow-Headers': 'Content-Type, Range',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      'Cache-Control': reqPath === '/sw.js' ? 'no-cache, no-store, must-revalidate' : (isMedia ? 'public, max-age=3600' : 'no-store')
    };
    if (reqPath === '/sw.js') {
      headers['Service-Worker-Allowed'] = '/';
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const readStream = fs.createReadStream(filePath);
    readStream.pipe(res);
  });
};

// =========================================================================
// YOUTUBE NATIVE EXTRACTOR & MUXER (H.264 + AAC MP4 SAME-ORIGIN CACHE)
// =========================================================================
function serveMp4FileWithRange(req, res, filePath) {
  const stats = fs.statSync(filePath);
  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10) || 0;
    const end = parts[1] ? Math.min(stats.size - 1, parseInt(parts[1], 10)) : stats.size - 1;
    if (start >= stats.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stats.size}` });
      res.end();
      return;
    }
    const chunksize = (end - start) + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stats.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': 'video/mp4',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Range',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      'Cache-Control': 'public, max-age=3600'
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': stats.size,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Range',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      'Cache-Control': 'public, max-age=3600'
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  }
}

function parseYouTubeId(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^[\w-]{11}$/.test(s)) return s;
  if (s.startsWith('/uploads/') || s.startsWith('/api/')) return null;
  const directMatch = s.match(/(?:youtu\.be\/|(?:www\.|m\.|music\.)?youtube(?:-nocookie)?\.com\/(?:embed\/|v\/|live\/|shorts\/|watch\/?\?(?:.*&)?v=))([\w-]{11})/i);
  if (directMatch && directMatch[1]) return directMatch[1];
  if (/youtu\.?be/i.test(s)) {
    try {
      const u = new URL(s.startsWith('http') ? s : 'https://' + s);
      const vParam = u.searchParams.get('v');
      if (vParam && /^[\w-]{11}$/.test(vParam)) return vParam;
      const seg = u.pathname.split('/').filter(Boolean).pop();
      if (seg && /^[\w-]{11}$/.test(seg)) return seg;
    } catch (e) {
      const qp = s.match(/[?&]v=([\w-]{11})/i);
      if (qp && qp[1]) return qp[1];
    }
  }
  return null;
}

const inFlightYouTubeDownloads = new Map();

function ytHttpGet(targetUrl, headers = {}, redirectsLeft = 4) {
  return new Promise((resolve, reject) => {
    const req = https.get(targetUrl, { rejectUnauthorized: false, maxHeaderSize: 65536, headers }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        return resolve(ytHttpGet(res.headers.location, headers, redirectsLeft - 1));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
    });
    req.setTimeout(15000, () => {
      try { req.destroy(new Error('HTTP timeout')); } catch (e) {}
    });
    req.on('error', reject);
  });
}

function ytHttpPostJson(targetUrl, bodyObj, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(bodyObj);
    const req = https.request(targetUrl, {
      method: 'POST',
      rejectUnauthorized: false,
      maxHeaderSize: 65536,
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
      }, headers)
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          resolve(null);
        }
      });
    });
    req.setTimeout(12000, () => {
      try { req.destroy(new Error('POST timeout')); } catch (e) {}
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function runFfmpegAsync(ffPath, args, timeoutMs = 45000) {
  return new Promise((resolve) => {
    let proc = null;
    try {
      proc = spawn(ffPath, args, { stdio: 'ignore', windowsHide: true });
    } catch (err) {
      return resolve(-1);
    }
    const timer = setTimeout(() => {
      try { if (proc && !proc.killed) proc.kill('SIGKILL'); } catch (e) {}
      resolve(-1);
    }, timeoutMs);
    proc.on('error', () => { clearTimeout(timer); resolve(-1); });
    proc.on('close', (code) => { clearTimeout(timer); resolve(code); });
  });
}

async function downloadYouTubeStreamChunked(baseUrl, totalLen, ua, maxBytes = 85 * 1024 * 1024) {
  const knownLen = Number(totalLen) || 0;
  const chunkSize = 4 * 1024 * 1024;
  const sep = baseUrl.includes('?') ? '&' : '?';

  if (knownLen > 0) {
    const targetLen = Math.min(knownLen, maxBytes);
    const ranges = [];
    for (let s = 0; s < targetLen; s += chunkSize) {
      ranges.push([s, Math.min(targetLen - 1, s + chunkSize - 1)]);
    }
    const bufs = new Array(ranges.length);
    const batchSize = 4;
    for (let i = 0; i < ranges.length; i += batchSize) {
      const slice = ranges.slice(i, i + batchSize);
      await Promise.all(slice.map(async ([s, e], localIdx) => {
        const res = await ytHttpGet(`${baseUrl}${sep}range=${s}-${e}`, { 'User-Agent': ua });
        if (res.status !== 200 && res.status !== 206) {
          throw new Error(`YouTube chunk HTTP ${res.status}`);
        }
        bufs[i + localIdx] = res.buf;
      }));
    }
    return Buffer.concat(bufs.filter(Boolean));
  }

  const targetLen = 25 * 1024 * 1024;
  const parts = [];
  let start = 0;
  while (start < targetLen) {
    const end = Math.min(targetLen - 1, start + chunkSize - 1);
    const res = await ytHttpGet(`${baseUrl}${sep}range=${start}-${end}`, { 'User-Agent': ua });
    if (res.status !== 200 && res.status !== 206) {
      throw new Error(`YouTube chunk HTTP ${res.status}`);
    }
    if (!res.buf || res.buf.length === 0) break;
    parts.push(res.buf);
    start += res.buf.length;
    if (res.buf.length < chunkSize) break;
  }
  return Buffer.concat(parts);
}

async function ensureYouTubeMp4Cached(ytId) {
  ytId = parseYouTubeId(ytId);
  if (!ytId) return null;
  const finalFilename = `yt_${ytId}.mp4`;
  const destPath = path.join(UPLOADS_VIDEOS_DIR, finalFilename);

  if (fs.existsSync(destPath) && fs.statSync(destPath).size > 10240) {
    const sizeMb = (fs.statSync(destPath).size / (1024 * 1024)).toFixed(1);
    const existing = (persistentDb.libraryItems || []).find(i => i && (i.youtubeId === ytId || i.videoUrl === `/uploads/videos/${finalFilename}`));
    return {
      filePath: destPath,
      sizeMb,
      title: existing ? existing.title : null,
      durationSec: existing && existing.duration ? existing.duration : 0
    };
  }

  if (inFlightYouTubeDownloads.has(ytId)) {
    return inFlightYouTubeDownloads.get(ytId);
  }

  const workPromise = (async () => {
    const stamp = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const vTmp = path.join(UPLOADS_VIDEOS_DIR, `yt_tmp_v_${ytId}_${stamp}.mp4`);
    const aTmp = path.join(UPLOADS_VIDEOS_DIR, `yt_tmp_a_${ytId}_${stamp}.m4a`);
    const muxTmp = path.join(UPLOADS_VIDEOS_DIR, `yt_tmp_out_${ytId}_${stamp}.mp4`);

    const cleanupTemps = () => {
      [vTmp, aTmp, muxTmp].forEach(p => {
        try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
      });
    };

    try {
      // 1. Obtener VISITOR_DATA desde la página embed oficial
      let visitorData = '';
      try {
        const embedRes = await ytHttpGet(`https://www.youtube.com/embed/${ytId}`, {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        });
        const html = embedRes && embedRes.buf ? embedRes.buf.toString('utf8') : '';
        const vm = html.match(/"VISITOR_DATA"\s*:\s*"([^"]+)"/);
        if (vm) visitorData = vm[1];
      } catch (e) {}

      // 2. Consultar Innertube priorizando VISIONOS (sin poToken, HTTP 200 directo incluso en música/alabanza)
      const clients = [
        {
          name: 'VISIONOS',
          ctx: {
            client: {
              clientName: 'VISIONOS',
              clientVersion: '0.1',
              deviceMake: 'Apple',
              deviceModel: 'RealityDevice14,1',
              osName: 'visionOS',
              osVersion: '1.3.21O771',
              hl: 'en',
              gl: 'US',
              visitorData
            }
          },
          ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15'
        },
        {
          name: 'IOS',
          ctx: {
            client: {
              clientName: 'IOS',
              clientVersion: '20.03.02',
              deviceMake: 'Apple',
              deviceModel: 'iPhone16,2',
              osName: 'iPhone',
              osVersion: '18.2.1.22C161',
              hl: 'en',
              gl: 'US',
              visitorData
            }
          },
          ua: 'com.google.ios.youtube/20.03.02 (iPhone16,2; U; CPU iOS 18_2_1 like Mac OS X;)'
        },
        {
          name: 'ANDROID_VR',
          ctx: {
            client: {
              clientName: 'ANDROID_VR',
              clientVersion: '1.60.19',
              androidSdkVersion: 32,
              osName: 'Android',
              osVersion: '12',
              hl: 'en',
              gl: 'US',
              visitorData
            }
          },
          ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; en_US; Quest 3; Build/SQ3A.220605.009.A1) gzip'
        },
        {
          name: 'ANDROID_TESTSUITE',
          ctx: {
            client: {
              clientName: 'ANDROID_TESTSUITE',
              clientVersion: '1.9',
              androidSdkVersion: 30,
              osName: 'Android',
              osVersion: '11',
              hl: 'en',
              gl: 'US',
              visitorData
            }
          },
          ua: 'com.google.android.youtube/1.9 (Linux; U; Android 11) gzip'
        },
        {
          name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
          ctx: {
            client: {
              clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
              clientVersion: '2.0',
              hl: 'en',
              gl: 'US',
              visitorData
            },
            thirdParty: { embedUrl: 'https://www.youtube.com/' }
          },
          ua: 'Mozilla/5.0'
        }
      ];

      let playerInfo = null;
      let usedUa = '';
      let progFmt = null;
      let vFmt = null;
      let aFmt = null;
      let hlsFallbackUrl = null;
      let hlsFallbackUa = '';

      for (const cl of clients) {
        try {
          const reqHeaders = { 'User-Agent': cl.ua };
          if (visitorData) reqHeaders['X-Goog-Visitor-Id'] = visitorData;
          const r = await ytHttpPostJson('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
            videoId: ytId,
            context: cl.ctx,
            contentCheckOk: true,
            racyCheckOk: true
          }, reqHeaders);
          if (!r || !r.streamingData) continue;

          if (!hlsFallbackUrl && r.streamingData.hlsManifestUrl) {
            hlsFallbackUrl = r.streamingData.hlsManifestUrl;
            hlsFallbackUa = cl.ua;
            if (!playerInfo) playerInfo = r;
          }

          const fmts = Array.isArray(r.streamingData.formats) ? r.streamingData.formats : [];
          const afmts = Array.isArray(r.streamingData.adaptiveFormats) ? r.streamingData.adaptiveFormats : [];

          const bestProg = fmts
            .filter(f => f && f.url && f.mimeType && f.mimeType.includes('video/mp4'))
            .sort((a, b) => (b.height || 0) - (a.height || 0))
            .find(f => (f.height || 0) <= 720) || fmts.find(f => f && f.url && f.mimeType && f.mimeType.includes('video/mp4'));

          if (bestProg) {
            const sep = bestProg.url.includes('?') ? '&' : '?';
            const probe = await ytHttpGet(`${bestProg.url}${sep}range=0-65535`, { 'User-Agent': cl.ua }).catch(() => null);
            if (probe && (probe.status === 200 || probe.status === 206)) {
              playerInfo = r;
              usedUa = cl.ua;
              progFmt = bestProg;
              console.log(`[YouTube Extractor] ${ytId} verified progressive via ${cl.name} (itag ${bestProg.itag}, ${bestProg.height}p)`);
              break;
            }
          }

          const vCandidates = afmts
            .filter(f => f && f.url && f.mimeType && f.mimeType.includes('video/mp4') && f.mimeType.includes('avc1'))
            .sort((a, b) => (b.height || 0) - (a.height || 0));
          const bestV = vCandidates.find(f => (f.height || 0) <= 720 && Number(f.contentLength || 0) <= 22 * 1024 * 1024)
            || vCandidates.find(f => (f.height || 0) <= 480)
            || vCandidates.find(f => (f.height || 0) <= 720)
            || afmts.find(f => f && f.url && f.mimeType && f.mimeType.includes('video/mp4'));

          const bestA = afmts.find(f => f && f.url && f.itag === 140)
            || afmts.find(f => f && f.url && f.mimeType && f.mimeType.includes('audio/mp4') && f.mimeType.includes('mp4a.40.2'))
            || afmts.find(f => f && f.url && f.mimeType && f.mimeType.includes('audio/mp4'))
            || afmts.find(f => f && f.url && f.mimeType && f.mimeType.includes('audio/'));

          if (bestV && bestA) {
            const sep = bestV.url.includes('?') ? '&' : '?';
            const probe = await ytHttpGet(`${bestV.url}${sep}range=0-65535`, { 'User-Agent': cl.ua }).catch(() => null);
            if (probe && (probe.status === 200 || probe.status === 206)) {
              playerInfo = r;
              usedUa = cl.ua;
              vFmt = bestV;
              aFmt = bestA;
              console.log(`[YouTube Extractor] ${ytId} verified adaptive via ${cl.name} (v:${bestV.itag} ${bestV.height}p + a:${bestA.itag})`);
              break;
            } else {
              console.warn(`[YouTube Extractor] ${ytId} probe rejected via ${cl.name}: HTTP ${probe ? probe.status : 'err'}`);
            }
          }
        } catch (clErr) {}
      }

      const ytTitle = (playerInfo && playerInfo.videoDetails && playerInfo.videoDetails.title) ? playerInfo.videoDetails.title : null;
      const ytDuration = (playerInfo && playerInfo.videoDetails && playerInfo.videoDetails.lengthSeconds) ? parseInt(playerInfo.videoDetails.lengthSeconds, 10) : 0;

      if (progFmt && hasFfmpeg()) {
        const pBuf = await downloadYouTubeStreamChunked(progFmt.url, progFmt.contentLength, usedUa);
        if (pBuf && pBuf.length > 10240) {
          fs.writeFileSync(vTmp, pBuf);
          const ffPath = getFfmpegPath();
          const code = await runFfmpegAsync(ffPath, ['-y', '-i', vTmp, '-c:v', 'copy', '-c:a', 'copy', '-movflags', '+faststart', muxTmp], 30000);
          if (code === 0 && fs.existsSync(muxTmp) && fs.statSync(muxTmp).size > 10240) {
            fs.renameSync(muxTmp, destPath);
            cleanupTemps();
            const sizeMb = (fs.statSync(destPath).size / (1024 * 1024)).toFixed(1);
            return { filePath: destPath, sizeMb, title: ytTitle, durationSec: ytDuration };
          }
        }
      } else if (vFmt && aFmt && hasFfmpeg()) {
        const [vBuf, aBuf] = await Promise.all([
          downloadYouTubeStreamChunked(vFmt.url, vFmt.contentLength, usedUa),
          downloadYouTubeStreamChunked(aFmt.url, aFmt.contentLength, usedUa)
        ]);
        if (vBuf && vBuf.length > 10240 && aBuf && aBuf.length > 2048) {
          fs.writeFileSync(vTmp, vBuf);
          fs.writeFileSync(aTmp, aBuf);
          const ffPath = getFfmpegPath();
          const vCodec = (vFmt.mimeType && vFmt.mimeType.includes('avc1')) ? 'copy' : 'libx264';
          const isAacMp4 = Boolean(aFmt.mimeType && aFmt.mimeType.includes('audio/mp4'));
          const ffArgs = ['-y', '-i', vTmp, '-i', aTmp, '-c:v', vCodec];
          if (vCodec === 'libx264') ffArgs.push('-preset', 'veryfast', '-pix_fmt', 'yuv420p');
          if (isAacMp4) {
            ffArgs.push('-c:a', 'copy');
          } else {
            ffArgs.push('-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2');
          }
          ffArgs.push('-shortest', '-movflags', '+faststart', muxTmp);
          const code = await runFfmpegAsync(ffPath, ffArgs, 45000);
          if (code === 0 && fs.existsSync(muxTmp) && fs.statSync(muxTmp).size > 10240) {
            fs.renameSync(muxTmp, destPath);
            cleanupTemps();
            const sizeMb = (fs.statSync(destPath).size / (1024 * 1024)).toFixed(1);
            console.log(`[YouTube Extractor] Muxed ${finalFilename} (${sizeMb} MB, H.264 + AAC stereo)`);
            return { filePath: destPath, sizeMb, title: ytTitle, durationSec: ytDuration };
          }
        }
      }

      if (hlsFallbackUrl && hasFfmpeg()) {
        try {
          const ffPath = getFfmpegPath();
          const code = await runFfmpegAsync(ffPath, ['-y', '-user_agent', hlsFallbackUa || 'Mozilla/5.0', '-i', hlsFallbackUrl, '-c:v', 'copy', '-c:a', 'copy', '-t', '1200', '-movflags', '+faststart', muxTmp], 45000);
          if (code === 0 && fs.existsSync(muxTmp) && fs.statSync(muxTmp).size > 10240) {
            fs.renameSync(muxTmp, destPath);
            cleanupTemps();
            const sizeMb = (fs.statSync(destPath).size / (1024 * 1024)).toFixed(1);
            console.log(`[YouTube Extractor] Muxed via HLS ${finalFilename} (${sizeMb} MB)`);
            return { filePath: destPath, sizeMb, title: ytTitle, durationSec: ytDuration };
          }
        } catch (e) {}
      }

      cleanupTemps();

      // 3. Fallback secundario: intentar yt-dlp si está disponible en el entorno
      const canonicalWatchUrl = `https://www.youtube.com/watch?v=${ytId}`;
      const ytdlpRes = await new Promise((resolve) => {
        let ytProc = null;
        try {
          ytProc = spawn('yt-dlp', [
            '-f', 'best[ext=mp4][height<=720]/18/best[ext=mp4]/best',
            '--no-playlist',
            '--no-warnings',
            '--max-filesize', '120M',
            '-o', destPath,
            canonicalWatchUrl
          ], { stdio: 'ignore', windowsHide: true });
        } catch (err) {
          return resolve(false);
        }
        const timer = setTimeout(() => {
          try { if (ytProc && !ytProc.killed) ytProc.kill('SIGKILL'); } catch (e) {}
          resolve(false);
        }, 25000);
        ytProc.on('error', () => { clearTimeout(timer); resolve(false); });
        ytProc.on('close', (code) => { clearTimeout(timer); resolve(code === 0 && fs.existsSync(destPath) && fs.statSync(destPath).size > 10240); });
      });

      if (ytdlpRes && fs.existsSync(destPath) && fs.statSync(destPath).size > 10240) {
        if (hasFfmpeg()) {
          try {
            const ffPath = getFfmpegPath();
            const fastTemp = `${destPath}.faststart.mp4`;
            const code = await runFfmpegAsync(ffPath, ['-y', '-i', destPath, '-c', 'copy', '-movflags', '+faststart', fastTemp], 15000);
            if (code === 0 && fs.existsSync(fastTemp) && fs.statSync(fastTemp).size > 0) {
              fs.renameSync(fastTemp, destPath);
            } else if (fs.existsSync(fastTemp)) {
              fs.unlinkSync(fastTemp);
            }
          } catch (e) {}
        }
        const sizeMb = (fs.statSync(destPath).size / (1024 * 1024)).toFixed(1);
        return { filePath: destPath, sizeMb, title: ytTitle, durationSec: ytDuration };
      }

      return null;
    } catch (err) {
      cleanupTemps();
      console.warn(`[YouTube Extractor] Error for ${ytId}:`, err.message);
      return null;
    }
  })();

  inFlightYouTubeDownloads.set(ytId, workPromise);
  try {
    return await workPromise;
  } finally {
    inFlightYouTubeDownloads.delete(ytId);
  }
}

// =========================================================================
// MASTER WEBSOCKET STREAMING ENGINE & FFMPEG LIFECYCLE (OBS-GRADE 30FPS PIPE)
// =========================================================================
let streamHasValidHeader = false;
let streamChunkCount = 0;
let pendingStreamChunks = [];
let activeTargetNames = [];
let ffmpegFramePumpTimer = null;
let ffmpegAudioPumpTimer = null;
let pcmAudioQueue = [];
let pcmQueueBytes = 0;
let tvPcmAudioQueue = [];
let tvPcmQueueBytes = 0;
let liveAudioMutedFlag = false;
let pcmPacketCount = 0;
let lastPcmPacketTime = 0;
let pcmPrebuffered = false;
let tvPcmPrebuffered = false;
const PCM_SAMPLE_RATE = 44100;
const PCM_BYTES_PER_SAMPLE = 4; // 16-bit stereo (2 bytes * 2 channels)
const PCM_BYTES_PER_SEC = PCM_SAMPLE_RATE * PCM_BYTES_PER_SAMPLE;
const MAX_PCM_QUEUE_BYTES = Math.floor(PCM_BYTES_PER_SEC * 2.0); // 2.0s anti-jitter headroom
const PCM_PREBUFFER_BYTES = Math.floor(PCM_BYTES_PER_SEC * 0.18); // ~180ms prebuffer cushion
function generateSilenceBuffer(len) {
  return Buffer.alloc(len, 0);
}
const SILENCE_3528 = Buffer.alloc(3528, 0);

function pushFifoPcm(queue, currentBytes, pcmBuf) {
  queue.push(pcmBuf);
  let total = currentBytes + pcmBuf.length;
  while (total > MAX_PCM_QUEUE_BYTES && queue.length > 1) {
    const dropped = queue.shift();
    total -= dropped.length;
  }
  return total;
}

function shiftFifoPcmExact(queue, currentBytes, bytesNeeded) {
  if (bytesNeeded <= 0) return { chunk: Buffer.alloc(0), remaining: currentBytes };
  const avail = currentBytes - (currentBytes % PCM_BYTES_PER_SAMPLE);
  const toRead = Math.min(bytesNeeded, avail);
  if (toRead <= 0) return { chunk: Buffer.alloc(0), remaining: currentBytes };
  const out = Buffer.allocUnsafe(toRead);
  let offset = 0;
  let remaining = currentBytes;
  while (offset < toRead && queue.length > 0) {
    const head = queue[0];
    const take = Math.min(toRead - offset, head.length);
    head.copy(out, offset, 0, take);
    offset += take;
    remaining -= take;
    if (take < head.length) {
      queue[0] = head.subarray(take);
    } else {
      queue.shift();
    }
  }
  return { chunk: out, remaining };
}

function enqueuePcmAudioChunk(pcmBuf) {
  if (!pcmBuf || pcmBuf.length === 0 || liveAudioMutedFlag) return;
  if (!activeFfmpegProcess && !activeTvFfmpegProcess) return;
  pcmPacketCount++;
  lastPcmPacketTime = Date.now();
  if (liveStreamState && liveStreamState.stats) {
    liveStreamState.stats.pcmPackets = pcmPacketCount;
  }
  if (activeFfmpegProcess) {
    pcmQueueBytes = pushFifoPcm(pcmAudioQueue, pcmQueueBytes, pcmBuf);
    if (!pcmPrebuffered && pcmQueueBytes >= PCM_PREBUFFER_BYTES) {
      pcmPrebuffered = true;
    }
  }
  if (activeTvFfmpegProcess) {
    tvPcmQueueBytes = pushFifoPcm(tvPcmAudioQueue, tvPcmQueueBytes, pcmBuf);
    if (!tvPcmPrebuffered && tvPcmQueueBytes >= PCM_PREBUFFER_BYTES) {
      tvPcmPrebuffered = true;
    }
  }
}

function dequeuePcmBytesForPump(bytesNeeded) {
  if (bytesNeeded <= 0) return Buffer.alloc(0);
  const clientSending = !liveAudioMutedFlag && lastPcmPacketTime > 0 && (Date.now() - lastPcmPacketTime < 600);
  if (!clientSending) {
    pcmPrebuffered = false;
    if (pcmQueueBytes > 0) {
      pcmAudioQueue = [];
      pcmQueueBytes = 0;
    }
    return bytesNeeded === 3528 ? SILENCE_3528 : generateSilenceBuffer(bytesNeeded);
  }
  if (!pcmPrebuffered) {
    if (pcmQueueBytes >= PCM_PREBUFFER_BYTES) {
      pcmPrebuffered = true;
    } else {
      // Aún llenando colchón de 180 ms al iniciar: emitir silencio puro manteniendo sincronía
      return bytesNeeded === 3528 ? SILENCE_3528 : generateSilenceBuffer(bytesNeeded);
    }
  }
  if (pcmQueueBytes < PCM_BYTES_PER_SAMPLE) {
    // Jitter transitorio < 600ms: NO inyectar bytes falsos ni ruido; esperar el paquete en vuelo en el siguiente tick de 16ms
    return Buffer.alloc(0);
  }
  const res = shiftFifoPcmExact(pcmAudioQueue, pcmQueueBytes, bytesNeeded);
  pcmQueueBytes = res.remaining;
  return res.chunk;
}

function dequeueTvPcmBytesForPump(bytesNeeded) {
  if (bytesNeeded <= 0) return Buffer.alloc(0);
  const clientSending = !liveAudioMutedFlag && lastPcmPacketTime > 0 && (Date.now() - lastPcmPacketTime < 600);
  if (!clientSending) {
    tvPcmPrebuffered = false;
    if (tvPcmQueueBytes > 0) {
      tvPcmAudioQueue = [];
      tvPcmQueueBytes = 0;
    }
    return bytesNeeded === 3528 ? SILENCE_3528 : generateSilenceBuffer(bytesNeeded);
  }
  if (!tvPcmPrebuffered) {
    if (tvPcmQueueBytes >= PCM_PREBUFFER_BYTES) {
      tvPcmPrebuffered = true;
    } else {
      return bytesNeeded === 3528 ? SILENCE_3528 : generateSilenceBuffer(bytesNeeded);
    }
  }
  if (tvPcmQueueBytes < PCM_BYTES_PER_SAMPLE) {
    return Buffer.alloc(0);
  }
  const res = shiftFifoPcmExact(tvPcmAudioQueue, tvPcmQueueBytes, bytesNeeded);
  tvPcmQueueBytes = res.remaining;
  return res.chunk;
}

// Live Stream FFmpeg Diagnostic Circular Log Buffer
const recentFfmpegLogs = [];
function addFfmpegLog(line) {
  if (!line) return;
  const ts = new Date().toISOString().substring(11, 19);
  const clean = String(line).trim();
  if (!clean) return;
  recentFfmpegLogs.push(`[${ts}] ${clean}`);
  if (recentFfmpegLogs.length > 120) recentFfmpegLogs.shift();
}

let standbyJpegBuffer = null;
let currentFrameJpeg = null;

function ensureLinuxFfmpegBinary() {
  const linuxPath = path.join(__dirname, 'bin', 'ffmpeg', 'ffmpeg');
  if (fs.existsSync(linuxPath)) {
    try {
      fs.chmodSync(linuxPath, 0o755);
      return linuxPath;
    } catch (e) {}
  }

  const isArm64 = process.arch === 'arm64';
  const gzName = isArm64 ? 'ffmpeg-linux-arm64.gz' : 'ffmpeg-linux-x64.gz';
  const gzPath = path.join(__dirname, 'bin', 'ffmpeg', gzName);

  if (fs.existsSync(gzPath)) {
    try {
      console.log(`[OmniCast Stream] Desempaquetando binario estático de FFmpeg para Linux (${isArm64 ? 'arm64' : 'x64'})...`);
      const gzBuffer = fs.readFileSync(gzPath);
      const elfBuffer = zlib.gunzipSync(gzBuffer);
      fs.writeFileSync(linuxPath, elfBuffer);
      fs.chmodSync(linuxPath, 0o755);
      console.log('[OmniCast Stream] Binario FFmpeg para Linux listo y ejecutable.');
      return linuxPath;
    } catch (err) {
      console.warn('[OmniCast Stream] Error desempaquetando binario Linux FFmpeg:', err.message);
    }
  }
  return null;
}

function getFfmpegPath() {
  if (process.platform === 'win32') {
    const winPath = path.join(__dirname, 'bin', 'ffmpeg', 'ffmpeg.exe');
    if (fs.existsSync(winPath)) return winPath;
    try {
      const check = spawnSync('where', ['ffmpeg']);
      if (check.status === 0) return 'ffmpeg';
    } catch (e) {}
    return 'ffmpeg';
  }

  // Non-Windows: Linux, Docker, Railway, Render, VPS, macOS
  // NEVER execute a Windows .exe binary on Linux (which triggers spawn EACCES error)

  // 1. Check system PATH first via 'which ffmpeg'
  try {
    const check = spawnSync('which', ['ffmpeg']);
    if (check.status === 0) {
      const detected = (check.stdout ? check.stdout.toString().trim() : '') || 'ffmpeg';
      return detected;
    }
  } catch (e) {}

  // 2. Check standard Linux/Unix installation locations
  const commonLinuxPaths = [
    '/usr/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/bin/ffmpeg',
    '/root/.nix-profile/bin/ffmpeg',
    '/nix/var/nix/profiles/default/bin/ffmpeg'
  ];
  for (const p of commonLinuxPaths) {
    if (fs.existsSync(p)) {
      try {
        const testRes = spawnSync(p, ['-version']);
        if (testRes.status === 0) return p;
      } catch (e) {}
    }
  }

  // 3. Auto-unpack and use bundled standalone static Linux binary
  const bundledLinux = ensureLinuxFfmpegBinary();
  if (bundledLinux) {
    return bundledLinux;
  }

  return 'ffmpeg';
}

function prewarmDns() {
  const hosts = ['rtmp-api.facebook.com', 'a.rtmp.youtube.com'];
  for (const h of hosts) {
    dns.lookup(h, (err, address) => {
      if (!err && address) {
        addFfmpegLog(`[DNS Warm] ${h} -> ${address}`);
      }
    });
  }
}
prewarmDns();
setInterval(prewarmDns, 60000);

let cachedHasFfmpeg = null;
function hasFfmpeg() {
  if (cachedHasFfmpeg === true) return true;
  const p = getFfmpegPath();
  try {
    const res = spawnSync(p, ['-version']);
    if (res && res.status === 0) {
      cachedHasFfmpeg = true;
      return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

function getStandbyJpegBuffer() {
  if (standbyJpegBuffer && standbyJpegBuffer.length > 100) return standbyJpegBuffer;
  try {
    const ffmpegPath = getFfmpegPath();
    if (hasFfmpeg()) {
      const res = spawnSync(ffmpegPath, [
        '-f', 'lavfi',
        '-i', 'color=c=0x0d131f:s=960x540:r=1',
        '-frames:v', '1',
        '-f', 'image2pipe',
        '-vcodec', 'mjpeg',
        '-q:v', '3',
        'pipe:1'
      ], { maxBuffer: 2 * 1024 * 1024 });
      if (res && res.stdout && res.stdout.length > 100 && res.stdout[0] === 0xFF && res.stdout[1] === 0xD8) {
        let buf = res.stdout;
        if (buf[buf.length - 2] !== 0xFF || buf[buf.length - 1] !== 0xD9) {
          buf = Buffer.concat([buf, Buffer.from([0xFF, 0xD9])]);
        }
        standbyJpegBuffer = buf;
        if (!currentFrameJpeg) currentFrameJpeg = standbyJpegBuffer;
        return standbyJpegBuffer;
      }
    }
  } catch (e) {}
  return null;
}
getStandbyJpegBuffer();

function writeChunkToFfmpeg(rawData, source = 'WS') {
  const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
  if (!buf || buf.length < 4) return;

  // Accept JPEG frames (0xFF 0xD8) into the live 30fps server frame buffer
  if (buf[0] === 0xFF && buf[1] === 0xD8) {
    currentFrameJpeg = buf;
    streamChunkCount++;
    liveStreamState.stats.totalBytes += buf.length;
    if (streamChunkCount <= 4 || streamChunkCount % 25 === 0) {
      console.log(`[Stream ${source}] Live Frame #${streamChunkCount} updated: ${buf.length} bytes (Total: ${Math.round(liveStreamState.stats.totalBytes / 1024)} KB)`);
    }
    return;
  }
}

let cachedDirectShowAudioDevice = null;

// STREAM HEALTH MONITOR (como el panel de estadísticas de OBS): cuántos cuadros REALES llegan del navegador.
// Si llegan < 20 fps, el servidor está repitiendo el último cuadro (imagen congelada en Facebook).
let lastHealthChunkCount = 0;
setInterval(() => {
  if (!activeFfmpegProcess) { lastHealthChunkCount = streamChunkCount; return; }
  const fps = (streamChunkCount - lastHealthChunkCount) / 5;
  lastHealthChunkCount = streamChunkCount;
  liveStreamState.stats.browserFps = fps;
  console.log(`[Stream Health] Cuadros reales del navegador: ${fps.toFixed(1)} fps${fps < 20 ? '  <-- CONGELAMIENTO: el navegador no está enviando cuadros' : ''}`);
  if (activeStreamWebSocket && activeStreamWebSocket.readyState === WebSocket.OPEN) {
    try { activeStreamWebSocket.send(JSON.stringify({ type: 'health', browserFps: fps })); } catch (e) {}
  }
}, 5000);
function detectDirectShowAudioDevice() {
  if (cachedDirectShowAudioDevice !== null) return cachedDirectShowAudioDevice;
  if (process.platform !== 'win32') return null;
  try {
    const ffmpegPath = getFfmpegPath();
    if (hasFfmpeg()) {
      const res = spawnSync(ffmpegPath, ['-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { encoding: 'utf8' });
      const output = (res.stderr || '') + (res.stdout || '');
      const audioSection = output.split('DirectShow audio devices')[1] || '';
      const matches = [...audioSection.matchAll(/\"([^\"]+)\"/g)].map(m => m[1]);
      // Prefer real physical microphones (Realtek, USB, etc.), avoid virtual loopbacks
      const best = matches.find(m => /realtek|mic|microf|usb|audio/i.test(m)) || matches[0];
      if (best) {
        cachedDirectShowAudioDevice = best;
        console.log(`[FFmpeg Audio] DirectShow physical microphone detected: "${best}"`);
        return best;
      }
    }
  } catch (e) {
    console.warn('[FFmpeg Audio] Device detection warning:', e.message);
  }
  cachedDirectShowAudioDevice = '';
  return '';
}

let activeTlsRelays = [];

function createLocalTlsRtmpRelay(targetUrl) {
  return new Promise((resolve) => {
    try {
      // Relays BOTH rtmps:// (TLS) and rtmp:// (plain TCP) so FFmpeg only ever connects to 127.0.0.1.
      // The static FFmpeg build (statically linked glibc) crashes with SIGSEGV when it resolves
      // hostnames itself (e.g. rtmp://a.rtmp.youtube.com), so Node must do the DNS + connect.
      const isTls = !!targetUrl && targetUrl.startsWith('rtmps://');
      const isPlain = !!targetUrl && targetUrl.startsWith('rtmp://');
      if (!isTls && !isPlain) {
        return resolve({ url: targetUrl, close: () => {} });
      }

      // Parse rtmp(s)://hostname:port/app/key
      const raw = targetUrl.replace(/^rtmps?:\/\//, '');
      const slashIdx = raw.indexOf('/');
      const hostPart = slashIdx !== -1 ? raw.substring(0, slashIdx) : raw;
      const pathPart = slashIdx !== -1 ? raw.substring(slashIdx) : '';

      const colonIdx = hostPart.indexOf(':');
      const remoteHost = colonIdx !== -1 ? hostPart.substring(0, colonIdx) : hostPart;
      const remotePort = colonIdx !== -1 ? parseInt(hostPart.substring(colonIdx + 1), 10) : (isTls ? 443 : 1935);

      // Plain rtmp:// to a literal local/IP host needs no relay
      if (isPlain && (net.isIP(remoteHost) || remoteHost === 'localhost')) {
        return resolve({ url: targetUrl, close: () => {} });
      }

      const activeSockets = new Set();

      const server = net.createServer((clientSocket) => {
        activeSockets.add(clientSocket);

        const tlsSocket = isTls
          ? tls.connect({
              host: remoteHost,
              port: remotePort,
              servername: remoteHost,
              rejectUnauthorized: false
            })
          : net.connect({ host: remoteHost, port: remotePort });
        if (!isTls) {
          try { tlsSocket.setNoDelay(true); } catch (e) {}
        }

        activeSockets.add(tlsSocket);

        // Native duplex streaming pipe: Node automatically buffers early writes until TLS connects
        clientSocket.pipe(tlsSocket);
        tlsSocket.pipe(clientSocket);

        tlsSocket.on('error', (err) => {
          addFfmpegLog(`[TLS Relay ${remoteHost}] Socket error: ${err.message}`);
          try { clientSocket.destroy(); } catch (e) {}
        });

        tlsSocket.on('close', () => {
          activeSockets.delete(tlsSocket);
          try { clientSocket.destroy(); } catch (e) {}
        });

        clientSocket.on('error', (err) => {
          addFfmpegLog(`[TLS Relay ${remoteHost}] Client error: ${err.message}`);
          try { tlsSocket.destroy(); } catch (e) {}
        });

        clientSocket.on('close', () => {
          activeSockets.delete(clientSocket);
          // Let clientSocket.pipe(tlsSocket) flush RTMP FCUnpublish + deleteStream via tlsSocket.end()
          // before force-destroying the remote socket
          try { tlsSocket.end(); } catch (e) {}
          setTimeout(() => {
            try { if (!tlsSocket.destroyed) tlsSocket.destroy(); } catch (e) {}
          }, 1500);
        });
      });

      server.on('error', (err) => {
        addFfmpegLog(`[TLS Relay Server Error]: ${err.message}`);
        resolve({ url: targetUrl, close: () => {} });
      });

      server.listen(0, '127.0.0.1', () => {
        const localPort = server.address().port;
        const localUrl = `rtmp://127.0.0.1:${localPort}${pathPart}`;
        console.log(`[OmniCast Stream] Local TLS Bridge active: 127.0.0.1:${localPort} -> ${remoteHost}:${remotePort}`);
        addFfmpegLog(`[TLS Bridge] Active on 127.0.0.1:${localPort} -> ${remoteHost}:${remotePort}`);
        resolve({
          url: localUrl,
          close: () => {
            try { server.close(); } catch (e) {}
            for (const s of activeSockets) {
              try { s.end(); } catch (e) {}
            }
            setTimeout(() => {
              for (const s of activeSockets) {
                try { if (!s.destroyed) s.destroy(); } catch (e) {}
              }
              activeSockets.clear();
            }, 1200);
          }
        });
      });
    } catch (err) {
      resolve({ url: targetUrl, close: () => {} });
    }
  });
}

let ffmpegAutoRetryTimer = null;

function closeRelaysList(relays) {
  if (!relays || relays.length === 0) return;
  for (const r of relays) {
    try { r.close(); } catch (e) {}
  }
}

function stopFfmpegStream(notifyClient = true) {
  if (ffmpegAutoRetryTimer) {
    clearTimeout(ffmpegAutoRetryTimer);
    ffmpegAutoRetryTimer = null;
  }
  if (ffmpegFramePumpTimer) {
    clearInterval(ffmpegFramePumpTimer);
    ffmpegFramePumpTimer = null;
  }
  if (ffmpegAudioPumpTimer) {
    clearInterval(ffmpegAudioPumpTimer);
    ffmpegAudioPumpTimer = null;
  }
  liveStreamState.isStreaming = false;
  liveStreamState.startTime = null;
  streamHasValidHeader = false;
  streamChunkCount = 0;
  pendingStreamChunks = [];
  pcmAudioQueue = [];
  pcmQueueBytes = 0;
  pcmPacketCount = 0;
  pcmPrebuffered = false;
  lastPcmPacketTime = 0;
  activeTargetNames = [];

  const relaysToClose = activeTlsRelays;
  activeTlsRelays = [];

  if (activeFfmpegProcess) {
    const proc = activeFfmpegProcess;
    activeFfmpegProcess = null;

    try {
      if (proc.stdin && proc.stdin.writable) {
        proc.stdin.end(); // Clean EOF -> triggers RTMP FCUnpublish + deleteStream
      }
      if (proc.stdio && proc.stdio[3] && proc.stdio[3].writable) {
        proc.stdio[3].end();
      }
    } catch (e) {}

    const killTimer = setTimeout(() => {
      try { proc.kill(); } catch (e) {}
      closeRelaysList(relaysToClose);
    }, 2200);

    proc.once('close', (code) => {
      clearTimeout(killTimer);
      closeRelaysList(relaysToClose);
      console.log(`[FFmpeg RTMP] Stream finished cleanly with code ${code}`);
    });
  } else {
    closeRelaysList(relaysToClose);
  }

  if (notifyClient) {
    if (activeStreamWebSocket && activeStreamWebSocket.readyState === WebSocket.OPEN) {
      try {
        activeStreamWebSocket.send(JSON.stringify({ type: 'stopped' }));
      } catch (e) {}
    }
    broadcastSSE('stream_status', { isStreaming: false, stopped: true });
  }
}

function sanitizeStreamKey(rawKey) {
  let k = String(rawKey || '').replace(/\s+/g, '').trim();
  // If multiple Facebook keys (FB-<digits>-<digits>-...) were concatenated, keep the last (newest) key
  const fbRegex = /FB-\d+-\d+-[A-Za-z0-9_-]+/g;
  const fbMatches = k.match(fbRegex);
  if (fbMatches && fbMatches.length > 1) {
    return fbMatches[fbMatches.length - 1];
  }
  // If multiple 24-char YouTube keys (xxxx-xxxx-xxxx-xxxx-xxxx) were concatenated, keep the last (newest) key
  const ytRegex = /[a-z0-9]{4}(?:-[a-z0-9]{4}){4}/gi;
  const ytMatches = k.match(ytRegex);
  if (ytMatches && ytMatches.length > 1 && k.length > 24) {
    return ytMatches[ytMatches.length - 1];
  }
  // Collapse keys accidentally pasted twice identically
  if (k.length >= 8 && k.length % 2 === 0) {
    const half = k.length / 2;
    if (k.substring(0, half) === k.substring(half)) k = k.substring(0, half);
  }
  return k;
}

function resolveLatestFacebookKey(rawKey) {
  const trimmed = sanitizeStreamKey(rawKey);
  // If key is empty or matches dummy test keys or expired session keys, check OBS profile or persistentDb for real key
  const isDummyOrExpired = !trimmed || 
    trimmed === 'FB-10243398655477601-0-Ab7vOtOaRuRCvYfxN4R6KnuS' ||
    trimmed === 'FB-1049284729184712-live' ||
    trimmed.startsWith('fb-test-key');
  if (isDummyOrExpired) {
    try {
      const obsProfilePath = path.join(process.env.APPDATA || '', 'obs-studio', 'basic', 'profiles', 'OPEN', 'service.json');
      if (fs.existsSync(obsProfilePath)) {
        const obsSvc = JSON.parse(fs.readFileSync(obsProfilePath, 'utf8'));
        if (obsSvc && obsSvc.settings && obsSvc.settings.key && obsSvc.settings.key.trim().startsWith('FB-')) {
          return sanitizeStreamKey(obsSvc.settings.key);
        }
      }
    } catch (e) {}
    try {
      if (persistentDb && persistentDb.streamingConfig && persistentDb.streamingConfig.facebook && persistentDb.streamingConfig.facebook.key) {
        const dbKey = sanitizeStreamKey(persistentDb.streamingConfig.facebook.key);
        if (dbKey && dbKey.startsWith('FB-') && !dbKey.startsWith('fb-test-key')) {
          return dbKey;
        }
      }
    } catch (e) {}
    return '';
  }
  return trimmed;
}

function resolveLatestYouTubeKey(rawKey) {
  const trimmed = sanitizeStreamKey(rawKey);
  const isDummy = !trimmed || trimmed.startsWith('yt-test-key') || trimmed === 'yt-live-9382-7712-4412-omni';
  if (isDummy) {
    try {
      if (persistentDb && persistentDb.streamingConfig && persistentDb.streamingConfig.youtube && persistentDb.streamingConfig.youtube.key) {
        const dbKey = sanitizeStreamKey(persistentDb.streamingConfig.youtube.key);
        if (dbKey && !dbKey.startsWith('yt-test-key') && dbKey !== 'yt-live-9382-7712-4412-omni') {
          return dbKey;
        }
      }
    } catch (e) {}
    return '';
  }
  return trimmed;
}

let isStartingFfmpegStream = false;

async function startFfmpegStream(dest, activeWs, retryCount = 0) {
  if (isStartingFfmpegStream && retryCount === 0) {
    console.log('[FFmpeg RTMP] Stream start already in progress, ignoring duplicate start call');
    return { success: true, pending: true };
  }
  isStartingFfmpegStream = true;
  try {
    loadPersistentDatabase();
    dest = dest || {};
    const yt = dest.youtube || {};
    const fb = dest.facebook || {};

    // If FFmpeg is already actively running from a concurrent start call within the last 3 seconds, attach the WebSocket and reuse it
    if (retryCount === 0 && activeFfmpegProcess && liveStreamState.isStreaming && liveStreamState.startTime && (Date.now() - liveStreamState.startTime < 3000)) {
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(JSON.stringify({
          type: 'ready',
          message: `Pipeline RTMP listo para ${activeTargetNames.join(' y ')}`,
          destinations: activeTargetNames
        }));
      }
      return { success: true, destinations: activeTargetNames };
    }

  const targets = [];

  // PRUEBA LOCAL (como la grabación de prueba de Wirecast/OBS): misma tubería exacta, pero escribe a un archivo
  // en vez de Facebook/YouTube, para verificar que el video de salida realmente se mueve.
  if (dest.localTest) {
    const recDir = path.join(__dirname, 'recordings');
    if (!fs.existsSync(recDir)) fs.mkdirSync(recDir, { recursive: true });
    const outFile = path.join(recDir, `prueba_local_${Date.now()}.flv`);
    targets.push({ name: 'Prueba Local', url: outFile });
    liveStreamState.lastLocalTestFile = outFile;
    console.log(`[FFmpeg RTMP] PRUEBA LOCAL -> ${outFile}`);
  }

  const resolvedFbKey = dest.localTest ? null : resolveLatestFacebookKey(fb.key);
  if (fb.enabled && resolvedFbKey && resolvedFbKey !== 'FB-1049284729184712-live' && !resolvedFbKey.startsWith('fb-test-key')) {
    // Use OBS Studio's exact RTMPS endpoint for Facebook Live
    let rawUrl = (fb.url || 'rtmps://rtmp-api.facebook.com:443/rtmp/').trim();
    if (rawUrl.includes('live-api-s.facebook.com')) {
      rawUrl = 'rtmps://rtmp-api.facebook.com:443/rtmp/';
    }
    const targetUrl = rawUrl.endsWith('/') ? `${rawUrl}${resolvedFbKey}` : `${rawUrl}/${resolvedFbKey}`;
    targets.push({ name: 'Facebook Live', url: targetUrl });
  }

  const resolvedYtKey = dest.localTest ? null : resolveLatestYouTubeKey(yt.key);
  if (!dest.localTest && yt.enabled && resolvedYtKey) {
    const rawUrl = (yt.url || 'rtmp://a.rtmp.youtube.com/live2').trim();
    const targetUrl = rawUrl.endsWith('/') ? `${rawUrl}${resolvedYtKey}` : `${rawUrl}/${resolvedYtKey}`;
    targets.push({ name: 'YouTube Live', url: targetUrl });
  }

  if (targets.length === 0) {
    const err = 'No hay destinos de transmisión con clave válida configurada. Por favor ingresa tu clave en Destinos de Transmisión.';
    console.warn('[WebSocket Stream] Start rejected: No valid targets configured');
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      activeWs.send(JSON.stringify({ type: 'error', message: err }));
    }
    return { error: err };
  }

  // Clean up any existing stream process without sending 'stopped' to new client
  stopFfmpegStream(false);

  // Wrap any RTMP/RTMPS targets in native Node.js bridges to guarantee 100% stable connection on any OS/container
  const preparedTargets = [];
  for (const t of targets) {
    if (t.url.startsWith('rtmps://') || t.url.startsWith('rtmp://')) {
      const relay = await createLocalTlsRtmpRelay(t.url);
      activeTlsRelays.push(relay);
      preparedTargets.push({ name: t.name, url: relay.url });
    } else {
      preparedTargets.push(t);
    }
  }

  const ffmpegPath = getFfmpegPath();
  if (!hasFfmpeg()) {
    const err = 'Binario FFmpeg no disponible en este servidor.';
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      activeWs.send(JSON.stringify({ type: 'error', message: err }));
    }
    return { error: err };
  }

  // Ensure initial standby JPEG frame exists so FFmpeg starts encoding at t=0.00s immediately
  if (!currentFrameJpeg) {
    getStandbyJpegBuffer();
  }

  // Pipeline unificado OBS-grade: Video JPEG en pipe:0 + Mezcla Real WebAudio PCM 44.1kHz Estéreo en pipe:3
  liveAudioMutedFlag = Boolean(dest && dest.audioMuted);
  pcmAudioQueue = [];
  pcmQueueBytes = 0;
  pcmPacketCount = 0;
  pcmPrebuffered = false;
  lastPcmPacketTime = 0;
  console.log(`[FFmpeg Audio] Ingesting live Fairlight WebAudio mix via pipe:3 (initial mute: ${liveAudioMutedFlag})`);

  const ffmpegArgs = [
    '-probesize', '262144',
    '-analyzeduration', '200000',
    '-thread_queue_size', '4096',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-framerate', '30',
    '-i', 'pipe:0',
    '-probesize', '65536',
    '-analyzeduration', '200000',
    '-thread_queue_size', '4096',
    '-f', 's16le',
    '-ar', String(PCM_SAMPLE_RATE),
    '-ac', '2',
    '-i', 'pipe:3'
  ];

  ffmpegArgs.push(
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-vf', 'scale=1280:720,format=yuv420p,setpts=N/(30*TB)',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-threads', '2',
    '-profile:v', 'main',
    '-b:v', '2500k',
    '-minrate', '2200k',
    '-maxrate', '2800k',
    '-bufsize', '3600k',
    '-x264-params', 'nal-hrd=cbr:force-cfr=1',
    '-pix_fmt', 'yuv420p',
    '-r', '30',
    '-g', '60',
    '-keyint_min', '15',
    '-sc_threshold', '40',
    '-c:a', 'aac',
    '-b:a', '256k',
    '-ar', '44100',
    '-ac', '2',
    '-flags', '+global_header',
    '-max_muxing_queue_size', '9999',
    '-flvflags', 'no_duration_filesize'
  );

  if (preparedTargets.length === 1) {
    ffmpegArgs.push('-rw_timeout', '15000000', '-f', 'flv', preparedTargets[0].url);
  } else {
    const teeTargets = preparedTargets.map(t => `[f=flv:onfail=ignore:use_fifo=1:fifo_options=drop_pkts_on_overflow=1]${t.url}`).join('|');
    ffmpegArgs.push('-f', 'tee', teeTargets);
  }

  activeTargetNames = preparedTargets.map(t => t.name);
  const warnedTargets = new Set();
  let hasEncodedFrames = false;

  console.log(`[FFmpeg RTMP] Spawning OBS-grade 30fps pipeline for: ${activeTargetNames.join(' & ')} (attempt ${retryCount + 1})`);
  addFfmpegLog(`[FFmpeg RTMP] Spawning pipeline for targets: ${activeTargetNames.join(', ')} (attempt ${retryCount + 1})`);
  const proc = spawn(ffmpegPath, ffmpegArgs, { stdio: ['pipe', 'ignore', 'pipe', 'pipe'] });
  activeFfmpegProcess = proc;
  streamHasValidHeader = true;
  streamChunkCount = 0;

  liveStreamState.isStreaming = true;
  liveStreamState.startTime = Date.now();
  liveStreamState.destinations = dest;
  liveStreamState.stats = { fps: 30, bitrate: 2800, speed: '1x', totalBytes: 0, droppedFrames: 0, pcmPackets: 0, error: null };

  // Unified Wall-Clock 30.000 FPS Video + 44.1kHz PCM Audio Master Clock (zero A/V drift)
  const streamClockStart = Date.now();
  let videoFramesWritten = 0;
  let audioBytesWritten = 0;

  if (currentFrameJpeg && proc.stdin && proc.stdin.writable && !proc.stdin.destroyed) {
    try {
      proc.stdin.write(currentFrameJpeg);
      videoFramesWritten = 1;
    } catch (e) {}
  }

  const audioPipeInit = proc.stdio && proc.stdio[3];
  if (audioPipeInit && audioPipeInit.writable && !audioPipeInit.destroyed) {
    try {
      const seed = Buffer.alloc(Math.floor(PCM_SAMPLE_RATE * 0.04) * PCM_BYTES_PER_SAMPLE, 0);
      audioPipeInit.write(seed);
      audioBytesWritten += seed.length;
    } catch (e) {}
  }

  clearInterval(ffmpegFramePumpTimer);
  clearInterval(ffmpegAudioPumpTimer);
  ffmpegFramePumpTimer = setInterval(() => {
    if (!activeFfmpegProcess || activeFfmpegProcess !== proc) return;
    const elapsedSec = (Date.now() - streamClockStart) / 1000;

    // 1. Video frame clock locked strictly to 30.000 fps wall time
    if (proc.stdin && proc.stdin.writable && !proc.stdin.destroyed && currentFrameJpeg) {
      const targetFrames = Math.floor(elapsedSec * 30) + 1;
      let framesDue = targetFrames - videoFramesWritten;
      if (framesDue > 2) {
        videoFramesWritten = targetFrames - 2;
        framesDue = 2;
      }
      while (framesDue > 0) {
        try {
          proc.stdin.write(currentFrameJpeg);
          videoFramesWritten++;
          framesDue--;
        } catch (e) {
          break;
        }
      }
    }

    // 2. Audio PCM clock locked strictly to 44,100.000 Hz stereo s16le wall time
    const audioPipe = proc.stdio && proc.stdio[3];
    if (audioPipe && audioPipe.writable && !audioPipe.destroyed) {
      const targetBytes = Math.floor(elapsedSec * PCM_SAMPLE_RATE) * PCM_BYTES_PER_SAMPLE + Math.floor(PCM_SAMPLE_RATE * 0.04) * PCM_BYTES_PER_SAMPLE;
      let due = targetBytes - audioBytesWritten;
      due = due - (due % PCM_BYTES_PER_SAMPLE);
      if (due > 0) {
        const maxStep = Math.floor(PCM_BYTES_PER_SEC * 0.2);
        if (due > maxStep) due = maxStep - (maxStep % PCM_BYTES_PER_SAMPLE);
        const chunk = dequeuePcmBytesForPump(due);
        if (chunk && chunk.length > 0) {
          try {
            audioPipe.write(chunk);
            audioBytesWritten += chunk.length;
          } catch (e) {}
        }
      }
    }
  }, 16);

  proc.stdin.on('error', (err) => {
    if (err.code !== 'EPIPE') {
      console.warn('[FFmpeg stdin error]:', err.message);
      addFfmpegLog(`[FFmpeg stdin error]: ${err.message}`);
    }
  });
  if (proc.stdio && proc.stdio[3]) {
    proc.stdio[3].on('error', (err) => {
      if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') {
        console.warn('[FFmpeg audio pipe error]:', err.message);
        addFfmpegLog(`[FFmpeg audio pipe error]: ${err.message}`);
      }
    });
  }

  proc.stderr.on('data', (data) => {
    const text = data.toString();
    const rawLines = text.split(/\r?\n/).filter(Boolean);
    for (const l of rawLines) {
      addFfmpegLog(l);
    }
    if (!text.includes('frame=')) {
      console.log('[FFmpeg]:', text.trim());
    } else {
      hasEncodedFrames = true;
      const lines = text.trim().split(/\r?\n/);
      const lastLine = lines[lines.length - 1];
      console.log('[FFmpeg Frame]:', lastLine);
    }
    const fpsMatch = text.match(/fps=\s*([\d\.]+)/);
    const brMatch = text.match(/bitrate=\s*([\d\.]+)kbits\/s/);
    const spMatch = text.match(/speed=\s*([\d\.]+x)/);
    const dropMatch = text.match(/drop=\s*([\d]+)/);

    if (fpsMatch) liveStreamState.stats.fps = parseFloat(fpsMatch[1]);
    if (brMatch) liveStreamState.stats.bitrate = parseFloat(brMatch[1]);
    if (spMatch) liveStreamState.stats.speed = spMatch[1];
    if (dropMatch) liveStreamState.stats.droppedFrames = parseInt(dropMatch[1], 10);

    if (fpsMatch || brMatch) {
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(JSON.stringify({ type: 'telemetry', stats: liveStreamState.stats }));
      }
      broadcastSSE('stream_telemetry', liveStreamState.stats);
    }

    if (/all tee outputs failed/i.test(text)) {
      console.error('[FFmpeg RTMP Fatal]:', text.trim());
      const errMsg = 'Todos los destinos RTMP fallaron. Verifica tus claves en Ajustes > Destinos.';
      liveStreamState.stats.error = errMsg;
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(JSON.stringify({ type: 'error', message: errMsg }));
      }
      broadcastSSE('stream_error', { error: errMsg });
    } else if (/slave muxer #\d+ failed|Slave '.*': error opening|handshake failed|connection refused|session has been invalidated/i.test(text)) {
      console.warn('[FFmpeg RTMP Warning]:', text.trim());
      let failedTarget = 'la plataforma';
      const slaveIdxMatch = text.match(/slave muxer #(\d+) failed/i);
      if (slaveIdxMatch && preparedTargets[parseInt(slaveIdxMatch[1], 10)]) {
        failedTarget = preparedTargets[parseInt(slaveIdxMatch[1], 10)].name;
      } else if (/youtube|\/live2\//i.test(text)) {
        failedTarget = 'YouTube Live';
      } else if (/facebook|rtmp-api\.facebook|\/rtmp\/|FB-/i.test(text)) {
        failedTarget = 'Facebook Live';
      }

      if (targets.length === 1) {
        const errMsg = `La plataforma (${failedTarget}) rechazó la conexión RTMP (clave caducada o sesión anterior cerrándose).`;
        liveStreamState.stats.error = errMsg;
      } else if (!warnedTargets.has(failedTarget)) {
        warnedTargets.add(failedTarget);
        activeTargetNames = activeTargetNames.filter(n => n !== failedTarget);
        const remainingStr = activeTargetNames.join(' y ') || 'el otro destino activo';
        const warnMsg = `⚠️ ${failedTarget} rechazó la conexión RTMP, pero la transmisión continúa en vivo hacia ${remainingStr}.`;
        if (activeWs && activeWs.readyState === WebSocket.OPEN) {
          activeWs.send(JSON.stringify({ type: 'warning', message: warnMsg }));
          if (activeTargetNames.length > 0) {
            activeWs.send(JSON.stringify({ type: 'destinations_update', destinations: activeTargetNames }));
          }
        }
        broadcastSSE('stream_warning', { warning: warnMsg, destinations: activeTargetNames });
      }
    }
  });

  proc.on('close', (code, signal) => {
    console.log(`[FFmpeg RTMP] Stream ended with exit code ${code}, signal: ${signal}`);
    addFfmpegLog(`[FFmpeg RTMP] Stream ended with exit code ${code}, signal: ${signal}`);
    if (activeFfmpegProcess === proc) {
      if (ffmpegFramePumpTimer) {
        clearInterval(ffmpegFramePumpTimer);
        ffmpegFramePumpTimer = null;
      }
      if (ffmpegAudioPumpTimer) {
        clearInterval(ffmpegAudioPumpTimer);
        ffmpegAudioPumpTimer = null;
      }
      pcmAudioQueue = [];
      pcmQueueBytes = 0;
      pcmPrebuffered = false;
      activeFfmpegProcess = null;

      const relaysToClose = activeTlsRelays;
      activeTlsRelays = [];
      closeRelaysList(relaysToClose);

      // Auto-retry if initial RTMP handshake hit a transient session teardown cooldown (code 251 / 1 with 0 encoded frames)
      if (!hasEncodedFrames && !signal && (code === 251 || code === 1) && retryCount < 3 && activeWs && activeWs.readyState === WebSocket.OPEN) {
        console.log(`[FFmpeg RTMP] Handshake transient rejection (code ${code}), auto-retrying in 2.5s (${retryCount + 1}/3)...`);
        addFfmpegLog(`[FFmpeg RTMP] Reintentando enlace RTMP automáticamente (${retryCount + 1}/3)...`);
        ffmpegAutoRetryTimer = setTimeout(() => {
          ffmpegAutoRetryTimer = null;
          if (activeWs && activeWs.readyState === WebSocket.OPEN) {
            startFfmpegStream(dest, activeWs, retryCount + 1);
          }
        }, 2500);
        return;
      }

      liveStreamState.isStreaming = false;
      streamHasValidHeader = false;

      let detectedError = liveStreamState.stats.error;
      if (!detectedError && (code !== 0 || signal) && !hasEncodedFrames) {
        const meaningfulLogs = recentFfmpegLogs
          .map(l => l.replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, ''))
          .filter(l => !l.startsWith('[FFmpeg Frame]') && !l.includes('frame=') && !l.includes('speed=') && !l.includes('Stream ended') && !l.includes('EPIPE') && !l.includes('ECONNRESET'));
        const lastErr = meaningfulLogs.slice(-2).join(' | ');
        detectedError = lastErr || (signal ? `Proceso terminado por señal ${signal}` : `Servidor RTMP cerró la transmisión (código ${code})`);
      }

      const stopPayload = {
        type: 'stopped',
        code,
        signal,
        error: detectedError || null
      };
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(JSON.stringify(stopPayload));
      }
      broadcastSSE('stream_status', { isStreaming: false, code, signal, error: stopPayload.error });
    }
  });

  proc.on('error', (err) => {
    console.error('[FFmpeg RTMP Process Error]:', err);
    addFfmpegLog(`[FFmpeg RTMP Process Error]: ${err.message}`);
    if (activeFfmpegProcess === proc) {
      liveStreamState.stats.error = err.message;
      activeFfmpegProcess = null;
      liveStreamState.isStreaming = false;
      streamHasValidHeader = false;
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(JSON.stringify({ type: 'error', message: err.message }));
      }
      broadcastSSE('stream_status', { isStreaming: false, error: err.message });
    }
  });

  if (activeWs && activeWs.readyState === WebSocket.OPEN) {
    let readyMsg = `Pipeline RTMP listo para ${activeTargetNames.join(' y ')}`;
    if (yt.enabled && !resolvedYtKey && activeTargetNames.includes('Facebook Live')) {
      readyMsg = 'Transmitiendo a Facebook Live (YouTube en espera de clave en Ajustes > Destinos)';
    }
    activeWs.send(JSON.stringify({
      type: 'ready',
      message: readyMsg,
      destinations: activeTargetNames
    }));
  }
  broadcastSSE('stream_status', { isStreaming: true, destinations: activeTargetNames });

  return { success: true, destinations: activeTargetNames };
  } finally {
    isStartingFfmpegStream = false;
  }
}

// =========================================================================
// OMNICAST LOCAL TV BROADCAST: SINGLE-ENCODE fMP4 (MSE) + HLS FOR SALAS/TVs
// =========================================================================
function extractAvcCodecFromMoov(moovBuf) {
  try {
    const idx = moovBuf.indexOf(Buffer.from('avcC'));
    if (idx !== -1 && idx + 8 < moovBuf.length) {
      // ISO BMFF avcC payload starts immediately after 4-byte 'avcC' tag:
      // [version=1, AVCProfileIndication, profile_compatibility, AVCLevelIndication]
      const prof = moovBuf[idx + 5].toString(16).padStart(2, '0');
      const comp = moovBuf[idx + 6].toString(16).padStart(2, '0');
      const lvl = moovBuf[idx + 7].toString(16).padStart(2, '0');
      return `video/mp4; codecs="avc1.${prof}${comp}${lvl}, mp4a.40.2"`;
    }
  } catch (e) {}
  return 'video/mp4; codecs="avc1.42E01F, mp4a.40.2"';
}

function broadcastTvControl(payloadObj) {
  const msg = JSON.stringify(payloadObj);
  for (const client of tvStreamClients) {
    if (client.readyState === WebSocket.OPEN) {
      try { client.send(msg); } catch (e) {}
    }
  }
}

function broadcastTvBinary(buf) {
  for (const client of tvStreamClients) {
    if (client.readyState === WebSocket.OPEN && client.bufferedAmount <= 1024 * 1024) {
      try { client.send(buf, { binary: true }); } catch (e) {}
    }
  }
}

function stopTvFfmpegBroadcast() {
  if (tvFramePumpTimer) {
    clearInterval(tvFramePumpTimer);
    tvFramePumpTimer = null;
  }
  if (tvAudioPumpTimer) {
    clearInterval(tvAudioPumpTimer);
    tvAudioPumpTimer = null;
  }
  studioState.tvServiceLive = false;
  tvPcmAudioQueue = [];
  tvPcmQueueBytes = 0;
  tvPcmPrebuffered = false;
  tvFmp4InitSegment = null;
  tvLatestFragment = null;
  tvFragmentCount = 0;

  if (activeTvFfmpegProcess) {
    const proc = activeTvFfmpegProcess;
    activeTvFfmpegProcess = null;
    try {
      if (proc.stdin && proc.stdin.writable) proc.stdin.end();
      if (proc.stdio && proc.stdio[3] && proc.stdio[3].writable) proc.stdio[3].end();
    } catch (e) {}
    const killTimer = setTimeout(() => {
      try { proc.kill(); } catch (e) {}
    }, 2000);
    proc.once('close', () => clearTimeout(killTimer));
  }

  broadcastTvControl({ type: 'tv_status', active: false });
  broadcastSSE('tv_service_live', { active: false });
}

function startTvFfmpegBroadcast() {
  if (activeTvFfmpegProcess && studioState.tvServiceLive) {
    return { success: true, alreadyRunning: true };
  }

  const ffmpegPath = getFfmpegPath();
  if (!hasFfmpeg()) {
    return { error: 'Binario FFmpeg no disponible en este servidor.' };
  }

  stopTvFfmpegBroadcast();
  if (!currentFrameJpeg) {
    getStandbyJpegBuffer();
  }

  try {
    if (!fs.existsSync(TV_HLS_DIR)) fs.mkdirSync(TV_HLS_DIR, { recursive: true });
    for (const f of fs.readdirSync(TV_HLS_DIR)) {
      if (/\.(m3u8|ts|m4s)$/i.test(f)) {
        try { fs.unlinkSync(path.join(TV_HLS_DIR, f)); } catch (e) {}
      }
    }
  } catch (e) {}

  const hlsManifest = path.join(TV_HLS_DIR, 'live.m3u8').replace(/\\/g, '/');
  const teeTarget = `[f=mp4:movflags=frag_keyframe+empty_moov+default_base_moof:onfail=ignore]pipe:1|[f=hls:hls_time=1:hls_list_size=5:hls_flags=delete_segments:onfail=ignore]${hlsManifest}`;

  const tvArgs = [
    '-thread_queue_size', '2048',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-framerate', '30',
    '-i', 'pipe:0',
    '-thread_queue_size', '2048',
    '-f', 's16le',
    '-ar', String(PCM_SAMPLE_RATE),
    '-ac', '2',
    '-i', 'pipe:3',
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-vf', 'scale=960:540,format=yuv420p,setpts=N/(30*TB)',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-threads', '2',
    '-profile:v', 'baseline',
    '-level', '3.1',
    '-b:v', '1800k',
    '-maxrate', '2000k',
    '-bufsize', '2000k',
    '-pix_fmt', 'yuv420p',
    '-r', '30',
    '-g', '30',
    '-keyint_min', '30',
    '-sc_threshold', '0',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '44100',
    '-ac', '2',
    '-flags', '+global_header',
    '-max_muxing_queue_size', '9999',
    '-f', 'tee',
    teeTarget
  ];

  console.log('[TV Broadcast LAN] Spawning local Salas/TVs encoder (fMP4 MSE + HLS)...');
  const proc = spawn(ffmpegPath, tvArgs, { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  activeTvFfmpegProcess = proc;
  studioState.tvServiceLive = true;
  tvPcmAudioQueue = [];
  tvPcmQueueBytes = 0;
  tvPcmPrebuffered = false;
  tvFmp4InitSegment = null;
  tvLatestFragment = null;
  tvFragmentCount = 0;

  let boxAcc = Buffer.alloc(0);
  let ftypBox = null;
  let pendingMoof = null;

  proc.stdout.on('data', (chunk) => {
    if (activeTvFfmpegProcess !== proc) return;
    boxAcc = boxAcc.length ? Buffer.concat([boxAcc, chunk]) : chunk;

    while (boxAcc.length >= 8) {
      const boxSize = boxAcc.readUInt32BE(0);
      if (boxSize < 8) {
        boxAcc = Buffer.alloc(0);
        break;
      }
      if (boxAcc.length < boxSize) break;

      const boxType = boxAcc.subarray(4, 8).toString('ascii');
      const boxBuf = Buffer.from(boxAcc.subarray(0, boxSize));
      boxAcc = boxAcc.subarray(boxSize);

      if (boxType === 'ftyp') {
        ftypBox = boxBuf;
      } else if (boxType === 'moov') {
        tvFmp4Mime = extractAvcCodecFromMoov(boxBuf);
        tvFmp4InitSegment = ftypBox ? Buffer.concat([ftypBox, boxBuf]) : boxBuf;
        ftypBox = null;
        console.log(`[TV Broadcast LAN] Init segment ready (${tvFmp4InitSegment.length} bytes, ${tvFmp4Mime})`);
        broadcastTvControl({ type: 'tv_init', mime: tvFmp4Mime });
        broadcastTvBinary(tvFmp4InitSegment);
      } else if (boxType === 'moof') {
        pendingMoof = boxBuf;
      } else if (boxType === 'mdat' && pendingMoof) {
        const frag = Buffer.concat([pendingMoof, boxBuf]);
        pendingMoof = null;
        tvLatestFragment = frag;
        tvFragmentCount++;
        broadcastTvBinary(frag);
      }
    }
  });

  if (currentFrameJpeg && proc.stdin && proc.stdin.writable && !proc.stdin.destroyed) {
    try { proc.stdin.write(currentFrameJpeg); } catch (e) {}
  }

  tvFramePumpTimer = setInterval(() => {
    if (!activeTvFfmpegProcess || activeTvFfmpegProcess !== proc || !proc.stdin || !proc.stdin.writable || proc.stdin.destroyed) return;
    if (currentFrameJpeg) {
      try { proc.stdin.write(currentFrameJpeg); } catch (e) {}
    }
  }, 33);

  const tvClockStart = Date.now();
  let tvAudioWritten = 0;
  const tvAudioPipeInit = proc.stdio && proc.stdio[3];
  if (tvAudioPipeInit && tvAudioPipeInit.writable && !tvAudioPipeInit.destroyed) {
    try {
      const seed = Buffer.alloc(Math.floor(PCM_SAMPLE_RATE * 0.04) * PCM_BYTES_PER_SAMPLE, 0);
      tvAudioPipeInit.write(seed);
      tvAudioWritten += seed.length;
    } catch (e) {}
  }
  tvAudioPumpTimer = setInterval(() => {
    if (!activeTvFfmpegProcess || activeTvFfmpegProcess !== proc) return;
    const audioPipe = proc.stdio && proc.stdio[3];
    if (!audioPipe || !audioPipe.writable || audioPipe.destroyed) return;
    const targetBytes = Math.floor(((Date.now() - tvClockStart) / 1000) * PCM_SAMPLE_RATE) * PCM_BYTES_PER_SAMPLE + Math.floor(PCM_SAMPLE_RATE * 0.04) * PCM_BYTES_PER_SAMPLE;
    let due = targetBytes - tvAudioWritten;
    due = due - (due % PCM_BYTES_PER_SAMPLE);
    if (due <= 0) return;
    const maxStep = Math.floor(PCM_BYTES_PER_SEC * 0.2);
    if (due > maxStep) due = maxStep - (maxStep % PCM_BYTES_PER_SAMPLE);
    const out = dequeueTvPcmBytesForPump(due);
    if (out && out.length > 0) {
      try {
        audioPipe.write(out);
        tvAudioWritten += out.length;
      } catch (e) {}
    }
  }, 20);

  proc.stdin.on('error', () => {});
  if (proc.stdio && proc.stdio[3]) proc.stdio[3].on('error', () => {});
  proc.stderr.on('data', (d) => {
    const txt = d.toString();
    if (/error|invalid/i.test(txt) && !txt.includes('frame=')) {
      console.warn('[TV Broadcast FFmpeg]:', txt.trim());
    }
  });
  proc.on('close', (code) => {
    console.log(`[TV Broadcast LAN] Ended with exit code ${code}`);
    if (activeTvFfmpegProcess === proc) {
      if (tvFramePumpTimer) { clearInterval(tvFramePumpTimer); tvFramePumpTimer = null; }
      if (tvAudioPumpTimer) { clearInterval(tvAudioPumpTimer); tvAudioPumpTimer = null; }
      activeTvFfmpegProcess = null;
      studioState.tvServiceLive = false;
      tvFmp4InitSegment = null;
      tvLatestFragment = null;
      broadcastTvControl({ type: 'tv_status', active: false });
      broadcastSSE('tv_service_live', { active: false });
    }
  });

  broadcastTvControl({ type: 'tv_status', active: true });
  broadcastSSE('tv_service_live', { active: true });
  return { success: true };
}

const tvStreamWss = new WebSocket.Server({ noServer: true });
tvStreamWss.on('connection', (ws) => {
  tvStreamClients.add(ws);
  if (studioState.tvServiceLive && tvFmp4InitSegment) {
    try {
      ws.send(JSON.stringify({ type: 'tv_status', active: true }));
      ws.send(JSON.stringify({ type: 'tv_init', mime: tvFmp4Mime }));
      ws.send(tvFmp4InitSegment, { binary: true });
      if (tvLatestFragment) {
        ws.send(tvLatestFragment, { binary: true });
      }
    } catch (e) {}
  } else {
    try {
      ws.send(JSON.stringify({ type: 'tv_status', active: Boolean(studioState.tvServiceLive) }));
    } catch (e) {}
  }
  ws.on('close', () => tvStreamClients.delete(ws));
  ws.on('error', () => tvStreamClients.delete(ws));
});

const liveStreamWss = new WebSocket.Server({ noServer: true });

liveStreamWss.on('connection', (ws, request) => {
  console.log('[WebSocket Stream] Browser client connected');
  activeStreamWebSocket = ws;
  let startedForThisSocket = false;

  // Auto-start if config was passed in the WebSocket URL query string
  try {
    const host = (request && request.headers && request.headers.host) || 'localhost';
    const parsedUrl = new URL(request.url, `http://${host}`);
    const urlConfig = parsedUrl.searchParams.get('config');
    if (urlConfig) {
      const parsedConfig = JSON.parse(urlConfig);
      startedForThisSocket = true;
      startFfmpegStream(parsedConfig, ws);
    }
  } catch (urlErr) {
    console.warn('[WebSocket Stream] URL config parse warning:', urlErr.message);
  }

  ws.on('message', (message, isBinary) => {
    let buf = null;
    if (Buffer.isBuffer(message)) {
      buf = message;
    } else if (message instanceof ArrayBuffer) {
      buf = Buffer.from(message);
    } else if (ArrayBuffer.isView(message)) {
      buf = Buffer.from(message.buffer, message.byteOffset, message.byteLength);
    }

    // Direct PCM Audio chunk detection: 'PCM0' magic bytes (0x50 0x43 0x4D 0x30)
    if (buf && buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x43 && buf[2] === 0x4D && buf[3] === 0x30) {
      enqueuePcmAudioChunk(buf.subarray(4));
      return;
    }

    // Direct JPEG frame detection: 0xFF 0xD8 magic bytes
    if (buf && buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xD8) {
      writeChunkToFfmpeg(buf, 'WS');
      return;
    }

    if (isBinary && buf) {
      writeChunkToFfmpeg(buf, 'WS');
      return;
    }

    if (!isBinary && message) {
      const msgStr = typeof message === 'string' ? message : message.toString();
      if (msgStr.startsWith('data:image/')) {
        const comma = msgStr.indexOf(',');
        const b64Buf = Buffer.from(msgStr.substring(comma + 1), 'base64');
        writeChunkToFfmpeg(b64Buf, 'WS-B64');
        return;
      }
    }

    // Non-binary JSON control message
    try {
      const payload = JSON.parse(message.toString());
      if (payload.action === 'start') {
        if (!startedForThisSocket || !activeFfmpegProcess) {
          startedForThisSocket = true;
          startFfmpegStream(payload.config, ws);
        } else if (ws.readyState === WebSocket.OPEN) {
          // Always reply with ready so any client awaiting 'ready' after sending 'start' receives it
          ws.send(JSON.stringify({
            type: 'ready',
            message: `Pipeline RTMP listo para ${activeTargetNames.join(' y ')}`,
            destinations: activeTargetNames
          }));
        }
      } else if (payload.action === 'stop') {
        stopFfmpegStream();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stopped' }));
        }
      } else if (payload.action === 'stop_rtmp') {
        stopFfmpegStream();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stopped' }));
        }
      } else if (payload.action === 'start_tv_feed') {
        startTvFfmpegBroadcast();
      } else if (payload.action === 'stop_tv_feed') {
        stopTvFfmpegBroadcast();
      } else if (payload.action === 'set_audio_mute') {
        liveAudioMutedFlag = Boolean(payload.muted);
        if (liveStreamState.destinations) {
          liveStreamState.destinations.audioMuted = liveAudioMutedFlag;
        }
        if (liveAudioMutedFlag) {
          pcmAudioQueue = [];
          pcmQueueBytes = 0;
          pcmPrebuffered = false;
          tvPcmAudioQueue = [];
          tvPcmQueueBytes = 0;
          tvPcmPrebuffered = false;
        }
        console.log(`[FFmpeg Audio] Mute en vivo -> ${liveAudioMutedFlag ? 'MUTED (Silencio digital)' : 'ON (Audio activo)'}`);
      } else if (payload.action === 'log') {
        console.log(`[Client WS Log] ${payload.event}:`, JSON.stringify(payload.details || {}));
      }
    } catch (err) {
      if (buf) {
        writeChunkToFfmpeg(buf, 'WS');
      }
    }
  });

  ws.on('close', () => {
    console.log('[WebSocket Stream] Browser client disconnected');
    if (activeStreamWebSocket === ws) {
      activeStreamWebSocket = null;
      if (activeFfmpegProcess) {
        stopFfmpegStream(false);
      }
      if (activeTvFfmpegProcess) {
        stopTvFfmpegBroadcast();
      }
    }
  });

  ws.on('error', (err) => {
    console.warn('[WebSocket Stream] Socket error:', err.message);
  });
});

// =========================================================================
// OMNICAST MOBILE CAM: HIGH-SPEED ULTRA-LOW LATENCY WEBSOCKET VIDEO RELAY
// =========================================================================
const mobileCamWss = new WebSocket.Server({ noServer: true });
const mobileCamReceiversMap = new Map(); // key: `${churchId}_${camId}` -> Set of ws

mobileCamWss.on('connection', (ws, request) => {
  const host = request.headers.host || 'localhost';
  const url = new URL(request.url, `http://${host}`);
  const role = url.searchParams.get('role') || 'receiver';
  const churchId = url.searchParams.get('church') || 'default';
  const camId = parseInt(url.searchParams.get('cam') || '1', 10);
  const camKey = `${churchId}_${camId}`;
  const camSt = getChurchCamState(churchId);

  if (role === 'receiver') {
    if (!mobileCamReceiversMap.has(camKey)) mobileCamReceiversMap.set(camKey, new Set());
    mobileCamReceiversMap.get(camKey).add(ws);
    ws.on('close', () => {
      const set = mobileCamReceiversMap.get(camKey);
      if (set) set.delete(ws);
    });
  } else if (role === 'sender') {
    ws.on('message', (data, isBinary) => {
      camSt.mobileCamLatestFrames[camId] = data;
      if (camSt.mobileCamsState[camId]) {
        camSt.mobileCamsState[camId].connected = true;
        camSt.mobileCamsState[camId].lastPing = Date.now();
      }
      const recs = mobileCamReceiversMap.get(camKey);
      if (recs && recs.size > 0) {
        for (const r of recs) {
          if (r.readyState === WebSocket.OPEN) {
            r.send(data, { binary: isBinary });
          }
        }
      }
    });
  }
});

// =========================================================================
// OMNICAST TELESTRATOR & PREACHER TABLET: REAL-TIME VECTOR DRAWING RELAY (WS)
// =========================================================================
const padWss = new WebSocket.Server({ noServer: true });
const padRoomsMap = new Map(); // key: churchId -> Set of ws clients
const padStateMap = new Map(); // key: churchId -> { strokes: [], mode: 'telestrator', liveProjector: false, liveStream: false }

function getPadState(churchId) {
  if (!padStateMap.has(churchId)) {
    padStateMap.set(churchId, {
      strokes: [],
      mode: 'telestrator',
      liveProjector: false,
      liveStream: false
    });
  }
  return padStateMap.get(churchId);
}

padWss.on('connection', (ws, request) => {
  const host = request.headers.host || 'localhost';
  const url = new URL(request.url, `http://${host}`);
  const churchId = url.searchParams.get('church') || 'church-hebron';

  if (!padRoomsMap.has(churchId)) {
    padRoomsMap.set(churchId, new Set());
  }
  padRoomsMap.get(churchId).add(ws);

  const state = getPadState(churchId);
  try {
    ws.send(JSON.stringify({
      type: 'init',
      strokes: state.strokes,
      mode: state.mode,
      liveProjector: state.liveProjector,
      liveStream: state.liveStream,
      streamOwnerId: state.streamOwnerId || null,
      lastSlide: state.lastSlide || null
    }));
  } catch (e) {}

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message.toString());
      const cId = data.churchId || churchId;
      const room = padRoomsMap.get(cId);
      const cState = getPadState(cId);

      if (data.type === 'stroke_start') {
        if (data.stroke) {
          cState.strokes.push(data.stroke);
        }
      } else if (data.type === 'stroke_move') {
        const s = cState.strokes.find(st => st.id === data.strokeId);
        if (s && data.point) {
          s.points.push(data.point);
        }
      } else if (data.type === 'clear') {
        cState.strokes = [];
      } else if (data.type === 'undo') {
        cState.strokes.pop();
      } else if (data.type === 'mode') {
        cState.mode = data.mode || 'telestrator';
      } else if (data.type === 'toggle_projector') {
        cState.liveProjector = Boolean(data.enabled);
      } else if (data.type === 'toggle_stream') {
        cState.liveStream = Boolean(data.enabled);
        if (data.senderId) cState.streamOwnerId = data.senderId;
      } else if (data.type === 'slide_sync') {
        cState.lastSlide = data;
      } else if (data.type === 'project_strong' && data.strong) {
        const lines = buildStrongVisualCardLines(data.strong);
        const st = getChurchState(cId);
        const prev = st.currentSlidePayload || {};
        const prevPad = cState.lastSlide || {};
        if (data.clearStrokes !== false) {
          cState.strokes = [];
        }
        const songTitle = `Strong ${String(data.strong.id || '').toUpperCase()} • ${data.strong.pron || ''}`.trim();
        const slidePayload = {
          text: lines.text,
          subText: lines.subText,
          badge: '',
          isClear: false,
          isImageOnly: false,
          imageUrl: '',
          songTitle: songTitle,
          author: data.strong.lang === 'H' ? 'Léxico Hebreo Strong' : 'Léxico Griego Strong',
          category: 'biblia',
          isStrongCard: true,
          strongId: data.strong.id || '',
          layoutMode: prev.layoutMode || 'fullScreen',
          theme: prev.theme || st.theme || 'purple',
          customBgUrl: prev.customBgUrl || prevPad.customBgUrl || '',
          videoLoopUrl: prev.videoLoopUrl || '',
          bgDimmer: typeof prev.bgDimmer === 'number' ? prev.bgDimmer : 55,
          fontFamily: prev.fontFamily || prevPad.fontFamily || 'Inter',
          fontSizeMultiplier: Number(prev.fontSizeMultiplier || prevPad.fontSizeMultiplier || 1.25),
          isUppercase: typeof prev.isUppercase === 'boolean' ? prev.isUppercase : true,
          churchId: cId,
          timestamp: Date.now()
        };
        st.isBlackout = false;
        st.currentSlidePayload = slidePayload;
        const padSyncMsg = {
          type: 'slide_sync',
          churchId: cId,
          text: slidePayload.text,
          subText: slidePayload.subText,
          badge: '',
          songTitle: slidePayload.songTitle,
          author: slidePayload.author,
          isClear: false,
          isImageOnly: false,
          imageUrl: '',
          customBgUrl: slidePayload.customBgUrl,
          fontFamily: slidePayload.fontFamily,
          fontSizeMultiplier: slidePayload.fontSizeMultiplier,
          isUppercase: slidePayload.isUppercase
        };
        cState.lastSlide = padSyncMsg;
        broadcastSSE('slide_payload', slidePayload, cId);
        if (room) {
          const syncJson = JSON.stringify(padSyncMsg);
          const clearJson = data.clearStrokes !== false ? JSON.stringify({ type: 'clear', churchId: cId }) : null;
          for (const client of room) {
            if (client.readyState === WebSocket.OPEN) {
              try {
                if (clearJson) client.send(clearJson);
                client.send(syncJson);
              } catch (e) {}
            }
          }
        }
      }

      if (room) {
        const jsonStr = JSON.stringify(data);
        for (const client of room) {
          if (client !== ws && client.readyState === WebSocket.OPEN) {
            try { client.send(jsonStr); } catch (e) {}
          }
        }
      }
    } catch (err) {
      console.error('[Pad WS] Error handling message:', err);
    }
  });

  ws.on('close', () => {
    const room = padRoomsMap.get(churchId);
    if (room) {
      room.delete(ws);
      if (room.size === 0) padRoomsMap.delete(churchId);
    }
  });

  ws.on('error', () => {
    const room = padRoomsMap.get(churchId);
    if (room) room.delete(ws);
  });
});

const handleUpgrade = (request, socket, head) => {
  try {
    const host = request.headers.host || 'localhost';
    const parsed = new URL(request.url, `http://${host}`);
    if (parsed.pathname === '/api/live-stream-ws') {
      liveStreamWss.handleUpgrade(request, socket, head, ws => {
        liveStreamWss.emit('connection', ws, request);
      });
    } else if (parsed.pathname === '/api/tv/ws') {
      tvStreamWss.handleUpgrade(request, socket, head, ws => {
        tvStreamWss.emit('connection', ws, request);
      });
    } else if (parsed.pathname === '/api/cam/ws') {
      mobileCamWss.handleUpgrade(request, socket, head, ws => {
        mobileCamWss.emit('connection', ws, request);
      });
    } else if (parsed.pathname === '/api/pad-ws') {
      padWss.handleUpgrade(request, socket, head, ws => {
        padWss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  } catch (err) {
    socket.destroy();
  }
};

// Start Standard HTTP Server (Port 3000)
const httpServer = http.createServer(requestHandler);
httpServer.on('upgrade', handleUpgrade);
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log('\n========================================================');
  console.log('       📡 OMNICAST STUDIO - SERVIDOR LOCAL ACTIVO       ');
  console.log('========================================================');
  console.log(`\n  ► Local (esta máquina):   http://localhost:${PORT}`);
  
  const localIps = getLocalIpAddresses();
  if (localIps.length > 0) {
    console.log('  ► En tu Red Local (WiFi / Otras Laptops / iPads):');
    localIps.forEach(ip => {
      console.log(`     http://${ip}:${PORT}`);
    });
    console.log(`\n  ► Control Remoto Celular / iPad:`);
    console.log(`     http://${localIps[0]}:${PORT}/remote.html`);
    console.log(`\n  ► OmniCast Mobile Cam (Cámaras de Celular):`);
    console.log(`     http://${localIps[0]}:${PORT}/cam.html?id=1`);
  }
    console.log(`  🎬 Motor FFmpeg: ${hasFfmpeg() ? 'DISPONIBLE (' + getFfmpegPath() + ')' : 'NO DISPONIBLE'}`);
  console.log('\n========================================================\n');
});

// Start Secure HTTPS Server (Port 3443 for Mobile Cameras Secure Context)
const keyPath = path.join(__dirname, 'server.key');
const certPath = path.join(__dirname, 'server.crt');

if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
  try {
    const sslOptions = {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath)
    };
    const httpsServer = https.createServer(sslOptions, requestHandler);
    httpsServer.on('upgrade', handleUpgrade);
    httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
      console.log(`  🔒 HTTPS Seguro Activo para Cámaras Móviles:`);
      const localIps = getLocalIpAddresses();
      if (localIps.length > 0) {
        console.log(`     https://${localIps[0]}:${HTTPS_PORT}/cam.html?id=1`);
      }
      console.log('========================================================\n');
    });
  } catch (e) {
    console.warn('Advertencia: No se pudo iniciar el servidor HTTPS:', e.message);
  }
}
