#!/usr/bin/env node
/* GTO策略与AI训练 · 局域网房间服务器（Node 18+，零依赖）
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
const OFFLINE_TTL = 3 * 60 * 1000;  // 联机房：3 分钟没心跳即标记离线（座位保留，不踢出）
const HOST_GRACE = 10 * 60 * 1000;  // 房主掉线后保留房间等待重连的时长；超时房间关闭
const INVITE_TTL = 0;   // 0 = 邀请码永不过期（只用一次），见 inviteState()

// 线上版本元信息：旧版客户端据此提示更新；每次发版同步 version / url / notes
const APP_META = {
  version: '4.43',
  url: 'https://4mq93jkf6avq9.doubao.link/app/app_17mbw56yj7n',
  notes: [
    '「正装男士」形象下架，仍在使用的账号按性别回到默认形象',
    '快捷语音加了先后次序：有人在说话时其他人先等着，电脑和荷官不再打断玩家',
    '牌桌右上角常显剩余积分与剩余补码次数；座位上的手牌、筹码、位置与类型不再互相遮挡',
    '定级赛里电脑类型彻底隐藏，点击、弹幕与聊天都不再泄露'
  ]
};
let db = { users: {}, invites: {}, gifts: {} };

/* 异步批量落盘：内存 db 为唯一数据源，变更先标记 dirty，防抖合并成一次异步写入，
   避免每次注册/登录/结算都同步 writeFileSync 阻塞事件循环。 */
const SAVE_DEBOUNCE = 250;
let dbDirty = false, dbSaving = false, dbFlushTimer = 0;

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

/* 账号资产：新号与老号统一给 50000 积分；人气值靠收礼物增长 */
const CHIP_START = 50000;
/* 看广告领积分：每次看完发放的积分、每日上限、两次奖励间隔（视频时长） */
const AD_REWARD = 500;
const AD_DAILY_LIMIT = 3;
const AD_COOLDOWN_MS = 20 * 1000;
/* 打赏礼物（v4.38 重定价）：1,000 积分 = 1 人气这条换算全程不变，只把大额礼物的
   门槛压下来——原来火箭 200,000 是起始资金的 4 倍，等于没人送得起。
   现值：小心心 1,000 / 玫瑰 2,000 / 啤酒 5,000 / 蛋糕 12,000 / 跑车 30,000 /
   皇冠 60,000 / 火箭 120,000。小额三个不动（日常随手送），大额四个各降约 40%。 */
const GIFTS = {
  heart: { name: '小心心', icon: '❤️', cost: 1000, pop: 1 },
  rose: { name: '玫瑰', icon: '🌹', cost: 2000, pop: 2 },
  beer: { name: '啤酒', icon: '🍺', cost: 5000, pop: 5 },
  cake: { name: '蛋糕', icon: '🎂', cost: 12000, pop: 12 },
  car: { name: '跑车', icon: '🏎️', cost: 30000, pop: 30 },
  crown: { name: '皇冠', icon: '👑', cost: 60000, pop: 60 },
  rocket: { name: '火箭', icon: '🚀', cost: 120000, pop: 120 }
};
/* 商城：四类商品 —— 荷官 / 个人形象 / 道具 / 装饰。
   原则：只有样子，不碰牌局公平；荷官只是形象与声音换了人，发牌与判定完全一样。
   定价锚点（v4.38 重定价）：新号 50,000 积分；休闲玩家一天收入 ≈ 6,000–8,000
   （每日任务 3,800–7,800 + 连签 300–5,000 + 广告 1,500），重度玩家叠榜单 ≈ 15,000–40,000。
   于是：小装饰 = 半天收入（2,000–6,000）；音色 / 牌桌形象 / 普通荷官 = 1–2 天（5,000–12,000）；
   高级荷官 = 3–13 天（20,000–100,000，阶梯不封顶）。任何单品都不超过起始资金的 2 倍，
   新号第一天就能买得起第一件。 */
const SHOP_ITEMS = [
  /* --- 荷官：7-10 免费，1-6 收费；不选则每局随机 --- */
  { id: 'dl-ajie', slot: 'dealer', name: '荷官 阿杰', price: 8000, dealer: '阿杰', desc: '22 岁 · 男 · 年轻组嗓音' },
  { id: 'dl-xiaoyu', slot: 'dealer', name: '荷官 小雨', price: 10000, dealer: '小雨', desc: '25 岁 · 女 · 年轻组嗓音' },
  { id: 'dl-xiaotao', slot: 'dealer', name: '荷官 小桃', price: 12000, dealer: '小桃', desc: '19 岁 · 女 · 年轻组嗓音' },
  { id: 'dl-linqi', slot: 'dealer', name: '荷官 林琪', price: 9000, dealer: '林琪', desc: '30 岁 · 女 · 中年组嗓音' },
  { id: 'dl-chenmo', slot: 'dealer', name: '荷官 陈默', price: 7000, dealer: '陈默', desc: '32 岁 · 男 · 中年组嗓音' },
  { id: 'dl-laozhou', slot: 'dealer', name: '荷官 老周', price: 5000, dealer: '老周', desc: '42 岁 · 男 · 中年组嗓音' },
  { id: 'dl-afei', slot: 'dealer', name: '荷官 阿菲', price: 0, dealer: '阿菲', desc: '48 岁 · 女 · 年长组嗓音' },
  { id: 'dl-wangbo', slot: 'dealer', name: '荷官 王伯', price: 0, dealer: '王伯', desc: '55 岁 · 男 · 年长组嗓音' },
  { id: 'dl-suyi', slot: 'dealer', name: '荷官 苏姨', price: 0, dealer: '苏姨', desc: '58 岁 · 女 · 年长组嗓音' },
  { id: 'dl-heshu', slot: 'dealer', name: '荷官 何叔', price: 0, dealer: '何叔', desc: '60 岁 · 男 · 年长组嗓音' },
  /* --- 高级荷官：真人单独配音、八档谢语，定价明显高于普通荷官 --- */
  { id: 'dl-guyan', slot: 'dealer', tier: 'premium', name: '荷官 顾言', price: 20000, dealer: '顾言', desc: '28 岁 · 男 · 暖场型' },
  { id: 'dl-jiangye', slot: 'dealer', tier: 'premium', name: '荷官 江野', price: 26000, dealer: '江野', desc: '26 岁 · 男 · 痞帅' },
  { id: 'dl-yezhi', slot: 'dealer', tier: 'premium', name: '荷官 叶知', price: 32000, dealer: '叶知', desc: '24 岁 · 女 · 飒爽' },
  { id: 'dl-shenyan', slot: 'dealer', tier: 'premium', name: '荷官 沈砚', price: 40000, dealer: '沈砚', desc: '32 岁 · 男 · 管家型' },
  { id: 'dl-suli', slot: 'dealer', tier: 'premium', name: '荷官 苏黎', price: 48000, dealer: '苏黎', desc: '27 岁 · 女 · 妩媚' },
  { id: 'dl-wenning', slot: 'dealer', tier: 'premium', name: '荷官 温宁', price: 56000, dealer: '温宁', desc: '30 岁 · 女 · 干练' },
  { id: 'dl-bailu', slot: 'dealer', tier: 'premium', name: '荷官 白露', price: 66000, dealer: '白露', desc: '33 岁 · 女 · 古典' },
  { id: 'dl-lujiu', slot: 'dealer', tier: 'premium', name: '荷官 陆九', price: 76000, dealer: '陆九', desc: '35 岁 · 男 · 国风' },
  { id: 'dl-jibei', slot: 'dealer', tier: 'premium', name: '荷官 纪北', price: 88000, dealer: '纪北', desc: '29 岁 · 女 · 冷艳' },
  { id: 'dl-chengduo', slot: 'dealer', tier: 'premium', name: '荷官 程铎', price: 100000, dealer: '程铎', desc: '40 岁 · 男 · 老江湖' },
  /* --- 个人形象：经典男女免费，正装 / 礼服收费 --- */
  { id: 'st-m', slot: 'style', name: '默认男士形象', price: 0, pic: 'm', desc: '免费 · 白衬衫配墨绿马甲，新手默认' },
  { id: 'st-f', slot: 'style', name: '默认女士形象', price: 0, pic: 'f', desc: '免费 · 白衬衫配藏青马甲，新手默认' },
  { id: 'st-f2', slot: 'style', hidden: 1, name: '礼服女士', price: 12000, pic: 'f2', desc: '老版形象 · 晚礼服，已买的继续可用' },
  /* --- 牌桌形象（v4.33）：5 男 5 女，各自带一枚圆形小头像，头像与形象同一个人 --- */
  { id: 'st-pm1', slot: 'style', name: '霸总高玩', price: 8000, pic: 'pm1', desc: '男 · 马甲西裤配扑克牌，桌上最稳的那位' },
  { id: 'st-pm2', slot: 'style', name: '街头潮酷', price: 6000, pic: 'pm2', desc: '男 · 连帽卫衣配破洞牛仔，随手抛筹码' },
  { id: 'st-pm3', slot: 'style', name: '新中式雀神', price: 10000, pic: 'pm3', desc: '男 · 墨绿盘扣立领，一手里捏着翡翠筹码' },
  { id: 'st-pm4', slot: 'style', name: '雅痞老手', price: 7000, pic: 'pm4', desc: '男 · 宽松西装不系领带，老练又松弛' },
  { id: 'st-pm5', slot: 'style', name: '元气锦鲤', price: 5000, pic: 'pm5', desc: '男 · 红白棒球服，笑起来像刚摸到好牌' },
  { id: 'st-pf1', slot: 'style', name: '千金高玩', price: 8000, pic: 'pf1', desc: '女 · 酒红西装套裙，牌拿得比谁都稳' },
  { id: 'st-pf2', slot: 'style', name: '旗袍雀后', price: 10000, pic: 'pf2', desc: '女 · 墨绿金绣旗袍，慢条斯理收池' },
  { id: 'st-pf3', slot: 'style', name: '酷飒潮女', price: 6000, pic: 'pf3', desc: '女 · 马甲配皮手套，眼神比牌更凶' },
  { id: 'st-pf4', slot: 'style', name: '甜心锦鲤', price: 5000, pic: 'pf4', desc: '女 · 粉裙配小礼帽，运气好到让人怀疑' },
  { id: 'st-pf5', slot: 'style', name: '智囊分析师', price: 7000, pic: 'pf5', desc: '女 · 深蓝西装加眼镜，算得清每一手' },
  /* --- 玩家音色（v4.36）：5 男 5 女，各 12 句快捷语 + 全下喊话，默认男女各一把免费 --- */
  { id: 'vc-m1', slot: 'voice', name: '男声 · 标准', price: 0, sex: 'm', voice: 'm1', desc: '免费 · 中性清亮的男声，新手默认' },
  { id: 'vc-f1', slot: 'voice', name: '女声 · 标准', price: 0, sex: 'f', voice: 'f1', desc: '免费 · 自然柔和的女声，新手默认' },
  { id: 'vc-m2', slot: 'voice', name: '男声 · 少年', price: 6000, sex: 'm', voice: 'm2', desc: '男 · 二十出头，语速快、尾音上扬' },
  { id: 'vc-m3', slot: 'voice', name: '男声 · 低沉', price: 8000, sex: 'm', voice: 'm3', desc: '男 · 低沉厚实，话不多但压得住场' },
  { id: 'vc-m4', slot: 'voice', name: '男声 · 沙哑', price: 10000, sex: 'm', voice: 'm4', desc: '男 · 带点烟嗓，老江湖味道' },
  { id: 'vc-m5', slot: 'voice', name: '男声 · 硬气', price: 12000, sex: 'm', voice: 'm5', desc: '男 · 说话冲、有气势，适合全下' },
  { id: 'vc-f2', slot: 'voice', name: '女声 · 甜糯', price: 6000, sex: 'f', voice: 'f2', desc: '女 · 甜一点、软一点，听着舒服' },
  { id: 'vc-f3', slot: 'voice', name: '女声 · 温柔', price: 8000, sex: 'f', voice: 'f3', desc: '女 · 温温柔柔，不催不急' },
  { id: 'vc-f4', slot: 'voice', name: '女声 · 干练', price: 10000, sex: 'f', voice: 'f4', desc: '女 · 干净利落，节奏快' },
  { id: 'vc-f5', slot: 'voice', name: '女声 · 优雅', price: 12000, sex: 'f', voice: 'f5', desc: '女 · 成熟从容，语速慢半拍' },
  /* --- 道具：消耗品，买了进「我的道具」，用一次扣一次 --- */
  { id: 'it-cut', slot: 'item', name: '切牌卡', price: 1200, stack: true, weekly: 10, art: 'cut', desc: '有一张就能抢一次切牌，切一次扣 1 张' },
  { id: 'it-time', slot: 'item', name: '加时卡', price: 600, stack: true, weekly: 10, art: 'time', desc: '有一张就能加时 30 秒，加一次扣 1 张' },
  { id: 'it-ladder', slot: 'item', name: '定级赛次数卡', price: 5000, stack: true, art: 'ladder', desc: '定级 / 排位多补 1 次码，没有免费' },
  { id: 'it-rename', slot: 'item', name: '改名卡', price: 10000, stack: true, free1: true, art: 'rename', desc: '永久免费 1 张，之后 10,000 积分一张；改名后 30 天才能再改' },
  /* --- 装饰：牌背 / 桌布 --- */
  { id: 'cb-default', slot: 'cardBack', name: '经典蓝牌背', price: 0, desc: '默认牌背，人人都有' },
  { id: 'cb-gold', slot: 'cardBack', name: '暗金牌背', price: 2000, desc: '斜纹压金，开牌有牌面' },
  { id: 'cb-jade', slot: 'cardBack', name: '翡翠牌背', price: 3500, desc: '玉质绿纹，低调耐看' },
  { id: 'cb-crimson', slot: 'cardBack', name: '朱砂牌背', price: 6000, desc: '朱红细纹，桌上最显眼' },
  { id: 'felt-default', slot: 'felt', name: '翡翠绿桌布', price: 0, desc: '默认桌布' },
  { id: 'felt-midnight', slot: 'felt', name: '午夜蓝桌布', price: 3000, desc: '深蓝绒面，夜里更耐看' },
  { id: 'felt-clay', slot: 'felt', name: '赤陶桌布', price: 5000, desc: '砖红陶土色，暖光下最好看' }
];
/* dealer 槽位多一个「随机」：不选人就交给每局随机 */
/* 所有可用牌桌形象代码（头像与形象绑定，用同一个 key）。正装男士 m2 已下架：
   老账号的 pic 是 m2 时，normUser 会按性别自动回落到默认形象 */
