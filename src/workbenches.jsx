import React, { useEffect, useRef, useState } from 'react';
import { shipViaOptions, toroShipmentMethod } from '../shared/ship-via.js';
import { INTIMIDATOR_CUSTOMER, toroShipmentCustomer } from '../shared/sales-customers.js';
import { addDays, chicagoDate, parseSalesDate, isoDate, formatSalesDate } from '../shared/sales-dates.js';

async function api(path, options) {
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error ?? 'The request failed.'), { status: response.status });
  return result;
}
const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const fields = {
  ship_date: 'Ship Date', delivery_requested: 'Delivery Requested', document_number: 'Document Number', name: 'Customer', upc_code: 'UPC Code',
  toro_prod_line: 'Toro Prod Line #', ship_via: 'Ship Via', quantity: 'Quantity',
  quantity_fulfilled_received: 'Quantity Fulfilled/Received', item: 'Item', internal_id: 'Internal ID', line_id: 'Line ID',
  location: 'Location', shipping_address: 'Shipping Address', status: 'Status', associated_print_work_order: 'Associated Print/Work Order', memo_main: 'Memo (Main)',
};
const editable = ['ship_via', 'toro_prod_line', 'ship_date'];
const salesColumns = [
  ['document_number', 'Order', 6.5], ['name', 'Customer', 9], ['item', 'Item', 8],
  ['quantity', 'Qty', 4], ['ship_date', 'Ship Date', 9], ['delivery_requested', 'Delivery Requested', 7],
  ['ship_via', 'Ship Via', 10.5], ['toro_prod_line', 'Toro Prod Line #', 8], ['queue', 'Queue', 6.5],
  ['memo_main', 'Memo (Main)', 10],
];
const extraSalesColumns = [
  ['quantity_fulfilled_received', 'Fulfilled / Received', 7], ['status', 'Status', 8], ['line_id', 'Line ID', 5],
  ['internal_id', 'Internal ID', 6], ['upc_code', 'UPC Code', 8], ['location', 'Location', 8],
  ['associated_print_work_order', 'Print / Work Order', 8], ['shipping_address', 'Shipping Address', 13],
];
const pageSize = 50;
function Pagination({ page, setPage, total }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return <div className="pagination"><span>{total.toLocaleString()} matching rows · Page {page} of {pages}</span>
    <button disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
    <button disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</button></div>;
}
function sortRows(rows, sort, getValue) {
  return [...rows].sort((a, b) => {
    let av = getValue(a, sort.field) ?? '', bv = getValue(b, sort.field) ?? '';
    if (['ship_date', 'delivery_requested'].includes(sort.field)) {
      const date = v => parseSalesDate(v)?.getTime() ?? Infinity;
      av = date(av); bv = date(bv);
    } else if (['quantity', 'quantity_fulfilled_received', 'line_id', 'internal_id'].includes(sort.field)) {
      av = av === '' ? Infinity : Number(av); bv = bv === '' ? Infinity : Number(bv);
    }
    const result = typeof av === 'number' ? (av < bv ? -1 : av > bv ? 1 : 0) : String(av).localeCompare(String(bv), undefined, { numeric: true });
    return sort.direction === 'asc' ? result : -result;
  });
}
function SortHeading({ field, label, sort, change, className }) {
  return <th scope="col" className={className} aria-sort={sort.field === field ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}>
    <button className="column-sort" onClick={() => change({ field, direction: sort.field === field && sort.direction === 'asc' ? 'desc' : 'asc' })}>{label}{sort.field === field ? sort.direction === 'asc' ? ' ↑' : ' ↓' : ''}</button>
  </th>;
}
function EditCell({ row, field, save, pending }) {
  const [value, setValue] = useState(row[field] ?? '');
  useEffect(() => setValue(row[field] ?? ''), [row[field], row.row_id]);
  const staged = Object.hasOwn(row.proposed, field);
  const canSave = field === 'ship_date'
    ? Boolean(parseSalesDate(value)) && (value !== row[field] || row.provenance[field] !== 'manual')
    : value !== (row[field] ?? '');
  return <div className="edit-cell">
    <span className="original" title={`Original: ${row.original[field] || '—'}`}>Original: {row.original[field] || '—'}</span>
    {field === 'ship_via' ? <select aria-label={`${fields[field]} for order ${row.document_number} line ${row.line_id}`} value={shipViaOptions.includes(value) ? value : ''} disabled={pending} onChange={e => setValue(e.target.value)}>
      {!shipViaOptions.includes(value) && <option value="" disabled>{value ? `Current: ${value} — choose an option` : 'Choose Ship Via'}</option>}
      {shipViaOptions.map(option => <option key={option} value={option}>{option}</option>)}
    </select> : field === 'ship_date' ? <input type="date" aria-label={`${fields[field]} for order ${row.document_number} line ${row.line_id}`} value={parseSalesDate(value) ? isoDate(parseSalesDate(value)) : ''} disabled={pending} onChange={e => setValue(e.target.value ? formatSalesDate(parseSalesDate(e.target.value)) : '')} /> : <input aria-label={`${fields[field]} for order ${row.document_number} line ${row.line_id}`} value={value} disabled={pending} onChange={e => setValue(e.target.value)} />}
    <div className="cell-actions"><button disabled={pending || !canSave} onClick={() => save(row.row_id, field, value)}>Save</button>
      <button disabled={pending || !staged} onClick={() => save(row.row_id, field, null)}>Revert</button>
      {staged && <span className="badge">{{ manual: 'Manual', windom: 'Windom', exmark: 'Exmark', tomah: 'Tomah', plymouth: 'Plymouth', intimidator: 'Intimidator', juarez1030: 'Juarez 1030', juarez1029: 'Juarez 1029' }[row.provenance[field]] ?? 'Auto'} proposal</span>}</div>
  </div>;
}
function SalesLineDetails({ row, close }) {
  const dialog = useRef(null);
  useEffect(() => { dialog.current.showModal(); }, []);
  return <dialog ref={dialog} className="modal panel sales-line-details" aria-labelledby="sales-line-title" onClose={close}>
    <div className="sales-line-heading">
      <h2 id="sales-line-title">Order {row.document_number || '—'} · Line {row.line_id || '—'}</h2>
      <button autoFocus onClick={() => dialog.current.close()}>Close</button>
    </div>
    <h3>Memo (Main)</h3>
    <p className="sales-line-memo">{row.memo_main || 'No memo'}</p>
    <dl className="sales-line-fields">
      {Object.entries(fields).filter(([field]) => !['document_number', 'line_id', 'memo_main'].includes(field)).map(([field, label]) => <div key={field}>
        <dt>{label}</dt>
        <dd>{row[field] || '—'}{editable.includes(field) && row.original[field] !== row[field] && <span className="original">Original: {row.original[field] || '—'}</span>}</dd>
      </div>)}
    </dl>
  </dialog>;
}
function SalesLineTable({ rows, sort, setSort, save, pending, revision, showAllColumns }) {
  const [detail, setDetail] = useState(null);
  const columns = showAllColumns ? [...salesColumns, ...extraSalesColumns] : salesColumns;
  const minWidth = columns.reduce((width, [, , columnWidth]) => width + columnWidth, 0);

  function openDetails(event, row) {
    event.currentTarget.focus({ preventScroll: true });
    setDetail(row);
  }

  function renderCell(row, field) {
    const detailLabel = `Order ${row.document_number || '—'} line ${row.line_id || '—'}`;
    if (field === 'document_number') return <>
      <button type="button" className="sales-detail-button" aria-haspopup="dialog" aria-label={`${detailLabel} details`}
        title={row.document_number || undefined} onClick={event => openDetails(event, row)}>
        {row.document_number || '—'}
      </button>
      <span className="sales-line-number">Line {row.line_id || '—'}</span>
    </>;
    if (field === 'memo_main' && row.memo_main?.trim()) return <button type="button" className="sales-detail-button sales-memo-preview"
      aria-haspopup="dialog" aria-label={`Read memo for ${detailLabel}`} onClick={event => openDetails(event, row)}><span>{row.memo_main}</span></button>;
    if (field === 'queue') return <div className="sales-queue-badges">
      {row.changed && <span className="badge">Changed</span>}
      {row.unknown && <span className="badge warning">Unknown</span>}
      {row.conflict && <span className="badge warning">Blocked</span>}
      {row.review && <span className="badge">Scheduling: {row.review.status}</span>}
    </div>;
    if (editable.includes(field)) return <EditCell key={`${row.row_id}-${field}-${revision}`} row={row} field={field} save={save} pending={pending} />;
    return <span className="sales-cell-value" title={row[field] || undefined}>{row[field]?.trim() || '—'}</span>;
  }

  return <>
    <div className="table-scroll sales-table-scroll" role="region" aria-label="Sales order lines" tabIndex={0}>
      <table className="sales-table" style={{ minWidth: `${minWidth}rem` }}>
        <caption className="sr-only">Sales order lines and proposed updates</caption>
        <colgroup>{columns.map(([field, , width]) => <col key={field} style={{ width: `${width}rem` }} />)}</colgroup>
        <thead><tr>{columns.map(([field, label]) => field === 'queue' ? <th key={field} scope="col">{label}</th> :
          <SortHeading key={field} field={field} label={label} sort={sort} change={setSort} className={`field-${field}`} />)}</tr></thead>
        <tbody>{rows.map(row => <tr key={row.row_id} className={row.changed ? 'changed-row' : ''}>
          {columns.map(([field]) => <td key={field} className={`field-${field}`}>{renderCell(row, field)}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
    {detail && <SalesLineDetails row={detail} close={() => setDetail(null)} />}
  </>;
}
const monthLabel = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dayLabel = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'UTC' });
const lineLabel = count => `${count.toLocaleString()} ${count === 1 ? 'line' : 'lines'}`;
function initialShipmentMonth(days) {
  const today = chicagoDate(), month = today.slice(0, 7);
  if (days.some(day => day.date.startsWith(month))) return `${month}-01`;
  const closest = days.find(day => day.date >= today) ?? days.at(-1);
  return closest ? `${closest.date.slice(0, 7)}-01` : `${month}-01`;
}
function ShipmentCalendar({ month, setMonth, days, renderDay }) {
  const first = parseSalesDate(month);
  const monthAt = offset => new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + offset, 1));
  const previous = monthAt(-1), next = monthAt(1);
  const dayCount = addDays(next, -1).getUTCDate();
  const shipments = new Map(days.map(day => [day.date, day]));
  return <div aria-label="Shipment calendar">
    <div className="shipment-calendar-nav">
      <button type="button" aria-label="Previous month" disabled={previous.getUTCFullYear() < 1900} onClick={() => setMonth(isoDate(previous))}>‹</button>
      <h3 aria-live="polite">{monthLabel.format(first)}</h3>
      <button type="button" aria-label="Next month" disabled={next.getUTCFullYear() > 9999} onClick={() => setMonth(isoDate(next))}>›</button>
    </div>
    <div className="shipment-calendar-days">
      {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => <span key={day}>{day}</span>)}
      {Array.from({ length: first.getUTCDay() }, (_, index) => <span key={`blank-${index}`} />)}
      {Array.from({ length: dayCount }, (_, index) => {
        const date = addDays(first, index), key = isoDate(date), shipment = shipments.get(key);
        return shipment ? renderDay(date, shipment) : <span key={key} className="shipment-empty-day">{index + 1}</span>;
      })}
    </div>
  </div>;
}
function ToroShipmentDialog({ calendar, close, selectShipment }) {
  const dialog = useRef(null);
  const [month, setMonth] = useState(() => initialShipmentMonth(calendar.days));
  useEffect(() => { dialog.current.showModal(); }, []);
  return <dialog ref={dialog} className="modal panel toro-shipment-dialog" aria-labelledby="toro-shipment-title" onClose={close}>
    <div className="toro-shipment-heading">
      <h2 id="toro-shipment-title">Toro Shipment Calendar</h2>
      <button autoFocus onClick={() => dialog.current.close()}>Close</button>
    </div>
    {calendar.days.length ? <ShipmentCalendar month={month} setMonth={setMonth} days={calendar.days}
      renderDay={(date, day) => <div key={day.date} className="toro-shipment-day" role="group" aria-label={dayLabel.format(date)}>
        <span aria-hidden="true">{date.getUTCDate()}</span>
        {day.groups.map(group => <button type="button" className="toro-shipment-bubble" key={JSON.stringify([group.plant, group.method])}
          onClick={() => {
            dialog.current.close();
            selectShipment({ date: day.date, plant: group.plant, method: group.method });
          }}>
          {group.plant} - {group.lineCount.toLocaleString()} - {group.method}
        </button>)}
      </div>} /> : <p>No Toro sales order lines have a valid Ship Date.</p>}
    {(calendar.review.length > 0 || calendar.undatedLineCount > 0) && <div className="toro-shipment-review">
      <h3>Needs review</h3>
      {calendar.undatedLineCount > 0 && <p>{lineLabel(calendar.undatedLineCount)} without a valid Ship Date.</p>}
      {calendar.review.length > 0 && <div className="table-scroll"><table>
        <thead><tr><th scope="col">Ship Date</th><th scope="col">Plant or customer</th><th scope="col">Lines</th><th scope="col">Issue</th></tr></thead>
        <tbody>{calendar.review.map(entry => <tr key={JSON.stringify([entry.date, entry.label, entry.issue])}>
          <td>{formatSalesDate(parseSalesDate(entry.date))}</td><td>{entry.label}</td>
          <td>{entry.lineCount.toLocaleString()}</td><td>{entry.issue}</td>
        </tr>)}</tbody>
      </table></div>}
    </div>}
  </dialog>;
}
function MoveShipmentDialog({ data, close, load, report }) {
  const dialog = useRef(null);
  const [customer, setCustomer] = useState(''), [month, setMonth] = useState('');
  const [source, setSource] = useState(null), [destination, setDestination] = useState('');
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  const days = Object.hasOwn(data.shipments, customer) ? data.shipments[customer] : [];
  const validDestination = parseSalesDate(destination);
  useEffect(() => { dialog.current.showModal(); }, []);
  function selectCustomer(name, queue = data) {
    setCustomer(name);
    setMonth(initialShipmentMonth(Object.hasOwn(queue.shipments, name) ? queue.shipments[name] : []));
    setSource(null);
    setDestination('');
  }
  async function submit(event) {
    event.preventDefault();
    if (pending || !source || !validDestination || destination === source.date) return;
    setPending(true);
    setError('');
    try {
      const { moved } = await post('/api/sales-orders/move-shipment', {
        revision: data.revision, customer, sourceDate: source.date, destinationDate: destination, token: source.token,
      });
      const reloaded = await load().then(() => true, () => false);
      report(`Moved ${lineLabel(moved)} to ${formatSalesDate(validDestination)}.${reloaded ? '' : ' The workbench could not reload.'}`);
      dialog.current.close();
    } catch (e) {
      setError(e.message);
      if (e.status === 409) {
        selectCustomer('');
        try {
          const queue = await load();
          if (queue.customers.includes(customer)) selectCustomer(customer, queue);
        } catch {
          setError(`${e.message} The workbench could not reload.`);
        }
      }
    } finally {
      setPending(false);
    }
  }
  return <dialog ref={dialog} className="modal panel shipment-dialog" aria-labelledby="move-shipment-title"
    onClose={close} onCancel={event => { if (pending) event.preventDefault(); }}>
    <h2 id="move-shipment-title">Move Shipment</h2>
    <form onSubmit={submit}>
      <fieldset disabled={pending}>
        <label>Customer
          <select autoFocus value={customer} onChange={event => { selectCustomer(event.target.value); setError(''); }}>
            <option value="">Choose a customer</option>
            {data.customers.map(name => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
        {customer && (days.length ? <ShipmentCalendar month={month} setMonth={setMonth} days={days}
          renderDay={(date, day) => <button key={day.date} type="button" aria-pressed={source?.date === day.date}
            aria-label={`${dayLabel.format(date)}, ${lineLabel(day.lineCount)}`} onClick={() => { setSource(day); setError(''); }}>
            {date.getUTCDate()}<span className="shipment-count">{day.lineCount.toLocaleString()}</span>
          </button>} /> : <p>No valid Ship Dates for this customer.</p>)}
        {source && <div className="shipment-destination">
          <p>Move {lineLabel(source.lineCount)} from <strong>{dayLabel.format(parseSalesDate(source.date))}</strong>
            {validDestination && <> to <strong>{dayLabel.format(validDestination)}</strong></>}.</p>
          <label>New Ship Date<input type="date" value={destination} onChange={event => setDestination(event.target.value)} /></label>
          {destination === source.date && <p>Choose a different Ship Date.</p>}
        </div>}
        <div className="toolbar">
          <button type="button" onClick={() => dialog.current.close()}>Cancel</button>
          <button type="submit" disabled={!source || !validDestination || destination === source.date}>Confirm move</button>
        </div>
      </fieldset>
    </form>
    {pending && <p role="status">Moving shipment…</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </dialog>;
}
export function SalesWorkbench() {
  const [data, setData] = useState(null), [error, setError] = useState(''), [message, setMessage] = useState('');
  const [customer, setCustomer] = useState(''), [state, setState] = useState('all'), [page, setPage] = useState(1);
  const [sort, setSort] = useState({ field: 'ship_date', direction: 'asc' }), [pending, setPending] = useState(false);
  const [showAllColumns, setShowAllColumns] = useState(false);
  const [preview, setPreview] = useState(null), [plantScope, setPlantScope] = useState('');
  const resetDialog = useRef(null);
  const [movingShipment, setMovingShipment] = useState(false), [showToroCalendar, setShowToroCalendar] = useState(false);
  const [shipmentFilter, setShipmentFilter] = useState(null);
  const shipmentFilterSummary = useRef(null);
  const plants = [
    ...[['windom', 'Windom', '02'], ['exmark', 'Exmark', '27'], ['tomah', 'Tomah', '06'], ['plymouth', 'Plymouth', '05']]
      .map(([key, name, suffix]) => [key, name, `Toro Company : The Toro Company - ${suffix}`]),
    ['intimidator', 'Intimidator', INTIMIDATOR_CUSTOMER],
    ['juarez1030', 'Juarez 1030', 'Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd 1030'],
    ['juarez1029', 'Juarez 1029', 'Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd. 1029'],
  ];
  const load = async () => { const result = await api('/api/sales-orders/queue'); setData(result); return result; };
  useEffect(() => { load().catch(e => setError(e.message)); }, []);
  useEffect(() => setPage(1), [customer, state]);
  useEffect(() => { if (shipmentFilter) shipmentFilterSummary.current?.focus(); }, [shipmentFilter]);
  async function mutate(action) {
    setPending(true); setError(''); setMessage('');
    try { await action(); await load(); }
    catch (e) { setError(e.message); await load().catch(() => {}); }
    finally { setPending(false); }
  }
  const save = (rowId, field, value) => mutate(() => post('/api/sales-orders/draft', { revision: data.revision, rowId, field, value }));
  const rows = sortRows((data?.rows ?? []).filter(r => (!customer || (r.name ?? '').toLowerCase().includes(customer.toLowerCase())) &&
    (!plantScope || r.name === plantScope && r.status === 'Pending Approval') &&
    (state === 'all' || state === 'changed' && r.changed || state === 'unknown' && r.unknown || state === 'conflict' && r.conflict) &&
    (!shipmentFilter || (
      toroShipmentCustomer(r.name)?.plant === shipmentFilter.plant &&
      toroShipmentMethod(r.ship_via) === shipmentFilter.method &&
      parseSalesDate(r.ship_date)?.getTime() === parseSalesDate(shipmentFilter.date).getTime()
    ))), sort, (r, f) => r[f]);
  const currentPage = Math.min(page, Math.max(1, Math.ceil(rows.length / pageSize)));
  return <section aria-labelledby="sales-workbench-title">
    <h1 id="sales-workbench-title">Sales Order Workbench</h1>
    <p>Review sales order lines and save proposed designation or shipping updates. New sales snapshots reset all saved edits.</p>
    <div className="toolbar">
      <label>Customer<input list="customers" placeholder="Search customers…" value={customer} onChange={e => setCustomer(e.target.value)} /></label>
      <datalist id="customers">{data?.customers.map(v => <option key={v} value={v} />)}</datalist>
      <label>Queue state<select value={state} onChange={e => setState(e.target.value)}><option value="all">All</option><option value="changed">Changed</option><option value="unknown">Unknown designation</option><option value="conflict">Conflicting orders</option></select></label>
      <label>Plant scope<select value={plantScope} onChange={e => { setPlantScope(e.target.value); setPage(1); }}><option value="">All</option>{plants.map(([key, name, suffix]) => <option key={key} value={suffix}>{name} Pending Approval</option>)}</select></label>
      {plants.map(([key, name, suffix]) => <button key={key} disabled={pending || !data || data.formatVersion !== 2} onClick={() => mutate(async () => {
        const result = await post(`/api/sales-orders/${key}/preview`, { revision: data.revision });
        setCustomer(''); setState('all'); setPlantScope(suffix); setShipmentFilter(null); setPage(1); setPreview({ ...result, key, name, revision: data.revision });
      })}>{name}</button>)}
      <button disabled={pending || !data} onClick={() => resetDialog.current.showModal()}>Refresh</button>
      <button disabled={pending || !data?.customers.length} aria-haspopup="dialog" onClick={() => {
        setMessage('');
        setMovingShipment(true);
      }}>Move Shipment</button>
      <button disabled={pending || !data} aria-haspopup="dialog" onClick={() => setShowToroCalendar(true)}>Toro Shipment Calendar</button>
      <a className="button-link" href="/api/sales-orders/export" download>Download updates ZIP ({data?.headerExportCount ?? 0} orders · {data?.lineExportCount ?? 0} lines)</a>
      <a href="/api/sales-orders/export/headers" download>Header CSV</a>
      <a href="/api/sales-orders/export/lines" download>Line CSV</a>
      <a href="/api/sales-orders/export/approvals" download>Approval CSV</a>
    </div>
    {movingShipment && <MoveShipmentDialog data={data} close={() => setMovingShipment(false)} load={load} report={setMessage} />}
    {showToroCalendar && <ToroShipmentDialog calendar={data.toroShipmentCalendar} close={() => setShowToroCalendar(false)}
      selectShipment={shipment => {
        setCustomer(''); setState('all'); setPlantScope(''); setPage(1);
        setShipmentFilter(shipment);
      }} />}
    <p className="help">To resolve a scheduling hold, save corrections in the queue, then run the plant preview and apply it again. Refresh restores the imported snapshot and clears all saved proposals and scheduling holds.</p>
    <dialog ref={resetDialog} className="modal panel" aria-labelledby="sales-reset-title">
      <h2 id="sales-reset-title">Restore imported sales orders?</h2>
      <p>This clears all saved sales order proposals and scheduling holds across all customers.</p>
      <div className="toolbar">
        <button autoFocus onClick={() => resetDialog.current.close()}>Cancel</button>
        <button onClick={() => {
          resetDialog.current.close();
          mutate(async () => {
            await post('/api/sales-orders/reset', { revision: data.revision });
            setCustomer(''); setState('all'); setPlantScope(''); setShipmentFilter(null); setPage(1);
            setSort({ field: 'ship_date', direction: 'asc' });
            setMessage('Restored the imported sales snapshot.');
          });
        }}>Discard changes and refresh</button>
      </div>
    </dialog>
    <p className="help">Extract the ZIP or download the CSVs directly. Link the header and line files by Internal ID. After verifying the updates, upload the Approval CSV separately to set orders to Pending Fulfillment.</p>
    {data && data.formatVersion !== 2 && <p className="warning">Import the new sales snapshot with Toro Prod Line #, Delivery Requested, and Memo (Main) to enable plant scheduling.</p>}
    {preview && <WindomReview preview={preview} error={error} pending={pending} close={() => setPreview(null)} apply={() => mutate(async () => {
      const result = await post(`/api/sales-orders/${preview.key}/apply`, { revision: preview.revision, token: preview.token });
      const unknownNote = ['exmark', 'tomah'].includes(preview.key) ? ` ${result.unknown} item lines had unknown designations.` : '';
      setPreview(null); setMessage(`${preview.name} applied: ${result.truck} truck orders, ${result.ups} UPS orders, ${result.manual} with manual Ship Via; ${result.held} orders held for review.${unknownNote}`);
    })} />}
    {error && <p className="error" role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    {!data && !error && <p role="status">Loading sales orders…</p>}
    {data && <>
      {data.conflicts.length > 0 && <details className="conflicts"><summary>{data.conflicts.length} blocked orders · {data.conflicts.filter(c => c.changed).length} have pending edits and are excluded from export</summary>
        <ul>{data.conflicts.map(c => <li key={c.internal_id}><strong>Internal ID {c.internal_id || '(missing)'}</strong>: {c.reasons?.join(' ')} {c.values.ship_via.length > 1 && `Conflicting Ship Via: ${c.values.ship_via.map(v => v || '(blank)').join(' / ')}.`}</li>)}</ul>
      </details>}
      {shipmentFilter && <div className="toolbar">
        <strong ref={shipmentFilterSummary} tabIndex={-1}>Shipment filter · {formatSalesDate(parseSalesDate(shipmentFilter.date))} · {shipmentFilter.plant} · {shipmentFilter.method}</strong>
        <button onClick={() => { setShipmentFilter(null); setPage(1); }}>Clear shipment filter</button>
      </div>}
      <div className="sales-table-toolbar">
        <label className="checkbox-label"><input type="checkbox" checked={showAllColumns} onChange={event => {
          setShowAllColumns(event.target.checked);
          if (!event.target.checked && extraSalesColumns.some(([field]) => field === sort.field)) setSort({ field: 'ship_date', direction: 'asc' });
        }} />Show all columns</label>
        <Pagination page={currentPage} setPage={setPage} total={rows.length} />
      </div>
      <SalesLineTable rows={rows.slice((currentPage - 1) * pageSize, currentPage * pageSize)} sort={sort} setSort={setSort}
        save={save} pending={pending} revision={data.revision} showAllColumns={showAllColumns} />
      {rows.length === 0 && <p>No sales order lines match this queue. Import a sales snapshot in Snapshots &amp; imports if needed.</p>}
      <Pagination page={currentPage} setPage={setPage} total={rows.length} />
    </>}
  </section>;
}

function WindomReview({ preview, error, pending, close, apply }) {
  const dialog = useRef(null);
  useEffect(() => { dialog.current.showModal(); }, []);
  return <dialog className="windom-review" ref={dialog} aria-labelledby="windom-review-title" onCancel={e => { e.preventDefault(); if (!pending) close(); }}>
    <h2 id="windom-review-title">{preview.name} preview</h2>
    <p>Calculated {preview.calculationDate} (Chicago). Next scheduled {preview.departureDay} departure {preview.nextShipment}. Transit uses business days and excludes weekends.</p>
    <p><strong>{preview.summary.orders} orders · {preview.summary.lines} lines · {preview.summary.truck} truck · {preview.summary.ups} UPS · {preview.summary.manual} manual Ship Via · {preview.summary.held} held</strong></p>
    {['exmark', 'tomah'].includes(preview.key) && <p>{preview.summary.unknown} item lines have unknown designations.</p>}
    <p>Apply keeps saved manual dates and designations and uses a saved Ship Via for the entire order. To resolve a hold, close the preview, save corrections in the queue, and run the plant preview again. Held orders stay blocked from export.</p>
    {error && <p className="error" role="alert">{error} Cancel this preview and run {preview.name} again.</p>}
    <div className="toolbar"><button disabled={pending} onClick={close}>Cancel preview</button><button disabled={pending || !preview.orders.length} onClick={apply}>Apply {preview.name} proposals and holds</button></div>
    {preview.orders.map(order => <details key={order.internalId} className={`panel ${order.held ? 'windom-held' : ''}`} open={order.held || order.warnings?.length > 0}>
      <summary>{order.documentNumber || order.internalId || '(missing order ID)'} · Internal ID {order.internalId || 'missing'} · {order.lines.length} lines · {order.held ? 'HELD' : order.method}</summary>
      {order.reasons.length > 0 && <ul>{order.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
      {order.warnings?.length > 0 && <ul className="warning">{order.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
      <div className="table-scroll"><table><thead><tr><th>Line / Item</th><th>Delivery Requested</th>{editable.map(f => <th key={f}>{fields[f]}</th>)}</tr></thead>
        <tbody>{order.lines.map(line => <tr key={line.rowId}><td>{line.lineId || '?'} / {line.item || line.upc || '—'}{line.manualDesignation && <p>Manual designation preserved</p>}{line.manualShipDate && <p>Manual Ship Date preserved</p>}{line.manualShipVia && <p>Manual Ship Via preserved</p>}</td><td>{line.deliveryRequested || '—'}</td>{editable.map(f => <td key={f}><span className="original">Original: {line.original[f] || '—'}</span><span className="original">Current: {line.current[f] || '—'}</span><strong>Proposed: {line.proposed[f] || '—'}</strong></td>)}</tr>)}</tbody></table></div>
    </details>)}
    {!preview.orders.length && <p>No eligible {preview.name} orders in this snapshot.</p>}
  </dialog>;
}

function CostRateRow({ row, pending, save }) {
  const [price, setPrice] = useState(row[2] === null ? '' : String(row[2]));
  useEffect(() => setPrice(row[2] === null ? '' : String(row[2])), [row[1], row[2]]);
  return <tr><td>{row[0]}</td><td>{row[1]}</td><td><form onSubmit={e => { e.preventDefault(); save(row[1], Number(price)); }} className="rate-edit">
    <label className="sr-only" htmlFor={`rate-${row[1]}`}>Price per square foot for {row[0]}</label>
    <input id={`rate-${row[1]}`} type="number" min="0" step="any" required placeholder="Not set" value={price} disabled={pending} onChange={e => setPrice(e.target.value)} />
    <button disabled={pending || price === '' || Number(price) === row[2]}>Save</button>
  </form></td><td>{row[3] ? 'Active' : 'Retained'}</td></tr>;
}

function DictionaryPreview() {
  const [colors, setColors] = useState(''), [components, setComponents] = useState(''), [result, setResult] = useState(null);
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  return <details className="panel"><summary>Try dictionary lookups</summary>
    <p>Preview current color mappings and material stack assignments. The first matching component for each material type is used. Run the preview again after changing mappings or rates. This preview does not change parts or sales orders.</p>
    <form onSubmit={async e => {
      e.preventDefault(); setPending(true); setError(''); setResult(null);
      try { setResult(await post('/api/dictionaries/preview', { colors, components: components.split(/\r?\n/) })); }
      catch (e) { setError(e.message); } finally { setPending(false); }
    }}><fieldset disabled={pending}><label>Raw colors<input value={colors} onChange={e => setColors(e.target.value)} placeholder="Separate colors with commas, slashes, or parentheses" /></label>
      <label>Material component names (one per line)<textarea rows="3" value={components} onChange={e => setComponents(e.target.value)} /></label><button>Preview lookups</button></fieldset></form>
    {error && <p className="error" role="alert">{error}</p>}
    {result && <div role="status" className="lookup-results"><p><strong>Normalized colors:</strong> {result.colors.join(', ') || 'None'}</p>
      <dl className="counts">{Object.entries(result.materials.assignments).map(([type, value]) => <div key={type}><dt>{type}</dt><dd>{value || '—'}</dd></div>)}</dl>
      <p>Missing material mappings: {result.materials.missing.join(', ') || 'None'}</p>
      {result.materials.ignored.length > 0 && <p>Mappings with unsupported types: {result.materials.ignored.join(', ')}</p>}
      <p>Missing cost rates: {result.materials.missingRates.join(', ') || 'None'}</p>
      <p>Total price / sqft: {result.materials.totalPricePerSqFt === null ? 'Unavailable until all mappings and rates are present' : `$${result.materials.totalPricePerSqFt.toFixed(4)}`}</p>
    </div>}
  </details>;
}

async function loadDictionary(type) {
  const result = await api(`/api/dictionaries/${type}`);
  return type === 'cost-rates' ? { label: 'Material cost rates', columns: ['Display Value', 'Normalized Key', 'Price / sqft', 'Dictionary status'], entries: result.rates.map(r => [r.displayValue, r.normalizedKey, r.pricePerSqFt, r.active]) } : result;
}

const shippingDayFields = [['transitDays', 'Transit days', 1], ['earlyDays', 'Early-arrival window', 0], ['upsDays', 'UPS fallback days', 1]];
const shippingToggles = [['allowSameDay', 'Allow scheduled departure today'], ['shipOverdueToday', 'Ship overdue orders today']];
function PlantShippingRow({ row, pending, save }) {
  const [draft, setDraft] = useState(row);
  const form = `shipping-rule-${row.key}`;
  const change = (field, value) => setDraft(previous => ({ ...previous, [field]: value }));
  const changed = ['day', ...shippingDayFields.map(([field]) => field), ...shippingToggles.map(([field]) => field)]
    .some(field => draft[field] !== row[field]);
  return <tr>
    <th scope="row">{row.name}<span className="original">{row.mode} · {row.carrier}</span></th>
    <td><select form={form} value={draft.day} aria-label={`${row.name} departure day`} disabled={pending} onChange={e => change('day', Number(e.target.value))}>
      {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].map((day, index) => <option key={day} value={index + 1}>{day}</option>)}
    </select></td>
    {shippingDayFields.map(([field, label, minimum]) => <td key={field}>{row[field] === null ? <span className="original">N/A</span> :
      <input form={form} type="number" min={minimum} max={60} required value={draft[field]} aria-label={`${row.name} ${label}`} disabled={pending}
        onChange={e => change(field, e.target.value === '' ? '' : e.target.valueAsNumber)} />}</td>)}
    {shippingToggles.map(([field, label]) => <td key={field}><input form={form} type="checkbox" checked={draft[field]} aria-label={`${row.name} ${label}`} disabled={pending}
      onChange={e => change(field, e.target.checked)} /></td>)}
    <td><form id={form} onSubmit={event => { event.preventDefault(); save(draft); }}>
      <button disabled={pending || !changed} aria-label={`Save ${row.name} shipping rule`}>Save</button>
    </form></td>
  </tr>;
}

export function DictionaryWorkbench() {
  const [types, setTypes] = useState([]), [type, setType] = useState('exmark'), [loaded, setLoaded] = useState(null);
  const [search, setSearch] = useState(''), [sort, setSort] = useState({ field: 0, direction: 'asc' }), [page, setPage] = useState(1);
  const [values, setValues] = useState([]), [pending, setPending] = useState(false), [error, setError] = useState(''), [message, setMessage] = useState('');
  const [entryOpen, setEntryOpen] = useState(false), [replaceOpen, setReplaceOpen] = useState(false);
  const [originalPart, setOriginalPart] = useState(null);
  const data = loaded?.type === type ? loaded.dictionary : null;
  const load = async () => {
    const [list, dictionary] = await Promise.all([api('/api/dictionaries'), loadDictionary(type)]);
    setTypes(list); setLoaded({ type, dictionary });
  };
  useEffect(() => {
    let active = true;
    setLoaded(null); setValues([]); setOriginalPart(null); setSearch(''); setPage(1); setError(''); setMessage(''); setSort({ field: 0, direction: 'asc' }); setEntryOpen(false); setReplaceOpen(false);
    Promise.all([api('/api/dictionaries'), loadDictionary(type)]).then(([list, dictionary]) => { if (active) { setTypes(list); setLoaded({ type, dictionary }); } }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [type]);
  useEffect(() => setPage(1), [search]);
  async function run(action) {
    setPending(true); setError(''); setMessage('');
    try { await action(); await load(); } catch (e) { setError(e.message); } finally { setPending(false); }
  }
  const costs = type === 'cost-rates';
  const bushHog = type === 'bush-hog';
  const shipping = type === 'plant-shipping';
  const matchedParts = new Set(data?.matchedParts);
  const inventory = new Map(data?.inventory);
  const spec = types.find(t => t.type === type);
  const rows = sortRows((data?.entries ?? []).filter(row => row.some(v => String(v ?? '').toLowerCase().includes(search.toLowerCase()))), sort, (r, f) => costs && f === 2 ? r[f] ?? Infinity : r[f]);
  const currentPage = Math.min(page, Math.max(1, Math.ceil(rows.length / pageSize)));
  return <section aria-labelledby="dictionary-title">
    <h1 id="dictionary-title">Dictionary Workbench</h1>
    <p>Manage plant shipping rules, designation, material, and color mappings, Bush Hog stocking levels, and material costs.</p>
    {shipping ? <p className="help">These rules calculate Ship Date from Delivery Requested in the Sales Order Workbench, Toro Sales, and production planning. Days count Monday through Friday, including weekday holidays. The early-arrival window controls how many business days ahead of delivery a shipment may arrive. Truck and weekly UPS rules use the latest eligible departure. Cross-dock rules use the earliest departure within the window and warn if arrival will be late. After saving a change, rerun the affected plant preview and apply it to update previously scheduled orders.</p> : costs ? <p className="help">Cost keys come from unique normalized material dictionary values for Material, Overlay, Laminate, Premask, Selective Adhesive, and Liner. New prices are unset. Sync preserves prices and retains older keys.</p> : <p className="help">{bushHog ? 'On Hand comes from the latest loaded Parts Database snapshot. ✓ indicates a matched part, and a dash indicates an unavailable quantity.' : spec?.caseInsensitive ? `Keys match after trimming spaces and ignoring case. All fields are required.${type === 'material' ? ' Material changes automatically synchronize cost keys while preserving entered prices.' : ' Mappings standardize raw color tokens; the value skip retains the original token.'}` : 'Designation keys are case-sensitive. Changes apply on the next auto-designation run; existing proposals stay as saved.'}</p>}
    <div className="toolbar"><label>Dictionary<select value={type} disabled={pending} onChange={e => setType(e.target.value)}>
      <option value="exmark">Exmark line designation ({types.find(t => t.type === 'exmark')?.count ?? '…'})</option>
      <option value="tomah">Tomah line designation ({types.find(t => t.type === 'tomah')?.count ?? '…'})</option>
      <option value="bush-hog">Bush Hog Min Max ({types.find(t => t.type === 'bush-hog')?.count ?? '…'})</option>
      <option value="material">Toro materials ({types.find(t => t.type === 'material')?.count ?? '…'})</option>
      <option value="color">Colors ({types.find(t => t.type === 'color')?.count ?? '…'})</option>
      <option value="cost-rates">Cost rates</option>
      <option value="plant-shipping">Plant shipping rules</option>
    </select></label>{shipping ? <button disabled={pending} onClick={() => run(() => Promise.resolve())}>Reload rules</button> : <><label>Search all entries<input value={search} onChange={e => setSearch(e.target.value)} /></label>
      <a className="button-link" href={`/api/dictionaries/${type}/export`} download>Download CSV</a>
      {costs ? <button disabled={pending} onClick={() => run(async () => { const r = await post('/api/dictionaries/cost-rates/sync', {}); setMessage(`Synchronized ${r.rateCount} material cost keys. Entered prices were preserved.`); })}>Sync keys from dictionary</button> : <><button onClick={() => setReplaceOpen(!replaceOpen)}>{spec?.csvOnly ? 'Replace CSV' : 'Replace CSV/XLSX'}</button><button onClick={() => { setValues([]); setOriginalPart(null); setEntryOpen(!entryOpen || originalPart !== null); }}>Add or update</button></>}</>}</div>
    {costs && data && <p>{data.entries.length} cost keys · {data.entries.filter(r => r[2] === null).length} prices not set</p>}
    {error && <p className="error" role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    {replaceOpen && !costs && <form className="panel" onSubmit={e => {
      e.preventDefault(); const form = e.currentTarget; const body = new FormData(form);
      run(async () => { const result = await api(`/api/dictionaries/${type}/import`, { method: 'POST', body }); setMessage(`Replaced ${result.count} entries. Skipped ${result.skipped} incomplete rows; ${result.duplicates} duplicate keys used the last row.`); form.reset(); });
    }}><h2>Replace this dictionary</h2><p>This replaces every mapping in the selected dictionary. {spec?.csvOnly ? 'Use the downloaded CSV format.' : 'Use its downloaded CSV format or original XLSX layout (first sheet only).'} Maximum 25 MiB.</p><fieldset disabled={pending}><label>Dictionary file<input type="file" name="dictionary" accept={spec?.csvOnly ? '.csv' : '.csv,.xlsx'} required /></label><button>Replace dictionary</button></fieldset></form>}
    {entryOpen && data && !costs && <form className="panel" onSubmit={e => {
      e.preventDefault(); run(async () => { await post(`/api/dictionaries/${type}/entry`, { values: data.columns.map((_, i) => values[i] ?? ''), originalPart }); setMessage('Dictionary entry saved.'); setValues([]); setOriginalPart(null); });
    }}><h2>{bushHog ? (originalPart === null ? 'Add or update part' : 'Edit part') : 'Add or update mapping'}</h2><p>Saving an existing key replaces its entry. {spec?.caseInsensitive ? 'Keys ignore case and surrounding spaces.' : 'Keys are case-sensitive.'}</p><fieldset disabled={pending}>
      <div className="toolbar">{data.columns.map((label, i) => <label key={label}>{label}<input required={i === 0 || spec?.requireAll} list={type === 'material' && i === 1 ? 'material-types' : undefined} value={values[i] ?? ''} onChange={e => setValues(v => { const next = [...v]; next[i] = e.target.value; return next; })} /></label>)}</div><button>Save entry</button></fieldset></form>}
    <datalist id="material-types">{['Material', 'Overlay', 'Laminate', 'Premask', 'Selective Adhesive', 'Liner'].map(v => <option key={v} value={v} />)}</datalist>
    {!data && !error && <p role="status">Loading dictionary…</p>}
    {data && shipping && <div className="table-scroll" role="region" aria-label="Plant shipping rules" tabIndex={0}><table className="plant-shipping-table">
      <caption className="sr-only">Plant shipping rules by business day</caption>
      <thead><tr>{['Plant', 'Departure day', ...shippingDayFields.map(([, label]) => label), ...shippingToggles.map(([, label]) => label), 'Actions'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{data.rows.map(row => <PlantShippingRow key={`${row.key}-${row.version}`} row={row} pending={pending} save={draft => run(async () => {
        await post('/api/dictionaries/plant-shipping/entry', draft);
        setMessage(`Saved shipping rules for ${row.name}.`);
      })} />)}</tbody>
    </table></div>}
    {data && !shipping && <><Pagination page={currentPage} setPage={setPage} total={rows.length} /><div className="table-scroll"><table><caption className="sr-only">{data.label} entries</caption><thead><tr>{data.columns.map((label, i) => <SortHeading key={label} field={i} label={label} sort={sort} change={setSort} />)}{bushHog && <th scope="col">On Hand</th>}{!costs && <th scope="col">Actions</th>}</tr></thead><tbody>
      {rows.slice((currentPage - 1) * pageSize, currentPage * pageSize).map(row => costs ? <CostRateRow key={row[1]} row={row} pending={pending} save={(normalizedKey, pricePerSqFt) => run(async () => { await post('/api/dictionaries/cost-rates/entry', { normalizedKey, pricePerSqFt }); setMessage(`Saved rate for ${row[0]}.`); })} /> : <tr key={row[0]}>{row.map((v, i) => <td key={i}>{v || '—'}{i === 0 && matchedParts.has(v) && <> <span role="img" aria-label="Matches Parts Database" title="Matches Parts Database">✓</span></>}</td>)}{bushHog && <td>{inventory.get(row[0]) ?? '—'}</td>}<td><button disabled={pending} onClick={() => { setValues([...row]); setOriginalPart(bushHog ? row[0] : null); setEntryOpen(true); }}>Edit</button></td></tr>)}
    </tbody></table></div>{!rows.length && <p>No dictionary entries match your search.</p>}<Pagination page={currentPage} setPage={setPage} total={rows.length} /></>}
    {['material', 'color', 'cost-rates'].includes(type) && <DictionaryPreview key={type} />}
  </section>;
}
