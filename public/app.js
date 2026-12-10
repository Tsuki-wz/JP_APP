import * as pdfjsLib from "/vendor/pdf.mjs";
import { selectedPages } from "/page-range.mjs";
import { bookName, wordsForBook } from "/library.mjs";
import { dueWords, matchesStudyAnswer, nextIntervalDays, scheduleReview } from "/review.mjs";
import { parseVocabularyCsv } from "/csv.mjs";
import { matchesQuizAnswer } from "/quiz.mjs";
import { dailyStudyStats, recordWritingAnswer, vocabularyProgress, weakVocabularyCount, writingAnswerAccuracy } from "/stats.mjs";
import { mergeLessonMaterials, mergeVocabulary } from "/backup.mjs";
import { runBatchWorkers } from "/batch-queue.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.mjs";

const STORAGE_KEY = "lesson-vocabulary-v1";
const DAILY_GOAL_KEY = "lesson-vocabulary-daily-goal-v1";
const PDF_PARALLELISM_KEY = "lesson-vocabulary-pdf-parallelism-v1";
const STUDY_PREFERENCES_KEY = "lesson-vocabulary-study-v1";
const TTS_SETTINGS_KEY = "lesson-vocabulary-tts-v1";
const TTS_RATES = [0.75, 0.9, 1, 1.1, 1.25];
const STUDY_MODES = ["flashcard", "kanji_to_kana", "kana_to_kanji", "meaning_to_word"];
const STUDY_DIRECTIONS = ["jp_to_cn", "cn_to_jp"];
const elements = Object.fromEntries([
  "settings-toggle", "settings-panel", "settings-form", "settings-status",
  "settings-message", "api-type", "api-base-url", "api-model", "api-reasoning-effort", "api-key", "api-prompt", "pdf-input", "csv-input", "backup-input",
  "confirm-overlay", "confirm-title", "confirm-message", "confirm-cancel", "confirm-accept",
  "page-range", "pdf-parallelism", "pdf-parallelism-status", "import-panel", "import-title", "import-status", "import-progress",
  "import-progress-bar", "review-area", "cancel-import", "lesson-list",
  "total-count", "reviewed-count", "due-count", "empty-library", "clear-library", "add-word", "book-select-label", "book-select",
  "study-title", "study-counter", "study-mode", "study-direction", "study-direction-label", "review-due", "review-all-due", "review-missed",
  "tts-controls", "tts-voice", "tts-rate", "tts-preview", "tts-status",
  "study-content", "export-button", "daily-progress-label", "daily-progress", "daily-goal-input",
  "save-daily-goal", "daily-goal-status", "storage-status", "export-legacy-button",
  "auth-panel", "auth-form", "auth-username", "auth-password", "auth-message",
  "user-area", "current-user", "logout-button", "user-role",
  "password-toggle", "password-panel", "password-form", "password-old", "password-new", "password-message",
  "admin-toggle", "admin-panel", "admin-message", "admin-users-body", "admin-detail", "admin-detail-heading", "admin-detail-body",
].map((id) => [id, document.getElementById(id)]));

const apiTypePresets = {
  chat_completions: { baseUrl: "https://api.deepseek.com", label: "Chat Completions" },
  responses: { baseUrl: "https://api.openai.com/v1", label: "Responses API" },
  messages: { baseUrl: "https://api.anthropic.com", label: "Messages API" },
};
const reasoningEffortOptions = {
  chat_completions: [
    ["default", "默认（由模型决定）"], ["none", "关闭"], ["low", "低"], ["high", "高"], ["max", "最高"],
  ],
  responses: [
    ["default", "默认（由模型决定）"], ["none", "关闭"], ["minimal", "极低"], ["low", "低"],
    ["medium", "中"], ["high", "高"], ["xhigh", "极高"],
  ],
  messages: [
    ["default", "默认（由模型决定）"], ["low", "低"], ["medium", "中"], ["high", "高"], ["max", "最高"],
  ],
};

let words = [];
let lessonMaterials = [];
let dailyGoal = loadDailyGoal();
let pdfParallelism = loadPdfParallelism();
const studyPreferences = loadStudyPreferences();
let ttsPreferences = loadTtsPreferences();
let legacyBackup = null;
let databaseReady = false;
let savingWords = false;
let savingLibrary = false;
let pendingConfirmResolve = null;
let previousConfirmFocus = null;

function settleConfirm(accepted) {
  if (!pendingConfirmResolve) return;
  const resolve = pendingConfirmResolve;
  const returnFocus = previousConfirmFocus;
  pendingConfirmResolve = null;
  previousConfirmFocus = null;
  elements["confirm-overlay"].hidden = true;
  resolve(accepted);
  if (returnFocus?.isConnected && typeof returnFocus.focus === "function") returnFocus.focus();
}

function showConfirm(message, { title = "请确认", acceptLabel = "继续", danger = false } = {}) {
  if (pendingConfirmResolve) settleConfirm(false);
  elements["confirm-title"].textContent = title;
  elements["confirm-message"].textContent = message;
  elements["confirm-accept"].textContent = acceptLabel;
  elements["confirm-accept"].classList.toggle("button-delete", danger);
  elements["confirm-accept"].classList.toggle("button-primary", !danger);
  previousConfirmFocus = document.activeElement;
  elements["confirm-overlay"].hidden = false;
  return new Promise((resolve) => {
    pendingConfirmResolve = resolve;
    elements["confirm-cancel"].focus();
  });
}

elements["confirm-cancel"].addEventListener("click", () => settleConfirm(false));
elements["confirm-accept"].addEventListener("click", () => settleConfirm(true));
elements["confirm-overlay"].addEventListener("click", (event) => {
  if (event.target === elements["confirm-overlay"]) settleConfirm(false);
});
elements["confirm-overlay"].addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    settleConfirm(false);
    return;
  }
  if (event.key !== "Tab") return;
  const focusable = [elements["confirm-cancel"], elements["confirm-accept"]];
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});
let activeBook = "";
let activeLesson = "";
let studyDirection = studyPreferences.direction;
let trainingMode = studyPreferences.mode;
let writingAttempt = null;
let studyWords = [];
let studyIndex = 0;
let studyMode = "lesson";
let quizState = null;
let currentPdfTask = 0;
let activeParseJobId = "";
let stopActiveParseJobPolling = null;
let importingBook = "";

elements["pdf-parallelism"].value = String(pdfParallelism);
elements["pdf-parallelism"].addEventListener("change", () => {
  const value = Number(elements["pdf-parallelism"].value);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    elements["pdf-parallelism-status"].textContent = "请输入大于或等于 1 的整数；已恢复上次设置。";
    elements["pdf-parallelism-status"].classList.add("error-text");
    elements["pdf-parallelism"].value = String(pdfParallelism);
    return;
  }
  pdfParallelism = value;
  try {
    localStorage.setItem(PDF_PARALLELISM_KEY, String(pdfParallelism));
    elements["pdf-parallelism-status"].textContent = "";
    elements["pdf-parallelism-status"].classList.remove("error-text");
  } catch (error) {
    elements["pdf-parallelism-status"].textContent = `并行数仅在当前页面有效，无法保存到浏览器：${error.message}`;
    elements["pdf-parallelism-status"].classList.add("error-text");
  }
});

function materialLessonName(material) {
  return String(material.lesson || "未分類").trim() || "未分類";
}

function materialsForLesson(book, lesson) {
  return lessonMaterials.filter((material) => bookName(material) === book && materialLessonName(material) === lesson);
}

function loadDailyGoal() {
  try {
    const savedGoal = Number(localStorage.getItem(DAILY_GOAL_KEY));
    return Number.isInteger(savedGoal) && savedGoal >= 1 && savedGoal <= 1000 ? savedGoal : 20;
  } catch {
    return 20;
  }
}

function loadPdfParallelism() {
  try {
    const value = Number(localStorage.getItem(PDF_PARALLELISM_KEY));
    return Number.isFinite(value) && Number.isInteger(value) && value >= 1 ? value : 2;
  } catch {
    return 2;
  }
}

function loadTtsPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(TTS_SETTINGS_KEY) || "{}");
    const rate = Number(saved?.rate);
    return {
      voiceURI: typeof saved?.voiceURI === "string" ? saved.voiceURI : "auto",
      rate: TTS_RATES.includes(rate) ? rate : 1,
    };
  } catch {
    return { voiceURI: "auto", rate: 1 };
  }
}

function loadStudyPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(STUDY_PREFERENCES_KEY) || "{}");
    return {
      mode: STUDY_MODES.includes(saved?.mode) ? saved.mode : "flashcard",
      direction: STUDY_DIRECTIONS.includes(saved?.direction) ? saved.direction : "jp_to_cn",
    };
  } catch {
    return { mode: "flashcard", direction: "jp_to_cn" };
  }
}

function persistStudyPreferences() {
  try {
    localStorage.setItem(STUDY_PREFERENCES_KEY, JSON.stringify({
      mode: trainingMode,
      direction: studyDirection,
    }));
    elements["storage-status"].textContent = "练习偏好已保存在此浏览器。";
    elements["storage-status"].classList.remove("error-text");
  } catch (error) {
    elements["storage-status"].textContent = `练习偏好保存失败：${error.message}`;
    elements["storage-status"].classList.add("error-text");
  }
}

async function saveWords(nextWords) {
  if (!databaseReady || savingWords) {
    elements["storage-status"].textContent = databaseReady
      ? "正在保存词库，请稍后重试。"
      : "数据库尚未连接，词库未保存。";
    elements["storage-status"].classList.add("error-text");
    return false;
  }
  savingWords = true;
  try {
    await api("/api/words", { words: nextWords }, "PUT");
    words = nextWords;
    if (studyWords.length) {
      studyWords = studyWords
        .map((word) => words.find((item) => item.id === word.id))
        .filter(Boolean);
    }
    renderLibrary();
    elements["storage-status"].textContent = legacyBackup
      ? "词库已保存；旧浏览器数据仍保留，可单独导出。"
      : "词库已保存在本机 SQLite 数据库。";
    elements["storage-status"].classList.remove("error-text");
    return true;
  } catch (error) {
    elements["storage-status"].textContent = `词库保存失败，修改仍保留在当前界面：${error.message}`;
    elements["storage-status"].classList.add("error-text");
    return false;
  } finally {
    savingWords = false;
  }
}

async function saveLibrary(nextWords, nextMaterials) {
  if (!databaseReady || savingLibrary) {
    elements["storage-status"].textContent = databaseReady
      ? "正在保存课程资料，请稍后重试。"
      : "数据库尚未连接，课程资料未保存。";
    elements["storage-status"].classList.add("error-text");
    return false;
  }
  savingLibrary = true;
  try {
    await api("/api/library", { words: nextWords, lessonMaterials: nextMaterials }, "PUT");
    words = nextWords;
    lessonMaterials = nextMaterials;
    renderLibrary();
    elements["storage-status"].textContent = "词库与课程资料已保存在本机 SQLite 数据库。";
    elements["storage-status"].classList.remove("error-text");
    return true;
  } catch (error) {
    elements["storage-status"].textContent = `课程资料保存失败，原有数据未被覆盖：${error.message}`;
    elements["storage-status"].classList.add("error-text");
    return false;
  } finally {
    savingLibrary = false;
  }
}

