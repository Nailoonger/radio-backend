'use strict';

/**
 * 点歌排期服务 —— 从 src/services/songSchedulingService.js 移植
 *
 * ═══════════════ 本轮（阶段 4）只移植「用户端要用到的部分」═══════════════
 *
 * ✅ 已移植（只读 + 懒建周行，不涉及状态流转决策）：
 *      时间/周/格子工具  datePartOf / instantOfValue / weekStartOfValue / weekStartOfRow
 *                        slotValuesOfWeek / msOfWeekStartDate
 *      容量与占位        getCapacity / weekCapacity / seatedWhere / countSeated / countSeatedBySlot
 *                        isSeated
 *      周行              anchorOf / deriveWeekStatus / refreshAnchors / ensureWeek
 *                        ensureWeekOfValue / weekView / canCrossSlot
 *      候补读路径        waitingSnapshot / waitingPosOf
 *      常量              WEEK_STATUS / WEEK_STATUS_CN / ASSIGN / ASSIGN_REASON / DAYS_PER_WEEK
 *
 * ✅ 已移植（阶段 5 · 排期算法，**2026-09-28 全部完成**）：
 *      logAssignment / initialAllocate / reschedule / runAllocators / afterRelease
 *      lockWeek / unlockWeek / cancelWeek
 *      markPlayed / setPlayed / manualAssign / sweep
 *      + services/songRescheduleCost.js（调剂选址成本表，纯函数）
 *
 * 阶段 6 待办（**不在本文件范围**）：定时触发器替换原 60s `startScheduler`。
 *
 * ═══════════════ 云化改动 ═══════════════
 * ① weekly_schedule 的 `_id` 用业务键 `week:<week_start_date>`（见 lib/db.js 主键口径表），
 *    原表上的 UNIQUE(week_start_date) 由它天然承担；并发懒建撞键即失败 → 重读即可。
 * ② 去掉 `transaction` 参数（云数据库不支持跨文档事务）。本文件这些函数本来也只用它
 *    做「同一事务里读得到自己刚写的行」，而改成 `_id` 直查后这个需求消失了。
 * ③ 三处 `Submit.findAll({ group: ... })` → countByField；普通全量查询 → findAllPaged。
 * ④ `week.update(...)` → `updateById(...)` + 在内存对象上同步，保持调用方读字段是新值。
 */

const { C, _, findOne, findById, findAllPaged, count, countByField, insertWithId, updateById, updateWhere, nextId, insertOne } = require('../lib/db');
const bj = require('../lib/bjTime');
const kv = require('./kv');
const slotSvc = require('./broadcastSlot');
const songWindow = require('./songWindow');
const S = require('./songStatus');
/** 调剂选址成本表（纯函数，无 DB）—— 阶段 5 与 reschedule 一起启用 */
const costCalc = require('./songRescheduleCost');

const DAYS_PER_WEEK = 5;                    // 周一到周五
/** 审核截止未单独配置时的兜底偏移（真值在 songWindowService，这里只做转发/再导出） */
const KV_LOCK_OFFSET = songWindow.KV_LOCK_OFFSET;
const DEFAULT_LOCK_OFFSET_MINUTES = 360;

const WEEK_STATUS = {
  DRAFT: 'DRAFT',
  APPLICATION: 'APPLICATION',
  REVIEW: 'REVIEW',
  SCHEDULING: 'SCHEDULING',
  LOCKED: 'LOCKED',
  CANCELLED: 'CANCELLED',
};
/** 周状态中文名（下发到前端的 statusText）
 *  ⚠️ 命名规则（2026-09-27 陛下定）：状态本身 = "进行中" 形态，带「中」；
 *     前端状态带的"已完成 / 未到"胶囊直接去掉「中」（点播中 → 点播）。
 *     DRAFT 用「未开放」，与前端 WEEK_FLOW 对齐。 */
const WEEK_STATUS_CN = {
  DRAFT: '未开放',
  APPLICATION: '点播中',
  REVIEW: '审核中',
  SCHEDULING: '排期中',
  LOCKED: '已锁定',
  CANCELLED: '已取消',
};

const ASSIGN = {
  INITIAL: 'INITIAL',
  PROMOTED: 'PROMOTED',
  RESCHEDULED: 'RESCHEDULED',
  MANUAL: 'MANUAL',
  RELEASED: 'RELEASED',
};
const ASSIGN_REASON = {
  INITIAL: 'INITIAL_ALLOCATION',
  originalFull: 'ORIGINAL_SLOT_FULL',
  slotReleased: 'SLOT_RELEASED',
  manual: 'MANUAL',
};

/** weekly_schedule 的业务键 = `_id` */
const weekDocId = (dateStr) => `week:${dateStr}`;

/* ------------------------------------------------------------------ *
 * 时间 / 周 / 格子
 * ------------------------------------------------------------------ */
/** 从 "2026-09-21 午间 12:20" 里取出日期串 */
function datePartOf(value) {
  const m = String(value || '').match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[0] : '';
}

/** 时段值 → 绝对时刻（播出时间点），解析不出返回 null */
function instantOfValue(value) {
  const d = datePartOf(value);
  if (!d) return null;
  const tm = String(value).match(/(\d{1,2}):(\d{2})/);
  if (!tm) return null;
  const [y, m, day] = d.split('-').map(Number);
  return Date.UTC(y, m - 1, day, Number(tm[1]), Number(tm[2])) - bj.TZ_OFFSET_MS;
}

/** 某个时段值所属播出周的周一 00:00（北京时间，绝对时刻） */
function weekStartOfValue(value) {
  const d = datePartOf(value);
  if (!d) return null;
  const [y, m, day] = d.split('-').map(Number);
  // Date.UTC(y,m-1,day) = 北京时间当天 08:00，落在同一天，weekRange 归属正确
  return bj.weekRange(Date.UTC(y, m - 1, day)).start;
}

/** 某行的归属周：优先实际排期时段，退回首选时段，最后退回提交时刻所在周的下一周 */
function weekStartOfRow(row) {
  return weekStartOfValue(row.scheduledSlot)
    || weekStartOfValue(row.wantBroadcastTime)
    || bj.nextWeekRange(row.queueAt ? +new Date(row.queueAt) : (row.createTime ? +new Date(row.createTime) : Date.now())).start;
}

/** 周内全部格子值（5 天 × N 时段） */
async function slotValuesOfWeek(weekStartMs) {
  const periods = await slotSvc.getPeriods();
  const out = [];
  for (let i = 0; i < DAYS_PER_WEEK; i++) {
    const dateStr = bj.ymd(bj.shifted(weekStartMs + i * bj.DAY_MS));
    periods.forEach((p) => out.push(`${dateStr} ${p.period} ${p.time}`));
  }
  return out;
}

/** 周行里的 `weekStartDate`（DATEONLY 字符串）→ 该周一 00:00 的绝对时刻 */
function msOfWeekStartDate(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // 北京时间周一 00:00 → UTC 时刻
  return Date.UTC(y, mo - 1, d) - bj.TZ_OFFSET_MS;
}

/* ------------------------------------------------------------------ *
 * 容量 / 占位口径
 * ------------------------------------------------------------------ */
async function getCapacity() {
  return slotSvc.getCapacity();
}

/** 下周正式位总数（capacity = 0 时为 0，表示不限） */
async function weekCapacity(now = Date.now()) {
  const capacity = await getCapacity();
  if (!(capacity > 0)) return 0;
  const periods = await slotSvc.getPeriods(now);
  return DAYS_PER_WEEK * periods.length * capacity;
}

/** 占位口径：审核通过 **且** 排期通过 —— 只有这样的行才真的占着格子 */
function seatedWhere(extra = {}) {
  return {
    type: 1,
    reviewStatus: S.REVIEW.APPROVED,
    scheduleStatus: S.SCHEDULE.APPROVED,
    ...extra,
  };
}

async function countSeated(slotValue) {
  return count(C.SUBMIT, seatedWhere({ scheduledSlot: slotValue }));
}

/** 批量取各格已占数 → { slotValue: n } */
async function countSeatedBySlot(values) {
  if (!values.length) return {};
  return countByField(C.SUBMIT, seatedWhere({ scheduledSlot: _.in(values) }), 'scheduledSlot');
}

/** 一行是否占着正式位（镜像口径的判据） */
function isSeated(row) {
  return Number(row.reviewStatus) === S.REVIEW.APPROVED
    && Number(row.scheduleStatus) === S.SCHEDULE.APPROVED;
}

/* ------------------------------------------------------------------ *
 * 周（weekly_schedule）：懒创建 + 状态推进
 * ------------------------------------------------------------------ */
/** 审核截止未单独配置时的兜底偏移（分钟）—— 真值口唯一在 songWindowService */
async function getLockOffsetMinutes() {
  return songWindow.getLockOffsetMinutes();
}

/**
 * 时间锚点全部由 KV 点歌窗口派生（2026-09-25 改版后含独立审核截止）。
 *   applicationEndAt = 点播截止（只停止收新歌）
 *   scheduleLockAt   = 审核截止（到点自动排期 + 驳回候补 + 锁定本周）
 * 两者不再相等 —— 点播结束后到审核截止之间，管理员仍可慢慢审、手动调格子。
 */
