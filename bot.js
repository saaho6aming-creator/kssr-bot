// KSSR CUP BOT v2 - dynamic players, auto fixtures, results, live table, admin tools
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const express = require('express');
const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode');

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
  firebaseSecret: process.env.FIREBASE_SECRET || '', // optional: lets the bot write even if you lock Firebase rules
};

// ---------- DATABASE (JSON file, saved after every change) ----------
const DEFAULT_DB = { season: 10, regOpen: true, perDay: 2, players: [], fixtures: [], deductions: [], pending: {}, nextId: 1 };
let db = (() => { try { return { ...DEFAULT_DB, ...JSON.parse(fs.readFileSync(CFG.dataFile, 'utf8')) }; } catch (e) { return { ...DEFAULT_DB }; } })();
function save() {
  fs.mkdirSync(path.dirname(CFG.dataFile), { recursive: true });
  const tmp = CFG.dataFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, CFG.dataFile);
}

// ---------- HELPERS ----------
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: CFG.tz }).format(new Date());
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fmtDate = iso => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const numOf = jid => (jid || '').split('@')[0].split(':')[0];
const activePlayers = () => db.players.filter(p => p.active);
const pairKey = (a, b) => [a.toLowerCase(), b.toLowerCase()].sort().join('||');
const isAdmin = jid => CFG.admins.includes(numOf(jid));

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
  const have = new Set(db.fixtures.map(f => pairKey(f.a, f.b)));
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
  activePlayers().forEach(p => rows[p.team] = { team: p.team, p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0 });
  db.fixtures.filter(f => f.sa !== null && rows[f.a] && rows[f.b]).forEach(f => {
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

function fixturesText(list, title) {
  if (!list.length) return `${title}\n\nNothing to show yet.`;
  const days = [...new Set(db.fixtures.map(f => f.date))].sort();
  const byDate = {};
  list.forEach(f => (byDate[f.date] = byDate[f.date] || []).push(f));
  let out = `⚽ *${title}* ⚽\n`;
  Object.keys(byDate).sort().forEach(d => {
    out += `\n📅 *Matchday ${days.indexOf(d) + 1}* - ${fmtDate(d)}${d === today() ? ' (TODAY)' : ''}\n`;
    byDate[d].forEach(f => out += f.sa !== null ? `✅ ${f.a} ${f.sa}-${f.sb} ${f.b}\n` : `▫️ ${f.a} vs ${f.b}\n`);
  });
  return out.trim();
}

// ---------- TEXTS ----------
const RULES = `🏆 *KSSR CUP - RULES & NOTICE* 🏆\nPlease read carefully\n\n1️⃣ *NO SHOW*\nIf a player does not come to play, 3 POINTS will be deducted. (Inform 24 hrs before)\n\n2️⃣ *EMERGENCY*\nIf you have an emergency, inform us in the group.\n\n3️⃣ *QUIT / BACK OUT*\n• Backing out of one game = 2 POINTS deducted.\n• Backing out more than two times = SUSPENDED next season.\n\n4️⃣ *TEAM & LOGO*\nUse a unique club logo. Do NOT use the Nepal flag. Team name and logo must match.\n\n5️⃣ *GAME DURATION*\n13 MINUTES.\n\n6️⃣ *PLAYER CONDITION*\nPlayer condition should be NORMAL.\n\n7️⃣ *NO SMART ASSIST*\nDon't use Smart Assist in the game.\n\nSTAY ACTIVE • PLAY FAIR • RESPECT THE GAME\n_KSSR CUP_ ⚽`;
const WARNING = `⚠️ *KSSR CUP - WARNING RULES* ⚠️\n\n• No show without info = 3 POINTS deducted\n• Backing out 1 game = 2 POINTS deducted\n• Backing out more than two times = SUSPENDED next season\n• Wrong logo / Nepal flag = fix within 24 hrs or action will be taken\n\nPlay fair! Don't back out! ⚽`;
const TROPHY = `🏆 *KSSR CUP - TROPHY INFO* 🏆\n\n🥇 Winner: Champion Trophy + Cash Prize\n🥈 Runner Up: Trophy + Cash Prize\n⭐ Best Player\n⚽ Top Scorer\n🧤 Best Goalkeeper\n\n👉 Live Trophy Board:\n${CFG.trophy}`;
const helpText = admin => `🏆 *KSSR CUP BOT - SEASON ${db.season}* 🏆\n\n*Everyone*\n!register Name | Team - join the cup\n!myteam - your team\n!players - all teams\n!table - live points table\n!fixtures - upcoming (!fixtures all)\n!today - today's matches\n!results - latest results\n!next - your next matches\n!rules • !warning • !trophy • !points • !ping` +
  (admin ? `\n\n*Admin*\n!addplayer Name | Team\n!removeplayer Team\n!genfixtures [perDay] [YYYY-MM-DD]\n!result TeamA 2-1 TeamB\n!move TeamA vs TeamB YYYY-MM-DD\n!deduct Team 3 reason\n!openreg • !closereg\n!setgroup (run in the group)\n!synctable (push table to website)\n!newseason 11\n!backup • !myid` : '');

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
  const admin = m.key.fromMe || isAdmin(sender); // the owner's own account is always admin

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
    case '!trophy': return reply(TROPHY);
    case '!points': return reply(`📊 Points Table:\n${CFG.points}\n\n🏆 Trophy Board:\n${CFG.trophy}\n\nType !table for the live table here.`);
    case '!myid': return reply(`Your ID: ${numOf(sender)}\nAdd this to the ADMINS setting to become admin.`);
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
    case '!cancel': delete db.pending[sender]; save(); return reply('Cancelled.');
  }

  // ----- Admin only -----
  const adminCmds = ['!addplayer', '!removeplayer', '!genfixtures', '!result', '!move', '!deduct', '!openreg', '!closereg', '!newseason', '!backup', '!setgroup', '!synctable'];
  if (!adminCmds.includes(cmd)) return;
  if (!admin) return reply('⛔ Admin only command.');

  switch (cmd) {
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
      const per = parseInt((args.match(/^\d+$|^\d+(?=\s)/) || [])[0]) || db.perDay;
      const date = (args.match(/\d{4}-\d{2}-\d{2}/) || [])[0];
      if (activePlayers().length < 2) return reply('Need at least 2 teams.');
      db.perDay = per;
      const n = genFixtures(per, date); save();
      return reply(n ? `✅ ${n} new match(es) added, ${per} per day.\nType !fixtures all to view.` : 'Nothing to add. Every team already has a match against every other team.');
    }
    case '!result': {
      const mt = args.match(/^(.+?)\s+(\d+)\s*[-:]\s*(\d+)\s+(.+)$/);
      if (!mt) return reply('Use: !result TeamA 2-1 TeamB');
      const t1 = findTeam(mt[1]), t2 = findTeam(mt[4]);
      if (!t1 || !t2) return reply('Team name not found. Check !players.');
      const f = db.fixtures.find(x => pairKey(x.a, x.b) === pairKey(t1.team, t2.team));
      if (!f) return reply('No fixture between these teams. Run !genfixtures first.');
      const flip = f.a !== t1.team;
      f.sa = flip ? +mt[3] : +mt[2]; f.sb = flip ? +mt[2] : +mt[3];
      save();
      return reply(`✅ Result saved\n${f.a} ${f.sa}-${f.sb} ${f.b}${await syncNote()}`);
    }
    case '!move': {
      const mt = args.match(/^(.+?)\s+vs\s+(.+?)\s+(\d{4}-\d{2}-\d{2})$/i);
      if (!mt) return reply('Use: !move TeamA vs TeamB 2026-12-20');
      const t1 = findTeam(mt[1]), t2 = findTeam(mt[2]);
      const f = t1 && t2 && db.fixtures.find(x => pairKey(x.a, x.b) === pairKey(t1.team, t2.team));
      if (!f) return reply('Fixture not found.');
      f.date = mt[3]; save();
      return reply(`📅 Moved: ${f.a} vs ${f.b} → ${fmtDate(f.date)}`);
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
      if (!n) return reply('Use: !newseason 11');
      db.season = n; db.fixtures = []; db.deductions = []; db.regOpen = true; save();
      return reply(`🎉 Season ${n} started. Players are kept, fixtures and points reset.\nRun !genfixtures when registration is done.${await syncNote()}`);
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
  sock = makeWASocket({ version, auth: state, printQRInTerminal: false, browser: ['KSSR BOT', 'Chrome', '2.0'], syncFullHistory: false });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async u => {
    if (u.qr) qrCode = await qrcode.toDataURL(u.qr);
    if (u.connection === 'open') { isOnline = true; qrCode = null; attempts = 0; console.log('BOT ONLINE'); startWatcher(); }
    if (u.connection === 'close') {
      isOnline = false; sock = null;
      const code = u.lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) { try { fs.rmSync(CFG.authDir, { recursive: true, force: true }); } catch (e) {} }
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

process.on('unhandledRejection', e => console.error('Unhandled:', e));
process.on('uncaughtException', e => console.error('Uncaught:', e));
startBot();