async function initializeWords() {
  try {
    const stored = await api("/api/words");
    words = stored.words;
    const storedMaterials = await api("/api/lesson-materials");
    lessonMaterials = storedMaterials.lessonMaterials;
    let legacyWords = null;
    let legacyInvalid = false;
    try {
      const legacyData = localStorage.getItem(STORAGE_KEY);
      if (legacyData !== null) {
        const parsed = JSON.parse(legacyData);
        if (Array.isArray(parsed)) legacyWords = parsed;
        else legacyInvalid = true;
      }
    } catch {
      legacyInvalid = true;
    }

    if (legacyWords?.length) {
      const migrationWords = legacyWords.map((word) => ({
        ...word,
        id: typeof word.id === "string" && word.id ? word.id : crypto.randomUUID(),
      }));
      const migration = await api("/api/words/migrate", { words: migrationWords });
      const verified = await api("/api/words");
      words = verified.words;
      if (migration.migrated && JSON.stringify(words) === JSON.stringify(migrationWords)) {
        localStorage.removeItem(STORAGE_KEY);
      } else {
        legacyBackup = legacyWords;
      }
    }

    databaseReady = true;
    renderLibrary();
    if (legacyBackup) {
      elements["storage-status"].textContent = "数据库已有词库，旧浏览器数据未覆盖且已保留；可单独导出旧词库。";
      elements["export-legacy-button"].hidden = false;
    } else if (legacyInvalid) {
      elements["storage-status"].textContent = "数据库已连接，但旧浏览器词库格式异常，原数据未删除。";
      elements["storage-status"].classList.add("error-text");
    } else {
      elements["storage-status"].textContent = "词库已保存在本机 SQLite 数据库。";
    }
  } catch (error) {
    elements["storage-status"].textContent = `无法读取本机数据库：${error.message}。词库不会写入临时存储。`;
    elements["storage-status"].classList.add("error-text");
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function lessonName(word) {
  return String(word.lesson || "未分類").trim() || "未分類";
}

function renderLibrary() {
  const books = [...new Set([...words, ...lessonMaterials].map(bookName))].sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
  if (!books.includes(activeBook)) activeBook = books[0] || "";
  elements["book-select"].innerHTML = books.map((book) => `<option value="${escapeHtml(book)}">${escapeHtml(book)}</option>`).join("");
  elements["book-select"].value = activeBook;
  elements["book-select-label"].hidden = books.length === 0;
  const bookWords = wordsForBook(words, activeBook);
  const bookMaterials = lessonMaterials.filter((material) => bookName(material) === activeBook);
  const lessons = [...new Set([
    ...bookWords.map(lessonName),
    ...bookMaterials.map(materialLessonName),
  ])].sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
  const now = Date.now();
  const due = bookWords.filter((word) => !word.dueAt || word.dueAt <= now).length;
  const allDue = dueWords(words, now).length;
  const missed = bookWords.filter((word) => word.needsPractice).length;
  const bookProgress = vocabularyProgress(bookWords);
  const { reviewedToday } = dailyStudyStats(words);
  elements["total-count"].textContent = String(bookWords.length);
  elements["reviewed-count"].textContent = String(bookProgress.reviewed);
  elements["due-count"].textContent = String(due);
  elements["review-all-due"].textContent = `全教材混合复习 · ${allDue}`;
  elements["review-all-due"].disabled = allDue === 0;
  elements["review-missed"].textContent = `强化错词 · ${missed}`;
  elements["review-missed"].disabled = missed === 0;
  elements["daily-goal-input"].value = String(dailyGoal);
  elements["daily-progress-label"].textContent = `${reviewedToday} / ${dailyGoal}`;
  elements["daily-progress"].max = dailyGoal;
  elements["daily-progress"].value = Math.min(reviewedToday, dailyGoal);
  elements["empty-library"].hidden = lessons.length > 0;
  elements["clear-library"].hidden = words.length === 0 && lessonMaterials.length === 0;
  elements["lesson-list"].innerHTML = lessons.map((lesson) => {
    const lessonWords = bookWords.filter((word) => lessonName(word) === lesson);
    const progress = vocabularyProgress(lessonWords);
    const accuracy = writingAnswerAccuracy(lessonWords);
    const weakCount = weakVocabularyCount(lessonWords);
    const materials = materialsForLesson(activeBook, lesson);
    const studySummary = accuracy.attempted
      ? `${accuracy.correct}/${accuracy.attempted} 答对 · 正确率 ${accuracy.percentage}%`
      : "尚无书写答题记录";
    return `<div class="lesson-row"><button class="lesson-item ${lesson === activeLesson && studyMode !== "materials" && studyMode !== "quiz" ? "active" : ""}" type="button" data-lesson="${escapeHtml(lesson)}"><span class="lesson-item-copy"><strong>${escapeHtml(lesson)}</strong><small>${progress.reviewed}/${progress.total} 已复习 · ${weakCount} 待强化 · ${studySummary}</small></span><span class="lesson-item-percent">${progress.percentage}%</span></button>${lessonWords.some((word) => String(word.meaning || "").trim()) ? `<button class="lesson-quiz-button ${lesson === activeLesson && studyMode === "quiz" ? "active" : ""}" type="button" data-quiz-lesson="${escapeHtml(lesson)}">测验</button>` : ""}<button class="lesson-content-button ${lesson === activeLesson && studyMode === "materials" ? "active" : ""}" type="button" data-lesson-content="${escapeHtml(lesson)}">资料 ${materials.length}</button>${weakCount ? `<button class="lesson-missed-button" type="button" data-missed-lesson="${escapeHtml(lesson)}">练错词</button>` : ""}</div>`;
  }).join("");
  elements["lesson-list"].querySelectorAll("[data-lesson]").forEach((button) => {
    button.addEventListener("click", () => startStudy(button.dataset.lesson));
  });
  elements["lesson-list"].querySelectorAll("[data-missed-lesson]").forEach((button) => {
    button.addEventListener("click", () => startLessonMissedStudy(button.dataset.missedLesson));
  });
  elements["lesson-list"].querySelectorAll("[data-lesson-content]").forEach((button) => {
    button.addEventListener("click", () => startLessonContent(button.dataset.lessonContent));
  });
  elements["lesson-list"].querySelectorAll("[data-quiz-lesson]").forEach((button) => {
    button.addEventListener("click", () => startLessonQuiz(button.dataset.quizLesson));
  });
}

function startStudy(lesson) {
  activeLesson = lesson;
  studyMode = "lesson";
  writingAttempt = null;
  studyWords = wordsForBook(words, activeBook).filter((word) => lessonName(word) === lesson);
  studyIndex = 0;
  renderLibrary();
  renderStudy();
}

function startLessonContent(lesson) {
  activeLesson = lesson;
  studyMode = "materials";
  studyWords = [];
  studyIndex = 0;
  writingAttempt = null;
  renderLibrary();
  renderStudy();
}

function startLessonQuiz(lesson) {
  const lessonWords = wordsForBook(words, activeBook)
    .filter((word) => lessonName(word) === lesson && String(word.meaning || "").trim());
  if (!lessonWords.length) return;
  activeLesson = lesson;
  studyMode = "quiz";
  studyWords = lessonWords;
  studyIndex = 0;
  writingAttempt = null;
  quizState = {
    lesson,
    direction: "cn_to_jp",
    questionIds: [],
    answers: [],
    index: 0,
    started: false,
    answered: false,
    completed: false,
    saveError: false,
  };
  renderLibrary();
  renderStudy();
}

function beginLessonQuiz() {
  quizState.direction = document.getElementById("lesson-quiz-direction").value;
  quizState.questionIds = studyWords.map((word) => word.id);
  for (let index = quizState.questionIds.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [quizState.questionIds[index], quizState.questionIds[swapIndex]] =
      [quizState.questionIds[swapIndex], quizState.questionIds[index]];
  }
  quizState.index = 0;
  quizState.started = true;
  renderStudy();
}

async function finishLessonQuiz() {
  const missedIds = new Set(quizState.answers.filter((answer) => !answer.correct).map((answer) => answer.wordId));
  if (missedIds.size) {
    quizState.pendingWords = words.map((word) => missedIds.has(word.id)
      ? { ...word, needsPractice: true, mistakeCount: (word.mistakeCount || 0) + 1 }
      : word);
    if (!await saveWords(quizState.pendingWords)) quizState.saveError = true;
  }
  quizState.completed = true;
  renderStudy();
}

function retrySaveQuizMistakes() {
  saveWords(quizState.pendingWords).then((saved) => {
    if (saved) {
      quizState.saveError = false;
      renderStudy();
    }
  });
}

function renderLessonQuiz() {
  const total = quizState.questionIds.length || studyWords.length;
  const correctCount = quizState.answers.filter((answer) => answer?.correct).length;
  const percentage = total ? Math.round((correctCount / total) * 100) : 0;
  elements["study-title"].textContent = `${quizState.lesson} · 本课测验`;

  if (!quizState.started) {
    elements["study-counter"].textContent = `${studyWords.length} 个词`;
    const excludedCount = wordsForBook(words, activeBook)
      .filter((word) => lessonName(word) === quizState.lesson && !String(word.meaning || "").trim()).length;
    elements["study-content"].innerHTML = `
      <div class="quiz-setup">
        <p>本课共 ${studyWords.length} 个可测词汇。题目会随机排序；每词作答一次，答错的词会加入强化队列，但不会改变复习间隔。</p>
        ${excludedCount ? `<p class="muted">${excludedCount} 个缺少中文释义的词条暂不参与测验。</p>` : ""}
        <label>答题方向
          <select id="lesson-quiz-direction">
            <option value="cn_to_jp">中文 → 日语</option>
            <option value="jp_to_cn">日语 → 中文</option>
          </select>
        </label>
        <button class="button button-primary" id="begin-lesson-quiz" type="button">开始测验</button>
      </div>`;
    document.getElementById("begin-lesson-quiz").addEventListener("click", beginLessonQuiz);
    return;
  }

  if (quizState.completed) {
    elements["study-counter"].textContent = `${correctCount}/${total} 答对`;
    const passed = percentage >= 80;
    const missed = quizState.answers
      .filter((answer) => !answer.correct)
      .map((answer) => words.find((word) => word.id === answer.wordId))
      .filter(Boolean);
    elements["study-content"].innerHTML = `
      <div class="quiz-results">
        <div class="quiz-score ${passed ? "passed" : "needs-review"}">${percentage}%</div>
        <h3>${passed ? "测验达标" : "继续巩固"}</h3>
        <p>${correctCount}/${total} 题答对（达标线 80%）。测验结果不改变词条的复习间隔。</p>
        ${missed.length ? `<section class="quiz-missed"><h4>待强化词汇 · ${missed.length}</h4><ul>${missed.map((word) => `<li>${escapeHtml(word.word)} · ${escapeHtml(word.meaning)}</li>`).join("")}</ul></section>` : `<p class="success-text">本课词汇全部答对。</p>`}
        ${quizState.saveError ? `<p class="error-text" role="alert">错词尚未保存到强化队列，请检查数据库后重试。</p><button class="button button-soft" id="retry-save-quiz" type="button">重试保存错词</button>` : ""}
        <div class="card-actions">
          <button class="button button-primary" id="restart-lesson-quiz" type="button">再测一次</button>
          <button class="button button-quiet" id="return-to-lesson" type="button">返回本课</button>
        </div>
      </div>`;
    document.getElementById("restart-lesson-quiz").addEventListener("click", () => startLessonQuiz(quizState.lesson));
    document.getElementById("return-to-lesson").addEventListener("click", () => startStudy(quizState.lesson));
    document.getElementById("retry-save-quiz")?.addEventListener("click", retrySaveQuizMistakes);
    return;
  }

  const wordId = quizState.questionIds[quizState.index];
  const word = words.find((item) => item.id === wordId);
  if (!word) {
    quizState.index += 1;
    if (quizState.index >= quizState.questionIds.length) finishLessonQuiz();
    else renderStudy();
    return;
  }
  const prompt = quizState.direction === "cn_to_jp" ? word.meaning : word.word;
  const answerLabel = quizState.direction === "cn_to_jp" ? "日语答案" : "中文释义";
  const result = quizState.answers[quizState.index];
  elements["study-counter"].textContent = `${quizState.index + 1}/${total}`;
  elements["study-content"].innerHTML = `
    <div class="flashcard writing-prompt quiz-question">
      <p class="card-hint">${quizState.direction === "cn_to_jp" ? "根据中文写出日语词条" : "根据日语词条写出中文释义"}</p>
      <p class="${quizState.direction === "cn_to_jp" ? "meaning" : "word"}">${escapeHtml(prompt)}</p>
      ${hasSpeechSynthesis() && (quizState.direction === "jp_to_cn" || result)
        ? `<button class="button button-quiet" id="play-quiz-japanese" type="button" aria-label="朗读日语单词">🔊 播放日语</button>`
        : ""}
    </div>
    ${result
      ? `<p class="writing-feedback ${result.correct ? "success-text" : "error-text"}">${result.correct ? "回答正确。" : `回答错误。正确答案：${escapeHtml(quizState.direction === "cn_to_jp" ? word.word : word.meaning)}`}</p>
        <div class="card-actions"><button class="button button-primary" id="next-quiz-question" type="button">${quizState.index + 1 === total ? "查看测验结果" : "下一题"}</button></div>`
      : `<form id="lesson-quiz-answer" class="writing-answer-form">
          <label>${answerLabel}<input name="answer" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" required></label>
          <button class="button button-primary" type="submit">提交答案</button>
          <p id="lesson-quiz-error" class="edit-message error-text" aria-live="polite"></p>
        </form>`}`;
  const form = document.getElementById("lesson-quiz-answer");
  if (form) {
    form.querySelector('[name="answer"]').focus();
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const answer = String(new FormData(form).get("answer") || "").trim();
      if (!answer) {
        form.querySelector("#lesson-quiz-error").textContent = "请输入答案。";
        return;
      }
      quizState.answers[quizState.index] = {
        wordId,
        answer,
        correct: matchesQuizAnswer(word, answer, quizState.direction),
      };
      renderStudy();
    });
  }
  document.getElementById("play-quiz-japanese")?.addEventListener("click", () => speakJapanese(word.reading || word.word));
  document.getElementById("next-quiz-question")?.addEventListener("click", () => {
    quizState.index += 1;
    if (quizState.index >= quizState.questionIds.length) finishLessonQuiz();
    else renderStudy();
  });
}

