import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aiErrorMessage,
  createAppServer,
  DEFAULT_EXTRACTION_PROMPT,
  filterGrammarItems,
  filterLessonExamples,
  filterVocabularyItems,
  openAIBaseUrl,
  parseJsonContent,
} from "./server.mjs";
import { VocabularyStore, normalizeLessonName } from "./storage.mjs";
import { selectedPages } from "./public/page-range.mjs";
import { matchesQuizAnswer } from "./public/quiz.mjs";
import { bookName, wordsForBook } from "./public/library.mjs";
import { dueWords, matchesStudyAnswer, nextIntervalDays, normalizeJapaneseWord, normalizeKana, scheduleReview } from "./public/review.mjs";
import { parseCsvRows, parseVocabularyCsv } from "./public/csv.mjs";
import { dailyStudyStats, recordWritingAnswer, vocabularyProgress, weakVocabularyCount, writingAnswerAccuracy } from "./public/stats.mjs";
import { mergeLessonMaterials, mergeVocabulary } from "./public/backup.mjs";
import { runBatchWorkers } from "./public/batch-queue.mjs";

test("normalizes OpenAI SDK base URLs with or without a v1 suffix", () => {
  assert.equal(openAIBaseUrl("https://api.example.com"), "https://api.example.com/v1");
  assert.equal(openAIBaseUrl("https://api.example.com/v1/"), "https://api.example.com/v1");
});

test("default extraction prompt keeps course categories separate from chapter titles", () => {
  assert.match(DEFAULT_EXTRACTION_PROMPT, /lesson 字段只填分类名，不填整句标题/);
  assert.match(DEFAULT_EXTRACTION_PROMPT, /lesson 必须填“第11課”/);
  assert.match(DEFAULT_EXTRACTION_PROMPT, /不能填标题全文/);
  assert.match(DEFAULT_EXTRACTION_PROMPT, /"lesson":"第1課"/);
  assert.match(DEFAULT_EXTRACTION_PROMPT, /课号无法.*填“未分類”/);
});

test("limits AI settings details and updates to the configured Cloudflare Access admin", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-admin-"));
  const app = createAppServer({
    settingsPath: join(dataDir, "settings.json"),
    databasePath: join(dataDir, "vocabulary.sqlite"),
    adminEmail: "owner@example.com",
    accessAuthenticationEnabled: true,
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });

  const appUrl = `http://127.0.0.1:${app.address().port}`;
  const tunnelRequest = (path, options = {}) => new Promise((resolve, reject) => {
    const url = new URL(path, appUrl);
    const req = httpRequest({
      hostname: "127.0.0.1",
      port: url.port,
      path: url.pathname,
      method: options.method || "GET",
      headers: { host: "jpapp.augmentproxy.eu.cc", ...options.headers },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        json: async () => JSON.parse(Buffer.concat(chunks).toString("utf8")),
      }));
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
  const localSettings = await fetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "chat_completions",
      baseUrl: "https://api.example.com",
      model: "private-model",
      reasoningEffort: "high",
      apiKey: "private-key",
      prompt: "private prompt",
    }),
  });
  assert.equal(localSettings.status, 200);

  const remoteHeaders = { host: "jpapp.augmentproxy.eu.cc" };
  const userSettingsResponse = await tunnelRequest("/api/settings", { headers: remoteHeaders });
  const userSettings = await userSettingsResponse.json();
  assert.deepEqual(userSettings, { configured: true, canEdit: false });

  const rejectedUpdate = await tunnelRequest("/api/settings", {
    method: "POST",
    headers: { ...remoteHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "chat_completions",
      baseUrl: "https://attacker.example.com",
      model: "changed-model",
      reasoningEffort: "low",
      apiKey: "changed-key",
      prompt: "changed prompt",
    }),
  });
  assert.equal(rejectedUpdate.status, 403);

  const adminSettingsResponse = await tunnelRequest("/api/settings", {
    headers: { ...remoteHeaders, "cf-access-authenticated-user-email": "OWNER@example.com" },
  });
  const adminSettings = await adminSettingsResponse.json();
  assert.equal(adminSettings.canEdit, true);
  assert.equal(adminSettings.model, "private-model");
  assert.equal(adminSettings.reasoningEffort, "high");
  assert.equal(adminSettings.prompt, "private prompt");
  assert.equal("apiKey" in adminSettings, false);
});

test("does not trust a spoofed Access identity header when Access auth is disabled", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-public-"));
  const app = createAppServer({
    settingsPath: join(dataDir, "settings.json"),
    databasePath: join(dataDir, "vocabulary.sqlite"),
    adminEmail: "owner@example.com",
    accessAuthenticationEnabled: false,
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });

  const url = new URL(`http://127.0.0.1:${app.address().port}/api/settings`);
  const response = await new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: "127.0.0.1",
      port: url.port,
      path: url.pathname,
      headers: {
        host: "jpapp.augmentproxy.eu.cc",
        "cf-access-authenticated-user-email": "owner@example.com",
      },
    }, (result) => {
      const chunks = [];
      result.on("data", (chunk) => chunks.push(chunk));
      result.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    });
    req.on("error", reject);
    req.end();
  });
  assert.deepEqual(response, { configured: false, canEdit: false });
});

test("parses JSON returned in a markdown fence or with surrounding text", () => {
  assert.deepEqual(parseJsonContent('```json\n{"items":[{"word":"猫"}]}\n```'), { items: [{ word: "猫" }] });
  assert.deepEqual(parseJsonContent('结果：{"items":[]} 完成'), { items: [] });
});

test("turns common AI authentication and quota errors into actionable messages", () => {
  assert.match(aiErrorMessage(401, { error: { message: "Invalid token" } }), /密钥无效或已过期/);
  assert.match(aiErrorMessage(403, {}), /检查密钥权限/);
  assert.match(aiErrorMessage(429, {}), /账户余额/);
  assert.equal(aiErrorMessage(500, { error: { message: "upstream failure" } }), "upstream failure");
});

test("keeps only Japanese headwords assigned to a page in the submitted batch", () => {
  assert.deepEqual(filterVocabularyItems([
    { sourceType: "vocabulary_list", lesson: "第1課", word: "開発", reading: "かいはつ", meaning: "开发", page: 12 },
    { sourceType: "context_vocabulary", lesson: "第1課", word: "勉強する", reading: "べんきょうする", meaning: "学习", partOfSpeech: "动词", example: "毎日、日本語を勉強します。", exampleMeaning: "每天学习日语。", page: 12 },
    { sourceType: "vocabulary_list", word: "ソフトウェア エンジニア", page: 12 },
    { sourceType: "vocabulary_list", word: "これは本文の文章です。", page: 12 },
    { sourceType: "vocabulary_list", word: "猫", page: 13 },
    { word: "犬", page: 12 },
    null,
  ], [12]), [
    {
      sourceType: "vocabulary_list", lesson: "第1課", word: "開発", reading: "かいはつ", meaning: "开发",
      partOfSpeech: "", example: "", exampleMeaning: "", page: 12,
    },
    {
      sourceType: "context_vocabulary", lesson: "第1課", word: "勉強する", reading: "べんきょうする", meaning: "学习",
      partOfSpeech: "动词", example: "毎日、日本語を勉強します。",
      exampleMeaning: "每天学习日语。", page: 12,
    },
  ]);
});

