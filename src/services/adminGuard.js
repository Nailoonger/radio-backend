'use strict';

/**
 * 超管权限裁决（2026-12-13 陛下定稿）
 *
 * 「指导老师」= `admin.is_root = 1` 的唯一一行。规则只有三句：
 *   ① 指导老师固定唯一，不做转让，也没有任何接口能写 is_root；
 *   ② 超管平级：管不了任何同 role=0 的人，也看不见指导老师（列表出口过滤）；
 *   ③ 指导老师自己也只留昵称、密码两个口子 —— 角色 / 状态 / 删除永久锁死。
 *
 * ⚠️ 与云端 `cloud/cloudfunctions/api/services/adminGuard.js` 逐字同口径，改一处要一起改。
 * ⚠️ 这个文件只做「谁能动谁」；「怎么改」仍然留在 controller / handler 里。
 * ⚠️ 前端只是提前少画按钮，真正的闸永远在这里 —— 前端可以被绕过，服务端不能。
 */

const { ApiError, Codes } = require('../utils/response');

/** 拒绝文案只在这里写一次：直连 / 云端 / 前端 toast 用的是同一句 */
const TEXT = {
  rootLocked: '指导老师账号只能由本人改昵称',
  rootSelf: '指导老师的角色 / 状态永久锁定',
  rootPwd: '指导老师的密码请在「修改密码」里改（要验证旧密码）',
  superPeer: '超管之间不能互相管理，请联系指导老师',
  self: '不能停用 / 降级 / 删除自己',
  grant: '只有指导老师能调整超管',
};

function deny(message) {
  return new ApiError(Codes.FORBIDDEN, message);
}

/** 这个人是不是指导老师（accept 库行 / req.admin / ctx.admin 三种形状） */
function isRoot(actor) {
  if (!actor) return false;
  const v = actor.isRoot === undefined ? actor.is_root : actor.isRoot;
  return Number(v) === 1;
}

/** 目标行是不是 is_root=1（同样 accept 两种字段名） */
function rootFlag(target) {
  return isRoot(target);
}

/**
 * 列表出口过滤：非 root 的账号列表里**没有**指导老师那一行。
 *
 * ⚠️ 必须发生在服务端：放前端藏，翻页数 / total / 导出三处口径立刻分叉。
 * @param {object} actor req.admin / ctx.admin
 * @param {Array} rows
 */
function filterVisible(actor, rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (isRoot(actor)) return list;
  return list.filter((r) => !rootFlag(r));
}

/** 只有指导老师能授予 / 撤销超管（create 传 role=0、把某人升成 role=0） */
function assertCanGrantSuper(actor) {
  if (!isRoot(actor)) throw deny(TEXT.grant);
}

/**
 * 对某个目标行执行 action 前的裁决。
 *
 * @param {object} actor  req.admin / ctx.admin（必须有 id / role / isRoot）
 * @param {object} target 库里的 admin 行（必须有 id / role / isRoot）
 * @param {'update'|'delete'} action
 * @param {object} [patch] action=update 时**将要写入**的字段（用来判「动没动角色 / 状态 / 密码」）
 */
function assertCanManage(actor, target, action, patch) {
  if (!target) return;
  const p = patch || {};
  const self = Number(actor && actor.id) === Number(target.id);
  const touchRoleOrStatus = p.role !== undefined || p.status !== undefined;

  // ① 指导老师：谁都不能动，本人也只放行昵称
  if (rootFlag(target)) {
    if (!self) throw deny(TEXT.rootLocked);
    if (action === 'delete' || touchRoleOrStatus) throw deny(TEXT.rootSelf);
    if (action === 'update' && p.password) throw deny(TEXT.rootPwd);
    return;
  }

  // ② 目标是超管、操作者不是指导老师 → 一律拒（**自己那行除外**：改自己的昵称 / 密码仍允许）
  if (Number(target.role) === 0 && !isRoot(actor) && !self) throw deny(TEXT.superPeer);

  /**
   * ③ 授予超管 = 只有指导老师能批：把别人的 role 写成 0 也算「授予」。
   * ⚠️ 判的是**要写成什么**，不是「现在是什么」—— 只看当前 role 会漏掉
   *    「超管把社干提成超管」这条最危险的路径。
   */
  if (p.role !== undefined && Number(p.role) === 0 && !isRoot(actor)) throw deny(TEXT.grant);

  // ④ 自己：不能删、不能停用 / 降级（改昵称、重置自己的密码仍允许）
  if (self && action === 'delete') throw deny(TEXT.self);
  if (self && action === 'update' && touchRoleOrStatus) throw deny(TEXT.self);
}

/**
 * 批量重置密码时的单行判断（不抛错，直接跳过）。
 *
 * 规则：指导老师永不参与；非 root 操作者也不能重置任何超管的密码。
 * @returns {boolean} true = 这一行可以被这次批量重置碰到
 */
function canResetPassword(actor, target) {
  if (!target) return false;
  if (rootFlag(target)) return false;
  if (Number(target.role) === 0 && !isRoot(actor)) return false;
  return true;
}

module.exports = {
  TEXT,
  isRoot,
  filterVisible,
  assertCanGrantSuper,
  assertCanManage,
  canResetPassword,
};
