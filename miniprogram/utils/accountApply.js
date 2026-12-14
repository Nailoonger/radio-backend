// 账号申请门面（2026-12-14）
//
// 三个公开接口，都不需要登录 —— 没账号的人正是来申请的。
// ⚠️ 一定要 scope='public'：走 user 通道会带上没登录的 token，被 40101 拦掉。
const transport = require('./request.js');

const TYPE_TXT = { text: '单行文本', number: '数字', select: '下拉', radio: '单选', checkbox: '多选' };

function api(path, method = 'GET', body = {}) {
  if (typeof transport.getMode === 'function' && transport.getMode() !== 'cloud') {
    return Promise.reject({ code: -1, message: '账号申请服务暂不可用，请稍后再试' });
  }
  return transport.request('/user/account-apply/' + path, method, body, 'public', { sensitive: true });
}

const current = () => api('current');
const submit = (fields) => api('apply', 'POST', { fields });
const queryByCode = (code) => api('query', 'POST', { code });

function errorText(error) {
  if (!error) return '操作失败，请稍后再试';
  const code = Number(error.code);
  if (code === 40302) return '本期还没开放账号申请';
  if (code === 40901) return error.message || '不在申请时间内';
  if (code === 40401) return '没有这个验证码，核对一下再试';
  if (code === 40301) return '操作太频繁了，歇一会儿再试';
  return error.message || '操作失败，请稍后再试';
}

/** 数字题区间文案：1 ~ 60 / ≥ 1 / ≤ 60 / 空 */
function rangeText(f) {
  const hasMin = f.min !== null && f.min !== undefined && f.min !== '';
  const hasMax = f.max !== null && f.max !== undefined && f.max !== '';
  if (hasMin && hasMax) return f.min + ' ~ ' + f.max;
  if (hasMin) return '≥ ' + f.min;
  if (hasMax) return '≤ ' + f.max;
  return '';
}

/** 服务端下发的字段 → 页面要渲染的形状（WXML 里不做运算） */
function toViewFields(fields, values) {
  return (fields || []).map(function (f) {
    const val = values && values[f.k] !== undefined ? values[f.k] : '';
    const opts = (f.opts || []).map(function (label) {
      return { label: label, on: f.type === 'checkbox' ? (val || []).indexOf(label) >= 0 : val === label };
    });
    const range = rangeText(f);
    return {
      k: f.k, label: f.label, type: f.type, mode: f.mode,
      required: f.mode === 'req',
      reqText: f.mode === 'req' ? '' : '选填',
      typeText: TYPE_TXT[f.type] || '',
      opts: opts,
      optsText: (f.opts || []).slice(),
      hasOpts: opts.length > 0,
      min: f.min === undefined ? null : f.min,
      max: f.max === undefined ? null : f.max,
      range: range,
      value: f.type === 'checkbox' ? '' : String(val === undefined || val === null ? '' : val),
      placeholder: f.type === 'number' ? (range ? '只能填 ' + range : '填数字') : '请填写',
      hint: f.type === 'number' && range ? '只能填 ' + range + ' 的整数' : '',
      // 多选：把已选拼成一行给用户看，WXML 里不拼串
      pickedText: f.type === 'checkbox' ? (val || []).join('、') : '',
    };
  });
}

/** 校验一份填写内容：返回错误文案，null = 通过（与服务端同一套规则，只为少跑一趟） */
function validate(fields, values) {
  for (let i = 0; i < fields.length; i += 1) {
    const f = fields[i];
    if (f.mode === 'off') continue;
    const raw = values[f.k];
    if (f.type === 'checkbox') {
      const arr = raw || [];
      if (!arr.length && f.mode === 'req') return '请选择「' + f.label + '」';
      continue;
    }
    const v = raw === undefined || raw === null ? '' : String(raw).trim();
    if (!v) {
      if (f.mode === 'req') return (f.type === 'text' || f.type === 'number' ? '请填写「' : '请选择「') + f.label + '」';
      continue;
    }
    if (f.type === 'number') {
      const n = Number(v);
      if (!isFinite(n) || Math.floor(n) !== n) return '「' + f.label + '」只能填整数';
      if (f.min !== null && f.min !== undefined && n < Number(f.min)) {
        return rangeText(f) ? '「' + f.label + '」要在 ' + rangeText(f) + ' 之间' : '「' + f.label + '」不能小于 ' + f.min;
      }
      if (f.max !== null && f.max !== undefined && n > Number(f.max)) {
        return rangeText(f) ? '「' + f.label + '」要在 ' + rangeText(f) + ' 之间' : '「' + f.label + '」不能大于 ' + f.max;
      }
    }
    if (f.type === 'select' || f.type === 'radio') {
      if ((f.opts || []).indexOf(v) < 0) return '「' + f.label + '」的选项不对';
    }
  }
  // 学号固定 8 位（入学年份 4 + 班级 2 + 班内序号 2），跟服务端同一条闸
  const sid = String(values.sid || '').trim();
  if (sid && !/^\d{8}$/.test(sid)) return '学号是固定 8 位数字，请照学籍填';
  return null;
}

module.exports = { TYPE_TXT, current, submit, queryByCode, errorText, rangeText, toViewFields, validate };
