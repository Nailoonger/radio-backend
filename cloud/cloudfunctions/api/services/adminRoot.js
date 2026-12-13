'use strict';

/**
 * 指导老师唯一性（云端，2026-12-13）
 *
 * 与 `src/services/adminRootService.js` 同规则，数据源换成云数据库的 admin 集合。
 * `isRoot` 没有任何接口可写 ⇒ 只能靠这里回填 / 纠偏。
 *
 * 调用点：`/admin/login` 一开始（幂等，正常情况一次读、零写）。
 * 云函数没有「启动钩子」，登录是唯一稳定会跑到的入口；不放在每个请求里，
 * 因为那是「每个管理端请求都写一次库」的代价。
 */

const { C, findAllPaged, updateById } = require('../lib/db');

function preferredUsername() {
  return process.env.INIT_ADMIN_USERNAME || '';
}

const byId = (a, b) => Number(a.id) - Number(b.id);

async function ensureSingleRoot() {
  const all = await findAllPaged(C.ADMIN, {});
  const roots = all.filter((a) => Number(a.isRoot) === 1).sort(byId);

  if (roots.length > 1) {
    const keep = roots[0];
    for (const extra of roots.slice(1)) {
      // eslint-disable-next-line no-await-in-loop
      await updateById(C.ADMIN, extra._id, { isRoot: 0, updateTime: new Date() });
      console.warn(`[root] 发现多个指导老师，已把 ${extra.username}(id=${extra.id}) 降为普通超管`);
    }
    return normalize(keep);
  }

  if (roots.length === 1) return normalize(roots[0]);

  const want = preferredUsername();
  let pick = want ? all.find((a) => String(a.username) === want) : null;
  if (!pick) pick = all.filter((a) => Number(a.role) === 0).sort(byId)[0];
  if (!pick) {
    console.warn('[root] 库里没有任何 role=0 账号，无法回填指导老师（跳过）');
    return null;
  }
  await updateById(C.ADMIN, pick._id, { isRoot: 1, role: 0, status: 1, updateTime: new Date() });
  console.warn(`[root] 已把 ${pick.username}(id=${pick.id}) 回填为唯一指导老师`);
  return { ...pick, isRoot: 1, role: 0, status: 1 };
}

async function normalize(row) {
  if (Number(row.role) === 0 && Number(row.status) === 1) return row;
  await updateById(C.ADMIN, row._id, { role: 0, status: 1, updateTime: new Date() });
  console.warn(`[root] 指导老师 ${row.username}(id=${row.id}) 的角色 / 状态被改坏，已拉回 role=0 / status=1`);
  return { ...row, role: 0, status: 1 };
}

module.exports = { ensureSingleRoot };
