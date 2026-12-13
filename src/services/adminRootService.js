'use strict';

/**
 * 指导老师（`admin.is_root = 1`）的唯一性维护（2026-12-13）
 *
 * 不变量：**全库有且仅有一行 is_root=1**，且它必然 role=0 / status=1。
 *
 * 为什么需要它：这一列不能由任何接口写（否则超管可以给自己提权），
 * 那么「谁是指导老师」就只能靠迁移 / 启动自检来定。这里就是那个唯一出口。
 *
 * 三个场景：
 *   · 迁移后第一次启动：0 行 → 按 INIT_ADMIN_USERNAME 找，找不到取 id 最小的 role=0；
 *   · 误操作 / 手工改库搞出两行：只留 id 最小那行，其余清零；
 *   · 有人把 is_root 行停用了 / 降级了：拉回 role=0 / status=1。
 * 三种情况**都打 warn**，不静默 —— 静默的自动修复比不修更难查。
 *
 * ⚠️ 幂等：恰好一行且字段都合规时**不写库**（启动路径上每 30 秒一次也不该产生写）。
 * ⚠️ 云端同名服务：`cloud/cloudfunctions/api/services/adminRoot.js`（数据源不同，规则一致）。
 */

const { Admin } = require('../models');

/** 部署配置里的管理员账号名（seed 建的那个），用作回填首选 */
function preferredUsername() {
  try {
    const config = require('../config');
    return (config.initAdmin && config.initAdmin.username) || process.env.INIT_ADMIN_USERNAME || '';
  } catch (e) {
    return process.env.INIT_ADMIN_USERNAME || '';
  }
}

/**
 * 保证「恰好一位指导老师」。启动时调用一次，登录时也可安全再调。
 * @returns {Promise<object|null>} 那一行；一个 role=0 都没有时返回 null（不阻塞启动）
 */
async function ensureSingleRoot() {
  const roots = await Admin.findAll({ where: { isRoot: 1 }, order: [['id', 'ASC']] });

  if (roots.length > 1) {
    const keep = roots[0];
    for (const extra of roots.slice(1)) {
      // eslint-disable-next-line no-await-in-loop
      await Admin.update({ isRoot: 0 }, { where: { id: extra.id } });
      console.warn(`[root] 发现多个指导老师，已把 ${extra.username}(id=${extra.id}) 降为普通超管`);
    }
    return normalize(keep);
  }

  if (roots.length === 1) return normalize(roots[0]);

  // 0 行：优先按部署配置的账号名，其次 id 最小的 role=0
  const want = preferredUsername();
  let pick = want ? await Admin.findOne({ where: { username: want } }) : null;
  if (!pick) pick = await Admin.findOne({ where: { role: 0 }, order: [['id', 'ASC']] });
  if (!pick) {
    console.warn('[root] 库里没有任何 role=0 账号，无法回填指导老师（跳过）');
    return null;
  }
  pick.isRoot = 1;
  if (Number(pick.role) !== 0) pick.role = 0;
  if (Number(pick.status) !== 1) pick.status = 1;
  await pick.save();
  console.warn(`[root] 已把 ${pick.username}(id=${pick.id}) 回填为唯一指导老师`);
  return pick;
}

/** 那一行必须是 role=0 / status=1：有人手工改坏了，这里拉回来（并打 warn） */
async function normalize(row) {
  let dirty = false;
  if (Number(row.role) !== 0) { row.role = 0; dirty = true; }
  if (Number(row.status) !== 1) { row.status = 1; dirty = true; }
  if (dirty) {
    await row.save();
    console.warn(`[root] 指导老师 ${row.username}(id=${row.id}) 的角色 / 状态被改坏，已拉回 role=0 / status=1`);
  }
  return row;
}

module.exports = { ensureSingleRoot, preferredUsername };
