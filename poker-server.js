#!/usr/bin/env node
/* 德州扑克 · 局域网房间服务器（Node 18+，零依赖）
 * 用法：node poker-server.js [端口]
 * 房主电脑运行后，同一 WiFi 的朋友用手机浏览器打开 http://<房主内网IP>:8787 即可进入房间
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.argv[2] || process.env.PORT || 8787);
// 自动找游戏页面：和服务器同目录 / 上一级目录 / 项目的 dev 构建产物
const HTML_CANDIDATES = [
  path.join(__dirname, '德州扑克.html'),
  path.join(__dirname, '..', '德州扑克.html'),
  path.join(__dirname, '..', 'poker.html'),
  path.join(process.cwd(), '德州扑克.html')
];
const HTML = HTML_CANDIDATES.find(f => { try { return fs.existsSync(f); } catch (e) { return false; } }) || HTML_CANDIDATES[1];


/* --------------------------- 账号 / 邀请码 API --------------------------- */
const DATA_DIR = process.env.PK_DATA_DIR || path.join(__dirname, 'data');  // 云平台可挂持久卷：PK_DATA_DIR=/data
const DB_FILE = path.join(DATA_DIR, 'accounts.json');
const ONLINE_TTL = 180 * 1000;     // 心跳 3 分钟内算在线；关掉页面没登出也会自动转离线
const INVITE_TTL = 24 * 3600 * 1000;
let db = { users: {}, invites: {} };

/* 可选：把账号存到云端 KV（Upstash Redis REST），解决免费实例磁盘临时的问题
   环境变量：PK_KV_URL=https://xxx.upstash.io   PK_KV_TOKEN=xxxx             */
const KV_URL = (process.env.PK_KV_URL || '').replace(/\/+$/, '');
const KV_TOKEN = process.env.PK_KV_TOKEN || '';
const KV_ON = !!(KV_URL && KV_TOKEN);
async function kvLoad() {
  if (!KV_ON || typeof fetch !== 'function') return null;
  try {
    const r = await fetch(KV_URL + '/get/poker_accounts', { headers: { Authorization: 'Bearer ' + KV_TOKEN } });
    const j = await r.json();
    if (j && j.result) return JSON.parse(j.result);
  } catch (e) { console.log('[kv] 读取失败', e.message); }
  return null;
}
let kvTimer = 0;
function kvSave() {
  if (!KV_ON || typeof fetch !== 'function') return;
  clearTimeout(kvTimer);
  kvTimer = setTimeout(async () => {
    try {
      await fetch(KV_URL + '/set/poker_accounts', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'text/plain' },
        body: JSON.stringify(db)
      });
    } catch (e) { console.log('[kv] 写入失败', e.message); }
  }, 400);
}

/* 账号资产：新号与老号统一给 50000 筹码；人气值靠收礼物增长 */
const CHIP_START = 50000;
const GIFTS = {
  heart: { name: '小心心', icon: '❤️', cost: 200, pop: 10 },
  rose: { name: '玫瑰', icon: '🌹', cost: 500, pop: 30 },
  beer: { name: '啤酒', icon: '🍺', cost: 800, pop: 50 },
  cake: { name: '蛋糕', icon: '🎂', cost: 1200, pop: 80 },
  car: { name: '跑车', icon: '🏎️', cost: 5000, pop: 400 },
  crown: { name: '皇冠', icon: '👑', cost: 10000, pop: 1000 },
  rocket: { name: '火箭', icon: '🚀', cost: 20000, pop: 2500 }
};
/* 榜单奖励：每日 23:55 结算（人气日榜 / 段位周榜 / 筹码总榜） */
const REWARD_RULES = [
  { from: 1, to: 3, chips: 100000, label: '第 1–3 名 10 万筹码' },
  { from: 4, to: 30, chips: 15000, label: '第 4–30 名 1.5 万筹码' },
  { from: 31, to: 50, chips: 10000, label: '第 31–50 名 1 万筹码' }
];
function rewardOf(rank) {
  const r = REWARD_RULES.find(x => rank >= x.from && rank <= x.to);
  return r ? r.chips : 0;
}
/* 段位周继承（参考英雄联盟软重置：掉约一个大段） */
const TIER_INHERIT = { '王者': 2400, '宗师': 2000, '大师': 2000, '钻石': 1700, '白金': 1400, '黄金': 1100, '白银': 800, '青铜': 600, '黑铁': 0 };

