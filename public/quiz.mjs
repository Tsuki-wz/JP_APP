import { matchesStudyAnswer } from "./review.mjs";

function normalizeMeaning(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\s，、。！？,.!?;；:：]/g, "");
}

export function matchesQuizAnswer(word, answer, direction) {
  if (!word || typeof answer !== "string" || !answer.trim()) return false;
  if (direction === "cn_to_jp") {
    return matchesStudyAnswer("meaning_to_word", answer, [
      word.word,
      ...(Array.isArray(word.acceptedAnswers) ? word.acceptedAnswers : []),
    ]);
  }
  if (direction !== "jp_to_cn") return false;
  const expectedMeanings = String(word.meaning || "")
    .split(/[、，,／/;；|]/)
    .map(normalizeMeaning)
    .filter(Boolean);
  return expectedMeanings.includes(normalizeMeaning(answer));
}
