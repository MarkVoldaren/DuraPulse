import React, { useContext, useEffect, useRef, useState } from 'react';
import { calculateCombo, centralToday, needStatus, numberFields, textFields, validateRoutes } from '../shared/queue.js';

async function api(path, body) {
  const response = await fetch(path, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'The queue request failed.');
  return result;
}
const requestId = () => crypto.randomUUID();
const context = data => ({ sessionId: data?.session?.id ?? null, sessionVersion: data?.session?.version ?? null });
const display = v => v == null || v === '' ? '—' : v;
const metric = v => Number.isFinite(v) ? new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(v) : '—';
const money = v => Number.isFinite(v) ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(v) : '—';
const dateTime = v => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(v));
const ConfirmationContext = React.createContext(null);
function ConfirmationDialog({ confirmation, finish }) {
  const ref = useRef();
  useEffect(() => { ref.current.showModal(); }, []);
  return <dialog ref={ref} className="modal panel" onCancel={e => { e.preventDefault(); finish(false); }} aria-labelledby="confirm-title"><h2 id="confirm-title">Confirm queue action</h2><p>{confirmation.message}</p><div className="toolbar"><button autoFocus onClick={() => finish(false)}>Cancel</button><button onClick={() => finish(true)}>Confirm action</button></div></dialog>;
}

function StockTag({ status, count }) {
  return <span className={`stock-tag stock-tag-${status.toLowerCase()}`} title={status === "SS" ? "Below safety stock" : "Below reorder point"}>{status}{count != null && ` ${count}`}</span>;
}

function PartDetails({ row }) {
  const [note, setNote] = useState('Job Memo');
  const stock = row.lockedStock ?? {};
  const notes = { 'Job Memo': row.jobMemo, 'Art Memo': row.artMemo, Other: [row.quoteMemo, row.notes].filter(Boolean).join('\n') };
  const inventory = [
    ['Reorder Point', row.lockedStock ? stock.reorderPoint : row.abc?.reorderPoint], ['Safety Stock', row.lockedStock ? stock.safetyStock : row.abc?.safetyStock], ['Yearly Plan', stock.yearlyPlanTotal],
    ['On Hand', row.lockedStock ? stock.onHand : row.onHand], ['Open Orders', stock.openOrders], ['Net Available', stock.availableSupply],
    ['WIP', row.lockedStock ? stock.onOrder : row.onOrder], ['Reorder Shortage', stock.reorderShortage], ['Safety Shortage', stock.safetyShortage],
  ];
  return <div className="queue-detail part-detail-grid">
    <section><h3>Identification</h3><dl>{[['Part Number', row.partNumber], ['Revision', row.revision], ['Status', row.stockStatus ? <><StockTag status={row.stockStatus} /> {row.stockStatus === 'SS' ? 'Below Safety Stock' : 'Below Reorder Point'}</> : stock.abcClass ? 'No stock tag' : '—'], ['Material', row.material], ['Construction', row.construction]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{display(value)}</dd></div>)}</dl>
      <details><summary>Source details</summary><p>NetSuite {row.netSuitePart} · Item {row.itemId}</p><p>BOM {display(row.bomName)} · {display(row.revisionName)}</p>{row.warnings?.map(warning => <p key={warning}>{warning}</p>)}</details>
    </section>
    <div className="part-inventory"><section><h3>Injection / Inventory</h3><dl className="part-stock-grid">{inventory.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{metric(value)}</dd></div>)}</dl></section>
      <section><h3>Injection Basis</h3><p>{row.abc?.mode ? 'Reorder point + safety stock shortage' : 'No ABC injection recorded'}</p></section>
    </div>
    <section><h3>Notes</h3><div className="part-note-controls" aria-label="Note type">{Object.keys(notes).map(label => <button key={label} aria-pressed={note === label} onClick={() => setNote(label)}>{label}</button>)}</div><p className="part-note-text">{notes[note] || 'No notes available.'}</p></section>
    <section><h3>Planning</h3><dl><div><dt>First Need</dt><dd>{display(row.firstNeedDate)}</dd></div><div><dt>Plants</dt><dd>{display(row.plants)}</dd></div><div><dt>Unit</dt><dd>{Number.isFinite(row.unit) ? row.unit.toLocaleString('en-US', { maximumFractionDigits: 6 }) : '—'}</dd></div></dl></section>
  </div>;
}