const PIC_ALL = ['m', 'f', 'f2', 'pm1', 'pm2', 'pm3', 'pm4', 'pm5', 'pf1', 'pf2', 'pf3', 'pf4', 'pf5'];
/* 形象自带性别：改形象时性别跟着走，三者（头像 / 牌桌形象 / 性别）永远一致 */
function picGender(p) {
  const k = String(p || '');
  if (k.charAt(0) === 'p' && k.charAt(1) === 'm') return 'm';
  if (k.charAt(0) === 'p' && k.charAt(1) === 'f') return 'f';
  if (k === 'f' || k === 'f2') return 'f';
  return 'm';
}
const PIC_ITEM = { m: 'st-m', f: 'st-f', f2: 'st-f2', pm1: 'st-pm1', pm2: 'st-pm2', pm3: 'st-pm3', pm4: 'st-pm4', pm5: 'st-pm5', pf1: 'st-pf1', pf2: 'st-pf2', pf3: 'st-pf3', pf4: 'st-pf4', pf5: 'st-pf5' };
const SHOP_DEFAULT_EQUIP = { cardBack: 'cb-default', felt: 'felt-default', dealer: 'random', style: '' };
function shopItem(id) { return SHOP_ITEMS.find(x => x.id === String(id || '')) || null; }
/* 商城下发：老版形象（hidden）只给已经买过的人，新玩家不看到 */
function shopCatalog(u) {
  const own = shopOwned(u);
  return SHOP_ITEMS.filter(it => !it.hidden || own.indexOf(it.id) >= 0);
}
/* 已拥有：免费的非消耗品算人人都有 */
function shopOwned(u) {
  const own = Object.keys(u.shop || {});
  SHOP_ITEMS.forEach(it => { if (it.price === 0 && !it.stack && own.indexOf(it.id) < 0) own.push(it.id); });
  return own.filter(id => !!shopItem(id));
}
/* 每周免费购买额度：每种消耗品每周送几张，用掉就恢复原价（周键与排位赛同一套） */
function shopFreeLeft(u, nowMs) {
  const wk = shopWeekKey(nowMs || Date.now());
  u.free = (u.free && typeof u.free === 'object') ? u.free : {};
  if (u.free.wk !== wk) u.free = { wk: wk, used: {} };
  u.free.used = (u.free.used && typeof u.free.used === 'object') ? u.free.used : {};
  const out = {};
  SHOP_ITEMS.forEach(it => {
    if (!it.weekly) return;
    out[it.id] = Math.max(0, it.weekly - (u.free.used[it.id] || 0));
  });
  return out;
}
function shopTakeFree(u, id) {
  const left = shopFreeLeft(u)[id] || 0;
  if (left <= 0) return false;
  u.free.used[id] = (u.free.used[id] || 0) + 1;
  return true;
}
/* 消耗品库存 */
function shopItems(u) {
  u.items = (u.items && typeof u.items === 'object') ? u.items : {};
  const out = {};
  SHOP_ITEMS.forEach(it => { if (it.stack && u.items[it.id] > 0) out[it.id] = u.items[it.id]; });
  return out;
}
function shopEquip(u) {
  u.equip = u.equip || {};
  const out = {};
  const own = shopOwned(u);
  ['cardBack', 'felt'].forEach(slot => {
    const id = u.equip[slot];
    const it = shopItem(id);
    out[slot] = (it && it.slot === slot && own.indexOf(id) >= 0) ? id : SHOP_DEFAULT_EQUIP[slot];
  });
  /* 荷官：默认 random；选了某位就得先拥有 */
  const dl = u.equip.dealer;
  const dlt = shopItem(dl);
  out.dealer = (dlt && dlt.slot === 'dealer' && own.indexOf(dl) >= 0) ? dl : 'random';
  /* 形象：按性别给默认，买了更有面子的就穿 */
  const st = shopItem(u.equip.style);
  if (st && st.slot === 'style' && own.indexOf(st.id) >= 0) out.style = st.id;
  else out.style = ((u.gender === 'f') ? 'st-f' : 'st-m');
  /* 音色：默认按性别给免费那把；买过并装备了就穿自己的 */
  const vc = shopItem(u.equip.voice);
  if (vc && vc.slot === 'voice' && own.indexOf(vc.id) >= 0 && (!vc.sex || vc.sex === ((u.gender === 'f') ? 'f' : 'm'))) out.voice = vc.id;
  else out.voice = ((u.gender === 'f') ? 'vc-f1' : 'vc-m1');
  /* 随机池：空数组 = 全部荷官都参与随机 */
  const pool = Array.isArray(u.equip.randPool) ? u.equip.randPool : [];
  out.randPool = pool.filter(id => { const d = shopItem(id); return d && d.slot === 'dealer'; });
  return out;
}

/* 榜单奖励：每日 23:59 结算四个榜（段位榜 / 人气榜 / 积分榜 / 成就榜） */
/* ---------------- 榜单奖励 ----------------
   经济锚点：新号 50000 积分；常见带入 1000–5000；一场 10 手正常波动约 ±3000。
   v4.38 重定价：日榜是「每天结算」的，原来第 1 名 30,000 等于一天到手两三件装扮，
   商城价格就没意义了。改成第 1 名 12,000（≈ 认真打两天的任务收入）、第 2 名 8,000、
   第 3 名 5,000、第 4–10 名 2,500、第 11–50 名 600——是「额外奖励」，不是主要收入。
   四个榜都拿第一最多 43,200（段位 12,000 / 成就 14,400 / 人气 9,600 / 积分 7,200）。
   段位榜最值钱（纯技术），人气榜次之（要花积分送礼），积分榜最低（本身就有积分，避免滚雪球） */
const REWARD_BANDS = [
  { from: 1, to: 1, chips: 12000, label: '第 1 名' },
  { from: 2, to: 2, chips: 8000, label: '第 2 名' },
  { from: 3, to: 3, chips: 5000, label: '第 3 名' },
  { from: 4, to: 10, chips: 2500, label: '第 4–10 名' },
  { from: 11, to: 50, chips: 600, label: '第 11–50 名' }
];
const BOARD_FACTOR = { tier: 1, pop: 0.8, chips: 0.6, ach: 1.2 };
const BOARD_TITLE = { tier: '段位榜', pop: '人气榜', chips: '积分榜', ach: '成就榜' };

/* ---------------- 成就分（与前端 ACH_DEFS 同一套：按难易度计分，总分 670） ----------------
   易 10 / 中 20 / 难 30 / 极难 50。单项分值只用于算总分，不对玩家展示明细。 */
const ACH_POINTS = { '易': 10, '中': 20, '难': 30, '极难': 50 };
const ACH_TIER_OF = {
  h_pair: '易', h_two: '易', h_trips: '中', h_straight: '中', h_flush: '中',
  h_full: '难', h_quads: '难', h_sf: '难', h_royal: '极难',
  a_hand10: '易', a_hand100: '中', a_hand500: '难', a_hand1k: '极难',
  a_h1: '易', a_h10: '中', a_h50: '难',
  a_c1w: '易', a_c10w: '难', a_c100w: '极难',
  a_t_bz: '易', a_t_sy: '中', a_t_hj: '中', a_t_zs: '难', a_t_wz: '极难',
  a_p10: '易', a_p100: '中', a_p500: '难'
};
const ACH_MAX = Object.keys(ACH_TIER_OF).reduce((s, id) => s + ACH_POINTS[ACH_TIER_OF[id]], 0);
function achScore(u) {
  const un = (u && u.ach && u.ach.unlocked) || {};
  let s = 0;
  Object.keys(ACH_TIER_OF).forEach(id => { if (un[id]) s += ACH_POINTS[ACH_TIER_OF[id]]; });
  return s;
}
function rewardOf(rank, kind) {
  const b = REWARD_BANDS.find(x => rank >= x.from && rank <= x.to);
  if (!b) return 0;
  const f = BOARD_FACTOR[kind] != null ? BOARD_FACTOR[kind] : 1;
  return Math.round(b.chips * f / 100) * 100;
}
/* 给前端展示用的奖励表（按榜单类型算好实际积分） */
function rewardTable(kind) {
  return REWARD_BANDS.map(b => {
    const range = b.from === b.to ? `第 ${b.from} 名` : `第 ${b.from}–${b.to} 名`;
    const chips = rewardOf(b.from, kind);
    return { from: b.from, to: b.to, chips, range, label: range + ' ' + chips.toLocaleString() + ' 积分' };
  });
}
/* 段位周继承（参考英雄联盟软重置：掉约一个大段） */
const TIER_INHERIT = { '王者': 2400, '宗师': 2000, '大师': 2000, '钻石': 1700, '白金': 1400, '黄金': 1100, '白银': 800, '青铜': 600, '黑铁': 0 };

