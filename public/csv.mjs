const headerAliases = {
  book: ["book", "书籍", "教材"],
  lesson: ["lesson", "课次", "课程", "分类"],
  word: ["word", "japanese", "japaneseword", "日语单词", "日文单词", "单词", "日文", "词汇"],
  reading: ["reading", "kana", "pronunciation", "假名", "读音", "读法"],
  meaning: ["meaning", "translation", "definition", "释义", "中文", "中文释义"],
  partOfSpeech: ["partofspeech", "词性"],
  example: ["example", "例句"],
  mnemonic: ["mnemonic", "助记", "个人助记", "记忆提示"],
};

function normalizeHeader(value) {
  return value.trim().toLocaleLowerCase().replace(/[\s_-]/g, "");
}

export function parseCsvRows(text) {
  const source = String(text).replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quoted) {
      if (character !== '"') {
        field += character;
      } else if (source[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = false;
        afterQuote = true;
      }
      continue;
    }

    if (afterQuote && character !== "," && character !== "\r" && character !== "\n" && !/\s/.test(character)) {
      throw new Error("CSV 引号后出现了无效字符，请检查文件格式。");
    }
    if (character === ",") {
      row.push(field);
      field = "";
      afterQuote = false;
    } else if (character === "\r" || character === "\n") {
      if (character === "\r" && source[index + 1] === "\n") index += 1;
      row.push(field);
      if (row.some((cell) => cell.trim())) rows.push(row);
      row = [];
      field = "";
      afterQuote = false;
    } else if (character === '"' && field.length === 0 && !afterQuote) {
      quoted = true;
    } else if (character === '"' && !afterQuote) {
      throw new Error("CSV 中出现了未正确转义的引号，请检查文件格式。");
    } else if (!afterQuote) {
      field += character;
    }
  }

  if (quoted) throw new Error("CSV 中有未闭合的引号，请检查文件格式。");
  if (field.length || row.length) {
    row.push(field);
    if (row.some((cell) => cell.trim())) rows.push(row);
  }
  return rows;
}

export function parseVocabularyCsv(text, defaultBook = "未分类书籍") {
  const rows = parseCsvRows(text);
  if (rows.length < 2) throw new Error("CSV 中没有可导入的词条。");

  const headers = rows[0].map(normalizeHeader);
  const indexes = Object.fromEntries(Object.entries(headerAliases).map(([field, aliases]) => [
    field,
    headers.findIndex((header) => aliases.includes(header)),
  ]));
  if (indexes.word < 0) {
    throw new Error("CSV 首行需要包含“单词”或 “word” 列。");
  }

  return rows.slice(1).flatMap((row) => {
    const value = (field) => indexes[field] < 0 ? "" : String(row[indexes[field]] || "").trim();
    const word = value("word");
    if (!word) return [];
    return [{
      book: value("book") || defaultBook,
      lesson: value("lesson") || "未分類",
      word,
      reading: value("reading"),
      meaning: value("meaning"),
      partOfSpeech: value("partOfSpeech"),
      example: value("example"),
      mnemonic: value("mnemonic"),
    }];
  });
}