function Pager({ page, pages, total, change }) {
  return <div className="pagination"><span>{total} rows · Page {page} of {pages}</span><button disabled={page <= 1} onClick={() => change(page - 1)}>Previous</button><button disabled={page >= pages} onClick={() => change(page + 1)}>Next</button></div>;
}
function ScheduleLines({ lines }) {
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(lines.length / 50));
  return <><Pager page={page} pages={pages} total={lines.length} change={setPage} /><div className="table-scroll"><table><thead><tr>{['Plant', 'Delivery', 'Ship / first need', 'Demand', 'Covered', 'Uncovered', 'Stock left', 'Date notes'].map(v => <th key={v}>{v}</th>)}</tr></thead><tbody>{lines.slice((page - 1) * 50, page * 50).map((line, i) => <tr key={i}><td>{line.plant}</td><td>{line.deliveryDate}</td><td>{line.shipDate}</td><td>{metric(line.quantity)}</td><td>{metric(line.covered)}</td><td>{metric(line.uncovered)}</td><td>{metric(line.coverageAfter)}</td><td>{line.substituted && <strong>Due today. </strong>}{[...line.reasons, ...line.warnings].join(' ')}</td></tr>)}</tbody></table></div></>;
}
function ScheduleBuild({ data, reload, run, pending, announce, close }) {
  const dialog = useRef(), applyBody = useRef(null);
  const [mode, setMode] = useState('append'), [preview, setPreview] = useState(null), [page, setPage] = useState(1), [issuePage, setIssuePage] = useState(1), [expanded, setExpanded] = useState(null);
  const [error, setError] = useState('');
  const buildRun = action => run(async () => { setError(''); try { await action(); } catch (e) { setError(e.message); throw e; } });
  useEffect(() => { dialog.current.showModal(); }, []);
  async function calculate() {
    setPreview(null); setPage(1); setIssuePage(1); setExpanded(null);
    await buildRun(async () => { const result = await api('/api/production-queue/schedule/preview', { ...context(data), mode }); applyBody.current = { ...context(data), mode, token: result.token, requestId: requestId() }; setPreview(result); });
  }
  return <dialog ref={dialog} className="modal panel schedule-build" onCancel={e => { if (pending) e.preventDefault(); else close(); }} aria-labelledby="schedule-title">
    <div className="toolbar"><h2 id="schedule-title">Build Queue from Schedule</h2><button disabled={pending} onClick={close}>Close schedule build</button></div>
    <p className="help">Toro delivery dates become plant ship dates. One On Hand + On Order balance covers all plants for each part. Parts first needed in fewer than 28 calendar days receive four months of uncovered demand from today.</p>
    <div className="toolbar"><label>Build mode<select disabled={pending} value={mode} onChange={e => { setMode(e.target.value); setPreview(null); }}><option value="append">Append to queue</option><option value="replace">Replace queue</option></select></label><button disabled={pending} onClick={calculate}>{pending ? 'Working…' : 'Preview schedule build'}</button></div>
    <p className={mode === 'replace' ? 'error' : 'help'}>{mode === 'append' ? 'Append adds the full calculated demand every time, including repeated builds from the same forecast. Existing quantities are added together.' : `Replace removes all ${data.rows.length} active queue rows, including manual additions. Export history stays available. An empty result clears the queue.`}</p>
    <p className="help">Dates that cannot be scheduled are treated as due today and reported below. Preview again after source data or the queue changes.</p>
    {error && <p role="alert" className="error">{error}</p>}
    {preview && <><p>Calculation: {preview.calculationDate} · Demand window: {preview.calculationDate} through {preview.endDate} (end excluded) · First need before {preview.cutoffDate}</p>
      <p className="help">Forecast imported: {dateTime(preview.forecastImportedAt)} · Inventory imported: {preview.inventoryImportedAt ? dateTime(preview.inventoryImportedAt) : 'Not recorded'}</p>
      <div role="status" className="message">{preview.summary.parts} parts · {metric(preview.summary.quantity)} quantity to {mode} · {preview.summary.skipped} skipped parts · {preview.summary.substitutedDates} dates treated as today</div>
      <Pager page={page} pages={Math.max(1, Math.ceil(preview.rows.length / 50))} total={preview.rows.length} change={setPage} />
      <div className="table-scroll"><table><thead><tr>{['Part / Rev', 'On Hand', 'On Order', 'First need', 'Uncovered qty', 'Route', 'Result / coverage'].map(v => <th key={v}>{v}</th>)}</tr></thead><tbody>{preview.rows.slice((page - 1) * 50, page * 50).map(row => <React.Fragment key={row.itemId}><tr><td>{row.partNumber} · {display(row.revision)}</td><td>{metric(row.onHand)}</td><td>{metric(row.onOrder)}</td><td>{display(row.firstNeedDate)}</td><td>{metric(row.quantity)}</td><td>{row.routeName}</td><td>{row.eligible ? 'Will add' : row.quantity ? 'First need outside 28 days' : 'Fully covered'}<button aria-expanded={expanded === row.itemId} onClick={() => setExpanded(expanded === row.itemId ? null : row.itemId)}>Coverage details</button></td></tr>{expanded === row.itemId && <tr><td colSpan={7}><p className="help">{row.warnings.join(' ')}</p><ScheduleLines lines={row.lines} /></td></tr>}</React.Fragment>)}</tbody></table></div>
      {!preview.rows.length && <p>No matched demand falls in the four-month window.</p>}
      {preview.issues.length > 0 && <><h3 className="spaced">Skipped parts</h3><Pager page={issuePage} pages={Math.max(1, Math.ceil(preview.issues.length / 50))} total={preview.issues.length} change={setIssuePage} /><div className="table-scroll"><table><thead><tr><th>Part</th><th>Reason</th></tr></thead><tbody>{preview.issues.slice((issuePage - 1) * 50, issuePage * 50).map((issue, i) => <tr key={i}><td>{issue.partNumber}</td><td>{issue.reason}</td></tr>)}</tbody></table></div></>}
      <div className="toolbar"><button disabled={pending} className={mode === 'replace' ? 'danger-button' : ''} onClick={() => buildRun(async () => { const result = await api('/api/production-queue/schedule/apply', applyBody.current); announce({ text: `Schedule ${result.mode === 'replace' ? 'replaced queue' : 'appended'}: ${result.parts} parts, ${metric(result.quantity)} quantity.` }); await reload(); close(); })}>{mode === 'append' ? 'Append calculated demand' : 'Replace active queue'}</button></div>
    </>}
  </dialog>;
}
function SalesCoverage({ preview, pending, apply, close }) {
  const dialog = useRef();
  const [page, setPage] = useState(1), [error, setError] = useState('');
  useEffect(() => { dialog.current.showModal(); }, []);
  const shortages = preview.rows.filter(row => row.stockShortage > 0).length;
  const bushHog = preview.scope === 'bush-hog';
  return <dialog ref={dialog} className="modal panel schedule-build" aria-labelledby="sales-coverage-title" onCancel={e => { if (pending) e.preventDefault(); else close(); }}>
    <div className="toolbar"><h2 id="sales-coverage-title">{bushHog ? 'Bush Hog' : 'Toro'} Sales Order Coverage</h2><button disabled={pending} onClick={close}>Close coverage</button></div>
    <p>{bushHog ? 'All open need dates are included. When stock and WIP leave a shortage, queue the shortage or Run Qty, whichever is higher.' : `Includes past-due orders and orders with need dates before ${preview.endDate}.`} Pending Approval orders use Delivery Requested. Other open orders use Ship Date. Sales orders imported {dateTime(preview.importedAt)}.</p>
    <p>{preview.rows.length - shortages} parts covered by stock or WIP · {shortages} parts short on stock and WIP · {preview.issues.length} issues to review</p>
    <Pager page={page} pages={Math.max(1, Math.ceil(preview.rows.length / 50))} total={preview.rows.length} change={setPage} />
    <div className="table-scroll"><table><thead><tr>{['Part', 'Open qty', 'On hand', 'WIP', 'Stock + WIP shortage', bushHog ? 'Run Qty' : 'Other queued qty covering shortage', 'Sales queue qty needed', 'First uncovered need'].map(label => <th key={label}>{label}</th>)}</tr></thead><tbody>
      {preview.rows.slice((page - 1) * 50, page * 50).map(row => <tr key={row.itemId}><td>{row.partNumber}</td><td>{metric(row.demand)}</td><td>{metric(row.onHand)}</td><td>{metric(row.wip)}</td><td>{metric(row.stockShortage)}</td><td>{metric(bushHog ? row.runQty : row.stockShortage - row.quantity)}</td><td>{metric(row.quantity)}</td><td>{display(row.firstNeedDate)}</td></tr>)}
    </tbody></table></div>
    {preview.issues.length > 0 && <details open><summary>Orders and parts needing review</summary><ul>{preview.issues.map((issue, i) => <li key={i}>{[issue.order, issue.partNumber, issue.reason].filter(Boolean).join(' · ')}</li>)}</ul></details>}
    {error && <p role="alert" className="error">{error}</p>}
    {preview.changes.length > 0 && <div className="toolbar"><p>Update {preview.changes.length} sales coverage queue entries. Obsolete sales coverage quantities are removed.</p><button disabled={pending} onClick={() => { setError(''); apply(setError); }}>Apply coverage changes</button></div>}
  </dialog>;
}
function PartPicker({ onChange, disabled }) {
  const [query, setQuery] = useState(''), [items, setItems] = useState([]), [choice, setChoice] = useState(null), [itemId, setItemId] = useState('');
  const [bomId, setBomId] = useState(''), [revisionId, setRevisionId] = useState(''), [error, setError] = useState(''), [loading, setLoading] = useState(false);
  const revision = choice?.boms.find(b => b.bom_id === bomId);
  useEffect(() => { onChange({ itemId, bomId: bomId || undefined, revisionId: revisionId || undefined }); }, [itemId, bomId, revisionId]);
  async function select(id) {
    setChoice(null); setItemId(''); setBomId(''); setRevisionId(''); setError(''); setLoading(true);
    try {
      const next = await api(`/api/production-queue/parts/${encodeURIComponent(id)}`);
      setChoice(next); setItemId(id);
      const defaults = next.boms.filter(b => b.isDefault);
      const bom = next.boms.length === 1 ? next.boms[0] : defaults.length === 1 ? defaults[0] : null;
      setBomId(bom?.bom_id ?? ''); setRevisionId(bom?.revisions.length === 1 ? bom.revisions[0].revision_id : '');
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  }
  return <div className="part-picker"><div className="toolbar"><label>Find part by UPC, item name, or internal ID<input value={query} onChange={e => setQuery(e.target.value)} disabled={disabled || loading} /></label>
    <button type="button" disabled={disabled || loading || !query.trim()} onClick={async () => { setLoading(true); setError(''); try { const result = await api(`/api/production-queue/parts?q=${encodeURIComponent(query)}`); setItems(result.items); if (!result.items.length) setError('No matching items.'); } catch (e) { setError(e.message); } finally { setLoading(false); } }}>Find parts</button></div>
    {items.length > 0 && <label>Choose item (up to 100 matches; refine search if needed)<select disabled={disabled || loading} value={itemId} onChange={e => select(e.target.value)}><option value="">Choose an exact source item…</option>{items.map(item => <option key={item.item_id} value={item.item_id}>{item.item_name} · UPC {item.upc_code || '—'} · ID {item.item_id}</option>)}</select></label>}
    {loading && <p role="status">Loading source choices…</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {choice && <div className="toolbar">
      {choice.boms.length ? <label>BOM<select disabled={disabled} required value={bomId} onChange={e => { setBomId(e.target.value); const bom = choice.boms.find(b => b.bom_id === e.target.value); setRevisionId(bom?.revisions.length === 1 ? bom.revisions[0].revision_id : ''); }}><option value="">Choose a BOM…</option>{choice.boms.map(b => <option key={b.bom_id} value={b.bom_id}>{b.bom_name} ({b.bom_id}){b.isDefault ? ' · Master Default' : ''}</option>)}</select></label> : <p>No BOM is available; this part will need more information.</p>}
      {revision?.revisions.length > 0 && <label>BOM revision<select disabled={disabled} required value={revisionId} onChange={e => setRevisionId(e.target.value)}><option value="">Choose a revision…</option>{revision.revisions.map(r => <option key={r.revision_id} value={r.revision_id}>{r.revision_name} ({r.revision_id})</option>)}</select></label>}
    </div>}
  </div>;
}

function RequirementsSchedule({ title, plants, schedule }) {
  return <section className="requirements-schedule">
    <h3>{title}</h3>
    <div className="table-scroll">
      <table aria-label={title}>
        <thead><tr><th scope="col">Date</th>{plants.map(plant => <th key={plant} scope="col">{plant}</th>)}<th scope="col">Total</th></tr></thead>
        <tbody>{schedule.rows.map(({ date, quantities, total }) => <tr key={date}>
          <th scope="row">{date}</th>{quantities.map((quantity, index) => <td key={plants[index]}>{metric(quantity)}</td>)}<td>{metric(total)}</td>
        </tr>)}</tbody>
        <tfoot><tr><th scope="row">Total</th>{schedule.totals.map((quantity, index) => <td key={plants[index]}>{metric(quantity)}</td>)}<td>{metric(schedule.total)}</td></tr></tfoot>
      </table>
    </div>
  </section>;
}

function Requirements({ row, close }) {
  const [data, setData] = useState(null), [error, setError] = useState('');
  const dialog = useRef();
  useEffect(() => { dialog.current?.showModal(); let active = true; api(`/api/production-queue/requirements/${row.id}`).then(d => { if (active) setData(d); }).catch(e => { if (active) setError(e.message); }); return () => { active = false; }; }, [row.id]);
  const forecast = data?.forecast;
  return <dialog ref={dialog} className="modal panel requirements-dialog" onCancel={close} aria-labelledby="requirements-title">
    <header className="requirements-header">
      <div><p>Requirements</p><h2 id="requirements-title">{row.partNumber}</h2></div>
      <button type="button" onClick={close} aria-label="Close requirements">×</button>
    </header>
    <div className="requirements-body">
    <div className="requirements-summary">
      <span>Queue first need <strong>{display(row.firstNeedDate)}</strong></span>
      {forecast?.importedAt && <span>Toro Daily Forecast imported <strong>{dateTime(forecast.importedAt)}</strong></span>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}{!data && !error && <p>Loading requirements…</p>}
    {forecast && (forecast.plants.length ? <div className="requirements-grid">
      <RequirementsSchedule title="Weekly schedule" plants={forecast.plants} schedule={forecast.weekly} />
      <RequirementsSchedule title="Monthly schedule" plants={forecast.plants} schedule={forecast.monthly} />
    </div> : <p>{forecast.importedAt ? 'No demand for this part in the Toro Daily Forecast.' : 'Import the Toro Daily Forecast to see forecast requirements.'}</p>)}
    {data?.demands.length > 0 && <details className="requirements-history"><summary>Queue demand history</summary><div className="table-scroll"><table><thead><tr><th>First need</th><th>Quantity</th><th>Source</th><th>Recorded</th></tr></thead><tbody>{data.demands.map(d => <React.Fragment key={d.id}><tr><td>{d.first_need}</td><td>{metric(d.quantity)}</td><td>{d.source.kind}</td><td>{dateTime(d.created_at)}</td></tr>{d.source.kind === 'abc' && <tr><td colSpan={4}><p>ABC {d.source.abcClass} · {d.source.scope} · {d.source.mode} · Reorder {metric(d.source.reorderPoint)} · Safety {metric(d.source.safetyStock)} · Target {metric(d.source.target)}</p></td></tr>}{d.source.kind === 'schedule' && <tr><td colSpan={4}><details><summary>Schedule coverage · {d.source.calculationDate}</summary><p>On Hand {metric(d.source.onHand)} + On Order {metric(d.source.onOrder)} · Demand before {d.source.endDate}</p><ScheduleLines lines={d.source.lines} /></details></td></tr>}</React.Fragment>)}</tbody></table></div></details>}
    </div>
  </dialog>;
}

function QueueWorkspace({ data, reload, run, pending, announce, navigate }) {
  const confirm = useContext(ConfirmationContext);
  const [routeId, setRouteId] = useState(() => sessionStorage.getItem('durapulse.queue.route') ?? ''), [selected, setSelected] = useState([]);
  const [search, setSearch] = useState(''), [sort, setSort] = useState({ field: 'firstNeedDate', direction: 1 }), [page, setPage] = useState(1), [expanded, setExpanded] = useState(null), [requirements, setRequirements] = useState(null);
  const [picker, setPicker] = useState({}), [quantity, setQuantity] = useState(''), [firstNeed, setFirstNeed] = useState(centralToday()), [addOpen, setAddOpen] = useState(false), [buildOpen, setBuildOpen] = useState(false);
  const [input, setInput] = useState({ sheetCount: '100', length: '1', width: '1' }), [ups, setUps] = useState({}), [units, setUnits] = useState({}), [editUps, setEditUps] = useState(false);
  const [exportDateOverride, setExportDateOverride] = useState('');
  const [salesCoverage, setSalesCoverage] = useState(null);
  const routesByNeed = [...(data?.routes ?? [])].sort((a, b) =>
    (a.earliestNeed ?? '9999-12-31').localeCompare(b.earliestNeed ?? '9999-12-31'));
  const currentRoute = routesByNeed.find(r => r.id === routeId) ?? routesByNeed[0];
  const effectiveRoute = currentRoute?.id ?? '';
  const allRows = data?.rows ?? [];
  const routeRows = allRows.filter(r => r.routeId === effectiveRoute);
  function refreshPart(event, row) {
    event.currentTarget.closest('details').open = false;
    return run(async () => {
      const result = await api('/api/production-queue/refresh-data', {
        ...context(data), requestId: requestId(), routeId: row.routeId,
        rows: [{ id: row.id, version: row.version }],
      });
      await reload();
      announce({ text: result.moved
        ? `Refreshed ${result.partNumber} and moved it to ${result.routeName}.`
        : `Refreshed data for ${result.partNumber}.` });
    });
  }
  useEffect(() => {
    setSelected([]); setSearch(''); setPage(1); setExpanded(null); setUps({}); setUnits({}); setEditUps(false);
    if (!currentRoute) return;
    sessionStorage.setItem('durapulse.queue.route', currentRoute.id);
    const saved = sessionStorage.getItem(`durapulse.combo.${data.session?.id}.${currentRoute.id}`);
    let draft; try { draft = JSON.parse(saved); } catch { /* use defaults */ }
    setInput(draft?.input ?? { sheetCount: '100', length: String(currentRoute.length), width: String(currentRoute.width) });
  }, [data?.session?.id, effectiveRoute]);
  useEffect(() => { if (currentRoute) sessionStorage.setItem(`durapulse.combo.${data.session?.id}.${currentRoute.id}`, JSON.stringify({ input })); }, [input]);
  useEffect(() => { setSelected(ids => ids.filter(id => allRows.some(r => r.id === id && r.routeId === effectiveRoute))); }, [data?.session?.version]);
  useEffect(() => setPage(1), [search]);
  const selectedRows = routeRows.filter(r => selected.includes(r.id));
  const parsedUps = Object.fromEntries(selectedRows.filter(r => editUps && Object.hasOwn(ups, r.id)).map(r => [r.id, ups[r.id] === '' ? null : Number(ups[r.id])]));
  const parsedUnits = Object.fromEntries(selectedRows.filter(r => Object.hasOwn(units, r.id)).map(r => [r.id, units[r.id] === '' ? null : Number(units[r.id])]));
  let metrics = null, comboError = '';
  const parsedInput = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, Number(v)]));
  try { metrics = calculateCombo(selectedRows, parsedInput, parsedUps, parsedUnits); } catch (e) { comboError = e.message; }
  const canExport = selectedRows.length > 0 && metrics && !metrics.hasInvalidRows && selectedRows.every(r => !r.needsInfo && r.netSuitePart);
  const rows = routeRows.filter(r => [r.partNumber, r.netSuitePart, r.revision, r.material, r.construction, r.colors].some(v => String(v ?? '').toLowerCase().includes(search.toLowerCase()))).sort((a, b) => {
    const av = a[sort.field], bv = b[sort.field];
    return sort.direction * (typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av ?? '').localeCompare(String(bv ?? ''), undefined, { numeric: true }));
  });
  const pages = Math.max(1, Math.ceil(rows.length / 50)), currentPage = Math.min(page, pages), visible = rows.slice((currentPage - 1) * 50, currentPage * 50);
  const fields = { partNumber: 'Part', stockStatus: 'Status', revision: 'Rev', quantity: 'Qty', material: 'Material', construction: 'Construction', labelLength: 'L', labelWidth: 'W', colors: 'Colors', firstNeedDate: 'First need', unit: 'Unit' };
  async function exportRows(type, oneRow) {
    const targets = oneRow ? [oneRow] : selectedRows;
    if (type === 'MANUAL' && !await confirm(`Move ${targets.length} rows to Exported without generating files?`)) return;
    const exportDate = type === 'COMBO' && !targets.some(r => r.firstNeedDate) ? exportDateOverride : undefined;
    const body = { ...context(data), requestId: requestId(), type, routeId: effectiveRoute, rows: targets.map(r => ({ id: r.id, version: r.version })) };
    if (type === 'COMBO') Object.assign(body, { input: parsedInput, numberUpOverrides: parsedUps, unitOverrides: parsedUnits, exportDate });
    await run(async () => { const result = await api('/api/production-exports', body); setSelected([]); setUps({}); setUnits({}); announce({ text: type === 'COMBO' ? 'Combo exported.' : 'Rows moved to Exported.', batchId: result.batchId, hasFiles: type === 'COMBO' }); await reload(); });
  }
  return <>
    {buildOpen && <ScheduleBuild data={data} reload={reload} run={run} pending={pending} announce={announce} close={() => setBuildOpen(false)} />}
    {salesCoverage && <SalesCoverage preview={salesCoverage.preview} pending={pending} close={() => setSalesCoverage(null)} apply={setError => run(async () => {
      try {
        const result = await api('/api/production-queue/sales-coverage/apply', salesCoverage.body);
        announce({ text: `Updated ${result.changed} ${salesCoverage.preview.scope === 'bush-hog' ? 'Bush Hog' : 'Toro'} sales coverage queue entries · ${result.issues} issues to review.` });
        setSalesCoverage(null);
        await reload();
      } catch (error) { setError(error.message); throw error; }
    })} />}
    <section className="queue-routes-panel"><div className="toolbar queue-route-toolbar"><span className="section-kicker">Routes</span><button onClick={() => navigate('routes')}>Manage Routes</button><span className="help">{data.routes.length} routes</span><h2 className="sr-only">Production queue</h2><button disabled={pending} onClick={() => setBuildOpen(true)}>Build Queue from Schedule</button>
      <details className="queue-row-actions">
        <summary>Check Sales Coverage <span aria-hidden="true">▾</span></summary>
        <div>{[['toro', 'Toro'], ['bush-hog', 'Bush Hog']].map(([scope, label]) => <button key={scope} disabled={pending} onClick={event => {
          const dropdown = event.currentTarget.closest('details');
          dropdown.open = false;
          dropdown.querySelector('summary').focus();
          run(async () => {
            const session = { ...context(data), scope };
            const preview = await api('/api/production-queue/sales-coverage/preview', session);
            setSalesCoverage({ preview, body: { ...session, token: preview.token, requestId: requestId() } });
          });
        }}>{label}</button>)}</div>
      </details>
      <button aria-expanded={addOpen} onClick={() => setAddOpen(v => !v)}>{addOpen ? "Close demand entry" : "Add demand"}</button><button disabled={pending} onClick={() => run(reload)}>Refresh queue</button>
      {data?.session && <><a className="button-link" href="/api/production-queue/workbook?all=1">Export all routes</a><button className="danger-button" disabled={pending || !allRows.length} onClick={async () => {
        if (await confirm('Empty every active route? Export history and source snapshots will be preserved.')) run(async () => { const result = await api('/api/production-queue/empty', { ...context(data), requestId: requestId() }); announce({ text: `Removed ${result.removed} active rows.` }); await reload(); });
      }}>Empty queue</button></>}
    </div><p className="help">Route configuration version {data.session.routeVersion}. Append uses these routes; Replace uses the latest saved routes. Source imports do not rewrite queued demand.</p>
    <div className="route-grid" aria-label="Queue routes">{routesByNeed.map(route => <div className="route-tile" key={route.id}>
      <button aria-current={effectiveRoute === route.id ? 'true' : undefined} className="route-card" onClick={() => setRouteId(route.id)}>
        <strong>{route.name}</strong><span className="route-count">{route.count}</span><span className="route-stock-tags"><span className={`route-date need-${needStatus(route.earliestNeed) ?? 'none'}`}>{route.earliestNeed ? route.earliestNeed.slice(5) : 'No need'}{!route.enabled ? ' · Disabled' : ''}</span>
      {route.safetyStockCount > 0 && <StockTag status="SS" count={route.safetyStockCount} />}{route.reorderPointCount > 0 && <StockTag status="RP" count={route.reorderPointCount} />}</span></button><a className="route-download" aria-label={`Download ${route.name} Excel`} title={`Download ${route.name} Excel`} href={`/api/production-queue/workbook?routeId=${encodeURIComponent(route.id)}`}>⇩</a>
    </div>)}</div></section>
    {data?.session && <>
      {addOpen && <section className="queue-demand"><h2 className="section-kicker">Add demand to queue</h2><form onSubmit={e => { e.preventDefault(); run(async () => { const result = await api('/api/production-queue/demand', { ...context(data), requestId: requestId(), ...picker, quantity: Number(quantity), firstNeedDate: firstNeed }); announce({ text: `Demand ${result.outcome} in ${result.routeName}.` }); setQuantity(''); await reload(); }); }}><fieldset disabled={pending}>
          <PartPicker disabled={pending} onChange={setPicker} /><div className="toolbar"><label>Demand quantity<input required type="number" min="0.000001" step="any" value={quantity} onChange={e => setQuantity(e.target.value)} /></label><label>First-need date<input required type="date" value={firstNeed} onChange={e => setFirstNeed(e.target.value)} /></label><button disabled={!picker.itemId}>Add to queue</button></div>
        </fieldset></form></section>}
      <section className="combo-workspace"><div className="toolbar combo-heading"><div><p className="section-kicker">Combo workspace</p><h2>{currentRoute?.name}</h2><p className="help">Select parts in the queue below to calculate this sheet live.</p></div>{Object.entries({ sheetCount: 'Sheets', length: 'Sheet length', width: 'Sheet width' }).map(([key, name]) => <label key={key}>{name}<input type="number" min={key === 'sheetCount' ? 1 : .0001} step={key === 'sheetCount' ? 1 : 'any'} value={input[key]} onChange={e => setInput(v => ({ ...v, [key]: e.target.value }))} /></label>)}
        <label className="checkbox-label"><input type="checkbox" checked={editUps} onChange={e => { setEditUps(e.target.checked); setUps({}); }} />Edit Number Up</label></div>
        <div className="counts">{[['Parts', metrics?.partCount ?? 0], ['Expected revenue', money(metrics?.expectedRevenue)], ['Colors', metrics?.uniqueNormalizedColors.length ?? 0], ['Cushion', metric(metrics?.cushion)], ['Cutouts', metric(metrics?.averageCutouts)], ['Quote width', metric(metrics?.quoteWidth)]].map(([name, value]) => <div key={name} className={name === 'Cushion' ? `need-${metrics?.remainingStatus ?? 'none'}` : ''}><dt>{name}</dt><dd>{value}</dd></div>)}</div>
        <p className="help">5% loss allowance (minimum 20) · 0.1875″ dimension allowance · cushion is an area estimate, not a nesting check.</p>
        {comboError && <p className="error">{comboError}</p>}
        {metrics && metrics.rows.length > 0 ? <div className="table-scroll"><table><thead><tr>{['Part', 'Material / construction', 'Number Up', 'Unit', 'Projected qty', 'Sq inches', 'Expected revenue'].map(v => <th key={v}>{v}</th>)}</tr></thead><tbody>{metrics.rows.map(row => <tr key={row.id}>
          <td><strong>{row.partNumber}</strong>{row.issues.length > 0 && <p className="error">{row.issues.join('; ')}</p>}{row.needsInfo && <p className="error">Source information is incomplete.</p>}</td>
          <td>{[row.material, row.construction].filter(Boolean).join(' / ')}<p className="help">{(row.normalizedColors ?? []).join(', ')}</p></td>
          <td>{editUps ? <input aria-label={`Number Up for ${row.partNumber}`} type="number" min={row.automaticNumberUp} step="1" value={ups[row.id] ?? row.automaticNumberUp} onChange={e => setUps(v => ({ ...v, [row.id]: e.target.value }))} /> : row.numberUp}<p className="help">Minimum {row.automaticNumberUp}</p></td>
          <td><input aria-label={`Unit for ${row.partNumber}`} type="number" min="0" step="any" value={units[row.id] ?? row.unit ?? ''} placeholder="Required" onChange={e => setUnits(v => ({ ...v, [row.id]: e.target.value }))} /></td>
          <td>{metric(row.calculatedRunQuantity)}<p className="help">Required {metric(row.requiredQuantity)} + {metric(row.overageQuantity)} loss</p></td><td>{metric(row.sqInUsed)}</td><td>{money(row.expectedRevenue)}</td>
        </tr>)}</tbody><tfoot><tr>
          <th scope="row" colSpan={2}>Totals</th>
          <td><strong>{metric(metrics.totalNumberUp)}</strong></td><td />
          <td><strong>{metric(metrics.totalRunQuantity)}</strong><p className="help">Required {metric(metrics.totalRequiredQuantity)} + {metric(metrics.totalOverageQuantity)} loss</p></td>
          <td colSpan={2} />
        </tr></tfoot></table></div> : <div className="combo-empty-table"><div className="table-scroll"><table><thead><tr>{['Part number', 'Material / construction', 'Number Up', 'Unit', 'Quantity', 'Sq in', 'Expected revenue'].map(name => <th key={name}>{name}</th>)}</tr></thead></table></div><div className="combo-empty">No parts selected.</div></div>}
        {selectedRows.length > 0 && !selectedRows.some(r => r.firstNeedDate) && <label>Export date (no first need is available)<input type="date" value={exportDateOverride} onChange={e => setExportDateOverride(e.target.value)} /></label>}
        <div className="toolbar"><button disabled={pending || !canExport} onClick={() => exportRows('COMBO')}>Export Combo</button><button disabled={pending || !selectedRows.length} onClick={() => exportRows('MANUAL')}>Move selected to Exported</button><button disabled={!selected.length} onClick={() => { setSelected([]); setUps({}); setUnits({}); }}>Clear selection</button></div>
        {selectedRows.some(r => r.needsInfo) && <p className="help">Incomplete source parts remain in Need More Info until source exports are expanded. They can be moved manually to history, but cannot produce a combo export.</p>}
      </section>
      <section className="queue-parts"><div className="toolbar"><h2>{currentRoute?.name} queue</h2><label className="queue-search"><span className="sr-only">Search this route</span><input placeholder="Search this route" value={search} onChange={e => setSearch(e.target.value)} /></label><a className="button-link" href={`/api/production-queue/workbook?routeId=${encodeURIComponent(effectiveRoute)}`}>Download route Excel</a><span className="help">{selected.length} selected</span><Pager page={currentPage} pages={pages} total={rows.length} change={setPage} /></div>
        <div className="table-scroll queue-table"><table><thead><tr><th><label className="checkbox-label"><input type="checkbox" aria-label="Select this page" checked={!!visible.length && visible.every(r => selected.includes(r.id))} onChange={e => { const ids = visible.map(r => r.id); setSelected(v => e.target.checked ? [...new Set([...v, ...ids])] : v.filter(id => !ids.includes(id))); }} />Select page</label></th>
          {Object.entries(fields).map(([key, name]) => <th key={key} aria-sort={sort.field === key ? sort.direction === 1 ? 'ascending' : 'descending' : 'none'}><button className="column-sort" onClick={() => setSort({ field: key, direction: sort.field === key ? -sort.direction : 1 })}>{name}{sort.field === key ? sort.direction === 1 ? ' ↑' : ' ↓' : ''}</button></th>)}<th>Actions</th></tr></thead><tbody>
          {visible.map(row => <React.Fragment key={row.id}><tr className={`queue-part-row ${selected.includes(row.id) ? "changed-row" : ""} ${expanded === row.id ? "expanded-row" : ""}`} onClick={() => setExpanded(expanded === row.id ? null : row.id)}><td onClick={event => event.stopPropagation()}><input aria-label={`Select ${row.partNumber} item ${row.itemId}`} type="checkbox" checked={selected.includes(row.id)} onChange={e => { setSelected(v => e.target.checked ? [...v, row.id] : v.filter(id => id !== row.id)); if (!e.target.checked) { setUps(v => { const n = { ...v }; delete n[row.id]; return n; }); setUnits(v => { const n = { ...v }; delete n[row.id]; return n; }); } }} /></td>
            {Object.keys(fields).map(field => <td key={field} className={`queue-field-${field}`}>{field === 'partNumber' ? <button className="part-disclosure" aria-expanded={expanded === row.id} aria-controls={expanded === row.id ? `part-detail-${row.id}` : undefined} onClick={event => { event.stopPropagation(); setExpanded(expanded === row.id ? null : row.id); }}><span aria-hidden="true">{expanded === row.id ? '▾' : '▸'}</span>{row.partNumber}</button> : field === "stockStatus" ? (row.stockStatus ? <StockTag status={row.stockStatus} /> : "—") : <span className={field === 'firstNeedDate' ? `route-date need-${needStatus(row.firstNeedDate) ?? 'none'}` : ''}>{field === 'unit' && Number.isFinite(row.unit) ? row.unit.toLocaleString('en-US', { maximumFractionDigits: 6 }) : field === 'quantity' ? metric(row.quantity) : display(row[field])}</span>}{field === "quantity" && (row.lockedStock?.abcClass ?? row.abc?.abcClass) && <span className="queue-abc-class">{row.lockedStock?.abcClass ?? row.abc?.abcClass}</span>}</td>)}
            <td onClick={event => event.stopPropagation()}>
              <div className="cell-actions">
                <button onClick={() => setRequirements(row)}>Requirements</button>
                <details className="queue-row-actions">
                  <summary aria-label={`Actions for ${row.partNumber}`}>•••</summary>
                  <div>
                    <button disabled={pending} onClick={event => refreshPart(event, row)}>Refresh data</button>
                    <button onClick={event => {
                      const dropdown = event.currentTarget.closest('details');
                      dropdown.open = false;
                      dropdown.querySelector('summary').focus();
                      window.open(`https://supplierdata.thetorocompany.com/Home/ViewDrawing?query=${encodeURIComponent(row.partNumber)}`, '_blank', 'noopener');
                    }}>pull up Toro Print</button>
                    <button disabled={pending} onClick={() => exportRows('MANUAL', row)}>Move to Exported</button>
                  </div>
                </details>
              </div>
            </td></tr>
            {expanded === row.id && <tr id={`part-detail-${row.id}`}><td colSpan={Object.keys(fields).length + 2} className="queue-detail-cell"><PartDetails key={row.id} row={row} /></td></tr>}
          </React.Fragment>)}
        </tbody></table></div>{!rows.length && <p>This route is empty.</p>}<Pager page={currentPage} pages={pages} total={rows.length} change={setPage} />
      </section>
    </>}
    {requirements && <Requirements row={requirements} close={() => setRequirements(null)} />}
  </>;
}

