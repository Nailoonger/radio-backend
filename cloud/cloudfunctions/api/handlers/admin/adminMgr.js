'use strict';

/**
 * 管理端 · 管理员账号管理（仅超管）
 * 迁移自 src/controllers/admin/adminController.js
 *
 * ⚠️ 字段安全：原实现用 `attributes: ['id','username','nickname','role','status','lastLoginAt','createTime']`
 *    **把 password 摘掉**。云数据库没有投影能力 → 必须手工 `pick`，
 *    漏了就是把 bcrypt 哈希吐给前端。
 *
 * ⚠️ 唯一性：MySQL 有 `uk_admin_username`。云端改用 `reserveUnique('admin_username', ...)`
 *    （固定 `_id` 占位，重复写入直接报错）—— 与源实现「先 findOne 查重 + DB 唯一索引兜底」
 *    两层语义对齐。⚠️ 阶段 8 迁移时需要**为存量管理员补登记** `unique_keys`。
 */

const bcrypt = require('bcryptjs');
const { C, _, findOne, findAllPaged, updateById, removeWhere, count, parseId, reserveUnique, releaseUnique } = require('../../lib/db');
const { ApiError, Codes } = require('../../lib/response');
const { asSuper, pager, pick, anyLike, sortRows } = require('./_kit');
const account = require('../../services/accountPassword');
/** 建号唯一实现（超管/社干/站员都从学生名册来），见 services/adminAccount 头注 */
const appAccount = require('../../services/adminAccount');
/** 超管权限裁决（2026-12-13）：与 src/services/adminGuard.js 逐字同口径 */
const guard = require('../../services/adminGuard');

/** 初始口令的 bcrypt 成本（与 partner/accounts.import 同口径，见 resetPasswordBatch 注释） */
const BCRYPT_COST = 8;

/** admin 的对外字段集（**绝无 password**） */
const LIST_FIELDS = ['id', 'username', 'nickname', 'role', 'status', 'isRoot', 'lastLoginAt', 'createTime',
  'userId', 'department', 'dutyRoles'];

/** GET /admin/admin/list */
async function list(ctx) {
  const me = asSuper(ctx);
  const q = ctx.query || {};
  const { page, pageSize } = pager(q, 20);

  /**
   * 指导老师那一行只给指导老师自己看（2026-12-13 陛下定：直接隐藏）。
   * ⚠️ 过滤必须在**分页之前**：否则 total 把那一行算进去，翻页数与
   *    「共 N 个账号」立刻对不上（云端没有 SQL 投影，只能先全量再自己切）。
   */
  let rows = await findAllPaged(C.ADMIN, {});
  const kw = q.keyword ? String(q.keyword) : '';
  if (kw) rows = rows.filter((r) => anyLike(r, kw, ['username', 'nickname']));
  rows = guard.filterVisible(me, rows);
  rows = sortRows(rows, [['id', 'asc']]);

  const total = rows.length;
  const skip = (page - 1) * pageSize;
  return {
    list: rows.slice(skip, skip + pageSize).map((x) => pick(x, LIST_FIELDS)),
    total,
    page,
    pageSize,
  };
}

/**
 * POST /admin/admin/create   body: { userId, role, nickname? }
 *
 * ── 2026-10-31 第二版口径（陛下定）──
 *   **超管 / 社干 / 站员 三档一律从学生名册选人建号**，不再接受手打的工号 + 密码。
 *   理由：① 三档都是同一个人，账号就该是学号，密码就该是学生自己那份 →
 *        「一个账号登录两端」才成立；② 手打会打错学号、会建重、会落一个查不到人的野账号。
 *
 *   ⇒ 真正的实现只有一处：`services/adminAccount.createFromStudent()`。
 *     本接口和伙伴端的「批量拉人」(partner/accounts.import) 都调它，字段口径不可能分叉。
 *
 *   ⚠️ 老接口形态 `{username, password}` 不再可用 —— 这里**故意报错而不是静默忽略**，
 *      否则前端还以为建成了，实际建了一条没人认识的账号。
 */