/* LoL 风格段位：9 个大段，每段 4 个小段（IV → I），王者不分小段 */
const TIERS = [
  { name: '王者', min: 3300, color: '#f0c674', icon: '👑' },
  { name: '宗师', min: 2800, color: '#ff8d86', icon: '⚜️' },
  { name: '大师', min: 2400, color: '#c58bff', icon: '🎖️' },
  { name: '钻石', min: 2000, color: '#7fd6ff', icon: '💎' },
  { name: '白金', min: 1700, color: '#9ef0bd', icon: '🔷' },
  { name: '黄金', min: 1400, color: '#f0d49d', icon: '🥇' },
  { name: '白银', min: 1100, color: '#cfd8dc', icon: '🥈' },
  { name: '青铜', min: 800, color: '#c89a6b', icon: '🥉' },
  { name: '黑铁', min: 0, color: '#9aa7b4', icon: '🪨' }
];
const DIVS = ['IV', 'III', 'II', 'I'];
function tierIndex(points) {
  const p = Math.max(0, Math.round(points || 0));
  for (let i = 0; i < TIERS.length; i++) if (p >= TIERS[i].min) return i;
  return TIERS.length - 1;
}
function tierOf(points) { return TIERS[tierIndex(points)]; }
/* 大段 + 小段 + 图标 + 升段距离（前后端同一套算法） */
function tierInfo(points) {
  const p = Math.max(0, Math.round(points || 0));
  const idx = tierIndex(p), t = TIERS[idx];
  const up = idx > 0 ? TIERS[idx - 1] : null;
  if (!up) {
    return { name: t.name, color: t.color, icon: t.icon, idx, min: t.min, points: p,
      div: 0, divLabel: '', label: t.icon + ' ' + t.name, next: null, nextNeed: 0, nextLabel: '' };
  }
  const span = up.min - t.min, step = span / 4;
  const div = Math.min(4, Math.max(1, 4 - Math.floor((p - t.min) / step)));
  const divLabel = DIVS[4 - div];
  const nextAt = Math.round(t.min + (5 - div) * step);
  const nextLabel = div > 1 ? (t.name + ' ' + DIVS[5 - div]) : (up.name + ' IV');
  return { name: t.name, color: t.color, icon: t.icon, idx, min: t.min, points: p,
    div, divLabel, label: t.icon + ' ' + t.name + ' ' + divLabel,
    next: { label: nextLabel, at: nextAt, color: div > 1 ? t.color : up.color },
    nextNeed: Math.max(0, nextAt - p), nextLabel };
}
/* 段位成长曲线：低段上分快、高段上分慢（同样的表现，白银加得多、大师加得少） */
function gainMult(points) {
  if (points < 1100) return 1.3;    // 黑铁 / 青铜
  if (points < 1400) return 1.2;    // 白银
  if (points < 1700) return 1.1;    // 黄金
  if (points < 2000) return 1.0;    // 白金
  if (points < 2400) return 0.85;   // 钻石
  if (points < 2800) return 0.7;    // 大师
  if (points < 3300) return 0.55;   // 宗师
  return 0.45;                      // 王者
}
function lossMult(points) {
  if (points < 1100) return 0.6;    // 新手保护
  if (points < 1400) return 0.8;
  if (points < 2000) return 1.0;
  if (points < 2400) return 1.05;
  if (points < 2800) return 1.1;
  return 1.15;
}
/* 周结算：每周软重置（本段位继承分 + 剩余进度折半），赛季初前 N 手积分加成 */
const WEEK_BOOST_HANDS = 10, WEEK_BOOST_MULT = 1.5;
function weekSettleUser(u, nowMs) {
  const wk = weekKeyOf(nowMs || Date.now());
  if (!u.weekKey) { u.weekKey = wk; u.boost = WEEK_BOOST_HANDS; return false; }
  if (u.weekKey === wk) return false;
  const old = u.points || 0;
  const t = tierOf(old).name;
  const floorP = typeof TIER_INHERIT[t] === 'number' ? TIER_INHERIT[t] : 0;
  const np = Math.round(floorP + Math.max(0, old - floorP) / 2);
  u.points = np; u.weekKey = wk; u.boost = WEEK_BOOST_HANDS;
  if (np !== old) pushNote(u, '周结算：' + t + ' ' + old + ' → ' + np + ' 分（' + tierInfo(np).label + '），本周前 ' + WEEK_BOOST_HANDS + ' 手积分 ×' + WEEK_BOOST_MULT);
  return true;
}
function normUser(u) {
  if (!u) return;
  // 性别 / 牌桌形象：老账号按性别给默认形象（m 男 / f 女），头像与形象是同一个人
  if (u.gender !== 'f') u.gender = u.gender === 'f' ? 'f' : 'm';
  if (PIC_ALL.indexOf(u.pic) < 0) u.pic = u.gender;
  if (PIC_ALL.indexOf(u.avatar) < 0) u.avatar = u.pic;   // 老账号的 emoji 头像换成形象小头像
  else u.avatar = u.pic;
  /* 正装男士已下架：装备栏里残留的 st-m2 跟着换成当前形象的默认那件，商城才不会显示一个已不存在的「使用中」 */
  if (u.equip && u.equip.style === 'st-m2') u.equip.style = PIC_ITEM[u.pic] || 'st-m';
  u.region = u.region || '其他';
  u.playMs = u.playMs || 0;
  u.hands = u.hands || 0;
  u.decisions = u.decisions || 0;
  u.lossSum = u.lossSum || 0;
  u.wonHands = u.wonHands || 0;
  u.actCall = u.actCall || 0;       // 累计跟注次数
  u.actFold = u.actFold || 0;       // 累计弃牌次数
  u.actBet = u.actBet || 0;         // 累计加注/下注次数（bet/raise/allin）
  u.showdown = u.showdown || 0;     // 累计摊牌次数
  u.showdownWon = u.showdownWon || 0; // 累计摊牌赢下次数
  /* v3.77 打法频率（跨设备/清缓存也在）：入池、翻前加注、3-Bet、C-Bet、弃给 C-Bet、翻后激进度、EV 损失、位置入池 */
  u.vpipN = u.vpipN || 0;
  u.pfrN = u.pfrN || 0;
  u.tbMake = u.tbMake || 0;
  u.tbOpp = u.tbOpp || 0;
  u.cbMake = u.cbMake || 0;
  u.cbOpp = u.cbOpp || 0;
  u.fcFold = u.fcFold || 0;
  u.fcOpp = u.fcOpp || 0;
  u.aggrBet = u.aggrBet || 0;
  u.aggrCall = u.aggrCall || 0;
  u.lossBB = u.lossBB || 0;
  u.freqN = u.freqN || 0;           // 有打法细项样本的手数（老数据没有细项，用来区分「0%」和「暂无数据」）
  u.posVpip = (u.posVpip && typeof u.posVpip === 'object') ? u.posVpip : {};
  u.points = typeof u.points === 'number' ? u.points : 1000;
  u.chips = typeof u.chips === 'number' ? u.chips : CHIP_START;
  u.table = typeof u.table === 'number' ? u.table : 0;   // 已经带到牌桌上的积分（离桌/刷新时自动退回）
  u.pop = u.pop || 0;              // 累计人气
  u.popDay = u.popDay || '';       // 人气归属日（历史字段，保留兼容）
  u.popToday = u.popToday || 0;    // 今日人气（历史字段，保留兼容）
  u.popWeek = u.popWeek || 0;      // 本周人气（人气榜口径，每周一 00:01 重置）
  u.notes = u.notes || [];         // 系统通知（榜单奖励等）
  u.ach = u.ach || { unlocked: {}, count: {} };   // 成就勋章：解锁集合 + 达成次数
  u.shop = (u.shop && typeof u.shop === 'object') ? u.shop : {};   // 商城已购装扮 {itemId:1}
  /* v4.29 道具改为「有卡就能用」：老账号一次性补 10 张切牌卡 + 10 张加时卡 + 1 张改名卡 */
  u.items = (u.items && typeof u.items === 'object') ? u.items : {};
  if (!u.itemsInit29) {
    u.items['it-cut'] = (u.items['it-cut'] || 0) + 10;
    u.items['it-time'] = (u.items['it-time'] || 0) + 10;
    if (!(u.items['it-rename'] > 0)) u.items['it-rename'] = 1;
    u.itemsInit29 = 1;
    u.renameGranted = 1;
  }
  u.equip = (u.equip && typeof u.equip === 'object') ? u.equip : {};  // 当前装备 {cardBack, felt}
  u.optOut = !!u.optOut;           // true = 不参与排行：不上榜、不拿榜单奖励
  u.anonymous = !!u.anonymous;     // true = 匿名：榜单显示匿名人，仍参与排行、仍拿奖励
  return u;
}
/* 广告奖励：按天重置计数，保留最近领取记录用于对账 */
function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || '';
}
function adState(u) {
  u.ad = u.ad || { day: dayKeyOf(Date.now()), count: 0, lastAt: 0, claims: [] };
  if (u.ad.day !== dayKeyOf(Date.now())) { u.ad.day = dayKeyOf(Date.now()); u.ad.count = 0; u.ad.lastAt = 0; }
  u.ad.claims = u.ad.claims || [];
  return u.ad;
}
/* 匿名展示名：匿名人 + 由账号派生的短编号，避免重名分不清；同一个人编号稳定 */
function anonNick(k) {  let h = 7;
  for (let i = 0; i < k.length; i++) h = ((h * 31 + k.charCodeAt(i)) | 0);
  return '匿名人 #' + Math.abs(h).toString(36).slice(0, 4).toUpperCase();
}
function publicUser(k, u) {
  normUser(u);
  weekSettleUser(u);
  const ti = tierInfo(u.points);
  return {
    user: k, nick: u.nick || k, avatar: u.avatar, region: u.region, gender: u.gender || 'm', pic: u.pic || u.gender || 'm', avc: u.avc || '',
    playMs: u.playMs, hands: u.hands, decisions: u.decisions, wonHands: u.wonHands,
    actCall: u.actCall, actFold: u.actFold, actBet: u.actBet, showdown: u.showdown, showdownWon: u.showdownWon,
    vpipN: u.vpipN, pfrN: u.pfrN, tbMake: u.tbMake, tbOpp: u.tbOpp,
    cbMake: u.cbMake, cbOpp: u.cbOpp, fcFold: u.fcFold, fcOpp: u.fcOpp,
    aggrBet: u.aggrBet, aggrCall: u.aggrCall, lossBB: u.lossBB, freqN: u.freqN, posVpip: u.posVpip,
    lossSum: u.lossSum, avgLoss: u.decisions ? Math.round(u.lossSum / u.decisions * 10) / 10 : 0,
    points: u.points, tier: ti.name, tierLabel: ti.label, tierIcon: ti.icon, div: ti.div, divLabel: ti.divLabel,
    nextLabel: ti.nextLabel, nextNeed: ti.nextNeed, color: ti.color, online: false,
    boost: u.boost || 0,
    chips: u.chips, popularity: u.pop || 0, popToday: u.popToday || 0, popWeek: u.popWeek || 0,
    tips: u.tips || 0, tipsBy: u.tipsBy || {}, handsBy: u.handsBy || {},
    optOut: u.optOut, anonymous: u.anonymous,
    shop: { owned: shopOwned(u), equip: shopEquip(u), bag: shopItems(u) },
    ach: u.ach, achScore: achScore(u), achMax: ACH_MAX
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
/* 商城免费额度按自然周，每周一 00:01 重置：整体推迟一分钟再取周键 */
function shopWeekKey(ts) { return weekKeyOf(ts - 60000); }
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
/* ---------------- 每日任务 ----------------
   奖励锚点对齐榜单：日榜第 1 名 30,000、第 4–10 名 6,000、第 11–50 名 1,500。
   单任务 800–8,000 之间，全部做完约 4 万，和「认真打一天 + 拿个榜一」同量级。 */
const TASK_DEFS = [
  { id: 'hands_10', name: '打满 10 手', desc: '任意模式完成 10 手牌', kind: 'hands', target: 10, chips: 800 },
  { id: 'hands_30', name: '打满 30 手', desc: '任意模式完成 30 手牌', kind: 'hands', target: 30, chips: 2000 },
  { id: 'hands_60', name: '打满 60 手', desc: '任意模式完成 60 手牌', kind: 'hands', target: 60, chips: 4000 },
  { id: 'pair_5', name: '凑出 5 次「一对」', desc: '摊牌时你的成牌是一对', kind: 'type', cat: 1, target: 5, chips: 1000 },
  { id: 'straight_2', name: '凑出 2 次「顺子」', desc: '摊牌时你的成牌是顺子', kind: 'type', cat: 4, target: 2, chips: 3000 },
  { id: 'flush_2', name: '凑出 2 次「同花」', desc: '摊牌时你的成牌是同花', kind: 'type', cat: 5, target: 2, chips: 3000 },
  { id: 'full_1', name: '凑出 1 次「葫芦」', desc: '摊牌时你的成牌是葫芦', kind: 'type', cat: 6, target: 1, chips: 4000 },
  { id: 'quads_1', name: '凑出 1 次「四条」', desc: '摊牌时你的成牌是四条', kind: 'type', cat: 7, target: 1, chips: 6000 },
  { id: 'sf_1', name: '凑出 1 次「同花顺」', desc: '含皇家同花顺，摊牌时成牌为同花顺', kind: 'type', cat: 8, target: 1, chips: 8000 },
  { id: 'tour_1', name: '锦标赛拿第 1 名', desc: 'SNG / MTT 锦标赛最后站着的是你', kind: 'tour', target: 1, chips: 8000 }
];
/* 每天一个计数桶：手数 / 获胜手数 / 各牌型次数 / 锦标赛冠军数 */
function dayBucket(u) {
  const k = dayKeyOf(Date.now());
  if (!u.day || u.day.k !== k) u.day = { k, hands: 0, wins: 0, types: {}, tour: 0 };
  if (!u.day.types) u.day.types = {};
  return u.day;
}
/* ---------------- 连续登录领积分 ----------------
   7 天一个循环：300/600/1000/1500/2200/3000/5000；第 2 轮起每轮 +20%（封顶 1.6 倍），
   断一天回到第 1 天。奖励只进账户积分，不影响排位分。 */
const STREAK_BASE = [300, 600, 1000, 1500, 2200, 3000, 5000];
function prevDayKey(dayKey) {
  const t = Date.parse(dayKey + 'T00:00:00Z');
  return new Date(t - 86400000).toISOString().slice(0, 10);
}
function streakState(u) {
  const k = dayKeyOf(Date.now());
  if (!u.streak || typeof u.streak !== 'object') u.streak = { last: '', n: 0, claimDay: '' };
  const st = u.streak;
  if (st.last !== k) {
    if (st.last === prevDayKey(k)) st.n = (st.n || 0) + 1;
    else st.n = 1;
    st.last = k;
  }
  if (!st.n || st.n < 1) st.n = 1;
  const idx = ((st.n - 1) % 7);
  const round = Math.floor((st.n - 1) / 7);
  const mult = 1 + Math.min(0.6, round * 0.2);
  const reward = Math.round(STREAK_BASE[idx] * mult / 50) * 50;
  return { n: st.n, day: idx + 1, round: round + 1, reward, claimed: st.claimDay === k, chips: u.chips || 0 };
}
function taskProgress(u, def) {
  const d = dayBucket(u);
  if (def.kind === 'hands') return d.hands || 0;
  if (def.kind === 'wins') return d.wins || 0;
  if (def.kind === 'tour') return d.tour || 0;
  if (def.kind === 'type') return (d.types && d.types[def.cat]) || 0;
  return 0;
}
function taskList(u) {
  const d = dayBucket(u);
  const cl = (u.taskClaim && u.taskClaim.k === d.k) ? u.taskClaim.ids || [] : [];
  return TASK_DEFS.map(def => {
    const n = Math.min(def.target, taskProgress(u, def));
    return { id: def.id, name: def.name, desc: def.desc, target: def.target, n,
      chips: def.chips, claimed: cl.includes(def.id), ready: n >= def.target && !cl.includes(def.id) };
  });
}

/* 按某个指标排名并发积分奖励（同一人同一天某个榜只发一次） */
function settleBoard(kind, title, list) {
  list = list.filter(x => x && x.value > 0 && !db.users[x.k]?.optOut).sort((a, b) => b.value - a.value).slice(0, 50);
  let paid = 0, top = [], paidCount = 0;
  list.forEach((row, i) => {
    const rank = i + 1, reward = rewardOf(rank, kind);
    const u = db.users[row.k]; if (!u) return;
    normUser(u);
    const display = u.anonymous ? anonNick(row.k) : (u.nick || row.k);
    if (reward > 0) { u.chips = (u.chips || 0) + reward; paid += reward; paidCount++; }
    if (rank <= 3) top.push(`${rank}.${display}${reward ? ' +' + reward.toLocaleString() : ''}`);
    pushNote(u, reward > 0 ? `${title} 第 ${rank} 名，奖励 ${reward.toLocaleString()} 积分` : `${title} 第 ${rank} 名，本轮未获奖（前 50 名内有奖励）`);
  });
  console.log('[榜] ' + title + ' 结算 ' + list.length + ' 人，' + paidCount + ' 人获奖，发出积分 ' + paid + (top.length ? '（' + top.join(' / ') + '）' : ''));
  return { rows: list.length, paidCount, paid, top };
}
/* 三个榜一起结（每天 23:59 一次） */
function settleAllBoards(dayKey) {
  db.settle = db.settle || {};
  if (db.settle.day === dayKey) return db.settle.last;
  const keys = Object.keys(db.users);
  db.settle.day = dayKey;
  const stat = {};
  ['pop', 'tier', 'chips', 'ach'].forEach(kind => {
    const val = k => kind === 'pop' ? (db.users[k].popWeek || 0) : kind === 'chips' ? (db.users[k].chips || 0)
      : kind === 'ach' ? achScore(db.users[k]) : (db.users[k].points || 0);
    stat[kind] = settleBoard(kind, BOARD_TITLE[kind], keys.map(k => ({ k, value: val(k) })));
  });
  db.settle.last = { day: dayKey, at: Date.now(), stat };
  console.log('[榜] ' + dayKey + ' 四榜结算完成');
  saveDb();
  return db.settle.last;
}
/* 每日 23:59 结算四榜；周一 00:01 段位继承 + 人气榜重置 */
function settleTick(nowOverride) {
  // nowOverride 仅供 /api/admin/tick 测试「23:59 日结」「周一 00:01 继承」这两条时间分支
  const now = nowOverride || Date.now();
  const day = dayKeyOf(now), week = weekKeyOf(now), p = hkParts(now);
  db.settle = db.settle || {};
  const mins = p.h * 60 + p.mi;
  const dayKeyPrev = dayKeyOf(now - 86400000);
  // 每天 23:59 结算四榜（同一天只结一次）
  if (mins >= 23 * 60 + 59 && db.settle.day !== day) {
    settleAllBoards(day);
  } else if (db.settle.day && db.settle.day !== day && db.settle.day !== dayKeyPrev) {
    // 23:59 那一刻服务器刚好重启/挂机没结到，等它下次醒着时补结昨天那一轮
    settleAllBoards(dayKeyPrev);
  }
  // 周一 00:01 周结算：段位继承（软重置 + 新赛季加速）+ 人气榜清零重置
  if (p.dow === 1 && p.h === 0 && p.mi >= 1 && db.settle.week !== week) {
    db.settle.week = week;
    Object.keys(db.users).forEach(k => {
      const u = db.users[k];
      weekSettleUser(u, now);
      u.popWeek = 0;
    });
    saveDb();
  }
}
const GIFT_LIST = Object.keys(GIFTS).map(id => ({ id, ...GIFTS[id] }));

function sha(str) { return crypto.createHash('sha256').update(String(str)).digest('hex'); }
function pwHash(pw, salt) { return sha(salt + ':' + pw); }
function newSalt() { return crypto.randomBytes(8).toString('hex'); }

/* ---------- 密码找回：仅管理员可查看，落库为 AES-256-GCM 密文 ----------
   密钥优先取环境变量 PK_PW_SECRET，否则用库里持久化的 db.secret（重启不变）。
   老账号在成功登录时自动补写密文，所以只要玩家登录过一次就能看到。 */
function pwKey() {
  if (process.env.PK_PW_SECRET) return crypto.createHash('sha256').update(String(process.env.PK_PW_SECRET)).digest();
  if (!db.secret) { db.secret = crypto.randomBytes(32).toString('hex'); saveDb(); }
  return Buffer.from(String(db.secret).slice(0, 64), 'hex');
}
function pwSeal(pw) {
  try {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', pwKey(), iv);
    const ct = Buffer.concat([c.update(String(pw), 'utf8'), c.final()]);
    return 'v1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  } catch (e) { return ''; }
}
function pwOpen(enc) {
  try {
    if (!enc || String(enc).slice(0, 3) !== 'v1:') return '';
    const buf = Buffer.from(String(enc).slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', pwKey(), buf.slice(0, 12));
    d.setAuthTag(buf.slice(12, 28));
    return Buffer.concat([d.update(buf.slice(28)), d.final()]).toString('utf8');
  } catch (e) { return ''; }
}

function saveDb() {
  kvSave();
  // 兼容开关：PK_SYNC_SAVE=1 时退回旧的同步写盘（仅用于压测对比，不推荐）
  if (process.env.PK_SYNC_SAVE === '1') {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 1));
      fs.renameSync(DB_FILE + '.tmp', DB_FILE);
    } catch (e) { console.log('[db] 写入失败', e.message); }
    return;
  }
  dbDirty = true;
  if (dbFlushTimer) return;
  dbFlushTimer = setTimeout(() => { dbFlushTimer = 0; flushDb(); }, SAVE_DEBOUNCE);
}

async function flushDb() {
  if (dbSaving || !dbDirty) return;
  dbSaving = true;
  dbDirty = false;
  let snapshot = '';
  try {
    // 先同步序列化出快照（单线程内一致），再异步写文件，避免写盘期间被并发改动
    snapshot = JSON.stringify(db, null, 1);
    await fs.promises.mkdir(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    await fs.promises.writeFile(tmp, snapshot);
    await fs.promises.rename(tmp, DB_FILE);
  } catch (e) {
    console.log('[db] 写入失败', e.message);
    dbDirty = true;
  }
  dbSaving = false;
  // 写入期间又有新变更：再排一次合并写入
  if (dbDirty && !dbFlushTimer) dbFlushTimer = setTimeout(() => { dbFlushTimer = 0; flushDb(); }, SAVE_DEBOUNCE);
}

/* 退出前兜底：把尚未落盘的数据同步写一次，避免丢号 */
function flushDbSync() {
  if (!dbDirty) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 1));
    fs.renameSync(DB_FILE + '.tmp', DB_FILE);
    dbDirty = false;
  } catch (e) { console.log('[db] 写入失败', e.message); }
}
async function loadDb() {
  try { const o = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); if (o && o.users) db = o; } catch (e) {}
  const remote = await kvLoad();
  if (remote && remote.users && Object.keys(remote.users).length) { db = remote; console.log('[kv] 已从云端 KV 载入 ' + Object.keys(db.users).length + ' 个账号'); }
  if (!db.users) db.users = {};
  if (!db.invites) db.invites = {};
  if (!db.gifts) db.gifts = {};
  if (!db.users.admin) {
    const salt = newSalt();
    db.users.admin = { nick: 'admin', role: 'admin', salt, pw: pwHash('Lwq30885', salt), pwEnc: pwSeal('Lwq30885'), created: Date.now(), lastLogin: 0 };
    saveDb();
    console.log('[db] 已创建管理员账号 admin / Lwq30885（请登录后尽快改密码）');
  }
}
const sessions = new Map();   // token -> {user, at, hb}
function sessOnline(s) { return s && (Date.now() - s.hb) < ONLINE_TTL; }
function sessionsOf(user) { const out = []; sessions.forEach(s => { if (s.user === user) out.push(s); }); return out; }
// 取有效会话：过期的顺手清掉，返回 null（前端据此要求重新登录）
function validSession(t) {
  if (!t) return null;
  const s = sessions.get(t);
  if (!s) return null;
  if (!sessOnline(s)) { sessions.delete(t); return null; }
  return s;
}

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
  // 邀请码不设时间限制：只判断是否已被使用（老数据里的 exp 字段忽略）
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
  req.on('data', d => { buf += d; if (buf.length > 65536) req.destroy(); });
  req.on('end', () => { try { cb(JSON.parse(buf || '{}')); } catch (e) { cb({}); } });
}
function adminByToken(t) {
  const s = validSession(t);
  if (!s) return null;
  const u = db.users[s.user];
  if (!u || u.role !== 'admin') return null;
  return u;
}

