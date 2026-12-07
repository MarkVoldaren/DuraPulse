import React, { useEffect, useRef, useState } from 'react';
import { api, post, downloadCsv, num, money, ErrorText, PartSelection, Kpis } from './abc.jsx';
import './locked-abc.css';

const endpoint = '/api/locked-abc';
const priority = row => !row.isHeld && !row.blocksActions && row.abcClass !== 'C0' && row.shortageQty > 0;
const partKey = number => number.trim().toUpperCase();
const pageSize = 50;
const scopes = { standard: 'Standard', outsourced: 'Outsourced' };
const views = { priority: 'Build priority', all: 'All parts', held: 'Held', review: 'Needs review', retired: 'Retired' };
const thresholds = { reorderPoint: 'Below reorder after WIP', belowSafetyStock: 'Below safety after WIP' };
const stockColumns = [
  ['partNumber', 'Part'], ['abcClass', 'Locked class'], ['availableSupply', 'Net available'],
  ['onOrder', 'WIP'], ['shortageQty', 'Safety gap before WIP'],
];
const detailColumns = [
  ['rank', 'Live rank'], ['onHand', 'On hand'], ['openOrders', 'Open orders'],
  ['reorderPoint', 'Locked reorder'], ['safetyStock', 'Locked safety'], ['coveragePct', 'Coverage %'],
  ['stackCostPerUnit', 'Stack cost'], ['shippedTotal12Months', 'Shipped 12M'],
  ['orderCount12Months', 'Orders 12M'], ['yearlyPlanTotal', 'Yearly plan'],
];

function compareRows(a, b, field, descending) {
  const left = a[field], right = b[field];
  if (left == null || right == null) return Number(left == null) - Number(right == null);
  const order = typeof left === 'number' && typeof right === 'number'
    ? left - right : String(left).localeCompare(String(right), undefined, { numeric: true });
  return descending ? -order : order;
}

function rowStatus(row) {
  if (row.blocksActions || row.warnings?.length || row.resolutionError) return 'Needs review';
  if (row.abcClass === 'C0') return 'C0';
  if (!row.inventoryAvailable) return 'Inventory unavailable';
  return row.availableSupply + row.onOrder < row.safetyStock ? 'Below safety after WIP' : 'Safety covered after WIP';
}

