export function dailyStudyStats(words, now = Date.now()) {
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const startOfTomorrow = new Date(startOfDay);
  startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);
  const start = startOfDay.getTime();
  const end = startOfTomorrow.getTime();
  const reviewedToday = words.filter((word) => {
    const lastReviewedAt = Number(word.lastReviewedAt);
    return Number.isFinite(lastReviewedAt) && lastReviewedAt >= start && lastReviewedAt < end;
  }).length;
  return { reviewedToday };
}

export function vocabularyProgress(words) {
  const reviewed = words.filter((word) => Number(word.reviewCount) > 0).length;
  const total = words.length;
  return {
    total,
    reviewed,
    percentage: total === 0 ? 0 : Math.round((reviewed / total) * 100),
  };
}

export function writingAnswerAccuracy(words) {
  let attempted = 0;
  let correct = 0;
  for (const word of words) {
    const stats = word.writingAnswerStats || {};
    const wordAttempts = Number.isFinite(stats.attempts) ? Math.max(0, Math.floor(stats.attempts)) : 0;
    const wordCorrect = Number.isFinite(stats.correct) ? Math.max(0, Math.min(wordAttempts, Math.floor(stats.correct))) : 0;
    attempted += wordAttempts;
    correct += wordCorrect;
  }
  return {
    attempted,
    correct,
    percentage: attempted === 0 ? 0 : Math.round((correct / attempted) * 100),
  };
}

export function recordWritingAnswer(word, isCorrect) {
  const stats = word.writingAnswerStats || {};
  const attempts = Number.isInteger(stats.attempts) ? Math.max(0, stats.attempts) : 0;
  const correct = Number.isInteger(stats.correct) ? Math.max(0, Math.min(attempts, stats.correct)) : 0;
  return {
    ...word,
    needsPractice: word.needsPractice === true || !isCorrect,
    writingAnswerStats: {
      attempts: attempts + 1,
      correct: correct + (isCorrect ? 1 : 0),
    },
  };
}

export function weakVocabularyCount(words) {
  return words.filter((word) => word.needsPractice === true).length;
}
