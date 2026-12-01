import * as pdfjsLib from "/vendor/pdf.mjs";
import { selectedPages } from "/page-range.mjs";
import { bookName, wordsForBook } from "/library.mjs";
import { nextIntervalDays, scheduleReview } from "/review.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.mjs";

const STORAGE_KEY = "lesson-vocabulary-v1";
const elements = Object.fromEntries([
  "settings-toggle", "settings-panel", "settings-form", "settings-status",
  "settings-message", "api-type", "api-base-url", "api-model", "api-key", "api-prompt", "pdf-input",
  "page-range", "import-panel", "import-title", "import-status", "import-progress",
  "import-progress-bar", "review-area", "cancel-import", "lesson-list",
  "total-count", "due-count", "empty-library", "clear-library", "book-select-label", "book-select",
  "study-title", "study-counter",
  "study-content", "export-button",
].map((id) => [id, document.getElementById(id)]));

const apiTypePresets = {
  chat_completions: { baseUrl: "https://api.deepseek.com", label: "Chat Completions" },
  responses: { baseUrl: "https://api.openai.com/v1", label: "Responses API" },
  messages: { baseUrl: "https://api.anthropic.com", label: "Messages API" },
};

let words = loadWords();
let activeBook = "";
let activeLesson = "";
let studyWords = [];
let studyIndex = 0;
let studyMode = "lesson";
let currentPdfTask = 0;
let importingBook = "";

function loadWords() {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function saveWords() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(words));
  renderLibrary();
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function lessonName(word) {
  return String(word.lesson || "未分类").trim() || "未分类";
}

function renderLibrary() {
  const books = [...new Set(words.map(bookName))].sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
  if (!books.includes(activeBook)) activeBook = books[0] || "";
  elements["book-select"].innerHTML = books.map((book) => `<option value="${escapeHtml(book)}">${escapeHtml(book)}</option>`).join("");
  elements["book-select"].value = activeBook;
  elements["book-select-label"].hidden = books.length === 0;
  const bookWords = wordsForBook(words, activeBook);
  const lessons = [...new Set(bookWords.map(lessonName))].sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
  const now = Date.now();
  const due = bookWords.filter((word) => !word.dueAt || word.dueAt <= now).length;
  elements["total-count"].textContent = String(bookWords.length);
  elements["due-count"].textContent = String(due);
  elements["empty-library"].hidden = lessons.length > 0;
  elements["clear-library"].hidden = words.length === 0;
  elements["lesson-list"].innerHTML = lessons.map((lesson) => {
    const count = bookWords.filter((word) => lessonName(word) === lesson).length;
    return `<button class="lesson-item ${lesson === activeLesson ? "active" : ""}" type="button" data-lesson="${escapeHtml(lesson)}"><span>${escapeHtml(lesson)}</span><span>${count} 词</span></button>`;
  }).join("");
  elements["lesson-list"].querySelectorAll("[data-lesson]").forEach((button) => {
    button.addEventListener("click", () => startStudy(button.dataset.lesson));
  });
}

function startStudy(lesson) {
  activeLesson = lesson;
  studyMode = "lesson";
  studyWords = wordsForBook(words, activeBook).filter((word) => lessonName(word) === lesson);
  studyIndex = 0;
  renderLibrary();
  renderStudy();
}

function startDueStudy() {
  activeLesson = "今日复习";
  studyMode = "due";
  studyWords = wordsForBook(words, activeBook).filter((word) => !word.dueAt || word.dueAt <= Date.now());
  studyIndex = 0;
  renderLibrary();
  renderStudy();
}

