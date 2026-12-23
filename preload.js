// Electron preload 默认以 CommonJS 脚本执行（即使项目是 type=module）。
const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  try {
    const argvRole = process.argv.includes('--ims-window=ui')
      ? 'ui'
      : process.argv.includes('--ims-window=automation')
        ? 'automation'
        : 'unknown';

    const href = String(window.location?.href ?? '').toLowerCase();
    const urlRole = href.includes('index.html')
      ? 'ui'
      : href.includes('automation.html')
        ? 'automation'
        : 'unknown';

    const role = argvRole !== 'unknown' ? argvRole : urlRole;

    if (role === 'automation') {
      window.name = 'IMS_AUTOMATION';
    } else if (role === 'ui') {
      window.name = 'IMS_UI';
    }

    const byId = (id) => document.getElementById(id);
    const pad2 = (n) => String(n).padStart(2, '0');
    const formatTime = (ts) => {
      const d = new Date(ts);
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    };

    for (const type of ['chrome', 'node', 'electron']) {
      const el = byId(`${type}-version`);
      if (el) el.textContent = String(process.versions[type]);
    }

    // automation 窗口不需要 UI 注入
    if (role !== 'ui') return;

    try {
      ipcRenderer.send('ims:log', `UI Preload Ready. Role=${role}, Href=${href}`);
      ipcRenderer.send('ims:ui:ready');
    } catch (e) {
      console.error('Failed to send ims:ui:ready', e);
    }

    // 缓存全部 DOM 引用，避免每次 render 重复执行 document.getElementById
    const ui = {
      dot: byId('ui-dot'),
      concurrency: byId('ui-concurrency'),
      group: byId('ui-group'),
      progress: byId('ui-progress'),
      bar: byId('ui-bar'),
      done: byId('ui-done'),
      skip: byId('ui-skip'),
      err: byId('ui-err'),
      last: byId('ui-last'),
      workers: byId('ui-workers'),
      log: byId('ui-log'),
      groups: byId('ui-groups'),
      pauseBtn: byId('ui-pause'),
      resumeBtn: byId('ui-resume'),
      stopBtn: byId('ui-stop'),
      stateLabel: byId('ui-state'),
    };

    const state = {
      groupTitle: '-',
      total: 0,
      done: 0,
      skip: 0,
      err: 0,
      concurrency: 1,
      lastTs: Date.now(),
      workers: new Map(),
      logs: [],
      groups: [],
    };

    // 复用每个 Worker 的 <tr> 节点，原地更新单元格文本，消除全表 innerHTML 重建
    const workerRowMap = new Map();

    // 使用 requestAnimationFrame 合并高频 IPC 更新，每帧最多触发一次 DOM 写入与排版
    let rafId = 0;
    let metricsDirty = true;
    let workersDirty = true;
    let logsDirty = false;
    let groupsDirty = false;
    let workersReset = false;

    const scheduleRender = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(flushRender);
    };

    const pushLog = (line) => {
      state.logs.push(line);
      if (state.logs.length > 200) {
        state.logs.splice(0, state.logs.length - 200);
      }
      logsDirty = true;
    };

    const renderWorkers = () => {
      if (!ui.workers) return;

      if (workersReset) {
        ui.workers.textContent = '';
        workerRowMap.clear();
        workersReset = false;
      }

      const keys = [...state.workers.keys()].sort();
      let fragment = null;

      for (const k of keys) {
        const w = state.workers.get(k);
        const idx = w?.index != null && w?.total != null ? `${w.index}/${w.total}` : '-';
        const name = w?.task ?? '-';

        let entry = workerRowMap.get(k);
        if (!entry) {
          const tr = document.createElement('tr');
          const tdKey = document.createElement('td');
          const tdIdx = document.createElement('td');
          const tdTask = document.createElement('td');
          tdKey.textContent = k;
          tr.append(tdKey, tdIdx, tdTask);
          entry = { tr, tdIdx, tdTask };
          workerRowMap.set(k, entry);
          if (!fragment) fragment = document.createDocumentFragment();
          fragment.appendChild(tr);
        }

        if (entry.tdIdx.textContent !== idx) entry.tdIdx.textContent = idx;
        if (entry.tdTask.textContent !== name) entry.tdTask.textContent = name;
        const idle = name === '-';
        if (entry.tr.classList.contains('idle') !== idle) entry.tr.classList.toggle('idle', idle);
      }

      if (fragment) {
        ui.workers.appendChild(fragment);
      }
    };

    const renderGroups = () => {
      if (!ui.groups) return;
      if (!state.groups.length) {
        ui.groups.textContent = '';
        return;
      }
      const frag = document.createDocumentFragment();
      for (const g of state.groups) {
        const active = g.title === state.groupTitle;
        const row = document.createElement('div');
        row.className = g.selected ? 'group-row' : 'group-row pending';
        if (active) row.classList.add('active');

        const head = document.createElement('div');
        head.className = 'group-head';
        const name = document.createElement('span');
        name.textContent = g.title;
        const val = document.createElement('b');
        val.textContent = g.percent ?? '?';
        head.append(name, val);

        const bar = document.createElement('div');
        bar.className = 'group-bar';
        const fill = document.createElement('i');
        const num = Number(String(g.percent ?? '').replace(/[^\d.]/g, ''));
        fill.style.width = `${Number.isFinite(num) ? Math.min(100, num) : 0}%`;
        bar.append(fill);

        row.append(head, bar);
        frag.append(row);
      }
      ui.groups.replaceChildren(frag);
    };

    const flushRender = () => {
      rafId = 0;

      if (metricsDirty) {
        metricsDirty = false;
        if (ui.group) ui.group.textContent = state.groupTitle;
        if (ui.done) ui.done.textContent = String(state.done);
        if (ui.skip) ui.skip.textContent = String(state.skip);
        if (ui.err) ui.err.textContent = String(state.err);
        if (ui.concurrency) ui.concurrency.textContent = String(state.concurrency);
        if (ui.last) ui.last.textContent = formatTime(state.lastTs);

        const completed = state.done + state.skip + state.err;
        if (ui.progress) ui.progress.textContent = `${completed} / ${state.total}`;

        const pct =
          state.total > 0 ? Math.min(100, Math.round((completed / state.total) * 100)) : 0;
        if (ui.bar) ui.bar.style.width = `${pct}%`;

        if (ui.dot) {
          const nextClass =
            state.err > 0 ? 'dot bad' : completed > 0 ? 'dot good' : 'dot';
          if (ui.dot.className !== nextClass) ui.dot.className = nextClass;
        }
      }

      if (workersDirty) {
        workersDirty = false;
        renderWorkers();
      }

      if (groupsDirty) {
        groupsDirty = false;
        renderGroups();
      }

      if (logsDirty && ui.log) {
        logsDirty = false;
        ui.log.textContent = state.logs.join('\n');
        ui.log.scrollTop = ui.log.scrollHeight;
      }
    };

    ipcRenderer.on('ims:ui:init', (_evt, payload) => {
      ipcRenderer.send('ims:log', 'Received ims:ui:init');
      if (payload?.concurrency) state.concurrency = payload.concurrency;
      state.lastTs = payload?.ts ?? Date.now();
      metricsDirty = true;
      scheduleRender();
    });

    ipcRenderer.on('ims:progress', (_evt, e) => {
      const ts = e?.ts ?? Date.now();
      state.lastTs = ts;
      metricsDirty = true;

      switch (e?.kind) {
        case 'groupList': {
          state.groups = Array.isArray(e.groups) ? e.groups : [];
          groupsDirty = true;
          pushLog(`[${formatTime(ts)}] 课程组完成度已加载（${state.groups.length} 组）`);
          break;
        }
        case 'groupStart': {
          groupsDirty = true;
          state.groupTitle = e.groupTitle;
          state.total = e.totalCourses;
          state.done = 0;
          state.skip = 0;
          state.err = 0;
          state.concurrency = e.concurrency || state.concurrency;
          state.workers.clear();
          for (let i = 1; i <= state.concurrency; i++) {
            state.workers.set(`W${i}`, { task: '-', index: null, total: null });
          }
          workersReset = true;
          workersDirty = true;
          pushLog(`[${formatTime(ts)}] 课程组开始：${e.groupTitle}（共 ${e.totalCourses}）`);
          break;
        }
        case 'groupEnd': {
          pushLog(`[${formatTime(ts)}] 课程组结束：${e.groupTitle}`);
          break;
        }
        case 'groupError': {
          pushLog(`[${formatTime(ts)}] ❌ 课程组异常：${e.groupTitle} - ${e.message}`);
          break;
        }
        case 'courseStart': {
          const tag = e.workerTag || 'W1';
          const title = `${e.course.moduleName} / ${e.course.syllabusName || '-'} / ${e.course.activityName}`;
          state.workers.set(tag, { task: title, index: e.index, total: e.total });
          workersDirty = true;
          pushLog(`[${formatTime(ts)}] ${tag} ▶ ${e.index}/${e.total} ${e.course.activityName}`);
          break;
        }
        case 'courseDone': {
          groupsDirty = true;
          state.done++;
          const tag = e.workerTag || 'W1';
          pushLog(`[${formatTime(ts)}] ${tag} ✅ 完成 ${e.index}/${e.total} ${e.course.activityName}`);
          break;
        }
        case 'courseSkip': {
          groupsDirty = true;
          state.skip++;
          const tag = e.workerTag || 'W1';
          pushLog(
            `[${formatTime(ts)}] ${tag} ⚠️ 跳过 ${e.index}/${e.total} ${e.course.activityName}（${e.reason}）`,
          );
          break;
        }
        case 'courseError': {
          groupsDirty = true;
          state.err++;
          const tag = e.workerTag || 'W1';
          pushLog(
            `[${formatTime(ts)}] ${tag} ❌ 失败 ${e.index}/${e.total} ${e.course.activityName} - ${e.message}`,
          );
          break;
        }
        default:
          break;
      }

      scheduleRender();
    });

    const sendControl = (action) => {
      ipcRenderer.send('ims:control', action);
      pushLog(`[${formatTime(Date.now())}] 控制指令：${action}`);
      logsDirty = true;
      scheduleRender();
    };

    if (ui.pauseBtn) ui.pauseBtn.addEventListener('click', () => sendControl('pause'));
    if (ui.resumeBtn) ui.resumeBtn.addEventListener('click', () => sendControl('resume'));
    if (ui.stopBtn) ui.stopBtn.addEventListener('click', () => sendControl('stop'));

    ipcRenderer.on('ims:control:state', (_evt, payload) => {
      const state = payload?.state;
      if (!ui.stateLabel) return;
      ui.stateLabel.textContent =
        state === 'paused' ? '已暂停' : state === 'stopped' ? '已停止' : '运行中';
    });

    scheduleRender();
  } catch (err) {
    try {
      ipcRenderer.send('ims:log', `Preload Error: ${err.message}\n${err.stack}`);
    } catch { }
  }
});
