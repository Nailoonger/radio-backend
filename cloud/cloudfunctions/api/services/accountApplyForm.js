'use strict';

/**
 * 账号申请 · 表单配置与申请内容的校验
 *
 * ═══════════ 这个文件管什么 ═══════════
 *   · 后台「申请表单」配置的合法性（题型、选项、必填、数字区间、系统问题的约束）
 *   · 学生提交上来的内容按同一份配置逐项校验（前端不信，服务端重算一遍）
 *
 * ═══════════ 系统问题（2026-12-14 定稿） ═══════════
 *   姓名 / 入学年份 / 班级 / 班内序号 / 学号 五项 = 系统问题：
 *     · 不能删（配置里少一项直接拒绝保存）
 *     · 不能设成「不收集」（否则等于变相删除，建账号时拿不到值）
 *     · 标题、题型、必填/选填 仍然可改
 *
 * ═══════════ 登录名怎么来 ═══════════
 *   ⚠️ 建账号的 username 一律「入学年份 + 班级号 + 班内序号」的数字拼接，
 *      与 services/roster.js 的 buildUsername 同一条规则（名册导入就是这么建的）。
 *      **不拿学生手填的学号当登录名** —— 填错一个数字就造出一个永远登不进去的账号。
 *      学号只做核对：和推导值不一致时给申请单打 `sidMismatch`，管理员能看到。
 */

const { ApiError, Codes } = require('../lib/response');

const SYS_KEYS = ['name', 'grade', 'cls', 'seat', 'sid'];
const SYS_LABEL = { name: '姓名', grade: '入学年份', cls: '班级', seat: '班内序号', sid: '学号' };
const TYPES = ['text', 'number', 'select', 'radio', 'checkbox'];
const OPT_TYPES = ['select', 'radio', 'checkbox'];
const MODES = ['req', 'opt', 'off'];
const MAX_FIELDS = 16;
const MAX_OPTS = 20;
const MAX_LABEL = 12;

function bad(message) { throw new ApiError(Codes.PARAM_ERROR, message); }
function object(value, label = '参数') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad(`${label}格式不正确`);
  return value;
}
function keys(value, allowed) {
  object(value);
  if (Object.keys(value).some((k) => !allowed.includes(k))) bad('包含不支持的字段');
}
function text(value, label, max, required = true) {
  if (value === undefined || value === null) {
    if (!required) return '';
    bad(`请填写${label}`);
  }
  if (typeof value !== 'string') bad(`${label}格式不正确`);
  const out = value.trim();
  if (!out) {
    if (!required) return '';
    bad(`请填写${label}`);
  }
  if (Array.from(out).length > max) bad(`${label}最多 ${max} 字`);
  return out;
}
function integerOrNull(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n)) bad(`${label}只能是整数`);
  return n;
}
function options(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_OPTS) bad(`${label}的选项最多 ${MAX_OPTS} 个`);
  const seen = new Set();
  return value.map((raw) => {
    const out = text(raw, `${label}的选项`, 20);
    if (seen.has(out)) bad(`${label}的选项不能重复`);
    seen.add(out);
    return out;
  });
}

/** 单个问题（系统问题与自定义问题走同一套结构，只是 sys 标记不同） */
function field(raw) {
  keys(raw, ['k', 'label', 'type', 'mode', 'opts', 'min', 'max', 'sys']);
  const k = String(raw.k === undefined ? '' : raw.k);
  if (!/^(?:name|grade|cls|seat|sid|x\d{1,3})$/.test(k)) bad('问题标识无效');
  const label = text(raw.label, '问题标题', MAX_LABEL);
  if (!TYPES.includes(raw.type)) bad('不支持的题型');
  const mode = raw.mode === undefined ? 'opt' : raw.mode;
  if (!MODES.includes(mode)) bad('必填设置无效');
  const sys = SYS_KEYS.includes(k);
  if (sys && mode === 'off') bad(`「${label}」是系统问题，不能设为不收集`);
  const out = { k, label, type: raw.type, mode, opts: [], min: null, max: null, sys };
  if (OPT_TYPES.includes(raw.type)) {
    out.opts = options(raw.opts, label);
    if (out.opts.length < 2) bad(`「${label}」至少要有 2 个选项`);
  }
  if (raw.type === 'number') {
    out.min = integerOrNull(raw.min, `「${label}」的区间下限`);
    out.max = integerOrNull(raw.max, `「${label}」的区间上限`);
    if (out.min !== null && out.max !== null && out.min > out.max) {
      bad(`「${label}」的区间下限不能大于上限`);
    }
  }
  return out;
}

