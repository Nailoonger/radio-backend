'use strict';

/**
 * 账号申请（2026-12-14）
 *
 * 学生端：学年开放申请期 → 读须知 → 填表 → 拿四位验证码 → 凭码查进度
 * 管理端：配申请期 + 配申请表单 → 批量通过（立刻建账号）/ 批量拒绝（不填理由）
 *
 * ═══════════ 数据在哪 ═══════════
 *   account_apply_config  单文档 `_id='config'`：开关、起止、表单配置、version
 *   account_apply         一条 = 一份申请（`_id` 随机串 + 数字 `id` 走 nextId）
 *   unique_keys           借用来做三件事：
 *                            apply_code:<4位码>     → 码归属（全局唯一）
 *                            apply_person:<term:人> → 同一个人本期内只留一条
 *                            user_name:<学号>       → 建账号时不重复
 *   account_apply_rate    限频桶（每分钟一个文档，顺手清旧的）
 *
 * ═══════════ 四个必须说清的口径 ═══════════
 * ① **四位码能被穷举**（9000 个），所以：每来源每分钟 8 次 + 全局每分钟 80 次失败即封，
 *    并且查询结果里的姓名**脱敏**（李*祥），不让扫描器拿到整份名册。
 * ② **重复提交保原码**：同一个人（按推导出的学号认）本期再交一次，覆盖原单内容、
 *    返回他手上的那串码 —— 学生重交一次就把旧码弄失效是最让人骂街的设计。
 * ③ **通过 = 立刻建号**：username 由「入学年份+班级号+班内序号」拼（与名册导入同一规则）；
 *    该 username 已有账号时**不重建、不重置密码**，只把申请绑定过去。
 *    学生自己填的「学号」只做核对，与推导值不一致时记 `sidMismatch`。
 * ④ **期结束不再收**：状态由 `windowState` 派生；期后仍未审的，查询侧显示「已失效」，
 *    不占审核队列（管理员看到的是历史）。
 */

const { ApiError, Codes } = require('../lib/response');
const {
  C, _, coll, findById, findOne, findMany, insertWithId, insertOne,
  updateById, updateWhere, nextId, reserveUnique, getUniqueOwner, parseId,
  ensureCollections,
} = require('../lib/db');
const crypto = require('crypto');
const F = require('./accountApplyForm');
const Account = require('./studentAccount');

const CFG = 'account_apply_config';
const APPLY = 'account_apply';
const RATE = 'account_apply_rate';
const CFG_ID = 'config';

function fail(code, message) { throw new ApiError(code, message); }
function digest(v) { return crypto.createHash('sha256').update(String(v)).digest('hex'); }
function nowMs() { return Date.now(); }

/* ───────────────── 限频（每分钟一桶，顺手清过期桶） ───────────────── */

const _cleanMemo = { at: 0 };
async function cleanupRateBuckets(now) {
  // 1% 概率顺带清理，避免每次请求都扫
  if (now - _cleanMemo.at < 60000 && Math.random() > 0.01) return;
  _cleanMemo.at = now;
  try {
    const stale = await coll(RATE).where({ expiresAt: _.lt(now - 3600000) }).limit(50).get();
    await Promise.all(((stale && stale.data) || []).map((row) => coll(RATE).doc(row._id).remove()));
  } catch (e) { /* 清理失败不影响主流程 */ }
}
async function hit(bucket, limit, message) {
  const now = nowMs();
  const id = digest(bucket);
  let count = 1;
  try {
    await insertWithId(RATE, id, { count: 1, bucket: String(bucket).slice(0, 120), expiresAt: now + 600000 });
  } catch (e) {
    await coll(RATE).where({ _id: id }).update({ data: { count: _.inc(1) } });
    const row = await findById(RATE, id);
    count = (row && Number(row.count)) || 1;
  }
  await cleanupRateBuckets(now);
  if (count > limit) fail(Codes.FORBIDDEN, message);
}
function minuteBucket(action, source) {
  return `acc:${action}:${source}:${Math.floor(nowMs() / 60000)}`;
}
function sourceOf(ctx) {
  const source = (ctx && ctx.source) || (ctx && ctx.openid ? `cloud:${ctx.openid}` : '');
  return typeof source === 'string' && source ? source : 'unknown';
}

/* ───────────────── 配置 ───────────────── */

