import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// Fields that describe one learner's state for a word; stored per user, not in the shared word row.
export const PROGRESS_FIELDS = [
  "dueAt", "intervalDays", "lastReviewedAt", "lastRating", "reviewCount",
  "mistakeCount", "needsPractice", "consecutiveCorrect", "revealed", "writingAnswerStats",
];

function extractProgress(word) {
  if (!word || typeof word !== "object") return null;
  const progress = {};
  let found = false;
  for (const field of PROGRESS_FIELDS) {
    if (word[field] !== undefined) {
      progress[field] = word[field];
      found = true;
    }
  }
  return found ? progress : null;
}

// The textbook prints lesson headings with Japanese kanji (第11課), but the AI
// sometimes converts them to simplified Chinese (第11课), splitting one lesson
// into several. Normalize every lesson label to the Japanese-kanji form.
const LESSON_VARIANT_MAP = {
  "课": "課", "类": "類", "复": "復", "习": "習", "单": "単", "应": "応",
  "读": "読", "变": "変", "实": "実", "总": "総", "题": "題", "语": "語",
  "义": "義", "达": "達",
};

export function normalizeLessonName(name) {
  const text = String(name || "")
    .replace(/[\uFF10-\uFF19]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xFF10 + 0x30))
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "未分類";
  const normalized = [...text].map((character) => LESSON_VARIANT_MAP[character] ?? character).join("");
  const numberedLesson = normalized.match(/^第\s*(\d+)\s*課(?:\s+(.+))?$/);
  if (!numberedLesson) return normalized;
  const [, number, suffix] = numberedLesson;
  return suffix && /^復習(?:（[^）]*）)?$/.test(suffix)
    ? `第${number}課 ${suffix}`
    : `第${number}課`;
}

function normalizeBookName(name) {
  return String(name || "").replace(/\s+/g, " ").trim();
}

