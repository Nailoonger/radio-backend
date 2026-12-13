'use strict';

/**
 * 管理端「实时角色」—— 修 2026-11-02 陛下报的「切换账号角色不实时同步、权限错乱」
 *
 * ── 病根 ──────────────────────────────────────────────────────────────
 * 管理端 JWT 里带 `{ id, username, role }`，`role` 是**签发那一刻的快照**。
 * `requireAdmin` 直接信这份快照，于是：
 *   · 超管把某人从「超管」改成「社干」→ 那人手里的旧 token 里 role 还是 0，
 *     还能继续调 asSuper 的接口（改账号 / 改开关 / 删数据）——**降权不生效**；
 *   · 把「社干」升成「超管」→ 他那边一直按 role=1 跑，系统管理那组菜单和接口都不放行，
 *     必须等 7 天 token 过期或手动重新登录才生效——**升权也不同步**。
 *
 * ── 口径 ──────────────────────────────────────────────────────────────
 *   · 每个管理端请求查一次 `admin` 表（主键命中，几十行的小表），**role / status 以库为准**；
 *   · 查不到行 → 返回 null ⇒ `requireAdmin` **直接 40101「账号已删除」**（2026-12-11，删除即失效）。
 *     token 里的 id 签发时一定来自一条真行，查不到只可能是被删了 ——
 *     以前这里沿用 token 里的 role 快照（所谓「存量 admin token 例外」），代价是
 *     「人删了，他那枚 7 天 token 照样能删别人」。入口 index.js 会显式写 `ctx.adminLive = null`，
 *     `requireAdmin` 拿 null 与「压根没预取（undefined）」区分开，脚本直调 handler 不受影响。
 *   · **停用不由本文件拦**：本文件只负责取最新值，`requireAdmin` 拿到后按
 *     `status !== 1 → 40101` 处理（2026-12-11 起，入口 index.js 已预取 ctx.adminLive）。
 *
 * ⚠️ 不做实例内缓存：缓存多久，权限就有多久是旧的。这个代价比「超管被降权后还能改账号」小得多。
 * ⚠️ 与 `src/services/adminLiveService.js` 同源同口径，改一处要一起改。
 */

const { C, findOne } = require('../lib/db');

/**
 * 按 token 里的 id 取当前管理端行（返回统一形状，绝不带 password）
 * @param {number|string} id
 * @returns {Promise<null|{id:number, username:string|null, nickname:string|null, role:number, status:number}>}
 */
async function load(id) {
  const n = Number(id);
  if (!n) return null;
  const row = await findOne(C.ADMIN, { id: n });
  if (!row) return null;
  return {
    id: Number(row.id),
    username: row.username === undefined ? null : row.username,
    nickname: row.nickname === undefined ? null : row.nickname,
    role: Number(row.role),
    status: Number(row.status),
    /**
     * 指导老师（2026-12-13）：不进 JWT，入口每个请求从库里预取 ——
     * 否则「谁是指导老师」会被一枚 7 天 token 的快照锁死。
     */
    isRoot: Number(row.isRoot) === 1,
  };
}

/**
 * 鉴权用：拿到「这个人现在是什么角色、还在不在」。
 *
 * ⚠️ `status` 由 `lib/auth.requireAdmin` 在入口按 `status !== 1 → 40101` 拦（2026-12-11 起）。
 *    入口 index.js 只对「有 id、无 openid」的 admin token 预取，所以拦截对后台 45 个 handler
 *    与伙伴端 /partner/* 全部生效。
 *
 * @param {{id:number}} payload 已验签的 admin token
 */
async function resolve(payload) {
  return load(payload && payload.id);          // null = admin 行已不存在（被删）⇒ requireAdmin 40101
}

module.exports = { load, resolve };