test("keeps lesson examples and grammar points in their own verified categories", () => {
  assert.deepEqual(filterLessonExamples([
    { sourceType: "example_sentence", lesson: "第1課", japanese: "これは本です。", meaning: "这是书。", page: 12 },
    { sourceType: "example_sentence", japanese: "not Japanese", meaning: "不应导入", page: 12 },
    { sourceType: "example_sentence", japanese: "猫", meaning: "页码不在本批次", page: 13 },
    { japanese: "缺少来源标记", meaning: "不应导入", page: 12 },
  ], [12]), [{
    kind: "example", lesson: "第1課", japanese: "これは本です。", reading: "", meaning: "这是书。", page: 12,
  }]);
  assert.deepEqual(filterGrammarItems([
    { sourceType: "grammar_point", lesson: "第1課", pattern: "〜は〜です", meaning: "表示判断", formation: "名词 + は + 名词 + です", page: 12 },
    { sourceType: "grammar_point", pattern: "", meaning: "缺少形式", page: 12 },
    { sourceType: "grammar_point", pattern: "〜てください", meaning: "页码不在本批次", page: 13 },
  ], [12]), [{
    kind: "grammar", lesson: "第1課", pattern: "〜は〜です", meaning: "表示判断",
    formation: "名词 + は + 名词 + です", explanation: "", page: 12,
  }]);
});

test("supports whole-book imports and selected ranges longer than 20 pages", () => {
  assert.deepEqual(selectedPages("12-18", 218), [12, 13, 14, 15, 16, 17, 18]);
  assert.equal(selectedPages("1-21", 218).length, 21);
  assert.equal(selectedPages("", 218).length, 218);
  assert.deepEqual(selectedPages("198-218", 218), Array.from({ length: 21 }, (_, index) => index + 198));
  assert.throws(() => selectedPages("219", 218), /页码范围无效/);
});

test("keeps identically named lessons isolated by book and groups legacy entries", () => {
  const words = [
    { book: "Book A", lesson: "第1課", word: "猫" },
    { book: "Book B", lesson: "第1課", word: "犬" },
    { lesson: "第1課", word: "鳥" },
  ];
  assert.equal(bookName(words[2]), "未分类书籍");
  assert.deepEqual(wordsForBook(words, "Book A"), [words[0]]);
  assert.deepEqual(wordsForBook(words, "未分类书籍"), [words[2]]);
});

test("parses UTF-8 vocabulary CSV with quoted delimiters and optional fields", () => {
  assert.deepEqual(parseCsvRows('word,meaning,example\r\n猫,"猫,咪","彼は""猫""が好きです。"\r\n'), [
    ["word", "meaning", "example"],
    ["猫", "猫,咪", '彼は"猫"が好きです。'],
  ]);
  assert.deepEqual(parseVocabularyCsv(
    "\uFEFF书籍,课程,日语单词,假名,中文释义,词性,例句,个人助记\n教材A,第1課,勉強,べんきょう,学习,名词,勉強します。,联想提示",
    "默认书籍",
  ), [{
    book: "教材A",
    lesson: "第1課",
    word: "勉強",
    reading: "べんきょう",
    meaning: "学习",
    partOfSpeech: "名词",
    example: "勉強します。",
    mnemonic: "联想提示",
  }]);
  assert.equal(parseVocabularyCsv("word,meaning\n犬,狗", "默认书籍")[0].book, "默认书籍");
  assert.throws(() => parseCsvRows('word,meaning\n猫,"未闭合'), /未闭合的引号/);
  assert.throws(() => parseVocabularyCsv("meaning,reading\n猫,ねこ"), /需要包含/);
});

test("merges JSON backups without replacing existing entries or duplicating words", () => {
  const current = [{ id: "shared-id", book: "教材", lesson: "第1課", word: "勉強", reading: "べんきょう" }];
  const ids = ["reassigned-id", "generated-id"];
  const result = mergeVocabulary(current, [
    { ...current[0] },
    { id: "shared-id", book: "教材", lesson: "第1課", word: "先生", reading: "せんせい" },
    { book: "教材", lesson: "第2課", word: "学校", reading: "がっこう" },
    { id: "duplicate-id", book: "教材", lesson: "第2課", word: "学校", reading: "がっこう" },
  ], () => ids.shift());

  assert.equal(result.added, 2);
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.words.map(({ id, word }) => [id, word]), [
    ["shared-id", "勉強"],
    ["reassigned-id", "先生"],
    ["generated-id", "学校"],
  ]);
  assert.throws(() => mergeVocabulary(current, [{ meaning: "缺少日语单词" }]), /无效词条/);
});

test("deduplicates vocabulary when one reading is missing and enriches blank fields", () => {
  const current = [{ id: "existing", book: "教材", lesson: "第1課", word: "机", reading: "", meaning: "" }];
  const result = mergeVocabulary(current, [
    { book: "教材", lesson: "第1課", word: "机", reading: "つくえ", meaning: "桌子" },
    { book: "教材", lesson: "第1課", word: "中", reading: "なか", meaning: "中间" },
    { book: "教材", lesson: "第1課", word: "中", reading: "ちゅう", meaning: "正在……中" },
    { book: "教材", lesson: "第1課", word: "中", reading: "", meaning: "" },
  ], () => "new-id");

  assert.equal(result.added, 3);
  assert.equal(result.skipped, 1);
  assert.equal(result.words[0].reading, "つくえ");
  assert.equal(result.words[0].meaning, "桌子");
  assert.deepEqual(result.words.slice(1).map(({ word, reading }) => [word, reading]), [
    ["中", "なか"],
    ["中", "ちゅう"],
    ["中", ""],
  ]);
});

test("merges lesson materials from backups without duplicating matching content", () => {
  const current = [{ id: "example-1", kind: "example", book: "教材", lesson: "第1課", japanese: "これは本です。", meaning: "这是书。" }];
  const ids = ["grammar-id"];
  const result = mergeLessonMaterials(current, [
    { ...current[0] },
    { id: "example-1", kind: "grammar", book: "教材", lesson: "第1課", pattern: "〜は〜です", meaning: "表示判断" },
  ], () => ids.shift());
  assert.equal(result.added, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.lessonMaterials[1].id, "grammar-id");
  assert.throws(() => mergeLessonMaterials(current, [{ kind: "grammar", pattern: "〜", meaning: "缺少课程" }]), /无效的例句或语法资料/);
});

test("counts unique words reviewed today using the local calendar day", () => {
  const now = new Date(2026, 11, 1, 17, 0).getTime();
  const startOfDay = new Date(2026, 11, 1, 0, 0).getTime();
  const startOfTomorrow = new Date(2026, 11, 2, 0, 0).getTime();
  assert.deepEqual(dailyStudyStats([
    { lastReviewedAt: now },
    { lastReviewedAt: startOfDay },
    { lastReviewedAt: startOfTomorrow },
    { lastReviewedAt: null },
    {},
  ], now), { reviewedToday: 2 });
});

