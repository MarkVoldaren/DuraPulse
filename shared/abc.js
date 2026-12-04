// Calculation rules ported from JITFormat; keep parity tests when changing.
                                                       
                                              

                                 
                   
                                  
                               
                             
                 
                     
  

                                
               
                     
                          
                           
                               
                       
                      
                      
                          
                      
                      
  

export function classifyAbc(cumulativeShare        )                          {
  if (cumulativeShare <= 80) {
    return "A";
  }

  if (cumulativeShare <= 95) {
    return "B";
  }

  return "C";
}

export function getWeeksOfCoverageTarget(abcClass          ) {
  switch (abcClass) {
    case "A":
      return {
        reorderWeeks: 8,
        safetyWeeks: 3,
      };
    case "B":
      return {
        reorderWeeks: 12,
        safetyWeeks: 6,
      };
    case "C":
      return {
        reorderWeeks: 26,
        safetyWeeks: 12,
      };
    case "C0":
      return {
        reorderWeeks: 0,
        safetyWeeks: 0,
      };
  }
}

export function getAnalysisUnitCost(row                   , costBasis              ) {
  if (costBasis === "stackCost") {
    return row.stackCostPerUnit ?? 0;
  }

  return row.unitCost;
}

export function getAnalysisCost12Months(row                   , costBasis              ) {
  return row.shippedTotal12Months * getAnalysisUnitCost(row, costBasis);
}

export function applyAbcCostBasis                             (
  rows     ,
  costBasis              ,
)                              {
  const sortByAnalysisCost = (left   , right   ) => {
    const rightCost = getAnalysisCost12Months(right, costBasis);
    const leftCost = getAnalysisCost12Months(left, costBasis);

    if (rightCost !== leftCost) {
      return rightCost - leftCost;
    }

    if (right.shippedTotal12Months !== left.shippedTotal12Months) {
      return right.shippedTotal12Months - left.shippedTotal12Months;
    }

    return 0;
  };

  const rankedRows = rows
    .filter((row) => row.orderCount12Months >= 4)
    .sort(sortByAnalysisCost);
  const c0Rows = rows
    .filter((row) => row.orderCount12Months < 4)
    .sort(sortByAnalysisCost);
  const sortedRows = [...rankedRows, ...c0Rows];

  const totalAnalysisCost12Months = rankedRows.reduce(
    (sum, row) => sum + getAnalysisCost12Months(row, costBasis),
    0,
  );
  let runningAnalysisCost12Months = 0;

  return sortedRows.map((row, index) => {
    const analysisUnitCost = getAnalysisUnitCost(row, costBasis);
    const analysisCost12Months = getAnalysisCost12Months(row, costBasis);
    const isC0 = row.orderCount12Months < 4;

    if (!isC0) {
      runningAnalysisCost12Months += analysisCost12Months;
    }

    const cumulativeShare =
      totalAnalysisCost12Months > 0
        ? isC0
          ? 100
          : (runningAnalysisCost12Months / totalAnalysisCost12Months) * 100
        : 0;
    const abcClass           = isC0 ? "C0" : classifyAbc(cumulativeShare);
    const { reorderWeeks, safetyWeeks } = getWeeksOfCoverageTarget(abcClass);
    const reorderPoint = (row.shippedTotal12Months / 52) * reorderWeeks;
    const safetyStock = (row.shippedTotal12Months / 52) * safetyWeeks;
    const targetStock = reorderPoint + safetyStock;
    const availableSupply = row.onHand - row.openOrders;
    const shortageQty = isC0 ? 0 : Math.max(safetyStock - availableSupply, 0);
    const coveragePct = targetStock > 0 ? (availableSupply / targetStock) * 100 : 0;

    return {
      ...row,
      rank: index + 1,
      abcClass,
      cumulativeShare,
      analysisUnitCost,
      analysisCost12Months,
      reorderPoint,
      safetyStock,
      targetStock,
      availableSupply,
      shortageQty,
      coveragePct,
    };
  });
}