/* ---------------- 玩家端报错日志（登录后自动上报，管理员后台可看） ---------------- */
const ERRLOG_RATE = new Map();          // user -> { n, at }
function errlogDir() { return path.join(DATA_DIR, 'errlogs'); }
function errlogDay(ts) {
  const d = new Date(ts + 8 * 3600 * 1000);   // 统一按北京时间分天
  return d.toISOString().slice(0, 10);
}
function errlogAppend(rec) {
  try {
    const dir = errlogDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, errlogDay(rec.ts) + '.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
    return true;
  } catch (e) { return false; }
}
function errlogRead(days) {
  const out = [];
  try {
    const dir = errlogDir();
    if (!fs.existsSync(dir)) return out;
    const files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-Math.max(1, Math.min(30, days || 7)));
    files.forEach(f => {
      const raw = fs.readFileSync(path.join(dir, f), 'utf8');
      raw.split('\n').forEach(line => {
        if (!line.trim()) return;
        try { out.push(JSON.parse(line)); } catch (e) {}
      });
    });
  } catch (e) {}
  return out;
}
function errlogGroups(days) {
  const rows = errlogRead(days);
  const map = new Map();
  rows.forEach(r => {
    const msg = String(r.msg || '').slice(0, 300);
    const key = (r.kind || 'js') + '|' + msg.replace(/\d+/g, '#').slice(0, 120);
    let g = map.get(key);
    if (!g) { g = { key, kind: r.kind || 'js', msg, count: 0, users: [], first: r.ts, last: r.ts, vers: [], sample: String(r.stk || r.ctx || '').slice(0, 400) }; map.set(key, g); }
    g.count += 1;
    if (r.user && !g.users.includes(r.user)) g.users.push(r.user);
    if (r.ts < g.first) g.first = r.ts;
    if (r.ts > g.last) { g.last = r.ts; if (r.stk) g.sample = String(r.stk).slice(0, 400); }
    if (r.v && !g.vers.includes(r.v)) g.vers.push(r.v);
  });
  return [...map.values()].sort((a, b) => b.last - a.last);
}