/* LoL 风格段位：积分越高段位越高 */
const TIERS = [
  { name: '王者', min: 3300, color: '#f0c674' },
  { name: '宗师', min: 2800, color: '#ff8d86' },
  { name: '大师', min: 2400, color: '#c58bff' },
  { name: '钻石', min: 2000, color: '#7fd6ff' },
  { name: '白金', min: 1700, color: '#9ef0bd' },
  { name: '黄金', min: 1400, color: '#f0d49d' },
  { name: '白银', min: 1100, color: '#cfd8dc' },
  { name: '青铜', min: 800, color: '#c89a6b' },
  { name: '黑铁', min: 0, color: '#9aa7b4' }
];
function tierOf(points) { return TIERS.find(t => points >= t.min) || TIERS[TIERS.length - 1]; }
function normUser(u) {
  if (!u) return;
  u.avatar = u.avatar || '😀';
  u.region = u.region || '其他';
  u.playMs = u.playMs || 0;
  u.hands = u.hands || 0;
  u.decisions = u.decisions || 0;
  u.lossSum = u.lossSum || 0;
  u.wonHands = u.wonHands || 0;
  u.points = typeof u.points === 'number' ? u.points : 1000;
  u.chips = typeof u.chips === 'number' ? u.chips : CHIP_START;
  u.table = typeof u.table === 'number' ? u.table : 0;   // 已经带到牌桌上的筹码（离桌/刷新时自动退回）
  u.pop = u.pop || 0;              // 累计人气
  u.popDay = u.popDay || '';       // 人气日榜归属日
  u.popToday = u.popToday || 0;    // 今日人气
  u.notes = u.notes || [];         // 系统通知（榜单奖励等）
  return u;
}
function publicUser(k, u) {
  normUser(u);
  const tier = tierOf(u.points);
  return {
    user: k, nick: u.nick || k, avatar: u.avatar, region: u.region,
    playMs: u.playMs, hands: u.hands, decisions: u.decisions, wonHands: u.wonHands,
    lossSum: u.lossSum, avgLoss: u.decisions ? Math.round(u.lossSum / u.decisions * 10) / 10 : 0,
    points: u.points, tier: tier.name, color: tier.color, online: false,
    chips: u.chips, popularity: u.pop || 0, popToday: u.popToday || 0
  };
}

/* ---------------- 时间（统一按 UTC+8 判断日/周） ---------------- */
const TZ8 = 8 * 3600 * 1000;
function dayKeyOf(ts) {
  const d = new Date(ts + TZ8);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}
function hkParts(ts) {
  const d = new Date(ts + TZ8);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), dow: d.getUTCDay() };
}
function weekKeyOf(ts) {
  const p = hkParts(ts);
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d));
  const day = (t.getUTCDay() + 6) % 7;               // 周一=0
  t.setUTCDate(t.getUTCDate() - day);
  return t.getUTCFullYear() + '-W' + String(t.getUTCMonth() + 1).padStart(2, '0') + String(t.getUTCDate()).padStart(2, '0');
}
function pushNote(u, text) {
  u.notes = u.notes || [];
  u.notes.push({ ts: Date.now(), text: String(text).slice(0, 200) });
  while (u.notes.length > 20) u.notes.shift();
}
/* 按某个指标排名并发筹码奖励 */
function settleBoard(kind, title, list) {
  list = list.filter(x => x && x.value > 0).sort((a, b) => b.value - a.value).slice(0, 50);
  let paid = 0, top = [];
  list.forEach((row, i) => {
    const rank = i + 1, reward = rewardOf(rank);
    const u = db.users[row.k]; if (!u) return;
    if (reward > 0) { u.chips = (u.chips || 0) + reward; paid += reward; }
    if (rank <= 3) top.push(`${rank}.${u.nick || row.k}${reward ? ' +' + Math.round(reward / 10000) + '万' : ''}`);
    pushNote(u, reward > 0 ? `${title} 第 ${rank} 名，奖励 ${reward.toLocaleString()} 筹码` : `${title} 第 ${rank} 名`);
  });
  console.log('[榜] ' + title + ' 结算 ' + list.length + ' 人，发出筹码 ' + paid + (top.length ? '（' + top.join(' / ') + '）' : ''));
  return list.length;
}
/* 每日 23:55 结算三榜；00:01 清空人气日榜；周一 00:01 段位继承 */
function settleTick() {
  const now = Date.now();
  const day = dayKeyOf(now), week = weekKeyOf(now), p = hkParts(now);
  db.settle = db.settle || {};
  // 23:55 之后结算（同一天只结算一次）
  if ((p.h > 23 || (p.h === 23 && p.mi >= 55)) && db.settle.day !== day) {
    db.settle.day = day;
    const keys = Object.keys(db.users);
    settleBoard('pop', '人气日榜', keys.map(k => ({ k, value: db.users[k].popToday || 0 })));
    settleBoard('tier', '段位周榜', keys.map(k => ({ k, value: db.users[k].points || 0 })));
    settleBoard('chips', '筹码总榜', keys.map(k => ({ k, value: db.users[k].chips || 0 })));
    saveDb();
  }
  // 00:01 人气日榜清零
  if ((p.h === 0 && p.mi >= 1) && db.settle.popReset !== day) {
    db.settle.popReset = day;
    Object.keys(db.users).forEach(k => { db.users[k].popToday = 0; db.users[k].popDay = day; });
    saveDb();
  }
  // 周一 00:01 段位继承
  if (p.dow === 1 && p.h === 0 && p.mi >= 1 && db.settle.week !== week) {
    db.settle.week = week;
    Object.keys(db.users).forEach(k => {
      const u = db.users[k];
      const t = tierOf(u.points || 0).name;
      const to = TIER_INHERIT[t];
      if (typeof to === 'number' && to !== u.points) {
        pushNote(u, `新赛季段位继承：${t} → ${tierOf(to).name}（${u.points} → ${to} 分）`);
        u.points = to;
      }
    });
    saveDb();
  }
}
const GIFT_LIST = Object.keys(GIFTS).map(id => ({ id, ...GIFTS[id] }));