test("reports reviewed vocabulary progress without calling it mastery", () => {
  assert.deepEqual(vocabularyProgress([
    { reviewCount: 0 },
    { reviewCount: 1 },
    { reviewCount: 4 },
    {},
  ]), { total: 4, reviewed: 2, percentage: 50 });
  assert.deepEqual(vocabularyProgress([]), { total: 0, reviewed: 0, percentage: 0 });
});

test("aggregates writing-answer accuracy without counting self-rated flashcards", () => {
  assert.deepEqual(writingAnswerAccuracy([
    { writingAnswerStats: { attempts: 3, correct: 2 } },
    { writingAnswerStats: { attempts: 1, correct: 1 } },
    { writingAnswerStats: { attempts: 1, correct: 4 } },
    {},
  ]), { attempted: 5, correct: 4, percentage: 80 });
  assert.deepEqual(writingAnswerAccuracy([]), { attempted: 0, correct: 0, percentage: 0 });
});

test("counts only words explicitly marked for reinforcement", () => {
  assert.equal(weakVocabularyCount([
    { needsPractice: true },
    { needsPractice: false },
    { mistakeCount: 4 },
    {},
  ]), 1);
});

test("records writing mistakes as weak words until a successful review clears them", () => {
  const word = { needsPractice: false, writingAnswerStats: { attempts: 2, correct: 1 } };
  const missed = recordWritingAnswer(word, false);
  assert.equal(missed.needsPractice, true);
  assert.deepEqual(missed.writingAnswerStats, { attempts: 3, correct: 1 });
  const answered = recordWritingAnswer(missed, true);
  assert.equal(answered.needsPractice, true);
  assert.deepEqual(answered.writingAnswerStats, { attempts: 4, correct: 2 });
  assert.equal(recordWritingAnswer({}, true).needsPractice, false);
});

test("spaces reviews according to recall quality and increases successful intervals", () => {
  const now = 1_000;
  assert.equal(nextIntervalDays({}, "again"), 1);
  assert.equal(nextIntervalDays({}, "hard"), 2);
  assert.equal(nextIntervalDays({}, "good"), 4);
  assert.equal(nextIntervalDays({}, "easy"), 6);
  assert.equal(nextIntervalDays({ intervalDays: 10 }, "hard"), 13);
  assert.equal(nextIntervalDays({ intervalDays: 10 }, "good"), 25);
  assert.equal(nextIntervalDays({ intervalDays: 10 }, "easy"), 32);
  assert.equal(nextIntervalDays({ intervalDays: 300 }, "good"), 365);
  assert.deepEqual(scheduleReview({ consecutiveCorrect: 3 }, "again", now), {
    intervalDays: 1,
    dueAt: now + 24 * 60 * 60 * 1000,
    lastReviewedAt: now,
    lastRating: "again",
    reviewCount: 1,
    mistakeCount: 1,
    needsPractice: true,
    consecutiveCorrect: 0,
    revealed: false,
  });
  assert.equal(scheduleReview({ consecutiveCorrect: 2 }, "good", now).consecutiveCorrect, 3);
  assert.equal(scheduleReview({ needsPractice: true }, "good", now).needsPractice, false);
  assert.equal(scheduleReview({ needsPractice: true }, "hard", now).needsPractice, true);
  assert.throws(() => nextIntervalDays({}, "unknown"), /Unknown review rating/);
});

test("matches Japanese writing answers across kana scripts and full-width variants", () => {
  assert.equal(normalizeKana("カタカナ"), normalizeKana("かたかな"));
  assert.equal(normalizeKana("ｶﾀｶﾅ"), normalizeKana("かたかな"));
  assert.equal(normalizeKana("べん きょう"), normalizeKana("ベンキョウ"));
  assert.equal(normalizeJapaneseWord(" ソフトウェア　エンジニア "), "そふとうぇあえんじにあ");
  assert.equal(matchesStudyAnswer("kanji_to_kana", "ベンキョウ", "べんきょう"), true);
  assert.equal(matchesStudyAnswer("kanji_to_kana", "ベンキョウ", ["べんきょう", "べんきょ"]), true);
  assert.equal(matchesStudyAnswer("kana_to_kanji", "猫", "猫"), true);
  assert.equal(matchesStudyAnswer("kana_to_kanji", "ネコ", ["猫", "ねこ"]), true);
  assert.equal(matchesStudyAnswer("kana_to_kanji", "ねこ", "猫"), false);
  assert.equal(matchesStudyAnswer("meaning_to_word", "ねこ", "猫"), false);
  assert.equal(matchesStudyAnswer("meaning_to_word", "ＡＢＣ", "ABC"), true);
  assert.equal(matchesStudyAnswer("kanji_to_kana", "ねこ", ""), false);
});

test("checks lesson quiz answers in both directions and accepts listed alternatives", () => {
  const word = { word: "猫", meaning: "猫，猫咪", acceptedAnswers: ["ねこ"] };
  assert.equal(matchesQuizAnswer(word, " 猫咪 ", "jp_to_cn"), true);
  assert.equal(matchesQuizAnswer(word, "狗", "jp_to_cn"), false);
  assert.equal(matchesQuizAnswer(word, "ねこ", "cn_to_jp"), true);
  assert.equal(matchesQuizAnswer(word, "ネコ", "cn_to_jp"), true);
  assert.equal(matchesQuizAnswer(word, "", "cn_to_jp"), false);
});

test("builds a due review queue across all books and sorts by due time", () => {
  const words = [
    { id: "future", dueAt: 200, book: "B" },
    { id: "overdue", dueAt: 50, book: "A" },
    { id: "new", book: "B" },
    { id: "due-now", dueAt: 100, book: "C" },
  ];
  assert.deepEqual(dueWords(words, 100).map((word) => word.id), ["new", "overdue", "due-now"]);
  assert.deepEqual(words.map((word) => word.id), ["future", "overdue", "new", "due-now"]);
});

test("runs PDF batches with the configured concurrency and preserves batch order", async () => {
  let activeWorkers = 0;
  let peakWorkers = 0;
  const results = await runBatchWorkers(7, 3, async (index) => {
    activeWorkers += 1;
    peakWorkers = Math.max(peakWorkers, activeWorkers);
    await new Promise((resolve) => setTimeout(resolve, (7 - index) * 2));
    activeWorkers -= 1;
    return index * 2;
  });

  assert.equal(peakWorkers, 3);
  assert.deepEqual(results.map((result) => result.value), [0, 2, 4, 6, 8, 10, 12]);

  let uncappedPeak = 0;
  let activeUncappedWorkers = 0;
  await runBatchWorkers(7, 100, async () => {
    activeUncappedWorkers += 1;
    uncappedPeak = Math.max(uncappedPeak, activeUncappedWorkers);
    await Promise.resolve();
    activeUncappedWorkers -= 1;
  });
  assert.equal(uncappedPeak, 7);
});

