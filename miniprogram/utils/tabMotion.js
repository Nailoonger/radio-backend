// utils/tabMotion.js · 切 tab 时页面内容的入场
//
// 2026-11-19 第二版（修「每次切 tab 都闪一下」）：
//   旧版是「页面首帧全亮 → onShow 才挂 .tab-content-*（from opacity .78）」
//   ⇒ 每一帧顺序变成 100% → 78% → 200ms 爬回 100%，那一下就是"闪"。
//   新版反过来：**起点必须是 0**。
//     · 页面隐藏时（用户已经看不到）把内容置成 .tab-away（opacity 0）
//     · 回来时挂 .tab-in-a / .tab-in-b（0 → 1 + 上浮 10rpx）
//   全程单调，不存在"先满后暗"的帧，也就没有那一沉。
//
// 两条硬约束照旧：
//   ① 一次 onShow 最多一次 setData（多段常被合进同一批原生渲染，第一段画不出来）。
//   ② 位移只准用 top，绝不 translate/transform —— transform 会让 .body 成为
//      position:fixed 后代的包含块，底栏/弹层/骨架层跟着一起位移，整页抽搐。
//
// 状态机（三个值，别再加）：
//   'tab-in-a' / 'tab-in-b'  正在入场或已入场（页面 data 初值就是 tab-in-a，
//                            冷启动首帧直接从 0 起，不会先亮一下）
//   'tab-away'               已离场，内容不可见，等下次 onShow 重播
//
// a / b 两个类是一样的关键帧，只是为了让 class 发生变化 —— 同名 class 重复赋值
// 不会重跑 CSS 动画。

const AWAY = 'tab-away';
const IN_A = 'tab-in-a';
const IN_B = 'tab-in-b';

function show(page, index) {
  // 先落位（静态）；方向已不参与类名选择，保留返回值给以后用
  const bar = typeof page.getTabBar === 'function' && page.getTabBar();
  const direction = bar ? bar.setSelected(index) : 0;

  // 只有「确实离过场」才重播：
  //   冷启动首帧（data 初值 = tab-in-a）本来就在播，再改一次等于从 0 重启，反而闪。
  if (page.data.tabMotion !== AWAY) return direction;

  const next = (page._tabIn || IN_A) === IN_A ? IN_B : IN_A;
  page._tabIn = next;
  page.setData({ tabMotion: next });
  return direction;
}

function hide(page) {
  // 页面已经不可见了，这一步用户看不到；它的作用是让下次回来的第一帧是 0 而不是 1
  if (page.data.tabMotion !== AWAY) page.setData({ tabMotion: AWAY });
}

module.exports = { show, hide };