async function anchorOf(weekStartMs, now = Date.now()) {
  const cfg = await songWindow.getConfig(now);
  // 传「周一前 1 秒」，nextWeekRange 正好指向这一周
  const rng = await songWindow.anchorRangeAt(cfg, weekStartMs - 1000);
  return {
    applicationStartAt: rng.start,
    applicationEndAt: rng.end,
    reviewStartAt: rng.end,          // 点播截止 = 审核开始
    scheduleLockAt: rng.reviewAt,    // 锁定时刻 = 独立审核截止
    reviewEndAt: rng.reviewAt,
  };
}

/** 按时间派生周状态（只推进「还没进排期」的那些周） */
function deriveWeekStatus(week, now) {
  if ([WEEK_STATUS.LOCKED, WEEK_STATUS.CANCELLED, WEEK_STATUS.SCHEDULING].includes(week.status)) {
    return week.status;
  }
  const start = week.applicationStartAt ? +new Date(week.applicationStartAt) : 0;
  const end = week.applicationEndAt ? +new Date(week.applicationEndAt) : 0;
  if (now < start) return WEEK_STATUS.DRAFT;
  if (now < end) return WEEK_STATUS.APPLICATION;
  return WEEK_STATUS.REVIEW;
}

/** 锚点已冻结的周状态：排期一旦生成（或锁定/取消），时间锚点不再跟随配置改动 */
const ANCHOR_FROZEN_STATUS = [WEEK_STATUS.SCHEDULING, WEEK_STATUS.LOCKED, WEEK_STATUS.CANCELLED];

/**
 * 把周行的时间锚点对齐到当前 KV 配置。
 *
 * ⚠️ 为什么必须刷新：学生端能不能提交看的是 `songWindow.status()`（**实时读配置**），
 * 而周状态推进、`canCrossSlot()` 闸门、`sweep()` 的锁定时刻看的是**周行快照**。
 * 不刷新的话，管理员改完窗口会出现「学生已经能按新窗口提交了，但这一周的
 * 锁定时刻/审核截止还是旧的」这种自相矛盾的状态。
 * 已进入排期（SCHEDULING 及以上）的周不动 —— 那时锚点已被用作调度依据。
 */
async function refreshAnchors(week, weekStartMs, now) {
  if (ANCHOR_FROZEN_STATUS.includes(week.status)) return week;
  const a = await anchorOf(weekStartMs, now);
  const ms = (v) => (v ? +new Date(v) : null);
  const keys = ['applicationStartAt', 'applicationEndAt', 'reviewStartAt', 'scheduleLockAt', 'reviewEndAt'];
  if (keys.every((k) => ms(week[k]) === +a[k])) return week;
  console.log(`[songSchedule] 周 ${week.weekStartDate} 时间锚点跟随配置刷新`);
  const patch = {};
  keys.forEach((k) => { patch[k] = a[k]; });
  patch.updateTime = new Date();
  await updateById(C.WEEKLY, week._id, patch);
  return { ...week, ...patch };
}

/**
 * 取（必要时创建）某个播出周的排期行。
 * 懒创建：不需要管理员先「创建下周排期」，第一次有人提到这一周就自动建。
 */
async function ensureWeek(weekStartMs, { now = Date.now(), createdBy = null } = {}) {
  const dateStr = bj.ymd(bj.shifted(weekStartMs));
  let week = await findOne(C.WEEKLY, { weekStartDate: dateStr });

  if (!week) {
    const anchor = await anchorOf(weekStartMs, now);
    const id = await nextId(C.WEEKLY);
    try {
      await insertWithId(C.WEEKLY, weekDocId(dateStr), {
        id,
        weekStartDate: dateStr,
        ...anchor,
        status: WEEK_STATUS.DRAFT,
        lockPaused: 0,
        createdBy: createdBy || null,
        createTime: new Date(),
        updateTime: new Date(),
      });
    } catch (e) {
      // 并发下另一个请求刚建好 → 走下面的重读，别报错
      console.warn(`[songSchedule] 周行 ${dateStr} 并发创建：${e.message}`);
    }
    week = await findOne(C.WEEKLY, { weekStartDate: dateStr });
    if (!week) throw new Error(`weekly_schedule 创建失败：${dateStr}`);
  } else {
    week = await refreshAnchors(week, weekStartMs, now);
  }

  const next = deriveWeekStatus(week, now);
  if (next !== week.status) {
    await updateById(C.WEEKLY, week._id, { status: next, updateTime: new Date() });
    week = { ...week, status: next };
  }
  return week;
}

/** 按某个时段值拿它所属周的排期行 */
async function ensureWeekOfValue(value, opts = {}) {
  const ws = weekStartOfValue(value);
  if (!ws) return null;
  return ensureWeek(ws.getTime(), opts);
}

/** 周状态的中文名 + 展示块（接口直接用） */
function weekView(week, now = Date.now()) {
  const start = week.applicationStartAt ? +new Date(week.applicationStartAt) : null;
  const end = week.applicationEndAt ? +new Date(week.applicationEndAt) : null;
  const lock = week.scheduleLockAt ? +new Date(week.scheduleLockAt) : null;
  return {
    id: week.id,
    weekStartDate: week.weekStartDate,
    status: week.status,
    statusText: WEEK_STATUS_CN[week.status] || week.status,
    applicationStartAt: start ? songWindow.toBjsIso(new Date(start)) : null,
    applicationEndAt: end ? songWindow.toBjsIso(new Date(end)) : null,
    reviewStartAt: week.reviewStartAt ? songWindow.toBjsIso(new Date(+new Date(week.reviewStartAt))) : null,
    // 审核截止（= 锁定时刻）：2026-09-25 起独立配置，前端别再拿 lockAt − applicationEndAt 反算偏移
    reviewEndAt: week.reviewEndAt ? songWindow.toBjsIso(new Date(+new Date(week.reviewEndAt))) : null,
    scheduleLockAt: lock ? songWindow.toBjsIso(new Date(lock)) : null,
    lockedAt: week.lockedAt ? songWindow.toBjsIso(new Date(+new Date(week.lockedAt))) : null,
    lockText: lock ? songWindow.toBjsIso(new Date(lock)) : null,
    secondsToLock: lock ? Math.max(0, Math.round((lock - now) / 1000)) : null,
    canApply: week.status === WEEK_STATUS.APPLICATION,
    locked: week.status === WEEK_STATUS.LOCKED,
    /** 已解锁 → 自动锁定暂停中（`sweep()` 不会把它锁回去），只有超管手动锁能恢复 */
    lockPaused: Number(week.lockPaused) === 1,
    /** 能不能解锁：只有真正锁定中的周才有意义 */
    unlockable: week.status === WEEK_STATUS.LOCKED,
  };
}

/**
 * 点播截止闸门：`now >= applicationEndAt` 才允许跨时段调剂。
 * ⚠️ 点播未截止时，即使「接受调剂」也只能等首选格自己空出来 —— 否则
 *    学生一边还在投这首歌、系统一边已经把它挪走，语义就乱了。
 * `lockWeek()` 与超管手动「执行排期」绕过这个闸门（显式传 crossSlot）。
 */
function canCrossSlot(week, now = Date.now()) {
  const end = week && week.applicationEndAt ? +new Date(week.applicationEndAt) : 0;
  return end > 0 && now >= end;
}

/* ------------------------------------------------------------------ *
 * 排期算法（阶段 5）
 * ------------------------------------------------------------------ */
/**
 * ⚠️⚠️ 周行更新必须走这里 —— **内存同步不可省**。
 *
 * 源实现里 `week` 是 Sequelize **实例**，`await week.update(patch)` 之后实例自身
 * 就是新值，紧接着读 `week.status` 拿到的是新数据（`cancelWeek` 就靠这个
 * 直接 `return weekView(week, now)`）。
 *
 * 云端 `week` 是**普通对象**，`updateById` 只改数据库、内存对象纹丝不动 ——
 * 漏了 `Object.assign` 就会「返回值悄悄是旧状态」，而且**不报任何错**。
 */
async function applyWeekPatch(week, patch) {
  await updateById(C.WEEKLY, week._id, { ...patch, updateTime: new Date() });
  Object.assign(week, patch);
  return week;
}

/** 写一条排期变动日志（失败只 warn，不影响主流程 —— 与源一致） */
async function logAssignment(requestId, fromSlot, toSlot, type, reason, operatorId = null) {
  try {
    const id = await nextId(C.ASSIGNMENT_LOG);
    await insertOne(C.ASSIGNMENT_LOG, {
      id,
      requestId,
      fromSlot: fromSlot || null,
      toSlot: toSlot || null,
      assignmentType: type,
      reason: reason || null,
      operatorId: operatorId || null,
      createTime: new Date(),
    });
  } catch (e) {
    console.log(`[songSchedule] 排期日志写入失败 #${requestId}：${e.message}`);
  }
}

/**
 * ① 第一轮排期 InitialAllocator
 *
 * 对每个时段：取「审核已通过 + 还没排期 + 首选就是这一格」的候选，
 * 按提交时间升序，前 capacity 个拿到正式位，其余进 WAITING。
 *
 * 幂等：候选条件带 scheduleStatus = UNASSIGNED，重复跑只命中更少行。
 *
 * ⚠️ `dryRun` 下额外返回 `waitingRows`（**整行**，不是 action 摘要）：第二阶段的
 *    `reschedule()` 在 dryRun 里读不到库里刚写进去的 `WAITING`，只能靠调用方把
 *    这批行从内存喂过去。非 dryRun 时恒为空数组。
 * @returns {Promise<{assigned:number, waiting:number, weekId:number, actions:Array, waitingRows:Array}>}
 */