function handleApi(req, res, url, query) {
  if (req.method === 'OPTIONS') { json(res, 200, {}); return; }   // 预检：必须带 CORS 头，而且 204 不能带 body
  if (url === '/api/ping') { json(res, 200, { ok: true, server: 'poker', time: Date.now() }); return; }
  if (url === '/api/version') { json(res, 200, { ok: true, version: APP_META.version, url: APP_META.url, notes: APP_META.notes }); return; }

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
      const gender = b.gender === 'f' ? 'f' : 'm';
      const pic = PIC_ALL.indexOf(b.pic) >= 0 ? b.pic : gender;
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
      const salt = newSalt();
      db.users[user] = {
        nick, role: 'player', salt, pw: pwHash(pass, salt), pwEnc: pwSeal(pass), created: now, lastLogin: 0, invite: code,
        avatar: pic, region, gender, pic, playMs: 0, hands: 0, decisions: 0, lossSum: 0, wonHands: 0,
        actCall: 0, actFold: 0, actBet: 0, showdown: 0, showdownWon: 0, points: 1000,
        weekKey: weekKeyOf(now), boost: WEEK_BOOST_HANDS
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
      // 已登录且没登出 → 普通账号拒绝重复登录；管理员允许直接重新登录（顶替旧会话）
      const live = sessionsOf(user).filter(s => sessOnline(s));
      if (live.length && u.role !== 'admin') {
        return json(res, 200, { ok: false, code: 'DUP', err: '该账号已在别处登录且未登出，请先在那边退出，或 3 分钟后再试' });
      }
      live.forEach(s => sessions.delete(s.token));
      const token = crypto.randomBytes(16).toString('hex');
      sessions.set(token, { user, at: now, hb: now, token });
      u.lastLogin = now;
      u.lastSeen = now;
      if (!u.pwEnc) u.pwEnc = pwSeal(pass);   // 老账号首次登录后即可被管理员查看
      saveDb();
      return json(res, 200, { ok: true, token, user, nick: u.nick || user, role: u.role || 'player' });
    }

    if (url === '/api/heartbeat') {
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      if (u) { u.playMs = (u.playMs || 0) + Math.min(now - s.hb, 5 * 60 * 1000); u.lastSeen = now; }
      s.hb = now;
      return json(res, 200, { ok: true, user: s.user, nick: u.nick || s.user, role: u.role || 'player', avatar: u.avatar, region: u.region, gender: u.gender || 'm', pic: u.pic || u.gender || 'm',
        points: u.points, chips: u.chips, table: u.table || 0, popularity: u.pop || 0, tips: u.tips || 0, tipsBy: u.tipsBy || {}, handsBy: u.handsBy || {}, popToday: u.popToday || 0, notesCount: (u.notes || []).length, tier: tierOf(u.points).name, color: tierOf(u.points).color });
    }

    if (url === '/api/logout') {
      if (t) sessions.delete(t);
      return json(res, 200, { ok: true });
    }

    if (url === '/api/changePass') {
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = db.users[s.user];
      if (!u) return json(res, 200, { ok: false, err: '账号不存在' });
      const oldPass = String(b.oldPass || '');
      const newPass = String(b.newPass || '');
      if (u.pw !== pwHash(oldPass, u.salt)) return json(res, 200, { ok: false, err: '当前密码不正确' });
      if (newPass.length < 8 || newPass.length > 20) return json(res, 200, { ok: false, err: '新密码要 8–20 位' });
      if (!/[A-Za-z]/.test(newPass) || !/[0-9]/.test(newPass)) return json(res, 200, { ok: false, err: '新密码必须同时包含字母和数字' });
      u.salt = newSalt(); u.pw = pwHash(newPass, u.salt); u.pwEnc = pwSeal(newPass);
      saveDb();
      return json(res, 200, { ok: true });
    }

    if (url === '/api/profile') {                 // 修改性别与 2D 立绘
      const s3 = validSession(t);
      if (!s3) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s3.user]);
      let touched = false, nickChanged = false;
      if (b.gender === 'm' || b.gender === 'f') { u.gender = b.gender; touched = true; }
      if (PIC_ALL.indexOf(b.pic) >= 0) {
        const picItem = PIC_ITEM[b.pic];
        if (shopOwned(u).indexOf(picItem) >= 0) {
          u.pic = b.pic; u.avatar = b.pic; touched = true;
          u.equip = u.equip || {}; u.equip.style = picItem;   // 设置页手动换形象，商城里的「使用中」跟着变
          /* 只换形象、没指定性别时，性别按这套形象走（头像 / 形象 / 性别三者联动） */
          if (b.gender !== 'm' && b.gender !== 'f') u.gender = picGender(b.pic);
        }
        else return json(res, 200, { ok: false, err: '这个形象还没解锁' });
      }
      if (b.nick != null) {                       // 改名：要有一张改名卡，且 30 天只能改一次
        const nn = String(b.nick || '').trim();
        if (nn.length < 2 || nn.length > 10) return json(res, 200, { ok: false, err: '昵称要 2~10 个字' });
        if (nn === (u.nick || s3.user)) return json(res, 200, { ok: false, err: '跟现在一样，换个别的' });
        if (!u.renameGranted && !(u.items && u.items['it-rename'] > 0)) return json(res, 200, { ok: false, err: '还没有改名卡，先去商城领' });
        const gap = 30 * 24 * 3600 * 1000;
        if (u.renameAt && Date.now() - u.renameAt < gap) {
          const days = Math.max(1, Math.ceil((gap - (Date.now() - u.renameAt)) / 86400000));
          return json(res, 200, { ok: false, err: `改名卡 30 天只能用一次，还要等 ${days} 天` });
        }
        u.nick = nn;
        u.renameAt = Date.now();   // 改名卡是「永久持有」，不扣卡，靠 30 天冷却限次
        nickChanged = true;
        touched = true;
      }
      if (!touched) return json(res, 200, { ok: false, err: '没有要修改的内容' });
      u.avc = '';    // 换了形象/性别：手截的小头像作废，回到这套形象自带的头像
      if (b.gender === 'm' || b.gender === 'f') {
        // 只改性别、没单独指定形象时，形象跟着性别走（礼服女 f2 是付费老形象，保留）
        if (u.pic !== 'f2' && u.pic !== u.gender) u.pic = u.gender;
        u.avatar = u.pic;
      } else {
        u.avatar = u.pic;
      }
      saveDb();
      return json(res, 200, { ok: true, gender: u.gender, pic: u.pic, avc: u.avc || '',
        nick: nickChanged ? u.nick : undefined, bag: shopItems(u), free: shopFreeLeft(u),
        renameAt: u.renameAt || 0 });
    }

    if (url === '/api/admin/players') {
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const liveSet = new Set(); sessions.forEach(x => { if (sessOnline(x)) liveSet.add(x.user); });
      const list = Object.keys(db.users).map(k => {
        const u = db.users[k];
        const pub = publicUser(k, u);
        pub.role = u.role || 'player';
        pub.table = u.table || 0;
        pub.online = liveSet.has(k);
        pub.created = u.created || 0;
        pub.lastLogin = u.lastLogin || 0;
        pub.lastSeen = u.lastSeen || u.lastLogin || 0;
        pub.invite = u.invite || '';
        pub.devices = sessionsOf(k).filter(x => sessOnline(x)).length;
        pub.hasPw = !!u.pwEnc;
        return pub;
      }).sort((a, b2) => (b2.lastLogin || b2.created) - (a.lastLogin || a.created));
      return json(res, 200, { ok: true, list, online: list.filter(x => x.online).length });
    }

    if (url === '/api/admin/revealPw') {        // 管理员查看单个玩家密码（按需解密，不进列表）
      const adm = adminByToken(t);
      if (!adm) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const target = String(b.user || '').trim();
      const u = db.users[target];
      if (!u) return json(res, 200, { ok: false, err: '找不到该玩家' });
      const pw = pwOpen(u.pwEnc);
      if (!pw) return json(res, 200, { ok: false, err: '该账号还没有可查看的密码记录，让本人重新登录一次即可' });
      return json(res, 200, { ok: true, user: target, nick: u.nick || target, pw });
    }

    if (url === '/api/admin/resetPw') {         // 老账号没有可逆密码时的兜底：管理员重置成一个新密码并直接显示
      const adm = adminByToken(t);
      if (!adm) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const target = String(b.user || '').trim();
      const u = db.users[target];
      if (!u) return json(res, 200, { ok: false, err: '找不到该玩家' });
      let np = String(b.pw || '').trim();
      if (!np) {
        const L = 'abcdefghijkmnpqrstuvwxyz', D = '23456789';
        const rnd = n => crypto.randomBytes(n);
        let a = '', d = '';
        for (const c of rnd(2)) a += L[c % L.length];
        for (const c of rnd(6)) d += D[c % D.length];
        np = 'Pk' + d + a;                       // 形如 Pk482913qx，好念也好抄
      }
      if (np.length < 8 || np.length > 20) return json(res, 200, { ok: false, err: '新密码要 8–20 位' });
      if (!/[A-Za-z]/.test(np) || !/[0-9]/.test(np)) return json(res, 200, { ok: false, err: '新密码必须同时包含字母和数字' });
      u.salt = newSalt(); u.pw = pwHash(np, u.salt); u.pwEnc = pwSeal(np);
      saveDb();
      return json(res, 200, { ok: true, user: target, nick: u.nick || target, pw: np });
    }

    if (url === '/api/admin/chips') {            // 管理员给指定玩家增减积分，实时写入账户
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const target = String(b.user || '').trim();
      const u = db.users[target];
      if (!u) return json(res, 200, { ok: false, err: '找不到该玩家' });
      let amount = Math.round(Number(b.amount) || 0);
      if (!amount) return json(res, 200, { ok: false, err: '金额不能为 0' });
      amount = Math.max(-100000000, Math.min(100000000, amount));
      normUser(u);
      u.chips = Math.max(0, (u.chips || 0) + amount);
      saveDb();
      return json(res, 200, { ok: true, user: target, nick: u.nick || target, amount, chips: u.chips, table: u.table || 0 });
    }

    if (url === '/api/errlog') {                    // 玩家端异常上报（自动、轻量、限流）
      const s2 = validSession(t);
      if (!s2) return json(res, 200, { ok: false, err: '会话已失效' });
      const user = s2.user;
      const now2 = Date.now();
      let r = ERRLOG_RATE.get(user);
      if (!r || now2 - r.at > 3600 * 1000) { r = { n: 0, at: now2 }; ERRLOG_RATE.set(user, r); }
      if (r.n >= 40) return json(res, 200, { ok: true, got: 0, throttled: true });
      const items = Array.isArray(b.items) ? b.items.slice(0, 8) : [];
      let got = 0;
      items.forEach(it => {
        const msg = String((it && it.msg) || '').slice(0, 300);
        if (!msg) return;
        errlogAppend({
          ts: now2, user, nick: String(s2.nick || user).slice(0, 20),
          v: String(b.v || '').slice(0, 16), kind: String(it.kind || 'js').slice(0, 12),
          msg, stk: String(it.stk || '').slice(0, 1200), ctx: String(it.ctx || '').slice(0, 600),
          vw: String(b.vw || '').slice(0, 24), ua: String(b.ua || '').slice(0, 120)
        });
        got += 1;
      });
      r.n += 1;
      return json(res, 200, { ok: true, got });
    }

    if (url === '/api/admin/errlogs') {            // 管理员：按错误归类查看
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const days = Math.max(1, Math.min(30, Math.round(Number(b.days) || 7)));
      const groups = errlogGroups(days);
      return json(res, 200, { ok: true, days, total: groups.reduce((n, g) => n + g.count, 0), groups: groups.slice(0, 200) });
    }

    if (url === '/api/admin/errlogsClear') {       // 管理员：清掉已处理的日志
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      try {
        const dir = errlogDir();
        if (fs.existsSync(dir)) fs.readdirSync(dir).filter(f => /\.jsonl$/.test(f)).forEach(f => fs.unlinkSync(path.join(dir, f)));
        return json(res, 200, { ok: true });
      } catch (e) { return json(res, 200, { ok: false, err: '清理失败' }); }
    }

    if (url === '/api/admin/chipsBatch') {      // 管理员批量给勾选玩家增减积分
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const users = Array.isArray(b.users) ? b.users.map(x => String(x || '').trim()).filter(Boolean) : [];
      let amount = Math.round(Number(b.amount) || 0);
      if (!amount) return json(res, 200, { ok: false, err: '金额不能为 0' });
      amount = Math.max(-100000000, Math.min(100000000, amount));
      const applied = [], chips = {};
      users.forEach(target => {
        const u = db.users[target];
        if (!u || u.role === 'admin') return;
        normUser(u);
        u.chips = Math.max(0, (u.chips || 0) + amount);
        chips[target] = u.chips;
        applied.push(target);
      });
      saveDb();
      return json(res, 200, { ok: true, applied, count: applied.length, amount, chips });
    }

    if (url === '/api/admin/invite') {
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const n = Math.max(1, Math.min(100, Math.round(Number(b.count) || 1)));
      const made = [];
      for (let i = 0; i < n; i++) {
        let c = genCode();
        while (db.invites[c]) c = genCode();
        db.invites[c] = { created: now, exp: 0, used: false, by: (adminByToken(t) || {}).nick || '' };   // exp:0 = 永久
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
        return { code: c, created: iv.created, exp: 0, used: !!iv.used, usedBy: iv.usedBy || '', usedAt: iv.usedAt || 0, state: st };
      }).sort((a, b2) => b2.created - a.created);
      return json(res, 200, { ok: true, list });
    }

    // ---------------- 福利积分（福利码） ----------------
    function giftState(g) {
      if (!g) return 'none';
      if (Date.now() > g.exp) return 'expired';
      return 'valid';
    }
    if (url === '/api/redeem') {               // 玩家兑换福利码
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const code = String(b.code || '').trim().toUpperCase();
      const g = db.gifts[code];
      if (!g) return json(res, 200, { ok: false, err: '福利积分无效，请检查福利码' });
      if (Date.now() > g.exp) return json(res, 200, { ok: false, err: '福利积分已过期' });
      if ((g.claimants || []).includes(s.user)) return json(res, 200, { ok: false, err: '你已领取过该福利码' });
      const amount = Math.max(1, Math.round(g.amount || 0));
      u.chips = (u.chips || 0) + amount;
      g.claimants = g.claimants || [];
      g.claimants.push(s.user);
      g.claimCount = g.claimants.length;
      saveDb();
      return json(res, 200, { ok: true, amount, chips: u.chips, code });
    }

    if (url === '/api/adStatus') {              // 拉取广告奖励剩余次数 / 冷却
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const ad = adState(u);
      const coolLeft = Math.max(0, AD_COOLDOWN_MS - (Date.now() - ad.lastAt));
      return json(res, 200, { ok: true, reward: AD_REWARD, dailyLimit: AD_DAILY_LIMIT,
        count: ad.count, remaining: Math.max(0, AD_DAILY_LIMIT - ad.count),
        cooldownMs: AD_COOLDOWN_MS, coolLeft });
    }

    if (url === '/api/grantAdReward') {          // 看完广告后发奖（服务端校验限次/冷却）
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const ad = adState(u);
      const now = Date.now();
      if (ad.count >= AD_DAILY_LIMIT) return json(res, 200, { ok: false, err: '今日广告奖励已领完，明天再来' });
      const coolLeft = AD_COOLDOWN_MS - (now - ad.lastAt);
      if (coolLeft > 0) return json(res, 200, { ok: false, err: '观看时长不足，请看完视频再领取', coolLeft });
      const tx = String(b.tx || '').slice(0, 64);
      u.chips = (u.chips || 0) + AD_REWARD;
      ad.count += 1; ad.lastAt = now;
      ad.claims.push({ at: now, amount: AD_REWARD, tx, ip: clientIp(req) });
      if (ad.claims.length > 200) ad.claims = ad.claims.slice(-200);
      saveDb();
      return json(res, 200, { ok: true, amount: AD_REWARD, chips: u.chips, remaining: Math.max(0, AD_DAILY_LIMIT - ad.count) });
    }

    if (url === '/api/admin/adLogs') {           // 管理员查看广告奖励发放记录
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const rows = [];
      Object.keys(db.users).forEach(k => {
        const u = db.users[k]; const ad = u && u.ad;
        if (!ad || !ad.claims) return;
        ad.claims.forEach(c => rows.push({ user: k, nick: u.nick || k, at: c.at, amount: c.amount, tx: c.tx || '', ip: c.ip || '' }));
      });
      rows.sort((a, b2) => b2.at - a.at);
      return json(res, 200, { ok: true, list: rows.slice(0, 300), totalClaims: rows.length, totalChips: rows.reduce((a, r) => a + r.amount, 0) });
    }
    if (url === '/api/admin/gift') {            // 管理员生成福利码
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const code = String(b.code || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{4,12}$/.test(code)) return json(res, 200, { ok: false, err: '福利码需 4–12 位字母或数字' });
      if (db.gifts[code] || db.invites[code] || db.users[code]) return json(res, 200, { ok: false, err: '该福利码已被占用' });
      const amount = Math.round(Number(b.amount) || 0);
      if (amount < 1 || amount > 1000000) return json(res, 200, { ok: false, err: '积分额度需在 1–1,000,000 之间' });
      const hours = Math.max(1, Math.min(720, Math.round(Number(b.hours) || 24)));
      db.gifts[code] = { amount, created: now, exp: now + hours * 3600 * 1000, claimants: [], claimCount: 0, by: (adminByToken(t) || {}).nick || '' };
      saveDb();
      return json(res, 200, { ok: true, code, amount, hours, exp: db.gifts[code].exp });
    }
    if (url === '/api/admin/gifts') {
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const list = Object.keys(db.gifts).map(c => {
        const g = db.gifts[c];
        return { code: c, amount: g.amount, created: g.created, exp: g.exp, claimCount: g.claimCount || 0, claimants: g.claimants || [], state: giftState(g), by: g.by || '' };
      }).sort((a, b2) => b2.created - a.created);
      return json(res, 200, { ok: true, list });
    }
    if (url === '/api/admin/giftRevoke') {
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const code = String(b.code || '').trim().toUpperCase();
      if (db.gifts[code]) { delete db.gifts[code]; saveDb(); }
      return json(res, 200, { ok: true, code });
    }

    if (url === '/api/me') {
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = publicUser(s.user, db.users[s.user]);
      u.avc = (db.users[s.user] && db.users[s.user].avc) || '';   // 手截的小头像
      const live = sessionsOf(s.user).filter(x => sessOnline(x));
      u.online = live.length > 0;
      const nu = normUser(db.users[s.user]);
      u.notices = (nu.notes || []).slice(-8);
      u.table = nu.table || 0;
      // 账号当前所在房间：用于重新登录后自动回到牌桌 / 房间大厅
      let myRoom = null;
      for (const [code, room] of rooms) {
        const seat = (room.seats || []).find(x => x.kind === 'human' && x.uid === s.user);
        const judge = (room.judges || []).find(x => x.uid === s.user);
        if (seat || judge) { myRoom = { code, started: !!room.started }; break; }
      }
      u.room = myRoom;
      return json(res, 200, { ok: true, me: u });
    }
    /* 从牌桌形象立绘上手截一个小头像：只换头像，形象和性别不动 */
    if (url === '/api/avatarCrop') {
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const crop = String(b.crop || '');
      if (!crop) { u.avc = ''; saveDb(); return json(res, 200, { ok: true, avc: '' }); }
      if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(crop)) return json(res, 200, { ok: false, err: '图片格式不支持' });
      if (crop.length > 500000) return json(res, 200, { ok: false, err: '截的图太大了，重试一次' });
      u.avc = crop;                    // 每位玩家自己存一份，跟着形象/账号走
      saveDb();
      return json(res, 200, { ok: true, avc: u.avc, pic: u.pic, gender: u.gender });
    }
    if (url === '/api/updateProfile') {
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      if (PIC_ALL.indexOf(b.avatar) >= 0) {
        const picItem = PIC_ITEM[b.avatar];
        if (shopOwned(u).indexOf(picItem) >= 0) {
          u.pic = b.avatar; u.avatar = b.avatar;
          u.gender = picGender(b.avatar);   // 头像 / 牌桌形象 / 性别一起变
          u.avc = '';                        // 手截的小头像跟着作废
          u.equip = u.equip || {}; u.equip.style = picItem;
        }
        else return json(res, 200, { ok: false, err: '这个形象还没解锁' });
      }
      if (b.region != null) u.region = String(b.region || '其他').slice(0, 16);
      saveDb();
      return json(res, 200, { ok: true, avatar: u.avatar, pic: u.pic, region: u.region, avc: u.avc || '' });
    }

    if (url === '/api/achieve') {
      // 成就上报：服务端合并（解锁集合取并集，次数取较大值），作为成就的持久化来源
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const list = Array.isArray(b.list) ? b.list : (b.id ? [{ id: b.id, count: b.count }] : []);
      list.forEach(it => {
        const id = String((it && it.id) || '').slice(0, 24);
        if (!/^[a-z0-9_]+$/.test(id)) return;
        const c = Math.max(0, Math.round(Number(it && it.count) || 0));
        u.ach.unlocked[id] = true;
        u.ach.count[id] = Math.max(u.ach.count[id] || 0, c);
      });
      saveDb();
      return json(res, 200, { ok: true, ach: u.ach });
    }

    if (url === '/api/privacy') {               // 榜单参与 / 匿名 开关
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      if (b.optOut !== undefined) u.optOut = !!b.optOut;
      if (b.anonymous !== undefined) u.anonymous = !!b.anonymous;
      saveDb();
      return json(res, 200, { ok: true, optOut: u.optOut, anonymous: u.anonymous });
    }
    if (url === '/api/handResult') {
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const hands = Math.max(0, Math.min(200, Number(b.hands) || 0));
      const decisions = Math.max(0, Math.min(2000, Number(b.decisions) || 0));
      const lossSum = Math.max(0, Number(b.lossSum) || 0);
      const wonHands = Math.max(0, Math.min(200, Number(b.wonHands) || 0));
      const actCall = Math.max(0, Math.min(2000, Number(b.actCall) || 0));
      const actFold = Math.max(0, Math.min(2000, Number(b.actFold) || 0));
      const actBet = Math.max(0, Math.min(2000, Number(b.actBet) || 0));
      const showdown = Math.max(0, Math.min(200, Number(b.showdown) || 0));
      const showdownWon = Math.max(0, Math.min(200, Number(b.showdownWon) || 0));
      const raw = Math.max(-200, Math.min(200, Math.round(Number(b.delta) || 0)));
      u.hands += hands; u.decisions += decisions; u.lossSum += lossSum; u.wonHands += wonHands;
      /* 亲密度：这一手陪的是哪位荷官，就给那一位 +100（只算这一位，别的荷官不动） */
      const dn = String(b.dname || '').slice(0, 12);
      if (dn && hands > 0) {
        u.handsBy = (u.handsBy && typeof u.handsBy === 'object') ? u.handsBy : {};
        u.handsBy[dn] = Math.min(999999, (u.handsBy[dn] || 0) + 100 * hands);
      }
      u.actCall += actCall; u.actFold += actFold; u.actBet += actBet; u.showdown += showdown; u.showdownWon += showdownWon;
      /* 打法频率：逐手累加，前端只发这一步的增量 */
      const num = (v, cap) => Math.max(0, Math.min(cap || 200, Number(v) || 0));
      if (b.vpip != null) u.freqN += hands || 1;
      u.vpipN += num(b.vpip, 1);
      u.pfrN += num(b.pfr, 1);
      u.tbMake += num(b.tbMake, 1); u.tbOpp += num(b.tbOpp, 1);
      u.cbMake += num(b.cbMake, 1); u.cbOpp += num(b.cbOpp, 1);
      u.fcFold += num(b.fcFold, 1); u.fcOpp += num(b.fcOpp, 1);
      u.aggrBet += num(b.aggrBet, 20); u.aggrCall += num(b.aggrCall, 20);
      u.lossBB += Math.max(0, Math.min(2000, Number(b.lossBB) || 0));
      const pn = String(b.pos || '').slice(0, 6).toUpperCase();
      if (/^(EP|MP|CO|BTN|SB|BB)$/.test(pn) && (b.vpip != null)) {
        u.posVpip = u.posVpip || {};
        const cell = u.posVpip[pn] || [0, 0];
        u.posVpip[pn] = [cell[0] + num(b.vpip, 1), cell[1] + 1];
      }
      // 每日任务计数：手数 / 获胜手 / 摊牌牌型
      const dbk = dayBucket(u);
      dbk.hands = (dbk.hands || 0) + hands;
      if (wonHands > 0) dbk.wins = (dbk.wins || 0) + wonHands;
      const catN = Number(b.cat);
      if (Number.isFinite(catN) && catN >= 0 && catN <= 8) dbk.types[catN] = (dbk.types[catN] || 0) + 1;
      weekSettleUser(u);
      const before = u.points || 0;
      const flags = {};
      let d = raw;
      const gm = gainMult(before), lm = lossMult(before);
      // 段位曲线：赢了乘上分系数、输了乘输分系数（低段快、高段慢）
      if (d > 0) { d = Math.round(d * gm); if (gm > 1) flags.rush = true; else if (gm < 1) flags.damp = true; }
      else if (d < 0) { d = Math.round(d * lm); if (lm < 1) flags.protect = true; else if (lm > 1) flags.punish = true; }
      // 赛季初加速：每周前 10 手赢分 ×1.5，方便赛季开始往上冲
      if (d > 0 && (u.boost || 0) > 0) { d = Math.round(d * WEEK_BOOST_MULT); u.boost = (u.boost || 0) - 1; flags.boost = true; }
      d = Math.max(-300, Math.min(300, d));
      u.points = Math.max(0, before + d);
      const ti = tierInfo(u.points);
      saveDb();
      return json(res, 200, {
        ok: true, delta: d, raw, before, after: u.points, points: u.points, hands: u.hands,
        stat: {
          hands: u.hands, decisions: u.decisions, wonHands: u.wonHands,
          actCall: u.actCall, actFold: u.actFold, actBet: u.actBet, showdown: u.showdown, showdownWon: u.showdownWon,
          vpipN: u.vpipN, pfrN: u.pfrN, tbMake: u.tbMake, tbOpp: u.tbOpp,
          cbMake: u.cbMake, cbOpp: u.cbOpp, fcFold: u.fcFold, fcOpp: u.fcOpp,
          aggrBet: u.aggrBet, aggrCall: u.aggrCall, lossBB: u.lossBB, freqN: u.freqN, posVpip: u.posVpip
        },
        tier: ti.name, tierLabel: ti.label, tierIcon: ti.icon, color: ti.color, div: ti.div, divLabel: ti.divLabel,
        nextLabel: ti.nextLabel, nextNeed: ti.nextNeed, boostLeft: u.boost || 0,
        handsBy: u.handsBy || {}, tipsBy: u.tipsBy || {},
        boost: !!flags.boost, protect: !!flags.protect, damp: !!flags.damp,
        rush: !!flags.rush, punish: !!flags.punish, gainMult: gm, lossMult: lm
      });
    }
    if (url === '/api/ladderSet') {              // 定级赛结果替换：把排位分写成定级分
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const want = Math.max(0, Math.min(3500, Math.round(Number(b.points) || 0)));
      weekSettleUser(u);
      const before = u.points || 0;
      u.points = want;
      u.boost = Math.max(0, u.boost || 0);
      const ti = tierInfo(u.points);
      saveDb();
      return json(res, 200, {
        ok: true, before, points: u.points, after: u.points,
        tier: ti.name, tierLabel: ti.label, color: ti.color, divLabel: ti.divLabel,
        nextLabel: ti.nextLabel, nextNeed: ti.nextNeed
      });
    }
    if (url === '/api/tasks') {                 // 每日任务进度
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const d = dayBucket(u);
      saveDb();
      return json(res, 200, { ok: true, day: d.k, chips: u.chips || 0, tasks: taskList(u) });
    }
    if (url === '/api/streak') {                 // 连续登录状态
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      saveDb();
      return json(res, 200, Object.assign({ ok: true }, streakState(u)));
    }
    if (url === '/api/streakClaim') {            // 领连续登录奖励（每天一次）
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const st = streakState(u);
      if (st.claimed) return json(res, 200, { ok: false, err: '今天已经领过了', streak: st });
      u.streak.claimDay = dayKeyOf(Date.now());
      u.chips = (u.chips || 0) + st.reward;
      saveDb();
      return json(res, 200, { ok: true, got: st.reward, chips: u.chips, streak: streakState(u) });
    }
    if (url === '/api/taskClaim') {             // 领取每日任务奖励（每天每个任务一次）
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const def = TASK_DEFS.find(x => x.id === String(b.id || ''));
      if (!def) return json(res, 200, { ok: false, err: '没有这个任务' });
      const d = dayBucket(u);
      if (!u.taskClaim || u.taskClaim.k !== d.k) u.taskClaim = { k: d.k, ids: [] };
      if (u.taskClaim.ids.includes(def.id)) return json(res, 200, { ok: false, err: '今天的奖励已经领过了', tasks: taskList(u) });
      if (taskProgress(u, def) < def.target) return json(res, 200, { ok: false, err: '还没完成这个任务', tasks: taskList(u) });
      u.taskClaim.ids.push(def.id);
      u.chips = (u.chips || 0) + def.chips;
      saveDb();
      return json(res, 200, { ok: true, got: def.chips, chips: u.chips, tasks: taskList(u) });
    }
    if (url === '/api/taskEvent') {             // 锦标赛冠军之类的事件上报
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const d = dayBucket(u);
      if (b.tour) d.tour = (d.tour || 0) + 1;
      saveDb();
      return json(res, 200, { ok: true, day: d.k, tour: d.tour || 0, tasks: taskList(u) });
    }
    if (url === '/api/leaderboard') {
      const meS = validSession(t);
      const meU = meS ? db.users[meS.user] : null;
      // 不参与排行的用户不上榜；匿名用户展示名换成匿名人（仍参与排行、仍拿奖励）
      const rows = Object.keys(db.users).map(k => publicUser(k, db.users[k]))
        .filter(r => !r.optOut)
        .map(r => { if (r.anonymous) { r.nick = anonNick(r.user); } return r; });
      const liveSet = new Set(); sessions.forEach(x => { if (sessOnline(x)) liveSet.add(x.user); });
      rows.forEach(r => { r.online = liveSet.has(r.user); });
      const type = String(b.type || 'tier');
      const val = r => type === 'pop' ? (r.popWeek || 0) : type === 'chips' ? (r.chips || 0)
        : type === 'ach' ? (r.achScore || 0) : (r.points || 0);
      rows.sort((a, b2) => val(b2) - val(a));
      // 人气榜上榜要求本周人气值非 0；其余榜按指标 > 0 过滤
      const list = rows.filter(r => val(r) > 0).slice(0, 50);
      return json(res, 200, {
        ok: true, type, list, achMax: ACH_MAX,
        mePref: meU ? { optOut: !!meU.optOut, anonymous: !!meU.anonymous } : null,
        meAch: meU ? achScore(meU) : null,
        rules: rewardTable(type),
        bands: { tier: rewardTable('tier'), pop: rewardTable('pop'), chips: rewardTable('chips'), ach: rewardTable('ach') },
        gifts: GIFT_LIST,
        settleAt: '每天 23:59 结算四个榜（段位榜 / 人气榜 / 积分榜 / 成就榜），奖励直接进账户积分',
        popReset: '人气榜每周一 00:01 重置',
        weekInherit: '段位榜每周一 00:01 段位继承：按本段继承分 + 剩余进度折半，新赛季前 10 手积分 ×1.5',
        tierInherit: TIER_INHERIT,
        lastSettle: (db.settle && db.settle.last) || null
      });
    }
    if (url === '/api/admin/tick') {           // 测试用：用指定时间跑一次结算巡检
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      const shift = Number(b.shift) || 0;
      const at = Date.now() + shift;
      settleTick(at);
      const p2 = hkParts(at);
      return json(res, 200, { ok: true, at, local: `${p2.y}-${p2.m}-${p2.d} ${p2.h}:${String(p2.mi).padStart(2, '0')} dow${p2.dow}`, day: db.settle.day, week: db.settle.week, stat: db.settle.last && db.settle.last.stat });
    }
    if (url === '/api/admin/settle') {         // 测试用：强制结算三榜
      if (!adminByToken(t)) return json(res, 200, { ok: false, err: '需要管理员登录' });
      db.settle = db.settle || {};
      if (b.force) db.settle.day = '';
      const last = settleAllBoards(String(b.day || dayKeyOf(Date.now())));
      return json(res, 200, { ok: true, day: last && last.day, at: last && last.at, boards: (last && last.stat) || {}, last });
    }
    if (url === '/api/gift') {                 // 送礼：扣自己的积分，给收礼人加人气
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const g = GIFTS[String(b.gift || '')];
      if (!g) return json(res, 200, { ok: false, err: '没有这个礼物' });
      const to = String(b.to || '').trim();
      /* 打赏荷官：同价扣自己的账户积分，但没有收礼人、不涨任何人气 */
      if (to === '__DEALER__' || b.dealer === true) {
        const me = normUser(db.users[s.user]);
        const qty = Math.max(1, Math.min(100, Math.round(Number(b.qty) || 1)));
        const cost = g.cost * qty;
        if ((me.chips || 0) < cost) {
          return json(res, 200, { ok: false, err: `积分不足（账户剩 ${me.chips || 0}）` });
        }
        me.chips = (me.chips || 0) - cost;
        me.tips = (me.tips || 0) + cost;
        // 亲密度：每位荷官各记各的（历史累计，互不影响），旧的分档只按这一次打赏算，容易一次就顶格
        const dname = String(b.dname || '').trim().slice(0, 12);
        if (dname) {
          me.tipsBy = me.tipsBy || {};
          me.tipsBy[dname] = (me.tipsBy[dname] || 0) + cost;
        }
        saveDb();
        return json(res, 200, { ok: true, dealer: true, chips: me.chips, qty: qty, cost: cost, tips: me.tips || 0,
          dealerName: dname, tipsBy: me.tipsBy || {} });
      }
      let target = db.users[to];
      if (!target) target = Object.values(db.users).find(u => u.nick && String(u.nick).toLowerCase() === to.toLowerCase()) || null;
      if (!target) return json(res, 200, { ok: false, err: '收礼玩家不存在（礼物只能送给登录玩家）' });
      if (target.user && target.user.toLowerCase() === s.user.toLowerCase()) return json(res, 200, { ok: false, err: '不能送给自己' });
      const me = normUser(db.users[s.user]);
      // 数量：一次可以送 1/10/100 个，总价与总人气按份数算
      const qty = Math.max(1, Math.min(100, Math.round(Number(b.qty) || 1)));
      // 优先扣账户积分，账户不够再扣桌上积分（桌上剩余为带入后未结算部分）
      const cost = g.cost * qty;
      let fromTable = 0;
      if ((me.chips || 0) >= cost) me.chips -= cost;
      else {
        fromTable = cost - (me.chips || 0);
        if ((me.table || 0) < fromTable) return json(res, 200, { ok: false, err: '积分不足（账户与桌上积分都不够）' });
        me.chips = 0; me.table -= fromTable;
      }
      const tu = normUser(target);
      const day = dayKeyOf(Date.now());
      if (tu.popDay !== day) { tu.popDay = day; tu.popToday = 0; }
      const totalPop = g.pop * qty;
      tu.pop = (tu.pop || 0) + totalPop;
      tu.popToday = (tu.popToday || 0) + totalPop;
      tu.popWeek = (tu.popWeek || 0) + totalPop;
      pushNote(tu, `${me.nick || s.user} 送了你 ${g.icon}${g.name}${qty > 1 ? ' ×' + qty : ''}，人气 +${totalPop}`);
      saveDb();
      return json(res, 200, { ok: true, chips: me.chips, table: me.table, to: to, qty: qty,
        pop: tu.pop, popToday: tu.popToday, popWeek: tu.popWeek });
    }
    if (url === '/api/shop') {                 // 商城：商品 + 已购 + 当前装备 + 账户积分
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const me = normUser(db.users[s.user]);
      return json(res, 200, { ok: true, chips: me.chips || 0, items: shopCatalog(me),
        owned: shopOwned(me), equip: shopEquip(me), bag: shopItems(me), free: shopFreeLeft(me),
        renameGranted: me.renameGranted ? 1 : 0 });
    }
    if (url === '/api/shop/buy') {             // 买东西：装扮买一次永久生效，道具按张累加
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const it = shopItem(b.id);
      if (!it) return json(res, 200, { ok: false, err: '没有这个商品' });
      const me = normUser(db.users[s.user]);
      /* 音色只卖同性别：男号只能买男声，女号只能买女声 */
      if (it.slot === 'voice' && it.sex && it.sex !== (me.gender === 'f' ? 'f' : 'm')) {
        return json(res, 200, { ok: false, err: '音色只卖同性别，异性音色不可购买' });
      }
      if (!it.stack && shopOwned(me).indexOf(it.id) >= 0 && it.price > 0) {
        return json(res, 200, { ok: false, err: '这个已经买过了' });
      }
      /* qty：一次买多张 / 一次把本周免费额度领完；非消耗品恒为 1 */
      const wantQty = Math.max(1, Math.min(99, Math.round(Number(b.qty) || 1)));
      const qty = it.stack ? wantQty : 1;
      /* 改名卡：永久免费 1 张，领过之后按单价继续买 */
      if (it.free1 && !me.renameGranted) {
        me.items = me.items || {};
        me.items[it.id] = (me.items[it.id] || 0) + 1;
        me.renameGranted = 1;
        saveDb();
        return json(res, 200, { ok: true, chips: me.chips || 0, items: shopCatalog(me),
          owned: shopOwned(me), equip: shopEquip(me), bag: shopItems(me), free: shopFreeLeft(me),
          renameGranted: 1, id: it.id, qty: 1, freeQty: 1, paidQty: 0, freeUsed: true });
      }
      /* 消耗品先吃本周免费额度（可一次吃多张），剩下的按单价扣积分 */
      let freeQty = 0;
      if (it.weekly) {
        const left = (shopFreeLeft(me)[it.id] || 0);
        freeQty = Math.min(left, qty);
        if (freeQty > 0) {
          me.free.used[it.id] = (me.free.used[it.id] || 0) + freeQty;
        }
      }
      const paidQty = qty - freeQty;
      const cost = paidQty * (it.price || 0);
      if (paidQty > 0 && cost > 0) {
        if ((me.chips || 0) < cost) {
          return json(res, 200, { ok: false, err: `积分不足（账户剩 ${me.chips || 0}，需要 ${cost}）` });
        }
        me.chips = (me.chips || 0) - cost;
      }
      if (it.stack) {
        me.items = me.items || {};
        me.items[it.id] = (me.items[it.id] || 0) + qty;
      } else {
        me.shop = me.shop || {};
        me.shop[it.id] = 1;
        /* 买到手直接换上（形象顺带把自己的立绘改掉，别人也看得到） */
        me.equip = me.equip || {};
        me.equip[it.slot] = it.id;
        if (it.slot === 'style' && it.pic) { me.pic = it.pic; me.avatar = it.pic; me.gender = picGender(it.pic); me.avc = ''; }
      }
      saveDb();
      return json(res, 200, { ok: true, chips: me.chips || 0, items: shopCatalog(me),
        pic: me.pic, gender: me.gender, avc: me.avc || '',
        owned: shopOwned(me), equip: shopEquip(me), bag: shopItems(me), free: shopFreeLeft(me),
        renameGranted: me.renameGranted ? 1 : 0,
        id: it.id, qty: qty, freeQty: freeQty, paidQty: paidQty, cost: cost, freeUsed: freeQty > 0 });
    }
    if (url === '/api/shop/equip') {           // 换：荷官 / 形象 / 牌背 / 桌布，只能换自己拥有的
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const me = normUser(db.users[s.user]);
      /* 荷官可以选「随机」 */
      if (String(b.id) === 'random') {
        me.equip = me.equip || {};
        me.equip.dealer = 'random';
        /* 随机池：传了数组就按数组存（只认荷官商品），空数组 = 全部荷官都参与 */
        if (Array.isArray(b.pool)) {
          me.equip.randPool = b.pool.map(String).filter(id => {
            const d = shopItem(id); return d && d.slot === 'dealer';
          }).slice(0, 40);
        }
        saveDb();
        return json(res, 200, { ok: true, equip: shopEquip(me), id: 'random' });
      }
      const it = shopItem(b.id);
      if (!it) return json(res, 200, { ok: false, err: '没有这个商品' });
      if (it.stack) return json(res, 200, { ok: false, err: '这个要在「我的道具」里用' });
      if (shopOwned(me).indexOf(it.id) < 0) return json(res, 200, { ok: false, err: '还没买这个' });
      if (it.slot === 'voice' && it.sex && it.sex !== (me.gender === 'f' ? 'f' : 'm')) {
        return json(res, 200, { ok: false, err: '音色只卖同性别' });
      }
      me.equip = me.equip || {};
      me.equip[it.slot] = it.id;
      if (it.slot === 'style' && it.pic) { me.pic = it.pic; me.avatar = it.pic; me.gender = picGender(it.pic); me.avc = ''; }
      saveDb();
      return json(res, 200, { ok: true, equip: shopEquip(me), id: it.id, pic: me.pic, gender: me.gender, avc: me.avc || '' });
    }
    if (url === '/api/shop/use') {              // 用道具：扣一张库存（改名卡由客户端先改好昵称再调）
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const it = shopItem(b.id);
      if (!it || !it.stack) return json(res, 200, { ok: false, err: '没有这个道具' });
      const me = normUser(db.users[s.user]);
      if (!(me.items && me.items[it.id] > 0)) return json(res, 200, { ok: false, err: '这张已经用完了' });
      me.items[it.id] -= 1;
      if (me.items[it.id] <= 0) delete me.items[it.id];
      saveDb();
      return json(res, 200, { ok: true, bag: shopItems(me), free: shopFreeLeft(me), id: it.id });
    }
    if (url === '/api/buyin') {                 // 带入牌桌：账户积分 → 桌上积分
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const amount = Math.max(0, Math.min(100000000, Math.round(Number(b.amount) || 0)));
      if (amount <= 0) return json(res, 200, { ok: false, err: '带入积分必须大于 0' });
      if ((u.chips || 0) < amount) return json(res, 200, { ok: false, err: `账户积分不足（剩 ${u.chips}）` });
      u.chips -= amount;
      u.table = (u.table || 0) + amount;
      saveDb();
      return json(res, 200, { ok: true, chips: u.chips, table: u.table });
    }
    if (url === '/api/cashout') {               // 离桌结算：桌上积分 → 账户积分
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const amount = Math.max(0, Math.min(100000000, Math.round(Number(b.amount) || 0)));
      u.table = Math.max(0, (u.table || 0) - amount);
      u.chips = (u.chips || 0) + amount;
      saveDb();
      return json(res, 200, { ok: true, chips: u.chips, table: u.table });
    }
    if (url === '/api/settleTable') {           // 离桌结算：退回桌上当前剩余积分（含盈利），输光部分清零
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const back = Math.max(0, Math.min(100000000, Math.round(Number(b.amount) || 0)));
      u.chips = (u.chips || 0) + back;
      u.table = 0;
      saveDb();
      return json(res, 200, { ok: true, chips: u.chips, table: 0, back });
    }
    if (url === '/api/reclaim') {               // 刷新/掉线后把留在桌上的积分退回账户
      const s = validSession(t);
      if (!s) return json(res, 200, { ok: false, code: 'KICK', err: '登录已失效，请重新登录' });
      const u = normUser(db.users[s.user]);
      const back = u.table || 0;
      if (back > 0) { u.chips = (u.chips || 0) + back; u.table = 0; saveDb(); }
      return json(res, 200, { ok: true, chips: u.chips, table: 0, back });
    }
    if (url === '/api/noticeRead') {
      const s = validSession(t);
      if (s && db.users[s.user]) { normUser(db.users[s.user]).notes = []; saveDb(); }
      return json(res, 200, { ok: true });
    }
    if (url === '/api/rooms') {
      const list = [];
      rooms.forEach(room => {
        if (room.vis === 'private') return;   // 私人房不在大厅列出
        const humans = room.seats.filter(x => x.kind === 'human').length;
        list.push({ code: room.code, owner: room.seats[0] ? room.seats[0].name : '房主', seats: room.seats.length, humans,
          mode: (room.cfg && room.cfg.mode) || 'cash', startStack: room.startStack || 3000, ante: (room.cfg && room.cfg.ante) || 0,
          started: !!room.started, handNo: room.handNo || 0 });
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
        res.end('<!doctype html><meta charset="utf-8"><title>GTO策略与AI训练 账号服务器</title>'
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

const MODE_LIST = ['cash', 'sng', 'mtt', 'squid'];
function sanitizeCfg(dc) {
  dc = (dc && typeof dc === 'object') ? dc : {};
  const num = (v, def) => { const n = Number(v); return Number.isFinite(n) ? n : def; };
  return {
    mode: MODE_LIST.includes(dc.mode) ? dc.mode : 'cash',
    sb: Math.max(1, Math.round(num(dc.sb, 5))),
    bb: Math.max(1, Math.round(num(dc.bb, 10))),
    ante: Math.max(0, Math.round(num(dc.ante, 0))),
    handsPerLevel: Math.max(0, Math.round(num(dc.handsPerLevel, 0))),
    levelMult: Math.max(1, Math.round(num(dc.levelMult, 1) * 100) / 100),
    anteFromLevel: Math.max(0, Math.round(num(dc.anteFromLevel, 0))),
    handsLimit: Math.max(0, Math.round(num(dc.handsLimit, 0))),
    maxRebuys: Math.max(0, Math.min(20, Math.round(num(dc.maxRebuys, 3)))),
    rebuyAmount: Math.max(0, Math.round(num(dc.rebuyAmount, 1000))),
    rebuyBelow: Math.max(0, Math.round(num(dc.rebuyBelow, 300))),
    squidPriceBB: Math.max(1, Math.min(5, Math.round(num(dc.squidPriceBB, 2)))),
    squidProgressive: !!dc.squidProgressive,
    think: Math.max(0, Math.min(120, Math.round(num(dc.think, 20)))),
    maxTimeCards: Math.max(0, Math.min(9, Math.round(num(dc.maxTimeCards, 2)))),  // 每人每局最多用几张加时卡
    dealSkip: !!dc.dealSkip          // 房主选「跳过发牌动画」时，全房都不播（纯表现层，不影响牌局）
  };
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
    vis: room.vis || 'open',
    public: room.vis !== 'private' && !(room.pass && room.pass.length),
    owner: room.seats[0] ? room.seats[0].name : '房主',
    passSet: !!(room.pass && room.pass.length),
    handNo: room.handNo || 0,
    startStack: room.startStack || 3000,
    cfg: room.cfg,
    judges: (room.judges || []).map(j => {
      const c = [...room.clients.values()].find(x => x.id === j.id);
      const online = !!(c && Date.now() - c.hb < OFFLINE_TTL);
      return { id: j.id || 0, name: j.name, online };
    }),
    seats: room.seats.map((s, i) => {
      const u = s.kind === 'human' ? userBySeat(s) : null;
      const c = s.kind === 'human' ? [...room.clients.values()].find(x => x.id === s.id) : null;
      const online = !!(c && Date.now() - c.hb < OFFLINE_TTL);
      const t = u ? tierOf(u.points || 0) : null;
      const ti = u ? tierInfo(u.points || 0) : null;
      return { seat: i, kind: s.kind, name: s.name, ai: s.ai || '', id: s.id || 0, host: s.id === room.hostId, online,
        acct: u ? u.user : null,
        gender: u ? (u.gender || 'm') : 'm',
        vid: (c && c.vid) || '',
        pic: u ? (u.pic || u.gender || 'm') : 'm',
        chips: u ? (u.chips || 0) : null,
        points: u ? (u.points || 0) : null,
        tier: t ? t.name : null, color: t ? t.color : null,
        tierLabel: ti ? ti.label : null, nextNeed: ti ? ti.nextNeed : null, nextLabel: ti ? ti.nextLabel : null };
    })
  };
}

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);

  const c = { id: ++seq, ws: socket, room: null, seat: -1, name: '', hb: Date.now() };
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
    if (c.role === 'judge') {
      // 裁判掉线：保留席位与昵称等待重连，不影响牌局进行
      const j = (room.judges || []).find(x => x.id === c.id);
      if (j) j.id = 0;
      broadcastRoom(room, roomView(room));
      c.room = null;
      return;
    }
    const seat = room.seats.findIndex(s => s.id === c.id);
    const wasHost = room.hostId === c.id;
    if (wasHost) {
      // 房主掉线：立刻置离线、房间保留 HOST_GRACE 等待重连（不再直接解散）
      room.hostOfflineAt = Date.now();
      if (seat >= 0) room.seats[seat].id = 0;      // 保留 uid / 昵称，便于重连回到房主位
      broadcastRoom(room, roomView(room));
      broadcastRoom(room, { t: 'hostOffline', code: room.code, grace: HOST_GRACE }, c.id);
    } else if (seat >= 0) {
      if (room.started) room.seats[seat].id = 0;   // 对局中保留座位，等玩家重连（房主可请他离开）
      else room.seats[seat] = { kind: 'empty' };
      broadcastRoom(room, roomView(room));
    }
  }
  c.room = null;
}

