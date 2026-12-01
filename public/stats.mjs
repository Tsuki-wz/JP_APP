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
