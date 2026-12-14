'use strict';

/**
 * 账号申请（申请期 / 表单配置 / 提交 / 四位码查询 / 批量通过拒绝）—— 真路由 + 真 handler + 内存云库
 *
 * 用法（仓库根目录）：
 *   node cloud/scripts/test-account-apply.js
 *
 * ═══════════ 这个套件守什么 ═══════════
 *   ① **系统问题五项删不掉**：配置里少一项、或把某项设成「不收集」→ 保存必须被拒
 *   ② **数字区间是服务端闸门**：前端能绕过，99 超过 max 60 必须 40001
 *   ③ **重复提交保原码**：同一个人本期再交一次，返回的还是原来那串码，库里不多一条
 *   ④ **四位码查得到、错码查不到**；姓名必须脱敏（李*祥），不能把名册抖出去
 *   ⑤ **期结束**：不再收新申请；未审的单查询显示「已失效」
 *   ⑥ **通过 = 建账号**，登录名 = 入学年份+班级号+班内序号；已有同名账号只绑定、不重建
 *   ⑦ **拒绝不填理由**；且社干调管理接口一律 40301
 *   ⑧ 查询与提交都有每分钟上限（4 位码可穷举，靠这个 + 全局封顶兜住）
 */

const assert = require('assert');
const path = require('path');
const H = require('./harness');

const API = path.join(__dirname, '..', 'cloudfunctions', 'api');
const { sign } = require(path.join(API, 'lib', 'auth'));

let checks = 0;
const eq = (name, got, want) => { assert.deepStrictEqual(got, want, name); checks++; };
const ok = (name, cond, extra) => { assert.ok(cond, `${name}${extra ? ' :: ' + extra : ''}`); checks++; };
const section = (t) => console.log(`\n---- ${t} ----`);

const T_SUPER = sign({ id: 1, username: 'p1', role: 0 });
const T_MGR = sign({ id: 2, username: 'p2', role: 1 });

const FIELDS = [
  { k: 'name', label: '姓名', type: 'text', mode: 'req', opts: [] },
  { k: 'grade', label: '入学年份', type: 'select', mode: 'req', opts: ['2026', '2025'] },
  { k: 'cls', label: '班级', type: 'select', mode: 'req', opts: ['3 班', '4 班'] },
  { k: 'seat', label: '班内序号', type: 'number', mode: 'req', opts: [], min: 1, max: 60 },
  { k: 'sid', label: '学号', type: 'text', mode: 'opt', opts: [] },
  { k: 'x1', label: '是否住宿', type: 'radio', mode: 'opt', opts: ['走读', '住宿'] },
];

const CFG = (patch = {}) => ({
  _id: 'config', enabled: true,
  opensAt: Date.now() - 86400000, closesAt: Date.now() + 86400000,
  fields: JSON.parse(JSON.stringify(FIELDS)), version: 1, updatedAt: Date.now(),
  ...patch,
});

const seed = (cfg) => ({
  admin: [
    { _id: 'a1', id: 1, username: 'p1', nickname: '老师', role: 0, status: 1 },
    { _id: 'a2', id: 2, username: 'p2', nickname: '社干', role: 1, status: 1 },
  ],
  account_apply_config: [cfg || CFG()],
});

let src = 0;
const call = (method, url, body, token) => {
  src += 1;
  H.setOpenid(`t${src}`);
  return H.call(H.req(method, url, body || {}, token || ''));
};
const current = () => call('GET', '/user/account-apply/current');
const apply = (fields, token) => call('POST', '/user/account-apply/apply', { fields }, token);
const query = (code) => call('POST', '/user/account-apply/query', { code });
const adminCfg = (token) => call('GET', '/admin/account-apply/config', {}, token || T_SUPER);
const saveCfg = (body, token) => call('PUT', '/admin/account-apply/config', body, token || T_SUPER);
const listApps = (query_, token) => call('GET', '/admin/account-apply/applications', query_, token || T_SUPER);
const review = (body, token) => call('PUT', '/admin/account-apply/applications/review', body, token || T_SUPER);