function RouteEditor({ run, pending }) {
  const confirm = useContext(ConfirmationContext);
  const [config, setConfig] = useState(null), [routes, setRoutes] = useState([]), [selected, setSelected] = useState(''), [picker, setPicker] = useState({}), [test, setTest] = useState(null), [error, setError] = useState('');
  const dirty = config && JSON.stringify(routes) !== JSON.stringify(config.routes);
  const route = routes.find(r => r.id === selected);
  const load = async () => { const result = await api('/api/queue-routes'); setConfig(result); setRoutes(result.routes); setSelected(v => result.routes.some(r => r.id === v) ? v : result.routes[0].id); setError(''); };
  useEffect(() => { load().catch(e => setError(e.message)); }, []);
  useEffect(() => { const warn = e => { if (dirty) e.preventDefault(); }; window.addEventListener('beforeunload', warn); return () => window.removeEventListener('beforeunload', warn); }, [dirty]);
  function edit(fn) { setRoutes(current => { const next = structuredClone(current); fn(next.find(r => r.id === selected), next); return next; }); setTest(null); setError(''); }
  function validate() { try { validateRoutes(routes); return true; } catch (e) { setError(e.message); return false; } }
  function conditionEditor(c, gi, ci) {
    const update = value => edit(r => { r.groups[gi][ci] = value; });
    const fieldValue = c.kind === 'text' || c.kind === 'number' ? c.field : c.kind;
    return <div className="condition" key={ci}>
      <select aria-label={`Condition field group ${gi + 1} condition ${ci + 1}`} value={fieldValue} onChange={e => { const field = e.target.value; update(field === 'outsourced' ? { kind: 'outsourced', value: true } : field === 'dimensions' ? { kind: 'dimensions', length: 1, width: 1 } : numberFields.includes(field) ? { kind: 'number', field, operator: 'equals', value: 0 } : { kind: 'text', field, operator: 'contains', value: '' }); }}>
        {textFields.map(f => <option key={f} value={f}>{f}</option>)}{numberFields.map(f => <option key={f} value={f}>{f}</option>)}<option value="outsourced">Outsourced status</option><option value="dimensions">Dimensions, either orientation</option>
      </select>
      {(c.kind === 'text' || c.kind === 'number') && <><select aria-label={`Comparison group ${gi + 1} condition ${ci + 1}`} value={c.operator} onChange={e => update({ ...c, operator: e.target.value })}>{(c.kind === 'text' ? ['contains', 'equals', 'missing'] : ['equals', 'gte', 'lte', 'missing']).map(o => <option key={o} value={o}>{o}</option>)}</select>
        {c.operator !== 'missing' && <input aria-label={`Matching value group ${gi + 1} condition ${ci + 1}`} type={c.kind === 'number' ? 'number' : 'text'} step="any" value={c.value} onChange={e => update({ ...c, value: c.kind === 'number' ? Number(e.target.value) : e.target.value })} />}</>}
      {c.kind === 'outsourced' && <select aria-label="Outsourced value" value={String(c.value)} onChange={e => update({ ...c, value: e.target.value === 'true' })}><option value="true">Yes</option><option value="false">No</option></select>}
      {c.kind === 'dimensions' && <>{['length', 'width'].map(f => <input key={f} aria-label={`Matching ${f}`} type="number" min="0.0001" step="any" value={c[f]} onChange={e => update({ ...c, [f]: Number(e.target.value) })} />)}</>}
      <button type="button" onClick={() => edit(r => r.groups[gi].splice(ci, 1))}>Remove condition</button>
    </div>;
  }
  return <section><h2>Queue routes</h2><p>Rules match in priority order. Every condition in a group must match; any group can win. Changes apply to new queue sessions. Need More Info matches when at least two production fields are missing.</p>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="toolbar"><button disabled={pending || !dirty} onClick={() => { if (validate()) run(async () => { const saved = await api('/api/queue-routes/save', { version: config.version, routes }); setConfig(saved); setRoutes(saved.routes); }); }}>Save routes</button>
      <button disabled={pending || !dirty} onClick={() => { setRoutes(structuredClone(config.routes)); setError(''); setTest(null); }}>Discard changes</button>
      <button disabled={pending} onClick={async () => { if (!dirty || await confirm('Discard unsaved route changes and reload?')) run(load); }}>Reload routes</button><span>{dirty ? 'Unsaved changes' : 'All changes saved'}</span>
      <button disabled={pending || !config} onClick={() => { const routeId = requestId(); setRoutes(v => [...v, { id: routeId, name: 'New Route', enabled: true, priority: Math.max(...v.filter(r => r.id !== 'unrouted').map(r => r.priority)) + 1, position: Math.max(...v.map(r => r.position)) + 1, length: 1, width: 1, groups: [[{ kind: 'text', field: 'material', operator: 'contains', value: '' }]] }]); setSelected(routeId); }}>Add route</button></div>
    {route && <div className="routes-layout"><div className="route-list">{[...routes].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)).map(r => <button key={r.id} className="route-card" aria-current={selected === r.id ? 'true' : undefined} onClick={() => setSelected(r.id)}><strong>{r.name}</strong><span>Priority {r.priority} · Display {r.position}</span><span>{r.enabled ? 'Enabled' : 'Disabled'}</span></button>)}</div>
      <div className="panel"><fieldset disabled={pending}><legend>{route.name}</legend><div className="toolbar">
        <label>Route name<input value={route.name} disabled={route.id === 'unrouted'} maxLength={80} onChange={e => edit(r => { r.name = e.target.value; })} /></label>
        {['priority', 'position', 'length', 'width'].map(f => <label key={f}>{f}<input type="number" min="0" step={['priority', 'position'].includes(f) ? 1 : 'any'} value={route[f]} onChange={e => edit(r => { r[f] = Number(e.target.value); })} /></label>)}
        <label className="checkbox-label"><input disabled={route.id === 'unrouted'} type="checkbox" checked={route.enabled} onChange={e => edit(r => { r.enabled = e.target.checked; })} />Enabled</label></div>
        {route.id === 'unrouted' ? <p>Final fallback when no enabled route matches.</p> : <>
          {route.groups.map((group, gi) => <div className="condition-group" key={gi}><div className="toolbar"><h3>Group {gi + 1} {gi ? '(OR)' : ''}</h3><button onClick={() => edit(r => r.groups.splice(gi, 1))}>Remove group</button></div>{group.map((c, ci) => conditionEditor(c, gi, ci))}<button onClick={() => edit(r => r.groups[gi].push({ kind: 'text', field: 'material', operator: 'contains', value: '' }))}>Add AND condition</button></div>)}
          <button onClick={() => edit(r => r.groups.push([{ kind: 'text', field: 'material', operator: 'contains', value: '' }]))}>Add OR group</button>
        </>}
      </fieldset><h3 className="spaced">Test a source part against this draft</h3><PartPicker onChange={setPicker} disabled={pending} /><button disabled={pending || !picker.itemId} onClick={() => { if (validate()) run(async () => setTest(await api('/api/queue-routes/test', { routes, ...picker }))); }}>Test part</button>
        {test && <div role="status" className="panel"><strong>Winning route: {test.routeName}</strong><p>{test.explanation || (test.groupIndex >= 0 ? `Matched group ${test.groupIndex + 1}: ${JSON.stringify(test.conditions)}` : 'No rule matched; final fallback.')}</p><p className="help">Testing does not save routes or move queue rows.</p></div>}
      </div></div>}
  </section>;
}

