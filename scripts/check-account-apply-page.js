#!/usr/bin/env node
'use strict';

/**
 * 账号申请（小程序页 + 门面 + 后台面板）静态自检
 *
 * 用法（仓库根目录）：
 *   node scripts/check-account-apply-page.js
 *   判据：末尾打印 ALL OK（有 X 行则失败）
 *
 * 为什么要有它：这一批文件里有大量「写错了也不报错」的东西 ——
 *   · wxml 里 bindtap="onSubmit" 打错一个字母 → 点了没反应，控制台干净
 *   · wxml 里写了 `{{a?.b}}` / `{{arr.map(x => x)}}` → 真机白屏或整段不渲染
 *   · 自己新配一个色值 → 设计系统被偷偷改掉（本项目明令禁止）
 *   · 前端调的接口路由表里没有 → 线上 404，本地因为没联调看不出来
 * 这些不靠人眼，靠脚本。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PAGE = path.join(ROOT, 'miniprogram/pages/account-apply');
const UTIL = path.join(ROOT, 'miniprogram/utils/accountApply.js');
const PANEL = path.join(ROOT, 'admin-web/src/components/StudentApplyPanel.vue');
const VIEW = path.join(ROOT, 'admin-web/src/views/StudentAccounts.vue');
const ROUTER = path.join(ROOT, 'cloud/cloudfunctions/api/router.js');

let fail = 0;
const bad = (m) => { console.log('  X  ' + m); fail += 1; };
const ok = (m) => console.log('  .  ' + m);
const read = (p) => fs.readFileSync(p, 'utf8');

/* ── 1. 文件齐、json 能解析、app.json 注册 ── */
console.log('[1] 文件与路由注册');
for (const ext of ['js', 'wxml', 'wxss', 'json']) {
  const f = path.join(PAGE, 'index.' + ext);
  if (!fs.existsSync(f)) bad('缺 index.' + ext);
}
try { JSON.parse(read(path.join(PAGE, 'index.json'))); ok('index.json 可解析'); }
catch (e) { bad('index.json 解析失败: ' + e.message); }

const app = JSON.parse(read(path.join(ROOT, 'miniprogram/app.json')));
if (!(app.pages || []).includes('pages/account-apply/index')) bad('app.json 没注册 pages/account-apply/index');
else ok('app.json 已注册');

