'use strict';

/**
 * 超管权限裁决（云端，2026-12-13）
 *
 * 与 `src/services/adminGuard.js` **逐字同口径**：指导老师唯一、超管平级互不可管、
 * 指导老师自己只留昵称 / 密码。改一处必须一起改，否则 direct 与 cloud 两种模式
 * 会出现「同一个操作一边成功一边 40301」。
 *
 * ⚠️ 云端的字段是 camelCase：`isRoot`（MySQL 侧叫 `is_root`，模型映射过）。
 */

const { ApiError, Codes } = require('../lib/response');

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

function isRoot(actor) {
  if (!actor) return false;
  const v = actor.isRoot === undefined ? actor.is_root : actor.isRoot;
  return Number(v) === 1;
}

function rootFlag(target) {
  return isRoot(target);
}

/** 非 root 的账号列表里没有指导老师那一行（在分页**之前**过滤） */
function filterVisible(actor, rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (isRoot(actor)) return list;
  return list.filter((r) => !rootFlag(r));
}

function assertCanGrantSuper(actor) {
  if (!isRoot(actor)) throw deny(TEXT.grant);
}

function assertCanManage(actor, target, action, patch) {
  if (!target) return;
  const p = patch || {};
  const self = Number(actor && actor.id) === Number(target.id);
  const touchRoleOrStatus = p.role !== undefined || p.status !== undefined;

  if (rootFlag(target)) {
    if (!self) throw deny(TEXT.rootLocked);
    if (action === 'delete' || touchRoleOrStatus) throw deny(TEXT.rootSelf);
    if (action === 'update' && p.password) throw deny(TEXT.rootPwd);
    return;
  }

  // 目标是超管、操作者不是指导老师 → 一律拒（**自己那行除外**：改自己的昵称 / 密码仍允许）
  if (Number(target.role) === 0 && !isRoot(actor) && !self) throw deny(TEXT.superPeer);

  // 授予超管 = 只有指导老师能批：把别人的 role 写成 0 也算「授予」
  if (p.role !== undefined && Number(p.role) === 0 && !isRoot(actor)) throw deny(TEXT.grant);

  if (self && action === 'delete') throw deny(TEXT.self);
  if (self && action === 'update' && touchRoleOrStatus) throw deny(TEXT.self);
}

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
