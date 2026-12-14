'use strict';

/**
 * 账号申请 · 管理端（仅超管）
 *
 * ⚠️ 这组接口里**没有一条**是社干能调的：
 *    申请单里是学生姓名 + 班级 + 序号，配表单还能改「建账号要用哪几项」，
 *    属于「改全局」的动作，全部 `asSuper`。
 */
const { asSuper } = require('./_kit');
const svc = require('../../services/accountApply');

async function config(ctx) { asSuper(ctx); return svc.config(); }
async function saveConfig(ctx) { asSuper(ctx); return svc.saveConfig(ctx.body || {}); }
async function applications(ctx) { asSuper(ctx); return svc.list(ctx.query || {}); }
async function review(ctx) { asSuper(ctx); return svc.review(ctx, ctx.body || {}); }

module.exports = { config, saveConfig, applications, review };
