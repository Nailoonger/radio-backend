<template>
  <div class="apply">
    <!-- ══════════ 申请期：压成一条，别占版面 ══════════ -->
    <div class="termbar">
      <label class="sw">
        <input type="checkbox" v-model="form.enabled" />
        <span class="trk"></span>
        <span>{{ form.enabled ? '已开启' : '未开启' }}</span>
      </label>
      <span class="tb-l">开始</span>
      <input type="datetime-local" v-model="form.start" class="tb-in" />
      <span class="tb-l">结束</span>
      <input type="datetime-local" v-model="form.end" class="tb-in" />
      <span class="pill" :class="windowState">{{ windowText }}</span>
      <span class="tb-note">{{ remainText }}</span>
      <span class="grow"></span>
      <span class="tb-note">到点入口自动收起，未审的转「已失效」</span>
      <button type="button" class="btn" :disabled="busy" @click="reload">撤销</button>
      <button type="button" class="btn btn-main" :disabled="busy" @click="save">保存</button>
    </div>

    <!-- ══════════ 申请表单：左边改，右边就是学生看到的样子 ══════════ -->
    <div class="designer">
      <div class="dcol">
        <div class="dc-head">
          <h3>申请表单</h3>
          <span class="dc-sum">{{ modeSummary }}</span>
          <span class="grow"></span>
          <button type="button" class="btn" :disabled="busy" @click="resetFields">还原默认</button>
          <button type="button" class="btn btn-main" :disabled="busy" @click="save">保存</button>
        </div>

        <div class="flist">
          <div
            v-for="(f, i) in cfg.fields" :key="f.k"
            class="qi" :class="{ on: openIdx === i }"
          >
            <div class="qi-head" @click="openIdx = openIdx === i ? -1 : i">
              <span class="qi-n">{{ i + 1 }}</span>
              <span class="qi-t">{{ f.label }}</span>
              <span class="qi-type">{{ TYPE_TXT[f.type] }}</span>
              <span class="qi-req" :class="f.mode">{{ MODE_TXT[f.mode] }}</span>
              <span v-if="isSys(f.k)" class="qi-sys">系统</span>
              <span v-if="f.type === 'number' && rangeText(f)" class="qi-type qi-range">{{ rangeText(f) }}</span>
              <span class="grow"></span>
              <span class="qi-chev">⌄</span>
            </div>

            <div v-if="openIdx === i" class="qi-body">
              <div class="ed">
                <div class="ed-r">
                  <label>标题</label>
                  <input v-model="f.label" class="ed-in" maxlength="12" />
                </div>
                <div class="ed-r">
                  <label>题型</label>
                  <select :value="f.type" class="ed-sel" @change="setType(f, $event.target.value)">
                    <option v-for="(txt, t) in TYPE_TXT" :key="t" :value="t">{{ txt }}</option>
                  </select>
                </div>
                <div class="ed-r">
                  <label>要求</label>
                  <div class="seg3">
                    <button
                      v-for="m in modesOf(f)" :key="m"
                      type="button" :class="{ on: f.mode === m, [m]: true }"
                      @click="f.mode = m"
                    >{{ MODE_TXT[m] }}</button>
                  </div>
                  <span v-if="isSys(f.k)" class="hint">系统问题只能必填或选填</span>
                </div>

                <div v-if="f.type === 'number'" class="ed-r">
                  <label>区间</label>
                  <div class="rng">
                    <input v-model="f.min" class="ed-num" inputmode="numeric" placeholder="不限" />
                    <span class="rng-t">~</span>
                    <input v-model="f.max" class="ed-num" inputmode="numeric" placeholder="不限" />
                    <span class="hint">{{ rangeText(f) ? '只能填 ' + rangeText(f) : '两头留空 = 不限' }}</span>
                  </div>
                </div>

                <div v-if="OPT_TYPES[f.type]" class="ed-r start">
                  <label>选项</label>
                  <div class="opts-edit">
                    <span v-for="(o, oi) in (f.opts || [])" :key="oi" class="oe">
                      <input v-model="f.opts[oi]" class="oe-in" maxlength="20" />
                      <button type="button" class="oe-x" title="删除这个选项" @click="f.opts.splice(oi, 1)">×</button>
                    </span>
                    <button type="button" class="oe-add" @click="addOpt(f)">+ 选项</button>
                  </div>
                </div>

                <div class="ed-r">
                  <label></label>
                  <button v-if="!isSys(f.k)" type="button" class="ed-del" @click="removeQ(i)">删除此问题</button>
                  <button v-else type="button" class="ed-del" disabled>系统问题 · 不可删除</button>
                  <span class="hint">{{ isSys(f.k) ? '建账号与对名册就靠这五项' : '删掉就不收这项了，学生看不到' }}</span>
                </div>
              </div>
            </div>
          </div>

          <div v-if="!cfg.fields.length" class="empty">加载中…</div>
        </div>

        <div class="dc-foot">
          <button type="button" class="btn" :disabled="cfg.fields.length >= 16" @click="addQ">+ 添加问题</button>
          <span class="hint">
            标「系统」的五项建账号要用，删不掉、也设不成不收集；往下自己加的问题随便改随便删。
          </span>
        </div>
      </div>

      <aside class="pcol">
        <div class="pcol-h">学生看到的样子</div>
        <div class="pphone">
          <div class="pph-nav">填写申请信息</div>
          <div class="pph-body">
            <div v-for="f in shownFields" :key="f.k" class="pv-f">
              <div class="pv-l">
                {{ f.label }}<i v-if="f.mode === 'req'">*</i><em v-else>选填</em>
              </div>
              <select v-if="f.type === 'select'" class="pv-in" disabled>
                <option>{{ (f.opts || [])[0] }}</option>
              </select>
              <div v-else-if="f.type === 'radio' || f.type === 'checkbox'" class="pv-opts">
                <div v-for="o in (f.opts || [])" :key="o" class="pv-opt">
                  <i :class="f.type === 'radio' ? 'rd' : 'sq'"></i>{{ o }}
                </div>
              </div>
              <input v-else class="pv-in" disabled :placeholder="f.type === 'number' ? (rangeText(f) || '数字') : '请填写'" />
            </div>
            <div class="pv-btn">提交申请</div>
          </div>
        </div>
        <div class="pcol-f">改一个字，右边立刻变 —— 这就是小程序那张表</div>
      </aside>
    </div>

    <!-- ══════════ 本期申请列表 ══════════ -->
    <div class="tbar">
      <button
        v-for="c in CHIPS" :key="c.v"
        type="button" class="chip" :class="{ on: filter === c.v }"
        @click="filter = c.v"
      >{{ c.t }} <b>{{ c.v === 'all' ? counts.all : (counts[c.v] || 0) }}</b></button>
      <div class="grow"></div>
      <div class="tsearch">
        <input v-model="keyword" placeholder="姓名 / 验证码 / 班级" spellcheck="false" />
      </div>
    </div>

    <div class="tbcard">
      <div class="tbwrap">
      <table class="tb">
        <colgroup>
          <col style="width:42px" /><col style="width:100px" /><col style="width:140px" />
          <col style="width:128px" /><col style="width:76px" /><col style="width:110px" />
          <col style="width:82px" /><col />
        </colgroup>
        <thead>
          <tr>
            <th class="c">
              <button type="button" class="cb" :class="{ on: allOnPage }" @click="toggleAll"></button>
            </th>
            <th>姓名</th><th>届 · 班 · 号</th><th>学号</th>
            <th class="c">验证码</th><th>提交时间</th><th class="c">状态</th><th class="r">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in rows" :key="r.id" :class="{ sel: selected.has(r.id) }">
            <td class="c">
              <button type="button" class="cb" :class="{ on: selected.has(r.id) }" @click="toggleSel(r.id)"></button>
            </td>
            <td class="b">{{ r.name }}</td>
            <td>{{ r.grade }} 年 · {{ r.cls }} · {{ r.seat || '—' }}</td>
            <td class="mono">
              {{ r.sid || '—' }}
              <i v-if="r.sidMismatch" class="mm" title="与「入学年份+班级+序号」推导出的学号不一致，建号按推导值">≠</i>
            </td>
            <td class="c mono">{{ r.code }}</td>
            <td class="mono">{{ fmt(r.createdAt) }}</td>
            <td class="c"><span class="tag" :class="r.status">{{ STATUS_TXT[r.status] }}</span></td>
            <td class="r">
              <template v-if="r.status === 'pending'">
                <button type="button" class="mini" :disabled="busy" @click="one(r, 'pass')">通过</button>
                <button type="button" class="mini mini-danger" :disabled="busy" @click="one(r, 'reject')">拒绝</button>
              </template>
              <span v-else class="muted">{{ r.username || '—' }}</span>
            </td>
          </tr>
        </tbody>
      </table>

      <div v-if="!rows.length" class="empty">{{ loading ? '正在读取…' : '这一栏还没有人' }}</div>
      </div>

      <div class="bulk" :class="{ on: selected.size }">
        <span class="cnt">已选 <b>{{ selected.size }}</b> 条</span>
        <span class="grow"></span>
        <button type="button" class="mini" @click="selected.clear()">取消选择</button>
        <button type="button" class="btn btn-danger" :disabled="busy" @click="bulk('reject')">批量拒绝</button>
        <button type="button" class="btn btn-main" :disabled="busy" @click="bulk('pass')">批量通过</button>
      </div>

      <div class="tb-foot">
        通过 = 立即建账号（登录名 = 入学年份 + 班级号 + 班内序号，初始密码 user + 学号，首登强制改密）；
        拒绝 = 一次点击即生效，不填理由。左边列是固定的快照位，不会因为表单加了问题就长出新列。
      </div>
    </div>
  </div>
