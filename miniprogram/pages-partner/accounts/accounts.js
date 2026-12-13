// pages-partner/accounts/accounts.js · v3（2026-11-14 单账号抽屉重做）
//
// 一页三段：统计 + 搜索 + 三 tab / 白卡列表 / 底部「批量重置」。
// 点行开**单账号抽屉**：任务区（密码或状态）+ 居中动作列 + 贴底蓝胶囊主按钮。
//
// ⚠️⚠️ 抽屉的口径变了（v3）：**每屏只有一个该做的事**，主按钮跟状态走 ——
//    待激活 → 复制学号和密码；已激活 → 重置并复制新密码；已停用 → 恢复启用。
//    三态的展示字段全部由 sheetOf() 算，wxml 里不许再写 if。
//    已激活**不再展示初始密码**：那号登录过、而首登强制改密 ⇒ 初始密码必然已失效，
//    先展示再补一句「可能改过」等于给一条不能用的信息（v2 的病根）。
//
// ⚠️⚠️ 三态（已激活 / 待激活 / 停用）没有现成字段：
//    admin 表只有 `status`(1/0) 和 `lastLoginAt`。
//    「待激活」＝ status=1 且 lastLoginAt 为空（账号发了、人还没进来）。
//    判定只写在 statusOf() 一处 —— 列表过滤、统计、批量重置的「仅待激活」共用它。
//    ⚠️ 后端 `resetPasswordBatch` 里是同一套条件（status=1 && !lastLoginAt），
//       改这里必须同步改那里，否则「预览 N 个」和「实际重置 M 个」对不上。
//
// ⚠️ 列表**一次拉全**（pageSize 上限 200，超过就续拉）：
//    统计条和三 tab 的数字必须是全量的，分页拉会算出「已激活 20」这种假数。
//    搜索也走本地过滤、不打接口 —— v151 就是这么做的（.acc-search 即时筛）。
//
// ⚠️ 导入名册（把学生拉进来当站员）**不在这屏**：
//    站员账号归管理端 web 后续的「站员表」管，后端 POST /partner/accounts/import 保留不动。
//
// ⚠️ 初始密码 = `user` + 学号（唯一口径见 cloud 侧 partner/accounts.js 文件头），
//    界面上直接把规则算给超管看、可一键复制；不在任何地方存明文。

const { adminRequest } = require('../../utils/request.js');

const PAGE_SIZE = 200;                 // 后端 pager() 的 maxSize，再大也会被截到 200
const ROLE_TEXT = { 0: '超管', 1: '社干', 2: '站员' };
const ST_TEXT = { ok: '已激活', todo: '待激活', off: '停用' };
/** 超管互不可管（2026-12-13）：与后端 adminGuard 同一句话，别在这里另编 */
const DENY_SUPER = '超管之间不能互相管理，请联系指导老师';

/** 三态判定 —— 全页唯一口径（后端 resetPasswordBatch 用的是同一套） */
function statusOf(x) {
  if (Number(x.status) !== 1) return 'off';
  if (!x.lastLoginAt) return 'todo';
  return 'ok';
}

/** 当前登录者（onLoad 里从 adminInfo 读；指导老师标记由后端 /admin/profile 或登录时下发） */
const ME = { id: 0, isRoot: false };

/** 后端一行 → 界面一行 */
function decorate(x) {
  const role = Number(x.role);
  const username = String(x.username || '');
  const name = x.nickname || username || ('账号' + x.id);
  const sub = [username, ROLE_TEXT[role] || '未知', String(x.department || '').trim()]
    .filter(Boolean).join(' · ');
  const st = statusOf(x);
  const isRoot = Number(x.isRoot) === 1;
  const isSelf = Number(x.id) === Number(ME.id);
  /**
   * 超管之间互不可管（2026-12-13）：非指导老师只能管 role≠0 的人；
   * 指导老师标记为 1 的那一行连指导老师自己也不能在账号页动（改昵称 / 密码走别处）。
   * ⚠️ 前端只负责不画按钮，真闸在 adminGuard。
   */
  const canManage = !isRoot && !isSelf && (ME.isRoot || role !== 0);
  return {
    id: x.id,
    name,
    username,
    sub,
    role,
    isRoot,
    isSelf,
    canManage,
    stKey: st,
    stText: ST_TEXT[st],
    stCls: st === 'ok' ? 'ok' : (st === 'off' ? 'off' : 'warn'),
    initPwd: username ? ('user' + username) : '',
  };
}

