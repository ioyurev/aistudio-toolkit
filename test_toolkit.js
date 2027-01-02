'use strict';

const assert = require('node:assert/strict');

const interceptor = require('./interceptor.js');
const content = require('./content.js');

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

function runTest(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`PASS: ${name}`);
    })
    .catch((err) => {
      console.error(`FAIL: ${name}`);
      throw err;
    });
}

function makeFakeDoc({
  hasPromptBox = true,
  hasTextarea = true,
  hasRun = true,
  hasScroller = true,
  hasModel = true,
  hasRightSidePanel = true,
  hasTokens = true,
  hasAccount = true,
  hasVirtualContainer = true,
  hasTurnContent = true,
  totalTurns = 4,
  fileTurns = 1,
  renderedFileChunks = 1,
  renderedFileNames = 1
} = {}) {
  const mapSingle = {
    'ms-prompt-box': hasPromptBox ? { tagName: 'MS-PROMPT-BOX' } : null,
    'ms-prompt-box textarea': hasTextarea ? { tagName: 'TEXTAREA' } : null,
    'ms-run-button button': hasRun ? { tagName: 'BUTTON' } : null,
    'ms-autoscroll-container': hasScroller ? { tagName: 'MS-AUTOSCROLL-CONTAINER' } : null,
    'ms-model-selector': hasModel ? { tagName: 'MS-MODEL-SELECTOR' } : null,
    'ms-right-side-panel': hasRightSidePanel ? { tagName: 'MS-RIGHT-SIDE-PANEL' } : null,
    'button.runsettings-toggle-button': hasRightSidePanel ? { tagName: 'BUTTON' } : null,
    '.v3-token-count-value': hasTokens ? { tagName: 'SPAN' } : null,
    '.token-container': null,
    '.token-count-container': null,
    '[aria-label*="@"]': hasAccount ? { tagName: 'BUTTON' } : null,
    '.account-switcher-button': null,
    '.virtual-scroll-container': hasVirtualContainer ? { tagName: 'DIV' } : null,
    '.turn-content': hasTurnContent ? { tagName: 'DIV' } : null
  };
  const mapAll = {
    'ms-chat-turn': new Array(totalTurns).fill({}),
    'ms-chat-turn:not(.text-chunk-host):not(.tool-activity-host)': new Array(fileTurns).fill({}),
    'ms-file-chunk, .file-chunk-container': new Array(renderedFileChunks).fill({}),
    'ms-file-chunk .name, .file-chunk-container .name': new Array(renderedFileNames).fill({})
  };
  return {
    querySelector: (sel) => (sel in mapSingle ? mapSingle[sel] : null),
    querySelectorAll: (sel) => (sel in mapAll ? mapAll[sel] : [])
  };
}

const { ROOT_IDX, CHUNK_IDX } = interceptor;

function makeChunk({
  text = '',
  role = 'user',
  tokens = 10,
  ts = 1796112658,
  driveIds = null,
  inline = null,
  isAnswer = false,
  isThought = false,
  errorText = ''
}) {
  const arr = new Array(37).fill(null);
  arr[CHUNK_IDX.TEXT] = text;
  arr[CHUNK_IDX.ROLE] = role;
  arr[CHUNK_IDX.TOKENS] = tokens;
  if (driveIds) arr[CHUNK_IDX.DRIVE_IDS] = driveIds;
  if (isAnswer) arr[CHUNK_IDX.IS_ANSWER] = 1;
  if (isThought) arr[CHUNK_IDX.IS_THOUGHT] = 1;
  if (inline) arr[CHUNK_IDX.INLINE_FILES] = inline;
  arr[CHUNK_IDX.ERROR_TEXT] = errorText;
  arr[CHUNK_IDX.TIMESTAMP] = [String(ts), 0];
  return arr;
}

function makePromptJson({ id = 'prompts/PROMPT_1', title = 'Тестовый чат', model = 'models/gemini-4-neon', chunks = [] }) {
  const root = new Array(14).fill(null);
  root[ROOT_IDX.PROMPT_ID] = id;
  root[ROOT_IDX.MODEL_INFO] = new Array(48).fill(null);
  root[ROOT_IDX.MODEL_INFO][ROOT_IDX.MODEL_SLUG] = model;
  root[ROOT_IDX.TITLE_WRAP] = [title];
  root[ROOT_IDX.CHUNKS_WRAP] = [chunks, []];
  return JSON.stringify([root]);
}

function readZipEntries(buffer) {
  const view = new DataView(buffer);
  const decoder = new TextDecoder('utf-8');
  const entries = [];
  let offset = 0;

  while (offset + 4 <= buffer.byteLength) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const flags = view.getUint16(offset + 6, true);
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = decoder.decode(new Uint8Array(buffer, nameStart, nameLen));
    const data = decoder.decode(new Uint8Array(buffer, dataStart, compSize));
    entries.push({ name, flags, data });
    offset = dataStart + compSize;
  }

  const eocdOffset = buffer.byteLength - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50, 'Отсутствует сигнатура EOCD');
  const totalCount = view.getUint16(eocdOffset + 8, true);
  assert.equal(totalCount, entries.length, 'Количество записей в EOCD не совпадает с local headers');
  return entries;
}

