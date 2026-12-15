// KSSR CUP BOT v2 - dynamic players, auto fixtures, results, live table, admin tools
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const express = require('express');
const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode');
const crypto = require('crypto');

// ---------- CONFIG (set these as environment variables on Render) ----------
const CFG = {
  port: process.env.PORT || 10000,
  admins: (process.env.ADMINS || '').split(',').map(s => s.trim()).filter(Boolean), // e.g. 9779812345678,9779800000000
  dataFile: process.env.DATA_FILE || 'data/db.json',   // put this on a persistent disk!
  authDir: process.env.AUTH_DIR || 'auth',
  tz: process.env.TZ_NAME || 'Asia/Kathmandu',
  trophy: process.env.TROPHY_LINK || 'https://kssrcuptrophy.netlify.app/?board=main',
  points: process.env.POINTS_LINK || 'https://kssrleaguestanding.netlify.app',
  firebaseUrl: process.env.FIREBASE_URL || 'https://kssrpointstable-default-rtdb.asia-southeast1.firebasedatabase.app/standings.json',
  groupJid: process.env.GROUP_JID || '',
  authKey: process.env.AUTH_KEY || '', // secret password used to encrypt the cloud backup (keep it, never change it)
  firebaseSecret: process.env.FIREBASE_SECRET || '', // optional: lets the bot write even if you lock Firebase rules
};

CFG.fbBase = process.env.FIREBASE_BASE || CFG.firebaseUrl.replace(/\/standings\.json$/, '');

