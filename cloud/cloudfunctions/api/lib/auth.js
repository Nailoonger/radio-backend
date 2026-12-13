'use strict';

/**
 * 鉴权 —— 与 src/middlewares/auth.js + utils/jwt.js 语义等价
 *
 * 关键决策（见 cloud/README.md 第四节）：**沿用原 JWT，不用云开发原生登录态**。
 * 原因：本项目「账号体系复用 user 表，JWT.openid 字段填学号」是业务基石，
 *       换成云开发身份会导致 submit / message / notice_ack 的归属逻辑全部重写。
 *
 * payload 字段与原后端完全一致：
 *   学生： { openid: <学号>, uid, username, pv }
 *   管理员：{ id, username, role }            role: 0 超管 / 1 普管
 *
 * ⚠️ JWT_SECRET 必须与原服务器**同一个值**，否则已登录用户的旧 token 全部失效。
 *    在云函数配置里设环境变量：JWT_SECRET / JWT_EXPIRES_IN（默认 7d）。
 */

const jwt = require('jsonwebtoken');
const { ApiError, Codes } = require('./response');

const SECRET = process.env.JWT_SECRET || 'radio-station-default-secret';
const EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

function sign(payload) {
  return jwt.sign(payload, SECRET, { expiresIn: EXPIRES_IN });
}

function verify(token) {
  return jwt.verify(token, SECRET);
}

/** 从 ctx 里取出并通过校验的 payload；失败抛 40101 */
function decodeToken(ctx) {
  if (!ctx || !ctx.token) throw new ApiError(Codes.UNAUTHORIZED, '请先登录');
  try {
    return verify(String(ctx.token).replace(/^Bearer\s+/i, ''));
  } catch (e) {
    throw new ApiError(Codes.UNAUTHORIZED, '登录已过期，请重新登录');
  }
}

/**
 * 学生态：等价于原 userAuth
 * 注入 ctx.user = { openid, uid, username }
 *
 * ⚠️ 额外做 `assertTokenFresh(payload)`（与原中间件一致）：
 *    账号被禁用 / 删除 / 密码已变更 → 40101，旧 token 立刻作废（最多迟 30 秒，靠实例内状态缓存）。
 *    老微信用户（payload 无 username）不参与，直接放行。
 *
 * ⚠️ 因含数据库校验，**本函数是异步的，调用方必须 await**。
 * ⚠️ 对 services 层用**惰性 require**：lib 层不应在顶层依赖 services 层，
 *    否则 services 里任一模块加载失败会把整个 handler 拖挂（回落到笼统的 50001）。
 */
async function requireUser(ctx) {
  const payload = decodeToken(ctx);
  if (!payload.openid) throw new ApiError(Codes.UNAUTHORIZED, '请先登录');
  ctx.user = { openid: payload.openid, uid: payload.uid, username: payload.username, pv: payload.pv };
  ctx.payload = payload;
  await require('../services/studentAccount').assertTokenFresh(payload);
  return ctx.user;
}

/**
 * 首登强制改密（2026-12-11，与 src/middlewares/auth.js 同口径）：
 * 拿初始密码（`user` + 学号，公开可猜）登录时，只放行这两个接口。
 * 云端 ctx.path 是完整路径，含 `/admin` 前缀。
 */
const DEFAULT_PWD_ALLOW = new Set(['/admin/change-password', '/admin/logout']);

/**
 * 管理态：等价于原 adminAuth
 *
 * ⚠️ 角色**以库为准**（2026-11-02 修「切角色不同步」）：
 *    token 里的 `role` 只是签发那一刻的快照，超管在「账号管理」改完角色，
 *    旧 token 里还是老值 —— 降权的人照样能调 asSuper，升权的人永远进不去。
 *    入口（index.js）已经查好一份最新的行放进 `ctx.adminLive`，这里优先用它；
 *    `ctx.adminLive === null` = 那个人已被删除（入口显式写 null）⇒ 40101；
 *    `undefined` = 没走入口（脚直调 handler），才退回 payload 里的旧口径。
 */
