'use strict';

/**
 * 2026-12-10 排期主链修复的回归钉
 *
 * 钉住四件事（当时都用探针实跑复现过）：
 *   ① 容量判定与落座必须在同一临界区 —— 并发不得超卖；
 *   ② 点播截止前不推 SCHEDULING（否则锚点冻结、改窗口不生效）；
 *   ③ 锁定 = 审核截止：首选时段失效的行要能调剂、超时未审的要驳回，不留死单；
 *   ④ 取消整周要连带关闭该周已排期的歌（否则它们还会被标「已播放」）。
 */
const { resetDB, sequelize } = require('./helpers');
const { Submit, WeeklySchedule } = require('../src/models');
const bj = require('../src/utils/bjTime');
const slotSvc = require('../src/services/broadcastSlotService');
const songWindow = require('../src/services/songWindowService');
const sched = require('../src/services/songSchedulingService');
const S = require('../src/services/songStatusService');

function mk(o) {
  return Submit.create({
    type: 1, singer: 'x', playStatus: 0, allowReschedule: 1,
    reviewStatus: S.REVIEW.APPROVED,
    scheduleStatus: S.SCHEDULE.UNASSIGNED,
    status: S.deriveStatus(S.REVIEW.APPROVED, S.SCHEDULE.UNASSIGNED, 0),
    ...o,
  });
}

describe('排期主链回归（2026-12-10）', () => {
  beforeEach(async () => {
    await resetDB();
    await songWindow.clearCache();
    slotSvc.clearCache();
    // 复位窗口配置：默认周六 18:00 → 周日 18:00，审核截止跟随（= 周一 00:00）
    await songWindow.setConfig({
      enabled: 1, startDay: 6, startTime: '18:00', endDay: 0, endTime: '18:00',
      reviewDay: null, reviewTime: null,
    }, 1);
  });

  test('① 并发排期不超卖（capacity=1，两条同格并发）', async () => {
    await slotSvc.setCapacity(1);
    const v = (await slotSvc.getSlots()).list[0].value;
    const wk = sched.weekStartOfValue(v).getTime();
    await mk({ openid: 'a1', songName: 'A1', wantBroadcastTime: v });
    await mk({ openid: 'a2', songName: 'A2', wantBroadcastTime: v });

    await Promise.all([
      sched.initialAllocate(wk, { now: Date.now() }),
      sched.initialAllocate(wk, { now: Date.now() }),
    ]);

    const seated = await Submit.count({ where: { reviewStatus: 1, scheduleStatus: 1, scheduledSlot: v } });
    const waiting = await Submit.count({ where: { reviewStatus: 1, scheduleStatus: 2 } });
    expect(seated).toBe(1);
    expect(waiting).toBe(1);
  });

  test('② 点播未截止不推 SCHEDULING、锚点跟随；截止后才进排期中', async () => {
    await slotSvc.setCapacity(2);
    const slots = await slotSvc.getSlots();
    const farMs = bj.weekRange(Date.now()).start.getTime() + 21 * bj.DAY_MS;   // 三周后，窗口未开
    const week = await sched.ensureWeek(farMs, { now: Date.now() });
    const farSlot = `${week.weekStartDate} ${slots.list[0].period} ${slots.list[0].time}`;
    await mk({ openid: 'b1', songName: 'B1', wantBroadcastTime: farSlot });

    await sched.initialAllocate(farMs, { now: Date.now() });
    let row = await WeeklySchedule.findOne({ where: { weekStartDate: week.weekStartDate } });
    expect(row.status).not.toBe('SCHEDULING');

    const lockBefore = +new Date(row.scheduleLockAt);
    await songWindow.setConfig({ endTime: '17:00', reviewDay: 0, reviewTime: '20:00' }, 1);
    row = await sched.ensureWeek(farMs, { now: Date.now() });
    const want = await sched.anchorOf(farMs, Date.now());
    expect(+new Date(row.scheduleLockAt)).toBe(+new Date(want.scheduleLockAt));
    expect(+new Date(row.scheduleLockAt)).not.toBe(lockBefore);

    await sched.initialAllocate(farMs, { now: +new Date(row.applicationEndAt) + 60 * 1000 });
    row = await WeeklySchedule.findOne({ where: { weekStartDate: week.weekStartDate } });
    expect(row.status).toBe('SCHEDULING');
  });

  test('③ 锁定：时段失效的能调剂/被驳回，超时未审的被驳回，无死单', async () => {
    await slotSvc.setCapacity(2);
    const slots = await slotSvc.getSlots();
    const v = slots.list[0].value;
    const date = slots.list[0].date;
    const wk = sched.weekStartOfValue(v).getTime();

    const orphanOk = await mk({ openid: 'c1', songName: 'C1', wantBroadcastTime: `${date} 深夜 23:00`, allowReschedule: 1 });
    const orphanNo = await mk({ openid: 'c2', songName: 'C2', wantBroadcastTime: `${date} 深夜 23:00`, allowReschedule: 0 });
    const pending = await Submit.create({
      openid: 'c3', type: 1, songName: 'C3', singer: 'x', wantBroadcastTime: v,
      reviewStatus: S.REVIEW.PENDING, scheduleStatus: S.SCHEDULE.UNASSIGNED, playStatus: 0,
      status: S.deriveStatus(S.REVIEW.PENDING, S.SCHEDULE.UNASSIGNED, 0), allowReschedule: 1,
    });

    await sched.lockWeek(wk, { now: Date.now(), force: true });
    await orphanOk.reload(); await orphanNo.reload(); await pending.reload();

    expect(Number(orphanOk.scheduleStatus)).toBe(S.SCHEDULE.APPROVED);
    expect(Number(orphanNo.scheduleStatus)).toBe(S.SCHEDULE.AUTO_REJECTED);
    expect(orphanNo.rejectReason).toBe(S.SYSTEM_REASON.slotRemoved);
    expect(Number(pending.reviewStatus)).toBe(S.REVIEW.REJECTED);
    expect(Number(pending.autoRejected)).toBe(1);

    // 不留「已通过·待排期」
    const stranded = await Submit.count({ where: { reviewStatus: 1, scheduleStatus: 0 } });
    expect(stranded).toBe(0);
  });

  test('④ 取消整周：该周已排期的歌一并关闭，不再被标已播放', async () => {
    await slotSvc.setCapacity(2);
    const wk = bj.weekRange(Date.now()).start.getTime() + 35 * bj.DAY_MS;
    await sched.ensureWeek(wk, { now: Date.now() });
    const v = (await sched.slotValuesOfWeek(wk))[0];
    const row = await mk({
      openid: 'd1', songName: 'D1', wantBroadcastTime: v,
      scheduleStatus: S.SCHEDULE.APPROVED, scheduledSlot: v,
      status: S.deriveStatus(1, 1, 0),
    });

    const res = await sched.cancelWeek(wk, { now: Date.now() });
    await row.reload();
    expect(res.status).toBe('CANCELLED');
    expect(Number(row.scheduleStatus)).toBe(S.SCHEDULE.AUTO_REJECTED);
    expect(row.rejectReason).toBe(S.SYSTEM_REASON.weekCancelled);

    // 取消后不会再被「播出时刻已过」标成已播放（未来周，now 早于播出时刻也不该动）
    await sched.markPlayed({ now: Date.now() + 60 * bj.DAY_MS });
    await row.reload();
    expect(Number(row.playStatus)).toBe(S.PLAY.NOT_PLAYED);
  });
});