function startDueStudy() {
  activeLesson = "今日复习";
  studyMode = "due";
  writingAttempt = null;
  studyWords = dueWords(wordsForBook(words, activeBook));
  studyIndex = 0;
  renderLibrary();
  renderStudy();
}

function startAllDueStudy() {
  activeLesson = "全教材混合复习";
  studyMode = "all_due";
  writingAttempt = null;
  studyWords = dueWords(words);
  studyIndex = 0;
  renderLibrary();
  renderStudy();
}

function startMissedStudy() {
  activeLesson = "错词强化";
  studyMode = "missed";
  writingAttempt = null;
  studyWords = wordsForBook(words, activeBook)
    .filter((word) => word.needsPractice)
    .sort((a, b) => (b.mistakeCount || 0) - (a.mistakeCount || 0) || (a.dueAt || 0) - (b.dueAt || 0));
  studyIndex = 0;
  renderLibrary();
  renderStudy();
}

function startLessonMissedStudy(lesson) {
  activeLesson = lesson;
  studyMode = "lesson_missed";
  writingAttempt = null;
  studyWords = wordsForBook(words, activeBook)
    .filter((word) => lessonName(word) === lesson && word.needsPractice)
    .sort((a, b) => (b.mistakeCount || 0) - (a.mistakeCount || 0) || (a.dueAt || 0) - (b.dueAt || 0));
  studyIndex = 0;
  renderLibrary();
  renderStudy();
}

function currentStudyTitle() {
  return studyMode === "lesson_missed" ? `${activeLesson} · 错词强化` : activeLesson;
}

function renderWritingStudy(word) {
  const kanaMode = trainingMode === "kanji_to_kana";
  const kanaToKanjiMode = trainingMode === "kana_to_kanji";
  const question = kanaMode ? word.word : kanaToKanjiMode ? word.reading : word.meaning;
  const expected = kanaMode ? word.reading : word.word;
  const targetName = kanaMode ? "假名读音" : "日语词条";
  const missingField = question ? targetName : kanaMode ? "日语词条" : kanaToKanjiMode ? "假名读音" : "中文释义";
  const prompt = kanaMode
    ? "根据日语词条写出假名读音"
    : kanaToKanjiMode
      ? "根据假名写出日语词条"
      : "根据中文释义写出日语词条";
  const canAnswer = Boolean(question && expected);
  const attempt = writingAttempt?.wordId === word.id ? writingAttempt : null;
  const source = studyMode === "all_due"
    ? `<p class="source-label">${escapeHtml(bookName(word))} · ${escapeHtml(lessonName(word))}</p>`
    : "";
  elements["study-title"].textContent = currentStudyTitle();
  elements["study-counter"].textContent = `${studyIndex + 1} / ${studyWords.length}`;
  const answerForm = canAnswer
    ? `<form id="writing-answer-form" class="writing-answer-form">
        <label>${targetName}
          <input name="answer" type="text" lang="ja" autocomplete="off" autocapitalize="off" spellcheck="false" required>
        </label>
        <button class="button button-primary" type="submit">检查答案</button>
        <p id="writing-answer-status" class="edit-message error-text" aria-live="polite"></p>
      </form>`
    : `<p class="writing-feedback error-text">词条缺少${missingField}，请先补充后再练习。</p>`;
  const feedback = attempt
    ? `<p class="writing-feedback ${attempt.correct ? "success-text" : "error-text"}">${attempt.correct ? "回答正确。" : `答案不正确，正确答案：${escapeHtml(expected)}`}</p>`
    : "";
  const ratingActions = attempt?.correct
    ? `<button class="button button-soft" id="mark-hard" type="button">困难 · ${nextIntervalDays(word, "hard")}天</button><button class="button button-primary" id="mark-known" type="button">记得 · ${nextIntervalDays(word, "good")}天</button><button class="button button-primary" id="mark-easy" type="button">简单 · ${nextIntervalDays(word, "easy")}天</button>`
    : attempt
      ? `<button class="button button-quiet" id="retry-writing" type="button">重新输入</button><button class="button button-soft" id="mark-again" type="button">忘了 · 1天</button>`
      : !canAnswer ? `<button class="button button-quiet" id="skip-writing" type="button">跳过此词</button>` : "";
  elements["study-content"].innerHTML = `
    <div class="flashcard writing-prompt">
      ${source}
      <p class="card-hint">${prompt}</p>
      <p class="${kanaMode || kanaToKanjiMode ? "word" : "meaning"}">${escapeHtml(question || "未填写")}</p>
      ${kanaToKanjiMode && word.meaning ? `<p class="card-hint">释义：${escapeHtml(word.meaning)}</p>` : ""}
    </div>
    ${attempt ? feedback : answerForm}
    <div class="card-actions">
      ${attempt && hasSpeechSynthesis() ? `<button class="button button-quiet" id="play-writing-answer" type="button">🔊 播放读音</button>` : ""}
      ${ratingActions}
      <button class="button button-quiet" id="edit-word" type="button">${canAnswer ? "编辑词条" : "补充词条信息"}</button>
      <button class="button button-delete" id="delete-word" type="button">删除此词</button>
    </div>`;

  const form = document.getElementById("writing-answer-form");
  if (form) {
    form.querySelector('[name="answer"]').focus();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const answer = String(new FormData(form).get("answer") || "").trim();
      if (!answer) {
        form.querySelector("#writing-answer-status").textContent = "请输入答案。";
        return;
      }
      writingAttempt = {
        wordId: word.id,
        correct: matchesStudyAnswer(trainingMode, answer, [expected, ...(Array.isArray(word.acceptedAnswers) ? word.acceptedAnswers : [])]),
      };
      const nextWords = words.map((item) => item.id === word.id
        ? recordWritingAnswer(item, writingAttempt.correct)
        : item);
      if (!await saveWords(nextWords)) {
        writingAttempt = null;
        form.querySelector("#writing-answer-status").textContent = "答案记录未能保存，请检查数据库连接后重试。";
        return;
      }
      renderStudy();
    });
  }
  document.getElementById("edit-word").addEventListener("click", () => {
    writingAttempt = null;
    renderWordEditor(word);
  });
  document.getElementById("play-writing-answer")?.addEventListener("click", () => speakJapanese(word.reading || word.word));
  document.getElementById("delete-word").addEventListener("click", () => deleteWord(word));
  document.getElementById("skip-writing")?.addEventListener("click", () => {
    writingAttempt = null;
    studyIndex += 1;
    renderStudy();
  });
  document.getElementById("retry-writing")?.addEventListener("click", () => {
    writingAttempt = null;
    renderStudy();
  });
  document.getElementById("mark-again")?.addEventListener("click", () => rateWord(word, "again"));
  document.getElementById("mark-hard")?.addEventListener("click", () => rateWord(word, "hard"));
  document.getElementById("mark-known")?.addEventListener("click", () => rateWord(word, "good"));
  document.getElementById("mark-easy")?.addEventListener("click", () => rateWord(word, "easy"));
}

