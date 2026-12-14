// app.js
const { request } = require('./utils/request.js');

// 自定义导航（navigationStyle: custom）下，页面要自己让出「状态栏 + 右上角微信胶囊」。
// 胶囊高度固定 32px、上下各留 4px，所以整行按 44px 预留。
let windowInfo = {};
try {
  windowInfo = (wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()) || {};
} catch (e) {
  windowInfo = {};
}
const STATUS_BAR_HEIGHT = windowInfo.statusBarHeight || 20;

/* 导航带高度按真实胶囊算：留白 = 胶囊上边距 × 2 + 胶囊高。
   写死的 88rpx 在华为等胶囊偏低的机型上会差好几个像素，内容会顶到胶囊。 */
let NAV_BAR_HEIGHT = 44;

/* 右上角微信胶囊**占掉的那一段宽度**（自定义导航栏右侧必须让出来）。
   ⚠️ 2026-10-01 管理端落地踩过：待办台顶栏右边的「指导老师」被胶囊盖住，只剩「指导老」。
      自定义导航（navigationStyle: custom）下工具和真机都有这颗胶囊，而预览稿的模拟器没有，
      所以做设计时看不见这个问题 —— 必须用真实 rect 让位，别拍脑袋写死。 */
let NAV_RIGHT_SPACE = 0;
try {
  const rect = wx.getMenuButtonBoundingClientRect ? wx.getMenuButtonBoundingClientRect() : null;
  if (rect && rect.height > 0) {
    NAV_BAR_HEIGHT = Math.max((rect.top - STATUS_BAR_HEIGHT) * 2 + rect.height, 44);
  }
  if (rect && rect.left > 0) {
    const winW = windowInfo.windowWidth || 0;
    if (winW > 0) NAV_RIGHT_SPACE = Math.max(0, Math.round(winW - rect.left));
  }
} catch (e) { /* 拿不到就用默认 44 / 不让位 */ }