function sha(str) { return crypto.createHash('sha256').update(String(str)).digest('hex'); }
function pwHash(pw, salt) { return sha(salt + ':' + pw); }
function newSalt() { return crypto.randomBytes(8).toString('hex'); }

function saveDb() {
  kvSave();
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 1));
    fs.renameSync(DB_FILE + '.tmp', DB_FILE);
  } catch (e) { console.log('[db] 写入失败', e.message); }
}
async function loadDb() {
  try { const o = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); if (o && o.users) db = o; } catch (e) {}
  const remote = await kvLoad();
  if (remote && remote.users && Object.keys(remote.users).length) { db = remote; console.log('[kv] 已从云端 KV 载入 ' + Object.keys(db.users).length + ' 个账号'); }
  if (!db.users) db.users = {};
  if (!db.invites) db.invites = {};
  if (!db.users.admin) {
    const salt = newSalt();
    db.users.admin = { nick: 'admin', role: 'admin', salt, pw: pwHash('Lwq30885', salt), created: Date.now(), lastLogin: 0 };
    saveDb();
    console.log('[db] 已创建管理员账号 admin / Lwq30885（请登录后尽快改密码）');
  }
}
const sessions = new Map();   // token -> {user, at, hb}
function sessOnline(s) { return s && (Date.now() - s.hb) < ONLINE_TTL; }
function sessionsOf(user) { const out = []; sessions.forEach(s => { if (s.user === user) out.push(s); }); return out; }

const CODE_ALPHABET = 'ACDEFGHJKLMNPQRSTUVWXY23456789';
function genCode() {
  let c = '';
  for (let i = 0; i < 6; i++) c += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return c;
}
function inviteState(code) {
  const iv = db.invites[code];
  if (!iv) return 'none';
  if (iv.used) return 'used';
  if (Date.now() > iv.exp) return 'expired';
  return 'valid';
}

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}
function readBody(req, cb) {
  let buf = '';
  req.on('data', d => { buf += d; if (buf.length > 8192) req.destroy(); });
  req.on('end', () => { try { cb(JSON.parse(buf || '{}')); } catch (e) { cb({}); } });
}
function adminByToken(t) {
  const s = t && sessions.get(t);
  if (!s) return null;
  const u = db.users[s.user];
  if (!u || u.role !== 'admin') return null;
  return u;
}