function renderStudy() {
  const materialsView = studyMode === "materials";
  const quizView = studyMode === "quiz";
  elements["study-mode"].closest("label").hidden = materialsView || quizView;
  elements["study-direction-label"].hidden = materialsView || quizView || trainingMode !== "flashcard";
  if (materialsView) {
    renderLessonContent();
    return;
  }
  if (quizView) {
    renderLessonQuiz();
    return;
  }
  elements["study-mode"].value = trainingMode;
  elements["study-direction-label"].hidden = trainingMode !== "flashcard";
  if (!activeLesson || studyWords.length === 0) {
    elements["study-title"].textContent = activeLesson ? currentStudyTitle() : "选择一课开始";
    elements["study-counter"].textContent = "";
    const emptyMessage = studyMode === "due"
      ? "本书今天没有到期词汇，继续保持。"
      : studyMode === "all_due"
        ? "所有教材今天都没有到期词汇。"
        : studyMode === "missed"
          ? "当前没有待强化错词。"
          : studyMode === "lesson_missed"
            ? "本课暂无待强化错词。"
          : activeLesson ? "本课还没有词汇。" : "从左侧选择课程，或导入教材 PDF。";
    elements["study-content"].innerHTML = `<div class="welcome-state"><div class="book-mark">あ</div><p>${emptyMessage}</p></div>`;
    return;
  }
  if (studyIndex >= studyWords.length) {
    elements["study-title"].textContent = currentStudyTitle();
    elements["study-counter"].textContent = "已完成";
    elements["study-content"].innerHTML = `<div class="welcome-state"><div class="book-mark">✓</div><p>本轮完成，继续保持！</p><button class="button button-primary" id="restart-study" type="button">再背一轮</button></div>`;
    document.getElementById("restart-study").addEventListener("click", () => {
      studyIndex = 0;
      renderStudy();
    });
    return;
  }

  const word = studyWords[studyIndex];
  if (trainingMode !== "flashcard") {
    renderWritingStudy(word);
    return;
  }
  const revealed = Boolean(word.revealed);
  const reverse = studyDirection === "cn_to_jp";
  elements["study-title"].textContent = currentStudyTitle();
  elements["study-counter"].textContent = `${studyIndex + 1} / ${studyWords.length}`;
  elements["study-direction"].value = studyDirection;
  const question = reverse
    ? `<p class="meaning">${escapeHtml(word.meaning)}</p>`
    : `<p class="word">${escapeHtml(word.word)}</p>`;
  const source = studyMode === "all_due"
    ? `<p class="source-label">${escapeHtml(bookName(word))} · ${escapeHtml(lessonName(word))}</p>`
    : "";
  const answer = reverse
    ? `<p class="word">${escapeHtml(word.word)}</p><div class="reading">${escapeHtml(word.reading)}</div>${word.partOfSpeech ? `<p class="card-hint">${escapeHtml(word.partOfSpeech)}</p>` : ""}`
    : `<div class="reading">${escapeHtml(word.reading)}</div><p class="meaning">${escapeHtml(word.meaning)}</p>${word.partOfSpeech ? `<p class="card-hint">${escapeHtml(word.partOfSpeech)}</p>` : ""}`;
  elements["study-content"].innerHTML = `
    <div class="flashcard" id="flashcard" role="button" tabindex="0" aria-label="点击显示答案">
      ${source}
      ${question}
      ${revealed ? `${answer}${word.example ? `<p class="example">${escapeHtml(word.example)}</p>${word.exampleMeaning ? `<p class="example-meaning">${escapeHtml(word.exampleMeaning)}</p>` : ""}` : ""}${word.mnemonic ? `<p class="mnemonic"><strong>个人助记</strong>${escapeHtml(word.mnemonic)}</p>` : ""}` : `<p class="card-hint">${reverse ? "想好日语单词后点击查看" : "想好后点击卡片，查看读音和释义"}</p>`}
    </div>
    <div class="card-actions">
      ${hasSpeechSynthesis() && (!reverse || revealed) ? `<button class="button button-quiet" id="play-word" type="button">🔊 播放读音</button>` : ""}
      ${revealed ? `<button class="button button-soft" id="mark-again" type="button">忘了 · 1天</button><button class="button button-soft" id="mark-hard" type="button">困难 · ${nextIntervalDays(word, "hard")}天</button><button class="button button-primary" id="mark-known" type="button">记得 · ${nextIntervalDays(word, "good")}天</button><button class="button button-primary" id="mark-easy" type="button">简单 · ${nextIntervalDays(word, "easy")}天</button>` : ""}
      <button class="button button-quiet" id="edit-word" type="button">编辑词条</button>
      <button class="button button-delete" id="delete-word" type="button">删除此词</button>
    </div>`;
  const flashcard = document.getElementById("flashcard");
  const reveal = () => {
    word.revealed = true;
    renderStudy();
  };
  flashcard.addEventListener("click", reveal);
  flashcard.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      reveal();
    }
  });
  document.getElementById("play-word")?.addEventListener("click", () => speakJapanese(word.reading || word.word));
  document.getElementById("edit-word").addEventListener("click", () => renderWordEditor(word));
  if (revealed) {
    document.getElementById("mark-again").addEventListener("click", () => rateWord(word, "again"));
    document.getElementById("mark-hard").addEventListener("click", () => rateWord(word, "hard"));
    document.getElementById("mark-known").addEventListener("click", () => rateWord(word, "good"));
    document.getElementById("mark-easy").addEventListener("click", () => rateWord(word, "easy"));
  }
  document.getElementById("delete-word").addEventListener("click", () => deleteWord(word));
}

function renderLessonContent() {
  const materials = materialsForLesson(activeBook, activeLesson);
  elements["study-title"].textContent = `${activeLesson} · 语法与例句`;
  elements["study-counter"].textContent = `${materials.length} 项`;
  const cards = materials.map((material) => material.kind === "example"
    ? `<article class="lesson-material-card">
        <div class="lesson-material-heading"><span class="material-kind">例句</span>${material.page ? `<span class="material-page">第 ${material.page} 页</span>` : ""}</div>
        <p class="material-japanese" lang="ja">${escapeHtml(material.japanese)}</p>
        ${material.reading ? `<p class="material-reading">${escapeHtml(material.reading)}</p>` : ""}
        <p class="material-meaning">${escapeHtml(material.meaning)}</p>
        <div class="material-actions">${hasSpeechSynthesis() && material.japanese ? `<button class="button button-quiet" data-speak-material="${escapeHtml(material.id)}" type="button" aria-label="朗读例句">🔊 朗读例句</button>` : ""}<button class="button button-quiet" data-edit-material="${escapeHtml(material.id)}" type="button">编辑</button><button class="button button-delete" data-delete-material="${escapeHtml(material.id)}" type="button">删除</button></div>
      </article>`
    : `<article class="lesson-material-card">
        <div class="lesson-material-heading"><span class="material-kind">语法</span>${material.page ? `<span class="material-page">第 ${material.page} 页</span>` : ""}</div>
        <h3 class="material-pattern">${escapeHtml(material.pattern)}</h3>
        <p class="material-meaning">${escapeHtml(material.meaning)}</p>
        ${material.formation ? `<p><strong>接续：</strong>${escapeHtml(material.formation)}</p>` : ""}
        ${material.explanation ? `<p class="material-explanation">${escapeHtml(material.explanation)}</p>` : ""}
        <div class="material-actions">${hasSpeechSynthesis() && material.pattern ? `<button class="button button-quiet" data-speak-material="${escapeHtml(material.id)}" type="button" aria-label="朗读日语句型">🔊 朗读句型</button>` : ""}<button class="button button-quiet" data-edit-material="${escapeHtml(material.id)}" type="button">编辑</button><button class="button button-delete" data-delete-material="${escapeHtml(material.id)}" type="button">删除</button></div>
      </article>`).join("");
  elements["study-content"].innerHTML = `
    <div class="lesson-material-toolbar"><p class="muted">${escapeHtml(activeBook)} · ${escapeHtml(activeLesson)}</p><button class="button button-primary" id="add-lesson-material" type="button">＋ 添加例句或语法</button></div>
    ${cards ? `<div class="lesson-material-list">${cards}</div>` : `<div class="welcome-state"><div class="book-mark">文</div><p>本课还没有例句或语法点。可以继续导入 PDF，或手动添加资料。</p></div>`}`;
  document.getElementById("add-lesson-material").addEventListener("click", () => renderLessonMaterialEditor());
  elements["study-content"].querySelectorAll("[data-speak-material]").forEach((button) => {
    button.addEventListener("click", () => {
      const material = materials.find((item) => item.id === button.dataset.speakMaterial);
      const text = material?.kind === "example" ? material.japanese : material?.pattern;
      if (text) speakJapanese(text);
    });
  });
  elements["study-content"].querySelectorAll("[data-edit-material]").forEach((button) => {
    button.addEventListener("click", () => {
      const material = lessonMaterials.find((item) => item.id === button.dataset.editMaterial);
      if (material) renderLessonMaterialEditor(material);
    });
  });
  elements["study-content"].querySelectorAll("[data-delete-material]").forEach((button) => {
    button.addEventListener("click", () => {
      const material = lessonMaterials.find((item) => item.id === button.dataset.deleteMaterial);
      if (material) deleteLessonMaterial(material);
    });
  });
}