</template>

<script setup>
/**
 * 账号申请（学生账号页里的第二个分段）
 *
 * 三块：申请期（一条状态带）→ 申请表单设计器（左改右看）→ 本期申请列表（批量通过/拒绝）
 *
 * ⚠️ 保存是「整份配置一起存」：申请期和表单都在同一个配置文档里，
 *    点哪边的保存都发同一份 payload —— 否则会出现「改了表单点申请期的保存，
 *    表单改动被静默丢掉」这种最难解释的问题。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { getConfig, saveConfig, listApplications, reviewApplications } from '@/api/accountApply';

const TYPE_TXT = { text: '单行文本', number: '数字', select: '下拉', radio: '单选', checkbox: '多选' };
const OPT_TYPES = { select: 1, radio: 1, checkbox: 1 };
const MODE_TXT = { req: '必填', opt: '选填', off: '不收集' };
const STATUS_TXT = { pending: '待审核', pass: '已通过', reject: '已拒绝', expired: '已失效' };
const SYS = ['name', 'grade', 'cls', 'seat', 'sid'];
const CHIPS = [{ v: 'pending', t: '待审核' }, { v: 'pass', t: '已通过' }, { v: 'reject', t: '已拒绝' }, { v: 'all', t: '全部' }];

/** 待审核条数上报给外层（页面分段上的小徽标），外层就不再重复请求一次 */
const emit = defineEmits(['counts']);