/** 整张表单：五项系统问题必须在、顺序随他、总量有上限 */
function fields(value) {
  if (!Array.isArray(value) || !value.length) bad('申请表单不能为空');
  if (value.length > MAX_FIELDS) bad(`问题最多 ${MAX_FIELDS} 个`);
  const seen = new Set();
  const list = value.map((raw) => {
    const out = field(object(raw, '问题'));
    if (seen.has(out.k)) bad('问题标识不能重复');
    seen.add(out.k);
    return out;
  });
  SYS_KEYS.forEach((k) => {
    if (!seen.has(k)) bad(`系统问题「${SYS_LABEL[k]}」不能删除`);
  });
  return list;
}

function fieldOf(list, k) { return (list || []).filter((f) => f.k === k)[0] || null; }

/** 数字题的区间判定：返回错误文案，null = 通过 */
function rangeError(f, value) {
  const n = Number(value);
  if (!Number.isFinite(n) || Math.floor(n) !== n) return `「${f.label}」只能填整数`;
  if (f.min !== null && n < f.min) {
    return f.max !== null ? `「${f.label}」要在 ${f.min} ~ ${f.max} 之间` : `「${f.label}」不能小于 ${f.min}`;
  }
  if (f.max !== null && n > f.max) {
    return f.min !== null ? `「${f.label}」要在 ${f.min} ~ ${f.max} 之间` : `「${f.label}」不能大于 ${f.max}`;
  }
  return null;
}

/**
 * 按配置校验一份申请内容
 * @returns {{name:string, grade:string, cls:string, seat:string, sid:string, answers:object}}
 */