async function create(ctx) {
  const me = asSuper(ctx);
  const body = ctx.body || {};

  const userId = Number(body.userId) || 0;
  if (!userId) {
    throw new ApiError(Codes.PARAM_ERROR,
      '超管 / 社干 / 站员都要从学生名册选人（传 userId），不再支持手打账号密码');
  }
  const roleNum = Number(body.role);
  if (!appAccount.ROLES.includes(roleNum)) {
    throw new ApiError(Codes.PARAM_ERROR, '角色必须为 0(超管) / 1(社干) / 2(站员)');
  }
  /** 授予超管 = 只有指导老师能做（2026-12-13，与直连同口径） */
  if (roleNum === 0) guard.assertCanGrantSuper(me);

  const r = await appAccount.createFromStudent({
    userId,
    role: roleNum,
    nickname: body.nickname,
  });

  return {
    id: r.id,
    username: r.username,
    nickname: body.nickname || r.name,
    role: r.role,
    userId: r.userId,
    // 空 = 用的是学生自己的密码；非空 = 刚给他落的初始密码，界面必须显示出来
    initPassword: r.initPlain || '',
  };
}

/** PUT /admin/admin/:id   body: { nickname?, status?, role?, password? } */
async function update(ctx) {
  const me = asSuper(ctx);
  const id = parseId(ctx.params.id);
  const admin = id === null ? null : await findOne(C.ADMIN, { id });
  if (!admin) throw new ApiError(Codes.NOT_FOUND, '账号不存在');

  const body = ctx.body || {};
  /**
   * 指导老师 / 超管 / 自己的裁决（2026-12-13，与直连 adminController.update 逐字同口径）。
   * ⚠️ 必须在组 patch 之前判：先写 nickname 再拒，响应失败但库里已经变了。
   */
  guard.assertCanManage(me, admin, 'update', {
    role: body.role,
    status: body.status,
    password: body.password,
  });
  const patch = { updateTime: new Date() };
  if (body.nickname !== undefined) patch.nickname = body.nickname;
  /**
   * 状态：**显式解析，不用 truthy 判断**（2026-12-10 与 src 同步）。
   * 原来 `body.status ? 1 : 0` 会把字符串 `"0"` 当成 truthy ⇒ 点「停用」实际写成「启用」。
   * 与下面 role 的 `Number()` 口径对齐：先挡空值，再按 0 / false / "false" / "off" 判停用。
   */
  if (body.status !== undefined) {
    const rawStatus = body.status;
    if (rawStatus === '' || rawStatus === null) {
      throw new ApiError(Codes.PARAM_ERROR, '状态值不能为空');
    }
    const n = Number(rawStatus);
    const off = rawStatus === false || rawStatus === 'false' || rawStatus === 'off'
      || (Number.isFinite(n) && n === 0);
    patch.status = off ? 0 : 1;
  }
  /**
   * 角色：三档写满，非法值**报错**而不是静默忽略（2026-11-02）
   * ⚠️ `Number('')` 等于 0 —— 空字符串会被算成「超级管理员」，这是最危险的一种静默漂移，
   *    所以先挡空值再 Number。
   */
  if (body.role !== undefined) {
    const rawRole = body.role;
    const nextRole = Number(rawRole);
    if (rawRole === '' || rawRole === null || ![0, 1, 2].includes(nextRole)) {
      throw new ApiError(Codes.PARAM_ERROR, '角色必须为 0(超管) / 1(社干) / 2(站员)');
    }
    // 站员的身份必须挂在学生档案上，否则排班/考勤查不到这个人
    if (nextRole === 2 && !admin.userId) {
      throw new ApiError(Codes.PARAM_ERROR, '改成站员前，这个账号必须先关联学生档案');
    }
    /**
     * ⚠️ 最后一位超管不许被降级（2026-11-02）：与 remove 的「系统至少保留一个超管」
     *    是同一道保护。原来是「能改不能删」—— 唯一超管把自己改成社干，
     *    系统就再没人能进系统管理（账号 / 开关 / 设置全部锁死，且无法自救）。
     * ⚠️ 与直连侧 `src/controllers/admin/adminController.js#update` 逐条对齐。
     */
    if (Number(admin.role) === 0 && nextRole !== 0) {
      const others = await count(C.ADMIN, { role: 0, id: _.neq(admin.id) });
      if (others === 0) {
        throw new ApiError(Codes.FORBIDDEN, '系统至少保留一个超级管理员，不能把最后一位超管改成别的角色');
      }
    }
    patch.role = nextRole;
  }
  if (body.password) {
    if (String(body.password).length < 6) {
      throw new ApiError(Codes.PARAM_ERROR, '密码长度不能少于6位');
    }
    const hashed = await bcrypt.hash(String(body.password), 10);
    /**
     * admin.password 仍然写（MySQL 是 NOT NULL，且回滚时用得上），
     * 但**真正生效的是 user.password** —— 密码唯一事实源已经搬过去了。
     *
     * ⚠️ 写 user 的同时要升 pwdChangedAt：这个人三端的旧 token 下一次请求会全部 40101。
     *    「管理员重置密码 = 把人踢下线」是刻意的，不是副作用。
     */
    patch.password = hashed;

    let target = await account.findUserOfAdmin(admin);
    if (!target) target = await account.ensureTeacherProfile(admin);   // 存量老师：顺手补建
    if (!target) throw new ApiError(Codes.NOT_FOUND, '账号资料缺失，无法重置密码');

    const now = new Date();
    await updateById(C.USER, target._id, { password: hashed, pwdChangedAt: now, updateTime: now });
    try { await require('../../services/studentAccount').invalidate(target.username); }
    catch (e) { /* 清缓存失败不影响重置结果，入口直查会兜住 */ }
  }

  await updateById(C.ADMIN, admin._id, patch);
  const next = { ...admin, ...patch };
  return {
    id: next.id,
    username: next.username,
    nickname: next.nickname,
    role: next.role,
    status: next.status,
  };
}