function renderStudy() {
  if (!activeLesson || studyWords.length === 0) {
    elements["study-title"].textContent = activeLesson || "选择一课开始";
    elements["study-counter"].textContent = "";
    const emptyMessage = studyMode === "due" ? "今天没有到期词汇，继续保持。" : activeLesson ? "本课还没有词汇。" : "从左侧选择课程，或导入教材 PDF。";
    elements["study-content"].innerHTML = `<div class="welcome-state"><div class="book-mark">あ</div><p>${emptyMessage}</p></div>`;
    return;
  }
  if (studyIndex >= studyWords.length) {
    elements["study-title"].textContent = activeLesson;
    elements["study-counter"].textContent = "已完成";
    elements["study-content"].innerHTML = `<div class="welcome-state"><div class="book-mark">✓</div><p>本轮完成，继续保持！</p><button class="button button-primary" id="restart-study" type="button">再背一轮</button></div>`;
    document.getElementById("restart-study").addEventListener("click", () => {
      studyIndex = 0;
      renderStudy();
    });
    return;
  }

  const word = studyWords[studyIndex];
  const revealed = Boolean(word.revealed);
  elements["study-title"].textContent = activeLesson;
  elements["study-counter"].textContent = `${studyIndex + 1} / ${studyWords.length}`;
  elements["study-content"].innerHTML = `
    <div class="flashcard" id="flashcard" role="button" tabindex="0" aria-label="点击显示释义">
      <p class="word">${escapeHtml(word.word)}</p>
      ${revealed ? `<div class="reading">${escapeHtml(word.reading)}</div><p class="meaning">${escapeHtml(word.meaning)}</p>${word.partOfSpeech ? `<p class="card-hint">${escapeHtml(word.partOfSpeech)}</p>` : ""}${word.example ? `<p class="example">${escapeHtml(word.example)}</p>` : ""}${word.mnemonic ? `<p class="mnemonic"><strong>个人助记</strong>${escapeHtml(word.mnemonic)}</p>` : ""}` : `<p class="card-hint">想好后点击卡片，查看读音和释义</p>`}
    </div>
    <div class="card-actions">
      ${"speechSynthesis" in window ? `<button class="button button-quiet" id="play-word" type="button">🔊 播放读音</button>` : ""}
      ${revealed ? `<button class="button button-soft" id="mark-again" type="button">忘了 · 1天</button><button class="button button-soft" id="mark-hard" type="button">模糊 · ${nextIntervalDays(word, "hard")}天</button><button class="button button-primary" id="mark-known" type="button">记得 · ${nextIntervalDays(word, "good")}天</button>` : ""}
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
  }
  document.getElementById("delete-word").addEventListener("click", () => {
    if (!window.confirm(`确定删除“${word.word}”？此操作无法撤销。`)) return;
    words = words.filter((item) => item !== word);
    studyWords = studyWords.filter((item) => item !== word);
    if (!wordsForBook(words, activeBook).length) {
      activeLesson = "";
      studyIndex = 0;
      studyMode = "lesson";
    }
    saveWords();
    renderStudy();
  });
}

function speakJapanese(text) {
  if (!("speechSynthesis" in window) || !window.SpeechSynthesisUtterance) return;
  window.speechSynthesis.cancel();
  const utterance = new window.SpeechSynthesisUtterance(text);
  utterance.lang = "ja-JP";
  utterance.voice = window.speechSynthesis.getVoices().find((voice) => voice.lang.toLowerCase().startsWith("ja")) || null;
  window.speechSynthesis.speak(utterance);
}

function renderWordEditor(word) {
  elements["study-content"].innerHTML = `
    <form id="word-edit-form" class="word-edit-form">
      <div class="word-edit-grid">
        <label>日文<input name="word" maxlength="80" value="${escapeHtml(word.word)}" required></label>
        <label>假名读音<input name="reading" maxlength="80" value="${escapeHtml(word.reading)}"></label>
        <label>中文释义<input name="meaning" maxlength="200" value="${escapeHtml(word.meaning)}"></label>
        <label>词性<input name="partOfSpeech" maxlength="40" value="${escapeHtml(word.partOfSpeech)}"></label>
        <label class="wide">例句<textarea name="example" maxlength="500" rows="2">${escapeHtml(word.example)}</textarea></label>
        <label class="wide">个人助记<textarea name="mnemonic" maxlength="1000" rows="3" placeholder="写下联想、拆字或记忆线索">${escapeHtml(word.mnemonic)}</textarea></label>
      </div>
      <p class="edit-message error-text" aria-live="polite"></p>
      <div class="card-actions">
        <button class="button button-primary" type="submit">保存修改</button>
        <button class="button button-quiet" id="cancel-word-edit" type="button">取消</button>
      </div>
    </form>`;
  const form = document.getElementById("word-edit-form");
  form.querySelector('[name="word"]').focus();
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const formData = new FormData(form);
    const updated = Object.fromEntries(["word", "reading", "meaning", "partOfSpeech", "example", "mnemonic"]
      .map((field) => [field, String(formData.get(field) || "").trim()]));
    const duplicate = words.some((item) => item !== word
      && bookName(item) === bookName(word)
      && lessonName(item) === lessonName(word)
      && String(item.word || "").trim().toLocaleLowerCase() === updated.word.toLocaleLowerCase());
    if (duplicate) {
      form.querySelector(".edit-message").textContent = "本书本课中已经有同名词条。";
      return;
    }
    Object.assign(word, updated);
    saveWords();
    renderStudy();
  });
  document.getElementById("cancel-word-edit").addEventListener("click", renderStudy);
}

elements["book-select"].addEventListener("change", () => {
  activeBook = elements["book-select"].value;
  activeLesson = "";
  studyWords = [];
  studyIndex = 0;
  studyMode = "lesson";
  renderLibrary();
  renderStudy();
});

function rateWord(word, rating) {
  Object.assign(word, scheduleReview(word, rating));
  saveWords();
  studyIndex += 1;
  renderStudy();
}

function clearLibrary() {
  if (words.length === 0) return;
  if (!window.confirm(`确定删除所有书籍中的全部 ${words.length} 个词条？此操作无法撤销。`)) return;
  words = [];
  activeBook = "";
  activeLesson = "";
  studyWords = [];
  studyIndex = 0;
  studyMode = "lesson";
  saveWords();
  renderStudy();
}

async function api(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `请求失败（${response.status}）`);
  return result;
}

async function loadSettings() {
  try {
    const settings = await api("/api/settings");
    const apiType = apiTypePresets[settings.apiType] ? settings.apiType : "chat_completions";
    elements["api-type"].value = apiType;
    elements["api-base-url"].value = settings.baseUrl;
    elements["api-model"].value = settings.model;
    elements["api-prompt"].value = settings.prompt || "";
    elements["settings-status"].textContent = settings.configured ? `已配置 · ${apiTypePresets[apiType].label} · ${settings.model}` : "未配置";
    elements["settings-status"].classList.toggle("ready", settings.configured);
  } catch {
    elements["settings-status"].textContent = "服务未连接";
  }
}

elements["settings-toggle"].addEventListener("click", () => {
  elements["settings-panel"].hidden = !elements["settings-panel"].hidden;
});

elements["api-type"].addEventListener("change", () => {
  const preset = apiTypePresets[elements["api-type"].value];
  elements["api-base-url"].value = preset.baseUrl;
  elements["api-model"].value = "";
  elements["api-model"].placeholder = "填写所选服务支持的视觉模型 ID";
});

elements["settings-form"].addEventListener("submit", async (event) => {
  event.preventDefault();
  elements["settings-message"].textContent = "正在保存…";
  try {
    const settings = await api("/api/settings", {
      apiType: elements["api-type"].value,
      baseUrl: elements["api-base-url"].value,
      model: elements["api-model"].value,
      apiKey: elements["api-key"].value,
      prompt: elements["api-prompt"].value,
    });
    elements["api-key"].value = "";
    elements["settings-message"].textContent = "已安全保存到本机配置文件。";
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
  elements["import-panel"].hidden = true;
  elements["review-area"].replaceChildren();
  elements["pdf-input"].value = "";
}

elements["cancel-import"].addEventListener("click", cancelImport);
elements["clear-library"].addEventListener("click", clearLibrary);
document.getElementById("review-due").addEventListener("click", startDueStudy);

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
  try {
    const settings = await api("/api/settings");
    if (!settings.configured) {
      elements["settings-panel"].hidden = false;
      throw new Error("请先在“AI 设置”中配置 API 地址、模型和密钥。");
    }

    setImportStatus("正在读取 PDF…");
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await pdfjsLib.getDocument({ data }).promise;
    const pageRange = elements["page-range"].value;
    if (!pageRange.trim() && pdf.numPages > 20) {
      const requestCount = Math.ceil(pdf.numPages / 4);
      const accepted = window.confirm(
        `这份 PDF 共 ${pdf.numPages} 页。整本导入会把页面图片发送给视觉 AI，预计约 ${requestCount} 次请求；耗时和费用取决于 AI 服务。确定继续吗？\n\n取消后可填写一课的页码范围（如 12-18）再导入。`,
      );
      if (!accepted) {
        setImportStatus("已取消整本导入。填写一课的页码范围后，可重新选择 PDF。");
        elements["import-progress"].hidden = true;
        elements["pdf-input"].value = "";
        return;
      }
    }
    const pageNumbers = selectedPages(pageRange, pdf.numPages);
    const batchSize = 4;
    const batchCount = Math.ceil(pageNumbers.length / batchSize);
    let extracted = [];
    for (let index = 0; index < batchCount; index += 1) {
      if (taskId !== currentPdfTask) return;
      const pageBatch = [];
      const batchStart = index * batchSize;
      const batchEnd = Math.min(batchStart + batchSize, pageNumbers.length);
      for (let pageIndex = batchStart; pageIndex < batchEnd; pageIndex += 1) {
        if (taskId !== currentPdfTask) return;
        const pageNumber = pageNumbers[pageIndex];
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
        await page.render({ canvas, canvasContext: context, viewport }).promise;
        const image = canvas.toDataURL("image/jpeg", 0.84);
        canvas.width = 0;
        canvas.height = 0;
        pageBatch.push({ page: pageNumber, text, image });
        const prepared = pageIndex + 1;
        elements["import-progress-bar"].style.width = `${Math.round((prepared / pageNumbers.length) * 35)}%`;
        setImportStatus(`正在准备页面图片… ${prepared}/${pageNumbers.length} 页`);
      }
      if (taskId !== currentPdfTask) return;
      const progress = 35 + Math.round(((index + 1) / batchCount) * 60);
      elements["import-progress-bar"].style.width = `${progress}%`;
      setImportStatus(`视觉 AI 正在识别页面并提取词汇… 第 ${index + 1}/${batchCount} 批`);
      const result = await api("/api/parse", { pages: pageBatch });
      extracted = extracted.concat(result.items);
    }
    if (taskId !== currentPdfTask) return;
    elements["import-progress-bar"].style.width = "100%";
    renderReview(extracted);
    setImportStatus(`提取完成，共 ${extracted.length} 个候选词条。请核对后勾选导入。`);
  } catch (error) {
    setImportStatus(error.message, true);
    elements["import-progress"].hidden = true;
  }
});

function renderReview(items) {
  if (items.length === 0) {
    elements["review-area"].innerHTML = `<p class="muted">没有识别到可用词汇。请确认所选页面包含清晰的词汇表或单词清单；正文、对话和练习页不会提取。</p>`;
    return;
  }
  const rows = items.map((item, index) => `
    <tr data-row="${index}">
      <td><input type="checkbox" data-field="selected" checked aria-label="选择导入"></td>
      <td><input data-field="lesson" value="${escapeHtml(item.lesson || "未分类")}"></td>
      <td><input data-field="word" value="${escapeHtml(item.word)}"></td>
      <td><input data-field="reading" value="${escapeHtml(item.reading)}"></td>
      <td><input data-field="meaning" value="${escapeHtml(item.meaning)}"></td>
      <td><input data-field="partOfSpeech" value="${escapeHtml(item.partOfSpeech)}"></td>
    </tr>`).join("");
  elements["review-area"].innerHTML = `
    <div class="word-table-wrap"><table class="word-table">
      <thead><tr><th>导入</th><th>课次</th><th>日语单词</th><th>假名</th><th>中文释义</th><th>词性</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <div class="review-actions"><button class="button button-primary" id="save-import" type="button">加入词库</button></div>`;
  document.getElementById("save-import").addEventListener("click", () => {
    const imported = [];
    elements["review-area"].querySelectorAll("tbody tr").forEach((row) => {
      const get = (field) => row.querySelector(`[data-field="${field}"]`);
      if (!get("selected").checked) return;
      const item = {
        book: importingBook,
        lesson: get("lesson").value.trim() || "未分类",
        word: get("word").value.trim(),
        reading: get("reading").value.trim(),
        meaning: get("meaning").value.trim(),
        partOfSpeech: get("partOfSpeech").value.trim(),
        example: "",
      };
      if (!item.word) return;
      const duplicate = words.some((word) => bookName(word) === item.book && lessonName(word) === item.lesson && word.word === item.word && word.reading === item.reading);
      if (!duplicate) imported.push({ ...item, id: crypto.randomUUID(), dueAt: Date.now() });
    });
    words = words.concat(imported);
    if (imported.length) activeBook = importingBook;
    saveWords();
    setImportStatus(`已加入 ${imported.length} 个新词条（重复词已跳过）。`);
    elements["review-area"].replaceChildren();
    elements["import-progress"].hidden = true;
    if (imported.length) startStudy(lessonName(imported[0]));
  });
}

elements["export-button"].addEventListener("click", () => {
  const blob = new Blob([JSON.stringify({ version: 1, words }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "日语词汇备份.json";
  link.click();
  URL.revokeObjectURL(url);
});

renderLibrary();
loadSettings();