function requireAdmin(ctx) {
  const payload = decodeToken(ctx);
  if (!payload.id || !payload.username) throw new ApiError(Codes.UNAUTHORIZED, '请先登录');
  const live = ctx && ctx.adminLive;
  /**
   * 删除即失效（2026-12-11，与 src/middlewares/auth.js 同口径）：
   * 入口 index.js 对每个 admin token 都预取一次 admin 行 —— 查到是对象，查不到显式写 null。
   * 所以 **null 不等于「没预取」，而是「这个人已经被删了」**。
   * 以前 null 就退回 payload 里的 role 快照：管理员被删后，他那枚 7 天 token 还能调
   * asSuper（改账号、改开关、删数据），甚至能反手删掉删他的人。现在直接判身份失效。
   * ⚠️ `undefined` 才是「没走入口」（脚本直调 handler / 单测手造 ctx），保持旧口径，
   *    否则云端的 test-*.js 会整片变成 40101。
   */
  if (live === null) throw new ApiError(Codes.UNAUTHORIZED, '账号已删除，请重新登录');
  /**
   * id 复用兜底：预取到的行要不是同一个人（自增回绕 / 手工迁数据），
   * 旧 token 不该顺着 id 继承新账号的角色。
   */
  if (live && Number(live.id) !== Number(payload.id)) {
    throw new ApiError(Codes.UNAUTHORIZED, '账号已变更，请重新登录');
  }
  let fresh = payload;
  if (live) {
    if (live.username && payload.username && String(live.username) !== String(payload.username)) {
      throw new ApiError(Codes.UNAUTHORIZED, '账号已变更，请重新登录');
    }
    /**
     * 停用即失效（2026-12-11，与 src/middlewares/auth.js 同口径）：
     * 入口只负责把最新行放进 ctx.adminLive，这里才真正拦。之前 role 覆盖了、status 没人看，
     * 超管停用某人后，那人手里的 token 还能用到过期（伙伴端 24 个 /partner/* 接口全部可调）。
     * 抛 40101 = 登录失效，前端清 token 回登录页；再登录会被登录接口按同一状态位拦住。
     */
    if (Number(live.status) !== 1) {
      throw new ApiError(Codes.UNAUTHORIZED, '账号已停用，请联系超级管理员');
    }
    fresh = Object.assign({}, payload, {
      role: live.role,
      status: live.status,
      /**
       * 指导老师标记（2026-12-13）：只认库里的值，token 里没有这个字段。
       * 超管权限裁决（services/adminGuard）全靠它 —— 绝不能让旧 token 带进来。
       */
      isRoot: live.isRoot === true,
    });
  }
  /**
   * 首登强制改密：只放行改密与登出，其余按 40301 拦。
   * ⚠️ 用 40301 不用 40101：40101 会被前端当成登录失效清 token，改密流程就断了。
   * 存量 token 没有 `pwdDefault` 字段，`=== true` 判断天然放行。
   */
  if (payload.pwdDefault === true
    && !DEFAULT_PWD_ALLOW.has(String((ctx && ctx.path) || '').toLowerCase())) {
    throw new ApiError(Codes.FORBIDDEN, '请先修改初始密码后再继续');
  }
  ctx.admin = fresh;
  ctx.payload = payload;
  return fresh;
}

/** 仅超管：等价于原 requireSuperAdmin（role!==0 → 40301） */
function requireSuperAdmin(ctx) {
  const admin = ctx.admin || requireAdmin(ctx);
  if (Number(admin.role) !== 0) throw new ApiError(Codes.FORBIDDEN, '仅超级管理员可操作');
  return admin;
}

module.exports = { sign, verify, decodeToken, requireUser, requireAdmin, requireSuperAdmin, SECRET, EXPIRES_IN };