const DEFAULT_FIELDS = () => ([
  { k: 'name', label: '姓名', type: 'text', mode: 'req', opts: [] },
  { k: 'grade', label: '入学年份', type: 'select', mode: 'req', opts: ['2026', '2025', '2024'] },
  { k: 'cls', label: '班级', type: 'select', mode: 'req', opts: ['1 班', '2 班', '3 班', '4 班', '5 班', '6 班', '7 班', '8 班'] },
  { k: 'seat', label: '班内序号', type: 'number', mode: 'req', opts: [], min: 1, max: 60 },
  { k: 'sid', label: '学号', type: 'text', mode: 'opt', opts: [] },
  { k: 'x1', label: '是否住宿', type: 'radio', mode: 'opt', opts: ['走读', '住宿'] },
  { k: 'x2', label: '联系方式', type: 'text', mode: 'off', opts: [] },
]);

const cfg = reactive({ enabled: false, opensAt: '', closesAt: '', fields: [], version: 1, windowState: 'off', termKey: '' });
const form = reactive({ enabled: false, start: '', end: '' });
const rows = ref([]);
const counts = reactive({ pending: 0, pass: 0, reject: 0, all: 0 });
const filter = ref('pending');
const keyword = ref('');
const selected = reactive(new Set());
const openIdx = ref(-1);
const busy = ref(false);
const loading = ref(true);
let seqNo = 3;

const isSys = (k) => SYS.indexOf(k) >= 0;
const modesOf = (f) => (isSys(f.k) ? ['req', 'opt'] : ['req', 'opt', 'off']);