/* ================================================================== *
 * 按格审核 + 统筹补派（2026-11-14 陛下定案，取代「审核即全局排期」）
 * ================================================================== *
 *
 * 规则（按陛下口述拆解）：
 *   ① 格子相互独立：一格满了**绝不**占用别的格，也**不把人挪到别的格**去腾位。
 *   ② 审核通过 = 当场占住他的首选格。该格已满 → 该条审核被**拒绝**（40906），
 *      不是"通过后进候补"，也不是"被调剂走"。
 *   ③ 某格满了，该格剩下的投稿**先不动**（仍是待审），管理员直接跳到下一个格子。
 *   ④ 所有格都满了 → 剩下的待审**直接系统驳回**，不用再一条条审。
 *   ⑤ 所有格都审完但仍有空格 → 统筹：剩下的待审按**提交时间升序**，
 *      逐条通过并指派到「离首选最近」的空格；空格用完 → 剩余驳回。
 *   ⑥ 锁定前撤回 → 位子空出 → 统筹会把待审的人按时间补进去；
 *      锁定后撤回一律拒绝（`assertWeekOpen` 已经拦）。
 *
 * ⚠️ 与旧协议版的区别：旧版是「审核通过只拿候选资格 → initialAllocate 分组抢位
 *    → reschedule 跨格调剂」。那套函数保留给「排期预览」用，但**不再挂在审核动作上**。
 *
 * ⚠️ 「不接受调剂」(allow_reschedule=0)：首选格满了就没有别的去处 → 统筹时直接驳回，
 *    理由写明"首选已满且不接受调剂"。这是"格子独立、不借位"的必然结果。
 */

/** 一次读出「本周格子 / 容量 / 各格占用」 */
async function slotOccupancy(weekStartMs) {
  const values = await slotValuesOfWeek(weekStartMs);
  const capacity = await getCapacity();
  const counters = await countSeatedBySlot(values);
  return { values, capacity, counters };
}

/** 该格还能放几首（capacity <= 0 视为不限） */
function roomOf(capacity, counters, value) {
  if (!(capacity > 0)) return Infinity;
  return Math.max(0, capacity - Number(counters[value] || 0));
}

/**
 * 审核通过 + 当场占住首选格（一步完成）
 * @returns {Promise<{conflict:boolean, row:object, slot:string|null}>}
 * @throws code=40906 该格已满 / code=40001 首选时段不在本周可选列表
 */
async function approveInto(row, { now = Date.now(), operatorId = null, opId = null } = {}) {
  const want = row.wantBroadcastTime;
  const ws = weekStartOfValue(want);
  if (!ws) throw Object.assign(new Error('这条投稿的播出时段无法识别，不能通过'), { code: 40001 });

  const { values, capacity, counters } = await slotOccupancy(ws.getTime());
  if (!want || values.indexOf(want) < 0) {
    throw Object.assign(
      new Error('这条投稿首选的时段已不在当前发布列表里，先恢复该时段或直接驳回'),
      { code: 40001 }
    );
  }
  const used = Number(counters[want] || 0);
  if (roomOf(capacity, counters, want) <= 0) {
    // 整周都满了 vs 只是这一格满了 —— 提示不一样，否则管理员会一直点下去
    const anyRoom = values.some((v) => roomOf(capacity, counters, v) > 0);
    const msg = anyRoom
      ? `该时段已排满（${used}/${capacity}），请先审别的时段`
      : `本周所有时段都已排满（${values.length} 格 × ${capacity} 首），剩下的不用再审，锁定排期时会自动驳回`;
    throw Object.assign(new Error(msg), {
      code: 40906, slot: want, used, capacity, allFull: !anyRoom,
    });
  }

  const r = await S.applyChange(row, {
    reviewStatus: S.REVIEW.APPROVED,
    scheduleStatus: S.SCHEDULE.APPROVED,
    scheduledSlot: want,
    assignedAt: new Date(now),
    reviewerId: operatorId,
    reviewTime: new Date(now),
    rejectReason: null,
    autoRejected: 0,
  }, { operatorId, operatorName: operatorId ? 'ADMIN' : 'SYSTEM', reason: 'REVIEW_APPROVED', opId });

  if (!r.logs.length) return { conflict: true, row, slot: null };
  await logAssignment(row.id, null, want, ASSIGN.INITIAL, ASSIGN_REASON.INITIAL, operatorId);

  /**
   * 🔒 并发兜底（2026-12-10，与 src 的周级锁对应）
   *
   * 云数据库没有跨文档事务，`approveInto` 的「读 counters → 判 room → 写」三段不是原子的：
   * 两个管理员同时点同一格的最后两个空位，两边都会读到 room>0，各写一条 ⇒ 超卖。
   * 这里做**写后复核**：按 id 升序只认前 capacity 条，自己是后到的就退回待审并抛 40906。
   * 两个并发各自复核会得到同一裁定（谁 id 小谁留），所以最终不会超卖。
   * 代价：每次审核多一次「该格已排期条数」的查询；审核本就低频，可以接受。
   * ⚠️ 这是补偿式收敛，不是强原子；若将来要严格，得把读-写塞进 db.runTransaction。
   */
  if (capacity > 0) {
    const seated = await findAllPaged(C.SUBMIT, {
      type: 1,
      reviewStatus: S.REVIEW.APPROVED,
      scheduleStatus: S.SCHEDULE.APPROVED,
      scheduledSlot: want,
    }, { orderBy: [['id', 'asc']], max: capacity + 10 });
    if (seated.length > capacity) {
      const keep = new Set(seated.slice(0, capacity).map((x) => Number(x.id)));
      if (!keep.has(Number(row.id))) {
        await S.applyChange(row, {
          reviewStatus: S.REVIEW.PENDING,
          scheduleStatus: S.SCHEDULE.UNASSIGNED,
          scheduledSlot: null,
          assignedAt: null,
          reviewTime: null,
          rejectReason: null,
          autoRejected: 0,
        }, { operatorName: 'SYSTEM', reason: 'CONCURRENT_SLOT_TAKEN' });
        throw Object.assign(
          new Error(`该时段刚被另一位管理员占满（${capacity} 首），这条已退回待审，请刷新后重审`),
          { code: 40906, slot: want, used: seated.length, capacity, allFull: false }
        );
      }
    }
  }

  return { conflict: false, row: r.row, slot: want };
}

/**
 * 统筹（幂等，可反复跑）：
 *   有空格   → 只处理「首选格已满」的待审，按提交时间升序逐条通过 + 指派最近空格
 *   首选格还有空位的待审**不动** —— 那是留给管理员自己审的
 *   全格满   → **默认什么都不做**（见下）
 *
 * ⚠️ 全格满为什么不立即驳回：陛下的规则里「满格后剩下的直接驳回」和「撤回后从
 *    还未排期的候补里补派」是同一段流程的两头 —— 一满就把人清空，撤回就没人可补了。
 *    所以审核阶段只是「点不动了」（approve 抛 40906 并提示），人**留在待审**；
 *    真正批量驳回放在 `lockWeek`（`rejectWhenFull: true`），那一刻才盖棺定论。
 */
