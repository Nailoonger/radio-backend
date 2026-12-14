const apply = require('../../utils/accountApply.js');
const tip = require('../../utils/tip.js');

// 画面：notice（须知）→ form（表单）→ success（验证码）｜query（查进度）
Page({
  data: {
    statusBarHeight: 20,
    scr: 'notice',
    loading: true,
    err: '',
    submitting: false,

    cfg: null,
    open: false,
    windowText: '',
    closedText: '',

    fields: [],
    values: {},
    formErr: '',

    noticeEnd: false,
    agreed: false,

    resultCode: '',
    resultCells: [{ i: 0, ch: '' }, { i: 1, ch: '' }, { i: 2, ch: '' }, { i: 3, ch: '' }],
    resultStatus: '',
    repeated: false,

    codeInput: '',
    qCells: [{ i: 0, ch: '', on: true }, { i: 1, ch: '', on: false }, { i: 2, ch: '', on: false }, { i: 3, ch: '', on: false }],
    qLoading: false,
    qRes: null,
    qErr: '',
  },

  onLoad() {
    const app = getApp();
    this.setData({ statusBarHeight: (app && app.globalData && app.globalData.statusBarHeight) || 20 });
    this.loadConfig();
  },

  async loadConfig() {
    this.setData({ loading: true, err: '' });
    try {
      const cfg = await apply.current();
      const open = cfg.windowState === 'open';
      this.setData({
        cfg,
        open,
        windowText: this.windowTextOf(cfg),
        closedText: cfg.windowState === 'closed' ? '本期申请已结束' : (cfg.windowState === 'upcoming' ? '申请期还没开始' : '本期暂未开放账号申请'),
        loading: false,
      });
      wx.nextTick(() => this.measureNotice());
    } catch (e) {
      this.setData({ loading: false, err: apply.errorText(e) });
    }
  },

  windowTextOf(cfg) {
    if (!cfg || !cfg.closesAt) return '';
    const end = new Date(String(cfg.closesAt).replace(/-/g, '/').replace('T', ' ').replace(/\.\d+.*$/, ''));
    if (isNaN(end.getTime())) return '';
    const p = (n) => (n < 10 ? '0' + n : '' + n);
    return '截止 ' + (end.getMonth() + 1) + '-' + p(end.getDate()) + ' ' + p(end.getHours()) + ':' + p(end.getMinutes());
  },

  goBack() {
    const stack = getCurrentPages();
    if (stack.length > 1) wx.navigateBack();
    else wx.switchTab({ url: '/pages/mySubmit/mySubmit' });
  },

  /* ── 须知：必须滑到底才能勾 ── */
  onNoticeLower() { this.setData({ noticeEnd: true }); },
  /** 须知比一屏还短时不会有滚动事件 —— 那就直接放行，别让人找不到可滚的地方 */
  measureNotice() {
    const q = wx.createSelectorQuery();
    q.select('#noticeScroll').boundingClientRect();
    q.select('#noticeInner').boundingClientRect();
    q.exec((res) => {
      const box = res && res[0];
      const inner = res && res[1];
      if (!box || !inner) return;
      if (inner.height <= box.height + 4) this.setData({ noticeEnd: true });
    });
  },
  toggleAgree() {
    if (!this.data.noticeEnd) { tip('请先滑到须知末尾'); return; }
    this.setData({ agreed: !this.data.agreed });
  },
  toForm() {
    if (!this.data.agreed) { tip('请先阅读并同意须知'); return; }
    if (!this.data.open) { tip(this.data.closedText); return; }
    this.setData({ scr: 'form', formErr: '', fields: apply.toViewFields(this.data.cfg.fields, this.data.values) });
  },

  /* ── 表单 ── */
  onInput(e) {
    const i = Number(e.currentTarget.dataset.i);
    const k = this.data.fields[i].k;
    this.setData({
      ['fields[' + i + '].value']: e.detail.value,
      ['values.' + k]: e.detail.value,
      formErr: '',
    });
  },
  onPick(e) {
    const i = Number(e.currentTarget.dataset.i);
    const oi = Number(e.currentTarget.dataset.oi);
    const f = this.data.fields[i];
    const label = f.opts[oi].label;
    if (f.type === 'checkbox') {
      const cur = (this.data.values[f.k] || []).slice();
      const at = cur.indexOf(label);
      if (at >= 0) cur.splice(at, 1); else cur.push(label);
      this.setData({
        ['values.' + f.k]: cur,
        fields: apply.toViewFields(this.data.cfg.fields, Object.assign({}, this.data.values, { [f.k]: cur })),
        formErr: '',
      });
      return;
    }
    const same = this.data.values[f.k] === label;
    this.setData({
      ['values.' + f.k]: same ? '' : label,
      fields: apply.toViewFields(this.data.cfg.fields, Object.assign({}, this.data.values, { [f.k]: same ? '' : label })),
      formErr: '',
    });
  },
  onSelect(e) {
    const i = Number(e.currentTarget.dataset.i);
    const f = this.data.fields[i];
    const label = f.optsText[Number(e.detail.value)];
    this.setData({
      ['values.' + f.k]: label,
      fields: apply.toViewFields(this.data.cfg.fields, Object.assign({}, this.data.values, { [f.k]: label })),
      formErr: '',
    });
  },

  async onSubmit() {
    if (this.data.submitting) return;
    const bad = apply.validate(this.data.cfg.fields, this.data.values);
    if (bad) { this.setData({ formErr: bad }); tip(bad); return; }
    this.setData({ submitting: true, formErr: '' });
    try {
      const r = await apply.submit(this.data.values);
      const code = String(r.code || '');
      this.setData({
        submitting: false,
        scr: 'success',
        resultCode: code,
        resultCells: [0, 1, 2, 3].map((i) => ({ i: i, ch: code[i] || '' })),
        resultStatus: r.statusText || '待审核',
        repeated: !!r.repeated,
      });
    } catch (e) {
      const msg = apply.errorText(e);
      this.setData({ submitting: false, formErr: msg });
      tip(msg);
    }
  },

  copyCode() {
    if (!this.data.resultCode) return;
    wx.setClipboardData({ data: this.data.resultCode, success: () => tip('验证码已复制') });
  },

  /* ── 查进度 ── */
  toQuery() {
    this.setData({ scr: 'query', qErr: '', qRes: null });
  },
  onCodeInput(e) {
    const v = String(e.detail.value || '').replace(/\D/g, '').slice(0, 4);
    const cells = [0, 1, 2, 3].map((i) => ({ i: i, ch: v[i] || '', on: i === v.length }));
    this.setData({ codeInput: v, qCells: cells });
  },
  async doQuery() {
    const code = this.data.codeInput;
    if (code.length !== 4) { this.setData({ qErr: '请填满四位验证码' }); return; }
    if (this.data.qLoading) return;
    this.setData({ qLoading: true, qErr: '', qRes: null });
    try {
      const r = await apply.queryByCode(code);
      this.setData({ qLoading: false, qRes: r });
    } catch (e) {
      const msg = apply.errorText(e);
      this.setData({ qLoading: false, qErr: msg, qRes: null });
    }
  },
  backToNotice() { this.setData({ scr: 'notice', qErr: '', qRes: null }); },
});