const shownFields = computed(() => cfg.fields.filter((f) => f.mode !== 'off'));
const modeSummary = computed(() => {
  const c = { req: 0, opt: 0, off: 0 };
  cfg.fields.forEach((f) => { c[f.mode] = (c[f.mode] || 0) + 1; });
  return `${c.req} 必填 · ${c.opt} 选填 · ${c.off} 不收集`;
});
const windowState = computed(() => {
  if (!form.enabled) return 'off';
  const s = Date.parse(form.start);
  const e = Date.parse(form.end);
  const now = Date.now();
  if (!Number.isFinite(s) || !Number.isFinite(e)) return 'off';
  if (now < s) return 'soon';
  return now < e ? 'live' : 'done';
});
const windowText = computed(() => ({ off: '未开启', soon: '未开始', live: '进行中', done: '已结束' })[windowState.value]);
const remainText = computed(() => {
  if (windowState.value !== 'live') return '';
  const left = Date.parse(form.end) - Date.now();
  if (left <= 0) return '';
  const d = Math.floor(left / 86400000);
  return d >= 1 ? `剩余 ${d} 天` : `剩余 ${Math.max(1, Math.round(left / 3600000))} 小时`;
});
const allOnPage = computed(() => rows.value.length > 0 && rows.value.every((r) => selected.has(r.id)));

