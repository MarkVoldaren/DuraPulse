// Calculation rules ported from JITFormat; keep parity tests when changing.

                                                      

                                          
                            
                         
                  
  

                         
                     
                     
                      
                       
                   
  

                                
                         
                            
                         
  

const GENERATED_BLOCK =
  /\bCLASS\s*(C0|A|B|C)\s+SAFETY\s*([+-]?\d+(?:,\d{3})*(?:\.\d+)?)\s+REORDER\s*([+-]?\d+(?:,\d{3})*(?:\.\d+)?)(?=\s|$)/i;
// Find complete tag blocks anywhere, including old blocks before note text
// and blocks with malformed or missing values.
const TAG_SEQUENCE =
  /\bCLASS\s*\S*?\s+SAFETY\s*\S*?\s+REORDER[^\S\r\n]*\S*/gi;

// Remove classification tags wherever they occur without touching ordinary notes.
function removeArtMemoClass(currentMemo               ) {
  return removeArtMemoBlocks(currentMemo)
    .replace(/\bCLASS\s*(?:C0|A|B|C)\b\s*/gi, "")
    .trim();
}

function hasArtMemoClass(currentMemo               ) {
  return /\bCLASS\s*(?:C0|A|B|C)\b/i.test(currentMemo ?? "");
}

export function runningAbcArtMemoNeedsUpdate(currentMemo               , row                  ) {
  if (row.isHeld) return hasArtMemoClass(currentMemo);

  const match = currentMemo?.match(GENERATED_BLOCK);
  if (!match) return true;
  if (Array.from((currentMemo ?? "").matchAll(TAG_SEQUENCE)).length !== 1) return true;

  return (
    match[1].toUpperCase() !== row.abcClass ||
    Number(match[2].replace(/,/g, "")) !== Math.round(row.safetyStock) ||
    Number(match[3].replace(/,/g, "")) !== Math.round(row.reorderPoint)
  );
}

function normalizePartNumber(value        ) {
  return value.trim().toUpperCase();
}

function formatWholeNumber(value        ) {
  return String(Math.round(value));
}

function removeArtMemoBlocks(currentMemo               ) {
  const memo = currentMemo ?? "";
  let removedLeadingBlock = false;
  let notes = memo.replace(TAG_SEQUENCE, (block        , offset        ) => {
    if (memo.slice(0, offset).trim() === "") removedLeadingBlock = true;
    return "";
  }).trim();
  // A separator after a removed leading block belongs to that block, not
  // the note. In particular, a leftover '-' makes Excel parse CSV as a formula.
  if (removedLeadingBlock) notes = notes.replace(/^(?:[-–—|;:]\s*)+/, "");
  return notes;
}

export function buildRunningAbcArtMemo(
  currentMemo               ,
  abcClass          ,
  safetyStock        ,
  reorderPoint        ,
) {
  const notes = removeArtMemoBlocks(currentMemo);
  const suffix = `CLASS${abcClass} SAFETY${formatWholeNumber(safetyStock)} REORDER${formatWholeNumber(reorderPoint)}`;

  return notes ? `${notes} ${suffix}` : suffix;
}

export function selectRunningAbcArtMemoExportRows(
  lockedRows                    ,
  partsRows                           ,
  scope                     = "full",
)                               {
  const lockedByPart = new Map(lockedRows.map((row) => [normalizePartNumber(row.partNumber), row]));
  const seen = new Set        ();
  const result                               = [];

  for (const part of partsRows) {
    const key = part.upcCode ? normalizePartNumber(part.upcCode) : null;
    if (key) seen.add(key);
    const row = key ? lockedByPart.get(key) : undefined;
    // C0 remains excluded from both exports by request.
    if (row?.abcClass === "C0") continue;
    const removeBlock = !row || row.isHeld;
    if (removeBlock ? !hasArtMemoClass(part.artMemo) :
      scope === "incorrect" && !runningAbcArtMemoNeedsUpdate(part.artMemo, row)) continue;
    result.push({
      internalId: part.internalId,
      upcCode: part.upcCode,
      artMemo: removeBlock ? removeArtMemoClass(part.artMemo) :
        buildRunningAbcArtMemo(part.artMemo, row.abcClass, row.safetyStock, row.reorderPoint),
    });
  }

  for (const row of lockedRows) {
    if (seen.has(normalizePartNumber(row.partNumber)) || row.abcClass === "C0" || row.isHeld) continue;
    result.push({ internalId: null, upcCode: null,
      artMemo: buildRunningAbcArtMemo(null, row.abcClass, row.safetyStock, row.reorderPoint) });
  }
  return result;
}

function escapeCsv(value        ) {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }

  return value;
}

export function buildRunningAbcArtMemoCsv(rows                              ) {
  const headers = ["Internal ID", "UPC Code", "ARTMEMO"];
  const lines = rows.map((row) =>
    [row.internalId ?? "", row.upcCode ?? "", row.artMemo].map(escapeCsv).join(","),
  );

  return [headers.join(","), ...lines].join("\n");
}
