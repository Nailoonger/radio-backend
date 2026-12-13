'use strict';

/**
 * 管理端「实时角色」—— 直连（src）侧，与 `cloud/cloudfunctions/api/services/adminLive.js` 同源同口径。
 *
 * 修的是 2026-11-02 陛下报的「账号管理里切角色不实时同步、权限错乱」：
 * 管理端 JWT 里的 `role` 是签发那一刻的快照，改角色不会改它 ⇒
 *   降权的人旧 token 还能调 requireSuperAdmin 的接口；
 *   升权的人要等 7 天 token 过期或重新登录才生效。
 *
 * 口径（与云端逐条一致）：
 *   · 每个管理端请求查一次 `admin` 行（主键），role / status **以库为准**；
 *   · 查不到行 → 返回 null ⇒ `adminAuth` **直接 401「账号已删除」**（2026-12-11，删除即失效）。
 *     token 里的 id 签发时一定来自一条真行，查不到只可能是被删了 —— 不再沿用旧 role 快照。
 *   · **停用不由本文件拦**：本文件只负责取最新值，`adminAuth` 拿到后按
 *     `status !== 1 → 401` 处理（2026-12-11 起，见 middleware 内注释）。
 *
 * ⚠️ 不做缓存：缓存多久，权限就有多久是旧的。
 */

const { Admin } = require('../models');

/**
 * @param {number|string} id
 * @returns {Promise<null|{id:number, username:string|null, nickname:string|null, role:number, status:number}>}
 */
async function load(id) {
  const n = Number(id);
  if (!n) return null;
  const row = await Admin.findByPk(n);
  if (!row) return null;
  return {
    id: Number(row.id),
    username: row.username === undefined ? null : row.username,
    nickname: row.nickname === undefined ? null : row.nickname,
    role: Number(row.role),
    status: Number(row.status),
    /**
     * 指导老师（2026-12-13）：不进 JWT，每个请求从库里读 ——
     * 否则「今天把某人设成指导老师」要等他那枚 7 天 token 过期才生效。
     */
    isRoot: Number(row.isRoot) === 1,
  };
}

/**
 * 鉴权用：这个人**现在**是什么角色 / 还在不在。
 * @param {{id:number}} payload 已验签的 admin token
 * @returns {Promise<null|{...}>} null = admin 行已不存在（被删）⇒ adminAuth 直接 401
 */
async function resolve(payload) {
  return load(payload && payload.id);          // null = admin 行已不存在（被删）⇒ adminAuth 401
}

module.exports = { load, resolve };