function rangeText(f) {
  const hasMin = f.min !== '' && f.min !== null && f.min !== undefined;
  const hasMax = f.max !== '' && f.max !== null && f.max !== undefined;
  if (hasMin && hasMax) return `${f.min} ~ ${f.max}`;
  if (hasMin) return `≥ ${f.min}`;
  if (hasMax) return `≤ ${f.max}`;
  return '';
}
function fmt(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (n) => (n < 10 ? `0${n}` : `${n}`);
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** ISO → datetime-local 的本地串（不能用 toISOString，那是 UTC） */
function localInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => (n < 10 ? `0${n}` : `${n}`);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function setType(f, t) {
  f.type = t;
  if (OPT_TYPES[t] && !(f.opts || []).length) f.opts = ['选项1', '选项2'];
  if (t !== 'number') { f.min = null; f.max = null; }
}
function addOpt(f) {
  f.opts = f.opts || [];
  if (f.opts.length >= 20) { ElMessage.warning('选项最多 20 个'); return; }
  f.opts.push(`选项${f.opts.length + 1}`);
}
function addQ() {
  if (cfg.fields.length >= 16) { ElMessage.warning('问题最多 16 个'); return; }
  cfg.fields.push({ k: `x${seqNo++}`, label: '新问题', type: 'text', mode: 'opt', opts: [] });
  openIdx.value = cfg.fields.length - 1;
}
function removeQ(i) {
  const f = cfg.fields[i];
  if (isSys(f.k)) return;
  cfg.fields.splice(i, 1);
  openIdx.value = -1;
}
function resetFields() {
  cfg.fields = DEFAULT_FIELDS();
  openIdx.value = -1;
  ElMessage.success('已还原默认表单（还要点保存才生效）');
}

/* ── 读写 ── */
function hydrate(data) {
  cfg.enabled = !!data.enabled;
  cfg.opensAt = data.opensAt || '';
  cfg.closesAt = data.closesAt || '';
  cfg.version = data.version || 1;
  cfg.windowState = data.windowState || 'off';
  cfg.termKey = data.termKey || '';
  cfg.fields = (data.fields || []).map((f) => ({
    k: f.k, label: f.label, type: f.type, mode: f.mode,
    opts: (f.opts || []).slice(),
    min: f.min === undefined || f.min === null ? '' : f.min,
    max: f.max === undefined || f.max === null ? '' : f.max,
  }));
  form.enabled = cfg.enabled;
  form.start = localInput(cfg.opensAt);
  form.end = localInput(cfg.closesAt);
  const max = Math.max(3, ...cfg.fields.map((f) => {
    const m = /^x(\d+)$/.exec(f.k);
    return m ? Number(m[1]) + 1 : 0;
  }));
  seqNo = max;
}

async function reload() {
  loading.value = true;
  try {
    hydrate(await getConfig());
    await loadList();
  } catch (e) {
    ElMessage.error(e.message || '读取申请配置失败');
  } finally {
    loading.value = false;
  }
}

async function loadList() {
  try {
    const data = await listApplications({ status: filter.value, keyword: keyword.value.trim() });
    rows.value = data.list || [];
    counts.pending = data.counts.pending || 0;
    counts.pass = data.counts.pass || 0;
    counts.reject = data.counts.reject || 0;
    counts.all = data.counts.all || 0;
    emit('counts', counts.pending);
    rows.value.forEach((r) => { if (r.status !== 'pending') selected.delete(r.id); });
  } catch (e) {
    ElMessage.error(e.message || '读取申请列表失败');
  }
}

function payload() {
  const toIso = (v) => {
    const t = Date.parse(v);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  };
  return {
    enabled: form.enabled,
    opensAt: toIso(form.start),
    closesAt: toIso(form.end),
    version: cfg.version,
    fields: cfg.fields.map((f) => ({
      k: f.k, label: f.label, type: f.type, mode: f.mode,
      opts: OPT_TYPES[f.type] ? (f.opts || []) : [],
      min: f.type === 'number' && f.min !== '' ? Number(f.min) : null,
      max: f.type === 'number' && f.max !== '' ? Number(f.max) : null,
    })),
  };
}

async function save() {
  if (busy.value) return;
  if (!form.start || !form.end) { ElMessage.warning('先把起止时间填上'); return; }
  if (Date.parse(form.start) >= Date.parse(form.end)) { ElMessage.warning('开始时间必须早于结束时间'); return; }
  if (cfg.fields.some((f) => !String(f.label || '').trim())) { ElMessage.warning('有问题标题空着'); return; }
  if (cfg.fields.some((f) => OPT_TYPES[f.type] && (f.opts || []).filter((o) => String(o).trim()).length < 2)) {
    ElMessage.warning('选择题至少要 2 个选项'); return;
  }
  busy.value = true;
  try {
    hydrate(await saveConfig(payload()));
    ElMessage.success('已保存');
    await loadList();
  } catch (e) {
    ElMessage.error(e.message || '保存失败');
  } finally {
    busy.value = false;
  }
}

/* ── 列表操作 ── */
function toggleSel(id) {
  if (selected.has(id)) selected.delete(id); else selected.add(id);
}
function toggleAll() {
  if (allOnPage.value) rows.value.forEach((r) => selected.delete(r.id));
  else rows.value.forEach((r) => { if (r.status === 'pending') selected.add(r.id); });
}
async function doReview(ids, action) {
  busy.value = true;
  try {
    const r = await reviewApplications({ ids, action });
    const skipped = (r.skipped || []).length;
    ElMessage.success(
      `${action === 'pass' ? '已通过' : '已拒绝'} ${action === 'pass' ? r.pass : r.reject} 条`
      + (skipped ? `，${skipped} 条跳过` : ''),
    );
    if (skipped) {
      const text = (r.skipped || []).map((s) => `${s.name || '（无名）'}：${s.reason}`).join('；');
      ElMessage.warning({ message: text, duration: 6000 });
    }
    selected.clear();
    await loadList();
  } catch (e) {
    ElMessage.error(e.message || '处理失败');
  } finally {
    busy.value = false;
  }
}
async function one(row, action) {
  const tip = action === 'pass'
    ? `通过「${row.name}」？会立刻建账号，登录名 ${row.grade}${String(row.cls).replace(/\D/g, '')}${row.seat}。`
    : `拒绝「${row.name}」？拒绝不需要理由，且不能撤回。`;
  try {
    await ElMessageBox.confirm(tip, action === 'pass' ? '通过申请' : '拒绝申请', {
      confirmButtonText: action === 'pass' ? '通过' : '拒绝',
      cancelButtonText: '取消',
      type: 'warning',
    });
  } catch (e) { return; }
  await doReview([row.id], action);
}
async function bulk(action) {
  if (!selected.size) return;
  const ids = Array.from(selected);
  try {
    await ElMessageBox.confirm(
      `对选中的 ${ids.length} 条执行「${action === 'pass' ? '通过' : '拒绝'}」？`,
      action === 'pass' ? '批量通过' : '批量拒绝',
      { confirmButtonText: '确定', cancelButtonText: '取消', type: 'warning' },
    );
  } catch (e) { return; }
  await doReview(ids, action);
}

watch(filter, loadList);
let kwTimer = null;
watch(keyword, () => {
  clearTimeout(kwTimer);
  kwTimer = setTimeout(loadList, 260);
});
onMounted(reload);
</script>

<style scoped>
.apply { display: flex; flex-direction: column; gap: 14px; min-height: 0; flex: 1; }

/* 申请期一条 */
.termbar { display: flex; align-items: center; gap: 10px; padding: 10px 14px; background: var(--canvas);
  border: 1px solid var(--hairline); border-radius: var(--r-card); font-size: var(--fs-sm); color: var(--ink-2); }
.tb-l { color: var(--muted); }
.tb-in { height: 30px; padding: 0 8px; border: 1px solid var(--hairline); border-radius: 8px;
  font: inherit; font-size: var(--fs-sm); color: var(--ink); background: var(--canvas); }
.tb-in:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--acc-bg); }
.tb-note { font-size: var(--fs-xs); color: var(--muted); }
.grow { flex: 1; }
.sw { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; }
.sw input { position: absolute; opacity: 0; pointer-events: none; }
.sw .trk { width: 34px; height: 19px; flex: 0 0 34px; border-radius: 999px; background: var(--soft);
  position: relative; transition: .16s var(--ease); }