/**
 * 抽屉要显示的字段 —— 三态各算一份，wxml 只负责摆，不再写 if。
 *
 * ⚠️ 已激活不展示初始密码：登录过 + 首登强制改密 ⇒ 初始密码一定已经失效。
 *    改成陈述「已由本人设置」，要发密码就「重置并复制」（mainAct = resetcopy）。
 * ⚠️ canResetRow / canStopRow 是「这行动作有没有被主按钮接走」：
 *    已激活时主按钮就是重置，已停用时主按钮就是恢复启用，动作列里再列一遍就是重复。
 */
function sheetOf(a) {
  if (!a) return null;
  /**
   * 不可管理的行（指导老师 / 自己的行 / 非指导老师看超管）：
   * 抽屉仍然打开（要能看见他是谁、为什么动不了），但不给任何动作。
   * 文案与后端 40301 用的是同一句，别在这里另编。
   */
  if (!a.canManage) {
    return Object.assign({}, a, {
      pwdLabel: '管理权限',
      pwdValue: a.isRoot ? '只能由本人维护' : (a.isSelf ? '这是你自己的账号' : '只能由指导老师操作'),
      pwdMono: false,
      pwdNote: a.isRoot
        ? '角色 / 状态永久锁定；改昵称、改密码走「我的资料 / 修改密码」。'
        : (a.isSelf ? '不能停用 / 降级 / 删除自己，改密码请走「修改密码」。' : DENY_SUPER),
      mainText: '不可操作',
      mainAct: 'none',
      canResetRow: false,
      canStopRow: false,
    });
  }
  if (a.stKey === 'off') {
    return Object.assign({}, a, {
      pwdLabel: '账号状态',
      pwdValue: '停用期间无法登录',
      pwdMono: false,
      pwdNote: '恢复启用后，密码沿用他上次用的那个。',
      mainText: '恢复启用',
      mainAct: 'restore',
      canResetRow: true,
      canStopRow: false,
    });
  }
  if (a.stKey === 'ok') {
    return Object.assign({}, a, {
      pwdLabel: '密码',
      pwdValue: '已由本人设置',
      pwdMono: false,
      pwdNote: '超管看不到他现在的密码。要发密码给他，就重置一份新的。',
      mainText: '重置并复制新密码',
      mainAct: 'resetcopy',
      canResetRow: false,
      canStopRow: true,
    });
  }
  return Object.assign({}, a, {
    pwdLabel: '待发密码',
    pwdValue: a.initPwd,
    pwdMono: true,
    pwdNote: '首次登录会强制改成他自己的密码。',
    mainText: '复制学号和密码',
    mainAct: 'copy',
    canResetRow: true,
    canStopRow: true,
  });
}

/** 批量重置的范围规则 —— 与后端 resetPasswordBatch 的 RANGES 一一对应 */
function inRange(a, range) {
  if (range === 'cadre') return a.role === 1;
  if (range === 'staff') return a.role === 2;
  if (range === 'todo') return a.stKey === 'todo';
  return true;
}

