import type { Submission } from '@hongbi/schema';

export function scoreDistribution(doneSubs: readonly Submission[], clearCount: number, mastery: ReadonlyMap<string, number>) {
  const scored = doneSubs.filter(
    (s): s is Submission & { totalScore: number; maxScore: number } =>
      s.totalScore !== null && s.maxScore !== null && s.maxScore > 0,
  );
  const byMastery =
    scored.length === 0 || (scored.length * 2 < doneSubs.length && mastery.size > scored.length);
  const refMax = byMastery ? 100 : Math.max(...scored.map(s => s.maxScore));
  const uniformMax = scored.every(s => Math.abs(s.maxScore - refMax) < 0.01);
  const points = byMastery ? doneSubs.flatMap(sub => {
    const rate = mastery.get(sub.id);
    if (rate == null) return [];
    return [{ sub, scaled: rate * 100, pct: rate * 100, needsReview: sub.needsReviewCount > 0 }];
  }) : scored.map(sub => ({
    sub, scaled: uniformMax ? sub.totalScore : (sub.totalScore / sub.maxScore) * refMax,
    pct: (sub.totalScore / sub.maxScore) * 100, needsReview: sub.needsReviewCount > 0,
  }));
  if (!points.length) return null;

  const minScaled = Math.min(...points.map((p) => p.scaled));
  const axisMin =
    refMax >= 50 && minScaled >= refMax * 0.4
      ? Math.floor((refMax * 0.4) / 10) * 10
      : 0;
  const axisMax = refMax;
  const rawSpan = Math.max(0.01, axisMax - axisMin);
  const toPct = (val: number) => Math.min(98.2, Math.max(1.8, ((val - axisMin) / rawSpan) * 100));

  // 同分或紧邻分数向上堆叠（取消 row=6 硬截断重叠；超过 12 层自动微距横向错位，且待裁定点置于 z-10 顶层）
  const MAX_STACK_ROWS = 12;
  const sorted = [...points].sort(
    (a, b) => b.scaled - a.scaled || Number(a.needsReview) - Number(b.needsReview),
  );
  const rowPositions: number[][] = [];
  const placedDots = sorted.map((p) => {
    const baseLeftPct = toPct(p.scaled);
    let row = 0;
    while (
      rowPositions[row] &&
      rowPositions[row].some((existing) => Math.abs(existing - baseLeftPct) < 2.8)
    ) {
      row += 1;
    }
    rowPositions[row] = rowPositions[row] ?? [];
    rowPositions[row].push(baseLeftPct);

    const visualRow = row < MAX_STACK_ROWS ? row : 6 + ((row - MAX_STACK_ROWS) % 6);
    const staggerOffsetPct =
      row < MAX_STACK_ROWS ? 0 : (((Math.floor((row - MAX_STACK_ROWS) / 6) % 2 === 0 ? 1 : -1) * (1 + ((row - MAX_STACK_ROWS) % 2))) * 0.85);
    const leftPct = Math.min(98.8, Math.max(1.2, baseLeftPct + staggerOffsetPct));

    return {
      ...p,
      leftPct,
      row: visualRow,
    };
  });

  const maxRow = placedDots.reduce((m, d) => Math.max(m, d.row), 0);
  const canvasHeight = Math.max(68, Math.min(180, (maxRow + 1) * 13 + 22));

  const sortedScores = points.map((p) => p.scaled).sort((a, b) => a - b);
  const mean = sortedScores.reduce((acc, v) => acc + v, 0) / sortedScores.length;
  const mid = Math.floor(sortedScores.length / 2);
  const median =
    sortedScores.length % 2 === 1
      ? sortedScores[mid]
      : (sortedScores[mid - 1] + sortedScores[mid]) / 2;
  const highest = sortedScores[sortedScores.length - 1];
  const passCount = points.filter((p) => p.pct >= 60).length;
  const passRate = Math.round((passCount / points.length) * 100);
  const excelCount = points.filter((p) => p.pct >= 90).length;

  const guideValues = [0.6, 0.7, 0.8, 0.9]
    .map((ratio) => Math.round(refMax * ratio * 100) / 100)
    .filter((v) => v > axisMin && v < axisMax);

  let ticks: number[] = [];
  if (rawSpan >= 20) {
    const candidateSteps = [5, 10, 20, 50, 100, 200];
    for (const step of candidateSteps) {
      const candidate: number[] = [];
      for (let v = axisMin; v < axisMax - 0.001; v += step) {
        candidate.push(Math.round(v * 100) / 100);
      }
      if (candidate.length > 0 && axisMax - candidate[candidate.length - 1] < step * 0.45) {
        candidate[candidate.length - 1] = Math.round(axisMax * 100) / 100;
      } else {
        candidate.push(Math.round(axisMax * 100) / 100);
      }
      if (candidate.length <= 10) {
        ticks = candidate;
        break;
      }
    }
    if (ticks.length === 0) {
      ticks = [axisMin, Math.round(((axisMin + axisMax) / 2) * 10) / 10, axisMax];
    }
  } else {
    const tickIntervals =
      refMax < 2 ? 2 : Math.min(5, Math.max(2, Math.round(rawSpan)));
    for (let i = 0; i <= tickIntervals; i += 1) {
      const val = Math.round((axisMin + (rawSpan * i) / tickIntervals) * 100) / 100;
      if (!ticks.includes(val)) ticks.push(val);
    }
  }

  const bands = [
    { label: byMastery ? '<60%' : '待提升', count: points.filter((p) => p.pct < 60).length },
    { label: byMastery ? '60–<70%' : '及格', count: points.filter((p) => p.pct >= 60 && p.pct < 70).length },
    { label: byMastery ? '70–<80%' : '中等', count: points.filter((p) => p.pct >= 70 && p.pct < 80).length },
    { label: byMastery ? '80–<90%' : '良好', count: points.filter((p) => p.pct >= 80 && p.pct < 90).length },
    { label: byMastery ? '≥90%' : '优秀', count: excelCount },
  ];

  const meanPct = toPct(mean);
  const meanLabelPct = Math.min(92, Math.max(8, meanPct));

  return {
    refMax, byMastery,
    placedDots,
    canvasHeight,
    mean,
    meanPct,
    meanLabelPct,
    median,
    highest,
    passRate,
    clearCount,
    doneCount: doneSubs.length,
    guidePcts: guideValues.map((v) => ({ value: v, leftPct: toPct(v) })),
    ticks: ticks.map((v) => ({ value: v, leftPct: toPct(v) })),
    bands,
  };
}