.sw .trk::after { content: ""; position: absolute; top: 2px; left: 2px; width: 15px; height: 15px;
  border-radius: 50%; background: #fff; transition: .16s var(--ease); }
.sw input:checked + .trk { background: var(--accent); }
.sw input:checked + .trk::after { transform: translateX(15px); }
.pill { font-size: var(--fs-xs); padding: 2px 9px; border-radius: 999px; background: var(--parchment); color: var(--muted-2); }
.pill.live { background: var(--green-bg); color: var(--green-fg); }
.pill.soon { background: var(--acc-bg); color: var(--accent); }
.pill.done, .pill.off { background: var(--parchment); color: var(--muted-2); }

.btn { height: 30px; padding: 0 13px; border: 1px solid var(--hairline); border-radius: 8px;
  background: var(--canvas); color: var(--ink-2); font: inherit; font-size: var(--fs-sm); cursor: pointer; }
.btn:hover { border-color: var(--soft); }
.btn:disabled { color: var(--soft); cursor: default; }
.btn-main { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn-main:hover { background: var(--accent-deep, #0052a3); border-color: var(--accent-deep, #0052a3); }
.btn-main:disabled { background: var(--soft); border-color: var(--soft); color: #fff; }
.btn-danger { background: var(--canvas); border-color: var(--red-fg); color: var(--red-fg); }
.btn-danger:hover { background: var(--red-bg); }

/* 设计器 */
.designer { display: grid; grid-template-columns: minmax(0, 1fr) 344px; gap: 14px; align-items: start; }
.dcol { background: var(--canvas); border: 1px solid var(--hairline); border-radius: var(--r-card); overflow: hidden; }
.dc-head { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--divider); }
.dc-head h3 { margin: 0; font-size: var(--fs-lg); font-weight: 650; letter-spacing: var(--ls-tight-sm); }
.dc-sum { font-size: var(--fs-xs); color: var(--muted); }
.flist { padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
.qi { border: 1px solid var(--hairline); border-radius: 12px; background: var(--canvas); }
.qi.on { border-color: var(--accent); box-shadow: 0 0 0 3px var(--acc-bg); }
.qi-head { display: flex; align-items: center; gap: 8px; padding: 9px 11px; cursor: pointer; }
.qi-n { width: 18px; font-size: var(--fs-xs); color: var(--soft); font-variant-numeric: tabular-nums; }
.qi-t { font-size: var(--fs-md); font-weight: 600; color: var(--ink); }
.qi-type { font-size: var(--fs-xs); color: var(--muted-2); background: var(--parchment); padding: 1px 7px; border-radius: 4px; }
.qi-range { color: var(--muted-2); }
.qi-req { font-size: var(--fs-xs); padding: 1px 7px; border-radius: 4px; }
.qi-req.req { color: var(--accent); background: var(--acc-bg); }
.qi-req.opt { color: var(--muted-2); background: #ebebee; }
.qi-req.off { color: var(--soft); border: 1px dashed var(--hairline); }
.qi-sys { font-size: var(--fs-2xs); color: var(--soft); background: var(--parchment); padding: 1px 6px; border-radius: 4px; }
.qi-chev { color: var(--soft); font-size: 13px; }
.qi-body { border-top: 1px solid var(--divider); padding: 10px 12px 12px; background: #fcfcfd; }
.ed { display: flex; flex-direction: column; gap: 8px; }
.ed-r { display: flex; align-items: center; gap: 10px; }
.ed-r.start { align-items: flex-start; }
.ed-r > label { width: 44px; flex: 0 0 44px; font-size: var(--fs-sm); color: var(--muted); }
.ed-in { height: 28px; flex: 1; min-width: 0; border: 1px solid var(--hairline); border-radius: 6px;
  padding: 0 8px; font: inherit; font-size: var(--fs-sm); color: var(--ink); background: var(--canvas); }
.ed-in:focus, .ed-num:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--acc-bg); }
.ed-sel { height: 28px; border: 1px solid var(--hairline); border-radius: 6px; background: var(--canvas);
  font: inherit; font-size: var(--fs-sm); color: var(--ink-2); padding: 0 4px; }
.seg3 { display: inline-flex; gap: 2px; padding: 2px; background: var(--parchment); border-radius: 999px; }
.seg3 button { height: 26px; padding: 0 11px; font-size: var(--fs-xs); border: 0; border-radius: 999px;
  background: none; color: var(--muted); cursor: pointer; font-family: inherit; }
.seg3 button:hover { color: var(--ink); }
.seg3 button.on { background: var(--canvas); font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,.06); color: var(--ink); }
.seg3 button.on.req { color: var(--accent); }
.seg3 button.on.off { color: var(--muted-2); }
.rng { display: flex; align-items: center; gap: 6px; flex: 1; }
.ed-num { height: 28px; width: 64px; border: 1px solid var(--hairline); border-radius: 6px; padding: 0 8px;
  font: inherit; font-size: var(--fs-sm); color: var(--ink); background: var(--canvas); text-align: center; }
.ed-num::placeholder { color: var(--soft); }
.rng-t { font-size: var(--fs-sm); color: var(--soft); }
.hint { font-size: var(--fs-xs); color: var(--muted-2); }
.opts-edit { display: flex; flex-wrap: wrap; gap: 6px; flex: 1; }
.oe { display: inline-flex; align-items: center; background: var(--canvas); border: 1px solid var(--hairline);
  border-radius: 6px; padding: 0 2px 0 8px; }
.oe-in { height: 26px; border: 0; background: none; font: inherit; font-size: var(--fs-sm); color: var(--ink); width: 76px; }
.oe-in:focus { outline: none; }
.oe-x { border: 0; background: none; color: var(--muted); cursor: pointer; font-size: 13px; padding: 0 5px; line-height: 1; }
.oe-x:hover { color: var(--red-fg); }
.oe-add { height: 28px; padding: 0 10px; border: 1px dashed var(--hairline); border-radius: 6px; background: none;
  font-size: var(--fs-sm); color: var(--muted); cursor: pointer; font-family: inherit; }
.oe-add:hover { border-color: var(--accent); color: var(--accent); }
.ed-del { height: 26px; padding: 0 9px; border: 1px solid var(--hairline); border-radius: 6px; background: var(--canvas);
  font-size: var(--fs-sm); color: var(--red-fg); cursor: pointer; font-family: inherit; }
.ed-del:disabled { color: var(--soft); cursor: default; }
.dc-foot { display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-top: 1px solid var(--divider); }
.empty { padding: 22px; text-align: center; color: var(--muted); font-size: var(--fs-sm); }

/* 手机预览 */
.pcol { position: sticky; top: 8px; }
.pcol-h { font-size: var(--fs-2xs); color: var(--muted); letter-spacing: .06em; margin-bottom: 7px; font-weight: 600; }
.pphone { background: var(--canvas); border: 1px solid var(--hairline); border-radius: 20px; overflow: hidden;
  box-shadow: 0 10px 26px rgba(0,0,0,.06); }
.pph-nav { height: 38px; display: flex; align-items: center; justify-content: center;
  font-size: var(--fs-md); font-weight: 600; border-bottom: 1px solid var(--divider); }
.pph-body { padding: 12px 14px 16px; max-height: 556px; overflow: auto; }
.pcol-f { font-size: var(--fs-xs); color: var(--muted); margin-top: 8px; text-align: center; line-height: 1.6; }
.pv-f { margin-bottom: 11px; }
.pv-l { font-size: var(--fs-sm); color: var(--ink-2); margin-bottom: 5px; }
.pv-l i { color: var(--red-fg); font-style: normal; margin-left: 2px; }
.pv-l em { font-style: normal; font-size: 10px; color: var(--muted-2); background: #ebebee;
  padding: 1px 5px; border-radius: 4px; margin-left: 6px; }
.pv-in { height: 36px; border: 1px solid var(--hairline); border-radius: 9px; padding: 0 10px; width: 100%;
  font-size: var(--fs-sm); color: var(--soft); background: var(--canvas); font-family: inherit; }
.pv-opts { display: flex; flex-direction: column; gap: 7px; padding: 2px 0; }
.pv-opt { font-size: var(--fs-sm); color: var(--muted-2); display: flex; align-items: center; gap: 7px; }
.pv-opt .rd { width: 14px; height: 14px; border: 1px solid var(--soft); border-radius: 50%; }
.pv-opt .sq { width: 14px; height: 14px; border: 1px solid var(--soft); border-radius: 3px; }
.pv-btn { margin-top: 14px; height: 42px; border-radius: 999px; background: var(--accent); color: #fff;
  display: flex; align-items: center; justify-content: center; font-size: var(--fs-lg); font-weight: 600; }

/* 列表 */
.tbar { display: flex; align-items: center; gap: 8px; }
.chip { height: 30px; padding: 0 13px; border: 1px solid var(--hairline); border-radius: 999px;
  background: var(--canvas); color: var(--ink-2); font: inherit; font-size: var(--fs-sm); cursor: pointer; }
.chip b { font-weight: 600; color: var(--muted); margin-left: 4px; }
.chip.on { border-color: var(--ink); color: var(--ink); font-weight: 600; }
.chip.on b { color: var(--ink); }
.tsearch input { height: 30px; width: 210px; padding: 0 10px; border: 1px solid var(--hairline);
  border-radius: 999px; font: inherit; font-size: var(--fs-sm); background: var(--canvas); }
.tsearch input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--acc-bg); }

.tbcard { background: var(--canvas); border: 1px solid var(--hairline); border-radius: var(--r-card);
  overflow: hidden; flex: 1 1 auto; display: flex; flex-direction: column; min-height: 220px; }
/* 名单长了在卡里滚，页面不跟着无限变长（后台列表的习惯） */
.tbwrap { flex: 1 1 auto; overflow: auto; min-height: 0; }
.tb { width: 100%; border-collapse: collapse; table-layout: fixed; }
.tb th { text-align: left; font-size: var(--fs-xs); color: var(--muted); font-weight: 500;
  padding: 10px 12px; border-bottom: 1px solid var(--divider); }
.tb th.c, .tb td.c { text-align: center; }
.tb th.r, .tb td.r { text-align: right; }
.tb td { padding: 11px 12px; border-bottom: 1px solid var(--divider); font-size: var(--fs-sm); color: var(--ink-2); }
.tb tr:last-child td { border-bottom: 0; }
.tb tr.sel td { background: #fafcff; }
.tb td.b { font-weight: 600; color: var(--ink); }
.mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.mm { color: var(--red-fg); font-style: normal; margin-left: 3px; cursor: help; }
.muted { color: var(--muted); }
.cb { width: 15px; height: 15px; border: 1px solid var(--soft); border-radius: 4px; background: var(--canvas); cursor: pointer; }
.cb.on { background: var(--accent); border-color: var(--accent); }
.mini { height: 26px; padding: 0 9px; margin-left: 6px; border: 1px solid var(--hairline); border-radius: 6px;
  background: var(--canvas); font: inherit; font-size: var(--fs-xs); color: var(--ink-2); cursor: pointer; }
.mini:hover { border-color: var(--accent); color: var(--accent); }
.mini-danger:hover { border-color: var(--red-fg); color: var(--red-fg); }
.tag { font-size: var(--fs-xs); padding: 2px 8px; border-radius: 999px; }
.tag.pending { color: var(--accent); background: var(--acc-bg); }
.tag.pass { color: var(--green-fg); background: var(--green-bg); }
.tag.reject { color: var(--red-fg); background: var(--red-bg); }
.tag.expired { color: var(--muted-2); background: var(--parchment); }
.bulk { display: none; align-items: center; gap: 8px; padding: 10px 14px; background: var(--acc-bg); }
.bulk.on { display: flex; }
.bulk .cnt { font-size: var(--fs-sm); color: var(--ink-2); }
.tb-foot { padding: 10px 14px; font-size: var(--fs-xs); color: var(--muted); border-top: 1px solid var(--divider); line-height: 1.6; }
</style>
