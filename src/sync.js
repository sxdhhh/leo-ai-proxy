'use strict';
/**
 * 多机同步（aws-1 ↔ 阿里云）。
 *
 * ── 为什么不用「直接拷 store.json」──
 *
 * 踩过坑：服务把 store.json 读进内存 cache，直接改磁盘文件后，
 * 服务一重启 ensureAdmin 或任意 persist() 就把内存里的旧数据写回磁盘，
 * 覆盖掉刚拷进去的内容 —— aws-1 上因此丢过整张用户表。
 *
 * 所以同步必须走【服务自身的接口】：
 *   GET  /api/sync/pull   导出快照
 *   POST /api/sync/push   接收快照并合并
 * 由 store 模块的 add/update/remove 落地，内存与磁盘始终一致。
 *
 * ── 合并策略 ──
 *
 * 每条记录带 updatedAt。合并规则：
 *   - 对端有、本端没有          → 新增
 *   - 两端都有，对端 updatedAt 更新 → 覆盖
 *   - 两端都有，本端更新或相同    → 保留本端
 *   - 本端有、对端没有          → 保留（不删，避免误删）
 *
 * 不做物理删除同步：删账号属于低频操作，误删代价远大于多留一条。
 * 需要删除时在任一端手动删，另一端手动删即可。
 */

const crypto = require('node:crypto');

/** 参与同步的集合 */
const COLLECTIONS = ['accounts', 'keys', 'users'];

/**
 * 计算合并计划（纯函数，便于单测）。
 *
 * @param {object} local   本端快照 { accounts:[], keys:[], users:[] }
 * @param {object} remote  对端快照
 * @returns {{added:object, updated:object, kept:number}}
 */
function planMerge(local, remote) {
  const out = { added: {}, updated: {}, kept: 0 };

  for (const name of COLLECTIONS) {
    out.added[name] = [];
    out.updated[name] = [];
    const mine = new Map((local[name] || []).map(x => [x.id, x]));
    const theirs = remote[name] || [];

    for (const r of theirs) {
      if (!r || !r.id) continue;
      const l = mine.get(r.id);
      if (!l) {
        out.added[name].push(r);
        continue;
      }
      // 对端更新时间更晚才覆盖；相同或更早一律保留本端
      const lt = Number(l.updatedAt || l.createdAt || 0);
      const rt = Number(r.updatedAt || r.createdAt || 0);
      if (rt > lt) {
        out.updated[name].push(r);
      } else {
        out.kept += 1;
      }
    }
  }
  return out;
}

/** 用共享密钥做常量时间比较，避免时序侧信道 */
function verifyToken(given, expected) {
  if (!expected) return false;
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

module.exports = { COLLECTIONS, planMerge, verifyToken };