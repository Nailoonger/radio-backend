const tabMotion = require('../../utils/tabMotion.js');
// pages/members/members.js - 风采展示（二层 tab：社干 / 部门人员）
const { request } = require('../../utils/request.js');
const skeleton = require('../../utils/skeleton.js');

Page({
  data: {
    // 冷启动首帧就从这个类开始播（0 → 1）——写成 '' 会先全亮一帧再掉到 0，那一下就是闪
    tabMotion: 'tab-in-a',
    statusBarHeight: 20,
    loading: true,
    // 加载骨架三件套（utils/skeleton.js）：sk 显不显示 / skOut 淡出中 / enter 挂进场
    sk: true,   // ⚠️ 初值必须 true：骨架首帧就画，不能先渲染内容再盖上来（2026-11-13 陛下退回）
    skOut: false,
    enter: false,

    // 模块开关（member）：关闭时页面框架照旧渲染（标题 / 分段 tab / 筛选），
    // 但不请求数据、不渲染成员卡片
    disabled: false,

    // 顶层 tab（滑动分段控件，2 格）
    categories: [
      { key: 'cadre', label: '社干' },
      { key: 'staff', label: '部门人员' },
    ],
    categoryIndex: 0,
    activeCategory: 'cadre',

    // 数据
    cadre: [],         // 社干
    staffGroups: [],   // 部员按部门分组 [{ dept, list }]
    departments: [],   // 部门名列表（从数据取，不写死）
    visibleGroups: [], // 当前筛选下要显示的部门分组
    activeDept: '全部',
  },

  onLoad() {
    this.setData({
      statusBarHeight: getApp().globalData.statusBarHeight || 20,
      navBarHeight: getApp().globalData.navBarHeight || 44,
    });
    // 骨架闸门：等开关 + 首屏取数两道都落定（loading 归 false）
    this.skGate = skeleton.create(this, { when: () => !this.data.loading });
    this.skGate.boot();
    // 取数统一放 onShow（tab 页首次显示必定 onLoad → onShow，放两处会重复请求一次）
  },

  onHide() { tabMotion.hide(this); },

  onShow() {
    tabMotion.show(this, 2);
    // 先定「开关开没开」再取数：关闭时 fetch 直接走空数据分支
    this.loadSwitch().then(() => this.fetch());
  },

  /**
   * 读「模块开关」里的 member（风采展示）状态，返回是否为 off。
   * 只用来决定本页要不要取数 —— 底部 tabBar 不参与开关（入口保持原样，随时可进）。
   */
  loadSwitch() {
    const app = getApp();
    if (!app || typeof app.fetchSwitches !== 'function') return Promise.resolve(false);
    return app.fetchSwitches().then((sw) => {
      const off = !!(sw && sw.member === 'off');
      if (off !== this.data.disabled) this.setData({ disabled: off });
      return off;
    });
  },

  onPullDownRefresh() {
    this.loadSwitch()
      .then(() => this.fetch())
      .finally(() => wx.stopPullDownRefresh());
  },

  async fetch() {
    // 模块关闭：页面骨架保留，数据区留空（不请求、不渲染卡片）
    if (this.data.disabled) {
      this.setData({
        loading: false,
        cadre: [],
        staffGroups: [],
        departments: [],
        visibleGroups: [],
      }, () => {
        if (this.skGate) this.skGate.check();
      });
      return;
    }

    this.setData({ loading: true });
    try {
      const data = await request('/user/showcase');
      const origin = getApp().globalData.baseURL.replace(/\/api\/?$/, '');
      // 头像地址补全（2026-10-08 重写）：
      //   · 空值 → 返回 ''，让 wxml 的 wx:if 走首字兜底分支。
      //     ⚠️ 原实现是 `origin + (u || '')`，没传照片时返回的是**baseURL 字符串**（非空！）
      //     ⇒ wx:if 判真、渲染一张坏图，首字兜底永远出不来。
      //   · cloud:// 是云存储 fileID，`<image src>` 原生支持，**不能**再拼 baseURL。
      //   · 旧的相对路径（/uploads/…）仍按原样补全，保持兼容。
      const absUrl = (u) => {
        if (!u) return '';
        if (u.startsWith('cloud://') || u.startsWith('http')) return u;
        return origin + u;
      };

      const cadre = (data.cadre || []).map((m) => ({
        ...m,
        avatar: absUrl(m.avatar),
        initial: (m.name || '?').charAt(0),   // 没传照片时的首字兜底
      }));

      // 部员按部门分组（保留后端返回顺序），转成数组方便 wxml 遍历
      const staffGroups = Object.entries(data.staff || {}).map(([dept, list]) => ({
        dept,
        list: list.map((m) => ({
          ...m,
          avatar: absUrl(m.avatar),
          initial: (m.name || '?').charAt(0),
        })),
      }));

      this.setData({
        cadre,
        staffGroups,
        departments: staffGroups.map((g) => g.dept),
        loading: false,
      }, () => {
        if (this.skGate) this.skGate.check();
      });
      this.applyFilter();
    } catch (e) {
      this.setData({ loading: false }, () => {
        if (this.skGate) this.skGate.check();
      });
    }
  },

  /** 按当前选中的部门算出要显示的分组（wxml 里不能调 Object.keys/filter） */
  applyFilter() {
    const { activeDept, staffGroups } = this.data;
    const visibleGroups = activeDept === '全部'
      ? staffGroups
      : staffGroups.filter((g) => g.dept === activeDept);
    this.setData({ visibleGroups });
  },

  switchCategory(e) {
    const index = Number(e.currentTarget.dataset.index);
    if (index === this.data.categoryIndex) return;
    this.setData({
      categoryIndex: index,
      activeCategory: this.data.categories[index].key,
      activeDept: '全部',
    });
    this.applyFilter();
  },

  switchDept(e) {
    this.setData({ activeDept: e.currentTarget.dataset.dept });
    this.applyFilter();
  },

  goCadreDetail(e) {
    wx.navigateTo({ url: `/pages/memberDetail/memberDetail?id=${e.currentTarget.dataset.id}&type=cadre` });
  },

  goStaffDetail(e) {
    wx.navigateTo({ url: `/pages/memberDetail/memberDetail?id=${e.currentTarget.dataset.id}&type=staff` });
  },
});