App({
  globalData: {
    // 关键：模拟器要走 80 端口（nginx 反代），不能直连 3000
    // 因为 Docker 后端 3000 端口没暴露到主机，只有 nginx 80 暴露
    //
    // 真机扫码：改成电脑局域网 IP（如 http://192.168.1.100/api），手机电脑同 WiFi
    //   注意要用 80 端口（不是 3000），因为 Docker 只暴露了 nginx 80
    // 真机/体验版：走腾讯云服务器（2026-09-19 部署，公网 IP）
    // 调试期用 IP；正式化（域名+备案+HTTPS）后换成 https://域名/api
    baseURL: 'http://129.28.26.180/api',

    // ── 云开发通道（2026-09-28 新增，用于免备案发布正式版）──────────────
    // requestMode: 'direct' 走上面的服务器；'cloud' 走云函数（免备案）
    // ⚠️ 2026-09-29 切成 'cloud'：direct 的 baseURL 是 **http + IP**，而微信正式版
    //    只允许 **HTTPS + 已备案域名**（request 合法域名校验）⇒ 学生侧一直报
    //    `url not in domain list`。云通道走 wx.cloud.callFunction，**同环境调用不过域名校验**，
    //    是当前唯一「免备案、别人也能用」的路径。
    // 改回直连：把本行改回 'direct' 即可（服务器与上面的 baseURL 一行未动）。
    requestMode: 'cloud',
    // 云环境 ID（2026-09-28）：校园个人版免费额度环境（6 个月 · 40,000 资源点/月）
    // 换绑过程：小程序绑定账号 100042972115 下环境已销毁 → 解绑 → 绑到校园账号 → 工具内导入本环境
    cloudEnvId: 'jy-radio-d1gdwmptl816ee6a9',
    // 历史：cloud1-d3gvbgzbwc22a3511 为换绑前小程序绑定账号下的「微信体验版」环境，已随换绑销毁
    cloudFunctionName: 'api',       // 网关云函数名（与 cloud/cloudfunctions/api 对应）
    // ────────────────────────────────────────────────────────────────

    token: '',
    userInfo: null,

    // ── 底部导航的跨页状态（2026-11-19「动画契约 v11」）────────────────
    // 每个 tab 页各自持有一个 custom-tab-bar 实例，位置只能靠 globalData 串起来：
    //   tabIndex = 当前真实所在的格位（唯一位置来源，别再引入第二份）
    //   tabFrom  = 本次切页的来向，由点按写入，目标页 onShow 消费后立即清空
    tabIndex: 0,
    tabFrom: undefined,

    // ── 管理端登录态（2026-10-01 管理端小程序进入分包）──────────────────
    // ⚠️ 必须与学生端分键：老师可能在同一台手机既登学生端、又登管理端，
    //    共用一个 key 会互相顶掉登录态（request.js 的 scope 也是按这个分的）。
    adminToken: '',
    adminInfo: null,

    switches: {},

    // 布局常量（自定义导航用）
    statusBarHeight: STATUS_BAR_HEIGHT,
    navBarHeight: NAV_BAR_HEIGHT,
    // 右上角胶囊要让出的宽度（px）：右侧有内容的顶栏必须带上它，否则被胶囊盖住
    navRightSpace: NAV_RIGHT_SPACE,
  },

  onLaunch() {
    // 通道选择：默认读 globalData.requestMode；
    // 调试期可在开发者工具控制台临时改，无需改代码、不用重新提审：
    //   wx.setStorageSync('debug_requestMode', 'cloud')   // 切云通道
    //   wx.setStorageSync('debug_requestMode', 'direct')  // 切回直连
    //   wx.removeStorageSync('debug_requestMode')         // 恢复默认
    let mode = this.globalData.requestMode;
    try {
      const dbg = wx.getStorageSync('debug_requestMode');
      if (dbg === 'cloud' || dbg === 'direct') mode = dbg;
    } catch (e) { /* 忽略 */ }

    const { configure } = require('./utils/request.js');
    configure({
      mode,
      baseURL: this.globalData.baseURL,
      cloudFunctionName: this.globalData.cloudFunctionName,
    });

    /**
     * 40301 钩子：被拒的那一刻就把前端权限刷掉
     *
     * 权限变更的「实时」靠三层：
     *   ① 切页面（onShow）重新问 —— TTL 1 秒，等于每次都是新的
     *   ② 停着不动时 15 秒轮询
     *   ③ 这一条：**任何接口回 40301** 说明权限刚变过，立刻强制重取
     * ③ 比 ② 快得多，而且零额外请求（本来就在发这个请求）。
     *
     * ⚠️ request.js 不能直接 require perm.js（会循环依赖），所以由这里单向装钩子。
     */
    require('./utils/request.js').setForbiddenHook(() => {
      require('./utils/perm.js').load(true);
    });

    // 云开发初始化（仅有环境 ID 时）：cloud 模式下所有请求依赖它
    if (this.globalData.cloudEnvId && wx.cloud && wx.cloud.init) {
      wx.cloud.init({ env: this.globalData.cloudEnvId, traceUser: true });
      console.log('[app] 云开发已初始化 env =', this.globalData.cloudEnvId);
    } else if (this.globalData.requestMode === 'cloud') {
      console.warn('[app] requestMode=cloud 但 cloudEnvId 为空，请求会失败');
    }

    // 恢复登录态
    const token = wx.getStorageSync('token');
    const userInfo = wx.getStorageSync('userInfo');
    if (token) this.globalData.token = token;
    if (userInfo) this.globalData.userInfo = userInfo;

    // 管理端登录态（独立 key，与学生端互不影响）
    const adminToken = wx.getStorageSync('admin_token');
    const adminInfo = wx.getStorageSync('adminInfo');
    if (adminToken) this.globalData.adminToken = adminToken;
    if (adminInfo) this.globalData.adminInfo = adminInfo;

    // 拉取模块开关（不阻塞首屏）
    this.fetchSwitches();
  },

  /**
   * 从后台切回前台时重拉一次：管理后台的改动能在下次回前台时立刻反映到 tabBar。
   * 顺序上 App.onShow 早于 Page.onShow，所以页面读到的已经是新值。
   */
  onShow() {
    this.fetchSwitches();
  },

  /**
   * 拉取所有模块开关状态（公开接口，无需登录）
   * 存入 app.globalData.switches
   */
  fetchSwitches() {
    // 并发去重：App.onShow 与页面 onShow 有可能同一拍各触发一次
    if (this._switchesPending) return this._switchesPending;

    // 走统一请求层（自动适配 direct / cloud 通道）。
    // 注：onLaunch 里已先 configure 注入 baseURL，所以这里不依赖 getApp() 是否就绪。
    const { request } = require('./utils/request.js');

    this._switchesPending = Promise.resolve()
      .then(() => request('/user/switch/list', 'GET'))
      .then((data) => {
        if (data && Array.isArray(data.list)) {
          const map = {};
          data.list.forEach((s) => { map[s.key] = s.value; });
          this.globalData.switches = map;
        }
        return this.globalData.switches;
      })
      .catch(() => this.globalData.switches)
      .then((data) => {
        this._switchesPending = null;
        return data;
      });

    return this._switchesPending;
  },

  /**
   * 判断模块是否启用（默认 on，向后兼容）
   */
  isModuleEnabled(key) {
    const v = this.globalData.switches[key];
    return v === undefined || v !== 'off';
  },

  /**
   * 微信登录：wx.login 拿 code，调用后端 /api/user/login
   * 成功后将 token 存到 storage + globalData
   *
   * 头像机制：全站头像一律「姓名首字圆形」（姓作图），不收集、不允许用户更换，
   *   所以这里不再向登录接口传 avatar（传了后端也会丢弃）。
   *
   * 开发模式（NODE_ENV !== 'production'）：跳过真 wx.login，直接用 mock_<timestamp> code。
   *   这样在微信开发者工具里即使没配 AppID 也能联调通过。
   *   注意：要走真 wx.login 联调，需确保后端 .env 中 MOCK_WECHAT=1。
   */
  login(nickname = '') {
    const sendLogin = (code) =>
      request('/user/login', 'POST', { code, nickname })
        .then((data) => {
          this.globalData.token = data.token;
          this.globalData.userInfo = data.user;
          wx.setStorageSync('token', data.token);
          wx.setStorageSync('userInfo', data.user);
          return data;
        });

    // 小程序无 process 全局，这里通过 __DEV__ 标记判断（微信开发者工具默认注入）
    const isDev = typeof __DEV__ !== 'undefined' && __DEV__;
    if (isDev) {
      const code = 'mock_debug_' + Date.now();
      return sendLogin(code);
    }
    return new Promise((resolve, reject) => {
      wx.login({
        success: ({ code }) => sendLogin(code).then(resolve).catch(reject),
        fail: reject,
      });
    });
  },

  /**
   * 学号 + 密码登录（2026-09 起的主通道）
   * POST /api/user/login/account  body: { username, password }
   * 成功后将 token 存到 storage + globalData；user.isDefaultPwd=true 表示还是初始密码
   */
  loginByAccount(username, password) {
    return request('/user/login/account', 'POST', { username, password })
      .then((data) => {
        this.globalData.token = data.token;
        this.globalData.userInfo = data.user;
        wx.setStorageSync('token', data.token);
        wx.setStorageSync('userInfo', data.user);
        return data;
      });
  },

  /**
   * 修改密码（首登激活 / 主动改密）
   * PUT /api/user/change-password  成功后返回新 token（旧的因 pv 变化作废）
   */
  changePassword(oldPassword, newPassword) {
    return request('/user/change-password', 'PUT', { oldPassword, newPassword })
      .then((data) => {
        this.globalData.token = data.token;
        this.globalData.userInfo = data.user;
        wx.setStorageSync('token', data.token);
        wx.setStorageSync('userInfo', data.user);
        return data;
      });
  },

  /**
   * 退出登录
   */
  logout() {
    this.globalData.token = '';
    this.globalData.userInfo = null;
    wx.removeStorageSync('token');
    wx.removeStorageSync('userInfo');
  },

  /**
   * 管理员登录（2026-10-01 管理端小程序）
   * POST /api/admin/login  body: { username, password }
   *
   * ⚠️ 管理员账号是独立体系，不走微信绑定，也不能复用学生 token：
   *    这里写的是 admin_token / globalData.adminToken，request.js 的
   *    adminRequest() 也只会读这一份，同机双登互不干扰。
   */
  adminLogin(username, password) {
    const { adminRequest } = require('./utils/request.js');
    return adminRequest('/admin/login', 'POST', { username, password })
      .then((data) => {
        this.setAdminSession(data.token, data.admin);
        return data;
      });
  },

  /**
   * 落管理端登录态（2026-12-11）
   * 首登强制改密时，改密接口会吐一个新 token，用它顶掉登录时那个还带 pwdDefault 的旧 token。
   * admin 信息沿用登录时那份（改密接口只返回 token）。
   */
  setAdminSession(token, adminInfo) {
    this.globalData.adminToken = token;
    this.globalData.adminInfo = adminInfo || this.globalData.adminInfo;
    wx.setStorageSync('admin_token', token);
    if (adminInfo) wx.setStorageSync('adminInfo', adminInfo);
    // 换了账号 ⇒ 上一个账号的权限位必须作废（模块级缓存，不清会串号）
    require('./utils/perm.js').clear();
  },

  /**
   * 退出管理端登录（只清管理端那份凭据，不动学生端）
   */
  adminLogout() {
    this.globalData.adminToken = '';
    this.globalData.adminInfo = null;
    wx.removeStorageSync('admin_token');
    wx.removeStorageSync('adminInfo');
    require('./utils/perm.js').clear();
  },

  /**
   * 是否已登录管理端
   */
  isAdminLoggedIn() {
    return !!this.globalData.adminToken;
  },

  /**
   * 统一 toast 工具
   */
  toast(title, icon = 'none') {
    wx.showToast({ title, icon, duration: 1500 });
  },
});
