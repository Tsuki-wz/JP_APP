const dayMilliseconds = 24 * 60 * 60 * 1000;

export function dueWords(words, now = Date.now()) {
  return words
    .filter((word) => !word.dueAt || word.dueAt <= now)
    .sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0));
}

export function normalizeKana(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[\u30a1-\u30f6\u30fd\u30fe]/g, (character) => String.fromCharCode(character.charCodeAt(0) - 0x60))
    .normalize("NFC");
}

export function normalizeJapaneseWord(value) {
  return normalizeKana(value).toLowerCase();
}

export function matchesStudyAnswer(mode, answer, expected) {
  const normalize = mode === "kanji_to_kana" ? normalizeKana : normalizeJapaneseWord;
  const normalizedAnswer = normalize(answer);
  const acceptedAnswers = Array.isArray(expected) ? expected : [expected];
  return Boolean(normalizedAnswer) && acceptedAnswers.some((candidate) => normalize(candidate) === normalizedAnswer);
}

export function nextIntervalDays(word, rating) {
  const previous = Number.isFinite(word.intervalDays) ? Math.max(0, word.intervalDays) : 0;
  if (rating === "again") return 1;
  if (rating === "hard") return Math.min(365, Math.max(2, Math.ceil(previous * 1.3)));
  if (rating === "good") return Math.min(365, Math.max(4, Math.ceil(previous * 2.5)));
  if (rating === "easy") return Math.min(365, Math.max(6, Math.ceil(previous * 3.2)));
  throw new RangeError(`Unknown review rating: ${rating}`);
}

export function scheduleReview(word, rating, now = Date.now()) {
  const intervalDays = nextIntervalDays(word, rating);
  const previousStreak = Number.isInteger(word.consecutiveCorrect) ? word.consecutiveCorrect : 0;
  const previousReviews = Number.isInteger(word.reviewCount) ? word.reviewCount : 0;
  const previousMistakes = Number.isInteger(word.mistakeCount) ? word.mistakeCount : 0;
  return {
    intervalDays,
    dueAt: now + intervalDays * dayMilliseconds,
    lastReviewedAt: now,
    lastRating: rating,
    reviewCount: previousReviews + 1,
    mistakeCount: previousMistakes + (rating === "again" ? 1 : 0),
    needsPractice: rating === "again" || (rating === "hard" && Boolean(word.needsPractice)),
    consecutiveCorrect: rating === "again" ? 0 : previousStreak + 1,
    revealed: false,
  };
}
