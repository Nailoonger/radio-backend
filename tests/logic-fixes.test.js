'use strict';

/**
 * 2026-12-10 逻辑修复的回归钉
 *
 * 三条都不是「理论上可能」，是当时用探针实跑复现出来的；这里钉住，防止再改回去：
 *   ① switchService.isEnabled 缓存过期后不能用「当开」放行（否则模块开关 30 秒后失效）
 *   ② 同曲去重不能枚举镜像 status 码（协议版新增 6=已通过·待排期 时漏判）
 *   ③ admin 改状态不能用 truthy 判断（字符串 "0" 会反转成「启用」）
 */
const { resetDB, sequelize, request } = require('./helpers');
const { Submit, Admin, SystemSwitch } = require('../src/models');
const switchService = require('../src/services/switchService');
const submitRule = require('../src/services/submitRuleService');
const adminController = require('../src/controllers/admin/adminController');
const S = require('../src/services/songStatusService');

describe('逻辑修复回归（2026-12-10）', () => {
  beforeEach(async () => {
    await resetDB();
    switchService.invalidate();
    submitRule.clearCache();
  });

  test('① 模块开关关闭后，缓存过期也不得放行', async () => {
    await SystemSwitch.create({ key: 'submit_song', value: 'off', desc: '' });
    await switchService.ensureLoaded();
    expect(switchService.isEnabled('submit_song')).toBe(false);

    const realNow = Date.now;
    Date.now = () => realNow() + 31 * 1000;      // 越过 30s 缓存
    try {
      expect(switchService.isEnabled('submit_song')).toBe(false);
    } finally {
      Date.now = realNow;
    }
  });

  test('② 已通过·待排期（status=6）的歌仍算「本周已点过」', async () => {
    const song = {
      type: 1, singer: '周杰伦', wantBroadcastTime: '2026-12-14 午间 12:20',
      playStatus: S.PLAY.NOT_PLAYED,
    };
    await Submit.create({
      ...song, openid: 'u1', songName: '晴天',
      reviewStatus: S.REVIEW.APPROVED,
      scheduleStatus: S.SCHEDULE.UNASSIGNED,
      status: S.deriveStatus(S.REVIEW.APPROVED, S.SCHEDULE.UNASSIGNED, S.PLAY.NOT_PLAYED),
    });

    const dup = await submitRule.checkSongDuplicate('晴天');
    expect(dup.ok).toBe(false);

    // 系统驳回的不该占用（别把口径改过头）
    await Submit.create({
      ...song, openid: 'u2', songName: '稻香',
      reviewStatus: S.REVIEW.APPROVED,
      scheduleStatus: S.SCHEDULE.AUTO_REJECTED,
      status: S.deriveStatus(S.REVIEW.APPROVED, S.SCHEDULE.AUTO_REJECTED, S.PLAY.NOT_PLAYED),
    });
    expect((await submitRule.checkSongDuplicate('稻香')).ok).toBe(true);
  });

  test('③ 管理员改状态：字符串 "0" / 数字 0 / false 都是停用', async () => {
    const admin = await Admin.create({ username: 'boss', password: 'x', nickname: 'b', role: 0, status: 1 });

    const call = (body) => new Promise((resolve, reject) => {
      const res = { status() { return res; }, json(d) { resolve(d); } };
      adminController.update(
        // 2026-12-13 起超管状态归 adminGuard 管：这里直调 controller，
        // actor 必须是「指导老师」（role=0 + isRoot），否则改别的超管会被 40301 拦掉。
        { params: { id: admin.id }, body, admin: { id: 999, role: 0, isRoot: true } },
        res,
        (e) => (e ? reject(e) : resolve(null))
      );
    });

    for (const input of ['0', 0, false]) {
      await admin.update({ status: 1 });
      await call({ status: input });
      await admin.reload();
      expect(Number(admin.status)).toBe(0);
    }
    for (const input of ['1', 1, true]) {
      await admin.update({ status: 0 });
      await call({ status: input });
      await admin.reload();
      expect(Number(admin.status)).toBe(1);
    }

    // 空值必须报错，不能悄悄当成停用
    await expect(call({ status: '' })).rejects.toMatchObject({ code: 40001 });
  });
});