const DEFAULT_FIELDS = Object.freeze([
  { k: 'name', label: '姓名', type: 'text', mode: 'req', opts: [], min: null, max: null, sys: true },
  { k: 'grade', label: '入学年份', type: 'select', mode: 'req', opts: ['2026', '2025', '2024'], min: null, max: null, sys: true },
  { k: 'cls', label: '班级', type: 'select', mode: 'req', opts: ['1 班', '2 班', '3 班', '4 班', '5 班', '6 班', '7 班', '8 班'], min: null, max: null, sys: true },
  { k: 'seat', label: '班内序号', type: 'number', mode: 'req', opts: [], min: 1, max: 60, sys: true },
  { k: 'sid', label: '学号', type: 'text', mode: 'opt', opts: [], min: null, max: null, sys: true },
]);

function defaultConfig() {
  const now = nowMs();
  return {
    _id: CFG_ID, enabled: false, opensAt: now, closesAt: now + 14 * 86400000,
    fields: JSON.parse(JSON.stringify(DEFAULT_FIELDS)), version: 1, updatedAt: now,
  };
}
function windowState(cfg, now = nowMs()) {
  if (!cfg || !cfg.enabled) return 'off';
  if (now < cfg.opensAt) return 'upcoming';
  return now < cfg.closesAt ? 'open' : 'closed';
}
function termKeyOf(cfg) {
  // 期号 = 开始日期的北京日期（同一期所有申请共用一个键，重提/查码都靠它归堆）
  const d = new Date((cfg && cfg.opensAt) || nowMs());
  const bj = new Date(d.getTime() + 8 * 3600000);
  return bj.toISOString().slice(0, 10);
}
function timeOrNull(value, label) {
  if (value === undefined || value === null || value === '') fail(Codes.PARAM_ERROR, `请选择${label}`);
  let n = value;
  if (typeof value === 'string') {
    if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) fail(Codes.PARAM_ERROR, `${label}必须带时区`);
    n = Date.parse(value);
  }
  if (!Number.isSafeInteger(n) || n < 0) fail(Codes.PARAM_ERROR, `${label}无效`);
  return n;
}
function iso(ms) { return ms === null || ms === undefined ? null : new Date(ms).toISOString(); }

/* ═══════════ 集合自愈（⚠️ 别删） ═══════════
 * 云开发查一个**没建过**的集合是**抛错**（-502005 database collection not exists），
 * 不是返回空表 —— 所以「新增一张表」上线后第一次碰它就是 50001「服务器繁忙」。
 * 2026-12-14 首次部署就踩了：`/user/account-apply/query` 直接 50001，错在 account_apply_rate 没建。
 * 三个集合任一入口都先过一次（lib/db 内 memo，幂等，已建当成功）。
 */
let _ready = null;
function ready() {
  if (!_ready) {
    _ready = ensureCollections([CFG, APPLY, RATE]).catch(() => { _ready = null; return null; });
  }
  return _ready;
}

async function rawConfig() { await ready(); return findById(CFG, CFG_ID); }

/**
 * 取配置行；**没有就落一份默认的**。
 *
 * ⚠️ 不能像原来那样 `(await rawConfig()) || defaultConfig()` —— defaultConfig 按 now 现算，
 *    于是后台每刷新一次页面，起止时间就往后跳一次（两个时间都跟着现在走），
 *    version 永远是 1，超管也永远"没改过"。落库之后时间才是一个稳定的事实。
 *    并发下两个请求同时建：撞 _id 就重读，take it easy。
 */
async function configRow() {
  const row = await rawConfig();
  if (row) return row;
  const seed = defaultConfig();
  try {
    await insertWithId(CFG, CFG_ID, seed);
  } catch (e) { /* 另一个请求刚建好，下面重读即可 */ }
  return (await rawConfig()) || seed;
}

/** 管理端读配置 */
async function config() {
  const row = await configRow();
  return {
    enabled: !!row.enabled,
    opensAt: iso(row.opensAt), closesAt: iso(row.closesAt),
    fields: row.fields, version: row.version || 1,
    windowState: windowState(row),
    termKey: termKeyOf(row),
  };
}