// ---------- CLOUD BACKUP (encrypted copy of WhatsApp login + league data in Firebase) ----------
// So a Render restart / redeploy / sleep never logs the bot out or erases players. Needs the AUTH_KEY setting.
const K = CFG.authKey ? crypto.scryptSync(CFG.authKey, 'kssr-bot-v1', 32) : null;
const enc = str => {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', K, iv);
  const ct = Buffer.concat([c.update(str, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
};
const dec = b64 => {
  const b = Buffer.from(b64, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', K, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
};
const encKey = n => encodeURIComponent(n).replace(/\./g, '%2E'); // Firebase keys cannot contain "."
function fbReq(method, p, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(`${CFG.fbBase}/${p}.json` + (CFG.firebaseSecret ? '?auth=' + encodeURIComponent(CFG.firebaseSecret) : ''));
    const data = body === undefined ? null : JSON.stringify(body);
    const req = require('https').request(u, { method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('Firebase ' + res.statusCode + ' ' + d.slice(0, 80)));
        try { resolve(d ? JSON.parse(d) : null); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    if (data) req.write(data);
    req.end();
  });
}
async function restoreAuth() {
  if (!K || fs.existsSync(path.join(CFG.authDir, 'creds.json'))) return;
  try {
    const o = await fbReq('GET', 'botstate/auth');
    if (o && typeof o === 'object') {
      fs.mkdirSync(CFG.authDir, { recursive: true });
      for (const [k, v] of Object.entries(o)) fs.writeFileSync(path.join(CFG.authDir, decodeURIComponent(k)), dec(v));
      console.log('WhatsApp login restored from cloud backup');
    }
  } catch (e) { console.error('restoreAuth:', e.message); }
}
let lastAuthHash = '', backingUp = false, again = false, backupTimer = null;
function scheduleBackup() { clearTimeout(backupTimer); backupTimer = setTimeout(backupAuth, 3000); } // save soon after every change
async function backupAuth() {
  if (!K || !fs.existsSync(path.join(CFG.authDir, 'creds.json'))) return;
  if (backingUp) { again = true; return; }
  backingUp = true;
  try {
    const files = fs.readdirSync(CFG.authDir).sort();
    const plain = files.map(f => [f, fs.readFileSync(path.join(CFG.authDir, f), 'utf8')]);
    const h = crypto.createHash('sha256').update(JSON.stringify(plain)).digest('hex');
    if (h !== lastAuthHash) {
      const o = {};
      plain.forEach(([f, c]) => o[encKey(f)] = enc(c));
      await fbReq('PUT', 'botstate/auth', o);
      lastAuthHash = h;
    }
  } catch (e) { console.error('backupAuth:', e.message); }
  backingUp = false;
  if (again) { again = false; scheduleBackup(); }
}

// ---------- DATABASE (JSON file, saved after every change) ----------
const DEFAULT_DB = { history: {}, stats: {}, admins: [], season: 10, regOpen: true, perDay: 2, players: [], fixtures: [], deductions: [], pending: {}, nextId: 1 };
let db = (() => { try { return { ...DEFAULT_DB, ...JSON.parse(fs.readFileSync(CFG.dataFile, 'utf8')) }; } catch (e) { return { ...DEFAULT_DB }; } })();
function save() {
  fs.mkdirSync(path.dirname(CFG.dataFile), { recursive: true });
  const tmp = CFG.dataFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, CFG.dataFile);
  pushDb();
}
let dbTimer = null;
function pushDb() {
  if (!K) return;
  clearTimeout(dbTimer);
  dbTimer = setTimeout(async () => {
    try { await fbReq('PUT', 'botstate/db', enc(JSON.stringify(db))); } catch (e) { console.error('pushDb:', e.message); }
  }, 2000);
}
async function restoreState() {
  if (!K) { console.log('AUTH_KEY not set: cloud backup is OFF'); return; }
  await restoreAuth();
  if (!fs.existsSync(CFG.dataFile)) {
    try {
      const v = await fbReq('GET', 'botstate/db');
      if (typeof v === 'string') {
        db = { ...DEFAULT_DB, ...JSON.parse(dec(v)) };
        fs.mkdirSync(path.dirname(CFG.dataFile), { recursive: true });
        fs.writeFileSync(CFG.dataFile, JSON.stringify(db, null, 2));
        console.log('League data restored from cloud backup');
      }
    } catch (e) { console.error('restoreDb:', e.message); }
  }
  setInterval(backupAuth, 60000);
}

// ---------- HELPERS ----------
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: CFG.tz }).format(new Date());
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fmtDate = iso => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const numOf = jid => (jid || '').split('@')[0].split(':')[0];
const activePlayers = () => db.players.filter(p => p.active);
const pairKey = (a, b) => [a.toLowerCase(), b.toLowerCase()].sort().join('||');
const normNum = x => { const d = String(x || '').replace(/\D/g, ''); return d.length === 10 && d[0] === '9' ? '977' + d : d; }; // 9749265643 -> 9779749265643
// WhatsApp can show the same person as a phone number OR a long "LID" number, so collect every ID the message carries
const idsOf = m => [m.key.participant, m.key.participantAlt, m.key.remoteJid, m.key.remoteJidAlt]
  .filter(j => j && !String(j).endsWith('@g.us')).map(numOf).filter((v, i, a) => v && a.indexOf(v) === i);
const isAdminIds = ids => ids.some(n => CFG.admins.includes(n) || (db.admins || []).includes(n));

function findTeam(q) {
  q = (q || '').trim().toLowerCase();
  if (!q) return null;
  const list = activePlayers();
  return list.find(p => p.team.toLowerCase() === q)
    || (list.filter(p => p.team.toLowerCase().includes(q)).length === 1 ? list.find(p => p.team.toLowerCase().includes(q)) : null);
}

// Round robin (circle method) - works for any number of teams
function roundRobin(teams) {
  const a = [...teams]; if (a.length % 2) a.push(null);
  const n = a.length, out = [];
  for (let r = 0; r < n - 1; r++) {
    for (let i = 0; i < n / 2; i++) {
      const x = a[i], y = a[n - 1 - i];
      if (x && y) out.push(r % 2 ? [y, x] : [x, y]);
    }
    a.splice(1, 0, a.pop());
  }
  return out;
}

// Adds ONLY missing pairings, so late joiners get their matches without touching played games
function genFixtures(perDay, startDate) {
  const have = new Set(db.fixtures.filter(f => !f.label).map(f => pairKey(f.a, f.b)));
  const todo = roundRobin(activePlayers().map(p => p.team)).filter(([a, b]) => !have.has(pairKey(a, b)));
  if (!todo.length) return 0;
  const last = db.fixtures.reduce((mx, f) => (f.date > mx ? f.date : mx), '');
  let day = startDate || (last && last >= today() ? addDays(last, 1) : today());
  const added = todo.length;
  while (todo.length) {
    const used = new Set(); let n = 0;
    for (let i = 0; i < todo.length && n < perDay;) {
      const [a, b] = todo[i];
      if (!used.has(a) && !used.has(b)) {
        used.add(a); used.add(b); n++;
        db.fixtures.push({ id: db.nextId++, date: day, a, b, sa: null, sb: null });
        todo.splice(i, 1);
      } else i++;
    }
    day = addDays(day, 1);
  }
  return added;
}

function standings() {
  const rows = {};
  activePlayers().forEach(p => {
    const b = (db.stats || {})[p.team] || {}; // numbers typed in with !setstats (for matches played outside the bot)
    const w = b.w || 0, d = b.d || 0, l = b.l || 0;
    rows[p.team] = { team: p.team, p: w + d + l, w, d, l, gf: b.gf || 0, ga: b.ga || 0, pts: w * 3 + d };
  });
  db.fixtures.filter(f => f.sa !== null && !f.label && rows[f.a] && rows[f.b]).forEach(f => {
    const A = rows[f.a], B = rows[f.b];
    A.p++; B.p++; A.gf += f.sa; A.ga += f.sb; B.gf += f.sb; B.ga += f.sa;
    if (f.sa > f.sb) { A.w++; B.l++; A.pts += 3; }
    else if (f.sa < f.sb) { B.w++; A.l++; B.pts += 3; }
    else { A.d++; B.d++; A.pts++; B.pts++; }
  });
  db.deductions.forEach(d => { if (rows[d.team]) rows[d.team].pts -= d.pts; });
  return Object.values(rows).sort((x, y) => y.pts - x.pts || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf || x.team.localeCompare(y.team));
}

function fmtTable(rows) {
  if (!rows.length) return 'No teams yet.';
  const head = 'POS TEAM            P  W  D  L  GD PTS';
  const body = rows.map((r, i) => {
    const gd = r.gf - r.ga;
    return `${String(i + 1).padStart(2)}. ${r.team.slice(0, 14).padEnd(14)} ${String(r.p).padStart(2)} ${String(r.w).padStart(2)} ${String(r.d).padStart(2)} ${String(r.l).padStart(2)} ${((gd > 0 ? '+' : '') + gd).padStart(3)} ${String(r.pts).padStart(3)}`;
  });
  return '```' + head + '\n' + body.join('\n') + '```';
}
const tableText = () => fmtTable(standings());

// ---------- WEBSITE TABLE (Firebase) - the website is the source of truth ----------
function normRow(t) {
  const w = +t.w || 0, d = +t.d || 0, l = +t.l || 0, gf = +t.gf || 0, ga = +t.ga || 0;
  return { team: String(t.name || '?'), p: w + d + l, w, d, l, gf, ga, pts: t.ptsManual !== undefined ? (+t.ptsManual || 0) : w * 3 + d };
}
function fetchSite() {
  return new Promise((resolve, reject) => {
    require('https').get(CFG.firebaseUrl, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(d);
          if (j && j.error) return reject(new Error(j.error));
          const rows = (Array.isArray(j) ? j : Object.values(j || {})).filter(Boolean).map(normRow);
          rows.sort((a, b) => b.pts - a.pts || (b.gf - b.ga) - (a.gf - a.ga) || b.gf - a.gf);
          resolve(rows);
        } catch (e) { reject(e); }
      });
    }).on('error', reject).setTimeout(10000, function () { this.destroy(new Error('timeout')); });
  });
}
function putSite(arr) {
  return new Promise((resolve, reject) => {
    const u = new URL(CFG.firebaseUrl + (CFG.firebaseSecret ? '?auth=' + encodeURIComponent(CFG.firebaseSecret) : ''));
    const body = JSON.stringify(arr);
    const req = require('https').request(u, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300 ? resolve() : reject(new Error('Firebase ' + res.statusCode + ' ' + d.slice(0, 80)))));
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('timeout')));
    req.write(body); req.end();
  });
}
// Builds the website table (same format your site uses) from the bot's players, results and deductions
function buildSiteRows() {
  return standings().map(r => {
    const row = { name: r.team.toUpperCase(), p: r.p, w: r.w, d: r.d, l: r.l, gf: r.gf, ga: r.ga, gd: r.gf - r.ga, pts: r.pts };
    if (db.deductions.some(d => d.team === r.team)) row.ptsManual = r.pts; // keeps point deductions on the site
    return row;
  });
}
async function syncSite() {
  const rows = buildSiteRows();
  if (!rows.length) return;
  await putSite(rows);
}
async function syncNote() {
  try { await syncSite(); return '\n\n📊 Website table updated automatically.'; }
  catch (e) { console.error('syncSite:', e.message); return '\n\n⚠️ Could not update the website table: ' + e.message; }
}
const announceGroup = () => CFG.groupJid || db.announceGroup || '';
let reminder = null;
function startReminder() {
  if (reminder) return;
  reminder = setInterval(async () => {
    try {
      const hm = new Intl.DateTimeFormat('en-GB', { timeZone: CFG.tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
      if (hm !== '09:00' || db.lastRemind === today() || !isOnline || !sock || !announceGroup()) return;
      const list = db.fixtures.filter(f => f.date === today() && f.sa === null);
      db.lastRemind = today(); save();
      if (list.length) await sock.sendMessage(announceGroup(), { text: fixturesText(list, "TODAY'S MATCHES") + '\n\nBe on time! No show = 3 points deducted. ⚽' });
    } catch (e) { console.error('reminder:', e.message); }
  }, 60000);
}
let lastSiteHash = null, watcher = null;
function startWatcher() {
  if (watcher) return;
  watcher = setInterval(async () => {
    try {
      const rows = await fetchSite();
      const h = JSON.stringify(rows.map(r => [r.team, r.w, r.d, r.l, r.gf, r.ga, r.pts]));
      if (lastSiteHash !== null && h !== lastSiteHash && isOnline && sock && announceGroup()) {
        await sock.sendMessage(announceGroup(), { text: `🔔 *TABLE UPDATED*\n\n${fmtTable(rows)}\n🔗 ${CFG.points}` });
      }
      lastSiteHash = h;
    } catch (e) { console.error('Site watch error:', e.message); }
  }, 30000);
}

// Finds one match by number (#12) or by "TeamA vs TeamB". want = 'unplayed' (default) or 'played'
function findFixtureSpec(spec, want = 'unplayed') {
  spec = (spec || '').trim();
  const idm = spec.match(/^#?(\d+)$/);
  if (idm) return db.fixtures.find(f => f.id === +idm[1]) || null;
  const mt = spec.match(/^(.+?)\s+vs\s+(.+)$/i);
  const t1 = mt && findTeam(mt[1]), t2 = mt && findTeam(mt[2]);
  if (!t1 || !t2) return null;
  const list = db.fixtures.filter(f => pairKey(f.a, f.b) === pairKey(t1.team, t2.team)).sort((x, y) => x.date.localeCompare(y.date) || x.id - y.id);
  const played = list.filter(f => f.sa !== null), open = list.filter(f => f.sa === null);
  return want === 'played' ? (played[played.length - 1] || null) : (open[0] || played[played.length - 1] || null);
}
const dateWord = d => { d = (d || 'today').toLowerCase(); return d === 'today' ? today() : d === 'tomorrow' ? addDays(today(), 1) : d; };

// Past seasons: champion, runner-up (finalist), third place
const pastSeasons = () => Object.keys(db.history || {}).map(Number).sort((a, b) => b - a);
const podiumLines = k => { const h = db.history[k]; return `*Season ${k}*\n🥇 Champion: ${h.first}\n🥈 Runner-up: ${h.second || '-'}\n🥉 Third place: ${h.third || '-'}`; };
const hallOfFame = () => pastSeasons().length ? '🏆 *KSSR CUP HALL OF FAME* 🏆\n\n' + pastSeasons().map(podiumLines).join('\n\n') : '🏆 No past winners saved yet.';
const lastChampLine = () => { const k = pastSeasons()[0]; return k ? `\n\n👑 Last champion (Season ${k}): *${db.history[k].first}*` : ''; };

function fixturesText(list, title) {
  if (!list.length) return `${title}\n\nNothing to show yet.`;
  const days = [...new Set(db.fixtures.map(f => f.date))].sort();
  const byDate = {};
  list.forEach(f => (byDate[f.date] = byDate[f.date] || []).push(f));
  let out = `⚽ *${title}* ⚽\n`;
  Object.keys(byDate).sort().forEach(d => {
    out += `\n📅 *Matchday ${days.indexOf(d) + 1}* - ${fmtDate(d)}${d === today() ? ' (TODAY)' : ''}\n`;
    byDate[d].forEach(f => {
      const tag = f.label ? `🏆 *${f.label}*: ` : '';
      out += (f.sa !== null ? `✅ ${tag}${f.a} ${f.sa}-${f.sb} ${f.b}${f.win ? ' (winner: ' + f.win + ')' : ''}` : `▫️ ${tag}${f.a} vs ${f.b}`) + ` _#${f.id}_\n`;
    });
  });
  return out.trim();
}

// ---------- TEXTS ----------
const RULES = `🏆 *KSSR CUP - RULES & NOTICE* 🏆\nPlease read carefully\n\n1️⃣ *NO SHOW*\nIf a player does not come to play, 3 POINTS will be deducted. (Inform 24 hrs before)\n\n2️⃣ *EMERGENCY*\nIf you have an emergency, inform us in the group.\n\n3️⃣ *QUIT / BACK OUT*\n• Backing out of one game = 2 POINTS deducted.\n• Backing out more than two times = SUSPENDED next season.\n\n4️⃣ *TEAM & LOGO*\nUse a unique club logo. Do NOT use the Nepal flag. Team name and logo must match.\n\n5️⃣ *GAME DURATION*\n13 MINUTES.\n\n6️⃣ *PLAYER CONDITION*\nPlayer condition should be NORMAL.\n\n7️⃣ *NO SMART ASSIST*\nDon't use Smart Assist in the game.\n\nSTAY ACTIVE • PLAY FAIR • RESPECT THE GAME\n_KSSR CUP_ ⚽`;
const WARNING = `⚠️ *KSSR CUP - WARNING RULES* ⚠️\n\n• No show without info = 3 POINTS deducted\n• Backing out 1 game = 2 POINTS deducted\n• Backing out more than two times = SUSPENDED next season\n• Wrong logo / Nepal flag = fix within 24 hrs or action will be taken\n\nPlay fair! Don't back out! ⚽`;
const TROPHY = `🏆 *KSSR CUP - TROPHY INFO* 🏆\n\n🥇 Winner: Champion Trophy + Cash Prize\n🥈 Runner Up: Trophy + Cash Prize\n⭐ Best Player\n⚽ Top Scorer\n🧤 Best Goalkeeper\n\n👉 Live Trophy Board:\n${CFG.trophy}`;
const helpText = admin => `🏆 *KSSR CUP BOT - SEASON ${db.season}* 🏆\n\n*Everyone*\n!register Name | Team - join the cup\n!myteam - your team\n!players - all teams\n!table - live points table\n!stats [Team] - GF, GA, GD, points\n!winners - past champions\n!fixtures - upcoming (!fixtures all)\n!today - today's matches\n!results - latest results\n!next - your next matches\n!rules • !warning • !trophy • !points • !ping` +
  (admin ? `\n\n*Admin*\n!addplayer Name | Team\n!removeplayer Team\n!genfixtures [perDay] [YYYY-MM-DD]\n!setpodium 9 Winner | 2nd | 3rd\n!delpodium 9\n!addmatch A vs B [date] [| Qualifier 1]\n!delmatch #id\n!result A 2-1 B (or #id)\n!move #id date\n!deduct Team 3 reason\n!undeduct Team\n!clearresult A vs B\n!rename Old | New\n!setstats Team W D L GF GA\n!resetpoints • !resetfixtures\n!addadmin 97xxxxxxxx • !removeadmin • !admins\n!announce message\n!openreg • !closereg\n!setgroup (run in the group)\n!synctable (push table to website)\n!newseason 11 [clear]\n!backup • !myid` : '');

// ---------- WEB STATUS PAGE ----------
let sock = null, isOnline = false, qrCode = null, attempts = 0;
const app = express();
app.get('/', (req, res) => {
  if (isOnline) res.send('<h1>KSSR BOT IS ONLINE ✅</h1>');
  else if (qrCode) res.send(`<h1>Scan QR with the bot number</h1><img src="${qrCode}"/>`);
  else res.send('<h1>Starting...</h1>');
});
app.get('/health', (req, res) => res.json({ online: isOnline, players: activePlayers().length }));
app.listen(CFG.port);

// ---------- COMMANDS ----------
async function handle(m) {
  const from = m.key.remoteJid;
  const sender = m.key.participant || from;
  const text = (m.message.conversation || m.message.extendedTextMessage?.text || '').trim();
  if (!text) return;
  const reply = t => sock.sendMessage(from, { text: t }, { quoted: m });
  const myIds = idsOf(m);
  const admin = m.key.fromMe || isAdminIds(myIds); // the owner's own account is always admin

  // Registration step 2: team name
  const pend = db.pending[sender];
  if (pend && !text.startsWith('!')) {
    if (Date.now() - pend.ts > 10 * 60 * 1000) { delete db.pending[sender]; save(); return; }
    return finishRegister(sender, pend.name, text, reply);
  }
  if (!text.startsWith('!')) return;

  const cmd = text.split(/\s+/)[0].toLowerCase();
  const args = text.slice(cmd.length).trim();

  switch (cmd) {
    case '!ping': return reply('🏓 Pong! KSSR Bot is online!');
    case '!help': case '!menu': return reply(helpText(admin));
    case '!rules': return reply(RULES);
    case '!warning': return reply(WARNING);
    case '!trophy': return reply(TROPHY + lastChampLine());
    case '!winners': case '!halloffame': return reply(hallOfFame());
    case '!lastseason': { const k = pastSeasons()[0]; return reply(k ? '🏆 *LAST SEASON*\n\n' + podiumLines(k) : '🏆 No past winners saved yet.'); }
    case '!points': return reply(`📊 Points Table:\n${CFG.points}\n\n🏆 Trophy Board:\n${CFG.trophy}\n\nType !table for the live table here.`);
    case '!myid': return reply(`Your ID: ${myIds.join(', ')}\n\nAn admin can make you admin by sending:\n!addadmin ${myIds.join(' ')}`);
    case '!table': {
      try { return reply(`📊 *KSSR LEAGUE STANDINGS*\n${fmtTable(await fetchSite())}\n🔗 ${CFG.points}`); }
      catch (e) { console.error('fetchSite:', e.message); return reply(`📊 Could not read the website table right now, try again later.\n🔗 ${CFG.points}`); }
    }
    case '!players': {
      const l = activePlayers();
      return reply(l.length ? `👥 *KSSR CUP PLAYERS (${l.length})*\n\n` + l.map((p, i) => `${i + 1}. ${p.team} - ${p.name}`).join('\n') : 'No players yet. Type !register Name | Team');
    }
    case '!fixtures': {
      const all = args.toLowerCase() === 'all';
      let list = db.fixtures.filter(f => all || f.sa === null).sort((x, y) => x.date.localeCompare(y.date) || x.id - y.id);
      if (!all) { const ds = [...new Set(list.map(f => f.date))].slice(0, 3); list = list.filter(f => ds.includes(f.date)); }
      return reply(fixturesText(list, all ? `FIXTURES - SEASON ${db.season}` : 'UPCOMING FIXTURES'));
    }
    case '!today': return reply(fixturesText(db.fixtures.filter(f => f.date === today()), "TODAY'S MATCHES"));
    case '!results': {
      const l = db.fixtures.filter(f => f.sa !== null).sort((x, y) => y.date.localeCompare(x.date) || y.id - x.id).slice(0, 10).reverse();
      return reply(fixturesText(l, 'LATEST RESULTS'));
    }
    case '!next': {
      const me = db.players.find(p => p.id === sender && p.active);
      if (!me) return reply('You are not registered. Type: !register Name | Team');
      const l = db.fixtures.filter(f => f.sa === null && (f.a === me.team || f.b === me.team)).sort((x, y) => x.date.localeCompare(y.date)).slice(0, 3);
      return reply(fixturesText(l, `NEXT MATCHES - ${me.team}`));
    }
    case '!myteam': {
      const me = db.players.find(p => p.id === sender && p.active);
      return reply(me ? `Your Team: *${me.team}*\nRegistered as: ${me.name}` : 'You are not registered yet.\nType: !register Name | Team');
    }
    case '!register': {
      if (!db.regOpen) return reply('🔒 Registration is closed right now. Ask an admin.');
      if (db.players.find(p => p.id === sender && p.active)) return reply('You are already registered. Type !myteam');
      if (!args) return reply('Type like this:\n!register YourName | TeamName\nExample: !register Nirvan | Blue FC\n\nOr just: !register Nirvan (and I will ask your team name)');
      const [name, team] = args.split('|').map(s => s.trim());
      if (team) return finishRegister(sender, name, team, reply);
      db.pending[sender] = { name, ts: Date.now() }; save();
      return reply(`Hello ${name} 👋\n📩 Now send your *Team Name* (within 10 minutes).\nSend !cancel to stop.`);
    }
    case '!stats': {
      const mine = db.players.find(p => p.id === sender && p.active);
      const t = findTeam(args) || (mine && findTeam(mine.team));
      if (!t) return reply('Use: !stats TeamName');
      const rows = standings(), i = rows.findIndex(r => r.team === t.team), r = rows[i], gd = r.gf - r.ga;
      const left = db.fixtures.filter(f => f.sa === null && !f.label && (f.a === t.team || f.b === t.team)).length;
      return reply(`📈 *${t.team}*\nPosition: ${i + 1} of ${rows.length}\nPlayed ${r.p} | W ${r.w} D ${r.d} L ${r.l}\nGoals For ${r.gf} | Against ${r.ga} | Diff ${gd > 0 ? '+' : ''}${gd}\nPoints ${r.pts}\nMatches left: ${left}`);
    }
    case '!cancel': delete db.pending[sender]; save(); return reply('Cancelled.');
  }

  // ----- Admin only -----
  const adminCmds = ['!addplayer', '!removeplayer', '!genfixtures', '!result', '!move', '!deduct', '!openreg', '!closereg', '!newseason', '!backup', '!setgroup', '!synctable', '!addadmin', '!removeadmin', '!admins', '!clearresult', '!undeduct', '!resetpoints', '!resetfixtures', '!rename', '!announce', '!setstats', '!addmatch', '!delmatch', '!setpodium', '!delpodium'];
  if (!adminCmds.includes(cmd)) return;
  if (!admin) return reply(`⛔ Admin only command.\nYour ID: ${myIds.join(', ')}\nAn admin can add you with: !addadmin ${myIds.join(' ')}`);

  switch (cmd) {
    case '!addadmin': {
      const list = args.split(/[\s,]+/).map(normNum).filter(n => n.length >= 8);
      if (!list.length) return reply('Use: !addadmin 9749265643\n(or the ID shown by !myid)');
      db.admins = db.admins || [];
      list.forEach(n => { if (!db.admins.includes(n)) db.admins.push(n); });
      save();
      return reply(`✅ Admin added: ${list.join(', ')}`);
    }
    case '!removeadmin': {
      const n = normNum(args);
      db.admins = (db.admins || []).filter(x => x !== n); save();
      return reply(CFG.admins.includes(n) ? '⚠️ That number is set on Render (ADMINS). Remove it there.' : `🗑️ ${n} is no longer an admin.`);
    }
    case '!admins': return reply('👑 *ADMINS*\nOwner (bot account)\n' + [...CFG.admins, ...(db.admins || [])].join('\n'));
    case '!clearresult': {
      const f = findFixtureSpec(args, 'played');
      if (!f || f.sa === null) return reply('Use: !clearresult #12  or  !clearresult TeamA vs TeamB');
      f.sa = f.sb = null; delete f.win; save();
      return reply(`↩️ Result cleared: #${f.id} ${f.a} vs ${f.b} is unplayed again.${f.label ? '' : await syncNote()}`);
    }
    case '!undeduct': {
      const t = findTeam(args);
      const i = t ? db.deductions.map(d => d.team).lastIndexOf(t.team) : -1;
      if (i < 0) return reply('No deduction found. Use: !undeduct Team');
      const d = db.deductions.splice(i, 1)[0]; save();
      return reply(`↩️ Removed ${d.pts} point deduction from *${t.team}*.${await syncNote()}`);
    }
    case '!resetpoints':
      db.fixtures.forEach(f => { f.sa = f.sb = null; }); db.deductions = []; db.stats = {}; save();
      return reply(`🔄 All results and deductions cleared. Teams and the match schedule are kept.${await syncNote()}`);
    case '!resetfixtures':
      db.fixtures = []; save();
      return reply(`🔄 All fixtures and results deleted. Teams are kept. Run !genfixtures to make a new schedule.${await syncNote()}`);
    case '!rename': {
      const [oldN, newN] = args.split('|').map(x => (x || '').trim());
      const t = findTeam(oldN);
      if (!t || !newN) return reply('Use: !rename Old Team | New Team');
      if (activePlayers().some(p => p.team.toLowerCase() === newN.toLowerCase())) return reply('That name is already used.');
      const old = t.team; t.team = newN.slice(0, 25);
      db.fixtures.forEach(f => { if (f.a === old) f.a = t.team; if (f.b === old) f.b = t.team; });
      db.deductions.forEach(d => { if (d.team === old) d.team = t.team; });
      if (db.stats && db.stats[old]) { db.stats[t.team] = db.stats[old]; delete db.stats[old]; }
      save();
      return reply(`✏️ ${old} is now *${t.team}*.${await syncNote()}`);
    }
    case '!announce': {
      if (!args) return reply('Use: !announce your message');
      if (!announceGroup()) return reply('Run !setgroup inside the KSSR group first.');
      await sock.sendMessage(announceGroup(), { text: `📢 *KSSR CUP NOTICE*\n\n${args}` });
      return reply('✅ Sent to the group.');
    }
    case '!setstats': {
      const mt = args.match(/^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/);
      const t = mt && findTeam(mt[1]);
      if (!t) return reply('Use: !setstats Team W D L GF GA\nExample: !setstats DANG 3 1 1 25 16');
      db.stats = db.stats || {};
      db.stats[t.team] = { w: +mt[2], d: +mt[3], l: +mt[4], gf: +mt[5], ga: +mt[6] };
      save();
      const r = standings().find(x => x.team === t.team);
      return reply(`✅ ${t.team}: P${r.p} W${r.w} D${r.d} L${r.l} GF${r.gf} GA${r.ga} GD${r.gf - r.ga >= 0 ? '+' : ''}${r.gf - r.ga} PTS${r.pts}${await syncNote()}`);
    }
    case '!setpodium': {
      const mt = args.match(/^(\d+)\s+(.+)$/);
      const [first, second, third] = mt ? mt[2].split('|').map(x => x.trim()) : [];
      if (!first) return reply('Use: !setpodium Season Champion | Runner-up | Third\nExample: !setpodium 9 Lumbini Lions | Easy Game | Dream Star City');
      db.history = db.history || {};
      db.history[+mt[1]] = { first: first.slice(0, 30), second: (second || '').slice(0, 30), third: (third || '').slice(0, 30) };
      save();
      return reply(`✅ Saved\n\n${podiumLines(+mt[1])}`);
    }
    case '!delpodium': {
      const k = parseInt(args);
      if (!k || !(db.history || {})[k]) return reply('Use: !delpodium 9');
      delete db.history[k]; save();
      return reply(`🗑️ Season ${k} winners deleted.`);
    }
    case '!synctable': return reply('🔄 Done.' + await syncNote());
    case '!setgroup':
      if (!from.endsWith('@g.us')) return reply('Type !setgroup inside the KSSR group.');
      db.announceGroup = from; save();
      return reply(`✅ This group will get a message every time the website table is saved.\n\n(Optional: set GROUP_JID=${from} on Render so it survives restarts.)`);
    case '!openreg': db.regOpen = true; save(); return reply('✅ Registration is OPEN.');
    case '!closereg': db.regOpen = false; save(); return reply('🔒 Registration is CLOSED.');
    case '!addplayer': {
      const [name, team] = args.split('|').map(s => (s || '').trim());
      if (!name || !team) return reply('Use: !addplayer Name | Team');
      return finishRegister(null, name, team, reply, true);
    }
    case '!removeplayer': {
      const p = findTeam(args);
      if (!p) return reply('Team not found. Use the exact team name.');
      p.active = false;
      db.fixtures = db.fixtures.filter(f => f.sa !== null || (f.a !== p.team && f.b !== p.team));
      save();
      return reply(`🗑️ ${p.team} removed. Their unplayed matches were deleted.${await syncNote()}`);
    }
    case '!genfixtures': {
      if (/\bvs\b/i.test(args)) return reply('⚠️ !genfixtures makes the WHOLE season automatically.\nFor ONE match use:\n!addmatch TeamA vs TeamB 2026-12-16\nPlayoff: !addmatch TeamA vs TeamB today | Qualifier 1');
      const per = parseInt((args.match(/^\d+$|^\d+(?=\s)/) || [])[0]) || db.perDay;
      const date = (args.match(/\d{4}-\d{2}-\d{2}/) || [])[0];
      if (activePlayers().length < 2) return reply('Need at least 2 teams.');
      db.perDay = per;
      const n = genFixtures(per, date); save();
      return reply(n ? `✅ ${n} new match(es) added, ${per} per day.\nType !fixtures all to view.` : 'Nothing to add. Every team already has a match against every other team.');
    }
    case '!addmatch': {
      const [left, label] = args.split('|').map(x => (x || '').trim());
      const mt = left.match(/^(.+?)\s+vs\s+(.+?)(?:\s+(\d{4}-\d{2}-\d{2}|today|tomorrow))?$/i);
      const t1 = mt && findTeam(mt[1]), t2 = mt && findTeam(mt[2]);
      if (!t1 || !t2 || t1.team === t2.team) return reply('Use: !addmatch TeamA vs TeamB [date] [| Label]\nExamples:\n!addmatch DANG vs EASY GAME 2026-12-16\n!addmatch DANG vs EASY GAME today | Qualifier 1\nCheck names with !players.');
      const f = { id: db.nextId++, date: dateWord(mt[3]), a: t1.team, b: t2.team, sa: null, sb: null };
      if (label) f.label = label.slice(0, 30);
      db.fixtures.push(f); save();
      return reply(`✅ Match #${f.id} added${f.label ? ' (' + f.label + ')' : ''}\n${f.a} vs ${f.b}\n📅 ${fmtDate(f.date)}${f.label ? '\nPlayoff matches do not count in the league table.' : ''}`);
    }
    case '!delmatch': {
      const f = findFixtureSpec(args);
      if (!f) return reply('Use: !delmatch #12  or  !delmatch TeamA vs TeamB');
      db.fixtures = db.fixtures.filter(x => x !== f); save();
      return reply(`🗑️ Match #${f.id} deleted: ${f.a} vs ${f.b}${f.label ? '' : await syncNote()}`);
    }
    case '!result': {
      let f, sa, sb, winTxt, flip = false;
      const byId = args.match(/^#(\d+)\s+(\d+)\s*[-:]\s*(\d+)(?:\s+(?:win|pen)\s+(.+))?$/i);
      if (byId) { f = db.fixtures.find(x => x.id === +byId[1]); sa = +byId[2]; sb = +byId[3]; winTxt = byId[4]; }
      else {
        const mt = args.match(/^(.+?)\s+(\d+)\s*[-:]\s*(\d+)\s+(.+?)(?:\s+(?:win|pen)\s+(.+))?$/i);
        if (!mt) return reply('Use: !result TeamA 2-1 TeamB\nor by number: !result #12 2-1\nPlayoff draw: !result A 1-1 B win A');
        const t1 = findTeam(mt[1]), t2 = findTeam(mt[4]);
        if (!t1 || !t2) return reply('Team name not found. Check !players.');
        f = findFixtureSpec(`${t1.team} vs ${t2.team}`);
        flip = !!f && f.a !== t1.team;
        sa = +mt[2]; sb = +mt[3]; winTxt = mt[5];
        if (flip) [sa, sb] = [sb, sa];
      }
      if (!f) return reply('No match found. Add it first:\n!addmatch TeamA vs TeamB 2026-12-16');
      let win = null;
      if (f.label) {
        if (sa !== sb) win = sa > sb ? f.a : f.b;
        else {
          const w = findTeam(winTxt);
          if (!w || ![f.a, f.b].includes(w.team)) return reply(`Playoff match drawn. Say who won:\n!result #${f.id} ${sa}-${sb} win ${f.a}`);
          win = w.team;
        }
      }
      f.sa = sa; f.sb = sb; if (win) f.win = win; else delete f.win;
      save();
      if (f.label) return reply(`✅ ${f.label} result saved (#${f.id})\n${f.a} ${f.sa}-${f.sb} ${f.b}\n🏆 Winner: *${win}*`);
      const rows = standings();
      const line = n => { const r = rows.find(x => x.team === n); return r ? `\n${r.team}: P${r.p} GF${r.gf} GA${r.ga} GD${r.gf - r.ga >= 0 ? '+' : ''}${r.gf - r.ga} PTS${r.pts}` : ''; };
      return reply(`✅ Result saved (#${f.id})\n${f.a} ${f.sa}-${f.sb} ${f.b}\n${line(f.a)}${line(f.b)}${await syncNote()}`);
    }
    case '!move': {
      const mt = args.match(/^(.+?)\s+(\d{4}-\d{2}-\d{2}|today|tomorrow)$/i);
      const f = mt && findFixtureSpec(mt[1]);
      if (!f) return reply('Use: !move #12 2026-12-20\nor: !move TeamA vs TeamB tomorrow');
      f.date = dateWord(mt[2]); save();
      return reply(`📅 Moved #${f.id}: ${f.a} vs ${f.b} → ${fmtDate(f.date)}`);
    }
    case '!deduct': {
      const mt = args.match(/^(.+?)\s+(\d+)\s*(.*)$/);
      const t = mt && findTeam(mt[1]);
      if (!t) return reply('Use: !deduct Team 3 reason');
      db.deductions.push({ team: t.team, pts: +mt[2], reason: mt[3] || 'Rule violation', date: today() }); save();
      return reply(`⚠️ ${mt[2]} point(s) deducted from *${t.team}*.\nReason: ${mt[3] || 'Rule violation'}${await syncNote()}`);
    }
    case '!newseason': {
      const n = parseInt(args);
      const clear = /\bclear\b/i.test(args);
      if (!n) return reply('Use:\n!newseason 11 - keep the teams, reset matches and points\n!newseason 11 clear - delete EVERYTHING including teams (send !backup first)');
      db.season = n; db.fixtures = []; db.deductions = []; db.stats = {}; db.regOpen = true; db.nextId = 1;
      if (clear) {
        db.players = []; db.pending = {}; save();
        let note = '\n\n📊 Website table cleared.';
        try { await putSite([]); } catch (e) { console.error('putSite:', e.message); note = '\n\n⚠️ Could not clear the website table: ' + e.message; }
        return reply(`🎉 Season ${n} started. ALL teams, fixtures and points are cleared. Registration is OPEN.\nPlayers type: !register Name | Team${note}`);
      }
      save();
      return reply(`🎉 Season ${n} started. Teams are kept, fixtures and points reset.\nRun !genfixtures when registration is done.\n\nSave last season's winners: !setpodium ${n - 1} Champion | Runner-up | Third${await syncNote()}`);
    }
    case '!backup':
      return sock.sendMessage(from, { document: Buffer.from(JSON.stringify(db, null, 2)), mimetype: 'application/json', fileName: `kssr-backup-${today()}.json` });
  }
}

async function finishRegister(sender, name, team, reply, byAdmin = false) {
  if (sender) delete db.pending[sender];
  name = (name || '').split('\n')[0].trim();
  team = team.split('\n')[0].trim().slice(0, 25);
  if (!team) return reply('Team name cannot be empty.');
  if (activePlayers().some(p => p.team.toLowerCase() === team.toLowerCase())) { save(); return reply('❌ That team name is already taken. Send a different one.'); }
  db.players.push({ id: sender, name, team, active: true, joined: today() }); save();
  await syncSite().catch(e => console.error('syncSite:', e.message));
  const late = db.fixtures.length ? '\n\nAn admin will add your matches soon.' : '';
  return reply(`✅ *REGISTRATION DONE* ✅\n\n👤 ${name}\n🛡️ Team: *${team}*\n👥 Total teams: ${activePlayers().length}${late}\n\n🏆 Trophy Board:\n${CFG.trophy}\n\nStay active! ⚽`);
}

// ---------- CONNECTION ----------
async function startBot() {
  if (sock) { try { sock.end(); } catch (e) {} sock = null; }
  const { state, saveCreds } = await useMultiFileAuthState(CFG.authDir);
  const { version } = await fetchLatestBaileysVersion();
  if (state.keys && typeof state.keys.set === 'function' && !state.keys.__wrapped) {
    const origSet = state.keys.set.bind(state.keys);
    state.keys.set = async d => { const r = await origSet(d); scheduleBackup(); return r; };
    state.keys.__wrapped = true;
  }
  sock = makeWASocket({ version, auth: state, printQRInTerminal: false, browser: ['KSSR BOT', 'Chrome', '2.0'], syncFullHistory: false });
  sock.ev.on('creds.update', async () => { await saveCreds(); scheduleBackup(); });
  sock.ev.on('connection.update', async u => {
    if (u.qr) qrCode = await qrcode.toDataURL(u.qr);
    if (u.connection === 'open') { isOnline = true; qrCode = null; attempts = 0; console.log('BOT ONLINE'); startWatcher(); startReminder(); }
    if (u.connection === 'close') {
      isOnline = false; sock = null;
      const code = u.lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        try { fs.rmSync(CFG.authDir, { recursive: true, force: true }); } catch (e) {}
        lastAuthHash = '';
        if (K) fbReq('DELETE', 'botstate/auth').catch(() => {});
      }
      if (code === DisconnectReason.connectionReplaced) { console.log('Another copy of the bot took over this login, staying idle'); return; }
      const wait = Math.min(5000 * 2 ** attempts++, 60000);
      setTimeout(() => { if (!isOnline) startBot(); }, wait);
    }
  });
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const m of messages) {
      if (!m || !m.message) continue;
      const raw = m.messageTimestamp;
      const ts = raw && typeof raw.toNumber === 'function' ? raw.toNumber() : Number(raw) || 0;
      const fresh = !ts || Date.now() / 1000 - ts < 300; // ignore old/history messages (if no timestamp, accept)
      console.log('UPSERT', { type, fromMe: m.key.fromMe, jid: m.key.remoteJid });
      const t = (m.message.conversation || m.message.extendedTextMessage?.text || '').trim();
      if (m.key.fromMe) {
        // You (the owner) can type commands in ANY chat, e.g. the KSSR group. Bot replies never start with "!", so no loops.
        console.log('OWNER MSG', { type, jid: m.key.remoteJid, fresh, t: t.slice(0, 30) });
        if (!fresh || !t.startsWith('!')) continue;
      } else if (type !== 'notify') continue;
      // Several commands pasted in one message (one per line): run each one separately
      const lines = t.split('\n').map(x => x.trim()).filter(x => x.startsWith('!'));
      if (lines.length > 1) {
        for (const l of lines) { try { await handle({ ...m, message: { conversation: l } }); } catch (e) { console.error('Handler error:', e); } }
        continue;
      }
      try { await handle(m); } catch (e) { console.error('Handler error:', e); }
    }
  });
}

process.on('SIGTERM', async () => {
  try { await backupAuth(); if (K) await fbReq('PUT', 'botstate/db', enc(JSON.stringify(db))); } catch (e) {}
  process.exit(0);
});
process.on('unhandledRejection', e => console.error('Unhandled:', e));
process.on('uncaughtException', e => console.error('Uncaught:', e));
(async () => { await restoreState(); startBot(); })();

// Keep Render's free plan awake: the bot pings its own public address every 10 minutes
if (process.env.RENDER_EXTERNAL_URL) {
  setInterval(() => require('https').get(process.env.RENDER_EXTERNAL_URL + '/health', r => r.resume()).on('error', () => {}), 10 * 60 * 1000);
}