function renderLessonMaterialEditor(material = null) {
  const example = material?.kind === "example";
  elements["study-title"].textContent = material ? "编辑课程资料" : "添加课程资料";
  elements["study-counter"].textContent = "";
  elements["study-content"].innerHTML = `
    <form id="lesson-material-form" class="word-edit-form">
      <div class="word-edit-grid">
        <label>资料类型<select name="kind"><option value="example" ${example || !material ? "selected" : ""}>例句</option><option value="grammar" ${material?.kind === "grammar" ? "selected" : ""}>语法</option></select></label>
        <label class="wide">所属书籍<input name="book" maxlength="100" value="${escapeHtml(material?.book || activeBook)}" required></label>
        <label class="wide">课程 / 分类<input name="lesson" maxlength="40" value="${escapeHtml(material?.lesson || activeLesson)}" required></label>
        <div id="example-material-fields" class="wide word-edit-grid" ${material?.kind === "grammar" ? "hidden" : ""}>
          <label class="wide">日语例句<textarea name="japanese" maxlength="500" rows="2">${escapeHtml(material?.kind === "example" ? material.japanese : "")}</textarea></label>
          <label>假名读音<input name="reading" maxlength="200" value="${escapeHtml(material?.kind === "example" ? material.reading : "")}"></label>
          <label>中文翻译<input name="exampleMeaning" maxlength="500" value="${escapeHtml(material?.kind === "example" ? material.meaning : "")}"></label>
        </div>
        <div id="grammar-material-fields" class="wide word-edit-grid" ${material?.kind === "grammar" ? "" : "hidden"}>
          <label class="wide">语法形式 / 句型<input name="pattern" maxlength="120" value="${escapeHtml(material?.kind === "grammar" ? material.pattern : "")}"></label>
          <label class="wide">中文含义<input name="grammarMeaning" maxlength="500" value="${escapeHtml(material?.kind === "grammar" ? material.meaning : "")}"></label>
          <label class="wide">接续方式<input name="formation" maxlength="300" value="${escapeHtml(material?.kind === "grammar" ? material.formation : "")}"></label>
          <label class="wide">用法说明<textarea name="explanation" maxlength="1500" rows="3">${escapeHtml(material?.kind === "grammar" ? material.explanation : "")}</textarea></label>
        </div>
      </div>
      <p class="edit-message error-text" aria-live="polite"></p>
      <div class="card-actions"><button class="button button-primary" type="submit">保存资料</button><button class="button button-quiet" id="cancel-material-edit" type="button">取消</button></div>
    </form>`;
  const form = document.getElementById("lesson-material-form");
  const toggleFields = () => {
    const isExample = form.elements.kind.value === "example";
    document.getElementById("example-material-fields").hidden = !isExample;
    document.getElementById("grammar-material-fields").hidden = isExample;
  };
  form.elements.kind.addEventListener("change", toggleFields);
  document.getElementById("cancel-material-edit").addEventListener("click", () => startLessonContent(activeLesson));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const kind = String(data.get("kind"));
    const base = {
      id: material?.id || crypto.randomUUID(),
      book: String(data.get("book") || "").trim(),
      lesson: String(data.get("lesson") || "").trim(),
      kind,
      page: material?.page || null,
    };
    const updated = kind === "example"
      ? {
        ...base,
        japanese: String(data.get("japanese") || "").trim(),
        reading: String(data.get("reading") || "").trim(),
        meaning: String(data.get("exampleMeaning") || "").trim(),
      }
      : {
        ...base,
        pattern: String(data.get("pattern") || "").trim(),
        meaning: String(data.get("grammarMeaning") || "").trim(),
        formation: String(data.get("formation") || "").trim(),
        explanation: String(data.get("explanation") || "").trim(),
      };
    if (!updated.book || !updated.lesson || (kind === "example" && (!updated.japanese || !updated.meaning))
      || (kind === "grammar" && (!updated.pattern || !updated.meaning))) {
      form.querySelector(".edit-message").textContent = kind === "example"
        ? "请填写书籍、课程、日语例句和中文翻译。"
        : "请填写书籍、课程、语法形式和中文含义。";
      return;
    }
    const nextMaterials = material
      ? lessonMaterials.map((item) => item.id === material.id ? updated : item)
      : [...lessonMaterials, updated];
    const previousBook = activeBook;
    activeBook = updated.book;
    const saved = await saveLibrary(words, nextMaterials);
    if (!saved) {
      activeBook = previousBook;
      renderLibrary();
      form.querySelector(".edit-message").textContent = "保存失败，请检查数据库连接后重试。";
      return;
    }
    startLessonContent(updated.lesson);
  });
}

async function deleteLessonMaterial(material) {
  const label = material.kind === "example" ? material.japanese : material.pattern;
  if (!await showConfirm(`确定删除“${label}”？此操作无法撤销。`, {
    title: "删除课程资料",
    acceptLabel: "删除",
    danger: true,
  })) return;
  const saved = await saveLibrary(words, lessonMaterials.filter((item) => item.id !== material.id));
  if (saved) startLessonContent(activeLesson);
}

async function deleteWord(word) {
  if (!await showConfirm(`确定删除“${word.word}”？此操作无法撤销。`, {
    title: "删除词条",
    acceptLabel: "删除",
    danger: true,
  })) return;
  const saved = await saveWords(words.filter((item) => item.id !== word.id));
  if (!saved) return;
  studyWords = studyWords.filter((item) => item.id !== word.id);
  writingAttempt = null;
  if (!wordsForBook(words, activeBook).length) {
    activeLesson = "";
    studyIndex = 0;
    studyMode = "lesson";
  }
  renderStudy();
}

function speakJapanese(text) {
  if (!hasSpeechSynthesis()) return;
  window.speechSynthesis.cancel();
  const utterance = new window.SpeechSynthesisUtterance(text);
  utterance.lang = "ja-JP";
  const japaneseVoices = window.speechSynthesis.getVoices()
    .filter((voice) => String(voice.lang || "").toLowerCase().startsWith("ja"));
  utterance.voice = japaneseVoices.find((voice) => voice.voiceURI === ttsPreferences.voiceURI)
    || japaneseVoices[0]
    || null;
  utterance.rate = ttsPreferences.rate;
  window.speechSynthesis.speak(utterance);
}

function hasSpeechSynthesis() {
  return "speechSynthesis" in window && typeof window.SpeechSynthesisUtterance === "function";
}

function refreshTtsVoices() {
  const voices = window.speechSynthesis.getVoices()
    .filter((voice) => String(voice.lang || "").toLowerCase().startsWith("ja"))
    .sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const options = ['<option value="auto">自动选择日语声音</option>']
    .concat(voices.map((voice) => `<option value="${escapeHtml(voice.voiceURI)}">${escapeHtml(voice.name)}（${escapeHtml(voice.lang)}）</option>`));
  elements["tts-voice"].innerHTML = options.join("");
  const selectedVoiceAvailable = voices.some((voice) => voice.voiceURI === ttsPreferences.voiceURI);
  if (ttsPreferences.voiceURI !== "auto" && voices.length > 0 && !selectedVoiceAvailable) {
    ttsPreferences.voiceURI = "auto";
    elements["tts-status"].textContent = "之前选择的发音人当前不可用，已切回自动选择。";
  } else if (voices.length === 0) {
    elements["tts-status"].textContent = "未检测到系统日语发音人；可在系统设置中安装日语语音。";
  } else {
    elements["tts-status"].textContent = "";
  }
  elements["tts-voice"].value = selectedVoiceAvailable ? ttsPreferences.voiceURI : "auto";
}

function persistTtsPreferences() {
  try {
    localStorage.setItem(TTS_SETTINGS_KEY, JSON.stringify(ttsPreferences));
    elements["tts-status"].textContent = "语音偏好已保存在此浏览器。";
    elements["tts-status"].classList.remove("error-text");
  } catch (error) {
    elements["tts-status"].textContent = `语音偏好保存失败：${error.message}`;
    elements["tts-status"].classList.add("error-text");
  }
}

function initializeTtsControls() {
  if (!hasSpeechSynthesis()) {
    elements["tts-controls"].hidden = true;
    return;
  }
  elements["tts-rate"].value = String(ttsPreferences.rate);
  refreshTtsVoices();
  elements["tts-voice"].addEventListener("change", () => {
    ttsPreferences.voiceURI = elements["tts-voice"].value;
    persistTtsPreferences();
  });
  elements["tts-rate"].addEventListener("change", () => {
    ttsPreferences.rate = Number(elements["tts-rate"].value);
    persistTtsPreferences();
  });
  elements["tts-preview"].addEventListener("click", () => speakJapanese("日本語の発音を確認します。"));
  window.speechSynthesis.addEventListener("voiceschanged", refreshTtsVoices);
}

function renderWordEditor(word, isNew = false) {
  const bookOptions = [...new Set([...words, ...lessonMaterials].map(bookName))]
    .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }))
    .map((book) => `<option value="${escapeHtml(book)}"></option>`)
    .join("");
  elements["study-content"].innerHTML = `
    <form id="word-edit-form" class="word-edit-form">
      <div class="word-edit-grid">
        <label class="wide">所属书籍<input name="book" list="word-book-options" maxlength="100" value="${escapeHtml(bookName(word))}" required></label>
        <datalist id="word-book-options">${bookOptions}</datalist>
        <label class="wide">课程 / 分类<input name="lesson" maxlength="40" value="${escapeHtml(lessonName(word))}" required></label>
        <label>日文<input name="word" maxlength="80" value="${escapeHtml(word.word)}" required></label>
        <label>假名读音<input name="reading" maxlength="80" value="${escapeHtml(word.reading)}"></label>
        <label>中文释义<input name="meaning" maxlength="200" value="${escapeHtml(word.meaning)}"></label>
        <label class="wide">其他可接受答案（每行一个）<textarea name="acceptedAnswers" maxlength="1000" rows="2" placeholder="用于异体写法或同音词答案">${escapeHtml(Array.isArray(word.acceptedAnswers) ? word.acceptedAnswers.join("\n") : "")}</textarea></label>
        <label>词性<input name="partOfSpeech" maxlength="40" value="${escapeHtml(word.partOfSpeech)}"></label>
        <label class="wide">例句<textarea name="example" maxlength="500" rows="2">${escapeHtml(word.example)}</textarea></label>
        <label class="wide">例句翻译<input name="exampleMeaning" maxlength="500" value="${escapeHtml(word.exampleMeaning)}"></label>
        <label class="wide">个人助记<textarea name="mnemonic" maxlength="1000" rows="3" placeholder="写下联想、拆字或记忆线索">${escapeHtml(word.mnemonic)}</textarea></label>
      </div>
      <p class="edit-message error-text" aria-live="polite"></p>
      <div class="card-actions">
        <button class="button button-primary" type="submit">${isNew ? "添加词条" : "保存修改"}</button>
        <button class="button button-quiet" id="cancel-word-edit" type="button">取消</button>
      </div>
    </form>`;
  const form = document.getElementById("word-edit-form");
  form.querySelector('[name="word"]').focus();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formData = new FormData(form);
    const updated = Object.fromEntries(["book", "lesson", "word", "reading", "meaning", "partOfSpeech", "example", "exampleMeaning", "mnemonic"]
      .map((field) => [field, String(formData.get(field) || "").trim()]));
    updated.acceptedAnswers = [...new Set(String(formData.get("acceptedAnswers") || "")
      .split(/\r?\n/)
      .map((answer) => answer.trim())
      .filter((answer) => answer && answer !== updated.word))];
    if (!updated.book || !updated.lesson || !updated.word) {
      form.querySelector(".edit-message").textContent = "书籍、课程分类和日文单词不能为空。";
      return;
    }
    const duplicate = words.some((item) => item !== word
      && bookName(item) === updated.book
      && lessonName(item) === updated.lesson
      && String(item.word || "").trim().toLocaleLowerCase() === updated.word.toLocaleLowerCase());
    if (duplicate) {
      form.querySelector(".edit-message").textContent = "目标书籍和课程中已经有同名词条。";
      return;
    }
    const categoryChanged = updated.book !== bookName(word) || updated.lesson !== lessonName(word);
    const updatedEntry = { ...word, ...updated };
    if (isNew && !Number.isFinite(updatedEntry.dueAt)) updatedEntry.dueAt = Date.now();
    const nextWords = isNew
      ? [...words, updatedEntry]
      : words.map((item) => item.id === word.id ? updatedEntry : item);
    const saved = await saveWords(nextWords);
    if (!saved) {
      form.querySelector(".edit-message").textContent = "保存失败，请检查数据库连接后重试。";
      return;
    }
    const updatedWord = words.find((item) => item.id === word.id);
    if (isNew || categoryChanged) {
      activeBook = bookName(updatedWord);
      activeLesson = lessonName(updatedWord);
      studyMode = "lesson";
      studyWords = wordsForBook(words, activeBook).filter((item) => lessonName(item) === activeLesson);
      studyIndex = studyWords.indexOf(updatedWord);
      renderLibrary();
    }
    renderStudy();
  });
  document.getElementById("cancel-word-edit").addEventListener("click", renderStudy);
}