function handle(c, m) {
  const t = m.t;
  if (t === 'ping') { c.hb = Date.now(); send(c, { t: 'pong' }); return; }

  if (t === 'create') {
    const code = String(m.room || '').trim().toUpperCase();
    const vis = ['open', 'pubpriv', 'private'].includes(m.vis) ? m.vis : 'open';
    const pass = vis === 'open' ? '' : String(m.pass || '');
    if (vis !== 'open' && !pass) { send(c, { t: 'err', msg: '私密房请先设置密码' }); return; }
    if (!/^[A-Z0-9]{3,8}$/.test(code)) { send(c, { t: 'err', msg: '房间号用 3-8 位字母或数字' }); return; }
    if (rooms.has(code)) { send(c, { t: 'err', msg: '这个房间号已被占用，换一个' }); return; }
    const n = Math.max(2, Math.min(9, Number(m.seats) || 6));
    const cfg = sanitizeCfg(m.cfg);
    const room = { code, pass, vis, hostId: c.id, started: false, handNo: 0, startStack: Number(m.stack) || 3000, seats: [], judges: [], clients: new Map(), cfg };
    for (let i = 0; i < n; i++) room.seats.push({ kind: 'empty' });
    const su = m.token ? sessions.get(m.token) : null;
    const uid = su ? su.user : null;
    room.seats[0] = { kind: 'human', name: String(m.name || '房主').slice(0, 12), id: c.id, uid };
    room.hostUid = uid || null;
    room.hostName = room.seats[0].name;
    rooms.set(code, room);
    room.clients.set(c.id, c);
    c.room = code; c.seat = 0; c.name = room.seats[0].name; c.uid = uid; c.vid = String(m.vid || '').slice(0, 8);
    send(c, { t: 'created', code, seat: 0, host: true });
    broadcastRoom(room, roomView(room));
    return;
  }

  if (t === 'join') {
    let code = String(m.room || '').trim().toUpperCase();
    let room = rooms.get(code);
    if (!room) {
      const pwd = String(m.pass || '');
      for (const [rc, r] of rooms) { if (r.pass && r.pass === pwd) { room = r; code = rc; break; } }
    }
    if (!room) { send(c, { t: 'err', msg: '房间不存在或已结束', reason: 'gone' }); return; }
    if (room.pass && room.pass !== String(m.pass || '')) { send(c, { t: 'err', msg: '密码不对' }); return; }
    const su = m.token ? sessions.get(m.token) : null;
    const uid = su ? su.user : null;
    const nm = String(m.name || '').slice(0, 12);

    // 裁判（观战者）：不占玩家座位，最多 3 人，掉线不影响牌局
    if (m.role === 'judge') {
      room.judges = room.judges || [];
      // 从玩家座位转为裁判：腾出原玩家座位（同账号 / 同昵称游客）
      room.seats.forEach((s, i) => {
        if (s.kind !== 'human') return;
        const hit = (uid && s.uid && s.uid === uid) || (!uid && !s.uid && s.name === nm);
        if (hit) room.seats[i] = { kind: 'empty' };
      });
      let ji = room.judges.findIndex(j => (uid && j.uid && j.uid === uid) || (!uid && !j.uid && j.name === nm));
      const isRejoin = ji >= 0;
      if (!isRejoin) {
        if (room.judges.length >= 3) { send(c, { t: 'err', msg: '裁判席已满（最多 3 人）' }); return; }
        const jname = nm || ('裁判' + (room.judges.length + 1));
        room.judges.push({ id: c.id, uid: uid || null, name: jname });
        ji = room.judges.length - 1;
      } else {
        room.judges[ji].id = c.id;
        if (uid) room.judges[ji].uid = uid;
      }
      room.clients.set(c.id, c);
      c.room = code; c.seat = -1; c.role = 'judge'; c.name = room.judges[ji].name; c.uid = uid; c.vid = String(m.vid || '').slice(0, 8);
      send(c, { t: 'joined', code, seat: -1, host: room.hostId === c.id, role: 'judge', rejoin: isRejoin, started: !!room.started, paused: !!room.judgePaused });
      if (room.judgePaused) send(c, { t: 'judgePause', on: true, by: '' });
      broadcastRoom(room, roomView(room));
      const hc = clients.get(room.hostId);
      if (hc) send(hc, { t: 'peerJoin', seat: -1, rejoin: isRejoin, role: 'judge' });
      return;
    }

    // 裁判回到玩家席：先把自己从裁判席移除
    if (m.role !== 'judge') {
      room.judges = (room.judges || []).filter(j => !((uid && j.uid && j.uid === uid) || (!uid && !j.uid && j.name === nm)));
    }

    // 同一个座位是否还有活着的连接（游客没有账号，只能靠连接存活判断是不是同一个人）
    const seatAlive = i => {
      const s = room.seats[i];
      if (!s || !s.id) return false;
      const cc = room.clients.get(s.id);
      return !!(cc && cc.ws && !cc.ws.destroyed && cc.seat === i);
    };
    // 先在已有座位里找自己（断线重连）：优先账号，其次游客昵称（仅当那个座位当前已掉线，避免同名游客互相顶号）
    let seat = -1;
    room.seats.forEach((s, i) => {
      if (seat >= 0 || s.kind !== 'human') return;
      if (uid && s.uid && s.uid === uid) seat = i;
      else if (!uid && !s.uid && nm && s.name === nm && !seatAlive(i)) seat = i;
    });
    const isRejoin = seat >= 0;
    if (!isRejoin) {
      if (room.started) { send(c, { t: 'err', msg: '这局已经开始了', reason: 'started' }); return; }
      const pref = Number(m.seat);
      if (Number.isInteger(pref) && pref >= 0 && pref < room.seats.length && room.seats[pref].kind === 'empty') seat = pref;
      else seat = room.seats.findIndex(s => s.kind === 'empty');
      if (seat < 0) { send(c, { t: 'err', msg: '房间已经坐满了', reason: 'full' }); return; }
    }
    // 房主身份跟随人（连接），不绑定座位：房主去裁判席再回来仍是房主；只有空房第一个入座者才成为房主
    // 刷新/断线重连：原房主连接已不在，但新连接身份（账号优先，其次昵称）对得上 → 仍旧是房主
    const hostConn = clients.get(room.hostId);
    const hostAlive = !!(hostConn && hostConn.ws && !hostConn.ws.destroyed && hostConn !== c);
    const sameHost = (room.hostUid && uid && room.hostUid === uid)
      || (!room.hostUid && room.hostName && nm && room.hostName === nm);
    const wasHost = room.hostId === c.id || (!hostAlive && sameHost);
    const hostSeat = wasHost || (!room.hostId && seat === 0);
    room.seats[seat] = { kind: 'human', name: String((isRejoin && room.seats[seat].name) || nm || ('玩家' + (seat + 1))).slice(0, 12), id: c.id, uid: uid || room.seats[seat].uid || null };
    // 清掉同账号的旧连接
    room.clients.forEach((old, oid) => { if (old.seat === seat && oid !== c.id) room.clients.delete(oid); });
    room.clients.set(c.id, c);
    c.room = code; c.seat = seat; c.name = room.seats[seat].name; c.uid = uid; c.vid = String(m.vid || '').slice(0, 8);
    if (wasHost || !room.hostId) {
      const back = !!room.hostOfflineAt;
      room.hostId = c.id; room.hostOfflineAt = 0;
      room.hostUid = uid || room.hostUid || null; room.hostName = room.seats[seat].name;
      if (back) broadcastRoom(room, { t: 'hostBack', code: room.code }, c.id);   // 通知全房：房主回来了
    }
    send(c, { t: 'joined', code, seat, host: hostSeat, rejoin: isRejoin, started: !!room.started });
    broadcastRoom(room, roomView(room));
    // 通知房主：有玩家回来/进来，需要把当前牌局状态补发过去
    const hc = hostSeat ? null : clients.get(room.hostId);
    if (hc) send(hc, { t: 'peerJoin', seat, rejoin: isRejoin });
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

  if (t === 'setStack') {                   // 房主设置起始积分（带入额）
    if (!isHost) return;
    const n = Math.max(100, Math.min(1000000, Math.round(Number(m.stack) || 0) || 3000));
    room.startStack = n;
    broadcastRoom(room, roomView(room));
    return;
  }

  if (t === 'voice') {                      // 麦克风语音：房间内广播给其他人（不持久化），带 seat 便于显示发言标记
    broadcastRoom(room, { t: 'voice', name: c.name, seat: c.seat, pcm: String(m.pcm || '').slice(0, 200000), rate: Number(m.rate) || 16000 }, c.id);
    return;
  }
  if (t === 'setCfg') {                     // 房主设置牌桌类型 / 补后手
    if (!isHost) return;
    room.cfg = sanitizeCfg(m.cfg);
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
  if (t === 'moveSeat') {       // 玩家在大厅点空位换座（对局未开始时）
    const su = m.token ? sessions.get(m.token) : null;
    const uid2 = su ? su.user : null;
    const nm2 = String(c.name || '').slice(0, 12);
    if (room.started) { send(c, { t: 'err', msg: '牌局已开始，不能换座' }); return; }
    const target = Number(m.seat);
    if (!Number.isInteger(target) || target < 0 || target >= room.seats.length) return;
    if (room.seats[target].kind !== 'empty') { send(c, { t: 'err', msg: '这个座位已有人' }); return; }
    let cur = -1;
    room.seats.forEach((s, i) => {
      if (s.kind !== 'human') return;
      if ((uid2 && s.uid && s.uid === uid2) || (!uid2 && !s.uid && s.name === nm2)) cur = i;
    });
    if (cur < 0) { send(c, { t: 'err', msg: '你当前没有玩家座位' }); return; }
    const old = room.seats[cur];
    room.seats[target] = { kind: 'human', name: old.name, id: c.id, uid: uid2 || old.uid || null };
    room.seats[cur] = { kind: 'empty' };
    c.seat = target;
    room.clients.set(c.id, c);
    broadcastRoom(room, roomView(room));
    return;
  }
  if (t === 'kick') {           // 房主请离线玩家离开牌桌
    if (!isHost) return;
    const i = Number(m.seat);
    if (!(i > 0 && i < room.seats.length)) return;
    const s = room.seats[i];
    if (!s || s.kind !== 'human') return;
    const cc = clients.get(s.id);
    room.seats[i] = { kind: 'empty' };
    if (cc) { send(cc, { t: 'kicked', msg: '房主请你离开了牌桌' }); cc.room = null; cc.seat = -1; }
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
      send(c, { t: 'err', msg: `${poor.map(x => x.name).join('、')} 积分不足（需 ${need}），无法开始游戏` });
      return;
    }
    room.started = true;
    broadcastRoom(room, roomView(room));
    return;
  }
  if (t === 'judgePause') {                   // 裁判暂停/继续：广播给全房（房主端真正执行暂停）
    if (c.role !== 'judge') return;
    room.judgePaused = !!m.on;
    broadcastRoom(room, { t: 'judgePause', on: room.judgePaused, by: c.name || '裁判' });
    return;
  }
  if (t === 'chat') {
    // 自己的发言已在本地显示，回显排除发送人，避免自己界面重复两条
    broadcastRoom(room, { t: 'chat', name: c.name, text: String(m.text || '').slice(0, 60), seat: c.seat,
      vid: String(m.vid || c.vid || '').slice(0, 8) }, c.id);
    return;
  }
  if (t === 'say') {                           // 发言同步：气泡 + 同一段录音，全房都看到、都听到
    broadcastRoom(room, { t: 'say', name: c.name, seat: Number.isFinite(Number(m.seat)) ? Number(m.seat) : (c.seat == null ? -1 : c.seat),
      kind: String(m.kind || 'p').slice(0, 8), who: String(m.who || '').slice(0, 20),
      text: String(m.text || '').slice(0, 80), clip: String(m.clip || '').slice(0, 48),
      vid: String(m.vid || '').slice(0, 8) }, c.id);
    return;
  }
  if (t === 'show') {                          // 赢家主动亮牌：广播给房间内其他人
    broadcastRoom(room, { t: 'show', seat: Number(m.seat), show: true }, c.id);
    return;
  }
  if (t === 'announce') {                      // 倒计时 / 欢迎等语音播报：转发给房内其他人
    broadcastRoom(room, { t: 'announce', text: String(m.text || '').slice(0, 80) }, c.id);
    return;
  }
  if (t === 'gift') {                           // 送礼事件：广播给房间内其他人（彩色弹幕/特效）
    const toWho = String(m.to || '');
    let toSeat = -1;
    const hint = Number(m.toSeat);
    if (Number.isInteger(hint) && hint >= 0 && hint < room.seats.length && room.seats[hint] && room.seats[hint].kind === 'human') toSeat = hint;
    if (toSeat < 0) {
      room.seats.forEach((s, i) => {
        if (s.kind !== 'human') return;
        if (s.name === toWho || (s.uid && toWho && s.uid === toWho)) toSeat = i;
      });
    }
    const toName = (toSeat >= 0 && room.seats[toSeat] && room.seats[toSeat].name) || '';
    /* v4.15：打赏荷官（to=__DEALER__）时把荷官名/档位/数量一起转发，同房其他人才能听到同一位荷官的致谢 */
    const dealer = String(m.dealer || '').slice(0, 12);
    const extra = (toWho === '__DEALER__' || dealer) ? {
      dealer, qty: Math.max(1, Math.min(100, Number(m.qty) || 1)), tier: Math.max(1, Math.min(4, Number(m.tier) || 1))
    } : {};
    broadcastRoom(room, Object.assign({ t: 'gift', name: c.name, to: toWho, toSeat, toName,
      icon: String(m.icon || '').slice(0, 8), gname: String(m.gname || '').slice(0, 16), pop: Number(m.pop) || 0 }, extra), c.id);
    return;
  }
  if (t === 'state' || t === 'turn' || t === 'handEnd' || t === 'gameOver') {
    if (!isHost) return;
    if (m.handNo != null) room.handNo = m.handNo;
    if (m.toJudge === true) {
      // 公开牌桌状态（不含任何人手牌）：发给所有在线裁判观战
      (room.judges || []).forEach(j => {
        const jc = [...room.clients.values()].find(x => x.id === j.id);
        if (jc) send(jc, m);
      });
    } else if (m.to !== undefined && m.to !== null) {
      const target = [...room.clients.values()].find(x => x.seat === m.to);
      if (target) send(target, m);
    } else {
      broadcastRoom(room, m, c.id);
    }
    return;
  }
  if (t === 'cut') {            // 切牌请求：先让其他人收起面板，再交给房主裁决（谁最早点谁切，同刻按小盲顺序）
    const whoName = String(m.name || c.name || '有人');
    broadcastRoom(room, { t: 'pre', stage: 'cutting', pending: 1, seat: c.seat, name: whoName }, c.id);
    const host = clients.get(room.hostId);
    if (host) send(host, { t: 'cut', seat: c.seat, ts: Number(m.ts) || Date.now(), name: c.name });
    return;
  }
  if (t === 'pre') {            // 洗牌 / 切牌阶段：只认房主广播，转发给其他人跟画面
    if (!isHost) return;
    const leftN = Number(m.left), secsN = Number(m.secs);
    broadcastRoom(room, {
      t: 'pre', stage: String(m.stage || ''),
      left: Number.isFinite(leftN) && m.left !== null && m.left !== undefined ? leftN : null,
      secs: Number.isFinite(secsN) && m.secs !== null && m.secs !== undefined ? secsN : null,
      name: String(m.name || '')
    }, c.id);
    return;
  }
  if (t === 'action') {         // 客户端行动：转给房主
    const host = clients.get(room.hostId);
    if (host) send(host, { t: 'action', seat: c.seat, action: m.action });
    return;
  }
  if (t === 'reveal') {         // 摊牌亮牌阶段：客人的「盖牌 / 亮牌认输」选择转给房主
    const host = clients.get(room.hostId);
    if (host) send(host, { t: 'reveal', seat: c.seat, choice: m.choice === 'muck' ? 'muck' : 'show' });
    return;
  }
  if (t === 'rebuy') {          // 客人补码请求：转给房主端引擎回补
    const host = clients.get(room.hostId);
    if (host) send(host, { t: 'rebuy', seat: Number(m.seat) });
    return;
  }
  if (t === 'leave') {
    if (isHost) {                                   // 房主主动离开：解散房间
      broadcastRoom(room, { t: 'closed', msg: '房主离开了房间', reason: 'host-left' });
      rooms.delete(room.code);
      c.room = null;
    } else if (c.role === 'judge') {
      // 裁判主动离开：直接移出裁判席
      room.judges = (room.judges || []).filter(x => x.id !== c.id);
      room.clients.delete(c.id);
      c.room = null; c.seat = -1; c.role = null;
      broadcastRoom(room, roomView(room));
    } else {                                        // 玩家主动离开：空出座位
      const seat = room.seats.findIndex(s => s.id === c.id);
      if (seat >= 0) room.seats[seat] = { kind: 'empty' };
      room.clients.delete(c.id);
      c.room = null; c.seat = -1;
      broadcastRoom(room, roomView(room));
    }
    return;
  }
}

(async () => {
  await loadDb();
  if (KV_ON) console.log('[kv] 持久化已开启（账号不会因实例重启丢失）');
  else console.log('[kv] 未配置云端存储：账号只存在本机 data/accounts.json（云平台重启实例会清空）');
})();

setInterval(() => { try { settleTick(); } catch (e) { console.log('[榜] 结算失败', e.message); } }, 30 * 1000);
setTimeout(() => { try { settleTick(); } catch (e) {} }, 3000);
// 定时清掉超过 3 分钟没心跳的过期会话
setInterval(() => { sessions.forEach((_, tok) => { if (!sessOnline(sessions.get(tok))) sessions.delete(tok); }); }, 30 * 1000);

// 联机房在线状态扫描：有人转离线/回在线时，广播大厅视图给房内成员
setInterval(() => {
  rooms.forEach(room => {
    // 房主掉线超时：房间关闭，其余玩家回主页看结算
    if (room.hostOfflineAt && Date.now() - room.hostOfflineAt > HOST_GRACE) {
      broadcastRoom(room, { t: 'closed', msg: '房主 3 分钟未返回，房间已关闭', reason: 'host-timeout' });
      rooms.delete(room.code);
      return;
    }
    const view = roomView(room);
    const sig = view.seats.map(s => `${s.seat}:${s.online ? 1 : 0}`).join('|');
    if (room._onlineSig !== sig) {
      room._onlineSig = sig;
      broadcastRoom(room, view);
    }
  });
}, 5 * 1000);

server.listen(PORT, '0.0.0.0', () => {
  const nets = require('os').networkInterfaces();
  const ips = [];
  Object.values(nets).forEach(list => (list || []).forEach(n => { if (n.family === 'IPv4' && !n.internal) ips.push(n.address); }));
  console.log('GTO策略与AI训练 房间服务器已启动');
  console.log('  端口: ' + PORT);
  ips.forEach(ip => console.log('  同一 WiFi 访问: http://' + ip + ':' + PORT));
  console.log('  本机访问: http://127.0.0.1:' + PORT);
  console.log('  玩家报错日志: ' + errlogDir());
  /* 系统定时体检：每 6 小时把玩家报错归类打到日志里，打包前照这份清单统一修 */
  setInterval(() => {
    try {
      const gs = errlogGroups(1);
      if (!gs.length) return;
      console.log('[errlog] 近 24 小时 ' + gs.reduce((n, g) => n + g.count, 0) + ' 条，' + gs.length + ' 类：');
      gs.slice(0, 5).forEach((g, i) => console.log('  ' + (i + 1) + '. [' + g.kind + '] x' + g.count + ' ' + g.msg.slice(0, 90)));
    } catch (e) {}
  }, 6 * 3600 * 1000).unref();
});

/* 退出/被杀时兜底落盘，避免账号与积分丢失 */
const shutdown = () => { flushDbSync(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('beforeExit', flushDbSync);