export class VocabularyStore {
  constructor(databasePath) {
    mkdirSync(dirname(databasePath), { recursive: true });
    this.database = new Database(databasePath);
    this.database.pragma("journal_mode = WAL");
    this.database.pragma("synchronous = FULL");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS words (
        id TEXT PRIMARY KEY,
        book TEXT NOT NULL DEFAULT '',
        lesson TEXT NOT NULL DEFAULT '',
        due_at INTEGER,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS words_book_lesson ON words(book, lesson);
      CREATE INDEX IF NOT EXISTS words_due_at ON words(due_at);
      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lesson_materials (
        id TEXT PRIMARY KEY,
        book TEXT NOT NULL,
        lesson TEXT NOT NULL,
        kind TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS lesson_materials_book_lesson ON lesson_materials(book, lesson);
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_progress (
        user_id TEXT NOT NULL,
        word_id TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (user_id, word_id)
      );
    `);
    this.readWords = this.database.prepare("SELECT data FROM words ORDER BY rowid");
    this.countWords = this.database.prepare("SELECT COUNT(*) AS count FROM words");
    this.getMeta = this.database.prepare("SELECT value FROM app_meta WHERE key = ?");
    this.setMeta = this.database.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)");
    this.deleteWords = this.database.prepare("DELETE FROM words");
    this.insertWord = this.database.prepare(`
      INSERT INTO words (id, book, lesson, due_at, data)
      VALUES (@id, @book, @lesson, @due_at, @data)
    `);
    this.readLessonMaterials = this.database.prepare("SELECT data FROM lesson_materials ORDER BY rowid");
    this.deleteLessonMaterials = this.database.prepare("DELETE FROM lesson_materials");
    this.insertLessonMaterial = this.database.prepare(`
      INSERT INTO lesson_materials (id, book, lesson, kind, data)
      VALUES (@id, @book, @lesson, @kind, @data)
    `);
    if (!this.database.prepare("PRAGMA table_info(users)").all().some((column) => column.name === "role")) {
      this.database.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
    }
    this.countUsersRow = this.database.prepare("SELECT COUNT(*) AS count FROM users");
    this.countNonAdminUsersRow = this.database.prepare("SELECT COUNT(*) AS count FROM users WHERE role <> 'admin'");
    this.getUserByUsernameRow = this.database.prepare("SELECT id, username, password_hash, role FROM users WHERE username = ?");
    this.getUserByIdRow = this.database.prepare("SELECT id, username, role FROM users WHERE id = ?");
    this.getUserAuthByIdRow = this.database.prepare("SELECT id, username, password_hash FROM users WHERE id = ?");
    this.insertUser = this.database.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)");
    this.setUserRole = this.database.prepare("UPDATE users SET role = ? WHERE id = ?");
    this.updatePasswordHash = this.database.prepare("UPDATE users SET password_hash = ? WHERE id = ?");
    this.listUsersRow = this.database.prepare("SELECT id, username, role, created_at FROM users ORDER BY created_at");
    this.readAllProgress = this.database.prepare("SELECT user_id, word_id, data FROM user_progress");
    this.insertSession = this.database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)");
    this.getSessionRow = this.database.prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?");
    this.deleteSessionRow = this.database.prepare("DELETE FROM sessions WHERE token_hash = ?");
    this.deleteExpiredSessions = this.database.prepare("DELETE FROM sessions WHERE expires_at < ?");
    this.readProgress = this.database.prepare("SELECT word_id, data FROM user_progress WHERE user_id = ?");
    this.deleteProgressForUser = this.database.prepare("DELETE FROM user_progress WHERE user_id = ?");
    this.insertProgress = this.database.prepare("INSERT INTO user_progress (user_id, word_id, data) VALUES (?, ?, ?)");
    this.deleteOrphanProgress = this.database.prepare("DELETE FROM user_progress WHERE word_id NOT IN (SELECT id FROM words)");
    this.readWordData = this.database.prepare("SELECT id, data FROM words");
    this.replaceWordsTransaction = this.database.transaction((words) => {
      this.deleteWords.run();
      for (const word of words) {
        this.insertWord.run(this.wordRow(word));
      }
      this.deleteOrphanProgress.run();
    });
    this.replaceLibraryTransaction = this.database.transaction((words, materials) => {
      this.deleteWords.run();
      this.deleteLessonMaterials.run();
      for (const word of words) this.insertWord.run(this.wordRow(word));
      for (const material of materials) this.insertLessonMaterial.run({
        id: material.id,
        book: material.book,
        lesson: material.lesson,
        kind: material.kind,
        data: JSON.stringify(material),
      });
      this.deleteOrphanProgress.run();
    });
    this.migrateTransaction = this.database.transaction((words) => {
      const alreadyMigrated = this.getMeta.get("legacy_browser_migration")?.value === "complete";
      if (alreadyMigrated) {
        return { migrated: false, words: this.getWords() };
      }
      if (this.countWords.get().count > 0) {
        this.setMeta.run("legacy_browser_migration", "complete");
        return { migrated: false, words: this.getWords() };
      }
      this.replaceWordsTransaction(words);
      this.setMeta.run("legacy_browser_migration", "complete");
      return { migrated: true, words: this.getWords() };
    });
    this.replaceProgressTransaction = this.database.transaction((userId, words) => {
      this.deleteProgressForUser.run(userId);
      for (const word of words) {
        const progress = extractProgress(word);
        if (progress) this.insertProgress.run(userId, word.id, JSON.stringify(progress));
      }
      this.deleteOrphanProgress.run();
    });
    this.migrateProgressTransaction = this.database.transaction((userId) => {
      for (const { id, data } of this.readWordData.all()) {
        const progress = extractProgress(JSON.parse(data));
        if (progress) this.insertProgress.run(userId, id, JSON.stringify(progress));
      }
    });
    this.updateWordNames = this.database.prepare("UPDATE words SET book = ?, lesson = ?, data = ? WHERE id = ?");
    this.updateMaterialNames = this.database.prepare("UPDATE lesson_materials SET book = ?, lesson = ?, data = ? WHERE id = ?");
    this.normalizeNamesTransaction = this.database.transaction(() => {
      for (const row of this.database.prepare("SELECT id, book, lesson, data FROM words").all()) {
        const book = normalizeBookName(row.book);
        const lesson = normalizeLessonName(row.lesson);
        if (book === row.book && lesson === row.lesson) continue;
        const data = JSON.parse(row.data);
        data.book = book;
        data.lesson = lesson;
        this.updateWordNames.run(book, lesson, JSON.stringify(data), row.id);
      }
      for (const row of this.database.prepare("SELECT id, book, lesson, data FROM lesson_materials").all()) {
        const book = normalizeBookName(row.book);
        const lesson = normalizeLessonName(row.lesson);
        if (book === row.book && lesson === row.lesson) continue;
        const data = JSON.parse(row.data);
        data.book = book;
        data.lesson = lesson;
        this.updateMaterialNames.run(book, lesson, JSON.stringify(data), row.id);
      }
    });
    this.normalizeNamesTransaction();
  }

  getWords() {
    return this.readWords.all().map(({ data }) => JSON.parse(data));
  }

  wordRow(word) {
    return {
      id: word.id,
      book: String(word.book || ""),
      lesson: String(word.lesson || ""),
      due_at: Number.isFinite(word.dueAt) ? word.dueAt : null,
      data: JSON.stringify(word),
    };
  }

  replaceWords(words) {
    this.replaceWordsTransaction(words);
  }

  getLessonMaterials() {
    return this.readLessonMaterials.all().map(({ data }) => JSON.parse(data));
  }

  replaceLibrary(words, materials) {
    this.replaceLibraryTransaction(words, materials);
  }

  migrateLegacyWords(words) {
    return this.migrateTransaction(words);
  }

  countUsers() {
    return this.countUsersRow.get().count;
  }

  countNonAdminUsers() {
    return this.countNonAdminUsersRow.get().count;
  }

  createUser(id, username, passwordHash, role = "user") {
    this.insertUser.run(id, username, passwordHash, role, Date.now());
    return { id, username, role };
  }

  ensureAdminUser(id, passwordHash) {
    const existing = this.getUserByUsernameRow.get("admin");
    if (existing) {
      if (existing.role !== "admin") this.setUserRole.run("admin", existing.id);
      return { id: existing.id, username: existing.username, role: "admin" };
    }
    this.insertUser.run(id, "admin", passwordHash, "admin", Date.now());
    return { id, username: "admin", role: "admin" };
  }

  getUserAuthById(id) {
    return this.getUserAuthByIdRow.get(id) || null;
  }

  updatePassword(userId, passwordHash) {
    this.updatePasswordHash.run(passwordHash, userId);
  }

  listUsersWithStats() {
    const users = this.listUsersRow.all();
    const stats = new Map(users.map((user) => [user.id, { learned: 0, reviews: 0, mistakes: 0, weak: 0, due: 0 }]));
    const now = Date.now();
    for (const row of this.readAllProgress.all()) {
      const entry = stats.get(row.user_id);
      if (!entry) continue;
      const progress = JSON.parse(row.data);
      entry.learned += 1;
      entry.reviews += Number(progress.reviewCount) || 0;
      entry.mistakes += Number(progress.mistakeCount) || 0;
      if (progress.needsPractice) entry.weak += 1;
      if (Number.isFinite(progress.dueAt) && progress.dueAt <= now) entry.due += 1;
    }
    return users.map((user) => ({
      id: user.id,
      username: user.username,
      role: user.role,
      createdAt: user.created_at,
      ...stats.get(user.id),
    }));
  }

  getUserProgressDetail(userId) {
    const progress = new Map(this.readProgress.all(userId).map((row) => [row.word_id, JSON.parse(row.data)]));
    const detail = [];
    for (const { id, data } of this.readWordData.all()) {
      const wordProgress = progress.get(id);
      if (!wordProgress) continue;
      const content = JSON.parse(data);
      detail.push({
        id,
        word: content.word,
        reading: content.reading ?? "",
        meaning: content.meaning ?? "",
        book: content.book ?? "",
        lesson: content.lesson ?? "",
        ...wordProgress,
      });
    }
    detail.sort((a, b) => (Number(b.needsPractice) || 0) - (Number(a.needsPractice) || 0)
      || (Number(b.mistakeCount) || 0) - (Number(a.mistakeCount) || 0));
    return detail;
  }

  getUserByUsername(username) {
    return this.getUserByUsernameRow.get(username) || null;
  }

  getUserById(id) {
    return this.getUserByIdRow.get(id) || null;
  }

  createSession(tokenHash, userId, expiresAt) {
    this.deleteExpiredSessions.run(Date.now());
    this.insertSession.run(tokenHash, userId, expiresAt);
  }

  getSessionUser(tokenHash) {
    const row = this.getSessionRow.get(tokenHash);
    if (!row || row.expires_at < Date.now()) return null;
    return row.user_id;
  }

  deleteSession(tokenHash) {
    this.deleteSessionRow.run(tokenHash);
  }

  getWordsWithProgress(userId) {
    const progress = new Map(
      this.readProgress.all(userId).map((row) => [row.word_id, JSON.parse(row.data)]),
    );
    return this.readWordData.all().map(({ id, data }) => {
      const content = JSON.parse(data);
      for (const field of PROGRESS_FIELDS) delete content[field];
      return { ...content, ...(progress.get(id) || {}) };
    });
  }

  replaceProgress(userId, words) {
    this.replaceProgressTransaction(userId, words);
  }

  migrateProgressToUser(userId) {
    this.migrateProgressTransaction(userId);
  }

  getAppSetting(key) {
    return this.getMeta.get(key)?.value ?? null;
  }

  setAppSetting(key, value) {
    this.setMeta.run(key, value);
  }

  close() {
    this.database.close();
  }
}

export function validateVocabulary(words) {
  if (!Array.isArray(words)) throw new Error("词库数据格式无效");
  if (words.length > 100_000) throw new Error("词库词条数量超过限制");
  const ids = new Set();
  for (const word of words) {
    if (!word || typeof word !== "object" || Array.isArray(word)
      || typeof word.id !== "string" || !word.id.trim()
      || typeof word.word !== "string" || !word.word.trim()) {
      throw new Error("每个词条都必须包含有效的 ID 和日语单词");
    }
    if (ids.has(word.id)) throw new Error("词库中存在重复的词条 ID");
    ids.add(word.id);
    word.book = normalizeBookName(word.book);
    word.lesson = normalizeLessonName(word.lesson);
  }
  return words;
}

export function validateLessonMaterials(materials) {
  if (!Array.isArray(materials)) throw new Error("课程资料数据格式无效");
  if (materials.length > 100_000) throw new Error("课程资料数量超过限制");
  const ids = new Set();
  return materials.map((material) => {
    if (!material || typeof material !== "object" || Array.isArray(material)
      || typeof material.id !== "string" || !material.id.trim()
      || typeof material.book !== "string" || !material.book.trim()
      || typeof material.lesson !== "string" || !material.lesson.trim()
      || !["example", "grammar"].includes(material.kind)) {
      throw new Error("每项课程资料都必须包含有效的 ID、书籍、课程和资料类型");
    }
    const id = material.id.trim();
    if (ids.has(id)) throw new Error("课程资料中存在重复的 ID");
    ids.add(id);
    const common = {
      id,
      book: normalizeBookName(material.book).slice(0, 100),
      lesson: normalizeLessonName(material.lesson).slice(0, 40),
      kind: material.kind,
      page: Number.isInteger(material.page) && material.page > 0 ? material.page : null,
    };
    if (material.kind === "example") {
      const japanese = typeof material.japanese === "string" ? material.japanese.trim().slice(0, 500) : "";
      const meaning = typeof material.meaning === "string" ? material.meaning.trim().slice(0, 500) : "";
      if (!japanese || !meaning) throw new Error("例句必须包含日语原句和中文释义");
      return { ...common, japanese, reading: String(material.reading || "").trim().slice(0, 200), meaning };
    }
    const pattern = typeof material.pattern === "string" ? material.pattern.trim().slice(0, 120) : "";
    const meaning = typeof material.meaning === "string" ? material.meaning.trim().slice(0, 500) : "";
    if (!pattern || !meaning) throw new Error("语法点必须包含语法形式和中文说明");
    return {
      ...common,
      pattern,
      meaning,
      formation: typeof material.formation === "string" ? material.formation.trim().slice(0, 300) : "",
      explanation: typeof material.explanation === "string" ? material.explanation.trim().slice(0, 1500) : "",
    };
  });
}