async function reconcile(weekStartMs, { now = Date.now(), operatorId = null, autoFill = false, excludeId = null, fullText = null, fullCode = 'ALL_SLOTS_FULL', rejectWhenFull = false } = {}) {
  const res = { weekId: null, rejected: 0, assigned: 0, rescheduled: 0, promoted: 0, untouched: 0 };
  // 「没位子」的对外措辞：审核阶段说「所有时段都已排满」；锁定那一刻换成
  // 「排期已锁定，没有可用位置」—— 后者是 `unlockWeek` 认得出的暗号（见其恢复条件）。
  const noSlotText = fullText || '所有时段都已排满，本次未能排上';
  const week = await ensureWeek(weekStartMs, { now });
  res.weekId = week.id;
  if (week.status === WEEK_STATUS.LOCKED || week.status === WEEK_STATUS.CANCELLED) return res;

  // 点播已截止、周还停在 DRAFT/APPLICATION → 推进到 SCHEDULING（排期阶段）。
  // ⚠️ 这一步原来挂在 `initialAllocate` 末尾，改成「审核即占格」后必须搬过来，
  //    否则周状态会永远停在 APPLICATION，锁定时刻也就永远派不上用场。
  // ⚠️ 只推 derived 已经是 REVIEW 的周：还没截止的周不该提前进排期。
  if (!ANCHOR_FROZEN_STATUS.includes(week.status) && deriveWeekStatus(week, now) === WEEK_STATUS.REVIEW) {
    await applyWeekPatch(week, { status: WEEK_STATUS.SCHEDULING });
  }

  const { values, capacity, counters } = await slotOccupancy(weekStartMs);
  if (!values.length) return res;
  const indexOf = new Map(values.map((v, i) => [v, i]));
  const room = (v) => roomOf(capacity, counters, v);

  // ⓪ 旧协议遗留的 `APPROVED + WAITING`：那批人**审核已经过了**，只是当年"通过只拿候选资格"。
  //    新口径下他们只要首选格还有位子就该直接坐上去（按提交时间升序），否则会永远卡在候补里。
  //    ⚠️ 新流程**不会**再产生 WAITING，这段纯粹是给线上老数据擦屁股，跑空一次就再也不会命中。
  const legacy = await findAllPaged(C.SUBMIT, {
    type: 1,
    reviewStatus: S.REVIEW.APPROVED,
    scheduleStatus: S.SCHEDULE.WAITING,
    wantBroadcastTime: _.in(values),
  }, { orderBy: [['createTime', 'asc'], ['id', 'asc']] });
  const legacySeated = new Set();
  for (const row of legacy) {
    const v = row.wantBroadcastTime;
    if (room(v) <= 0) continue;
    const r = await S.applyChange(row, {
      reviewStatus: S.REVIEW.APPROVED,
      scheduleStatus: S.SCHEDULE.APPROVED,
      scheduledSlot: v,
      assignedAt: new Date(now),
      reviewTime: new Date(now),
      autoRejected: 0,
    }, { operatorName: 'SYSTEM', reason: 'PROMOTED_FROM_WAITING' });
    if (!r.logs.length) continue;
    await logAssignment(row.id, v, v, ASSIGN.PROMOTED, ASSIGN_REASON.slotReleased, operatorId);
    counters[v] = Number(counters[v] || 0) + 1;
    legacySeated.add(Number(row.id));
    res.promoted += 1;
    res.assigned += 1;
  }

  // 老候补里首选格**已经满了**的那些：审核早过了，只差一个位子 —— 跟「首选满的待审」
  // 一起进统筹池（他们不占"审核未完成"的名额，因为审核那一步当年已经做过）。
  // ⚠️ 必须排除 `legacySeated`：上面刚坐上去的人再算进来，会被"就近"改派到别的格
  //    （坐下去就把自己首选格占满了，`room(want)` 变成 0 —— 不排除必踩）。
  const legacyRest = legacy.filter((row) => !legacySeated.has(Number(row.id))
    && room(row.wantBroadcastTime) <= 0);

  const pending = await findAllPaged(C.SUBMIT, {
    type: 1,
    reviewStatus: S.REVIEW.PENDING,
    wantBroadcastTime: _.in(values),
  }, { orderBy: [['createTime', 'asc'], ['id', 'asc']] });
  if (!pending.length && !legacyRest.length) return res;

  const freeAll = () => values.filter((v) => room(v) > 0);

  const rejectRow = async (row, reason, code) => {
    const r = await S.applyChange(row, {
      reviewStatus: S.REVIEW.APPROVED,
      scheduleStatus: S.SCHEDULE.AUTO_REJECTED,
      rejectReason: reason,
      autoRejected: 1,
      reviewTime: new Date(now),
    }, { operatorName: 'SYSTEM', reason: code });
    if (r.logs.length) res.rejected += 1;
  };

  // ① 全格满
  //   · 审核阶段（sweep 每分钟跑）：**不动手**，人留在待审 —— 一满就清空，撤回就没人可补
  //   · 锁定那一刻（rejectWhenFull）：批量驳回，盖棺定论
  if (!freeAll().length) {
    if (!rejectWhenFull) return res;
    for (const row of pending) await rejectRow(row, noSlotText, fullCode);
    for (const row of legacyRest) await rejectRow(row, noSlotText, fullCode);
    console.log(`[songSchedule] 统筹 周${week.weekStartDate}：全格已满，驳回 ${res.rejected} 条待审`);
    return res;
  }

  // ② 还没审的里，首选格仍然有空位的 = 留给人工，系统不许抢（`untouched` 只用于日志）
  res.untouched = pending.filter((row) => room(row.wantBroadcastTime) > 0).length;

  // ①.5 系统补派（**只由撤回/删除触发**，审核阶段绝不自动通过任何人）
  //   陛下规则：撤回一条 → 位子空出 → 从"还没指派排期的人"里按提交时间补一个进去。
  //   ⚠️ 普通人审路径（approve/reject）传 autoFill=false：那一位留给管理员自己重审。
  let filled = 0;
  if (autoFill && pending.length) {
    for (const v of values) {
      while (room(v) > 0) {
        // ⚠️ `excludeId`：刚被撤回/删除的那条**不能**马上又被补回来 ——
        //    否则「撤回」等于没做（它自己就是首选该格、提交最早的人）。
        const idx = pending.findIndex((row) => row.wantBroadcastTime === v && !row.__filled
          && (excludeId === null || Number(row.id) !== Number(excludeId)));
        if (idx < 0) break;
        const row = pending[idx];
        row.__filled = true;
        const ok = await S.applyChange(row, {
          reviewStatus: S.REVIEW.APPROVED,
          scheduleStatus: S.SCHEDULE.APPROVED,
          scheduledSlot: v,
          assignedAt: new Date(now),
          reviewTime: new Date(now),
          autoRejected: 0,
        }, { operatorName: 'SYSTEM', reason: 'SYSTEM_REFILL_AFTER_RELEASE' });
        if (!ok.logs.length) { row.__filled = false; break; }
        await logAssignment(row.id, row.wantBroadcastTime, v, ASSIGN.PROMOTED,
          ASSIGN_REASON.slotReleased, operatorId);
        counters[v] = Number(counters[v] || 0) + 1;
        filled += 1;
        res.assigned += 1;
      }
    }
    if (filled) res.untouched = Math.max(0, res.untouched - filled);
  }

  // ⚠️ **审核还没做完**：只要还有「首选格没满」的待审，就不能统筹 ——
  //    否则系统会抢在管理员前面，把别格落选的人塞进一个还没审完的格子。
  //    这正是「所有时段都审核完了才统筹」的准确判定。
  // ⚠️ `excludeId` 在统筹阶段同样要排除：刚被撤回的那条属于"管理员要重新考虑"，
  //    既不能补回原格，也不能被统筹到别的格 —— 它就停在待审。
  const live = pending.filter((row) => !row.__filled
    && (excludeId === null || Number(row.id) !== Number(excludeId)));
  const poolLive = live.filter((row) => room(row.wantBroadcastTime) <= 0);
  const untouchedLive = live.length - poolLive.length;
  if (untouchedLive > 0) return res;

  // 候选池 = 首选已满的待审（人工还没审）+ 首选已满的老候补（审核早过了）→ 统一按提交时间升序
  const poolAll = poolLive.concat(legacyRest).sort((a, b) => {
    const da = a.createTime ? +new Date(a.createTime) : 0;
    const db2 = b.createTime ? +new Date(b.createTime) : 0;
    return (da - db2) || (Number(a.id) - Number(b.id));
  });
  if (!poolAll.length) return res;

  for (const row of poolAll) {
    const free = freeAll();
    if (!free.length) {
      await rejectRow(row, noSlotText, fullCode);
      continue;
    }
    const want = row.wantBroadcastTime;
    const isPending = Number(row.reviewStatus) === S.REVIEW.PENDING;
    // 「不接受调剂」：待审的直接在这儿驳回（尽早告诉管理员原因）；
    // 老候补不能动他的审核结论，就留在 WAITING，由 `lockWeek` 用自己的口径驳回。
    if (Number(row.allowReschedule) === 0) {
      if (isPending) await rejectRow(row, '首选时段已排满，且这条选择了不接受调剂', 'ORIGINAL_SLOT_FULL_NO_RESCHEDULE');
      continue;
    }

    // 就近：成本表取最小，cost 相同按周内下标升序（与既有口径一致）
    const target = costCalc.pickBest(free, want, indexOf);
    // ⚠️ 点播还没截止时**不许跨格**（`canCrossSlot`）：学生还在投，系统一边把人挪走，
    //    语义就乱了 —— 只能等首选格自己空出来。显式手动执行排期（`manual`）由调用方
    //    绕过这道闸门，不走这里。
    if (target !== want && !canCrossSlot(week, now)) continue;
    const patch = {
      reviewStatus: S.REVIEW.APPROVED,
      scheduleStatus: S.SCHEDULE.APPROVED,
      scheduledSlot: target,
      assignedAt: new Date(now),
      autoRejected: 0,
    };
    // ⚠️ 老候补的审核时间不能重写 —— 写一下会凭空多出一条「通过」流水
    if (isPending) patch.reviewTime = new Date(now);
    const r = await S.applyChange(row, patch, { operatorName: 'SYSTEM', reason: 'RESCHEDULED_BY_TIME_ORDER' });
    if (!r.logs.length) continue;

    await logAssignment(row.id, want, target,
      target === want ? ASSIGN.PROMOTED : ASSIGN.RESCHEDULED,
      target === want ? ASSIGN_REASON.slotReleased : ASSIGN_REASON.originalFull, operatorId);
    res.assigned += 1;
    res.rescheduled += 1;
    if (capacity > 0) counters[target] = Number(counters[target] || 0) + 1;
  }
  console.log(`[songSchedule] 统筹 周${week.weekStartDate}：按时间补派 ${res.assigned}、驳回 ${res.rejected}、留待人工 ${res.untouched}`);
  return res;
}