/** 学生端读配置：只给能填的那份（不收集的问题不下发，末审状态不外泄） */
async function publicConfig(ctx) {
  const row = await configRow();
  const state = windowState(row);
  return {
    enabled: !!row.enabled,
    windowState: state,
    opensAt: iso(row.opensAt),
    closesAt: iso(row.closesAt),
    termKey: termKeyOf(row),
    // 问题清单仍然下发（须知页可以先展示要填什么），但「不收集」的过滤掉
    fields: (row.fields || []).filter((f) => f.mode !== 'off').map((f) => ({
      k: f.k, label: f.label, type: f.type, mode: f.mode,
      opts: f.opts || [], min: f.min === undefined ? null : f.min, max: f.max === undefined ? null : f.max,
      sys: !!f.sys,
    })),
  };
}

/** 保存配置（仅超管） */
async function saveConfig(body) {
  const raw = F.object(body, '配置');
  F.keys(raw, ['enabled', 'opensAt', 'closesAt', 'fields', 'version']);
  const opensAt = timeOrNull(raw.opensAt, '开始时间');
  const closesAt = timeOrNull(raw.closesAt, '结束时间');
  if (opensAt >= closesAt) fail(Codes.PARAM_ERROR, '开始时间必须早于结束时间');
  if (typeof raw.enabled !== 'boolean') fail(Codes.PARAM_ERROR, '开关设置无效');
  const fields = F.fields(raw.fields);
  if (fields.filter((f) => f.mode !== 'off').length === 0) fail(Codes.PARAM_ERROR, '至少要保留一个问题');
  const current = await configRow();
  if (raw.version !== undefined && Number(raw.version) !== Number(current.version)) {
    fail(Codes.CONFLICT, '配置已被别人改过，请刷新后重试');
  }
  const next = {
    _id: CFG_ID, enabled: raw.enabled, opensAt, closesAt, fields,
    version: (current.version || 1) + 1, updatedAt: nowMs(),
  };
  await insertWithId(CFG, CFG_ID, next).catch(() => updateById(CFG, CFG_ID, {
    enabled: next.enabled, opensAt, closesAt, fields, version: next.version, updatedAt: next.updatedAt,
  }));
  return config();
}

/* ───────────────── 申请单 DTO ───────────────── */

function statusOf(row, cfg) {
  if (row.status === 'pass' || row.status === 'reject') return row.status;
  // 期结束仍未审 → 查询侧显示「已失效」，但库里仍是 pending（管理员历史列表还能看到）
  const state = windowState(cfg);
  if (state === 'closed' && row.termKey === termKeyOf(cfg)) return 'expired';
  return 'pending';
}
function maskName(name) {
  const s = String(name || '');
  if (s.length <= 1) return s || '—';
  if (s.length === 2) return `${s[0]}*`;
  return `${s[0]}${'*'.repeat(s.length - 2)}${s[s.length - 1]}`;
}
function publicDTO(row, cfg) {
  const st = statusOf(row, cfg);
  return {
    name: maskName(row.name),
    grade: row.grade || '',
    cls: F.displayClass(row.cls),
    seat: row.seat || '',
    status: st,
    statusText: ({ pending: '待审核', pass: '已通过', reject: '已拒绝', expired: '已失效' })[st],
    username: st === 'pass' ? (row.username || '') : '',
    createdAt: iso(row.createdAt),
    reviewedAt: iso(row.reviewedAt),
  };
}
function adminDTO(row, cfg) {
  return {
    id: String(row._id),
    name: row.name, grade: row.grade, cls: F.displayClass(row.cls), seat: row.seat || '',
    sid: row.sid || '', sidMismatch: !!row.sidMismatch,
    code: row.code || '',
    answers: row.answers || {},
    status: statusOf(row, cfg),
    username: row.username || '',
    createdAt: iso(row.createdAt),
    reviewedAt: iso(row.reviewedAt),
  };
}

/* ───────────────── 学生端：提交 / 查询 ───────────────── */

function randCode() { return String(1000 + (crypto.randomBytes(2).readUInt16BE(0) % 9000)); }

