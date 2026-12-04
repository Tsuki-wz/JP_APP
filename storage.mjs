import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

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
    this.replaceWordsTransaction = this.database.transaction((words) => {
      this.deleteWords.run();
      for (const word of words) {
        this.insertWord.run(this.wordRow(word));
      }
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
      book: material.book.trim().slice(0, 100),
      lesson: material.lesson.trim().slice(0, 40),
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
