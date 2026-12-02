'use strict';
// 用户体系：注册 / 登录 / 会话 / 角色。
//
// 角色：
//   admin  管理员 —— 看所有人账号、管所有用户、管所有密钥
//   user   普通用户 —— 只看自己账号，必须加小猿账号才能建密钥
//
// 号池是全局共享的：所有启用的账号都进同一个池子，按策略轮换。
// 区别只在「谁能看到/管理哪些账号」，不影响调度。

const crypto = require('node:crypto');
const store = require('./store');

const SESSION_TTL = 30 * 24 * 3600 * 1000;   // 30 天

// ─────────── 密码哈希（scrypt，无外部依赖）───────────
function hashPassword(pwd, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(pwd), s, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
  return { salt: s, hash: h };
}

function verifyPassword(pwd, salt, hash) {
  try {
    const h = crypto.scryptSync(String(pwd), salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(hash, 'hex'));
  } catch {
    return false;
  }
}

function normUser(u) {
  if (!u || typeof u !== 'object') return null;
  const username = String(u.username || '').trim();
  if (!username) return null;
  return {
    id: String(u.id || ('u_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6))),
    username,
    passwordHash: String(u.passwordHash || ''),
    salt: String(u.salt || ''),
    role: u.role === 'admin' ? 'admin' : 'user',
    enabled: u.enabled !== false,
    createdAt: Number(u.createdAt || Date.now()),
    lastLogin: Number(u.lastLogin || 0),
    note: String(u.note || ''),
    /*
     * 密码是否被管理员重置过、用户还没自己改。
     *
     * 用途：这些用户是用默认密码重建的（原哈希已丢失），
     * 登录后应该立刻提醒他们改密码。改密成功即清除标记。
     */
    passwordReset: u.passwordReset === true,
  };
}

function loadUsers() {
  const s = store.load();
  if (!Array.isArray(s.users)) s.users = [];
  return s.users;
}

function persist() { store.persist(); }

// ─────────── 查询 ───────────
function listUsers() {
  return loadUsers().map(u => ({
    id: u.id, username: u.username, role: u.role, enabled: u.enabled,
    createdAt: u.createdAt, lastLogin: u.lastLogin, note: u.note,
    passwordReset: u.passwordReset === true,
    accountCount: store.listAccounts().filter(a => a.ownerId === u.id).length,
    keyCount: store.listKeys().filter(k => k.ownerId === u.id).length,
  }));
}

function getUser(id) { return loadUsers().find(u => u.id === id) || null; }
function getUserByName(name) {
  const n = String(name || '').trim().toLowerCase();
  return loadUsers().find(u => u.username.toLowerCase() === n) || null;
}
function countAdmins() { return loadUsers().filter(u => u.role === 'admin').length; }

// ─────────── 注册 / 登录 ───────────
function register({ username, password, role }) {
  const name = String(username || '').trim();
  if (!/^[a-zA-Z0-9_-]{3,24}$/.test(name)) {
    throw new Error('用户名需 3-24 位，仅字母数字下划线连字符');
  }
  if (String(password || '').length < 6) throw new Error('密码至少 6 位');
  if (getUserByName(name)) throw new Error('用户名已存在');

  const { salt, hash } = hashPassword(password);
  const users = loadUsers();
  const u = normUser({
    username: name,
    passwordHash: hash,
    salt,
    // 只有系统里没有任何用户时，第一个注册者自动成为管理员
    role: role === 'admin' || users.length === 0 ? 'admin' : 'user',
  });
  users.push(u);
  persist();
  return u;
}

function login(username, password) {
  const u = getUserByName(username);
  if (!u) throw new Error('用户名或密码错误');

  /*
   * 被重置过密码的账号，密码错误时给一条能自救的提示。
   *
   * 背景：曾经因为 store.load() 漏读 users 导致用户表被清空，
   * 后来重建了账号并统一设为初始密码。这些账号的 passwordReset 为 true。
   *
   * 这里不泄露「密码是什么」（那等于公开密码），
   * 只说「已被重置为初始密码，请用初始密码登录后立即修改」。
   * 用户不知道初始密码时，管理员可以单独告知。
   */
  if (!verifyPassword(password, u.salt, u.passwordHash)) {
    if (u.passwordReset === true) {
      const e = new Error('该账号的密码曾在服务器维护中被重置。'
        + '请使用管理员发放的初始密码登录，登录后立即到右上角「修改密码」改成自己的。');
      e.code = 'PASSWORD_RESET';
      throw e;
    }
    throw new Error('用户名或密码错误');
  }

  if (!u.enabled) throw new Error('该账号已被禁用');
  u.lastLogin = Date.now();
  persist();
  return u;
}

function changePassword(id, oldPwd, newPwd) {
  const u = getUser(id);
  if (!u) throw new Error('用户不存在');
  if (!verifyPassword(oldPwd, u.salt, u.passwordHash)) throw new Error('原密码错误');
  if (String(newPwd || '').length < 6) throw new Error('新密码至少 6 位');
  const { salt, hash } = hashPassword(newPwd);
  u.salt = salt;
  u.passwordHash = hash;
  // 用户自己改过密码，就不再是「待改初始密码」状态
  u.passwordReset = false;
  persist();
  return u;
}

function updateUser(id, patch) {
  const u = getUser(id);
  if (!u) return null;
  for (const f of ['role', 'enabled', 'note']) {
    if (patch[f] !== undefined) u[f] = patch[f];
  }
  if (patch.role && !['admin', 'user'].includes(patch.role)) u.role = 'user';
  // 不允许把最后一个管理员降级
  if (u.role !== 'admin' && countAdmins() === 0) u.role = 'admin';
  persist();
  return u;
}

function removeUser(id) {
  const users = loadUsers();
  const i = users.findIndex(u => u.id === id);
  if (i < 0) return false;
  const u = users[i];
  if (u.role === 'admin' && countAdmins() <= 1) throw new Error('不能删除最后一个管理员');
  users.splice(i, 1);
  // 连带删除该用户的账号与密钥
  for (const a of store.listAccounts().filter(x => x.ownerId === id)) store.removeAccount(a.id);
  for (const k of store.listKeys().filter(x => x.ownerId === id)) store.removeKey(k.id);
  persist();
  return true;
}

// ─────────── 会话 ───────────
function newSession(userId) {
  const s = store.load();
  if (!Array.isArray(s.sessions)) s.sessions = [];
  const token = crypto.randomBytes(24).toString('hex');
  s.sessions.push({ token, userId, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL });
  // 顺手清过期
  s.sessions = s.sessions.filter(x => x.expiresAt > Date.now());
  persist();
  return token;
}

function getSession(token) {
  if (!token) return null;
  const s = store.load();
  const sess = (s.sessions || []).find(x => x.token === token && x.expiresAt > Date.now());
  if (!sess) return null;
  const u = getUser(sess.userId);
  if (!u || !u.enabled) return null;
  return u;
}

function dropSession(token) {
  const s = store.load();
  if (!Array.isArray(s.sessions)) return false;
  const i = s.sessions.findIndex(x => x.token === token);
  if (i < 0) return false;
  s.sessions.splice(i, 1);
  persist();
  return true;
}

/** 从请求里取当前用户：Authorization: Bearer <session> 或 cookie leo_session */
function currentUser(req) {
  let token = '';
  const auth = (req.headers['authorization'] || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m) token = m[1].trim();
  if (!token) {
    const ck = req.headers['cookie'] || '';
    for (const part of ck.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === 'leo_session') {
        token = part.slice(i + 1).trim();
        break;
      }
    }
  }
  return { user: getSession(token), token };
}

/** 确保有管理员：首次启动时按需创建。 */
function ensureAdmin(username, password) {
  if (countAdmins() > 0) return null;
  const exist = getUserByName(username);
  if (exist) {
    exist.role = 'admin';
    exist.enabled = true;
    persist();
    return exist;
  }
  const { salt, hash } = hashPassword(password);
  const users = loadUsers();
  const u = normUser({
    username, passwordHash: hash, salt, role: 'admin',
    note: '系统初始化管理员',
  });
  users.push(u);
  persist();
  return u;
}

module.exports = {
  hashPassword, verifyPassword, normUser,
  listUsers, getUser, getUserByName, countAdmins,
  register, login, changePassword, updateUser, removeUser,
  newSession, getSession, dropSession, currentUser,
  ensureAdmin, SESSION_TTL,
};