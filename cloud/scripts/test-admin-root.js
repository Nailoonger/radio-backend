'use strict';

// 指导老师（admin.isRoot）权限边界 —— 云端套件（2026-12-13）
//
// 用法（仓库根目录）：
//   node cloud/scripts/test-admin-root.js
//   HARNESS_API_DIR=miniprogram/cloudfunctions/api node cloud/scripts/test-admin-root.js   # 验产物
//
// 与 `tests/admin-root.test.js` 逐条同口径：直连与云端两边必须同时绿，
// 否则「同一个操作一边成功一边 40301」，线上按部署方式不同行为会分叉。

const assert = require('assert');
const path = require('path');
const H = require('./harness');
const API = process.env.HARNESS_API_DIR
  ? path.resolve(process.cwd(), process.env.HARNESS_API_DIR)
  : path.join(__dirname, '..', 'cloudfunctions', 'api');
/**
 * 签 token 永远用**源码目录**的 lib/auth：
 * 打包产物是单文件，没有 lib/ 子目录（HARNESS_API_DIR 指向产物时 require 会失败），
 * 而 JWT 只要 secret 一致就通用，签出来的 token 产物照样认。
 */
const { sign } = require(path.join(__dirname, '..', 'cloudfunctions', 'api', 'lib', 'auth'));

let checks = 0;
const equal = (name, got, want) => { assert.deepStrictEqual(got, want, name); checks++; };

const token = (id, role, username) => sign({ id, username: username || `u${id}`, role });

function seed() {
  return {
    admin: [
      { _id: 'a1', id: 1, username: 'teacher', role: 0, status: 1, nickname: '指导老师', isRoot: 1 },
      { _id: 'a2', id: 2, username: 'supB', role: 0, status: 1, nickname: '超管乙' },
      { _id: 'a3', id: 3, username: 'supC', role: 0, status: 1, nickname: '超管丙' },
      { _id: 'a4', id: 4, username: 'cadre1', role: 1, status: 1, nickname: '社干甲', userId: 41 },
    ],
  };
}

const reset = () => H.reset(seed());
const call = (method, url, body, tk) => H.call(H.req(method, url, body || {}, tk || ''));

const ROOT = () => token(1, 0, 'teacher');
const SUP_B = () => token(2, 0, 'supB');

