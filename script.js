(function () {
  'use strict';

  const STORAGE_KEY = 'vn_battery_monitor_v1';
  const RING_CIRCUMFERENCE = 2 * Math.PI * 94; // 590.62

  // Default persisted schema
  function defaultState() {
    return {
      activeSession: null,      // { id, startTime, startLevel, currentLevel, lastSeenTime, source }
      lastSession: null,        // { id, startTime, endTime, durationMs, startLevel, endLevel, reason, source }
      history: [],              // array of completed sessions (newest first)
      soundEnabled: true,
      lastSavedAt: null
    };
  }

  // Safe localStorage helpers
  function loadPersisted() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      return Object.assign(defaultState(), parsed || {});
    } catch (err) {
      return defaultState();
    }
  }

  function savePersisted() {
    try {
      persisted.lastSavedAt = Date.now();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(persisted));
      updateSavedAtUI();
    } catch (err) {
      // Storage blocked or full
    }
  }

  let persisted = loadPersisted();

  // Live runtime state
  let batteryApi = null;
  let apiSupported = false;
  let apiAccessible = false;

  let simMode = false;
  let simLevel = 42;
  let simCharging = false;
  let simAutoTimer = null;

  let currentLevel = null;     // integer 0..100
  let isCharging = null;       // boolean
  let chargingTimeSec = Infinity;
  let dischargingTimeSec = Infinity;

  let timerInterval = null;
  let heartbeatInterval = null;
  let pipDocWindow = null;
  let pipVideoActive = false;
  let pipStream = null;
  let confirmCallback = null;
  let toastTimer = null;
  let recoveredOnce = false;
  let audioCtx = null;

  // DOM refs
  const $ = (id) => document.getElementById(id);
  const deviceSourceLabel = $('deviceSourceLabel');
  const soundToggleBtn = $('soundToggleBtn');
  const soundIcon = $('soundIcon');
  const soundText = $('soundText');
  const mainPipBtn = $('mainPipBtn');
  const mainPipText = $('mainPipText');

  const recoveryBanner = $('recoveryBanner');
  const recoveryBannerText = $('recoveryBannerText');
  const closeRecoveryBanner = $('closeRecoveryBanner');
  const compatBanner = $('compatBanner');
  const compatBannerText = $('compatBannerText');
  const closeCompatBanner = $('closeCompatBanner');

  const gaugeWrap = $('gaugeWrap');
  const gaugeProgress = $('gaugeProgress');
  const batteryPctValue = $('batteryPctValue');
  const gaugeSubText = $('gaugeSubText');

  const statusPill = $('statusPill');
  const statusPillText = $('statusPillText');
  const simBadge = $('simBadge');

  const timerLabel = $('timerLabel');
  const timerValue = $('timerValue');
  const timerSub = $('timerSub');

  const rangeStart = $('rangeStart');
  const rangeEnd = $('rangeEnd');
  const rangeDelta = $('rangeDelta');

  const pipVideoQuickBtn = $('pipVideoQuickBtn');
  const resetCurrentBtn = $('resetCurrentBtn');

  const statStartTime = $('statStartTime');
  const statStartDate = $('statStartDate');
  const statSpeed = $('statSpeed');
  const statSpeedFoot = $('statSpeedFoot');
  const statEta = $('statEta');
  const statEtaFoot = $('statEtaFoot');
  const statSavedAt = $('statSavedAt');
  const statSessionCount = $('statSessionCount');

  const pipStatePill = $('pipStatePill');
  const docPipSupportTag = $('docPipSupportTag');
  const videoPipSupportTag = $('videoPipSupportTag');
  const docPipBtn = $('docPipBtn');
  const videoPipBtn = $('videoPipBtn');

  const historyContainer = $('historyContainer');
  const exportCsvBtn = $('exportCsvBtn');
  const clearHistoryBtn = $('clearHistoryBtn');

  const simDrawerToggle = $('simDrawerToggle');
  const simToggleChevron = $('simToggleChevron');
  const simBody = $('simBody');
  const simEnabledCheckbox = $('simEnabledCheckbox');
  const simPlugBtn = $('simPlugBtn');
  const simAutoStepBtn = $('simAutoStepBtn');
  const simFullBtn = $('simFullBtn');
  const simLevelSlider = $('simLevelSlider');
  const simSliderVal = $('simSliderVal');

  const confirmModal = $('confirmModal');
  const confirmCancelBtn = $('confirmCancelBtn');
  const confirmOkBtn = $('confirmOkBtn');
  const toastEl = $('toast');

  const pipCanvas = $('pipCanvas');
  const pipCtx = pipCanvas.getContext('2d');
  const pipVideo = $('pipVideo');

  // Formatting utilities
  function pad2(n) {
    return String(Math.floor(Math.max(0, n))).padStart(2, '0');
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '00:00:00';
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  }

  function formatDurationShort(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '0 giây';
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}g ${m}p ${s}s`;
    if (m > 0) return `${m}p ${s}s`;
    return `${s} giây`;
  }

  function formatClock(ts) {
    if (!ts) return '--:--:--';
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function formatDateShort(ts) {
    if (!ts) return 'Chưa có phiên';
    const d = new Date(ts);
    return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
  }

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200);
  }

  function showRecovery(msg) {
    recoveryBannerText.innerHTML = msg;
    recoveryBanner.classList.add('show');
  }

  function showCompat(msg) {
    compatBannerText.innerHTML = msg;
    compatBanner.classList.add('show');
  }

  // Web Audio alert chime (no external audio files)
  function playChime(type) {
    if (!persisted.soundEnabled) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const now = audioCtx.currentTime;
      const notes = type === 'full' ? [523.25, 659.25, 783.99, 1046.5] : [440, 349.23];
      notes.forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + i * 0.14);
        gain.gain.setValueAtTime(0.001, now + i * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.14, now + i * 0.14 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.14 + 0.35);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + i * 0.14);
        osc.stop(now + i * 0.14 + 0.38);
      });
    } catch (err) {
      // Ignore audio restrictions
    }
  }

  // Charging session logic
  function startChargingSession(level, sourceLabel) {
    if (level >= 100) return; // Never start a timer if already full 100%
    const now = Date.now();
    persisted.activeSession = {
      id: 'sess_' + now,
      startTime: now,
      startLevel: level,
      currentLevel: level,
      lastSeenTime: now,
      source: sourceLabel || (simMode ? 'Mô phỏng' : 'Thiết bị thật')
    };
    savePersisted();
    showToast(`Bắt đầu sạc từ ${level}% — Đã tự động tính giờ!`);
  }

  function stopChargingSession(reason, endLevelOverride, endTimeOverride) {
    const s = persisted.activeSession;
    if (!s) return;
    const endTime = typeof endTimeOverride === 'number' ? endTimeOverride : Date.now();
    const endLevel = typeof endLevelOverride === 'number' ? endLevelOverride : (currentLevel !== null ? currentLevel : s.currentLevel);
    const durationMs = Math.max(0, endTime - s.startTime);

    const record = {
      id: s.id,
      startTime: s.startTime,
      endTime: endTime,
      durationMs: durationMs,
      startLevel: s.startLevel,
      endLevel: endLevel,
      reason: reason, // 'full' | 'unplugged' | 'recovered_unplugged' | 'recovered_full'
      source: s.source || 'Thiết bị thật'
    };

    persisted.activeSession = null;
    persisted.lastSession = record;
    persisted.history.unshift(record);
    if (persisted.history.length > 200) persisted.history.length = 200;
    savePersisted();

    if (reason === 'full') {
      playChime('full');
      showToast(`Pin đầy 100%! Đã tự động dừng (${formatDurationShort(durationMs)}).`);
    } else if (reason === 'unplugged') {
      playChime('unplugged');
      showToast(`Đã rút sạc tại ${endLevel}% — Đã dừng tính giờ.`);
    }
    renderHistory();
  }

  // Core state reconciliation (handles both live changes & post-reload recovery)
  function handleBatteryStateChange(newLevel, newCharging, isInitialSync) {
    const clamped = Math.max(0, Math.min(100, Math.round(newLevel)));
    currentLevel = clamped;
    isCharging = Boolean(newCharging);

    const active = persisted.activeSession;

    if (isInitialSync && !recoveredOnce) {
      recoveredOnce = true;
      if (active) {
        if (isCharging && clamped >= 100) {
          stopChargingSession('recovered_full', 100, Date.now());
          showRecovery(`Đã khôi phục và tự động chốt phiên sạc: <strong>từ ${persisted.lastSession.startLevel}% đến 100%</strong> (tổng thời gian ${formatDurationShort(persisted.lastSession.durationMs)}).`);
        } else if (isCharging && clamped < 100) {
          active.currentLevel = clamped;
          active.lastSeenTime = Date.now();
          savePersisted();
          const elapsed = formatDurationShort(Date.now() - active.startTime);
          showRecovery(`Đã khôi phục phiên đang sạc từ lúc đóng tab/màn hình: bắt đầu ở <strong>${active.startLevel}%</strong> (đã trôi qua ${elapsed}).`);
        } else {
          // Unplugged while closed
          const fallbackEnd = active.lastSeenTime || Date.now();
          stopChargingSession('recovered_unplugged', clamped, Math.max(active.startTime, fallbackEnd));
          showRecovery(`Phát hiện đã rút sạc khi đóng tab: đã tự động lưu phiên <strong>từ ${persisted.lastSession.startLevel}% đến ${persisted.lastSession.endLevel}%</strong>.`);
        }
      } else if (isCharging && clamped < 100) {
        startChargingSession(clamped);
      } else if (persisted.lastSession) {
        showRecovery(`Đã tải lại dữ liệu lần sạc gần nhất: <strong>từ ${persisted.lastSession.startLevel}% đến ${persisted.lastSession.endLevel}%</strong> (${formatDurationShort(persisted.lastSession.durationMs)}).`);
      }
    } else {
      // Normal live update
      if (isCharging) {
        if (clamped >= 100) {
          if (active) {
            active.currentLevel = 100;
            stopChargingSession('full', 100, Date.now());
          }
        } else {
          if (!active) {
            startChargingSession(clamped);
          } else {
            active.currentLevel = clamped;
            active.lastSeenTime = Date.now();
            savePersisted();
          }
        }
      } else {
        // Unplugged
        if (active) {
          stopChargingSession('unplugged', clamped, Date.now());
        }
      }
    }

    renderAll();
  }

  // Compute color based on level & charging state
  function getBatteryColor(level, charging) {
    if (charging) return level >= 100 ? '#06b6d4' : '#10b981';
    if (level === null) return '#64748b';
    if (level <= 20) return '#f43f5e';
    if (level <= 49) return '#f59e0b';
    return '#10b981';
  }

  function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return 'Không rõ';
    const mins = Math.round(seconds / 60);
    if (mins < 60) return `${mins} phút`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h}g ${m}p` : `${h} giờ`;
  }

  function updateSavedAtUI() {
    statSavedAt.textContent = formatClock(persisted.lastSavedAt);
    statSessionCount.textContent = `${persisted.history.length} phiên đã lưu`;
  }

  function renderSoundBtn() {
    soundIcon.textContent = persisted.soundEnabled ? '🔔' : '🔕';
    soundText.textContent = persisted.soundEnabled ? 'Âm báo: Bật' : 'Âm báo: Tắt';
  }

  function getCurrentDisplayRange() {
    const active = persisted.activeSession;
    const last = persisted.lastSession;
    if (active) {
      return {
        start: active.startLevel,
        end: active.currentLevel,
        delta: active.currentLevel - active.startLevel,
        mode: 'active'
      };
    }
    if (last) {
      return {
        start: last.startLevel,
        end: last.endLevel,
        delta: last.endLevel - last.startLevel,
        mode: 'last'
      };
    }
    return { start: null, end: null, delta: 0, mode: 'none' };
  }

  function getCurrentElapsedMs() {
    if (persisted.activeSession) {
      return Math.max(0, Date.now() - persisted.activeSession.startTime);
    }
    if (persisted.lastSession) {
      return Math.max(0, persisted.lastSession.durationMs);
    }
    return 0;
  }

  function renderAll() {
    // Battery gauge
    const hasLevel = currentLevel !== null;
    batteryPctValue.textContent = hasLevel ? currentLevel : '--';
    const color = getBatteryColor(currentLevel, isCharging);
    gaugeProgress.style.stroke = color;
    const pctRatio = hasLevel ? currentLevel / 100 : 0;
    gaugeProgress.style.strokeDashoffset = (RING_CIRCUMFERENCE * (1 - pctRatio)).toFixed(2);
    gaugeWrap.classList.toggle('charging', Boolean(isCharging && currentLevel < 100));

    if (!hasLevel) {
      gaugeSubText.textContent = 'Không đọc được pin';
    } else if (isCharging && currentLevel >= 100) {
      gaugeSubText.textContent = 'Đã sạc đầy 100%';
    } else if (isCharging) {
      gaugeSubText.textContent = 'Đang sạc pin';
    } else {
      gaugeSubText.textContent = 'Đang dùng pin';
    }

    // Simulation badge
    simBadge.style.display = simMode ? 'inline-flex' : 'none';

    // Status pill & Timer copy
    const active = persisted.activeSession;
    const last = persisted.lastSession;

    statusPill.className = 'pill';
    if (active) {
      statusPill.classList.add('charging');
      statusPillText.textContent = 'Đang sạc — Tự động tính giờ';
      timerLabel.textContent = 'Thời gian sạc phiên hiện tại';
      timerSub.textContent = 'Sẽ tự động dừng khi pin đạt 100% hoặc khi bạn rút sạc.';
    } else if (last && (last.reason === 'full' || last.reason === 'recovered_full')) {
      statusPill.classList.add('full');
      statusPillText.textContent = 'Đã sạc đầy 100% — Đã dừng';
      timerLabel.textContent = 'Tổng thời gian sạc gần nhất';
      timerSub.textContent = `Hoàn tất lúc ${formatClock(last.endTime)} (${formatDateShort(last.endTime)}).`;
    } else if (last) {
      statusPill.classList.add('stopped');
      statusPillText.textContent = 'Đã rút sạc — Đã tự động dừng';
      timerLabel.textContent = 'Thời gian sạc phiên gần nhất';
      timerSub.textContent = `Đã dừng lúc ${formatClock(last.endTime)} (${formatDateShort(last.endTime)}).`;
    } else if (hasLevel && isCharging && currentLevel >= 100) {
      statusPill.classList.add('full');
      statusPillText.textContent = 'Pin đang đầy 100%';
      timerLabel.textContent = 'Thời gian sạc';
      timerSub.textContent = 'Pin đã đầy 100%, không cần tính giờ thêm.';
    } else {
      statusPill.classList.add('idle');
      statusPillText.textContent = hasLevel ? 'Chưa cắm sạc' : 'Đang chờ cảm biến pin';
      timerLabel.textContent = 'Thời gian sạc phiên hiện tại';
      timerSub.textContent = 'Cắm sạc để tự động bắt đầu đếm giờ. Tự dừng khi đầy 100% hoặc rút sạc.';
    }

    // Timer readout
    const elapsedMs = getCurrentElapsedMs();
    timerValue.textContent = formatDuration(elapsedMs);

    // Range readout: Sạc từ -% đến -%
    const range = getCurrentDisplayRange();
    if (range.mode === 'none') {
      rangeStart.textContent = '--%';
      rangeEnd.textContent = '--%';
      rangeDelta.textContent = '+0%';
    } else {
      rangeStart.textContent = `${range.start}%`;
      rangeEnd.textContent = `${range.end}%`;
      const sign = range.delta >= 0 ? '+' : '';
      rangeDelta.textContent = `${sign}${range.delta}%`;
    }

    // Stats cards
    const ref = active || last;
    if (ref) {
      statStartTime.textContent = formatClock(ref.startTime);
      statStartDate.textContent = formatDateShort(ref.startTime);
    } else {
      statStartTime.textContent = '--:--:--';
      statStartDate.textContent = 'Chưa có phiên';
    }

    // Average charging speed
    const delta = range.delta;
    if (ref && delta > 0 && elapsedMs >= 1000) {
      const mins = elapsedMs / 60000;
      const pctPerMin = delta / mins;
      const minsPerPct = mins / delta;
      statSpeed.textContent = `${pctPerMin.toFixed(2)}%/phút`;
      statSpeedFoot.textContent = `~${minsPerPct.toFixed(1)} phút cho mỗi 1%`;
    } else {
      statSpeed.textContent = '--';
      statSpeedFoot.textContent = 'Cần tăng tối thiểu +1%';
    }

    // Device ETA
    if (simMode) {
      if (simCharging && currentLevel < 100) {
        statEta.textContent = `~${Math.max(1, Math.round((100 - currentLevel) * 1.1))} phút`;
        statEtaFoot.textContent = 'Ước tính mô phỏng';
      } else {
        statEta.textContent = '--';
        statEtaFoot.textContent = 'Đang ở chế độ mô phỏng';
      }
    } else if (isCharging) {
      if (currentLevel >= 100) {
        statEta.textContent = 'Đã đầy';
        statEtaFoot.textContent = '100%';
      } else if (Number.isFinite(chargingTimeSec) && chargingTimeSec > 0) {
        statEta.textContent = formatEta(chargingTimeSec);
        statEtaFoot.textContent = 'Thời gian còn lại để đầy';
      } else {
        statEta.textContent = 'Đang tính...';
        statEtaFoot.textContent = 'Từ hệ điều hành';
      }
    } else {
      if (Number.isFinite(dischargingTimeSec) && dischargingTimeSec > 0) {
        statEta.textContent = formatEta(dischargingTimeSec);
        statEtaFoot.textContent = 'Thời gian dùng còn lại';
      } else {
        statEta.textContent = '--';
        statEtaFoot.textContent = 'Chưa có dữ liệu từ máy';
      }
    }

    updateSavedAtUI();
    updatePipStatusUI();
    syncDocPipUI();
    drawPipCanvas();
  }

  function renderHistory() {
    const list = persisted.history || [];
    if (list.length === 0) {
      historyContainer.innerHTML = '<div class="empty-state">Chưa có phiên sạc nào được ghi nhận. Khi bạn cắm sạc rồi rút sạc (hoặc đầy 100%), lịch sử sẽ tự động xuất hiện tại đây.</div>';
      return;
    }

    const rows = list.map((item) => {
      const delta = item.endLevel - item.startLevel;
      const sign = delta >= 0 ? '+' : '';
      let statusHtml = '<span class="pill stopped" style="padding:3px 9px;font-size:0.72rem;">Rút sạc</span>';
      if (item.reason === 'full' || item.reason === 'recovered_full') {
        statusHtml = '<span class="pill full" style="padding:3px 9px;font-size:0.72rem;">Đầy 100%</span>';
      } else if (item.reason === 'recovered_unplugged') {
        statusHtml = '<span class="pill idle" style="padding:3px 9px;font-size:0.72rem;">Khôi phục</span>';
      }

      return `
        <tr>
          <td>
            <div style="font-weight:600;">${formatDateShort(item.startTime)}</div>
            <div style="font-size:0.74rem;color:var(--text-muted);">${formatClock(item.startTime)} → ${formatClock(item.endTime)}</div>
          </td>
          <td>
            <strong>Từ ${item.startLevel}% đến ${item.endLevel}%</strong>
            <span style="color:#34d399;font-size:0.76rem;font-weight:700;margin-left:6px;">(${sign}${delta}%)</span>
          </td>
          <td style="font-weight:700;">${formatDuration(item.durationMs)}</td>
          <td>${statusHtml}</td>
        </tr>
      `;
    }).join('');

    historyContainer.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>Thời gian</th>
            <th>Phạm vi sạc</th>
            <th>Tổng thời lượng</th>
            <th>Trạng thái</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  // Real-time 1-second timer tick
  function startLoops() {
    clearInterval(timerInterval);
    clearInterval(heartbeatInterval);

    timerInterval = setInterval(() => {
      if (persisted.activeSession) {
        const elapsed = Math.max(0, Date.now() - persisted.activeSession.startTime);
        timerValue.textContent = formatDuration(elapsed);
        syncDocPipUI();
        drawPipCanvas();
      }
    }, 1000);

    // Save heartbeat every 5 seconds while charging so power-off/crash keeps accurate end time
    heartbeatInterval = setInterval(() => {
      if (persisted.activeSession) {
        persisted.activeSession.lastSeenTime = Date.now();
        savePersisted();
      }
    }, 5000);
  }

  // Save immediately when leaving/closing/hiding
  function persistHeartbeatNow() {
    if (persisted.activeSession) {
      persisted.activeSession.lastSeenTime = Date.now();
      persisted.activeSession.currentLevel = currentLevel !== null ? currentLevel : persisted.activeSession.currentLevel;
      savePersisted();
    }
  }
  document.addEventListener('visibilitychange', persistHeartbeatNow);
  window.addEventListener('pagehide', persistHeartbeatNow);
  window.addEventListener('beforeunload', persistHeartbeatNow);

  // Picture-in-Picture support detection
  const supportsDocPip = ('documentPictureInPicture' in window && typeof window.documentPictureInPicture.requestWindow === 'function');
  const supportsVideoPip = (document.pictureInPictureEnabled === true || typeof pipVideo.requestPictureInPicture === 'function');

  docPipSupportTag.textContent = supportsDocPip ? 'Hỗ trợ' : 'Chưa hỗ trợ';
  docPipSupportTag.className = supportsDocPip ? 'tag-ok' : 'tag-na';

  videoPipSupportTag.textContent = supportsVideoPip ? 'Hỗ trợ' : 'Chưa hỗ trợ';
  videoPipSupportTag.className = supportsVideoPip ? 'tag-ok' : 'tag-na';

  function updatePipStatusUI() {
    const anyOpen = Boolean(pipDocWindow && !pipDocWindow.closed) || pipVideoActive;
    pipStatePill.className = anyOpen ? 'pill charging' : 'pill idle';
    pipStatePill.textContent = anyOpen ? 'Đang nổi trên màn hình' : 'Đang tắt';
    mainPipText.textContent = anyOpen ? 'Đóng cửa sổ nổi' : 'Mở cửa sổ nổi';
    docPipBtn.textContent = (pipDocWindow && !pipDocWindow.closed) ? 'Đóng Document PiP' : 'Bật cửa sổ nổi Document PiP';
    videoPipBtn.textContent = pipVideoActive ? 'Đóng Video PiP' : 'Bật cửa sổ nổi Video PiP';
    pipVideoQuickBtn.textContent = pipVideoActive ? 'Đóng PiP (Video)' : 'Cửa sổ nổi PiP (Video)';
  }

  // Canvas renderer for OS-level Video Picture-in-Picture
  function drawPipCanvas() {
    const w = pipCanvas.width;
    const h = pipCanvas.height;
    const pct = currentLevel !== null ? currentLevel : 0;
    const color = getBatteryColor(currentLevel, isCharging);
    const range = getCurrentDisplayRange();
    const elapsed = formatDuration(getCurrentElapsedMs());

    // Background
    const grad = pipCtx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, '#070b14');
    grad.addColorStop(1, '#111c33');
    pipCtx.fillStyle = grad;
    pipCtx.fillRect(0, 0, w, h);

    // Accent top border
    pipCtx.fillStyle = color;
    pipCtx.fillRect(0, 0, w * (pct / 100), 8);

    // Status label
    pipCtx.font = 'bold 20px system-ui, -apple-system, sans-serif';
    pipCtx.fillStyle = color;
    let statusStr = 'CHƯA CẮM SẠC';
    if (persisted.activeSession) statusStr = '⚡ ĐANG SẠC PIN';
    else if (persisted.lastSession && (persisted.lastSession.reason === 'full' || persisted.lastSession.reason === 'recovered_full')) statusStr = '✓ ĐÃ ĐẦY 100% — ĐÃ DỪNG';
    else if (persisted.lastSession) statusStr = '■ ĐÃ RÚT SẠC — ĐÃ DỪNG';
    pipCtx.fillText(statusStr, 28, 48);

    // Big percentage
    pipCtx.font = '800 84px system-ui, -apple-system, sans-serif';
    pipCtx.fillStyle = '#f8fafc';
    pipCtx.fillText(`${currentLevel !== null ? currentLevel : '--'}%`, 26, 140);

    // Elapsed Timer
    pipCtx.font = '700 42px system-ui, -apple-system, sans-serif';
    pipCtx.fillStyle = '#cbd5e1';
    pipCtx.textAlign = 'right';
    pipCtx.fillText(elapsed, w - 28, 128);
    pipCtx.font = '600 16px system-ui, -apple-system, sans-serif';
    pipCtx.fillStyle = '#64748b';
    pipCtx.fillText('THỜI GIAN SẠC', w - 28, 152);
    pipCtx.textAlign = 'left';

    // Bottom range bar box
    pipCtx.fillStyle = 'rgba(16, 185, 129, 0.14)';
    pipCtx.strokeStyle = 'rgba(16, 185, 129, 0.45)';
    pipCtx.lineWidth = 2;
    roundRect(pipCtx, 24, 184, w - 48, 60, 14);
    pipCtx.fill();
    pipCtx.stroke();

    pipCtx.font = '700 26px system-ui, -apple-system, sans-serif';
    pipCtx.fillStyle = '#ffffff';
    const rangeLabel = range.mode === 'none'
      ? 'Sạc từ --% đến --%'
      : `Sạc từ ${range.start}% đến ${range.end}%`;
    pipCtx.fillText(rangeLabel, 44, 223);

    if (range.mode !== 'none') {
      pipCtx.textAlign = 'right';
      pipCtx.fillStyle = '#34d399';
      pipCtx.fillText(`${range.delta >= 0 ? '+' : ''}${range.delta}%`, w - 44, 223);
      pipCtx.textAlign = 'left';
    }
  }

  function roundRect(ctx, x, y, width, height, radius) {
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + width - radius, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
    ctx.lineTo(x + width, y + height - radius);
    ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
    ctx.lineTo(x + radius, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }

  // Open / Close Document Picture-in-Picture (Interactive floating window outside browser)
  async function toggleDocPip() {
    if (pipDocWindow && !pipDocWindow.closed) {
      pipDocWindow.close();
      pipDocWindow = null;
      updatePipStatusUI();
      return;
    }
    if (!supportsDocPip) {
      showToast('Trình duyệt này chưa hỗ trợ Document PiP — đang thử mở Video PiP...');
      await toggleVideoPip();
      return;
    }
    try {
      pipDocWindow = await window.documentPictureInPicture.requestWindow({
        width: 340,
        height: 205
      });

      const d = pipDocWindow.document;
      d.title = 'Pin thực tế';
      d.body.style.cssText = 'margin:0;background:#070b14;color:#f1f5f9;font-family:system-ui,-apple-system,sans-serif;height:100vh;display:flex;flex-direction:column;justify-content:space-between;padding:14px 16px;box-sizing:border-box;overflow:hidden;';
      d.body.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <span id="dpStatus" style="font-size:12px;font-weight:700;color:#34d399;letter-spacing:0.03em;">--</span>
          <span id="dpSim" style="font-size:11px;color:#a5b4fc;display:none;">MÔ PHỎNG</span>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin:4px 0;">
          <div id="dpPct" style="font-size:48px;font-weight:800;line-height:1;font-variant-numeric:tabular-nums;">--%</div>
          <div style="text-align:right;">
            <div id="dpTimer" style="font-size:26px;font-weight:800;font-variant-numeric:tabular-nums;color:#f8fafc;">00:00:00</div>
            <div style="font-size:10px;color:#64748b;font-weight:600;letter-spacing:0.05em;">THỜI GIAN SẠC</div>
          </div>
        </div>
        <div style="background:rgba(16,185,129,0.14);border:1px solid rgba(16,185,129,0.38);border-radius:10px;padding:8px 12px;display:flex;justify-content:space-between;align-items:center;">
          <div id="dpRange" style="font-size:14px;font-weight:700;color:#fff;font-variant-numeric:tabular-nums;">Sạc từ --% đến --%</div>
          <div id="dpDelta" style="font-size:13px;font-weight:800;color:#34d399;font-variant-numeric:tabular-nums;">+0%</div>
        </div>
        <div style="height:5px;background:rgba(148,163,184,0.16);border-radius:99px;overflow:hidden;margin-top:8px;">
          <div id="dpBar" style="height:100%;width:0%;background:#10b981;transition:width 0.4s ease;"></div>
        </div>
      `;

      pipDocWindow.addEventListener('pagehide', () => {
        pipDocWindow = null;
        updatePipStatusUI();
      });

      syncDocPipUI();
      updatePipStatusUI();
      showToast('Đã mở cửa sổ nổi Document PiP ngoài trình duyệt!');
    } catch (err) {
      showToast('Không thể mở Document PiP trên môi trường này. Hãy thử nút Video PiP hoặc mở file trực tiếp bằng Chrome/Edge.');
    }
  }

  function syncDocPipUI() {
    if (!pipDocWindow || pipDocWindow.closed) return;
    const d = pipDocWindow.document;
    const dpStatus = d.getElementById('dpStatus');
    const dpPct = d.getElementById('dpPct');
    const dpTimer = d.getElementById('dpTimer');
    const dpRange = d.getElementById('dpRange');
    const dpDelta = d.getElementById('dpDelta');
    const dpBar = d.getElementById('dpBar');
    const dpSim = d.getElementById('dpSim');
    if (!dpStatus) return;

    const color = getBatteryColor(currentLevel, isCharging);
    const range = getCurrentDisplayRange();
    if (persisted.activeSession) dpStatus.textContent = '⚡ ĐANG SẠC PIN';
    else if (persisted.lastSession && (persisted.lastSession.reason === 'full' || persisted.lastSession.reason === 'recovered_full')) dpStatus.textContent = '✓ ĐẦY 100% — ĐÃ DỪNG';
    else if (persisted.lastSession) dpStatus.textContent = '■ ĐÃ RÚT SẠC — ĐÃ DỪNG';
    else dpStatus.textContent = 'CHƯA CẮM SẠC';

    dpStatus.style.color = color;
    dpPct.textContent = `${currentLevel !== null ? currentLevel : '--'}%`;
    dpTimer.textContent = formatDuration(getCurrentElapsedMs());
    dpRange.textContent = range.mode === 'none' ? 'Sạc từ --% đến --%' : `Sạc từ ${range.start}% đến ${range.end}%`;
    dpDelta.textContent = `${range.delta >= 0 ? '+' : ''}${range.delta}%`;
    dpBar.style.width = `${currentLevel !== null ? currentLevel : 0}%`;
    dpBar.style.background = color;
    dpSim.style.display = simMode ? 'inline' : 'none';
  }

  // Open / Close OS-level Video Picture-in-Picture
  async function toggleVideoPip() {
    if (document.pictureInPictureElement === pipVideo) {
      try {
        await document.exitPictureInPicture();
      } catch (e) {}
      pipVideoActive = false;
      updatePipStatusUI();
      return;
    }
    try {
      drawPipCanvas();
      if (!pipStream) {
        pipStream = pipCanvas.captureStream(10);
        pipVideo.srcObject = pipStream;
      }
      await pipVideo.play();
      if (typeof pipVideo.requestPictureInPicture === 'function') {
        await pipVideo.requestPictureInPicture();
        pipVideoActive = true;
        updatePipStatusUI();
        showToast('Đã mở cửa sổ nổi Video PiP ngoài trình duyệt!');
      } else {
        showToast('Trình duyệt hiện tại không hỗ trợ Picture-in-Picture.');
      }
    } catch (err) {
      showToast('Trình duyệt chặn mở cửa sổ nổi ở chế độ xem trước. Hãy tải file và mở trực tiếp bằng Chrome/Edge.');
    }
  }

  pipVideo.addEventListener('enterpictureinpicture', () => {
    pipVideoActive = true;
    updatePipStatusUI();
  });
  pipVideo.addEventListener('leavepictureinpicture', () => {
    pipVideoActive = false;
    updatePipStatusUI();
  });

  // Main PiP smart button
  mainPipBtn.addEventListener('click', () => {
    if (pipDocWindow && !pipDocWindow.closed) {
      toggleDocPip();
    } else if (pipVideoActive) {
      toggleVideoPip();
    } else if (supportsDocPip) {
      toggleDocPip();
    } else {
      toggleVideoPip();
    }
  });

  docPipBtn.addEventListener('click', toggleDocPip);
  videoPipBtn.addEventListener('click', toggleVideoPip);
  pipVideoQuickBtn.addEventListener('click', toggleVideoPip);

  // Sound toggle
  soundToggleBtn.addEventListener('click', () => {
    persisted.soundEnabled = !persisted.soundEnabled;
    savePersisted();
    renderSoundBtn();
    if (persisted.soundEnabled) playChime('full');
  });

  // Banner close buttons
  closeRecoveryBanner.addEventListener('click', () => recoveryBanner.classList.remove('show'));
  closeCompatBanner.addEventListener('click', () => compatBanner.classList.remove('show'));

  // Reset current session display
  resetCurrentBtn.addEventListener('click', () => {
    if (persisted.activeSession) {
      showConfirm('Đặt lại phiên đang sạc?', 'Phiên sạc hiện tại đang đếm giờ sẽ bị hủy và không lưu vào lịch sử.', () => {
        persisted.activeSession = null;
        savePersisted();
        renderAll();
        showToast('Đã đặt lại phiên hiện tại.');
      });
    } else {
      persisted.lastSession = null;
      savePersisted();
      renderAll();
      showToast('Đã làm mới bảng hiển thị.');
    }
  });

  // Clear history modal
  function showConfirm(title, desc, onOk) {
    $('confirmTitle').textContent = title;
    $('confirmDesc').textContent = desc;
    confirmCallback = onOk;
    confirmModal.classList.add('open');
  }

  confirmCancelBtn.addEventListener('click', () => {
    confirmModal.classList.remove('open');
    confirmCallback = null;
  });
  confirmOkBtn.addEventListener('click', () => {
    confirmModal.classList.remove('open');
    if (typeof confirmCallback === 'function') confirmCallback();
    confirmCallback = null;
  });

  clearHistoryBtn.addEventListener('click', () => {
    if (!persisted.history.length) {
      showToast('Lịch sử đang trống.');
      return;
    }
    showConfirm('Xóa toàn bộ lịch sử sạc?', 'Tất cả phiên sạc đã lưu trên thiết bị sẽ bị xóa vĩnh viễn.', () => {
      persisted.history = [];
      savePersisted();
      renderHistory();
      updateSavedAtUI();
      showToast('Đã xóa toàn bộ lịch sử.');
    });
  });

  // Export CSV
  exportCsvBtn.addEventListener('click', () => {
    if (!persisted.history.length) {
      showToast('Chưa có lịch sử để xuất.');
      return;
    }
    const header = ['Ngay', 'Gio_bat_dau', 'Gio_ket_thuc', 'Pin_tu_%', 'Pin_den_%', 'Chenh_lech_%', 'Thoi_luong', 'Trang_thai'];
    const lines = [header.join(',')];
    persisted.history.forEach((h) => {
      const st = (h.reason === 'full' || h.reason === 'recovered_full') ? 'Day 100%' : (h.reason === 'recovered_unplugged' ? 'Khoi phuc' : 'Rut sac');
      lines.push([
        formatDateShort(h.startTime),
        formatClock(h.startTime),
        formatClock(h.endTime),
        h.startLevel,
        h.endLevel,
        h.endLevel - h.startLevel,
        formatDuration(h.durationMs),
        st
      ].join(','));
    });
    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `lich-su-sac-pin-${formatDateShort(Date.now()).replace(/\//g, '-')}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Đã tải xuống file CSV lịch sử sạc!');
  });

  // Simulation drawer logic
  function setSimDrawerOpen(open) {
    simBody.classList.toggle('open', open);
    simDrawerToggle.setAttribute('aria-expanded', String(open));
    simToggleChevron.textContent = open ? 'Thu gọn ▴' : 'Mở rộng ▾';
  }

  simDrawerToggle.addEventListener('click', () => setSimDrawerOpen(!simBody.classList.contains('open')));
  simDrawerToggle.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setSimDrawerOpen(!simBody.classList.contains('open'));
    }
  });

  function stopSimAuto() {
    if (simAutoTimer) {
      clearInterval(simAutoTimer);
      simAutoTimer = null;
      simAutoStepBtn.textContent = 'Tự tăng pin nhanh';
    }
  }

  function updateSimControlsUI() {
    simPlugBtn.disabled = !simMode;
    simAutoStepBtn.disabled = !simMode;
    simFullBtn.disabled = !simMode;
    simLevelSlider.disabled = !simMode;
    simPlugBtn.textContent = simCharging ? 'Rút sạc' : 'Cắm sạc';
    simLevelSlider.value = String(simLevel);
    simSliderVal.textContent = `${simLevel}%`;
  }

  simEnabledCheckbox.addEventListener('change', () => {
    simMode = simEnabledCheckbox.checked;
    stopSimAuto();
    if (simMode) {
      simLevel = currentLevel !== null ? currentLevel : 42;
      simCharging = false;
      deviceSourceLabel.textContent = 'Đang chạy ở chế độ mô phỏng kiểm thử';
      handleBatteryStateChange(simLevel, simCharging, false);
    } else {
      if (apiAccessible && batteryApi) {
        deviceSourceLabel.textContent = 'Đang đọc cảm biến pin thật từ thiết bị';
        chargingTimeSec = batteryApi.chargingTime;
        dischargingTimeSec = batteryApi.dischargingTime;
        handleBatteryStateChange(batteryApi.level * 100, batteryApi.charging, false);
      } else {
        deviceSourceLabel.textContent = 'Trình duyệt không cấp quyền đọc cảm biến pin';
        renderAll();
      }
    }
    updateSimControlsUI();
  });

  simPlugBtn.addEventListener('click', () => {
    if (!simMode) return;
    simCharging = !simCharging;
    if (!simCharging) stopSimAuto();
    handleBatteryStateChange(simLevel, simCharging, false);
    updateSimControlsUI();
  });

  simLevelSlider.addEventListener('input', () => {
    if (!simMode) return;
    simLevel = parseInt(simLevelSlider.value, 10);
    simSliderVal.textContent = `${simLevel}%`;
    handleBatteryStateChange(simLevel, simCharging, false);
  });

  simFullBtn.addEventListener('click', () => {
    if (!simMode) return;
    stopSimAuto();
    simLevel = 100;
    simCharging = true;
    handleBatteryStateChange(100, true, false);
    updateSimControlsUI();
  });

  simAutoStepBtn.addEventListener('click', () => {
    if (!simMode) return;
    if (simAutoTimer) {
      stopSimAuto();
      return;
    }
    if (!simCharging) {
      simCharging = true;
      handleBatteryStateChange(simLevel, true, false);
    }
    simAutoStepBtn.textContent = 'Dừng tăng nhanh';
    simAutoTimer = setInterval(() => {
      if (!simMode || !simCharging || simLevel >= 100) {
        stopSimAuto();
        return;
      }
      simLevel = Math.min(100, simLevel + 2);
      updateSimControlsUI();
      handleBatteryStateChange(simLevel, simCharging, false);
      if (simLevel >= 100) stopSimAuto();
    }, 700);
  });

  // Initialize real Battery Status API
  async function initBattery() {
    renderSoundBtn();
    renderHistory();
    startLoops();

    if (!('getBattery' in navigator)) {
      apiSupported = false;
      apiAccessible = false;
      deviceSourceLabel.textContent = 'Trình duyệt không hỗ trợ Battery Status API';
      showCompat('Trình duyệt của bạn (thường gặp trên iPhone/Safari hoặc Firefox) không cho phép trang web đọc trực tiếp % pin phần cứng. Bạn hãy mở file này bằng <strong>Chrome / Edge trên Android hoặc máy tính</strong> để đo pin thật 100%, hoặc bật <strong>Chế độ mô phỏng</strong> bên dưới để dùng thử ngay.');
      setSimDrawerOpen(true);
      renderAll();
      return;
    }

    apiSupported = true;
    try {
      batteryApi = await navigator.getBattery();
      apiAccessible = true;
      deviceSourceLabel.textContent = 'Đang đọc trực tiếp từ cảm biến pin thiết bị thật';

      const syncFromReal = (initial) => {
        if (simMode) return;
        chargingTimeSec = batteryApi.chargingTime;
        dischargingTimeSec = batteryApi.dischargingTime;
        handleBatteryStateChange(batteryApi.level * 100, batteryApi.charging, initial);
      };

      syncFromReal(true);

      batteryApi.addEventListener('chargingchange', () => syncFromReal(false));
      batteryApi.addEventListener('levelchange', () => syncFromReal(false));
      batteryApi.addEventListener('chargingtimechange', () => {
        if (!simMode) {
          chargingTimeSec = batteryApi.chargingTime;
          renderAll();
        }
      });
      batteryApi.addEventListener('dischargingtimechange', () => {
        if (!simMode) {
          dischargingTimeSec = batteryApi.dischargingTime;
          renderAll();
        }
      });
    } catch (err) {
      apiAccessible = false;
      deviceSourceLabel.textContent = 'Quyền đọc pin bị hạn chế trong khung xem trước';
      showCompat('Khung xem trước hiện tại chặn quyền truy cập cảm biến pin (<code>getBattery</code>). Hãy mở trực tiếp file HTML này bằng <strong>Chrome / Edge</strong> trên thiết bị thật để chạy chính xác 100%, hoặc bật <strong>Chế độ mô phỏng</strong> bên dưới để kiểm thử.');
      setSimDrawerOpen(true);
      renderAll();
    }
  }

  initBattery();
})();