const GOOD = { name: '李述祥', grade: '2026', cls: '3 班', seat: '27', sid: '20260327', x1: '住宿' };

(async () => {
  /* ═══════════ ① 未开放时学生看到什么 ═══════════ */
  section('① 未开放');
  H.reset(seed(CFG({ enabled: false })));
  let r = await current();
  eq('未开启 → off', r.data.windowState, 'off');
  ok('问题清单仍下发（可先看要填什么）', r.data.fields.length === 6);
  r = await apply(GOOD);
  eq('未开启提交 → 40302', r.code, 40302);

  /* ═══════════ ② 系统问题不能删、不能设成不收集 ═══════════ */
  section('② 系统问题的约束');
  H.reset(seed());
  r = await saveCfg({ enabled: true, opensAt: new Date(Date.now() + 86400000).toISOString(), closesAt: new Date(Date.now() + 172800000).toISOString(), fields: FIELDS.filter((f) => f.k !== 'name'), version: 1 });
  eq('少一项系统问题 → 拒绝保存', r.code, 40001);
  ok('错误文案点明是哪一项', /姓名/.test(r.message), r.message);

  const off = JSON.parse(JSON.stringify(FIELDS));
  off[4].mode = 'off';
  r = await saveCfg({ enabled: true, opensAt: new Date(Date.now() + 86400000).toISOString(), closesAt: new Date(Date.now() + 172800000).toISOString(), fields: off, version: 1 });
  eq('学号设成不收集 → 拒绝', r.code, 40001);

  const badRange = JSON.parse(JSON.stringify(FIELDS));
  badRange[3].min = 50; badRange[3].max = 10;
  r = await saveCfg({ enabled: true, opensAt: new Date().toISOString(), closesAt: new Date(Date.now() + 86400000).toISOString(), fields: badRange, version: 1 });
  eq('下限大于上限 → 拒绝', r.code, 40001);

  r = await adminCfg(T_MGR);
  eq('社干读管理配置 → 40301', r.code, 40301);
  r = await saveCfg({ enabled: true, opensAt: new Date().toISOString(), closesAt: new Date(Date.now() + 86400000).toISOString(), fields: FIELDS, version: 1 }, T_MGR);
  eq('社干存配置 → 40301', r.code, 40301);

  /* ═══════════ ③ 数字区间是服务端闸门 ═══════════ */
  section('③ 数字区间');
  H.reset(seed());
  r = await apply({ ...GOOD, seat: '99' });
  eq('99 超过 60 → 40001', r.code, 40001);
  ok('文案带区间', /1 ~ 60/.test(r.message), r.message);
  r = await apply({ ...GOOD, seat: '2.5' });
  eq('小数 → 拒绝', r.code, 40001);
  r = await apply({ ...GOOD, seat: '' });
  eq('必填没填 → 拒绝', r.code, 40001);

  /* ═══════════ ④ 提交 / 重复提交 / 查询 ═══════════ */
  section('④ 提交与查询');
  r = await apply(GOOD);
  eq('正常提交 → 0', r.code, 0);
  const code1 = r.data.code;
  ok('四位验证码', /^\d{4}$/.test(code1), code1);
  eq('首次提交 repeated=false', r.data.repeated, false);

  r = await apply({ ...GOOD, x1: '走读' });
  eq('同一人重交 → 仍是同一串码', r.data.code, code1);
  eq('重交标记 repeated', r.data.repeated, true);
  let db = H.dump();
  eq('库里只有一条申请', (db.account_apply || []).length, 1);
  eq('内容已按最新一次覆盖', (db.account_apply || [])[0].answers.x1, '走读');

  r = await query(code1);
  eq('查询成功', r.code, 0);
  eq('待审核', r.data.status, 'pending');
  eq('姓名脱敏', r.data.name, '李*祥');
  ok('不返回明文验证码', r.data.code === undefined);
  ok('未通过不返回登录名', !r.data.username);

  r = await query('0000');
  eq('不存在的码 → 40401', r.code, 40401);

  /* ═══════════ ⑤ 期结束 ═══════════ */
  section('⑤ 期结束');
  H.reset(seed(CFG({ closesAt: Date.now() - 1000 })));
  r = await current();
  eq('已结束', r.data.windowState, 'closed');
  r = await apply(GOOD);
  eq('期外提交 → 40901', r.code, 40901);

  // 期内交上去、期结束还没审 → 查询显示「已失效」，库里仍留 pending 供管理员看历史
  H.reset(seed());
  r = await apply(GOOD);
  const codeExpired = r.data.code;
  H.store.get('account_apply_config').get('config').closesAt = Date.now() - 1000;
  r = await query(codeExpired);
  eq('期后未审 → 已失效', r.data.status, 'expired');
  eq('失效文案', r.data.statusText, '已失效');

  /* ═══════════ ⑥ 批量通过 = 建账号 ═══════════ */
  section('⑥ 批量通过');
  H.reset(seed());
  r = await apply(GOOD);
  const code3 = r.data.code;
  let list = await listApps({ status: 'pending' });
  eq('待审核 1 条', list.data.counts.pending, 1);
  const appId = list.data.list[0].id;
  eq('列表能看见学号', list.data.list[0].sid, '20260327');

  r = await review({ ids: [appId], action: 'pass' }, T_MGR);
  eq('社干审核 → 40301', r.code, 40301);

  r = await review({ ids: [appId], action: 'pass' });
  eq('超管通过 → 0', r.code, 0);
  eq('通过 1 条', r.data.pass, 1);
  db = H.dump();
  const created = (db.user || []).filter((u) => u.username === '20260327');
  eq('建出了账号', created.length, 1);
  eq('账号已启用', Number(created[0].status), 1);
  ok('初始密码不是明文', created[0].password && created[0].password.indexOf('user') !== 0);
  ok('留下一组初始密码哈希', created[0].pwdChangedAt === null || created[0].pwdChangedAt === undefined);

  r = await query(code3);
  eq('通过后查询', r.data.status, 'pass');
  eq('通过后给出登录名', r.data.username, '20260327');

  // 再通过一次：不能重复建号
  r = await review({ ids: [appId], action: 'pass' });
  eq('重复审核被跳过', r.data.skipped.length, 1);
  eq('账号还是一个', H.dump().user.filter((u) => u.username === '20260327').length, 1);

  // 已有同名账号 → 只绑定不重建
  H.reset({ ...seed(), user: [{ _id: 'u9', id: 9, username: '20260327', status: 1, pwdChangedAt: null }] });
  r = await apply(GOOD);
  list = await listApps({ status: 'pending' });
  r = await review({ ids: [list.data.list[0].id], action: 'pass' });
  eq('已有账号 → 通过', r.data.pass, 1);
  eq('没多建账号', H.dump().user.length, 1);

  /* ═══════════ ⑥b 登录名补零（1 号必须变 01） ═══════════ */
  section('⑥b 登录名与名册同口径（班级/序号补两位）');
  // 名册侧 roster.js#normalizePart 是 padStart(2,'0')，3 班 1 号 = 20260301。
  // 这边原来只抽数字不补零 → 202631，跟名册根本不是一个号：查不到人、凭空建号、
  // 学生拿名册发的学号还登不进去。2026-12-14 陛下问「1 号会不会识别成 01」时揪出来的。
  const { usernameOf } = require(path.join(API, 'services', 'accountApplyForm'));
  eq('3 班 1 号 → 20260301', usernameOf({ grade: '2026', cls: '3 班', seat: '1' }), '20260301');
  eq('3 班 27 号 → 20260327', usernameOf({ grade: '2026', cls: '3 班', seat: '27' }), '20260327');
  eq('12 班 5 号 → 20261205', usernameOf({ grade: '2026', cls: '12 班', seat: '5' }), '20261205');
  eq('已经写了 01 的不重复补', usernameOf({ grade: '2026', cls: '03', seat: '01' }), '20260301');
  // 学号固定 8 位（陛下 2026-12-14 明确）⇒ 超过 99 号根本拼不出合法学号，出口必须吐空
  eq('100 号拼不出 8 位 → 空', usernameOf({ grade: '2026', cls: '3 班', seat: '100' }), '');
  eq('100 班同样拼不出 → 空', usernameOf({ grade: '2026', cls: '100 班', seat: '7' }), '');

  // 端到端：真的走一遍提交 → 通过 → 看库里建出来叫什么
  H.reset(seed());
  r = await apply({ name: '李述祥', grade: '2026', cls: '3 班', seat: '1' });
  eq('1 号提交 → 0', r.code, 0);
  list = await listApps({ status: 'pending' });
  r = await review({ ids: [list.data.list[0].id], action: 'pass' });
  eq('1 号通过', r.data.pass, 1);
  eq('库里建出来的就是 20260301', H.dump().user.filter((u) => u.username === '20260301').length, 1);
  eq('没有建出 6 位的 202631', H.dump().user.filter((u) => u.username === '202631').length, 0);

  // 学号固定 8 位：手填的学号（只做核对用）位数不对就直接拒，别让它进库
  r = await apply({ ...GOOD, sid: '2026032' });
  eq('学号 7 位 → 40001', r.code, 40001);
  r = await apply({ ...GOOD, sid: '202603270' });
  eq('学号 9 位 → 40001', r.code, 40001);
  r = await apply({ ...GOOD, sid: '' });
  eq('学号留空可以（本来选填）', r.code, 0);

  /* ═══════════ ⑦ 批量拒绝 ═══════════ */
  section('⑦ 批量拒绝');
  H.reset(seed());
  r = await apply(GOOD);
  const code4 = r.data.code;
  list = await listApps({ status: 'pending' });
  r = await review({ ids: [list.data.list[0].id], action: 'reject' });
  eq('拒绝 1 条', r.data.reject, 1);
  r = await query(code4);
  eq('查询显示已拒绝', r.data.status, 'reject');
  ok('拒绝不带理由字段', r.data.reason === undefined && r.data.rejectReason === undefined);
  eq('拒绝不建账号', (H.dump().user || []).length, 0);

  /* ═══════════ ⑧ 限频 ═══════════ */
  section('⑧ 限频');
  H.reset(seed());
  H.setOpenid('same-source');
  let last = null;
  for (let i = 0; i < 9; i += 1) {
    last = await H.call(H.req('POST', '/user/account-apply/query', { code: '0000' }));
  }
  eq('同一来源第 9 次查询 → 40301', last.code, 40301);

  /* ═══════════ ⑨ 默认配置要落库（时间不能跟着"现在"跑） ═══════════ */
  section('⑨ 默认配置落库');
  // ⚠️ 不能每次现算 defaultConfig：后台每刷一次页面起止时间就往后跳一次，
  //    version 永远 1、超管永远"没改过"。首次读时要落一份稳定的行。
  H.reset({ admin: seed().admin });
  ok('一开始库里没有配置行', !(H.dump().account_apply_config || []).length);
  const c1 = await current();
  ok('首次读取即落库', (H.dump().account_apply_config || []).length === 1);
  const c2 = await current();
  eq('两次读到的开始时间一致', c2.data.opensAt, c1.data.opensAt);
  eq('两次读到的结束时间一致', c2.data.closesAt, c1.data.closesAt);
  eq('默认是关着的', c1.data.enabled, false);
  eq('默认期号 = 开始日的北京日期', c1.data.termKey, new Date(new Date(c1.data.opensAt).getTime() + 8 * 3600000).toISOString().slice(0, 10));

  console.log(`\n账号申请：${checks} 项断言通过`);
})().catch((e) => {
  console.error('\n失败：', e && e.message);
  console.error(e && e.stack);
  process.exit(1);
});
