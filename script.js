/* Giám sát Pin — Bản độc lập 3 file cho GitHub Pages
 * Đọc phần trăm pin thực tế bằng Battery Status API (navigator.getBattery).
 * Lưu bền vững bằng localStorage + mốc thời gian Unix (Date.now) để không mất dữ liệu
 * khi thoát màn hình, đóng tab hoặc tắt nguồn thiết bị.
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'battery_monitor_state_v1';
  var MAX_HISTORY_ITEMS = 100;
  var MAX_SAMPLE_POINTS = 120;
  var RESUME_GAP_MS = 20000;
  var HEARTBEAT_MS = 5000;

  var batteryRef = null;
  var batterySupported = typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function';
  var store = loadStore();
  var latestSample = null;
  var timerInterval = null;
  var heartbeatInterval = null;
  var activeChartPoints = [];
  var SLEEP_PREFS_KEY = 'battery_monitor_sleep_prefs_v1';
  var sleepOpen = false;
  var autoSleepEnabled = loadAutoSleepPref();
  var wakeLockSentinel = null;
  var prevCharging = null;
  var dismissedSessionId = null;
  var lastSleepTapAt = 0;
  var sleepHideTimer = null;
  var DRIFT_PATTERN = [
    { x: 0, y: 0 },
    { x: 4, y: -4 },
    { x: 6, y: 2 },
    { x: 2, y: 6 },
    { x: -4, y: 4 },
    { x: -6, y: -2 },
    { x: -2, y: -6 },
  ];

  function loadAutoSleepPref() {
    try {
      var raw = window.localStorage.getItem(SLEEP_PREFS_KEY);
      if (!raw) return true;
      var parsed = JSON.parse(raw);
      return typeof parsed.autoEnterOnCharge === 'boolean' ? parsed.autoEnterOnCharge : true;
    } catch (err) {
      return true;
    }
  }

  function saveAutoSleepPref(val) {
    try {
      window.localStorage.setItem(SLEEP_PREFS_KEY, JSON.stringify({ autoEnterOnCharge: Boolean(val) }));
    } catch (err) {
      // Ignore storage failure
    }
  }

  var els = {
    unsupportedBanner: document.getElementById('unsupported-banner'),
    deviceMeta: document.getElementById('device-meta'),
    stateReadout: document.getElementById('state-readout'),
    stateGlyph: document.getElementById('state-glyph'),
    stateText: document.getElementById('state-text'),
    batteryLevel: document.getElementById('battery-level'),
    batteryCaption: document.getElementById('battery-caption'),
    gaugeFillRect: document.getElementById('gauge-fill-rect'),
    gaugeStartBacking: document.getElementById('gauge-start-backing'),
    gaugeStartMarker: document.getElementById('gauge-start-marker'),
    gaugeStartArrow: document.getElementById('gauge-start-arrow'),
    gaugeStartLabel: document.getElementById('gauge-start-label'),
    rangeFrom: document.getElementById('range-from'),
    rangeTo: document.getElementById('range-to'),
    rangeSub: document.getElementById('range-sub'),
    chargeTimer: document.getElementById('charge-timer'),
    timerSub: document.getElementById('timer-sub'),
    rangeTimerGrid: document.getElementById('range-timer-grid'),
    remainingCard: document.getElementById('remaining-card'),
    remainingTimer: document.getElementById('remaining-timer'),
    remainingSub: document.getElementById('remaining-sub'),
    btnSleepMode: document.getElementById('btn-sleep-mode'),
    chkAutoSleep: document.getElementById('chk-auto-sleep'),
    btnResetSession: document.getElementById('btn-reset-session'),
    resetConfirmInline: document.getElementById('reset-confirm-inline'),
    resetConfirmText: document.getElementById('reset-confirm-text'),
    btnResetCancel: document.getElementById('btn-reset-cancel'),
    btnResetConfirm: document.getElementById('btn-reset-confirm'),
    detailStart: document.getElementById('detail-start'),
    detailEndLabel: document.getElementById('detail-end-label'),
    detailEnd: document.getElementById('detail-end'),
    detailDelta: document.getElementById('detail-delta'),
    detailRate: document.getElementById('detail-rate'),
    detailEstimateRow: document.getElementById('detail-estimate-row'),
    detailEstimateLabel: document.getElementById('detail-estimate-label'),
    detailEstimate: document.getElementById('detail-estimate'),
    detailPaceRow: document.getElementById('detail-pace-row'),
    detailStepPace: document.getElementById('detail-step-pace'),
    detailHwRow: document.getElementById('detail-hw-row'),
    detailHwEstimate: document.getElementById('detail-hw-estimate'),
    detailRemainingRow: document.getElementById('detail-remaining-row'),
    detailRemainingPct: document.getElementById('detail-remaining-pct'),
    detailSaved: document.getElementById('detail-saved'),
    detailCount: document.getElementById('detail-count'),
    sleepOverlay: document.getElementById('sleep-overlay'),
    sleepContent: document.getElementById('sleep-content'),
    sleepPercent: document.getElementById('sleep-percent'),
    sleepFrom: document.getElementById('sleep-from'),
    sleepTo: document.getElementById('sleep-to'),
    sleepTimer: document.getElementById('sleep-timer'),
    sleepControls: document.getElementById('sleep-controls'),
    btnSleepExit: document.getElementById('btn-sleep-exit'),
    chartSubtitle: document.getElementById('chart-subtitle'),
    chartMeta: document.getElementById('chart-meta'),
    chartWrap: document.getElementById('chart-wrap'),
    chartEmpty: document.getElementById('chart-empty'),
    chargeChart: document.getElementById('charge-chart'),
    chartTooltip: document.getElementById('chart-tooltip'),
    historyBody: document.getElementById('history-body'),
    historySubtitle: document.getElementById('history-subtitle'),
    btnExportCsvTop: document.getElementById('btn-export-csv-top'),
    btnExportCsv: document.getElementById('btn-export-csv'),
    btnExportJson: document.getElementById('btn-export-json'),
    btnClearAsk: document.getElementById('btn-clear-ask'),
    clearConfirmBar: document.getElementById('clear-confirm-bar'),
    btnClearCancel: document.getElementById('btn-clear-cancel'),
    btnClearConfirm: document.getElementById('btn-clear-confirm'),
    footerSync: document.getElementById('footer-sync'),
  };

  function createEmptyStore() {
    return {
      version: 1,
      activeSession: null,
      lastCompletedSession: null,
      history: [],
      lastSavedAt: null,
      fullStopLock: false,
    };
  }

  function isValidSample(value) {
    return (
      value &&
      typeof value === 'object' &&
      typeof value.t === 'number' &&
      isFinite(value.t) &&
      typeof value.level === 'number' &&
      isFinite(value.level)
    );
  }

  function isValidSession(s) {
    return (
      s &&
      typeof s === 'object' &&
      typeof s.id === 'string' &&
      typeof s.startTime === 'number' &&
      isFinite(s.startTime) &&
      typeof s.lastSeenAt === 'number' &&
      isFinite(s.lastSeenAt) &&
      (s.endTime === null || (typeof s.endTime === 'number' && isFinite(s.endTime))) &&
      typeof s.startLevel === 'number' &&
      typeof s.currentLevel === 'number' &&
      typeof s.peakLevel === 'number' &&
      (s.endLevel === null || typeof s.endLevel === 'number') &&
      typeof s.active === 'boolean' &&
      (s.stopReason === null || s.stopReason === 'full' || s.stopReason === 'unplugged') &&
      typeof s.detectedOnResume === 'boolean' &&
      Array.isArray(s.samples) &&
      s.samples.every(isValidSample)
    );
  }

  function loadStore() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return createEmptyStore();
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) {
        return createEmptyStore();
      }
      return {
        version: 1,
        activeSession: isValidSession(parsed.activeSession) ? parsed.activeSession : null,
        lastCompletedSession: isValidSession(parsed.lastCompletedSession)
          ? parsed.lastCompletedSession
          : null,
        history: Array.isArray(parsed.history)
          ? parsed.history.filter(isValidSession).slice(0, MAX_HISTORY_ITEMS)
          : [],
        lastSavedAt:
          typeof parsed.lastSavedAt === 'number' && isFinite(parsed.lastSavedAt)
            ? parsed.lastSavedAt
            : null,
        fullStopLock: Boolean(parsed.fullStopLock),
      };
    } catch (err) {
      return createEmptyStore();
    }
  }

  function saveStore(nextStore) {
    store = nextStore;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch (err) {
      // Bộ nhớ cục bộ có thể đầy hoặc bị chặn ở chế độ ẩn danh
    }
  }

  function clampPercent(level) {
    if (typeof level !== 'number' || !isFinite(level)) return 0;
    return Math.max(0, Math.min(100, Math.round(level * 100)));
  }

  function generateId(now) {
    return 'chg_' + now + '_' + Math.random().toString(36).slice(2, 8);
  }

  function appendSample(existing, t, level, force) {
    var prev = existing[existing.length - 1];
    if (prev && !force && prev.level === level && t - prev.t < 60000) {
      return existing;
    }
    var next = existing.concat([{ t: t, level: level }]);
    if (next.length <= MAX_SAMPLE_POINTS) return next;
    var first = next[0];
    var last = next[next.length - 1];
    var inner = next.slice(1, -1);
    var innerTarget = MAX_SAMPLE_POINTS - 2;
    var thinned = [];
    for (var i = 0; i < innerTarget; i += 1) {
      var idx = Math.floor((i * inner.length) / innerTarget);
      thinned.push(inner[idx]);
    }
    return [first].concat(thinned, [last]);
  }

  function prependHistory(history, session) {
    var filtered = history.filter(function (item) {
      return item.id !== session.id;
    });
    return [session].concat(filtered).slice(0, MAX_HISTORY_ITEMS);
  }

  function reconcile(currentStore, sample, now, isResume) {
    var pct = clampPercent(sample.level);
    var active = currentStore.activeSession;
    var gapDetected = Boolean(active && (isResume || now - active.lastSeenAt > RESUME_GAP_MS));

    // Đang cắm sạc và dưới 100%
    if (sample.charging && pct < 100) {
      if (!active) {
        var newSession = {
          id: generateId(now),
          startTime: now,
          lastSeenAt: now,
          endTime: null,
          startLevel: pct,
          currentLevel: pct,
          peakLevel: pct,
          endLevel: null,
          active: true,
          stopReason: null,
          detectedOnResume: false,
          samples: [{ t: now, level: pct }],
        };
        return {
          changed: true,
          store: {
            version: 1,
            activeSession: newSession,
            lastCompletedSession: currentStore.lastCompletedSession,
            history: currentStore.history,
            lastSavedAt: now,
            fullStopLock: false,
          },
        };
      }

      var updatedSamples = appendSample(active.samples, now, pct, false);
      var updated = {
        id: active.id,
        startTime: active.startTime,
        lastSeenAt: now,
        endTime: null,
        startLevel: active.startLevel,
        currentLevel: pct,
        peakLevel: Math.max(active.peakLevel, pct),
        endLevel: null,
        active: true,
        stopReason: null,
        detectedOnResume: active.detectedOnResume,
        samples: updatedSamples,
      };
      var changed =
        active.currentLevel !== pct ||
        active.peakLevel !== updated.peakLevel ||
        active.samples.length !== updatedSamples.length ||
        now - active.lastSeenAt >= HEARTBEAT_MS ||
        currentStore.fullStopLock;

      return {
        changed: changed,
        store: {
          version: 1,
          activeSession: updated,
          lastCompletedSession: currentStore.lastCompletedSession,
          history: currentStore.history,
          lastSavedAt: changed ? now : currentStore.lastSavedAt,
          fullStopLock: false,
        },
      };
    }

    // Sạc đầy 100% -> tự động dừng và khóa cho đến khi rút sạc hoặc pin < 100%
    if (sample.charging && pct >= 100) {
      if (active) {
        var fullSamples = appendSample(active.samples, now, 100, active.currentLevel !== 100);
        var fullSession = {
          id: active.id,
          startTime: active.startTime,
          lastSeenAt: now,
          endTime: now,
          startLevel: active.startLevel,
          currentLevel: 100,
          peakLevel: 100,
          endLevel: 100,
          active: false,
          stopReason: 'full',
          detectedOnResume: gapDetected,
          samples: fullSamples,
        };
        return {
          changed: true,
          store: {
            version: 1,
            activeSession: null,
            lastCompletedSession: fullSession,
            history: prependHistory(currentStore.history, fullSession),
            lastSavedAt: now,
            fullStopLock: true,
          },
        };
      }
      if (!currentStore.fullStopLock) {
        return {
          changed: true,
          store: {
            version: 1,
            activeSession: null,
            lastCompletedSession: currentStore.lastCompletedSession,
            history: currentStore.history,
            lastSavedAt: now,
            fullStopLock: true,
          },
        };
      }
      return { changed: false, store: currentStore };
    }

    // Rút sạc -> tự động dừng phiên đang chạy
    if (active) {
      var stopSamples = appendSample(
        active.samples,
        now,
        pct,
        active.currentLevel !== pct || now - active.lastSeenAt >= 10000
      );
      var stoppedSession = {
        id: active.id,
        startTime: active.startTime,
        lastSeenAt: now,
        endTime: now,
        startLevel: active.startLevel,
        currentLevel: pct,
        peakLevel: Math.max(active.peakLevel, pct),
        endLevel: pct,
        active: false,
        stopReason: 'unplugged',
        detectedOnResume: gapDetected,
        samples: stopSamples,
      };
      return {
        changed: true,
        store: {
          version: 1,
          activeSession: null,
          lastCompletedSession: stoppedSession,
          history: prependHistory(currentStore.history, stoppedSession),
          lastSavedAt: now,
          fullStopLock: false,
        },
      };
    }

    if (currentStore.fullStopLock) {
      return {
        changed: true,
        store: {
          version: 1,
          activeSession: null,
          lastCompletedSession: currentStore.lastCompletedSession,
          history: currentStore.history,
          lastSavedAt: now,
          fullStopLock: false,
        },
      };
    }

    return { changed: false, store: currentStore };
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function formatDuration(ms) {
    var totalSeconds = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(totalSeconds / 3600);
    var m = Math.floor((totalSeconds % 3600) / 60);
    var s = totalSeconds % 60;
    return pad(h) + ':' + pad(m) + ':' + pad(s);
  }

  function formatTimestamp(ts) {
    if (typeof ts !== 'number' || !isFinite(ts)) return '--:--:--';
    var d = new Date(ts);
    return (
      pad(d.getHours()) +
      ':' +
      pad(d.getMinutes()) +
      ':' +
      pad(d.getSeconds()) +
      ' · ' +
      pad(d.getDate()) +
      '/' +
      pad(d.getMonth() + 1)
    );
  }

  function formatClockOnly(ts) {
    if (typeof ts !== 'number' || !isFinite(ts)) return '--:--';
    var d = new Date(ts);
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function formatEstimate(seconds) {
    if (typeof seconds !== 'number' || !isFinite(seconds) || seconds < 0) {
      return 'Thiết bị chưa báo';
    }
    if (seconds === 0) return '0 phút';
    if (seconds < 60) return 'Dưới 1 phút';
    var totalMin = Math.round(seconds / 60);
    var h = Math.floor(totalMin / 60);
    var m = totalMin % 60;
    if (h === 0) return m + ' phút';
    if (m === 0) return h + ' giờ';
    return h + ' giờ ' + m + ' phút';
  }

  function getDisplaySession() {
    return store.activeSession || store.lastCompletedSession || null;
  }

  function getSessionEndLevel(session) {
    return session.active ? session.currentLevel : session.endLevel !== null ? session.endLevel : session.currentLevel;
  }

  function getSessionDuration(session, now) {
    var end = session.active ? now : session.endTime !== null ? session.endTime : session.lastSeenAt;
    return Math.max(0, end - session.startTime);
  }

  function getChargeRate(session, now) {
    var duration = getSessionDuration(session, now);
    var delta = getSessionEndLevel(session) - session.startLevel;
    if (duration < 30000 || delta <= 0) return null;
    return delta / (duration / 3600000);
  }

  function getAverageHistoricalRate(history) {
    var totalDelta = 0;
    var totalHours = 0;
    var used = 0;
    for (var i = 0; i < history.length && used < 5; i += 1) {
      var session = history[i];
      var end = session.endTime !== null ? session.endTime : session.lastSeenAt;
      var duration = Math.max(0, end - session.startTime);
      var delta = getSessionEndLevel(session) - session.startLevel;
      if (duration >= 60000 && delta >= 2) {
        totalDelta += delta;
        totalHours += duration / 3600000;
        used += 1;
      }
    }
    if (used === 0 || totalHours <= 0 || totalDelta <= 0) return null;
    return totalDelta / totalHours;
  }

  var STEP_RECENCY_WEIGHTS = [1.0, 0.55, 0.3, 0.16];
  var MIN_VALID_SEC_PER_PCT = 5;

  function extractUpwardStepRates(samples) {
    if (!samples || samples.length < 2) return [];
    var milestones = [samples[0]];
    for (var i = 1; i < samples.length; i += 1) {
      var pt = samples[i];
      var last = milestones[milestones.length - 1];
      if (pt.level > last.level && pt.t >= last.t) {
        milestones.push(pt);
      }
    }
    var steps = [];
    for (var j = 1; j < milestones.length; j += 1) {
      var prev = milestones[j - 1];
      var curr = milestones[j];
      var deltaPct = curr.level - prev.level;
      var durationSec = (curr.t - prev.t) / 1000;
      var secPerPct = durationSec / deltaPct;
      if (deltaPct > 0 && secPerPct >= MIN_VALID_SEC_PER_PCT) {
        steps.push({
          fromLevel: prev.level,
          toLevel: curr.level,
          deltaPct: deltaPct,
          durationSec: durationSec,
          secPerPct: secPerPct,
          endT: curr.t,
        });
      }
    }
    return steps;
  }

  function formatStepPace(secPerPct) {
    if (typeof secPerPct !== 'number' || !isFinite(secPerPct) || secPerPct <= 0) {
      return '--';
    }
    var rounded = Math.round(secPerPct);
    if (rounded < 60) return rounded + ' giây / %';
    var m = Math.floor(rounded / 60);
    var s = rounded % 60;
    if (s === 0) return m + ' phút / %';
    return m + 'p ' + s + 's / %';
  }

  function emptyRemaining(remainingPercent, source, seconds, nextTriggerLevel) {
    return {
      seconds: seconds,
      remainingPercent: remainingPercent,
      source: source,
      ratePerHour: null,
      secPerPercent: null,
      lastStepSecPerPct: null,
      lastStepRange: null,
      nextTriggerLevel: nextTriggerLevel || null,
      stepsMeasured: 0,
      trend: 'none',
      liveStretched: false,
      estimatedFullAt: null,
    };
  }

  function calculateRemainingChargeTime(sample, activeSession, _history, now) {
    if (!sample) {
      return emptyRemaining(0, 'calibrating', null, null);
    }
    var pct = clampPercent(sample.level);
    var remainingPercent = Math.max(0, 100 - pct);

    if (pct >= 100 && sample.charging) {
      return emptyRemaining(0, 'full', 0, null);
    }
    if (!sample.charging) {
      return emptyRemaining(remainingPercent, 'unplugged', null, null);
    }
    if (!activeSession) {
      return emptyRemaining(remainingPercent, 'waiting_first_step', null, Math.min(100, pct + 1));
    }

    var steps = extractUpwardStepRates(activeSession.samples);
    if (steps.length === 0) {
      var nextLvl = Math.min(100, Math.max(activeSession.startLevel, pct) + 1);
      return emptyRemaining(remainingPercent, 'waiting_first_step', null, nextLvl);
    }

    var recentCount = Math.min(steps.length, STEP_RECENCY_WEIGHTS.length);
    var weightedSum = 0;
    var weightTotal = 0;
    for (var age = 0; age < recentCount; age += 1) {
      var step = steps[steps.length - 1 - age];
      var w = STEP_RECENCY_WEIGHTS[age];
      weightedSum += step.secPerPct * w;
      weightTotal += w;
    }
    var baseSecPerPct = weightedSum / weightTotal;
    var lastStep = steps[steps.length - 1];
    var currentStepElapsedSec = Math.max(0, (now - lastStep.endT) / 1000);
    var liveStretched = currentStepElapsedSec > baseSecPerPct * 1.15;
    var effectiveSecPerPct = liveStretched
      ? Math.min(baseSecPerPct * 3, currentStepElapsedSec)
      : baseSecPerPct;

    var trend = 'steady';
    if (liveStretched) {
      trend = 'slower';
    } else if (steps.length >= 2) {
      var prevStep = steps[steps.length - 2];
      if (lastStep.secPerPct >= prevStep.secPerPct * 1.12) {
        trend = 'slower';
      } else if (lastStep.secPerPct <= prevStep.secPerPct * 0.88) {
        trend = 'faster';
      }
    }

    var seconds = Math.max(1, Math.round(remainingPercent * effectiveSecPerPct));
    var ratePerHour = effectiveSecPerPct > 0 ? 3600 / effectiveSecPerPct : null;

    return {
      seconds: seconds,
      remainingPercent: remainingPercent,
      source: 'dynamic_step',
      ratePerHour: ratePerHour,
      secPerPercent: effectiveSecPerPct,
      lastStepSecPerPct: lastStep.secPerPct,
      lastStepRange: lastStep.fromLevel + '% → ' + lastStep.toLevel + '%',
      nextTriggerLevel: null,
      stepsMeasured: steps.length,
      trend: trend,
      liveStretched: liveStretched,
      estimatedFullAt: now + seconds * 1000,
    };
  }

  function formatRemainingCountdown(seconds) {
    if (typeof seconds !== 'number' || !isFinite(seconds) || seconds < 0) return '--:--:--';
    return formatDuration(seconds * 1000);
  }

  function resetCurrentSession(currentStore, sample, now) {
    if (sample && sample.charging) {
      var pct = clampPercent(sample.level);
      if (pct < 100) {
        var fresh = {
          id: generateId(now),
          startTime: now,
          lastSeenAt: now,
          endTime: null,
          startLevel: pct,
          currentLevel: pct,
          peakLevel: pct,
          endLevel: null,
          active: true,
          stopReason: null,
          detectedOnResume: false,
          samples: [{ t: now, level: pct }],
        };
        return {
          version: 1,
          activeSession: fresh,
          lastCompletedSession: null,
          history: currentStore.history,
          lastSavedAt: now,
          fullStopLock: false,
        };
      }
    }
    return {
      version: 1,
      activeSession: null,
      lastCompletedSession: null,
      history: currentStore.history,
      lastSavedAt: now,
      fullStopLock: Boolean(sample && sample.charging && clampPercent(sample.level) >= 100),
    };
  }

  function renderGauge(pct, charging, displaySession) {
    var maxFillWidth = 308;
    var fillW = pct === null ? 0 : Math.max(0, Math.min(maxFillWidth, (pct / 100) * maxFillWidth));
    els.gaugeFillRect.setAttribute('width', fillW.toFixed(1));
    if (charging && pct !== null && pct < 100) {
      els.gaugeFillRect.setAttribute('fill', 'url(#chargeFill)');
    } else if (pct === 100) {
      els.gaugeFillRect.setAttribute('fill', '#2563EB');
    } else if (pct !== null && pct <= 20) {
      els.gaugeFillRect.setAttribute('fill', '#D97706');
    } else {
      els.gaugeFillRect.setAttribute('fill', '#334155');
    }

    if (displaySession) {
      var x = 18 + (Math.max(0, Math.min(100, displaySession.startLevel)) / 100) * maxFillWidth;
      var insideFill = pct !== null && displaySession.startLevel <= pct;
      els.gaugeStartBacking.setAttribute('x1', x.toFixed(1));
      els.gaugeStartBacking.setAttribute('x2', x.toFixed(1));
      els.gaugeStartBacking.setAttribute('stroke', insideFill ? '#0F172A' : '#CBD5E1');
      els.gaugeStartBacking.setAttribute('stroke-opacity', insideFill ? '0.3' : '0.8');
      els.gaugeStartBacking.setAttribute('opacity', '1');
      els.gaugeStartMarker.setAttribute('x1', x.toFixed(1));
      els.gaugeStartMarker.setAttribute('x2', x.toFixed(1));
      els.gaugeStartMarker.setAttribute('stroke', insideFill ? '#FFFFFF' : '#2563EB');
      els.gaugeStartMarker.setAttribute('opacity', '1');
      els.gaugeStartArrow.setAttribute(
        'points',
        (x - 4).toFixed(1) + ',28 ' + (x + 4).toFixed(1) + ',28 ' + x.toFixed(1) + ',34'
      );
      els.gaugeStartArrow.setAttribute('opacity', '1');
      els.gaugeStartLabel.setAttribute('x', Math.max(36, Math.min(308, x)).toFixed(1));
      els.gaugeStartLabel.textContent = 'Bắt đầu ' + displaySession.startLevel + '%';
      els.gaugeStartLabel.setAttribute('opacity', '1');
    } else {
      els.gaugeStartBacking.setAttribute('opacity', '0');
      els.gaugeStartMarker.setAttribute('opacity', '0');
      els.gaugeStartArrow.setAttribute('opacity', '0');
      els.gaugeStartLabel.setAttribute('opacity', '0');
    }
  }

  function renderChart(session) {
    var svg = els.chargeChart;
    if (!session || !session.samples || session.samples.length === 0) {
      els.chartEmpty.classList.remove('hidden');
      svg.classList.add('hidden');
      els.chartMeta.textContent = '0 điểm đo';
      els.chartSubtitle.textContent = 'Ghi nhận tự động mỗi khi phần trăm pin thay đổi';
      activeChartPoints = [];
      return;
    }

    els.chartEmpty.classList.add('hidden');
    svg.classList.remove('hidden');

    var samples = session.samples;
    els.chartMeta.textContent = samples.length + ' điểm đo';
    els.chartSubtitle.textContent = session.active
      ? 'Đang ghi nhận phiên sạc từ ' + session.startLevel + '% đến ' + session.currentLevel + '%'
      : 'Phiên gần nhất: sạc từ ' + session.startLevel + '% đến ' + getSessionEndLevel(session) + '%';

    var W = 880;
    var H = 240;
    var padL = 48;
    var padR = 24;
    var padT = 20;
    var padB = 34;
    var plotW = W - padL - padR;
    var plotH = H - padT - padB;

    var minT = samples[0].t;
    var maxT = samples[samples.length - 1].t;
    var spanT = Math.max(1000, maxT - minT);

    var minL = Math.max(0, Math.floor((Math.min.apply(null, samples.map(function (p) { return p.level; })) - 5) / 10) * 10);
    var maxL = Math.min(100, Math.ceil((Math.max.apply(null, samples.map(function (p) { return p.level; })) + 5) / 10) * 10);
    if (maxL - minL < 20) {
      minL = Math.max(0, maxL - 20);
      if (maxL - minL < 20) maxL = Math.min(100, minL + 20);
    }
    var spanL = Math.max(1, maxL - minL);

    function xOf(t) {
      if (samples.length === 1) return padL + plotW / 2;
      return padL + ((t - minT) / spanT) * plotW;
    }
    function yOf(level) {
      return padT + plotH - ((level - minL) / spanL) * plotH;
    }

    var strokeColor = session.stopReason === 'full' ? '#2563EB' : '#059669';
    var fillColor = session.stopReason === 'full' ? 'rgba(37,99,235,0.08)' : 'rgba(5,150,105,0.10)';

    var html = '';
    // Horizontal grid lines
    var steps = 4;
    for (var i = 0; i <= steps; i += 1) {
      var val = Math.round(minL + (spanL * i) / steps);
      var gy = yOf(val);
      html +=
        '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" stroke="#E2E8F0" stroke-width="1" />' +
        '<text x="' + (padL - 10) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" font-family="JetBrains Mono, monospace" font-size="11" fill="#64748B">' + val + '%</text>';
    }

    // X-axis labels
    html +=
      '<text x="' + padL + '" y="' + (H - 10) + '" text-anchor="start" font-family="JetBrains Mono, monospace" font-size="11" fill="#64748B">' + formatClockOnly(minT) + '</text>' +
      '<text x="' + (W - padR) + '" y="' + (H - 10) + '" text-anchor="end" font-family="JetBrains Mono, monospace" font-size="11" fill="#64748B">' + formatClockOnly(maxT) + '</text>';

    activeChartPoints = samples.map(function (pt) {
      return { x: xOf(pt.t), y: yOf(pt.level), t: pt.t, level: pt.level };
    });

    if (activeChartPoints.length > 1) {
      var lineD = activeChartPoints
        .map(function (pt, idx) {
          return (idx === 0 ? 'M ' : 'L ') + pt.x.toFixed(1) + ' ' + pt.y.toFixed(1);
        })
        .join(' ');
      var areaD =
        lineD +
        ' L ' + activeChartPoints[activeChartPoints.length - 1].x.toFixed(1) + ' ' + (padT + plotH).toFixed(1) +
        ' L ' + activeChartPoints[0].x.toFixed(1) + ' ' + (padT + plotH).toFixed(1) + ' Z';
      html += '<path d="' + areaD + '" fill="' + fillColor + '" />';
      html += '<path d="' + lineD + '" fill="none" stroke="' + strokeColor + '" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />';
    }

    // First & last highlight dots
    var firstPt = activeChartPoints[0];
    var lastPt = activeChartPoints[activeChartPoints.length - 1];
    html += '<circle cx="' + firstPt.x.toFixed(1) + '" cy="' + firstPt.y.toFixed(1) + '" r="4.5" fill="#FFFFFF" stroke="' + strokeColor + '" stroke-width="2" />';
    if (activeChartPoints.length > 1) {
      html += '<circle cx="' + lastPt.x.toFixed(1) + '" cy="' + lastPt.y.toFixed(1) + '" r="4.5" fill="' + strokeColor + '" stroke="#FFFFFF" stroke-width="2" />';
    }

    html += '<line id="chart-crosshair" x1="0" y1="' + padT + '" x2="0" y2="' + (padT + plotH) + '" stroke="#94A3B8" stroke-width="1" stroke-dasharray="3 3" opacity="0" />';
    html += '<circle id="chart-hover-dot" cx="0" cy="0" r="5" fill="#0F172A" stroke="#FFFFFF" stroke-width="2" opacity="0" />';

    svg.innerHTML = html;
  }

  function renderHistory() {
    var tbody = els.historyBody;
    var items = store.history;
    els.detailCount.textContent = String(items.length);
    els.historySubtitle.textContent =
      items.length > 0
        ? 'Đã lưu ' + items.length + ' / ' + MAX_HISTORY_ITEMS + ' phiên gần nhất trực tiếp trên thiết bị'
        : 'Lưu tối đa ' + MAX_HISTORY_ITEMS + ' phiên gần nhất trực tiếp trên thiết bị';

    if (items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">Chưa có phiên sạc nào được ghi nhận.</td></tr>';
      return;
    }

    tbody.innerHTML = items
      .map(function (session) {
        var endLevel = getSessionEndLevel(session);
        var durationMs = getSessionDuration(session, session.endTime || session.lastSeenAt);
        var rate = getChargeRate(session, session.endTime || session.lastSeenAt);
        var statusClass = session.stopReason === 'full' ? 'status-full' : 'status-unplugged';
        var statusText = session.stopReason === 'full' ? '✓ Đầy 100%' : '○ Đã rút sạc';
        var noteText = session.detectedOnResume
          ? 'Dừng khi mở lại trang'
          : session.stopReason === 'full'
            ? 'Tự động dừng 100%'
            : 'Tự động dừng rút sạc';

        return (
          '<tr>' +
          '<td class="' + statusClass + '">' + statusText + '</td>' +
          '<td class="mono">Từ ' + session.startLevel + '% đến ' + endLevel + '%</td>' +
          '<td class="mono">' + formatTimestamp(session.startTime) + '</td>' +
          '<td class="mono">' + formatTimestamp(session.endTime) + '</td>' +
          '<td class="mono"><strong>' + formatDuration(durationMs) + '</strong></td>' +
          '<td class="mono">' + (rate === null ? '—' : rate.toFixed(1) + ' %/giờ') + '</td>' +
          '<td class="note-muted">' + noteText + '</td>' +
          '<td class="col-action"><button type="button" class="btn-row-delete" data-delete-id="' + escapeAttr(session.id) + '" aria-label="Xóa phiên sạc từ ' + session.startLevel + '% đến ' + endLevel + '%">Xóa</button></td>' +
          '</tr>'
        );
      })
      .join('');
  }

  function escapeAttr(str) {
    return String(str).replace(/[^a-zA-Z0-9_-]/g, '');
  }

  function renderTimerOnly() {
    var now = Date.now();
    var displaySession = getDisplaySession();
    if (!displaySession) {
      els.chargeTimer.textContent = '00:00:00';
    } else {
      var ms = getSessionDuration(displaySession, now);
      els.chargeTimer.textContent = formatDuration(ms);
      if (displaySession.active) {
        var rate = getChargeRate(displaySession, now);
        els.detailRate.textContent = rate === null ? 'Đang tính...' : rate.toFixed(1) + ' %/giờ';
      }
    }
    if (latestSample && latestSample.charging && clampPercent(latestSample.level) < 100) {
      renderRemainingUI(calculateRemainingChargeTime(latestSample, store.activeSession, store.history, now));
    }
    if (sleepOpen) {
      renderSleepOverlay(now, latestSample ? clampPercent(latestSample.level) : null, latestSample ? Boolean(latestSample.charging) : false, displaySession);
    }
  }

  function requestSleepWakeLock() {
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function' || !sleepOpen) return;
    navigator.wakeLock.request('screen').then(function (sentinel) {
      if (!sleepOpen) {
        sentinel.release().catch(function () {});
        return;
      }
      wakeLockSentinel = sentinel;
      sentinel.addEventListener('release', function () {
        if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
      });
    }).catch(function () {
      // Trình duyệt hoặc hệ điều hành có thể từ chối khi pin quá yếu
    });
  }

  function releaseSleepWakeLock() {
    if (wakeLockSentinel) {
      var s = wakeLockSentinel;
      wakeLockSentinel = null;
      s.release().catch(function () {});
    }
  }

  function requestSleepFullscreen() {
    try {
      if (!document.fullscreenElement && typeof document.documentElement.requestFullscreen === 'function') {
        var p = document.documentElement.requestFullscreen();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (err) {
      // Một số trình duyệt yêu cầu tương tác chạm trước khi toàn màn hình
    }
  }

  function scheduleDimSleepControls() {
    if (!els.sleepControls) return;
    els.sleepControls.classList.remove('dimmed');
    if (sleepHideTimer) window.clearTimeout(sleepHideTimer);
    sleepHideTimer = window.setTimeout(function () {
      if (els.sleepControls) els.sleepControls.classList.add('dimmed');
    }, 3500);
  }

  function enterSleepMode() {
    sleepOpen = true;
    if (els.sleepOverlay) els.sleepOverlay.classList.remove('hidden');
    requestSleepWakeLock();
    requestSleepFullscreen();
    scheduleDimSleepControls();
    renderSleepOverlay(
      Date.now(),
      latestSample ? clampPercent(latestSample.level) : null,
      latestSample ? Boolean(latestSample.charging) : false,
      getDisplaySession()
    );
  }

  function exitSleepMode() {
    sleepOpen = false;
    dismissedSessionId = store.activeSession ? store.activeSession.id : null;
    if (els.sleepOverlay) els.sleepOverlay.classList.add('hidden');
    if (sleepHideTimer) {
      window.clearTimeout(sleepHideTimer);
      sleepHideTimer = null;
    }
    releaseSleepWakeLock();
    try {
      if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
        var p = document.exitFullscreen();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (err) {
      // Bỏ qua nếu không ở chế độ toàn màn hình
    }
  }

  function renderSleepOverlay(now, pct, charging, displaySession) {
    if (!els.sleepOverlay || !sleepOpen) return;
    var isFull = charging && pct !== null && pct >= 100;
    els.sleepPercent.className = 'sleep-percent mono' + (isFull ? ' full' : charging ? ' charging' : '');
    els.sleepPercent.innerHTML = (pct === null ? '--' : pct) + '<span class="sleep-unit">%</span>';
    if (displaySession) {
      els.sleepFrom.textContent = displaySession.startLevel + '%';
      els.sleepTo.textContent = getSessionEndLevel(displaySession) + '%';
      els.sleepTimer.textContent = formatDuration(getSessionDuration(displaySession, now));
    } else {
      els.sleepFrom.textContent = '--%';
      els.sleepTo.textContent = '--%';
      els.sleepTimer.textContent = '00:00:00';
    }
    var bucket = Math.floor(Math.max(0, now) / 60000);
    var offset = DRIFT_PATTERN[bucket % DRIFT_PATTERN.length];
    if (els.sleepContent) {
      els.sleepContent.style.transform = 'translate3d(' + offset.x + 'px, ' + offset.y + 'px, 0)';
    }
  }

  function renderRemainingUI(remEstimate) {
    var showRemaining = Boolean(latestSample && latestSample.charging && clampPercent(latestSample.level) < 100);
    if (els.remainingCard) {
      els.remainingCard.classList.toggle('hidden', !showRemaining);
    }
    if (els.rangeTimerGrid) {
      els.rangeTimerGrid.classList.toggle('two-cols', !showRemaining);
    }
    if (els.detailEstimateRow) els.detailEstimateRow.classList.toggle('hidden', !showRemaining);
    if (els.detailPaceRow) els.detailPaceRow.classList.toggle('hidden', !showRemaining);
    if (els.detailHwRow) els.detailHwRow.classList.toggle('hidden', !showRemaining);
    if (els.detailRemainingRow) els.detailRemainingRow.classList.toggle('hidden', !showRemaining);

    if (!showRemaining) {
      return;
    }

    if (remEstimate.source === 'waiting_first_step') {
      var startPct = store.activeSession ? store.activeSession.startLevel : (latestSample ? clampPercent(latestSample.level) : 0);
      var nextPct = remEstimate.nextTriggerLevel || Math.min(100, startPct + 1);
      els.remainingTimer.textContent = '--:--:--';
      els.remainingSub.textContent =
        'Chưa tính ở mốc đầu ' + startPct + '% · Chờ lên ' + nextPct + '% để tự động tính';
      els.detailEstimateLabel.textContent = 'Thời gian dự kiến còn lại';
      els.detailEstimate.textContent = 'Chờ lên ' + nextPct + '%';
      if (els.detailStepPace) els.detailStepPace.textContent = 'Chờ lên ' + nextPct + '%';
      if (els.detailHwEstimate) {
        els.detailHwEstimate.textContent = latestSample ? formatEstimate(latestSample.chargingTime) : 'Thiết bị chưa báo';
      }
      els.detailRemainingPct.textContent = '+' + remEstimate.remainingPercent + '%';
    } else if (remEstimate.source === 'dynamic_step' && remEstimate.secPerPercent !== null) {
      var fullClock = formatClockOnly(remEstimate.estimatedFullAt);
      var paceText = formatStepPace(remEstimate.secPerPercent);
      els.remainingTimer.textContent = formatRemainingCountdown(remEstimate.seconds);
      if (remEstimate.liveStretched) {
        els.remainingSub.textContent =
          'Còn thiếu +' + remEstimate.remainingPercent + '% · Đang chậm hơn (dùng máy · ' + paceText + ' · đầy ~' + fullClock + ')';
      } else if (remEstimate.trend === 'slower') {
        els.remainingSub.textContent =
          'Còn thiếu +' + remEstimate.remainingPercent + '% · Chậm hơn bước trước (' + remEstimate.lastStepRange + ': ' + formatStepPace(remEstimate.lastStepSecPerPct) + ' · đầy ~' + fullClock + ')';
      } else if (remEstimate.trend === 'faster') {
        els.remainingSub.textContent =
          'Còn thiếu +' + remEstimate.remainingPercent + '% · Nhanh hơn bước trước (' + remEstimate.lastStepRange + ': ' + formatStepPace(remEstimate.lastStepSecPerPct) + ' · đầy ~' + fullClock + ')';
      } else {
        els.remainingSub.textContent =
          'Còn thiếu +' + remEstimate.remainingPercent + '% · Đo từ ' + remEstimate.lastStepRange + ' (' + paceText + ' · đầy ~' + fullClock + ')';
      }
      els.detailEstimateLabel.textContent = 'Thời gian dự kiến còn lại';
      els.detailEstimate.textContent = formatEstimate(remEstimate.seconds);
      if (els.detailStepPace) els.detailStepPace.textContent = paceText;
      if (els.detailHwEstimate) {
        els.detailHwEstimate.textContent = latestSample ? formatEstimate(latestSample.chargingTime) : 'Thiết bị chưa báo';
      }
      els.detailRemainingPct.textContent = '+' + remEstimate.remainingPercent + '%';
    } else {
      els.remainingTimer.textContent = '--:--:--';
      els.remainingSub.textContent = 'Còn thiếu +' + remEstimate.remainingPercent + '% · Đang chờ cảm biến pin...';
      els.detailEstimateLabel.textContent = 'Thời gian dự kiến còn lại';
      els.detailEstimate.textContent = 'Đang chờ dữ liệu...';
      if (els.detailStepPace) els.detailStepPace.textContent = '--';
      els.detailRemainingPct.textContent = '+' + remEstimate.remainingPercent + '%';
    }
  }

  function renderAll() {
    var now = Date.now();
    var pct = latestSample ? clampPercent(latestSample.level) : null;
    var charging = latestSample ? Boolean(latestSample.charging) : false;
    var displaySession = getDisplaySession();

    // Header state
    if (!batterySupported) {
      els.unsupportedBanner.classList.remove('hidden');
      els.deviceMeta.textContent = 'Trình duyệt không hỗ trợ Battery Status API';
      els.stateReadout.className = 'state-readout';
      els.stateGlyph.textContent = '—';
      els.stateText.textContent = 'Không hỗ trợ đọc pin';
      els.batteryLevel.innerHTML = '--<span class="unit">%</span>';
      els.batteryCaption.textContent = 'Mở trên Chrome / Edge / Android để đọc pin thực tế';
    } else if (!latestSample) {
      els.unsupportedBanner.classList.add('hidden');
      els.deviceMeta.textContent = 'Đang đồng bộ cảm biến pin...';
      els.stateReadout.className = 'state-readout';
      els.stateGlyph.textContent = '○';
      els.stateText.textContent = 'Đang kết nối';
    } else {
      els.unsupportedBanner.classList.add('hidden');
      els.deviceMeta.textContent = 'Đọc trực tiếp từ phần cứng thiết bị (Battery Status API)';
      els.batteryLevel.innerHTML = pct + '<span class="unit">%</span>';

      if (charging && pct >= 100) {
        els.stateReadout.className = 'state-readout full';
        els.stateGlyph.textContent = '✓';
        els.stateText.textContent = 'Đã đầy 100%';
        els.batteryCaption.textContent = 'Pin đã đầy 100% · Đã tự động dừng tính giờ';
      } else if (charging) {
        els.stateReadout.className = 'state-readout charging';
        els.stateGlyph.textContent = '●';
        els.stateText.textContent = 'Đang sạc';
        els.batteryCaption.textContent = 'Đang tự động tính thời gian và lưu bền vững trên máy';
      } else if (pct !== null && pct <= 20) {
        els.stateReadout.className = 'state-readout low';
        els.stateGlyph.textContent = '▲';
        els.stateText.textContent = 'Pin yếu · Đã rút sạc';
        els.batteryCaption.textContent = 'Đang dùng pin thiết bị';
      } else {
        els.stateReadout.className = 'state-readout';
        els.stateGlyph.textContent = '○';
        els.stateText.textContent = 'Đã rút sạc';
        els.batteryCaption.textContent = 'Cắm sạc để tự động bắt đầu phiên đo mới';
      }
    }

    renderGauge(pct, charging, displaySession);

    // Charging range & timer
    if (displaySession) {
      var endLevel = getSessionEndLevel(displaySession);
      var delta = endLevel - displaySession.startLevel;
      els.rangeFrom.textContent = displaySession.startLevel + '%';
      els.rangeTo.textContent = endLevel + '%';
      els.rangeSub.textContent = displaySession.active
        ? 'Đang tăng ' + (delta >= 0 ? '+' + delta : delta) + '% trong phiên hiện tại'
        : displaySession.stopReason === 'full'
          ? 'Hoàn tất phiên sạc đầy 100% (+' + Math.max(0, delta) + '%)'
          : 'Đã dừng khi rút sạc (' + (delta >= 0 ? '+' + delta : delta) + '%)';

      els.chargeTimer.textContent = formatDuration(getSessionDuration(displaySession, now));
      if (displaySession.active) {
        els.timerSub.textContent = 'Đang đếm · Tự dừng khi đầy 100% hoặc rút sạc';
      } else if (displaySession.detectedOnResume) {
        els.timerSub.textContent = 'Đã tự động dừng khi mở lại trang';
      } else {
        els.timerSub.textContent =
          displaySession.stopReason === 'full'
            ? 'Đã tự động dừng tại mốc 100%'
            : 'Đã tự động dừng khi rút sạc';
      }

      els.detailStart.textContent = formatTimestamp(displaySession.startTime);
      els.detailEndLabel.textContent = displaySession.active ? 'Cập nhật gần nhất' : 'Kết thúc sạc';
      els.detailEnd.textContent = formatTimestamp(
        displaySession.active ? displaySession.lastSeenAt : displaySession.endTime
      );
      els.detailDelta.textContent = (delta >= 0 ? '+' : '') + delta + '%';
      var rate = getChargeRate(displaySession, now);
      els.detailRate.textContent = rate === null ? 'Đang tính...' : rate.toFixed(1) + ' %/giờ';
    } else {
      els.rangeFrom.textContent = '--%';
      els.rangeTo.textContent = '--%';
      els.rangeSub.textContent = 'Tự động bắt đầu khi cắm sạc';
      els.chargeTimer.textContent = '00:00:00';
      els.timerSub.textContent = 'Đầy 100% hoặc rút sạc sẽ tự dừng';
      els.detailStart.textContent = '--:--:--';
      els.detailEndLabel.textContent = 'Kết thúc / Cập nhật';
      els.detailEnd.textContent = '--:--:--';
      els.detailDelta.textContent = '--%';
      els.detailRate.textContent = 'Chưa có dữ liệu';
    }

    renderRemainingUI(calculateRemainingChargeTime(latestSample, store.activeSession, store.history, now));

    var canReset = Boolean(displaySession || (latestSample && latestSample.charging && pct < 100));
    if (els.btnResetSession) {
      els.btnResetSession.disabled = !canReset;
    }

    els.detailSaved.textContent = store.lastSavedAt ? formatTimestamp(store.lastSavedAt) : '--:--:--';
    els.footerSync.textContent = store.lastSavedAt
      ? 'Đã lưu lúc ' + formatClockOnly(store.lastSavedAt)
      : 'Chưa có dữ liệu lưu';

    renderChart(displaySession);
    renderHistory();
    if (sleepOpen) {
      renderSleepOverlay(now, pct, charging, displaySession);
    }
  }

  function applySample(battery, isResume) {
    latestSample = {
      charging: battery.charging,
      level: battery.level,
      chargingTime: battery.chargingTime,
      dischargingTime: battery.dischargingTime,
    };
    var now = Date.now();
    var pct = clampPercent(latestSample.level);
    var result = reconcile(store, latestSample, now, isResume);
    if (result.changed) {
      saveStore(result.store);
    }

    var activeId = store.activeSession ? store.activeSession.id : null;
    if (!latestSample.charging) {
      dismissedSessionId = null;
    } else if (
      autoSleepEnabled &&
      prevCharging === false &&
      pct < 100 &&
      activeId !== dismissedSessionId &&
      !sleepOpen
    ) {
      enterSleepMode();
    }
    prevCharging = Boolean(latestSample.charging);

    renderAll();
  }

  function persistHeartbeat() {
    if (!batteryRef) return;
    applySample(batteryRef, false);
  }

  function setupChartHover() {
    els.chargeChart.addEventListener('mousemove', function (e) {
      if (activeChartPoints.length === 0) return;
      var rect = els.chargeChart.getBoundingClientRect();
      var svgX = ((e.clientX - rect.left) / rect.width) * 880;
      var nearest = activeChartPoints[0];
      var bestDist = Math.abs(nearest.x - svgX);
      for (var i = 1; i < activeChartPoints.length; i += 1) {
        var dist = Math.abs(activeChartPoints[i].x - svgX);
        if (dist < bestDist) {
          bestDist = dist;
          nearest = activeChartPoints[i];
        }
      }
      var crosshair = document.getElementById('chart-crosshair');
      var dot = document.getElementById('chart-hover-dot');
      if (crosshair) {
        crosshair.setAttribute('x1', nearest.x.toFixed(1));
        crosshair.setAttribute('x2', nearest.x.toFixed(1));
        crosshair.setAttribute('opacity', '1');
      }
      if (dot) {
        dot.setAttribute('cx', nearest.x.toFixed(1));
        dot.setAttribute('cy', nearest.y.toFixed(1));
        dot.setAttribute('opacity', '1');
      }
      els.chartTooltip.textContent = nearest.level + '% · ' + formatTimestamp(nearest.t);
      els.chartTooltip.classList.remove('hidden');
    });

    els.chargeChart.addEventListener('mouseleave', function () {
      var crosshair = document.getElementById('chart-crosshair');
      var dot = document.getElementById('chart-hover-dot');
      if (crosshair) crosshair.setAttribute('opacity', '0');
      if (dot) dot.setAttribute('opacity', '0');
      els.chartTooltip.classList.add('hidden');
    });
  }

  function escapeCsvCell(value) {
    if (/[",\n\r]/.test(value)) {
      return '"' + value.replace(/"/g, '""') + '"';
    }
    return value;
  }

  function triggerDownload(filename, content, mimeType) {
    var blob = new Blob([content], { type: mimeType });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function exportCsv() {
    var header = [
      'Trạng thái',
      'Từ (%)',
      'Đến (%)',
      'Tăng (%)',
      'Bắt đầu',
      'Kết thúc',
      'Thời gian sạc',
      'Tốc độ TB (%/giờ)',
      'Ghi chú',
    ];
    var rows = store.history.map(function (session) {
      var endLevel = getSessionEndLevel(session);
      var delta = endLevel - session.startLevel;
      var dur = getSessionDuration(session, session.endTime || session.lastSeenAt);
      var rate = getChargeRate(session, session.endTime || session.lastSeenAt);
      var status = session.stopReason === 'full' ? 'Đầy 100%' : 'Đã rút sạc';
      var note = session.detectedOnResume
        ? 'Phát hiện khi mở lại trang'
        : session.stopReason === 'full'
          ? 'Tự động dừng 100%'
          : 'Tự động dừng rút sạc';
      return [
        status,
        String(session.startLevel),
        String(endLevel),
        delta >= 0 ? '+' + delta : String(delta),
        formatTimestamp(session.startTime),
        formatTimestamp(session.endTime),
        formatDuration(dur),
        rate === null ? '' : rate.toFixed(1),
        note,
      ]
        .map(escapeCsvCell)
        .join(',');
    });
    var csv = '\uFEFF' + [header.map(escapeCsvCell).join(',')].concat(rows).join('\r\n');
    triggerDownload('lich-su-sac-pin.csv', csv, 'text/csv;charset=utf-8');
  }

  function exportJson() {
    triggerDownload(
      'lich-su-sac-pin.json',
      JSON.stringify(store, null, 2),
      'application/json;charset=utf-8'
    );
  }

  function setupEvents() {
    els.btnExportCsvTop.addEventListener('click', exportCsv);
    els.btnExportCsv.addEventListener('click', exportCsv);
    els.btnExportJson.addEventListener('click', exportJson);

    if (els.chkAutoSleep) {
      els.chkAutoSleep.checked = autoSleepEnabled;
      els.chkAutoSleep.addEventListener('change', function () {
        autoSleepEnabled = Boolean(els.chkAutoSleep.checked);
        saveAutoSleepPref(autoSleepEnabled);
      });
    }
    if (els.btnSleepMode) {
      els.btnSleepMode.addEventListener('click', enterSleepMode);
    }
    if (els.btnSleepExit) {
      els.btnSleepExit.addEventListener('click', function (e) {
        e.stopPropagation();
        exitSleepMode();
      });
    }
    if (els.sleepOverlay) {
      els.sleepOverlay.addEventListener('click', function () {
        requestSleepFullscreen();
        var t = Date.now();
        if (t - lastSleepTapAt < 320) {
          lastSleepTapAt = 0;
          exitSleepMode();
          return;
        }
        lastSleepTapAt = t;
        scheduleDimSleepControls();
      });
    }
    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && sleepOpen) {
        exitSleepMode();
      }
    });

    els.btnResetSession.addEventListener('click', function () {
      var isChargingBelowFull = latestSample && latestSample.charging && clampPercent(latestSample.level) < 100;
      els.resetConfirmText.textContent = isChargingBelowFull
        ? 'Bắt đầu lại phiên sạc mới từ ' + clampPercent(latestSample.level) + '% và 00:00:00? Lịch sử đã lưu vẫn giữ nguyên.'
        : 'Đặt lại thông tin phiên đo hiện tại về 00:00:00? Lịch sử đã lưu vẫn giữ nguyên.';
      els.resetConfirmInline.classList.remove('hidden');
    });
    els.btnResetCancel.addEventListener('click', function () {
      els.resetConfirmInline.classList.add('hidden');
    });
    els.btnResetConfirm.addEventListener('click', function () {
      saveStore(resetCurrentSession(store, latestSample, Date.now()));
      els.resetConfirmInline.classList.add('hidden');
      renderAll();
    });

    els.btnClearAsk.addEventListener('click', function () {
      els.clearConfirmBar.classList.remove('hidden');
    });
    els.btnClearCancel.addEventListener('click', function () {
      els.clearConfirmBar.classList.add('hidden');
    });
    els.btnClearConfirm.addEventListener('click', function () {
      saveStore({
        version: 1,
        activeSession: store.activeSession,
        lastCompletedSession: null,
        history: [],
        lastSavedAt: Date.now(),
        fullStopLock: store.fullStopLock,
      });
      els.clearConfirmBar.classList.add('hidden');
      renderAll();
    });

    els.historyBody.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-delete-id]');
      if (!btn) return;
      var id = btn.getAttribute('data-delete-id');
      var nextHistory = store.history.filter(function (item) {
        return item.id !== id;
      });
      var nextLast =
        store.lastCompletedSession && store.lastCompletedSession.id === id
          ? nextHistory[0] || null
          : store.lastCompletedSession;
      saveStore({
        version: 1,
        activeSession: store.activeSession,
        lastCompletedSession: nextLast,
        history: nextHistory,
        lastSavedAt: Date.now(),
        fullStopLock: store.fullStopLock,
      });
      renderAll();
    });

    // Lưu tức thì khi khóa màn hình, chuyển app, đóng tab hoặc tắt trình duyệt
    function flushOnExit() {
      if (batteryRef) {
        applySample(batteryRef, false);
      } else if (store.activeSession) {
        saveStore({
          version: 1,
          activeSession: Object.assign({}, store.activeSession, { lastSeenAt: Date.now() }),
          lastCompletedSession: store.lastCompletedSession,
          history: store.history,
          lastSavedAt: Date.now(),
          fullStopLock: store.fullStopLock,
        });
      }
    }

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        flushOnExit();
      } else {
        if (sleepOpen) requestSleepWakeLock();
        if (batteryRef) applySample(batteryRef, true);
      }
    });
    window.addEventListener('pagehide', flushOnExit);
    window.addEventListener('beforeunload', flushOnExit);
    window.addEventListener('pageshow', function () {
      store = loadStore();
      if (batteryRef) applySample(batteryRef, true);
      else renderAll();
    });
    window.addEventListener('focus', function () {
      if (batteryRef) applySample(batteryRef, true);
    });

    // Đồng bộ giữa các tab đang mở cùng trang
    window.addEventListener('storage', function (e) {
      if (e.key === STORAGE_KEY) {
        store = loadStore();
        renderAll();
      }
    });

    setupChartHover();
  }

  function init() {
    renderAll();
    setupEvents();

    timerInterval = window.setInterval(renderTimerOnly, 1000);

    if (!batterySupported) {
      return;
    }

    navigator
      .getBattery()
      .then(function (battery) {
        batteryRef = battery;
        applySample(battery, true);

        battery.addEventListener('chargingchange', function () {
          applySample(battery, false);
        });
        battery.addEventListener('levelchange', function () {
          applySample(battery, false);
        });
        battery.addEventListener('chargingtimechange', function () {
          applySample(battery, false);
        });
        battery.addEventListener('dischargingtimechange', function () {
          applySample(battery, false);
        });

        heartbeatInterval = window.setInterval(persistHeartbeat, HEARTBEAT_MS);
      })
      .catch(function () {
        batterySupported = false;
        renderAll();
      });

    window.addEventListener('unload', function () {
      if (timerInterval) window.clearInterval(timerInterval);
      if (heartbeatInterval) window.clearInterval(heartbeatInterval);
    });

    if (
      'serviceWorker' in navigator &&
      (location.protocol === 'https:' || location.hostname === 'localhost')
    ) {
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('./sw.js').catch(function () {
          // Bỏ qua nếu không tải kèm sw.js (khi chỉ dùng đúng 3 file cơ bản)
        });
      });
    }
  }

  init();
})();
