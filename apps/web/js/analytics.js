(function () {
  'use strict';

  var DEFAULT_BASE = 'https://scottwyc-sign-language-universe-lite.ms.show';
  var base = window.SLU_ANALYTICS_BASE || DEFAULT_BASE;
  var visitEndpoint = window.SLU_ANALYTICS_ENDPOINT || (base + '/api/analytics/visit');
  var eventEndpoint = window.SLU_ANALYTICS_EVENT_ENDPOINT || (base + '/api/analytics/event');
  var localHosts = { '127.0.0.1': true, localhost: true, '::1': true };

  // 本地预览默认不写入正式访问记录，避免验收操作污染统计。
  if (localHosts[location.hostname] && window.SLU_ANALYTICS_TRACK_LOCAL !== true) {
    window.SLUAnalytics = {
      trackPageView: function () {},
      trackEvent: function () {},
      skipped: true
    };
    return;
  }

  var PANEL_LABELS = {
    splash: '首页',
    galaxy: '星球首页',
    learning: '学习页',
    'interactive-learning': '互动学习实验室',
    search: '搜索',
    assessment: '测评',
    spacestation: '空间站',
    challenge: '挑战模式',
    constellation: '星空笔记本'
  };

  function randomId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (error) {}
    return 'anon-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function readStorage(storage, key, fallback) {
    try {
      var value = storage.getItem(key);
      if (!value) {
        value = fallback();
        storage.setItem(key, value);
      }
      return value;
    } catch (error) {
      return fallback();
    }
  }

  function cleanReferrer() {
    if (!document.referrer) return '';
    try {
      var url = new URL(document.referrer);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
      return url.origin + url.pathname;
    } catch (error) {
      return '';
    }
  }

  function viewportText() {
    return Math.max(0, window.innerWidth || 0) + 'x' + Math.max(0, window.innerHeight || 0);
  }

  function screenText() {
    if (!window.screen) return '';
    return Math.max(0, window.screen.width || 0) + 'x' + Math.max(0, window.screen.height || 0);
  }

  function timezoneName() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch (error) {
      return '';
    }
  }

  function currentPath() {
    return location.pathname || '/';
  }

  var visitorId = readStorage(window.localStorage, 'slu_anon_visitor_v1', randomId);
  var sessionId = readStorage(window.sessionStorage, 'slu_session_id_v1', randomId);
  var visitId = 0;

  function postJson(url, payload) {
    if (!url) return;
    var body = JSON.stringify(payload);
    try {
      fetch(url, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: body
      }).catch(function () {});
    } catch (error) {
      try {
        if (navigator.sendBeacon) {
          navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }));
        }
      } catch (beaconError) {}
    }
  }

  function trackEvent(eventType, name, label, durationMs) {
    if (!eventType) return;
    postJson(eventEndpoint, {
      visitor_id: visitorId,
      session_id: sessionId,
      event_type: eventType,
      name: name || '',
      label: label || '',
      path: currentPath(),
      duration_ms: Math.max(0, Math.round(durationMs || 0)),
      visit_id: visitId || 0
    });
  }

  function trackPageView() {
    if (!visitEndpoint) return;
    var payload = {
      path: currentPath(),
      title: (document.title || '').slice(0, 200),
      referrer: cleanReferrer(),
      visitor_id: visitorId,
      session_id: sessionId,
      language: navigator.language || '',
      timezone: timezoneName(),
      viewport: viewportText(),
      screen: screenText()
    };
    try {
      fetch(visitEndpoint, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (resp) {
        return resp && resp.ok ? resp.json() : null;
      }).then(function (data) {
        if (data && data.id) visitId = Number(data.id) || 0;
      }).catch(function () {});
    } catch (error) {}
  }

  // ---------- 页面内各屏幕/功能面板的使用情况与停留时长 ----------
  function activeScreenInfo() {
    var screen = document.querySelector('.screen.active');
    if (!screen || !screen.id) return null;
    var name = screen.id.replace(/^screen-/, '');
    return { name: name, label: PANEL_LABELS[name] || name };
  }

  var currentPanel = null;
  var panelStart = 0;

  function flushPanelDuration() {
    if (!currentPanel) return;
    var now = Date.now();
    var delta = now - panelStart;
    panelStart = now;
    if (delta >= 1000) {
      trackEvent('panel_duration', currentPanel.name, currentPanel.label, delta);
    }
  }

  function handlePanelChange() {
    var info = activeScreenInfo();
    if (!info) return;
    if (currentPanel && currentPanel.name === info.name) return;
    flushPanelDuration();
    currentPanel = info;
    panelStart = Date.now();
    trackEvent('panel_view', info.name, info.label, 0);
  }

  // ---------- 整页活跃时长（仅在可见阶段累计） ----------
  var pageActiveStart = document.visibilityState === 'visible' ? Date.now() : 0;
  var pageActiveAccum = 0;
  var lastFlushedActive = 0;

  function totalActiveMs() {
    return pageActiveAccum + (pageActiveStart ? Date.now() - pageActiveStart : 0);
  }

  function flushPageDuration() {
    var total = totalActiveMs();
    var delta = total - lastFlushedActive;
    if (delta >= 1000) {
      lastFlushedActive = total;
      trackEvent('page_duration', 'page', (document.title || '').slice(0, 120), delta);
    }
  }

  function pauseActiveClock() {
    if (pageActiveStart) {
      pageActiveAccum += Date.now() - pageActiveStart;
      pageActiveStart = 0;
    }
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') {
      pauseActiveClock();
      flushPanelDuration();
      flushPageDuration();
    } else if (document.visibilityState === 'visible') {
      pageActiveStart = Date.now();
    }
  });

  window.addEventListener('pagehide', function () {
    pauseActiveClock();
    flushPanelDuration();
    flushPageDuration();
  });

  // ---------- 关键功能按钮点击（轻量行为事件） ----------
  document.addEventListener(
    'click',
    function (event) {
      var target = event.target;
      var el = target && target.closest ? target.closest('button, a') : null;
      if (!el) return;
      var cls = String(el.className || '');
      var dataAction = el.getAttribute && el.getAttribute('data-analytics-action');
      var interesting = dataAction || /(^|\s)(mode-btn|action-btn|space-action-btn)(\s|$)/.test(cls);
      if (!interesting) return;
      var text = String(el.innerText || el.getAttribute('aria-label') || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);
      if (!text) return;
      trackEvent('action', text, currentPanel ? currentPanel.name : '', 0);
    },
    true
  );

  window.SLUAnalytics = {
    trackPageView: trackPageView,
    trackEvent: trackEvent,
    visitorId: visitorId,
    sessionId: sessionId
  };

  function start() {
    trackPageView();
    handlePanelChange();
    try {
      var observer = new MutationObserver(handlePanelChange);
      observer.observe(document.body, { attributes: true, attributeFilter: ['class'], subtree: true });
    } catch (error) {}
    setTimeout(handlePanelChange, 600);
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    start();
  } else {
    window.addEventListener('DOMContentLoaded', start, { once: true });
  }
})();
