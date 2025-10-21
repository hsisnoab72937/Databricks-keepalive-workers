#!/usr/bin/env node
/*
青龙面板脚本：Databricks Apps 保活与自动启动

功能：
- 检查 Databricks Apps 列表，发现 STOPPED 自动调用启动接口
- 使用青龙面板的 TG 推送（优先 sendNotify，其次使用 TG_BOT_TOKEN/TG_USER_ID 直接推送）
- 支持单账号或多账号配置

环境变量（任意一种即可）：
1) 单账号：
   - DATABRICKS_HOST     例如：https://abc-123456789.cloud.databricks.com
   - DATABRICKS_TOKEN    Databricks 访问 Token

2) 多账号（两种格式择一）：
   - DATABRICKS_ACCOUNTS  多账号配置，用 \n 或 & 分隔；每个账号用 “#” 连接 host 与 token
       例：
       DATABRICKS_ACCOUNTS="https://h1.cloud.databricks.com#dapi_xxx&https://h2.cloud.databricks.com#dapi_xxx"
       或：
       DATABRICKS_ACCOUNTS="https://h1.cloud.databricks.com#dapi_xxx\nhttps://h2.cloud.databricks.com#dapi_xxx"
   - DATABRICKS_HOSTS 与 DATABRICKS_TOKENS 对应位 “&” 分割
       例：
       DATABRICKS_HOSTS="https://h1.cloud.databricks.com&https://h2.cloud.databricks.com"
       DATABRICKS_TOKENS="dapi_xxx&dapi_xxx"

3) TG 推送（青龙原生 sendNotify 或 Telegram 变量）：
   - 优先尝试加载青龙 sendNotify 并调用 notify.sendNotify(title, content)
   - 若未找到 sendNotify，则使用：
     TG_BOT_TOKEN、TG_USER_ID（或兼容 BOT_TOKEN、CHAT_ID）
     可选：TG_API_HOST（默认 api.telegram.org）

定时：
- 在面板中自行添加定时任务，建议每 5 分钟或 10 分钟执行一次
  例：
  */5 * * * *  node /ql/data/scripts/<repo>/databricks_keepalive_ql.js
*/

const fs = require('fs');
const path = require('path');
const https = require('https');

function log(...args) {
  console.log(new Date().toLocaleString('zh-CN'), '-', ...args);
}

function requestJson(urlStr, { method = 'GET', headers = {}, body = undefined, timeout = 30000 } = {}) {
  const url = new URL(urlStr);
  const options = {
    method,
    headers,
  };

  return new Promise((resolve, reject) => {
    const req = https.request(url, options, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) {
          return reject(new Error(`HTTP ${status} ${res.statusMessage || ''} - ${text}`));
        }
        try {
          const json = text ? JSON.parse(text) : {};
          resolve(json);
        } catch (e) {
          // 非 JSON 则返回文本
          resolve({ text });
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => {
      req.destroy(new Error('Request timeout'));
    });
    if (body) {
      const data = typeof body === 'string' ? body : JSON.stringify(body);
      req.write(data);
    }
    req.end();
  });
}

async function getAppsList({ host, token }) {
  let all = [];
  let pageToken = '';
  while (true) {
    let url = `${host}/api/2.0/apps?page_size=50`;
    if (pageToken) url += `&page_token=${encodeURIComponent(pageToken)}`;
    const data = await requestJson(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
    const apps = data.apps || [];
    all = all.concat(apps);
    pageToken = data.next_page_token || '';
    if (!pageToken) break;
  }
  return all;
}

async function startApp({ host, token }, appName) {
  const encoded = encodeURIComponent(appName);
  const url = `${host}/api/2.0/apps/${encoded}/start`;
  const res = await requestJson(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  return res;
}

function splitEnv(value) {
  if (!value) return [];
  return value
    .split(/\n|&/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadAccountsFromEnv() {
  // 优先 DATABRICKS_ACCOUNTS: 每行/每项 host#token
  const accountsRaw = process.env.DATABRICKS_ACCOUNTS;
  const accounts = [];
  if (accountsRaw) {
    const items = splitEnv(accountsRaw);
    for (const it of items) {
      const idx = it.indexOf('#');
      if (idx > 0) {
        const host = it.slice(0, idx).trim();
        const token = it.slice(idx + 1).trim();
        if (host && token) accounts.push({ host, token });
      }
    }
    if (accounts.length > 0) return accounts;
  }

  // 其次 DATABRICKS_HOSTS + DATABRICKS_TOKENS （& 对位）
  const hosts = splitEnv(process.env.DATABRICKS_HOSTS);
  const tokens = splitEnv(process.env.DATABRICKS_TOKENS);
  if (hosts.length && hosts.length === tokens.length) {
    for (let i = 0; i < hosts.length; i++) {
      if (hosts[i] && tokens[i]) accounts.push({ host: hosts[i], token: tokens[i] });
    }
    if (accounts.length > 0) return accounts;
  }

  // 最后单账号 DATABRICKS_HOST + DATABRICKS_TOKEN
  const host = (process.env.DATABRICKS_HOST || '').trim();
  const token = (process.env.DATABRICKS_TOKEN || '').trim();
  if (host && token) return [{ host, token }];

  return [];
}

function tryRequireSendNotify() {
  const candidates = [
    path.join(process.cwd(), 'sendNotify.js'),
    path.join(process.cwd(), 'sendNotify'),
    path.join(__dirname, 'sendNotify.js'),
    path.join(__dirname, 'sendNotify'),
    '/ql/data/sendNotify.js',
    '/ql/scripts/sendNotify.js',
    '/ql/sendNotify.js',
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const mod = require(p);
        if (mod && typeof mod.sendNotify === 'function') return mod;
      }
    } catch (_) {}
  }
  return null;
}

async function tgDirectSend(title, content) {
  const token = process.env.TG_BOT_TOKEN || process.env.BOT_TOKEN;
  const chatId = process.env.TG_USER_ID || process.env.CHAT_ID;
  const apiHost = process.env.TG_API_HOST || 'api.telegram.org';

  if (!token || !chatId) {
    log('未检测到 TG_BOT_TOKEN/TG_USER_ID（或 BOT_TOKEN/CHAT_ID），跳过直连 TG 推送');
    return false;
  }

  const url = `https://${apiHost}/bot${token}/sendMessage`;
  try {
    await requestJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: `${title}\n\n${content}`, parse_mode: 'HTML' }),
    });
    log('Telegram 直连推送成功');
    return true;
  } catch (err) {
    log('Telegram 直连推送失败：', err.message);
    return false;
  }
}