test("continues processing PDF batches after one batch fails", async () => {
  const processed = [];
  const results = await runBatchWorkers(5, 2, async (index) => {
    processed.push(index);
    if (index === 1) throw new Error("temporary failure");
    return index;
  });

  assert.deepEqual(processed.sort(), [0, 1, 2, 3, 4]);
  assert.deepEqual(results.map((result) => result.value ?? result.error.message), [
    0, "temporary failure", 2, 3, 4,
  ]);
});

test("serves the app and supports Chat Completions, Responses, and Anthropic Messages SDKs", async (t) => {
  const assistantJson = JSON.stringify({
    items: [
      { sourceType: "vocabulary_list", lesson: "第1課", word: "猫", reading: "ねこ", meaning: "猫", page: 12 },
      { sourceType: "context_vocabulary", lesson: "第1課", word: "勉強する", reading: "べんきょうする", meaning: "学习", example: "毎日、日本語を勉強します。", exampleMeaning: "每天学习日语。", page: 12 },
    ],
    examples: [{ sourceType: "example_sentence", lesson: "第1課", japanese: "これは本です。", meaning: "这是书。", page: 12 }],
    grammar: [{ sourceType: "grammar_point", lesson: "第1課", pattern: "〜は〜です", meaning: "表示判断", page: 12 }],
  });
  const received = [];
  const transientFailures = new Map();
  const timeoutFailures = new Map();
  let activeBatchParallelRequests = 0;
  let peakBatchParallelRequests = 0;
  const upstream = (await import("node:http")).createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const requestBody = JSON.parse(body);
    received.push({ url: request.url, headers: request.headers, body: requestBody });
    if (requestBody.model === "batch-parallel") {
      activeBatchParallelRequests += 1;
      peakBatchParallelRequests = Math.max(peakBatchParallelRequests, activeBatchParallelRequests);
      await new Promise((resolve) => setTimeout(resolve, 40));
      activeBatchParallelRequests -= 1;
    }
    if (requestBody.model === "retry-once") {
      const attempts = (transientFailures.get(requestBody.model) || 0) + 1;
      transientFailures.set(requestBody.model, attempts);
      if (attempts === 1) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Temporary upstream failure" } }));
        return;
      }
    }
    if (requestBody.model === "timeout-once") {
      const attempts = (timeoutFailures.get(requestBody.model) || 0) + 1;
      timeoutFailures.set(requestBody.model, attempts);
      if (attempts === 1) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Request timed out." } }));
        return;
      }
    }
    if (request.url === "/v1/responses" && received.at(-1).body.model === "responses-image-rejected") {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Model 'test-model' does not support image inputs." } }));
      return;
    }
    if (requestBody.model === "batch-failure" && body.includes("ZmFpbA==")) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Rejected test batch." } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/v1/chat/completions") {
      response.end(JSON.stringify({ choices: [{ message: { content: assistantJson } }] }));
    } else if (request.url === "/v1/responses") {
      response.end(JSON.stringify({
        id: "resp_test",
        object: "response",
        created_at: 1,
        model: "test-model",
        status: "completed",
        output: [{
          id: "msg_test",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: assistantJson, annotations: [] }],
        }],
        output_text: assistantJson,
      }));
    } else {
      response.end(JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "test-model",
        content: [{ type: "text", text: assistantJson }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10 },
      }));
    }
  });
  const settingsDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-"));
  const settingsPath = join(settingsDir, "ai-settings.json");
  const databasePath = join(settingsDir, "vocabulary.sqlite");
  const app = createAppServer({ settingsPath, databasePath });
  let restartedApp;
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await Promise.all([
      new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve())),
      new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())),
      ...(restartedApp ? [new Promise((resolve, reject) => restartedApp.close((error) => error ? reject(error) : resolve()))] : []),
    ]);
    await rm(settingsDir, { recursive: true, force: true });
  });
  const appUrl = `http://127.0.0.1:${app.address().port}`;
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const registration = await fetch(`${appUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "tester", password: "secret123" }),
  });
  assert.equal(registration.status, 201);
  const registrationBody = await registration.json();
  assert.equal(registrationBody.user.username, "tester");
  assert.match(registrationBody.user.id, /^[0-9a-f-]{36}$/);
  const sessionCookie = registration.headers.getSetCookie()[0].split(";")[0];
  const authFetch = (url, options = {}) => fetch(url, {
    ...options,
    headers: { ...(options.headers || {}), cookie: sessionCookie },
  });
  const unauthenticatedWords = await fetch(`${appUrl}/api/words`);
  assert.equal(unauthenticatedWords.status, 401);
  const initialSettings = await authFetch(`${appUrl}/api/settings`);
  const initialSettingsBody = await initialSettings.json();
  assert.equal(initialSettingsBody.prompt, DEFAULT_EXTRACTION_PROMPT);
  assert.equal(initialSettingsBody.reasoningEffort, "default");
  const settingsPage = await authFetch(`${appUrl}/`);
  assert.match(await settingsPage.text(), /id="api-reasoning-effort"/);
  for (const path of ["/", "/app.js", "/batch-queue.mjs", "/page-range.mjs", "/library.mjs", "/review.mjs", "/quiz.mjs", "/csv.mjs", "/stats.mjs", "/backup.mjs", "/vendor/pdf.mjs", "/vendor/pdf.worker.mjs"]) {
    const response = await authFetch(`${appUrl}${path}`);
    assert.equal(response.status, 200, path);
    await response.arrayBuffer();
  }
  const apiTypes = [
    { type: "chat_completions", path: "/v1/chat/completions" },
    { type: "responses", path: "/v1/responses" },
    { type: "messages", path: "/v1/messages" },
  ];
  for (const { type, path } of apiTypes) {
    const settings = await authFetch(`${appUrl}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apiType: type, baseUrl: upstreamUrl, model: "test-model", apiKey: "test-key", reasoningEffort: "high",
      }),
    });
    assert.equal(settings.status, 200);
    const savedSettings = await settings.json();
    assert.equal(savedSettings.apiType, type);
    assert.equal(savedSettings.reasoningEffort, "high");
    assert.equal(savedSettings.prompt, DEFAULT_EXTRACTION_PROMPT);
    const parsed = await authFetch(`${appUrl}/api/parse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pages: [{ page: 12, text: "教材词汇表", image: "data:image/jpeg;base64,Zm9v" }] }),
    });
    assert.equal(parsed.status, 200, type);
    assert.deepEqual(await parsed.json(), {
      items: [{
        sourceType: "vocabulary_list", lesson: "第1課", word: "猫", reading: "ねこ", meaning: "猫",
        partOfSpeech: "", example: "", exampleMeaning: "", page: 12,
      }, {
        sourceType: "context_vocabulary", lesson: "第1課", word: "勉強する", reading: "べんきょうする", meaning: "学习",
        partOfSpeech: "", example: "毎日、日本語を勉強します。",
        exampleMeaning: "每天学习日语。", page: 12,
      }],
      examples: [{
        kind: "example", lesson: "第1課", japanese: "これは本です。", reading: "", meaning: "这是书。", page: 12,
      }],
      grammar: [{
        kind: "grammar", lesson: "第1課", pattern: "〜は〜です", meaning: "表示判断",
        formation: "", explanation: "", page: 12,
      }],
    });
    assert.equal(received.at(-1).url, path);
    const requestBody = received.at(-1).body;
    if (type === "chat_completions") assert.equal(requestBody.reasoning_effort, "high");
    else if (type === "responses") assert.deepEqual(requestBody.reasoning, { effort: "high" });
    else assert.deepEqual(requestBody.output_config, { effort: "high" });
    const prompt = type === "responses" ? requestBody.input[0].content[0].text : requestBody.messages[0].content[0].text;
    assert.match(prompt, /context_vocabulary/);
    assert.match(prompt, /example_sentence/);
    assert.match(prompt, /grammar_point/);
    assert.match(prompt, /正文、对话、阅读文章/);
    if (type === "chat_completions") {
      assert.equal(received.at(-1).headers.authorization, "Bearer test-key");
      assert.equal(requestBody.messages[0].content.some((part) => part.type === "image_url" && part.image_url.url === "data:image/jpeg;base64,Zm9v"), true);
    } else if (type === "responses") {
      assert.equal(received.at(-1).headers.authorization, "Bearer test-key");
      assert.equal(requestBody.input[0].content.some((part) => part.type === "input_image" && part.image_url === "data:image/jpeg;base64,Zm9v"), true);
    } else {
      assert.equal(
        received.at(-1).headers["x-api-key"] || received.at(-1).headers.authorization,
        received.at(-1).headers["x-api-key"] ? "test-key" : "Bearer test-key",
      );
      assert.equal(requestBody.messages[0].content.some((part) => part.type === "image" && part.source.data === "Zm9v"), true);
    }
  }
  const parallelSettings = await authFetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "chat_completions", baseUrl: upstreamUrl, model: "batch-parallel", apiKey: "", reasoningEffort: "default",
    }),
  });
  assert.equal(parallelSettings.status, 200);
  const createdJob = await authFetch(`${appUrl}/api/parse/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ totalBatches: 5, concurrency: 3 }),
  });
  assert.equal(createdJob.status, 201);
  const { jobId } = await createdJob.json();
  const batchUploads = await Promise.all(Array.from({ length: 5 }, (_, index) => authFetch(`${appUrl}/api/parse/jobs/${jobId}/batches`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ index, pages: [{ page: index + 1, image: "data:image/jpeg;base64,Zm9v" }] }),
  })));
  assert.ok(batchUploads.every((response) => response.status === 202));
  const finalizedJob = await authFetch(`${appUrl}/api/parse/jobs/${jobId}/finish`, { method: "POST" });
  assert.equal(finalizedJob.status, 200);
  let jobStatus = await finalizedJob.json();
  while (!jobStatus.complete) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const statusResponse = await authFetch(`${appUrl}/api/parse/jobs/${jobId}`);
    assert.equal(statusResponse.status, 200);
    jobStatus = await statusResponse.json();
  }
  assert.equal(peakBatchParallelRequests, 3);
  assert.equal(jobStatus.completedBatches, 5);
  assert.equal(jobStatus.failedBatches, 0);
  assert.deepEqual(jobStatus.results.map((result) => result.index), [0, 1, 2, 3, 4]);
  const deletedJob = await authFetch(`${appUrl}/api/parse/jobs/${jobId}`, { method: "DELETE" });
  assert.equal(deletedJob.status, 200);
  assert.equal((await authFetch(`${appUrl}/api/parse/jobs/${jobId}`)).status, 404);

  const failureSettings = await authFetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "chat_completions", baseUrl: upstreamUrl, model: "batch-failure", apiKey: "", reasoningEffort: "default",
    }),
  });
  assert.equal(failureSettings.status, 200);
  const partialJobResponse = await authFetch(`${appUrl}/api/parse/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ totalBatches: 2, concurrency: 2 }),
  });
  const { jobId: partialJobId } = await partialJobResponse.json();
  const partialUploads = await Promise.all([
    { index: 0, image: "data:image/jpeg;base64,Zm9v" },
    { index: 1, image: "data:image/jpeg;base64,ZmFpbA==" },
  ].map(({ index, image }) => authFetch(`${appUrl}/api/parse/jobs/${partialJobId}/batches`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ index, pages: [{ page: index + 1, image }] }),
  })));
  assert.ok(partialUploads.every((response) => response.status === 202));
  const partialFinishResponse = await authFetch(`${appUrl}/api/parse/jobs/${partialJobId}/finish`, { method: "POST" });
  let partialStatus = await partialFinishResponse.json();
  while (!partialStatus.complete) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    partialStatus = await (await authFetch(`${appUrl}/api/parse/jobs/${partialJobId}`)).json();
  }
  assert.equal(partialStatus.completedBatches, 2);
  assert.equal(partialStatus.failedBatches, 1);
  assert.equal(partialStatus.results[0].index, 0);
  assert.equal(partialStatus.results[1].index, 1);
  assert.match(partialStatus.results[1].error, /Rejected test batch/);
  await authFetch(`${appUrl}/api/parse/jobs/${partialJobId}`, { method: "DELETE" });

  const retrySettings = await authFetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "chat_completions", baseUrl: upstreamUrl, model: "retry-once", apiKey: "", reasoningEffort: "default",
    }),
  });
  assert.equal(retrySettings.status, 200);
  const beforeRetry = received.length;
  const retriedParse = await authFetch(`${appUrl}/api/parse`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pages: [{ page: 12, image: "data:image/jpeg;base64,Zm9v" }] }),
  });
  assert.equal(retriedParse.status, 200);
  assert.equal(received.length, beforeRetry + 2);
  assert.equal(transientFailures.get("retry-once"), 2);
  const timeoutSettings = await authFetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "chat_completions", baseUrl: upstreamUrl, model: "timeout-once", apiKey: "", reasoningEffort: "default",
    }),
  });
  assert.equal(timeoutSettings.status, 200);
  const beforeTimeoutRetry = received.length;
  const retriedTimeout = await authFetch(`${appUrl}/api/parse`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pages: [{ page: 12, image: "data:image/jpeg;base64,Zm9v" }] }),
  });
  assert.equal(retriedTimeout.status, 200);
  assert.equal(received.length, beforeTimeoutRetry + 2);
  assert.equal(timeoutFailures.get("timeout-once"), 2);
  const invalidEffort = await authFetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "chat_completions", baseUrl: upstreamUrl, model: "test-model", apiKey: "", reasoningEffort: "extreme",
    }),
  });
  assert.equal(invalidEffort.status, 400);
  const unsupportedChatEffort = await authFetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "chat_completions", baseUrl: upstreamUrl, model: "test-model", apiKey: "", reasoningEffort: "medium",
    }),
  });
  assert.equal(unsupportedChatEffort.status, 400);
  const maximumChatEffort = await authFetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "chat_completions", baseUrl: upstreamUrl, model: "test-model", apiKey: "", reasoningEffort: "max",
    }),
  });
  assert.equal(maximumChatEffort.status, 200);
  const maximumParse = await authFetch(`${appUrl}/api/parse`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pages: [{ page: 12, image: "data:image/jpeg;base64,Zm9v" }] }),
  });
  assert.equal(maximumParse.status, 200);
  assert.equal(received.at(-1).body.reasoning_effort, "max");
  const rejectedSettings = await authFetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "responses", baseUrl: upstreamUrl, model: "responses-image-rejected", apiKey: "",
    }),
  });
  assert.equal(rejectedSettings.status, 200);
  const requestsBeforeRejection = received.length;
  const rejectedResponse = await authFetch(`${appUrl}/api/parse`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pages: [{ page: 12, image: "data:image/jpeg;base64,Zm9v" }] }),
  });
  assert.equal(rejectedResponse.status, 502);
  assert.match((await rejectedResponse.json()).error, /标准 input_image 格式/);
  assert.equal(received.length, requestsBeforeRejection + 1);
  assert.equal(received.at(-1).url, "/v1/responses");

  const updatedSettings = await authFetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "messages", baseUrl: upstreamUrl, model: "test-model", reasoningEffort: "medium", apiKey: "",
      prompt: "自定义提示词：只识别清单中的单词。",
    }),
  });
  assert.equal(updatedSettings.status, 200);
  assert.equal((await updatedSettings.json()).prompt, "自定义提示词：只识别清单中的单词。");
  await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
  const rejectedPrompt = await authFetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiType: "messages", baseUrl: upstreamUrl, model: "test-model", apiKey: "",
      prompt: "x".repeat(20_001),
    }),
  });
  assert.equal(rejectedPrompt.status, 400);
  const words = [{ id: "word-1", book: "教材", lesson: "第1課", word: "勉強", reading: "べんきょう", dueAt: 123 }];
  const savedWords = await authFetch(`${appUrl}/api/words`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ words }),
  });
  assert.equal(savedWords.status, 200);
  assert.deepEqual((await (await authFetch(`${appUrl}/api/words`)).json()).words, words);
  const lessonMaterials = [
    { id: "example-1", book: "教材", lesson: "第1課", kind: "example", japanese: "これは本です。", reading: "", meaning: "这是书。", page: 12 },
    { id: "grammar-1", book: "教材", lesson: "第1課", kind: "grammar", pattern: "〜は〜です", meaning: "表示判断", formation: "", explanation: "", page: 12 },
  ];
  const savedLibrary = await authFetch(`${appUrl}/api/library`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ words, lessonMaterials }),
  });
  assert.equal(savedLibrary.status, 200);
  assert.deepEqual(await (await authFetch(`${appUrl}/api/lesson-materials`)).json(), { lessonMaterials });
  const invalidLibrary = await authFetch(`${appUrl}/api/library`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ words: [], lessonMaterials: [{ ...lessonMaterials[0], id: "" }] }),
  });
  assert.equal(invalidLibrary.status, 400);
  assert.deepEqual(await (await authFetch(`${appUrl}/api/words`)).json(), { words });
  restartedApp = createAppServer({ settingsPath, databasePath });
  await new Promise((resolve) => restartedApp.listen(0, "127.0.0.1", resolve));
  const restartedUrl = `http://127.0.0.1:${restartedApp.address().port}`;
  const persistedSettings = await authFetch(`${restartedUrl}/api/settings`);
  const persisted = await persistedSettings.json();
  assert.equal(persisted.configured, true);
  assert.equal(persisted.apiType, "messages");
  assert.equal(persisted.model, "test-model");
  assert.equal(persisted.reasoningEffort, "medium");
  assert.equal(persisted.prompt, "自定义提示词：只识别清单中的单词。");
  assert.equal("apiKey" in persisted, false);
  assert.deepEqual((await (await authFetch(`${restartedUrl}/api/words`)).json()).words, words);
  assert.deepEqual((await (await authFetch(`${restartedUrl}/api/lesson-materials`)).json()).lessonMaterials, lessonMaterials);
  const persistedParse = await authFetch(`${restartedUrl}/api/parse`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pages: [{ page: 12, image: "data:image/jpeg;base64,Zm9v" }] }),
  });
  assert.equal(persistedParse.status, 200);
  assert.equal(received.at(-1).headers.authorization, "Bearer test-key");
  assert.equal(received.at(-1).body.messages[0].content[0].text, "自定义提示词：只识别清单中的单词。");
});