Page({
  data: {
    statusBarHeight: 20,

    loading: true,
    listAll: [],          // 全量（已 decorate）
    vis: [],              // 当前 tab + 关键词过滤后的
    cnt: { ok: 0, todo: 0, off: 0 },
    tabs: [
      { k: 'all', t: '全部', n: 0 },
      { k: 'todo', t: '待激活', n: 0 },
      { k: 'off', t: '已停用', n: 0 },
    ],
    tab: 'all',
    kw: '',

    // 单账号抽屉
    who: null,

    // 批量重置抽屉
    resetOpen: false,
    range: 'todo',
    ranges: [
      { k: 'all', t: '全部' },
      { k: 'cadre', t: '社干' },
      { k: 'staff', t: '站员' },
      { k: 'todo', t: '仅待激活' },
    ],
    preview: [],
    resetting: false,
  },

  onLoad() {
    const app = getApp();
    if (!app || !app.isAdminLoggedIn || !app.isAdminLoggedIn()) {
      wx.reLaunch({ url: '/pages-partner/login/login' });
      return;
    }
    const info = (app.globalData && app.globalData.adminInfo) || {};
    if (Number(info.role) !== 0) {
      // 只有超管能进；非超管直接退回去，不给「看得见点不动」的界面
      wx.showToast({ title: '只有超管能管账号', icon: 'none' });
      setTimeout(() => wx.navigateBack({ delta: 1 }), 600);
      return;
    }
    ME.id = Number(info.id) || 0;
    ME.isRoot = info.isRoot === true || Number(info.isRoot) === 1;
    this.setData({ statusBarHeight: (app.globalData && app.globalData.statusBarHeight) || 20 });
    /**
     * 指导老师标记不进 token（后端每请求查库）：老会话的 adminInfo 里没有 isRoot，
     * 这里拉一次 profile 兜住 —— 否则指导老师本人打开本页会看到自己的行被当成普通超管。
     * 失败不阻塞：降级为「按普通超管渲染」，真操作仍由后端裁决。
     */
    adminRequest('/admin/profile', 'GET')
      .then((d) => {
        if (!d) return null;
        ME.id = Number(d.id) || ME.id;
        ME.isRoot = d.isRoot === true || Number(d.isRoot) === 1;
        return null;
      })
      .catch(() => null)
      .then(() => this.fetchAll());
  },

  onPullDownRefresh() {
    this.fetchAll().then(() => wx.stopPullDownRefresh());
  },

  goBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack({ delta: 1 });
    else wx.reLaunch({ url: '/pages-partner/desk/desk' });
  },

  /** 点空白处关闭抽屉时不要穿透触发底下的行 */
  noop() {},

  // ───────── 数据 ─────────
  fetchAll() {
    this.setData({ loading: true });
    const acc = [];
    const step = (page) => adminRequest('/admin/admin/list', 'GET', {
      keyword: '', page, pageSize: PAGE_SIZE,
    }).then((d) => {
      const rows = ((d && d.list) || []).map(decorate);
      rows.forEach((r) => acc.push(r));
      const total = Number((d && d.total) || 0);
      // 只有「本页拉满了且还没拉够总数」才继续 —— 否则会空转一次
      if (rows.length >= PAGE_SIZE && acc.length < total) return step(page + 1);
      return null;
    });

    return step(1)
      .then(() => {
        this.setData({ loading: false, listAll: acc });
        this.applyFilter();
      })
      .catch((err) => {
        this.setData({ loading: false });
        wx.showToast({ title: (err && err.message) || '加载失败', icon: 'none' });
      });
  },

  applyFilter() {
    const listAll = this.data.listAll || [];
    const tab = this.data.tab;
    const q = String(this.data.kw || '').trim().toLowerCase();

    const cnt = { ok: 0, todo: 0, off: 0 };
    listAll.forEach((a) => { cnt[a.stKey] = (cnt[a.stKey] || 0) + 1; });

    const vis = listAll.filter((a) => {
      if (tab === 'todo' && a.stKey !== 'todo') return false;
      if (tab === 'off' && a.stKey !== 'off') return false;
      if (!q) return true;
      return (a.name + ' ' + a.sub).toLowerCase().indexOf(q) >= 0;
    });

    this.setData({
      vis,
      cnt,
      tabs: [
        { k: 'all', t: '全部', n: listAll.length },
        { k: 'todo', t: '待激活', n: cnt.todo },
        { k: 'off', t: '已停用', n: cnt.off },
      ],
    });
  },

  onKw(e) {
    this.setData({ kw: e.detail.value });
    this.applyFilter();
  },

  onTab(e) {
    const k = e.currentTarget.dataset.k;
    if (k === this.data.tab) return;
    this.setData({ tab: k });
    this.applyFilter();
  },

  // ───────── 单账号抽屉 ─────────
  onOpenWho(e) {
    const item = this.data.vis[Number(e.currentTarget.dataset.idx)];
    if (!item) return;
    this.setData({ who: sheetOf(item) });
  },

  onCloseWho() {
    this.setData({ who: null });
  },

  /** 贴底蓝胶囊 —— 三态一个入口，按 sheetOf 算出来的 mainAct 分派 */
  onMain() {
    const w = this.data.who;
    if (!w) return;
    if (w.mainAct === 'none' || !w.canManage) {
      return wx.showToast({ title: w.pwdValue || DENY_SUPER, icon: 'none' });
    }
    if (w.mainAct === 'restore') return this.onToggleStatus();
    if (w.mainAct === 'resetcopy') return this._resetAndCopy();
    return this.onCopy();
  },

  /** 抽屉里的行不可管理时统一拦一句（文案与后端 40301 同源） */
  _denyIfLocked() {
    const w = this.data.who;
    if (w && !w.canManage) {
      wx.showToast({ title: w.pwdValue || DENY_SUPER, icon: 'none' });
      return true;
    }
    return false;
  },

  /** 待激活态：把「账号 + 初始密码」两行塞进剪贴板，超管粘到微信里就能直接发给人 */
  onCopy() {
    const w = this.data.who;
    if (!w || !w.initPwd) return;
    if (this._denyIfLocked()) return;
    wx.setClipboardData({ data: `账号：${w.username}\n初始密码：${w.initPwd}` });
  },

  /**
   * 已激活态的主操作：重置成 user+学号，并立刻把新密码复制出去。
   *
   * ⚠️ 必须当场复制：后端重置只写 password，不动 lastLoginAt ⇒ 列表里他仍然是「已激活」，
   *    抽屉下次打开又只会显示「已由本人设置」。不复制的话这个新密码就再也看不到了。
   */
  _resetAndCopy() {
    const w = this.data.who;
    if (!w) return;
    if (this._denyIfLocked()) return;
    if (!w.username) {
      wx.showToast({ title: '这个账号没有学号，无法算初始密码', icon: 'none' });
      return;
    }
    this._confirm({
      title: '重置并复制',
      content: `把「${w.name}」的密码重置成「${w.initPwd}」？旧密码立即失效，他下次登录要用新密码。`,
      confirmText: '重置',
      then: () => {
        wx.showLoading({ title: '处理中', mask: true });
        adminRequest(`/admin/admin/${w.id}`, 'PUT', { password: w.initPwd })
          .then(() => {
            wx.hideLoading();
            this.setData({ who: null });
            wx.setClipboardData({
              data: `账号：${w.username}\n新密码：${w.initPwd}`,
              success: () => {
                // setClipboardData 自带一句「内容已复制」，这里覆盖成更准的说法
                wx.showToast({ title: '已重置，密码已复制', icon: 'none', duration: 2000 });
              },
            });
            return this.fetchAll();
          })
          .catch((err) => {
            wx.hideLoading();
            wx.showToast({ title: (err && err.message) || '重置失败', icon: 'none' });
          });
      },
    });
  },

  onResetOne() {
    const w = this.data.who;
    if (!w) return;
    if (this._denyIfLocked()) return;
    if (!w.username) {
      wx.showToast({ title: '这个账号没有学号，无法算初始密码', icon: 'none' });
      return;
    }
    this._confirm({
      title: '重置密码',
      content: `把「${w.name}」的密码重置成「${w.initPwd}」？他下次登录要用新密码。`,
      confirmText: '重置',
      then: () => this._put(w.id, { password: w.initPwd }, '密码已重置'),
    });
  },

  onToggleStatus() {
    const w = this.data.who;
    if (!w) return;
    if (this._denyIfLocked()) return;
    const toOff = w.stKey !== 'off';
    this._confirm({
      title: toOff ? '停用账号' : '恢复启用',
      content: toOff
        ? `停用「${w.name}」？停用后他登不上伙伴端，排班/请假记录都还在。`
        : `恢复「${w.name}」的账号？恢复后他可以用原密码登录。`,
      confirmText: toOff ? '停用' : '启用',
      then: () => this._put(w.id, { status: toOff ? 0 : 1 }, toOff ? '已停用' : '已启用'),
    });
  },

  onRemove() {
    const w = this.data.who;
    if (!w) return;
    if (this._denyIfLocked()) return;
    wx.showModal({
      title: '删除账号',
      content: `删掉「${w.name}」的伙伴账号？删掉后这个学号可以重新加入，但以他名义记录的历史不会跟着消失。`,
      confirmText: '删除',
      confirmColor: '#B42318',
      success: (r) => {
        if (!r.confirm) return;
        wx.showLoading({ title: '删除中', mask: true });
        adminRequest(`/admin/admin/${w.id}`, 'DELETE')
          .then(() => {
            wx.hideLoading();
            this.setData({ who: null });
            wx.showToast({ title: '已删除', icon: 'success' });
            return this.fetchAll();
          })
          .catch((err) => {
            wx.hideLoading();
            // 后端护栏的原文（不能删自己 / 至少保留一个超管）直接透出来
            wx.showToast({ title: (err && err.message) || '删除失败', icon: 'none' });
          });
      },
    });
  },

  /** 二次确认 + 执行体（重置/停用只差文案，收一处免得两边漏 confirm） */
  _confirm(o) {
    wx.showModal({
      title: o.title,
      content: o.content,
      confirmText: o.confirmText,
      success: (r) => { if (r.confirm) o.then(); },
    });
  },

  _put(id, body, okText) {
    wx.showLoading({ title: '处理中', mask: true });
    adminRequest(`/admin/admin/${id}`, 'PUT', body)
      .then(() => {
        wx.hideLoading();
        this.setData({ who: null });
        wx.showToast({ title: okText, icon: 'success' });
        return this.fetchAll();
      })
      .catch((err) => {
        wx.hideLoading();
        wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' });
      });
  },

  // ───────── 批量重置抽屉 ─────────
  onOpenReset() {
    const range = 'todo';
    this.setData({
      resetOpen: true,
      range,
      preview: (this.data.listAll || []).filter((a) => inRange(a, range)),
    });
  },

  onCloseReset() {
    if (this.data.resetting) return;
    this.setData({ resetOpen: false });
  },

  onRange(e) {
    const range = e.currentTarget.dataset.k;
    if (range === this.data.range) return;
    this.setData({
      range,
      preview: (this.data.listAll || []).filter((a) => inRange(a, range)),
    });
  },

  onDoReset() {
    const n = (this.data.preview || []).length;
    if (!n || this.data.resetting) return;
    const self = this.data;
    wx.showModal({
      title: '批量重置',
      content: `把 ${n} 个账号的密码重置成 user+学号？旧密码立即失效；如果里面有你自己的账号，下次登录要用新密码。`,
      confirmText: '重置',
      success: (r) => {
        if (!r.confirm) return;
        this.setData({ resetting: true });
        wx.showLoading({ title: '重置中', mask: true });
        adminRequest('/admin/admin/reset-password/batch', 'POST', { range: self.range })
          .then((d) => {
            wx.hideLoading();
            this.setData({ resetting: false, resetOpen: false });
            const got = Number((d && d.resetCount) || 0);
            const more = !!(d && d.truncated);
            wx.showModal({
              title: '完成',
              content: `重置了 ${got} 个账号${more ? `（超出单次上限，还有 ${Number(d.total) - got} 个没处理）` : ''}。密码已回到 user+学号。`,
              showCancel: false,
              confirmText: '知道了',
            });
            return this.fetchAll();
          })
          .catch((err) => {
            wx.hideLoading();
            this.setData({ resetting: false });
            wx.showToast({ title: (err && err.message) || '重置失败', icon: 'none' });
          });
      },
    });
  },
});
