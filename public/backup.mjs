import { bookName } from "./library.mjs";

function lessonName(word) {
  return String(word.lesson || "未分类").trim() || "未分类";
}

function duplicateKey(word) {
  return JSON.stringify([
    bookName(word),
    lessonName(word),
    String(word.word || "").trim().toLocaleLowerCase(),
    String(word.reading || "").trim(),
  ]);
}

export function mergeVocabulary(currentWords, backupWords, createId = () => crypto.randomUUID()) {
  if (!Array.isArray(backupWords)) throw new Error("备份文件中没有有效的词条列表。");
  if (backupWords.length > 100_000) throw new Error("备份词条数量超过限制。");

  const words = [...currentWords];
  const ids = new Set(words.map((word) => word.id));
  const entries = new Set(words.map(duplicateKey));
  let added = 0;
  let skipped = 0;

  for (const item of backupWords) {
    if (!item || typeof item !== "object" || Array.isArray(item)
      || typeof item.word !== "string" || !item.word.trim()) {
      throw new Error("备份中存在缺少日语单词的无效词条。");
    }

    const key = duplicateKey(item);
    if (entries.has(key)) {
      skipped += 1;
      continue;
    }

    let id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || ids.has(id)) id = createId();
    while (!id || ids.has(id)) id = createId();

    const word = { ...item, id };
    words.push(word);
    ids.add(id);
    entries.add(key);
    added += 1;
  }

  return { words, added, skipped };
}
