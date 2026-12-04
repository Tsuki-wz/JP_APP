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
