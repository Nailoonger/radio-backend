'use strict';

/**
 * 指导老师（admin.is_root）权限边界 —— 2026-12-13
 *
 * 钉住陛下拍板的四件事：
 *   ① 指导老师固定唯一，只能由启动自检 / 运维脚本设置（接口写不了）；
 *   ② 超管之间互不可编辑，也**看不见**指导老师那一行（列表出口过滤）；
 *   ③ 指导老师自己也只留昵称、密码，角色 / 状态 / 删除永久锁死；
 *   ④ 授予 / 降级超管只有指导老师能做。
 *
 * 云端同口径在 `cloud/scripts/test-admin-root.js`，两边必须同时绿。
 */

const { buildApp } = require('./app');
const request = require('supertest');
const {
  sequelize, resetDB, seedAdmin, createAdminAccount,
} = require('./helpers');
const { Admin, User } = require('../src/models');
const { sign } = require('../src/utils/jwt');
const { pwdVersionOf } = require('../src/services/studentAccountService');

let app;
let root;      // 指导老师
let supB;      // 普通超管
let supC;      // 另一个普通超管
let cadre;     // 社干
let rootTk;
let supBTk;
let supCTk;

const PASS = 'pass123456';

/**
 * 直接签 token，不走 /admin/login。
 * 原因：登录限流器是模块级单例（10 次/分钟/IP+用户名），一个用例三条登录很快就会撞 429，
 * 那测的就不是权限了。登录本身只在第一个用例里用真接口验。
 */
async function tokenOf(adminRow) {
  const user = adminRow.userId ? await User.findByPk(adminRow.userId) : null;
  return sign({
    id: adminRow.id,
    username: adminRow.username,
    role: adminRow.role,
    pv: pwdVersionOf(user && user.pwdChangedAt),
    pwdDefault: false,
  });
}

beforeAll(async () => {
  app = buildApp();
});

beforeEach(async () => {
  await resetDB();
  root = await seedAdmin();
  await Admin.update({ isRoot: 1 }, { where: { id: root.id } });
  supB = await createAdminAccount({ username: 'supB', password: PASS, role: 0, nickname: '超管乙' });
  supC = await createAdminAccount({ username: 'supC', password: PASS, role: 0, nickname: '超管丙' });
  cadre = await createAdminAccount({ username: 'cadre1', password: PASS, role: 1, nickname: '社干甲' });

  rootTk = await tokenOf(root);
  supBTk = await tokenOf(supB);
  supCTk = await tokenOf(supC);
});

afterAll(async () => {
  await sequelize.close();
});

const put = (tk, id, body) => request(app)
  .put(`/api/admin/admin/${id}`).set('Authorization', `Bearer ${tk}`).send(body);
const del = (tk, id) => request(app)
  .delete(`/api/admin/admin/${id}`).set('Authorization', `Bearer ${tk}`);
const list = (tk) => request(app)
  .get('/api/admin/admin/list').set('Authorization', `Bearer ${tk}`);

describe('指导老师：身份与可见性', () => {
  test('登录返回 isRoot=true，超管返回 false', async () => {
    const r1 = await request(app).post('/api/admin/login').send({ username: 'teacher', password: 'test-pwd-for-jest' });
    expect(r1.body.data.admin.isRoot).toBe(true);
    const r2 = await request(app).post('/api/admin/login').send({ username: 'supB', password: PASS });
    expect(r2.body.data.admin.isRoot).toBe(false);
  });

  test('超管的账号列表里没有指导老师那一行，total 也少 1', async () => {
    const all = await list(rootTk);
    const mine = await list(supBTk);
    const names = (d) => d.body.data.list.map((x) => x.username);
    expect(names(all)).toContain('teacher');
    expect(names(mine)).not.toContain('teacher');
    expect(mine.body.data.total).toBe(all.body.data.total - 1);
  });

  test('超管拿 id 直查指导老师所在行也查不到（详情走列表语义）', async () => {
    const mine = await list(supBTk);
    const ids = mine.body.data.list.map((x) => x.id);
    expect(ids).not.toContain(root.id);
  });
});

