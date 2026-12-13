'use strict';

/**
 * 指导老师保底脚本（2026-12-13）
 *
 * 为什么必须有它：`admin.is_root` 没有任何接口可写。老师把密码忘干净、或者
 * 那个账号被误停用 / 误降级的那天，全站就没有第二个人能进系统管理 —— 这是这套设计
 * 唯一的死门。这个脚本就是那扇后门（只能上服务器跑）。
 *
 * 用法（项目根目录，走 .env 里的库）：
 *   node scripts/admin-root.js show                       # 现在是哪一位
 *   node scripts/admin-root.js set teacher                # 换人（把 is_root 移过去）
 *   node scripts/admin-root.js reset-password 新密码       # 重置指导老师密码（同时踢下线）
 *   node scripts/admin-root.js enable                     # 修复被停用 / 降级
 *   node scripts/admin-root.js init                       # 按启动自检规则回填
 *
 * ⚠️ reset-password 会同时写 admin.password 与 user.password（密码唯一事实源），
 *    并升 pwdChangedAt ⇒ 他三端的旧 token 下一次请求全部失效，必须重新登录。
 * ⚠️ 这个脚本不经过任何 HTTP 鉴权，服务器权限就是它的权限。
 */

process.env.NODE_ENV = process.env.NODE_ENV || 'production';

const bcrypt = require('bcryptjs');
const { sequelize, Admin, User } = require('../src/models');
const rootService = require('../src/services/adminRootService');

async function currentRoot() {
  return Admin.findOne({ where: { isRoot: 1 }, order: [['id', 'ASC']] });
}

async function show() {
  const row = await currentRoot();
  if (!row) {
    console.log('当前没有指导老师（is_root=1 的行）。跑 `node scripts/admin-root.js init` 回填。');
    return;
  }
  console.log(`指导老师：${row.nickname || ''} ${row.username}  id=${row.id}  role=${row.role}  status=${row.status}`);
  console.log(`最近登录：${row.lastLoginAt ? row.lastLoginAt.toISOString() : '从未登录'}`);
}

async function setRoot(username) {
  const name = String(username || '').trim();
  if (!name) throw new Error('用法：node scripts/admin-root.js set <username>');
  const target = await Admin.findOne({ where: { username: name } });
  if (!target) throw new Error(`找不到账号 ${name}`);
  if (Number(target.role) !== 0) throw new Error(`${name} 现在不是超管（role=${target.role}），先把它改成超管再交班`);
  await sequelize.transaction(async (t) => {
    await Admin.update({ isRoot: 0 }, { where: {}, transaction: t });
    await Admin.update({ isRoot: 1, status: 1 }, { where: { id: target.id }, transaction: t });
  });
  console.log(`已把指导老师换成 ${target.nickname || ''} ${target.username}（id=${target.id}）`);
}

async function resetPassword(plain) {
  const pwd = String(plain || '');
  if (pwd.length < 6) throw new Error('用法：node scripts/admin-root.js reset-password <至少 6 位的密码>');
  const row = await currentRoot();
  if (!row) throw new Error('当前没有指导老师，先跑 init 或 set');
  const hash = await bcrypt.hash(pwd, 10);
  const now = new Date();
  await sequelize.transaction(async (t) => {
    await Admin.update(
      { password: hash, isRoot: 1, role: 0, status: 1, updateTime: now },
      { where: { id: row.id }, transaction: t },
    );
    // 密码唯一事实源是 user.password；只改 admin.password 等于「改了但没生效」
    let user = row.userId ? await User.findByPk(row.userId, { transaction: t }) : null;
    if (!user) user = await User.findOne({ where: { username: row.username }, transaction: t });
    if (user) {
      await user.update({ password: hash, pwdChangedAt: now, updateTime: now }, { transaction: t });
    } else {
      console.warn('⚠️ 没找到对应的 user 行：登录可能仍按旧密码校验，请检查 user_id / username');
    }
  });
  console.log(`已重置 ${row.username} 的密码（admin + user 同步），旧 token 全部失效。`);
}

async function enable() {
  const row = await currentRoot();
  if (!row) throw new Error('当前没有指导老师，先跑 init');
  await Admin.update({ role: 0, status: 1, isRoot: 1 }, { where: { id: row.id } });
  console.log(`已把 ${row.username} 拉回 role=0 / status=1。`);
}

async function init() {
  const row = await rootService.ensureSingleRoot();
  if (!row) throw new Error('库里没有任何 role=0 账号：先用 seed / 造一个超管');
  console.log(`指导老师 = ${row.nickname || ''} ${row.username}（id=${row.id}）`);
}

(async () => {
  const [cmd, arg] = process.argv.slice(2);
  try {
    if (cmd === 'show') await show();
    else if (cmd === 'set') await setRoot(arg);
    else if (cmd === 'reset-password') await resetPassword(arg);
    else if (cmd === 'enable') await enable();
    else if (cmd === 'init') await init();
    else {
      console.log('用法：node scripts/admin-root.js <show|set|reset-password|enable|init> [参数]');
    }
    await sequelize.close();
    process.exit(0);
  } catch (e) {
    console.error('[admin-root]', e.message);
    await sequelize.close().catch(() => {});
    process.exit(1);
  }
})();