function ExportHistory({ data, reload, pending, run }) {
  const confirm = useContext(ConfirmationContext);
  const [batches, setBatches] = useState([]), [search, setSearch] = useState(''), [page, setPage] = useState(1), [urls, setUrls] = useState({}), [details, setDetails] = useState({});
  const load = async () => setBatches((await api('/api/production-exports')).batches);
  useEffect(() => { run(load); }, []);
  useEffect(() => setPage(1), [search]);
  const filtered = batches.filter(b => [b.routeName, b.type, b.state, b.id].some(v => v.toLowerCase().includes(search.toLowerCase())));
  const pages = Math.max(1, Math.ceil(filtered.length / 50)), currentPage = Math.min(page, pages);
  return <section><h2>Export History</h2><p>History and stored files remain until explicitly deleted. Finalizing with a NetSuite link locks restoration; no information is sent to NetSuite.</p>
    <div className="toolbar"><label>Search history<input value={search} onChange={e => setSearch(e.target.value)} /></label><button disabled={pending} onClick={() => run(load)}>Refresh history</button></div>
    <Pager page={currentPage} pages={pages} total={filtered.length} change={setPage} />
    <div className="table-scroll"><table><thead><tr>{['Created', 'Route / batch', 'Type', 'Rows', 'Inputs / date', 'Files', 'State / NetSuite', 'Actions'].map(f => <th key={f}>{f}</th>)}</tr></thead><tbody>{filtered.slice((currentPage - 1) * 50, currentPage * 50).map(batch => <React.Fragment key={batch.id}><tr>
      <td>{dateTime(batch.createdAt)}</td><td>{batch.routeName}<p className="help">{batch.id}</p></td><td>{batch.type === 'COMBO' ? 'Combo export' : 'Manual move'}</td><td>{batch.rowCount}</td>
      <td>{batch.inputs ? `${batch.inputs.sheetCount} sheets · ${batch.inputs.length} × ${batch.inputs.width}` : 'No file export'}<p>{batch.exportDate ?? ''}</p></td>
      <td>{batch.hasFiles ? <div className="cell-actions"><a href={`/api/production-exports/${batch.id}/xlsx`}>Combo Excel</a><a href={`/api/production-exports/${batch.id}/csv`}>NetSuite CSV</a></div> : 'No files'}</td>
      <td><span className="badge">{batch.state}</span>{batch.netSuiteUrl && <p><a target="_blank" rel="noreferrer" href={batch.netSuiteUrl}>NetSuite record</a></p>}
        {batch.state === 'OPEN' && <form onSubmit={e => { e.preventDefault(); run(async () => { await api(`/api/production-exports/${batch.id}/finalize`, { url: urls[batch.id] }); await load(); }); }}><label>NetSuite URL<input aria-label={`NetSuite URL for ${batch.id}`} type="url" required value={urls[batch.id] ?? ''} onChange={e => setUrls(v => ({ ...v, [batch.id]: e.target.value }))} /></label><button disabled={pending}>Finalize and lock</button></form>}
      </td><td><div className="cell-actions"><button disabled={pending || !data?.session || batch.state !== 'OPEN'} onClick={async () => { if (await confirm('Restore every row in this batch to the active queue? Conflicting active demand will block the whole restore.')) run(async () => { await api(`/api/production-exports/${batch.id}/restore`, { ...context(data), requestId: requestId() }); await load(); await reload(); }); }}>Restore</button>
        <button disabled={pending} onClick={() => run(async () => { const result = await api(`/api/production-exports/${batch.id}`); setDetails(v => ({ ...v, [batch.id]: v[batch.id] ? null : result.rows })); })}>Saved rows</button>
        <button className="danger-button" disabled={pending} onClick={async () => { if (await confirm('Delete this history batch and its stored files? Queue row statuses will not change.')) run(async () => { await api(`/api/production-exports/${batch.id}/delete`, {}); await load(); }); }}>Delete history</button></div></td>
    </tr>{details[batch.id] && <tr><td colSpan={8}><ul>{details[batch.id].map(row => <li key={row.id}>{row.partNumber} · Required {metric(row.quantity)} · {row.revision || 'No revision'} · First need {row.firstNeedDate} · Unit {money(row.unit)}</li>)}</ul></td></tr>}</React.Fragment>)}</tbody></table></div>
    {!filtered.length && <p>No export history matches your search.</p>}<Pager page={currentPage} pages={pages} total={filtered.length} change={setPage} />
  </section>;
}

