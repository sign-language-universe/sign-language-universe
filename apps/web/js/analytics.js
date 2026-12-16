(function () {
  'use strict';

  var DEFAULT_ENDPOINT = 'https://scottwyc-sign-language-universe-lite.ms.show/api/analytics/visit';
  var endpoint = window.SLU_ANALYTICS_ENDPOINT || DEFAULT_ENDPOINT;
  var localHosts = { '127.0.0.1': true, localhost: true, '::1': true };

  // 本地预览默认不写入正式访问记录，避免验收操作污染统计。
  if (localHosts[location.hostname] && window.SLU_ANALYTICS_TRACK_LOCAL !== true) {
    window.SLUAnalytics = { trackPageView: function () {}, skipped: true };
    return;
  }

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

  var visitorId = readStorage(window.localStorage, 'slu_anon_visitor_v1', randomId);
  var sessionId = readStorage(window.sessionStorage, 'slu_session_id_v1', randomId);

  function trackPageView() {
    if (!endpoint) return;
    var path = location.pathname || '/';
    var payload = {
      path: path,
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
      fetch(endpoint, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).catch(function () {});
    } catch (error) {}
  }

  window.SLUAnalytics = {
    trackPageView: trackPageView,
    visitorId: visitorId,
    sessionId: sessionId
  };

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    trackPageView();
  } else {
    window.addEventListener('DOMContentLoaded', trackPageView, { once: true });
  }
})();
