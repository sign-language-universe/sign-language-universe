/* =============================================
   手语评分前端桥接
   摄像头采样 · Scoring API 调用 · 本地预览降级
   ============================================= */

(function () {
  const STORAGE_KEY = 'signUniverseScoringApiBase';
  const DEFAULT_SCORING_API_BASE = 'https://scottwyc-sign-language-universe-lite.ms.show';
  const LOCAL_SCORING_API_BASE = 'http://127.0.0.1:5080';
  const MAX_FRAMES = 90;
  const COUNTDOWN_SECONDS = 3;
  const UPLOAD_JPEG_QUALITY = 0.7;
  const MOTION_SIG_WIDTH = 32;
  const MOTION_SIG_HEIGHT = 24;
  const DEFAULT_CAPTURE_DURATION_SEC = 3;
  const DEFAULT_CAPTURE_FPS = 10;
  const DEFAULT_FRAME_WIDTH = 720;
  // 检测后端：默认旧版 Web Holistic（现场 100% pose 检出验证过）；新版 Tasks API（HolisticLandmarker）实测手部未稳定，置 false 回退
  const HOLISTIC_USE_TASKS = false;
  const HOLISTIC_PACKAGE_VERSION = '0.5.1675471629';
  const HOLISTIC_LOCAL_BASE = new URL('vendor/mediapipe/holistic', document.baseURI).href.replace(/\/$/, '');
  const HOLISTIC_ASSET_SOURCES = [
    { id: 'local', label: '同源本地资源', base: HOLISTIC_LOCAL_BASE },
    { id: 'jsdelivr', label: 'jsDelivr CDN', base: `https://cdn.jsdelivr.net/npm/@mediapipe/holistic@${HOLISTIC_PACKAGE_VERSION}` },
    { id: 'unpkg', label: 'unpkg CDN', base: `https://unpkg.com/@mediapipe/holistic@${HOLISTIC_PACKAGE_VERSION}` }
  ];
  const BROWSER_HOLISTIC_SCRIPT_TIMEOUT_MS = 20000;
  const BROWSER_HOLISTIC_WARMUP_TIMEOUT_MS = 60000;
  const BROWSER_HOLISTIC_CAMERA_WARMUP_TIMEOUT_MS = 15000;
  const BROWSER_HOLISTIC_FRAME_TIMEOUT_MS = 10000;
  const FACE_CORE_INDICES = [33, 133, 159, 145, 362, 263, 386, 374, 61, 291, 13, 14];

  const CAPTURE_RECOMMENDATIONS = {
    '花': { minFrames: 10, minDurationSec: 2.5, minFps: 4 },
    '跳': { minFrames: 8, minDurationSec: 2.0, minFps: 4 },
    '香蕉': { minFrames: 10, minDurationSec: 2.5, minFps: 4 },
    '汽车': { minFrames: 10, minDurationSec: 2.5, minFps: 4 },
    default: { minFrames: 10, minDurationSec: 2.5, minFps: 4 }
  };

  const WORD_TEMPLATE_IDS = {
    '香蕉': 'xiangjiao',
    '花': 'flower',
    '汽车': 'car',
    '虎': 'tiger',
    '月亮': 'moon',
    '跳': 'jump',
    '朋友': 'friend',
    '指示': 'point',
    '唱歌': 'sing',
    '馋': 'chan',
    '谗（羡慕）': 'chan',
    '船（轮船）': 'chuan',
    '公交车': 'bus',
    '牛奶': 'milk',
    '汽车（一）': 'car_1',
    '汽车（二）': 'car_2',
    '超市': 'chaoshi',
    '人们（人民）': 'renmen',
    '鸡蛋': 'egg',
    '烤串': 'kaochuan',
    '科学': 'science',
    '森林': 'forest',
    '勇敢': 'brave',
    '你好': 'nihao',
    '谢谢': 'xiexie',
    '爸爸': 'baba',
    '学习': 'xuexi',
    '文化': 'wenhua'
  };

  const state = {
    stream: null,
    video: null,
    canvas: document.createElement('canvas'),
    frames: [],
    landmarkRows: [],
    captureStillUrl: '',
    uiTimer: null,
    recordStartedAt: 0,
    /* 回看数据槽位：只保存最后一次录制的视频（frames + landmarkRows），
     * 结果对象不携带大数组，仅通过 ScoringBridge.getLastReviewData() 读取；
     * 每次新录制开始即清空，旧数据无引用后自动 GC。 */
    lastReviewData: null,
    capturePlan: null,
    captureDurationMs: 0,
    captureRunId: 0,
    apiBase: null,
    lastHealth: null,
    scoringBusy: false,
    localTemplates: null,
    localTemplatesLoading: null,
    browserHolistic: null,
    browserHolisticLoading: null,
    browserHolisticPending: null,
    browserHolisticPreloadPromise: null,
    browserHolisticWarmupPromise: null,
    browserHolisticUnavailable: false,
    browserHolisticActive: false,
    browserHolisticReady: false,
    browserHolisticPreloadMs: null,
    browserHolisticWarmupMs: null,
    browserHolisticStats: null,
    browserHolisticSource: null,
    browserHolisticErrors: [],
    scoringWaitTimer: null,
    scoringStartedAt: 0,
    uiRoot: document,
    uiMode: 'challenge',
    onResult: null,
    onCaptureStart: null
  };

  function installWebGLAlertGuard() {
    if (window.__sluWebGLAlertGuardInstalled || typeof window.alert !== 'function') return;
    const nativeAlert = window.alert.bind(window);
    window.alert = message => {
      const text = String(message || '');
      if (/Failed to create WebGL canvas context|WebGL canvas context/i.test(text)) {
        window.__sluLastWebGLAlert = text;
        return;
      }
      return nativeAlert(text);
    };
    window.__sluWebGLAlertGuardInstalled = true;
  }

  installWebGLAlertGuard();

  function show(message) {
    if (typeof showToast === 'function') showToast(message);
  }

  function isInteractiveEnglish() {
    // 与 interactive-learning 默认英文一致：localStorage 无值或非 'zh' 都视为英文
    return state.uiMode === 'interactive'
      && window.localStorage.getItem('sluInteractiveLocale') !== 'zh';
  }

  function scoreText(zh, en) {
    return isInteractiveEnglish() ? en : zh;
  }

  // The same scoring bridge serves the legacy challenge page and the
  // self-contained interactive-learning panel. Resolve controls inside the
  // active mount first so the two flows can coexist without cross-updating UI.
  function uiElement(id) {
    const root = state.uiRoot;
    if (root && root !== document) {
      const scoped = root.querySelector(`#${id}`);
      if (scoped) return scoped;
    }
    return document.getElementById(id);
  }

  function normalizeApiBase(value) {
    const raw = String(value || '').trim();
    if (!raw || raw === 'same-origin') return '';
    return raw.replace(/\/+$/, '');
  }

  function readApiBase() {
    const params = new URLSearchParams(window.location.search);
    const queryValue = params.get('api');
    if (queryValue !== null) {
      const normalized = normalizeApiBase(queryValue);
      window.localStorage.setItem(STORAGE_KEY, normalized);
      state.apiBase = normalized;
      return normalized;
    }
    if (state.apiBase !== null) return state.apiBase;
    const stored = normalizeApiBase(window.localStorage.getItem(STORAGE_KEY) || '');
    const isLocalPage = window.location.hostname === '127.0.0.1'
      || window.location.hostname === 'localhost'
      || window.location.hostname === '[::1]';
    state.apiBase = stored || (isLocalPage ? LOCAL_SCORING_API_BASE : DEFAULT_SCORING_API_BASE);
    return state.apiBase;
  }

  function apiUrl(path) {
    const base = readApiBase();
    return `${base}${path}`;
  }

  function updateApiInput() {
    const input = uiElement('scoring-api-base-input');
    if (input) input.value = readApiBase();
  }

  function setServiceStatus(kind, text) {
    const dot = uiElement('scoring-service-dot');
    const label = uiElement('scoring-service-status');
    const note = uiElement('scoring-worker-note');
    if (dot) dot.className = `service-dot ${kind}`;
    if (label) label.textContent = text;
    if (note) note.textContent = text;
  }

  async function checkHealth() {
    updateApiInput();
    setServiceStatus('checking', scoreText('评分服务检测中', 'Checking scoring service'));
    try {
      const response = await fetch(apiUrl('/api/scoring/health'), {
        method: 'GET',
        cache: 'no-store'
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      state.lastHealth = payload;
      let workerText = scoreText('评分服务在线，worker 未启用', 'Scoring service online; worker disabled');
      if (payload.worker_enabled && payload.worker_ready) {
        workerText = scoreText('Holistic worker 已就绪', 'Holistic worker is ready');
      } else if (payload.worker_enabled) {
        workerText = scoreText('评分服务在线，worker 将在首次评分时启动', 'Scoring service online; worker starts on first score');
      }
      const templateText = payload.template_root_configured ? scoreText('已配置模板', 'Templates configured') : scoreText('未配置模板', 'No templates configured');
      setServiceStatus(payload.worker_ready ? 'ready' : 'online', `${workerText} · ${templateText}`);
      return payload;
    } catch (error) {
      state.lastHealth = null;
      setServiceStatus('offline', scoreText('评分服务未连接，将使用本地预览评分', 'Scoring service is offline; local preview scoring will be used'));
      return null;
    }
  }

  function saveApiBaseFromInput() {
    const input = uiElement('scoring-api-base-input');
    const normalized = normalizeApiBase(input ? input.value : '');
    window.localStorage.setItem(STORAGE_KEY, normalized);
    state.apiBase = normalized;
    updateApiInput();
    checkHealth();
  }

  function currentWordData() {
    const words = typeof CHALLENGE_WORDS !== 'undefined' ? CHALLENGE_WORDS : [];
    if (!words.length) return { word: '花', pinyin: '', model: '花' };
    return words[AppState.challengeIndex % words.length];
  }

  function currentWordScoringReady() {
    const wordData = currentWordData();
    return wordData.scoringReady !== false;
  }

  function templateIdForWord(word) {
    return WORD_TEMPLATE_IDS[word] || word;
  }

  function clampNumber(value, minValue, maxValue, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(minValue, Math.min(maxValue, number));
  }

  function formatNumber(value, digits = 2) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return '--';
    return Number(value).toFixed(digits);
  }

  function formatSeconds(ms) {
    return `${(Math.max(0, Number(ms) || 0) / 1000).toFixed(1)}s`;
  }

  function holisticSourceLabel(source = state.browserHolisticSource) {
    if (source?.id === 'local' || !source) return scoreText('同源本地资源', 'Same-origin local assets');
    return source?.label || HOLISTIC_ASSET_SOURCES[0].label;
  }

  function holisticSourceScriptUrl(source) {
    return `${source.base}/holistic.js`;
  }

  function holisticErrorSummary(errors = state.browserHolisticErrors) {
    return errors
      .filter(Boolean)
      .map(item => String(item).replace(/\s+/g, ' ').trim())
      .slice(-3)
      .join('；');
  }

  function finiteNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function setWebHolisticStatus(kind, text) {
    const note = uiElement('scoring-web-holistic-note');
    const retryBtn = uiElement('scoring-holistic-retry-btn');
    if (note) {
      note.className = `scoring-web-holistic-note ${kind}`;
      note.textContent = text;
    }
    if (retryBtn) {
      retryBtn.hidden = kind !== 'offline';
      retryBtn.disabled = false;
      retryBtn.textContent = scoreText('重新加载 Web Holistic', 'Reload Web Holistic');
    }
  }

  function webHolisticReadyText(extraText = '') {
    const preloadText = state.browserHolisticPreloadMs !== null
      ? scoreText(`加载 ${formatSeconds(state.browserHolisticPreloadMs)}`, `loaded ${formatSeconds(state.browserHolisticPreloadMs)}`)
      : scoreText('已加载', 'loaded');
    const warmupText = state.browserHolisticWarmupMs !== null
      ? scoreText(`预热 ${formatSeconds(state.browserHolisticWarmupMs)}`, `warmed up ${formatSeconds(state.browserHolisticWarmupMs)}`)
      : scoreText('已预热', 'warmed up');
    return scoreText(
      `Web Holistic 已就绪并常驻 · ${holisticSourceLabel()} · ${preloadText} · ${warmupText}${extraText}`,
      `Web Holistic is ready · ${holisticSourceLabel()} · ${preloadText} · ${warmupText}${extraText}`
    );
  }

  function syncWebHolisticStatus() {
    if (state.browserHolisticReady && state.browserHolistic) {
      setWebHolisticStatus('ready', webHolisticReadyText());
    } else if (state.browserHolisticPreloadPromise || state.browserHolisticLoading || state.browserHolisticWarmupPromise) {
      setWebHolisticStatus('checking', scoreText(`Web Holistic 正在加载并预热 · ${holisticSourceLabel()}`, `Web Holistic is loading and warming up · ${holisticSourceLabel()}`));
    } else if (state.browserHolisticUnavailable) {
      const detail = holisticErrorSummary();
      setWebHolisticStatus('offline', detail
        ? scoreText(`Web Holistic 不可用，将回退上传压缩帧 · ${detail}`, `Web Holistic is unavailable; compressed-frame upload will be used · ${detail}`)
        : scoreText('Web Holistic 不可用，将回退上传压缩帧', 'Web Holistic is unavailable; compressed-frame upload will be used'));
    } else {
      setWebHolisticStatus('checking', scoreText('Web Holistic 准备中', 'Web Holistic is preparing'));
    }
  }

  function setAutoScoreStatus(text, visible = true) {
    const note = uiElement('scoring-auto-note');
    if (!note) return;
    note.hidden = !visible;
    if (text) note.textContent = text;
  }

  function updateScoringWaitStatus() {
    const elapsedMs = state.scoringStartedAt ? performance.now() - state.scoringStartedAt : 0;
    setAutoScoreStatus(scoreText(`正在等待评分：${formatSeconds(elapsedMs)}`, `Waiting for score: ${formatSeconds(elapsedMs)}`), true);
  }

  function stopScoringWaitStatus(text = '', { hide = false } = {}) {
    if (state.scoringWaitTimer) {
      window.clearInterval(state.scoringWaitTimer);
      state.scoringWaitTimer = null;
    }
    if (hide) {
      setAutoScoreStatus('', false);
    } else if (text) {
      setAutoScoreStatus(text, true);
    }
  }

  function startScoringWaitStatus() {
    stopScoringWaitStatus();
    state.scoringStartedAt = performance.now();
    updateScoringWaitStatus();
    state.scoringWaitTimer = window.setInterval(updateScoringWaitStatus, 100);
  }

  function withTimeout(promise, timeoutMs, message) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) window.clearTimeout(timer);
    });
  }

  function loadScriptOnce(src, timeoutMs = BROWSER_HOLISTIC_SCRIPT_TIMEOUT_MS) {
    if (window.Holistic) return Promise.resolve();
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) existing.remove();
    return withTimeout(new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.crossOrigin = 'anonymous';
      script.dataset.sluHolisticScript = 'true';
      script.onload = () => resolve();
      script.onerror = () => {
        script.remove();
        reject(new Error(scoreText(`脚本加载失败：${src}`, `Script failed to load: ${src}`)));
      };
      document.head.appendChild(script);
    }), timeoutMs, scoreText('浏览器 Holistic 脚本加载超时', 'Browser Holistic script load timed out'));
  }

  function disposeBrowserHolisticInstance(message = scoreText('Web Holistic 正在重新加载', 'Web Holistic is reloading')) {
    if (state.browserHolisticPending?.reject) {
      state.browserHolisticPending.reject(new Error(message));
    }
    if (state.browserHolistic && typeof state.browserHolistic.close === 'function') {
      try {
        state.browserHolistic.close();
      } catch (error) {
        // MediaPipe close() can throw after a failed wasm init; retry path should continue.
      }
    }
    state.browserHolisticPending = null;
    state.browserHolistic = null;
    state.browserHolisticLoading = null;
    state.browserHolisticActive = false;
    state.browserHolisticReady = false;
  }

  function resetBrowserHolisticForRetry() {
    disposeBrowserHolisticInstance();
    document.querySelectorAll('script[data-slu-holistic-script="true"]').forEach(script => {
      if (!window.Holistic) script.remove();
    });
    state.browserHolisticPreloadPromise = null;
    state.browserHolisticWarmupPromise = null;
    state.browserHolisticUnavailable = false;
    state.browserHolisticPreloadMs = null;
    state.browserHolisticWarmupMs = null;
    state.browserHolisticStats = null;
    state.browserHolisticSource = null;
    state.browserHolisticErrors = [];
  }

  async function retryBrowserHolistic() {
    const retryBtn = uiElement('scoring-holistic-retry-btn');
    if (retryBtn) {
      retryBtn.hidden = false;
      retryBtn.disabled = true;
      retryBtn.textContent = scoreText('重新加载中...', 'Reloading...');
    }
    resetBrowserHolisticForRetry();
    setWebHolisticStatus('checking', scoreText(
      `Web Holistic 正在重新加载并预热 · ${HOLISTIC_ASSET_SOURCES[0].label}`,
      `Web Holistic is reloading and warming up · ${HOLISTIC_ASSET_SOURCES[0].label}`
    ));
    const holistic = await preloadBrowserHolistic();
    if (holistic) {
      show(scoreText('Web Holistic 已重新加载', 'Web Holistic reloaded'));
      return holistic;
    }
    setWebHolisticStatus('offline', scoreText(
      `Web Holistic 仍不可用，可稍后重试 · ${holisticErrorSummary()}`,
      `Web Holistic is still unavailable; try again later · ${holisticErrorSummary()}`
    ));
    show(scoreText('Web Holistic 仍不可用，已保留回退评分路径', 'Web Holistic is still unavailable; fallback scoring remains available'));
    return null;
  }

  async function createBrowserHolisticFromSource(source) {
    const startedAt = performance.now();
    state.browserHolisticSource = source;
    state.browserHolisticLoading = (async () => {
      // 新版 Tasks API（HolisticLandmarker）仅在开关开启时使用（默认回退旧版 Web Holistic）
      if (HOLISTIC_USE_TASKS && !window.HolisticLandmarker) {
        try {
          const vision = await import(new URL('vendor/mediapipe/tasks-vision/vision_bundle.mjs', document.baseURI).href);
          window.FilesetResolver = vision.FilesetResolver;
          window.HolisticLandmarker = vision.HolisticLandmarker;
        } catch (e) {
          console.warn('[holistic] Tasks Vision 动态加载失败，回退旧版 Solution API:', e);
        }
      }
      // 新版 MediaPipe Tasks API（HolisticLandmarker：手部检测独立）——默认关闭（HOLISTIC_USE_TASKS=false）
      if (HOLISTIC_USE_TASKS && window.FilesetResolver && window.HolisticLandmarker) {
        try {
          const vision = await window.FilesetResolver.forVisionTasks(
            new URL('vendor/mediapipe/tasks-vision/wasm', document.baseURI).href
          );
          const holistic = await window.HolisticLandmarker.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: new URL('assets/model/holistic_landmarker.task', document.baseURI).href,
              delegate: 'CPU',   // GPU 在部分浏览器 WebGL 下 detect 输出异常（pose 0-1 点），CPU 更稳
            },
            minPoseDetectionConfidence: 0.3,
            minPosePresenceConfidence: 0.3,
            minHandLandmarksConfidence: 0.3,
            minFacePresenceConfidence: 0.3,
            numHands: 2,
          });
          state.browserHolistic = holistic;
          state.browserHolisticIsTasks = true;
          state.browserHolisticStats = {
            ...(state.browserHolisticStats || {}),
            sdk: '@mediapipe/tasks-vision HolisticLandmarker',
            package_version: '0.10.3',
            asset_source: source.id,
            asset_label: source.label,
            asset_base: source.base,
            sdk_load_ms: Math.round(performance.now() - startedAt)
          };
          state.browserHolisticPreloadMs = state.browserHolisticStats.sdk_load_ms;
          return holistic;
        } catch (e) {
          console.warn('[holistic] Tasks API 初始化失败，回退旧版 Solution API:', e);
          state.browserHolisticIsTasks = false;
        }
      }
      await loadScriptOnce(holisticSourceScriptUrl(source));
      if (!window.Holistic) throw new Error(scoreText('浏览器 Holistic SDK 未正确加载', 'Browser Holistic SDK did not load correctly'));
      const holistic = new window.Holistic({
        locateFile: file => `${source.base}/${file}`
      });
      holistic.setOptions({
        modelComplexity: 1,
        smoothLandmarks: true,
        enableSegmentation: false,
        refineFaceLandmarks: false,
        minDetectionConfidence: 0.3,
        minTrackingConfidence: 0.3
      });
      holistic.onResults(results => {
        const pending = state.browserHolisticPending;
        if (!pending) return;
        state.browserHolisticPending = null;
        pending.resolve(results);
      });
      state.browserHolistic = holistic;
      state.browserHolisticIsTasks = false;
      state.browserHolisticStats = {
        ...(state.browserHolisticStats || {}),
        sdk: '@mediapipe/holistic',
        package_version: HOLISTIC_PACKAGE_VERSION,
        asset_source: source.id,
        asset_label: source.label,
        asset_base: source.base,
        sdk_load_ms: Math.round(performance.now() - startedAt)
      };
      state.browserHolisticPreloadMs = state.browserHolisticStats.sdk_load_ms;
      return holistic;
    })();
    try {
      return await state.browserHolisticLoading;
    } finally {
      state.browserHolisticLoading = null;
    }
  }

  async function ensureBrowserHolistic() {
    if (state.browserHolistic) return state.browserHolistic;
    if (state.browserHolisticUnavailable) return null;
    return preloadBrowserHolistic();
  }

  function mapHolisticTasksResults(results) {
    // 0.10.14 输出为对象格式（poseLandmarks/leftHandLandmarks 等字段）——直接可用，无需映射
    if (results.poseLandmarks || results.faceLandmarks || results.leftHandLandmarks || results.rightHandLandmarks) {
      console.log('[holistic] Tasks 对象格式: pose', (results.poseLandmarks || []).length,
        'left', (results.leftHandLandmarks || []).length, 'right', (results.rightHandLandmarks || []).length);
      return results;
    }
    const lm = results.landmarks || [];
    // 兼容旧版数组格式 [face, pose, leftHand, rightHand]
    if (Array.isArray(lm) && lm.length >= 4) {
      return {
        poseLandmarks: lm[1] || [],
        leftHandLandmarks: lm[2] || [],
        rightHandLandmarks: lm[3] || [],
        faceLandmarks: lm[0] || [],
      };
    }
    return results;
  }

  function sendHolisticImage(holistic, image, options = {}) {
    // 新版 MediaPipe Tasks API：detect 同步返回（无需 onResults 回调）
    if (state.browserHolisticIsTasks && holistic.detect) {
      try {
        const results = holistic.detect(image);
        return Promise.resolve(mapHolisticTasksResults(results));
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (state.browserHolisticPending) {
      throw new Error(scoreText('浏览器 Holistic 仍在处理上一帧', 'Browser Holistic is still processing the previous frame'));
    }
    const timeoutMs = options.timeoutMs || BROWSER_HOLISTIC_FRAME_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (state.browserHolisticPending) state.browserHolisticPending = null;
        reject(new Error(scoreText('浏览器 Holistic 单帧处理超时', 'Browser Holistic frame processing timed out')));
      }, timeoutMs);
      state.browserHolisticPending = {
        resolve: results => {
          window.clearTimeout(timer);
          resolve(results);
        },
        reject: error => {
          window.clearTimeout(timer);
          reject(error);
        }
      };
      try {
        // MediaPipe's bundled WASM path may call window.alert() when WebGL is
        // unavailable. installWebGLAlertGuard() converts that vendor failure
        // into a normal non-blocking fallback status instead.
        const previousWebGLAlert = window.__sluLastWebGLAlert || '';
        const sendResult = holistic.send({ image });
        if (window.__sluLastWebGLAlert && window.__sluLastWebGLAlert !== previousWebGLAlert) {
          throw new Error(window.__sluLastWebGLAlert);
        }
        Promise.resolve(sendResult).catch(error => {
          if (state.browserHolisticPending) {
            window.clearTimeout(timer);
            state.browserHolisticPending = null;
            reject(error);
          }
        });
      } catch (error) {
        window.clearTimeout(timer);
        state.browserHolisticPending = null;
        reject(error);
      }
    });
  }

  async function sendBrowserHolisticImage(image, options = {}) {
    const holistic = await ensureBrowserHolistic();
    if (!holistic) return null;
    return sendHolisticImage(holistic, image, options);
  }

  function createWarmupCanvas() {
    const canvas = document.createElement('canvas');
    canvas.width = 96;
    canvas.height = 96;
    const context = canvas.getContext('2d');
    context.fillStyle = '#111';
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas;
  }

  function browserWebGLUnavailableReason() {
    try {
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false })
        || canvas.getContext('webgl', { failIfMajorPerformanceCaveat: false });
      if (!context) return scoreText('无法创建 WebGL 上下文', 'could not create a WebGL context');
      const lose = context.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
      return '';
    } catch (error) {
      return (error && error.message) || scoreText('WebGL 初始化异常', 'WebGL initialization failed');
    }
  }

  async function warmupBrowserHolistic() {
    if (state.browserHolisticReady && state.browserHolistic) return state.browserHolistic;
    if (state.browserHolisticWarmupPromise) return state.browserHolisticWarmupPromise;
    state.browserHolisticWarmupPromise = (async () => {
      const webglReason = browserWebGLUnavailableReason();
      if (webglReason) {
        const message = scoreText(
          `Web Holistic 需要浏览器 WebGL，当前浏览器不可用（${webglReason}）。请在浏览器设置中开启“使用硬件加速模式/WebGL”后点击重新加载。`,
          `Web Holistic requires browser WebGL, which is unavailable (${webglReason}). Enable hardware acceleration/WebGL in your browser settings, then reload.`
        );
        state.browserHolisticErrors = [message];
        throw new Error(message);
      }
      const errors = [];
      for (const source of HOLISTIC_ASSET_SOURCES) {
        disposeBrowserHolisticInstance(scoreText(`正在切换 Web Holistic 资源源：${source.label}`, `Switching Web Holistic asset source: ${source.label}`));
        state.browserHolisticUnavailable = false;
        state.browserHolisticSource = source;
        setWebHolisticStatus('checking', scoreText(`Web Holistic 正在加载并预热 · ${source.label}`, `Web Holistic is loading and warming up · ${source.label}`));
        const startedAt = performance.now();
        const canvas = createWarmupCanvas();
        try {
          const holistic = await createBrowserHolisticFromSource(source);
          await sendHolisticImage(holistic, canvas, { timeoutMs: BROWSER_HOLISTIC_WARMUP_TIMEOUT_MS });
          state.browserHolisticReady = true;
          state.browserHolisticWarmupMs = Math.round(performance.now() - startedAt);
          state.browserHolisticStats = {
            ...(state.browserHolisticStats || {}),
            enabled: true,
            route: 'preloaded_web_holistic',
            warmup_ms: state.browserHolisticWarmupMs,
            source_fallback_errors: errors.slice()
          };
          setWebHolisticStatus('ready', webHolisticReadyText());
          return holistic;
        } catch (error) {
          const rawMessage = (error && error.message) || String(error);
          const webglAlert = window.__sluLastWebGLAlert || '';
          const detail = webglAlert && /loadGraph/i.test(rawMessage)
            ? `${rawMessage}（${webglAlert}）`
            : rawMessage;
          const message = `${source.label}: ${detail}`;
          errors.push(message);
          state.browserHolisticErrors = errors.slice();
          state.browserHolisticStats = {
            ...(state.browserHolisticStats || {}),
            enabled: false,
            route: 'frame_slices',
            preload_error: message,
            source_fallback_errors: errors.slice()
          };
          disposeBrowserHolisticInstance(scoreText(`Web Holistic ${source.label} 加载失败`, `Web Holistic ${source.label} failed to load`));
          setWebHolisticStatus('checking', scoreText(`Web Holistic 正在尝试备用资源 · ${holisticErrorSummary(errors)}`, `Web Holistic is trying a fallback asset source · ${holisticErrorSummary(errors)}`));
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
      throw new Error(holisticErrorSummary(errors) || scoreText('所有 Web Holistic 资源均不可用', 'All Web Holistic asset sources are unavailable'));
    })().catch(error => {
      state.browserHolisticReady = false;
      state.browserHolisticUnavailable = true;
      state.browserHolisticErrors = state.browserHolisticErrors.length
        ? state.browserHolisticErrors
        : [error.message];
      state.browserHolisticStats = {
        ...(state.browserHolisticStats || {}),
        enabled: false,
        route: 'frame_slices',
        preload_error: error.message,
        source_fallback_errors: state.browserHolisticErrors.slice()
      };
      setWebHolisticStatus('offline', scoreText(`Web Holistic 加载失败，将回退上传压缩帧 · ${holisticErrorSummary()}`, `Web Holistic failed to load; compressed-frame upload will be used · ${holisticErrorSummary()}`));
      return null;
    }).finally(() => {
      state.browserHolisticWarmupPromise = null;
    });
    return state.browserHolisticWarmupPromise;
  }

  async function preloadBrowserHolistic() {
    if (state.browserHolisticReady && state.browserHolistic) {
      setWebHolisticStatus('ready', webHolisticReadyText());
      return state.browserHolistic;
    }
    if (state.browserHolisticUnavailable) {
      const detail = holisticErrorSummary();
      setWebHolisticStatus('offline', detail
        ? scoreText(`Web Holistic 不可用，将回退上传压缩帧 · ${detail}`, `Web Holistic is unavailable; compressed-frame upload will be used · ${detail}`)
        : scoreText('Web Holistic 不可用，将回退上传压缩帧', 'Web Holistic is unavailable; compressed-frame upload will be used'));
      return null;
    }
    if (state.browserHolisticPreloadPromise) return state.browserHolisticPreloadPromise;
    state.browserHolisticPreloadPromise = (async () => {
      setWebHolisticStatus('checking', scoreText(`Web Holistic 正在加载并预热 · ${HOLISTIC_ASSET_SOURCES[0].label}`, `Web Holistic is loading and warming up · ${HOLISTIC_ASSET_SOURCES[0].label}`));
      const startedAt = performance.now();
      const holistic = await warmupBrowserHolistic();
      if (holistic) {
        if (state.browserHolisticPreloadMs === null) {
          state.browserHolisticPreloadMs = Math.round(performance.now() - startedAt);
        }
        setWebHolisticStatus('ready', webHolisticReadyText());
      }
      return holistic;
    })().catch(error => {
      state.browserHolisticReady = false;
      state.browserHolisticUnavailable = true;
      state.browserHolisticStats = {
        ...(state.browserHolisticStats || {}),
        enabled: false,
        route: 'frame_slices',
        preload_error: error.message,
        source_fallback_errors: state.browserHolisticErrors.slice()
      };
      setWebHolisticStatus('offline', scoreText(`Web Holistic 加载失败，将回退上传压缩帧 · ${holisticErrorSummary() || error.message}`, `Web Holistic failed to load; compressed-frame upload will be used · ${holisticErrorSummary() || error.message}`));
      return null;
    }).finally(() => {
      state.browserHolisticPreloadPromise = null;
    });
    return state.browserHolisticPreloadPromise;
  }

  function serializeLandmarkPoint(point) {
    const values = [
      finiteNumber(point.x),
      finiteNumber(point.y),
      finiteNumber(point.z)
    ];
    if (Number.isFinite(Number(point.visibility)) || Number.isFinite(Number(point.presence))) {
      values.push(finiteNumber(point.visibility));
      values.push(finiteNumber(point.presence));
    }
    return values;
  }

  function serializeLandmarkList(landmarks, indices = null) {
    if (!landmarks || typeof landmarks[Symbol.iterator] !== 'function') return [];
    const points = Array.from(landmarks);
    const selected = Array.isArray(indices)
      ? indices.map(index => points[index]).filter(Boolean)
      : points;
    return selected.map(serializeLandmarkPoint);
  }

  function landmarkCount(row) {
    if (!row) return 0;
    return ['pose_landmarks', 'left_hand_landmarks', 'right_hand_landmarks', 'face_landmarks', 'face_core_landmarks']
      .reduce((sum, key) => sum + (Array.isArray(row[key]) ? row[key].length : 0), 0);
  }

  function landmarkPresenceRatio(rows, keys) {
    if (!rows.length) return 0;
    const present = rows.filter(row => keys.some(key => Array.isArray(row[key]) && row[key].length > 0)).length;
    return present / rows.length;
  }

  async function landmarkRowFromCanvas(canvas, item, plan) {
    const startedAt = performance.now();
    const results = await sendBrowserHolisticImage(canvas);
    if (!results) return null;
    return {
      index: item.candidateIndex,
      timestamp_ms: Math.round(item.timestampMs),
      frame_weight: finiteNumber(item.frameWeight, 1),
      image_width: canvas.width,
      image_height: canvas.height,
      processing_ms: Math.round(performance.now() - startedAt),
      pose_landmarks: serializeLandmarkList(results.poseLandmarks),
      left_hand_landmarks: serializeLandmarkList(results.leftHandLandmarks),
      right_hand_landmarks: serializeLandmarkList(results.rightHandLandmarks),
      face_landmarks: [],
      face_core_landmarks: serializeLandmarkList(results.faceLandmarks, FACE_CORE_INDICES),
      capture_fps: plan.candidateFps || plan.uploadFps
    };
  }

  async function prepareBrowserHolisticForCapture(video, plan) {
    state.browserHolisticActive = false;
    state.browserHolisticStats = {
      enabled: false,
      route: 'frame_slices',
      sdk: '@mediapipe/holistic',
      package_version: HOLISTIC_PACKAGE_VERSION,
      asset_source: state.browserHolisticSource?.id || 'pending',
      asset_label: holisticSourceLabel(),
      asset_base: state.browserHolisticSource?.base || HOLISTIC_ASSET_SOURCES[0].base
    };
    if (!video || video.readyState < 2) return;
    try {
      const startedAt = performance.now();
      setWebHolisticStatus('checking', scoreText('Web Holistic 已加载，正在用摄像头画面预热', 'Web Holistic loaded; warming up with the camera view'));
      setServiceStatus('checking', scoreText('正在准备浏览器 Holistic', 'Preparing browser Holistic'));
      const holistic = await preloadBrowserHolistic();
      if (!holistic) throw new Error(scoreText('浏览器 Holistic 未就绪', 'Browser Holistic is not ready'));

      const warmCanvas = document.createElement('canvas');
      const sourceWidth = video.videoWidth || 640;
      const sourceHeight = video.videoHeight || 480;
      warmCanvas.width = 192;
      warmCanvas.height = Math.max(1, Math.round(warmCanvas.width * sourceHeight / sourceWidth));
      const context = warmCanvas.getContext('2d');
      context.drawImage(video, 0, 0, warmCanvas.width, warmCanvas.height);
      const warmStartedAt = performance.now();
      await sendBrowserHolisticImage(warmCanvas, { timeoutMs: BROWSER_HOLISTIC_CAMERA_WARMUP_TIMEOUT_MS });
      warmCanvas.width = 0;
      warmCanvas.height = 0;

      state.browserHolisticActive = true;
      state.browserHolisticStats = {
        ...(state.browserHolisticStats || {}),
        enabled: true,
        route: 'web_holistic_landmarks',
        prepare_ms: Math.round(performance.now() - startedAt),
        preload_ms: state.browserHolisticPreloadMs,
        blank_warmup_ms: state.browserHolisticWarmupMs,
        camera_warmup_ms: Math.round(performance.now() - warmStartedAt)
      };
      plan.targetFrames = Math.max(1, Math.min(MAX_FRAMES, plan.targetFrames));
      plan.candidateFps = plan.targetFrames / plan.durationSec;
      plan.candidateFrames = plan.targetFrames;
      plan.captureTransport = 'web_holistic_landmarks';
      setWebHolisticStatus('ready', webHolisticReadyText(scoreText(` · 采集 ${plan.targetFrames} 帧`, ` · capturing ${plan.targetFrames} frames`)));
      setServiceStatus('ready', scoreText(`浏览器 Holistic 已就绪 · 采集 ${plan.targetFrames} 帧关键点，本机处理不上传`, `Browser Holistic ready · capturing ${plan.targetFrames} landmark frames, processed locally (never uploaded)`));
    } catch (error) {
      state.browserHolisticActive = false;
      state.browserHolisticStats = {
        ...(state.browserHolisticStats || {}),
        enabled: false,
        route: 'frame_slices',
        error: error.message
      };
      setWebHolisticStatus('offline', scoreText('Web Holistic 不可用，将上传压缩帧', 'Web Holistic unavailable; compressed frames will be uploaded'));
      setServiceStatus('online', scoreText('浏览器 Holistic 不可用，将上传压缩帧', 'Browser Holistic unavailable; compressed frames will be uploaded'));
    }
  }

  function inputValue(id, fallback) {
    const el = uiElement(id);
    return el ? el.value : fallback;
  }

  function setInputValue(id, value) {
    const el = uiElement(id);
    if (el) el.value = String(value);
  }

  function getCaptureRecommendation(word) {
    return CAPTURE_RECOMMENDATIONS[word] || CAPTURE_RECOMMENDATIONS.default;
  }

  // 默认录制时长按词动作数：Web Holistic 需慢速，长步骤词（如超市 7 动作）给 5s，短词 3s
  function defaultCaptureDuration(word) {
    if (!word) return 3;
    if (word.includes('超市')) return 5;   // 7 动作长步骤
    return 3;                              // 其余（含公交车 3 动作等）
  }

  function buildCapturePlan({ write = false } = {}) {
    const word = currentWordData().word;
    const rec = getCaptureRecommendation(word);
    const defaultSec = defaultCaptureDuration(word);
    const rawDur = inputValue('scoring-duration-sec', '');
    const durationSec = clampNumber(rawDur === '' ? defaultSec : rawDur, 1, 8, defaultSec);
    const uploadFps = Math.round(clampNumber(inputValue('scoring-capture-fps', DEFAULT_CAPTURE_FPS), 1, 12, DEFAULT_CAPTURE_FPS));
    const frameWidth = Math.round(clampNumber(inputValue('scoring-frame-width', DEFAULT_FRAME_WIDTH), 480, 1280, DEFAULT_FRAME_WIDTH));
    const requestedDurationSec = durationSec;
    const requestedUploadFps = uploadFps;
    const targetFrames = Math.max(1, Math.min(MAX_FRAMES, Math.round(durationSec * uploadFps)));
    const candidateFps = uploadFps;
    const candidateFrames = targetFrames;
    if (write) {
      setInputValue('scoring-duration-sec', Number.isInteger(durationSec) ? durationSec : durationSec.toFixed(1));
      setInputValue('scoring-capture-fps', uploadFps);
      setInputValue('scoring-frame-width', frameWidth);
    }
    return {
      word,
      requestedDurationSec,
      requestedUploadFps,
      durationSec,
      uploadFps,
      frameWidth,
      targetFrames,
      candidateFps,
      candidateFrames,
      minFrames: rec.minFrames,
      recommendedDurationSec: rec.minDurationSec,
      recommendedFps: rec.minFps,
      originalFrames: targetFrames,
      belowRecommendation: targetFrames < rec.minFrames,
      belowTechnicalMinimum: targetFrames < 3
    };
  }

  function captureHintSuffix(plan) {
    if (plan.belowTechnicalMinimum) {
      return scoreText('少于 3 帧时通常无法提交正式评分，请适当增加时长或 FPS。', 'Fewer than 3 frames usually cannot be scored; increase duration or FPS.');
    }
    if (plan.belowRecommendation) {
      return scoreText('低于建议帧数，仍会按当前设置采集，但评分稳定性可能下降。', 'Below the recommended frame count; capture will continue, but score stability may decrease.');
    }
    return scoreText('已达到建议帧数。', 'Recommended frame count reached.');
  }

  function updateCaptureHint(plan = buildCapturePlan()) {
    const hint = uiElement('scoring-capture-hint');
    if (!hint) return;
    const currentText = scoreText(`${plan.durationSec}s x ${plan.uploadFps}fps = ${plan.targetFrames} 帧`, `${plan.durationSec}s × ${plan.uploadFps} fps = ${plan.targetFrames} frames`);
    const recommendationText = scoreText(`建议至少 ${plan.minFrames} 帧`, `recommended minimum: ${plan.minFrames} frames`);
    const suffix = captureHintSuffix(plan);
    if (plan.captureTransport === 'web_holistic_landmarks') {
      hint.textContent = scoreText(
        `采样：浏览器本机提取 Holistic 关键点并直接在本机打分，不上传视频帧；${recommendationText}；当前按设置采集 ${currentText}。${suffix}`,
        `Capture: browser Holistic landmarks processed locally (video frames are never uploaded); ${recommendationText}; ${currentText}. ${suffix}`
      );
      return;
    }
    hint.textContent = scoreText(
      `采样：${plan.word} ${recommendationText}；当前按设置采集 ${currentText}。${suffix}`,
      `Capture: ${plan.word}; ${recommendationText}; ${currentText}. ${suffix}`
    );
  }

  function setProgress(percent) {
    const bar = uiElement('scoring-progress-bar');
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  }

  function formatTimerMs(ms) {
    const safeMs = Math.max(0, Math.round(Number(ms) || 0));
    const totalTenths = Math.round(safeMs / 100);
    const mins = String(Math.floor(totalTenths / 600)).padStart(2, '0');
    const secs = String(Math.floor((totalTenths % 600) / 10)).padStart(2, '0');
    const tenths = totalTenths % 10;
    return tenths ? `${mins}:${secs}.${tenths}` : `${mins}:${secs}`;
  }

  function setTimerMs(ms) {
    const timerEl = uiElement('timer-display');
    if (timerEl) timerEl.textContent = formatTimerMs(ms);
    AppState.recordingSeconds = Math.max(0, (Number(ms) || 0) / 1000);
  }

  function renderCameraShell() {
    const cameraInner = uiElement('challenge-camera-inner');
    if (!cameraInner) return null;
    cameraInner.classList.add('is-live');
    cameraInner.innerHTML = `
      <video id="scoring-camera-video" class="scoring-camera-video" autoplay muted playsinline></video>
      <div class="scoring-countdown-overlay hidden" id="scoring-countdown-overlay" aria-live="polite">
        <span id="scoring-countdown-value">${COUNTDOWN_SECONDS}</span>
      </div>
      <div class="scoring-camera-overlay">
        <span class="recording-indicator" id="recording-indicator">${scoreText('录制中', 'Recording')}</span>
      </div>
    `;
    state.video = uiElement('scoring-camera-video');
    return state.video;
  }

  async function ensureCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(scoreText('当前浏览器不支持摄像头采集', 'This browser does not support camera capture'));
    }
    const video = renderCameraShell();
    if (!video) throw new Error(scoreText('摄像头区域未找到', 'Camera area was not found'));
    if (!state.stream) {
      state.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          facingMode: 'user'
        },
        audio: false
      });
    }
    video.srcObject = state.stream;
    await video.play();
    return video;
  }

  function stopCameraStream() {
    if (state.video) {
      try {
        state.video.pause();
        state.video.srcObject = null;
      } catch (error) {
        // Ignore browser-specific teardown errors; track.stop() below is authoritative.
      }
    }
    if (state.stream) {
      state.stream.getTracks().forEach(track => track.stop());
      state.stream = null;
    }
    state.video = null;
  }

  function escapeAttribute(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function captureLastVideoStill() {
    const video = state.video;
    if (!video || video.readyState < 2) return '';
    try {
      const sourceWidth = video.videoWidth || 640;
      const sourceHeight = video.videoHeight || 480;
      const width = Math.max(240, Math.min(480, sourceWidth));
      const height = Math.max(1, Math.round(width * sourceHeight / sourceWidth));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) return '';
      context.translate(width, 0);
      context.scale(-1, 1);
      context.drawImage(video, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      canvas.width = 0;
      canvas.height = 0;
      return dataUrl;
    } catch (error) {
      return '';
    }
  }

  function renderCameraStatus(title, line, detail, stillUrl = '', accent = 'var(--accent-green)') {
    const cameraInner = uiElement('challenge-camera-inner');
    if (!cameraInner) return;
    cameraInner.classList.remove('is-live');
    const stillHtml = stillUrl
      ? `<img class="scoring-capture-still" src="${escapeAttribute(stillUrl)}" alt="">`
      : '';
    cameraInner.innerHTML = `
      <div class="scoring-capture-complete${stillUrl ? ' has-still' : ''}">
        ${stillHtml}
        <strong style="color:${accent};">${title}</strong>
        <span>${line}</span>
        <small>${detail}</small>
      </div>
    `;
  }

  function renderCameraReady() {
    const cameraInner = uiElement('challenge-camera-inner');
    if (!cameraInner) return;
    cameraInner.classList.remove('is-live');
    cameraInner.innerHTML = `
      <p>📷 ${scoreText('摄像头画面区域', 'Camera preview')}</p>
      <small>${scoreText('点击“开启摄像头”后对着摄像头比划手语', 'Click “Start camera” to practice in front of the camera')}</small>
      <div class="recording-indicator" id="recording-indicator">⏺ ${scoreText('录制中', 'Recording')}</div>
    `;
  }

  function renderCaptureComplete(selectedCount, plan, stillUrl = '') {
    renderCameraStatus(
      scoreText('采集完成', 'Capture complete'),
      scoreText(`采集 ${selectedCount} 帧 · ${formatTimerMs(Math.round(plan.durationSec * 1000))}`, `${selectedCount} frames · ${formatTimerMs(Math.round(plan.durationSec * 1000))}`),
      scoreText('摄像头已关闭', 'Camera closed'),
      stillUrl
    );
  }

  function renderCaptureClosing(stillUrl = '') {
    renderCameraStatus(scoreText('采集结束', 'Capture ended'), scoreText('摄像头已关闭', 'Camera closed'), scoreText('正在整理上传帧', 'Preparing frames for upload'), stillUrl);
  }

  function stopUiTimer() {
    if (state.uiTimer) {
      clearInterval(state.uiTimer);
      state.uiTimer = null;
    }
  }

  function stopAll() {
    state.captureRunId++;
    stopUiTimer();
    stopScoringWaitStatus('', { hide: true });
    stopCameraStream();
    state.frames = [];
    state.landmarkRows = [];
    state.captureStillUrl = '';
    state.capturePlan = null;
    state.captureDurationMs = 0;
    state.scoringBusy = false;
    state.browserHolisticActive = false;
    AppState.isRecording = false;
    setProgress(0);
  }

  function mountInteractive(root, { onResult = null, onCaptureStart = null } = {}) {
    if (!root) return false;
    stopAll();
    state.uiRoot = root;
    state.uiMode = 'interactive';
    state.onResult = typeof onResult === 'function' ? onResult : null;
    state.onCaptureStart = typeof onCaptureStart === 'function' ? onCaptureStart : null;
    const active = uiElement('challenge-active');
    const result = uiElement('challenge-result');
    if (active) active.style.display = 'flex';
    if (result) {
      result.style.display = 'none';
      result.classList.remove('show');
    }
    updateApiInput();
    updateCaptureHint();
    syncWebHolisticStatus();
    setAutoScoreStatus('', false);
    renderScoreDetails(null);
    checkHealth();
    preloadBrowserHolistic();
    return true;
  }

  function unmountInteractive() {
    if (state.uiMode !== 'interactive') return;
    stopAll();
    state.uiRoot = document;
    state.uiMode = 'challenge';
    state.onResult = null;
    state.onCaptureStart = null;
  }

  function resetForChallenge() {
    stopAll();
    renderCameraReady();
    updateApiInput();
    updateCaptureHint();
    syncWebHolisticStatus();
    setAutoScoreStatus('', false);
    renderScoreDetails(null);
    checkHealth();
    preloadBrowserHolistic();
  }

  function updateTimerUi() {
    const elapsedMs = Math.max(0, Date.now() - state.recordStartedAt);
    const cappedMs = state.captureDurationMs ? Math.min(elapsedMs, state.captureDurationMs) : elapsedMs;
    setTimerMs(cappedMs);
    if (AppState.isRecording && state.captureDurationMs) {
      setProgress((cappedMs / state.captureDurationMs) * 100);
    }
  }

  function buildMotionSignature(context, width, height) {
    const image = context.getImageData(0, 0, width, height).data;
    const bins = new Float32Array(MOTION_SIG_WIDTH * MOTION_SIG_HEIGHT);
    const counts = new Uint16Array(MOTION_SIG_WIDTH * MOTION_SIG_HEIGHT);
    for (let y = 0; y < height; y += 2) {
      const by = Math.min(MOTION_SIG_HEIGHT - 1, Math.floor((y / height) * MOTION_SIG_HEIGHT));
      for (let x = 0; x < width; x += 2) {
        const bx = Math.min(MOTION_SIG_WIDTH - 1, Math.floor((x / width) * MOTION_SIG_WIDTH));
        const src = (y * width + x) * 4;
        const gray = 0.299 * image[src] + 0.587 * image[src + 1] + 0.114 * image[src + 2];
        const dst = by * MOTION_SIG_WIDTH + bx;
        bins[dst] += gray / 255;
        counts[dst] += 1;
      }
    }
    for (let i = 0; i < bins.length; i += 1) {
      bins[i] = counts[i] ? bins[i] / counts[i] : 0;
    }
    return bins;
  }

  function signatureMotion(prev, curr) {
    if (!prev || !curr || prev.length !== curr.length) return 0;
    let total = 0;
    for (let i = 0; i < curr.length; i += 1) total += Math.abs(curr[i] - prev[i]);
    return total / curr.length;
  }

  function normalizeFrameWeights(values) {
    if (!values.length) return [];
    const positive = values.filter(value => Number.isFinite(value) && value > 0);
    const baseline = positive.length ? positive.reduce((sum, value) => sum + value, 0) / positive.length : 1;
    const withFloor = values.map(value => Math.max(0, Number(value) || 0) + baseline * 0.2);
    const mean = withFloor.reduce((sum, value) => sum + value, 0) / withFloor.length || 1;
    return withFloor.map(value => Math.max(0.45, Math.min(2.75, value / mean)));
  }

  function selectEnergyCoverageFrames(candidates, targetFrames) {
    const count = candidates.length;
    const target = Math.max(1, Math.min(targetFrames, count));
    if (target >= count) return candidates.map((item, idx) => ({ ...item, uploadRank: idx }));

    const selected = new Set();
    const coverageCount = Math.max(2, Math.min(target, Math.ceil(target * 0.55)));
    for (let i = 0; i < coverageCount; i++) {
      selected.add(Math.round((i * (count - 1)) / Math.max(coverageCount - 1, 1)));
    }
    candidates
      .map((item, idx) => ({ idx, score: item.energySmooth }))
      .sort((a, b) => b.score - a.score)
      .forEach(item => {
        if (selected.size < target) selected.add(item.idx);
      });
    return Array.from(selected)
      .sort((a, b) => a - b)
      .map((idx, rank) => ({ ...candidates[idx], uploadRank: rank }));
  }

  function captureFrame(frameWidth, candidateIndex, options = {}) {
    const includeImage = options.includeImage !== false;
    const keepCanvas = options.keepCanvas === true;
    const video = state.video;
    if (!video || video.readyState < 2) return null;
    const sourceWidth = video.videoWidth || 640;
    const sourceHeight = video.videoHeight || 480;
    const width = Math.max(240, Math.min(frameWidth, sourceWidth, 1920));
    const height = Math.max(1, Math.round(width * sourceHeight / sourceWidth));
    const canvas = keepCanvas ? document.createElement('canvas') : state.canvas;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    canvas.width = width;
    canvas.height = height;
    context.drawImage(video, 0, 0, width, height);
    let frame = null;
    if (includeImage) {
      const dataUrl = canvas.toDataURL('image/jpeg', UPLOAD_JPEG_QUALITY);
      frame = { image_base64: dataUrl.split(',', 2)[1] || '' };
    }
    return {
      candidateIndex,
      timestampMs: Date.now() - state.recordStartedAt,
      frame,
      canvas: keepCanvas ? canvas : null,
      width,
      height,
      signature: buildMotionSignature(context, width, height)
    };
  }

  async function runCountdown(seconds, runId) {
    const overlay = uiElement('scoring-countdown-overlay');
    const value = uiElement('scoring-countdown-value');
    if (overlay) overlay.classList.remove('hidden');
    for (let remaining = seconds; remaining >= 1; remaining--) {
      if (runId !== state.captureRunId) return false;
      if (value) value.textContent = String(remaining);
      setServiceStatus('checking', scoreText(`${remaining}s 后开始采集，请准备动作`, `Capture starts in ${remaining}s; get ready`));
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (value) value.textContent = scoreText('开始', 'Start');
    await new Promise(resolve => setTimeout(resolve, 260));
    if (overlay) overlay.classList.add('hidden');
    return runId === state.captureRunId;
  }

  async function collectFrames(plan, runId) {
    const candidates = [];
    let prevSignature = null;
    const useBrowserHolistic = state.browserHolisticActive === true;
    state.frames = [];
    state.landmarkRows = [];
    state.lastReviewData = null;   // 只保留最后一次录制的视频：新录制开始即清空旧回看数据
    state.recordStartedAt = Date.now();
    state.captureDurationMs = Math.round(plan.durationSec * 1000);
    AppState.isRecording = true;
    try { state.onCaptureStart?.(); } catch (error) { console.error('Capture-start callback failed:', error); }
    setProgress(0);

    const recIndicator = uiElement('recording-indicator');
    if (recIndicator) recIndicator.classList.add('active');
    const countEl = uiElement('scoring-frame-count');
    if (countEl) countEl.textContent = scoreText('0 帧', '0 frames');

    state.uiTimer = setInterval(updateTimerUi, 100);
    updateTimerUi();
    for (let i = 0; i < plan.candidateFrames; i++) {
      if (runId !== state.captureRunId) return [];
      const targetElapsedMs = plan.candidateFrames > 1
        ? Math.round((i * state.captureDurationMs) / (plan.candidateFrames - 1))
        : 0;
      const waitMs = state.recordStartedAt + targetElapsedMs - Date.now();
      if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
      if (runId !== state.captureRunId) return [];
      updateTimerUi();
      const captured = captureFrame(plan.frameWidth, i, {
        includeImage: true,   // 一律保存视频帧（landmark 模式也保留，供"回看"模块使用）
        keepCanvas: useBrowserHolistic
      });
      if (captured) {
        const motion = signatureMotion(prevSignature, captured.signature);
        prevSignature = captured.signature;
        candidates.push({
          candidateIndex: i,
          timestampMs: captured.timestampMs,
          frame: captured.frame,
          canvas: captured.canvas,
          width: captured.width,
          height: captured.height,
          energy: motion,
          energySmooth: motion,
          frameWeight: 1.0
        });
      }
      if (countEl) countEl.textContent = scoreText(`${candidates.length} 采集帧`, `${candidates.length} captured frames`);
    }
    const remainingMs = state.recordStartedAt + state.captureDurationMs - Date.now();
    if (remainingMs > 0) await new Promise(resolve => setTimeout(resolve, remainingMs));
    if (runId !== state.captureRunId) return [];
    setTimerMs(state.captureDurationMs);
    setProgress(100);
    state.captureStillUrl = captureLastVideoStill();
    stopUiTimer();
    AppState.isRecording = false;
    stopCameraStream();
    renderCaptureClosing(state.captureStillUrl);

    const energies = candidates.map((item, idx) => {
      const left = candidates[Math.max(0, idx - 1)]?.energy || 0;
      const right = candidates[Math.min(candidates.length - 1, idx + 1)]?.energy || 0;
      return 0.25 * left + 0.5 * item.energy + 0.25 * right;
    });
    const weights = normalizeFrameWeights(energies);
    candidates.forEach((item, idx) => {
      item.energySmooth = energies[idx] || 0;
      item.frameWeight = weights[idx] || 1.0;
    });
    const selected = selectEnergyCoverageFrames(candidates, plan.targetFrames);
    if (useBrowserHolistic) {
      const extractionStartedAt = performance.now();
      const rows = [];
      for (let idx = 0; idx < selected.length; idx += 1) {
        if (runId !== state.captureRunId) return [];
        const item = selected[idx];
        if (!item.canvas) continue;
        setServiceStatus('checking', scoreText(`正在本机提取关键点：${idx + 1}/${selected.length}`, `Extracting landmarks locally: ${idx + 1}/${selected.length}`));
        try {
          const row = await landmarkRowFromCanvas(item.canvas, item, plan);
          if (row) rows.push(row);
        } catch (error) {
          state.browserHolisticStats = {
            ...(state.browserHolisticStats || {}),
            extraction_error: error.message
          };
        } finally {
          item.canvas.width = 0;
          item.canvas.height = 0;
          item.canvas = null;
        }
      }
      state.landmarkRows = rows;
      // 保存回看帧（原始视频帧 + 与 landmark 对齐的 candidateIndex）
      state.frames = selected
        .filter(item => item.frame && item.frame.image_base64)
        .map(item => ({
          index: item.candidateIndex,
          timestamp_ms: Math.round(item.timestampMs),
          image_base64: item.frame.image_base64
        }));
      state.lastReviewData = { frames: state.frames, landmarkRows: state.landmarkRows };
      state.browserHolisticStats = {
        ...(state.browserHolisticStats || {}),
        selected_frames: selected.length,
        landmark_rows: rows.length,
        landmark_points: rows.reduce((sum, row) => sum + landmarkCount(row), 0),
        extraction_ms: Math.round(performance.now() - extractionStartedAt),
        hand_presence_ratio: Number(landmarkPresenceRatio(rows, ['left_hand_landmarks', 'right_hand_landmarks']).toFixed(3)),
        pose_presence_ratio: Number(landmarkPresenceRatio(rows, ['pose_landmarks']).toFixed(3))
      };
      if (countEl) countEl.textContent = scoreText(`${state.landmarkRows.length} 关键点帧`, `${state.landmarkRows.length} landmark frames`);
    } else {
      selected.forEach(item => {
        if (item.canvas) {
          item.canvas.width = 0;
          item.canvas.height = 0;
        }
      });
      state.frames = selected
        .filter(item => item.frame && item.frame.image_base64)
        .map(item => ({
          index: item.candidateIndex,
          timestamp_ms: Math.round(item.timestampMs),
          image_base64: item.frame.image_base64
        }));
      state.landmarkRows = [];
      state.lastReviewData = { frames: state.frames, landmarkRows: state.landmarkRows };
      if (countEl) countEl.textContent = scoreText(`${state.frames.length} 采集帧（本机处理）`, `${state.frames.length} captured frames (processed locally)`);
    }
    return selected;
  }

  async function startChallengeRecording() {
    if (state.scoringBusy) return;
    const wordData = currentWordData();
    if (!currentWordScoringReady()) {
      show(scoreText(`「${wordData.word}」评分模板待上线，暂不能录制打分`, `The scoring template for “${wordData.word}” is not available yet.`));
      return;
    }
    state.captureRunId++;
    const runId = state.captureRunId;
    stopUiTimer();
    stopCameraStream();
    state.frames = [];
    state.landmarkRows = [];
    state.browserHolisticActive = false;
    stopScoringWaitStatus('', { hide: true });
    renderScoreDetails(null);
    AppState.isRecording = false;
    state.capturePlan = buildCapturePlan({ write: true });
    updateCaptureHint(state.capturePlan);
    setProgress(0);
    try {
      await ensureCamera();
    } catch (error) {
      setServiceStatus('offline', scoreText('摄像头未开启', 'Camera is not available'));
      show(scoreText(`摄像头开启失败：${error.message}`, `Could not start the camera: ${error.message}`));
      return;
    }
    await prepareBrowserHolisticForCapture(state.video, state.capturePlan);
    updateCaptureHint(state.capturePlan);

    const startBtn = uiElement('btn-start-record');
    if (startBtn) {
      startBtn.innerHTML = `<span class="ctrl-icon">🔄</span><span>${scoreText('重采', 'Recapture')}</span>`;
      startBtn.classList.add('recording');
    }
    const scoreBtn = uiElement('btn-score');
    if (scoreBtn) scoreBtn.disabled = true;
    updateTimerUi();
    show(scoreText(`准备采集「${wordData.word}」`, `Preparing to capture “${wordData.word}”`));

    const ok = await runCountdown(COUNTDOWN_SECONDS, runId);
    if (!ok) {
      stopCameraStream();
      return;
    }
    setServiceStatus('checking', scoreText(`正在采集评分帧：${state.capturePlan.candidateFrames} 帧`, `Capturing score frames: ${state.capturePlan.candidateFrames}`));
    const selected = await collectFrames(state.capturePlan, runId);
    if (runId !== state.captureRunId) return;
    stopUiTimer();
    AppState.isRecording = false;
    stopCameraStream();
    const recIndicator = uiElement('recording-indicator');
    if (recIndicator) recIndicator.classList.remove('active');
    if (startBtn) startBtn.classList.remove('recording');
    if (scoreBtn) scoreBtn.disabled = true;
    renderCaptureComplete(selected.length, state.capturePlan, state.captureStillUrl);
    const readyCount = Math.max(state.landmarkRows.length, state.frames.length);
    const routeText = state.landmarkRows.length >= 3 ? scoreText('关键点帧', 'landmark frames') : scoreText('上传帧', 'uploaded frames');
    if (readyCount < 3) {
      setServiceStatus('offline', scoreText('采集帧不足，请重采', 'Not enough frames; please recapture'));
      show(scoreText('采集帧不足，请重采', 'Not enough frames; please recapture'));
      return;
    }
    setServiceStatus('checking', scoreText(
      `采集完成：${state.capturePlan.candidateFrames} 帧计划，${routeText} ${readyCount} 帧；正在自动评分`,
      `Capture complete: ${state.capturePlan.candidateFrames} planned, ${readyCount} ${routeText}; scoring automatically`
    ));
    setAutoScoreStatus(scoreText('采集完成，正在自动评分：0.0s', 'Capture complete; scoring automatically: 0.0s'), true);
    show(scoreText('采集完成，正在自动评分', 'Capture complete; scoring automatically'));
    await new Promise(resolve => setTimeout(resolve, 160));
    if (runId === state.captureRunId) await scoreChallengeWithApi();
  }

  function availableSampleCount() {
    return Math.max(state.frames.length, state.landmarkRows.length);
  }

  const LOCAL_TEMPLATES_URL = new URL('assets/content/scoring_templates_v2.json', document.baseURI).href;
  const LOCAL_CONTRACTS_URL = new URL('assets/content/interactive_learning_contracts.json', document.baseURI).href;
  const LOCAL_STAGE_GATE_URL = new URL('assets/content/stage_gate_config_20260809.json', document.baseURI).href;
  const LOCAL_DISCRIMINATOR_URL = new URL('assets/content/stage_discriminators_20260809.json', document.baseURI).href;
  const COLLECT_URL = 'http://127.0.0.1:8200/collect';
  // 语义阶段数据（ordered_sequence：各阶段指导文案），供本地评分组装针对性建议
  let localStages = null;
  let localStagesLoading = null;
  async function loadLocalStages() {
    if (localStages) return localStages;
    if (localStagesLoading) return localStagesLoading;
    localStagesLoading = (async () => {
      const response = await fetch(LOCAL_CONTRACTS_URL, { cache: 'force-cache' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      const byWord = {};
      (Array.isArray(payload.contracts) ? payload.contracts : []).forEach(item => {
        const key = item.zh;
        byWord[key] = byWord[key] || item;
        // practice_word 老词名也映射（馋→谗（羡慕）、汽车→汽车（一））
        if (item.practice_word && item.practice_word !== key) byWord[item.practice_word] = byWord[item.practice_word] || item;
      });
      localStages = byWord;
      return byWord;
    })().catch(error => {
      localStagesLoading = null;
      throw error;
    });
    return localStagesLoading;
  }
  function stageInfoForWord(word) {
    const item = localStages ? localStages[word] : null;
    const ordered = (item && Array.isArray(item.ordered_sequence)) ? item.ordered_sequence : [];
    return {
      stageCount: Math.max(1, ordered.length),
      labels: ordered,
    };
  }
  function buildStageAdvice(word, result) {
    // 由 stage_weak（相对总距离 ratio>1.2 的短板阶段）生成针对性指导建议
    const info = stageInfoForWord(word);
    const weak = Array.isArray(result.stage_weak) ? result.stage_weak : [];
    const scores = Array.isArray(result.stage_scores) ? result.stage_scores : [];
    const advice = [];
    for (let k = 0; k < weak.length; k++) {
      const label = info.labels[k] || null;
      const labelText = label
        ? (isInteractiveEnglish() ? label.label_en : label.label_zh)
        : `${k + 1}`;
      const detail = label
        ? (isInteractiveEnglish() ? label.detail_en : label.detail_zh)
        : '';
      const stageScore = scores[k] != null ? Math.round(scores[k]) : null;
      if (weak[k]) {
        // 预设建议：结合该词的具体语义阶段文案（label + detail）给出针对性指导
        advice.push({
          stage_index: k,
          stage_label: labelText,
          stage_detail: detail,
          stage_score: stageScore,
          suggestion: label
            ? (isInteractiveEnglish()
              ? `Stage ${k + 1} "${labelText}" scored ${stageScore}/100 — ${detail || labelText}. Practice this semantic stage against the reference video.`
              : `第 ${k + 1} 阶段「${labelText}」得分 ${stageScore}/100 —— ${detail || labelText}。请对照示范视频，重点练习这一核心语义动作。`)
            : (isInteractiveEnglish() ? `Stage ${k + 1} needs practice.` : `第 ${k + 1} 阶段需要加强练习。`),
        });
      }
    }
    return advice;
  }

  // 局部特征组 → 该词核心语义阶段的关键词（用于把"没做对的局部"映射到"具体语义阶段"）
  const GROUP_SEMANTIC_KEYWORDS = {
    pose: ['姿态', '身体', '移动', 'posture', 'body', 'move'],
    left_hand: ['左手', '一手', 'hand'],
    right_hand: ['右手', '一手', 'hand'],
    left_hand_shape: ['手形', '撮合', '张开', '指尖', 'shape', 'gather', 'open', 'finger'],
    right_hand_shape: ['手形', '撮合', '张开', '指尖', 'shape', 'gather', 'open', 'finger'],
    face: ['面部', '表情', 'face', 'expression'],
    two_hand_relation: ['双手', '配合', '相对', 'two hand', 'relation'],
    left_hand_motion: ['手', '移动', '过程', 'motion', 'move'],
    right_hand_motion: ['手', '移动', '过程', 'motion', 'move'],
    left_hand_shape_motion: ['手形', '张开', '过程', '变化', 'shape', 'open', 'change'],
    right_hand_shape_motion: ['手形', '张开', '过程', '变化', 'shape', 'open', 'change'],
    two_hand_relation_motion: ['双手', '配合', '过程', 'relation', 'change']
  };
  function stageTextForGroup(stage, group, en) {
    // 从阶段的 label/detail 中找与组语义相关的部分，作为具体指导
    const pieces = [stage?.label_zh, stage?.label_en, stage?.detail_zh, stage?.detail_en].filter(Boolean).join(' ');
    const keywords = GROUP_SEMANTIC_KEYWORDS[group] || [];
    const matched = keywords.filter(kw => pieces.toLowerCase().includes(String(kw).toLowerCase()));
    if (!matched.length) return null;
    return {
      stage_label: en ? stage.label_en : stage.label_zh,
      stage_detail: en ? stage.detail_en : stage.detail_zh,
    };
  }

  function localCoreAvailable() {
    return typeof globalThis.ScorerCore !== 'undefined' && typeof globalThis.ScorerCore.scoreQuery === 'function';
  }

  async function loadLocalTemplates() {
    // 模板 JSON 较大（~1.5MB），懒加载 + 单飞 + 缓存
    if (state.localTemplates) return state.localTemplates;
    if (state.localTemplatesLoading) return state.localTemplatesLoading;
    state.localTemplatesLoading = (async () => {
      const response = await fetch(LOCAL_TEMPLATES_URL, { cache: 'force-cache' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      state.localTemplates = payload;
      return payload;
    })().catch(error => {
      state.localTemplatesLoading = null;
      throw error;
    });
    return state.localTemplatesLoading;
  }

  // 语义阶段完整性门控（G1）阈值配置：由 930 条正样本校准生成
  let localStageGate = null;
  let localStageGateLoading = null;
  // ② 高维语义空间判别器配置（乱做/错词软压分，AUC>=0.85 词启用）
  let localDiscriminators = null;
  let localDiscriminatorsLoading = null;
  async function loadLocalStageGate() {
    if (localStageGate) return localStageGate;
    if (localStageGateLoading) return localStageGateLoading;
    localStageGateLoading = (async () => {
      const response = await fetch(LOCAL_STAGE_GATE_URL, { cache: 'force-cache' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      localStageGate = payload;
      return payload;
    })().catch(error => {
      localStageGateLoading = null;
      throw error;
    });
    return localStageGateLoading;
  }
  async function loadLocalDiscriminators() {
    if (localDiscriminators) return localDiscriminators;
    if (localDiscriminatorsLoading) return localDiscriminatorsLoading;
    localDiscriminatorsLoading = (async () => {
      const response = await fetch(LOCAL_DISCRIMINATOR_URL, { cache: 'force-cache' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      localDiscriminators = payload;
      return payload;
    })().catch(error => {
      localDiscriminatorsLoading = null;
      throw error;
    });
    return localDiscriminatorsLoading;
  }
  function stageGateForWord(word) {
    const cfg = (localStageGate && localStageGate.words && localStageGate.words[word]) || null;
    if (!cfg) return null;
    // 转成 dtwAlign 的 stage_gate_* 配置（通用 shape 检测禁用；时长门拦截截断缺阶段）
    return {
      stage_gate_cov_threshold: cfg.cov_threshold,
      stage_gate_shape_min_span: cfg.shape_gate_min_span,
      stage_gate_length_min_ratio: cfg.length_min_ratio,
      stage_gate_cap: cfg.gate_cap,
    };
  }

  const GROUP_LABELS = {
    pose: { zh: '身体姿态', en: 'Body pose' },
    left_hand: { zh: '左手动作', en: 'Left hand motion' },
    right_hand: { zh: '右手动作', en: 'Right hand motion' },
    left_hand_shape: { zh: '左手手形', en: 'Left hand shape' },
    right_hand_shape: { zh: '右手手形', en: 'Right hand shape' },
    face: { zh: '面部表情', en: 'Face' },
    two_hand_relation: { zh: '双手配合', en: 'Two-hand relation' },
    left_hand_motion: { zh: '左手过程', en: 'Left hand process' },
    right_hand_motion: { zh: '右手过程', en: 'Right hand process' },
    left_hand_shape_motion: { zh: '左手形变化', en: 'Left shape change' },
    right_hand_shape_motion: { zh: '右手形变化', en: 'Right shape change' },
    two_hand_relation_motion: { zh: '双手配合过程', en: 'Two-hand relation change' }
  };
  function buildGroupAdvice(result, word) {
    // 由 group_weak（局部语义特征组做偏）生成针对性指导建议。
    // 预设规则：把"没做对的局部组"映射到该词具体的核心语义阶段（label + detail）。
    // 低总分但无 weak 组时（如某些组无包络导致漏判），取最低分局部组作为"相对薄弱"给建议，
    // 避免"总分很低却显示全部达标"的矛盾。
    const weak = result.group_weak || {};
    const scores = result.group_scores || {};
    const info = stageInfoForWord(word);
    const stages = info.labels || [];
    let weakEntries = Object.entries(weak).filter(([, isWeak]) => isWeak);
    const isLowScore = result.prototype_score != null && result.prototype_score < 80;
    if (!weakEntries.length && isLowScore) {
      // 相对薄弱：从核心组（group_focus）取分数最低的 2 个已评分局部组
      const focus = Array.isArray(result.group_focus) ? result.group_focus : null;
      const scored = Object.entries(scores)
        .filter(([g, s]) => s != null && (!focus || focus.includes(g)))
        .sort((a, b) => a[1] - b[1]);
      weakEntries = scored.slice(0, 2).map(([g]) => [g, true]);
      if (!weakEntries.length) return [];
    }
    const advice = [];
    for (const [group, isWeak] of weakEntries) {
      if (!isWeak) continue;
      const label = GROUP_LABELS[group];
      const score = scores[group];
      const scoreText = score != null ? Math.round(score) : null;
      // 找该词与该组语义相关的具体阶段（取第一个匹配；无匹配则取得分最低阶段兜底）
      let relatedStage = null;
      for (const stage of stages) {
        if (stageTextForGroup(stage, group, isInteractiveEnglish())) { relatedStage = stage; break; }
      }
      if (!relatedStage && stages.length) {
        const stageScores = result.stage_scores || [];
        let minIdx = 0;
        for (let k = 1; k < stages.length; k++) {
          if ((stageScores[k] ?? 100) < (stageScores[minIdx] ?? 100)) minIdx = k;
        }
        relatedStage = stages[minIdx];
      }
      const related = relatedStage ? stageTextForGroup(relatedStage, group, isInteractiveEnglish()) : null;
      const groupName = label ? (isInteractiveEnglish() ? label.en : label.zh) : group;
      // 措辞：明确是"做偏"还是"相对最弱"
      const verb = isWeak && weak[group]
        ? (isInteractiveEnglish() ? 'is off' : '做偏了')
        : (isInteractiveEnglish() ? 'is relatively the weakest' : '是相对最弱的局部');
      if (related && related.stage_label) {
        advice.push({
          group,
          group_label: groupName,
          group_score: scoreText,
          related_stage_label: related.stage_label,
          related_stage_detail: related.stage_detail,
          suggestion: isInteractiveEnglish()
            ? `"${groupName}" ${verb} (${scoreText ?? '--'}/100) and is key to the semantic stage "${related.stage_label}": ${related.stage_detail || ''}. Practice this part against the reference video.`
            : `「${groupName}」${verb}（${scoreText ?? '--'}/100），与该词核心语义【${related.stage_label}】密切相关：${related.stage_detail || ''}。请对照示范视频，重点练习这一局部动作的完成度。`,
        });
      } else {
        advice.push({
          group,
          group_label: groupName,
          group_score: scoreText,
          suggestion: isInteractiveEnglish()
            ? `"${groupName}" ${verb} (${scoreText ?? '--'}/100); practice this part against the reference video.`
            : `「${groupName}」${verb}（${scoreText ?? '--'}/100），请对照示范视频重点练习该局部动作。`,
        });
      }
    }
    return advice;
  }

  function localCoreScore(word, rows, fps, totalFrames) {
    // 浏览器本地评分核心：与后端 Python 完全一致的 DTW 语义评分
    const template = state.localTemplates?.words?.[word];
    if (!template) return null;
    // 核心手部入画检查：该词核心语义要求的手部组（focus 中的 hand/hand_shape）若在查询中
    // 关键点缺失（未入画/检测失败），会被 mask 全 0 当"距离 0 = 做对"→ 乱做也满分。
    // 前置拦截：核心手部组有效率过低 → 直接低分 + 明确提示（不进入评分核心）。
    const HAND_KEYS = { left_hand: 'left_hand_landmarks', right_hand: 'right_hand_landmarks',
      left_hand_shape: 'left_hand_landmarks', right_hand_shape: 'right_hand_landmarks' };
    const focusGroups = (template.profile && template.profile.focus_groups) || [];
    const requiredHands = focusGroups.filter(g => HAND_KEYS[g]);
    if (requiredHands.length && rows.length >= 3) {
      const handOk = requiredHands.some(g => {
        const key = HAND_KEYS[g];
        const valid = rows.filter(r => Array.isArray(r[key]) && r[key].length >= 5).length;
        return valid / rows.length > 0.5;
      });
      if (!handOk) {
        return {
          request_id: `local_core_hand_missing_${Date.now()}`,
          score: 0,
          prototype_score: 0,
          score_valid: false,
          level: 'web_core_local_hand_missing',
          feedback: [{
            type: 'core',
            message: scoreText(
              `「${word}」的核心手部动作未被摄像头捕捉到（手部未入画/被遮挡），请让双手完整入画后重新录制。`,
              `The key hand motion for "${word}" was not captured (hand out of frame or occluded); keep both hands fully visible and record again.`
            ),
          }],
          diagnostics: {
            scoring_mode: 'web_holistic_core_local',
            word,
            hand_missing: true,
            required_hand_groups: requiredHands,
            frame_count: totalFrames,
            local_score_ms: 0,
          },
        };
      }
    }
    const t0 = performance.now();
    let result;
    try {
      const stageInfo = stageInfoForWord(word);
      const stageGate = stageGateForWord(word);
      // 注：② 判别器压分暂不启用（JS/Python dtwAlign 特征口径未完全对齐，避免误伤正样本）；
      // G1 硬门（时长门/cov/dist/flower guard）已覆盖缺阶段/截断/乱做场景。
      result = globalThis.ScorerCore.scoreQuery(template, rows, fps, totalFrames, {
        stageCount: stageInfo.stageCount,
        stageGate, // G1 校准阈值（cov=0.15 / 时长门 0.6 / cap=60）
      });
      result.stage_labels = stageInfo.labels;
      result.stage_advice = buildStageAdvice(word, result);
      result.group_advice = buildGroupAdvice(result, word);
    } catch (error) {
      console.warn('[scoring] local core score failed:', error);
      return null;
    }
    const elapsedMs = performance.now() - t0;
    // ---- G1 语义阶段完整性门控反馈：缺核心语义阶段 → 明确提示 ----
    // 由 stage_missing（布尔数组）+ contracts ordered_sequence 的 label 组装；
    // 提示文案指出缺了哪个核心语义阶段，帮助用户理解为何被硬性压分。
    const feedback = [{ type: 'core', message: scoreText('浏览器评分核心（与后端一致）', 'Browser scoring core (matches backend)') }];
    if (Array.isArray(result.stage_missing)) {
      const labels = stageInfo.labels || [];
      const missingStages = [];
      result.stage_missing.forEach((isMissing, k) => {
        if (isMissing && labels[k]) {
          missingStages.push(isInteractiveEnglish() ? labels[k].label_en : labels[k].label_zh);
        }
      });
      if (missingStages.length) {
        const joined = missingStages.join('、');
        feedback.push({
          type: 'stage_gate',
          message: scoreText(
            `缺少核心语义阶段：「${joined}」。动作流程不完整，请完整做出「${joined}」后重新录制。`,
            `Missing core semantic stage(s): "${joined}". The motion sequence is incomplete — perform "${joined}" completely and record again.`
          ),
        });
      }
    }
    return {
      request_id: `local_core_${Date.now()}`,
      score: Number.isFinite(result.prototype_score) ? result.prototype_score : 0,
      prototype_score: result.prototype_score,
      score_valid: Number.isFinite(result.prototype_score),
      level: 'web_core_local',
      feedback,
      diagnostics: {
        scoring_mode: 'web_holistic_core_local',
        word,
        frame_count: totalFrames,
        landmark_rows: rows.length,
        dtw_distance: result.dtw_distance,
        normalized_distance: result.normalized_distance,
        standard_length: result.standard_length,
        query_length: result.query_length,
        score_scale: result.score_scale,
        trim_tolerance: result.trim_tolerance,
        alignment_policy: result.alignment_policy,
        sequence_penalty: result.sequence_penalty,
        stage_count: result.stage_count,
        stage_scores: result.stage_scores,
        stage_distances: result.stage_distances,
        stage_ratios: result.stage_ratios,
        stage_weak: result.stage_weak,
        stage_coverage: result.stage_coverage,
        stage_missing: result.stage_missing,
        stage_gate: result.stage_gate,
        stage_gate_reasons: result.stage_gate_reasons,
        stage_advice: result.stage_advice,
        group_scores: result.group_scores,
        group_weak: result.group_weak,
        group_mean: result.group_mean,
        group_composite_score: result.group_composite_score,
        group_advice: result.group_advice,
        local_score_ms: elapsedMs
      }
    };
  }

  function localPreviewScore(reason) {
    const sizes = state.frames.map(frame => frame.image_base64.length);
    const meanSize = sizes.length ? sizes.reduce((sum, value) => sum + value, 0) / sizes.length : 0;
    const variation = sizes.length >= 2 && meanSize > 0
      ? sizes.slice(1).reduce((sum, value, idx) => sum + Math.abs(value - sizes[idx]), 0) / (sizes.length - 1) / meanSize
      : 0;
    const sampleCount = availableSampleCount();
    const handRatio = landmarkPresenceRatio(state.landmarkRows, ['left_hand_landmarks', 'right_hand_landmarks']);
    const poseRatio = landmarkPresenceRatio(state.landmarkRows, ['pose_landmarks']);
    const durationMs = state.captureDurationMs || Math.max(0, Date.now() - state.recordStartedAt);
    const coverage = Math.min(1, sampleCount / 12);
    const durationScore = Math.min(1, Math.max(0, durationMs / 3500));
    const payloadScore = Math.min(1, meanSize / 24000);
    const variationScore = Math.min(1, variation * 12);
    const landmarkScore = state.landmarkRows.length
      ? (28 * Math.max(handRatio, (handRatio + poseRatio) / 2) + 14 * poseRatio)
      : 0;
    const score = Math.round(Math.max(0, Math.min(100, 25 + 32 * coverage + 20 * durationScore + 13 * payloadScore + 10 * variationScore + landmarkScore)));
    return {
      request_id: `local_${Date.now()}`,
      score,
      score_valid: sampleCount >= 3,
      level: 'browser_local_fallback',
      feedback: [{ type: 'fallback', message: reason || scoreText('本地预览评分', 'Local preview scoring') }],
      diagnostics: {
        scoring_mode: 'browser_local_fallback',
        frame_count: sampleCount,
        landmark_rows: state.landmarkRows.length,
        duration_ms: durationMs,
        browser_holistic: state.browserHolisticStats
      }
    };
  }

  /* ========== 摄像头镜像 / 惯用手：landmark 水平镜像 ==========
   * 前置摄像头镜像显示 + 用户惯用手不同 → 实际手势可能整体左右翻转。
   * 打分期对原序列与镜像序列各打一次分，取分数高者（见 submitFrames）。
   * 镜像 = x 翻转（归一化坐标 1-x）+ 左右对称点交换（pose 肩/髋/肘/腕对、face core 对）+ 左右手整体交换。
   */
  const POSE_MIRROR_PAIRS = [[11, 12], [13, 14], [15, 16], [17, 18], [19, 20], [21, 22], [23, 24], [25, 26], [27, 28], [29, 30], [31, 32]];
  const FACE_CORE_MIRROR_PAIRS = [[0, 4], [1, 5], [2, 6], [3, 7], [8, 9], [10, 11]];
  const FACE_CORE_IDS_MIRROR = [33, 133, 159, 145, 362, 263, 386, 374, 61, 291, 13, 14];

  /** 水平翻转点列表（x → 1-x）。兼容 dict {x,y,z} 与数组 [x,y,z,vis,pres] 两种 landmark 格式 */
  function mirrorFlipPoints(pts) {
    return (pts || []).map(p => {
      if (!p) return { x: 1, y: 0, z: 0 };
      const px = Array.isArray(p) ? p[0] : p.x;
      const py = Array.isArray(p) ? p[1] : p.y;
      const pz = Array.isArray(p) ? p[2] : p.z;
      return {
        x: 1 - (Number(px) || 0),
        y: Number(py) || 0,
        z: Number(pz) || 0,
      };
    });
  }
  /** 按左右对称配对交换点位置 */
  function mirrorSwapPoints(pts, pairs) {
    const out = (pts || []).slice();
    (pairs || []).forEach(([a, b]) => {
      if (out[a] && out[b]) { const t = out[a]; out[a] = out[b]; out[b] = t; }
    });
    return out;
  }
  /** face 镜像：统一输出 sparse_core_12（已翻转 + 配对交换） */
  function mirrorFaceCore(row) {
    const f468 = row.face_landmarks;
    if (row.face_core_landmarks && row.face_core_landmarks.length >= 12) {
      return mirrorSwapPoints(mirrorFlipPoints(row.face_core_landmarks), FACE_CORE_MIRROR_PAIRS);
    }
    if (f468 && f468.length === 12) {
      return mirrorSwapPoints(mirrorFlipPoints(f468), FACE_CORE_MIRROR_PAIRS);
    }
    if (f468 && f468.length > 12) {
      const flipped = mirrorFlipPoints(f468);
      const core = FACE_CORE_IDS_MIRROR.map(i => flipped[i] || { x: 0, y: 0, z: 0 });
      return mirrorSwapPoints(core, FACE_CORE_MIRROR_PAIRS);
    }
    return null;
  }
  /** 整行 landmark 镜像：x 翻转 + pose/face 对称交换 + 左右手互换 */
  function mirrorLandmarkRow(row) {
    const out = {};
    ['timestamp_ms', 'frame_idx'].forEach(k => { if (row[k] !== undefined) out[k] = row[k]; });
    if (row.pose_landmarks && row.pose_landmarks.length) {
      out.pose_landmarks = mirrorSwapPoints(mirrorFlipPoints(row.pose_landmarks), POSE_MIRROR_PAIRS);
    }
    // 左右手：x 翻转后整体互换（惯用手镜像的核心）。
    // 单手（仅一侧有 landmark）时严格互换：空侧保持空，避免镜像后两侧都是同一只手导致特征失真
    const left = mirrorFlipPoints(row.left_hand_landmarks);
    const right = mirrorFlipPoints(row.right_hand_landmarks);
    if (row.left_hand_landmarks || row.right_hand_landmarks) {
      out.left_hand_landmarks = right;
      out.right_hand_landmarks = left;
    }
    const fc = mirrorFaceCore(row);
    if (fc) out.face_core_landmarks = fc;
    return out;
  }
  function mirrorLandmarkRows(rows) {
    return (rows || []).map(mirrorLandmarkRow);
  }

  async function submitFrames() {
    const wordData = currentWordData();
    const plan = state.capturePlan || buildCapturePlan();
    const durationMs = state.captureDurationMs || Math.round(plan.durationSec * 1000);
    const useLandmarks = state.landmarkRows.length >= 3;
    const word = wordData.word;
    const fps = plan.candidateFps || plan.uploadFps || DEFAULT_CAPTURE_FPS;

    // 本地评分优先：模型语义动作打分（主）→ DTW 本地核心（降级）→ 后端（兜底）
    if (useLandmarks) {
      // ★ 主路径：级联模型语义动作打分（CascadeScorer 优先，ModelScorer 兜底）
      const Scorer = (typeof CascadeScorer !== 'undefined') ? CascadeScorer : ModelScorer;
      if (typeof Scorer !== 'undefined') {
        try {
          // 级联模型（CascadeScorer）：overall × conf 门控（conf=目标词叶子激活度，拦截乱作/非目标词）；ModelScorer 兜底：gate:false。
          // 摄像头镜像 / 惯用手：原序列与镜像序列各打一次分，取分数高者。
          const rows = state.landmarkRows;
          const mirrorRows = mirrorLandmarkRows(rows);
          const ms = await Scorer.score(rows, word, fps, { gate: true });
          const msM = mirrorRows.length ? await Scorer.score(mirrorRows, word, fps, { gate: true }) : ms;
          const useMirrorMs = msM.total > ms.total;
          const bestMs = useMirrorMs ? msM : ms;
          // 建议仅基于 v5 语义头（树建议随树模块移除）
          const advice = bestMs.advice;
          // stage 面板双语标签（label_zh/label_en 固定双语，不受当前界面语言影响）
          const stageLabels = bestMs.actions.map(a => ({ label_zh: a.name_zh || a.name, label_en: a.name_en || a.name }));
          // 语义动作彩色 bar（复用"局部语义评分"面板：对象格式 动作名→分）
          const groupScores = {};
          bestMs.actions.forEach(a => { groupScores[a.name] = a.score; });
          // 结构化弱动作建议（interactive 面板"针对性局部指导"展示用，聚焦最差 2 个）
          const weakActions = bestMs.actions.slice().sort((a, b) => a.score - b.score).filter(a => a.score < 85).slice(0, 2);
          const groupAdvice = weakActions.map(a => ({
            group: a.name, group_label: a.name, group_label_zh: a.name_zh, group_label_en: a.name_en, group_score: a.score,
            // 双语字段：渲染端（renderGroupAdvice）按当前 UI 语言显式选择，避免依赖打分时 locale 检测
            related_stage_label: a.name, related_stage_detail: a.detail || '',
            related_stage_label_zh: a.name_zh, related_stage_label_en: a.name_en,
            related_stage_detail_zh: a.detail_zh, related_stage_detail_en: a.detail_en,
          }));
          const modelResult = {
            request_id: `web_model_${Date.now()}`,
            score: bestMs.total,
            // prototype_score 与本地核心（scoring-core）统一为 0-100 制；此前 bestMs.total/100（0-1 制）
            // 导致 renderGroupAdvice/buildGroupAdvice 的 <80 低分判断恒真（0.87<80），高分也误报"总分低"警告
            prototype_score: bestMs.total,
            score_valid: true,
            level: bestMs.model ? `web_cascade_${bestMs.model}` : 'web_model_semantic',
            feedback: [{ type: 'model', message: scoreText(advice.join('；'), advice.join('; ')) }],
            diagnostics: {
              scoring_mode: bestMs.model ? `cascade_${bestMs.model}` : 'web_model_semantic',
              model_ver: bestMs.model || 'v5',
              word,
              frame_count: state.landmarkRows.length,
              model_composite: bestMs.composite,
              model_conf: bestMs.conf,
              model_gate: bestMs.gate,
              // 摄像头镜像/惯用手：是否采用镜像打分（调试用）
              mirror: { ms: useMirrorMs },
              // 回看可用性（数据只存最后一次录制槽位，经 ScoringBridge.getLastReviewData() 读取）
              review_available: !!(state.lastReviewData && state.lastReviewData.frames && state.lastReviewData.frames.length),
              // 语义动作彩色 bar（对象格式，复用"局部语义评分"面板）
              group_scores: groupScores,
              // 兼容阶段面板 + 针对性指导
              stage_scores: bestMs.actions.map(a => a.score),
              stage_labels: stageLabels,
              group_advice: groupAdvice,
            },
            model_score: bestMs,
          };
          setServiceStatus('ready', scoreText('模型语义动作评分完成（纯前端）', 'Model semantic-action scoring complete (frontend-only)'));
          return modelResult;
        } catch (error) {
          console.warn('[scoring] model score unavailable, fallback to core:', error);
        }
      }
      // 降级：DTW 本地核心（模型不可用时）
      try {
        // 模板 + 语义阶段数据（ordered_sequence 指导文案）并行加载
        await Promise.all([
          loadLocalTemplates(), loadLocalStages(),
          loadLocalStageGate().catch(() => null),
          loadLocalDiscriminators().catch(() => null),
        ]);
        const localResult = localCoreScore(word, state.landmarkRows, fps, state.landmarkRows.length);
        if (localResult) {
          setServiceStatus('ready', scoreText('浏览器评分核心完成（无需后端）', 'Browser scoring core complete (no backend needed)'));
          return localResult;
        }
      } catch (error) {
        console.warn('[scoring] local core unavailable, falling back to backend:', error);
      }
    }

    const payload = {
      template_id: templateIdForWord(word),
      input_type: useLandmarks ? 'landmark_rows' : 'frame_slices',
      fps,
      duration_ms: durationMs,
      frames: useLandmarks ? [] : state.frames,
      landmark_rows: useLandmarks ? state.landmarkRows : [],
      client_meta: {
        source: 'apps/web/challenge',
        word,
        model: wordData.model || word,
        capture_plan: plan,
        capture_transport: useLandmarks ? 'web_holistic_landmarks' : 'jpeg_frame_slices',
        browser_holistic: state.browserHolisticStats,
        page: window.location.href
      }
    };

    try {
      const response = await fetch(apiUrl('/api/scoring/score'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result = await response.json();
      setServiceStatus(result.diagnostics?.scoring_mode?.includes('holistic') ? 'ready' : 'online', serviceTextFromResult(result));
      return result;
    } catch (error) {
      setServiceStatus('offline', scoreText('评分服务未连接，已使用本地预览评分', 'Scoring service is offline; local preview scoring was used'));
      return localPreviewScore(scoreText(`评分服务未连接：${error.message}`, `Scoring service is offline: ${error.message}`));
    }
  }

  function serviceTextFromResult(result) {
    const mode = result.diagnostics?.scoring_mode || result.level || '';
    if (mode === 'web_holistic_core_local') return scoreText('浏览器评分核心完成（与后端一致）', 'Browser scoring core complete (matches backend)');
    if (mode === 'web_holistic_template_similarity') return scoreText('浏览器 Holistic 模板评分完成', 'Browser Holistic template scoring complete');
    if (mode === 'web_holistic_capture_quality') return scoreText('浏览器 Holistic 捕获质量评分完成', 'Browser Holistic capture-quality scoring complete');
    if (mode === 'holistic_template_similarity') return scoreText('Holistic 模板评分完成', 'Holistic template scoring complete');
    if (mode === 'holistic_capture_quality') return scoreText('Holistic 捕获质量评分完成', 'Holistic capture-quality scoring complete');
    if (mode.includes('fallback')) return scoreText('本地预览评分完成', 'Local preview scoring complete');
    return scoreText('评分完成', 'Scoring complete');
  }

  function primaryResultFeedback(result) {
    const feedback = Array.isArray(result.feedback) ? result.feedback : [];
    const primary = feedback.find(item => item && item.message);
    return primary ? primary.message : serviceTextFromResult(result);
  }

  function resultScoreValue(result) {
    const score = Number(result?.score);
    return Number.isFinite(score) ? score : 0;
  }

  function resultMetrics(result) {
    return result?.diagnostics?.holistic_metrics
      || result?.diagnostics?.browser_holistic
      || {};
  }

  function resultCapturePlan(result) {
    return result?.diagnostics?.client_meta?.capture_plan
      || result?.diagnostics?.browser_holistic?.capture_plan
      || state.capturePlan
      || {};
  }

  function needsPracticeAdvice(result) {
    return result?.score_valid === false || resultScoreValue(result) < 80;
  }

  function buildPracticeAdvice(result) {
    if (!result || !needsPracticeAdvice(result)) return '';
    const metrics = resultMetrics(result);
    const plan = resultCapturePlan(result);
    const frameCount = Number(resultFrameCount(result));
    const minFrames = Number(plan.minFrames || 0);
    const left = Number(metrics.left_hand_presence_ratio);
    const right = Number(metrics.right_hand_presence_ratio);
    const hand = Number(metrics.hand_presence_ratio);
    const pose = Number(metrics.pose_presence_ratio);
    const motion = Number(metrics.motion_energy_mean);
    const suggestions = [];

    if (Number.isFinite(frameCount) && minFrames && frameCount < minFrames) {
      suggestions.push(scoreText(`采样帧数偏少，建议至少 ${minFrames} 帧后再评分`, `Too few frames; use at least ${minFrames} frames before scoring`));
    }
    if (result.score_valid === false) {
      suggestions.push(scoreText('请重采一次，确保动作从开始到结束都被完整录到', 'Recapture and make sure the full motion from start to finish is visible'));
    }
    if (Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) >= 0.25) {
      if (left < right) {
        suggestions.push(scoreText('注意左手手势，手指弯曲和手腕角度尽量贴近示范', 'Adjust the left-hand shape, finger bends, and wrist angle toward the guidance'));
      } else {
        suggestions.push(scoreText('注意右手手势，参考示范调整手形和手腕角度', 'Adjust the right-hand shape and wrist angle toward the guidance'));
      }
    }
    if (Number.isFinite(hand) && hand < 0.45) {
      suggestions.push(scoreText('双手尽量完整入画，靠近摄像头并避免互相遮挡', 'Keep both hands fully in frame, close enough to the camera, and avoid occlusion'));
    }
    if (Number.isFinite(pose) && pose < 0.35) {
      suggestions.push(scoreText('注意身体姿势，保持上半身、肩膀和手臂都在画面中', 'Keep your upper body, shoulders, and arms in frame'));
    }
    if (Number.isFinite(motion) && motion < 1.5) {
      suggestions.push(scoreText('动作幅度略小，起止过程可以更清楚一些', 'The motion range is small; make the start and finish clearer'));
    }
    if (!suggestions.length) {
      return null; // 无质量建议时不生成兜底文案，避免抢占语义建议
    }
    return scoreText(`建议：${suggestions.slice(0, 2).join('；')}。`, `Suggestion: ${suggestions.slice(0, 2).join('; ')}.`);
  }

  function resultFeedback(result) {
    const practiceAdvice = buildPracticeAdvice(result);
    return practiceAdvice || primaryResultFeedback(result);
  }

  function scoringModeLabel(mode) {
    const labels = isInteractiveEnglish() ? {
      web_holistic_core_local: 'Browser scoring core (local)',
      web_holistic_template_similarity: 'Browser Holistic template similarity',
      web_holistic_capture_quality: 'Browser Holistic capture quality',
      holistic_template_similarity: 'Holistic template similarity',
      holistic_capture_quality: 'Holistic capture quality',
      browser_frame_fallback: 'Browser-frame preview',
      browser_local_fallback: 'Local preview'
    } : {
      web_holistic_core_local: '浏览器评分核心（本地）',
      web_holistic_template_similarity: '浏览器 Holistic 模板相似度',
      web_holistic_capture_quality: '浏览器 Holistic 捕获质量',
      holistic_template_similarity: 'Holistic 模板相似度',
      holistic_capture_quality: 'Holistic 捕获质量',
      browser_frame_fallback: '浏览器帧预览',
      browser_local_fallback: '本地预览'
    };
    return labels[mode] || mode || '--';
  }

  function resultFrameCount(result) {
    return result?.diagnostics?.frame_count
      ?? result?.diagnostics?.holistic_metrics?.samples
      ?? state.landmarkRows.length
      ?? state.frames.length
      ?? '--';
  }

  function resultWorkerTime(result) {
    const seconds = result?.diagnostics?.worker_response?.holistic_eval_sec
      ?? result?.diagnostics?.worker_response?.request_total_sec;
    return seconds === undefined || seconds === null ? '--' : `${formatNumber(seconds, 3)}s`;
  }

  function buildResultAdvice(result) {
    if (!result) return '--';
    const mode = result.diagnostics?.scoring_mode || result.level || '';
    // 语义建议优先（各核心语义局部打分的针对性指导）
    if (mode === 'web_holistic_core_local') {
      const groupAdvice = (result.diagnostics?.group_advice || []).map(a => `• ${a.suggestion}`).join('\n');
      if (groupAdvice) {
        return `${scoreText('针对性建议（按核心语义打分）：', 'Targeted advice (by semantic part score):')}\n${groupAdvice}`;
      }
    }
    // 质量建议（帧数/手部可见性/动作幅度）作为补充
    const practiceAdvice = buildPracticeAdvice(result);
    if (practiceAdvice) return practiceAdvice;
    if (mode === 'web_holistic_core_local') {
      return ''; // 无低分建议时不再显示兜底文案
    }
    if (mode === 'web_holistic_template_similarity') {
      return scoreText(
        '已在浏览器本机提取 Holistic 关键点，只上传关键点到服务器模板评分。',
        'Browser Holistic landmarks were compared with the server template.'
      );
    }
    if (mode === 'web_holistic_capture_quality') {
      const hand = Number(metrics.hand_presence_ratio || 0);
      const pose = Number(metrics.pose_presence_ratio || 0);
      if (hand < 0.35) return scoreText(`手部覆盖偏低（${formatNumber(hand, 2)}），请让关键手部靠近摄像头并完整入画后重采。`, `Hand coverage is low (${formatNumber(hand, 2)}); move the key hand closer and keep it fully in frame.`);
      if (pose < 0.35) return scoreText(`人体姿态覆盖偏低（${formatNumber(pose, 2)}），请保持上半身和双手都在画面中。`, `Pose coverage is low (${formatNumber(pose, 2)}); keep your upper body and both hands in frame.`);
      return scoreText('浏览器已识别到可用关键点；继续关注手形、方向、动作起止和节奏。', 'Browser landmarks were detected; keep focusing on hand shape, direction, start/end points, and timing.');
    }
    if (mode === 'holistic_template_similarity') {
      return scoreText('已使用服务器模板做原型相似度评分。', 'The server template was used for prototype similarity scoring.');
    }
    if (mode === 'holistic_capture_quality') {
      const hand = Number(metrics.hand_presence_ratio || 0);
      const pose = Number(metrics.pose_presence_ratio || 0);
      if (hand < 0.35) return scoreText(`手部覆盖偏低（${formatNumber(hand, 2)}），请让关键手部靠近摄像头并完整入画后重采。`, `Hand coverage is low (${formatNumber(hand, 2)}); move the key hand closer and keep it fully in frame.`);
      if (pose < 0.35) return scoreText(`人体姿态覆盖偏低（${formatNumber(pose, 2)}），请保持上半身和双手都在画面中。`, `Pose coverage is low (${formatNumber(pose, 2)}); keep your upper body and both hands in frame.`);
      return scoreText('Holistic 已识别到可用关键点；继续关注手形、方向、动作起止和节奏。', 'Holistic landmarks were detected; keep focusing on hand shape, direction, start/end points, and timing.');
    }
    if (mode.includes('fallback')) {
      return scoreText('当前未使用 Holistic worker，仅按帧数、时长和画面变化给出流程预览分；正式评分需连接 HTTPS 评分 API 并启用 worker。', 'Holistic worker was not used; this is a process preview score based on frame count, duration, and visual change. Formal scoring requires an HTTPS scoring API and worker.');
    }
    return primaryResultFeedback(result);
  }

  function renderScoreDetails(result) {
    const box = uiElement('scoring-result-details');
    if (!box) return;
    // 互动学习模式：结果面板只展示 分数 + 针对性建议 + 局部语义评分，隐藏诊断详情
    if (state.uiMode === 'interactive') {
      box.hidden = true;
      return;
    }
    if (!result) {
      box.hidden = true;
      return;
    }
    const mode = result.diagnostics?.scoring_mode || result.level || '';
    const modeEl = uiElement('scoring-result-mode');
    const framesEl = uiElement('scoring-result-frames');
    const workerEl = uiElement('scoring-result-worker');
    const requestEl = uiElement('scoring-result-request');
    const adviceEl = uiElement('scoring-result-advice');
    if (modeEl) modeEl.textContent = scoringModeLabel(mode);
    if (framesEl) framesEl.textContent = String(resultFrameCount(result));
    if (workerEl) workerEl.textContent = resultWorkerTime(result);
    if (requestEl) requestEl.textContent = result.request_id || '--';
    if (adviceEl) {
      // 互动学习模式：建议由专门的"针对性局部指导"面板展示，详情区不重复
      adviceEl.textContent = state.uiMode === 'interactive' ? '' : buildResultAdvice(result);
    }
    box.hidden = false;
  }

  async function scoreChallengeWithApi() {
    if (state.scoringBusy) return;
    const wordData = currentWordData();
    if (!currentWordScoringReady()) {
      show(scoreText(`「${wordData.word}」评分模板待上线，暂不能评分`, `The scoring template for “${wordData.word}” is not available yet.`));
      return;
    }
    if (!AppState.isRecording && availableSampleCount() === 0) {
      show(scoreText('请先点击「开始」录制手语', 'Click “Start camera” to record the sign first'));
      return;
    }
    stopUiTimer();
    AppState.isRecording = false;
    state.scoringBusy = true;
    stopCameraStream();

    const startBtn = uiElement('btn-start-record');
    if (startBtn) {
      startBtn.innerHTML = `<span class="ctrl-icon">🎥</span><span>${scoreText('开始', 'Start camera')}</span>`;
      startBtn.classList.remove('recording');
    }
    const scoreBtn = uiElement('btn-score');
    if (scoreBtn) scoreBtn.disabled = true;
    startScoringWaitStatus();

    renderCameraStatus(scoreText('正在评分...', 'Scoring...'), scoreText('等待服务器返回评分结果', 'Waiting for the scoring result'), scoreText('请稍候，正在分析采集帧', 'Please wait while the captured frames are analyzed'), state.captureStillUrl, 'var(--accent-cyan)');

    if (availableSampleCount() < 3) {
      finishChallengeScore(localPreviewScore(scoreText('采集帧不足，请重新采集更完整动作。', 'Not enough captured frames; please record the complete motion again.')));
      return;
    }

    const result = await submitFrames();
    finishChallengeScore(result);
  }

  async function attachModelScore(result, word, rows, fps) {
    // 附加轻量模型语义动作分（ModelScorer 未就绪/失败时静默忽略，不影响主流程）
    if (typeof ModelScorer === 'undefined') return result;
    try {
      const ms = await ModelScorer.score(rows, word, fps);
      result.model_score = ms;
      if (Array.isArray(ms.advice) && ms.advice.length) {
        result.feedback = Array.isArray(result.feedback) ? result.feedback : [];
        result.feedback.push({ type: 'model', message: scoreText(ms.advice.join('；'), ms.advice.join('; ')) });
      }
      if (ms.diagnosis) {
        result.feedback.push({ type: 'model_diagnosis', message: scoreText(ms.diagnosis, ms.diagnosis) });
      }
    } catch (error) {
      console.warn('[scoring] model score unavailable:', error);
    }
    return result;
  }

  function renderModelScoreBlock(result) {
    const ms = result && result.model_score;
    const host = document.querySelector('#challenge-result');
    if (!ms || !host) return;
    let block = host.querySelector('.model-score-block');
    if (!block) {
      block = document.createElement('div');
      block.className = 'model-score-block';
      block.style.cssText = 'margin-top:12px;padding:10px 12px;border:1px solid var(--accent-cyan,#22d3ee);border-radius:8px;background:rgba(34,211,238,0.06);';
      host.appendChild(block);
    }
    const en = window.AppState?.locale === 'en';
    const actionRows = (ms.actions || []).map(a => {
      const color = a.score >= 80 ? '#4ade80' : a.score >= 60 ? '#facc15' : '#f87171';
      return `<div style="display:flex;justify-content:space-between;margin-top:4px;font-size:13px;">
        <span>${a.name}</span><span style="color:${color};font-weight:600;">${a.score}</span></div>`;
    }).join('');
    block.innerHTML = `<div style="font-weight:700;font-size:14px;margin-bottom:6px;">
      🤖 ${en ? 'Model semantic-action score (v5)' : '模型语义动作评分（v5）'}：
      <span style="font-size:20px;color:var(--accent-cyan,#22d3ee);">${ms.total}</span><small>/100</small>
      <span style="margin-left:8px;color:#94a3b8;font-size:12px;">${en ? 'composite' : '动作综合度'} ${Math.round(ms.composite * 100)}%</span>
    </div>${actionRows}${ms.diagnosis ? `<div style="margin-top:6px;color:#fbbf24;font-size:13px;">${ms.diagnosis}</div>` : ''}`;
  }

  function finishChallengeScore(result) {
    const elapsedMs = state.scoringStartedAt ? performance.now() - state.scoringStartedAt : 0;
    stopScoringWaitStatus(scoreText(`评分完成：${formatSeconds(elapsedMs)}`, `Scoring complete: ${formatSeconds(elapsedMs)}`));
    state.scoringBusy = false;
    const score = Number.isFinite(Number(result.score)) ? Math.round(Number(result.score)) : 0;
    AppState.challengeScore = score;
    renderScoreDetails(result);
    // 模型语义动作分已作为主评分（interactive 面板彩色 bar + 指导展示），不再单独渲染模型小框
    if (state.uiMode === 'interactive') {
      const active = uiElement('challenge-active');
      if (active) active.style.display = 'none';
      if (typeof state.onResult === 'function') state.onResult(result);
      return;
    }
    const active = uiElement('challenge-active');
    if (active) active.style.display = 'none';

    if (score >= 80 && result.score_valid !== false) {
      showReward(score);
    } else {
      showResult(score);
      const resultMsg = uiElement('result-message');
      if (resultMsg) resultMsg.textContent = resultFeedback(result);
    }
  }

  async function collectSample(word, label) {
    // 收集正/负样本：把本次录制的 landmarkRows 上传到本地收集服务（127.0.0.1:8200）
    const rows = state.landmarkRows || [];
    if (rows.length < 3) {
      return { ok: false, error: 'landmark_rows_too_few' };
    }
    const payload = {
      word,
      label, // 'pos' | 'neg'
      landmark_rows: rows,
      fps: state.capturePlan?.candidateFps || state.capturePlan?.uploadFps || 25,
      total_frames: rows.length,
      captured_at: new Date().toISOString(),
      meta: {
        score: AppState.challengeScore ?? null,
        browser_holistic: state.browserHolisticStats ?? null,
      },
    };
    try {
      const response = await fetch(COLLECT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      return data.ok
        ? { ok: true, sample_id: data.sample_id }
        : { ok: false, error: data.error || 'collect_failed' };
    } catch (error) {
      return { ok: false, error: String(error.message || error) };
    }
  }

  window.ScoringBridge = {
    startChallengeRecording,
    ensureCamera,
    scoreChallengeWithApi,
    resetForChallenge,
    mountInteractive,
    unmountInteractive,
    stopAll,
    checkHealth,
    saveApiBaseFromInput,
    preloadBrowserHolistic,
    retryBrowserHolistic,
    updateCaptureHint,
    collectSample,
    /** 最后一次录制的回看数据（frames + landmarkRows）；新录制开始即清空 */
    getLastReviewData: () => state.lastReviewData
  };

  document.addEventListener('DOMContentLoaded', () => {
    updateApiInput();
    ['scoring-duration-sec', 'scoring-capture-fps', 'scoring-frame-width'].forEach(id => {
      const input = uiElement(id);
      if (input) input.addEventListener('input', () => updateCaptureHint());
    });
    updateCaptureHint();
    syncWebHolisticStatus();
    preloadBrowserHolistic();
    checkHealth();
  });

  window.addEventListener('pageshow', () => {
    syncWebHolisticStatus();
    preloadBrowserHolistic();
  });
})();
