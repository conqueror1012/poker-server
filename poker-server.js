const express = require('express');
const fs = require('fs');
const path = require('path');
const app = express();
app.use(express.json());

// 持久化目录
const DATA_ROOT = process.env.PK_DATA_DIR || path.join(__dirname, 'data');
const ACCOUNT_FILE = path.join(DATA_ROOT, 'accounts.json');

if (!fs.existsSync(DATA_ROOT)) {
  fs.mkdirSync(DATA_ROOT, { recursive: true });
}

let accounts = {};

// 加载账号
function loadAccounts() {
  if (fs.existsSync(ACCOUNT_FILE)) {
    try {
      accounts = JSON.parse(fs.readFileSync(ACCOUNT_FILE, 'utf8'));
    } catch {
      accounts = {};
    }
  }
  // 内置管理员
  if (!accounts.admin) {
    accounts.admin = {
      pass: 'Lwq30885',
      role: 'admin'
    };
    saveAccounts();
    console.log('[db] 已创建管理员账号 admin / Lwq30885（请登录后尽快改密码）');
  }
}
function saveAccounts() {
  fs.writeFileSync(ACCOUNT_FILE, JSON.stringify(accounts, null, 2));
}
loadAccounts();

// ========== 健康检测（重点） ==========
app.get('/api/ping', (req, res) => {
  res.json({ ok: true });
});

// 首页提示页面
app.get('/', (req, res) => {
  res.send(`
  <html style="background:#111;color:#eee;font-family:system-ui;padding:32px;">
    <h1>账号服务器已在运行</h1>
    <p>这个地址只提供账号 / 邀请码接口，游戏页面请用豆包里的链接打开，然后在登录页点「服务器」把它填进去</p>
    <p>健康检查：<a href="/api/ping">/api/ping</a></p>
  </html>
  `);
});

// 登录
app.post('/api/login', (req, res) => {
  const { user, pass } = req.body || {};
  if (!accounts[user] || accounts[user].pass !== pass) {
    return res.json({ ok: false, err: '账号或密码错误' });
  }
  res.json({ ok: true, role: accounts[user].role || 'player' });
});

// 注册（需要邀请码逻辑，这里保留基础框架）
app.post('/api/register', (req, res) => {
  const { user, pass } = req.body || {};
  if (!user || !pass) return res.json({ ok: false, err: '参数不全' });
  if (accounts[user]) return res.json({ ok: false, err: '账号已存在' });
  accounts[user] = { pass, role: 'player' };
  saveAccounts();
  res.json({ ok: true });
});

// 404
app.use((req, res) => {
  res.json({ ok: false, err: 'unknown api' });
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`德州扑克房间服务器已启动\n  端口: ${PORT}`);
  if (!process.env.PK_DATA_DIR) {
    console.log('[kv] 未配置云端存储：账号只存在本机 data/accounts.json（云平台重启实例会清空）');
  } else {
    console.log(`[kv] 数据目录：${DATA_ROOT}`);
  }
});