async function notifyAll(title, content) {
  // 优先面板自带 sendNotify
  try {
    const notify = tryRequireSendNotify();
    if (notify) {
      await notify.sendNotify(title, content);
      log('已通过 sendNotify 推送');
      return true;
    }
  } catch (e) {
    log('sendNotify 推送异常：', e.message);
  }
  // 退化为直连 Telegram
  return await tgDirectSend(title, content);
}

function formatTime(ts) {
  try {
    if (!ts) return '未知';
    return new Date(ts).toLocaleString('zh-CN');
  } catch (_) {
    return String(ts);
  }
}

async function processWorkspace(account) {
  const { host } = account;
  log('开始检查工作区：', host);
  const apps = await getAppsList(account);

  const results = {
    host,
    total: apps.length,
    active: 0,
    stopped: 0,
    unknown: 0,
    started: 0,
    startFailed: 0,
    details: [],
  };

  for (const app of apps) {
    const name = app.name;
    const id = app.id;
    const state = (app.compute_status && app.compute_status.state) || 'UNKNOWN';

    if (state === 'ACTIVE') results.active++;
    else if (state === 'STOPPED') results.stopped++;
    else results.unknown++;

    if (state === 'STOPPED') {
      await notifyAll('🔴 Databricks App 离线', `App: <code>${name}</code>\nID: <code>${id}</code>\n工作区: ${host}\n时间: ${new Date().toLocaleString('zh-CN')}\n\n尝试自动启动...`);
      try {
        await startApp(account, name);
        results.started++;
        results.details.push({ name, id, status: 'started' });
        await notifyAll('✅ Databricks App 启动成功', `App: <code>${name}</code>\nID: <code>${id}</code>\n工作区: ${host}\n时间: ${new Date().toLocaleString('zh-CN')}\n\n已触发启动，请稍后到控制台查看。`);
      } catch (e) {
        results.startFailed++;
        results.details.push({ name, id, status: 'start_failed', error: e.message });
        await notifyAll('❌ Databricks App 启动失败', `App: <code>${name}</code>\nID: <code>${id}</code>\n工作区: ${host}\n错误: <code>${(e && e.message) || e}</code>`);
      }
    } else {
      results.details.push({ name, id, status: state });
    }
  }

  log(`工作区完成：总数 ${results.total}，运行中 ${results.active}，停止 ${results.stopped}，未知 ${results.unknown}，启动成功 ${results.started}，启动失败 ${results.startFailed}`);
  return results;
}

async function main() {
  const accounts = loadAccountsFromEnv();
  if (!accounts.length) {
    log('未检测到有效的 Databricks 配置，请设置以下环境变量之一：');
    log('- 单账号：DATABRICKS_HOST + DATABRICKS_TOKEN');
    log('- 多账号：DATABRICKS_ACCOUNTS（host#token，使用 & 或换行分隔）');
    log('- 多账号：DATABRICKS_HOSTS + DATABRICKS_TOKENS（使用 & 对位分隔）');
    process.exit(1);
  }

  const all = [];
  for (const account of accounts) {
    try {
      const r = await processWorkspace(account);
      all.push(r);
    } catch (e) {
      log('工作区处理异常：', account.host, e.message);
      all.push({ host: account.host, error: e.message });
    }
  }

  // 汇总推送（仅当有启动动作或失败时才推送一次汇总，避免噪音过大）
  const startedTotal = all.reduce((n, x) => n + (x.started || 0), 0);
  const failedTotal = all.reduce((n, x) => n + (x.startFailed || 0), 0);
  if (startedTotal > 0 || failedTotal > 0) {
    let content = '';
    for (const r of all) {
      if (r.error) {
        content += `工作区: ${r.host}\n错误: ${r.error}\n\n`;
        continue;
      }
      content += `工作区: ${r.host}\n总数: ${r.total} 运行中: ${r.active} 停止: ${r.stopped} 未知: ${r.unknown}\n触发启动: ${r.started} 失败: ${r.startFailed}\n\n`;
    }
    await notifyAll('📊 Databricks Apps 启动结果汇总', content.trim());
  }

  // 控制台友好输出
  log('全部完成');
}

main().catch(async (e) => {
  log('脚本执行异常：', e.message);
  try { await notifyAll('❌ Databricks 监控脚本异常', String(e && e.stack || e)); } catch (_) {}
  process.exit(1);
});
