'use strict';

/**
 * 账号申请 · 学生侧（不需要登录：没账号才来申请）
 *
 * 三个接口：
 *   GET  /user/account-apply/current  当前申请期 + 表单结构（敷衍到「今天开不开放」）
 *   POST /user/account-apply/apply    提交申请 → 返回四位验证码
 *   POST /user/account-apply/query    凭四位码查进度（姓名脱敏）
 */
const svc = require('../../services/accountApply');

async function current(ctx) { return svc.publicConfig(ctx); }
async function apply(ctx) { return svc.submit(ctx, ctx.body || {}); }
async function query(ctx) { return svc.query(ctx, ctx.body || {}); }

module.exports = { current, apply, query };