/** 提交申请（重复提交保原码） */
async function submit(ctx, body) {
  await ready();
  await hit(minuteBucket('submit', sourceOf(ctx)), 5, '提交过于频繁，请稍后再试');
  const cfg = await configRow();
  if (windowState(cfg) === 'off') fail(Codes.MODULE_DISABLED, '本期暂未开放账号申请');
  if (windowState(cfg) !== 'open') {
    fail(Codes.CONFLICT, windowState(cfg) === 'upcoming' ? '申请期还没开始' : '本期申请已结束');
  }
  const rec = F.application(body, cfg);
  if (!rec.name) fail(Codes.PARAM_ERROR, '请填写姓名');
  const username = F.usernameOf(rec);
  if (!username) fail(Codes.PARAM_ERROR, '入学年份、班级、班内序号要能拼出学号，请检查');
  const sidMismatch = !!(rec.sid && rec.sid !== username);
  const termKey = termKeyOf(cfg);
  const personKey = `apply_person:${termKey}:${username}`;
  const now = nowMs();

  const ownerId = await getUniqueOwner('apply_person', `${termKey}:${username}`);
  const fields = {
    termKey, name: rec.name, grade: rec.grade, cls: rec.cls, seat: rec.seat, sid: rec.sid,
    sidMismatch, answers: rec.answers, updatedAt: now,
  };
  if (ownerId) {
    // 本期内本人已有申请：覆盖内容、保留原码与原审核结论（除非已拒绝，允许重新提一条）
    const exist = await findById(APPLY, ownerId);
    if (exist && exist.status === 'pending') {
      await updateById(APPLY, ownerId, fields);
      return { code: exist.code, status: 'pending', statusText: '待审核', repeated: true };
    }
    if (exist && exist.status === 'pass') {
      // 已通过的账号不再改动内容，直接回原码告诉他去登录
      return { code: exist.code, status: 'pass', statusText: '已通过', repeated: true };
    }
  }

  // 新单：先定文档 id，再抢 4 位码（码全局唯一，撞了重试）
  const docId = crypto.randomBytes(12).toString('hex');
  let code = '';
  for (let i = 0; i < 8; i += 1) {
    const candidate = randCode();
    const got = await reserveUnique('apply_code_owner', candidate, docId);
    if (got) { code = candidate; break; }
  }
  if (!code) fail(Codes.SERVER_ERROR, '暂时无法生成验证码，请稍后再试');

  const id = await nextId(APPLY);
  await insertOne(APPLY, {
    _id: docId, id, ...fields, code,
    status: 'pending', userId: null, username: '',
    reviewedAt: null, reviewedBy: null, reviewedByName: '',
    createdAt: now,
  });
  if (!ownerId) await reserveUnique('apply_person', `${termKey}:${username}`, docId);
  else await updateWhere('unique_keys', { _id: `apply_person:${termKey}:${username}` }, { owner_id: docId });
  return { code, status: 'pending', statusText: '待审核', repeated: false };
}

/** 凭四位验证码查进度（姓名脱敏返回） */
async function query(ctx, body) {
  await ready();
  await hit(minuteBucket('query', sourceOf(ctx)), 8, '查询过于频繁，请稍后再试');
  const raw = body && body.code !== undefined ? String(body.code) : '';
  const code = raw.replace(/\D/g, '');
  if (code.length !== 4) fail(Codes.PARAM_ERROR, '请输入四位验证码');
  const docId = await getUniqueOwner('apply_code_owner', code);
  const row = docId ? await findById(APPLY, docId) : null;
  if (!row) {
    // 全局防扫：所有来源的失败累加，一分钟超过 80 次就整体封（正常用户根本到不了这个量）
    await hit(`acc:scan:${Math.floor(nowMs() / 60000)}`, 80, '查询过于频繁，请稍后再试');
    fail(Codes.NOT_FOUND, '没有这个验证码');
  }
  const cfg = await configRow();
  return publicDTO(row, cfg);
}

/* ───────────────── 管理端：列表 / 审核 ───────────────── */