async function main() {
  await runTest('decodeBase64Bytes: UTF-8, URL-safe и data URI', () => {
    const sample = 'Привет, AI Studio! №1 — проверка UTF-8.';
    const std = b64(sample);
    assert.equal(interceptor.base64ByteLength(std), Buffer.byteLength(sample, 'utf8'));
    assert.equal(Buffer.from(interceptor.decodeBase64Bytes(std)).toString('utf8'), sample);

    const urlSafeNoPad = std.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    assert.equal(Buffer.from(interceptor.decodeBase64Bytes(urlSafeNoPad)).toString('utf8'), sample);

    const dataUri = `data:text/markdown;base64,${std}`;
    assert.equal(Buffer.from(interceptor.decodeBase64Bytes(dataUri)).toString('utf8'), sample);
  });

  await runTest('decodeChatState: inline chunk[23], legacy chunk[3], версии и chunk[28]', () => {
    const chunks = [
      makeChunk({ text: 'Первый вопрос', role: 'user', tokens: 20 }),
      makeChunk({
        text: '',
        role: 'user',
        tokens: 150,
        inline: ['text/markdown', b64('# Версия 1\nТекст'), null, null, null, 'рукопись.md']
      }),
      makeChunk({
        text: '',
        role: 'user',
        tokens: 180,
        inline: ['text/markdown', b64('# Версия 2\nОбновление'), null, null, null, 'рукопись.md']
      }),
      makeChunk({
        text: '',
        role: 'user',
        tokens: 150,
        inline: ['text/markdown', b64('# Версия 1\nТекст'), null, null, null, 'рукопись.md']
      }),
      makeChunk({
        text: 'Сравни со старым файлом',
        role: 'user',
        tokens: 30,
        driveIds: ['1AbCdEfGhIjKlMnOpQrStUvWxYz'] // pragma: allowlist secret
      }),
      makeChunk({ text: 'Думаю над ответом', role: 'model', isThought: true, tokens: 40 }),
      makeChunk({ text: 'Готовый ответ', role: 'model', isAnswer: true, tokens: 60 }),
      makeChunk({ text: '', role: 'model', errorText: 'An internal error has occurred.' }),
      makeChunk({ text: '', role: 'user', inline: ['text/plain'] })
    ];

    const raw = makePromptJson({ chunks });
    const state = interceptor.decodeChatState(raw);
    assert.ok(state, 'Состояние должно декодироваться');
    assert.equal(state.title, 'Тестовый чат');
    assert.equal(state.model, 'gemini-4-neon');
    assert.equal(state.totalChunks, 9);
    assert.equal(state.invalidInlineCount, 1);
    assert.equal(state.fileChunks.length, 4);

    const v1Id = state.fileChunks[0].id;
    const v2Id = state.fileChunks[1].id;
    const dupV1Id = state.fileChunks[2].id;
    const driveId = state.fileChunks[3].id;
    assert.notEqual(v1Id, v2Id, 'Разные версии файла с тем же именем должны иметь разные ID');
    assert.equal(v1Id, dupV1Id, 'Идентичный повторный файл должен иметь тот же ID');
    assert.equal(driveId, '1AbCdEfGhIjKlMnOpQrStUvWxYz'); // pragma: allowlist secret

    // Ход модели объединяет thought + answer + error только в рамках смежных model-чанков
    const modelTurn = state.turns.find((t) => t.role === 'model');
    assert.equal(modelTurn.thoughts, 'Думаю над ответом');
    assert.equal(modelTurn.answer, 'Готовый ответ');
    assert.equal(modelTurn.error, 'An internal error has occurred.');
  });

  await runTest('selectBestChatState: приоритет promptId из URL', () => {
    const bodyOther = {
      text: makePromptJson({
        id: 'prompts/OTHER_ID',
        title: 'Чужой',
        chunks: [makeChunk({ text: 'A', role: 'user' })]
      })
    };
    const bodyTarget = {
      text: makePromptJson({
        id: 'prompts/TARGET_999',
        title: 'Нужный',
        chunks: [makeChunk({ text: 'B', role: 'user' })]
      })
    };
    const picked = interceptor.selectBestChatState([bodyOther, bodyTarget], '/u/1/prompts/TARGET_999');
    assert.ok(picked);
    assert.equal(picked.matchedPromptId, true);
    assert.equal(picked.state.title, 'Нужный');
  });

  await runTest('buildMessageFile и buildZip: встроенные рассуждения, ошибки модели и структура архива', async () => {
    const errorTurn = {
      role: 'model',
      ts: 1796112680,
      text: '',
      thoughts: 'Глубокая мысль модели',
      answer: '',
      error: 'Timeout error'
    };
    const msgWithThoughts = interceptor.buildMessageFile(errorTurn, 2, {
      date: '01.01.2026, 12:00',
      model: 'gemini-4-neon',
      attachments: ['002_рукопись.md'],
      includeThoughts: true
    });
    assert.match(msgWithThoughts, /002_рукопись\.md/);
    assert.match(msgWithThoughts, /<details>\n<summary>💭 Рассуждения/);
    assert.match(msgWithThoughts, /Глубокая мысль модели/);
    assert.match(msgWithThoughts, /_Ошибка модели: Timeout error_/);

    const msgWithoutThoughts = interceptor.buildMessageFile(errorTurn, 2, {
      date: '01.01.2026, 12:00',
      model: 'gemini-4-neon',
      attachments: [],
      includeThoughts: false
    });
    assert.doesNotMatch(msgWithoutThoughts, /<details>/);
    assert.doesNotMatch(msgWithoutThoughts, /Глубокая мысль модели/);
    assert.match(msgWithoutThoughts, /_Ошибка модели: Timeout error_/);

    const enc = new TextEncoder();
    const zipBlob = interceptor.buildZip([
      { name: '001_user.md', data: enc.encode('Привет') },
      { name: '002_рукопись.md', data: enc.encode('# Раздел 1\nСодержимое') }
    ]);
    const buf = await zipBlob.arrayBuffer();
    const entries = readZipEntries(buf);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].name, '001_user.md');
    assert.equal(entries[1].name, '002_рукопись.md');
    assert.equal(entries[1].flags & 0x0800, 0x0800, 'Должен быть установлен флаг UTF-8');
    assert.equal(entries[1].data, '# Раздел 1\nСодержимое');
  });

  await runTest('recordPromptStateBody и isPromptStateUrl: защита ResolveDriveResource от вытеснения UpdatePrompt/GenerateContent', () => {
    assert.equal(interceptor.isPromptStateUrl('https://aistudio.google.com/$rpc/MakerSuiteService/ResolveDriveResource'), true);
    assert.equal(interceptor.isPromptStateUrl('https://aistudio.google.com/$rpc/MakerSuiteService/UpdatePrompt'), true);
    assert.equal(interceptor.isPromptStateUrl('https://aistudio.google.com/$rpc/GenerativeService/GenerateContent'), false);

    const validJson = makePromptJson({
      id: 'prompts/PXP_CHAT',
      title: 'Чат pxp',
      chunks: [makeChunk({ text: 'Сообщение 1', role: 'user' })]
    });
    assert.equal(interceptor.recordPromptStateBody('ResolveDriveResource', validJson), true);

    // Короткие или невалидные ответы UpdatePrompt не должны вытеснять сохранённое состояние чата
    for (let i = 0; i < 10; i++) {
      const ackPayload = JSON.stringify([['prompts/PXP_CHAT', null, 'ack_only']]) + ' '.repeat(200);
      assert.equal(interceptor.recordPromptStateBody('UpdatePrompt', ackPayload), false);
    }

    const report = interceptor.analyzeApiCompatibility({
      domTurnCount: 1,
      domFileCount: 0,
      pathname: '/u/1/prompts/PXP_CHAT'
    });
    assert.equal(report.ok, true, 'Валидный снимок ResolveDriveResource должен сохраняться после серии UpdatePrompt');
    assert.equal(report.summary.turnsCount, 1);
  });

  await runTest('runWithConcurrency и shouldCacheAttachmentError: параллелизм, отмена и кэш ошибок', async () => {
    assert.equal(interceptor.shouldCacheAttachmentError(404), true);
    assert.equal(interceptor.shouldCacheAttachmentError(403), true);
    assert.equal(interceptor.shouldCacheAttachmentError(401), false);
    assert.equal(interceptor.shouldCacheAttachmentError(429), false);
    assert.equal(interceptor.shouldCacheAttachmentError(503), false);
    assert.equal(interceptor.shouldCacheAttachmentError(0), false);

    let active = 0;
    let maxActive = 0;
    const items = [10, 20, 30, 40, 50, 60, 70];
    const out = await interceptor.runWithConcurrency(items, 3, async (val) => {
      active++;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 8));
      active--;
      return val * 2;
    });
    assert.deepEqual(out, [20, 40, 60, 80, 100, 120, 140]);
    assert.ok(maxActive <= 3, `Параллелизм не должен превышать лимит 3 (было ${maxActive})`);

    const controller = new AbortController();
    let processed = 0;
    await assert.rejects(
      () =>
        interceptor.runWithConcurrency(
          [1, 2, 3, 4, 5],
          2,
          async (val) => {
            processed++;
            if (val === 2) controller.abort();
            await new Promise((r) => setTimeout(r, 5));
            return val;
          },
          controller.signal
        ),
      (err) => err && err.aborted === true
    );
    assert.ok(processed < 5, 'После abort новые элементы не должны браться в работу');
  });

  await runTest('analyzeApiCompatibility: чистый случай и отлов несовместимостей', () => {
    const goodBody = {
      text: makePromptJson({
        id: 'prompts/P1',
        chunks: [
          makeChunk({
            text: '',
            role: 'user',
            inline: ['text/plain', b64('hello'), null, null, null, 'a.txt']
          })
        ]
      })
    };
    const okRes = interceptor.analyzeApiCompatibility({
      bodies: [goodBody],
      hasDriveToken: false,
      domTurnCount: 1,
      domFileCount: 1,
      pathname: '/u/1/prompts/P1'
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.issues.length, 0);

    const noFileApiBody = {
      text: makePromptJson({
        id: 'prompts/P1',
        chunks: [makeChunk({ text: 'Только текст', role: 'user' })]
      })
    };
    const mismatch = interceptor.analyzeApiCompatibility({
      bodies: [noFileApiBody],
      hasDriveToken: false,
      domTurnCount: 1,
      domFileCount: 3,
      pathname: '/u/1/prompts/P1'
    });
    assert.equal(mismatch.ok, false);
    assert.ok(mismatch.issues.some((i) => i.code === 'api_attachments_mismatch'));

    const missingBody = interceptor.analyzeApiCompatibility({
      bodies: [],
      hasDriveToken: false,
      domTurnCount: 5,
      domFileCount: 0,
      pathname: '/u/1/prompts/P1'
    });
    assert.equal(missingBody.ok, false);
    assert.ok(missingBody.issues.some((i) => i.code === 'api_no_prompt_body'));

    const schemaBrokenBody = interceptor.analyzeApiCompatibility({
      bodies: [],
      unparsedCount: 2,
      hasDriveToken: false,
      domTurnCount: 5,
      domFileCount: 0,
      pathname: '/u/1/prompts/P1'
    });
    assert.equal(schemaBrokenBody.ok, false);
    assert.ok(schemaBrokenBody.issues.some((i) => i.code === 'api_schema_mismatch'));

    const driveNoTokenBody = {
      text: makePromptJson({
        id: 'prompts/P1',
        chunks: [makeChunk({ text: 'С файлом', role: 'user', driveIds: ['1DriveFileId12345'] })]
      })
    };
    const driveWarn = interceptor.analyzeApiCompatibility({
      bodies: [driveNoTokenBody],
      hasDriveToken: false,
      domTurnCount: 1,
      domFileCount: 1,
      pathname: '/u/1/prompts/P1'
    });
    assert.equal(driveWarn.ok, true, 'Отсутствие токена при живом парсере — warn, а не error');
    assert.ok(driveWarn.issues.some((i) => i.code === 'api_drive_token_missing'));
  });

  await runTest('content.js: extractModelName, matchDomTurnsToFileChunks и evaluateDomCompatibility', () => {
    assert.equal(
      content.extractModelName('Gemini 4 Neongemini-4-neonFrontier-level intelligence'),
      'Gemini 4 Neon'
    );
    assert.equal(content.parseNumericTokens('126,636 tokens'), 126636);

    const domTurns = [
      { turnId: 't1', tokens: 100 },
      { turnId: 't2', tokens: 200 }
    ];
    const apiChunks = [
      { chunkIndex: 2, name: 'first.md', tokens: 100 },
      { chunkIndex: 5, name: 'second.md', tokens: 200 }
    ];
    const exactMap = content.matchDomTurnsToFileChunks(domTurns, apiChunks, 10, 10);
    assert.equal(exactMap.get('t1'), 'first.md');
    assert.equal(exactMap.get('t2'), 'second.md');

    const shiftedMap = content.matchDomTurnsToFileChunks(
      [{ turnId: 't2', tokens: 200 }],
      apiChunks,
      10,
      11
    );
    assert.equal(shiftedMap.get('t2'), 'second.md');

    // Несовпадающий токен при сдвиге после удалений НЕ должен привязываться вслепую по индексу
    const noBlindMap = content.matchDomTurnsToFileChunks(
      [{ turnId: 't_wrong', tokens: 999, domName: 'Generated File' }],
      [{ chunkIndex: 0, name: 'old.md', tokens: 111 }],
      5,
      5
    );
    assert.equal(noBlindMap.size, 0);

    // Точное сопоставление слота API -> DOM turnId при сдвиге индексов и дублях
    const slotMap = content.matchApiFilesToSlotTurnIds(
      [
        { turnId: 'dom-5', tokens: 6196, domName: 'thermo_miscibility_legacy.py' },
        { turnId: 'dom-69', tokens: 2925, domName: 'QUARTO_PANDOC_KB.md' }
      ],
      [
        { name: 'SKILL.md', tokens: 908 },
        { name: 'QUARTO_PANDOC_KB.md', tokens: 2925 },
        { name: 'thermo_miscibility_legacy.py', tokens: 6196 }
      ]
    );
    assert.equal(slotMap.has(0), false, 'SKILL.md без совпадения не должен привязываться к чужому ходу');
    assert.equal(slotMap.get(1), 'dom-69');
    assert.equal(slotMap.get(2), 'dom-5');

    // findMessageTurnElement не падает на чужой turnIndex, если preview не найден в DOM
    const fakeTurns = [
      { classList: { contains: () => false }, textContent: 'Другой текст' },
      { classList: { contains: () => false }, textContent: 'Нужное сообщение' }
    ];
    assert.equal(
      content.findMessageTurnElement({ role: 'User', turnIndex: 0, preview: 'Отсутствует' }, fakeTurns),
      null
    );
    assert.equal(
      content.findMessageTurnElement({ role: 'User', turnIndex: 0, preview: 'Нужное сообщение' }, fakeTurns),
      fakeTurns[1]
    );

    const healthyDom = content.evaluateDomCompatibility(makeFakeDoc(), '/u/1/prompts/P1');
    assert.equal(healthyDom.isChatPage, true);
    assert.equal(healthyDom.issues.length, 0);

    const collapsedPanelDom = content.evaluateDomCompatibility(
      makeFakeDoc({ hasModel: false, hasRightSidePanel: true }),
      '/u/1/prompts/P1'
    );
    assert.equal(collapsedPanelDom.checks.modelSelector, true);
    assert.equal(collapsedPanelDom.checks.modelSelectorCollapsed, true);
    assert.equal(collapsedPanelDom.issues.length, 0);

    const brokenDom = content.evaluateDomCompatibility(
      makeFakeDoc({
        hasPromptBox: false,
        hasModel: false,
        hasRightSidePanel: false,
        renderedFileNames: 0,
        hasVirtualContainer: false
      }),
      '/u/1/prompts/P1'
    );
    assert.ok(brokenDom.issues.some((i) => i.code === 'dom_prompt_box_missing'));
    assert.ok(brokenDom.issues.some((i) => i.code === 'dom_model_selector_missing'));
    assert.ok(brokenDom.issues.some((i) => i.code === 'dom_file_chunk_name_missing'));
    assert.ok(brokenDom.issues.some((i) => i.code === 'dom_virtual_turn_structure_missing'));
  });

  await runTest('isGenerationUrl: RPC/REST генерации и отсечение телеметрии /jserror', () => {
    const grpcUrl =
      'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.ai.generativelanguage.v1beta.GenerativeService/GenerateContent';
    const streamUrl =
      'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.ai.generativelanguage.v1beta.GenerativeService/StreamGenerateContent';
    const restUrl =
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?alt=json';
    // pragma: allowlist secret
    const jserrorUrl =
      'https://aistudio.google.com/_/MakerSuite/jserror?name=GenerateContent&error=RESOURCE_EXHAUSTED';
    const driveUrl = 'https://content.googleapis.com/drive/v3/files/abc123?alt=media';

    assert.equal(interceptor.isGenerationUrl(grpcUrl), true, 'gRPC-Web GenerateContent должен распознаваться');
    assert.equal(interceptor.isGenerationUrl(streamUrl), true, 'StreamGenerateContent должен распознаваться');
    assert.equal(interceptor.isGenerationUrl(restUrl), true, 'REST :generateContent должен распознаваться');
    assert.equal(interceptor.isGenerationUrl(jserrorUrl), false, 'Телеметрия /jserror не является запросом генерации');
    assert.equal(interceptor.isGenerationUrl(driveUrl), false, 'Drive API не является запросом генерации');
    assert.equal(interceptor.isGenerationUrl(''), false);
    assert.equal(interceptor.apiModelFromUrl(restUrl), 'gemini-2.5-pro');
    assert.equal(interceptor.apiModelFromUrl(grpcUrl), '');
  });

  await runTest('classifyRpcLimitError: суточная, минутная, неизвестная и успешная ветки', () => {
    // pragma: allowlist secret
    const dailyDetails = b64('quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier');
    // pragma: allowlist secret
    const minuteDetails = b64('quotaId: GenerateRequestsPerMinutePerProjectPerModel-FreeTier');

    const daily = interceptor.classifyRpcLimitError({ status: 200, grpcStatus: '8', detailsBin: dailyDetails });
    assert.equal(daily.kind, 'daily');
    assert.equal(daily.metric, 'PerDay');

    const minute = interceptor.classifyRpcLimitError({ status: 200, grpcStatus: '8', detailsBin: minuteDetails });
    assert.equal(minute.kind, 'minute');

    const http429 = interceptor.classifyRpcLimitError({ status: 429 });
    assert.equal(http429.kind, 'minute');

    const unknown = interceptor.classifyRpcLimitError({ status: 200, grpcStatus: '8' });
    assert.equal(unknown.kind, 'rate_limit_unknown');

    const fromBody = interceptor.classifyRpcLimitError({
      status: 200,
      bodyText: '{"error":{"status":"RESOURCE_EXHAUSTED"}}'
    });
    assert.equal(fromBody.kind, 'rate_limit_unknown');

    const ok = interceptor.classifyRpcLimitError({ status: 200, grpcStatus: '0' });
    assert.equal(ok.kind, 'ok');
  });

  await runTest('parseRateLimitToast: суточный тост с точным временем сброса и минутный кулдаун', () => {
    const now = 1796112658000;
    const dailyToast =
      "You've reached your rate limit for Gemini 2.5 Pro. (resets in 14 hours, 35 minutes). " +
      'Please select a different model, or try again tomorrow.';
    const daily = content.parseRateLimitToast(dailyToast, now);
    assert.equal(daily.kind, 'daily');
    assert.equal(daily.durationMs, 14 * 3600000 + 35 * 60000);
    assert.equal(daily.resetAt, now + 14 * 3600000 + 35 * 60000);

    const shortToast = "You've reached your rate limit. Please wait a few minutes and try again.";
    const minute = content.parseRateLimitToast(shortToast, now);
    assert.equal(minute.kind, 'minute');
    assert.equal(minute.resetAt, now + 60000);

    const lessThanMinute = content.parseRateLimitToast('Rate limit exceeded (resets in less than a minute)', now);
    assert.equal(lessThanMinute.kind, 'minute');
    assert.equal(lessThanMinute.resetAt, now + 60000);

    const noTime = content.parseRateLimitToast("You've reached your rate limit. Please try again later.", now);
    assert.equal(noTime.kind, 'daily_assumed', 'Тост reached your rate limit без таймера помечается как daily_assumed');
    assert.equal(noTime.resetAt, content.getNextPacificMidnightTimestamp(now));

    const calloutBody =
      'You’ve reached your daily limit for this model (resets in 21 hours, 37 minutes). ' +
      'You can switch to another model, wait for it to reset, or upgrade to continue and unlock higher limits.';
    const calloutParsed = content.parseRateLimitToast(calloutBody, now);
    assert.equal(calloutParsed.kind, 'daily');
    assert.equal(calloutParsed.durationMs, 21 * 3600000 + 37 * 60000);
    assert.equal(calloutParsed.resetAt, now + 21 * 3600000 + 37 * 60000);

    const plain = content.parseRateLimitToast('Файл сохранён', now);
    assert.equal(plain.kind, 'none');

    // Автоснятие *-assumed лимита при успешной генерации (HTTP 200, kind: ok),
    // но сохранение точного лимита из тоста с таймером (source: 'toast')
    const initialLimits = {
      'gemini-4-hydrogen': {
        model: 'Gemini 4 Hydrogen',
        modelId: 'gemini-4-hydrogen',
        resetAt: now + 3600000,
        source: 'dom-assumed'
      },
      'gemini-2.5-pro': {
        model: 'Gemini 2.5 Pro',
        modelId: 'gemini-2.5-pro',
        resetAt: now + 3600000,
        source: 'toast'
      }
    };
    const afterSuccess = content.applyGenerationToDailyLimits(
      initialLimits,
      { key: 'gemini-4-hydrogen', modelId: 'gemini-4-hydrogen', status: 200, rateLimitKind: 'ok' },
      now
    );
    assert.equal(afterSuccess.changed, true);
    assert.equal('gemini-4-hydrogen' in afterSuccess.limits, false, 'dom-assumed должен сниматься после успешного ответа');
    assert.equal('gemini-2.5-pro' in afterSuccess.limits, true, 'Не-assumed лимит не должен сниматься');

    const afterConfirmedToast = content.applyGenerationToDailyLimits(
      afterSuccess.limits,
      { key: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', status: 200, rateLimitKind: 'ok' },
      now
    );
    assert.equal(afterConfirmedToast.changed, false);
    assert.equal('gemini-2.5-pro' in afterConfirmedToast.limits, true);

    // Детектор ошибки последнего хода из состояния API: сегодняшний день PT проходит, вчерашний отсекается
    const nowSec = Math.floor(now / 1000);
    const yesterdaySec = nowSec - 30 * 3600;
    assert.equal(
      content.shouldMarkDailyLimitFromApiError(
        { text: "You've reached your rate limit. Please try again later.", ts: nowSec },
        now
      ),
      true
    );
    assert.equal(
      content.shouldMarkDailyLimitFromApiError(
        { text: "You've reached your rate limit. Please try again later.", ts: yesterdaySec },
        now
      ),
      false,
      'Вчерашняя ошибка в истории чата не должна включать бейдж RPD сегодня'
    );

    // Маскирование приватных данных (email и OAuth-токенов)
    assert.equal(content.maskEmail('user.name@example.com'), 'us***@example.com');
    assert.equal(content.maskEmail('a@example.com'), 'a***@example.com');
    assert.equal(content.maskEmail('default_account'), 'default_account');
    const sanitized = content.sanitizeReportText('User test.account@gmail.com token ya29.A0ARrdaM_secret123'); // pragma: allowlist secret
    assert.equal(sanitized, 'User te***@gmail.com token ya29.***');
  });

  await runTest('Суточное хранилище: полночь PT, прунинг и формат остатка', () => {
    const now = Date.now();
    const midnight = content.getNextPacificMidnightTimestamp(now);
    assert.ok(midnight > now, 'Полночь должна быть в будущем');
    assert.ok(midnight - now <= 26 * 3600 * 1000, 'До полуночи PT не больше суток с запасом на DST');
    assert.notEqual(
      content.getPacificDayString(midnight - 2000),
      content.getPacificDayString(midnight),
      'Граница суток должен быть точной'
    );

    const kept = content.pruneDailyLimits(
      {
        active: { resetAt: now + 60000 },
        expired: { resetAt: now - 1000 },
        sameDay: { resetAt: 0, pacificDay: content.getPacificDayString(now) },
        otherDay: { resetAt: 0, pacificDay: '1999-01-01' }
      },
      now
    );
    assert.deepEqual(Object.keys(kept).sort(), ['active', 'sameDay']);

    assert.equal(content.formatRemaining(2 * 3600000 + 15 * 60000), '2ч 15м');
    assert.equal(content.formatRemaining(5 * 60000), '5м');
    assert.equal(content.formatRemaining(0), 'меньше минуты');

    assert.equal(
      content.isDailyRateLimitErrorText("You've reached your rate limit. Please try again later."),
      true,
      'Текст gRPC RESOURCE_EXHAUSTED считается суточным отказом'
    );
    assert.equal(
      content.isDailyRateLimitErrorText('You’ve reached your daily limit for this model.'),
      true,
      'Текст daily limit считается суточным отказом'
    );
    assert.equal(
      content.isDailyRateLimitErrorText('Rate limit exceeded. Please wait a few minutes and try again.'),
      false,
      'Минутный отказ не должен блокировать сутки'
    );
    assert.equal(content.isDailyRateLimitErrorText(''), false);

    // Реальный текст селектора AI Studio склеивает название, slug и описание
    assert.equal(
      content.extractModelSlug('Gemini 4 Hydrogengemini-4-hydrogenAn efficient model with cutting-edge intelligence'),
      'gemini-4-hydrogen',
      'Slug не должен вбирать первую букву следующего слова'
    );
    assert.equal(content.extractModelSlug('gemini-2.5-pro'), 'gemini-2.5-pro');
    assert.equal(content.extractModelSlug(''), '');

    const now2 = Date.now();
    const limits = {
      'gemini-4-hydrogenan': {
        model: 'Gemini 4 Hydrogen',
        modelId: 'gemini-4-hydrogenan',
        resetAt: now2 + 3600000
      },
      'gemini-4-argon': {
        model: 'Gemini 4 Argon',
        modelId: 'gemini-4-argon',
        resetAt: now2 + 3600000
      }
    };
    assert.equal(
      content.findDailyLimitEntry(limits, { key: 'gemini-4-argon' }).model,
      'Gemini 4 Argon',
      'Прямое попадание по ключу в приоритете'
    );
    assert.equal(
      content.findDailyLimitEntry(limits, { key: 'gemini-4-hydrogen', model: 'Gemini 4 Hydrogen' }).model,
      'Gemini 4 Hydrogen',
      'Запись с расхождением ключа находится по имени модели'
    );
    assert.equal(content.findDailyLimitEntry(limits, { key: 'нет', modelId: 'нет', model: 'нет' }), null);
  });

  await runTest('UI списка файлов: parseFilesSortPrefs, sortAndFilterFiles, formatDailyLimitsList, anchor и prune', () => {
    assert.deepEqual(content.parseFilesSortPrefs(''), {
      sortBy: 'chat',
      sortDir: 'asc',
      roleFilter: 'all',
      itemKind: 'all'
    });
    assert.deepEqual(
      content.parseFilesSortPrefs('{"sortBy":"order","sortDir":"desc"}'),
      { sortBy: 'chat', sortDir: 'desc', roleFilter: 'all', itemKind: 'all' }
    );
    assert.deepEqual(
      content.parseFilesSortPrefs('{"sortBy":"time","sortDir":"asc"}'),
      { sortBy: 'chat', sortDir: 'asc', roleFilter: 'all', itemKind: 'all' }
    );
    assert.deepEqual(
      content.parseFilesSortPrefs('{"sortBy":"tokens","sortDir":"asc","roleFilter":"model","itemKind":"messages"}'),
      { sortBy: 'tokens', sortDir: 'asc', roleFilter: 'model', itemKind: 'messages' }
    );
    assert.deepEqual(content.parseFilesSortPrefs('{broken'), content.DEFAULT_FILES_SORT_PREFS);

    const sample = [
      { orderIndex: 1, name: 'b_small.py', role: 'User', tokenCount: 200, tokensText: '200 ток.', ts: 100 },
      { orderIndex: 2, name: 'a_heavy.md', role: 'User', tokenCount: 15000, tokensText: '15k ток.', ts: 300 },
      { orderIndex: 3, name: 'c_reply.txt', role: 'Model', tokenCount: 4000, tokensText: '4k ток.', ts: 200 }
    ];
    const byTokensDesc = content.sortAndFilterFiles(sample, { sortBy: 'tokens', sortDir: 'desc' });
    assert.deepEqual(byTokensDesc.map((x) => x.name), ['a_heavy.md', 'c_reply.txt', 'b_small.py']);

    const byNameAsc = content.sortAndFilterFiles(sample, { sortBy: 'name', sortDir: 'asc', roleFilter: 'user' });
    assert.deepEqual(byNameAsc.map((x) => x.name), ['a_heavy.md', 'b_small.py']);

    const byTurnSearch = content.sortAndFilterFiles(sample, { query: '#3' });
    assert.deepEqual(byTurnSearch.map((x) => x.name), ['c_reply.txt']);

    const mixedFeed = [
      { orderIndex: 1, chunkIndex: 5, itemKind: 'file', name: 'doc.md', role: 'User', tokenCount: 500, tokensText: '500 ток.', ts: 10 },
      { orderIndex: 2, chunkIndex: 1, itemKind: 'message', name: 'Привет, модель', role: 'User', tokenCount: 0, tokensText: '', ts: 20 }
    ];
    assert.equal(content.sortAndFilterFiles(mixedFeed, { itemKind: 'files' }).length, 1);
    assert.equal(content.sortAndFilterFiles(mixedFeed, { itemKind: 'messages' }).length, 1);
    assert.deepEqual(
      content.sortAndFilterFiles(mixedFeed, { itemKind: 'all', sortBy: 'chat', sortDir: 'asc' }).map((x) => x.itemKind),
      ['message', 'file']
    );
    assert.deepEqual(
      content.sortAndFilterFiles(mixedFeed, { itemKind: 'all', sortBy: 'chat', sortDir: 'desc' }).map((x) => x.itemKind),
      ['file', 'message']
    );

    const turnSum = interceptor.buildTurnsSummary({
      turns: [
        { role: 'user', chunkIndex: 0, ts: 10, text: '  Первый\nвопрос  ', fileIds: ['id1'] },
        { role: 'model', chunkIndex: 3, ts: 20, answer: 'Ответ модели', thoughts: '', error: '', fileIds: [] }
      ]
    });
    assert.equal(turnSum.length, 2);
    assert.equal(turnSum[0].chunkIndex, 0);
    assert.equal(turnSum[0].preview, 'Первый вопрос');
    assert.equal(turnSum[0].fileCount, 1);
    assert.equal(turnSum[1].chunkIndex, 3);
    assert.equal(turnSum[1].preview, 'Ответ модели');

    assert.equal(content.shouldIncludeTurnInFeed({ preview: '', fileCount: 1 }), false);
    assert.equal(content.shouldIncludeTurnInFeed({ preview: 'Есть текст', fileCount: 2 }), true);
    assert.equal(content.shouldIncludeTurnInFeed({ preview: 'Только текст', fileCount: 0 }), true);
    assert.equal(content.shouldIncludeTurnInFeed({ preview: '', fileCount: 0 }), true);

    assert.equal(content.formatExactTokens(126636).replace(/\s/g, ' '), '126 636');
    assert.equal(content.formatExactTokens(850), '850');
    assert.equal(content.formatExactTokens(0), '');

    const now = 1796112658000;
    const dailyList = content.formatDailyLimitsList(
      {
        'gemini-4-neon': { model: 'Gemini 4 Neon', modelId: 'gemini-4-neon', resetAt: now + 7200000, source: 'toast' },
        'gemini-4-hydrogen': { model: 'Gemini 4 Hydrogen', modelId: 'gemini-4-hydrogen', resetAt: now + 1800000, source: 'dom-assumed' },
        expired: { model: 'Old Model', resetAt: now - 5000, source: 'toast' }
      },
      now
    );
    assert.equal(dailyList.length, 2);
    assert.equal(dailyList[0].model, 'Gemini 4 Hydrogen');
    assert.equal(dailyList[0].isAssumed, true);
    assert.equal(dailyList[1].model, 'Gemini 4 Neon');

    const pos = content.computeAnchoredModalPos({
      badgeRect: { left: 1100, top: 730, right: 1250, bottom: 770 },
      modalWidth: 440,
      modalHeight: 540,
      viewportWidth: 1280,
      viewportHeight: 800
    });
    assert.equal(pos.left, 810);
    assert.equal(pos.top, 180);

    const clamped = content.clampElementPos({
      left: 1456,
      top: 700,
      width: 440,
      height: 540,
      viewportWidth: 960,
      viewportHeight: 800,
      pad: 8
    });
    assert.deepEqual(clamped, { left: 512, top: 252 });

    const decodeCheck = interceptor.decodeChatState(
      makePromptJson({ chunks: [makeChunk({ text: '', role: 'user', ts: 1796112700, driveIds: ['1AbCdEfGhIjKlMnOpQrStUvWxYz'] })] }) // pragma: allowlist secret
    );
    assert.equal(decodeCheck.fileChunks[0].role, 'user');
    assert.equal(decodeCheck.fileChunks[0].ts, 1796112700);
    assert.equal(typeof content.exportMessagesToZip, 'function');

    // Короткий ответ CreatePrompt до ResolveDriveResource не вызывает ложный api_schema_mismatch
    assert.equal(interceptor.recordPromptStateBody('CreatePrompt', JSON.stringify([['prompts/NEW_1', null, 'ack']]) + ' '.repeat(200)), false);
    const newChatCompat = interceptor.analyzeApiCompatibility({
      bodies: [],
      domTurnCount: 2,
      domFileCount: 0,
      pathname: '/prompts/new_chat'
    });
    assert.ok(newChatCompat.issues.every((it) => it.code !== 'api_schema_mismatch'));
  });

  await runTest('Оптимизации: parsePerfPrefs, shouldEnterInputMode, isSubmitKeyEvent и selectTurboHiddenIndices', () => {
    const defaults = content.parsePerfPrefs('');
    assert.deepEqual(defaults, {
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
    const custom = content.parsePerfPrefs(
      '{"turboFocus":false,"disableSpellcheck":false,"topTurnActions":false,"hideUpgradeCallout":false,"hideUrlContextNudge":false,"extra":123}'
    );
    assert.equal(custom.turboFocus, false);
    assert.equal(custom.disableSpellcheck, false);
    assert.equal(custom.topTurnActions, false);
    assert.equal(custom.hideUpgradeCallout, false);
    assert.equal(custom.hideUrlContextNudge, false);
    assert.equal(custom.inputIsolation, true);
    assert.equal('extra' in custom, false);
    assert.deepEqual(content.parsePerfPrefs('{broken-json'), defaults);

    assert.equal(content.shouldEnterInputMode({ totalTurns: 11, realTurns: 11, mountedTurns: 11 }), false);
    assert.equal(content.shouldEnterInputMode({ totalTurns: 51, realTurns: 0, mountedTurns: 0 }), false);
    assert.equal(content.shouldEnterInputMode({ totalTurns: 51, realTurns: 5, mountedTurns: 8 }), true);
    assert.equal(content.shouldEnterInputMode({ totalTurns: 14, realTurns: 1, mountedTurns: 4 }), true);

    assert.equal(content.isSubmitKeyEvent({ key: 'Enter', shiftKey: false }), true);
    assert.equal(content.isSubmitKeyEvent({ key: 'Enter', shiftKey: true }), false);
    assert.equal(content.isSubmitKeyEvent({ key: 'Enter', ctrlKey: true }), true);
    assert.equal(content.isSubmitKeyEvent({ key: 'a', shiftKey: false }), false);

    // 20 ходов, 7 обменов (ex1..ex7): последние 4 обмена (ex4..ex7, индексы 9..19) защищены;
    // из ex3 (индексы 6..8) ход 8 (top=-1000, bottom=-600) внутри окна viewport +- 800px -> скрываются 0..7.
    const turnsMeta = [];
    for (let i = 0; i < 20; i++) {
      const exIdx = Math.floor(i / 3) + 1;
      const top = (i - 10) * 500;
      turnsMeta.push({
        index: i,
        exchangeKey: `ex${exIdx}`,
        top,
        bottom: top + 400,
        height: 400,
        isProtected: false
      });
    }
    const hidden = content.selectTurboHiddenIndices(turnsMeta, {
      enabled: true,
      viewportHeight: 900,
      bufferPx: 800,
      keepLastExchanges: 4,
      minTurns: 16
    });
    assert.deepEqual(Array.from(hidden).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7]);

    // Защищённый ход (isProtected) не скрывается даже далеко наверху
    turnsMeta[2].isProtected = true;
    const withProtected = content.selectTurboHiddenIndices(turnsMeta, {
      enabled: true,
      viewportHeight: 900,
      bufferPx: 800,
      keepLastExchanges: 4,
      minTurns: 16
    });
    assert.equal(withProtected.has(2), false);

    // При disabled или малом числе ходов ничего не скрывается
    assert.equal(content.selectTurboHiddenIndices(turnsMeta, { enabled: false }).size, 0);
    assert.equal(content.selectTurboHiddenIndices(turnsMeta.slice(0, 10), { enabled: true }).size, 0);

    // Fallback без .chat-turn-exchange: защищены последние 8 ходов (индексы 12..19)
    const noExTurns = turnsMeta.map((t) => ({ ...t, exchangeKey: null }));
    const fallbackHidden = content.selectTurboHiddenIndices(noExTurns, {
      enabled: true,
      viewportHeight: 900,
      bufferPx: 800,
      keepLastTurnsFallback: 8,
      minTurns: 16
    });
    assert.equal(fallbackHidden.has(12), false);
    assert.equal(fallbackHidden.has(0), true);

    const codeMeta = [
      { turnIndex: 0, isModelTurn: false, isExpanded: true, userPinned: false },
      { turnIndex: 1, isModelTurn: true, isExpanded: true, userPinned: false },
      { turnIndex: 2, isModelTurn: false, isExpanded: true, userPinned: true },
      { turnIndex: 3, isModelTurn: true, isExpanded: true, userPinned: false },
      { turnIndex: 3, isModelTurn: true, isExpanded: false, userPinned: false }
    ];
    assert.deepEqual(
      Array.from(content.selectCodeBlockIndicesToCollapse(codeMeta, { enabled: true, lastTurnIndex: 3, lastTurnIsModel: true })).sort(),
      [0, 1]
    );
    assert.deepEqual(
      Array.from(content.selectCodeBlockIndicesToCollapse(codeMeta, { enabled: true, lastTurnIndex: 4, lastTurnIsModel: false })).sort(),
      [0, 1, 3]
    );
    assert.deepEqual(
      Array.from(content.selectCodeBlockIndicesToCollapse(codeMeta, { enabled: true, lastTurnIndex: 4, lastTurnIsModel: true })).sort(),
      [0, 1, 3]
    );
    assert.equal(
      content.selectCodeBlockIndicesToCollapse(codeMeta, { enabled: false, lastTurnIndex: 3, lastTurnIsModel: true }).size,
      0
    );

    const fakeMenu = [
      { textContent: 'content_copy Copy', getAttribute: () => null },
      { textContent: 'delete Delete', getAttribute: () => 'Delete turn' },
      { textContent: 'Cancel', getAttribute: () => null }
    ];
    assert.equal(content.findDeleteMenuItem(fakeMenu), fakeMenu[1]);
    assert.equal(content.findDeleteMenuItem([{ textContent: 'Edit', getAttribute: () => null }]), null);
  });

  await runTest('interceptor.parseExposedHeaderNames: фильтрация CORS-заголовков XHR', () => {
    assert.equal(interceptor.parseExposedHeaderNames('').size, 0);
    assert.equal(interceptor.parseExposedHeaderNames(null).size, 0);

    const corsOnly = interceptor.parseExposedHeaderNames(
      'content-type: application/json+protobuf\r\nWWW-Authenticate: Bearer\r\ndate: Tue, 08 Dec 2026\r\n'
    );
    assert.equal(corsOnly.has('content-type'), true);
    assert.equal(corsOnly.has('www-authenticate'), true);
    assert.equal(corsOnly.has('grpc-status'), false);
    assert.equal(corsOnly.has('grpc-message'), false);
    assert.equal(corsOnly.has('grpc-web-status-details-bin'), false);

    const withGrpc = interceptor.parseExposedHeaderNames(
      'Content-Type: application/grpc-web-text\r\nGrpc-Status: 8\r\nGrpc-Web-Status-Details-Bin: abc\r\n'
    );
    assert.equal(withGrpc.has('grpc-status'), true);
    assert.equal(withGrpc.has('grpc-web-status-details-bin'), true);
    assert.equal(withGrpc.has('grpc-message'), false);
  });

  await runTest('content.js: shouldDeferInitialCompatCheck и getNextCompatRetryDelay', () => {
    assert.equal(content.shouldDeferInitialCompatCheck('hidden'), true);
    assert.equal(content.shouldDeferInitialCompatCheck('visible'), false);
    assert.equal(content.shouldDeferInitialCompatCheck(undefined), false);

    assert.equal(content.getNextCompatRetryDelay({ issuesCount: 0, autoRetriesUsed: 0, isHidden: false }), null);
    assert.equal(content.getNextCompatRetryDelay({ issuesCount: 3, autoRetriesUsed: 0, isHidden: true }), null);
    assert.equal(content.getNextCompatRetryDelay({ issuesCount: 3, autoRetriesUsed: 0, isHidden: false }), 4000);
    assert.equal(content.getNextCompatRetryDelay({ issuesCount: 3, autoRetriesUsed: 1, isHidden: false }), 8000);
    assert.equal(content.getNextCompatRetryDelay({ issuesCount: 3, autoRetriesUsed: 2, isHidden: false }), null);
  });

  await runTest('Сигнализация фоновой вкладки: parseAlertPrefs, заголовок, кнопка и автомат состояний', () => {
    assert.deepEqual(content.parseAlertPrefs(''), { tabBadge: true, osNotifications: true });
    assert.deepEqual(
      content.parseAlertPrefs('{"tabBadge":false,"unknown":42}'),
      { tabBadge: false, osNotifications: true }
    );
    assert.deepEqual(content.parseAlertPrefs('{broken'), { tabBadge: true, osNotifications: true });

    assert.equal(content.stripAlertTitlePrefix('✅ ⏳ Чат | Google AI Studio'), 'Чат | Google AI Studio');
    assert.equal(content.formatAlertTitle('✅ Чат', 'generating'), '⏳ Чат');
    assert.equal(content.formatAlertTitle('⏳ Чат', 'done'), '✅ Чат');
    assert.equal(content.formatAlertTitle('⚠️ Чат', 'idle'), 'Чат');

    assert.equal(content.isRunButtonStopState({ text: 'progress_activity Stop' }), true);
    assert.equal(content.isRunButtonStopState({ text: 'Run keyboard_return' }), false);

    // 1. Старт и успешное завершение в фоне -> done + notifyKind: 'done'
    let s = content.createTabAlertState('/prompts/A');
    let step = content.reduceTabAlertState(s, { type: 'start', pathname: '/prompts/A', isHidden: true });
    s = step.state;
    assert.equal(s.status, 'generating');
    assert.equal(step.tabUiStatus, 'generating');
    assert.equal(step.notifyKind, null);

    step = content.reduceTabAlertState(s, { type: 'finish', pathname: '/prompts/A', isHidden: true, hasDomError: false });
    s = step.state;
    assert.equal(s.status, 'done');
    assert.equal(step.tabUiStatus, 'done');
    assert.equal(step.notifyKind, 'done');

    // Возврат на вкладку -> idle + clearOs
    step = content.reduceTabAlertState(s, { type: 'visibility_change', isHidden: false });
    s = step.state;
    assert.equal(s.status, 'idle');
    assert.equal(step.tabUiStatus, 'idle');
    assert.equal(step.clearOs, true);

    // 2. Ошибка при завершении (DOM .model-error или сетевой лимит) -> error + notifyKind: 'error'
    step = content.reduceTabAlertState(s, { type: 'start', pathname: '/prompts/A', isHidden: true });
    s = step.state;
    step = content.reduceTabAlertState(s, { type: 'network_result', status: 200, rateLimitKind: 'daily', isHidden: true });
    s = step.state;
    assert.equal(s.pendingError, true);
    step = content.reduceTabAlertState(s, { type: 'finish', pathname: '/prompts/A', isHidden: true, hasDomError: false });
    s = step.state;
    assert.equal(s.status, 'error');
    assert.equal(step.tabUiStatus, 'error');
    assert.equal(step.notifyKind, 'error');

    // 3. Смена маршрута SPA сбрасывает статус без уведомления
    step = content.reduceTabAlertState(s, { type: 'route_change', pathname: '/prompts/B', isHidden: true });
    s = step.state;
    assert.equal(s.status, 'idle');
    assert.equal(s.pathname, '/prompts/B');
    assert.equal(step.clearOs, true);

    // 4. Финиш на видимой вкладке не вызывает уведомлений и сбрасывает в idle
    step = content.reduceTabAlertState(s, { type: 'start', pathname: '/prompts/B', isHidden: false });
    s = step.state;
    assert.equal(step.tabUiStatus, 'idle');
    step = content.reduceTabAlertState(s, { type: 'finish', pathname: '/prompts/B', isHidden: false, hasDomError: false });
    s = step.state;
    assert.equal(s.status, 'idle');
    assert.equal(step.notifyKind, null);

    // 5. Повторный finish в состоянии idle игнорируется
    step = content.reduceTabAlertState(s, { type: 'finish', pathname: '/prompts/B', isHidden: true, hasDomError: false });
    assert.equal(step.notifyKind, null);
    assert.equal(step.tabUiStatus, null);

    // 6. Сохранение нового чата (new_chat -> /prompts/<id>) не сбрасывает статус и уведомление
    assert.equal(content.isNewChatSaveTransition('/u/1/prompts/new_chat', '/u/1/prompts/1_Ie7abc'), true);
    assert.equal(content.isNewChatSaveTransition('/u/1/prompts/A', '/u/1/prompts/B'), false);
    assert.equal(content.isNewChatSaveTransition('/u/1/prompts/A', '/u/1/prompts/new_chat'), false);

    let ns = content.createTabAlertState('/u/1/prompts/new_chat');
    ns = content.reduceTabAlertState(ns, { type: 'start', pathname: '/u/1/prompts/new_chat', isHidden: true }).state;
    step = content.reduceTabAlertState(ns, { type: 'route_change', pathname: '/u/1/prompts/1_Ie7abc', isHidden: true });
    assert.equal(step.state.status, 'generating');
    assert.equal(step.state.pathname, '/u/1/prompts/1_Ie7abc');
    assert.equal(step.clearOs, false);

    step = content.reduceTabAlertState(step.state, { type: 'finish', pathname: '/u/1/prompts/1_Ie7abc', isHidden: true, hasDomError: false });
    assert.equal(step.state.status, 'done');
    assert.equal(step.notifyKind, 'done');
    step = content.reduceTabAlertState(step.state, { type: 'route_change', pathname: '/u/1/prompts/1_Ie7abc', isHidden: true });
    assert.equal(step.clearOs, false);

    assert.equal(content.resolveBackgroundState(true, false), true);
    assert.equal(content.resolveBackgroundState(false, true), false);
    assert.equal(content.resolveBackgroundState(null, true), true);
    assert.equal(content.resolveBackgroundState(null, false), false);

    assert.equal(content.resolveDomGeneratingState({ runBtnPresent: true, runBtnStop: false, hasLastTurnMarker: true }), false);
    assert.equal(content.resolveDomGeneratingState({ runBtnPresent: true, runBtnStop: true, hasLastTurnMarker: false }), true);
    assert.equal(content.resolveDomGeneratingState({ runBtnPresent: false, runBtnStop: false, hasLastTurnMarker: true }), true);
    assert.equal(content.resolveDomGeneratingState({ runBtnPresent: false, runBtnStop: false, hasLastTurnMarker: false }), false);

    const stuckState = content.reduceTabAlertState(
      { status: 'generating', pathname: '/prompts/X', pendingError: false },
      { type: 'visibility_change', isHidden: false, isDomActive: false }
    );
    assert.equal(stuckState.state.status, 'idle');
    const stillActiveState = content.reduceTabAlertState(
      { status: 'generating', pathname: '/prompts/X', pendingError: false },
      { type: 'visibility_change', isHidden: false, isDomActive: true }
    );
    assert.equal(stillActiveState.state.status, 'generating');
  });

  await runTest('installXhrInterceptor: фиксация GenerateContent при abort(readyState=4), 429, отмене и loadend', () => {
    class FakeXHR {
      constructor() {
        this.readyState = 0;
        this.status = 0;
        this.responseType = '';
        this.responseText = '';
        this._listeners = new Map();
      }
      open() {
        this.readyState = 1;
      }
      setRequestHeader() {}
      send() {}
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
      }
      getAllResponseHeaders() {
        return '';
      }
      getResponseHeader() {
        return null;
      }
      dispatch(type) {
        const list = this._listeners.get(type) || [];
        for (const fn of list) fn();
      }
      abort() {
        this.readyState = 0;
        this.status = 0;
      }
    }

    const events = [];
    assert.equal(
      interceptor.installXhrInterceptor(FakeXHR.prototype, (type, detail) => {
        events.push({ type, detail });
      }),
      true
    );

    const genUrl =
      'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GenerateContent';

    // 1. Клиент AI Studio вызывает abort() в progress при readyState=4 (loadend не приходит)
    const xhrOk = new FakeXHR();
    xhrOk.open('POST', genUrl);
    xhrOk.send('body');
    xhrOk.readyState = 4;
    xhrOk.status = 200;
    xhrOk.abort();
    xhrOk.dispatch('loadend');
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'ais-tk:generation-event');
    assert.equal(events[0].detail.status, 200);
    assert.equal(events[0].detail.rateLimitKind, 'ok');

    // 2. Ошибка 429 + abort() при readyState=4
    const xhr429 = new FakeXHR();
    xhr429.open('POST', genUrl);
    xhr429.send('body');
    xhr429.readyState = 4;
    xhr429.status = 429;
    xhr429.abort();
    assert.equal(events.length, 2);
    assert.equal(events[1].detail.status, 429);
    assert.equal(events[1].detail.rateLimitKind, 'minute');

    // 3. Отмена до ответа (readyState=1, status=0) не создаёт событие
    const xhrCancelled = new FakeXHR();
    xhrCancelled.open('POST', genUrl);
    xhrCancelled.send('body');
    xhrCancelled.abort();
    assert.equal(events.length, 2);

    // 4. Штатное завершение через loadend без abort()
    const xhrLoadend = new FakeXHR();
    xhrLoadend.open('POST', genUrl);
    xhrLoadend.send('body');
    xhrLoadend.readyState = 4;
    xhrLoadend.status = 200;
    xhrLoadend.dispatch('loadend');
    assert.equal(events.length, 3);
    assert.equal(events[2].detail.status, 200);
  });

  await runTest('migrateLegacyStorage: одноразовый перенос ключей и очистка legacy', () => {
    const store = new Map([
      ['ais-fn-perf-prefs', '{"turboFocus":false}'],
      ['ais-fn-rate-limits:user@example.com', '[{"timestamp":1}]'],
      ['ais-fn-badge-pos', '{"left":10,"top":20}'],
      ['ais-tk-badge-pos', '{"left":99,"top":88}'],
      ['unrelated-key', 'keep']
    ]);
    const fakeStorage = {
      get length() {
        return store.size;
      },
      key(idx) {
        return Array.from(store.keys())[idx] ?? null;
      },
      getItem(k) {
        return store.has(k) ? store.get(k) : null;
      },
      setItem(k, v) {
        store.set(k, String(v));
      },
      removeItem(k) {
        store.delete(k);
      }
    };

    const count = content.migrateLegacyStorage(fakeStorage);
    assert.equal(count, 2);
    assert.equal(store.get('ais-tk-perf-prefs'), '{"turboFocus":false}');
    assert.equal(store.get('ais-tk-rate-limits:user@example.com'), '[{"timestamp":1}]');
    assert.equal(store.get('ais-tk-badge-pos'), '{"left":99,"top":88}', 'Уже существующий новый ключ не перезаписывается');
    assert.equal(store.has('ais-fn-perf-prefs'), false);
    assert.equal(store.has('ais-fn-rate-limits:user@example.com'), false);
    assert.equal(store.has('ais-fn-badge-pos'), false);
    assert.equal(store.get('unrelated-key'), 'keep');
  });

  await runTest('captureDriveApiKeyFromUrl и appendDriveApiKey: работа без вшитого ключа и захват из URL', () => {
    const sampleUrlNoKey = 'https://content.googleapis.com/drive/v3/files/F1?alt=media';
    assert.equal(interceptor.appendDriveApiKey(sampleUrlNoKey), sampleUrlNoKey);
    assert.equal(
      interceptor.probeDownloadUrl({ id: 'DOC1', mimeType: 'application/vnd.google-apps.document' }),
      'https://content.googleapis.com/drive/v3/files/DOC1/export?mimeType=text/plain'
    );

    const dynVal = ['AI', 'zaTestDriveKey_0123456789'].join('');
    interceptor.captureDriveApiKeyFromUrl(
      `https://content.googleapis.com/drive/v3/files/OTHER?supportsAllDrives=true&key=${dynVal}`
    );
    assert.equal(
      interceptor.appendDriveApiKey(sampleUrlNoKey),
      `${sampleUrlNoKey}&key=${dynVal}`
    );
    assert.equal(
      interceptor.probeDownloadUrl({ id: 'FILE2', mimeType: 'text/plain' }),
      `https://content.googleapis.com/drive/v3/files/FILE2?alt=media&supportsAllDrives=true&key=${dynVal}`
    );
  });

  console.log('\nВсе тесты aistudio-toolkit пройдены.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