(async () => {
  /* ───────── ① 可见性：超管的列表里没有指导老师 ───────── */
  reset();
  let r = await call('GET', '/admin/admin/list', {}, ROOT());
  equal('指导老师能看到全部账号', r.code, 0);
  const allTotal = r.data.total;

  r = await call('GET', '/admin/admin/list', {}, SUP_B());
  equal('超管能看列表', r.code, 0);
  equal('超管列表里没有指导老师', r.data.list.some((x) => Number(x.isRoot) === 1), false);
  equal('total 也少 1（不是只藏了行）', r.data.total, allTotal - 1);

  r = await call('GET', '/admin/profile', {}, ROOT());
  equal('指导老师 profile.isRoot=true', r.data.isRoot, true);
  r = await call('GET', '/admin/profile', {}, SUP_B());
  equal('普通超管 profile.isRoot=false', r.data.isRoot, false);

  /* ───────── ② 指导老师：谁都不能动 ───────── */
  reset();
  r = await call('PUT', '/admin/admin/1', { nickname: '被我改了' }, SUP_B());
  equal('超管改指导老师昵称 → 40301', r.code, 40301);

  r = await call('PUT', '/admin/admin/1', { status: 0 }, SUP_B());
  equal('超管停用指导老师 → 40301', r.code, 40301);

  r = await call('DELETE', '/admin/admin/1', {}, SUP_B());
  equal('超管删指导老师 → 40301', r.code, 40301);

  r = await call('PUT', '/admin/admin/1', { password: 'hacked123' }, SUP_B());
  equal('超管重置指导老师密码 → 40301', r.code, 40301);

  r = await call('PUT', '/admin/admin/1', { role: 1 }, ROOT());
  equal('指导老师改自己角色 → 40301', r.code, 40301);

  r = await call('PUT', '/admin/admin/1', { status: 0 }, ROOT());
  equal('指导老师停用自己 → 40301', r.code, 40301);

  r = await call('DELETE', '/admin/admin/1', {}, ROOT());
  equal('指导老师删自己 → 40301', r.code, 40301);

  r = await call('PUT', '/admin/admin/1', { nickname: '王老师' }, ROOT());
  equal('指导老师改自己昵称 → 允许', r.code, 0);

  r = await call('PUT', '/admin/admin/1', { password: 'newpass123' }, ROOT());
  equal('指导老师不能用账号管理改自己密码 → 40301', r.code, 40301);
  assert.ok(/修改密码/.test(r.message), '应提示走去改密接口');
  checks++;

  /* ───────── ③ 超管之间：互不可编辑 ───────── */
  reset();
  r = await call('PUT', '/admin/admin/3', { nickname: '改名' }, SUP_B());
  equal('超管改另一个超管昵称 → 40301', r.code, 40301);

  r = await call('PUT', '/admin/admin/3', { role: 1 }, SUP_B());
  equal('超管降另一个超管 → 40301', r.code, 40301);

  r = await call('PUT', '/admin/admin/3', { status: 0 }, SUP_B());
  equal('超管停用另一个超管 → 40301', r.code, 40301);

  r = await call('PUT', '/admin/admin/3', { password: 'newpass123' }, SUP_B());
  equal('超管重置另一个超管密码 → 40301', r.code, 40301);

  r = await call('DELETE', '/admin/admin/3', {}, SUP_B());
  equal('超管删另一个超管 → 40301', r.code, 40301);

  r = await call('PUT', '/admin/admin/4', { role: 0 }, SUP_B());
  equal('超管把社干提升为超管 → 40301', r.code, 40301);

  r = await call('POST', '/admin/admin/create', { userId: 999, role: 0 }, SUP_B());
  equal('超管从名册建超管 → 40301', r.code, 40301);

  r = await call('PUT', '/admin/admin/4', { nickname: '甲甲' }, SUP_B());
  equal('超管可以改社干昵称', r.code, 0);

  r = await call('PUT', '/admin/admin/2', { nickname: '乙乙' }, SUP_B());
  equal('超管可以改自己昵称', r.code, 0);

  r = await call('PUT', '/admin/admin/2', { role: 1 }, SUP_B());
  equal('超管改自己角色 → 40301', r.code, 40301);

  /* ───────── ④ 指导老师：唯一能调整超管 ───────── */
  reset();
  r = await call('PUT', '/admin/admin/4', { role: 0 }, ROOT());
  equal('指导老师把社干提升为超管 → 允许', r.code, 0);

  r = await call('PUT', '/admin/admin/3', { status: 0 }, ROOT());
  equal('指导老师停用超管 → 允许', r.code, 0);

  r = await call('DELETE', '/admin/admin/3', {}, ROOT());
  equal('指导老师删超管 → 允许', r.code, 0);

  r = await call('POST', '/admin/admin/reset-password/batch', { range: 'all' }, SUP_B());
  equal('超管批量重置能跑', r.code, 0);
  const names = (r.data.list || []).map((x) => x.username);
  equal('批量重置不碰指导老师', names.indexOf('teacher'), -1);
  equal('批量重置不碰其他超管', names.indexOf('supC'), -1);

  /* ───────── ⑤ 唯一性自检：0 行回填 / 多行只留一个 ─────────
   * ⚠️ 只在源码目录跑：打包产物是单文件，没有 services/ 子目录可 require。
   *    请求级断言（①~④）在源码与产物上都会跑。 */
  if (!process.env.HARNESS_API_DIR) {
    const rootSvc = require(path.join(API, 'services', 'adminRoot'));

    reset();
    // 种子里谁都没有 isRoot（模拟「迁移前的老库」）
    H.store.get('admin').forEach((doc) => { delete doc.isRoot; });
    await rootSvc.ensureSingleRoot();
    let docs = H.dump().admin || [];
    equal('0 行时按账号名回填指导老师',
      Number((docs.find((x) => x.username === 'teacher') || {}).isRoot), 1);
    equal('回填后仍然只有一行',
      docs.filter((x) => Number(x.isRoot) === 1).length, 1);

    reset();
    H.store.get('admin').get('a2').isRoot = 1;   // 手工改库搞出两行
    await rootSvc.ensureSingleRoot();
    docs = H.dump().admin || [];
    equal('多行时只留 id 最小的那行',
      Number((docs.find((x) => x.username === 'teacher') || {}).isRoot), 1);
    equal('多出来的那行被降回 0',
      Number((docs.find((x) => x.username === 'supB') || {}).isRoot), 0);
  }

  const mode = process.env.HARNESS_API_DIR ? '打包产物' : '源码';
  console.log(`\n✅ 云端超管权限：${checks} 项全部通过（${mode} · ${API.replace(process.cwd(), '.')}）`);
})().catch((e) => {
  console.error('\n❌ 失败：', e && e.message);
  process.exit(1);
});