async function list(query_) {
  const q = query_ || {};
  const cfg = await configRow();
  const termKey = q.termKey ? String(q.termKey) : termKeyOf(cfg);
  const rows = await findMany(APPLY, { termKey }, { orderBy: [['createdAt', 'desc']], limit: 100 });
  const all = rows || [];
  const counts = { pending: 0, pass: 0, reject: 0, expired: 0 };
  all.forEach((row) => { counts[statusOf(row, cfg)] = (counts[statusOf(row, cfg)] || 0) + 1; });
  const state = q.status && q.status !== 'all' ? String(q.status) : '';
  const kw = String(q.keyword || '').trim().toLowerCase();
  const filtered = all.filter((row) => {
    if (state && statusOf(row, cfg) !== state) return false;
    if (!kw) return true;
    const hay = [row.name, row.cls, row.seat, row.grade, row.code, row.sid, row.username]
      .map((v) => String(v === undefined || v === null ? '' : v).toLowerCase()).join(' ');
    return hay.indexOf(kw) >= 0;
  });
  return {
    termKey, windowState: windowState(cfg),
    counts: { pending: counts.pending || 0, pass: counts.pass || 0, reject: counts.reject || 0, all: all.length },
    list: filtered.slice(0, 100).map((row) => adminDTO(row, cfg)),
  };
}

/** 批量通过 / 批量拒绝（拒绝不填理由） */
async function review(ctx, body) {
  const raw = F.object(body, '审核内容');
  F.keys(raw, ['ids', 'action']);
  if (!Array.isArray(raw.ids) || !raw.ids.length) fail(Codes.PARAM_ERROR, '请先选择申请');
  if (raw.ids.length > 100) fail(Codes.PARAM_ERROR, '一次最多处理 100 条');
  if (!['pass', 'reject'].includes(raw.action)) fail(Codes.PARAM_ERROR, '不支持的审核动作');

  const cfg = await configRow();
  const reviewedAt = nowMs();
  const operator = (ctx && (ctx.admin && (ctx.admin.name || ctx.admin.username))) || '';
  const result = { pass: 0, reject: 0, skipped: [] };

  for (const id of raw.ids) {
    const row = await findById(APPLY, String(id));
    if (!row) { result.skipped.push({ name: '', reason: '申请不存在' }); continue; }
    if (row.status !== 'pending') { result.skipped.push({ name: row.name, reason: '已经审过了' }); continue; }

    if (raw.action === 'reject') {
      await updateById(APPLY, row._id, { status: 'reject', reviewedAt, reviewedBy: (ctx && ctx.admin && ctx.admin.id) || null, reviewedByName: operator });
      result.reject += 1;
      continue;
    }

    // 通过：立刻建账号（已有同名账号就绑定，不重建、不重置密码）
    const username = F.usernameOf(row);
    if (!username) { result.skipped.push({ name: row.name, reason: '入学年份/班级/序号不完整，拼不出学号' }); continue; }
    let userId = null;
    // ⚠️ 先按 username 直查 user 表，**不能只看 unique_keys**：
    //    阶段 8 迁移过来的历史账号、以及早期名册导入的账号，库里可能没有对应的唯一键文档，
    //    只看键会以为「还没人注册」→ 建出第二个同名校号（学生登录时按 username 查会拿到哪一条看运气）。
    const existUser = await findOne(C.USER, { username });
    if (existUser) {
      userId = existUser.id;
      // 顺手把缺的唯一键补登记，后续导入/申请都靠它
      await reserveUnique('user_name', username, existUser.id);
    } else {
      const owner = await getUniqueOwner('user_name', username);
      if (owner) {
        userId = owner;
      } else {
        const newId = await nextId(C.USER);
        const got = await reserveUnique('user_name', username, newId);
        if (!got) {
          userId = await getUniqueOwner('user_name', username);
        } else {
          const now = nowMs();
          await insertOne(C.USER, {
            id: newId, openid: null, username,
            password: await Account.hashInitPasswordFor(username),
            grade: row.grade, classNo: F.displayClass(row.cls).replace(/\D/g, '') || row.cls, seatNo: row.seat,
            remark: row.name || null, nickname: row.name || null,
            status: 1, pwdChangedAt: null, loginCount: 0,
            importBatchId: null,
            createTime: now, updateTime: now,
          });
          userId = newId;
          await Account.invalidate(username);
        }
      }
    }
    await updateById(APPLY, row._id, {
      status: 'pass', userId, username,
      reviewedAt, reviewedBy: (ctx && ctx.admin && ctx.admin.id) || null, reviewedByName: operator,
    });
    result.pass += 1;
  }
  return result;
}

module.exports = {
  CFG, APPLY, RATE,
  config, publicConfig, saveConfig, submit, query, list, review,
  // 供测试脚本使用
  _internals: { windowState, termKeyOf, statusOf, maskName, defaultConfig, DEFAULT_FIELDS, randCode },
};
