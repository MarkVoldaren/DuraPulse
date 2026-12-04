// Calculation rules ported from JITFormat; keep parity tests when changing.
                                                                        

export function isAbcQueueInjectionEligible(
  row   
                     
                     
                            
                    
                         
                        
   ,
  mode                        = "reorderPoint",
) {
  if (row.isHeld || row.abcClass === "C0") {
    return false;
  }

  const threshold = mode === "belowSafetyStock" ? row.safetyStock : row.reorderPoint;
  return row.availableSupply + row.onOrder < threshold;
}