elements["add-word"].addEventListener("click", () => {
  const lesson = activeLesson || "未分類";
  renderWordEditor({
    id: crypto.randomUUID(),
    book: activeBook || "我的词库",
    lesson,
    word: "",
    reading: "",
    meaning: "",
    partOfSpeech: "",
    example: "",
    mnemonic: "",
  }, true);
});

elements["book-select"].addEventListener("change", () => {
  activeBook = elements["book-select"].value;
  activeLesson = "";
  studyWords = [];
  studyIndex = 0;
  studyMode = "lesson";
  renderLibrary();
  renderStudy();
});

elements["study-direction"].addEventListener("change", () => {
  studyDirection = elements["study-direction"].value;
  persistStudyPreferences();
  const currentWord = studyWords[studyIndex];
  if (currentWord) currentWord.revealed = false;
  renderStudy();
});

elements["study-mode"].addEventListener("change", () => {
  trainingMode = elements["study-mode"].value;
  persistStudyPreferences();
  writingAttempt = null;
  const currentWord = studyWords[studyIndex];
  if (currentWord) currentWord.revealed = false;
  renderStudy();
});

elements["review-due"].addEventListener("click", startDueStudy);
elements["review-all-due"].addEventListener("click", startAllDueStudy);
elements["review-missed"].addEventListener("click", startMissedStudy);
elements["save-daily-goal"].addEventListener("click", () => {
  const nextGoal = Number(elements["daily-goal-input"].value);
  if (!Number.isInteger(nextGoal) || nextGoal < 1 || nextGoal > 1000) {
    elements["daily-goal-status"].textContent = "请输入 1 到 1000 之间的整数。";
    elements["daily-goal-status"].classList.add("error-text");
    return;
  }
  try {
    localStorage.setItem(DAILY_GOAL_KEY, String(nextGoal));
    dailyGoal = nextGoal;
    elements["daily-goal-status"].textContent = "目标已保存在此浏览器。";
    elements["daily-goal-status"].classList.remove("error-text");
    renderLibrary();
  } catch (error) {
    elements["daily-goal-status"].textContent = `保存失败：${error.message}`;
    elements["daily-goal-status"].classList.add("error-text");
  }
});

async function rateWord(word, rating) {
  const nextWords = words.map((item) => item.id === word.id
    ? {
      ...item,
      ...scheduleReview(item, rating),
      lastReviewDirection: trainingMode === "flashcard" ? studyDirection : trainingMode,
    }
    : item);
  const saved = await saveWords(nextWords);
  if (!saved) return;
  writingAttempt = null;
  studyIndex += 1;
  renderStudy();
}

async function clearLibrary() {
  if (words.length === 0 && lessonMaterials.length === 0) return;
  if (!await showConfirm(`确定删除所有书籍中的全部 ${words.length} 个词条和 ${lessonMaterials.length} 项课程资料？此操作无法撤销。`, {
    title: "清空所有书籍",
    acceptLabel: "全部删除",
    danger: true,
  })) return;
  const saved = await saveLibrary([], []);
  if (!saved) return;
  activeBook = "";
  activeLesson = "";
  studyWords = [];
  studyIndex = 0;
  studyMode = "lesson";
  renderStudy();
}

let currentUser = null;

function setAuthState(user) {
  currentUser = user;
  document.body.dataset.auth = user ? "open" : "locked";
  elements["auth-panel"].hidden = Boolean(user);
  elements["user-area"].hidden = !user;
  elements["current-user"].textContent = user ? user.username : "";
  elements["user-role"].hidden = user?.role !== "admin";
  elements["admin-toggle"].hidden = user?.role !== "admin";
  if (!user) {
    elements["password-panel"].hidden = true;
    elements["admin-panel"].hidden = true;
  }
}

function lockForAuth(message) {
  setAuthState(null);
  databaseReady = false;
  words = [];
  lessonMaterials = [];
  if (message) {
    elements["auth-message"].textContent = message;
    elements["auth-message"].classList.add("error-text");
  }
}

