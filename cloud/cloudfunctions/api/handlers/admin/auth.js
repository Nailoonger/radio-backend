'use strict';

/**
 * 管理端 · 登录 / 当前管理员 / 改密 / 退出
 * 迁移自 src/controllers/admin/authController.js —— 返回体逐字段一致
 *
 * ⚠️ 鉴权在**路由层**（原 routes/admin.js）：`/profile`、`/change-password`、
 *    `/logout` 挂着 `adminAuth`，`/login` 是唯一免登录入口。
 *    云函数没有中间件层，所以由 handler 第一行调 `asAdmin(ctx)` 补齐。
 *
 * ⚠️ 与原实现的一处**有意偏离**：原 `/admin/login` 挂了 `loginLimiter`
 *    （按 IP 的 15 分钟窗口限流，超限返回 429）。云函数侧没有搬 —— 见
 *    `cloud/docs/stage7-admin-plan.md` §「未搬的东西」。失败仍然返回同一句
 *    「账号或密码错误」，不会泄露账号是否存在。
 */

const bcrypt = require('bcryptjs');
const { C, findOne, updateById } = require('../../lib/db');
const { ApiError, Codes } = require('../../lib/response');
const { sign } = require('../../lib/auth');
const { asAdmin, pick } = require('./_kit');
const account = require('../../services/accountPassword');
const { pwdVersionOf } = require('../../services/studentAccount');

/** 管理员的对外形状（**绝不包含 password**） */
function adminDto(row) {
  return {
    id: row.id,
    username: row.username,
    nickname: row.nickname,
    role: row.role,
    // 指导老师标记：前端据此决定「能否授予超管 / 能否看见那一行」（不进 token）
    isRoot: Number(row.isRoot) === 1,
  };
}

/** POST /admin/login   body: { username, password } */
async function login(ctx) {
  const { username, password } = ctx.body || {};
  if (!username || !password) {
    throw new ApiError(Codes.PARAM_ERROR, '请输入用户名和密码');
  }

  /**
   * 指导老师唯一性自检（2026-12-13）：云函数没有启动钩子，登录是唯一稳定会跑到的入口。
   * 幂等：恰好一行且合规时只读不写；失败不阻塞登录（回填是运维层面的兜底）。
   */
  try { await require('../../services/adminRoot').ensureSingleRoot(); }
  catch (e) { console.warn('[root] 登录自检失败（继续登录）:', (e && e.message) || e); }

  const admin = await findOne(C.ADMIN, { username: String(username).trim() });
  if (!admin) throw new ApiError(Codes.UNAUTHORIZED, '账号或密码错误');
  if (Number(admin.status) !== 1) throw new ApiError(Codes.FORBIDDEN, '账号已禁用');

  /**
   * ── 密码唯一事实源 = user.password（2026-10-31 账号密码统一）──
   *
   * 改造前这里比对的是 `admin.password`，和学生的 `user.password` 各存一份，
   * 学生一改密两边就分叉。现在统一成一份：站员用学号、老师用工号，
   * 密码都落在 user 表，学生端改一次，伙伴端和后台立刻同密码。
   *
   * ⚠️ 顺序很重要：**先校验，后补建**。
   *    存量老师还没有 user 记录，如果先补建再校验，随便一个错密码都会往 user 表写数据。
   */
  let user = await account.findUserOfAdmin(admin);
  let ok = false;
  if (user) {
    ok = await account.passwordMatches(user, password);
    if (ok) await account.bindAdminUser(admin, user);   // 顺手把 userId 回填
  } else {
    /**
     * 兜底只给「从未绑定过 user 行」的存量老师（admin.userId 为空，登录时惰性补建）。
     *
     * ⚠️ admin.userId 有值、却查不到人 = 那条 user 行**被删了**（整届清理 purge 会删）。
     *    findUserOfAdmin 这时还会按 username 再试一次（见 services/accountPassword 注释 ②），
     *    两条都空说明这个人确实不存在 —— 绝不能回退比 admin.password，
     *    那是建号时的密码镜像，等于「删掉的账号拿旧密码复活」。
     */
    if (admin.userId) {
      throw new ApiError(Codes.UNAUTHORIZED, '账号档案已失效，请联系超级管理员');
    }
    // 存量 admin（老师 / 社干）还没有 user 记录：先用旧字段校验
    ok = Boolean(admin.password) && await bcrypt.compare(String(password), admin.password);
    // 通过了才补建 —— 哈希原样搬过去，本人不需要重设密码
    if (ok) user = await account.ensureTeacherProfile(admin);
  }
  if (!ok || !user) throw new ApiError(Codes.UNAUTHORIZED, '账号或密码错误');

  /**
   * student 档案被停用 = 这个人已被广播站除名，后台/伙伴端也不该再进。
   * 之前只查 admin.status，会出现「登录成功、进去每个接口都 40101」的横跳。
   */
  if (Number(user.status) !== 1) {
    throw new ApiError(Codes.FORBIDDEN, '账号已停用，请联系广播站');
  }

  // 原实现 `await admin.save()` 会就地刷实例，返回的 admin 是「更新后」的值 —— 这里对齐
  const now = new Date();
  await updateById(C.ADMIN, admin._id, { lastLoginAt: now, updateTime: now });

  /**
   * token 结构一个字没变（id / username / role），只多带 pv 与 pwdDefault。
   * ⚠️ pv = 密码版本（pwdChangedAt 的时间戳，没改过就是 0）。
   *    云函数入口会拿它和库里的值比对 —— 改密后 pv 变了，学生端 / 伙伴端 / 后台的
   *    旧 token 会在下一次请求同时 40101，不需要任何通知机制。
   * ⚠️ pwdDefault = 还在用初始密码（pwdChangedAt 为空）。初始密码是 `user` + 学号，
   *    公开可猜 ⇒ `requireAdmin` 只放行改密与登出，前端必须先引导改密。
   */
  const isDefaultPwd = !user.pwdChangedAt;
  const token = sign({
    id: admin.id,
    username: admin.username,
    role: admin.role,
    pv: pwdVersionOf(user.pwdChangedAt),
    pwdDefault: isDefaultPwd,
  });
  return { token, isDefaultPwd, admin: adminDto(admin) };
}

