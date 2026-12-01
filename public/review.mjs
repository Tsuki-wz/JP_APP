const dayMilliseconds = 24 * 60 * 60 * 1000;

export function nextIntervalDays(word, rating) {
  const previous = Number.isFinite(word.intervalDays) ? Math.max(0, word.intervalDays) : 0;
  if (rating === "again") return 1;
  if (rating === "hard") return Math.min(365, Math.max(2, Math.ceil(previous * 1.3)));
  if (rating === "good") return Math.min(365, Math.max(4, Math.ceil(previous * 2.5)));
  throw new RangeError(`Unknown review rating: ${rating}`);
}

export function scheduleReview(word, rating, now = Date.now()) {
  const intervalDays = nextIntervalDays(word, rating);
  const previousStreak = Number.isInteger(word.consecutiveCorrect) ? word.consecutiveCorrect : 0;
  return {
    intervalDays,
    dueAt: now + intervalDays * dayMilliseconds,
    lastReviewedAt: now,
    consecutiveCorrect: rating === "again" ? 0 : previousStreak + (rating === "good" ? 1 : 0),
    revealed: false,
  };
}