async function initialAllocate(weekStartMs, { now = Date.now(), operatorId = null, dryRun = false, opId = null } = {}) {
  const week = await ensureWeek(weekStartMs, { now });
  const values = await slotValuesOfWeek(weekStartMs);
  const capacity = await getCapacity();
  const res = { weekId: week.id, assigned: 0, waiting: 0, actions: [], waitingRows: [] };

  const counters = await countSeatedBySlot(values);

  for (const value of values) {
    let left = capacity > 0 ? Math.max(0, capacity - (counters[value] || 0)) : Infinity;

    const candidates = await findAllPaged(
      C.SUBMIT,
      {
        type: 1,
        reviewStatus: S.REVIEW.APPROVED,
        scheduleStatus: S.SCHEDULE.UNASSIGNED,
        wantBroadcastTime: value,
      },
      { orderBy: [['createTime', 'asc'], ['id', 'asc']] }
    );
    if (!candidates.length) continue;

    for (const row of candidates) {
      if (left > 0) {
        if (dryRun) {
          res.actions.push({ action: 'ASSIGN', id: row.id, songName: row.songName, want: value, to: value, cost: 0 });
        } else {
          const r = await S.applyChange(row, {
            scheduleStatus: S.SCHEDULE.APPROVED,
            scheduledSlot: value,
            assignedAt: new Date(now),
          }, { operatorId, operatorName: operatorId ? 'ADMIN' : 'SYSTEM', reason: S.SYSTEM_REASON.initial, opId });
          if (r.logs.length) await logAssignment(row.id, null, value, ASSIGN.INITIAL, ASSIGN_REASON.INITIAL, operatorId);
        }
        res.assigned += 1;
        if (left !== Infinity) left -= 1;
      } else {
        if (dryRun) {
          res.actions.push({ action: 'WAITING', id: row.id, songName: row.songName, want: value, to: null, cost: null });
          // ⚠️ 整行留一份：`reschedule(dryRun)` 的候选是「库里 WAITING」，dryRun 下
          //    这条规则写不进去，只能由调用方把整行转交给第二阶段（见 reschedule 的
          //    `extraWaiting`）。只留 action 摘要不够 —— 排序要用 createTime / id、
          //    可接受落点要用 allowReschedule。
          res.waitingRows.push(row);
          res.waiting += 1;
        } else {
          const r = await S.applyChange(row, { scheduleStatus: S.SCHEDULE.WAITING }, {
            operatorId, operatorName: 'SYSTEM', reason: 'ORIGINAL_SLOT_FULL',
          });
          if (r.logs.length) res.waiting += 1;
        }
      }
    }
  }

  if (!dryRun) {
    /**
     * 周状态推进（2026-12-10 与 src 同步）：**点播截止之后**才允许进 SCHEDULING。
     * 原来是无条件推 —— 一条审核通过的点歌就能把 DRAFT/APPLICATION 的周改成「排期中」，
     * 而 SCHEDULING 属于 ANCHOR_FROZEN_STATUS ⇒ 锚点从此不再跟随配置，
     * 管理员之后改点播窗口/审核截止，这一周的锁定时刻还是旧的。
     * `reconcile()` 里那处推进本来就是带截止判断的，两条路径口径必须一致。
     */
    const appEndMs = week.applicationEndAt ? +new Date(week.applicationEndAt) : 0;
    const reachedAppEnd = appEndMs > 0 && now >= appEndMs;
    if (reachedAppEnd && week.status !== WEEK_STATUS.LOCKED
      && week.status !== WEEK_STATUS.CANCELLED && week.status !== WEEK_STATUS.SCHEDULING) {
      await applyWeekPatch(week, { status: WEEK_STATUS.SCHEDULING });
    }
    console.log(`[songSchedule] 第一轮排期 周${week.weekStartDate}：落座 ${res.assigned}、候补 ${res.waiting}`);
  }
  return res;
}

/**
 * ② 全局调剂 RescheduleAllocator
 *
 * 协议 §17：执行全局调剂
 *   1. 获取所有空位
 *   2. 候选 = 审核通过 + WAITING
 *   3. 排序：可接受位置少的优先 → 提交时间早的优先 → 距原时段近的优先
 *   4. 分配并写 assignment_log
 *
 * 「距原时段近」用《V1 规格》第 10 节的**成本表**（`songRescheduleCost`）：
 *   同一天其他时段 10 / 前后一天相同时段 20 / 前后一天其他时段 30 / 更远日期 50。
 *
 * @param {object}  [opts]
 * @param {boolean} [opts.crossSlot] true=允许跨时段，false=只做原位递补，
 *                                   null / 省略 = 按「点播是否已截止」自动判断
 * @param {boolean} [opts.dryRun]    只算不写库（模拟排期预览），动作清单在 actions 里
 * @param {Array}   [opts.extraWaiting]   dryRun 链式演练专用：把「第一阶段即将判为候补」
 *                                   的**整行**从内存喂进来当候选（见下）
 * @param {Object}  [opts.seatedOverride] dryRun 链式演练专用：用这份「各格占用」替代
 *                                   从库里现算的占用表（见下）
 * @returns {Promise<{weekId, promoted, rescheduled, left, crossSlot, actions}>}
 *
 * ⚠️⚠️ **为什么需要 `extraWaiting` / `seatedOverride`（预览排期的正确性关键）**：
 *    正式锁定路径是 `initialAllocate()`（写库）→ `reschedule()`（写库），第二步
 *    读得到第一步刚写进去的 `WAITING` 与刚占掉的格子。
 *    但**预览**要跑 `dryRun` —— 两步都不写库，于是第二步看到的是一个「第一步从没
 *    发生过」的世界：
 *      ① 候选按库查 `scheduleStatus = WAITING` → **一条都查不到** →
 *         `promoted / rescheduled / left` 恒 0，预览页的「调剂」栏永远是空的；
 *      ② 各格占用还是**落座前**的 → 第一步刚发给别人的座位在第二步眼里仍然空着
 *         → 同一个人会被塞进两个位置，「模拟后占用」双计。
 *    历史上只有 ② 的表现被当成「源实现同款瑕疵」钉住了（源后端也这样），其实两步
 *    都是错的。修法就是这两个参数：调用方把第一步的结果（候补整行 + 落座后占用表）
 *    传进来，第二步就能如实演出「锁定那一刻会发生什么」。
 *    非 dryRun 调用方**一律不传**（默认 null → 走原来的库读）。
 */
async function reschedule(weekStartMs, {
  now = Date.now(), operatorId = null, crossSlot = null, dryRun = false,
  extraWaiting = null, seatedOverride = null, opId = null,
} = {}) {
  const week = await ensureWeek(weekStartMs, { now });
  const values = await slotValuesOfWeek(weekStartMs);
  const capacity = await getCapacity();
  const indexOf = new Map(values.map((v, i) => [v, i]));
  const allowCross = crossSlot === null ? canCrossSlot(week, now) : !!crossSlot;
  const res = { weekId: week.id, promoted: 0, rescheduled: 0, left: 0, crossSlot: allowCross, actions: [] };

  // ⚠️ `seatedOverride` 必须**拷贝**：下面循环里会就地累加 counters，
  //    直接引用调用方的对象会把「预览占用表」改脏（那个对象 handler 还要用）。
  const counters = seatedOverride ? { ...seatedOverride } : await countSeatedBySlot(values);
  const free = new Set(
    capacity > 0 ? values.filter((v) => (counters[v] || 0) < capacity) : values
  );

  const dbCandidates = await findAllPaged(
    C.SUBMIT,
    {
      type: 1,
      reviewStatus: S.REVIEW.APPROVED,
      scheduleStatus: S.SCHEDULE.WAITING,
      wantBroadcastTime: _.in(values),
    },
    { orderBy: [['createTime', 'asc'], ['id', 'asc']] }
  );
  // 库里的候选 + 内存里的候选（dryRun 链式演练），**按 id 去重**：
  // 万一某条既在库里是 WAITING、又被 extraWaiting 带进来（调用方多用了一次），
  // 不去重就会把它算两遍（`rescheduled` 虚高）。
  const seenIds = new Set();
  const candidates = [];
  for (const row of [...dbCandidates, ...(extraWaiting || [])]) {
    const key = Number(row.id);
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    candidates.push(row);
  }
  if (!candidates.length) return res;

  /**
   * 这一行**可接受**的落点（每次重算，因为 free 在循环里会变小）：
   *   允许跨时段 且 本人接受调剂 → 周内所有空位
   *   否则                       → 只有「首选格还空着」这一个选项（原位递补）
   */
  const acceptableOf = (row) => {
    const want = row.wantBroadcastTime;
    const allow = Number(row.allowReschedule) !== 0;
    if (allow && allowCross) return [...free];
    return free.has(want) ? [want] : [];
  };

  // 排序键用当前 free 快照算；分配过程中 free 会变小，但顺序一次定死，避免不可复现
  const decorated = candidates.map((row) => {
    const want = row.wantBroadcastTime;
    const acceptable = acceptableOf(row);
    const best = acceptable.length
      ? acceptable.reduce((m, v) => Math.min(m, costCalc.costBetween(want, v)), Infinity)
      : Infinity;
    return {
      row,
      want,
      acceptableCount: acceptable.length,
      cost: best,
      at: +new Date(row.createTime || 0),
    };
  });
  decorated.sort((a, b) => {
    if (a.acceptableCount !== b.acceptableCount) return a.acceptableCount - b.acceptableCount; // 可接受位少 → 先安排
    if (a.at !== b.at) return a.at - b.at;                                                      // 提交早 → 先安排
    const c = costCalc.compareCost(a.cost, b.cost);
    if (c) return c;                                                                            // 离原时段近 → 先安排
    return Number(a.row.id) - Number(b.row.id);
  });

  for (const item of decorated) {
    const { row, want } = item;
    const options = acceptableOf(row);
    if (!options.length) {
      res.left += 1;
      if (dryRun) res.actions.push({ action: 'WAITING', id: row.id, songName: row.songName, want, to: null, cost: null });
      continue;
    }

    const target = costCalc.pickBest(options, want, indexOf);
    const isSame = target === want;

    if (dryRun) {
      res.actions.push({
        action: isSame ? 'PROMOTE' : 'RESCHEDULE',
        id: row.id,
        songName: row.songName,
        want,
        to: target,
        cost: costCalc.describeCost(want, target).cost,
      });
    } else {
      const r = await S.applyChange(row, {
        scheduleStatus: S.SCHEDULE.APPROVED,
        scheduledSlot: target,
        assignedAt: new Date(now),
      }, {
        operatorId,
        operatorName: operatorId ? 'ADMIN' : 'SYSTEM',
        reason: isSame ? S.SYSTEM_REASON.rescheduleOk : ASSIGN_REASON.originalFull,
        opId,
      });
      if (!r.logs.length) continue;              // 并发被别人改过 → 跳过

      await logAssignment(
        row.id, want, target,
        isSame ? ASSIGN.PROMOTED : ASSIGN.RESCHEDULED,
        isSame ? S.SYSTEM_REASON.rescheduleOk : ASSIGN_REASON.originalFull,
        operatorId
      );
    }
    if (isSame) res.promoted += 1; else res.rescheduled += 1;

    if (capacity > 0) {
      counters[target] = (counters[target] || 0) + 1;
      if (counters[target] >= capacity) free.delete(target);
    }
  }

  if (!dryRun && (res.promoted || res.rescheduled)) {
    console.log(`[songSchedule] 调剂 周${week.weekStartDate}${allowCross ? '' : '（点播未截止·仅原位递补）'}：原位递补 ${res.promoted}、跨时段调剂 ${res.rescheduled}、仍未安排 ${res.left}`);
  }
  return res;
}

