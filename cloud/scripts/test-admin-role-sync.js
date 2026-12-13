'use strict';

// 管理端「切角色实时同步」—— 真路由 + 真 handler + 内存云库
//
// 用法（仓库根目录）：
//   node cloud/scripts/test-admin-role-sync.js
//
// ═══════════ 这个套件守什么（2026-11-02 陛下报的 bug）═══════════
// 「管理端 web 在账号管理那里切换账号角色的时候，无法做到实时同步，导致权限错乱」
//
// 病根是两层，两层都不报错：
//   ① JWT 里的 role 是**签发那一刻的快照**，`requireAdmin` 直接信它 ⇒
//      把人从超管改成社干，他手里的旧 token 还能调 asSuper（降权不生效）；
//      把社干升成超管，他那边永远按 role=1 跑（升权不生效，要等 7 天 token 过期）。
//   ② 直连后端的 update 只认 `[0, 1]` 两档 ⇒ 改成「站员」被**静默丢弃**，
//      界面提示保存成功、刷新还是原角色。
//
// 所以这里钉四件事：
//   · 角色**以库为准**：库里降权后，旧 token 立刻 40301；库里升权后，旧 token 立刻放行
//   · 停用即失效：库里 status=0，旧 token 立刻 40101
//   · update 接口三档都能写进去（含站员），非法值报错而不是静默忽略
//   · 最后一位超管不许被降级（否则整站锁死在系统管理之外）

const assert = require('assert');
const path = require('path');
const H = require('./harness');
const API = path.join(__dirname, '..', 'cloudfunctions', 'api');
const { sign } = require(path.join(API, 'lib/auth'));

let checks = 0;
const equal = (name, got, want) => { assert.deepStrictEqual(got, want, name); checks++; };
const yes = (name, cond) => { assert.ok(cond, name); checks++; };

/** 角色号在库里是什么，token 里**故意**写成另一个 —— 正是要测的错位 */
const token = (id, role, username) => sign({ id, username: username || `u${id}`, role });

function seed(extraAdmins) {
  const admin = [
    // id=1 是**指导老师**（2026-12-13 起 teacher 就是 is_root=1 那一行）
    { id: 1, username: 'teacher', role: 0, status: 1, nickname: '老师', isRoot: 1 },
    { id: 2, username: 'cadre1', role: 1, status: 1, nickname: '社干甲', userId: 21 },
    { id: 3, username: 'staff1', role: 2, status: 1, nickname: '站员丙', userId: 31 },
    { id: 4, username: 'off', role: 1, status: 0, nickname: '已停用的人', userId: 41 },
  ].concat(extraAdmins || []);
  return { admin: admin.map((a) => ({ _id: `a${a.id}`, ...a })) };
}

const reset = (extra) => H.reset(seed(extra));
const call = (method, url, body, tk) => H.call(H.req(method, url, body || {}, tk || ''));

/** 超管 token（库里 id=1 确实是 role 0） */
const SUPER = () => token(1, 0, 'teacher');

