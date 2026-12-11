export const classes = ['A', 'B', 'C'];

export function stockHealth(rows) {
  const byClass = Object.fromEntries(classes.map(key => [key, { atSafety: 0, below: 0, unavailable: 0 }]));
  const exceptions = [];
  let belowSafetyWithoutWip = 0;
  let belowReorderWithoutWip = 0;
  for (const row of rows) {
    const group = byClass[row.abcClass];
    const withoutWip = row.onOrder !== null && row.onOrder <= 0;
    if (withoutWip && row.onHand !== null && row.reorderPoint !== null && row.onHand < row.reorderPoint) {
      belowReorderWithoutWip++;
    }
    if (row.onHand === null || row.safetyStock === null) {
      group.unavailable++;
    } else if (row.onHand < row.safetyStock) {
      group.below++;
      if (withoutWip) belowSafetyWithoutWip++;
      exceptions.push({ ...row, shortfall: row.safetyStock - row.onHand });
    } else {
      group.atSafety++;
    }
  }
  exceptions.sort((a, b) => a.abcClass.localeCompare(b.abcClass) ||
    b.shortfall - a.shortfall || a.partNumber.localeCompare(b.partNumber));
  const atSafety = Object.values(byClass).reduce((sum, group) => sum + group.atSafety, 0);
  return { byClass, exceptions, belowSafetyWithoutWip, belowReorderWithoutWip, atSafety };
}