/** 释放位子之后统一调用：按格独立 + 统筹补派（幂等）
 *  ⚠️ 2026-11-14 起不再做「跨格调剂」—— 位子空出来以后，
 *     只从这里按提交时间顺序把**还没审的**人补进来（见 reconcile）。 */
async function runAllocators(weekStartMs, opts = {}) {
  try {
    const r = await reconcile(weekStartMs, opts);
    // 兼容旧调用方的字段（releaseMsg 会读 promoted / rescheduled / left）
    return { ...r, promoted: r.promoted || 0, left: 0 };
  } catch (e) {
    console.log(`[songSchedule] 补派失败（下次审核 / 手动 sweep 会重试）：${e.message}`);
    return { promoted: 0, rescheduled: 0, left: 0, error: e.message };
  }
}

/** 释放某条记录占的位子 → 对归属周跑一次调剂 */
async function afterRelease(row, opts = {}) {
  const ws = weekStartOfRow(row);
  if (!ws) return { promoted: 0, rescheduled: 0, left: 0 };
  return runAllocators(ws.getTime(), opts);
}

/**
 * ③ 正式锁定 Lock（协议 §18）
 *
 * 检查是否到锁定时间 → 执行最后一次调度 → WAITING → AUTO_REJECTED → 周 = LOCKED
 *
 * 这样就不会出现「系统还有空位，管理员先点了锁定」的问题（那样会白白浪费位置）。
 * @param {object} opts.force 手动提前锁定（管理员点了「立即锁定」）
 */
async function lockWeek(weekStartMs, { now = Date.now(), operatorId = null, force = false } = {}) {
  const week = await ensureWeek(weekStartMs, { now });
  if (week.status === WEEK_STATUS.LOCKED) return { ...weekView(week, now), already: true, rejected: 0 };

  const lockAt = week.scheduleLockAt ? +new Date(week.scheduleLockAt) : 0;
  if (!force && lockAt && now < lockAt) {
    return { ...weekView(week, now), already: false, tooEarly: true, rejected: 0 };
  }

  // 最后一次统筹：把「首选格已满」的待审按提交时间补进空位（格子独立，不跨格互借）
  // ⚠️ 措辞用锁定口径：这一刻起「没排上」的原因是排期已定，而 `unlockWeek` 正是靠
  //    这串文案认出「哪些是锁定时被系统驳回的」（它只恢复这批人）。
  const alloc = await reconcile(weekStartMs, {
    now,
    operatorId,
    autoFill: true,
    rejectWhenFull: true,
    fullText: S.SYSTEM_REASON.lockedNoSlot,
    fullCode: 'SCHEDULE_LOCKED_NO_AVAILABLE_SLOT',
  });

  // 锁定后不能再审：剩下的待审 + 历史遗留的 WAITING → 一律自动驳回
  // ⚠️ 云数据库的顶层 `_.or` 子项是 **where 子句**（见 harness 里 matchesWhere 的注释）
  const values = await slotValuesOfWeek(weekStartMs);
  const leftover = await findAllPaged(C.SUBMIT, _.and([
    { type: 1 },
    _.or([
      { reviewStatus: S.REVIEW.PENDING, wantBroadcastTime: _.in(values) },
      { reviewStatus: S.REVIEW.APPROVED, scheduleStatus: S.SCHEDULE.WAITING },
    ]),
  ]));
  let rejected = 0;
  for (const row of leftover) {
    const r = await S.applyChange(row, {
      reviewStatus: S.REVIEW.APPROVED,
      scheduleStatus: S.SCHEDULE.AUTO_REJECTED,
      rejectReason: S.SYSTEM_REASON.lockedNoSlot,
      autoRejected: 1,
      reviewTime: new Date(now),
    }, { operatorName: 'SYSTEM', reason: 'SCHEDULE_LOCKED_NO_AVAILABLE_SLOT' });
    if (r.logs.length) rejected += 1;
  }
  // 统筹阶段（全格已满那条分支）已经驳回的也要算进总数 —— 否则接口回报的 rejected
  // 会漏掉一半，管理员看「锁定成功、驳回 0 条」，实际却有一批人被系统驳回。
  rejected += Number(alloc.rejected || 0);

  await applyWeekPatch(week, { status: WEEK_STATUS.LOCKED, lockedAt: new Date(now), lockPaused: 0 });
  console.log(`[songSchedule] 周 ${week.weekStartDate} 已锁定：最后统筹 ${alloc.assigned || 0} 条，无位自动驳回 ${rejected} 条`);
  return { ...weekView(await findById(C.WEEKLY, week._id), now), already: false, rejected, lastAlloc: { ...alloc, promoted: 0 } };
}

/**
 * 解锁（撤销锁定）—— 超管专用，给「锁错了 / 锁完发现还要改」兜底。
 *
 * 做三件事：
 *   ① 周退回 `SCHEDULING`（可继续人工调整、可重跑排期）；
 *   ② **恢复本次锁定时被系统自动驳回的候补** —— 退回 `WAITING`，清掉 `reject_reason`
 *      与 `auto_rejected` 标记。只恢复「当时是系统驳回、且现在仍原封不动」的那些
 *      （`schedule_status` 还是 AUTO_REJECTED），管理员后来手动动过的一概不碰。
 *      不想恢复就传 `restore: false`（此时这些人会永久停在已驳回，慎用）。
 *   ③ `lock_paused = 1` —— ⚠️ 这一步不能省：`sweep()` 的自动锁定只看
 *      `now >= schedule_lock_at`，而解锁发生在锁定时刻之后，不拦住的话
 *      下一轮 sweep（定时器/手动）会立刻把它锁回去，解锁等于没做。
 *      恢复自动锁定只能靠超管**手动**重新锁定（`lockWeek` 里会清 0）。
 *
 * ⚠️ 锚点不动：解锁后状态是 SCHEDULING，而 SCHEDULING 属于 `ANCHOR_FROZEN_STATUS`，
 * `refreshAnchors()` 不会拿新配置覆盖它 —— 这一周的调度依据必须保持原样。
 */
async function unlockWeek(weekStartMs, { now = Date.now(), operatorId = null, restore = true } = {}) {
  const week = await ensureWeek(weekStartMs, { now });
  if (week.status !== WEEK_STATUS.LOCKED) {
    throw Object.assign(new Error('这一周没有锁定，无需解锁'), { code: 40001 });
  }

  // ② 恢复被自动驳回的候补
  let restored = 0;
  if (restore) {
    const values = await slotValuesOfWeek(weekStartMs);
    const rows = await findAllPaged(C.SUBMIT, _.and([
      {
        type: 1,
        reviewStatus: S.REVIEW.APPROVED,
        scheduleStatus: S.SCHEDULE.AUTO_REJECTED,
        autoRejected: 1,
        rejectReason: S.SYSTEM_REASON.lockedNoSlot,
      },
      _.or([
        { wantBroadcastTime: _.in(values) },
        { scheduledSlot: _.in(values) },
      ]),
    ]));
    for (const row of rows) {
      const r = await S.applyChange(row, {
        scheduleStatus: S.SCHEDULE.WAITING,
        rejectReason: null,
        autoRejected: 0,
      }, { operatorId, reason: 'WEEK_UNLOCKED_RESTORE_WAITING' });
      if (r.logs.length) restored += 1;
    }
  }

  await applyWeekPatch(week, { status: WEEK_STATUS.SCHEDULING, lockedAt: null, lockPaused: 1 });
  console.log(`[songSchedule] 周 ${week.weekStartDate} 已解锁：恢复候补 ${restored} 条，自动锁定暂停`);
  return {
    ...weekView(await findById(C.WEEKLY, week._id), now),
    already: false,
    restored,
    lockPaused: true,
  };
}