function Dialog({ title, close, pending, error, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="locked-dialog modal" aria-labelledby="locked-dialog-title" onCancel={event => {
    event.preventDefault();
    if (!pending) close();
  }}>
    <div className="locked-line locked-between"><h2 id="locked-dialog-title">{title}</h2>
      <button type="button" aria-label="Close dialog" disabled={pending} onClick={close}>×</button>
    </div>
    <ErrorText error={error}/>
    {children}
  </dialog>;
}

function LockedParts({ rows, columns, sort, setSort, current, open, notes }) {
  return <div className="abc-table locked-grid"><table>
    <caption className="sr-only">Locked ABC parts</caption>
    <thead><tr>{columns.map(([field, label]) => <th key={field} scope="col" aria-sort={sort.field === field ? (sort.desc ? 'descending' : 'ascending') : undefined}>
      <button className="column-sort" onClick={() => setSort({ field, desc: sort.field === field && !sort.desc })}>{label}{sort.field === field && (sort.desc ? ' ↓' : ' ↑')}</button>
    </th>)}<th scope="col">Status</th></tr></thead>
    <tbody>{rows.map(row => {
      const note = notes.get(partKey(row.partNumber));
      return <tr key={row.partNumber} className={current === row ? 'locked-selected' : undefined}>
        {columns.map(([field]) => <td key={field} className={typeof row[field] === 'number' ? 'locked-number' : undefined}>
          {field === 'partNumber' ? <>
            <button className="abc-part-link" aria-pressed={current === row} onClick={event => open(row, event.currentTarget)}>{row.partNumber}</button>
            {row.description && <span className="locked-description" title={row.description}>{row.description}</span>}
          </> : field === 'abcClass' ? <span className="locked-chip">{row.abcClass ?? '—'}</span>
            : field === 'stackCostPerUnit' ? money(row[field]) : num(row[field])}
        </td>)}
        <td><div className="locked-row-status">
          {row.isHeld && <span className="locked-chip">Held</span>}
          {row.isRetiredFromFutureSnapshots && <span className="locked-chip">Retired</span>}
          {(!row.isHeld || row.blocksActions) && <span>{rowStatus(row)}</span>}
          {note && <span className="locked-description" title={note}>{note}</span>}
        </div></td>
      </tr>;
    })}</tbody>
  </table></div>;
}

function LockedPart({ part, note, setNote, noteError, busy, disabled, close, resolve, hold, retire, save }) {
  const values = [
    ['On hand', part.onHand], ['Open orders', part.openOrders], ['Net available', part.availableSupply],
    ['WIP', part.onOrder], ['Available after WIP', part.inventoryAvailable ? part.availableSupply + part.onOrder : null],
    ['Locked reorder', part.reorderPoint], ['Locked safety', part.safetyStock], ['Safety gap before WIP', part.shortageQty],
  ];
  return <aside className="locked-pane locked-detail abc-part-detail" aria-label="Part details">
    <div className="locked-line locked-between">
      <h2>{part.partNumber} <span className="locked-chip">{part.abcClass}</span></h2>
      <button type="button" onClick={close} aria-label="Close part details">×</button>
    </div>
    <p className="help">{part.description}</p>
    <dl className="locked-values">{values.map(([label, value]) => <React.Fragment key={label}><dt>{label}</dt><dd>{num(value)}</dd></React.Fragment>)}</dl>
    <p className="locked-stock-status">{rowStatus(part)}</p>
    {part.isHeld && <p>Hold reason: {part.holdReason || 'No reason recorded'}</p>}
    <div><h3>WO / combo</h3><p>{(part.references ?? []).join(' · ') || 'No work-order references'}</p></div>
    <form onSubmit={event => { event.preventDefault(); save(); }}>
      <label>Build-priority note<textarea disabled={disabled} value={note} onChange={event => setNote(event.target.value)} maxLength={10000}/></label>
      <p className="help">Saved to the viewed baseline.</p>
      <ErrorText error={noteError}/>
      <button disabled={disabled}>Save note</button>
    </form>
    <div>
      <button disabled={disabled} onClick={hold}>{part.isHeld ? 'Release hold' : 'Hold part'}</button>
      <p className="help">Holds apply across baselines.</p>
    </div>
    {(part.resolutionError || part.warnings?.length > 0) && <div className="locked-warnings">
      <h3>Needs review</h3>
      {part.resolutionError && <p>{part.resolutionError}</p>}
      {part.warnings?.filter(warning => warning !== part.resolutionError).map((warning, index) => <p key={index}>{warning}</p>)}
    </div>}
    <details><summary>Part data and settings</summary>
      <p>Item {part.netSuitePart ?? 'unavailable'} · Plants {(part.plants ?? []).join(', ') || 'unavailable'}</p>
      <p>Stack {money(part.stackCostPerUnit)} · Material {part.material ?? 'unavailable'}</p>
      <p>Coverage {num(part.coveragePct)}% · First uncovered forecast month {part.firstUncoveredMonth ?? 'none'}</p>
      <p>Art Memo: {part.artMemo ?? 'Unavailable'}</p>
      <button disabled={busy} onClick={resolve}>Choose item / BOM / revision</button>
      <details><summary>Cost rates and work-order detail</summary><pre>{JSON.stringify({ rates: part.costRates, planning: part.planning }, null, 2)}</pre></details>
      <button disabled={disabled} onClick={retire}>{part.isRetiredFromFutureSnapshots ? 'Restore future carry-forward' : 'Retire future carry-forward'}</button>
      <p className="help">Retirement controls carry-forward into future baselines.</p>
    </details>
  </aside>;
}

function QueueChanges({ preview }) {
  const removals = preview.actions.filter(action => action.remove).length;
  const additions = preview.actions.filter(action => !action.remove && !action.rowId).length;
  return <>
    <p>{additions} add · {preview.actions.length - removals - additions} update · {removals} remove · {preview.skipped.length} skipped</p>
    <div className="abc-table abc-preview-list"><table>
      <thead><tr>{['Part', 'Change', 'Queue qty', 'ABC supplement', 'Supplement due'].map(label => <th key={label}>{label}</th>)}</tr></thead>
      <tbody>{preview.actions.map(action => <tr key={action.identity}>
        <td>{action.partNumber}</td><td>{action.remove ? 'Remove ABC supplement' : action.rowId ? 'Update queue row' : 'Add queue row'}</td>
        <td>{num(action.previousQuantity)} → {num(action.quantity)}</td><td>{num(action.supplement)}</td>
        <td>{action.supplement > 0 ? <>
          <strong>{action.firstNeedDate}</strong>
          {action.forecastPlant && <span className="locked-description">Toro {action.forecastPlant}{action.forecastShipDate ? ' · Ships ' + action.forecastShipDate : ''}</span>}
          <span className="locked-description">{{
            capped: '20-day cap', noUncoveredRequirement: 'No uncovered forecast · 20-day limit',
            urgent: 'Overdue or unscheduled forecast',
          }[action.forecastDateReason] ?? (action.dateFallback ? 'First need defaults to today' : '')}</span>
        </> : '—'}</td>
      </tr>)}</tbody>
    </table></div>
    {preview.skipped.length > 0 && <details><summary>Skipped parts ({num(preview.skipped.length)})</summary>
      <ul>{preview.skipped.map((row, index) => <li key={index}>{row.partNumber}: {row.reason}</li>)}</ul>
    </details>}
  </>;
}

function PriorityReport({ rows, notes, snapshot, scope, today }) {
  return <div className="abc-print-report">
    <h1>Locked ABC build priority</h1><p>{snapshot?.label} · {scope} · {today}</p>
    <table><thead><tr>{['Part', 'Class', 'On hand', 'Net available', 'WIP', 'Reorder', 'Safety', 'Safety gap before WIP', 'WO / Combo', 'Priority note'].map(label => <th key={label}>{label}</th>)}</tr></thead>
      <tbody>{rows.map(row => <tr key={row.partNumber}>
        <td>{row.partNumber}</td><td>{row.abcClass}</td>
        {['onHand', 'availableSupply', 'onOrder', 'reorderPoint', 'safetyStock', 'shortageQty'].map(field => <td key={field}>{num(row[field])}</td>)}
        <td>{(row.references ?? []).join('; ')}</td><td>{notes.get(partKey(row.partNumber)) ?? ''}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function LockedAbcDashboard() {
  const [data, setData] = useState(null);
  const [baselineId, setBaselineId] = useState('');
  const [activeId, setActiveId] = useState(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [tab, setTab] = useState('standard');
  const [view, setView] = useState('priority');
  const [search, setSearch] = useState('');
  const [cls, setClass] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [sort, setSort] = useState({ field: 'shortageQty', desc: true });
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState(null);
  const [notes, setNotes] = useState(new Map());
  const [history, setHistory] = useState([]);
  const [note, setNote] = useState('');
  const [dialog, setDialog] = useState(null);
  const [resolve, setResolve] = useState(null);
  const [preview, setPreview] = useState(null);
  const [stalePreview, setStalePreview] = useState(false);
  const [mode, setMode] = useState('reorderPoint');
  const [password, setPassword] = useState('');
  const [ack, setAck] = useState(false);
  const [reason, setReason] = useState('');
  const [noteError, setNoteError] = useState('');
  const partTrigger = useRef(null);
  const searchRef = useRef(null);

  useEffect(() => {
    let live = true;
    const query = new URLSearchParams({ snapshotId: baselineId });
    Promise.all([
      api(endpoint + '?' + query), api(endpoint + '/notes?' + query), api(endpoint + '/kpis'),
    ]).then(([dashboard, result, kpis]) => {
      if (!live) return;
      setData(dashboard);
      if (!baselineId) setActiveId(dashboard.snapshot?.id ?? null);
      setNotes(new Map(result.notes.map(row => [partKey(row.partNumber), row.note])));
      setHistory(kpis.history);
    }).catch(cause => {
      if (live) setLoadError(cause.message);
    }).finally(() => {
      if (live) setLoading(false);
    });
    return () => { live = false; };
  }, [baselineId, revision]);

  function refresh(id = baselineId) {
    setLoadError('');
    setLoading(true);
    setBaselineId(id);
    setRevision(value => value + 1);
  }

  async function action(run, reportError = cause => setError(cause?.message ?? '')) {
    setPending(true);
    reportError(null);
    setMessage('');
    try { await run(); }
    catch (cause) { reportError(cause); }
    finally { setPending(false); }
  }

  const snapshot = data?.snapshot;
  const busy = pending || loading;
  const locked = !snapshot || !data?.enabled || Boolean(loadError);
  const blockingIssues = data?.issues?.filter(issue => issue.blocksActions) ?? [];
  const scope = scopes[tab];
  const scopeRows = (data?.rows ?? []).filter(row => row.isOutsourced === (tab === 'outsourced'));
  const matchingRows = scopeRows.filter(row => {
    const text = (row.partNumber + ' ' + (row.description ?? '')).toLowerCase();
    return (!search || text.includes(search.trim().toLowerCase())) && (!cls || row.abcClass === cls)
      && ({
        all: true, priority: priority(row), held: row.isHeld, review: row.warnings?.length || row.resolutionError,
        retired: row.isRetiredFromFutureSnapshots,
      })[view];
  }).sort((a, b) => compareRows(a, b, sort.field, sort.desc));
  const rowsToPrint = matchingRows.filter(priority);
  const pages = Math.max(1, Math.ceil(matchingRows.length / pageSize));
  const visiblePage = Math.min(page, pages);
  const current = scopeRows.find(row => row.partNumber === selected);
  const columns = expanded ? [...stockColumns, ...detailColumns] : stockColumns;

  function openDialog(name) {
    setError('');
    setPreview(null);
    setPassword('');
    setAck(false);
    setReason('');
    setDialog(name);
  }

  function closeDialog() {
    setDialog(null);
    setPreview(null);
    setPassword('');
    setError('');
  }

  function openPart(row, trigger) {
    partTrigger.current = trigger;
    setSelected(row.partNumber);
    setNote(notes.get(partKey(row.partNumber)) ?? '');
    setNoteError('');
  }

  function closePart() {
    setSelected(null);
    if (partTrigger.current?.isConnected) partTrigger.current.focus();
    else searchRef.current?.focus();
  }

  function loadQueuePreview(nextMode) {
    setMode(nextMode);
    setPreview(null);
    setStalePreview(false);
    return action(async () => {
      const result = await post(endpoint + '/queue/preview', { snapshotId: snapshot.id, tab, mode: nextMode });
      setPreview({ ...result, requestId: crypto.randomUUID() });
    });
  }

  function changeBaseline(value) {
    if (value === baselineId) return;
    setSelected(null);
    setPage(1);
    refresh(value);
  }

  function makeActive() {
    action(async () => {
      await post(endpoint + '/activate', { snapshotId: snapshot.id });
      closeDialog();
      setMessage('Active baseline updated.');
      refresh('');
    });
  }

  function savePartState(kind, enabled, reason = '') {
    action(async () => {
      await post(endpoint + '/state', { kind, partNumber: current.partNumber, snapshotId: snapshot.id, enabled, reason });
      closeDialog();
      setMessage(kind === 'holds' ? (enabled ? 'Part placed on hold.' : 'Hold released.') : 'Future carry-forward updated.');
      refresh();
    });
  }

  function saveNote() {
    action(async () => {
      await post(endpoint + '/notes', { snapshotId: snapshot.id, partNumber: current.partNumber, note });
      setMessage('Priority note saved.');
      refresh();
    }, cause => setNoteError(cause?.message ?? ''));
  }

  function exportLink(mode, label, exportScope) {
    const params = new URLSearchParams({ tab, mode, snapshotId: snapshot?.id ?? '' });
    if (exportScope) params.set('scope', exportScope);
    const href = endpoint + '/export?' + params;
    const operational = ['produce', 'expedite', 'art-memo'].includes(mode);
    return <button key={label} disabled={busy || !snapshot || Boolean(loadError) || operational && (locked || blockingIssues.length > 0)}
      onClick={() => action(() => downloadCsv(href))}>{label}</button>;
  }

  function printReport() {
    closeDialog();
    // Let React remove the modal before the browser lays out the report.
    requestAnimationFrame(() => window.print());
  }

  const dialogTitle = {
    baselines: 'Manage baselines', sources: 'Import status', reports: 'Reports & exports',
    queue: 'Review queue top-up', snapshot: 'Review new ABC baseline',
    hold: current?.isHeld ? 'Release hold' : 'Hold part',
    retire: current?.isRetiredFromFutureSnapshots ? 'Restore future carry-forward' : 'Retire future carry-forward',
  }[dialog];

  return <div className="abc-module locked-abc">
    <header className="locked-line locked-between locked-heading">
      <h1>Locked ABC</h1>
      <div className="locked-line"><button disabled={busy} onClick={() => refresh()}>Refresh</button>
        <button disabled={!data} onClick={() => openDialog('reports')}>Reports &amp; exports</button></div>
    </header>
    <ErrorText error={loadError}/>
    {!dialog && <ErrorText error={error}/>}
    {message && <p className="locked-notice" role="status">{message}</p>}
    {loading && <p role="status" className="help">Loading Locked ABC…</p>}
    {data && <>
      <div className="locked-pane locked-baseline locked-line locked-between">
        <div className="locked-line">{snapshot ? <>
          <span className="locked-chip">{snapshot.id === activeId ? 'Active baseline' : 'Viewing historical baseline'}</span>
          <strong>{snapshot.label}</strong>
          <span className="help">Original basis: {snapshot.costBasis === 'averageCost' ? 'Average Cost' : 'Stack Cost'}</span>
        </> : <strong>No locked baseline</strong>}</div>
        <div className="locked-line">
          <button onClick={() => openDialog('sources')}>Import status{data.issues?.length ? ' · ' + num(data.issues.length) : ''}</button>
          <button disabled={busy} onClick={() => openDialog('baselines')}>Manage baselines</button>
        </div>
      </div>
      {!data.enabled && <p className="locked-notice">Review the transferred baseline and enable operations in Manage baselines.</p>}
      {blockingIssues.length > 0 && <p className="locked-notice">Import issues block queue changes and operational exports. Open Import status for details.</p>}
      {!snapshot && <p>Create a Stack Cost baseline in Manage baselines or transfer JITFormat history under Snapshots &amp; imports.</p>}
      {snapshot && <div className="locked-workspace" aria-busy={loading}>
        <div className="locked-line locked-between">
          <nav aria-label="ABC scope">{Object.entries(scopes).map(([key, label]) => <button key={key} aria-pressed={tab === key} onClick={() => {
            setTab(key); setSelected(null); setPage(1);
          }}>{label}</button>)}</nav>
          <button className="locked-primary" disabled={busy || locked || blockingIssues.length > 0} onClick={() => {
            openDialog('queue');
            loadQueuePreview(mode);
          }}>Review {scope} queue top-up</button>
        </div>
        <div className={'locked-layout' + (current ? ' has-part' : '')}>
          <div className="locked-pane locked-parts">
            <div className="locked-grid-controls">
              <nav aria-label="Part views">{Object.entries(views).map(([key, label]) => <button key={key} aria-pressed={view === key} onClick={() => {
                setView(key); setPage(1);
              }}>{label}</button>)}</nav>
              <div className="locked-line locked-between">
                <div className="locked-line">
                  <input ref={searchRef} aria-label="Search parts" value={search} placeholder="Part or description" onChange={event => { setSearch(event.target.value); setPage(1); }}/>
                  <label className="locked-line">Class <select value={cls} onChange={event => { setClass(event.target.value); setPage(1); }}>
                    <option value="">All</option>{['A', 'B', 'C', 'C0'].map(value => <option key={value}>{value}</option>)}
                  </select></label>
                </div>
                <button aria-pressed={expanded} onClick={() => {
                  if (expanded && detailColumns.some(([field]) => field === sort.field)) setSort({ field: 'shortageQty', desc: true });
                  setExpanded(!expanded);
                  setPage(1);
                }}>Detailed columns</button>
              </div>
            </div>
            <LockedParts rows={matchingRows.slice((visiblePage - 1) * pageSize, visiblePage * pageSize)} columns={columns}
              sort={sort} setSort={value => { setSort(value); setPage(1); }} current={current} open={openPart} notes={notes}/>
            <div className="locked-line locked-between locked-grid-footer">
              <span className="help" role="status">{matchingRows.length ? num(matchingRows.length) + ' matching · ' + num(scopeRows.length) + ' ' + scope + ' parts' : 'No parts match this view.'}</span>
              {pages > 1 && <div className="locked-line" aria-label="Parts pagination">
                <button disabled={visiblePage <= 1} onClick={() => setPage(visiblePage - 1)}>Previous</button>
                <span>Page {visiblePage} of {pages}</span>
                <button disabled={visiblePage >= pages} onClick={() => setPage(visiblePage + 1)}>Next</button>
              </div>}
            </div>
          </div>
          {current && <LockedPart part={current} note={note} setNote={setNote} noteError={noteError}
            busy={busy || Boolean(loadError)} disabled={busy || locked} close={closePart} resolve={() => setResolve(current.partNumber)}
            hold={() => openDialog('hold')} retire={() => openDialog('retire')} save={saveNote}/>}
        </div>
      </div>}
      <PriorityReport rows={rowsToPrint} notes={notes} snapshot={snapshot} scope={scope} today={data.today}/>
    </>}
    {resolve && <PartSelection partNumber={resolve} onClose={() => setResolve(null)} onSaved={() => { setResolve(null); refresh(); }}/>}
    {dialog && data && <Dialog key={dialog} title={dialogTitle} close={closeDialog} pending={pending} error={error}>
      {dialog === 'baselines' && <>
        <label>Viewing <select value={baselineId} disabled={busy} onChange={event => changeBaseline(event.target.value)}>
          <option value="">Active baseline</option>
          {data.snapshots.map(item => <option key={item.id} value={item.id}>
            {item.label} · {item.costBasis === 'averageCost' ? 'Average Cost' : 'Stack Cost'} · {new Date(item.createdAt).toLocaleString()}{item.id === activeId ? ' · Active' : ''}
          </option>)}
        </select></label>
        {loading && <p role="status">Loading baseline…</p>}
        <ErrorText error={loadError}/>
        <div className="locked-line">
          <button disabled={busy || locked || snapshot.id === activeId} onClick={makeActive}>Make viewed baseline active</button>
          <button disabled={busy || !data.enabled || Boolean(loadError)} onClick={() => action(async () => {
            const result = await post(endpoint + '/snapshot/preview', {});
            openDialog('snapshot');
            setPreview(result);
          })}>Preview new lock</button>
        </div>
        {!data.enabled && <form onSubmit={event => { event.preventDefault(); action(async () => {
          await post(endpoint + '/migration/enable', { password });
          closeDialog();
          setMessage('Baseline verified. Operational actions enabled.');
          refresh();
        }); }}>
          <h3>Verify transferred baseline</h3>
          <p>{data.migrationReport?.reconciled ? 'All original snapshot rows reconciled against the transfer package.' : 'Review reconciliation before enabling operations.'}</p>
          {data.migrationReport && <p>{num(data.migrationReport.snapshots)} snapshots · {num(data.migrationReport.rows)} locked rows · {num(data.migrationReport.holds)} holds · {num(data.migrationReport.notes)} notes · {num(data.migrationReport.kpis)} KPI observations</p>}
          <label>Snapshot password<input type="password" value={password} autoComplete="off" onChange={event => setPassword(event.target.value)}/></label>
          <button disabled={busy || !password || Boolean(loadError)}>Confirm baseline and enable operations</button>
        </form>}
      </>}
      {dialog === 'snapshot' && preview && <>
        <p>{num(preview.currentRowCount)} current parts · {num(preview.carriedForwardCount)} carried C0 · {num(preview.retiredExcludedCount)} retired excluded · {num(preview.unresolvedCount)} unresolved</p>
        <p>Current Stack Cost determines the class and thresholds. The baseline fixes the part list, class, safety stock, and reorder point.</p>
        {preview.duplicate && <label className="locked-line"><input type="checkbox" checked={ack} onChange={event => setAck(event.target.checked)}/> Acknowledge an existing lock for the same data</label>}
        <label>Snapshot password<input type="password" value={password} autoComplete="off" onChange={event => setPassword(event.target.value)}/></label>
        <button className="locked-primary" disabled={busy || !password || preview.unresolvedCount > 0 || preview.duplicate && !ack}
          onClick={() => action(async () => {
            await post(endpoint + '/snapshot', { token: preview.token, password, acknowledgeDuplicate: ack });
            closeDialog(); setSelected(null); setPage(1);
            setMessage('New ABC baseline locked and active.');
            refresh('');
          })}>Lock and activate baseline</button>
      </>}
      {dialog === 'sources' && <>
        <p>Calculation date {data.today} · Shipments {data.start} through {data.today}</p>
        <dl className="locked-values">{Object.entries(data.sourceStatus ?? {}).map(([key, value]) => {
          const importedAt = (Array.isArray(value) ? value.at(-1) : value)?.importedAt;
          return <React.Fragment key={key}><dt>{{ parts: 'Parts and inventory', history: 'Toro Ship History', sales: 'Open orders', forecast: 'Toro Forecast', planning: 'Production Planning' }[key] ?? key}</dt>
            <dd>{importedAt ? new Date(importedAt).toLocaleString() : 'Not loaded'}</dd></React.Fragment>;
        })}</dl>
        <p className="help">The viewed baseline supplies the part list, class, reorder point, and safety stock. Inventory, Stack Cost, orders, shipments, forecast, and planning use current imports.</p>
        {data.issues?.length > 0 && <ul className="locked-issues">{data.issues.map((issue, index) => <li key={index}>
          {issue.blocksActions && <strong>Blocks actions · </strong>}{issue.partNumber && issue.partNumber + ' · '}{issue.reason}
        </li>)}</ul>}
      </>}
      {dialog === 'queue' && <>
        <p><strong>All {scope} parts</strong> · {snapshot?.label}</p>
        <p className="help">Queue top-up uses the full scope. Manual and forecast demand are preserved. Obsolete ABC supplements can be removed.</p>
        <div className="locked-line"><label>Queue threshold <select value={mode} disabled={pending} onChange={event => loadQueuePreview(event.target.value)}>
          {Object.entries(thresholds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label><button disabled={pending} onClick={() => loadQueuePreview(mode)}>Refresh preview</button></div>
        {pending && !preview && <p role="status">Preparing queue preview…</p>}
        {preview && <QueueChanges preview={preview}/>}
        <button className="locked-primary" disabled={busy || !preview || stalePreview} onClick={() => action(async () => {
          await post(endpoint + '/queue/apply', { token: preview.token, requestId: preview.requestId });
          closeDialog(); setMessage('ABC queue supplements updated.'); refresh();
        }, cause => {
          setError(cause?.message ?? '');
          if (cause?.status === 409) setStalePreview(true);
        })}>Apply {scope} queue changes</button>
      </>}
      {dialog === 'reports' && <>
        <p><strong>{scope}</strong> · {snapshot?.label ?? 'No locked baseline'}</p>
        <h3>CSV exports · all {scope} parts</h3>
        <div className="locked-line">{exportLink('table', 'Table CSV')}{exportLink('costing', 'Costing CSV')}{exportLink('produce', 'Produce CSV')}
          {exportLink('expedite', 'Expedite CSV')}{exportLink('art-memo', 'Art Memo CSV')}{exportLink('art-memo', 'Incorrect Art Memos only', 'incorrect')}</div>
        {blockingIssues.length > 0 && <p className="help">Resolve the blockers under Import status to run operational exports.</p>}
        <button disabled={busy || !snapshot || Boolean(loadError)} onClick={printReport}>Print filtered priority report · {num(rowsToPrint.length)} parts</button>
        <details><summary>Physical stock health</summary>
          <Kpis rows={data.rows} history={history} tab={tab}/>
          <button disabled={busy || locked} onClick={() => action(async () => {
            await post(endpoint + '/kpis/capture', { snapshotId: snapshot.id });
            closeDialog(); setMessage('Physical stock KPI observations captured.'); refresh();
          })}>Capture daily KPIs for both scopes</button>
        </details>
      </>}
      {dialog === 'hold' && current && <>
        <p><strong>{current.partNumber}</strong> · Holds apply across baselines.</p>
        {!current.isHeld && <label>Hold reason<input value={reason} onChange={event => setReason(event.target.value)}/></label>}
        <div className="locked-line"><button disabled={pending} onClick={closeDialog}>Cancel</button>
          <button className="locked-primary" disabled={busy || locked} onClick={() => savePartState('holds', !current.isHeld, reason)}>{current.isHeld ? 'Release hold' : 'Save hold'}</button></div>
      </>}
      {dialog === 'retire' && current && <>
        <p><strong>{current.partNumber}</strong> · This controls carry-forward into future baselines when the part is absent from current shipment history.</p>
        <div className="locked-line"><button disabled={pending} onClick={closeDialog}>Cancel</button>
          <button className="locked-primary" disabled={busy || locked} onClick={() => savePartState('retirements', !current.isRetiredFromFutureSnapshots)}>{dialogTitle}</button></div>
      </>}
    </Dialog>}
  </div>;
}