/**
 * GET /admin/profile
 *
 * ⚠️ 原实现用 `attributes: ['id','username','nickname','role','lastLoginAt','createTime']`
 *    投影 —— 云数据库没有该能力，这里手工挑（`pick` 同时把 password 摘掉）。
 */
async function profile(ctx) {
  const me = asAdmin(ctx);
  const admin = await findOne(C.ADMIN, { id: Number(me.id) });
  if (!admin) throw new ApiError(Codes.UNAUTHORIZED, '账号不存在');
  const dto = pick(admin, ['id', 'username', 'nickname', 'role', 'lastLoginAt', 'createTime']);
  // 指导老师标记不进 token，只能每次从库里读（与 src/authController.profile 同口径）
  dto.isRoot = Number(admin.isRoot) === 1;
  return dto;
}

/** PUT /admin/change-password   body: { oldPassword, newPassword } */
async function changePassword(ctx) {
  const me = asAdmin(ctx);
  const { oldPassword, newPassword } = ctx.body || {};
  if (!oldPassword || !newPassword) {
    throw new ApiError(Codes.PARAM_ERROR, '请输入原密码和新密码');
  }
  if (String(newPassword).length < 6) {
    throw new ApiError(Codes.PARAM_ERROR, '新密码长度不能少于6位');
  }

  const admin = await findOne(C.ADMIN, { id: Number(me.id) });
  if (!admin) throw new ApiError(Codes.UNAUTHORIZED, '账号不存在');

  /**
   * 改密写的是 **user.password**（密码唯一事实源），不是 admin.password。
   * ⚠️ 改完 pwdChangedAt 一变，三端 token 里的 pv 就全部对不上 ——
   *    所以这里必须把新 token 一起吐回去，否则改密的人自己下一个请求就 40101。
   *    （学生端 `/user/change-password` 早就是这么做的，管理端这次补齐。）
   */
  const user = await account.findUserOfAdmin(admin);
  if (!user) throw new ApiError(Codes.NOT_FOUND, '账号资料缺失，请联系超级管理员');

  const ok = await account.passwordMatches(user, oldPassword);
  if (!ok) throw new ApiError(Codes.PARAM_ERROR, '原密码错误');

  const now = new Date();
  const hashed = await bcrypt.hash(String(newPassword), account.BCRYPT_COST);
  await updateById(C.USER, user._id, { password: hashed, pwdChangedAt: now, updateTime: now });

  // 清掉本实例的状态缓存（多实例场景靠入口直查兜底，不依赖这一步）
  try { await require('../../services/studentAccount').invalidate(user.username); } catch (e) { /* 清缓存失败不影响改密结果 */ }

  return {
    token: sign({
      id: admin.id,
      username: admin.username,
      role: admin.role,
      pv: pwdVersionOf(now),
      // 刚改完密，首登闸门必须解开
      pwdDefault: false,
    }),
  };
}

/**
 * POST /admin/logout
 * 原实现只返回一句成功文案（前端自行清 token），这里保持一致。
 */
async function logout(ctx) {
  asAdmin(ctx);
  return null;
}

module.exports = { login, profile, changePassword, logout };
