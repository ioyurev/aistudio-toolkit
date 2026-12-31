// Фоновый воркер: отслеживает реальное фоновое состояние вкладок (!active || !window.focused)
// и управляет системными уведомлениями о завершении генерации.

const AISTUDIO_URL = 'https://aistudio.google.com/*';

function queryTabBackgroundState(tabId, callback) {
  if (!tabId || !chrome.tabs || !chrome.windows) {
    callback(null);
    return;
  }
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError || !tab) {
      callback(null);
      return;
    }
    chrome.windows.get(tab.windowId, (win) => {
      if (chrome.runtime.lastError || !win) {
        callback(!tab.active);
        return;
      }
      callback(!tab.active || !win.focused);
    });
  });
}

function pushBgStateToTab(tabId) {
  queryTabBackgroundState(tabId, (isBackground) => {
    if (isBackground === null) return;
    chrome.tabs.sendMessage(tabId, { type: 'ais-tk:bg-state', isBackground }, () => {
      void chrome.runtime.lastError;
    });
  });
}

function broadcastBgStateToAiStudioTabs() {
  if (!chrome.tabs || !chrome.tabs.query) return;
  chrome.tabs.query({ url: AISTUDIO_URL }, (tabs) => {
    if (chrome.runtime.lastError || !Array.isArray(tabs)) return;
    for (let i = 0; i < tabs.length; i++) {
      if (tabs[i] && tabs[i].id) pushBgStateToTab(tabs[i].id);
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  if (message.type === 'ais-tk:query-bg-state') {
    const tabId = sender.tab && sender.tab.id;
    queryTabBackgroundState(tabId, (isBackground) => {
      sendResponse({ isBackground });
    });
    return true;
  }

  if (message.type === 'ais-tk:notify') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId && chrome.notifications) {
      const notifId = `ais-tk-turn-${tabId}`;
      const isError = message.kind === 'error';
      const title = String(message.title || 'Google AI Studio').slice(0, 120);
      const body = String(
        message.message || (isError ? 'Ошибка или достигнут лимит модели' : 'Модель завершила ответ')
      ).slice(0, 240);
      chrome.notifications.clear(notifId, () => {
        chrome.notifications.create(
          notifId,
          {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: isError ? `⚠️ ${title}` : `✅ ${title}`,
            message: body
          },
          () => {
            void chrome.runtime.lastError;
          }
        );
      });
    }
    return false;
  }

  if (message.type === 'ais-tk:clear-notify') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId && chrome.notifications) {
      chrome.notifications.clear(`ais-tk-turn-${tabId}`, () => {
        void chrome.runtime.lastError;
      });
    }
    return false;
  }

  return false;
});

if (chrome.notifications && chrome.notifications.onClicked) {
  chrome.notifications.onClicked.addListener((notifId) => {
    const match = String(notifId || '').match(/^ais-tk-turn-(\d+)$/);
    if (!match) return;
    const tabId = Number(match[1]);
    chrome.notifications.clear(notifId, () => {
      void chrome.runtime.lastError;
    });
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) return;
      chrome.windows.update(tab.windowId, { focused: true }, () => {
        void chrome.runtime.lastError;
        chrome.tabs.update(tabId, { active: true }, () => {
          void chrome.runtime.lastError;
        });
      });
    });
  });
}

if (chrome.tabs && chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener(() => {
    broadcastBgStateToAiStudioTabs();
  });
}

if (chrome.windows && chrome.windows.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener(() => {
    broadcastBgStateToAiStudioTabs();
  });
}

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (!chrome.notifications) return;
    chrome.notifications.clear(`ais-tk-turn-${tabId}`, () => {
      void chrome.runtime.lastError;
    });
  });
}