/** 取消某一周的排期（管理员操作，未开始播出的周） */
async function cancelWeek(weekStartMs, { now = Date.now(), operatorId = null } = {}) {
  const week = await ensureWeek(weekStartMs, { now });
  if (week.status === WEEK_STATUS.LOCKED) {
    throw Object.assign(new Error('这一周已经锁定，不能取消'), { code: 40001 });
  }
  await applyWeekPatch(week, { status: WEEK_STATUS.CANCELLED });
  return weekView(week, now);
}

/* ------------------------------------------------------------------ *
 * ④ 播放标记
 * ------------------------------------------------------------------ */
/**
 * 播出时刻已过的「已排期」→ 已播放（幂等）
 * 播出时刻 = 时段值里的日期 + 时刻（北京时间）
 *
 * ⚠️⚠️ 本函数是**批量** UPDATE，是全项目唯一**不用** `applyChange` 的改状态路径
 *    （源实现就是 `Submit.update(patch, { where: { id: { [Op.in]: due } } })`）。
 *    两点必须如实保留、不要「顺手修正」：
 *      ① **不带** reviewStatus/scheduleStatus/playStatus 守卫 —— 加了会改变
 *         `affectedRows` 的语义（原实现没有守卫）；
 *      ② **不写** `request_status_log`（只有 `applyChange` 才写状态日志）。
 *
 * ⚠️ 云端差异：`_.in(due)` 的数组长度受**单次命令体大小**限制，故按 100 一批切分，
 *    累加 `updated`（结果与一次性 UPDATE 等价）。
 */
async function markPlayed({ now = Date.now() } = {}) {
  const rows = await findAllPaged(C.SUBMIT, {
    type: 1,
    reviewStatus: S.REVIEW.APPROVED,
    scheduleStatus: S.SCHEDULE.APPROVED,
    playStatus: S.PLAY.NOT_PLAYED,
  });
  const due = [];
  rows.forEach((r) => {
    const t = instantOfValue(r.scheduledSlot);
    if (t !== null && now >= t) due.push(r.id);
  });
  if (!due.length) return { played: 0 };

  const patch = S.patchWithDerivedStatus({
    reviewStatus: S.REVIEW.APPROVED,
    scheduleStatus: S.SCHEDULE.APPROVED,
    playStatus: S.PLAY.PLAYED,
    playedAt: new Date(now),
  });
  let n = 0;
  const CHUNK = 100;
  for (let i = 0; i < due.length; i += CHUNK) {
    n += await updateWhere(C.SUBMIT, { id: _.in(due.slice(i, i + CHUNK)) }, patch);
  }
  if (n) console.log(`[songSchedule] 标记已播放 ${n} 条`);
  return { played: n };
}

/** 管理员手动标记某条为已播放 / 取消已播放 */
async function setPlayed(row, played, { now = Date.now(), operatorId = null } = {}) {
  return S.applyChange(row, {
    playStatus: played ? S.PLAY.PLAYED : S.PLAY.NOT_PLAYED,
    playedAt: played ? new Date(now) : null,
  }, { operatorId, operatorName: played ? 'SYSTEM' : 'ADMIN', reason: 'MANUAL' });
}

/* ------------------------------------------------------------------ *
 * ⑤ 人工调整（协议 §20）
 * ------------------------------------------------------------------ */
/**
 * 管理员手工把某条点歌放到某个时段（不可逆动作不会破坏历史链：照写 assignment_log）
 */
async function manualAssign(row, targetSlot, { now = Date.now(), operatorId = null, reason = ASSIGN_REASON.manual } = {}) {
  const values = await slotValuesOfWeek(weekStartOfValue(targetSlot).getTime());
  if (!values.includes(targetSlot)) {
    throw Object.assign(new Error('目标时段不属于任何一个可选播出周'), { code: 40001 });
  }
  const from = row.scheduledSlot || null;
  const r = await S.applyChange(row, {
    reviewStatus: S.REVIEW.APPROVED,
    scheduleStatus: S.SCHEDULE.APPROVED,
    scheduledSlot: targetSlot,
    assignedAt: new Date(now),
  }, { operatorId, operatorName: 'ADMIN', reason });
  await logAssignment(row.id, from, targetSlot, ASSIGN.MANUAL, reason, operatorId);
  return r;
}

/* ------------------------------------------------------------------ *
 * ⑥ 兜底 sweep（管理端手动触发 / 定时器 → 阶段 6 改触发器）
 * ------------------------------------------------------------------ */
/**
 * 全量兜底（幂等）：
 *   ① 对每个「还有活着的点歌」的周：跑第一轮排期 + 调剂
 *   ② 到锁定时刻的周 → 锁定（最后调度 + AUTO_REJECTED）
 *   ③ 播出时刻已过的 → 标记已播放
 *
 * ⚠️⚠️ 第 ② 步必须**独立于第 ① 步**扫一遍 `weekly_schedule`：
 *    如果只看「还有 UNASSIGNED/WAITING 的周」，那么「所有点歌早就排好了、
 *    一条候补都不剩」的周永远不会进入循环，也就永远锁不上 ——
 *    而周锁不上，`play_status` 与「排期已定稿」的展示就全都不对。
 *
 * ⚠️ 原实现用 `attributes: ['week_start_date']` 做投影，云端不支持字段投影 →
 *    `findAllPaged` 全字段返回。**但字段名必须改成驼峰 `weekStartDate`** ——
 *    写成 `week_start_date` 会得到 `undefined` → `msOfWeekStartDate` 返回 null
 *    → 那一周被静默跳过 → 永远锁不上，且不报任何错。
 */
async function sweep({ now = Date.now(), operatorId = null } = {}) {
  const result = { weeks: [], played: 0 };

  // ── 收集要处理的周 ──
  const weekMsSet = new Set();

  const alive = await findAllPaged(C.SUBMIT, {
    type: 1,
    scheduleStatus: _.in([S.SCHEDULE.UNASSIGNED, S.SCHEDULE.WAITING]),
  });
  alive.forEach((r) => {
    const ws = weekStartOfRow(r);
    if (ws) weekMsSet.add(ws.getTime());
  });

  // 已经建了周行、但还没锁定 / 取消的周（不管里面还有没有点歌）
  const openWeeks = await findAllPaged(C.WEEKLY, {
    status: _.in([WEEK_STATUS.DRAFT, WEEK_STATUS.APPLICATION, WEEK_STATUS.REVIEW, WEEK_STATUS.SCHEDULING]),
  });
  openWeeks.forEach((w) => {
    const ms = msOfWeekStartDate(w.weekStartDate);
    if (ms !== null) weekMsSet.add(ms);
  });

  for (const wsMs of [...weekMsSet].sort((a, b) => a - b)) {
    const week = await ensureWeek(wsMs, { now });
    const entry = { weekStartDate: week.weekStartDate, weekId: week.id };

    const lockAt = week.scheduleLockAt ? +new Date(week.scheduleLockAt) : 0;
    if (week.status === WEEK_STATUS.CANCELLED) {
      entry.skipped = 'CANCELLED';
    } else if (week.status === WEEK_STATUS.LOCKED) {
      entry.skipped = 'LOCKED';
    } else if (lockAt && now >= lockAt && Number(week.lockPaused) === 1) {
      // ⚠️ 已解锁的周：到点了也**不自动锁**，否则解锁后一眨眼又锁回去。
      // 仍然跑一遍排期（空位照补），只是不再走「锁定 + 自动驳回」那一步。
      entry.lockPaused = true;
      const r = await reconcile(wsMs, { now, operatorId });
      entry.assigned = r.assigned;
      entry.waiting = 0;
      entry.rescheduled = r.rescheduled;
      entry.rejected = r.rejected;
    } else if (lockAt && now >= lockAt) {
      const r = await lockWeek(wsMs, { now, operatorId });
      entry.locked = !r.already;
      entry.rejected = r.rejected;
    } else {
      const r = await reconcile(wsMs, { now, operatorId });
      entry.assigned = r.assigned;
      entry.waiting = 0;
      entry.promoted = 0;
      entry.rescheduled = r.rescheduled;
      entry.rejected = r.rejected;
    }
    result.weeks.push(entry);
  }

  result.played = (await markPlayed({ now })).played;
  return result;
}

/* ------------------------------------------------------------------ *
 * ⑦ 定时触发入口（阶段 6）
 * ------------------------------------------------------------------ */
/**
 * 「这一轮有没有活干」的**廉价预检** —— 定时器每分钟触发，空转必须极快返回。
 *
 * ⚠️⚠️ 为什么需要它：云函数免费额度是 **10 万 GBs/月**，
 *    `资源使用量 = 配置内存(GB) × 计费时长(s)`（最小粒度 100ms）。
 *    每分钟一次 = 43,200 次/月；若每次都跑满 3 秒（256MB）就是
 *    0.25 × 3 × 43200 ≈ **32,400 GBs（32% 额度）**，空转大半时间纯烧钱。
 *    加上这道闸门后，空转只需 3 次极轻查询 → 单次约 0.05 GBs（**2% 额度**）。
 *
 * ⚠️ 三次查询都是 `sweep()` 收集范围的**保守超集** —— 说「没活」时 `sweep()`
 *    必定返回 `{weeks: [], played: 0}`（不做任何写操作）。宁可多跑一次，不可漏跑。
 */
