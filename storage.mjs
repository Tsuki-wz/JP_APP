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
    this.replaceWordsTransaction = this.database.transaction((words) => {
      this.deleteWords.run();
      for (const word of words) {
        this.insertWord.run({
          id: word.id,
          book: String(word.book || ""),
          lesson: String(word.lesson || ""),
          due_at: Number.isFinite(word.dueAt) ? word.dueAt : null,
          data: JSON.stringify(word),
        });
      }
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

  replaceWords(words) {
    this.replaceWordsTransaction(words);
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