async function api(path, body, method) {
  const response = await fetch(path, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (response.status === 401 && !path.startsWith("/api/auth/")) {
    lockForAuth("登录已过期或需要登录，请重新登录后继续。");
  }
  if (!response.ok) throw new Error(result.error || `请求失败（${response.status}）`);
  return result;
}

async function loadSettings() {
  try {
    const settings = await api("/api/settings");
    elements["settings-toggle"].hidden = !settings.canEdit;
    elements["settings-panel"].hidden = !settings.canEdit;
    if (!settings.canEdit) return;
    const apiType = apiTypePresets[settings.apiType] ? settings.apiType : "chat_completions";
    elements["api-type"].value = apiType;
    updateReasoningEffortOptions(apiType, settings.reasoningEffort || "default");
    elements["api-base-url"].value = settings.baseUrl;
    elements["api-model"].value = settings.model;
    elements["api-prompt"].value = settings.prompt || "";
    elements["settings-status"].textContent = settings.configured ? `已配置 · ${apiTypePresets[apiType].label} · ${settings.model}` : "未配置";
    elements["settings-status"].classList.toggle("ready", settings.configured);
  } catch {
    elements["settings-status"].textContent = "服务未连接";
  }
}

elements["auth-form"].addEventListener("submit", async (event) => {
  event.preventDefault();
  const action = event.submitter?.value === "register" ? "register" : "login";
  const username = elements["auth-username"].value.trim();
  const password = elements["auth-password"].value;
  elements["auth-message"].textContent = "";
  elements["auth-message"].classList.remove("error-text");
  try {
    const result = await api(`/api/auth/${action}`, { username, password });
    setAuthState(result.user);
    elements["auth-password"].value = "";
    initializeWords();
  } catch (error) {
    elements["auth-message"].textContent = error.message;
    elements["auth-message"].classList.add("error-text");
  }
});

elements["logout-button"].addEventListener("click", async () => {
  try {
    await api("/api/auth/logout", {}, "POST");
  } catch {
    // 无论服务端是否确认，都回到登录界面。
  }
  location.reload();
});

elements["password-toggle"].addEventListener("click", () => {
  elements["password-panel"].hidden = !elements["password-panel"].hidden;
});

elements["password-form"].addEventListener("submit", async (event) => {
  event.preventDefault();
  elements["password-message"].textContent = "";
  elements["password-message"].classList.remove("error-text");
  try {
    await api("/api/auth/change-password", {
      oldPassword: elements["password-old"].value,
      newPassword: elements["password-new"].value,
    });
    elements["password-old"].value = "";
    elements["password-new"].value = "";
    elements["password-message"].textContent = "密码已修改";
  } catch (error) {
    elements["password-message"].textContent = error.message;
    elements["password-message"].classList.add("error-text");
  }
});

function adminCell(text) {
  const cell = document.createElement("td");
  cell.textContent = text;
  return cell;
}

function adminTimeText(timestamp) {
  return timestamp ? new Date(timestamp).toLocaleString("zh-CN", { hour12: false }) : "";
}

async function loadAdminUsers() {
  elements["admin-message"].textContent = "加载中…";
  elements["admin-detail"].hidden = true;
  try {
    const result = await api("/api/admin/users");
    elements["admin-message"].textContent = `共 ${result.users.length} 个用户`;
    const rows = result.users.map((user) => {
      const row = document.createElement("tr");
      row.append(
        adminCell(user.username),
        adminCell(user.role === "admin" ? "管理员" : "普通用户"),
        adminCell(user.learned),
        adminCell(user.reviews),
        adminCell(user.mistakes),
        adminCell(user.due),
        adminCell(user.weak),
        adminCell(adminTimeText(user.createdAt)),
      );
      const actions = document.createElement("td");
      const detailButton = document.createElement("button");
      detailButton.type = "button";
      detailButton.className = "button button-quiet";
      detailButton.textContent = "查看明细";
      detailButton.addEventListener("click", () => showUserProgress(user));
      actions.append(detailButton);
      row.append(actions);
      return row;
    });
    elements["admin-users-body"].replaceChildren(...rows);
  } catch (error) {
    elements["admin-message"].textContent = error.message;
  }
}

async function showUserProgress(user) {
  elements["admin-message"].textContent = "";
  elements["admin-detail-heading"].textContent = `${user.username} 的学习明细`;
  elements["admin-detail-body"].replaceChildren();
  elements["admin-detail"].hidden = false;
  try {
    const result = await api(`/api/admin/users/${user.id}/progress`);
    const rows = result.words.map((word) => {
      const row = document.createElement("tr");
      row.append(
        adminCell(word.word || ""),
        adminCell(word.reading || ""),
        adminCell(word.meaning || ""),
        adminCell([word.book, word.lesson].filter(Boolean).join(" · ")),
        adminCell(word.reviewCount ?? 0),
        adminCell(word.mistakeCount ?? 0),
        adminCell(word.needsPractice ? "错词待强化" : "已学"),
      );
      return row;
    });
    if (!rows.length) {
      const empty = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 7;
      cell.textContent = "该用户还没有学习记录";
      empty.append(cell);
      rows.push(empty);
    }
    elements["admin-detail-body"].replaceChildren(...rows);
  } catch (error) {
    elements["admin-message"].textContent = error.message;
  }
}

elements["admin-toggle"].addEventListener("click", () => {
  elements["admin-panel"].hidden = !elements["admin-panel"].hidden;
  if (!elements["admin-panel"].hidden) loadAdminUsers();
});

elements["settings-toggle"].addEventListener("click", () => {
  elements["settings-panel"].hidden = !elements["settings-panel"].hidden;
});

elements["api-type"].addEventListener("change", () => {
  const apiType = elements["api-type"].value;
  const preset = apiTypePresets[apiType];
  updateReasoningEffortOptions(apiType);
  elements["api-base-url"].value = preset.baseUrl;
  elements["api-model"].value = "";
  elements["api-model"].placeholder = "填写所选服务支持的视觉模型 ID";
});

function updateReasoningEffortOptions(apiType, selectedValue = "default") {
  const options = reasoningEffortOptions[apiType] || reasoningEffortOptions.chat_completions;
  elements["api-reasoning-effort"].replaceChildren(...options.map(([value, label]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    return option;
  }));
  elements["api-reasoning-effort"].value = options.some(([value]) => value === selectedValue)
    ? selectedValue
    : "default";
}

elements["settings-form"].addEventListener("submit", async (event) => {
  event.preventDefault();
  elements["settings-message"].textContent = "正在保存…";
  try {
    const settings = await api("/api/settings", {
      apiType: elements["api-type"].value,
      baseUrl: elements["api-base-url"].value,
      model: elements["api-model"].value,
      reasoningEffort: elements["api-reasoning-effort"].value,
      apiKey: elements["api-key"].value,
      prompt: elements["api-prompt"].value,
    });
    elements["api-key"].value = "";
    elements["settings-message"].textContent = "已安全保存到本机 SQLite 数据库。";
    elements["settings-message"].classList.remove("error-text");
    elements["settings-status"].textContent = `已配置 · ${apiTypePresets[settings.apiType].label} · ${settings.model}`;
    elements["settings-status"].classList.add("ready");
  } catch (error) {
    elements["settings-message"].textContent = error.message;
    elements["settings-message"].classList.add("error-text");
  }
});

function setImportStatus(message, isError = false) {
  elements["import-status"].textContent = message;
  elements["import-status"].classList.toggle("error-text", isError);
}

function cancelImport() {
  currentPdfTask += 1;
  stopActiveParseJobPolling?.();
  stopActiveParseJobPolling = null;
  if (activeParseJobId) {
    const jobId = activeParseJobId;
    activeParseJobId = "";
    void api(`/api/parse/jobs/${jobId}`, undefined, "DELETE").catch((error) => console.error("取消 PDF 识别任务失败：", error));
  }
  elements["import-panel"].hidden = true;
  elements["review-area"].replaceChildren();
  elements["pdf-input"].value = "";
  elements["csv-input"].value = "";
}

elements["cancel-import"].addEventListener("click", cancelImport);
elements["clear-library"].addEventListener("click", clearLibrary);

elements["pdf-input"].addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  importingBook = file.name.replace(/\.pdf$/i, "").trim() || "未命名书籍";
  elements["import-panel"].hidden = false;
  elements["import-title"].textContent = file.name;
  elements["review-area"].replaceChildren();
  elements["import-progress"].hidden = false;
  elements["import-progress-bar"].style.width = "0%";
  const taskId = ++currentPdfTask;
  let parseJobId = "";
  try {
    if (!Number.isFinite(pdfParallelism) || !Number.isInteger(pdfParallelism) || pdfParallelism < 1) {
      throw new Error("并行批次数必须是大于或等于 1 的整数。");
    }
    const settings = await api("/api/settings");
    if (taskId !== currentPdfTask) return;
    if (!settings.configured) {
      elements["settings-panel"].hidden = false;
      throw new Error("请先在“AI 设置”中配置 API 地址、模型和密钥。");
    }
    const accepted = await showConfirm(
      "PDF 识别会将所选页面的渲染图像及可提取文字发送到 AI 设置中配置的服务进行处理。若该服务位于云端，内容会离开本机。不想发送时可取消，并改用 CSV 导入或手动添加。\n\n现在继续吗？",
      { title: "PDF 内容与隐私", acceptLabel: "继续识别" },
    );
    if (!accepted) {
      setImportStatus("已取消；没有读取或发送 PDF 页面内容。可改用 CSV 导入或手动添加。");
      elements["import-progress"].hidden = true;
      elements["pdf-input"].value = "";
      return;
    }
    if (taskId !== currentPdfTask) return;

    setImportStatus("正在读取 PDF…");
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await pdfjsLib.getDocument({ data }).promise;
    const pageRange = elements["page-range"].value;
    const pageNumbers = selectedPages(pageRange, pdf.numPages);
    if (pageNumbers.length > 20) {
      const requestCount = Math.ceil(pageNumbers.length / 4);
      const accepted = await showConfirm(
        `本次将处理 ${pageNumbers.length} 页，并把页面图片发送给视觉 AI，预计约 ${requestCount} 次请求；耗时和费用取决于 AI 服务。确定继续吗？\n\n取消后可缩小页码范围，按课程分批导入。`,
        { title: "确认批量识别", acceptLabel: "继续处理" },
      );
      if (!accepted) {
        setImportStatus("已取消导入。缩小页码范围后，可重新选择 PDF。");
        elements["import-progress"].hidden = true;
        elements["pdf-input"].value = "";
        return;
      }
    }
    const batchSize = 4;
    const batches = Array.from({ length: Math.ceil(pageNumbers.length / batchSize) }, (_, index) =>
      pageNumbers.slice(index * batchSize, (index + 1) * batchSize));
    const batchCount = batches.length;
    const workerCount = Math.min(pdfParallelism, batchCount);
    const job = await api("/api/parse/jobs", { totalBatches: batchCount, concurrency: workerCount });
    parseJobId = job.jobId;
    if (taskId !== currentPdfTask) {
      void api(`/api/parse/jobs/${job.jobId}`, undefined, "DELETE").catch((error) => console.error("清理 PDF 识别任务失败：", error));
      return;
    }
    activeParseJobId = job.jobId;
    let preparedPages = 0;
    let uploadedBatches = 0;
    let latestJobStatus = { active: 0, completedBatches: 0, failedBatches: 0 };
    const updateProgress = () => {
      if (taskId !== currentPdfTask) return;
      const preparationProgress = 35 * preparedPages / pageNumbers.length;
      const recognitionProgress = 60 * latestJobStatus.completedBatches / batchCount;
      elements["import-progress-bar"].style.width = `${Math.round(preparationProgress + recognitionProgress)}%`;
      setImportStatus(
        `服务端并行识别中：${latestJobStatus.completedBatches}/${batchCount} 批完成，${uploadedBatches}/${batchCount} 批已上传，${preparedPages}/${pageNumbers.length} 页图片已准备；${latestJobStatus.active} 个 AI 请求处理中（并行数 ${workerCount}）。`,
      );
    };
    let stopPolling = false;
    stopActiveParseJobPolling = () => { stopPolling = true; };
    const pollJob = async () => {
      while (!stopPolling && taskId === currentPdfTask) {
        latestJobStatus = await api(`/api/parse/jobs/${job.jobId}`);
        updateProgress();
        if (latestJobStatus.complete) return latestJobStatus;
        await new Promise((resolve) => setTimeout(resolve, 750));
      }
      return null;
    };
    const pollPromise = pollJob();
    void pollPromise.catch(() => {});
    const uploadResults = await runBatchWorkers(batchCount, workerCount, async (index) => {
      const pageBatch = [];
      for (const pageNumber of batches[index]) {
        if (taskId !== currentPdfTask) return;
        const page = await pdf.getPage(pageNumber);
        const textContent = await page.getTextContent();
        const text = textContent.items
          .map((item) => `${item.str}${item.hasEOL ? "\n" : " "}`)
          .join("")
          .trim();
        const viewport = page.getViewport({ scale: 1.6 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext("2d");
        if (!context) throw new Error(`第 ${pageNumber} 页无法创建图片渲染上下文。`);
        try {
          await page.render({ canvas, canvasContext: context, viewport }).promise;
          const image = canvas.toDataURL("image/jpeg", 0.84);
          pageBatch.push({ page: pageNumber, text, image });
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
        preparedPages += 1;
        updateProgress();
      }
      if (taskId !== currentPdfTask) return;
      const result = await api(`/api/parse/jobs/${job.jobId}/batches`, { index, pages: pageBatch });
      uploadedBatches += 1;
      updateProgress();
      return result;
    }, () => taskId === currentPdfTask);
    if (taskId !== currentPdfTask) {
      stopPolling = true;
      stopActiveParseJobPolling = null;
      return;
    }
    await api(`/api/parse/jobs/${job.jobId}/finish`, {});
    const jobStatus = await pollPromise;
    stopPolling = true;
    stopActiveParseJobPolling = null;
    if (taskId !== currentPdfTask || !jobStatus) return;
    activeParseJobId = "";
    await api(`/api/parse/jobs/${job.jobId}`, undefined, "DELETE");
    const extracted = { items: [], examples: [], grammar: [] };
    const failedBatches = uploadResults.flatMap((batchResult, index) =>
      batchResult?.error ? [{ index, pages: batches[index], error: batchResult.error }] : []);
    for (const batchResult of jobStatus.results || []) {
      if (batchResult.error) {
        failedBatches.push({ index: batchResult.index, pages: batches[batchResult.index], error: new Error(batchResult.error) });
        continue;
      }
      extracted.items.push(...batchResult.result.items);
      extracted.examples.push(...(batchResult.result.examples || []));
      extracted.grammar.push(...(batchResult.result.grammar || []));
    }
    elements["import-progress-bar"].style.width = "100%";
    const successfulBatchCount = batchCount - failedBatches.length;
    if (successfulBatchCount > 0) {
      renderReview(extracted.items.map((item) => ({ ...item, book: importingBook })), [
        ...extracted.examples.map((item) => ({ ...item, book: importingBook })),
        ...extracted.grammar.map((item) => ({ ...item, book: importingBook })),
      ]);
    }
    if (failedBatches.length > 0) {
      const failedPages = failedBatches.flatMap((batch) => batch.pages);
      const pageRanges = [];
      for (const page of failedPages) {
        const range = pageRanges[pageRanges.length - 1];
        if (range && page === range[1] + 1) range[1] = page;
        else pageRanges.push([page, page]);
      }
      const formattedRanges = pageRanges.map(([first, last]) => first === last ? `${first}` : `${first}-${last}`).join(", ");
      const firstError = failedBatches[0].error?.message || String(failedBatches[0].error);
      setImportStatus(
        `部分识别完成：${successfulBatchCount}/${batchCount} 批成功。失败页码：${formattedRanges}。错误：${firstError}。成功批次结果已保留；可重新选择相同 PDF 并填写失败页码范围重试。`,
        true,
      );
    } else {
      setImportStatus(`提取完成：${extracted.items.length} 个词条、${extracted.examples.length} 个例句、${extracted.grammar.length} 个语法点。请核对后选择导入。`);
    }
  } catch (error) {
    if (activeParseJobId === parseJobId) {
      stopActiveParseJobPolling?.();
      stopActiveParseJobPolling = null;
      const jobId = activeParseJobId;
      activeParseJobId = "";
      void api(`/api/parse/jobs/${jobId}`, undefined, "DELETE").catch((cleanupError) => console.error("清理 PDF 识别任务失败：", cleanupError));
    }
    if (taskId === currentPdfTask) {
      setImportStatus(error.message, true);
      elements["import-progress"].hidden = true;
    }
  }
});

elements["csv-input"].addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  elements["csv-input"].value = "";
  const taskId = ++currentPdfTask;
  const fileBook = file.name.replace(/\.csv$/i, "").trim() || "未命名书籍";
  const defaultBook = activeBook || fileBook;
  elements["import-panel"].hidden = false;
  elements["import-title"].textContent = file.name;
  elements["review-area"].replaceChildren();
  elements["import-progress"].hidden = true;
  try {
    const items = parseVocabularyCsv(await file.text(), defaultBook);
    if (taskId !== currentPdfTask) return;
    if (items.length === 0) throw new Error("CSV 中没有包含单词的有效数据行。");
    importingBook = defaultBook;
    renderReview(items);
    setImportStatus(`读取完成，共 ${items.length} 个词条候选。检查书籍、课程和词条后再导入。`);
  } catch (error) {
    setImportStatus(error.message, true);
  }
});

