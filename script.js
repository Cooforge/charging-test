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
  var rateMarks = [];
  var lastPct = null;
  var lastObservedAt = 0;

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
    detailStart: document.getElementById('detail-start'),
    detailEndLabel: document.getElementById('detail-end-label'),
    detailEnd: document.getElementById('detail-end'),
    detailDelta: document.getElementById('detail-delta'),
    detailRate: document.getElementById('detail-rate'),
    detailEstimateLabel: document.getElementById('detail-estimate-label'),
    detailEstimate: document.getElementById('detail-estimate'),
    detailSaved: document.getElementById('detail-saved'),
    detailCount: document.getElementById('detail-count'),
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
    remainTime: document.getElementById('remain-time'),
    remainSub: document.getElementById('remain-sub'),
    remainGain: document.getElementById('remain-gain'),
    btnResetAsk: document.getElementById('btn-reset-ask'),
    resetBar: document.getElementById('reset-confirm-bar'),
    btnResetCancel: document.getElementById('btn-reset-cancel'),
    btnResetConfirm: document.getElementById('btn-reset-confirm'),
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

  // Chỉ đo khi theo dõi liên tục; mốc đầu tiên là lần % thực sự đổi
  function trackRate(sample, now) {
    var pct = clampPercent(sample.level);
    if (!sample.charging || now - lastObservedAt > 150000 || (lastPct !== null && pct < lastPct)) {
      rateMarks = [];
      lastPct = null;
    }
    if (sample.charging) {
      if (lastPct !== null && pct > lastPct) {
        rateMarks = rateMarks.concat([{ t: now, level: pct }]).slice(-8);
      }
      lastPct = pct;
    }
    lastObservedAt = now;
  }

  function renderRemaining() {
    var time = '--';
    var sub = 'Cắm sạc để xem thời gian còn lại';
    var gain = '';
    if (!batterySupported) {
      sub = 'Trình duyệt này không cho trang web đọc pin';
    } else if (latestSample && latestSample.charging) {
      var now = Date.now();
      var pct = clampPercent(latestSample.level);
      if (pct >= 100) {
        time = 'Đã đầy';
        sub = 'Pin đã đạt 100%';
      } else {
        var os = latestSample.chargingTime;
        var osOk = isFinite(os) && os > 0;
        var measured = null;
        var speed = '';
        if (rateMarks.length > 1) {
          var a = rateMarks[0];
          var b = rateMarks[rateMarks.length - 1];
          var perPct = (b.t - a.t) / (b.level - a.level);
          if (perPct > 0) {
            measured = Math.max(1, ((100 - b.level) * perPct - Math.min(now - b.t, perPct)) / 1000);
            speed = ' · máy bạn đang sạc +' + (60000 / perPct).toFixed(2) + '%/phút';
          }
        }
        var left = osOk ? os : measured;
        gain = 'Còn +' + (100 - pct) + '% nữa là đầy' + speed;
        if (left === null) {
          time = 'Đang đo...';
          sub = 'Giữ trang mở đến khi pin tăng thêm 2 lần';
        } else {
          time = formatEstimate(left);
          sub = 'Đầy lúc khoảng ' + formatClockOnly(now + left * 1000) +
            (osOk ? ' · theo hệ điều hành' : ' · đo trên máy bạn');
          if (osOk && measured !== null) sub += ' (tự đo: ' + formatEstimate(measured) + ')';
        }
      }
    }
    els.remainTime.textContent = time;
    els.remainSub.textContent = sub;
    els.remainGain.textContent = gain;
  }

  function resetSession() {
    rateMarks = [];
    lastPct = null;
    saveStore(Object.assign({}, store, {
      activeSession: null,
      lastCompletedSession: null,
      lastSavedAt: Date.now(),
    }));
    els.resetBar.classList.add('hidden');
    // Nếu đang sạc dưới 100%, phiên mới bắt đầu ngay từ mức pin hiện tại
    if (batteryRef) applySample(batteryRef, false);
    else renderAll();
  }

  function renderTimerOnly() {
    renderRemaining();
    var now = Date.now();
    var displaySession = getDisplaySession();
    if (!displaySession) {
      els.chargeTimer.textContent = '00:00:00';
      return;
    }
    var ms = getSessionDuration(displaySession, now);
    els.chargeTimer.textContent = formatDuration(ms);
    if (displaySession.active) {
      var rate = getChargeRate(displaySession, now);
      els.detailRate.textContent = rate === null ? 'Đang tính...' : rate.toFixed(1) + ' %/giờ';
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

    if (latestSample) {
      if (latestSample.charging) {
        els.detailEstimateLabel.textContent = 'Thiết bị báo đầy sau';
        els.detailEstimate.textContent =
          pct >= 100 ? 'Đã đầy 100%' : formatEstimate(latestSample.chargingTime);
      } else {
        els.detailEstimateLabel.textContent = 'Thiết bị báo dùng còn';
        els.detailEstimate.textContent = formatEstimate(latestSample.dischargingTime);
      }
    } else {
      els.detailEstimateLabel.textContent = 'Ước tính từ thiết bị';
      els.detailEstimate.textContent = 'Thiết bị chưa báo';
    }

    els.detailSaved.textContent = store.lastSavedAt ? formatTimestamp(store.lastSavedAt) : '--:--:--';
    els.footerSync.textContent = store.lastSavedAt
      ? 'Đã lưu lúc ' + formatClockOnly(store.lastSavedAt)
      : 'Chưa có dữ liệu lưu';

    renderRemaining();
    renderChart(displaySession);
    renderHistory();
  }

  function applySample(battery, isResume) {
    latestSample = {
      charging: battery.charging,
      level: battery.level,
      chargingTime: battery.chargingTime,
      dischargingTime: battery.dischargingTime,
    };
    var now = Date.now();
    trackRate(latestSample, now);
    var result = reconcile(store, latestSample, now, isResume);
    if (result.changed) {
      saveStore(result.store);
    }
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
    els.btnResetAsk.addEventListener('click', function () {
      els.resetBar.classList.remove('hidden');
    });
    els.btnResetCancel.addEventListener('click', function () {
      els.resetBar.classList.add('hidden');
    });
    els.btnResetConfirm.addEventListener('click', resetSession);

    els.btnExportCsvTop.addEventListener('click', exportCsv);
    els.btnExportCsv.addEventListener('click', exportCsv);
    els.btnExportJson.addEventListener('click', exportJson);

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
      } else if (batteryRef) {
        applySample(batteryRef, true);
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
  }

  init();
})();