export function ProductionQueue() {
  const [view, setView] = useState(() => { const saved = sessionStorage.getItem('durapulse.queueView'); return ['queue', 'routes', 'history'].includes(saved) ? saved : 'queue'; }), [data, setData] = useState(null), [pending, setPending] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(null);
  useEffect(() => { sessionStorage.setItem('durapulse.queueView', view); }, [view]);
  const [confirmation, setConfirmation] = useState(null);
  const confirm = message => new Promise(resolve => setConfirmation({ message, resolve }));
  const reload = async () => setData(await api('/api/production-queue'));
  useEffect(() => { reload().catch(e => setError(e.message)); }, []);
  async function run(action) {
    setPending(true); setError('');
    try { await action(); } catch (e) { setError(e.message); await reload().catch(() => {}); }
    finally { setPending(false); }
  }
  return <ConfirmationContext.Provider value={confirm}><div className="production-module"><section className="queue-module-heading"><h1 className="sr-only">Production Queue</h1>
    <nav aria-label="Production queue navigation">{[['queue', 'Queue'], ['routes', 'Routes'], ['history', 'Export History']].map(([key, name]) => <button key={key} disabled={pending} aria-current={view === key ? 'page' : undefined} onClick={() => { setView(key); setError(''); }}>{name}</button>)}</nav>
    {error && <p role="alert" className="error">{error}</p>}{notice && <div role="status" className="message">{notice.text}{notice.batchId && <><span> </span>{notice.hasFiles && <><a href={`/api/production-exports/${notice.batchId}/xlsx`}>Combo Excel</a> · <a href={`/api/production-exports/${notice.batchId}/csv`}>NetSuite CSV</a> · </>}<button onClick={() => setView('history')}>Open history</button></>}</div>}
    {!data && !error && <p role="status">Loading production queue…</p>}
  </section>
    {data && <><div hidden={view !== 'queue'}><QueueWorkspace data={data} reload={reload} run={run} pending={pending} announce={setNotice} navigate={setView} /></div>
      {view === 'routes' && <RouteEditor run={run} pending={pending} />}
      {view === 'history' && <ExportHistory data={data} reload={reload} run={run} pending={pending} />}</>}
    {confirmation && <ConfirmationDialog confirmation={confirmation} finish={value => { confirmation.resolve(value); setConfirmation(null); }} />}
  </div></ConfirmationContext.Provider>;
}