elements["backup-input"].addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  elements["backup-input"].value = "";
  const taskId = ++currentPdfTask;
  elements["import-panel"].hidden = false;
  elements["import-title"].textContent = file.name;
  elements["review-area"].replaceChildren();
  elements["import-progress"].hidden = true;
  try {
    if (file.size > 20_000_000) throw new Error("备份文件过大，请先压缩或拆分。");
    const backup = JSON.parse(await file.text());
    if (!backup || typeof backup !== "object" || Array.isArray(backup)
      || (!Array.isArray(backup.words) && !Array.isArray(backup.lessonMaterials))
      || (backup.words !== undefined && !Array.isArray(backup.words))
      || (backup.lessonMaterials !== undefined && !Array.isArray(backup.lessonMaterials))) {
      throw new Error("备份文件中没有有效的词条或课程资料列表。");
    }
    const merged = mergeVocabulary(words, backup?.words ?? []);
    const mergedMaterials = mergeLessonMaterials(lessonMaterials, backup?.lessonMaterials ?? []);
    if (taskId !== currentPdfTask) return;
    if (merged.added === 0 && mergedMaterials.added === 0) {
      setImportStatus(`没有新增内容；跳过重复词条 ${merged.skipped} 个、课程资料 ${mergedMaterials.skipped} 项。`);
      return;
    }
    const accepted = await showConfirm(
      `备份将新增 ${merged.added} 个词条和 ${mergedMaterials.added} 项课程资料，跳过重复词条 ${merged.skipped} 个、课程资料 ${mergedMaterials.skipped} 项。合并不会删除当前词库。继续吗？`,
      { title: "合并备份", acceptLabel: "合并导入" },
    );
    if (!accepted || taskId !== currentPdfTask) {
      setImportStatus("已取消备份导入。");
      return;
    }
    const saved = await saveLibrary(merged.words, mergedMaterials.lessonMaterials);
    if (!saved) {
      setImportStatus("备份合并未保存，请检查数据库状态后重试。", true);
      return;
    }
    setImportStatus(`备份合并完成：新增 ${merged.added} 个词条、${mergedMaterials.added} 项课程资料。`);
  } catch (error) {
    setImportStatus(error.message, true);
  }
});

function renderReview(items, materials = []) {
  if (items.length === 0 && materials.length === 0) {
    elements["review-area"].innerHTML = `<p class="muted">没有识别到可用词汇、例句或语法点。请确认所选页面文字清晰，包含日语词汇表、正文、例句或语法讲解。</p>`;
    return;
  }
  const wordRows = items.map((item, index) => `
    <tr data-review-kind="word" data-row="${index}">
      <td><input type="checkbox" data-field="selected" checked aria-label="选择导入"></td>
      <td>${item.sourceType === "context_vocabulary" ? "正文/例句" : "词汇表"}</td>
      <td><input data-field="book" value="${escapeHtml(item.book || importingBook)}"></td>
      <td><input data-field="lesson" value="${escapeHtml(item.lesson || "未分類")}"></td>
      <td><input data-field="word" value="${escapeHtml(item.word)}"></td>
      <td><input data-field="reading" value="${escapeHtml(item.reading)}"></td>
      <td><input data-field="meaning" value="${escapeHtml(item.meaning)}"></td>
      <td><input data-field="partOfSpeech" value="${escapeHtml(item.partOfSpeech)}"></td>
      <td><input data-field="example" value="${escapeHtml(item.example)}"></td>
      <td><input data-field="exampleMeaning" value="${escapeHtml(item.exampleMeaning)}"></td>
      <td><input data-field="mnemonic" value="${escapeHtml(item.mnemonic)}"></td>
    </tr>`).join("");
  const exampleRows = materials.filter((item) => item.kind === "example").map((item, index) => `
    <tr data-review-kind="example" data-row="${index}" data-page="${item.page || ""}">
      <td><input type="checkbox" data-field="selected" checked aria-label="选择导入"></td>
      <td><input data-field="book" value="${escapeHtml(item.book || importingBook)}"></td>
      <td><input data-field="lesson" value="${escapeHtml(item.lesson || "未分類")}"></td>
      <td><textarea data-field="japanese" rows="2">${escapeHtml(item.japanese)}</textarea></td>
      <td><input data-field="reading" value="${escapeHtml(item.reading)}"></td>
      <td><input data-field="meaning" value="${escapeHtml(item.meaning)}"></td>
      <td>${item.page ? `第 ${item.page} 页` : ""}</td>
    </tr>`).join("");
  const grammarRows = materials.filter((item) => item.kind === "grammar").map((item, index) => `
    <tr data-review-kind="grammar" data-row="${index}" data-page="${item.page || ""}">
      <td><input type="checkbox" data-field="selected" checked aria-label="选择导入"></td>
      <td><input data-field="book" value="${escapeHtml(item.book || importingBook)}"></td>
      <td><input data-field="lesson" value="${escapeHtml(item.lesson || "未分類")}"></td>
      <td><input data-field="pattern" value="${escapeHtml(item.pattern)}"></td>
      <td><input data-field="meaning" value="${escapeHtml(item.meaning)}"></td>
      <td><input data-field="formation" value="${escapeHtml(item.formation)}"></td>
      <td><textarea data-field="explanation" rows="2">${escapeHtml(item.explanation)}</textarea></td>
      <td>${item.page ? `第 ${item.page} 页` : ""}</td>
    </tr>`).join("");
  const section = (title, headers, rows) => rows
    ? `<h3 class="review-section-title">${title}</h3><div class="word-table-wrap"><table class="word-table"><thead><tr>${headers.map((header) => `<th>${header}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`
    : "";
  elements["review-area"].innerHTML = `
    ${section("词汇", ["导入", "来源", "书籍", "课程", "日语单词", "假名", "中文释义", "词性", "来源句子", "句子翻译", "个人助记"], wordRows)}
    ${section("例句", ["导入", "书籍", "课程", "日语原句", "假名", "中文翻译", "页码"], exampleRows)}
    ${section("语法", ["导入", "书籍", "课程", "语法形式", "中文含义", "接续", "用法说明", "页码"], grammarRows)}
    <div class="review-actions"><button class="button button-primary" id="save-import" type="button">确认并保存导入</button></div>`;
  document.getElementById("save-import").addEventListener("click", async () => {
    const imported = [];
    const importedMaterials = [];
    let skippedWords = 0;
    let enrichedWords = 0;
    let skippedMaterials = 0;
    let incomplete = 0;
    const nextWords = [...words];
    const wordKeys = new Map(words.map((word, index) => [JSON.stringify([
      bookName(word), lessonName(word),
      String(word.word || "").trim().toLocaleLowerCase(),
      String(word.reading || "").trim(),
    ]), index]));
    elements["review-area"].querySelectorAll("tr[data-review-kind]").forEach((row) => {
      const get = (field) => row.querySelector(`[data-field="${field}"]`);
      if (!get("selected").checked) return;
      const kind = row.dataset.reviewKind;
      if (kind === "word") {
        const item = {
          book: get("book").value.trim() || importingBook || "未分类书籍",
          lesson: get("lesson").value.trim() || "未分類",
          word: get("word").value.trim(),
          reading: get("reading").value.trim(),
          meaning: get("meaning").value.trim(),
          partOfSpeech: get("partOfSpeech").value.trim(),
          example: get("example").value.trim(),
          exampleMeaning: get("exampleMeaning").value.trim(),
          mnemonic: get("mnemonic").value.trim(),
        };
        if (!item.word) {
          incomplete += 1;
          return;
        }
        const key = JSON.stringify([item.book, item.lesson, item.word.toLocaleLowerCase(), item.reading]);
        if (wordKeys.has(key)) {
          skippedWords += 1;
          const existingIndex = wordKeys.get(key);
          if ((item.example && !nextWords[existingIndex].example)
            || (item.exampleMeaning && !nextWords[existingIndex].exampleMeaning)) {
            nextWords[existingIndex] = {
              ...nextWords[existingIndex],
              ...(item.example && !nextWords[existingIndex].example ? { example: item.example } : {}),
              ...(item.exampleMeaning && !nextWords[existingIndex].exampleMeaning ? { exampleMeaning: item.exampleMeaning } : {}),
            };
            enrichedWords += 1;
          }
        }
        else {
          const newWord = { ...item, id: crypto.randomUUID(), dueAt: Date.now() };
          wordKeys.set(key, nextWords.length);
          nextWords.push(newWord);
          imported.push(newWord);
        }
        return;
      }

      const item = {
        id: crypto.randomUUID(),
        book: get("book").value.trim() || importingBook || "未分类书籍",
        lesson: get("lesson").value.trim() || "未分類",
        kind,
        page: Number(row.dataset.page) || null,
      };
      if (kind === "example") {
        Object.assign(item, {
          japanese: get("japanese").value.trim(),
          reading: get("reading").value.trim(),
          meaning: get("meaning").value.trim(),
        });
        const invalid = !item.japanese || !item.meaning;
        if (invalid) {
          incomplete += 1;
          return;
        }
      } else {
        Object.assign(item, {
          pattern: get("pattern").value.trim(),
          meaning: get("meaning").value.trim(),
          formation: get("formation").value.trim(),
          explanation: get("explanation").value.trim(),
        });
        if (!item.pattern || !item.meaning) {
          incomplete += 1;
          return;
        }
      }
      const content = kind === "example" ? item.japanese : item.pattern;
      const duplicate = [...lessonMaterials, ...importedMaterials].some((existing) =>
        existing.kind === kind
        && bookName(existing) === item.book
        && materialLessonName(existing) === item.lesson
        && String(kind === "example" ? existing.japanese : existing.pattern).trim().toLocaleLowerCase() === content.toLocaleLowerCase()
        && String(existing.meaning || "").trim() === item.meaning);
      if (duplicate) skippedMaterials += 1;
      else importedMaterials.push(item);
    });
    if (imported.length || enrichedWords || importedMaterials.length) {
      const saved = await saveLibrary(nextWords, lessonMaterials.concat(importedMaterials));
      if (!saved) return;
      activeBook = imported[0]?.book || importedMaterials[0]?.book || activeBook;
    }
    setImportStatus(`已加入 ${imported.length} 个新词条和 ${importedMaterials.length} 项课程资料；为 ${enrichedWords} 个已有词条补充了例句，跳过重复词条 ${skippedWords} 个、课程资料 ${skippedMaterials} 项，忽略不完整项 ${incomplete} 项。`);
    elements["review-area"].replaceChildren();
    elements["import-progress"].hidden = true;
    if (imported.length) startStudy(lessonName(imported[0]));
    else if (importedMaterials.length) startLessonContent(importedMaterials[0].lesson);
  });
}

elements["export-button"].addEventListener("click", () => {
  const blob = new Blob([JSON.stringify({ version: 2, words, lessonMaterials }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "日语词汇备份.json";
  link.click();
  URL.revokeObjectURL(url);
});

elements["export-legacy-button"].addEventListener("click", () => {
  if (!legacyBackup) return;
  const blob = new Blob([JSON.stringify({ version: 1, words: legacyBackup }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "日语旧浏览器词库恢复备份.json";
  link.click();
  URL.revokeObjectURL(url);
});

renderLibrary();
initializeTtsControls();

async function initializeApp() {
  loadSettings();
  try {
    const me = await api("/api/auth/me");
    setAuthState(me.user);
    initializeWords();
  } catch {
    setAuthState(null);
  }
}
initializeApp();
