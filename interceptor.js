// interceptor.js — выполняется в контексте страницы (world: "MAIN")
(() => {
  const IS_BROWSER = typeof window !== 'undefined' && typeof document !== 'undefined';

  // 1. Подавление скриптов DoubleClick/AdWords, нарушающих Content Security Policy (CSP)
  // страницы AI Studio и засоряющих консоль красными ошибками.
  if (IS_BROWSER && typeof HTMLScriptElement !== 'undefined') {
  try {
    const isBlockedAdUrl = (url) => {
      if (typeof url !== 'string') return false;
      return (
        url.includes('googleads.g.doubleclick.net') ||
        url.includes('ad.doubleclick.net') ||
        url.includes('googletagmanager.com/gtag/js?id=AW-') ||
        url.includes('AW-704493486')
      );
    };

    // Перехват прямой установки script.src
    const originalSrcDesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');
    if (originalSrcDesc && originalSrcDesc.set) {
      const originalSet = originalSrcDesc.set;
      Object.defineProperty(HTMLScriptElement.prototype, 'src', {
        set: function (value) {
          if (isBlockedAdUrl(value)) {
            return;
          }
          return originalSet.call(this, value);
        },
        get: originalSrcDesc.get,
        configurable: true,
        enumerable: true
      });
    }

    // Перехват script.setAttribute('src', ...)
    const originalSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      if (this instanceof HTMLScriptElement && String(name).toLowerCase() === 'src') {
        if (isBlockedAdUrl(value)) {
          return;
        }
      }
      return originalSetAttribute.call(this, name, value);
    };

    // Фильтрация dataLayer для предотвращения регистрации AW-тегов в GTM
    const filterAwArgs = (args) => {
      if (!args || !args.length) return false;
      for (let i = 0; i < args.length; i++) {
        const item = args[i];
        if (typeof item === 'string' && item.startsWith('AW-')) return true;
      }
      return false;
    };

    const wrapDataLayer = (arr) => {
      if (!arr || arr.__ais_wrapped) return arr;
      const origPush = arr.push.bind(arr);
      arr.push = function (...items) {
        const filtered = items.filter(item => {
          if (item && item.length) return !filterAwArgs(item);
          return true;
        });
        if (filtered.length === 0) return arr.length;
        return origPush(...filtered);
      };
      arr.__ais_wrapped = true;
      return arr;
    };

    if (Array.isArray(window.dataLayer)) {
      wrapDataLayer(window.dataLayer);
    }

    let dl = window.dataLayer;
    Object.defineProperty(window, 'dataLayer', {
      configurable: true,
      enumerable: true,
      get: () => dl,
      set: (val) => {
        dl = Array.isArray(val) ? wrapDataLayer(val) : val;
      }
    });
  } catch (_) {
    // Безопасный перехват без влияния на основной интерфейс
  }
  }

  // 2. Отслеживание RPC и REST вызовов генерации AI Studio (XHR + Fetch)
  // Страница шлёт телеметрию на /_/MakerSuite/jserror?...GenerateContent...,
  // поэтому одной подстроки недостаточно: отчёты об ошибках исключаются, а имя
  // метода матчится как сегмент пути (gRPC: .../GenerativeService/GenerateContent,
  // REST: .../models/<model>:generateContent).
  const isGenerationUrl = (url) => {
    if (typeof url !== 'string' || !url) return false;
    if (url.includes('/jserror')) return false;
    return (
      /\/[A-Za-z]*[Gg]enerateContent(?:[?#]|$)/.test(url) ||
      /:(stream)?[Gg]enerateContent(?:[?#]|$)/.test(url)
    );
  };

  const apiModelFromUrl = (url) => {
    if (typeof url !== 'string') return '';
    const match = url.match(/models\/([^:/?]+)/);
    return match ? match[1] : '';
  };

  // Признаки суточной и минутной квоты. Детали grpc-web-status-details-bin
  // (protobuf) содержат имена метрик и квот как UTF-8 подстроки, поэтому
  // декодированных деталей достаточно для классификации без полного разбора.
  const DAILY_QUOTA_MARKERS = [
    'PerDay',
    'per_day',
    'per_model_per_user',
    'search_request_free',
    'free_tier_requests'
  ];
  const MINUTE_QUOTA_MARKERS = ['PerMinute', 'per_minute', 'requests_per_minute', 'tokens_per_minute'];

  const decodeDetailsBin = (detailsBin) => {
    if (typeof detailsBin !== 'string' || !detailsBin) return '';
    try {
      return new TextDecoder('utf-8').decode(decodeBase64Bytes(detailsBin));
    } catch (_) {
      return '';
    }
  };

  const firstMarker = (haystack, markers) => markers.find((marker) => haystack.includes(marker)) || '';

  const parseExposedHeaderNames = (rawHeaders) => {
    const names = new Set();
    if (typeof rawHeaders !== 'string' || !rawHeaders) return names;
    const lines = rawHeaders.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const colon = lines[i].indexOf(':');
      if (colon > 0) {
        names.add(lines[i].slice(0, colon).trim().toLowerCase());
      }
    }
    return names;
  };

  // Разбор причины отказа лимита. Суточный лимит AI Studio приходит gRPC-кодом 8
  // (RESOURCE_EXHAUSTED) при HTTP 200, поэтому полагаться на status недостаточно.
  // Минутный лимит имеет приоритет при одновременном присутствии обоих маркеров:
  // ошибочно запомненный суточный блок жил бы сутки, а точный resetAt всё равно
  // придёт в тосте AI Studio.
  const classifyRpcLimitError = ({
    status = 0,
    grpcStatus = '',
    grpcMessage = '',
    detailsBin = '',
    bodyText = ''
  } = {}) => {
    const grpcCode = String(grpcStatus == null ? '' : grpcStatus).trim();
    const haystack = [grpcMessage, decodeDetailsBin(detailsBin), bodyText]
      .filter(Boolean)
      .join('\n');

    const dailyMarker = firstMarker(haystack, DAILY_QUOTA_MARKERS);
    const minuteMarker = firstMarker(haystack, MINUTE_QUOTA_MARKERS);

    if (minuteMarker) return { kind: 'minute', metric: minuteMarker };
    if (dailyMarker) return { kind: 'daily', metric: dailyMarker };
    if (Number(status) === 429) return { kind: 'minute', metric: '' };
    if (grpcCode === '8' || haystack.includes('RESOURCE_EXHAUSTED')) {
      return { kind: 'rate_limit_unknown', metric: '' };
    }
    return { kind: 'ok', metric: '' };
  };

  const isPromptStateUrl = (url) =>
    typeof url === 'string' &&
    (url.includes('ResolveDriveResource') ||
      url.includes('UpdatePrompt') ||
      url.includes('CreatePrompt'));

  const isDriveFileMetaUrl = (url) =>
    typeof url === 'string' &&
    url.includes('content.googleapis.com/drive/v3/files/') &&
    !url.includes('alt=media') &&
    !url.includes('/export');

  const dispatchWindowEvent = (type, detail, customDispatch) => {
    if (typeof customDispatch === 'function') {
      customDispatch(type, detail);
      return;
    }
    if (IS_BROWSER && typeof CustomEvent === 'function') {
      window.dispatchEvent(
        detail === undefined ? new CustomEvent(type) : new CustomEvent(type, { detail })
      );
    }
  };

  let networkUpdateTimer = null;
  const scheduleNetworkUpdate = (url) => {
    if (!IS_BROWSER || networkUpdateTimer !== null) return;
    networkUpdateTimer = setTimeout(() => {
      networkUpdateTimer = null;
      window.dispatchEvent(
        new CustomEvent('ais-tk:network-update', {
          detail: { url }
        })
      );
    }, 300);
  };

  const notifyRpcResult = (url, result = {}, customDispatch = null) => {
    const status = Number(result.status) || 0;
    try {
      if (isGenerationUrl(url) || (status === 429 && typeof url === 'string' && url.includes('alkalimakersuite'))) {
        const limit = classifyRpcLimitError(result);
        dispatchWindowEvent(
          'ais-tk:generation-event',
          {
            url,
            status,
            grpcStatus: result.grpcStatus || '',
            rateLimitKind: limit.kind,
            rateLimitMetric: limit.metric,
            apiModel: result.apiModel || apiModelFromUrl(url),
            timestamp: Date.now()
          },
          customDispatch
        );
      }
      if (isPromptStateUrl(url)) {
        scheduleNetworkUpdate(url);
      }
    } catch (_) {
      // Игнорируем ошибки диспетчеризации
    }
  };

  // Хранилище декодированных состояний чата: валидируем схему сразу при перехвате,
  // чтобы короткие ack-ответы UpdatePrompt никогда не вытесняли рабочий снимок
  // ResolveDriveResource и чтобы не вызывать JSON.parse повторно на каждый запрос.
  const promptBodies = [];
  const promptStateById = new Map();
  const PROMPT_BODY_MAX = 12 * 1024 * 1024;
  let lastResolveRequest = null;
  let staleAfterUpdate = false;
  let unparsedPromptResponses = 0;

  // OAuth-токен Drive: страница получает его сама через GenerateAccessToken
  // и использует для запросов к content.googleapis.com. Перехватываем ответ
  // (тело — JSON-массив, где [0] и есть Bearer-токен), чтобы читать вложения.
  let driveToken = '';
  let capturedDriveApiKey = '';
  const DRIVE_API_PARAM_STORAGE = 'ais-tk:drive-param';

  const captureDriveApiKeyFromUrl = (url) => {
    if (typeof url !== 'string' || !url.includes('content.googleapis.com/drive/')) return;
    const match = url.match(/[?&]key=(AIza[A-Za-z0-9_-]+)/);
    if (match && match[1]) capturedDriveApiKey = match[1];
  };

  const resolveDriveApiKey = () => {
    if (capturedDriveApiKey) return capturedDriveApiKey;
    if (IS_BROWSER) {
      try {
        const saved = String(localStorage.getItem(DRIVE_API_PARAM_STORAGE) || '').trim();
        if (saved) return saved;
      } catch (_) {}
    }
    return '';
  };

  const appendDriveApiKey = (baseUrl) => {
    const key = resolveDriveApiKey();
    return key ? `${baseUrl}&key=${encodeURIComponent(key)}` : baseUrl;
  };

  const rememberDriveToken = (xhr) => {
    try {
      const raw = xhr.responseText || '';
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const token = Array.isArray(parsed) ? parsed[0] : parsed;
      if (typeof token === 'string' && token.length > 20) driveToken = token;
    } catch (_) {
      // Не тот формат ответа — просто игнорируем
    }
  };

  const ingestDriveMetaPayload = (rawText) => {
    try {
      if (!rawText || rawText.length > 64 * 1024) return;
      const data = JSON.parse(rawText);
      if (data && typeof data.id === 'string' && typeof data.name === 'string' && data.name) {
        attachmentCache.set(data.id, {
          id: data.id,
          kind: 'drive',
          name: data.name,
          mimeType: typeof data.mimeType === 'string' ? data.mimeType : '',
          size: Number(data.size) || 0
        });
      }
    } catch (_) {}
  };

  const recordPromptStateBody = (urlStr, text) => {
    if (typeof text !== 'string' || text.length < 128 || text.length > PROMPT_BODY_MAX) return false;
    const state = decodeChatState(text);
    if (!state) {
      if (urlStr.includes('ResolveDriveResource')) {
        unparsedPromptResponses++;
      } else if (urlStr.includes('UpdatePrompt') || urlStr.includes('CreatePrompt')) {
        staleAfterUpdate = true;
      }
      return false;
    }
    const key = state.promptResourceId || `anon_${promptStateById.size}`;
    const entry = { url: urlStr, at: Date.now(), text, state };
    promptStateById.set(key, entry);
    const existingIdx = promptBodies.findIndex((b) => b.state && b.state.promptResourceId === key);
    if (existingIdx !== -1) promptBodies.splice(existingIdx, 1);
    promptBodies.unshift(entry);
    if (promptBodies.length > 6) promptBodies.length = 6;
    if (urlStr.includes('ResolveDriveResource')) {
      staleAfterUpdate = false;
    }
    return true;
  };

  // Перехват XMLHttpRequest (основной транспорт gRPC-Web в AI Studio).
  // Клиент AI Studio после чтения ответа GenerateContent в progress (readyState=4)
  // вызывает xhr.abort(), обнуляя состояние до loadend — фиксируем ответ в abort().
  const installXhrInterceptor = (XHRProto, customDispatch = null) => {
    if (!XHRProto || typeof XHRProto.open !== 'function' || typeof XHRProto.send !== 'function') {
      return false;
    }
    const origOpen = XHRProto.open;
    const origSend = XHRProto.send;
    const origSetHeader = typeof XHRProto.setRequestHeader === 'function' ? XHRProto.setRequestHeader : null;
    const origAbort = typeof XHRProto.abort === 'function' ? XHRProto.abort : null;
    const LIMIT_BODY_MAX = 64 * 1024;

    const readXhrResult = (xhr, url) => {
      const status = Number(xhr.status) || 0;
      const result = {
        status,
        apiModel: apiModelFromUrl(url),
        grpcStatus: '',
        grpcMessage: '',
        detailsBin: ''
      };
      const needRpcMeta =
        isGenerationUrl(url) ||
        (status === 429 && typeof url === 'string' && url.includes('alkalimakersuite'));
      if (!needRpcMeta) return result;
      try {
        const rawHeaders = typeof xhr.getAllResponseHeaders === 'function' ? xhr.getAllResponseHeaders() : '';
        const exposed = parseExposedHeaderNames(rawHeaders);
        if (exposed.has('grpc-status')) result.grpcStatus = xhr.getResponseHeader('grpc-status') || '';
        if (exposed.has('grpc-message')) result.grpcMessage = xhr.getResponseHeader('grpc-message') || '';
        if (exposed.has('grpc-web-status-details-bin')) {
          result.detailsBin = xhr.getResponseHeader('grpc-web-status-details-bin') || '';
        }
      } catch (_) {
        // Заголовки недоступны (CORS) — остаётся HTTP-статус
      }
      const isFailed = status >= 400 || String(result.grpcStatus).trim() === '8';
      if (isFailed && (!xhr.responseType || xhr.responseType === 'text')) {
        try {
          const text = xhr.responseText || '';
          if (text.length <= LIMIT_BODY_MAX) result.bodyText = text;
        } catch (_) {
          // Тело недоступно при текущем responseType
        }
      }
      return result;
    };

    const rememberPromptBody = (url, xhr) => {
      try {
        if (xhr.responseType && xhr.responseType !== 'text') return;
        const text = xhr.responseText || '';
        const urlStr = String(url);
        recordPromptStateBody(urlStr, text);
        dispatchWindowEvent('ais-tk:chat-state-updated', undefined, customDispatch);
      } catch (_) {
        // responseType не text или тело недоступно
      }
    };

    const finalizeXhr = (xhr, url) => {
      if (!xhr || xhr.__ais_notified) return;
      xhr.__ais_notified = true;
      notifyRpcResult(url, readXhrResult(xhr, url), customDispatch);
      if (isPromptStateUrl(url)) rememberPromptBody(url, xhr);
      if (url.includes('GenerateAccessToken')) rememberDriveToken(xhr);
      if (isDriveFileMetaUrl(url) && (!xhr.responseType || xhr.responseType === 'text')) {
        try {
          ingestDriveMetaPayload(xhr.responseText || '');
        } catch (_) {}
      }
    };

    XHRProto.open = function (method, url, ...rest) {
      this.__ais_method = typeof method === 'string' ? method : 'GET';
      this.__ais_url = typeof url === 'string' ? url : String(url || '');
      captureDriveApiKeyFromUrl(this.__ais_url);
      this.__ais_headers = {};
      this.__ais_notified = false;
      this.__ais_tracked = false;
      return origOpen.call(this, method, url, ...rest);
    };

    if (origSetHeader) {
      XHRProto.setRequestHeader = function (name, value) {
        if (this.__ais_headers && typeof name === 'string') {
          this.__ais_headers[name] = String(value || '');
        }
        return origSetHeader.call(this, name, value);
      };
    }

    XHRProto.send = function (...args) {
      const url = this.__ais_url || '';
      if (url.includes('ResolveDriveResource') && !this.__ais_internal_replay) {
        lastResolveRequest = {
          method: this.__ais_method || 'POST',
          url,
          headers: Object.assign({}, this.__ais_headers || {}),
          body: typeof args[0] === 'string' ? args[0] : null
        };
      }
      const tracked =
        isGenerationUrl(url) ||
        isPromptStateUrl(url) ||
        isDriveFileMetaUrl(url) ||
        url.includes('alkalimakersuite') ||
        url.includes('GenerateAccessToken');
      this.__ais_tracked = tracked;
      this.__ais_notified = false;
      if (tracked) {
        this.addEventListener(
          'loadend',
          () => finalizeXhr(this, url),
          { once: true }
        );
      }
      return origSend.apply(this, args);
    };

    if (origAbort) {
      XHRProto.abort = function (...args) {
        const url = this.__ais_url || '';
        if (this.__ais_tracked && !this.__ais_notified && this.readyState >= 2 && Number(this.status) > 0) {
          finalizeXhr(this, url);
        }
        return origAbort.apply(this, args);
      };
    }

    return true;
  };

  if (IS_BROWSER && typeof XMLHttpRequest !== 'undefined') {
    try {
      installXhrInterceptor(XMLHttpRequest.prototype);
    } catch (_) {}
  }

  // Перехват Fetch (резервный канал без клонирования и парсинга крупных JSON-тел)
  if (IS_BROWSER && typeof window.fetch === 'function') {
    const originalFetch = window.fetch;
    const LIMIT_BODY_MAX = 64 * 1024;

    window.fetch = async (...args) => {
      const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
      const response = await originalFetch(...args);
      const result = { status: response.status, apiModel: apiModelFromUrl(url) };
      if (isGenerationUrl(url)) {
        try {
          result.grpcStatus = response.headers.get('grpc-status') || '';
          result.grpcMessage = response.headers.get('grpc-message') || '';
          result.detailsBin = response.headers.get('grpc-web-status-details-bin') || '';
        } catch (_) {
          // Заголовки недоступны — остаётся HTTP-статус
        }
        const isFailed = !response.ok || String(result.grpcStatus).trim() === '8';
        if (isFailed) {
          try {
            const clone = response.clone();
            const text = await clone.text();
            if (text.length <= LIMIT_BODY_MAX) result.bodyText = text;
          } catch (_) {
            // Тело уже прочитано или недоступно
          }
        }
      } else if (isDriveFileMetaUrl(url) && response.ok && !args[1]?.__ais_internal) {
        try {
          const clone = response.clone();
          clone.text().then(ingestDriveMetaPayload).catch(() => {});
        } catch (_) {}
      }
      if (!args[1]?.__ais_internal) captureDriveApiKeyFromUrl(url);
      notifyRpcResult(url, result);
      return response;
    };
  }

  // 3. Разбор состояния промпта (ResolveDriveResource / UpdatePrompt / CreatePrompt),
  //    сборка данных для «Читалки» и экспорт сообщений в ZIP.
  const ROOT_IDX = Object.freeze({
    PROMPT_ID: 0,
    MODEL_INFO: 3,
    MODEL_SLUG: 2,
    TITLE_WRAP: 4,
    TITLE_TEXT: 0,
    CHUNKS_WRAP: 13,
    CHUNKS_LIST: 0
  });

  const CHUNK_IDX = Object.freeze({
    TEXT: 0,
    DRIVE_IDS: 3,
    ROLE: 8,
    IS_ANSWER: 16,
    TOKENS: 18,
    IS_THOUGHT: 19,
    INLINE_FILES: 23,
    ERROR_TEXT: 28,
    TIMESTAMP: 32,
    TS_SECONDS: 0
  });

  const INLINE_IDX = Object.freeze({
    MIME: 0,
    BASE64: 1,
    NAME: 5
  });

  const asArray = (value) => (Array.isArray(value) ? value : null);

  const parseJsonLoose = (text) => {
    try {
      return JSON.parse(text);
    } catch (_) {
      const start = text.indexOf('[');
      if (start > 0) {
        try {
          return JSON.parse(text.slice(start));
        } catch (_) {
          return null;
        }
      }
      return null;
    }
  };

  const stripBase64Prefix = (raw) => {
    let s = String(raw || '').trim();
    const comma = s.indexOf(',');
    if (s.startsWith('data:') && comma !== -1) s = s.slice(comma + 1);
    s = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    const rem = s.length % 4;
    if (rem === 2) s += '==';
    else if (rem === 3) s += '=';
    return s;
  };

  const base64ByteLength = (raw) => {
    const clean = stripBase64Prefix(raw);
    if (!clean) return 0;
    let padding = 0;
    if (clean.endsWith('==')) padding = 2;
    else if (clean.endsWith('=')) padding = 1;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
  };

  const decodeBase64Bytes = (raw) => {
    const clean = stripBase64Prefix(raw);
    if (!clean) return new Uint8Array(0);
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  };

  const hashString32 = (str) => {
    let h = 0x811c9dc5;
    const step = Math.max(1, Math.floor(str.length / 4096));
    for (let i = 0; i < str.length; i += step) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16);
  };

  const extFromMime = (mime) => {
    const m = String(mime || '').toLowerCase();
    if (m.includes('markdown')) return '.md';
    if (m.includes('json')) return '.json';
    if (m.includes('plain')) return '.txt';
    if (m.includes('html')) return '.html';
    if (m.includes('csv')) return '.csv';
    if (m.includes('pdf')) return '.pdf';
    if (m.includes('png')) return '.png';
    if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
    return '';
  };

  const extractPromptIdFromPath = (pathname) => {
    const m = String(pathname || '').match(/\/prompts\/([a-zA-Z0-9_-]+)/);
    return m ? m[1] : '';
  };

  const parseChunkAttachments = (chunk, chunkIndex) => {
    const refs = [];
    let invalidInlineCount = 0;

    const driveIds = chunk[CHUNK_IDX.DRIVE_IDS];
    if (Array.isArray(driveIds)) {
      for (let k = 0; k < driveIds.length; k++) {
        const id = driveIds[k];
        if (typeof id === 'string' && id.length > 10) {
          refs.push({ id, kind: 'drive', chunkIndex });
        }
      }
    }

    const rawInline = chunk[CHUNK_IDX.INLINE_FILES];
    if (rawInline !== null && rawInline !== undefined) {
      const candidates = Array.isArray(rawInline)
        ? (Array.isArray(rawInline[0]) ? rawInline : [rawInline])
        : [];
      if (candidates.length === 0) {
        invalidInlineCount++;
      } else {
        for (let k = 0; k < candidates.length; k++) {
          const item = candidates[k];
          if (
            !Array.isArray(item) ||
            typeof item[INLINE_IDX.BASE64] !== 'string' ||
            !item[INLINE_IDX.BASE64].trim()
          ) {
            invalidInlineCount++;
            continue;
          }
          const mimeType =
            typeof item[INLINE_IDX.MIME] === 'string' ? item[INLINE_IDX.MIME] : 'application/octet-stream';
          const base64 = item[INLINE_IDX.BASE64];
          const rawName =
            typeof item[INLINE_IDX.NAME] === 'string' && item[INLINE_IDX.NAME].trim()
              ? item[INLINE_IDX.NAME].trim()
              : '';
          const fallbackName = `attachment_${chunkIndex + 1}${extFromMime(mimeType)}`;
          const name = rawName || fallbackName;
          const size = base64ByteLength(base64);
          const id = `inline:${hashString32(base64)}:${base64.length}:${name}`;
          refs.push({
            id,
            kind: 'inline',
            name,
            mimeType,
            size,
            base64,
            chunkIndex
          });
        }
      }
    }

    return { refs, invalidInlineCount };
  };

  const extractLatestTurnDailyError = (turns) => {
    if (!Array.isArray(turns) || turns.length === 0) return null;
    const lastTurn = turns[turns.length - 1];
    if (!lastTurn || lastTurn.role !== 'model' || !lastTurn.error) return null;
    return {
      text: String(lastTurn.error).trim(),
      ts: Number(lastTurn.ts) || 0
    };
  };

  const decodeChatState = (text) => {
    const json = parseJsonLoose(text);
    const root = asArray(json) ? asArray(json[0]) : null;
    if (!root) return null;

    const chunks = asArray(asArray(root[ROOT_IDX.CHUNKS_WRAP])?.[ROOT_IDX.CHUNKS_LIST]);
    if (!chunks || chunks.length === 0) return null;

    const promptResourceId = typeof root[ROOT_IDX.PROMPT_ID] === 'string' ? root[ROOT_IDX.PROMPT_ID] : '';
    const title =
      typeof asArray(root[ROOT_IDX.TITLE_WRAP])?.[ROOT_IDX.TITLE_TEXT] === 'string'
        ? root[ROOT_IDX.TITLE_WRAP][ROOT_IDX.TITLE_TEXT]
        : '';
    const rawModel =
      typeof asArray(root[ROOT_IDX.MODEL_INFO])?.[ROOT_IDX.MODEL_SLUG] === 'string'
        ? root[ROOT_IDX.MODEL_INFO][ROOT_IDX.MODEL_SLUG]
        : '';
    const model = rawModel.replace(/^models\//, '');

    const turns = [];
    const fileChunks = [];
    let current = null;
    let invalidInlineCount = 0;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (!Array.isArray(chunk)) continue;

      const chunkText = typeof chunk[CHUNK_IDX.TEXT] === 'string' ? chunk[CHUNK_IDX.TEXT] : '';
      const isUser = chunk[CHUNK_IDX.ROLE] === 'user';
      const tsArr = asArray(chunk[CHUNK_IDX.TIMESTAMP]);
      const ts = tsArr ? Number(tsArr[CHUNK_IDX.TS_SECONDS]) || 0 : 0;
      const chunkTokens = Number(chunk[CHUNK_IDX.TOKENS]) || 0;
      const parsedAtt = parseChunkAttachments(chunk, i);
      invalidInlineCount += parsedAtt.invalidInlineCount;

      if (parsedAtt.refs.length > 0) {
        parsedAtt.refs.forEach((ref) => {
          fileChunks.push({
            chunkIndex: i,
            role: isUser ? 'user' : 'model',
            ts,
            id: ref.id,
            kind: ref.kind,
            name: ref.name || '',
            mimeType: ref.mimeType || '',
            size: ref.size || 0,
            tokens: chunkTokens
          });
        });
      }

      if (isUser) {
        const fileIds = parsedAtt.refs.map((r) => r.id);
        current = {
          role: 'user',
          ts,
          chunkIndex: i,
          text: chunkText,
          thoughts: '',
          answer: '',
          error: '',
          fileIds,
          fileRefs: parsedAtt.refs
        };
        turns.push(current);
        continue;
      }

      if (!current || current.role !== 'model') {
        current = {
          role: 'model',
          ts,
          chunkIndex: i,
          text: '',
          thoughts: '',
          answer: '',
          error: '',
          fileIds: [],
          fileRefs: []
        };
        turns.push(current);
      }
      if (!current.ts && ts) current.ts = ts;

      if (parsedAtt.refs.length > 0) {
        parsedAtt.refs.forEach((ref) => {
          if (!current.fileIds.includes(ref.id)) current.fileIds.push(ref.id);
          current.fileRefs.push(ref);
        });
      }

      const thoughtMarker = chunk[CHUNK_IDX.IS_THOUGHT];
      const errorText = chunk[CHUNK_IDX.ERROR_TEXT];
      if (thoughtMarker !== null && thoughtMarker !== undefined) {
        if (chunkText.trim()) current.thoughts += (current.thoughts ? '\n\n' : '') + chunkText;
      } else if (chunkText.trim()) {
        current.answer += (current.answer ? '\n\n' : '') + chunkText;
      } else if (typeof errorText === 'string' && errorText.trim()) {
        current.error += (current.error ? '\n\n' : '') + errorText.trim();
      }
    }

    return {
      promptResourceId,
      totalChunks: chunks.length,
      title,
      model,
      turns,
      fileChunks,
      invalidInlineCount,
      latestError: extractLatestTurnDailyError(turns)
    };
  };

  const selectBestChatState = (bodies, pathname) => {
    const promptId = extractPromptIdFromPath(pathname);
    if (bodies === promptBodies && promptId && promptStateById.has(`prompts/${promptId}`)) {
      const entry = promptStateById.get(`prompts/${promptId}`);
      if (entry && entry.state) {
        return { state: entry.state, bodyIndex: 0, matchedPromptId: true };
      }
    }
    let fallback = null;
    for (let i = 0; i < bodies.length; i++) {
      const item = bodies[i];
      if (!item) continue;
      const state = item.state || (typeof item.text === 'string' ? decodeChatState(item.text) : null);
      if (!state) continue;
      if (promptId && state.promptResourceId === `prompts/${promptId}`) {
        return { state, bodyIndex: i, matchedPromptId: true };
      }
      if (!fallback) fallback = { state, bodyIndex: i, matchedPromptId: !promptId };
    }
    return fallback;
  };

  // Автодогрузка актуального ResolveDriveResource, если после UpdatePrompt
  // сохранённый снимок отстал от DOM или ещё не соответствует текущему promptId.
  const replayResolveDriveResource = (promptId) =>
    new Promise((resolve) => {
      if (!IS_BROWSER || !lastResolveRequest || typeof XMLHttpRequest === 'undefined') {
        resolve(false);
        return;
      }
      try {
        const xhr = new XMLHttpRequest();
        xhr.__ais_internal_replay = true;
        xhr.open(lastResolveRequest.method || 'POST', lastResolveRequest.url, true);
        const headers = lastResolveRequest.headers || {};
        Object.keys(headers).forEach((name) => {
          try {
            xhr.setRequestHeader(name, headers[name]);
          } catch (_) {}
        });
        let body = lastResolveRequest.body;
        if (typeof body === 'string' && promptId) {
          body = body.replace(/prompts\/[a-zA-Z0-9_-]+/, `prompts/${promptId}`);
        }
        xhr.timeout = 15000;
        xhr.addEventListener('loadend', () => {
          try {
            const ok = recordPromptStateBody(lastResolveRequest.url, xhr.responseText || '');
            resolve(ok);
          } catch (_) {
            resolve(false);
          }
        });
        xhr.send(body);
      } catch (_) {
        resolve(false);
      }
    });

  const ensureFreshChatState = async (domTurnCount = 0) => {
    const pathname = IS_BROWSER ? window.location.pathname : '';
    const promptId = extractPromptIdFromPath(pathname);
    let selected = selectBestChatState(promptBodies, pathname);
    const needsRefresh =
      !selected ||
      (promptId && !selected.matchedPromptId) ||
      staleAfterUpdate ||
      (domTurnCount > 0 && selected.state.totalChunks !== domTurnCount);

    if (needsRefresh && lastResolveRequest) {
      await replayResolveDriveResource(promptId);
      selected = selectBestChatState(promptBodies, pathname);
    }
    if (selected && promptId && !selected.matchedPromptId) {
      return null;
    }
    return selected;
  };

  const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });

  const formatTimestamp = (seconds) => {
    if (!seconds) return '';
    try {
      return dateFormatter.format(new Date(seconds * 1000));
    } catch (_) {
      return '';
    }
  };

  const makeSafeTitle = (title) =>
    (title || 'aistudio-chat')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

  // ---- Вложения и пул ограниченного параллелизма ----
  const attachmentCache = new Map();
  const inlineAttachmentStore = new Map();
  const DEFAULT_CONCURRENCY = 6;

  // Кэшируем только постоянные ошибки доступа к конкретному файлу (403, 404).
  // Временные ошибки (нет токена, 401, 429, 5xx, сетевой сбой) не кэшируются,
  // чтобы не отравлять кэш до перезагрузки страницы.
  const shouldCacheAttachmentError = (httpStatus) => {
    const code = Number(httpStatus) || 0;
    return code === 403 || code === 404;
  };

  const runWithConcurrency = async (items, concurrency, worker, signal) => {
    const list = Array.isArray(items) ? items : [];
    const limit = Math.max(1, Math.min(Number(concurrency) || DEFAULT_CONCURRENCY, list.length || 1));
    const results = new Array(list.length);
    let cursor = 0;

    const runLane = async () => {
      while (cursor < list.length) {
        if (signal && signal.aborted) {
          const err = new Error('Операция отменена');
          err.aborted = true;
          throw err;
        }
        const idx = cursor++;
        results[idx] = await worker(list[idx], idx);
      }
    };

    const lanes = [];
    for (let i = 0; i < limit; i++) {
      lanes.push(runLane());
    }
    await Promise.all(lanes);
    return results;
  };

  const fetchAttachmentMeta = async (refOrId, signal) => {
    const ref = typeof refOrId === 'string' ? { id: refOrId, kind: 'drive' } : refOrId;
    const id = ref.id;

    if (ref.kind === 'inline') {
      const info = {
        id,
        kind: 'inline',
        name: ref.name || id,
        mimeType: ref.mimeType || 'application/octet-stream',
        size: Number(ref.size) || 0,
        base64: ref.base64 || ''
      };
      inlineAttachmentStore.set(id, info);
      attachmentCache.set(id, info);
      return info;
    }

    const cached = attachmentCache.get(id);
    if (cached && (!cached.error || shouldCacheAttachmentError(cached.httpStatus))) {
      return cached;
    }

    if (!driveToken) {
      return { id, kind: 'drive', httpStatus: 0, error: 'нет токена Drive — обновите страницу' };
    }

    const url = appendDriveApiKey(
      'https://content.googleapis.com/drive/v3/files/' +
        encodeURIComponent(id) +
        '?supportsAllDrives=true&fields=id,name,mimeType,size'
    );

    let info;
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${driveToken}` },
        signal,
        __ais_internal: true
      });
      if (!res.ok) {
        if (res.status === 401) {
          const authErr = new Error('токен Drive истёк — обновите страницу');
          authErr.authExpired = true;
          throw authErr;
        }
        info = {
          id,
          kind: 'drive',
          httpStatus: res.status,
          error: `HTTP ${res.status}`
        };
      } else {
        const data = await res.json();
        info = {
          id,
          kind: 'drive',
          httpStatus: 200,
          name: data.name || id,
          mimeType: data.mimeType || '',
          size: Number(data.size) || 0
        };
      }
    } catch (err) {
      if (err && (err.authExpired || err.aborted || err.name === 'AbortError')) throw err;
      info = { id, kind: 'drive', httpStatus: 0, error: 'сетевая ошибка' };
    }

    if (!info.error || shouldCacheAttachmentError(info.httpStatus)) {
      attachmentCache.set(id, info);
    }
    return info;
  };

  const resolveAttachments = async (state, { signal, onProgress, concurrency = DEFAULT_CONCURRENCY } = {}) => {
    const refsById = new Map();
    state.turns.forEach((turn) => {
      const refs =
        Array.isArray(turn.fileRefs) && turn.fileRefs.length
          ? turn.fileRefs
          : (turn.fileIds || []).map((id) => ({ id, kind: 'drive' }));
      refs.forEach((ref) => {
        if (ref && ref.id && !refsById.has(ref.id)) {
          refsById.set(ref.id, ref);
        }
      });
    });

    const refs = Array.from(refsById.values());
    const resolved = new Map();
    let done = 0;

    if (onProgress && refs.length > 0) {
      onProgress({ phase: 'meta', done: 0, total: refs.length });
    }

    try {
      await runWithConcurrency(
        refs,
        concurrency,
        async (ref) => {
          const meta = await fetchAttachmentMeta(ref, signal);
          resolved.set(ref.id, meta);
          done++;
          if (onProgress) {
            onProgress({ phase: 'meta', done, total: refs.length, name: meta.name || ref.id });
          }
        },
        signal
      );
    } catch (err) {
      if (err && err.authExpired) {
        refs.forEach((ref) => {
          if (!resolved.has(ref.id)) {
            resolved.set(ref.id, {
              id: ref.id,
              kind: ref.kind || 'drive',
              httpStatus: 401,
              error: err.message
            });
          }
        });
      } else {
        throw err;
      }
    }

    return resolved;
  };

  const buildTurnsSummary = (state) => {
    if (!state || !Array.isArray(state.turns)) return [];
    return state.turns.map((turn, idx) => {
      const raw =
        turn.role === 'user'
          ? String(turn.text || '')
          : String(turn.answer || turn.thoughts || turn.error || '');
      const preview = raw.replace(/\s+/g, ' ').trim().slice(0, 120);
      const fileCount = Array.isArray(turn.fileIds) ? turn.fileIds.length : 0;
      return {
        orderIndex: idx + 1,
        turnIndex: idx,
        chunkIndex: Number.isInteger(turn.chunkIndex) ? turn.chunkIndex : idx,
        role: turn.role || 'user',
        ts: Number(turn.ts) || 0,
        preview,
        fileCount
      };
    });
  };

  const buildFilesListPayload = async (options = {}) => {
    const domTurnCount = Number(options.domTurnCount) || 0;
    const selected = await ensureFreshChatState(domTurnCount);
    if (!selected) return null;
    const state = selected.state;
    const hasFiles = state.fileChunks.length > 0;
    const attachments = hasFiles ? await resolveAttachments(state) : new Map();

    const files = state.fileChunks.map((fc, idx) => {
      const info = attachments.get(fc.id);
      return {
        orderIndex: idx + 1,
        chunkIndex: fc.chunkIndex,
        id: fc.id,
        kind: fc.kind,
        role: fc.role || 'user',
        ts: Number(fc.ts) || 0,
        tokens: Number(fc.tokens) || 0,
        name: (info && !info.error && info.name) || fc.name || '',
        size: (info && info.size) || fc.size || 0,
        error: (info && info.error) || ''
      };
    });

    return {
      ok: true,
      totalChunks: state.totalChunks,
      model: state.model || '',
      latestError: state.latestError || null,
      files,
      turns: buildTurnsSummary(state)
    };
  };

  const triggerBlobDownload = (blob, filename) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    const host = document.getElementById('ais-tk-root') || document.body;
    link.addEventListener('click', (event) => event.stopPropagation(), { once: true });
    host.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  };

  const probeDownloadUrl = (file) => {
    const id = encodeURIComponent(file.id);
    const isGoogleDoc = String(file.mimeType || '').startsWith('application/vnd.google-apps.');
    const base = isGoogleDoc
      ? `https://content.googleapis.com/drive/v3/files/${id}/export?mimeType=text/plain`
      : `https://content.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`;
    return appendDriveApiKey(base);
  };

  // Скачивание одного вложения в байтовый буфер без промежуточного Blob
  const fetchAttachmentBytes = async (file, signal) => {
    const stored =
      file && file.kind === 'inline'
        ? file
        : file && file.id
          ? inlineAttachmentStore.get(file.id)
          : null;

    if (stored && stored.kind === 'inline') {
      const bytes = decodeBase64Bytes(stored.base64);
      return { bytes, filename: stored.name || 'attachment' };
    }

    if (!driveToken) throw new Error('нет токена Drive — обновите страницу');
    const res = await fetch(probeDownloadUrl(file), {
      headers: { Authorization: `Bearer ${driveToken}` },
      signal,
      __ais_internal: true
    });
    if (!res.ok) {
      if (res.status === 401) {
        const authErr = new Error('токен Drive истёк — обновите страницу');
        authErr.authExpired = true;
        throw authErr;
      }
      throw new Error(`HTTP ${res.status}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const isGoogleDoc = String(file.mimeType || '').startsWith('application/vnd.google-apps.');
    const filename =
      isGoogleDoc && !/\.[a-z0-9]{1,5}$/i.test(file.name || '') ? `${file.name}.txt` : file.name;
    return { bytes, filename };
  };

  // ==========================================
  // Экспорт по сообщениям: один ZIP с плоским списком файлов.
  // Свой писатель ZIP без внешних библиотек: method 0 (store), UTF-8 имена.
  // ==========================================
  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  const crc32 = (bytes) => {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  const dosDateTime = (value) => ({
    time: (value.getHours() << 11) | (value.getMinutes() << 5) | (value.getSeconds() >> 1),
    date: ((value.getFullYear() - 1980) << 9) | ((value.getMonth() + 1) << 5) | value.getDate()
  });

  const buildZip = (entries) => {
    const encoder = new TextEncoder();
    const { time, date } = dosDateTime(new Date());
    const locals = [];
    const centrals = [];
    let offset = 0;

    for (const entry of entries) {
      const name = encoder.encode(entry.name);
      const data = entry.data;
      const crc = crc32(data);

      const local = new Uint8Array(30 + name.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, time, true);
      lv.setUint16(12, date, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, name.length, true);
      lv.setUint16(28, 0, true);
      local.set(name, 30);
      locals.push(local, data);

      const central = new Uint8Array(46 + name.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, time, true);
      cv.setUint16(14, date, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, name.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      central.set(name, 46);
      centrals.push(central);

      offset += local.length + data.length;
    }

    const cdSize = centrals.reduce((sum, part) => sum + part.length, 0);
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...locals, ...centrals, end], { type: 'application/zip' });
  };

  const safeFileName = (name, maxLen) => {
    const result = String(name || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '')
      .slice(0, maxLen)
      .trim();
    return result || 'file';
  };

  const fileStamp = (seconds) => {
    if (!seconds) return '';
    const d = new Date(seconds * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
  };

  const yamlString = (value) => JSON.stringify(String(value));

  const buildMessageFile = (turn, index, meta = {}) => {
    const attachments = Array.isArray(meta.attachments) ? meta.attachments : [];
    const includeThoughts = meta.includeThoughts !== false;
    const lines = ['---', `index: ${index}`, `role: ${turn.role}`];
    if (turn.ts) lines.push(`timestamp: ${turn.ts}`);
    if (meta.date) lines.push(`date: ${yamlString(meta.date)}`);
    if (meta.model) lines.push(`model: ${yamlString(meta.model)}`);
    if (attachments.length) {
      lines.push('attachments:');
      attachments.forEach((name) => lines.push(`  - ${yamlString(name)}`));
    }
    lines.push('---', '');

    if (turn.role === 'user') {
      const userBody =
        String(turn.text || '').trim() ||
        (attachments.length ? '_Только вложения_' : '_Пустое сообщение_');
      lines.push(userBody, '');
      return lines.join('\n');
    }

    const thoughtsText = includeThoughts ? String(turn.thoughts || '').trim() : '';
    if (thoughtsText) {
      lines.push(
        '<details>',
        `<summary>💭 Рассуждения (${thoughtsText.length.toLocaleString('ru-RU')} симв.)</summary>`,
        '',
        thoughtsText,
        '',
        '</details>',
        ''
      );
    }

    const answerText = String(turn.answer || '').trim();
    const errorText = String(turn.error || '').trim();
    if (answerText) {
      lines.push(answerText, '');
    } else if (errorText) {
      lines.push(`_Ошибка модели: ${errorText}_`, '');
    } else {
      lines.push(
        thoughtsText ? '_Нет ответа (только рассуждения)_' : '_Нет ответа (генерация прервана)_',
        ''
      );
    }
    return lines.join('\n');
  };

  const notifyZipProgress = (payload) => {
    window.dispatchEvent(
      new CustomEvent('ais-tk:zip-progress', { detail: JSON.stringify(payload) })
    );
  };

  let activeZipAbortController = null;

  const buildMessagesZip = async (options = {}) => {
    if (activeZipAbortController) {
      activeZipAbortController.abort();
    }
    const controller = new AbortController();
    activeZipAbortController = controller;
    const { signal } = controller;

    try {
      const domTurnCount = Number(options.domTurnCount) || 0;
      const selected = await ensureFreshChatState(domTurnCount);
      if (!selected || !selected.state.turns.length) {
        return { ok: false, error: 'Состояние чата ещё не загружено — обновите страницу.' };
      }
      const state = selected.state;

      const hasFiles = state.turns.some((turn) => (turn.fileIds || []).length);
      const attachments = hasFiles
        ? await resolveAttachments(state, {
            signal,
            onProgress: (prog) => notifyZipProgress(prog)
          })
        : new Map();

      const encoder = new TextEncoder();
      const includeThoughts = options.thoughts !== false;
      let fileNo = 0;
      const number = () => String(++fileNo).padStart(3, '0');

      const plan = [];
      const idToFile = new Map();
      const turnAttachments = state.turns.map(() => []);
      state.turns.forEach((turn, i) => {
        const stamp = fileStamp(turn.ts);
        const messageFile = `${number()}_${turn.role}${stamp ? `_${stamp}` : ''}.md`;
        plan.push({ kind: 'message', index: i + 1, file: messageFile });

        (turn.fileIds || []).forEach((id) => {
          let name = idToFile.get(id);
          if (!name) {
            const info = attachments.get(id) || {};
            let base = safeFileName(info.name || id, 90);
            if (
              String(info.mimeType || '').startsWith('application/vnd.google-apps.') &&
              !/\.[a-z0-9]{1,5}$/i.test(base)
            ) {
              base += '.txt';
            }
            name = `${number()}_${base}`;
            idToFile.set(id, name);
            plan.push({ kind: 'attachment', index: i + 1, id, file: name });
          }
          if (!turnAttachments[i].includes(name)) turnAttachments[i].push(name);
        });
      });

      const contents = new Map();
      plan.forEach((item) => {
        if (item.kind !== 'message') return;
        const turn = state.turns[item.index - 1];
        const meta = {
          date: formatTimestamp(turn.ts),
          model: state.model,
          attachments: turnAttachments[item.index - 1],
          includeThoughts
        };
        contents.set(item.file, encoder.encode(buildMessageFile(turn, item.index, meta)));
      });

      const attachmentItems = plan.filter((item) => item.kind === 'attachment');
      const failed = [];
      let downloadedCount = 0;

      if (attachmentItems.length > 0) {
        notifyZipProgress({ phase: 'attachments', done: 0, total: attachmentItems.length });
      }

      try {
        await runWithConcurrency(
          attachmentItems,
          DEFAULT_CONCURRENCY,
          async (item) => {
            try {
              const info = attachments.get(item.id) || { id: item.id, name: item.id };
              if (info.error) {
                throw new Error(info.error);
              }
              const fetched = await fetchAttachmentBytes(info, signal);
              contents.set(item.file, fetched.bytes);
            } catch (err) {
              if (err && (err.aborted || err.name === 'AbortError')) throw err;
              if (err && err.authExpired) throw err;
              failed.push(`${item.file}: ${(err && err.message) || err}`);
            } finally {
              downloadedCount++;
              notifyZipProgress({
                phase: 'attachments',
                done: downloadedCount,
                total: attachmentItems.length,
                name: item.file
              });
            }
          },
          signal
        );
      } catch (err) {
        if (err && err.authExpired) {
          return { ok: false, error: err.message };
        }
        throw err;
      }

      if (signal.aborted) {
        return { ok: false, cancelled: true, error: 'Экспорт отменён пользователем' };
      }

      const entries = plan
        .filter((item) => contents.has(item.file))
        .map((item) => ({ name: item.file, data: contents.get(item.file) }));

      const domFileCount = Number(options.domFileCount) || 0;
      let warning = '';
      if (domFileCount > 0 && attachmentItems.length === 0) {
        warning = `В чате найдено файлов: ${domFileCount}, но в состоянии API извлечено 0 (возможно обновление AI Studio).`;
      } else if (state.invalidInlineCount > 0) {
        warning = `Часть inline-вложений (${state.invalidInlineCount}) имеет нераспознанный формат chunk[23].`;
      }

      notifyZipProgress({ phase: 'packing', done: attachmentItems.length, total: attachmentItems.length });
      const blob = buildZip(entries);
      const filename = `${makeSafeTitle(state.title)}_messages.zip`;
      triggerBlobDownload(blob, filename);
      notifyZipProgress({
        finished: true,
        filename,
        entries: entries.length,
        messages: state.turns.length,
        attachments: attachmentItems.length - failed.length,
        failed,
        warning
      });
      return { ok: true, filename, entries: entries.length, failed, warning };
    } catch (err) {
      if ((err && err.aborted) || (err && err.name === 'AbortError') || signal.aborted) {
        return { ok: false, cancelled: true, error: 'Экспорт отменён' };
      }
      throw err;
    } finally {
      if (activeZipAbortController === controller) {
        activeZipAbortController = null;
      }
    }
  };

  const analyzeApiCompatibility = ({
    bodies = promptBodies,
    unparsedCount = bodies === promptBodies ? unparsedPromptResponses : 0,
    hasDriveToken = !!driveToken,
    domTurnCount = 0,
    domFileCount = 0,
    pathname = ''
  } = {}) => {
    const issues = [];
    const selected = selectBestChatState(bodies, pathname);
    const hasPromptBody = bodies.length > 0;
    const isChatRoute = /\/prompts\//.test(String(pathname || '')) || domTurnCount > 0;

    if (isChatRoute && domTurnCount > 0 && !hasPromptBody) {
      issues.push({
        code: unparsedCount > 0 ? 'api_schema_mismatch' : 'api_no_prompt_body',
        severity: 'error',
        message:
          unparsedCount > 0
            ? 'Ответ состояния чата не соответствует ожидаемой схеме root[13][0]'
            : 'Не перехвачено состояние чата (ResolveDriveResource): возможно изменился RPC-метод или транспорт'
      });
    } else if (hasPromptBody && !selected) {
      issues.push({
        code: 'api_schema_mismatch',
        severity: 'error',
        message: 'Ответ состояния чата не соответствует ожидаемой схеме root[13][0]'
      });
    }

    let summary = {
      hasPromptBody,
      bodyCount: bodies.length,
      hasDriveToken,
      totalChunks: 0,
      turnsCount: 0,
      inlineCount: 0,
      driveCount: 0,
      invalidInlineCount: 0,
      hasModel: false,
      hasTitle: false
    };

    if (selected) {
      const st = selected.state;
      const inlineCount = st.fileChunks.filter((f) => f.kind === 'inline').length;
      const driveCount = st.fileChunks.filter((f) => f.kind === 'drive').length;
      const extractedTotal = st.fileChunks.length;

      summary = {
        hasPromptBody,
        bodyCount: bodies.length,
        hasDriveToken,
        totalChunks: st.totalChunks,
        turnsCount: st.turns.length,
        inlineCount,
        driveCount,
        invalidInlineCount: st.invalidInlineCount,
        hasModel: !!st.model,
        hasTitle: !!st.title
      };

      if (st.invalidInlineCount > 0) {
        issues.push({
          code: 'api_inline_format_changed',
          severity: 'error',
          message: `Нераспознанный формат inline-вложений chunk[23]: ${st.invalidInlineCount} шт.`
        });
      }
      if (domFileCount > 0 && extractedTotal === 0) {
        issues.push({
          code: 'api_attachments_mismatch',
          severity: 'error',
          message: `В DOM обнаружено файлов: ${domFileCount}, но в состоянии API извлечено 0`
        });
      }
      if (driveCount > 0 && !hasDriveToken) {
        issues.push({
          code: 'api_drive_token_missing',
          severity: 'warn',
          message: 'В чате есть Drive-вложения, но OAuth-токен (GenerateAccessToken) не перехвачен'
        });
      }
      if (st.turns.length > 0 && !st.model) {
        issues.push({
          code: 'api_model_missing',
          severity: 'warn',
          message: 'Имя модели не найдено по индексу root[3][2]'
        });
      }
    }

    return {
      ok: issues.every((i) => i.severity !== 'error'),
      summary,
      latestError: selected ? selected.state.latestError : null,
      issues
    };
  };

  if (IS_BROWSER) {
    window.addEventListener('ais-tk:cancel-export', () => {
      if (activeZipAbortController) {
        activeZipAbortController.abort();
        activeZipAbortController = null;
      }
    });

    window.addEventListener('ais-tk:export-zip-request', async (event) => {
      let options = {};
      try {
        options = JSON.parse(event.detail || '{}') || {};
      } catch (_) {
        options = {};
      }
      try {
        const result = await buildMessagesZip(options);
        if (!result || !result.ok) {
          notifyZipProgress({
            cancelled: !!(result && result.cancelled),
            error: (result && result.error) || 'Не удалось собрать архив',
            finished: true
          });
        }
      } catch (err) {
        notifyZipProgress({ error: `Ошибка экспорта: ${(err && err.message) || err}`, finished: true });
      }
    });

    window.addEventListener('ais-tk:files-list-request', async (event) => {
      let options = {};
      try {
        options = JSON.parse(event.detail || '{}') || {};
      } catch (_) {
        options = {};
      }

      let payload;
      try {
        payload = await buildFilesListPayload(options);
      } catch (err) {
        payload = { ok: false, error: `Ошибка получения списка файлов: ${err && err.message}` };
      }
      if (!payload) {
        payload = { ok: false, files: [], error: 'Состояние чата ещё не загружено' };
      }

      window.dispatchEvent(
        new CustomEvent('ais-tk:files-list-ready', { detail: JSON.stringify(payload) })
      );
    });

    window.addEventListener('ais-tk:invalidate-chat-state', () => {
      staleAfterUpdate = true;
    });

    window.addEventListener('ais-tk:attachment-names-request', async (event) => {
      let opts = {};
      try {
        opts = JSON.parse(event.detail || '{}') || {};
      } catch (_) {
        opts = {};
      }
      const domTurnCount = Number(opts.domTurnCount) || 0;
      const selected = await ensureFreshChatState(domTurnCount);
      const payload = selected
        ? {
            ok: true,
            promptResourceId: selected.state.promptResourceId || '',
            totalChunks: selected.state.totalChunks,
            model: selected.state.model || '',
            latestError: selected.state.latestError || null,
            fileChunks: selected.state.fileChunks.map((f) => {
              const cached = attachmentCache.get(f.id);
              return {
                chunkIndex: f.chunkIndex,
                role: f.role || 'user',
                ts: Number(f.ts) || 0,
                id: f.id,
                name: f.name || (cached && !cached.error && cached.name) || '',
                tokens: f.tokens,
                kind: f.kind,
                size: f.size || (cached && cached.size) || 0
              };
            }),
            turns: buildTurnsSummary(selected.state)
          }
        : { ok: false, stale: true, totalChunks: 0, fileChunks: [], turns: [] };
      window.dispatchEvent(
        new CustomEvent('ais-tk:attachment-names-ready', { detail: JSON.stringify(payload) })
      );
    });

    window.addEventListener('ais-tk:health-request', (event) => {
      let opts = {};
      try {
        opts = JSON.parse(event.detail || '{}') || {};
      } catch (_) {
        opts = {};
      }
      const report = analyzeApiCompatibility({
        bodies: promptBodies,
        hasDriveToken: !!driveToken,
        domTurnCount: Number(opts.domTurnCount) || 0,
        domFileCount: Number(opts.domFileCount) || 0,
        pathname: window.location.pathname
      });
      window.dispatchEvent(
        new CustomEvent('ais-tk:health-ready', { detail: JSON.stringify(report) })
      );
    });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      ROOT_IDX,
      CHUNK_IDX,
      INLINE_IDX,
      base64ByteLength,
      decodeBase64Bytes,
      parseChunkAttachments,
      extractLatestTurnDailyError,
      decodeChatState,
      selectBestChatState,
      recordPromptStateBody,
      shouldCacheAttachmentError,
      runWithConcurrency,
      buildTurnsSummary,
      buildMessageFile,
      buildZip,
      analyzeApiCompatibility,
      isGenerationUrl,
      isPromptStateUrl,
      apiModelFromUrl,
      parseExposedHeaderNames,
      classifyRpcLimitError,
      installXhrInterceptor,
      captureDriveApiKeyFromUrl,
      appendDriveApiKey,
      probeDownloadUrl
    };
  }
})();
