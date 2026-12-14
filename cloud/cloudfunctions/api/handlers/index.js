'use strict';

/**
 * handler 注册表 + 惰性解析
 *
 * ═══════════ 为什么必须是「静态表」而不是动态拼路径 ═══════════
 * 路由表里的 handlerKey（如 'user.submit.create'）要映射到某个文件 + 某个导出方法。
 * 最直觉的写法是动态拼：
 *
 *     const mod = require('./' + segs.join('/'));     // ❌ 已废弃
 *
 * ⚠️⚠️ 但云函数是**单文件打包**上线的（见 cloud/scripts/sync.js —— 因为 Windows 下
 *    开发者工具 CLI 会把路径分隔符 `\` 写进压缩包条目名，子目录文件根本传不上去）。
 *    打包器靠**静态分析**找依赖，动态拼接的路径它看不见 → 目标文件不会进产物
 *    → 线上报 `Cannot find module ...`。
 *    因此这里显式列出每个模块，写法必须保持「字面量 require」。
 *
 * ⚠️ 惰性求值：每个 entry 是 `() => require('...')`，只有真正命中的路由才加载该模块。
 *    某个模块依赖缺失只影响它自己，不会把整个网关拖挂。
 *
 * ⚠️ 新增 handler 模块时**必须在这里登记一行**，否则调用返回「模块未登记」。
 *
 * ⚠️ 每条 `require` 路径必须是**字符串字面量**，不要拼接、不要变量。
 */

const { ApiError, Codes } = require('../lib/response');

const REGISTRY = {
  // ---- 系统 ----
  system: () => require('./system'),

  // ---- 用户端（阶段 4）----
  'user.auth': () => require('./user/auth'),
  'user.cadre': () => require('./user/cadre'),
  'user.message': () => require('./user/message'),
  'user.notice': () => require('./user/notice'),
  'user.profile': () => require('./user/profile'),
  'user.program': () => require('./user/program'),
  'user.showcase': () => require('./user/showcase'),
  'user.staff': () => require('./user/staff'),
  'user.submit': () => require('./user/submit'),
  'user.switch': () => require('./user/switch'),
  'user.recruitment': () => require('./user/recruitment'),
  // 账号申请（学生侧，2026-12-14）：申请期 / 提交 / 凭四位码查进度。不需要登录。
  'user.accountApply': () => require('./user/accountApply'),
  // 社团密钥（学生侧，2026-11-07）：输入密钥换票据 / 凭票据换社团 / 换本社团头像
  'user.clubKey': () => require('./user/clubKey'),
  // 社团提报通知（学生侧，2026-11-07）：提报 / 我的提交 / 进度 / 未审修改 / 撤回
  'user.clubNotice': () => require('./user/clubNotice'),

  // ---- 管理端（阶段 7）----
  'admin.auth': () => require('./admin/auth'),
  'admin.setting': () => require('./admin/setting'),
  'admin.switch': () => require('./admin/switch'),
  'admin.program': () => require('./admin/program'),
  'admin.notice': () => require('./admin/notice'),
  'admin.message': () => require('./admin/message'),
  'admin.stats': () => require('./admin/stats'),
  'admin.cadre': () => require('./admin/cadre'),
  'admin.staff': () => require('./admin/staff'),
  'admin.showcase': () => require('./admin/showcase'),
  'admin.upload': () => require('./admin/upload'),
  'admin.adminMgr': () => require('./admin/adminMgr'),
  'admin.student': () => require('./admin/student'),
  'admin.submit': () => require('./admin/submit'),
  'admin.recruitment': () => require('./admin/recruitment'),
  // 账号申请（管理侧，2026-12-14）：申请期与表单配置 / 本期申请列表 / 批量通过拒绝。仅超管。
  'admin.accountApply': () => require('./admin/accountApply'),

  // ---- 伙伴端（2026-10-27）----
  // 与 admin.* 的区别：伙伴端要查「资格」（dutyRoles / department），
  // 且人员值班线是一整套独立业务（时段/可排时间/请假/考勤/轮值），单独命名空间便于收敛。
  'partner.me': () => require('./partner/me'),
  'partner.slots': () => require('./partner/slots'),
  'partner.availability': () => require('./partner/availability'),
  'partner.draft': () => require('./partner/draft'),
  'partner.rule': () => require('./partner/rule'),
  'partner.leave': () => require('./partner/leave'),
  'partner.attendance': () => require('./partner/attendance'),
  'partner.schedule': () => require('./partner/schedule'),
  'partner.feedback': () => require('./partner/feedback'),
  'partner.accounts': () => require('./partner/accounts'),
  'partner.permissions': () => require('./partner/permissions'),
  // 社团密钥（2026-11-07）：列表 / 详情 / 改社团信息 / 重置（唯一一次给明文）/ 启用作废
  'partner.clubKeys': () => require('./partner/clubKeys'),
  // 广播通知处理台（2026-11-07）：队列 / 详情 / 通过驳回 / 标记已播出
  'partner.clubNotice': () => require('./partner/clubNotice'),
};

const cache = new Map();
const missing = new Set();

/**
 * 未就绪时的兜底 handler。
 *
 * ⚠️ 迁移期刻意把**真实原因**拼进 message：原来只有笼统一句「接口迁移中」，
 *    于是「模块名写错 / 依赖缺失 / 模块不存在」长得一模一样，只能干瞪眼。
 *    现在一眼可辨：`模块未登记：admin.submit（尚未移植）` / `Cannot find module 'xxx'`。
 */
function todoHandler(handlerKey, reason) {
  return async () => {
    const tail = reason ? ` · 原因：${reason}` : '';
    throw new ApiError(Codes.SERVER_ERROR, `接口未就绪（${handlerKey}）${tail}`);
  };
}

function resolveHandler(handlerKey) {
  if (cache.has(handlerKey)) return cache.get(handlerKey);

  const dot = handlerKey.lastIndexOf('.');
  const modKey = dot < 0 ? handlerKey : handlerKey.slice(0, dot);
  const method = dot < 0 ? handlerKey : handlerKey.slice(dot + 1);

  let handler = null;
  let reason = '';

  const loader = REGISTRY[modKey];
  if (!loader) {
    reason = `模块未登记：${modKey}（尚未移植）`;
  } else {
    try {
      const mod = loader();
      if (mod && typeof mod[method] === 'function') handler = mod[method];
      else reason = `模块 ${modKey} 未导出 ${method}`;
    } catch (e) {
      // 模块内部出错（依赖缺失 / 打包遗漏）时不要让整个网关挂掉
      reason = (e && e.message) || String(e);
      console.error('[handlers] 载入失败', handlerKey, reason);
    }
  }

  if (!handler) {
    if (!missing.has(handlerKey)) {
      missing.add(handlerKey);
      console.log('[handlers] 未就绪', handlerKey, reason);
    }
    handler = todoHandler(handlerKey, reason);
  }

  cache.set(handlerKey, handler);
  return handler;
}

/** 供自检脚本断言「路由表里的每个 handlerKey 都已登记」 */
function registeredModules() {
  return Object.keys(REGISTRY);
}

module.exports = { resolveHandler, registeredModules };
