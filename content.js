// content.js — основной контроллер расширения в контексте изоляции (ISOLATED)
(() => {
  // Реестр найденных файлов: turnId -> metadata
  const fileRegistry = new Map();
  const apiNameByTurnId = new Map();
  let lastApiFileMeta = { totalChunks: 0, fileChunks: [] };
  let apiFilesList = [];
  let apiTurnsList = [];
  const slotTurnIdMap = new Map();
  let isScanning = false;
  let scanAbortRequested = false;
  let activeIndex = -1;
  let activeSelectedFileKey = '';

  // ==========================================
  // 1. Поиск и сбор файлов в DOM
  // ==========================================

  function parseNumericTokens(tokenText) {
    const clean = String(tokenText || '').replace(/,/g, '').match(/\d+/);
    return clean ? parseInt(clean[0], 10) : 0;
  }

  function isGenericPlaceholderName(name) {
    const clean = String(name || '').trim().toLowerCase();
    return !clean || clean === 'файл без имени' || clean.startsWith('generated file');
  }

  function matchDomTurnsToFileChunks(domTurnsMeta, apiFileChunks, _apiTotalChunks, _domTotalTurns) {
    const mapping = new Map();
    if (!Array.isArray(domTurnsMeta) || !Array.isArray(apiFileChunks) || apiFileChunks.length === 0) {
      return mapping;
    }

    let apiIdx = 0;
    for (let i = 0; i < domTurnsMeta.length && apiIdx < apiFileChunks.length; i++) {
      const domItem = domTurnsMeta[i];
      if (!domItem || !domItem.turnId) continue;
      const domTok = Number(domItem.tokens) || 0;
      const domName = String(domItem.domName || '').trim().toLowerCase();
      const hasRealDomName = domName && !isGenericPlaceholderName(domName);

      let matchedAt = -1;
      if (hasRealDomName && domTok > 0) {
        for (let j = apiIdx; j < apiFileChunks.length; j++) {
          const fc = apiFileChunks[j];
          if (fc && fc.tokens === domTok && String(fc.name || '').trim().toLowerCase() === domName) {
            matchedAt = j;
            break;
          }
        }
      }
      if (matchedAt === -1 && domTok > 0) {
        for (let j = apiIdx; j < apiFileChunks.length; j++) {
          if (apiFileChunks[j] && apiFileChunks[j].tokens === domTok) {
            matchedAt = j;
            break;
          }
        }
      }
      if (matchedAt === -1 && hasRealDomName) {
        for (let j = apiIdx; j < apiFileChunks.length; j++) {
          if (apiFileChunks[j] && String(apiFileChunks[j].name || '').trim().toLowerCase() === domName) {
            matchedAt = j;
            break;
          }
        }
      }

      if (matchedAt !== -1) {
        if (apiFileChunks[matchedAt].name) mapping.set(domItem.turnId, apiFileChunks[matchedAt].name);
        apiIdx = matchedAt + 1;
      }
    }
    return mapping;
  }

  function matchApiFilesToSlotTurnIds(domTurnsMeta, apiFiles) {
    const slotToTurn = new Map();
    if (!Array.isArray(domTurnsMeta) || !Array.isArray(apiFiles) || apiFiles.length === 0) {
      return slotToTurn;
    }
    const usedTurnIds = new Set();
    const domByTok = new Map();
    const domByName = new Map();
    for (let i = 0; i < domTurnsMeta.length; i++) {
      const dm = domTurnsMeta[i];
      if (!dm || !dm.turnId) continue;
      const tok = Number(dm.tokens) || 0;
      if (tok > 0) {
        if (!domByTok.has(tok)) domByTok.set(tok, []);
        domByTok.get(tok).push(dm);
      }
      const nm = String(dm.domName || '').trim().toLowerCase();
      if (nm && !isGenericPlaceholderName(nm)) {
        if (!domByName.has(nm)) domByName.set(nm, []);
        domByName.get(nm).push(dm);
      }
    }

    for (let idx = 0; idx < apiFiles.length; idx++) {
      const af = apiFiles[idx];
      if (!af) continue;
      const aTok = Number(af.tokens) || 0;
      const aName = String(af.name || '').trim().toLowerCase();
      let pick = null;
      if (aTok > 0 && aName && !isGenericPlaceholderName(aName)) {
        const cands = (domByTok.get(aTok) || []).filter(
          (d) => !usedTurnIds.has(d.turnId) && String(d.domName || '').trim().toLowerCase() === aName
        );
        if (cands.length === 1) pick = cands[0];
      }
      if (!pick && aTok > 0) {
        const cands = (domByTok.get(aTok) || []).filter((d) => !usedTurnIds.has(d.turnId));
        if (cands.length === 1) pick = cands[0];
      }
      if (!pick && aName && !isGenericPlaceholderName(aName)) {
        const cands = (domByName.get(aName) || []).filter((d) => !usedTurnIds.has(d.turnId));
        if (cands.length === 1) pick = cands[0];
      }
      if (pick) {
        slotToTurn.set(idx, pick.turnId);
        usedTurnIds.add(pick.turnId);
      }
    }
    return slotToTurn;
  }

  function applyApiNamesToRegistry() {
    if (typeof document === 'undefined' || (!lastApiFileMeta.fileChunks.length && !apiFilesList.length)) return;
    const domTotalTurns = document.querySelectorAll('ms-chat-turn').length;
    const fileTurns = Array.from(document.querySelectorAll('ms-chat-turn')).filter(
      (turn) => turn && turn.id && (fileRegistry.has(turn.id) || turn.querySelector('ms-file-chunk, .file-chunk-container'))
    );
    const domTurnsMeta = fileTurns.map((turn) => {
      const existing = fileRegistry.get(turn.id);
      const tokEl = turn.querySelector('.token-count');
      const tok = existing ? parseNumericTokens(existing.tokens) : parseNumericTokens(tokEl?.textContent);
      return {
        turnId: turn.id,
        tokens: tok,
        domName: existing ? existing.domName : ''
      };
    });

    const sourceChunks = apiFilesList.length > 0 ? apiFilesList : lastApiFileMeta.fileChunks;
    const mapped = matchDomTurnsToFileChunks(
      domTurnsMeta,
      sourceChunks,
      lastApiFileMeta.totalChunks,
      domTotalTurns
    );

    let changed = false;
    mapped.forEach((apiName, turnId) => {
      apiNameByTurnId.set(turnId, apiName);
      const entry = fileRegistry.get(turnId);
      if (entry && entry.name !== apiName) {
        entry.apiName = apiName;
        entry.name = apiName;
        changed = true;
      }
    });

    slotTurnIdMap.clear();
    const verifiedSlots = matchApiFilesToSlotTurnIds(domTurnsMeta, sourceChunks);
    verifiedSlots.forEach((turnId, slotIdx) => {
      slotTurnIdMap.set(slotIdx, turnId);
    });

    if (changed) renderList(getSearchQuery());
  }

  function mergeApiFilesPayload(files) {
    if (!Array.isArray(files)) return;
    apiFilesList = files.map((f, idx) => ({
      orderIndex: Number(f.orderIndex) || idx + 1,
      slotIndex: idx,
      chunkIndex: Number(f.chunkIndex) || 0,
      id: String(f.id || `slot_${idx}`),
      kind: String(f.kind || 'drive'),
      role: f.role === 'model' ? 'Model' : 'User',
      ts: Number(f.ts) || 0,
      tokens: Number(f.tokens) || 0,
      name: String(f.name || ''),
      size: Number(f.size) || 0,
      error: String(f.error || '')
    }));
  }

  function mergeApiTurnsPayload(turns) {
    if (!Array.isArray(turns)) return;
    apiTurnsList = turns.map((t, idx) => ({
      orderIndex: Number(t.orderIndex) || idx + 1,
      turnIndex: Number.isInteger(Number(t.turnIndex)) ? Number(t.turnIndex) : idx,
      chunkIndex: Number.isInteger(Number(t.chunkIndex)) ? Number(t.chunkIndex) : idx,
      role: t.role === 'model' ? 'Model' : 'User',
      ts: Number(t.ts) || 0,
      preview: String(t.preview || ''),
      fileCount: Number(t.fileCount) || 0
    }));
  }

  function syncAttachmentNamesFromApi() {
    if (typeof window === 'undefined') return;
    const onNamesReady = (event) => {
      window.removeEventListener('ais-tk:attachment-names-ready', onNamesReady);
      try {
        const data = JSON.parse(event.detail);
        if (data && data.ok) {
          if (data.model) setApiModelForCurrentPath(data.model);
          const chunks = Array.isArray(data.fileChunks) ? data.fileChunks : [];
          lastApiFileMeta = {
            totalChunks: Number(data.totalChunks) || 0,
            fileChunks: chunks
          };
          mergeApiFilesPayload(chunks);
          mergeApiTurnsPayload(data.turns);
          applyApiNamesToRegistry();
          updateUiBadge();
          if (modalEl && !modalEl.classList.contains('ais-tk-hidden')) renderList();
          if (data.latestError) {
            checkApiLatestTurnError(data.latestError, data.model);
          }
          refreshDailyLimitUi();
        }
      } catch (_) {}
    };
    const domTurnCount = typeof document !== 'undefined' ? document.querySelectorAll('ms-chat-turn').length : 0;
    window.addEventListener('ais-tk:attachment-names-ready', onNamesReady);
    window.dispatchEvent(
      new CustomEvent('ais-tk:attachment-names-request', {
        detail: JSON.stringify({ domTurnCount })
      })
    );
  }

  let deleteResyncTimer = null;
  function scheduleApiResyncAfterDelete() {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent('ais-tk:invalidate-chat-state'));
    if (deleteResyncTimer !== null) clearTimeout(deleteResyncTimer);
    deleteResyncTimer = setTimeout(() => {
      deleteResyncTimer = null;
      requestFullFilesFromApi();
    }, 450);
  }

  function resetChatState() {
    fileRegistry.clear();
    apiNameByTurnId.clear();
    slotTurnIdMap.clear();
    lastApiFileMeta = { totalChunks: 0, fileChunks: [] };
    apiFilesList = [];
    apiTurnsList = [];
    activeSelectedFileKey = '';
    turboPinnedTurnId = '';
    if (deleteResyncTimer !== null) {
      clearTimeout(deleteResyncTimer);
      deleteResyncTimer = null;
    }
    updateUiBadge();
    renderList('');
  }

  let filesResolveInProgress = false;
  function requestFullFilesFromApi() {
    if (typeof window === 'undefined' || filesResolveInProgress) return;
    filesResolveInProgress = true;
    const domTurnCount = typeof document !== 'undefined' ? document.querySelectorAll('ms-chat-turn').length : 0;
    const timer = setTimeout(() => {
      filesResolveInProgress = false;
      window.removeEventListener('ais-tk:files-list-ready', onReady);
    }, 8000);
    const onReady = (event) => {
      clearTimeout(timer);
      filesResolveInProgress = false;
      window.removeEventListener('ais-tk:files-list-ready', onReady);
      try {
        const data = JSON.parse(event.detail);
        if (data && data.ok && Array.isArray(data.files)) {
          if (data.model) setApiModelForCurrentPath(data.model);
          mergeApiFilesPayload(data.files);
          mergeApiTurnsPayload(data.turns);
          applyApiNamesToRegistry();
          updateUiBadge();
          renderList();
        }
      } catch (_) {}
    };
    window.addEventListener('ais-tk:files-list-ready', onReady);
    window.dispatchEvent(new CustomEvent('ais-tk:files-list-request', { detail: JSON.stringify({ domTurnCount }) }));
  }

  function extractFileInfo(fileChunkEl) {
    if (!fileChunkEl) return null;
    const nameEl = fileChunkEl.querySelector('.name') || fileChunkEl.querySelector('[title]');
    const name = nameEl?.getAttribute('title') || nameEl?.textContent?.trim() || 'Файл без имени';
    const tokens = fileChunkEl.querySelector('.token-count')?.textContent?.trim() || '';
    const icon = fileChunkEl.querySelector('.file-icon')?.textContent?.trim() || 'description';
    const img = fileChunkEl.querySelector('img')?.getAttribute('src') || '';

    return { name, tokens, icon, img };
  }

  function registerTurnFile(turnEl) {
    if (!turnEl || !turnEl.id) return false;
    const fileChunk = turnEl.querySelector('ms-file-chunk, .file-chunk-container');
    if (!fileChunk) return false;

    const fileInfo = extractFileInfo(fileChunk);
    if (!fileInfo) return false;

    const timeEl = turnEl.querySelector('.timestamp');
    const time = timeEl ? timeEl.textContent.trim() : '';
    const isUser = !!turnEl.querySelector('.user, [data-turn-role="User"]');
    const apiName = apiNameByTurnId.get(turnEl.id) || '';

    fileRegistry.set(turnEl.id, {
      turnId: turnEl.id,
      domName: fileInfo.name,
      apiName,
      name: apiName || fileInfo.name,
      tokens: fileInfo.tokens,
      icon: fileInfo.icon,
      img: fileInfo.img,
      time,
      role: isUser ? 'User' : 'Model'
    });

    return true;
  }

  function pruneMissingTurns() {
    let changed = false;
    for (const turnId of fileRegistry.keys()) {
      if (!document.getElementById(turnId)) {
        fileRegistry.delete(turnId);
        changed = true;
      }
    }
    if (changed) {
      updateUiBadge();
      renderList(getSearchQuery());
    }
    return changed;
  }

  function scanVisibleDom() {
    let changed = false;
    const chunks = document.querySelectorAll('ms-file-chunk, .file-chunk-container');
    for (let i = 0; i < chunks.length; i++) {
      const turn = chunks[i].closest('ms-chat-turn');
      if (turn && turn.id && !fileRegistry.has(turn.id)) {
        if (registerTurnFile(turn)) changed = true;
      }
    }

    checkDomRateLimitError();

    if (changed) {
      applyApiNamesToRegistry();
      updateUiBadge();
      renderList(getSearchQuery());
    }
  }

  // Полное сканирование виртуализированных сообщений (только нетекстовые кандидаты)
  async function scanAllTurns() {
    if (isScanning) return;
    exitInputMode();
    scanVisibleDom();

    const scroller = document.querySelector('ms-autoscroll-container');
    // В AI Studio текстовые и tool-сообщения всегда имеют классы .text-chunk-host / .tool-activity-host
    // и не могут содержать <ms-file-chunk>. Фильтрация исключает рендер тяжёлых ответов модели (KaTeX/код).
    const candidates = Array.from(
      document.querySelectorAll('ms-chat-turn:not(.text-chunk-host):not(.tool-activity-host)')
    ).filter((turn) => turn.id && !fileRegistry.has(turn.id));

    if (!scroller || candidates.length === 0) {
      pruneMissingTurns();
      updateUiBadge();
      renderList(getSearchQuery());
      return;
    }

    isScanning = true;
    scanAbortRequested = false;
    showScanProgress(true, 0, candidates.length);

    const originalScrollTop = scroller.scrollTop;

    try {
      for (let i = 0; i < candidates.length; i++) {
        if (scanAbortRequested) break;
        const turn = candidates[i];
        turn.classList.remove('ais-tc-hidden');
        turn.scrollIntoView({ block: 'center' });

        let tc = turn.querySelector('.turn-content');
        for (let wait = 0; wait < 4; wait++) {
          if (scanAbortRequested || (tc && tc.children.length > 0)) break;
          await new Promise((r) => setTimeout(r, 45));
          tc = turn.querySelector('.turn-content');
        }

        registerTurnFile(turn);
        showScanProgress(true, i + 1, candidates.length);
      }
    } finally {
      scroller.scrollTop = originalScrollTop;
      scroller.dispatchEvent(new Event('scroll'));
      isScanning = false;
      scanAbortRequested = false;
      showScanProgress(false);
      pruneMissingTurns();
      updateUiBadge();
      renderList(getSearchQuery());
      scheduleTurboFocusSync();
    }
  }

  function cancelHistoryScan() {
    if (isScanning) scanAbortRequested = true;
  }

  // ==========================================
  // 2. Настройки производительности, Input Mode и Турбо-фокус
  // ==========================================

  const PERF_PREFS_KEY = 'ais-tk-perf-prefs';
  const DEFAULT_PERF_PREFS = Object.freeze({
    turboFocus: true,
    inputIsolation: true,
    disableSpellcheck: true,
    simplifyVisuals: true,
    hideCollapsedThoughts: true,
    topTurnActions: true,
    hideUpgradeCallout: true,
    hideUrlContextNudge: true,
    autoCollapseCodeBlocks: true
  });

  function parsePerfPrefs(rawJson) {
    const out = {
      turboFocus: DEFAULT_PERF_PREFS.turboFocus,
      inputIsolation: DEFAULT_PERF_PREFS.inputIsolation,
      disableSpellcheck: DEFAULT_PERF_PREFS.disableSpellcheck,
      simplifyVisuals: DEFAULT_PERF_PREFS.simplifyVisuals,
      hideCollapsedThoughts: DEFAULT_PERF_PREFS.hideCollapsedThoughts,
      topTurnActions: DEFAULT_PERF_PREFS.topTurnActions,
      hideUpgradeCallout: DEFAULT_PERF_PREFS.hideUpgradeCallout,
      hideUrlContextNudge: DEFAULT_PERF_PREFS.hideUrlContextNudge,
      autoCollapseCodeBlocks: DEFAULT_PERF_PREFS.autoCollapseCodeBlocks
    };
    if (!rawJson || typeof rawJson !== 'string') return out;
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') {
        Object.keys(out).forEach((key) => {
          if (typeof parsed[key] === 'boolean') out[key] = parsed[key];
        });
      }
    } catch (_) {}
    return out;
  }

  function loadPerfPrefs() {
    try {
      return parsePerfPrefs(localStorage.getItem(PERF_PREFS_KEY));
    } catch (_) {
      return parsePerfPrefs('');
    }
  }

  function savePerfPrefs(prefs) {
    try {
      localStorage.setItem(PERF_PREFS_KEY, JSON.stringify(prefs));
    } catch (_) {}
  }

  const LEGACY_STORAGE_PREFIX = 'ais-fn-';
  const CURRENT_STORAGE_PREFIX = 'ais-tk-';

  function migrateLegacyStorage(storage) {
    if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') {
      return 0;
    }
    const legacyKeys = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (typeof k === 'string' && k.startsWith(LEGACY_STORAGE_PREFIX)) {
        legacyKeys.push(k);
      }
    }
    let migrated = 0;
    for (let i = 0; i < legacyKeys.length; i++) {
      const oldKey = legacyKeys[i];
      const newKey = CURRENT_STORAGE_PREFIX + oldKey.slice(LEGACY_STORAGE_PREFIX.length);
      const val = storage.getItem(oldKey);
      if (val !== null && storage.getItem(newKey) === null) {
        storage.setItem(newKey, val);
        migrated++;
      }
      storage.removeItem(oldKey);
    }
    return migrated;
  }

  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    try {
      migrateLegacyStorage(localStorage);
    } catch (_) {}
  }

  let perfPrefs = (typeof window !== 'undefined' && typeof document !== 'undefined') ? loadPerfPrefs() : parsePerfPrefs('');

  // ==========================================
  // 2.5. Сигнализация фоновой вкладки (Favicon + Title + chrome.notifications)
  // ==========================================

  const ALERT_PREFS_KEY = 'ais-tk-bg-alert-prefs';
  const DEFAULT_ALERT_PREFS = Object.freeze({
    tabBadge: true,
    osNotifications: true
  });

  function parseAlertPrefs(rawJson) {
    const out = {
      tabBadge: DEFAULT_ALERT_PREFS.tabBadge,
      osNotifications: DEFAULT_ALERT_PREFS.osNotifications
    };
    if (!rawJson || typeof rawJson !== 'string') return out;
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') {
        Object.keys(out).forEach((key) => {
          if (typeof parsed[key] === 'boolean') out[key] = parsed[key];
        });
      }
    } catch (_) {}
    return out;
  }

  function loadAlertPrefs() {
    try {
      return parseAlertPrefs(localStorage.getItem(ALERT_PREFS_KEY));
    } catch (_) {
      return parseAlertPrefs('');
    }
  }

  function saveAlertPrefs(prefs) {
    try {
      localStorage.setItem(ALERT_PREFS_KEY, JSON.stringify(prefs));
    } catch (_) {}
  }

  let alertPrefs = (typeof window !== 'undefined' && typeof document !== 'undefined') ? loadAlertPrefs() : parseAlertPrefs('');

  const ALERT_TITLE_PREFIXES = Object.freeze({
    generating: '⏳ ',
    done: '✅ ',
    error: '⚠️ '
  });

  function stripAlertTitlePrefix(title) {
    return String(title || '').replace(/^(?:⏳ |✅ |⚠️ )+/, '');
  }

  function formatAlertTitle(baseTitle, status) {
    const clean = stripAlertTitlePrefix(baseTitle);
    const prefix = ALERT_TITLE_PREFIXES[status] || '';
    return prefix ? `${prefix}${clean}` : clean;
  }

  function isRunButtonStopState({ text = '', ariaLabel = '' } = {}) {
    const combined = `${text} ${ariaLabel}`;
    return /\bstop\b|progress_activity|stop_circle/i.test(combined);
  }

  function createTabAlertState(pathname = '') {
    return {
      status: 'idle',
      pathname: String(pathname || ''),
      pendingError: false
    };
  }

  function isNewChatSaveTransition(fromPath, toPath) {
    return (
      /\/prompts\/new_chat(?:\/|$)/.test(String(fromPath || '')) &&
      /\/prompts\/(?!new_chat(?:\/|$))[^/]+/.test(String(toPath || ''))
    );
  }

  function reduceTabAlertState(state, event) {
    const cur = state || createTabAlertState('');
    const ev = event || {};
    const eventPath = ev.pathname !== undefined ? String(ev.pathname || '') : cur.pathname;
    const isHidden = !!ev.isHidden;

    if (ev.type === 'route_change') {
      if (eventPath === cur.pathname) {
        return { state: cur, tabUiStatus: null, notifyKind: null, clearOs: false };
      }
      if (isNewChatSaveTransition(cur.pathname, eventPath)) {
        return {
          state: { ...cur, pathname: eventPath },
          tabUiStatus: null,
          notifyKind: null,
          clearOs: false
        };
      }
      return {
        state: createTabAlertState(eventPath),
        tabUiStatus: 'idle',
        notifyKind: null,
        clearOs: true
      };
    }

    if (ev.type === 'visibility_change') {
      if (!isHidden) {
        const wasFinished = cur.status === 'done' || cur.status === 'error';
        const stuckGenerating = cur.status === 'generating' && ev.isDomActive === false;
        const shouldReset = wasFinished || stuckGenerating;
        const nextState = shouldReset
          ? { status: 'idle', pathname: cur.pathname, pendingError: false }
          : cur;
        return {
          state: nextState,
          tabUiStatus: 'idle',
          notifyKind: null,
          clearOs: wasFinished
        };
      }
      return {
        state: cur,
        tabUiStatus: cur.status === 'idle' ? 'idle' : cur.status,
        notifyKind: null,
        clearOs: false
      };
    }

    if (ev.type === 'start') {
      if (eventPath !== cur.pathname) {
        return { state: cur, tabUiStatus: null, notifyKind: null, clearOs: false };
      }
      if (cur.status === 'generating') {
        return { state: cur, tabUiStatus: null, notifyKind: null, clearOs: false };
      }
      return {
        state: { status: 'generating', pathname: cur.pathname, pendingError: false },
        tabUiStatus: isHidden ? 'generating' : 'idle',
        notifyKind: null,
        clearOs: true
      };
    }

    if (ev.type === 'network_result') {
      const httpStatus = Number(ev.status) || 0;
      const kind = ev.rateLimitKind || 'ok';
      const isErr = httpStatus >= 400 || (kind !== 'ok');
      if (!isErr) {
        return { state: cur, tabUiStatus: null, notifyKind: null, clearOs: false };
      }
      if (cur.status === 'generating') {
        return {
          state: { ...cur, pendingError: true },
          tabUiStatus: null,
          notifyKind: null,
          clearOs: false
        };
      }
      if (cur.status === 'idle' && isHidden) {
        return {
          state: { status: 'error', pathname: cur.pathname, pendingError: false },
          tabUiStatus: 'error',
          notifyKind: 'error',
          clearOs: false
        };
      }
      return { state: cur, tabUiStatus: null, notifyKind: null, clearOs: false };
    }

    if (ev.type === 'finish') {
      if (eventPath !== cur.pathname || cur.status !== 'generating') {
        return { state: cur, tabUiStatus: null, notifyKind: null, clearOs: false };
      }
      const nextStatus = (cur.pendingError || ev.hasDomError) ? 'error' : 'done';
      if (!isHidden) {
        return {
          state: createTabAlertState(cur.pathname),
          tabUiStatus: 'idle',
          notifyKind: null,
          clearOs: false
        };
      }
      return {
        state: { status: nextStatus, pathname: cur.pathname, pendingError: false },
        tabUiStatus: nextStatus,
        notifyKind: nextStatus,
        clearOs: false
      };
    }

    return { state: cur, tabUiStatus: null, notifyKind: null, clearOs: false };
  }

  const FAVICON_COLORS = Object.freeze({
    generating: '#fbbc04',
    done: '#34a853',
    error: '#ea4335'
  });

  let alertMachineState = createTabAlertState(typeof window !== 'undefined' ? window.location.pathname : '');
  let desiredTabUiStatus = 'idle';
  let cleanBaseTitle = typeof document !== 'undefined' ? stripAlertTitlePrefix(document.title) : '';
  let applyingOwnTitle = false;
  let titleObserver = null;
  let headTitleObserver = null;
  let runBtnObserver = null;
  let observedPromptBox = null;
  let genDomCheckTimer = null;
  let genFinishDebounceTimer = null;
  let genRpcFinishTimer = null;
  let alertFaviconRenderToken = 0;
  let workerBgState = null;
  let syncBgStateHandler = null;

  function resolveBackgroundState(bgFromWorker, domFallback) {
    return typeof bgFromWorker === 'boolean' ? bgFromWorker : !!domFallback;
  }

  function isPageInBackground() {
    if (typeof document === 'undefined') return false;
    const domBg = !!document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus());
    return resolveBackgroundState(workerBgState, domBg);
  }

  function refreshBackgroundStateFromWorker() {
    try {
      chrome.runtime.sendMessage({ type: 'ais-tk:query-bg-state' }, (response) => {
        if (chrome.runtime.lastError || !response) return;
        if (typeof response.isBackground === 'boolean') {
          workerBgState = response.isBackground;
          if (typeof syncBgStateHandler === 'function') syncBgStateHandler();
        }
      });
    } catch (_) {}
  }
  const originalFaviconHrefs = new Map();
  const generatedFaviconUrls = new Set();
  const cachedBadgedFavicons = new Map();

  function captureOriginalFavicons() {
    if (typeof document === 'undefined' || !document.head) return [];
    const links = Array.from(document.head.querySelectorAll('link[rel*="icon"]'));
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      const href = link.getAttribute('href') || link.href || '';
      if (href && !generatedFaviconUrls.has(href) && !originalFaviconHrefs.has(link)) {
        originalFaviconHrefs.set(link, href);
      }
    }
    return links;
  }

  function restoreOriginalFavicons() {
    originalFaviconHrefs.forEach((origHref, link) => {
      if (link && link.isConnected) {
        if ((link.getAttribute('href') || '') !== origHref) {
          link.setAttribute('href', origHref);
        }
      }
    });
  }

  function pickSourceFaviconHref(links) {
    let fallback = '';
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      const rel = String(link.getAttribute('rel') || '').toLowerCase();
      const orig = originalFaviconHrefs.get(link) || link.getAttribute('href') || '';
      if (!orig || generatedFaviconUrls.has(orig)) continue;
      const sizes = String(link.getAttribute('sizes') || '');
      if (rel === 'icon' && (sizes === '64x64' || sizes === '32x32')) return orig;
      if (!fallback && rel === 'icon') fallback = orig;
    }
    if (fallback) return fallback;
    const first = links[0];
    return first ? (originalFaviconHrefs.get(first) || '') : '';
  }

  function drawBadgedFaviconOnCanvas(img, status) {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    if (img) {
      ctx.drawImage(img, 0, 0, size, size);
    } else {
      ctx.fillStyle = '#1e1f20';
      ctx.beginPath();
      ctx.roundRect(2, 2, size - 4, size - 4, 14);
      ctx.fill();
      ctx.fillStyle = '#8ab4f8';
      ctx.font = 'bold 30px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('AI', size / 2, size / 2);
    }

    const dotColor = FAVICON_COLORS[status] || FAVICON_COLORS.done;
    const cx = 48;
    const cy = 48;
    ctx.fillStyle = '#1e1f20';
    ctx.beginPath();
    ctx.arc(cx, cy, 16, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = dotColor;
    ctx.beginPath();
    ctx.arc(cx, cy, 12.5, 0, Math.PI * 2);
    ctx.fill();

    return canvas.toDataURL('image/png');
  }

  function applyFaviconDataUrl(links, dataUrl) {
    if (!dataUrl) return;
    generatedFaviconUrls.add(dataUrl);
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      if (link && link.isConnected && (link.getAttribute('href') || '') !== dataUrl) {
        link.setAttribute('href', dataUrl);
      }
    }
  }

  function syncFaviconBadge(status) {
    if (typeof document === 'undefined' || !document.head) return;
    alertFaviconRenderToken++;
    const token = alertFaviconRenderToken;

    if (status === 'idle' || !alertPrefs.tabBadge) {
      restoreOriginalFavicons();
      return;
    }

    const links = captureOriginalFavicons();
    if (!links.length) return;

    const cached = cachedBadgedFavicons.get(status);
    if (cached) {
      applyFaviconDataUrl(links, cached);
      return;
    }

    const srcHref = pickSourceFaviconHref(links);
    if (!srcHref) {
      const fallbackUrl = drawBadgedFaviconOnCanvas(null, status);
      if (fallbackUrl) {
        cachedBadgedFavicons.set(status, fallbackUrl);
        applyFaviconDataUrl(links, fallbackUrl);
      }
      return;
    }

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (token !== alertFaviconRenderToken || desiredTabUiStatus !== status || !alertPrefs.tabBadge) return;
      try {
        const dataUrl = drawBadgedFaviconOnCanvas(img, status);
        if (dataUrl) {
          cachedBadgedFavicons.set(status, dataUrl);
          applyFaviconDataUrl(captureOriginalFavicons(), dataUrl);
        }
      } catch (_) {
        const fallbackUrl = drawBadgedFaviconOnCanvas(null, status);
        if (fallbackUrl) applyFaviconDataUrl(captureOriginalFavicons(), fallbackUrl);
      }
    };
    img.onerror = () => {
      if (token !== alertFaviconRenderToken || desiredTabUiStatus !== status || !alertPrefs.tabBadge) return;
      const fallbackUrl = drawBadgedFaviconOnCanvas(null, status);
      if (fallbackUrl) {
        cachedBadgedFavicons.set(status, fallbackUrl);
        applyFaviconDataUrl(captureOriginalFavicons(), fallbackUrl);
      }
    };
    img.src = srcHref;
  }

  function syncTitleBadge(status) {
    if (typeof document === 'undefined') return;
    const effective = alertPrefs.tabBadge ? status : 'idle';
    const nextTitle = formatAlertTitle(cleanBaseTitle, effective);
    if (document.title !== nextTitle) {
      applyingOwnTitle = true;
      try {
        document.title = nextTitle;
      } finally {
        applyingOwnTitle = false;
      }
    }
  }

  function applyTabAlertUi(status) {
    desiredTabUiStatus = status || 'idle';
    syncTitleBadge(desiredTabUiStatus);
    syncFaviconBadge(desiredTabUiStatus);
  }

  function dispatchAlertOutcome(outcome) {
    alertMachineState = outcome.state;
    if (outcome.tabUiStatus !== null) {
      applyTabAlertUi(outcome.tabUiStatus);
    }
    if (outcome.clearOs) {
      try {
        chrome.runtime.sendMessage({ type: 'ais-tk:clear-notify' });
      } catch (_) {}
    }
    if (outcome.notifyKind && alertPrefs.osNotifications) {
      const shortChatTitle = cleanBaseTitle.replace(/\s*\|\s*Google AI Studio$/i, '').trim() || 'Google AI Studio';
      try {
        chrome.runtime.sendMessage({
          type: 'ais-tk:notify',
          kind: outcome.notifyKind,
          title: shortChatTitle,
          message:
            outcome.notifyKind === 'error'
              ? 'Ошибка или достигнут лимит модели'
              : 'Модель завершила ответ'
        });
      } catch (_) {}
    }
  }

  function clearAlertFinishTimers() {
    if (genFinishDebounceTimer !== null) {
      clearTimeout(genFinishDebounceTimer);
      genFinishDebounceTimer = null;
    }
    if (genRpcFinishTimer !== null) {
      clearTimeout(genRpcFinishTimer);
      genRpcFinishTimer = null;
    }
  }

  function handleAlertPathnameChange(pathname) {
    if (!isNewChatSaveTransition(alertMachineState.pathname, pathname)) {
      clearAlertFinishTimers();
    }
    dispatchAlertOutcome(
      reduceTabAlertState(alertMachineState, {
        type: 'route_change',
        pathname,
        isHidden: isPageInBackground()
      })
    );
  }

  function handleAlertNetworkEvent({ status = 200, rateLimitKind = 'ok' } = {}) {
    const httpStatus = Number(status) || 0;
    const isOk = httpStatus >= 200 && httpStatus < 400 && (!rateLimitKind || rateLimitKind === 'ok');
    dispatchAlertOutcome(
      reduceTabAlertState(alertMachineState, {
        type: 'network_result',
        status,
        rateLimitKind,
        pathname: typeof window !== 'undefined' ? window.location.pathname : '',
        isHidden: isPageInBackground()
      })
    );
    if (isOk && alertMachineState.status === 'generating' && genRpcFinishTimer === null) {
      genRpcFinishTimer = setTimeout(() => {
        genRpcFinishTimer = null;
        if (alertMachineState.status !== 'generating') return;
        dispatchAlertOutcome(
          reduceTabAlertState(alertMachineState, {
            type: 'finish',
            pathname: typeof window !== 'undefined' ? window.location.pathname : '',
            isHidden: isPageInBackground(),
            hasDomError: hasLatestTurnModelError()
          })
        );
      }, 1800);
    }
  }

  function resolveDomGeneratingState({
    runBtnPresent = false,
    runBtnStop = false,
    hasLastTurnMarker = false
  } = {}) {
    if (runBtnPresent) return !!runBtnStop;
    return !!hasLastTurnMarker;
  }

  function isRunButtonCurrentlyStop() {
    if (typeof document === 'undefined') return false;
    const runBtn = document.querySelector('ms-run-button button') || document.querySelector('ms-run-button');
    if (!runBtn) return false;
    return isRunButtonStopState({
      text: runBtn.textContent || '',
      ariaLabel: runBtn.getAttribute('aria-label') || ''
    });
  }

  function isDomGeneratingActive() {
    if (typeof document === 'undefined') return false;
    const runBtn = document.querySelector('ms-run-button button') || document.querySelector('ms-run-button');
    const runBtnPresent = !!runBtn;
    const runBtnStop = runBtnPresent
      ? isRunButtonStopState({
          text: runBtn.textContent || '',
          ariaLabel: runBtn.getAttribute('aria-label') || ''
        })
      : false;
    const turns = document.querySelectorAll('ms-chat-turn');
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const hasLastTurnMarker = !!(
      lastTurn &&
      lastTurn.querySelector &&
      lastTurn.querySelector('.initial-working-trace, .animate-shimmer, .container.generating')
    );
    return resolveDomGeneratingState({ runBtnPresent, runBtnStop, hasLastTurnMarker });
  }

  function hasLatestTurnModelError() {
    if (typeof document === 'undefined') return false;
    const turns = document.querySelectorAll('ms-chat-turn');
    if (!turns.length) return false;
    const lastTurn = turns[turns.length - 1];
    return !!lastTurn.querySelector('.model-error');
  }

  function checkGenerationDomState() {
    const pathname = typeof window !== 'undefined' ? window.location.pathname : '';
    const isHidden = isPageInBackground();
    const runStop = isRunButtonCurrentlyStop();
    if (isDomGeneratingActive()) {
      if (runStop || genRpcFinishTimer === null) {
        clearAlertFinishTimers();
      }
      dispatchAlertOutcome(
        reduceTabAlertState(alertMachineState, {
          type: 'start',
          pathname,
          isHidden
        })
      );
      return;
    }

    if (alertMachineState.status === 'generating' && genFinishDebounceTimer === null) {
      genFinishDebounceTimer = setTimeout(() => {
        genFinishDebounceTimer = null;
        if (isDomGeneratingActive()) return;
        if (genRpcFinishTimer !== null) {
          clearTimeout(genRpcFinishTimer);
          genRpcFinishTimer = null;
        }
        dispatchAlertOutcome(
          reduceTabAlertState(alertMachineState, {
            type: 'finish',
            pathname: typeof window !== 'undefined' ? window.location.pathname : '',
            isHidden: isPageInBackground(),
            hasDomError: hasLatestTurnModelError()
          })
        );
      }, 180);
    }
  }

  function scheduleGenerationDomCheck() {
    if (genDomCheckTimer !== null) return;
    genDomCheckTimer = setTimeout(() => {
      genDomCheckTimer = null;
      checkGenerationDomState();
    }, 0);
  }

  function attachTitleElementObserver() {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const titleNode = document.querySelector('title');
    if (!titleNode) return;
    if (titleObserver) titleObserver.disconnect();
    titleObserver = new MutationObserver(() => {
      if (applyingOwnTitle) return;
      cleanBaseTitle = stripAlertTitlePrefix(document.title);
      if (desiredTabUiStatus !== 'idle' && alertPrefs.tabBadge) {
        syncTitleBadge(desiredTabUiStatus);
      }
    });
    titleObserver.observe(titleNode, { childList: true, characterData: true, subtree: true });
  }

  function ensureRunButtonObserver() {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const promptBox = document.querySelector('ms-prompt-box');
    if (!promptBox || (promptBox === observedPromptBox && observedPromptBox.isConnected)) return;
    if (runBtnObserver) runBtnObserver.disconnect();
    observedPromptBox = promptBox;
    runBtnObserver = new MutationObserver(() => {
      scheduleGenerationDomCheck();
    });
    runBtnObserver.observe(promptBox, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-label', 'class']
    });
  }

  function setupBackgroundAlertController() {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    cleanBaseTitle = stripAlertTitlePrefix(document.title);
    attachTitleElementObserver();
    if (document.head && !headTitleObserver) {
      headTitleObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'TITLE') {
              attachTitleElementObserver();
              cleanBaseTitle = stripAlertTitlePrefix(document.title);
              if (desiredTabUiStatus !== 'idle' && alertPrefs.tabBadge) {
                syncTitleBadge(desiredTabUiStatus);
              }
            }
          }
        }
      });
      headTitleObserver.observe(document.head, { childList: true });
    }
    ensureRunButtonObserver();
    const syncBgState = () => {
      const domActive = isDomGeneratingActive();
      const hiddenNow = isPageInBackground();
      dispatchAlertOutcome(
        reduceTabAlertState(alertMachineState, {
          type: 'visibility_change',
          pathname: typeof window !== 'undefined' ? window.location.pathname : '',
          isHidden: hiddenNow,
          isDomActive: domActive
        })
      );
      if (hiddenNow && alertMachineState.status === 'generating' && !domActive) {
        checkGenerationDomState();
      }
    };
    syncBgStateHandler = syncBgState;
    const onLocalFocusSignal = () => {
      syncBgState();
      refreshBackgroundStateFromWorker();
    };
    document.addEventListener('visibilitychange', onLocalFocusSignal);
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', onLocalFocusSignal);
      window.addEventListener('focus', onLocalFocusSignal);
    }
    refreshBackgroundStateFromWorker();
  }

  function applySpellcheckSetting(disable) {
    if (typeof document === 'undefined') return;
    const fields = document.querySelectorAll('ms-prompt-box textarea, ms-prompt-box [contenteditable="true"]');
    for (let i = 0; i < fields.length; i++) {
      const el = fields[i];
      if (disable) {
        if (el.getAttribute('spellcheck') !== 'false') el.setAttribute('spellcheck', 'false');
        if (el.spellcheck !== false) el.spellcheck = false;
      } else {
        if (el.getAttribute('spellcheck') === 'false') el.removeAttribute('spellcheck');
        if (el.spellcheck !== true) el.spellcheck = true;
      }
    }
  }

  function applyPerfPrefsToDom() {
    if (typeof document === 'undefined') return;
    const rootEl = document.documentElement;
    rootEl.classList.toggle('ais-opt-visual', !!perfPrefs.simplifyVisuals);
    rootEl.classList.toggle('ais-opt-collapsed-thoughts', !!perfPrefs.hideCollapsedThoughts);
    rootEl.classList.toggle('ais-opt-top-actions', !!perfPrefs.topTurnActions);
    rootEl.classList.toggle('ais-opt-hide-upgrade', !!perfPrefs.hideUpgradeCallout);
    rootEl.classList.toggle('ais-opt-hide-url-nudge', !!perfPrefs.hideUrlContextNudge);
    applySpellcheckSetting(!!perfPrefs.disableSpellcheck);
    if (!perfPrefs.inputIsolation) exitInputMode();
    syncTurboFocus();
    scheduleCodeBlockFoldSync(60);
  }

  // ---- Автосворачивание ms-code-block через нативный mat-expansion-panel ----
  const userExpandedCodeBlocks = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
  let codeBlockFoldTimer = null;

  function selectCodeBlockIndicesToCollapse(
    blocksMeta,
    { enabled = true, lastTurnIndex = -1, lastTurnIsModel = false } = {}
  ) {
    const toCollapse = new Set();
    if (!enabled || !Array.isArray(blocksMeta) || blocksMeta.length === 0) return toCollapse;
    const keepTurnIdx = lastTurnIsModel && lastTurnIndex >= 0 ? lastTurnIndex : -1;
    for (let i = 0; i < blocksMeta.length; i++) {
      const m = blocksMeta[i];
      if (!m || !m.isExpanded || m.userPinned) continue;
      if (m.isModelTurn && m.turnIndex === keepTurnIdx) continue;
      toCollapse.add(i);
    }
    return toCollapse;
  }

  function isModelTurnElement(turnEl) {
    if (!turnEl) return false;
    if (turnEl.classList && turnEl.classList.contains('agent-turn')) return true;
    return !!(turnEl.querySelector && turnEl.querySelector('.chat-turn-container.model, .model'));
  }

  function syncCodeBlockFolding() {
    if (typeof document === 'undefined' || !perfPrefs.autoCollapseCodeBlocks) return;
    const turns = Array.from(document.querySelectorAll('ms-chat-turn'));
    if (turns.length === 0) return;
    const turnIndexMap = new Map();
    for (let i = 0; i < turns.length; i++) turnIndexMap.set(turns[i], i);

    const lastTurnIndex = turns.length - 1;
    const lastTurnIsModel = isModelTurnElement(turns[lastTurnIndex]);

    const codeBlocks = Array.from(document.querySelectorAll('ms-code-block'));
    if (codeBlocks.length === 0) return;

    const meta = [];
    const collapseBtns = [];
    for (let i = 0; i < codeBlocks.length; i++) {
      const cb = codeBlocks[i];
      const turn = cb.closest ? cb.closest('ms-chat-turn') : null;
      const turnIndex = turn && turnIndexMap.has(turn) ? turnIndexMap.get(turn) : -1;
      const panel = cb.querySelector ? cb.querySelector('mat-expansion-panel') : null;
      const btn = cb.querySelector ? cb.querySelector('button[aria-label="Collapse code snippet"]') : null;
      meta.push({
        turnIndex,
        isModelTurn: isModelTurnElement(turn),
        isExpanded: !!(panel && panel.classList.contains('mat-expanded') && btn),
        userPinned: !!(userExpandedCodeBlocks && userExpandedCodeBlocks.has(cb))
      });
      collapseBtns.push(btn);
    }

    const toCollapse = selectCodeBlockIndicesToCollapse(meta, {
      enabled: !!perfPrefs.autoCollapseCodeBlocks,
      lastTurnIndex,
      lastTurnIsModel
    });
    toCollapse.forEach((idx) => {
      const btn = collapseBtns[idx];
      if (btn && typeof btn.click === 'function') btn.click();
    });
  }

  function scheduleCodeBlockFoldSync(delayMs = 180) {
    if (codeBlockFoldTimer !== null) clearTimeout(codeBlockFoldTimer);
    codeBlockFoldTimer = setTimeout(() => {
      codeBlockFoldTimer = null;
      syncCodeBlockFolding();
    }, delayMs);
  }

  function setupCodeBlockFoldWatcher() {
    if (typeof document === 'undefined' || !userExpandedCodeBlocks) return;
    document.addEventListener(
      'click',
      (e) => {
        if (!e.isTrusted || !e.target || !e.target.closest) return;
        const cb = e.target.closest('ms-code-block');
        if (!cb) return;
        const btn = e.target.closest('button');
        const aria = String((btn && btn.getAttribute('aria-label')) || '').toLowerCase();
        if (aria.includes('collapse code')) {
          userExpandedCodeBlocks.delete(cb);
        } else if (aria.includes('expand code') || e.target.closest('mat-expansion-panel-header')) {
          const panel = cb.querySelector('mat-expansion-panel');
          if (panel && !panel.classList.contains('mat-expanded')) {
            userExpandedCodeBlocks.add(cb);
          }
        }
      },
      true
    );
  }

  // Порог «настоящей» высоты turn. Виртуализатор AI Studio держит неотрисованные
  // сообщения болванками высотой ~90–134 px. Изолировать нужно весь список, включая
  // болванки (с их текущей высотой) — иначе полный Layout при вводе остаётся дорогим.
  const REAL_TURN_MIN_H = 200;
  const MIN_TOTAL_TURNS_FOR_INPUT = 12;

  function shouldEnterInputMode({ totalTurns = 0, realTurns = 0, mountedTurns = 0 } = {}) {
    if (totalTurns < MIN_TOTAL_TURNS_FOR_INPUT) return false;
    return realTurns >= 2 || mountedTurns >= 4;
  }

  function isSubmitKeyEvent({ key = '', shiftKey = false, ctrlKey = false, metaKey = false } = {}) {
    return key === 'Enter' && (!shiftKey || ctrlKey || metaKey);
  }

  let inputModePending = false;

  // Первый символ не должен ждать синхронного замера ~90 turn: откладываем
  // включение изоляции на кадр, чтобы нажатие отрисовалось сразу.
  function scheduleEnterInputMode() {
    if (!perfPrefs.inputIsolation) return;
    if (inputModePending) return;
    if (document.documentElement.classList.contains('ais-input-mode')) return;
    inputModePending = true;
    requestAnimationFrame(() => {
      setTimeout(() => {
        inputModePending = false;
        enterInputMode();
      }, 0);
    });
  }

  function enterInputMode() {
    if (!perfPrefs.inputIsolation || isScanning || document.documentElement.classList.contains('ais-input-mode')) return;
    if (!document.activeElement?.closest?.('ms-prompt-box')) return;
    const turns = document.querySelectorAll('ms-chat-turn');
    if (turns.length < MIN_TOTAL_TURNS_FOR_INPUT) return;

    const toIsolate = [];
    let realTurns = 0;
    let mountedTurns = 0;

    // Фаза 1: пакетное чтение геометрии без модификации DOM (0 layout thrashing)
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      const rect = turn.getBoundingClientRect();
      if (rect.height >= REAL_TURN_MIN_H) realTurns++;
      const tc = turn.querySelector('.turn-content');
      if (tc && tc.childElementCount > 0) mountedTurns++;
      if (rect.height > 0) {
        toIsolate.push({ turn, h: Math.max(60, Math.round(rect.height)) });
      }
    }

    // Чат ещё не дорисован: почти все turn — пустые болванки. Ждём первой отрисовки.
    if (!shouldEnterInputMode({ totalTurns: turns.length, realTurns, mountedTurns })) return;
    if (toIsolate.length === 0) return;

    // Фаза 2: пакетная запись точных высот и классов изоляции
    for (let i = 0; i < toIsolate.length; i++) {
      const item = toIsolate[i];
      item.turn.style.setProperty('--ais-turn-h', `${item.h}px`);
      item.turn.classList.add('ais-cv-offscreen');
    }

    document.documentElement.classList.add('ais-input-mode');
  }

  function exitInputMode() {
    inputModePending = false;
    if (!document.documentElement.classList.contains('ais-input-mode')) return;
    document.documentElement.classList.remove('ais-input-mode');
    const locked = document.querySelectorAll('ms-chat-turn.ais-cv-offscreen');
    for (let i = 0; i < locked.length; i++) {
      locked[i].classList.remove('ais-cv-offscreen');
      locked[i].style.removeProperty('--ais-turn-h');
    }
  }

  // ---- Турбо-фокус ленты: скрываем .turn-content старых ходов за пределами
  // последних 4 обменов и окна viewport +- 800px с сохранением заглушки высоты ----
  const TURBO_MIN_TURNS = 16;
  const TURBO_KEEP_EXCHANGES = 4;
  const TURBO_KEEP_TURNS_FALLBACK = 8;
  const TURBO_BUFFER_PX = 800;

  function selectTurboHiddenIndices(turnsMeta, {
    enabled = true,
    viewportHeight = 900,
    bufferPx = TURBO_BUFFER_PX,
    keepLastExchanges = TURBO_KEEP_EXCHANGES,
    keepLastTurnsFallback = TURBO_KEEP_TURNS_FALLBACK,
    minTurns = TURBO_MIN_TURNS
  } = {}) {
    const hidden = new Set();
    if (!enabled || !Array.isArray(turnsMeta) || turnsMeta.length < minTurns) return hidden;

    const protectedExchanges = new Set();
    let hasExchangeKeys = false;
    for (let i = turnsMeta.length - 1; i >= 0; i--) {
      const ex = turnsMeta[i] && turnsMeta[i].exchangeKey;
      if (ex !== null && ex !== undefined && ex !== '') {
        hasExchangeKeys = true;
        if (protectedExchanges.size < keepLastExchanges) {
          protectedExchanges.add(ex);
        }
      }
    }

    const fallbackStartIdx = Math.max(0, turnsMeta.length - keepLastTurnsFallback);

    for (let i = 0; i < turnsMeta.length; i++) {
      const item = turnsMeta[i];
      if (!item || item.isProtected) continue;
      if (hasExchangeKeys) {
        if (item.exchangeKey !== null && item.exchangeKey !== undefined && item.exchangeKey !== '' && protectedExchanges.has(item.exchangeKey)) {
          continue;
        }
        if ((item.exchangeKey === null || item.exchangeKey === undefined || item.exchangeKey === '') && i >= fallbackStartIdx) {
          continue;
        }
      } else if (i >= fallbackStartIdx) {
        continue;
      }

      const h = Number(item.height) || 0;
      if (h <= 0) continue;
      const inWindow = item.bottom >= -bufferPx && item.top <= viewportHeight + bufferPx;
      if (!inWindow) hidden.add(i);
    }
    return hidden;
  }

  let turboPinnedTurnId = '';
  let turboSyncTimer = null;
  let turboLastRunAt = 0;
  let turboScrollRaf = 0;

  function unhideTurnElement(turn) {
    if (!turn) return;
    if (turn.classList.contains('ais-tc-hidden')) {
      turn.classList.remove('ais-tc-hidden');
    }
    const vsc = turn.querySelector('.virtual-scroll-container[data-ais-turbo-min-h="1"]');
    if (vsc) {
      vsc.style.removeProperty('min-height');
      delete vsc.dataset.aisTurboMinH;
    }
  }

  function clearTurboFocus() {
    if (typeof document === 'undefined') return;
    const hiddenTurns = document.querySelectorAll('ms-chat-turn.ais-tc-hidden');
    for (let i = 0; i < hiddenTurns.length; i++) {
      unhideTurnElement(hiddenTurns[i]);
    }
  }

  function syncTurboFocus() {
    if (typeof document === 'undefined') return;
    if (isScanning || !perfPrefs.turboFocus) {
      clearTurboFocus();
      return;
    }

    const turns = document.querySelectorAll('ms-chat-turn');
    if (turns.length < TURBO_MIN_TURNS) {
      clearTurboFocus();
      return;
    }

    const exchangeIds = new Map();
    const turnsMeta = new Array(turns.length);
    const vscToFix = new Array(turns.length);

    // Фаза 1: пакетное чтение геометрии
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      const exchange = turn.closest('.chat-turn-exchange');
      let exchangeKey = null;
      if (exchange) {
        if (!exchangeIds.has(exchange)) exchangeIds.set(exchange, exchangeIds.size + 1);
        exchangeKey = exchangeIds.get(exchange);
      }

      const rect = turn.getBoundingClientRect();
      const isProtected =
        (!!turboPinnedTurnId && turn.id === turboPinnedTurnId) ||
        !!turn.querySelector('.initial-working-trace, .animate-shimmer, .container.generating');

      let needMinH = 0;
      if (!turn.classList.contains('ais-tc-hidden')) {
        const vsc = turn.querySelector('.virtual-scroll-container');
        if (vsc) {
          const ph = vsc.firstElementChild;
          const phH = ph && !ph.classList.contains('turn-content') ? parseFloat(ph.style.height) : NaN;
          const vscRect = vsc.getBoundingClientRect();
          if (vscRect.height > 0 && (!Number.isFinite(phH) || Math.abs(phH - vscRect.height) > 2)) {
            needMinH = Math.round(vscRect.height);
            vscToFix[i] = vsc;
          }
        }
      }

      turnsMeta[i] = {
        index: i,
        exchangeKey,
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        isProtected,
        needMinH
      };
    }

    const hiddenSet = selectTurboHiddenIndices(turnsMeta, {
      enabled: !!perfPrefs.turboFocus,
      viewportHeight: window.innerHeight || 900
    });

    // Фаза 2: пакетная запись изменений состояния
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      const shouldHide = hiddenSet.has(i);
      const isHidden = turn.classList.contains('ais-tc-hidden');
      if (shouldHide && !isHidden) {
        if (vscToFix[i] && turnsMeta[i].needMinH > 0) {
          vscToFix[i].style.minHeight = `${turnsMeta[i].needMinH}px`;
          vscToFix[i].dataset.aisTurboMinH = '1';
        }
        turn.classList.add('ais-tc-hidden');
      } else if (!shouldHide && isHidden) {
        unhideTurnElement(turn);
      }
    }
    turboLastRunAt = Date.now();
  }

  function scheduleTurboFocusSync(delayMs = 90) {
    if (turboSyncTimer !== null) clearTimeout(turboSyncTimer);
    turboSyncTimer = setTimeout(() => {
      turboSyncTimer = null;
      syncTurboFocus();
    }, delayMs);
  }

  function onScrollerScroll() {
    if (!perfPrefs.turboFocus || isScanning) return;
    if (!turboScrollRaf) {
      turboScrollRaf = requestAnimationFrame(() => {
        turboScrollRaf = 0;
        if (Date.now() - turboLastRunAt >= 90) {
          syncTurboFocus();
        }
      });
    }
    scheduleTurboFocusSync(130);
  }

  function setupInputModeController() {
    // Включаем изоляцию только по реальному вводу: AI Studio сам фокусирует поле
    // промпта при загрузке, поэтому focusin без ввода — не сигнал для content-visibility.
    document.addEventListener(
      'keydown',
      (e) => {
        if (!e.isTrusted) return;
        const inPrompt = !!e.target?.closest?.('ms-prompt-box');
        if (inPrompt) {
          if (isSubmitKeyEvent(e)) {
            exitInputMode();
            scheduleCodeBlockFoldSync(120);
            return;
          }
          if (!e.ctrlKey && !e.metaKey) {
            scheduleEnterInputMode();
          }
        }
      },
      true
    );

    document.addEventListener(
      'input',
      (e) => {
        if (!e.isTrusted) return;
        if (e.target?.closest?.('ms-prompt-box')) {
          applySpellcheckSetting(!!perfPrefs.disableSpellcheck);
          scheduleEnterInputMode();
        }
      },
      true
    );

    window.addEventListener('wheel', () => exitInputMode(), { passive: true, capture: true });
    window.addEventListener('touchmove', () => exitInputMode(), { passive: true, capture: true });

    document.addEventListener(
      'mousedown',
      (e) => {
        if (!e.target?.closest?.('ms-prompt-box, #ais-tk-root') || e.target?.closest?.('ms-run-button')) {
          exitInputMode();
          if (e.target?.closest?.('ms-run-button')) scheduleCodeBlockFoldSync(120);
        }
      },
      true
    );

    window.addEventListener(
      'keydown',
      (e) => {
        const navKey =
          e.key === 'ArrowUp' ||
          e.key === 'ArrowDown' ||
          e.key === 'Home' ||
          e.key === 'End' ||
          e.key === ' ' ||
          e.key === 'Spacebar';
        // Стрелки/пробел/Home в поле промпта — это правка текста, а не скролл чата.
        const inPrompt = !!e.target?.closest?.('ms-prompt-box');
        if (
          e.key === 'PageUp' ||
          e.key === 'PageDown' ||
          (navKey && !inPrompt) ||
          ((e.ctrlKey || e.metaKey) &&
            (e.code === 'KeyF' || e.key === 'f' || e.key === 'Home' || e.key === 'End'))
        ) {
          exitInputMode();
        }
      },
      true
    );
  }

  // ==========================================
  // 3. Отслеживание мутаций DOM (Удаление / Добавление) и SPA-переходов
  // ==========================================

  let idleScanHandle = null;
  function scheduleIdleScan() {
    if (idleScanHandle !== null) return;
    const run = () => {
      idleScanHandle = null;
      scanVisibleDom();
    };
    if (typeof window.requestIdleCallback === 'function') {
      idleScanHandle = window.requestIdleCallback(run, { timeout: 500 });
    } else {
      idleScanHandle = setTimeout(run, 120);
    }
  }

  let observedChatEl = null;
  let observedScrollerEl = null;
  let lastKnownPathname = typeof window !== 'undefined' ? window.location.pathname : '';
  let rebindTimer = null;

  function isFileRelevantNode(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    return (
      node.matches?.('ms-chat-turn, ms-file-chunk, .file-chunk-container, .model-error') ||
      !!node.querySelector?.('ms-file-chunk, .file-chunk-container, .model-error')
    );
  }

  function isGenStatusNode(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    return !!(
      node.matches?.('.initial-working-trace, .animate-shimmer') ||
      node.querySelector?.('.initial-working-trace, .animate-shimmer')
    );
  }

  const observer = typeof MutationObserver !== 'undefined'
    ? new MutationObserver((mutations) => {
        let needsPrune = false;
        let needsScan = false;
        let needsRebind = false;
        let needsTurbo = false;
        let needsGenCheck = false;

        for (const mutation of mutations) {
          if (mutation.removedNodes.length > 0) {
            for (const node of mutation.removedNodes) {
              if (node.nodeType === Node.ELEMENT_NODE) {
                if (!needsGenCheck && isGenStatusNode(node)) needsGenCheck = true;
                if (node.matches?.('ms-chat-turn')) {
                  needsTurbo = true;
                  needsPrune = true;
                  fileRegistry.delete(node.id);
                  apiNameByTurnId.delete(node.id);
                  slotTurnIdMap.clear();
                } else if (node.querySelector?.('ms-chat-turn')) {
                  needsTurbo = true;
                  needsPrune = true;
                  slotTurnIdMap.clear();
                  node.querySelectorAll('ms-chat-turn').forEach((t) => {
                    fileRegistry.delete(t.id);
                    apiNameByTurnId.delete(t.id);
                  });
                }
              }
            }
          }

          if (mutation.addedNodes.length > 0) {
            for (const node of mutation.addedNodes) {
              if (node.nodeType !== Node.ELEMENT_NODE) continue;
              if (!needsGenCheck && isGenStatusNode(node)) needsGenCheck = true;
              if (observedChatEl === document.body && (node.matches?.('.chat-session-content') || node.querySelector?.('.chat-session-content'))) {
                needsRebind = true;
              }
              if (node.matches?.('ms-chat-turn, .chat-turn-exchange, ms-code-block') || node.querySelector?.('ms-chat-turn, ms-code-block')) {
                needsTurbo = true;
              }
              if (node.matches?.('.initial-working-trace, .spin') || node.querySelector?.('.initial-working-trace')) {
                exitInputMode();
              }
              if (node.matches?.('ms-upgrade-options-callout')) {
                inspectUpgradeCallout(node);
              } else if (!node.matches?.('ms-chat-session, ms-chunk-editor')) {
                node.querySelectorAll?.('ms-upgrade-options-callout').forEach(inspectUpgradeCallout);
              }
              if (!needsScan && isFileRelevantNode(node)) {
                needsScan = true;
              }
            }
          }
        }

        if (needsRebind) scheduleRebind();
        if (needsTurbo) {
          scheduleTurboFocusSync();
          scheduleCodeBlockFoldSync(180);
        }
        if (needsTurbo || needsScan || needsGenCheck) scheduleGenerationDomCheck();
        if (needsPrune) {
          applyApiNamesToRegistry();
          updateUiBadge();
          renderList(getSearchQuery());
          scheduleApiResyncAfterDelete();
        } else if (needsScan) {
          scheduleIdleScan();
        }
      })
    : null;

  function ensureChatBindings() {
    if (typeof document === 'undefined') return;
    const currentPath = typeof window !== 'undefined' ? window.location.pathname : '';
    const pathChanged = currentPath !== lastKnownPathname;
    if (pathChanged) {
      lastKnownPathname = currentPath;
      resetChatState();
      exitInputMode();
      applySpellcheckSetting(!!perfPrefs.disableSpellcheck);
      handleAlertPathnameChange(currentPath);
      compatAutoRetries = 0;
      lastCompatReport = null;
    }
    ensureRunButtonObserver();

    const chatEl = document.querySelector('.chat-session-content') || document.body;
    if (observer && (chatEl !== observedChatEl || !observedChatEl?.isConnected)) {
      observer.disconnect();
      observer.observe(chatEl, { childList: true, subtree: true });
      observedChatEl = chatEl;
      pruneMissingTurns();
      scanVisibleDom();
      scheduleTurboFocusSync(60);
    }

    const scroller = document.querySelector('ms-autoscroll-container');
    if (scroller !== observedScrollerEl) {
      if (observedScrollerEl) {
        observedScrollerEl.removeEventListener('scroll', onScrollerScroll);
      }
      if (scroller) {
        scroller.addEventListener('scroll', onScrollerScroll, { passive: true });
      }
      observedScrollerEl = scroller;
    }

    if (pathChanged) {
      scheduleTurboFocusSync(120);
      scheduleInitialCompatCheck();
    }
  }

  function scheduleRebind() {
    if (rebindTimer !== null) return;
    rebindTimer = setTimeout(() => {
      rebindTimer = null;
      ensureChatBindings();
    }, 60);
  }

  function startObserver() {
    ensureChatBindings();
  }

  // ==========================================
  // 4. Навигация к выбранному файлу
  // ==========================================

  function scrollTurnElementIntoViewStable(turnEl) {
    if (!turnEl || !turnEl.isConnected) return;
    exitInputMode();
    if (turnEl.id) turboPinnedTurnId = turnEl.id;
    unhideTurnElement(turnEl);
    turnEl.scrollIntoView({ behavior: 'auto', block: 'center' });
    setTimeout(() => {
      if (!turnEl.isConnected) return;
      unhideTurnElement(turnEl);
      const rect = turnEl.getBoundingClientRect();
      const vpH = window.innerHeight || 900;
      const centerDelta = Math.abs((rect.top + rect.height / 2) - vpH / 2);
      if (centerDelta > 80) {
        turnEl.scrollIntoView({ behavior: 'auto', block: 'center' });
      }
      scheduleTurboFocusSync(220);
    }, 120);

    turnEl.classList.remove('ais-tk-pulse-highlight');
    requestAnimationFrame(() => {
      turnEl.classList.add('ais-tk-pulse-highlight');
    });
    setTimeout(() => {
      turnEl.classList.remove('ais-tk-pulse-highlight');
    }, 2800);
  }

  function navigateToTurn(turnId) {
    exitInputMode();
    pruneMissingTurns();
    const turnEl = document.getElementById(turnId);
    if (!turnEl) {
      showToast('Сообщение с файлом было удалено');
      return;
    }
    scrollTurnElementIntoViewStable(turnEl);
  }

  // ==========================================
  // 5. Счётчик лимитов Gemini API (Rate Limits: RPM, TPM, RPD)
  // ==========================================

  let cachedEmailPath = '';
  let cachedUserEmail = '';

  function getUserEmail() {
    if (cachedUserEmail && cachedEmailPath === window.location.pathname && !cachedUserEmail.startsWith('user_') && cachedUserEmail !== 'default_account') {
      return cachedUserEmail;
    }

    const emailRe = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/;
    // 1. Извлекаем email из aria-label или textContent кнопки профиля Google
    const ariaEl = document.querySelector('[aria-label*="@"], .account-switcher-button');
    if (ariaEl) {
      const raw = `${ariaEl.getAttribute('aria-label') || ''} ${ariaEl.textContent || ''}`;
      const match = raw.match(emailRe);
      if (match) {
        cachedEmailPath = window.location.pathname;
        cachedUserEmail = match[1].toLowerCase();
        return cachedUserEmail;
      }
    }
    // 2. Извлекаем из атрибутов аватара
    const imgEl = document.querySelector('img[src*="googleusercontent"][alt*="@"]');
    if (imgEl) {
      const match = (imgEl.getAttribute('alt') || '').match(emailRe);
      if (match) {
        cachedEmailPath = window.location.pathname;
        cachedUserEmail = match[1].toLowerCase();
        return cachedUserEmail;
      }
    }
    // Фолбек: по номеру в URL /u/X/ (без обхода всего DOM через innerText)
    const uMatch = window.location.pathname.match(/\/u\/(\d+)\//);
    cachedEmailPath = window.location.pathname;
    cachedUserEmail = uMatch ? `user_${uMatch[1]}` : 'default_account';
    return cachedUserEmail;
  }

  function maskEmail(email) {
    const raw = String(email || '').trim();
    const atIdx = raw.indexOf('@');
    if (atIdx <= 0) return raw;
    const local = raw.slice(0, atIdx);
    const domain = raw.slice(atIdx + 1);
    const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
    return `${visible}***@${domain}`;
  }

  function sanitizeReportText(text) {
    return String(text || '')
      .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, (m) => maskEmail(m))
      .replace(/ya29\.[0-9A-Za-z_-]+/g, 'ya29.***');
  }

  const pacificDayFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });

  function getPacificDayString(timestamp = Date.now()) {
    return pacificDayFormatter.format(new Date(timestamp));
  }

  // Ближайшая полночь по America/Los_Angeles. Время ищется бинарным поиском по
  // границе смены календарного дня PT, поэтому результат не зависит от локальной
  // зоны машины и корректен при переходе на летнее время.
  function getNextPacificMidnightTimestamp(nowMs = Date.now()) {
    const today = getPacificDayString(nowMs);
    let lo = nowMs;
    let hi = nowMs + 26 * 60 * 60 * 1000;
    if (getPacificDayString(hi) === today) return hi;
    while (hi - lo > 1000) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (getPacificDayString(mid) === today) lo = mid;
      else hi = mid;
    }
    return hi;
  }

  function getTimeUntilPacificMidnight(nowMs = Date.now()) {
    const diffMs = Math.max(0, getNextPacificMidnightTimestamp(nowMs) - nowMs);
    const hours = Math.floor(diffMs / (1000 * 60 * 60));
    const mins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
    return { hours, mins, diffMs };
  }

  function formatRemaining(ms) {
    if (!ms || ms <= 0) return 'меньше минуты';
    const totalMinutes = Math.max(1, Math.ceil(ms / 60000));
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    return hours > 0 ? `${hours}ч ${mins}м` : `${mins}м`;
  }

  function formatTokenCount(num) {
    if (!num || num <= 0) return '0';
    if (num >= 1000000) return (num / 1000000).toFixed(2).replace(/\.00$/, '') + 'M';
    if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(num);
  }

  const exactTokenFmt = new Intl.NumberFormat('ru-RU');

  function formatExactTokens(num) {
    const val = Math.round(Number(num) || 0);
    if (val <= 0) return '';
    return exactTokenFmt.format(val);
  }

  function extractModelName(rawText) {
    const line = String(rawText || '').trim().split(/\r?\n/)[0].trim();
    if (!line) return 'Gemini';
    const splitBySlug = line.match(/^(.+?)(?=gemini-[0-9a-z.-]+)/i);
    const cleaned = (splitBySlug ? splitBySlug[1] : line).trim();
    return cleaned ? cleaned.slice(0, 60) : 'Gemini';
  }

  const cachedDomModelByPath = new Map();
  const lastApiModelByPath = new Map();

  function getCurrentPathKey() {
    return typeof window !== 'undefined' ? String(window.location.pathname || '') : '';
  }

  function setApiModelForCurrentPath(modelSlug) {
    const slug = String(modelSlug || '').trim().toLowerCase();
    const key = getCurrentPathKey();
    if (!slug || !key) return;
    lastApiModelByPath.set(key, slug);
  }

  // Slug модели в тексте селектора склеен с названием и описанием без
  // разделителей («Gemini 4 Hydrogengemini-4-hydrogenAn efficient model…»),
  // поэтому берём только строчные символы: заглавная буква следующего слова
  // служит границей.
  function extractModelSlug(text) {
    const match = String(text || '').match(/gemini-[0-9a-z]+(?:[.\-][0-9a-z]+)*/);
    return match ? match[0] : '';
  }

  function readDomModelInfo() {
    if (typeof document === 'undefined') return null;
    const selectorEl = document.querySelector('ms-model-selector');
    if (!selectorEl) return null;

    const titleEl =
      selectorEl.querySelector('.model-name') ||
      selectorEl.querySelector('button.model-selector-card span.title') ||
      selectorEl.querySelector('span.title') ||
      selectorEl.querySelector('[class*="title"]');
    const name = titleEl && titleEl.textContent
      ? extractModelName(titleEl.textContent)
      : (selectorEl.textContent ? extractModelName(selectorEl.textContent) : '');

    const slugEl =
      selectorEl.querySelector('span[data-test-id="model-name"]') ||
      selectorEl.querySelector('.subtitle');
    const rawSlug = slugEl ? String(slugEl.textContent || '').trim().toLowerCase() : '';
    const id = /^gemini-[0-9a-z][0-9a-z.\-]*$/.test(rawSlug)
      ? rawSlug
      : extractModelSlug(selectorEl.textContent || '');

    const key = getCurrentPathKey();
    if (key && (name || id)) {
      cachedDomModelByPath.set(key, { name, id });
    }
    return { name, id };
  }

  function getCurrentModelName() {
    const live = readDomModelInfo();
    if (live && live.name) return live.name;
    const key = getCurrentPathKey();
    const cached = cachedDomModelByPath.get(key);
    if (cached && cached.name) return cached.name;
    return lastApiModelByPath.get(key) || 'Gemini';
  }

  function getCurrentModelId() {
    const live = readDomModelInfo();
    if (live && live.id) return live.id;
    const key = getCurrentPathKey();
    const cached = cachedDomModelByPath.get(key);
    if (cached && cached.id) return cached.id;
    return lastApiModelByPath.get(key) || '';
  }

  function getCurrentModelKey() {
    return (getCurrentModelId() || getCurrentModelName()).toLowerCase();
  }

  // ==========================================
  // 5.1. Суточный лимит: разбор тоста AI Studio и хранилище по моделям
  // ==========================================

  const DAILY_TOAST_MARKERS = [
    'limit of requests today',
    'limit of tokens today',
    'daily limit',
    'daily quota',
    'try again tomorrow',
    'maximum number of requests',
    'requests per day'
  ];
  const MINUTE_TOAST_MARKERS = [
    'rate limit exceeded',
    'wait a few minutes',
    'requests per minute',
    'per minute'
  ];

  function isAssumedDailySource(source) {
    return typeof source === 'string' && source.endsWith('-assumed');
  }

  function parseResetDurationMs(fragment) {
    const text = String(fragment || '').toLowerCase();
    if (!text) return 0;
    if (/less than a minute|меньше минуты/.test(text)) return 60000;
    const hoursMatch = text.match(/(\d+)\s*(?:hours?|hrs?|час[а-я]*)/);
    const minsMatch = text.match(/(\d+)\s*(?:minutes?|mins?|минут[а-я]*)/);
    const hoursMs = hoursMatch ? Number(hoursMatch[1]) * 3600000 : 0;
    const minsMs = minsMatch ? Number(minsMatch[1]) * 60000 : 0;
    return hoursMs + minsMs;
  }

  // Тост AI Studio — источник точного времени сброса квоты:
  // «... (resets in 14 hours, 35 minutes). Please select a different model...».
  // Если тост содержит «reached your rate limit» без таймера и без «wait a few minutes»,
  // помечаем его как daily_assumed со сбросом в полночь PT и автоснятием при успешном запросе.
  function parseRateLimitToast(text, nowMs = Date.now()) {
    const raw = String(text || '').trim();
    if (!raw) return { kind: 'none', resetAt: 0, durationMs: 0 };
    const lower = raw.toLowerCase();
    if (!/rate limit|daily limit|quota|limit of|requests per day|maximum number of requests/.test(lower)) {
      return { kind: 'none', resetAt: 0, durationMs: 0 };
    }

    const resetMatch = raw.match(/resets?\s+in\s+([^)]*)/i);
    const durationMs = resetMatch ? parseResetDurationMs(resetMatch[1]) : 0;

    const isMinuteExplicit = MINUTE_TOAST_MARKERS.some((marker) => lower.includes(marker));
    const isDailyExplicit = DAILY_TOAST_MARKERS.some((marker) => lower.includes(marker)) || durationMs >= 3600000;
    if (isDailyExplicit) {
      const fallbackMs = Math.max(0, getNextPacificMidnightTimestamp(nowMs) - nowMs);
      return { kind: 'daily', resetAt: nowMs + (durationMs || fallbackMs), durationMs };
    }

    if (isMinuteExplicit || durationMs > 0) {
      return { kind: 'minute', resetAt: nowMs + (durationMs || 60000), durationMs };
    }

    if (lower.includes('reached your rate limit')) {
      const fallbackMs = Math.max(0, getNextPacificMidnightTimestamp(nowMs) - nowMs);
      return { kind: 'daily_assumed', resetAt: nowMs + fallbackMs, durationMs: 0 };
    }

    return { kind: 'unknown', resetAt: 0, durationMs: 0 };
  }

  function getDailyLimitsKeyForCurrentUser() {
    return `ais-tk-daily-limits:${getUserEmail()}`;
  }

  function loadDailyLimits() {
    try {
      const raw = localStorage.getItem(getDailyLimitsKeyForCurrentUser());
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function saveDailyLimits(limits) {
    try {
      localStorage.setItem(getDailyLimitsKeyForCurrentUser(), JSON.stringify(limits));
    } catch (_) {}
  }

  function pruneDailyLimits(limits, nowMs = Date.now()) {
    const today = getPacificDayString(nowMs);
    const result = {};
    Object.keys(limits || {}).forEach((key) => {
      const entry = limits[key];
      if (!entry || typeof entry !== 'object') return;
      const resetAt = Number(entry.resetAt) || 0;
      if (resetAt > nowMs) {
        result[key] = entry;
      } else if (!resetAt && entry.pacificDay === today) {
        result[key] = entry;
      }
    });
    return result;
  }

  function markDailyLimit(modelKey, { model, modelId, resetAt, source }) {
    const now = Date.now();
    const key = String(modelKey || modelId || model || 'unknown').toLowerCase();
    const limits = pruneDailyLimits(loadDailyLimits(), now);
    const existing = limits[key];
    // Не перезаписываем точный источник (toast с таймером) предположительным (*-assumed)
    if (existing && !isAssumedDailySource(existing.source) && isAssumedDailySource(source)) {
      return existing;
    }
    limits[key] = {
      model: model || key,
      modelId: modelId || '',
      reachedAt: now,
      resetAt: Number(resetAt) || getNextPacificMidnightTimestamp(now),
      pacificDay: getPacificDayString(now),
      source: source || 'rpc'
    };
    saveDailyLimits(limits);
    refreshDailyLimitUi();
    return limits[key];
  }

  function applyGenerationToDailyLimits(limits, { key, modelId, model, status, rateLimitKind }, nowMs = Date.now()) {
    const pruned = pruneDailyLimits(limits, nowMs);
    if (Number(status) !== 200 || (rateLimitKind && rateLimitKind !== 'ok')) {
      return { limits: pruned, changed: false };
    }
    let changed = false;
    Object.keys(pruned).forEach((k) => {
      const item = pruned[k];
      if (!item || !isAssumedDailySource(item.source)) return;
      const matchKey = key && k === key.toLowerCase();
      const matchId = modelId && String(item.modelId || '').toLowerCase() === modelId.toLowerCase();
      const matchName = model && String(item.model || '').toLowerCase() === model.toLowerCase();
      if (matchKey || matchId || matchName) {
        delete pruned[k];
        changed = true;
      }
    });
    return { limits: pruned, changed };
  }

  function clearAssumedDailyLimitForModel({ key, modelId, model }) {
    const { limits, changed } = applyGenerationToDailyLimits(loadDailyLimits(), {
      key,
      modelId,
      model,
      status: 200,
      rateLimitKind: 'ok'
    });
    if (changed) {
      saveDailyLimits(limits);
      refreshDailyLimitUi();
    }
  }

  function findDailyLimitEntry(limits, { key, modelId, model }) {
    if (!limits || typeof limits !== 'object') return null;
    if (key && limits[key]) return limits[key];
    const values = Object.keys(limits)
      .map((k) => limits[k])
      .filter((item) => item && typeof item === 'object');
    if (modelId) {
      const byId = values.find((item) => String(item.modelId || '').toLowerCase() === modelId.toLowerCase());
      if (byId) return byId;
    }
    if (model) {
      const byName = values.find((item) => String(item.model || '').toLowerCase() === model.toLowerCase());
      if (byName) return byName;
    }
    return null;
  }

  function getActiveDailyLimit(nowMs = Date.now()) {
    const limits = pruneDailyLimits(loadDailyLimits(), nowMs);
    const entry = findDailyLimitEntry(limits, {
      key: getCurrentModelKey(),
      modelId: getCurrentModelId(),
      model: getCurrentModelName()
    });
    if (!entry) return null;
    const resetAt = Number(entry.resetAt) || 0;
    if (resetAt && resetAt <= nowMs) return null;
    return {
      model: entry.model,
      modelId: entry.modelId,
      source: entry.source,
      resetAt,
      remainingMs: resetAt ? Math.max(0, resetAt - nowMs) : 0
    };
  }

  function handleRateLimitToast(text) {
    const parsed = parseRateLimitToast(text);
    if (parsed.kind !== 'daily' && parsed.kind !== 'daily_assumed') return;
    const model = getCurrentModelName();
    markDailyLimit(getCurrentModelKey(), {
      model,
      modelId: getCurrentModelId(),
      resetAt: parsed.resetAt,
      source: parsed.kind === 'daily' ? 'toast' : 'toast-assumed'
    });
  }

  function isDailyRateLimitErrorText(text) {
    const lower = String(text || '').toLowerCase();
    if (!lower) return false;
    if (lower.includes('few minutes') || lower.includes('per minute')) return false;
    return (
      lower.includes('reached your rate limit') ||
      lower.includes('limit of requests today') ||
      lower.includes('daily limit')
    );
  }

  function shouldMarkDailyLimitFromApiError(latestError, nowMs = Date.now()) {
    if (!latestError || typeof latestError !== 'object') return false;
    if (!isDailyRateLimitErrorText(latestError.text)) return false;
    const tsSec = Number(latestError.ts) || 0;
    if (tsSec > 0) {
      const errorDay = getPacificDayString(tsSec * 1000);
      const today = getPacificDayString(nowMs);
      if (errorDay !== today) return false;
    }
    return true;
  }

  function checkApiLatestTurnError(latestError, apiModelSlug = '') {
    if (!shouldMarkDailyLimitFromApiError(latestError)) return;
    if (getActiveDailyLimit()) return;
    const modelId = String(apiModelSlug || '').toLowerCase() || getCurrentModelId();
    const model = getCurrentModelName();
    markDailyLimit((modelId || model).toLowerCase(), {
      model,
      modelId,
      resetAt: getNextPacificMidnightTimestamp(),
      source: 'api-assumed'
    });
  }

  function extractUpgradeCalloutText(calloutEl) {
    if (!calloutEl) return '';
    const bodyText = String(calloutEl.querySelector?.('.quota-exceeded-body')?.textContent || '').trim();
    if (bodyText && parseRateLimitToast(bodyText).kind !== 'none') return bodyText;
    return String(calloutEl.textContent || '').trim();
  }

  function inspectUpgradeCallout(calloutEl) {
    const text = extractUpgradeCalloutText(calloutEl);
    if (!text) return;
    const parsed = parseRateLimitToast(text);
    if (parsed.kind !== 'daily' && parsed.kind !== 'daily_assumed') return;
    const active = getActiveDailyLimit();
    if (active && !isAssumedDailySource(active.source)) return;
    handleRateLimitToast(text);
  }

  function checkDomRateLimitError() {
    const turns = document.querySelectorAll('ms-chat-turn');
    if (!turns.length) return;
    const errorEl = turns[turns.length - 1].querySelector('.model-error');
    if (!errorEl) return;
    if (!isDailyRateLimitErrorText(errorEl.textContent)) return;

    const active = getActiveDailyLimit();
    if (active && !isAssumedDailySource(active.source)) return;

    const callouts = document.querySelectorAll('ms-upgrade-options-callout');
    if (callouts.length) {
      const calloutText = extractUpgradeCalloutText(callouts[callouts.length - 1]);
      const parsed = parseRateLimitToast(calloutText);
      if (parsed.kind === 'daily') {
        handleRateLimitToast(calloutText);
        return;
      }
    }

    if (active) return;
    markDailyLimit(getCurrentModelKey(), {
      model: getCurrentModelName(),
      modelId: getCurrentModelId(),
      resetAt: getNextPacificMidnightTimestamp(),
      source: 'dom-assumed'
    });
  }

  // Очищает устаревшие ключи суточных лимитов и удаляет старые ключи лога запросов ais-tk-rate-limits*
  function pruneStaleStorage(nowMs = Date.now()) {
    try {
      const keys = Object.keys(localStorage);
      keys.forEach((key) => {
        if (key.startsWith('ais-tk-rate-limits')) {
          localStorage.removeItem(key);
          return;
        }
        if (key.startsWith('ais-tk-daily-limits')) {
          let parsed = {};
          try {
            parsed = JSON.parse(localStorage.getItem(key) || '{}');
          } catch (_) {
            parsed = {};
          }
          const kept = pruneDailyLimits(parsed, nowMs);
          if (Object.keys(kept).length === 0) {
            localStorage.removeItem(key);
          } else {
            localStorage.setItem(key, JSON.stringify(kept));
          }
        }
      });
    } catch (_) {}
  }

  function formatDailyLimitsList(limitsObj, nowMs = Date.now()) {
    const active = pruneDailyLimits(limitsObj, nowMs);
    return Object.keys(active)
      .map((key) => {
        const entry = active[key];
        const resetAt = Number(entry.resetAt) || 0;
        const remainingMs = resetAt ? Math.max(0, resetAt - nowMs) : 0;
        return {
          key,
          model: String(entry.model || entry.modelId || key),
          modelId: String(entry.modelId || ''),
          resetAt,
          remainingMs,
          remainingStr: resetAt ? formatRemaining(remainingMs) : 'в полночь PT',
          isAssumed: isAssumedDailySource(entry.source)
        };
      })
      .sort((a, b) => (a.remainingMs - b.remainingMs) || a.model.localeCompare(b.model));
  }

  // ==========================================
  // 6. Пользовательский интерфейс (UI)
  // ==========================================

  const FILES_VIEW_PREFS_KEY = 'ais-tk-files-view-prefs';
  const DEFAULT_FILES_SORT_PREFS = Object.freeze({
    sortBy: 'chat',
    sortDir: 'asc',
    roleFilter: 'all',
    itemKind: 'all'
  });

  function parseFilesSortPrefs(rawJson) {
    const out = {
      sortBy: DEFAULT_FILES_SORT_PREFS.sortBy,
      sortDir: DEFAULT_FILES_SORT_PREFS.sortDir,
      roleFilter: DEFAULT_FILES_SORT_PREFS.roleFilter,
      itemKind: DEFAULT_FILES_SORT_PREFS.itemKind
    };
    if (!rawJson || typeof rawJson !== 'string') return out;
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') {
        if (parsed.sortBy === 'order' || parsed.sortBy === 'time') out.sortBy = 'chat';
        else if (['chat', 'tokens', 'name'].includes(parsed.sortBy)) out.sortBy = parsed.sortBy;
        if (parsed.sortDir === 'asc' || parsed.sortDir === 'desc') out.sortDir = parsed.sortDir;
        if (['all', 'user', 'model'].includes(parsed.roleFilter)) out.roleFilter = parsed.roleFilter;
        if (['all', 'files', 'messages'].includes(parsed.itemKind)) out.itemKind = parsed.itemKind;
      }
    } catch (_) {}
    return out;
  }

  function loadFilesSortPrefs() {
    try {
      return parseFilesSortPrefs(localStorage.getItem(FILES_VIEW_PREFS_KEY));
    } catch (_) {
      return parseFilesSortPrefs('');
    }
  }

  function saveFilesSortPrefs(prefs) {
    try {
      localStorage.setItem(FILES_VIEW_PREFS_KEY, JSON.stringify(prefs));
    } catch (_) {}
  }

  let filesSortPrefs = (typeof window !== 'undefined' && typeof document !== 'undefined')
    ? loadFilesSortPrefs()
    : parseFilesSortPrefs('');

  function sortAndFilterFiles(
    items,
    { query = '', roleFilter = 'all', itemKind = 'all', sortBy = 'chat', sortDir = 'asc' } = {}
  ) {
    const q = String(query || '').trim().toLowerCase();
    const filtered = (Array.isArray(items) ? items : []).filter((item) => {
      if (!item) return false;
      const kind = item.itemKind === 'message' ? 'message' : 'file';
      if (itemKind === 'files' && kind !== 'file') return false;
      if (itemKind === 'messages' && kind !== 'message') return false;
      const role = String(item.role || 'User').toLowerCase();
      if (roleFilter === 'user' && role !== 'user') return false;
      if (roleFilter === 'model' && role !== 'model') return false;
      if (!q) return true;
      const nameHit = String(item.name || '').toLowerCase().includes(q);
      const tokHit = String(item.tokensText || '').toLowerCase().includes(q);
      const displayIdx = Number.isInteger(item.chunkIndex) ? item.chunkIndex + 1 : item.orderIndex;
      const turnHit = `#${displayIdx || ''}`.includes(q);
      return nameHit || tokHit || turnHit;
    });

    const dir = sortDir === 'asc' ? 1 : -1;
    return filtered.slice().sort((a, b) => {
      let cmp = 0;
      if (sortBy === 'tokens') {
        cmp = (Number(a.tokenCount) || 0) - (Number(b.tokenCount) || 0);
      } else if (sortBy === 'name') {
        cmp = String(a.name || '').localeCompare(String(b.name || ''), 'ru', { numeric: true, sensitivity: 'base' });
      } else {
        const idxA = Number.isInteger(a.chunkIndex) ? a.chunkIndex : (Number(a.orderIndex) || 0);
        const idxB = Number.isInteger(b.chunkIndex) ? b.chunkIndex : (Number(b.orderIndex) || 0);
        cmp = idxA - idxB;
      }
      if (cmp !== 0) return cmp * dir;
      const kindOrdA = a.itemKind === 'message' ? 0 : 1;
      const kindOrdB = b.itemKind === 'message' ? 0 : 1;
      if (kindOrdA !== kindOrdB) return (kindOrdA - kindOrdB) * dir;
      return ((Number(a.orderIndex) || 0) - (Number(b.orderIndex) || 0)) * dir;
    });
  }

  function clampElementPos({
    left = 0,
    top = 0,
    width = 0,
    height = 0,
    viewportWidth = 1280,
    viewportHeight = 800,
    pad = 8
  } = {}) {
    const maxLeft = Math.max(pad, viewportWidth - width - pad);
    const maxTop = Math.max(pad, viewportHeight - height - pad);
    return {
      left: Math.round(Math.min(Math.max(pad, left), maxLeft)),
      top: Math.round(Math.min(Math.max(pad, top), maxTop))
    };
  }

  function computeAnchoredModalPos({
    badgeRect = { left: 800, top: 650, right: 920, bottom: 690 },
    modalWidth = 440,
    modalHeight = 560,
    viewportWidth = 1280,
    viewportHeight = 800,
    pad = 12
  } = {}) {
    const rawLeft = badgeRect.right - modalWidth;
    let rawTop = badgeRect.top - modalHeight - 10;
    if (rawTop < pad) {
      const belowTop = badgeRect.bottom + 10;
      rawTop = belowTop + modalHeight <= viewportHeight - pad ? belowTop : viewportHeight - modalHeight - pad;
    }
    return clampElementPos({
      left: rawLeft,
      top: rawTop,
      width: modalWidth,
      height: modalHeight,
      viewportWidth,
      viewportHeight,
      pad
    });
  }

  function clampVisibleElementToViewport(el, fallbackWidth, fallbackHeight) {
    if (!el || !el.style.left) return;
    const width = el.offsetWidth > 0 ? el.offsetWidth : fallbackWidth;
    const height = el.offsetHeight > 0 ? el.offsetHeight : fallbackHeight;
    const curLeft = parseFloat(el.style.left) || 0;
    const curTop = parseFloat(el.style.top) || 0;
    const clamped = clampElementPos({
      left: curLeft,
      top: curTop,
      width,
      height,
      viewportWidth: window.innerWidth || 1280,
      viewportHeight: window.innerHeight || 800,
      pad: 8
    });
    el.style.left = `${clamped.left}px`;
    el.style.top = `${clamped.top}px`;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
  }

  let badgeEl = null;
  let modalEl = null;
  let activeTabId = 'files';
  let tabButtons = {};
  let tabPanels = {};
  let errorBannerEl = null;
  let errorBannerMsgEl = null;
  let searchInput = null;
  let searchClearBtn = null;
  let sortSelectEl = null;
  let sortDirBtn = null;
  let roleFilterBtns = {};
  let kindFilterBtns = {};
  let filesSummaryEl = null;
  let rescanBtnEl = null;
  let cancelScanBtnEl = null;
  let listEl = null;
  let progressBarEl = null;
  let dailyListEl = null;
  let dailyTitleEl = null;
  let rlResetEl = null;
  let dailyBadgeEl = null;
  let dailyResetTimer = null;
  let limitsTicker = null;
  let exportThoughtsEl = null;
  let zipBtn = null;
  let zipExportInProgress = false;
  let compatBadgeEl = null;
  let settingsTabDotEl = null;
  let compatBtnEl = null;
  let compatPanelEl = null;
  let lastCompatReport = null;

  function evaluateDomCompatibility(doc, pathname) {
    const checks = {
      promptBox: !!doc.querySelector('ms-prompt-box'),
      promptTextarea: !!doc.querySelector('ms-prompt-box textarea'),
      runButton: !!doc.querySelector('ms-run-button button'),
      scroller: !!doc.querySelector('ms-autoscroll-container'),
      modelSelector: !!(
        doc.querySelector('ms-model-selector') ||
        doc.querySelector('ms-right-side-panel') ||
        doc.querySelector('button.runsettings-toggle-button')
      ),
      modelSelectorCollapsed: !doc.querySelector('ms-model-selector') && !!(
        doc.querySelector('ms-right-side-panel') ||
        doc.querySelector('button.runsettings-toggle-button')
      ),
      tokenCounter: !!(
        doc.querySelector('.v3-token-count-value') ||
        doc.querySelector('.token-container') ||
        doc.querySelector('.token-count-container')
      ),
      accountButton: !!(doc.querySelector('[aria-label*="@"]') || doc.querySelector('.account-switcher-button'))
    };

    const totalTurnsCount = doc.querySelectorAll('ms-chat-turn').length;
    const fileTurnsCount = doc.querySelectorAll('ms-chat-turn:not(.text-chunk-host):not(.tool-activity-host)').length;
    const renderedFileChunks = doc.querySelectorAll('ms-file-chunk, .file-chunk-container').length;
    const renderedFileNames = doc.querySelectorAll('ms-file-chunk .name, .file-chunk-container .name').length;
    const isChatPage = /\/prompts\//.test(String(pathname || '')) || checks.promptBox || totalTurnsCount > 0;

    const issues = [];
    if (isChatPage) {
      if (!checks.promptBox || !checks.promptTextarea) {
        issues.push({
          code: 'dom_prompt_box_missing',
          severity: 'error',
          message: 'Не найдено поле ввода промпта (ms-prompt-box / textarea)'
        });
      }
      if (totalTurnsCount > 0 && !checks.scroller) {
        issues.push({
          code: 'dom_scroller_missing',
          severity: 'error',
          message: 'Не найден контейнер скролла (ms-autoscroll-container)'
        });
      }
      if (totalTurnsCount > 0 && (!doc.querySelector('.virtual-scroll-container') || !doc.querySelector('.turn-content'))) {
        issues.push({
          code: 'dom_virtual_turn_structure_missing',
          severity: 'warn',
          message: 'Не найдена структура .virtual-scroll-container / .turn-content внутри ходов'
        });
      }
      if (!checks.modelSelector) {
        issues.push({
          code: 'dom_model_selector_missing',
          severity: 'warn',
          message: 'Не найден селектор модели (ms-model-selector)'
        });
      }
      if (!checks.tokenCounter) {
        issues.push({
          code: 'dom_token_counter_missing',
          severity: 'warn',
          message: 'Не найден счётчик токенов сессии'
        });
      }
      if (renderedFileChunks > 0 && renderedFileNames === 0) {
        issues.push({
          code: 'dom_file_chunk_name_missing',
          severity: 'error',
          message: 'Изменилась разметка имени файла внутри ms-file-chunk'
        });
      }
    }

    return {
      isChatPage,
      checks,
      counts: {
        totalTurnsCount,
        fileTurnsCount,
        renderedFileChunks
      },
      issues
    };
  }

  function formatCompatReportText(report) {
    if (!report) return 'Нет данных диагностики';
    const lines = [
      `AI Studio Toolkit Compatibility Report (v${chrome?.runtime?.getManifest?.()?.version || '?'})`,
      `isChatPage: ${report.dom?.isChatPage}`,
      `DOM counts: turns=${report.dom?.counts?.totalTurnsCount ?? 0}, fileTurns=${report.dom?.counts?.fileTurnsCount ?? 0}, renderedFileChunks=${report.dom?.counts?.renderedFileChunks ?? 0}`,
      `DOM checks: ${JSON.stringify(report.dom?.checks || {})}`,
      `API summary: ${JSON.stringify(report.api?.summary || {})}`,
      `Issues (${(report.issues || []).length}):`
    ];
    (report.issues || []).forEach((it) => {
      lines.push(`- [${it.severity}] ${it.code}: ${it.message}`);
    });
    return lines.join('\n');
  }

  function renderCompatUi(report) {
    lastCompatReport = report;
    const issues = report.issues || [];
    const hasError = issues.some((i) => i.severity === 'error');
    const hasWarn = issues.length > 0;

    if (compatBadgeEl) {
      compatBadgeEl.hidden = !hasWarn;
      compatBadgeEl.title = hasWarn
        ? `Несовместимость с сайтом (${issues.length}): нажмите для просмотра`
        : '';
    }
    if (settingsTabDotEl) {
      settingsTabDotEl.hidden = !hasWarn;
    }

    if (compatBtnEl) {
      compatBtnEl.className = `ais-tk-compat-btn ${hasError ? 'error' : (hasWarn ? 'warn' : 'ok')}`;
      compatBtnEl.textContent = hasWarn ? `⚠️ Проверить (${issues.length})` : '✅ Сайт OK';
    }

    if (compatPanelEl && !compatPanelEl.hidden) {
      renderCompatPanelDetails(report);
    }
  }

  function renderCompatPanelDetails(report) {
    if (!compatPanelEl || !report) return;
    const issues = report.issues || [];
    compatPanelEl.innerHTML = '';

    const head = document.createElement('div');
    head.className = 'ais-tk-compat-panel-head';
    head.textContent = issues.length
      ? `Найдены несовместимости (${issues.length}):`
      : 'Все проверенные контракты DOM и API актуальны.';
    compatPanelEl.appendChild(head);

    if (issues.length) {
      const ul = document.createElement('ul');
      ul.className = 'ais-tk-compat-issues';
      issues.forEach((it) => {
        const li = document.createElement('li');
        li.className = `ais-tk-compat-issue is-${it.severity}`;
        li.textContent = `[${it.severity === 'error' ? 'Критично' : 'Предупреждение'}] ${it.message}`;
        ul.appendChild(li);
      });
      compatPanelEl.appendChild(ul);
    }

    const actions = document.createElement('div');
    actions.className = 'ais-tk-compat-actions';
    const copyBtn = document.createElement('button');
    copyBtn.className = 'ais-tk-compat-copy-btn';
    copyBtn.textContent = '📋 Копировать отчёт';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(sanitizeReportText(formatCompatReportText(report)));
        showToast('✅ Обезличенный отчёт скопирован', 2500);
      } catch (_) {
        showToast('⚠️ Не удалось скопировать отчёт', 3000);
      }
    });
    actions.appendChild(copyBtn);
    compatPanelEl.appendChild(actions);
  }

  function runCompatibilityCheck() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return Promise.resolve(null);
    const domReport = evaluateDomCompatibility(document, window.location.pathname);
    const domFileCount = Math.max(fileRegistry.size, domReport.counts.fileTurnsCount);

    return new Promise((resolve) => {
      let settled = false;
      const finish = (apiReport) => {
        if (settled) return;
        settled = true;
        window.removeEventListener('ais-tk:health-ready', onHealthReady);
        if (apiReport && apiReport.latestError) {
          checkApiLatestTurnError(apiReport.latestError);
        }
        const mergedIssues = [...domReport.issues, ...((apiReport && apiReport.issues) || [])];
        const combined = {
          dom: domReport,
          api: apiReport || { ok: false, summary: {}, issues: [] },
          issues: mergedIssues
        };
        renderCompatUi(combined);
        resolve(combined);
      };

      const onHealthReady = (event) => {
        try {
          finish(JSON.parse(event.detail));
        } catch (_) {
          finish({
            ok: false,
            summary: {},
            issues: [{ code: 'api_health_parse_error', severity: 'error', message: 'Ошибка разбора ответа health-check' }]
          });
        }
      };

      const timer = setTimeout(() => {
        finish({
          ok: !domReport.isChatPage || domReport.counts.totalTurnsCount === 0,
          summary: {},
          issues: domReport.isChatPage && domReport.counts.totalTurnsCount > 0
            ? [{ code: 'api_interceptor_timeout', severity: 'error', message: 'Перехватчик interceptor.js не отвечает (проверьте world: MAIN)' }]
            : []
        });
      }, 1500);

      window.addEventListener('ais-tk:health-ready', (e) => {
        clearTimeout(timer);
        onHealthReady(e);
      }, { once: true });

      window.dispatchEvent(
        new CustomEvent('ais-tk:health-request', {
          detail: JSON.stringify({
            domTurnCount: domReport.counts.totalTurnsCount,
            domFileCount
          })
        })
      );
    });
  }

  function showErrorBanner(msg) {
    if (!errorBannerEl || !errorBannerMsgEl) return;
    errorBannerMsgEl.textContent = String(msg || 'Неизвестная ошибка');
    errorBannerEl.hidden = false;
    if (modalEl && modalEl.classList.contains('ais-tk-hidden')) {
      toggleModal(true);
    }
  }

  function hideErrorBanner() {
    if (errorBannerEl) errorBannerEl.hidden = true;
  }

  function updateDailyLimitsUi() {
    if (!modalEl || modalEl.classList.contains('ais-tk-hidden')) return;
    if (dailyTitleEl) {
      const masked = maskEmail(getUserEmail());
      dailyTitleEl.textContent = `Модели в суточном лимите (${masked})`;
    }
    if (rlResetEl) {
      const { hours, mins } = getTimeUntilPacificMidnight(Date.now());
      rlResetEl.textContent = `Сброс PT через: ${hours}ч ${mins}м`;
    }
    if (!dailyListEl) return;
    const list = formatDailyLimitsList(loadDailyLimits(), Date.now());
    const currentKey = getCurrentModelKey();
    dailyListEl.innerHTML = '';
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ais-tk-daily-empty';
      empty.textContent = 'Нет моделей с активным суточным лимитом.';
      dailyListEl.appendChild(empty);
      return;
    }
    list.forEach((item) => {
      const row = document.createElement('div');
      const isCurrent = currentKey && (item.key === currentKey || item.modelId === currentKey || item.model.toLowerCase() === currentKey);
      row.className = `ais-tk-daily-row${isCurrent ? ' is-current' : ''}`;
      const nameWrap = document.createElement('div');
      nameWrap.className = 'ais-tk-daily-name';
      nameWrap.textContent = item.model;
      if (item.modelId && item.modelId !== item.model.toLowerCase()) {
        const slugSpan = document.createElement('span');
        slugSpan.className = 'ais-tk-daily-slug';
        slugSpan.textContent = item.modelId;
        nameWrap.appendChild(slugSpan);
      }
      const timeWrap = document.createElement('span');
      timeWrap.className = 'ais-tk-daily-timer';
      timeWrap.textContent = `через ${item.remainingStr}`;
      if (item.isAssumed) timeWrap.title = 'Вероятный лимит до полуночи PT без точного таймера';
      row.append(nameWrap, timeWrap);
      dailyListEl.appendChild(row);
    });
  }

  function startLimitsTicker() {
    updateDailyLimitsUi();
    updateDailyBadge();
    if (limitsTicker) clearInterval(limitsTicker);
    limitsTicker = setInterval(updateDailyLimitsUi, 1000);
  }

  function stopLimitsTicker() {
    if (limitsTicker) {
      clearInterval(limitsTicker);
      limitsTicker = null;
    }
  }

  function getSearchQuery() {
    return searchInput ? searchInput.value.trim().toLowerCase() : '';
  }

  function getTotalFileCount() {
    if (apiFilesList.length > 0) return apiFilesList.length;
    if (lastApiFileMeta.fileChunks.length > 0) return lastApiFileMeta.fileChunks.length;
    return fileRegistry.size;
  }

  function updateUiBadge() {
    const total = getTotalFileCount();
    if (badgeEl) {
      const countEl = badgeEl.querySelector('.ais-tk-badge-count');
      if (countEl) countEl.textContent = String(total);
      badgeEl.style.display = 'flex';
    }
    if (tabButtons.files) {
      const msgCount = getNonDuplicateApiTurns().length;
      tabButtons.files.textContent = msgCount > 0 ? `Лента (${total + msgCount})` : `Лента (${total})`;
    }
  }

  function updateDailyBadge() {
    if (!dailyBadgeEl) return;
    const active = getActiveDailyLimit();
    dailyBadgeEl.hidden = !active;
    if (!active) {
      dailyBadgeEl.removeAttribute('title');
      return;
    }
    const remaining = active.resetAt ? formatRemaining(active.remainingMs) : '';
    const assumed = isAssumedDailySource(active.source);
    dailyBadgeEl.title = assumed
      ? `Вероятно исчерпан суточный лимит «${active.model}»${remaining ? ` · сброс через ${remaining}` : ''}`
      : `Суточный лимит модели «${active.model}» исчерпан${remaining ? ` · сброс через ${remaining}` : ''}`;
  }

  function scheduleDailyBadgeRefresh() {
    if (dailyResetTimer) clearTimeout(dailyResetTimer);
    dailyResetTimer = null;
    const active = getActiveDailyLimit();
    if (!active || !active.resetAt) return;
    const delay = Math.min(active.remainingMs + 1000, 26 * 60 * 60 * 1000);
    if (delay <= 0) return;
    dailyResetTimer = setTimeout(() => {
      dailyResetTimer = null;
      refreshDailyLimitUi();
      scheduleDailyBadgeRefresh();
    }, delay);
  }

  function refreshDailyLimitUi() {
    updateDailyBadge();
    scheduleDailyBadgeRefresh();
    if (modalEl && !modalEl.classList.contains('ais-tk-hidden')) updateDailyLimitsUi();
  }

  function showScanProgress(active, current = 0, total = 0) {
    if (cancelScanBtnEl) cancelScanBtnEl.hidden = !active;
    if (rescanBtnEl) rescanBtnEl.disabled = !!active;
    if (!progressBarEl) return;
    if (active) {
      progressBarEl.style.display = 'block';
      progressBarEl.textContent = `Сканирование: ${current} / ${total}...`;
    } else {
      progressBarEl.style.display = 'none';
    }
  }

  let toastTimer = null;
  function showToast(msg, durationMs = 2500) {
    const text = String(msg || '');
    if (text.startsWith('❌') || text.startsWith('⚠️')) {
      showErrorBanner(text);
      return;
    }
    let toast = document.querySelector('.ais-tk-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'ais-tk-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = text;
    toast.classList.add('visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('visible'), durationMs);
  }

  const fileListTimeFmt = new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });

  function formatListTimestamp(tsSec) {
    if (!tsSec) return '';
    try {
      return fileListTimeFmt.format(new Date(tsSec * 1000));
    } catch (_) {
      return '';
    }
  }

  function buildUnifiedFileList() {
    if (apiFilesList.length > 0) {
      return apiFilesList.map((apiItem, idx) => {
        const mappedTurnId = slotTurnIdMap.get(idx) || '';
        const reg = mappedTurnId ? fileRegistry.get(mappedTurnId) : null;
        const domEl = mappedTurnId && typeof document !== 'undefined' ? document.getElementById(mappedTurnId) : null;
        const inDom = !!(domEl && domEl.querySelector && domEl.querySelector('ms-file-chunk, .file-chunk-container'));
        const resolvedName = apiItem.name || (reg && reg.name) || (apiItem.kind === 'drive' ? `Drive файл (${apiItem.id.slice(0, 8)}...)` : `Файл #${apiItem.orderIndex}`);
        const tokenCount = apiItem.tokens || (reg ? parseNumericTokens(reg.tokens) : 0);
        return {
          key: `${apiItem.id}_${idx}`,
          orderIndex: apiItem.orderIndex,
          slotIndex: idx,
          chunkIndex: apiItem.chunkIndex,
          turnId: mappedTurnId,
          role: apiItem.role || (reg && reg.role) || 'User',
          ts: apiItem.ts || 0,
          timeStr: apiItem.ts ? formatListTimestamp(apiItem.ts) : ((reg && reg.time) || ''),
          name: resolvedName,
          tokenCount,
          tokensText: tokenCount > 0 ? `${formatTokenCount(tokenCount)} ток.` : ((reg && reg.tokens) || ''),
          icon: (reg && reg.icon) || 'description',
          img: (reg && reg.img) || '',
          inDom,
          driveError: apiItem.error || ''
        };
      });
    }

    const items = [];
    let seq = 1;
    fileRegistry.forEach((reg) => {
      const domEl = typeof document !== 'undefined' ? document.getElementById(reg.turnId) : null;
      const inDom = !!(domEl && domEl.querySelector && domEl.querySelector('ms-file-chunk, .file-chunk-container'));
      const tokenCount = parseNumericTokens(reg.tokens);
      items.push({
        key: reg.turnId,
        orderIndex: seq++,
        slotIndex: seq - 2,
        chunkIndex: 0,
        turnId: reg.turnId,
        role: reg.role || 'User',
        ts: 0,
        timeStr: reg.time || '',
        name: reg.name,
        tokenCount,
        tokensText: tokenCount > 0 ? `${formatTokenCount(tokenCount)} ток.` : (reg.tokens || ''),
        icon: reg.icon || 'description',
        img: reg.img || '',
        inDom,
        driveError: ''
      });
    });
    return items;
  }

  function navigateToFileItem(item) {
    if (!item) return;
    activeSelectedFileKey = item.key;
    if (item.turnId && document.getElementById(item.turnId)) {
      navigateToTurn(item.turnId);
      renderList();
      return;
    }

    applyApiNamesToRegistry();
    const verifiedTurnId = slotTurnIdMap.get(item.slotIndex) || '';
    if (verifiedTurnId && document.getElementById(verifiedTurnId)) {
      navigateToTurn(verifiedTurnId);
      renderList();
      return;
    }

    showErrorBanner(
      `Файл «${item.name}» пока виртуализирован или не сопоставлен в DOM — нажмите «Досканировать DOM».`
    );
    renderList();
  }

  function findDeleteMenuItem(candidates) {
    const list = Array.isArray(candidates) ? candidates : Array.from(candidates || []);
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (!el) continue;
      const text = `${(el.getAttribute && el.getAttribute('aria-label')) || ''} ${el.textContent || ''}`
        .replace(/\s+/g, ' ')
        .trim();
      if (/\bdelete\b|удалить/i.test(text) && !/\bcancel\b|отмен/i.test(text)) {
        return el;
      }
    }
    return null;
  }

  function shouldIncludeTurnInFeed(turn) {
    if (!turn || typeof turn !== 'object') return false;
    const hasText = String(turn.preview || '').trim().length > 0;
    const hasFiles = Number(turn.fileCount) > 0;
    return hasText || !hasFiles;
  }

  function getNonDuplicateApiTurns() {
    return apiTurnsList.filter(shouldIncludeTurnInFeed);
  }

  function buildUnifiedFeedList() {
    const fileItems = buildUnifiedFileList().map((f) => ({
      ...f,
      itemKind: 'file'
    }));
    const msgItems = getNonDuplicateApiTurns().map((t, idx) => {
      const label = t.preview || '[Пустое сообщение]';
      return {
        key: `msg_${t.orderIndex}_${idx}`,
        itemKind: 'message',
        orderIndex: t.orderIndex,
        turnIndex: t.turnIndex,
        slotIndex: idx,
        chunkIndex: Number.isInteger(t.chunkIndex) ? t.chunkIndex : t.turnIndex,
        turnId: '',
        role: t.role || 'User',
        ts: t.ts || 0,
        timeStr: t.ts ? formatListTimestamp(t.ts) : '',
        name: label,
        preview: t.preview || '',
        tokenCount: 0,
        tokensText: t.fileCount > 0 ? `влож.: ${t.fileCount}` : '',
        icon: t.role === 'Model' ? 'smart_toy' : 'chat_bubble_outline',
        img: '',
        inDom: false,
        driveError: ''
      };
    });
    return fileItems.concat(msgItems);
  }

  function findMessageTurnElement(item, allTurnsOverride) {
    if (!item) return null;
    const allTurns = Array.isArray(allTurnsOverride)
      ? allTurnsOverride
      : (typeof document !== 'undefined' ? Array.from(document.querySelectorAll('ms-chat-turn')) : []);
    if (allTurns.length === 0) return null;
    const probe = String(item.preview || '').replace(/\s+/g, ' ').trim().slice(0, 48).toLowerCase();
    if (!probe) return null;
    for (let i = 0; i < allTurns.length; i++) {
      const turn = allTurns[i];
      if (!turn) continue;
      const isModel = isModelTurnElement(turn);
      if ((item.role === 'Model') !== isModel) continue;
      const txt = String(turn.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (txt && txt.includes(probe)) return turn;
    }
    return null;
  }

  function removeFileItemFromState(item) {
    if (!item) return;
    if (item.itemKind === 'message') {
      const idx = apiTurnsList.findIndex(
        (t) => t.orderIndex === item.orderIndex && t.turnIndex === item.turnIndex
      );
      if (idx !== -1) {
        apiTurnsList.splice(idx, 1);
        for (let i = 0; i < apiTurnsList.length; i++) {
          apiTurnsList[i].turnIndex = i;
        }
      }
      scheduleApiResyncAfterDelete();
      return;
    }
    if (item.turnId) {
      fileRegistry.delete(item.turnId);
      apiNameByTurnId.delete(item.turnId);
    }
    if (apiFilesList.length > 0) {
      const targetIdx = apiFilesList.findIndex(
        (f, idx) =>
          (item.orderIndex && f.orderIndex === item.orderIndex) ||
          idx === item.slotIndex
      );
      if (targetIdx !== -1) {
        apiFilesList.splice(targetIdx, 1);
        for (let i = 0; i < apiFilesList.length; i++) {
          apiFilesList[i].slotIndex = i;
        }
      }
    }
    if (lastApiFileMeta.fileChunks.length > 0) {
      const chunkIdx = lastApiFileMeta.fileChunks.findIndex(
        (fc, idx) =>
          (item.chunkIndex !== undefined && fc.chunkIndex === item.chunkIndex) ||
          idx === item.slotIndex
      );
      if (chunkIdx !== -1) lastApiFileMeta.fileChunks.splice(chunkIdx, 1);
    }
    slotTurnIdMap.clear();
    applyApiNamesToRegistry();
    scheduleApiResyncAfterDelete();
  }

  async function waitForSelector(fn, tries = 10, delayMs = 45) {
    for (let i = 0; i < tries; i++) {
      const found = fn();
      if (found) return found;
      await new Promise((r) => setTimeout(r, delayMs));
    }
    return null;
  }

  let deleteInFlight = false;
  async function deleteFileTurn(item, deleteBtn) {
    if (!item || deleteInFlight) return;
    deleteInFlight = true;
    if (deleteBtn) deleteBtn.disabled = true;
    const prevScrollTop = listEl ? listEl.scrollTop : 0;

    try {
      let targetTurn = null;
      if (item.itemKind === 'message') {
        targetTurn = findMessageTurnElement(item);
      } else {
        targetTurn = item.turnId && document.getElementById(item.turnId);
        if (!targetTurn) {
          const nonTextTurns = document.querySelectorAll('ms-chat-turn:not(.text-chunk-host):not(.tool-activity-host)');
          targetTurn = nonTextTurns[item.slotIndex] || null;
        }
      }
      if (!targetTurn) {
        showErrorBanner(
          item.itemKind === 'message'
            ? 'Не удалось найти сообщение в DOM — прокрутите к нему или нажмите «Досканировать DOM».'
            : 'Не удалось найти ход файла в DOM — запустите «Досканировать DOM».'
        );
        return;
      }

      exitInputMode();
      unhideTurnElement(targetTurn);
      targetTurn.scrollIntoView({ block: 'center' });

      const openBtn = await waitForSelector(
        () => targetTurn.querySelector('button[aria-label="Open options"]'),
        8,
        55
      );
      if (!openBtn) {
        showErrorBanner('Не найдена кнопка меню «Open options» (more_vert) на ходе файла.');
        return;
      }
      openBtn.click();

      const deleteItem = await waitForSelector(
        () =>
          findDeleteMenuItem(
            document.querySelectorAll(
              '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container button.mat-mdc-menu-item'
            )
          ),
        12,
        40
      );
      if (!deleteItem) {
        const seen = Array.from(
          document.querySelectorAll('.cdk-overlay-container [role="menuitem"], .cdk-overlay-container button')
        )
          .map((m) => (m.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 8)
          .join(', ');
        if (document.body) document.body.click();
        showErrorBanner(`Пункт «Delete» не найден в меню хода (видны: ${seen || 'пусто'}).`);
        return;
      }
      deleteItem.click();

      await new Promise((r) => setTimeout(r, 120));
      const confirmBtn = findDeleteMenuItem(
        document.querySelectorAll('mat-dialog-container button, .cdk-overlay-container [role="dialog"] button')
      );
      if (confirmBtn && typeof confirmBtn.click === 'function') {
        confirmBtn.click();
      }

      await waitForSelector(() => !targetTurn.isConnected || !document.getElementById(targetTurn.id), 10, 50);
      removeFileItemFromState(item);
      updateUiBadge();
      renderList();
      if (listEl) listEl.scrollTop = prevScrollTop;
      scheduleTurboFocusSync(120);
      showToast(item.itemKind === 'message' ? 'Сообщение удалено' : 'Файл удалён из чата', 2000);
    } finally {
      deleteInFlight = false;
      if (deleteBtn) deleteBtn.disabled = false;
    }
  }

  function renderList(queryOverride) {
    if (!listEl) return;
    const prevScrollTop = listEl.scrollTop;
    const query = queryOverride !== undefined ? String(queryOverride).trim().toLowerCase() : getSearchQuery();
    if (searchClearBtn) searchClearBtn.hidden = !(searchInput && searchInput.value.length > 0);
    listEl.innerHTML = '';
    activeIndex = -1;

    const allItems = buildUnifiedFeedList();
    const filtered = sortAndFilterFiles(allItems, {
      query,
      roleFilter: filesSortPrefs.roleFilter,
      itemKind: filesSortPrefs.itemKind,
      sortBy: filesSortPrefs.sortBy,
      sortDir: filesSortPrefs.sortDir
    });

    if (filesSummaryEl) {
      const totalTok = filtered.reduce((sum, it) => sum + (Number(it.tokenCount) || 0), 0);
      const fCnt = filtered.filter((it) => it.itemKind !== 'message').length;
      const mCnt = filtered.length - fCnt;
      filesSummaryEl.textContent = allItems.length > 0
        ? `${filtered.length} из ${allItems.length} (${fCnt} ф., ${mCnt} сообщ.) · ~${formatTokenCount(totalTok)} ток.`
        : 'Элементы не найдены';
    }

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ais-tk-empty';
      if (query || filesSortPrefs.roleFilter !== 'all') {
        const msg = document.createElement('div');
        msg.textContent = query ? `Ничего не найдено по запросу «${query}»` : 'Нет файлов выбранной роли';
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'ais-tk-rescan-btn-inline';
        resetBtn.textContent = 'Сбросить фильтр';
        resetBtn.addEventListener('click', () => {
          if (searchInput) searchInput.value = '';
          filesSortPrefs.roleFilter = 'all';
          saveFilesSortPrefs(filesSortPrefs);
          syncFilesControlsUi();
          renderList('');
        });
        empty.append(msg, resetBtn);
      } else {
        const msg = document.createElement('div');
        msg.textContent = 'Файлы в сессии пока не обнаружены';
        const scanBtn = document.createElement('button');
        scanBtn.type = 'button';
        scanBtn.className = 'ais-tk-rescan-btn-inline';
        scanBtn.textContent = 'Досканировать DOM';
        scanBtn.addEventListener('click', () => scanAllTurns());
        empty.append(msg, scanBtn);
      }
      listEl.appendChild(empty);
      return;
    }

    filtered.forEach((item, idx) => {
      const card = document.createElement('div');
      card.className = `ais-tk-card${activeSelectedFileKey && activeSelectedFileKey === item.key ? ' is-active' : ''}`;
      card.dataset.index = String(idx);

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'ais-tk-card-main';

      const iconBox = document.createElement('div');
      iconBox.className = 'ais-tk-card-icon';
      if (item.img) {
        const imgEl = document.createElement('img');
        imgEl.src = item.img;
        imgEl.alt = '';
        iconBox.appendChild(imgEl);
      } else {
        const iconSpan = document.createElement('span');
        iconSpan.className = 'material-symbols-outlined';
        iconSpan.textContent = item.icon;
        iconBox.appendChild(iconSpan);
      }

      const infoBox = document.createElement('div');
      infoBox.className = 'ais-tk-card-info';
      const titleDiv = document.createElement('div');
      titleDiv.className = 'ais-tk-card-title';
      titleDiv.title = item.name;
      titleDiv.textContent = item.name;

      const metaDiv = document.createElement('div');
      metaDiv.className = 'ais-tk-card-meta';
      const kindSpan = document.createElement('span');
      kindSpan.className = `ais-tk-kind-tag is-${item.itemKind === 'message' ? 'message' : 'file'}`;
      kindSpan.textContent = item.itemKind === 'message' ? 'Текст' : 'Файл';
      metaDiv.appendChild(kindSpan);

      const roleSpan = document.createElement('span');
      roleSpan.className = `ais-tk-role-tag is-${item.role.toLowerCase()}`;
      const posNum = Number.isInteger(item.chunkIndex) ? item.chunkIndex + 1 : item.orderIndex;
      roleSpan.textContent = `${item.role === 'Model' ? 'Модель' : 'Мои'} #${posNum}`;
      metaDiv.appendChild(roleSpan);

      if (item.itemKind === 'message' && item.tokensText) {
        const tokSpan = document.createElement('span');
        tokSpan.className = 'ais-tk-token-tag';
        tokSpan.textContent = item.tokensText;
        metaDiv.appendChild(tokSpan);
      }
      if (item.timeStr) {
        const timeSpan = document.createElement('span');
        timeSpan.className = 'ais-tk-time-tag';
        timeSpan.textContent = item.timeStr;
        metaDiv.appendChild(timeSpan);
      }
      const domSpan = document.createElement('span');
      domSpan.className = `ais-tk-dom-tag${item.inDom ? ' is-live' : ''}`;
      domSpan.textContent = item.inDom ? 'в ленте' : 'виртуализ.';
      metaDiv.appendChild(domSpan);

      infoBox.append(titleDiv, metaDiv);
      mainBtn.append(iconBox, infoBox);
      mainBtn.addEventListener('click', () => {
        if (item.itemKind === 'message') {
          const el = findMessageTurnElement(item);
          if (el) {
            scrollTurnElementIntoViewStable(el);
          } else {
            showErrorBanner('Сообщение сейчас виртуализировано в DOM — прокрутите ленту ближе к нему.');
          }
        } else {
          navigateToFileItem(item);
        }
      });

      const exactTok = item.itemKind !== 'message' ? formatExactTokens(item.tokenCount) : '';
      const tokCol = document.createElement('span');
      tokCol.className = 'ais-tk-card-tokens-col';
      if (exactTok) {
        tokCol.textContent = exactTok;
        tokCol.title = `${exactTok} токенов`;
      } else if (item.itemKind !== 'message' && item.tokensText) {
        tokCol.textContent = item.tokensText;
      }

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'ais-tk-card-delete-btn';
      deleteBtn.title = item.itemKind === 'message' ? 'Удалить сообщение' : 'Удалить сообщение с файлом';
      deleteBtn.setAttribute('aria-label', item.itemKind === 'message' ? 'Удалить сообщение' : 'Удалить файл');
      deleteBtn.textContent = '🗑';
      deleteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void deleteFileTurn(item, deleteBtn);
      });

      card.append(mainBtn, tokCol, deleteBtn);
      listEl.appendChild(card);
    });
    listEl.scrollTop = prevScrollTop;
  }

  function hasSavedModalPos() {
    try {
      const raw = localStorage.getItem('ais-tk-modal-pos');
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      return !!(parsed && typeof parsed.left === 'number' && typeof parsed.top === 'number');
    } catch (_) {
      return false;
    }
  }

  function applyAnchoredModalPosition() {
    if (!modalEl || !badgeEl || hasSavedModalPos()) return;
    const badgeRect = badgeEl.getBoundingClientRect();
    const modalRect = modalEl.getBoundingClientRect();
    const pos = computeAnchoredModalPos({
      badgeRect,
      modalWidth: modalRect.width || 440,
      modalHeight: modalRect.height || 540,
      viewportWidth: window.innerWidth || 1280,
      viewportHeight: window.innerHeight || 800
    });
    modalEl.style.left = `${pos.left}px`;
    modalEl.style.top = `${pos.top}px`;
    modalEl.style.right = 'auto';
    modalEl.style.bottom = 'auto';
  }

  function switchModalTab(tabId) {
    activeTabId = tabId;
    Object.keys(tabButtons).forEach((k) => {
      tabButtons[k].classList.toggle('is-active', k === tabId);
      tabButtons[k].setAttribute('aria-selected', k === tabId ? 'true' : 'false');
    });
    Object.keys(tabPanels).forEach((k) => {
      tabPanels[k].hidden = k !== tabId;
    });
    if (tabId === 'limits') startLimitsTicker();
    else stopLimitsTicker();
    if (tabId === 'files' && searchInput) {
      requestAnimationFrame(() => searchInput.focus({ preventScroll: true }));
    }
  }

  function syncFilesControlsUi() {
    if (sortSelectEl) sortSelectEl.value = filesSortPrefs.sortBy;
    if (sortDirBtn) {
      const isDesc = filesSortPrefs.sortDir === 'desc';
      if (filesSortPrefs.sortBy === 'tokens') {
        sortDirBtn.textContent = isDesc ? '↓ Крупные' : '↑ Мелкие';
      } else if (filesSortPrefs.sortBy === 'name') {
        sortDirBtn.textContent = isDesc ? '↓ Я–А' : '↑ А–Я';
      } else {
        sortDirBtn.textContent = isDesc ? '↓ Новые' : '↑ Старые';
      }
      sortDirBtn.title = 'Переключить направление сортировки';
    }
    Object.keys(roleFilterBtns).forEach((role) => {
      roleFilterBtns[role].classList.toggle('is-active', filesSortPrefs.roleFilter === role);
    });
    Object.keys(kindFilterBtns).forEach((k) => {
      kindFilterBtns[k].classList.toggle('is-active', filesSortPrefs.itemKind === k);
    });
  }

  function toggleModal(forceOpen = null) {
    if (!modalEl) return;
    const isHidden = modalEl.classList.contains('ais-tk-hidden');
    const shouldOpen = forceOpen !== null ? !!forceOpen : isHidden;
    if (shouldOpen) {
      syncAttachmentNamesFromApi();
      requestFullFilesFromApi();
      pruneMissingTurns();
      scanVisibleDom();
      clampVisibleElementToViewport(badgeEl, 130, 44);
      modalEl.classList.remove('ais-tk-hidden');
      if (hasSavedModalPos()) {
        clampVisibleElementToViewport(modalEl, 440, 540);
      } else {
        applyAnchoredModalPosition();
      }
      syncFilesControlsUi();
      renderList();
      if (activeTabId === 'files' && searchInput) {
        requestAnimationFrame(() => searchInput.focus({ preventScroll: true }));
      } else if (activeTabId === 'limits') {
        startLimitsTicker();
      }
      runCompatibilityCheck();
    } else {
      closeModal();
    }
  }

  function closeModal() {
    stopLimitsTicker();
    if (modalEl) modalEl.classList.add('ais-tk-hidden');
  }

  // ==========================================
  // 6.5. Экспорт сообщений в ZIP
  // ==========================================

  const EXPORT_THOUGHTS_KEY = 'ais-tk-export-thoughts';
  const ZIP_IDLE_TIMEOUT_MS = 45000;
  const ZIP_DEFAULT_LABEL = '📦 По сообщениям';

  function getExportThoughtsPreference() {
    try {
      return localStorage.getItem(EXPORT_THOUGHTS_KEY) !== '0';
    } catch (_) {
      return true;
    }
  }

  // Экспорт всех сообщений и вложений в один ZIP-архив.
  // Повторный клик по активной кнопке отменяет операцию; таймаут срабатывает
  // только при отсутствии прогресса в течение ZIP_IDLE_TIMEOUT_MS.
  function exportMessagesToZip() {
    if (!zipBtn) return;
    if (zipExportInProgress) {
      window.dispatchEvent(new CustomEvent('ais-tk:cancel-export'));
      return;
    }

    const includeThoughts = exportThoughtsEl ? exportThoughtsEl.checked : true;
    let settled = false;
    let idleTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      zipExportInProgress = false;
      window.removeEventListener('ais-tk:zip-progress', onProgress);
      if (idleTimer) clearTimeout(idleTimer);
      zipBtn.classList.remove('is-cancelling');
      zipBtn.textContent = ZIP_DEFAULT_LABEL;
      zipBtn.title = 'Сообщения и вложения отдельными файлами в одном ZIP-архиве';
    };

    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        window.dispatchEvent(new CustomEvent('ais-tk:cancel-export'));
        showErrorBanner('❌ Таймаут: нет ответа от Drive API более 45 с');
        finish();
      }, ZIP_IDLE_TIMEOUT_MS);
    };

    const onProgress = (event) => {
      let progress;
      try {
        progress = JSON.parse(event.detail);
      } catch (_) {
        return;
      }
      armIdleTimer();

      if (progress.cancelled) {
        showToast('ℹ️ Экспорт отменён', 3000);
        finish();
        return;
      }
      if (progress.error) {
        showErrorBanner(`❌ ${progress.error}`);
        finish();
        return;
      }
      if (progress.finished) {
        const failed = progress.failed || [];
        if (progress.warning) {
          showErrorBanner(`⚠️ ${progress.warning}`);
          runCompatibilityCheck();
        } else if (failed.length) {
          showErrorBanner(
            `⚠️ Архив готов, но вложений не скачано: ${failed.length}. ${failed.slice(0, 2).join('; ')}`
          );
        } else {
          showToast(`✅ Архив готов: ${progress.entries} файлов, вложений ${progress.attachments}`, 4500);
        }
        finish();
        return;
      }
      if (progress.phase === 'meta') {
        zipBtn.textContent = `✕ Мета ${progress.done}/${progress.total}`;
      } else if (progress.phase === 'attachments') {
        zipBtn.textContent = `✕ Файлы ${progress.done}/${progress.total}`;
      } else if (progress.phase === 'packing') {
        zipBtn.textContent = '⏳ Упаковка...';
      }
    };

    zipExportInProgress = true;
    zipBtn.classList.add('is-cancelling');
    zipBtn.textContent = '✕ Готовим...';
    zipBtn.title = 'Нажмите повторно для отмены экспорта';
    window.addEventListener('ais-tk:zip-progress', onProgress);
    armIdleTimer();

    const domTurnCount = typeof document !== 'undefined' ? document.querySelectorAll('ms-chat-turn').length : 0;
    const domFileTurns =
      typeof document !== 'undefined'
        ? document.querySelectorAll('ms-chat-turn:not(.text-chunk-host):not(.tool-activity-host)').length
        : 0;
    const domFileCount = Math.max(fileRegistry.size, domFileTurns);
    window.dispatchEvent(
      new CustomEvent('ais-tk:export-zip-request', {
        detail: JSON.stringify({ thoughts: includeThoughts, domTurnCount, domFileCount })
      })
    );
  }

  // ==========================================
  // Функция свободного перемещения элементов (Drag & Drop)
  // ==========================================

  function makeDraggable(element, handle, storageKey) {
    if (!element || !handle) return;

    // Восстановление сохранённой позиции без принудительного синхронного reflow (offsetWidth/offsetHeight)
    if (storageKey) {
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey));
        if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
          const estW = element.classList.contains('ais-tk-modal') ? 440 : 150;
          const estH = element.classList.contains('ais-tk-modal') ? 540 : 50;
          const maxLeft = Math.max(10, window.innerWidth - estW - 10);
          const maxTop = Math.max(10, window.innerHeight - estH - 10);
          const left = Math.min(Math.max(10, saved.left), maxLeft);
          const top = Math.min(Math.max(10, saved.top), maxTop);
          element.style.left = `${left}px`;
          element.style.top = `${top}px`;
          element.style.right = 'auto';
          element.style.bottom = 'auto';
        }
      } catch (_) {}
    }

    let isDragging = false;
    let dragStarted = false;
    let startX = 0;
    let startY = 0;
    let initialLeft = 0;
    let initialTop = 0;

    handle.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      // Игнорируем клики по кнопкам управления внутри шапки
      if (handle !== element && e.target.closest('.ais-tk-icon-btn, input, a')) return;

      const rect = element.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      initialLeft = rect.left;
      initialTop = rect.top;
      isDragging = false;
      dragStarted = false;

      const onMouseMove = (moveEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;

        if (!dragStarted) {
          if (Math.hypot(dx, dy) > 4) {
            dragStarted = true;
            isDragging = true;
            element.classList.add('ais-tk-dragging');
            document.body.style.userSelect = 'none';
          } else {
            return;
          }
        }

        const pad = 8;
        const maxLeft = Math.max(pad, window.innerWidth - element.offsetWidth - pad);
        const maxTop = Math.max(pad, window.innerHeight - element.offsetHeight - pad);

        let newLeft = Math.max(pad, Math.min(initialLeft + dx, maxLeft));
        let newTop = Math.max(pad, Math.min(initialTop + dy, maxTop));

        element.style.left = `${newLeft}px`;
        element.style.top = `${newTop}px`;
        element.style.right = 'auto';
        element.style.bottom = 'auto';
      };

      const onMouseUp = () => {
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        document.body.style.userSelect = '';
        element.classList.remove('ais-tk-dragging');

        if (isDragging) {
          if (storageKey) {
            try {
              const r = element.getBoundingClientRect();
              localStorage.setItem(storageKey, JSON.stringify({ left: r.left, top: r.top }));
            } catch (_) {}
          }
          // Подавляем клик после перетаскивания (чтобы кнопка не открывала/закрывала окно)
          const stopClick = (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
          };
          window.addEventListener('click', stopClick, { capture: true, once: true });
          setTimeout(() => {
            window.removeEventListener('click', stopClick, { capture: true });
            isDragging = false;
            dragStarted = false;
          }, 100);
        }
      };

      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });
  }

  function createDomElements() {
    if (document.getElementById('ais-tk-root')) return;

    const root = document.createElement('div');
    root.id = 'ais-tk-root';

    badgeEl = document.createElement('button');
    badgeEl.type = 'button';
    badgeEl.className = 'ais-tk-badge';
    badgeEl.title = 'AI Studio Toolkit (Alt + F)';
    badgeEl.innerHTML = `
      <span class="ais-tk-badge-icon">🧰</span>
      <span class="ais-tk-badge-label">Toolkit</span>
      <span class="ais-tk-badge-count">0</span>
      <span class="ais-tk-daily-badge" hidden title="Суточный лимит текущей модели исчерпан">🚫 RPD</span>
      <span class="ais-tk-compat-badge" hidden title="Обнаружена несовместимость с сайтом">⚠️</span>
    `;
    badgeEl.addEventListener('click', () => toggleModal());
    root.appendChild(badgeEl);

    modalEl = document.createElement('div');
    modalEl.className = 'ais-tk-modal ais-tk-hidden';
    modalEl.innerHTML = `
      <div class="ais-tk-modal-header">
        <div class="ais-tk-modal-title">AI Studio Toolkit</div>
        <button type="button" class="ais-tk-icon-btn ais-tk-close-btn" title="Закрыть (Esc)">✕</button>
      </div>
      <div class="ais-tk-error-banner" hidden>
        <span class="ais-tk-error-banner-msg"></span>
        <button type="button" class="ais-tk-error-banner-close" title="Скрыть сообщение">✕</button>
      </div>
      <div class="ais-tk-tabs" role="tablist">
        <button type="button" class="ais-tk-tab-btn is-active" data-tab="files" role="tab" aria-selected="true">Лента (0)</button>
        <button type="button" class="ais-tk-tab-btn" data-tab="limits" role="tab" aria-selected="false">Лимиты и экспорт</button>
        <button type="button" class="ais-tk-tab-btn" data-tab="settings" role="tab" aria-selected="false">Настройки <span class="ais-tk-tab-dot" hidden>●</span></button>
      </div>
      <div class="ais-tk-tab-panel" data-tab-panel="files">
        <div class="ais-tk-search-wrap">
          <input type="text" class="ais-tk-search-input" placeholder="Поиск по имени, тексту, токенам или #ходу... (Alt + F)">
          <button type="button" class="ais-tk-search-clear" hidden title="Очистить поиск">✕</button>
        </div>
        <div class="ais-tk-kind-toolbar">
          <button type="button" class="ais-tk-pill-btn is-active" data-kind="all">Все</button>
          <button type="button" class="ais-tk-pill-btn" data-kind="files">Файлы</button>
          <button type="button" class="ais-tk-pill-btn" data-kind="messages">Сообщения</button>
        </div>
        <div class="ais-tk-files-toolbar">
          <div class="ais-tk-filter-pills">
            <button type="button" class="ais-tk-pill-btn is-active" data-role="all">Все</button>
            <button type="button" class="ais-tk-pill-btn" data-role="user">Мои</button>
            <button type="button" class="ais-tk-pill-btn" data-role="model">Модели</button>
          </div>
          <div class="ais-tk-sort-controls">
            <select class="ais-tk-sort-select" title="Поле сортировки">
              <option value="chat">По ходу чата</option>
              <option value="tokens">По токенам</option>
              <option value="name">По имени</option>
            </select>
            <button type="button" class="ais-tk-sort-dir-btn" title="Переключить направление сортировки">↑ Старые</button>
          </div>
        </div>
        <div class="ais-tk-progress-bar" style="display: none;"></div>
        <div class="ais-tk-list"></div>
        <div class="ais-tk-files-footer">
          <span class="ais-tk-files-summary">Файлы не найдены</span>
          <div class="ais-tk-files-actions">
            <button type="button" class="ais-tk-scan-cancel-btn" hidden>Отмена</button>
            <button type="button" class="ais-tk-rescan-btn" title="Принудительно пролистать историю для чтения скрытых ходов DOM">Досканировать DOM</button>
          </div>
        </div>
      </div>
      <div class="ais-tk-tab-panel" data-tab-panel="limits" hidden>
        <div class="ais-tk-rate-limits">
          <div class="ais-tk-rl-header">
            <span class="ais-tk-daily-title">Модели в суточном лимите</span>
            <span class="ais-tk-rl-reset" title="Сброс в полночь по Pacific Time">Сброс PT: --:--</span>
          </div>
          <div class="ais-tk-daily-list"></div>
        </div>
        <div class="ais-tk-export-row">
          <label class="ais-tk-export-toggle" title="Включать рассуждения модели (thinking) в архив">
            <input type="checkbox" class="ais-tk-export-thoughts">
            <span>Рассуждения</span>
          </label>
          <button type="button" class="ais-tk-zip-btn" title="Сообщения и вложения отдельными файлами в одном ZIP-архиве">📦 По сообщениям</button>
        </div>
      </div>
      <div class="ais-tk-tab-panel" data-tab-panel="settings" hidden>
        <div class="ais-tk-perf-box">
          <div class="ais-tk-perf-header">⚡ Ускорение AI Studio</div>
          <div class="ais-tk-perf-grid">
            <label class="ais-tk-perf-toggle"><input type="checkbox" data-perf-key="turboFocus"><span>Турбо-фокус ленты</span></label>
            <label class="ais-tk-perf-toggle"><input type="checkbox" data-perf-key="inputIsolation"><span>Изоляция ввода</span></label>
            <label class="ais-tk-perf-toggle"><input type="checkbox" data-perf-key="disableSpellcheck"><span>Без орфографии</span></label>
            <label class="ais-tk-perf-toggle"><input type="checkbox" data-perf-key="simplifyVisuals"><span>Упростить визуал</span></label>
            <label class="ais-tk-perf-toggle"><input type="checkbox" data-perf-key="hideCollapsedThoughts"><span>Закрытые рассуждения</span></label>
            <label class="ais-tk-perf-toggle"><input type="checkbox" data-perf-key="topTurnActions"><span>Кнопки ходов сверху</span></label>
            <label class="ais-tk-perf-toggle"><input type="checkbox" data-perf-key="hideUpgradeCallout"><span>Скрывать баннер апгрейда</span></label>
            <label class="ais-tk-perf-toggle"><input type="checkbox" data-perf-key="hideUrlContextNudge"><span>Скрывать URL Context</span></label>
            <label class="ais-tk-perf-toggle is-wide"><input type="checkbox" data-perf-key="autoCollapseCodeBlocks"><span>Сворачивать блоки кода (кроме последнего ответа)</span></label>
          </div>
        </div>
        <div class="ais-tk-alert-box">
          <div class="ais-tk-perf-header">🔔 Сигнал фоновой вкладки</div>
          <div class="ais-tk-perf-grid">
            <label class="ais-tk-perf-toggle"><input type="checkbox" data-alert-key="tabBadge"><span>Иконка и заголовок</span></label>
            <label class="ais-tk-perf-toggle"><input type="checkbox" data-alert-key="osNotifications"><span>Уведомления ОС</span></label>
          </div>
        </div>
        <div class="ais-tk-compat-panel" hidden></div>
        <div class="ais-tk-modal-footer">
          <div class="ais-tk-footer-actions">
            <button type="button" class="ais-tk-compat-btn" title="Показать подробности совместимости DOM и API с текущим сайтом">✅ Сайт OK</button>
          </div>
        </div>
      </div>
    `;

    errorBannerEl = modalEl.querySelector('.ais-tk-error-banner');
    errorBannerMsgEl = modalEl.querySelector('.ais-tk-error-banner-msg');
    modalEl.querySelector('.ais-tk-error-banner-close').addEventListener('click', hideErrorBanner);

    modalEl.querySelectorAll('.ais-tk-tab-btn').forEach((btn) => {
      const tid = btn.dataset.tab;
      tabButtons[tid] = btn;
      btn.addEventListener('click', () => switchModalTab(tid));
    });
    modalEl.querySelectorAll('.ais-tk-tab-panel').forEach((panel) => {
      tabPanels[panel.dataset.tabPanel] = panel;
    });

    searchInput = modalEl.querySelector('.ais-tk-search-input');
    searchClearBtn = modalEl.querySelector('.ais-tk-search-clear');
    sortSelectEl = modalEl.querySelector('.ais-tk-sort-select');
    sortDirBtn = modalEl.querySelector('.ais-tk-sort-dir-btn');
    modalEl.querySelectorAll('.ais-tk-pill-btn[data-role]').forEach((btn) => {
      const role = btn.dataset.role;
      roleFilterBtns[role] = btn;
      btn.addEventListener('click', () => {
        filesSortPrefs.roleFilter = role;
        saveFilesSortPrefs(filesSortPrefs);
        syncFilesControlsUi();
        renderList();
      });
    });
    modalEl.querySelectorAll('.ais-tk-pill-btn[data-kind]').forEach((btn) => {
      const kind = btn.dataset.kind;
      kindFilterBtns[kind] = btn;
      btn.addEventListener('click', () => {
        filesSortPrefs.itemKind = kind;
        saveFilesSortPrefs(filesSortPrefs);
        syncFilesControlsUi();
        renderList();
      });
    });

    sortSelectEl.addEventListener('change', () => {
      const next = sortSelectEl.value;
      filesSortPrefs.sortBy = next;
      filesSortPrefs.sortDir = next === 'tokens' ? 'desc' : 'asc';
      saveFilesSortPrefs(filesSortPrefs);
      syncFilesControlsUi();
      renderList();
    });

    sortDirBtn.addEventListener('click', () => {
      filesSortPrefs.sortDir = filesSortPrefs.sortDir === 'desc' ? 'asc' : 'desc';
      saveFilesSortPrefs(filesSortPrefs);
      syncFilesControlsUi();
      renderList();
    });

    searchClearBtn.addEventListener('click', () => {
      searchInput.value = '';
      renderList('');
      searchInput.focus({ preventScroll: true });
    });

    filesSummaryEl = modalEl.querySelector('.ais-tk-files-summary');
    rescanBtnEl = modalEl.querySelector('.ais-tk-rescan-btn');
    cancelScanBtnEl = modalEl.querySelector('.ais-tk-scan-cancel-btn');
    rescanBtnEl.addEventListener('click', () => scanAllTurns());
    cancelScanBtnEl.addEventListener('click', () => cancelHistoryScan());

    listEl = modalEl.querySelector('.ais-tk-list');
    progressBarEl = modalEl.querySelector('.ais-tk-progress-bar');
    dailyTitleEl = modalEl.querySelector('.ais-tk-daily-title');
    dailyListEl = modalEl.querySelector('.ais-tk-daily-list');
    rlResetEl = modalEl.querySelector('.ais-tk-rl-reset');
    dailyBadgeEl = badgeEl.querySelector('.ais-tk-daily-badge');
    exportThoughtsEl = modalEl.querySelector('.ais-tk-export-thoughts');
    zipBtn = modalEl.querySelector('.ais-tk-zip-btn');
    compatBadgeEl = badgeEl.querySelector('.ais-tk-compat-badge');
    settingsTabDotEl = modalEl.querySelector('.ais-tk-tab-dot');
    compatBtnEl = modalEl.querySelector('.ais-tk-compat-btn');
    compatPanelEl = modalEl.querySelector('.ais-tk-compat-panel');

    compatBtnEl.addEventListener('click', async () => {
      if (!compatPanelEl) return;
      const willOpen = compatPanelEl.hidden;
      compatPanelEl.hidden = !willOpen;
      if (willOpen) {
        const report = lastCompatReport || (await runCompatibilityCheck());
        renderCompatPanelDetails(report);
      }
    });

    modalEl.querySelectorAll('input[data-perf-key]').forEach((input) => {
      const key = input.dataset.perfKey;
      input.checked = !!perfPrefs[key];
      input.addEventListener('change', () => {
        perfPrefs[key] = input.checked;
        savePerfPrefs(perfPrefs);
        applyPerfPrefsToDom();
      });
    });

    modalEl.querySelectorAll('input[data-alert-key]').forEach((input) => {
      const key = input.dataset.alertKey;
      input.checked = !!alertPrefs[key];
      input.addEventListener('change', () => {
        alertPrefs[key] = input.checked;
        saveAlertPrefs(alertPrefs);
        if (key === 'tabBadge') {
          applyTabAlertUi(alertPrefs.tabBadge ? desiredTabUiStatus : 'idle');
        } else if (key === 'osNotifications' && !alertPrefs.osNotifications) {
          try {
            chrome.runtime.sendMessage({ type: 'ais-tk:clear-notify' });
          } catch (_) {}
        }
      });
    });

    exportThoughtsEl.checked = getExportThoughtsPreference();
    exportThoughtsEl.addEventListener('change', () => {
      try {
        localStorage.setItem(EXPORT_THOUGHTS_KEY, exportThoughtsEl.checked ? '1' : '0');
      } catch (_) {}
    });
    zipBtn.addEventListener('click', exportMessagesToZip);
    modalEl.querySelector('.ais-tk-close-btn').addEventListener('click', closeModal);

    searchInput.addEventListener('input', (e) => renderList(e.target.value.trim().toLowerCase()));
    searchInput.addEventListener('keydown', (e) => {
      const cards = Array.from(listEl.querySelectorAll('.ais-tk-card'));
      if (cards.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        activeIndex = Math.min(activeIndex + 1, cards.length - 1);
        updateCardHighlight(cards);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        activeIndex = Math.max(activeIndex - 1, 0);
        updateCardHighlight(cards);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const targetCard = activeIndex >= 0 ? cards[activeIndex] : cards[0];
        if (targetCard) {
          const trigger = targetCard.querySelector('.ais-tk-card-main') || targetCard;
          trigger.click();
        }
      }
    });

    function updateCardHighlight(cards) {
      cards.forEach((c, idx) => {
        if (idx === activeIndex) {
          c.classList.add('selected');
          c.scrollIntoView({ block: 'nearest' });
        } else {
          c.classList.remove('selected');
        }
      });
    }

    root.appendChild(modalEl);
    document.body.appendChild(root);

    makeDraggable(badgeEl, badgeEl, 'ais-tk-badge-pos');
    makeDraggable(modalEl, modalEl.querySelector('.ais-tk-modal-header'), 'ais-tk-modal-pos');

    window.addEventListener('resize', () => {
      clampVisibleElementToViewport(badgeEl, 130, 44);
      clampVisibleElementToViewport(modalEl, 440, 540);
    });

    window.addEventListener('keydown', (e) => {
      if (e.altKey && (e.code === 'KeyF' || e.key === 'f' || e.key === 'а' || e.key === 'А')) {
        e.preventDefault();
        toggleModal();
      } else if (e.key === 'Escape' && !modalEl.classList.contains('ais-tk-hidden')) {
        e.preventDefault();
        closeModal();
      }
    });

    document.addEventListener('click', (e) => {
      if (!e.isTrusted || deleteInFlight) return;
      const inRoot =
        typeof e.composedPath === 'function'
          ? e.composedPath().includes(root)
          : root.contains(e.target);
      if (!modalEl.classList.contains('ais-tk-hidden') && !inRoot) {
        closeModal();
      }
    });
  }

  // ==========================================
  // 7. Инициализация
  // ==========================================

  const MAX_COMPAT_AUTO_RETRIES = 2;
  const COMPAT_RETRY_DELAYS_MS = [4000, 8000];

  function shouldDeferInitialCompatCheck(visibilityState) {
    return visibilityState === 'hidden';
  }

  function getNextCompatRetryDelay({
    issuesCount = 0,
    autoRetriesUsed = 0,
    isHidden = false,
    maxRetries = MAX_COMPAT_AUTO_RETRIES,
    delaysMs = COMPAT_RETRY_DELAYS_MS
  } = {}) {
    if (isHidden || Number(issuesCount) <= 0) return null;
    const used = Number(autoRetriesUsed) || 0;
    if (used >= maxRetries) return null;
    const idx = Math.min(used, Math.max(0, delaysMs.length - 1));
    return Number(delaysMs[idx]) || 4000;
  }

  let initialCompatTimer = null;
  let compatRetryTimer = null;
  let pendingInitialCompat = false;
  let compatAutoRetries = 0;

  function clearCompatTimers() {
    if (initialCompatTimer) {
      clearTimeout(initialCompatTimer);
      initialCompatTimer = null;
    }
    if (compatRetryTimer) {
      clearTimeout(compatRetryTimer);
      compatRetryTimer = null;
    }
  }

  function runCompatAndScheduleRetry({ resetRetries = false } = {}) {
    if (resetRetries) compatAutoRetries = 0;
    return runCompatibilityCheck().then((combined) => {
      if (!combined) return combined;
      if (!combined.issues || combined.issues.length === 0) {
        compatAutoRetries = 0;
        if (compatRetryTimer) {
          clearTimeout(compatRetryTimer);
          compatRetryTimer = null;
        }
        return combined;
      }
      const isHidden = typeof document !== 'undefined' && shouldDeferInitialCompatCheck(document.visibilityState);
      const delay = getNextCompatRetryDelay({
        issuesCount: combined.issues.length,
        autoRetriesUsed: compatAutoRetries,
        isHidden
      });
      if (delay !== null) {
        if (compatRetryTimer) clearTimeout(compatRetryTimer);
        compatRetryTimer = setTimeout(() => {
          compatRetryTimer = null;
          compatAutoRetries++;
          runCompatAndScheduleRetry();
        }, delay);
      }
      return combined;
    });
  }

  function scheduleInitialCompatCheck() {
    clearCompatTimers();
    if (typeof document !== 'undefined' && shouldDeferInitialCompatCheck(document.visibilityState)) {
      pendingInitialCompat = true;
      return;
    }
    pendingInitialCompat = false;
    initialCompatTimer = setTimeout(() => {
      initialCompatTimer = null;
      if (typeof document !== 'undefined' && shouldDeferInitialCompatCheck(document.visibilityState)) {
        pendingInitialCompat = true;
        return;
      }
      ensureChatBindings();
      applyPerfPrefsToDom();
      syncAttachmentNamesFromApi();
      checkDomRateLimitError();
      runCompatAndScheduleRetry({ resetRetries: true });
      refreshDailyLimitUi();
    }, 3500);
  }

  function init() {
    createDomElements();
    applyPerfPrefsToDom();
    startObserver();
    setupInputModeController();
    setupCodeBlockFoldWatcher();
    setupBackgroundAlertController();
    setupRateLimitSignalWatchers();
    pruneStaleStorage();
    scanVisibleDom();
    syncAttachmentNamesFromApi();
    scheduleInitialCompatCheck();
    refreshDailyLimitUi();

    window.addEventListener('popstate', () => scheduleRebind());

    document.addEventListener('visibilitychange', () => {
      if (shouldDeferInitialCompatCheck(document.visibilityState)) return;
      if (pendingInitialCompat) {
        scheduleInitialCompatCheck();
      } else if (lastCompatReport && Array.isArray(lastCompatReport.issues) && lastCompatReport.issues.length > 0) {
        runCompatAndScheduleRetry({ resetRetries: true });
      }
    });

    window.addEventListener('ais-tk:network-update', () => {
      ensureChatBindings();
      pruneMissingTurns();
      scheduleIdleScan();
      syncAttachmentNamesFromApi();
      scheduleTurboFocusSync(120);
      if (lastCompatReport && Array.isArray(lastCompatReport.issues) && lastCompatReport.issues.length > 0) {
        runCompatAndScheduleRetry();
      }
    });

    window.addEventListener('ais-tk:chat-state-updated', () => {
      ensureChatBindings();
      syncAttachmentNamesFromApi();
      runCompatAndScheduleRetry({ resetRetries: true });
      checkDomRateLimitError();
      scheduleTurboFocusSync(120);
    });

    function handleGenerationEvent(detail) {
      exitInputMode();
      if (detail.apiModel) setApiModelForCurrentPath(detail.apiModel);
      const status = Number(detail.status) || 200;
      const kind = detail.rateLimitKind || 'ok';
      const uiModel = getCurrentModelName();
      const modelId = String(detail.apiModel || '') || getCurrentModelId();
      const modelKey = (modelId || uiModel).toLowerCase();

      handleAlertNetworkEvent({ status, rateLimitKind: kind });

      if (kind === 'daily') {
        markDailyLimit(modelKey, {
          model: uiModel,
          modelId,
          resetAt: getNextPacificMidnightTimestamp(),
          source: 'rpc'
        });
      } else if (kind === 'rate_limit_unknown') {
        markDailyLimit(modelKey, {
          model: uiModel,
          modelId,
          resetAt: getNextPacificMidnightTimestamp(),
          source: 'rpc-assumed'
        });
      } else if (kind === 'ok' && status === 200) {
        clearAssumedDailyLimitForModel({ key: modelKey, modelId, model: uiModel });
      }
    }

    window.addEventListener('ais-tk:generation-event', (e) => {
      handleGenerationEvent(e.detail || {});
    });
  }

  function setupRateLimitSignalWatchers() {
    if (typeof MutationObserver === 'undefined') return;

    const TOAST_SELECTOR = 'ms-toast-snack-bar-container, .mat-mdc-snack-bar-container, simple-snack-bar';
    const isToastNode = (el) => !!(el && el.matches && el.matches(TOAST_SELECTOR));

    const inspectToast = (el) => {
      setTimeout(() => handleRateLimitToast(el.textContent || ''), 0);
    };

    const toastObserver = new MutationObserver((mutations) => {
      if ((observedChatEl && !observedChatEl.isConnected) || lastKnownPathname !== window.location.pathname) {
        scheduleRebind();
      }
      for (const mutation of mutations) {
        if (!mutation.addedNodes || mutation.addedNodes.length === 0) continue;
        const host = mutation.target;
        const hostIsOverlay = !!(
          host && host.nodeType === Node.ELEMENT_NODE &&
          (isToastNode(host) ||
            host.classList?.contains('cdk-overlay-container') ||
            host.classList?.contains('cdk-global-overlay-wrapper'))
        );
        for (const node of mutation.addedNodes) {
          if (!node || node.nodeType !== Node.ELEMENT_NODE) continue;
          if (isToastNode(node)) {
            inspectToast(node);
          } else if (hostIsOverlay && node.childElementCount > 0) {
            node.querySelectorAll(TOAST_SELECTOR).forEach(inspectToast);
          }
        }
      }
    });
    toastObserver.observe(document.body, { childList: true, subtree: true });

    let observedModelHost = null;
    let modelObserver = null;
    const attachModelWatcher = (attempt = 0) => {
      const host = document.querySelector('ms-right-side-panel') || document.querySelector('ms-model-selector');
      if (host) {
        if (host !== observedModelHost) {
          if (modelObserver) modelObserver.disconnect();
          modelObserver = new MutationObserver(() => {
            readDomModelInfo();
            refreshDailyLimitUi();
          });
          modelObserver.observe(host, { childList: true, subtree: true, characterData: true });
          observedModelHost = host;
        }
        readDomModelInfo();
        refreshDailyLimitUi();
        return;
      }
      if (attempt < 10) setTimeout(() => attachModelWatcher(attempt + 1), 1500);
    };
    attachModelWatcher();
  }

  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    try {
      chrome.runtime.onMessage.addListener((message) => {
        if (!message || message.type !== 'ais-tk:bg-state') return false;
        if (typeof message.isBackground === 'boolean') {
          workerBgState = message.isBackground;
          if (typeof syncBgStateHandler === 'function') syncBgStateHandler();
        }
        return false;
      });
    } catch (_) {}

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      migrateLegacyStorage,
      maskEmail,
      sanitizeReportText,
      parseNumericTokens,
      extractModelName,
      matchDomTurnsToFileChunks,
      matchApiFilesToSlotTurnIds,
      findMessageTurnElement,
      evaluateDomCompatibility,
      parseRateLimitToast,
      getNextPacificMidnightTimestamp,
      getPacificDayString,
      formatRemaining,
      pruneDailyLimits,
      isAssumedDailySource,
      applyGenerationToDailyLimits,
      shouldMarkDailyLimitFromApiError,
      isDailyRateLimitErrorText,
      extractModelSlug,
      findDailyLimitEntry,
      pruneStaleStorage,
      formatDailyLimitsList,
      DEFAULT_FILES_SORT_PREFS,
      parseFilesSortPrefs,
      sortAndFilterFiles,
      clampElementPos,
      computeAnchoredModalPos,
      exportMessagesToZip,
      parsePerfPrefs,
      shouldEnterInputMode,
      isSubmitKeyEvent,
      selectTurboHiddenIndices,
      selectCodeBlockIndicesToCollapse,
      shouldIncludeTurnInFeed,
      formatExactTokens,
      findDeleteMenuItem,
      shouldDeferInitialCompatCheck,
      getNextCompatRetryDelay,
      DEFAULT_ALERT_PREFS,
      parseAlertPrefs,
      stripAlertTitlePrefix,
      formatAlertTitle,
      isRunButtonStopState,
      resolveDomGeneratingState,
      resolveBackgroundState,
      isNewChatSaveTransition,
      createTabAlertState,
      reduceTabAlertState
    };
  }
})();
