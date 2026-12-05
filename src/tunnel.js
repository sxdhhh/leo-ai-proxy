'use strict';
/**
 * 临时内网穿透（Cloudflare Quick Tunnel）。
 *
 * ══════════════════════════════════════════════════════════════
 * 一、为什么用 quick tunnel
 * ══════════════════════════════════════════════════════════════
 *
 * `cloudflared tunnel --url http://127.0.0.1:8790` 会拉起一条免账号隧道，
 * 分配一个 `https://xxx.trycloudflare.com` 地址。不需要登录、不需要
 * 域名、不需要在 Cloudflare 后台建 tunnel —— 这就是「临时」的含义：
 * 进程在，地址在；进程退，地址失效。
 *
 * 输出格式（cloudflared 打到 stderr，不是 stdout）：
 *
 *     |  Your quick Tunnel has been created! Visit it at:          |
 *     |  https://random-words-here.trycloudflare.com               |
 *
 * 所以抓 URL 要读 stderr 并且容忍它那套 ASCII 表格边框。
 *
 * ══════════════════════════════════════════════════════════════
 * 二、为什么 URL 只给管理员看
 * ══════════════════════════════════════════════════════════════
 *
 * 这条隧道把整个面板（含号池、密钥、用户表）暴露到公网。
 * 任何拿到 URL 的人都能打开登录页。普通用户没有理由知道这个地址，
 * 所以 /api/tunnel 系列接口全部走 isAdmin 判定，非管理员一律 403。
 *
 * ══════════════════════════════════════════════════════════════
 * 三、cloudflared 从哪来
 * ══════════════════════════════════════════════════════════════
 *
 * 优先级：
 *   1. 环境变量 CLOUDFLARED_PATH 指定的可执行文件
 *   2. runtime/cloudflared（随 Release 分发的内置二进制）
 *   3. 系统 PATH 里的 cloudflared
 *
 * 内置那份由 CI 打包进 Release，用户下载后无需自己安装。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const RUNTIME_DIR = path.join(__dirname, '..', 'runtime');

/** 探测 cloudflared 可执行文件位置。找不到返回 null。 */
function findBinary() {
  const candidates = [];
  if (process.env.CLOUDFLARED_PATH) candidates.push(process.env.CLOUDFLARED_PATH);
  candidates.push(path.join(RUNTIME_DIR, 'cloudflared'));
  if (process.platform === 'win32') {
    candidates.push(path.join(RUNTIME_DIR, 'cloudflared.exe'));
  }
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        // Linux/macOS 上还要确认可执行位
        if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
        return p;
      }
    } catch { /* 不可执行就当没有 */ }
  }
  // 最后看 PATH（交给 spawn 自己解析）
  return 'cloudflared';
}

/**
 * 从 cloudflared 的一行输出里抠出 trycloudflare URL。
 *
 * 输出长这样（注意两侧有表格竖线）：
 *   |  https://abc-def-ghi.trycloudflare.com    |
 *
 * 只认 trycloudflare.com，避免把日志里其它 URL 误认成隧道地址。
 */
function extractUrl(line) {
  const m = String(line).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
  return m ? m[0] : null;
}

/**
 * 隧道管理器。
 *
 * 单例语义：同一时刻只有一条隧道。再次 start() 会先 stop() 旧的。
 */
class Tunnel {
  constructor() {
    this.proc = null;
    this.url = null;
    this.startedAt = 0;
    this.lastError = null;
    this.logs = [];          // 最近的输出行，便于排错
    this.binary = null;
    this.targetPort = null;
  }

  /** 当前状态快照（给面板用）。 */
  status() {
    return {
      running: Boolean(this.proc),
      url: this.url,
      startedAt: this.startedAt,
      uptimeMs: this.proc ? Date.now() - this.startedAt : 0,
      error: this.lastError,
      binary: this.binary,
      available: this.binary !== null,
      targetPort: this.targetPort,
      logs: this.logs.slice(-12),
    };
  }

  _push(line) {
    const text = String(line).replace(/\r/g, '').trimEnd();
    if (!text) return;
    this.logs.push(text);
    if (this.logs.length > 200) this.logs.shift();
  }

  /**
   * 启动隧道。
   * @param {number} port 本地要暴露的端口
   * @returns {Promise<{url:string}>} 拿到 URL 才 resolve；20 秒内没拿到就 reject
   */
  start(port) {
    if (this.proc) {
      return Promise.reject(new Error('隧道已在运行，先停止再启动'));
    }
    const bin = findBinary();
    this.binary = bin;
    this.targetPort = port;
    this.url = null;
    this.lastError = null;
    this.logs = [];
    this.startedAt = Date.now();

    const args = [
      'tunnel',
      '--url', `http://127.0.0.1:${port}`,
      '--no-autoupdate',
    ];

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve(value);
      };

      let child;
      try {
        child = spawn(bin, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, NO_COLOR: '1', TZ: process.env.TZ || 'UTC' },
        });
      } catch (e) {
        this.lastError = e.message;
        finish(new Error(`启动 cloudflared 失败: ${e.message}`));
        return;
      }

      this.proc = child;

      // 20 秒拿不到地址就判失败（实测通常 3-8 秒）
      const timer = setTimeout(() => {
        if (!this.url) {
          this.lastError = '启动超时：20 秒内没有拿到隧道地址';
          this.stop();
          finish(new Error(this.lastError));
        }
      }, 20000);

      const onData = (buf) => {
        const text = buf.toString('utf8');
        for (const line of text.split('\n')) {
          this._push(line);
          if (!this.url) {
            const url = extractUrl(line);
            if (url) {
              this.url = url;
              finish(null, { url });
            }
          }
        }
      };

      // cloudflared 把地址打在 stderr；stdout 也接上以防版本差异
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);

      child.on('error', (e) => {
        this.lastError = e.code === 'ENOENT'
          ? `找不到 cloudflared 可执行文件（试过 ${bin}）。用 CLOUDFLARED_PATH 指定路径，或把二进制放到 runtime/cloudflared`
          : e.message;
        this.proc = null;
        finish(new Error(this.lastError));
      });

      child.on('exit', (code, signal) => {
        this.proc = null;
        this.url = null;
        if (!settled) {
          this.lastError = `cloudflared 退出（code=${code} signal=${signal || '-'}）`;
          finish(new Error(this.lastError));
        } else {
          this.lastError = this.lastError || `cloudflared 已退出（code=${code}）`;
        }
      });
    });
  }

  /** 停止隧道。幂等。 */
  stop() {
    if (!this.proc) {
      this.url = null;
      return { stopped: false };
    }
    const pid = this.proc.pid;
    try {
      this.proc.kill('SIGTERM');
      // 3 秒没退就强杀
      const child = this.proc;
      setTimeout(() => {
        try { if (child && !child.killed) child.kill('SIGKILL'); } catch { /* ignore */ }
      }, 3000);
    } catch { /* ignore */ }
    this.proc = null;
    this.url = null;
    return { stopped: true, pid };
  }
}

module.exports = { Tunnel, extractUrl, findBinary };