(async () => {
  /* ───────── ① 降权：库里改成社干，旧 token 里还写着超管 ───────── */
  reset();
  let r = await call('GET', '/admin/admin/list', {}, SUPER());
  equal('超管 token + 库里是超管：能看账号列表', r.code, 0);

  // id=2 在库里是社干，token 却写着 role=0（改角色之前的旧 token）
  r = await call('GET', '/admin/admin/list', {}, token(2, 0, 'cadre1'));
  equal('降权后旧 token 立刻失去超管权限（以库为准）', r.code, 40301);

  r = await call('PUT', '/admin/admin/3', { role: 1 }, token(2, 0, 'cadre1'));
  equal('降权后旧 token 也改不了别人角色', r.code, 40301);

  /* ───────── ② 升权：库里改成超管，旧 token 里还写着社干 ───────── */
  reset([{ id: 5, username: 'newsuper', role: 0, status: 1, nickname: '新超管' }]);
  // 让 id=2 在库里就是超管（升权已经发生），但客户端 token 还是 role=1
  H.reset({ admin: [
    { _id: 'a1', id: 1, username: 'teacher', role: 0, status: 1, nickname: '老师' },
    { _id: 'a2', id: 2, username: 'cadre1', role: 0, status: 1, nickname: '刚升上来的超管', userId: 21 },
  ] });
  r = await call('GET', '/admin/admin/list', {}, token(2, 1, 'cadre1'));
  equal('升权后旧 token 立刻按新角色放行（不用重新登录）', r.code, 0);

  /* ───────── ③ 停用：入口直接拦（2026-12-11 口径反转）─────────
   * 原来这里断言「停用账号入口照常放行，拦截留给业务层按 40301」，
   * 但业务层从未实现过 → 停用的人旧 token 能一直用到过期（伙伴端 /partner/* 全可调）。
   * 现在统一为「停用 = 登录失效」：入口 40101，前端清 token 回登录页。 */
  reset();
  r = await call('GET', '/admin/profile', {}, token(4, 1, 'off'));
  equal('停用账号的旧 token 进不了入口（40101）', r.code, 40101);

  r = await call('GET', '/admin/profile', {}, SUPER());
  equal('超管自己不受影响', r.code, 0);
  equal('profile 里的角色是库里的值', Number(r.data.role), 0);

  /* ───────── ④ update：三档都能写进去 ───────── */
  reset();
  r = await call('PUT', '/admin/admin/2', { role: 1 }, SUPER());
  equal('改成社干：接口回的是新角色', Number(r.data.role), 1);

  r = await call('PUT', '/admin/admin/2', { role: 2 }, SUPER());
  equal('改成站员：接口回的是新角色（不是静默丢弃）', Number(r.data.role), 2);

  r = await call('GET', '/admin/admin/list', {}, SUPER());
  const row2 = (r.data.list || []).find((x) => Number(x.id) === 2);
  equal('列表里也跟着变成站员', Number(row2 && row2.role), 2);

  r = await call('PUT', '/admin/admin/2', { role: '0' }, SUPER());
  equal('字符串角色也认（Number 之后入库）', Number(r.data.role), 0);

  r = await call('PUT', '/admin/admin/2', { role: 9 }, SUPER());
  equal('非法角色报参数错，不静默忽略', r.code, 40001);

  /* ───────── ⑤ 指导老师的角色永久锁定（2026-12-13）─────────
   * 原来这里测「唯一超管不许把自己降级」；现在指导老师连自己都动不了角色，
   * 那句「至少保留一个超管」的兜底逻辑仍然在，但正常路径已经走不到它。 */
  reset();
  r = await call('PUT', '/admin/admin/1', { role: 1 }, SUPER());
  equal('指导老师把自己改成社干：拒绝', r.code, 40301);
  yes('拒绝时给出的是人话', /永久锁定|指导老师/.test(r.message || ''));

  // 指导老师可以动**别的**超管：把 teacher2 降成社干
  reset([{ id: 6, username: 'teacher2', role: 0, status: 1, nickname: '另一个超管' }]);
  r = await call('PUT', '/admin/admin/6', { role: 1 }, SUPER());
  equal('指导老师可以降别的超管', r.code, 0);
  equal('降级后角色真的是社干', Number(r.data.role), 1);

  /* ───────── ⑥ 站员必须挂学生档案（与直连同口径）───────── */
  reset([{ id: 7, username: 'noguy', role: 1, status: 1, nickname: '没有学生档案的账号' }]);
  r = await call('PUT', '/admin/admin/7', { role: 2 }, SUPER());
  equal('没有 userId 的账号不能改成站员', r.code, 40001);
  yes('文案说清了原因', /学生档案/.test(r.message || ''));

  /* ───────── ⑦ 库里根本没有这条 admin 行的 token ─────────
   * 2026-12-11 起口径变了：入口查到 null 就按「账号已删除」40101（删除即失效），
   * 不再退回 token 里的 role 等到 handler 里报「账号不存在」。 */
  r = await call('GET', '/admin/profile', {}, token(99, 0, 'ghost'));
  equal('库里没有这个人：登录失效（40101）', r.code, 40101);

  /* ───────── ⑧ 删除即失效（2026-12-11 陛下定：账号一删，卡立即作废）─────────
   * 以前 admin 行被删后入口沿用 token 里的 role 快照 ⇒ 被删的人还能用满 7 天，
   * 甚至能反过来把删他的人再删一遍。 */
  reset([{ id: 8, username: 'doomed', role: 1, status: 1, nickname: '待删账号' }]);
  r = await call('GET', '/admin/profile', {}, token(8, 1, 'doomed'));
  equal('删之前：旧 token 正常', r.code, 0);

  r = await call('DELETE', '/admin/admin/8', {}, SUPER());
  equal('超管删掉另一个账号：成功', r.code, 0);

  r = await call('GET', '/admin/profile', {}, token(8, 1, 'doomed'));
  equal('删之后：旧 token 下一个请求就 40101', r.code, 40101);
  yes('文案说清是「账号已删除」', /已删除/.test(r.message || ''));

  // 被删的人拿着旧 token 反手删超管：必须也拦住
  r = await call('DELETE', '/admin/admin/1', {}, token(8, 1, 'doomed'));
  equal('被删的人反过来删超管：拒绝', r.code, 40101);

  /* ───────── ⑨ 自保护：不能删自己（「保留最后一位超管」是它的兜底同款）───────── */
  reset();
  r = await call('DELETE', '/admin/admin/1', {}, SUPER());
  equal('不能删除自己', r.code, 40301);
  yes('文案说清原因', /不能删除自己/.test(r.message || ''));

  // 另有超管时，删掉对方是允许的（超管平权，不是漏洞）
  reset([{ id: 9, username: 'teacher2', role: 0, status: 1, nickname: '另一个超管' }]);
  r = await call('DELETE', '/admin/admin/9', {}, SUPER());
  equal('还有别的超管时，可以删掉对方', r.code, 0);

  console.log(`\n结论：断言 ${checks} 项 / 失败 0 项`);
})().catch((err) => {
  console.error(err);
  // ⚠️ 失败也要有「结论」行：regression.js 靠这一行判定这个脚本跑没跑起来
  console.log('\n结论：断言 0 项 / 失败 1 项');
  process.exitCode = 1;
});