function application(body, config) {
  object(body, '申请内容');
  const list = (config && config.fields) || [];
  const val = body.fields === undefined ? {} : object(body.fields, '申请内容');
  const answers = {};
  list.forEach((f) => {
    const raw = val[f.k];
    if (f.mode === 'off') return;
    if (f.type === 'number') {
      const s = raw === undefined || raw === null ? '' : String(raw).trim();
      if (!s) { if (f.mode === 'req') bad(`请填写「${f.label}」`); answers[f.k] = ''; return; }
      const err = rangeError(f, s);
      if (err) bad(err);
      answers[f.k] = s;
      return;
    }
    if (OPT_TYPES.includes(f.type)) {
      if (f.type === 'checkbox') {
        const arr = raw === undefined || raw === null ? [] : raw;
        if (!Array.isArray(arr)) bad(`「${f.label}」的选项无效`);
        if (arr.some((v) => typeof v !== 'string' || !f.opts.includes(v))) bad(`「${f.label}」的选项无效`);
        if (!arr.length && f.mode === 'req') bad(`请选择「${f.label}」`);
        answers[f.k] = arr.slice();
        return;
      }
      const s = raw === undefined || raw === null ? '' : String(raw).trim();
      if (!s) { if (f.mode === 'req') bad(`请选择「${f.label}」`); answers[f.k] = ''; return; }
      if (!f.opts.includes(s)) bad(`「${f.label}」的选项无效`);
      answers[f.k] = s;
      return;
    }
    const s = text(raw === undefined || raw === null ? '' : String(raw), `「${f.label}」`, 40, f.mode === 'req');
    if (Object.prototype.hasOwnProperty.call(SYS_LABEL, f.k) && s && f.k !== 'sid') {
      // 姓名/年份/班级/序号四项还要再过一道格式闸（名册是这么存的，别让脏值进库）
      if (f.k === 'name' && !/^[\u4e00-\u9fa5·]{2,20}$/.test(s)) bad('姓名只能是汉字（含「·」）');
    }
    answers[f.k] = s;
  });

  const get = (k) => String(answers[k] === undefined ? '' : answers[k] || '').trim();
  /**
   * ⚠️ **学号固定 8 位**（2026-12-14 陛下明确）＝ 入学年份 4 位 + 班级 2 位 + 班内序号 2 位。
   *    所以这三段都得死守：年级 4 位、班级 1~99、序号 1~99（超过 99 就拼不出 8 位了，
   *    名册侧 `CLASS_MAX/SEAT_MAX` 也是 99，两边同口径）。
   *    `cls` / `seat` 可以是「3 班」「03」这种带字的写法，只认里面那串数字。
   */
  const sid = get('sid');
  if (sid && !/^\d{8}$/.test(sid)) bad('学号是固定 8 位数字，请照学籍填');
  const seat = get('seat');
  if (seat) {
    if (!/^\d{1,2}$/.test(seat)) bad('班内序号应为 1~99 的数字');
    if (Number(seat) < 1) bad('班内序号应为 1~99 的数字');
  }
  const cls = get('cls');
  if (cls) {
    const cn = String(cls).replace(/\D/g, '');
    if (!cn || Number(cn) < 1 || Number(cn) > 99) bad('班级应为 1~99 的数字');
  }
  const grade = get('grade');
  if (grade && !/^\d{4}$/.test(grade)) bad('入学年份应为 4 位年份');
  return {
    name: get('name'), grade, cls, seat, sid,
    // 自定义问题的答案单独放一层，系统问题不缺字段、也不跟列名混
    answers: Object.keys(answers).filter((k) => !SYS_KEYS.includes(k)).reduce((acc, k) => {
      const v = answers[k];
      if (v === '' || (Array.isArray(v) && !v.length)) return acc;
      acc[k] = v;
      return acc;
    }, {}),
  };
}

/**
 * 登录名：入学年份 + 班级号 + 班内序号，**与名册导入逐字同一条规则**。
 *
 * ⚠️⚠️ 班级和序号必须**补零到两位**（2026-12-14 陛下问「1 号会不会识别成 01」，查出这里原来是错的）。
 *    名册侧 `roster.js#normalizePart` 是 `String(n).padStart(2,'0')`，于是名册里 3 班 1 号 = `20260301`。
 *    这边原来只抽数字不补零，会拼出 `202631` —— 跟名册**不是一个号**：
 *      · 审核通过时查不到名册里那个人，凭空多建一份账号；
 *      · 学生按名册发的学号 `20260301` 登录不进（我们建的是 202631）；
 *      · `sidMismatch` 还会把每条都标成「学号对不上」。
 *    这个 bug 只在「序号或班级是个位数」时暴露 —— 也就是绝大多数人。
 */
function digitsOf(value) { return String(value === undefined || value === null ? '' : value).replace(/\D/g, ''); }
function pad2(value) {
  const d = digitsOf(value);
  if (!d) return '';
  const n = parseInt(d, 10);
  return Number.isFinite(n) ? String(n).padStart(2, '0') : d;
}
function usernameOf(rec) {
  const grade = digitsOf(rec.grade);   // 4 位年份，application() 已校验
  const cls = pad2(rec.cls);
  const seat = pad2(rec.seat);
  if (!grade || !cls || !seat) return '';
  const u = `${grade}${cls}${seat}`;
  // 出口再兜一道：学号固定 8 位，拼出来不是 8 位就是脏值（班级/序号超 99 的情况）
  return /^\d{8}$/.test(u) ? u : '';
}
function displayClass(cls) {
  const d = digitsOf(cls);
  return d ? `${d.replace(/^0+(?=\d)/, '')} 班` : String(cls || '');
}

module.exports = {
  SYS_KEYS, SYS_LABEL, TYPES, OPT_TYPES, MODES, MAX_FIELDS, MAX_OPTS, MAX_LABEL,
  object, keys, text, fields, field, fieldOf, rangeError, application, usernameOf, displayClass,
};