/** DELETE /admin/admin/:id */
async function remove(ctx) {
  const me = asSuper(ctx);
  const id = parseId(ctx.params.id);
  if (id !== null && id === Number(me.id)) {
    throw new ApiError(Codes.FORBIDDEN, '不能删除自己');
  }
  const admin = id === null ? null : await findOne(C.ADMIN, { id });
  if (!admin) throw new ApiError(Codes.NOT_FOUND, '账号不存在');

  /** 指导老师谁都不能删；超管只能由指导老师删（2026-12-13） */
  guard.assertCanManage(me, admin, 'delete');

  if (Number(admin.role) === 0) {
    // 检查是否还有其它超级管理员
    const otherSuper = await count(C.ADMIN, { role: 0, id: _.neq(admin.id) });
    if (otherSuper === 0) {
      throw new ApiError(Codes.FORBIDDEN, '系统至少保留一个超级管理员');
    }
  }

  await removeWhere(C.ADMIN, { id });
  // 删主记录必须同步释放唯一键（否则孤儿键挡住后续同名新建）
  await releaseUnique('admin', admin.username);

  /**
   * ── 老师的 user 记录要跟着删（2026-10-31 账号密码统一）──
   *
   * 密码搬到 user 表之后，admin 行删了但 user 行还留着，那个工号就被永久占住 ——
   * 再想建同名账号会直接撞「用户名已被占用」，而且没有任何地方能清掉它。
   *
   * ⚠️ 站员（role=2）**绝不能**删 user 行：他的身份首先是学生，
   *    伙伴身份只是第二角色。删了站员身份，他还要用同一个学号登学生端。
   * ⚠️ 只在 kind=teacher 且没有别的 admin 还指向这条 user 时才删。
   */
  if (Number(admin.role) !== 2 && admin.userId) {
    try {
      const u = await findOne(C.USER, { id: Number(admin.userId) });
      if (u && String(u.kind || 'student') === 'teacher') {
        const others = await count(C.ADMIN, { userId: Number(admin.userId) });
        if (others === 0) {
          await removeWhere(C.USER, { id: Number(admin.userId) });
          await releaseUnique('user_name', u.username);
        }
      }
    } catch (e) {
      // 清理失败不能把「账号已删除」这个既定结果变成报错
      console.warn('[admin] 删除账号后清理 user 记录失败', admin.id, admin.userId, (e && e.message) || e);
    }
  }

  return null;
}