function handleApi(req, res, url, query) {
  if (req.method === 'OPTIONS') { json(res, 200, {}); return; }   // 预检：必须带 CORS 头，而且 204 不能带 body
  if (url === '/api/ping') { json(res, 200, { ok: true, server: 'poker', time: Date.now() }); return; }

  readBody(req, b => {
    const now = Date.now();
    const t = b.token || '';
    if (url === '/api/register') {
      const user = String(b.user || '').trim();
      const pass = String(b.pass || '');
      const nick = String(b.nick || user).trim().slice(0, 12);
      const code = String(b.code || '').trim().toUpperCase();
      const avatar = String(b.avatar || '😀').slice(0, 8);
      const region = String(b.region || '其他').slice(0, 16);
      if (user.length < 2 || user.length > 12) return json(res, 200, { ok: false, err: '昵称要 2–12 个字符' });
      if (!/^[A-Za-z0-9_\u4e00-\u9fa5]+$/.test(user)) return json(res, 200, { ok: false, err: '昵称只能用中文、字母、数字、下划线' });
      if (pass.length < 8 || pass.length > 20) return json(res, 200, { ok: false, err: '密码要 8–20 位' });
      if (!/[A-Za-z]/.test(pass) || !/[0-9]/.test(pass)) return json(res, 200, { ok: false, err: '密码必须同时包含字母和数字' });
      if (b.agree !== true) return json(res, 200, { ok: false, err: '请先勾选并阅读练习声明' });
      // 昵称唯一（不区分大小写）；账号 key 沿用昵称
      const dup = Object.keys(db.users).some(k => k.toLowerCase() === user.toLowerCase());
      if (dup) return json(res, 200, { ok: false, err: '昵称重复，请重新注册' });
      const st = inviteState(code);
      if (st === 'none') return json(res, 200, { ok: false, err: '邀请码不存在，请向管理员索取' });
      if (st === 'used') return json(res, 200, { ok: false, err: '邀请码已被使用过，只能用一次' });
      if (st === 'expired') return json(res, 200, { ok: false, err: '邀请码超过 24 小时，已失效' });
      const salt = newSalt();
      db.users[user] = {
        nick, role: 'player', salt, pw: pwHash(pass, salt), created: now, lastLogin: 0, invite: code,
        avatar, region, playMs: 0, hands: 0, decisions: 0, lossSum: 0, wonHands: 0, points: 1000
      };
      db.invites[code].used = true;
      db.invites[code].usedBy = user;
      db.invites[code].usedAt = now;
      saveDb();
      return json(res, 200, { ok: true });
    }

    if (url === '/api/login') {
      const user = String(b.user || '').trim();
      const pass = String(b.pass || '');
      const u = db.users[user];
      if (!u) return json(res, 200, { ok: false, err: '没有这个账号，先注册（需要邀请码）' });
      if (u.pw !== pwHash(pass, u.salt)) return json(res, 200, { ok: false, err: '密码不对' });
      // 已登录且没登出 → 拒绝重复登录
      const live = sessionsOf(user).filter(s => sessOnline(s));
      if (live.length) {
        return json(res, 200, { ok: false, code: 'DUP', err: '该账号已在别处登录且未登出，请先在那边退出，或 3 分钟后再试' });
      }
      const token = crypto.randomBytes(16).toString('hex');
      sessions.set(token, { user, at: now, hb: now });
      u.lastLogin = now;
      saveDb();
      return json(res, 200, { ok: true, token, user, nick: u.nick || user, role: u.role || 'player' });
    }

    if (url === '/api/heartbeat') {
      const s = sessions.get(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      if (u) { u.playMs = (u.playMs || 0) + Math.min(now - s.hb, 5 * 60 * 1000); }
      s.hb = now;
      return json(res, 200, { ok: true, user: s.user, nick: u.nick || s.user, role: u.role || 'player', avatar: u.avatar, region: u.region,
        points: u.points, chips: u.chips, table: u.table || 0, popularity: u.pop || 0, popToday: u.popToday || 0, notesCount: (u.notes || []).length, tier: tierOf(u.points).name, color: tierOf(u.points).color });
    }

    if (url === '/api/logout') {
      if (t) sessions.delete(t);
      return json(res, 200, { ok: true });
    }

    if (url === '/api/admin/players') {
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const liveSet = new Set(); sessions.forEach(x => { if (sessOnline(x)) liveSet.add(x.user); });
      const list = Object.keys(db.users).map(k => {
        const u = db.users[k];
        const pub = publicUser(k, u);
        pub.role = u.role || 'player';
        pub.online = liveSet.has(k);
        pub.created = u.created || 0;
        pub.lastLogin = u.lastLogin || 0;
        pub.invite = u.invite || '';
        pub.devices = sessionsOf(k).filter(x => sessOnline(x)).length;
        return pub;
      }).sort((a, b2) => (b2.lastLogin || b2.created) - (a.lastLogin || a.created));
      return json(res, 200, { ok: true, list, online: list.filter(x => x.online).length });
    }

    if (url === '/api/admin/invite') {
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const n = Math.max(1, Math.min(20, Number(b.count) || 1));
      const made = [];
      for (let i = 0; i < n; i++) {
        let c = genCode();
        while (db.invites[c]) c = genCode();
        db.invites[c] = { created: now, exp: now + INVITE_TTL, used: false, by: sessions.get(t).user };
        made.push(c);
      }
      saveDb();
      return json(res, 200, { ok: true, codes: made });
    }

    if (url === '/api/admin/invites') {
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const list = Object.keys(db.invites).map(c => {
        const iv = db.invites[c];
        const st = inviteState(c);
        return { code: c, created: iv.created, exp: iv.exp, used: !!iv.used, usedBy: iv.usedBy || '', usedAt: iv.usedAt || 0, state: st };
      }).sort((a, b2) => b2.created - a.created);
      return json(res, 200, { ok: true, list });
    }

    if (url === '/api/me') {
      const s = sessions.get(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = publicUser(s.user, db.users[s.user]);
      const live = sessionsOf(s.user).filter(x => sessOnline(x));
      u.online = live.length > 0;
      const nu = normUser(db.users[s.user]);
      u.notices = (nu.notes || []).slice(-8);
      u.table = nu.table || 0;
      return json(res, 200, { ok: true, me: u });
    }
    if (url === '/api/handResult') {
      const s = sessions.get(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const hands = Math.max(0, Math.min(200, Number(b.hands) || 0));
      const decisions = Math.max(0, Math.min(2000, Number(b.decisions) || 0));
      const lossSum = Math.max(0, Number(b.lossSum) || 0);
      const wonHands = Math.max(0, Math.min(200, Number(b.wonHands) || 0));
      const delta = Math.max(-300, Math.min(300, Number(b.delta) || 0));
      u.hands += hands; u.decisions += decisions; u.lossSum += lossSum; u.wonHands += wonHands;
      u.points = Math.max(0, Math.round(u.points + delta));
      saveDb();
      const tier = tierOf(u.points);
      return json(res, 200, { ok: true, points: u.points, tier: tier.name, color: tier.color, hands: u.hands });
    }
    if (url === '/api/leaderboard') {
      const rows = Object.keys(db.users).map(k => publicUser(k, db.users[k]));
      const liveSet = new Set(); sessions.forEach(x => { if (sessOnline(x)) liveSet.add(x.user); });
      rows.forEach(r => { r.online = liveSet.has(r.user); });
      const type = String(b.type || 'tier');
      const val = r => type === 'pop' ? (r.popToday || 0) : type === 'chips' ? (r.chips || 0) : (r.points || 0);
      rows.sort((a, b2) => val(b2) - val(a));
      const list = rows.filter(r => val(r) > 0).slice(0, 50);
      return json(res, 200, {
        ok: true, type, list,
        rules: REWARD_RULES, gifts: GIFT_LIST,
        settleAt: '每日 23:55 结算奖励', popReset: '人气日榜 每日 00:01 清零',
        weekInherit: '段位周榜 每周一 00:01 按上赛季段位继承（掉约一大段）',
        tierInherit: TIER_INHERIT
      });
    }
    if (url === '/api/gift') {                 // 送礼：扣自己的筹码，给收礼人加人气
      const s = sessions.get(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const g = GIFTS[String(b.gift || '')];
      if (!g) return json(res, 200, { ok: false, err: '没有这个礼物' });
      const to = String(b.to || '').trim();
      const target = db.users[to];
      if (!target) return json(res, 200, { ok: false, err: '收礼玩家不存在（礼物只能送给登录玩家）' });
      if (to.toLowerCase() === s.user.toLowerCase()) return json(res, 200, { ok: false, err: '不能送给自己' });
      const me = normUser(db.users[s.user]);
      if ((me.chips || 0) < g.cost) return json(res, 200, { ok: false, err: '筹码不足' });
      me.chips -= g.cost;
      const tu = normUser(target);
      const day = dayKeyOf(Date.now());
      if (tu.popDay !== day) { tu.popDay = day; tu.popToday = 0; }
      tu.pop = (tu.pop || 0) + g.pop;
      tu.popToday = (tu.popToday || 0) + g.pop;
      pushNote(tu, `${me.nick || s.user} 送了你 ${g.icon}${g.name}，人气 +${g.pop}`);
      saveDb();
      return json(res, 200, { ok: true, chips: me.chips, to: to, pop: tu.pop, popToday: tu.popToday });
    }
    if (url === '/api/buyin') {                 // 带入牌桌：账户筹码 → 桌上筹码
      const s = sessions.get(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const amount = Math.max(0, Math.min(100000000, Math.round(Number(b.amount) || 0)));
      if (amount <= 0) return json(res, 200, { ok: false, err: '带入筹码必须大于 0' });
      if ((u.chips || 0) < amount) return json(res, 200, { ok: false, err: `账户筹码不足（剩 ${u.chips}）` });
      u.chips -= amount;
      u.table = (u.table || 0) + amount;
      saveDb();
      return json(res, 200, { ok: true, chips: u.chips, table: u.table });
    }
    if (url === '/api/cashout') {               // 离桌结算：桌上筹码 → 账户筹码
      const s = sessions.get(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const amount = Math.max(0, Math.min(100000000, Math.round(Number(b.amount) || 0)));
      u.table = Math.max(0, (u.table || 0) - amount);
      u.chips = (u.chips || 0) + amount;
      saveDb();
      return json(res, 200, { ok: true, chips: u.chips, table: u.table });
    }
    if (url === '/api/reclaim') {               // 刷新/掉线后把留在桌上的筹码退回账户
      const s = sessions.get(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const back = u.table || 0;
      if (back > 0) { u.chips = (u.chips || 0) + back; u.table = 0; saveDb(); }
      return json(res, 200, { ok: true, chips: u.chips, table: 0, back });
    }
    if (url === '/api/noticeRead') {
      const s = sessions.get(t);
      if (s && db.users[s.user]) { normUser(db.users[s.user]).notes = []; saveDb(); }
      return json(res, 200, { ok: true });
    }
    if (url === '/api/rooms') {
      const list = [];
      rooms.forEach(room => {
        if (room.pass && room.pass.length) return;   // 公开房（无密码）才出现在大厅
        const humans = room.seats.filter(x => x.kind === 'human').length;
        list.push({ code: room.code, owner: room.seats[0] ? room.seats[0].name : '房主', seats: room.seats.length, humans });
      });
      return json(res, 200, { ok: true, list });
    }
    json(res, 404, { ok: false, err: 'unknown api' });
  });
}

let server;

server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url.startsWith('/api/')) { handleApi(req, res, url, ''); return; }
  if (url === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
  if (url === '/' || url === '/index.html' || url === '/poker.html') {
    fs.readFile(HTML, (err, buf) => {
      if (err) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><meta charset="utf-8"><title>德州扑克账号服务器</title>'
          + '<body style="font:15px/1.8 -apple-system,sans-serif;padding:28px;background:#0f1714;color:#dbe9e1">'
          + '<h2>账号服务器已在运行</h2>'
          + '<p>这个地址只提供账号 / 邀请码接口，游戏页面请用豆包里的链接打开，'
          + '然后在登录页点「服务器」把它填进去：</p>'
          + '<p style="font-family:monospace;background:#17241f;padding:10px;border-radius:8px">' + req.headers.host + '</p>'
          + '<p>健康检查：<a style="color:#7fb0ff" href="/api/ping">/api/ping</a></p></body>');
        console.log('[提示] 找不到游戏页面，查找过：\n  ' + HTML_CANDIDATES.join('\n  '));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

/* ------------------------- 极简 WebSocket 服务端 ------------------------- */
const rooms = new Map(); // code -> {code, pass, hostId, started, seats:[{kind,name,ai,id}], clients:Map(id->client)}
let seq = 1;
const clients = new Map(); // id -> {id, ws, room, seat, name}

function frame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x81, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

function send(c, obj) {
  if (!c || !c.ws || c.ws.destroyed) return;
  try { c.ws.write(frame(JSON.stringify(obj))); } catch (e) {}
}

function broadcastRoom(room, obj, exceptId) {
  if (!room) return;
  room.clients.forEach(c => { if (c.id !== exceptId) send(c, obj); });
}

function userByNick(name) {
  if (!name) return null;
  const k = String(name).trim();
  if (db.users[k]) return normUser(db.users[k]);
  const hit = Object.keys(db.users).find(x => (db.users[x].nick || x) === k);
  return hit ? normUser(db.users[hit]) : null;
}
function userBySeat(s) {
  if (!s) return null;
  if (s.uid && db.users[s.uid]) return normUser(db.users[s.uid]);
  return userByNick(s.name);
}

function roomView(room) {
  return {
    t: 'lobby',
    code: room.code,
    started: !!room.started,
    public: !(room.pass && room.pass.length),
    owner: room.seats[0] ? room.seats[0].name : '房主',
    passSet: !!(room.pass && room.pass.length),
    startStack: room.startStack || 3000,
    cfg: room.cfg,
    seats: room.seats.map((s, i) => {
      const u = s.kind === 'human' ? userBySeat(s) : null;
      const t = u ? tierOf(u.points || 0) : null;
      return { seat: i, kind: s.kind, name: s.name, ai: s.ai || '', id: s.id || 0, host: s.id === room.hostId,
        chips: u ? (u.chips || 0) : null,
        points: u ? (u.points || 0) : null,
        tier: t ? t.name : null, color: t ? t.color : null };
    })
  };
}

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);

  const c = { id: ++seq, ws: socket, room: null, seat: -1, name: '' };
  clients.set(c.id, c);
  let buf = Buffer.alloc(0);

  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0], b1 = buf[1];
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const mask = masked ? buf.slice(off, off + 4) : null;
      const start = off + (masked ? 4 : 0);
      const payload = Buffer.from(buf.slice(start, start + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buf = buf.slice(need);

      if (op === 0x8) { try { socket.end(); } catch (e) {} return; }
      if (op === 0x9) { // ping
        try { socket.write(Buffer.from([0x8a, 0])); } catch (e) {}
        continue;
      }
      if (op !== 0x1) continue;
      let msg; try { msg = JSON.parse(payload.toString('utf8')); } catch (e) { continue; }
      try { handle(c, msg); } catch (e) { send(c, { t: 'err', msg: String(e.message || e) }); }
    }
  });

  socket.on('close', () => cleanup(c));
  socket.on('error', () => cleanup(c));

  send(c, { t: 'hello', id: c.id, port: PORT });
});

function cleanup(c) {
  clients.delete(c.id);
  const room = c.room && rooms.get(c.room);
  if (room) {
    const seat = room.seats.findIndex(s => s.id === c.id);
    if (seat >= 0) room.seats[seat] = { kind: 'empty' };
    if (room.hostId === c.id) {
      broadcastRoom(room, { t: 'closed', msg: '房主离开了房间' });
      rooms.delete(room.code);
    } else {
      broadcastRoom(room, roomView(room));
    }
  }
  c.room = null;
}

function handle(c, m) {
  const t = m.t;
  if (t === 'ping') { send(c, { t: 'pong' }); return; }

  if (t === 'create') {
    const code = String(m.room || '').trim().toUpperCase();
    const pass = String(m.pass || '');
    if (!/^[A-Z0-9]{3,8}$/.test(code)) { send(c, { t: 'err', msg: '房间号用 3-8 位字母或数字' }); return; }
    if (rooms.has(code)) { send(c, { t: 'err', msg: '这个房间号已被占用，换一个' }); return; }
    const n = Math.max(2, Math.min(9, Number(m.seats) || 6));
    const room = { code, pass, hostId: c.id, started: false, startStack: 3000, seats: [], clients: new Map(),
      cfg: { mode: 'cash', sb: 5, bb: 10, ante: 0, maxRebuys: 3, rebuyAmount: 1000, rebuyBelow: 300 } };
    for (let i = 0; i < n; i++) room.seats.push({ kind: 'empty' });
    const su = m.token ? sessions.get(m.token) : null;
    const uid = su ? su.user : null;
    room.seats[0] = { kind: 'human', name: String(m.name || '房主').slice(0, 12), id: c.id, uid };
    rooms.set(code, room);
    room.clients.set(c.id, c);
    c.room = code; c.seat = 0; c.name = room.seats[0].name; c.uid = uid;
    send(c, { t: 'created', code, seat: 0, host: true });
    broadcastRoom(room, roomView(room));
    return;
  }

  if (t === 'join') {
    const code = String(m.room || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) { send(c, { t: 'err', msg: '房间不存在，从公开大厅选一个，或确认房间号' }); return; }
    if (room.pass && room.pass !== String(m.pass || '')) { send(c, { t: 'err', msg: '密码不对' }); return; }
    if (room.started) { send(c, { t: 'err', msg: '这局已经开始了' }); return; }
    const seat = room.seats.findIndex(s => s.kind === 'empty');
    if (seat < 0) { send(c, { t: 'err', msg: '房间已经坐满了' }); return; }
    const su = m.token ? sessions.get(m.token) : null;
    const uid = su ? su.user : null;
    room.seats[seat] = { kind: 'human', name: String(m.name || ('玩家' + (seat + 1))).slice(0, 12), id: c.id, uid };
    room.clients.set(c.id, c);
    c.room = code; c.seat = seat; c.name = room.seats[seat].name; c.uid = uid;
    send(c, { t: 'joined', code, seat, host: false });
    broadcastRoom(room, roomView(room));
    return;
  }

  const room = c.room && rooms.get(c.room);
  if (!room) { send(c, { t: 'err', msg: '先在房间里（创建或加入）' }); return; }
  const isHost = room.hostId === c.id;

  if (t === 'setPass') {
    if (!isHost) return;
    room.pass = String(m.pass || '').slice(0, 20);
    broadcastRoom(room, roomView(room));
    return;
  }

  if (t === 'setStack') {                   // 房主设置起始筹码（带入额）
    if (!isHost) return;
    const n = Math.max(100, Math.min(1000000, Math.round(Number(m.stack) || 0) || 3000));
    room.startStack = n;
    broadcastRoom(room, roomView(room));
    return;
  }
  if (t === 'setCfg') {                     // 房主设置牌桌类型 / 补后手
    if (!isHost) return;
    const c = m.cfg || {};
    const modes = ['cash', 'sng', 'mtt'];
    room.cfg = {
      mode: modes.includes(c.mode) ? c.mode : 'cash',
      sb: Math.max(1, Math.round(Number(c.sb) || 5)),
      bb: Math.max(1, Math.round(Number(c.bb) || 10)),
      ante: Math.max(0, Math.round(Number(c.ante) || 0)),
      maxRebuys: Math.max(0, Math.min(20, Math.round(Number(c.maxRebuys) || 0))),
      rebuyAmount: Math.max(0, Math.round(Number(c.rebuyAmount) || 0)),
      rebuyBelow: Math.max(0, Math.round(Number(c.rebuyBelow) || 0))
    };
    broadcastRoom(room, roomView(room));
    return;
  }

  if (t === 'close') {                      // 房主关房
    if (!isHost) return;
    broadcastRoom(room, { t: 'closed', msg: '房主关闭了房间' });
    rooms.delete(room.code);
    room.started = false;
    return;
  }

  if (t === 'lobby-req') { send(c, roomView(room)); return; }

  if (t === 'seat') {           // 房主设置座位：{seat, kind:'ai'|'empty', ai:'tag'}
    if (!isHost) return;
    const i = Number(m.seat);
    if (!(i > 0 && i < room.seats.length)) return;
    if (room.seats[i] && room.seats[i].kind === 'human') return;
    room.seats[i] = m.kind === 'ai' ? { kind: 'ai', name: String(m.name || '电脑').slice(0, 12), ai: String(m.ai || '') } : { kind: 'empty' };
    broadcastRoom(room, roomView(room));
    return;
  }
  if (t === 'resize') {         // 房主改人数
    if (!isHost) return;
    const n = Math.max(2, Math.min(9, Number(m.seats) || 6));
    const humans = room.seats.filter(s => s.kind === 'human');
    const ais = room.seats.filter(s => s.kind === 'ai');
    room.seats = [humans[0] || { kind: 'empty' }];
    let hi = 1;
    for (let i = 1; i < n; i++) {
      if (hi < humans.length) room.seats.push(humans[hi++]);
      else room.seats.push(ais[i - hi] && ais[i - hi].kind === 'ai' ? ais[i - hi] : { kind: 'empty' });
    }
    room.seats.forEach((s, i) => { if (s.kind === 'human' && s.id) { const cc = clients.get(s.id); if (cc) cc.seat = i; } });
    broadcastRoom(room, roomView(room));
    return;
  }
  if (t === 'start') {
    if (!isHost) return;
    const need = room.startStack || 3000;
    const poor = room.seats.filter(x => x.kind === 'human').map(x => {
      const u = userBySeat(x);
      return { name: x.name, chips: u ? (u.chips || 0) : null };
    }).filter(x => x.chips !== null && x.chips < need);
    if (poor.length) {
      send(c, { t: 'err', msg: `${poor.map(x => x.name).join('、')} 筹码不足（需 ${need}），无法开始游戏` });
      return;
    }
    room.started = true;
    broadcastRoom(room, roomView(room));
    return;
  }
  if (t === 'chat') {
    broadcastRoom(room, { t: 'chat', name: c.name, text: String(m.text || '').slice(0, 60), seat: c.seat });
    return;
  }
  if (t === 'state' || t === 'turn' || t === 'handEnd' || t === 'gameOver') {
    if (!isHost) return;
    if (m.to !== undefined && m.to !== null) {
      const target = [...room.clients.values()].find(x => x.seat === m.to);
      if (target) send(target, m);
    } else {
      broadcastRoom(room, m, c.id);
    }
    return;
  }
  if (t === 'action') {         // 客户端行动：转给房主
    const host = clients.get(room.hostId);
    if (host) send(host, { t: 'action', seat: c.seat, action: m.action });
    return;
  }
  if (t === 'leave') { cleanup(c); rooms.delete(room.code); }
}

(async () => {
  await loadDb();
  if (KV_ON) console.log('[kv] 持久化已开启（账号不会因实例重启丢失）');
  else console.log('[kv] 未配置云端存储：账号只存在本机 data/accounts.json（云平台重启实例会清空）');
})();

setInterval(() => { try { settleTick(); } catch (e) { console.log('[榜] 结算失败', e.message); } }, 30 * 1000);
setTimeout(() => { try { settleTick(); } catch (e) {} }, 3000);

server.listen(PORT, '0.0.0.0', () => {
  const nets = require('os').networkInterfaces();
  const ips = [];
  Object.values(nets).forEach(list => (list || []).forEach(n => { if (n.family === 'IPv4' && !n.internal) ips.push(n.address); }));
  console.log('德州扑克房间服务器已启动');
  console.log('  端口: ' + PORT);
  ips.forEach(ip => console.log('  同一 WiFi 访问: http://' + ip + ':' + PORT));
  console.log('  本机访问: http://127.0.0.1:' + PORT);
});