async function hasPendingWork(now = Date.now()) {
  // ① 有「还没锁定/取消」的周（哪怕里面一条点歌都没有）→ 可能要锁定
  const openWeeks = await count(C.WEEKLY, {
    status: _.in([WEEK_STATUS.DRAFT, WEEK_STATUS.APPLICATION, WEEK_STATUS.REVIEW, WEEK_STATUS.SCHEDULING]),
  });
  if (openWeeks) return true;

  // ② 有「还没排上」的点歌 → 可能要排期 / 调剂
  //    ⚠️ 这里**不能**加 `type: 1` —— 源 `sweep()` 收集周时用的条件也不带 type
  //       （征文 type=2 的 scheduleStatus 默认也是 UNASSIGNED），加了会漏周。
  const alive = await count(C.SUBMIT, { scheduleStatus: _.in([S.SCHEDULE.UNASSIGNED, S.SCHEDULE.WAITING]) });
  if (alive) return true;

  // ③ 有「播出日期已到、还没标记播放」的 → 可能要标记已播放
  //    时段值是 `YYYY-MM-DD 时段 时刻`，日期部分是**定长 10 字符的零填充**，
  //    所以「日期 ≤ 今天」等价于「整串 < 明天日期」：任何以今天日期开头的串
  //    在第 9 位就已经小于明天日期串了。
  //
  //    ⚠️⚠️ 曾经写成 `_.lte('<今天> 23:59')` —— **这是错的**：
  //    日期相同的串前 11 位全同，第 11 位开始比中文时段名 vs 数字，
  //    `'早'`(U+65E9) > `'2'`(0x32) → 判为「不小于」→ **当天播出的歌被判成没活**，
  //    要等**第二天**才被标记已播放（原 Express 是 60s tick、播完即标）。
  //    这种漂移不报错、只是晚一天，最容易被忽略，所以用「比明天」而不是「比今天末」。
  //    这是**保守**过滤：今天但时刻未到的也会被算进来 → 多跑一次，不会漏。
  const tomorrowDate = bj.ymd(bj.shifted(now + 86400000));
  const due = await count(C.SUBMIT, {
    type: 1,
    reviewStatus: S.REVIEW.APPROVED,
    scheduleStatus: S.SCHEDULE.APPROVED,
    playStatus: S.PLAY.NOT_PLAYED,
    scheduledSlot: _.lt(tomorrowDate),
  });
  if (due) return true;

  return false;
}

/**
 * 定时触发器入口（原 `songQueueService.startScheduler()` 的 60 秒 tick 的替代）。
 *
 * ⚠️ 与源实现的差异（**有意为之**）：
 *   ① 源用进程内 `setInterval` + `ticking` 标志防重入；云函数**无常驻进程**，
 *      改成平台的定时触发器（`config.json` 的 `triggers`），触发器只调本函数。
 *   ② 源有「启动即补跑」（`setTimeout(1s)`）；云函数没有「启动」这个时机，
 *      由触发器每分钟跑一次天然覆盖。
 *   ③ 源靠 `if (process.env.NODE_ENV === 'test') return null` 关掉定时器；
 *      云上不需要这个开关（触发器在平台侧配置，不在代码里）。
 *
 * ⚠️ 关于「冷启动导致同一分钟重复执行 / 多实例并发」：**不需要额外的幂等锁**。
 *    理由：`sweep()` 里所有改状态都经过 `applyChange` 的条件 UPDATE（真乐观锁），
 *    抢不到的那次影响 0 行、不计数也不写日志 —— 已由 `test-scheduling.js`
 *    的 D 段（幂等）与 U19–U21（sweep 连跑两次无变化）钉死。
 *    加一把不原子的「分钟锁」只会带来虚假的安全感。
 */
async function sweepTick({ now = Date.now(), operatorId = null } = {}) {
  try {
    if (!(await hasPendingWork(now))) {
      return { skipped: true, reason: 'NO_PENDING_WORK', weeks: 0, played: 0 };
    }
    const r = await sweep({ now, operatorId });
    if (r.weeks.length || r.played) {
      console.log(`[songSchedule] 定时兜底：涉及 ${r.weeks.length} 个周、标记已播放 ${r.played} 条`);
    }
    return { skipped: false, weeks: r.weeks.length, played: r.played, detail: r };
  } catch (e) {
    // ⚠️ 定时任务绝不能把异常抛出去（抛了会记成函数执行失败、污染告警）；
    //    下个周期自然重试（幂等）。
    console.warn(`[songSchedule] 兜底任务失败（下个周期重试）：${e.message}`);
    return { skipped: false, error: e.message, weeks: 0, played: 0 };
  }
}

/* ------------------------------------------------------------------ *
 * 候补读路径
 * ------------------------------------------------------------------ */
/** 候选池 / 候补队列快照（管理端与候补卡用） */
async function waitingSnapshot(weekStartMs, now = Date.now()) {
  const week = await ensureWeek(weekStartMs, { now });
  const allowCross = canCrossSlot(week, now);
  const values = await slotValuesOfWeek(weekStartMs);
  const rows = await findAllPaged(
    C.SUBMIT,
    {
      type: 1,
      reviewStatus: S.REVIEW.APPROVED,
      scheduleStatus: S.SCHEDULE.WAITING,
      wantBroadcastTime: _.in(values),
    },
    { orderBy: [['createTime', 'asc'], ['id', 'asc']] }
  );
  const indexOf = new Map(values.map((v, i) => [v, i]));
  const capacity = await getCapacity();
  const counters = await countSeatedBySlot(values);
  const free = values.filter((v) => (capacity > 0 ? (counters[v] || 0) < capacity : true));

  return {
    total: rows.length,
    items: rows.map((r, i) => ({
      id: r.id,
      openid: r.openid,
      songName: r.songName,
      singer: r.singer,
      wantBroadcastTime: r.wantBroadcastTime,
      allowReschedule: Number(r.allowReschedule) !== 0,
      submittedAt: r.createTime,
      pos: i + 1,
      // 点播未截止时即使「接受调剂」也去不了别处 —— 只能等首选格自己空出来
      canAccept: free.includes(r.wantBroadcastTime)
        ? 1
        : (Number(r.allowReschedule) !== 0 && allowCross ? free.length : 0),
    })),
    freeSlots: free,
    hasFree: free.length > 0,
    crossSlot: allowCross,
    capacity,
    indexTotal: indexOf.size,
  };
}

/** 某条 WAITING 的位次（同周、同排序键） */
async function waitingPosOf(row) {
  const ws = weekStartOfRow(row);
  if (!ws) return { pos: 1, ahead: 0, total: 1 };
  const values = await slotValuesOfWeek(ws.getTime());
  const rows = await findAllPaged(
    C.SUBMIT,
    {
      type: 1,
      reviewStatus: S.REVIEW.APPROVED,
      scheduleStatus: S.SCHEDULE.WAITING,
      wantBroadcastTime: _.in(values),
    },
    { orderBy: [['createTime', 'asc'], ['id', 'asc']] }
  );
  const i = rows.findIndex((r) => Number(r.id) === Number(row.id));
  const pos = i < 0 ? 1 : i + 1;
  return { pos, ahead: Math.max(0, pos - 1), total: rows.length };
}

/* ------------------------------------------------------------------ *
 * 阶段 5 完成
 * ------------------------------------------------------------------ */
/**
 * ✅ 排期算法 12 个函数**已全部移植完成**（2026-09-28）。
 *
 * 原先这里有一组「一调就抛清晰错误」的占位函数（`NOT_PORTED_YET`），
 * 现在已随阶段 5 收尾**全部拆除** —— 保留空壳只会变成误导。
 *
 * 阶段 6 待办（**不在本文件范围**）：把原 `songQueueService.startScheduler()`
 * 的 60 秒 `setInterval` 换成云开发的**定时触发器**（云函数无常驻进程），
 * 触发器只需调 `sweep()` 一处。
 */

module.exports = {
  // 常量
  DAYS_PER_WEEK,
  KV_LOCK_OFFSET,
  DEFAULT_LOCK_OFFSET_MINUTES,
  WEEK_STATUS,
  WEEK_STATUS_CN,
  ASSIGN,
  ASSIGN_REASON,
  ANCHOR_FROZEN_STATUS,
  weekDocId,
  // 时间与格子
  datePartOf,
  instantOfValue,
  weekStartOfValue,
  weekStartOfRow,
  slotValuesOfWeek,
  msOfWeekStartDate,
  // 容量 / 占位
  getCapacity,
  weekCapacity,
  seatedWhere,
  countSeated,
  countSeatedBySlot,
  isSeated,
  // 周
  getLockOffsetMinutes,
  anchorOf,
  deriveWeekStatus,
  refreshAnchors,
  ensureWeek,
  ensureWeekOfValue,
  weekView,
  canCrossSlot,
  // 候补读路径
  waitingSnapshot,
  waitingPosOf,
  // ── 排期算法（阶段 5 · 已全部落地）──
  logAssignment,
  // ── 按格审核 + 统筹补派（2026-11-14 新口径）──
  slotOccupancy,
  roomOf,
  approveInto,
  reconcile,
  initialAllocate,
  reschedule,
  runAllocators,
  afterRelease,
  lockWeek,
  unlockWeek,
  cancelWeek,
  markPlayed,
  setPlayed,
  manualAssign,
  sweep,
  hasPendingWork,
  sweepTick,
};