/**
 * POST /admin/admin/reset-password/batch   body: { range: 'all'|'cadre'|'staff'|'todo' }
 *
 * 批量把伙伴账号的密码重置回「user + 学号」——伙伴端「批量重置」抽屉的落地接口。
 *
 * ⚠️ 为什么不在前端循环 PUT：
 *    每次 PUT 都是一次网络往返 + 一次 bcrypt，几十人就是几十次串行请求，小程序上必卡；
 *    这里一轮取全量、只发一次请求，且**失败即整条报错**，不会中途静默断在某一半。
 *
 * ⚠️ cost 用 8（与 partner/accounts.import 同口径）：重置就是回到初始状态，
 *    初始口令形态本来就是可预测的「user+学号」，不是永久口令；
 *    用户自己改密后由 update 接口升到 10。cost 10 × 200 人会撞云函数执行时长。
 *
 * ⚠️ 不排除调用者自己：JWT 不会因为改密码而失效，所以不会把人立刻踢出去；
 *    真踢出去的是「下次登录」，前端在确认文案里已说明。
 */
async function resetPasswordBatch(ctx) {
  const me = asSuper(ctx);
  const b = ctx.body || {};
  const RANGES = ['all', 'cadre', 'staff', 'todo'];
  const range = RANGES.includes(String(b.range)) ? String(b.range) : 'todo';

  const all = await findAllPaged(C.ADMIN, {});
  const target = all.filter((a) => {
    if (!a || !a.username) return false;
    /**
     * 指导老师永不参与；非 root 操作者也不能重置任何超管的密码（2026-12-13）。
     * 批量接口不抛错（一次重置几十人，为一个人整体失败更糟），直接跳过。
     */
    if (!guard.canResetPassword(me, a)) return false;
    if (range === 'cadre') return Number(a.role) === 1;   // 社干
    if (range === 'staff') return Number(a.role) === 2;   // 站员
    // 待激活：账号启用着、但从来没登录过（发了账号人还没进来）
    if (range === 'todo') return Number(a.status) === 1 && !a.lastLoginAt;
    return true;
  });

  // 一次最多 200（与 import 同上限）；超出的部分不静默吞掉，回 truncated 让前端提示
  const BATCH_MAX = 200;
  const hits = target.slice(0, BATCH_MAX);
  const now = new Date();
  const done = [];

  for (const a of hits) {
    const plain = `user${String(a.username).trim()}`;
    const hashed = await bcrypt.hash(plain, BCRYPT_COST);
    await updateById(C.ADMIN, a._id, {
      password: hashed,
      initPwd: true,
      updateTime: now,
    });
    /**
     * ⚠️ 账号统一之后**必须同时写 user.password**，否则这个接口是空转的：
     *    登录只读 user.password，只改 admin.password 等于「重置了但密码没变」，
     *    而且不报错 —— 这是最难查的一类 bug。
     * ⚠️ 同时升 pwdChangedAt：被重置的人三端的旧 token 下次请求直接 40101。
     *    批量重置本来就是为了「把他的号收回来」，踢下线是目的不是副作用。
     */
    const target = await account.findUserOfAdmin(a);
    if (target) {
      await updateById(C.USER, target._id, { password: hashed, pwdChangedAt: now, updateTime: now });
      try { await require('../../services/studentAccount').invalidate(target.username); }
      catch (e) { /* 清缓存失败不影响重置结果，入口直查会兜住 */ }
    } else {
      // 存量老师没有 user 行：顺手补建一条，否则重置在他身上同样不生效
      const made = await account.ensureTeacherProfile(a);
      if (made) {
        await updateById(C.USER, made._id, { password: hashed, pwdChangedAt: now, updateTime: now });
        try { await require('../../services/studentAccount').invalidate(made.username); }
        catch (e) { /* 同上 */ }
      }
    }
    done.push({ id: a.id, username: a.username, name: a.nickname || a.username });
  }

  return {
    range,
    resetCount: done.length,
    total: target.length,
    truncated: target.length > BATCH_MAX,
    list: done,
    // ⚠️ 不回明文：所有账号都是同一条规则，界面直接说规则即可
    passwordRule: '初始密码 = user + 学号',
  };
}

module.exports = { list, create, update, remove, resetPasswordBatch };