test("migrates existing AI settings files into SQLite and uses the default prompt", async (t) => {
  const settingsDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-legacy-"));
  const settingsPath = join(settingsDir, "ai-settings.json");
  const databasePath = join(settingsDir, "vocabulary.sqlite");
  await writeFile(settingsPath, JSON.stringify({
    apiType: "chat_completions",
    baseUrl: "https://api.example.com",
    model: "test-model",
    apiKey: "test-key",
  }));
  let app = createAppServer({ settingsPath, databasePath });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    if (app.listening) await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
    await rm(settingsDir, { recursive: true, force: true });
  });
  const response = await fetch(`http://127.0.0.1:${app.address().port}/api/settings`);
  const settings = await response.json();
  assert.equal(settings.configured, true);
  assert.equal(settings.reasoningEffort, "default");
  assert.equal(settings.prompt, DEFAULT_EXTRACTION_PROMPT);
  await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
  await rm(settingsPath);
  app = createAppServer({ settingsPath, databasePath });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  const restartedResponse = await fetch(`http://127.0.0.1:${app.address().port}/api/settings`);
  const restartedSettings = await restartedResponse.json();
  assert.equal(restartedSettings.configured, true);
  assert.equal(restartedSettings.reasoningEffort, "default");
});

test("migrates legacy vocabulary only into an empty database and preserves it across restarts", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-db-"));
  const databasePath = join(dataDir, "vocabulary.sqlite");
  let app = createAppServer({ settingsPath: join(dataDir, "settings.json"), databasePath });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  let restartedApp;
  let existingApp;
  t.after(async () => {
    for (const server of [app, restartedApp, existingApp]) {
      if (server?.listening) {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  const appUrl = `http://127.0.0.1:${app.address().port}`;
  const registration = await fetch(`${appUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: "secret123" }),
  });
  assert.equal(registration.status, 201);
  const sessionCookie = registration.headers.getSetCookie()[0].split(";")[0];
  const authFetch = (url, options = {}) => fetch(url, {
    ...options,
    headers: { ...(options.headers || {}), cookie: sessionCookie },
  });
  const legacyWords = [
    { id: "legacy-1", book: "旧教材", lesson: "第1課", word: "勉強", dueAt: 100 },
    { id: "legacy-2", book: "旧教材", lesson: "第2課", word: "先生", reviewCount: 3 },
  ];
  const migration = await authFetch(`${appUrl}/api/words/migrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ words: legacyWords }),
  });
  assert.equal(migration.status, 200);
  assert.deepEqual(await migration.json(), { migrated: true, words: legacyWords });

  const rejectedOverwrite = await authFetch(`${appUrl}/api/words/migrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ words: [{ id: "stale", word: "旧数据" }] }),
  });
  assert.equal((await rejectedOverwrite.json()).migrated, false);

  const invalidReplacement = await authFetch(`${appUrl}/api/words`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ words: [{ id: "duplicate", word: "猫" }, { id: "duplicate", word: "犬" }] }),
  });
  assert.equal(invalidReplacement.status, 400);
  assert.deepEqual((await (await authFetch(`${appUrl}/api/words`)).json()).words, legacyWords);

  await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
  restartedApp = createAppServer({ settingsPath: join(dataDir, "settings.json"), databasePath });
  await new Promise((resolve) => restartedApp.listen(0, "127.0.0.1", resolve));
  const restartedUrl = `http://127.0.0.1:${restartedApp.address().port}`;
  assert.deepEqual((await (await authFetch(`${restartedUrl}/api/words`)).json()).words, legacyWords);

  const existingDatabasePath = join(dataDir, "existing.sqlite");
  existingApp = createAppServer({ settingsPath: join(dataDir, "settings.json"), databasePath: existingDatabasePath });
  await new Promise((resolve) => existingApp.listen(0, "127.0.0.1", resolve));
  const existingUrl = `http://127.0.0.1:${existingApp.address().port}`;
  const existingRegistration = await fetch(`${existingUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner2", password: "secret123" }),
  });
  assert.equal(existingRegistration.status, 201);
  const existingCookie = existingRegistration.headers.getSetCookie()[0].split(";")[0];
  const currentWords = [{ id: "current", book: "新教材", lesson: "第1課", word: "猫" }];
  const putWords = (url, words) => fetch(url, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: existingCookie },
    body: JSON.stringify({ words }),
  });
  const migrateWords = (url) => fetch(`${url}/api/words/migrate`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: existingCookie },
    body: JSON.stringify({ words: legacyWords }),
  });
  await putWords(`${existingUrl}/api/words`, currentWords);
  assert.equal((await (await migrateWords(existingUrl)).json()).migrated, false);
  await putWords(`${existingUrl}/api/words`, []);
  assert.equal((await (await migrateWords(existingUrl)).json()).migrated, false);
  assert.deepEqual((await (await fetch(`${existingUrl}/api/words`, { headers: { cookie: existingCookie } })).json()).words, []);
});

test("shares the library but separates learning progress per user", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-users-"));
  const databasePath = join(dataDir, "vocabulary.sqlite");
  const app = createAppServer({ settingsPath: join(dataDir, "settings.json"), databasePath });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const appUrl = `http://127.0.0.1:${app.address().port}`;
  const register = async (username, password) => {
    const response = await fetch(`${appUrl}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    return { status: response.status, cookie: response.headers.getSetCookie()[0]?.split(";")[0] || "" };
  };
  const alice = await register("alice", "secret123");
  assert.equal(alice.status, 201);
  const bob = await register("bob", "secret456");
  assert.equal(bob.status, 201);
  assert.equal((await register("ALICE", "secret789")).status, 409);
  const wrongPassword = await fetch(`${appUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "wrong-password" }),
  });
  assert.equal(wrongPassword.status, 401);
  const relogin = await fetch(`${appUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "secret123" }),
  });
  assert.equal(relogin.status, 200);

  const sharedWords = [
    { id: "w1", book: "公共教材", lesson: "第1課", word: "猫", reading: "ねこ" },
    { id: "w2", book: "公共教材", lesson: "第1課", word: "犬", reading: "いぬ" },
  ];
  const aliceWordsPayload = sharedWords.map((word) =>
    word.id === "w1" ? { ...word, reviewCount: 4, mistakeCount: 2, needsPractice: true, dueAt: 123 } : word);
  const saved = await fetch(`${appUrl}/api/words`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ words: aliceWordsPayload }),
  });
  assert.equal(saved.status, 200);

  const aliceView = (await (await fetch(`${appUrl}/api/words`, { headers: { cookie: alice.cookie } })).json()).words;
  assert.deepEqual(aliceView.find((word) => word.id === "w1"), aliceWordsPayload[0]);
  const bobView = (await (await fetch(`${appUrl}/api/words`, { headers: { cookie: bob.cookie } })).json()).words;
  assert.deepEqual(bobView, sharedWords);

  const bobSaved = await fetch(`${appUrl}/api/words`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: bob.cookie },
    body: JSON.stringify({ words: sharedWords.map((word) => word.id === "w2" ? { ...word, mistakeCount: 9 } : word) }),
  });
  assert.equal(bobSaved.status, 200);
  const aliceAfter = (await (await fetch(`${appUrl}/api/words`, { headers: { cookie: alice.cookie } })).json()).words;
  assert.equal(aliceAfter.find((word) => word.id === "w1").reviewCount, 4);
  assert.equal(aliceAfter.find((word) => word.id === "w2").mistakeCount, undefined);

  const deleted = await fetch(`${appUrl}/api/words`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ words: [sharedWords[0]] }),
  });
  assert.equal(deleted.status, 200);
  const bobAfterDelete = (await (await fetch(`${appUrl}/api/words`, { headers: { cookie: bob.cookie } })).json()).words;
  assert.deepEqual(bobAfterDelete, [sharedWords[0]]);
});

test("first registered user inherits existing embedded learning progress", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-inherit-"));
  const databasePath = join(dataDir, "vocabulary.sqlite");
  const seed = new VocabularyStore(databasePath);
  seed.replaceWords([
    { id: "old-1", book: "旧教材", lesson: "第1課", word: "水", reviewCount: 7, dueAt: 555, needsPractice: true },
    { id: "old-2", book: "旧教材", lesson: "第1課", word: "火" },
  ]);
  seed.close();
  const app = createAppServer({ settingsPath: join(dataDir, "settings.json"), databasePath });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const appUrl = `http://127.0.0.1:${app.address().port}`;
  const first = await fetch(`${appUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "first", password: "secret123" }),
  });
  assert.equal(first.status, 201);
  const firstCookie = first.headers.getSetCookie()[0].split(";")[0];
  const firstWords = (await (await fetch(`${appUrl}/api/words`, { headers: { cookie: firstCookie } })).json()).words;
  assert.deepEqual(firstWords.find((word) => word.id === "old-1"), {
    id: "old-1", book: "旧教材", lesson: "第1課", word: "水", reviewCount: 7, dueAt: 555, needsPractice: true,
  });
  assert.deepEqual(firstWords.find((word) => word.id === "old-2"), {
    id: "old-2", book: "旧教材", lesson: "第1課", word: "火",
  });

  const second = await fetch(`${appUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "second", password: "secret456" }),
  });
  assert.equal(second.status, 201);
  const secondCookie = second.headers.getSetCookie()[0].split(";")[0];
  const secondWords = (await (await fetch(`${appUrl}/api/words`, { headers: { cookie: secondCookie } })).json()).words;
  assert.deepEqual(secondWords, [
    { id: "old-1", book: "旧教材", lesson: "第1課", word: "水" },
    { id: "old-2", book: "旧教材", lesson: "第1課", word: "火" },
  ]);
});

