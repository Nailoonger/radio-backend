'use strict';

const { verify } = require('../utils/jwt');
const { fail, Codes } = require('../utils/response');
const accountService = require('../services/studentAccountService');
const adminLive = require('../services/adminLiveService');

/**
 * 首登强制改密（2026-12-11）：拿初始密码进来时，只放行这两个接口。
 * 路径是 router 内的相对路径（`/api/admin` 已被 app.js 摘掉）。
 */
const DEFAULT_PWD_ALLOW = new Set(['/change-password', '/logout']);

/**
 * 解析 Authorization: Bearer <token>
 */
function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  return null;
}

/**
 * 小程序用户鉴权中间件
 * 通过 Authorization 头传递 token，token 中包含 { openid }
 *
 * 学生账号的 token 额外带 { uid, username, pv }：
 *   · username 存在 = 走账号体系，需要校验账号是否被停用 / 密码是否已变更
 *     （改密或被管理员重置后旧 token 立刻作废，最多迟 30 秒，靠 30s 状态缓存）
 *   · 老微信用户的 token 只有 openid，不做额外校验，行为与改造前完全一致
 */
async function userAuth(req, res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      return fail(res, Codes.UNAUTHORIZED, '请先登录', 401);
    }

    let payload;
    try {
      payload = verify(token);
    } catch (e) {
      return fail(res, Codes.UNAUTHORIZED, 'token已过期或无效', 401);
    }
    if (!payload.openid) {
      return fail(res, Codes.UNAUTHORIZED, 'token无效', 401);
    }

    // openid 在账号体系下就是「账号本身」，存量按 openid 归属的逻辑不用改
    req.user = {
      openid: payload.openid,
      uid: payload.uid || null,
      username: payload.username || null,
    };

    try {
      await accountService.assertTokenFresh(payload);
    } catch (e) {
      return fail(res, e.code || Codes.UNAUTHORIZED, e.message || '登录状态已失效', e.httpStatus || 401);
    }

    return next();
  } catch (e) {
    return next(e);
  }
}

/**
 * 管理员鉴权中间件
 * token 中包含 { id, username, role }
 */
/**
 * 管理端鉴权中间件（2026-10-31：改为异步，加密码版本校验）
 *
 * ⚠️ 为什么要异步：改密后要「所有端立刻失效」，必须查一次库比对 pv。
 *    Express 的 async 中间件不会自动把异常交给 next，所以这里全程 try/catch 自己兜。
 * ⚠️ 与云端 `index.js` 入口的统一前置校验同一条口径（两处逻辑必须一致，
 *    否则 direct / cloud 两种模式下「改密即失效」的行为会不一样）。
 */
async function adminAuth(req, res, next) {
  const token = extractToken(req);
  if (!token) {
    return fail(res, Codes.UNAUTHORIZED, '请先登录管理后台', 401);
  }

  let payload;
  try {
    payload = verify(token);
  } catch (e) {
    return fail(res, Codes.UNAUTHORIZED, 'token已过期或无效', 401);
  }
  if (!payload.id || !payload.username) {
    return fail(res, Codes.UNAUTHORIZED, 'token无效', 401);
  }

  try {
    // 不走缓存：30 秒窗口在「改密即失效」面前是不允许的
    await accountService.assertTokenFreshStrict(payload);
    /**
     * 角色**以库为准**（2026-11-02 修「切角色不同步」，与云端 lib/auth + services/adminLive 同口径）：
     * token 里的 role 是签发那一刻的快照，超管在「账号管理」改完角色后它不会变 ⇒
     * 降权的人旧 token 照样过 requireSuperAdmin，升权的人永远进不去。
     * 查不到行（null）= 这个人已被删，不再回退旧 role —— 见下方「删除即失效」。
     */
    const live = await adminLive.resolve(payload);
    /**
     * 删除即失效（2026-12-11，陛下定：账号一删，卡立即作废）：
     * `live === null` 只可能是「admin 行已经不存在」—— token 里的 id 签发时一定来自一条真行。
     * 以前这里沿用 token 里的 role 快照放行，等于「人删了，他手里那枚 7 天 token 还能用」，
     * 甚至能反过来把删他的人再删一遍。现在直接判身份失效。
     * 用 401 不用 403：前端收到 401 会清 token 回登录页，403 会停在页面上反复点。
     */
    if (!live) {
      return fail(res, Codes.UNAUTHORIZED, '账号已删除，请重新登录', 401);
    }
    /**
     * id 复用兜底：万一自增回绕 / 手工迁数据让同一个 id 换了个主人，
     * 旧 token 不该顺着 id 继承新账号的角色。
     */
    if (live.username && payload.username && String(live.username) !== String(payload.username)) {
      return fail(res, Codes.UNAUTHORIZED, '账号已变更，请重新登录', 401);
    }
    /**
     * 停用即失效（2026-12-11）：
     * 之前这里只把 `status` 拷进 req.admin，全库没有一处校验它 —— 超管把某个站员停用后，
     * 那人手里的 token 还能用满 7 天（requireAdmin 照过）。现在以库为准拦掉。
     * 用 401 而不是 403：停用属于「身份失效」，前端应清本地 token 回登录页，
     * 否则用户会停在页面上反复点、每次都弹同一句。
     */
    if (Number(live.status) !== 1) {
      return fail(res, Codes.UNAUTHORIZED, '账号已停用，请联系超级管理员', 401);
    }
    req.admin = Object.assign({}, payload, {
      role: live.role,
      status: live.status,
      /**
       * 指导老师标记（2026-12-13）：**只认库里的值**，token 里没有这个字段。
       * 超管权限裁决（services/adminGuard）全靠它，所以绝不能让前端 / 旧 token 带进来。
       */
      isRoot: live.isRoot === true,
    });

    /**
     * 首登强制改密（2026-12-11）
     *
     * 背景：初始密码 = `user` + 学号，学号是公开信息。以前"首次登录强制改密"只写在
     * 伙伴端账号页的文案里，登录链路一行判断都没有 —— 猜中学号就能拿到超管权限并一直用。
     *
     * 做法：登录签发时把 `pwdDefault` 写进 token，这里按标记拦。只放行改密与登出，
     * 改密接口会吐回 `pwdDefault: false` 的新 token，前端换掉即可。
     *
     * ⚠️ 用 40301 而不是 401：401 会被前端当成"登录失效"清 token 回登录页，
     *    改密流程就断了。存量 token 没有这个字段，按 `=== true` 判断天然放行。
     */
    if (payload.pwdDefault === true && !DEFAULT_PWD_ALLOW.has(String(req.path || '').toLowerCase())) {
      return fail(res, Codes.FORBIDDEN, '请先修改初始密码后再继续', 200);
    }
  } catch (e) {
    return fail(res, Codes.UNAUTHORIZED, (e && e.message) || '登录已失效，请重新登录', 401);
  }
  return next();
}

module.exports = { userAuth, adminAuth, extractToken };
