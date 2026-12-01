export function selectedPages(rangeText, pageCount) {
  const value = rangeText.trim();
  if (!value) {
    return Array.from({ length: pageCount }, (_, index) => index + 1);
  }
  const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(value);
  if (!match) throw new Error("页码范围格式请使用 12-18，或单页页码 12。");
  const first = Number(match[1]);
  const last = Number(match[2] || match[1]);
  if (first < 1 || last < first || last > pageCount) {
    throw new Error(`页码范围无效；本 PDF 共 ${pageCount} 页。`);
  }
  if (last - first + 1 > 20) {
    throw new Error("每次最多处理 20 页，建议按一课分批导入。");
  }
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
}