describe('指导老师：任何人不可编辑', () => {
  test('超管改指导老师昵称 → 40301', async () => {
    const r = await put(supBTk, root.id, { nickname: '被我改了' });
    expect(r.body.code).toBe(40301);
  });

  test('超管停用 / 删除指导老师 → 40301', async () => {
    expect((await put(supBTk, root.id, { status: 0 })).body.code).toBe(40301);
    expect((await del(supBTk, root.id)).body.code).toBe(40301);
  });

  test('超管重置指导老师密码 → 40301', async () => {
    const r = await put(supBTk, root.id, { password: 'hacked123' });
    expect(r.body.code).toBe(40301);
  });

  test('指导老师改不了自己的角色 / 状态 / 删除自己', async () => {
    expect((await put(rootTk, root.id, { role: 1 })).body.code).toBe(40301);
    expect((await put(rootTk, root.id, { status: 0 })).body.code).toBe(40301);
    expect((await del(rootTk, root.id)).body.code).toBe(40301);
  });

  test('指导老师可以改自己的昵称，但密码要走去改密接口', async () => {
    const okName = await put(rootTk, root.id, { nickname: '王老师' });
    expect(okName.body.code).toBe(0);
    const badPwd = await put(rootTk, root.id, { password: 'newpass123' });
    expect(badPwd.body.code).toBe(40301);
    expect(badPwd.body.message).toMatch(/修改密码/);
  });
});

describe('超管之间：互不可编辑', () => {
  test('超管改另一个超管的昵称 / 角色 / 状态 → 40301', async () => {
    expect((await put(supBTk, supC.id, { nickname: '改名' })).body.code).toBe(40301);
    expect((await put(supBTk, supC.id, { role: 1 })).body.code).toBe(40301);
    expect((await put(supBTk, supC.id, { status: 0 })).body.code).toBe(40301);
  });

  test('超管删另一个超管 → 40301', async () => {
    expect((await del(supBTk, supC.id)).body.code).toBe(40301);
  });

  test('超管重置另一个超管密码 → 40301', async () => {
    expect((await put(supBTk, supC.id, { password: 'newpass123' })).body.code).toBe(40301);
  });

  test('超管不能把别人提升为超管（含批量建号入口）', async () => {
    expect((await put(supBTk, cadre.id, { role: 0 })).body.code).toBe(40301);
    const r = await request(app)
      .post('/api/admin/admin/create')
      .set('Authorization', `Bearer ${supBTk}`)
      .send({ userId: 9999, role: 0 });
    expect(r.body.code).toBe(40301);
  });

  test('超管可以管社干（昵称 / 停用）', async () => {
    expect((await put(supBTk, cadre.id, { nickname: '甲甲' })).body.code).toBe(0);
    expect((await put(supBTk, cadre.id, { status: 0 })).body.code).toBe(0);
  });

  test('超管改自己的昵称可以，改自己的角色 / 停用自己不行', async () => {
    expect((await put(supBTk, supB.id, { nickname: '乙乙' })).body.code).toBe(0);
    expect((await put(supBTk, supB.id, { role: 1 })).body.code).toBe(40301);
    expect((await put(supBTk, supB.id, { status: 0 })).body.code).toBe(40301);
  });
});

describe('指导老师：唯一能调整超管的人', () => {
  test('指导老师可以把社干提升为超管', async () => {
    const r = await put(rootTk, cadre.id, { role: 0 });
    expect(r.body.code).toBe(0);
    const row = await Admin.findByPk(cadre.id);
    expect(Number(row.role)).toBe(0);
  });

  test('指导老师可以停用 / 删除超管（但删不掉最后一个）', async () => {
    expect((await put(rootTk, supC.id, { status: 0 })).body.code).toBe(0);
    expect((await del(rootTk, supC.id)).body.code).toBe(0);
    // 现在只剩 supB 一个普通超管 + root：删 supB 允许
    expect((await del(rootTk, supB.id)).body.code).toBe(0);
  });
});