test("seeds a built-in admin who can view every user's records", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-admin-"));
  const app = createAppServer({ settingsPath: join(dataDir, "settings.json"), databasePath: join(dataDir, "vocabulary.sqlite") });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const appUrl = `http://127.0.0.1:${app.address().port}`;
  const post = async (path, body, cookie) => {
    const response = await fetch(`${appUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, result: await response.json(), cookie: response.headers.getSetCookie()[0]?.split(";")[0] || "" };
  };
  const admin = await post("/api/auth/login", { username: "admin", password: "admin123" });
  assert.equal(admin.status, 200);
  assert.equal(admin.result.user.role, "admin");
  const me = await (await fetch(`${appUrl}/api/auth/me`, { headers: { cookie: admin.cookie } })).json();
  assert.equal(me.user.role, "admin");
  assert.equal((await post("/api/auth/register", { username: "admin", password: "secret123" })).status, 409);

  const alice = await post("/api/auth/register", { username: "alice", password: "secret123" });
  assert.equal(alice.status, 201);
  const bob = await post("/api/auth/register", { username: "bob", password: "secret456" });
  assert.equal(bob.status, 201);
  const sharedWords = [
    { id: "w1", book: "公共教材", lesson: "第1課", word: "猫", reading: "ねこ", meaning: "猫" },
    { id: "w2", book: "公共教材", lesson: "第1課", word: "犬", reading: "いぬ", meaning: "狗" },
  ];
  assert.equal((await fetch(`${appUrl}/api/words`, {
    method: "PUT", headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ words: sharedWords.map((word) =>
      word.id === "w1" ? { ...word, reviewCount: 4, mistakeCount: 2, needsPractice: true, dueAt: 123 } : word) }),
  })).status, 200);
  assert.equal((await fetch(`${appUrl}/api/words`, {
    method: "PUT", headers: { "content-type": "application/json", cookie: bob.cookie },
    body: JSON.stringify({ words: sharedWords.map((word) => word.id === "w2" ? { ...word, mistakeCount: 9 } : word) }),
  })).status, 200);

  const forbidden = await fetch(`${appUrl}/api/admin/users`, { headers: { cookie: alice.cookie } });
  assert.equal(forbidden.status, 403);
  const listed = await (await fetch(`${appUrl}/api/admin/users`, { headers: { cookie: admin.cookie } })).json();
  const aliceRow = listed.users.find((user) => user.username === "alice");
  const bobRow = listed.users.find((user) => user.username === "bob");
  assert.equal(listed.users.some((user) => user.username === "admin" && user.role === "admin"), true);
  assert.deepEqual(
    { learned: aliceRow.learned, reviews: aliceRow.reviews, mistakes: aliceRow.mistakes, weak: aliceRow.weak, due: aliceRow.due },
    { learned: 1, reviews: 4, mistakes: 2, weak: 1, due: 1 },
  );
  assert.deepEqual(
    { learned: bobRow.learned, reviews: bobRow.reviews, mistakes: bobRow.mistakes, weak: bobRow.weak },
    { learned: 1, reviews: 0, mistakes: 9, weak: 0 },
  );

  const detail = await (await fetch(`${appUrl}/api/admin/users/${alice.result.user.id}/progress`, { headers: { cookie: admin.cookie } })).json();
  assert.equal(detail.user.username, "alice");
  assert.deepEqual(detail.words.map((word) => word.word), ["猫"]);
  assert.equal(detail.words[0].reviewCount, 4);
  assert.equal((await fetch(`${appUrl}/api/admin/users/nobody/progress`, { headers: { cookie: admin.cookie } })).status, 404);
});

test("lets logged-in users change their own password", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-password-"));
  const app = createAppServer({ settingsPath: join(dataDir, "settings.json"), databasePath: join(dataDir, "vocabulary.sqlite") });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const appUrl = `http://127.0.0.1:${app.address().port}`;
  const post = async (path, body, cookie) => {
    const response = await fetch(`${appUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, cookie: response.headers.getSetCookie()[0]?.split(";")[0] || "" };
  };
  const registered = await post("/api/auth/register", { username: "carol", password: "secret123" });
  assert.equal(registered.status, 201);
  assert.equal((await post("/api/auth/change-password", { oldPassword: "wrong", newPassword: "secret456" }, registered.cookie)).status, 401);
  assert.equal((await post("/api/auth/change-password", { oldPassword: "secret123", newPassword: "short" }, registered.cookie)).status, 400);
  assert.equal((await post("/api/auth/change-password", { oldPassword: "secret123", newPassword: "secret456" }, registered.cookie)).status, 200);
  assert.equal((await post("/api/auth/login", { username: "carol", password: "secret123" })).status, 401);
  assert.equal((await post("/api/auth/login", { username: "carol", password: "secret456" })).status, 200);
});
test("normalizes lesson label variants to the textbook's Japanese kanji", () => {
  assert.equal(normalizeLessonName("第11課"), "第11課");
  assert.equal(normalizeLessonName("第11课"), "第11課");
  assert.equal(normalizeLessonName("第11課 DB設計に合わせます"), "第11課");
  assert.equal(normalizeLessonName("第7課 桌子上有资料"), "第7課");
  assert.equal(normalizeLessonName("未分类"), "未分類");
  assert.equal(normalizeLessonName("第２課"), "第2課");
  assert.equal(normalizeLessonName("第20课  复习（下）"), "第20課 復習（下）");
  assert.equal(normalizeLessonName("第10課 復習（上）"), "第10課 復習（上）");
  assert.equal(normalizeLessonName("   "), "未分類");
  assert.equal(normalizeLessonName(undefined), "未分類");
});

test("merges existing lesson name variants on startup and normalizes saved words", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-lesson-merge-"));
  const databasePath = join(dataDir, "vocabulary.sqlite");
  const seed = new VocabularyStore(databasePath);
  seed.replaceLibrary(
    [
      { id: "a", book: "教材", lesson: "第1課", word: "一" },
      { id: "b", book: "教材", lesson: "第1课", word: "二" },
      { id: "c", book: "教材", lesson: "未分類", word: "三" },
      { id: "d", book: "教材", lesson: "第1課 タイトル文字列", word: "四" },
    ],
    [{ id: "m1", book: "教材", lesson: "第1課", kind: "example", sentence: "一" }],
  );
  seed.close();
  const app = createAppServer({ settingsPath: join(dataDir, "settings.json"), databasePath });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const appUrl = `http://127.0.0.1:${app.address().port}`;
  const login = await fetch(`${appUrl}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin123" }),
  });
  const cookie = login.headers.getSetCookie()[0].split(";")[0];
  const stored = (await (await fetch(`${appUrl}/api/words`, { headers: { cookie } })).json()).words;
  assert.deepEqual(stored.map((word) => word.lesson), ["第1課", "第1課", "未分類", "第1課"]);
  const materials = (await (await fetch(`${appUrl}/api/lesson-materials`, { headers: { cookie } })).json()).lessonMaterials;
  assert.equal(materials[0].lesson, "第1課");

  const saved = await fetch(`${appUrl}/api/words`, {
    method: "PUT", headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ words: [{ id: "e", book: "教材", lesson: "第２课 复习", word: "五" }] }),
  });
  assert.equal(saved.status, 200);
  const afterSave = (await (await fetch(`${appUrl}/api/words`, { headers: { cookie } })).json()).words;
  assert.equal(afterSave[0].lesson, "第2課 復習");
});