const mine = read(path.join(ROOT, 'miniprogram/pages/mySubmit/mySubmit.wxml'));
if (!/bindtap="goAccountApply"/.test(mine)) bad('我的页没有「账号申请」入口（bindtap=goAccountApply）');
else ok('我的页入口在');
const mineJs = read(path.join(ROOT, 'miniprogram/pages/mySubmit/mySubmit.js'));
if (!/goAccountApply\s*\(/.test(mineJs)) bad('mySubmit.js 没有 goAccountApply 方法');
else ok('跳转方法在');
if (!/账号申请/.test(mine)) bad('入口文案不是「账号申请」');
if (mine.indexOf('加入我们') > mine.indexOf('账号申请')) bad('「账号申请」没排在「加入我们」下面');
else ok('入口位置：加入我们 → 账号申请');

/* ── 2. wxml 事件处理器都在 js 里 ── */
console.log('[2] wxml handler ↔ js 方法');
const wxml = read(path.join(PAGE, 'index.wxml'));
const js = read(path.join(PAGE, 'index.js'));
const hasMethod = (name) => {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?:^|[\\s,{])(?:async\\s+)?' + esc + '\\s*[:(]', 'm').test(js);
};
const handlers = new Set();
for (const m of wxml.matchAll(/(?:bind|catch)(?::)?[a-z]+="([A-Za-z_$][\w$]*)"/g)) handlers.add(m[1]);
const miss = [...handlers].filter((h) => !hasMethod(h));
if (miss.length) bad('js 缺方法: ' + miss.join(','));
else ok('handlers=' + handlers.size + ' 全有对应方法');

/* ── 3. WXML 只许它支持的表达式 ── */
console.log('[3] WXML 表达式（真机会静默失败的那几种）');
const FORBID = [
  [/\?\./, '可选链 ?.'],
  [/\?\?/, '空值合并 ??'],
  [/=>/, '箭头函数'],
  [/\.map\s*\(/, '.map()'],
  [/\.filter\s*\(/, '.filter()'],
  [/\.join\s*\(/, '.join()'],
  [/\bnew\s+[A-Z]/, 'new 构造'],
  [/`/, '模板字符串'],
  [/[^.]\blength\s*\)/, '带括号的表达式取 length'],
];
const hits = FORBID.filter(([re]) => re.test(wxml)).map(([, name]) => name);
if (hits.length) bad('wxml 里出现不支持的写法: ' + hits.join('、'));
else ok('未出现 ?. / ?? / 箭头 / map / new / 模板串');

/* ── 4. 不自起颜色 ── */
console.log('[4] 配色只走变量');
const wxss = read(path.join(PAGE, 'index.wxss'));
const ALLOW = new Set(['#fff', '#ffffff', '#000', '#000000', 'transparent', 'currentColor', 'inherit', 'none']);
const colorRe = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\([^)]*\)/g;
const badColors = (wxss.match(colorRe) || []).filter((c) => !ALLOW.has(String(c).toLowerCase()));
if (badColors.length) bad('wxss 里有非白/非黑的硬编码色: ' + [...new Set(badColors)].join(', '));
else ok('wxss 无自造色（只有 #fff / transparent）');
const pxColors = (wxml.match(/#[0-9a-fA-F]{6}\b/g) || []).filter((c) => c.toLowerCase() !== '#ffffff');
if (pxColors.length) bad('wxml 里出现硬编码色: ' + pxColors.join(', '));

/* ── 5. 前端 (method, path) ↔ USER_ROUTES ── */
console.log('[5] 门面接口 ↔ 路由表');
const routerSrc = read(ROUTER);
const userBlock = routerSrc.slice(routerSrc.indexOf('const USER_ROUTES'), routerSrc.indexOf('const ADMIN_ROUTES'));
const adminBlock = routerSrc.slice(routerSrc.indexOf('const ADMIN_ROUTES'));
const routes = new Set();
for (const block of [userBlock, adminBlock]) {
  for (const m of block.matchAll(/\['(GET|POST|PUT|DELETE) (\/[^']+)'/g)) routes.add(m[1] + ' ' + m[2]);
}
ok('路由表条目 ' + routes.size + ' 条（/user + /admin）');

const util = read(UTIL);
const calls = [];
for (const m of util.matchAll(/api\(\s*'([^']+)'(?:\s*,\s*'([A-Z]+)')?/g)) {
  calls.push({ method: m[2] || 'GET', path: '/user/account-apply/' + m[1] });
}
if (!calls.length) bad('门面里没扫到 api(...) 调用');
for (const c of calls) {
  if (routes.has(c.method + ' ' + c.path)) ok(c.method + ' ' + c.path);
  else bad('路由表里没有: ' + c.method + ' ' + c.path);
}

/* ── 6. 后台：面板挂在学生账号页面上，且没有另开菜单 ── */
console.log('[6] 后台页内分段');
if (!fs.existsSync(PANEL)) bad('缺 StudentApplyPanel.vue');
const view = read(VIEW);
if (!/StudentApplyPanel/.test(view)) bad('StudentAccounts.vue 没引 StudentApplyPanel');
else ok('面板已引入');
if (!/tab === 'apply'/.test(view)) bad('没有 apply 分段状态');
else ok('分段状态在');
const panel = read(PANEL);
for (const t of ['申请表单', '系统问题 · 不可删除', '批量通过', '批量拒绝', '不收集']) {
  if (!panel.includes(t)) bad('面板缺关键文案: ' + t);
}
ok('面板关键文案齐');
const cfgApi = read(path.join(ROOT, 'admin-web/src/api/accountApply.js'));
// `${base}` 先按 base 常量展开，再兜底把剩下的插值当路径参数
const baseDecl = (cfgApi.match(/const\s+base\s*=\s*['"]([^'"]+)['"]/) || [])[1] || '';
for (const m of cfgApi.matchAll(/http\.(get|put|post|delete)\(\s*[`']([^`']+)/g)) {
  const p = m[2]
    .split('${base}').join(baseDecl)
    .replace(/\$\{[^}]*\}/g, ':id');
  const key = m[1].toUpperCase() + ' ' + p;
  if (routes.has(key)) ok(key);
  else bad('后台接口路由表里没有: ' + key);
}
// 侧栏不能出现「账号申请」独立菜单
const layout = read(path.join(ROOT, 'admin-web/src/layouts/MainLayout.vue'));
if (/label:\s*'账号申请'|title:\s*'账号申请'/.test(layout)) bad('侧栏出现了独立的「账号申请」菜单（应为页内分段）');
else ok('侧栏没有另开菜单');

console.log('');
if (fail) { console.log(`失败 ${fail} 项`); process.exit(1); }
console.log('ALL OK');
