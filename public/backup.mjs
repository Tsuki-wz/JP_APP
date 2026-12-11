import { bookName } from "./library.mjs";
import { normalizeJapaneseWord, normalizeKana } from "./review.mjs";

function lessonName(word) {
  return String(word.lesson || "未分類").trim() || "未分類";
}

function vocabularyBaseKey(word) {
  return JSON.stringify([
    bookName(word),
    lessonName(word),
    normalizeJapaneseWord(word.word),
  ]);
}

function reading(word) {
  return normalizeKana(word.reading || "");
}

export function createVocabularyDuplicateIndex(words) {
  const index = new Map();
  words.forEach((word, wordIndex) => {
    const key = vocabularyBaseKey(word);
    const entries = index.get(key) || [];
    entries.push(wordIndex);
    index.set(key, entries);
  });
  return index;
}

export function findVocabularyDuplicate(index, words, item) {
  const candidates = (index.get(vocabularyBaseKey(item)) || [])
    .map((wordIndex) => ({ word: words[wordIndex], wordIndex }));
  const itemReading = reading(item);
  const matchingReadings = new Set(candidates.map(({ word }) => reading(word)).filter(Boolean));
  const exactMatches = candidates.filter(({ word }) => reading(word) === itemReading);
  if (itemReading && exactMatches.length) return exactMatches[0].wordIndex;
  if (itemReading && (matchingReadings.size > 1 || (matchingReadings.size === 1 && !matchingReadings.has(itemReading)))) return -1;
  if (!itemReading && matchingReadings.size > 1) return exactMatches[0]?.wordIndex ?? -1;
  const compatible = candidates.filter(({ word }) => !reading(word) || !itemReading);
  return compatible[0]?.wordIndex ?? -1;
}

export function enrichVocabularyWord(existing, incoming) {
  const enriched = { ...existing };
  for (const field of ["reading", "meaning", "partOfSpeech", "example", "exampleMeaning", "mnemonic"]) {
    if (!String(enriched[field] || "").trim() && String(incoming[field] || "").trim()) {
      enriched[field] = incoming[field];
    }
  }
  return enriched;
}

export function addVocabularyDuplicateEntry(index, word, wordIndex) {
  const key = vocabularyBaseKey(word);
  const entries = index.get(key) || [];
  entries.push(wordIndex);
  index.set(key, entries);
}

export function mergeVocabulary(currentWords, backupWords, createId = () => crypto.randomUUID()) {
  if (!Array.isArray(backupWords)) throw new Error("备份文件中没有有效的词条列表。");
  if (backupWords.length > 100_000) throw new Error("备份词条数量超过限制。");

  const words = [...currentWords];
  const ids = new Set(words.map((word) => word.id));
  const entries = createVocabularyDuplicateIndex(words);
  let added = 0;
  let skipped = 0;

  for (const item of backupWords) {
    if (!item || typeof item !== "object" || Array.isArray(item)
      || typeof item.word !== "string" || !item.word.trim()) {
      throw new Error("备份中存在缺少日语单词的无效词条。");
    }

    const duplicateIndex = findVocabularyDuplicate(entries, words, item);
    if (duplicateIndex >= 0) {
      words[duplicateIndex] = enrichVocabularyWord(words[duplicateIndex], item);
      skipped += 1;
      continue;
    }

    let id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || ids.has(id)) id = createId();
    while (!id || ids.has(id)) id = createId();

    const word = { ...item, id };
    words.push(word);
    ids.add(id);
    addVocabularyDuplicateEntry(entries, word, words.length - 1);
    added += 1;
  }

  return { words, added, skipped };
}

function materialKey(material) {
  const content = material.kind === "example"
    ? material.japanese
    : material.pattern;
  return JSON.stringify([
    material.kind,
    String(material.book || "").trim(),
    String(material.lesson || "").trim(),
    String(content || "").trim().toLocaleLowerCase(),
    String(material.meaning || "").trim(),
  ]);
}

export function mergeLessonMaterials(currentMaterials, backupMaterials, createId = () => crypto.randomUUID()) {
  if (!Array.isArray(backupMaterials)) throw new Error("备份文件中的课程资料格式无效。");
  if (backupMaterials.length > 100_000) throw new Error("备份课程资料数量超过限制。");

  const lessonMaterials = [...currentMaterials];
  const ids = new Set(lessonMaterials.map((material) => material.id));
  const entries = new Set(lessonMaterials.map(materialKey));
  let added = 0;
  let skipped = 0;

  for (const item of backupMaterials) {
    if (!item || typeof item !== "object" || Array.isArray(item)
      || !["example", "grammar"].includes(item.kind)
      || typeof item.book !== "string" || !item.book.trim()
      || typeof item.lesson !== "string" || !item.lesson.trim()
      || (item.kind === "example" && (!item.japanese?.trim?.() || !item.meaning?.trim?.()))
      || (item.kind === "grammar" && (!item.pattern?.trim?.() || !item.meaning?.trim?.()))) {
      throw new Error("备份中存在无效的例句或语法资料。");
    }

    const key = materialKey(item);
    if (entries.has(key)) {
      skipped += 1;
      continue;
    }

    let id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || ids.has(id)) id = createId();
    while (!id || ids.has(id)) id = createId();

    lessonMaterials.push({ ...item, id });
    ids.add(id);
    entries.add(key);
    added += 1;
  }

  return { lessonMaterials, added, skipped };
}
