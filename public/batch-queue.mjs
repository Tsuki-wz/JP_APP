export async function runBatchWorkers(batchCount, concurrency, processBatch, isActive = () => true) {
  const results = new Array(batchCount);
  let nextBatchIndex = 0;

  async function worker() {
    while (isActive()) {
      const batchIndex = nextBatchIndex;
      nextBatchIndex += 1;
      if (batchIndex >= batchCount) return;
      try {
        results[batchIndex] = { value: await processBatch(batchIndex) };
      } catch (error) {
        results[batchIndex] = { error };
      }
    }
  }

  const workerCount = Math.min(batchCount, concurrency);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
