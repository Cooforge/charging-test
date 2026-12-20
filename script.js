(function () {
  'use strict';

  const STORAGE_KEY = 'battery_monitor_pro_state_v1';
  const MAX_HISTORY = 120;
  const CIRCUMFERENCE = 2 * Math.PI * 92; // 578.053

  // ======================== DEFAULT STATE ========================
  function defaultState() {
    return {
      version: 1,
      theme: 'dark',
      mode: 'real', // 'real' | 'sim'
      settings: {
        sound: true,
        targetPct: 80,
        wakeLock: false
      },
      sim: {
        level: 10,
        isCharging: false,
        offsetMs: 0, // simulated clock offset so users can test fast charging & power-off
        autoSpeed: 0
      },
      currentSession: null,
      // currentSession shape:
      // {
      //   id, source: 'real'|'sim', active: bool,
      //   startTime: ms, endTime: ms|null, lastSeenAt: ms,
      //   startLevel: int, currentLevel: int, endLevel: int|null,
      //   stopReason: 'charging'|'full_100'|'unplugged'|'manual'|null,
      //   targetAlerted: bool,
      //   points: [{ level: int, timestamp: ms }]
      // }
      lastSession: null,
      history: []
    };
  }

  // ======================== STORAGE HELPERS ========================
  function safeLoadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const base = defaultState();
      return {
        ...base,
        ...parsed,
        settings: { ...base.settings, ...(parsed.settings || {}) },
        sim: { ...base.sim, ...(parsed.sim || {}) },
        history: Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_HISTORY) : []
      };
    } catch (err) {
      return defaultState();
    }
  }

  let state = safeLoadState();
  let lastSavedAt = Date.now();
  let storageAvailable = true;

  function saveState() {
    try {
      lastSavedAt = Date.now();
      if (state.currentSession && state.currentSession.active) {
        state.currentSession.lastSeenAt = nowMs();
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      storageAvailable = true;
    } catch (err) {
      storageAvailable = false;
    }
    updateSaveHeader();
  }

  function nowMs() {
    return state.mode === 'sim' ? Date.now() + (state.sim.offsetMs || 0) : Date.now();
  }

  // ======================== LIVE DEVICE SENSOR ========================
  let batteryObj = null;
  let batteryApiSupported = typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function';
  let wakeLockSentinel = null;
  let uiInterval = null;
  let saveInterval = null;
  let simAutoInterval = null;
  let liveHardware = {
    level: null,
    isCharging: null,
    chargingTime: Infinity,
    dischargingTime: Infinity
  };

  // ======================== DOM HELPERS ========================
  const $ = (id) => document.getElementById(id);

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '--:--:--';
    const totalSec = Math.round(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }

  function formatShortDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '--';
    const totalSec = Math.round(ms / 1000);
    if (totalSec < 60) return `${totalSec}s`;
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}g ${m}p ${s}s`;
    return `${m}p ${String(s).padStart(2, '0')}s`;
  }

  function formatClock(ms) {
    if (!Number.isFinite(ms)) return '--:--:--';
    const d = new Date(ms);
    return d.toLocaleTimeString('vi-VN', { hour12: false });
  }

  function formatDate(ms) {
    if (!Number.isFinite(ms)) return '--/--/----';
    const d = new Date(ms);
    return d.toLocaleDateString('vi-VN');
  }

  function formatDateTime(ms) {
    if (!Number.isFinite(ms)) return '--';
    return `${formatClock(ms)} ${formatDate(ms)}`;
  }

  function stopReasonLabel(reason) {
    switch (reason) {
      case 'charging': return { text: 'Đang sạc', cls: 'badge-green' };
      case 'full_100': return { text: 'Đầy 100% (tự dừng)', cls: 'badge-cyan' };
      case 'unplugged': return { text: 'Rút sạc (tự dừng)', cls: 'badge-amber' };
      case 'manual': return { text: 'Chốt thủ công', cls: 'badge-blue' };
      default: return { text: 'Chưa sạc', cls: 'badge-amber' };
    }
  }

  // ======================== SOUND (WEB AUDIO) ========================
  function playTone(type) {
    if (!state.settings.sound) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);

      if (type === 'plug') {
        osc.frequency.setValueAtTime(523.25, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(783.99, ctx.currentTime + 0.14);
        gain.gain.setValueAtTime(0.08, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
        osc.start();
        osc.stop(ctx.currentTime + 0.26);
      } else if (type === 'full') {
        osc.frequency.setValueAtTime(659.25, ctx.currentTime);
        osc.frequency.setValueAtTime(783.99, ctx.currentTime + 0.12);
        osc.frequency.setValueAtTime(1046.5, ctx.currentTime + 0.24);
        gain.gain.setValueAtTime(0.09, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.48);
        osc.start();
        osc.stop(ctx.currentTime + 0.5);
      } else if (type === 'unplug') {
        osc.frequency.setValueAtTime(440, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(293.66, ctx.currentTime + 0.18);
        gain.gain.setValueAtTime(0.07, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.24);
        osc.start();
        osc.stop(ctx.currentTime + 0.26);
      } else if (type === 'target') {
        osc.frequency.setValueAtTime(587.33, ctx.currentTime);
        osc.frequency.setValueAtTime(880, ctx.currentTime + 0.14);
        gain.gain.setValueAtTime(0.08, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
        osc.start();
        osc.stop(ctx.currentTime + 0.36);
      }
    } catch (err) {
      // Audio blocked or unsupported
    }
  }

  // ======================== TOAST & MODAL ========================
  function showToast(msg, kind = 'success', duration = 4200) {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      el.style.transition = 'all 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  let modalCallback = null;
  function openModal(title, body, onConfirm, confirmLabel = 'Xác nhận') {
    $('modalTitle').textContent = title;
    $('modalBody').textContent = body;
    $('modalConfirm').textContent = confirmLabel;
    modalCallback = onConfirm;
    $('modalBackdrop').classList.add('open');
  }

  function closeModal() {
    $('modalBackdrop').classList.remove('open');
    modalCallback = null;
  }

  $('modalCancel').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });
  $('modalConfirm').addEventListener('click', () => {
    const cb = modalCallback;
    closeModal();
    if (typeof cb === 'function') cb();
  });

  // ======================== CORE CHARGING LOGIC ========================
  function getActiveSessionForDisplay() {
    if (state.currentSession) return state.currentSession;
    if (state.lastSession) return state.lastSession;
    return null;
  }

  function getCurrentReading() {
    if (state.mode === 'sim') {
      return {
        level: Math.max(0, Math.min(100, Math.round(state.sim.level))),
        isCharging: Boolean(state.sim.isCharging),
        chargingTime: Infinity,
        dischargingTime: Infinity,
        source: 'sim'
      };
    }
    return {
      level: liveHardware.level !== null ? Math.round(liveHardware.level) : null,
      isCharging: liveHardware.isCharging,
      chargingTime: liveHardware.chargingTime,
      dischargingTime: liveHardware.dischargingTime,
      source: 'real'
    };
  }

  function startSession(level, source, timestamp) {
    if (level >= 100) {
      // Already 100%, do not start counting
      return;
    }
    const t = timestamp || nowMs();
    state.currentSession = {
      id: `${source}_${t}`,
      source,
      active: true,
      startTime: t,
      endTime: null,
      lastSeenAt: t,
      startLevel: level,
      currentLevel: level,
      endLevel: null,
      stopReason: 'charging',
      targetAlerted: level >= state.settings.targetPct,
      points: [{ level, timestamp: t }]
    };
    saveState();
    playTone('plug');
    showToast(`Đã cắm sạc (${level}%) — bắt đầu tự động đếm thời gian.`);
  }

  function recordLevelInSession(level, timestamp) {
    const s = state.currentSession;
    if (!s || !s.active) return;

    const t = timestamp || nowMs();
    s.lastSeenAt = t;

    if (level > s.currentLevel) {
      // Only append new higher integer levels to preserve accurate step timestamps
      const exists = s.points.some((p) => p.level === level);
      if (!exists) {
        s.points.push({ level, timestamp: t });
      }
      s.currentLevel = level;

      // Target alert (e.g. 80%)
      if (!s.targetAlerted && level >= state.settings.targetPct && level < 100) {
        s.targetAlerted = true;
        playTone('target');
        showToast(`Pin đã đạt mục tiêu ${state.settings.targetPct}%!`, 'info');
      }

      // Reached 100% -> auto stop!
      if (level >= 100) {
        stopSession('full_100', 100, t);
        return;
      }
      saveState();
    } else if (level < s.currentLevel) {
      // Rare battery recalibration dip while charging; keep currentLevel accurate
      s.currentLevel = level;
      saveState();
    }
  }

  function stopSession(reason, endLevel, timestamp) {
    const s = state.currentSession;
    if (!s || !s.active) return;

    const t = timestamp || nowMs();
    const finalLevel = Number.isFinite(endLevel) ? endLevel : s.currentLevel;

    // If stopping at 100% and 100% point not recorded yet
    if (reason === 'full_100' && finalLevel >= 100 && !s.points.some((p) => p.level === 100)) {
      s.points.push({ level: 100, timestamp: t });
    }

    s.active = false;
    s.endTime = Math.max(s.startTime, t);
    s.lastSeenAt = s.endTime;
    s.endLevel = finalLevel;
    s.currentLevel = finalLevel;
    s.stopReason = reason;

    const etaInfo = computeETA(s, finalLevel, s.endTime);
    const durationMs = s.endTime - s.startTime;

    const summary = {
      id: s.id,
      source: s.source,
      startTime: s.startTime,
      endTime: s.endTime,
      durationMs,
      startLevel: s.startLevel,
      endLevel: s.endLevel,
      stopReason: reason,
      msPerPercent: etaInfo.msPerPercent || null,
      pointsCount: s.points.length
    };

    state.lastSession = JSON.parse(JSON.stringify(s));
    state.currentSession = null;

    // Save to history if at least 1 second or gained >= 1%
    if (durationMs >= 1000 || summary.endLevel > summary.startLevel) {
      state.history.unshift(summary);
      if (state.history.length > MAX_HISTORY) {
        state.history = state.history.slice(0, MAX_HISTORY);
      }
    }

    saveState();

    if (reason === 'full_100') {
      playTone('full');
      showToast(`Pin đã sạc đầy 100% (${s.startLevel}% → 100%)! Đã tự động dừng thời gian.`, 'success', 6000);
    } else if (reason === 'unplugged') {
      playTone('unplug');
      showToast(`Đã rút sạc (${s.startLevel}% → ${finalLevel}%)! Đã tự động dừng thời gian.`, 'warn', 5000);
    } else if (reason === 'manual') {
      showToast(`Đã chốt phiên sạc (${s.startLevel}% → ${finalLevel}%).`, 'info');
    }
  }

  /**
   * EXACT ETA CALCULATION (Matches user's exact specification):
   * - Plugged in at 10% (only 1 point: [10%]) -> NOT ready, return null ETA.
   * - Reached 11% (2 points: [10%, 11%]) -> Wait for 12% because 10->11 may be a partial %.
   * - Reached 12% or higher (3+ points: [10%, 11%, 12%, ...]) ->
   *   Anchor at first full integer boundary points[1] (e.g. 11%).
   *   msPerPercent = (latestPoint.timestamp - anchor.timestamp) / (latestPoint.level - anchor.level)
   *   remainingMs = (100 - currentLevel) * msPerPercent
   */
  function computeETA(session, displayLevel, refNowMs) {
    if (!session || !Array.isArray(session.points) || session.points.length === 0) {
      return {
        status: 'idle',
        msPerPercent: null,
        remainingMs: null,
        targetRemainingMs: null,
        anchorLevel: null,
        measuredLevel: null,
        measuredDelta: 0,
        measuredMs: 0,
        etaClock: null,
        targetClock: null
      };
    }

    const pts = session.points;
    const currentLvl = Number.isFinite(displayLevel) ? displayLevel : session.currentLevel;

    if (currentLvl >= 100 || session.stopReason === 'full_100') {
      return {
        status: 'full',
        msPerPercent: computeHistoricalSessionRate(pts),
        remainingMs: 0,
        targetRemainingMs: 0,
        anchorLevel: pts.length >= 2 ? pts[1].level : pts[0].level,
        measuredLevel: pts[pts.length - 1].level,
        measuredDelta: pts.length >= 2 ? pts[pts.length - 1].level - pts[1].level : 0,
        measuredMs: pts.length >= 2 ? pts[pts.length - 1].timestamp - pts[1].timestamp : 0,
        etaClock: null,
        targetClock: null
      };
    }

    // Only 1 point recorded (e.g. just plugged in at 10%)
    if (pts.length === 1) {
      return {
        status: 'need_first_step',
        startLevel: pts[0].level,
        nextStepLevel: pts[0].level + 1,
        etaReadyLevel: pts[0].level + 2,
        msPerPercent: null,
        remainingMs: null,
        targetRemainingMs: null,
        anchorLevel: null,
        measuredLevel: pts[0].level,
        measuredDelta: 0,
        measuredMs: 0,
        etaClock: null,
        targetClock: null
      };
    }

    // 2 points recorded (e.g. 10% -> 11%): first partial step done, waiting for 12%
    if (pts.length === 2 && pts[1].level - pts[0].level === 1) {
      return {
        status: 'need_second_step',
        startLevel: pts[0].level,
        currentStepLevel: pts[1].level,
        etaReadyLevel: pts[1].level + 1,
        msPerPercent: null,
        remainingMs: null,
        targetRemainingMs: null,
        anchorLevel: pts[1].level,
        measuredLevel: pts[1].level,
        measuredDelta: 0,
        measuredMs: 0,
        etaClock: null,
        targetClock: null
      };
    }

    // 3+ points OR jump >= 2%: compute exact measured rate from first full boundary
    const anchor = pts.length >= 3 ? pts[1] : pts[0];
    const latest = pts[pts.length - 1];
    const measuredDelta = latest.level - anchor.level;
    const measuredMs = latest.timestamp - anchor.timestamp;

    if (measuredDelta <= 0 || measuredMs <= 0) {
      return {
        status: 'need_second_step',
        startLevel: pts[0].level,
        currentStepLevel: latest.level,
        etaReadyLevel: latest.level + 1,
        msPerPercent: null,
        remainingMs: null,
        targetRemainingMs: null,
        anchorLevel: anchor.level,
        measuredLevel: latest.level,
        measuredDelta: 0,
        measuredMs: 0,
        etaClock: null,
        targetClock: null
      };
    }

    const msPerPercent = measuredMs / measuredDelta;
    const remainPct = Math.max(0, 100 - currentLvl);
    const remainingMs = remainPct * msPerPercent;

    const targetPct = state.settings.targetPct;
    const remainTargetPct = Math.max(0, targetPct - currentLvl);
    const targetRemainingMs = remainTargetPct * msPerPercent;

    const baseTime = refNowMs || nowMs();

    return {
      status: 'ready',
      msPerPercent,
      remainingMs,
      targetRemainingMs,
      anchorLevel: anchor.level,
      measuredLevel: latest.level,
      measuredDelta,
      measuredMs,
      etaClock: baseTime + remainingMs,
      targetClock: remainTargetPct > 0 ? baseTime + targetRemainingMs : null
    };
  }

  function computeHistoricalSessionRate(pts) {
    if (!pts || pts.length < 2) return null;
    const anchor = pts.length >= 3 ? pts[1] : pts[0];
    const latest = pts[pts.length - 1];
    const delta = latest.level - anchor.level;
    const ms = latest.timestamp - anchor.timestamp;
    if (delta <= 0 || ms <= 0) return null;
    return ms / delta;
  }

  function reconcileHardwareEvent() {
    if (state.mode !== 'real') return;
    const reading = getCurrentReading();
    if (reading.level === null || reading.isCharging === null) return;

    const t = nowMs();

    if (reading.isCharging) {
      if (reading.level >= 100) {
        if (state.currentSession && state.currentSession.active) {
          stopSession('full_100', 100, t);
        }
      } else if (!state.currentSession || !state.currentSession.active || state.currentSession.source !== 'real') {
        startSession(reading.level, 'real', t);
      } else {
        recordLevelInSession(reading.level, t);
      }
    } else {
      // Unplugged
      if (state.currentSession && state.currentSession.active && state.currentSession.source === 'real') {
        stopSession('unplugged', reading.level, t);
      }
    }
    renderAll();
  }

  // ======================== BATTERY API INIT ========================
  async function initBatteryApi() {
    const notice = $('apiNotice');
    const noticeText = $('apiNoticeText');

    if (!batteryApiSupported) {
      notice.classList.add('show');
      noticeText.innerHTML =
        '<strong>Lưu ý trình duyệt:</strong> Trình duyệt hoặc thiết bị hiện tại không mở <code>Battery Status API</code> (thường gặp trên Safari iOS, Firefox hoặc khung xem trước bị giới hạn). Bạn hãy nhấn <strong>Chế độ thử nghiệm</strong> để kiểm thử đầy đủ mọi tính năng, hoặc mở file trên <strong>Chrome / Edge / Opera</strong> (Android hoặc máy tính) để đọc pin thật 100%.';
      updateHeaderStatus();
      return;
    }

    try {
      batteryObj = await navigator.getBattery();

      const syncFromApi = () => {
        liveHardware.level = Math.round(batteryObj.level * 100);
        liveHardware.isCharging = Boolean(batteryObj.charging);
        liveHardware.chargingTime = batteryObj.chargingTime;
        liveHardware.dischargingTime = batteryObj.dischargingTime;
        reconcileHardwareEvent();
      };

      syncFromApi();

      // Check restored session notification
      if (state.mode === 'real' && state.currentSession && state.currentSession.active && liveHardware.isCharging) {
        showToast(`Đã khôi phục phiên sạc từ ${state.currentSession.startLevel}% lúc ${formatClock(state.currentSession.startTime)}.`, 'info', 5000);
      }

      batteryObj.addEventListener('chargingchange', syncFromApi);
      batteryObj.addEventListener('levelchange', syncFromApi);
      batteryObj.addEventListener('chargingtimechange', syncFromApi);
      batteryObj.addEventListener('dischargingtimechange', syncFromApi);

      notice.classList.remove('show');
    } catch (err) {
      batteryApiSupported = false;
      notice.classList.add('show');
      noticeText.innerHTML =
        '<strong>Không thể truy cập cảm biến pin thật:</strong> Môi trường hiện tại chặn Battery Status API. Bạn có thể dùng <strong>Chế độ thử nghiệm</strong> để trải nghiệm đầy đủ hoặc tải file HTML về mở trực tiếp bằng Chrome/Edge trên thiết bị.';
    }
    updateHeaderStatus();
  }

  // ======================== WAKE LOCK ========================
  async function setWakeLock(enabled) {
    if (!('wakeLock' in navigator)) {
      if (enabled) {
        showToast('Trình duyệt không hỗ trợ giữ sáng màn hình (Wake Lock). Dữ liệu vẫn luôn an toàn!', 'warn');
        $('optWakeLock').checked = false;
        state.settings.wakeLock = false;
        saveState();
      }
      return;
    }
    try {
      if (enabled) {
        if (!wakeLockSentinel) {
          wakeLockSentinel = await navigator.wakeLock.request('screen');
          wakeLockSentinel.addEventListener('release', () => {
            wakeLockSentinel = null;
          });
        }
        showToast('Đã bật giữ sáng màn hình.');
      } else {
        if (wakeLockSentinel) {
          await wakeLockSentinel.release();
          wakeLockSentinel = null;
        }
      }
    } catch (err) {
      showToast('Không thể bật Wake Lock trên môi trường hiện tại.', 'warn');
    }
  }

  // ======================== SIMULATION ACTIONS ========================
  function toggleSimMode(forceMode) {
    const nextMode = forceMode || (state.mode === 'real' ? 'sim' : 'real');
    state.mode = nextMode;
    if (nextMode === 'real') {
      stopSimAuto();
      state.sim.autoSpeed = 0;
      $('simAutoSpeed').value = '0';
      showToast('Đã chuyển về chế độ Pin thật.');
      reconcileHardwareEvent();
    } else {
      $('simLevelInput').value = String(state.sim.level);
      showToast('Đã bật Chế độ thử nghiệm — bạn có thể bấm Cắm sạc / +1% để kiểm tra ngay!', 'info');
    }
    saveState();
    renderAll();
  }

  function simPlugIn() {
    if (state.mode !== 'sim') return;
    const lv = Math.max(1, Math.min(100, Math.round(state.sim.level)));
    state.sim.level = lv;
    state.sim.isCharging = true;
    if (lv >= 100) {
      showToast('Pin đang ở 100% — hãy hạ % xuống (ví dụ 10%) trước khi cắm sạc thử nghiệm.', 'warn');
      saveState();
      renderAll();
      return;
    }
    if (!state.currentSession || !state.currentSession.active || state.currentSession.source !== 'sim') {
      startSession(lv, 'sim', nowMs());
    }
    renderAll();
  }

  function simUnplug() {
    if (state.mode !== 'sim') return;
    state.sim.isCharging = false;
    stopSimAuto();
    $('simAutoSpeed').value = '0';
    state.sim.autoSpeed = 0;
    if (state.currentSession && state.currentSession.active && state.currentSession.source === 'sim') {
      stopSession('unplugged', state.sim.level, nowMs());
    } else {
      saveState();
    }
    renderAll();
  }

  function simStepPlus(extraSeconds = 30) {
    if (state.mode !== 'sim') return;
    if (!state.sim.isCharging) {
      showToast('Hãy nhấn "Cắm sạc" trước khi tăng %.', 'warn');
      return;
    }
    if (state.sim.level >= 100) {
      showToast('Pin đã đầy 100%.', 'info');
      return;
    }
    // Advance simulated clock by extraSeconds so elapsed & ETA are crystal clear and exact
    state.sim.offsetMs += extraSeconds * 1000;
    state.sim.level = Math.min(100, state.sim.level + 1);
    $('simLevelInput').value = String(state.sim.level);
    recordLevelInSession(state.sim.level, nowMs());
    if (state.sim.level >= 100) {
      state.sim.isCharging = false;
      stopSimAuto();
      $('simAutoSpeed').value = '0';
      state.sim.autoSpeed = 0;
    }
    renderAll();
  }

  function stopSimAuto() {
    if (simAutoInterval) {
      clearInterval(simAutoInterval);
      simAutoInterval = null;
    }
  }

  function updateSimAuto(speedVal) {
    stopSimAuto();
    const speed = Number(speedVal);
    state.sim.autoSpeed = speed;
    if (speed <= 0 || state.mode !== 'sim') return;

    if (!state.sim.isCharging) {
      simPlugIn();
    }

    const intervalMs = speed === 60 ? 2000 : speed === 30 ? 5000 : 15000;
    const simSecPerStep = speed === 60 ? 60 : speed === 30 ? 60 : 90;

    simAutoInterval = setInterval(() => {
      if (state.mode !== 'sim' || !state.sim.isCharging || state.sim.level >= 100) {
        stopSimAuto();
        return;
      }
      simStepPlus(simSecPerStep);
    }, intervalMs);
  }

  // ======================== RENDERING ========================
  function updateSaveHeader() {
    const el = $('saveStatusHeader');
    if (!storageAvailable) {
      el.textContent = 'Bộ nhớ trình duyệt bị khóa';
      el.style.color = 'var(--danger)';
    } else {
      el.textContent = `Đã lưu ${formatClock(lastSavedAt)}`;
      el.style.color = '';
    }
  }

  function updateHeaderStatus() {
    const isSim = state.mode === 'sim';
    const dot = $('liveDot');
    const label = $('modeHeaderLabel');
    const simBtnText = $('toggleSimText');
    const simBar = $('simBar');

    if (isSim) {
      label.textContent = 'Chế độ thử nghiệm (Mô phỏng)';
      dot.classList.remove('idle');
      simBtnText.textContent = 'Về pin thật';
      simBar.style.display = 'block';
    } else {
      simBtnText.textContent = 'Chế độ thử nghiệm';
      simBar.style.display = 'none';
      if (batteryObj) {
        label.textContent = 'Đang giám sát pin thật';
        dot.classList.toggle('idle', !liveHardware.isCharging);
      } else {
        label.textContent = 'API pin không khả dụng';
        dot.classList.add('idle');
      }
    }
  }

  function renderOverview() {
    const reading = getCurrentReading();
    const active = state.currentSession;
    const session = getActiveSessionForDisplay();
    const now = nowMs();

    const pct = reading.level !== null
      ? reading.level
      : (session ? (session.endLevel !== null ? session.endLevel : session.currentLevel) : null);

    // Battery Gauge
    $('batteryPct').textContent = pct !== null ? String(pct) : '--';
    const ring = $('gaugeRing');
    const safePct = pct !== null ? Math.max(0, Math.min(100, pct)) : 0;
    ring.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - safePct / 100));

    const pill = $('statusPill');
    const pillText = $('statusPillText');
    const bolt = $('gaugeBolt');

    if (pct !== null && pct >= 100 && reading.isCharging !== false) {
      pill.className = 'status-pill full';
      pillText.textContent = state.mode === 'sim' ? 'Đầy 100% (Mô phỏng)' : 'Pin đầy 100% • Đã dừng đếm';
      ring.style.stroke = 'var(--full)';
      bolt.classList.remove('charging');
      bolt.style.color = 'var(--full)';
      $('gaugeSubLabel').textContent = 'Đã đạt mức tối đa';
    } else if (active && active.active) {
      pill.className = state.mode === 'sim' ? 'status-pill sim' : 'status-pill charging';
      pillText.textContent = state.mode === 'sim' ? 'Đang sạc (Mô phỏng)' : 'Đang sạc pin';
      ring.style.stroke = 'var(--accent)';
      bolt.classList.add('charging');
      bolt.style.color = 'var(--accent)';
      $('gaugeSubLabel').textContent = 'Tự động đếm thời gian';
    } else {
      pill.className = 'status-pill unplugged';
      pillText.textContent = state.mode === 'sim' ? 'Đã rút sạc (Mô phỏng)' : 'Đang không sạc';
      ring.style.stroke = pct !== null && pct <= 20 ? 'var(--danger)' : 'var(--warn)';
      bolt.classList.remove('charging');
      bolt.style.color = pct !== null && pct <= 20 ? 'var(--danger)' : 'var(--warn)';
      $('gaugeSubLabel').textContent = 'Tạm dừng / Chờ cắm sạc';
    }

    // Range Banner: Sạc từ -% đến -%
    if (session) {
      const sStart = session.startLevel;
      const sEnd = session.active ? (pct !== null ? pct : session.currentLevel) : (session.endLevel !== null ? session.endLevel : session.currentLevel);
      const gained = Math.max(0, sEnd - sStart);
      $('rangeStart').textContent = `${sStart}%`;
      $('rangeEnd').textContent = `${sEnd}%`;
      $('rangeDelta').textContent = `+${gained}%`;

      // Progress track
      $('barStart').style.width = `${Math.max(0, Math.min(100, sStart))}%`;
      $('barCharged').style.left = `${Math.max(0, Math.min(100, sStart))}%`;
      $('barCharged').style.width = `${Math.max(0, Math.min(100 - sStart, sEnd - sStart))}%`;
    } else {
      $('rangeStart').textContent = '--%';
      $('rangeEnd').textContent = '--%';
      $('rangeDelta').textContent = '+0%';
      $('barStart').style.width = `${safePct}%`;
      $('barCharged').style.left = '0%';
      $('barCharged').style.width = '0%';
    }

    const tPct = state.settings.targetPct;
    $('targetMarkLabel').textContent = `Mục tiêu nhắc: ${tPct}%`;
    $('barTarget').style.left = `${tPct}%`;
    if ($('etaTargetPctNum')) $('etaTargetPctNum').textContent = String(tPct);

    // Elapsed Timer
    const reasonBadge = $('stopReasonBadge');
    if (session) {
      const elapsedMs = session.active
        ? Math.max(0, now - session.startTime)
        : Math.max(0, (session.endTime || session.lastSeenAt) - session.startTime);
      $('elapsedTimer').textContent = formatDuration(elapsedMs);
      const info = stopReasonLabel(session.active ? 'charging' : session.stopReason);
      reasonBadge.textContent = info.text;
      reasonBadge.className = `badge ${info.cls}`;

      if (session.active) {
        $('elapsedMeta').innerHTML = `Bắt đầu lúc <strong>${formatClock(session.startTime)}</strong> từ <strong>${session.startLevel}%</strong>. Tự động dừng khi đầy <strong>100%</strong> hoặc <strong>rút sạc</strong>.`;
      } else {
        $('elapsedMeta').innerHTML = `Phiên gần nhất: <strong>${session.startLevel}% → ${session.endLevel}%</strong> (${formatClock(session.startTime)} – ${formatClock(session.endTime)}).`;
      }
    } else {
      $('elapsedTimer').textContent = '00:00:00';
      reasonBadge.textContent = 'Đang chờ cắm sạc';
      reasonBadge.className = 'badge badge-amber';
      $('elapsedMeta').innerHTML = 'Tự động đếm ngay khi cắm sạc. Tự động dừng khi đầy <strong>100%</strong> hoặc <strong>rút sạc</strong>.';
    }

    // ETA Calculation & Display
    const etaBox = $('etaBox');
    const etaVal = $('etaValue');
    const etaBadge = $('etaStatusBadge');
    const etaMeta = $('etaMeta');
    const formulaBox = $('formulaBox');

    const displayLevelForEta = session ? (session.active ? (pct !== null ? pct : session.currentLevel) : (session.endLevel !== null ? session.endLevel : session.currentLevel)) : pct;
    const eta = computeETA(session, displayLevelForEta, now);

    if (!session) {
      etaBox.className = 'big-timer-box waiting';
      etaBadge.textContent = 'Chưa đủ dữ liệu';
      etaBadge.className = 'badge badge-amber';
      etaVal.className = 'big-timer-value small-msg';
      etaVal.textContent = 'Chưa cắm sạc để bắt đầu đo';
      etaMeta.textContent = 'Ví dụ: nạp từ 10% chưa tính ước tính. Lên 11% rồi lên 12% tự động tính thời gian còn lại chuẩn chính xác.';
      $('etaClockText').innerHTML = 'Dự kiến đầy 100% lúc: <strong>--:--:--</strong>';
      $('etaTargetText').innerHTML = `Dự kiến đạt <strong id="etaTargetPctNum">${tPct}</strong>%: <strong>--:--:--</strong>`;
    } else if (eta.status === 'full') {
      etaBox.className = 'big-timer-box highlight';
      etaBadge.textContent = 'Hoàn tất 100%';
      etaBadge.className = 'badge badge-cyan';
      etaVal.className = 'big-timer-value';
      etaVal.style.color = 'var(--full)';
      etaVal.textContent = '00:00:00';
      etaMeta.textContent = 'Pin đã sạc đầy 100%. Đồng hồ đã tự động dừng.';
      $('etaClockText').innerHTML = `Đầy 100% lúc: <strong>${formatClock(session.endTime || now)}</strong>`;
      $('etaTargetText').innerHTML = `Đã đạt mục tiêu <strong id="etaTargetPctNum">${tPct}</strong>%`;
    } else if (eta.status === 'need_first_step') {
      etaBox.className = 'big-timer-box waiting';
      etaBadge.textContent = 'Chưa tính ETA';
      etaBadge.className = 'badge badge-amber';
      etaVal.className = 'big-timer-value small-msg';
      etaVal.style.color = '';
      etaVal.textContent = `Đang chờ lên ${eta.nextStepLevel}% → ${eta.etaReadyLevel}% để tính chuẩn`;
      etaMeta.innerHTML = `Mới bắt đầu nạp từ <strong>${eta.startLevel}%</strong> (chưa đủ dữ liệu). Khi lên <strong>${eta.nextStepLevel}%</strong> sẽ chốt mốc đầu, lên <strong>${eta.etaReadyLevel}%</strong> sẽ tự động tính thời gian còn lại chính xác!`;
      $('etaClockText').innerHTML = 'Dự kiến đầy 100% lúc: <strong>Đang đo...</strong>';
      $('etaTargetText').innerHTML = `Dự kiến đạt <strong id="etaTargetPctNum">${tPct}</strong>%: <strong>Đang đo...</strong>`;
    } else if (eta.status === 'need_second_step') {
      etaBox.className = 'big-timer-box waiting';
      etaBadge.textContent = 'Đã ghi nhận mốc đầu';
      etaBadge.className = 'badge badge-blue';
      etaVal.className = 'big-timer-value small-msg';
      etaVal.style.color = 'var(--info)';
      etaVal.textContent = `Đã lên ${eta.currentStepLevel}% — chờ lên ${eta.etaReadyLevel}% tự tính ETA`;
      etaMeta.innerHTML = `Đã bỏ qua bước lẻ đầu (<strong>${eta.startLevel}% → ${eta.currentStepLevel}%</strong>). Đang đo bước tròn chuẩn <strong>${eta.currentStepLevel}% → ${eta.etaReadyLevel}%</strong> để tính chính xác 100%.`;
      $('etaClockText').innerHTML = 'Dự kiến đầy 100% lúc: <strong>Chờ thêm +1%</strong>';
      $('etaTargetText').innerHTML = `Dự kiến đạt <strong id="etaTargetPctNum">${tPct}</strong>%: <strong>Chờ thêm +1%</strong>`;
    } else if (eta.status === 'ready') {
      etaBox.className = session.active ? 'big-timer-box highlight' : 'big-timer-box';
      etaBadge.textContent = session.active ? 'Đang tính chuẩn xác' : 'Theo tốc độ phiên trước';
      etaBadge.className = session.active ? 'badge badge-green' : 'badge badge-blue';
      etaVal.className = 'big-timer-value';
      etaVal.style.color = session.active ? 'var(--accent)' : 'var(--text)';
      etaVal.textContent = formatDuration(eta.remainingMs);
      etaMeta.innerHTML = `Tốc độ thực đo: <strong>${formatShortDuration(eta.msPerPercent)} / 1%</strong> (đo chuẩn từ <strong>${eta.anchorLevel}% → ${eta.measuredLevel}%</strong>, ${eta.measuredDelta}% trong ${formatShortDuration(eta.measuredMs)}).`;

      formulaBox.innerHTML =
        `<strong>Phép tính hiện tại:</strong> <code>${formatShortDuration(eta.measuredMs)} ÷ ${eta.measuredDelta}% = ${formatShortDuration(eta.msPerPercent)}/1%</code> × <code>${Math.max(0, 100 - displayLevelForEta)}% còn lại</code> = <strong>${formatDuration(eta.remainingMs)}</strong>.`;

      $('etaClockText').innerHTML = session.active
        ? `Dự kiến đầy 100% lúc: <strong>${formatClock(eta.etaClock)}</strong>`
        : `Nếu sạc tiếp tốc độ này: <strong>${formatDuration(eta.remainingMs)}</strong>`;

      if (displayLevelForEta >= tPct) {
        $('etaTargetText').innerHTML = `Đã đạt mục tiêu <strong id="etaTargetPctNum">${tPct}</strong>%`;
      } else if (session.active && eta.targetClock) {
        $('etaTargetText').innerHTML = `Dự kiến đạt <strong id="etaTargetPctNum">${tPct}</strong>%: <strong>${formatClock(eta.targetClock)}</strong> (${formatShortDuration(eta.targetRemainingMs)})`;
      } else {
        $('etaTargetText').innerHTML = `Còn thiếu <strong>${tPct - displayLevelForEta}%</strong> đến <span id="etaTargetPctNum">${tPct}</span>%`;
      }
    }

    // Metrics Grid
    if (eta.msPerPercent) {
      $('mSpeedSec').textContent = `${formatShortDuration(eta.msPerPercent)} / 1%`;
      const pctPerHour = 3600000 / eta.msPerPercent;
      $('mSpeedHour').textContent = `${pctPerHour.toFixed(1)} % / giờ`;
    } else {
      $('mSpeedSec').textContent = '-- / 1%';
      $('mSpeedHour').textContent = '-- % / giờ';
    }

    if (session) {
      $('mStartTime').textContent = formatClock(session.startTime);
      $('mStartDate').textContent = formatDate(session.startTime);
      const endRef = session.active ? (session.lastSeenAt || now) : session.endTime;
      $('mEndTime').textContent = formatClock(endRef);
      $('mEndSub').textContent = session.active ? 'Đang cập nhật liên tục' : `Đã dừng • ${formatDate(endRef)}`;
      const sEnd = session.active ? (pct !== null ? pct : session.currentLevel) : (session.endLevel !== null ? session.endLevel : session.currentLevel);
      $('mGained').textContent = `+${Math.max(0, sEnd - session.startLevel)}%`;
      $('mRemaining').textContent = `Còn thiếu ${Math.max(0, 100 - sEnd)}% đến 100%`;
    } else {
      $('mStartTime').textContent = '--:--:--';
      $('mStartDate').textContent = '--/--/----';
      $('mEndTime').textContent = '--:--:--';
      $('mEndSub').textContent = 'Chưa có dữ liệu';
      $('mGained').textContent = '+0%';
      $('mRemaining').textContent = pct !== null ? `Còn thiếu ${Math.max(0, 100 - pct)}% đến 100%` : 'Còn thiếu --% đến 100%';
    }

    $('mAnchor').textContent = eta.anchorLevel !== null ? `${eta.anchorLevel}%` : '--%';
    $('mAnchorSub').textContent = eta.anchorLevel !== null
      ? `Mốc tròn đầu (đã đo ${eta.measuredDelta}%)`
      : 'Chờ pin lên thêm %';

    // OS API reference time
    if (state.mode === 'sim') {
      $('mOsTime').textContent = 'Mô phỏng';
      $('mOsSub').textContent = 'Dùng tốc độ thực đo';
    } else if (reading.isCharging && Number.isFinite(reading.chargingTime) && reading.chargingTime > 0) {
      $('mOsTime').textContent = formatDuration(reading.chargingTime * 1000);
      $('mOsSub').textContent = 'Ước tính sạc đầy từ OS';
    } else if (reading.isCharging === false && Number.isFinite(reading.dischargingTime) && reading.dischargingTime > 0) {
      $('mOsTime').textContent = formatDuration(reading.dischargingTime * 1000);
      $('mOsSub').textContent = 'Ước tính dùng pin từ OS';
    } else {
      $('mOsTime').textContent = 'Không báo';
      $('mOsSub').textContent = 'OS chưa cung cấp số liệu';
    }

    // Historical avg speed
    const validHist = state.history.filter((h) => Number.isFinite(h.msPerPercent) && h.msPerPercent > 0);
    if (validHist.length > 0) {
      const avg = validHist.reduce((sum, h) => sum + h.msPerPercent, 0) / validHist.length;
      $('mAvgHist').textContent = `${formatShortDuration(avg)} / 1%`;
    } else {
      $('mAvgHist').textContent = '-- / 1%';
    }
    $('mHistCount').textContent = `${state.history.length} phiên đã lưu`;
    $('historyCountTab').textContent = String(state.history.length);

    $('mPersist').textContent = storageAvailable ? 'An toàn' : 'Hạn chế';
    $('mPersist').style.color = storageAvailable ? 'var(--accent)' : 'var(--danger)';
    $('mPersistSub').textContent = storageAvailable
      ? `Lưu lúc ${formatClock(lastSavedAt)}`
      : 'Trình duyệt đang chặn localStorage';

    renderCharts(session);
  }

  // ======================== INLINE SVG CHARTS ========================
  function renderCharts(session) {
    const levelSvg = $('levelChart');
    const levelEmpty = $('levelChartEmpty');
    const stepSvg = $('stepChart');
    const stepEmpty = $('stepChartEmpty');

    const pts = session && Array.isArray(session.points) ? session.points : [];

    // 1. Level Curve Chart
    if (pts.length < 2) {
      levelSvg.innerHTML = '';
      levelEmpty.style.display = 'flex';
    } else {
      levelEmpty.style.display = 'none';
      const W = 560, H = 220;
      const pad = { l: 42, r: 16, t: 18, b: 30 };
      const iw = W - pad.l - pad.r;
      const ih = H - pad.t - pad.b;

      const minT = pts[0].timestamp;
      const maxT = Math.max(minT + 1000, pts[pts.length - 1].timestamp);
      const minL = Math.max(0, Math.min(...pts.map((p) => p.level)) - 2);
      const maxL = Math.min(100, Math.max(...pts.map((p) => p.level)) + 4);
      const spanL = Math.max(10, maxL - minL);

      const x = (t) => pad.l + ((t - minT) / (maxT - minT)) * iw;
      const y = (l) => pad.t + ih - ((l - minL) / spanL) * ih;

      let grid = '';
      for (let i = 0; i <= 4; i++) {
        const val = minL + (spanL * i) / 4;
        const gy = y(val);
        grid += `<line x1="${pad.l}" y1="${gy.toFixed(1)}" x2="${W - pad.r}" y2="${gy.toFixed(1)}" stroke="rgba(148,163,184,0.18)" stroke-dasharray="3,4" />`;
        grid += `<text x="${pad.l - 7}" y="${(gy + 4).toFixed(1)}" fill="#94a3b8" font-size="11" text-anchor="end">${Math.round(val)}%</text>`;
      }

      const linePts = pts.map((p) => `${x(p.timestamp).toFixed(1)},${y(p.level).toFixed(1)}`).join(' ');
      const areaPts = `${x(pts[0].timestamp).toFixed(1)},${pad.t + ih} ${linePts} ${x(pts[pts.length - 1].timestamp).toFixed(1)},${pad.t + ih}`;

      const dots = pts.length <= 35
        ? pts.map((p, idx) => {
            const color = idx === 0 ? '#f59e0b' : (p.level >= 100 ? '#06b6d4' : '#10b981');
            return `<circle cx="${x(p.timestamp).toFixed(1)}" cy="${y(p.level).toFixed(1)}" r="3.4" fill="${color}" />`;
          }).join('')
        : '';

      const labels =
        `<text x="${pad.l}" y="${H - 8}" fill="#94a3b8" font-size="10.5">${formatClock(minT)}</text>` +
        `<text x="${W - pad.r}" y="${H - 8}" fill="#94a3b8" font-size="10.5" text-anchor="end">${formatClock(maxT)}</text>`;

      levelSvg.innerHTML = `
        <defs>
          <linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#10b981" stop-opacity="0.34"/>
            <stop offset="100%" stop-color="#10b981" stop-opacity="0.02"/>
          </linearGradient>
        </defs>
        ${grid}
        <polygon points="${areaPts}" fill="url(#areaGrad)" />
        <polyline points="${linePts}" fill="none" stroke="#10b981" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round" />
        ${dots}
        ${labels}
      `;
    }

    // 2. Step Duration Bars Chart
    const steps = [];
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1];
      const cur = pts[i];
      const delta = Math.max(1, cur.level - prev.level);
      const secPerPct = Math.max(0, (cur.timestamp - prev.timestamp) / 1000 / delta);
      steps.push({
        label: `${prev.level}→${cur.level}%`,
        sec: secPerPct,
        isFirstPartial: i === 1 && prev.level === session.startLevel
      });
    }

    if (steps.length === 0) {
      stepSvg.innerHTML = '';
      stepEmpty.style.display = 'flex';
    } else {
      stepEmpty.style.display = 'none';
      const visible = steps.slice(-18);
      const W = 560, H = 220;
      const pad = { l: 42, r: 14, t: 18, b: 34 };
      const iw = W - pad.l - pad.r;
      const ih = H - pad.t - pad.b;
      const maxSec = Math.max(10, ...visible.map((s) => s.sec)) * 1.15;

      let grid = '';
      for (let i = 0; i <= 3; i++) {
        const val = (maxSec * i) / 3;
        const gy = pad.t + ih - (val / maxSec) * ih;
        grid += `<line x1="${pad.l}" y1="${gy.toFixed(1)}" x2="${W - pad.r}" y2="${gy.toFixed(1)}" stroke="rgba(148,163,184,0.18)" stroke-dasharray="3,4" />`;
        grid += `<text x="${pad.l - 7}" y="${(gy + 4).toFixed(1)}" fill="#94a3b8" font-size="11" text-anchor="end">${Math.round(val)}s</text>`;
      }

      const bw = Math.max(6, Math.min(34, (iw / visible.length) * 0.68));
      const gap = iw / visible.length;
      let bars = '';
      visible.forEach((s, idx) => {
        const cx = pad.l + gap * idx + gap / 2;
        const bh = Math.max(2, (s.sec / maxSec) * ih);
        const by = pad.t + ih - bh;
        const color = s.isFirstPartial ? '#f59e0b' : '#10b981';
        bars += `<rect x="${(cx - bw / 2).toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="4" fill="${color}" opacity="0.92"></rect>`;
        if (visible.length <= 10 || idx === 0 || idx === visible.length - 1 || idx % 2 === 0) {
          bars += `<text x="${cx.toFixed(1)}" y="${H - 11}" fill="#94a3b8" font-size="9.5" text-anchor="middle">${s.label}</text>`;
        }
      });

      stepSvg.innerHTML = grid + bars;
    }
  }

  // ======================== TABLES ========================
  function renderStepsTable() {
    const session = getActiveSessionForDisplay();
    const tbody = $('stepsTableBody');
    const badge = $('stepSessionRangeBadge');

    if (!session || !session.points || session.points.length === 0) {
      badge.textContent = 'Phiên: --% → --%';
      tbody.innerHTML = '<tr><td colspan="5" class="empty-state">Chưa có dữ liệu bước sạc trong phiên này.</td></tr>';
      return;
    }

    const endLvl = session.active ? session.currentLevel : (session.endLevel ?? session.currentLevel);
    badge.textContent = `Phiên: ${session.startLevel}% → ${endLvl}%`;

    let html = '';
    for (let i = 0; i < session.points.length; i++) {
      const p = session.points[i];
      if (i === 0) {
        html += `
          <tr>
            <td>#0</td>
            <td><strong class="mono">${p.level}%</strong></td>
            <td class="mono">${formatDateTime(p.timestamp)}</td>
            <td>—</td>
            <td><span class="badge badge-amber">Điểm cắm sạc ban đầu</span></td>
          </tr>`;
      } else {
        const prev = session.points[i - 1];
        const diffMs = Math.max(0, p.timestamp - prev.timestamp);
        const delta = Math.max(1, p.level - prev.level);
        const isFirstStep = i === 1 && delta === 1;
        const roleBadge = isFirstStep
          ? '<span class="badge badge-amber">Bước lẻ đầu (bỏ qua ETA)</span>'
          : '<span class="badge badge-green">Đã dùng tính ETA chuẩn</span>';

        html += `
          <tr>
            <td>#${i}</td>
            <td><strong class="mono">${prev.level}% → ${p.level}%</strong></td>
            <td class="mono">${formatDateTime(p.timestamp)}</td>
            <td class="mono">${formatShortDuration(diffMs)}${delta > 1 ? ` (${formatShortDuration(diffMs / delta)}/1%)` : ''}</td>
            <td>${roleBadge}</td>
          </tr>`;
      }
    }
    tbody.innerHTML = html;
  }

  function renderHistoryTable() {
    const tbody = $('historyTableBody');
    $('historyCountTab').textContent = String(state.history.length);

    if (state.history.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-state">Chưa có phiên sạc nào hoàn thành.</td></tr>';
      return;
    }

    tbody.innerHTML = state.history.map((h) => {
      const reason = stopReasonLabel(h.stopReason);
      const sourceBadge = h.source === 'sim'
        ? '<span class="badge badge-blue">Mô phỏng</span>'
        : '<span class="badge badge-green">Pin thật</span>';
      const speedStr = h.msPerPercent ? `${formatShortDuration(h.msPerPercent)}/1%` : '--';

      return `
        <tr>
          <td class="mono">${formatDateTime(h.startTime)}</td>
          <td class="mono">${formatClock(h.endTime)}</td>
          <td><strong class="mono">${h.startLevel}% → ${h.endLevel}%</strong> <span style="color:var(--accent);font-size:0.75rem;">(+${Math.max(0, h.endLevel - h.startLevel)}%)</span></td>
          <td class="mono">${formatDuration(h.durationMs)}</td>
          <td class="mono">${speedStr}</td>
          <td><span class="badge ${reason.cls}">${reason.text}</span></td>
          <td>${sourceBadge}</td>
        </tr>`;
    }).join('');
  }

  function renderSettings() {
    $('optSound').checked = Boolean(state.settings.sound);
    $('optTargetRange').value = String(state.settings.targetPct);
    $('optTargetVal').textContent = String(state.settings.targetPct);
    $('optWakeLock').checked = Boolean(state.settings.wakeLock);
    $('manualStopBtn').disabled = !(state.currentSession && state.currentSession.active);
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme === 'light' ? 'light' : 'dark');
    $('themeIcon').textContent = state.theme === 'light' ? '☀️' : '🌙';
  }

  function renderAll() {
    applyTheme();
    updateHeaderStatus();
    updateSaveHeader();
    renderOverview();
    renderStepsTable();
    renderHistoryTable();
    renderSettings();
  }

  // ======================== EXPORT / IMPORT ========================
  function downloadFile(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportCsv() {
    if (state.history.length === 0) {
      showToast('Chưa có lịch sử để xuất CSV.', 'warn');
      return;
    }
    const header = ['Bat dau', 'Ket thuc', 'Tu %', 'Den %', 'Thoi luong (giay)', 'Toc do (giay/1%)', 'Ly do dung', 'Nguon'];
    const rows = state.history.map((h) => [
      formatDateTime(h.startTime),
      formatDateTime(h.endTime),
      h.startLevel,
      h.endLevel,
      Math.round(h.durationMs / 1000),
      h.msPerPercent ? (h.msPerPercent / 1000).toFixed(2) : '',
      h.stopReason,
      h.source
    ]);
    const csv = [header, ...rows].map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    downloadFile('\uFEFF' + csv, `lich-su-sac-pin-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv;charset=utf-8;');
    showToast('Đã xuất file CSV lịch sử sạc!');
  }

  function exportJson() {
    downloadFile(JSON.stringify(state, null, 2), `sao-luu-giam-sat-pin-${new Date().toISOString().slice(0, 10)}.json`, 'application/json');
    showToast('Đã tải file sao lưu JSON!');
  }

  function importJson(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.history)) {
          throw new Error('Invalid format');
        }
        const base = defaultState();
        state = {
          ...base,
          ...parsed,
          settings: { ...base.settings, ...(parsed.settings || {}) },
          sim: { ...base.sim, ...(parsed.sim || {}) },
          history: parsed.history.slice(0, MAX_HISTORY)
        };
        saveState();
        renderAll();
        showToast(`Đã khôi phục thành công (${state.history.length} phiên sạc)!`);
      } catch (err) {
        showToast('File JSON không hợp lệ hoặc bị hỏng.', 'danger');
      }
    };
    reader.readAsText(file);
  }

  // ======================== EVENT LISTENERS ========================
  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-tab');
      document.querySelectorAll('.tab-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-selected', String(b === btn));
      });
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.classList.toggle('active', p.id === `tab-${target}`);
      });
      renderAll();
    });
  });

  // Header buttons
  $('themeBtn').addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    saveState();
    applyTheme();
  });

  $('toggleSimBtn').addEventListener('click', () => toggleSimMode());
  $('simExitBtn').addEventListener('click', () => toggleSimMode('real'));

  // Simulation controls
  $('simSetLevelBtn').addEventListener('click', () => {
    const val = Math.max(1, Math.min(100, Math.round(Number($('simLevelInput').value) || 10)));
    $('simLevelInput').value = String(val);
    state.sim.level = val;
    if (state.sim.isCharging && state.currentSession && state.currentSession.active && state.currentSession.source === 'sim') {
      if (val > state.currentSession.currentLevel) {
        recordLevelInSession(val, nowMs());
      } else {
        state.currentSession.startLevel = val;
        state.currentSession.currentLevel = val;
        state.currentSession.points = [{ level: val, timestamp: nowMs() }];
        state.currentSession.startTime = nowMs();
      }
    }
    saveState();
    renderAll();
  });

  $('simPlugBtn').addEventListener('click', simPlugIn);
  $('simUnplugBtn').addEventListener('click', simUnplug);
  $('simStepPlusBtn').addEventListener('click', () => simStepPlus(30));
  $('simAutoSpeed').addEventListener('change', (e) => updateSimAuto(e.target.value));
  $('simStepTimeBtn').addEventListener('click', () => {
    state.sim.offsetMs += 10 * 60 * 1000;
    saveState();
    showToast('Đã giả lập trôi qua 10 phút khi tắt màn hình / đóng tab. Dữ liệu vẫn giữ nguyên!', 'info');
    renderAll();
  });

  // History controls
  $('exportCsvBtn').addEventListener('click', exportCsv);
  $('exportJsonBtn').addEventListener('click', exportJson);
  $('importJsonBtn').addEventListener('click', () => $('importFileInput').click());
  $('importFileInput').addEventListener('change', (e) => {
    importJson(e.target.files[0]);
    e.target.value = '';
  });
  $('clearHistoryBtn').addEventListener('click', () => {
    openModal(
      'Xóa toàn bộ lịch sử sạc?',
      'Thao tác này sẽ xóa tất cả phiên sạc đã lưu trong bảng Lịch sử. Phiên đang sạc (nếu có) vẫn được giữ nguyên.',
      () => {
        state.history = [];
        saveState();
        renderAll();
        showToast('Đã xóa lịch sử sạc.', 'info');
      },
      'Xóa lịch sử'
    );
  });

  // Settings controls
  $('optSound').addEventListener('change', (e) => {
    state.settings.sound = e.target.checked;
    saveState();
    if (state.settings.sound) playTone('plug');
  });

  $('optTargetRange').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.settings.targetPct = v;
    $('optTargetVal').textContent = String(v);
    saveState();
    renderOverview();
  });

  $('optWakeLock').addEventListener('change', (e) => {
    state.settings.wakeLock = e.target.checked;
    saveState();
    setWakeLock(e.target.checked);
  });

  $('manualStopBtn').addEventListener('click', () => {
    if (!state.currentSession || !state.currentSession.active) return;
    openModal(
      'Chốt phiên sạc hiện tại?',
      'Đồng hồ sẽ dừng ngay lập tức và lưu phiên đang sạc vào lịch sử.',
      () => {
        stopSession('manual', state.currentSession.currentLevel, nowMs());
        renderAll();
      },
      'Chốt phiên'
    );
  });

  $('resetAllBtn').addEventListener('click', () => {
    openModal(
      'Đặt lại toàn bộ ứng dụng?',
      'Toàn bộ lịch sử, phiên sạc hiện tại và cài đặt sẽ bị xóa sạch khỏi trình duyệt.',
      () => {
        stopSimAuto();
        state = defaultState();
        saveState();
        renderAll();
        showToast('Đã đặt lại toàn bộ dữ liệu.', 'info');
      },
      'Đặt lại ngay'
    );
  });

  // Persistence hooks (screen off, switch app, close tab, power off)
  function persistImmediately() {
    saveState();
  }
  document.addEventListener('visibilitychange', () => {
    persistImmediately();
    if (!document.hidden) {
      if (state.settings.wakeLock && !wakeLockSentinel) {
        setWakeLock(true);
      }
      if (batteryObj && state.mode === 'real') {
        liveHardware.level = Math.round(batteryObj.level * 100);
        liveHardware.isCharging = Boolean(batteryObj.charging);
        reconcileHardwareEvent();
      } else {
        renderAll();
      }
    }
  });
  window.addEventListener('pagehide', persistImmediately);
  window.addEventListener('beforeunload', persistImmediately);

  // ======================== TIMERS & BOOT ========================
  function startLoops() {
    if (uiInterval) clearInterval(uiInterval);
    if (saveInterval) clearInterval(saveInterval);

    uiInterval = setInterval(() => {
      renderOverview();
    }, 1000);

    saveInterval = setInterval(() => {
      if (state.currentSession && state.currentSession.active) {
        saveState();
      }
    }, 2000);
  }

  // Auto-select simulation UI hint if Battery API missing and no prior history
  renderAll();
  initBatteryApi();
  startLoops();
  if (state.settings.wakeLock) {
    setWakeLock(true);
  }
})();
