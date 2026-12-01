export function bookName(word) {
  return String(word.book || "未分类书籍").trim() || "未分类书籍";
}

export function wordsForBook(words, book) {
  return words.filter((word) => bookName(word) === book);
}
