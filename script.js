(function () {
  'use strict';

  const STORAGE_KEY = 'vn_battery_monitor_state_v2';
  const CIRCUMFERENCE = 2 * Math.PI * 94; // 590.619

  const defaultState = {
    mode: 'real', // 'real' | 'demo'
    rateUnit: 'hour', // 'hour' | 'min'
    soundEnabled: true,
    theme: 'dark',
    capacityMah: 5000,
    voltageV: 3.85,
    targetLevel: 100,
    // Current battery reading
    level: null, // 0..100 (number with decimals in demo, integer or decimal from API)
    charging: false,
    chargingTimeApi: Infinity,
    dischargingTimeApi: Infinity,
    // Active charging session (persisted across tab close / reboot)
    session: {
      active: false,
      completed: false,
      startTime: null,
      endTime: null,
      startLevel: null,
      currentLevel: null,
      targetLevel: 100,
      avgRatePerHour: 0,
      lastSavedRatePerHour: 0,
      stoppedReason: ''
    },
    // Demo settings
    demo: {
      level: 65,
      ratePerHour: 20.99,
      charging: false,
      lastTickAt: null
    },
    // Persistent history & chart
    chartPoints: [], // { ts, level, charging }
    history: [], // { id, startTime, endTime, startLevel, endLevel, durationSec, avgRatePerHour, status, mode }
    lastSavedAt: null
  };

  let state = loadState();
  let batteryObj = null;
  let realApiSupported = typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function';
  let chartInstance = null;
  let docPipWindow = null;
  let pipLoopTimer = null;
  let mainTickTimer = null;
  let audioCtx = null;
  let confirmResolver = null;
  let lastChartRecordTs = 0;

  // Safe localStorage read/write
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return structuredClone(defaultState);
      const parsed = JSON.parse(raw);
      return {
        ...structuredClone(defaultState),
        ...parsed,
        session: { ...structuredClone(defaultState.session), ...(parsed.session || {}) },
        demo: { ...structuredClone(defaultState.demo), ...(parsed.demo || {}) },
        chartPoints: Array.isArray(parsed.chartPoints) ? parsed.chartPoints.slice(-180) : [],
        history: Array.isArray(parsed.history) ? parsed.history.slice(0, 50) : []
      };
    } catch (err) {
      return structuredClone(defaultState);
    }
  }

  function saveState() {
    try {
      state.lastSavedAt = Date.now();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      updatePersistBadge();
    } catch (err) {
      // Ignore storage quota / iframe restrictions cleanly
    }
  }

  function $(id) {
    return document.getElementById(id);
  }

  function formatDuration(totalSeconds) {
    if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '--:--:--';
    const sec = Math.floor(totalSeconds);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
  }

  function formatClock(ts) {
    if (!ts) return '--:--:--';
    const d = new Date(ts);
    return d.toLocaleTimeString('vi-VN', { hour12: false });
  }

  function formatDateShort(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  function updatePersistBadge() {
    const el = $('persistBadge');
    if (!el || !state.lastSavedAt) return;
    el.textContent = 'Đã lưu tự động lúc ' + formatClock(state.lastSavedAt);
  }

  function showToast(msg, type = 'info') {
    const container = $('toastContainer');
    if (!container) return;
    const colors = {
      info: 'bg-slate-900 text-white border-slate-700',
      success: 'bg-emerald-600 text-white border-emerald-400/50',
      warn: 'bg-amber-600 text-white border-amber-400/50',
      error: 'bg-rose-600 text-white border-rose-400/50'
    };
    const div = document.createElement('div');
    div.className = `toast-enter pointer-events-auto px-3.5 py-2.5 rounded-xl border text-xs font-medium shadow-lg ${colors[type] || colors.info}`;
    div.textContent = msg;
    container.appendChild(div);
    setTimeout(() => {
      div.style.opacity = '0';
      div.style.transition = 'opacity 0.25s';
      setTimeout(() => div.remove(), 260);
    }, 3200);
  }

  function askConfirm(title, message) {
    return new Promise(resolve => {
      confirmResolver = resolve;
      $('confirmTitle').textContent = title;
      $('confirmMessage').textContent = message;
      $('confirmModal').classList.remove('hidden');
    });
  }

  function playChime() {
    if (!state.soundEnabled) return;
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return;
      if (!audioCtx) audioCtx = new AudioCtor();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const notes = [523.25, 659.25, 783.99, 1046.5];
      const now = audioCtx.currentTime;
      notes.forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + i * 0.14);
        gain.gain.setValueAtTime(0.001, now + i * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.18, now + i * 0.14 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.14 + 0.45);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + i * 0.14);
        osc.stop(now + i * 0.14 + 0.5);
      });
    } catch (err) {
      // Ignore audio blocked error
    }
  }

  function applyTheme() {
    const html = document.documentElement;
    if (state.theme === 'dark') {
      html.classList.add('dark');
    } else {
      html.classList.remove('dark');
    }
    const btn = $('btnTheme');
    if (btn) {
      btn.innerHTML = state.theme === 'dark'
        ? '<i data-lucide="sun" class="w-4 h-4"></i>'
        : '<i data-lucide="moon" class="w-4 h-4"></i>';
    }
    refreshIcons();
    updateChartTheme();
  }

  function refreshIcons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  // Compute measured charging rate (% per hour)
  function computeRatePerHour() {
    if (state.mode === 'demo') {
      return state.demo.charging ? Number(state.demo.ratePerHour) : 0;
    }
    const s = state.session;
    if (!s.active || s.startTime == null || state.level == null) {
      if (s.completed && s.avgRatePerHour > 0) return s.avgRatePerHour;
      if (state.charging && Number.isFinite(state.chargingTimeApi) && state.chargingTimeApi > 0 && state.level < 100) {
        return ((100 - state.level) / state.chargingTimeApi) * 3600;
      }
      return 0;
    }
    const elapsedHours = (Date.now() - s.startTime) / 3600000;
    const gained = state.level - s.startLevel;
    if (elapsedHours > 0.008 && gained > 0.05) {
      return gained / elapsedHours;
    }
    // Fallback to native browser chargingTime if just plugged in
    if (Number.isFinite(state.chargingTimeApi) && state.chargingTimeApi > 0 && state.level < 100) {
      return ((100 - state.level) / state.chargingTimeApi) * 3600;
    }
    return s.lastSavedRatePerHour || 0;
  }

  function getAutoVoltage(level, charging) {
    const pct = level != null && Number.isFinite(level) ? Math.max(0, Math.min(100, level)) : 50;
    // Standard Li-ion single-cell voltage curve (approx 3.45V empty -> 4.30V full, +0.08V while charging)
    const baseV = 3.45 + (pct / 100) * 0.85;
    return Math.min(4.40, baseV + (charging ? 0.08 : 0));
  }

  function computeEstimatedWatts(ratePerHour) {
    if (!Number.isFinite(ratePerHour) || ratePerHour <= 0) return 0;
    const autoV = getAutoVoltage(state.level, state.charging);
    const energyWh = 5.0 * autoV;
    return energyWh * (ratePerHour / 100);
  }

  function getPowerTier(ratePerHour) {
    if (ratePerHour <= 0) return 'Chưa phát hiện dòng sạc';
    if (ratePerHour >= 120) return 'Sạc siêu tốc cực đại (Hyper Charge)';
    if (ratePerHour >= 60) return 'Sạc siêu nhanh (Super Fast Charge)';
    if (ratePerHour >= 30) return 'Sạc nhanh (Fast Charge)';
    if (ratePerHour >= 15) return 'Sạc ổn định / Tiêu chuẩn nhanh';
    return 'Sạc chậm / Duy trì pin';
  }

  // Start or resume a charging session
  function startSessionIfNeeded(currentLevel) {
    const s = state.session;
    const target = Math.max(20, Math.min(100, Number(state.targetLevel) || 100));
    if (currentLevel >= target && target === 100) {
      // Already full
      if (s.active) finishSession(currentLevel, 'Đã đầy 100% — Tự động dừng');
      return;
    }
    if (!s.active || s.completed) {
      state.session = {
        active: true,
        completed: false,
        startTime: Date.now(),
        endTime: null,
        startLevel: currentLevel,
        currentLevel: currentLevel,
        targetLevel: target,
        avgRatePerHour: 0,
        lastSavedRatePerHour: 0,
        stoppedReason: ''
      };
      saveState();
      recordChartPoint(currentLevel, true, true);
    }
  }

  function finishSession(finalLevel, reason, isAutoFull = true) {
    const s = state.session;
    if (!s.startTime) return;
    const now = Date.now();
    const durationSec = Math.max(0, (now - s.startTime) / 1000);
    const gained = Math.max(0, finalLevel - (s.startLevel ?? finalLevel));
    const avgRate = durationSec > 1 ? (gained / (durationSec / 3600)) : (state.mode === 'demo' ? state.demo.ratePerHour : 0);

    s.active = false;
    s.completed = isAutoFull;
    s.endTime = now;
    s.currentLevel = finalLevel;
    s.avgRatePerHour = avgRate;
    s.stoppedReason = reason;

    if (state.mode === 'demo') {
      state.demo.charging = false;
    }

    // Add to persistent history
    state.history.unshift({
      id: 'sess_' + now,
      startTime: s.startTime,
      endTime: now,
      startLevel: Number((s.startLevel ?? finalLevel).toFixed(1)),
      endLevel: Number(finalLevel.toFixed(1)),
      durationSec,
      avgRatePerHour: Number(avgRate.toFixed(2)),
      status: reason,
      mode: state.mode
    });
    state.history = state.history.slice(0, 50);

    recordChartPoint(finalLevel, false, true);
    saveState();

    if (isAutoFull) {
      playChime();
      showToast(`Pin đã đạt ${Math.round(finalLevel)}%! Đã tự động dừng tính giờ.`, 'success');
      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          new Notification('Giám Sát Pin Thực Tế', {
            body: `Đã sạc từ ${Math.round(s.startLevel ?? 0)}% đến ${Math.round(finalLevel)}% trong ${formatDuration(durationSec)}. Đã tự dừng thời gian.`
          });
        } catch (_) {}
      }
    }
  }

  function recordChartPoint(level, charging, force = false) {
    const now = Date.now();
    if (!force && now - lastChartRecordTs < 15000) return;
    if (level == null || !Number.isFinite(level)) return;
    lastChartRecordTs = now;
    state.chartPoints.push({ ts: now, level: Number(level.toFixed(2)), charging: Boolean(charging) });
    if (state.chartPoints.length > 180) {
      state.chartPoints = state.chartPoints.slice(-180);
    }
    saveState();
    updateChart();
  }

  // Connect real device Battery Status API
  async function initRealBattery() {
    const notice = $('apiNoticeBanner');
    const noticeText = $('apiNoticeText');

    if (!realApiSupported) {
      notice.classList.remove('hidden');
      noticeText.innerHTML = 'Trình duyệt hiện tại (ví dụ Safari trên iOS hoặc chế độ riêng tư) không cung cấp quyền đọc pin phần cứng (<em>Battery Status API</em>). Ứng dụng đã sẵn sàng ở <strong>Chế độ mô phỏng thử</strong> để bạn trải nghiệm đầy đủ tính giờ, tự dừng 100%, hiển thị <strong>20.99%</strong> và cửa sổ nổi. Trên <strong>Chrome/Edge Android hoặc máy tính</strong>, web sẽ đọc pin thật 100%.';
      if (state.mode === 'real') {
        state.mode = 'demo';
        saveState();
      }
      renderAll();
      return;
    }

    try {
      batteryObj = await navigator.getBattery();
      const syncFromApi = () => {
        if (state.mode !== 'real') return;
        const prevCharging = state.charging;
        const prevLevel = state.level;
        state.level = Math.round(batteryObj.level * 10000) / 100; // 0.00 to 100.00
        state.charging = Boolean(batteryObj.charging);
        state.chargingTimeApi = batteryObj.chargingTime;
        state.dischargingTimeApi = batteryObj.dischargingTime;

        const target = Math.max(20, Math.min(100, Number(state.targetLevel) || 100));

        if (state.charging) {
          if (state.level >= target) {
            if (state.session.active) {
              finishSession(state.level, `Đầy ${target}% — Tự động dừng`, true);
            }
          } else {
            startSessionIfNeeded(state.level);
          }
        } else if (prevCharging && !state.charging && state.session.active) {
          finishSession(state.level, 'Đã ngắt sạc giữa chừng', false);
        }

        if (prevLevel !== state.level || prevCharging !== state.charging) {
          recordChartPoint(state.level, state.charging, true);
        }
        saveState();
        renderAll();
      };

      batteryObj.addEventListener('levelchange', syncFromApi);
      batteryObj.addEventListener('chargingchange', syncFromApi);
      batteryObj.addEventListener('chargingtimechange', syncFromApi);
      batteryObj.addEventListener('dischargingtimechange', syncFromApi);

      notice.classList.add('hidden');
      if (state.mode === 'real') {
        syncFromApi();
      }
    } catch (err) {
      notice.classList.remove('hidden');
      noticeText.textContent = 'Không thể truy cập Battery API trong môi trường hiện tại. Vui lòng mở file trên Chrome/Edge hoặc dùng chế độ Mô phỏng thử.';
      if (state.mode === 'real') {
        state.mode = 'demo';
        saveState();
      }
    }
    renderAll();
  }

  // Main 1-second loop (handles accurate timestamp timer & demo tick)
  function tick() {
    const now = Date.now();

    if (state.mode === 'demo') {
      if (state.demo.charging) {
        const dtSec = state.demo.lastTickAt ? Math.min(5, (now - state.demo.lastTickAt) / 1000) : 1;
        state.demo.lastTickAt = now;
        // Demo speed is realistic scaled smoothly (x60 visual speed so user can watch % climb cleanly, while rate shows exact XX.XX%)
        // Wait: let's keep the demo rate visually observable at a clear pace (~12x time scale on tick)
        const gainPerSec = (Number(state.demo.ratePerHour) / 3600) * 12;
        const nextLevel = Math.min(100, Number(state.demo.level) + gainPerSec * dtSec);
        state.demo.level = nextLevel;
        state.level = nextLevel;
        state.charging = true;
        state.session.currentLevel = nextLevel;

        const target = Math.max(20, Math.min(100, Number(state.targetLevel) || 100));
        if (nextLevel >= target) {
          state.demo.level = target;
          state.level = target;
          state.charging = false;
          finishSession(target, `Đầy ${target}% — Tự động dừng`, true);
        } else {
          recordChartPoint(nextLevel, true, false);
        }
      } else {
        state.demo.lastTickAt = now;
        state.level = Number(state.demo.level);
        state.charging = false;
      }
    } else {
      // Real mode: keep session current level updated
      if (state.session.active && state.level != null) {
        state.session.currentLevel = state.level;
        const r = computeRatePerHour();
        if (r > 0) state.session.lastSavedRatePerHour = r;
      }
      if (state.level != null) {
        recordChartPoint(state.level, state.charging, false);
      }
    }

    renderAll();
    updateDocPiPContent();
    drawPiPCanvas();
  }

  // Render all UI elements cleanly
  function renderAll() {
    const level = state.level != null && Number.isFinite(state.level) ? state.level : null;
    const charging = Boolean(state.charging);
    const s = state.session;
    const target = Math.max(20, Math.min(100, Number(state.targetLevel) || 100));

    // Mode badges & toggle
    const isReal = state.mode === 'real';
    $('modeBadgeText').textContent = isReal
      ? (charging ? 'Thiết bị thật • Đang sạc' : 'Thiết bị thật • Đã kết nối')
      : (charging ? 'Mô phỏng thử • Đang sạc' : 'Mô phỏng thử');
    $('sourceLabel').innerHTML = isReal
      ? '<i data-lucide="cpu" class="w-3.5 h-3.5"></i> Nguồn: Thiết bị thật (Battery API)'
      : '<i data-lucide="flask-conical" class="w-3.5 h-3.5"></i> Nguồn: Dữ liệu mô phỏng thử';

    $('btnModeReal').className = isReal
      ? 'px-3 py-1 rounded-lg text-xs font-bold bg-emerald-600 text-white shadow-sm cursor-pointer'
      : 'px-3 py-1 rounded-lg text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-surface-800 cursor-pointer';
    $('btnModeDemo').className = !isReal
      ? 'px-3 py-1 rounded-lg text-xs font-bold bg-indigo-600 text-white shadow-sm cursor-pointer'
      : 'px-3 py-1 rounded-lg text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-surface-800 cursor-pointer';

    $('demoControls').classList.toggle('hidden', isReal);
    $('demoLevelLabel').textContent = Math.round(state.demo.level) + '%';
    $('demoRateLabel').textContent = Number(state.demo.ratePerHour).toFixed(2) + '%';
    $('btnDemoToggleCharge').textContent = state.demo.charging ? 'Tạm dừng sạc thử' : 'Bắt đầu sạc thử';

    // Gauge
    const displayLevel = level != null ? (Number.isInteger(level) ? String(level) : level.toFixed(1)) : '--';
    $('batteryLevelText').textContent = displayLevel;

    const pctClamped = level != null ? Math.max(0, Math.min(100, level)) : 0;
    const offset = CIRCUMFERENCE * (1 - pctClamped / 100);
    const gauge = $('gaugeProgress');
    gauge.style.strokeDashoffset = String(offset);

    if (charging || (s.completed && pctClamped >= target)) {
      gauge.setAttribute('stroke', 'url(#chargeGrad)');
      gauge.classList.add('charging-glow');
    } else if (pctClamped <= 20) {
      gauge.setAttribute('stroke', 'url(#lowGrad)');
      gauge.classList.remove('charging-glow');
    } else if (pctClamped <= 45) {
      gauge.setAttribute('stroke', 'url(#warnGrad)');
      gauge.classList.remove('charging-glow');
    } else {
      gauge.setAttribute('stroke', 'url(#chargeGrad)');
      gauge.classList.remove('charging-glow');
    }

    $('boltIconWrap').classList.toggle('hidden', !charging);

    // Status pill
    const statusPill = $('statusPill');
    const timerStateTag = $('timerStateTag');
    if (s.completed && pctClamped >= target) {
      statusPill.textContent = `ĐẦY ${target}%`;
      statusPill.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500 text-white';
      $('gaugeSubtext').textContent = 'Đã tự động dừng tính giờ';
      timerStateTag.textContent = 'Hoàn tất • Đã dừng giờ';
      timerStateTag.classList.remove('hidden');
    } else if (charging) {
      statusPill.textContent = 'ĐANG SẠC';
      statusPill.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/20 text-emerald-600 dark:text-emerald-400';
      $('gaugeSubtext').textContent = 'Đang nạp năng lượng';
      timerStateTag.textContent = 'Tự động tính thời gian';
      timerStateTag.classList.remove('hidden');
    } else {
      statusPill.textContent = 'KHÔNG SẠC';
      statusPill.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-200 dark:bg-surface-800 text-slate-600 dark:text-slate-300';
      $('gaugeSubtext').textContent = 'Đang sử dụng pin';
      timerStateTag.classList.add('hidden');
    }

    // Full charge auto-stop banner
    const fullBanner = $('fullChargeBanner');
    if (s.completed && s.endTime) {
      fullBanner.classList.remove('hidden');
      const dur = Math.max(0, (s.endTime - s.startTime) / 1000);
      $('fullChargeSummary').textContent = `Sạc từ ${Math.round(s.startLevel ?? 0)}% đến ${Math.round(s.currentLevel ?? target)}% trong ${formatDuration(dur)} • Hoàn tất lúc ${formatClock(s.endTime)}`;
    } else {
      fullBanner.classList.add('hidden');
    }

    // Range display: Sạc từ -% đến -%
    const startLvl = s.startLevel != null ? s.startLevel : (level != null ? level : null);
    const endLvl = s.completed ? (s.currentLevel ?? target) : target;
    const curLvl = level != null ? level : 0;

    if (startLvl != null) {
      $('chargeRangeText').textContent = `Sạc từ ${Math.round(startLvl)}% đến ${Math.round(endLvl)}%`;
      $('rangeStartVal').textContent = `${Math.round(startLvl)}%`;
      const delta = Math.max(0, curLvl - startLvl);
      $('rangeDeltaVal').textContent = `+${delta.toFixed(2)}%`;
      $('rangeTargetVal').textContent = `${Math.round(target)}%`;
      $('rangeStartBar').style.width = `${Math.min(100, startLvl)}%`;
      $('rangeAddedBar').style.left = `${Math.min(100, startLvl)}%`;
      $('rangeAddedBar').style.width = `${Math.min(100 - startLvl, delta)}%`;
    } else {
      $('chargeRangeText').textContent = 'Sạc từ --% đến --%';
    }

    // Super-Fast Charging Power (20.99% precision formatting)
    const ratePerHour = computeRatePerHour();
    const displayRate = state.rateUnit === 'hour' ? ratePerHour : ratePerHour / 60;
    const unitLabel = state.rateUnit === 'hour' ? '/ giờ' : '/ phút';
    $('powerRateValue').textContent = `${(Number.isFinite(displayRate) ? displayRate : 0).toFixed(2)}%`;
    $('powerRateUnit').textContent = unitLabel;
    $('btnToggleRateUnit').textContent = state.rateUnit === 'hour' ? 'Đổi sang %/phút' : 'Đổi sang %/giờ';
    $('powerTierText').textContent = charging ? getPowerTier(ratePerHour) : (s.completed ? 'Phiên sạc đã hoàn tất' : 'Cắm sạc để đo công suất thực');

    const watts = computeEstimatedWatts(ratePerHour);
    $('wattEstimateText').textContent = watts > 0 ? `${watts.toFixed(2)} W` : '-- W';
    $('wattBasisText').textContent = 'Tham khảo theo %/giờ';

    // Timers
    let elapsedSec = 0;
    if (s.startTime) {
      elapsedSec = s.active ? (Date.now() - s.startTime) / 1000 : ((s.endTime || Date.now()) - s.startTime) / 1000;
    }
    $('elapsedTimer').textContent = s.startTime ? formatDuration(elapsedSec) : '00:00:00';
    $('startTimeText').textContent = s.startTime ? formatClock(s.startTime) : '--:--:--';
    $('startDateText').textContent = s.startTime ? formatDateShort(s.startTime) : 'Chưa có phiên sạc';

    if (s.completed && s.endTime) {
      $('timerNote').textContent = 'Đã tự động dừng khi đầy pin';
      $('remainingTimer').textContent = '00:00:00';
      $('remainingNote').textContent = 'Đã sạc đầy mục tiêu';
      $('etaClockText').textContent = formatClock(s.endTime);
      $('etaClockNote').textContent = 'Thời điểm hoàn tất thực tế';
    } else if (charging && level != null && level < target) {
      $('timerNote').textContent = 'Đang chạy theo mốc timestamp thực';
      let remSec = Infinity;
      if (state.mode === 'demo' && ratePerHour > 0) {
        remSec = ((target - level) / ratePerHour) * 3600;
      } else if (Number.isFinite(state.chargingTimeApi) && state.chargingTimeApi > 0 && target === 100) {
        remSec = state.chargingTimeApi;
      } else if (ratePerHour > 0) {
        remSec = ((target - level) / ratePerHour) * 3600;
      }
      $('remainingTimer').textContent = Number.isFinite(remSec) ? formatDuration(remSec) : 'Đang tính...';
      $('remainingNote').textContent = Number.isFinite(remSec) ? `Còn ${(target - level).toFixed(1)}% để đầy` : 'Chờ thêm dữ liệu % pin';
      $('etaClockText').textContent = Number.isFinite(remSec) ? formatClock(Date.now() + remSec * 1000) : '--:--:--';
      $('etaClockNote').textContent = Number.isFinite(remSec) ? 'Dự kiến theo tốc độ hiện tại' : 'Chưa đủ dữ liệu';
    } else {
      $('timerNote').textContent = 'Tự chạy khi cắm sạc, dừng ở ' + target + '%';
      $('remainingTimer').textContent = '--:--:--';
      $('remainingNote').textContent = 'Chưa cắm sạc';
      $('etaClockText').textContent = '--:--:--';
      $('etaClockNote').textContent = 'Tự động cập nhật khi sạc';
    }

    // Update In-page Mini Floating Widget
    $('miniLevel').textContent = displayLevel;
    $('miniRate').textContent = `${(Number.isFinite(displayRate) ? displayRate : 0).toFixed(2)}%`;
    $('miniRange').textContent = startLvl != null ? `${Math.round(startLvl)}% → ${Math.round(endLvl)}%` : '--% → --%';
    $('miniTimer').textContent = s.startTime ? formatDuration(elapsedSec) : '00:00:00';
    $('miniBar').style.width = `${pctClamped}%`;

    // History table & chart count
    $('chartPointCount').textContent = String(state.chartPoints.length);
    renderHistory();
  }

  function renderHistory() {
    const tbody = $('historyTableBody');
    const list = state.history || [];
    $('historyCount').textContent = `${list.length} phiên`;
    if (!list.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="py-6 text-center text-slate-400">Chưa có phiên sạc nào được ghi lại. Hãy cắm sạc hoặc bật chế độ Mô phỏng để bắt đầu.</td></tr>';
      return;
    }
    tbody.innerHTML = list.map(item => {
      const isDone = item.status.includes('Đầy');
      const badgeClass = isDone
        ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
        : 'bg-amber-500/15 text-amber-600 dark:text-amber-400';
      return `
        <tr class="hover:bg-slate-50 dark:hover:bg-surface-850/60 transition">
          <td class="py-2.5 pr-4 whitespace-nowrap tabular-nums">
            <div class="font-semibold">${formatClock(item.startTime)}</div>
            <div class="text-[11px] text-slate-400">${formatDateShort(item.startTime)}${item.mode === 'demo' ? ' • Thử' : ''}</div>
          </td>
          <td class="py-2.5 px-3 whitespace-nowrap font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
            ${Math.round(item.startLevel)}% → ${Math.round(item.endLevel)}%
          </td>
          <td class="py-2.5 px-3 whitespace-nowrap font-mono tabular-nums">${formatDuration(item.durationSec)}</td>
          <td class="py-2.5 px-3 whitespace-nowrap font-bold tabular-nums">${Number(item.avgRatePerHour || 0).toFixed(2)}%/h</td>
          <td class="py-2.5 pl-3 whitespace-nowrap">
            <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${badgeClass}">${item.status}</span>
          </td>
        </tr>
      `;
    }).join('');
  }

  // Chart.js Initialization
  function initChart() {
    const canvas = $('batteryChart');
    if (!canvas || !window.Chart) return;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, 0, 260);
    grad.addColorStop(0, 'rgba(16, 185, 129, 0.35)');
    grad.addColorStop(1, 'rgba(16, 185, 129, 0.0)');

    chartInstance = new Chart(ctx, {
      type: 'line',
      data: {
        labels: state.chartPoints.map(p => formatClock(p.ts)),
        datasets: [{
          label: 'Pin (%)',
          data: state.chartPoints.map(p => p.level),
          borderColor: '#10b981',
          backgroundColor: grad,
          borderWidth: 2.5,
          fill: true,
          tension: 0.32,
          pointRadius: state.chartPoints.length > 40 ? 0 : 2.5,
          pointHoverRadius: 5,
          pointBackgroundColor: '#34d399'
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: ctx => ` Pin: ${Number(ctx.parsed.y).toFixed(2)}%`
            }
          }
        },
        scales: {
          y: {
            min: 0,
            max: 100,
            ticks: {
              color: state.theme === 'dark' ? '#94a3b8' : '#475569',
              callback: v => v + '%'
            },
            grid: {
              color: state.theme === 'dark' ? 'rgba(148,163,184,0.12)' : 'rgba(15,23,42,0.08)'
            }
          },
          x: {
            ticks: {
              color: state.theme === 'dark' ? '#94a3b8' : '#475569',
              maxTicksLimit: 8
            },
            grid: { display: false }
          }
        }
      }
    });
  }

  function updateChart() {
    if (!chartInstance) return;
    chartInstance.data.labels = state.chartPoints.map(p => formatClock(p.ts));
    chartInstance.data.datasets[0].data = state.chartPoints.map(p => p.level);
    chartInstance.data.datasets[0].pointRadius = state.chartPoints.length > 40 ? 0 : 2.5;
    chartInstance.update('none');
  }

  function updateChartTheme() {
    if (!chartInstance) return;
    const tickColor = state.theme === 'dark' ? '#94a3b8' : '#475569';
    const gridColor = state.theme === 'dark' ? 'rgba(148,163,184,0.12)' : 'rgba(15,23,42,0.08)';
    chartInstance.options.scales.y.ticks.color = tickColor;
    chartInstance.options.scales.x.ticks.color = tickColor;
    chartInstance.options.scales.y.grid.color = gridColor;
    chartInstance.update('none');
  }

  // ===== REAL FLOATING WINDOWS =====
  function checkPiPSupport() {
    const hasDocPiP = 'documentPictureInPicture' in window;
    const hasVideoPiP = document.pictureInPictureEnabled && 'requestPictureInPicture' in HTMLVideoElement.prototype;
    const badge = $('pipSupportBadge');
    if (hasDocPiP) {
      badge.textContent = 'Hỗ trợ Document PiP';
      badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400';
    } else if (hasVideoPiP) {
      badge.textContent = 'Hỗ trợ Video PiP';
      badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400';
    } else {
      badge.textContent = 'Dùng Mini kéo thả';
      badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400';
    }
  }

  // 1. Real OS-level Document Picture-in-Picture (outside browser)
  async function openDocumentPiP() {
    if (!('documentPictureInPicture' in window)) {
      showToast('Trình duyệt không hỗ trợ Document PiP — đang mở Video PiP...', 'warn');
      await openVideoPiP();
      return;
    }
    try {
      if (docPipWindow && !docPipWindow.closed) {
        docPipWindow.close();
        docPipWindow = null;
        return;
      }
      docPipWindow = await window.documentPictureInPicture.requestWindow({
        width: 300,
        height: 175
      });
      docPipWindow.document.body.style.cssText = 'margin:0;background:#070b14;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;overflow:hidden;';
      docPipWindow.document.body.innerHTML = `
        <div style="width:100%;padding:14px 16px;box-sizing:border-box;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <span id="pStatus" style="font-size:11px;font-weight:700;color:#34d399;letter-spacing:.04em;">ĐANG SẠC</span>
            <span id="pRate" style="font-size:12px;font-weight:800;color:#fbbf24;font-variant-numeric:tabular-nums;">0.00%</span>
          </div>
          <div style="display:flex;align-items:baseline;justify-content:space-between;">
            <div style="font-size:44px;font-weight:900;line-height:1;font-variant-numeric:tabular-nums;"><span id="pLevel">--</span><span style="font-size:20px;color:#94a3b8;">%</span></div>
            <div style="text-align:right;">
              <div id="pTimer" style="font-size:16px;font-weight:700;font-family:ui-monospace,monospace;font-variant-numeric:tabular-nums;">00:00:00</div>
              <div id="pRange" style="font-size:11px;color:#94a3b8;font-variant-numeric:tabular-nums;">--% → --%</div>
            </div>
          </div>
          <div style="margin-top:12px;height:8px;width:100%;background:#1e293b;border-radius:999px;overflow:hidden;">
            <div id="pBar" style="height:100%;width:0%;background:linear-gradient(90deg,#10b981,#38bdf8);transition:width .4s;"></div>
          </div>
        </div>
      `;
      docPipWindow.addEventListener('pagehide', () => { docPipWindow = null; });
      updateDocPiPContent();
      showToast('Đã bật cửa sổ nổi thật thoát khỏi trình duyệt!', 'success');
    } catch (err) {
      showToast('Không thể mở Document PiP — chuyển sang Video PiP...', 'warn');
      await openVideoPiP();
    }
  }

  function updateDocPiPContent() {
    if (!docPipWindow || docPipWindow.closed) return;
    const d = docPipWindow.document;
    const level = state.level != null ? Math.round(state.level) : '--';
    const rate = computeRatePerHour();
    const dispRate = state.rateUnit === 'hour' ? rate : rate / 60;
    const s = state.session;
    const target = Number(state.targetLevel) || 100;
    const elapsed = s.startTime ? (s.active ? (Date.now() - s.startTime) / 1000 : ((s.endTime || Date.now()) - s.startTime) / 1000) : 0;

    if (d.getElementById('pLevel')) d.getElementById('pLevel').textContent = String(level);
    if (d.getElementById('pRate')) d.getElementById('pRate').textContent = `${dispRate.toFixed(2)}%`;
    if (d.getElementById('pTimer')) d.getElementById('pTimer').textContent = formatDuration(elapsed);
    if (d.getElementById('pStatus')) {
      d.getElementById('pStatus').textContent = s.completed ? `ĐẦY ${target}%` : (state.charging ? '⚡ ĐANG SẠC' : 'GIÁM SÁT PIN');
    }
    if (d.getElementById('pRange')) {
      const st = s.startLevel != null ? Math.round(s.startLevel) : (state.level != null ? Math.round(state.level) : '--');
      d.getElementById('pRange').textContent = `${st}% → ${target}%`;
    }
    if (d.getElementById('pBar')) d.getElementById('pBar').style.width = `${Math.max(0, Math.min(100, state.level || 0))}%`;
  }

  // 2. Universal OS Video PiP via Canvas Stream
  function drawPiPCanvas() {
    const canvas = $('pipCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    ctx.fillStyle = '#070b14';
    ctx.fillRect(0, 0, w, h);

    const level = state.level != null ? state.level : 0;
    const rate = computeRatePerHour();
    const dispRate = state.rateUnit === 'hour' ? rate : rate / 60;
    const s = state.session;
    const target = Number(state.targetLevel) || 100;
    const elapsed = s.startTime ? (s.active ? (Date.now() - s.startTime) / 1000 : ((s.endTime || Date.now()) - s.startTime) / 1000) : 0;

    // Status
    ctx.fillStyle = s.completed ? '#34d399' : (state.charging ? '#10b981' : '#94a3b8');
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.fillText(s.completed ? `ĐẦY ${target}% - ĐÃ DỪNG` : (state.charging ? 'ĐANG SẠC SIÊU NHANH' : 'GIÁM SÁT PIN'), 28, 46);

    // Rate 20.99%
    ctx.fillStyle = '#fbbf24';
    ctx.font = 'bold 24px ui-monospace, monospace';
    const rateTxt = `${dispRate.toFixed(2)}%`;
    const rm = ctx.measureText(rateTxt);
    ctx.fillText(rateTxt, w - 28 - rm.width, 46);

    // Big %
    ctx.fillStyle = '#ffffff';
    ctx.font = '900 92px system-ui, sans-serif';
    ctx.fillText(`${Math.round(level)}%`, 26, 152);

    // Timer & range
    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 28px ui-monospace, monospace';
    const tTxt = formatDuration(elapsed);
    const tm = ctx.measureText(tTxt);
    ctx.fillText(tTxt, w - 28 - tm.width, 120);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 20px system-ui, sans-serif';
    const st = s.startLevel != null ? Math.round(s.startLevel) : Math.round(level);
    const rgTxt = `${st}% → ${target}%`;
    const rgm = ctx.measureText(rgTxt);
    ctx.fillText(rgTxt, w - 28 - rgm.width, 152);

    // Progress bar
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(28, 198, w - 56, 22);
    const grad = ctx.createLinearGradient(28, 0, w - 28, 0);
    grad.addColorStop(0, '#10b981');
    grad.addColorStop(1, '#38bdf8');
    ctx.fillStyle = grad;
    ctx.fillRect(28, 198, (w - 56) * Math.max(0, Math.min(1, level / 100)), 22);
  }

  async function openVideoPiP() {
    drawPiPCanvas();
    const canvas = $('pipCanvas');
    const video = $('pipVideo');
    if (!('requestPictureInPicture' in video) || !canvas.captureStream) {
      $('miniWidget').classList.remove('hidden');
      showToast('Trình duyệt chặn PiP hệ thống — đã mở cửa sổ nổi mini.', 'info');
      return;
    }
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        return;
      }
      const stream = canvas.captureStream(5);
      video.srcObject = stream;
      await video.play();
      await video.requestPictureInPicture();
      showToast('Đã bật cửa sổ nổi Video PiP!', 'success');
    } catch (err) {
      $('miniWidget').classList.remove('hidden');
      showToast('PiP bị chặn trên màn hình này — đã bật cửa sổ nổi mini kéo thả.', 'warn');
    }
  }

  // Draggable mini widget
  function initDraggableMini() {
    const widget = $('miniWidget');
    const handle = $('miniWidgetHandle');
    let dragging = false, startX = 0, startY = 0, origLeft = 0, origTop = 0;

    handle.addEventListener('pointerdown', e => {
      dragging = true;
      const rect = widget.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      widget.style.right = 'auto';
      widget.style.bottom = 'auto';
      widget.style.left = origLeft + 'px';
      widget.style.top = origTop + 'px';
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', e => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const maxL = window.innerWidth - widget.offsetWidth - 8;
      const maxT = window.innerHeight - widget.offsetHeight - 8;
      widget.style.left = Math.max(8, Math.min(maxL, origLeft + dx)) + 'px';
      widget.style.top = Math.max(8, Math.min(maxT, origTop + dy)) + 'px';
    });
    handle.addEventListener('pointerup', () => { dragging = false; });
  }

  // Event Bindings
  function bindEvents() {
    $('btnTheme').addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      saveState();
      applyTheme();
    });

    $('btnSound').addEventListener('click', () => {
      state.soundEnabled = !state.soundEnabled;
      saveState();
      $('btnSound').innerHTML = state.soundEnabled
        ? '<i data-lucide="volume-2" class="w-4 h-4"></i>'
        : '<i data-lucide="volume-x" class="w-4 h-4"></i>';
      refreshIcons();
      showToast(state.soundEnabled ? 'Đã bật âm báo đầy pin' : 'Đã tắt âm báo đầy pin');
    });

    $('btnFloatPrimary').addEventListener('click', () => openDocumentPiP());
    $('btnDocPiP').addEventListener('click', () => openDocumentPiP());
    $('btnVideoPiP').addEventListener('click', () => openVideoPiP());
    $('btnMiniWidget').addEventListener('click', () => {
      $('miniWidget').classList.toggle('hidden');
    });
    $('btnCloseMini').addEventListener('click', () => {
      $('miniWidget').classList.add('hidden');
    });

    $('btnToggleRateUnit').addEventListener('click', () => {
      state.rateUnit = state.rateUnit === 'hour' ? 'min' : 'hour';
      saveState();
      renderAll();
    });

    $('btnModeReal').addEventListener('click', () => {
      if (!realApiSupported) {
        showToast('Trình duyệt này không hỗ trợ Battery API thật. Hãy dùng Chrome/Edge.', 'warn');
        return;
      }
      state.mode = 'real';
      saveState();
      if (batteryObj) {
        state.level = Math.round(batteryObj.level * 10000) / 100;
        state.charging = Boolean(batteryObj.charging);
      }
      renderAll();
    });

    $('btnModeDemo').addEventListener('click', () => {
      state.mode = 'demo';
      state.level = state.demo.level;
      state.charging = state.demo.charging;
      saveState();
      renderAll();
    });

    $('inputTarget').addEventListener('input', e => {
      const val = Math.max(20, Math.min(100, Number(e.target.value) || 100));
      state.targetLevel = val;
      saveState();
      renderAll();
    });

    // Demo Controls
    $('demoLevelSlider').addEventListener('input', e => {
      const val = Number(e.target.value);
      state.demo.level = val;
      state.level = val;
      if (state.session.active && state.mode === 'demo') {
        state.session.startLevel = Math.min(state.session.startLevel ?? val, val);
      }
      saveState();
      renderAll();
    });

    $('demoRateSlider').addEventListener('input', e => {
      state.demo.ratePerHour = Number(e.target.value);
      saveState();
      renderAll();
    });

    $('btnDemoPresetFast').addEventListener('click', () => {
      state.demo.ratePerHour = 20.99;
      $('demoRateSlider').value = '20.99';
      state.rateUnit = 'hour';
      saveState();
      renderAll();
      showToast('Đã đặt tốc độ sạc mẫu 20.99%/giờ', 'info');
    });

    $('btnDemoToggleCharge').addEventListener('click', () => {
      if (!state.demo.charging) {
        if (state.demo.level >= (state.targetLevel || 100)) {
          state.demo.level = 60;
          $('demoLevelSlider').value = '60';
        }
        state.demo.charging = true;
        state.demo.lastTickAt = Date.now();
        state.charging = true;
        state.level = state.demo.level;
        startSessionIfNeeded(state.demo.level);
      } else {
        state.demo.charging = false;
        state.charging = false;
        finishSession(state.demo.level, 'Tạm dừng thủ công', false);
      }
      saveState();
      renderAll();
    });

    $('btnDemoBoost99').addEventListener('click', () => {
      state.demo.level = 98;
      state.level = 98;
      $('demoLevelSlider').value = '98';
      if (!state.demo.charging) {
        state.demo.charging = true;
        state.demo.lastTickAt = Date.now();
        state.charging = true;
        startSessionIfNeeded(98);
      }
      saveState();
      renderAll();
      showToast('Đã nhảy tới 98% — chờ vài giây để xem tự động dừng ở 100%', 'info');
    });

    $('btnResetSession').addEventListener('click', () => {
      state.session = structuredClone(defaultState.session);
      if (state.charging && state.level != null && state.level < (state.targetLevel || 100)) {
        startSessionIfNeeded(state.level);
      }
      saveState();
      renderAll();
      showToast('Đã đặt lại phiên sạc hiện tại');
    });

    $('btnDismissFull').addEventListener('click', () => {
      state.session = structuredClone(defaultState.session);
      saveState();
      renderAll();
    });

    $('btnClearChart').addEventListener('click', () => {
      state.chartPoints = state.level != null ? [{ ts: Date.now(), level: state.level, charging: state.charging }] : [];
      saveState();
      updateChart();
      showToast('Đã làm mới biểu đồ');
    });

    $('btnClearHistory').addEventListener('click', async () => {
      const ok = await askConfirm('Xóa toàn bộ lịch sử?', 'Hành động này sẽ xóa các phiên sạc đã lưu trên thiết bị này.');
      if (!ok) return;
      state.history = [];
      saveState();
      renderAll();
      showToast('Đã xóa lịch sử sạc');
    });

    $('btnExportData').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `giam-sat-pin-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast('Đã tải xuống file sao lưu JSON', 'success');
    });

    $('inputImportData').addEventListener('change', e => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result));
          state = {
            ...structuredClone(defaultState),
            ...parsed,
            session: { ...structuredClone(defaultState.session), ...(parsed.session || {}) },
            demo: { ...structuredClone(defaultState.demo), ...(parsed.demo || {}) },
            chartPoints: Array.isArray(parsed.chartPoints) ? parsed.chartPoints : [],
            history: Array.isArray(parsed.history) ? parsed.history : []
          };
          saveState();
          applyTheme();
          updateChart();
          renderAll();
          showToast('Khôi phục dữ liệu thành công!', 'success');
        } catch {
          showToast('File JSON không hợp lệ', 'error');
        }
      };
      reader.readAsText(file);
      e.target.value = '';
    });

    // Confirm modal buttons
    $('confirmCancel').addEventListener('click', () => {
      $('confirmModal').classList.add('hidden');
      if (confirmResolver) confirmResolver(false);
      confirmResolver = null;
    });
    $('confirmOk').addEventListener('click', () => {
      $('confirmModal').classList.add('hidden');
      if (confirmResolver) confirmResolver(true);
      confirmResolver = null;
    });

    // Persist immediately on screen lock / tab close / backgrounding
    window.addEventListener('pagehide', saveState);
    window.addEventListener('beforeunload', saveState);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) saveState();
      else tick(); // Re-sync immediately when returning from sleep/lock screen
    });
  }

  // Boot app
  function init() {
    $('inputTarget').value = String(state.targetLevel);
    $('demoLevelSlider').value = String(Math.round(state.demo.level));
    $('demoRateSlider').value = String(state.demo.ratePerHour);
    $('btnSound').innerHTML = state.soundEnabled
      ? '<i data-lucide="volume-2" class="w-4 h-4"></i>'
      : '<i data-lucide="volume-x" class="w-4 h-4"></i>';

    applyTheme();
    checkPiPSupport();
    initChart();
    initDraggableMini();
    bindEvents();
    updatePersistBadge();
    initRealBattery();

    if (mainTickTimer) clearInterval(mainTickTimer);
    mainTickTimer = setInterval(tick, 1000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
