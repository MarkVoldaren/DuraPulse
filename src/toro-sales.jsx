import React, { useEffect, useMemo, useRef, useState } from 'react';
import { bucketSales, forecastWeekRange, salesPeriodCsv } from '../shared/toro-sales.js';

const money = v => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(v);
const num = v => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(v);
const compact = v => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(v);
const colors = ['#75cbb7', '#7eaef5', '#b299ee', '#e5b96d', '#ee929e'];

const largeUnitsStorageKey = 'toro-sales-large-units';

function loadLargeUnitsSelection() {
  try {
    const selection = JSON.parse(localStorage.getItem(largeUnitsStorageKey));
    return Array.isArray(selection?.excludedItemIds) && selection.excludedItemIds.every(id => typeof id === 'string')
      ? selection : null;
  } catch {
    return null;
  }
}

async function fetchToroSales(filters, selection, signal, errorMessage) {
  const response = selection
    ? await fetch('/api/toro-sales', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selection, filters }), signal,
    })
    : await fetch(`/api/toro-sales?${new URLSearchParams(filters)}`, { signal });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || errorMessage);
  return result;
}

function LargeUnitsDialog({ dialogRef, parts, excluded, onToggle }) {
  return <dialog ref={dialogRef} className="modal large-units-dialog" aria-labelledby="large-units-title">
    <div className="toolbar large-units-heading">
      <h2 id="large-units-title">Large Units</h2>
      <form method="dialog"><button autoFocus>Close</button></form>
    </div>
    <p>Parts with a Base Price above $10 USD per unit.</p>
    {parts.length ? <div className="table-scroll"><table>
      <thead><tr><th>Toro SKU</th><th>Part name</th><th>Base Price</th><th>Include</th></tr></thead>
      <tbody>{parts.map(part => <tr key={part.itemId}>
        <td>{part.sku}</td><td>{part.itemName || '—'}</td><td>{money(part.basePrice)}</td>
        <td><input type="checkbox" role="switch" className="large-unit-switch"
          aria-label={`Include ${part.sku} ${part.itemName}`} checked={!excluded.has(part.itemId)}
          onChange={event => onToggle(part.itemId, event.target.checked)}/></td>
      </tr>)}</tbody>
    </table></div> : <p>No imported demand parts qualify.</p>}
  </dialog>;
}

function SalesOrderReview({ issues }) {
  return <section><h2>Sales order review</h2>
    <p>{num(issues.length)} open lines need a valid date or quantity before they can be included. When Delivery Requested is blank, the dashboard uses Ship Date. This review follows the plant and SKU filters across all dates.</p>
    <details><summary>View sales order issues</summary><div className="table-scroll"><table>
      <thead><tr><th>Order</th><th>Line</th><th>Plant</th><th>SKU</th><th>Delivery Requested</th><th>Issue</th></tr></thead>
      <tbody>{issues.map(issue => <tr key={issue.rowId}><td>{issue.order}</td><td>{issue.line || '—'}</td><td>{issue.plant}</td><td>{issue.sku || '—'}</td><td>{issue.deliveryRequested || '—'}</td><td>{issue.reason}</td></tr>)}</tbody>
    </table></div></details>
  </section>;
}

function PeriodParts({ date, period, filters, range, selection }) {
  const label = period === 'weekly' ? `week of ${date}` : date;
  const [data, setData] = useState(null), [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setData(null); setError('');
    const dates = period === 'weekly' ? forecastWeekRange(date, range) : { start: date, end: date };
    fetchToroSales({ ...filters, ...dates }, selection, controller.signal, 'Could not load period parts.').then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(e => { if (e.name !== 'AbortError') setError(e.message); });
    return () => controller.abort();
  }, [date, period, filters, range, selection, attempt]);
  return <div className="forecast-week-parts"><h3>Parts for {label}</h3>
    {!data && !error && <p role="status">Loading parts…</p>}
    {error && <p role="alert" className="error">{error} <button onClick={() => setAttempt(v => v + 1)}>Retry</button></p>}
    {data && (data.skus.length ? <table aria-label={`Parts for ${label}`}><thead><tr><th>Toro SKU</th><th>Part name</th><th>Quantity</th><th>Base Price</th><th>Forecast sales</th><th>Pricing status</th></tr></thead><tbody>{data.skus.map(part => <tr key={part.skuKey}><td>{part.sku}</td><td>{part.itemName || '—'}</td><td>{num(part.quantity)}</td><td>{part.basePrice === null ? '—' : money(part.basePrice)}</td><td>{part.status === 'Priced' ? money(part.revenue) : '—'}</td><td>{part.status}</td></tr>)}</tbody><tfoot><tr><th colSpan="2">Period total</th><td>{num(data.totals.quantity)}</td><td/><td>{money(data.totals.revenue)}</td><td/></tr></tfoot></table> : <p>No parts with demand in this period.</p>)}
  </div>;
}

function Trend({ rows, field, title, currency = false }) {
  const max = Math.max(...rows.map(r => r[field]), 1);
  const x = i => 62 + i * 880 / Math.max(rows.length - 1, 1);
  const y = value => 225 - value / max * 185;
  const points = rows.map((r, i) => `${x(i)},${y(r[field])}`).join(' ');
  return <section className="forecast-chart"><h2>{title}</h2>{!rows.length ? <p>No demand in this selection.</p> : <svg viewBox="0 0 1000 275" role="img" aria-label={`${title}. ${rows.length} periods. Exact values are in the period table below.`}>
    {[0, .25, .5, .75, 1].map(t => <g key={t}><line x1="62" x2="945" y1={y(max * t)} y2={y(max * t)} stroke="var(--line)"/><text x="50" y={y(max * t) + 4} textAnchor="end">{currency ? '$' : ''}{compact(max * t)}</text></g>)}
    <polygon points={`62,225 ${points} ${x(rows.length - 1)},225`} fill={currency ? '#75cbb71c' : '#7eaef51c'}/>
    <polyline points={points} fill="none" stroke={currency ? colors[0] : colors[1]} strokeWidth="3"/>
    {rows.map((r, i) => <circle key={r.date} cx={x(i)} cy={y(r[field])} r={rows.length > 100 ? 2 : 4} fill={currency ? colors[0] : colors[1]}><title>{r.date}: {currency ? money(r[field]) : num(r[field])}</title></circle>)}
    {[...new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1])].map(i => <text key={i} x={x(i)} y="254" textAnchor={i === 0 ? 'start' : i === rows.length - 1 ? 'end' : 'middle'}>{rows[i].date}</text>)}
  </svg>}</section>;
}

function Bars({ rows, label, title, onSelect }) {
  const max = Math.max(...rows.map(r => r.revenue), 1);
  return <section><h2>{title}</h2><div className="forecast-bars">{rows.length ? rows.map((r, i) => <div key={r.skuKey ?? r[label]}>
    <div className="forecast-bar-label">{onSelect ? <button onClick={() => onSelect(r[label])}>{r[label]}</button> : <span>{r[label]}</span>}<strong>{money(r.revenue)}</strong></div>
    <div className="forecast-bar-track"><div style={{ width: `${r.revenue / max * 100}%`, background: colors[i % colors.length] }}/></div>
  </div>) : <p>No priced demand in this selection.</p>}</div></section>;
}

export function ToroSalesDashboard() {
  const [filters, setFilters] = useState({ start: '', end: '', plant: '', search: '', useShipDates: 'false' });
  const [applied, setApplied] = useState(filters);
  const [period, setPeriod] = useState('weekly');
  const [data, setData] = useState(null), [error, setError] = useState(''), [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [expandedPeriod, setExpandedPeriod] = useState(null);
  const [selection, setSelection] = useState(loadLargeUnitsSelection);
  const largeUnitsDialog = useRef(null);
  const excluded = useMemo(() => new Set(selection?.excludedItemIds), [selection]);
  useEffect(() => {
    try {
      if (selection) localStorage.setItem(largeUnitsStorageKey, JSON.stringify(selection));
      else localStorage.removeItem(largeUnitsStorageKey);
    } catch {
      // The switches still work when browser storage is unavailable.
    }
  }, [selection]);
  useEffect(() => { setExpandedPeriod(null); }, [applied, period, revision]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError('');
    fetchToroSales(applied, selection, controller.signal, 'Could not load sales forecast.').then(result => {
      if (controller.signal.aborted) return;
      if (selection && (selection.importedAt !== result.importedAt || selection.salesOrdersImportedAt !== result.salesOrdersImportedAt)) {
        setSelection(null);
      }
      setData(result);
    }).catch(e => { if (e.name !== 'AbortError') setError(e.message); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [applied, revision, selection]);
  const rows = useMemo(() => bucketSales(data?.daily ?? [], period), [data, period]);
  const change = (name, value) => setFilters(f => ({ ...f, [name]: value }));
  function toggleLargeUnit(itemId, included) {
    const { importedAt, salesOrdersImportedAt } = data;
    setSelection(current => {
      const ids = new Set(current?.excludedItemIds);
      if (included) ids.delete(itemId);
      else ids.add(itemId);
      return ids.size ? { importedAt, salesOrdersImportedAt, excludedItemIds: [...ids] } : null;
    });
  }
  function exportCsv() {
    const url = URL.createObjectURL(new Blob([salesPeriodCsv(rows, data.useShipDates)], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = `Toro-sales-${data.useShipDates ? 'ship' : 'delivery'}-${period}.csv`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <div className="forecast-dashboard">
    <div className="forecast-heading"><div><p className="forecast-eyebrow">TORO · SALES INTELLIGENCE</p><h1>Toro Sales Forecast Dashboard</h1><p className="help">Turn daily demand into a clear revenue outlook.</p></div><div className="toolbar"><label className="checkbox-label"><input type="checkbox" role="switch" checked={applied.useShipDates === 'true'} onChange={e => { const value = String(e.target.checked); setFilters(f => ({ ...f, useShipDates: value })); setApplied(f => ({ ...f, useShipDates: value })); }}/>Use Ship Dates</label><button onClick={() => largeUnitsDialog.current.showModal()} disabled={!data}>Large Units{excluded.size ? ` (${excluded.size} excluded)` : ''}</button><button onClick={() => setRevision(v => v + 1)} disabled={loading}>Refresh data</button></div></div>
    <LargeUnitsDialog dialogRef={largeUnitsDialog} parts={data?.largeUnits ?? []} excluded={excluded} onToggle={toggleLargeUnit}/>
    <section><form className="toolbar" onSubmit={e => { e.preventDefault(); setApplied({ ...filters }); }}>
      <label>From<input type="date" value={filters.start} onChange={e => change('start', e.target.value)}/></label>
      <label>Through<input type="date" value={filters.end} onChange={e => change('end', e.target.value)}/></label>
      <label>Plant<select value={filters.plant} onChange={e => change('plant', e.target.value)}><option value="">All plants</option>{data?.availablePlants.map(p => <option key={p}>{p}</option>)}</select></label>
      <label>SKU or part name<input value={filters.search} placeholder="Search parts…" onChange={e => change('search', e.target.value)}/></label>
      <button disabled={loading}>Apply filters</button><button type="button" onClick={() => { const f = { start: '', end: '', plant: '', search: '', useShipDates: applied.useShipDates }; setFilters(f); setApplied(f); }}>Reset</button>
    </form><p className="help">Forecast revenue uses Toro Daily Forecast demand plus outstanding sales order quantities, valued at the current Base Price (USD). Pricing matches UPC Code first, then Item Name.</p></section>
    {loading && <p role="status">Loading sales forecast…</p>}{error && <p className="error" role="alert">{error}</p>}
    {!loading && !error && data && <>
      <p className="help forecast-range">{data.useShipDates ? `Ship date basis · Calculated ${data.calculationDate} (Chicago). Plant rules calculate ship dates from forecast dates and order delivery requests. Orders with a blank Delivery Requested use their Ship Date.` : 'Delivery date basis · Uses Toro Daily Forecast dates and order Delivery Requested dates, or Ship Date when Delivery Requested is blank.'}</p>
      <p className="help">Past dates roll into today ({data.calculationDate}, Chicago) for report totals and filters.</p>
      <p className="help">{data.daily.length ? `${data.range.start} through ${data.range.end}` : 'No scheduled demand matches this selection.'}</p>
      <p className="help">{data.importedAt ? `Toro Daily Forecast imported ${new Date(data.importedAt).toLocaleString()}` : 'Toro Daily Forecast unavailable'} · {data.salesOrdersImportedAt ? `Sales Orders imported ${new Date(data.salesOrdersImportedAt).toLocaleString()}` : 'Sales Orders unavailable. Upload a snapshot in Snapshots & imports.'}</p>
      {data.salesOrderIssues.length > 0 && <SalesOrderReview issues={data.salesOrderIssues}/>}
      {data.useShipDates && data.shippingIssues.length > 0 && <section><h2>Shipping review</h2><p>Plants without a shipping rule use the delivery date. If a plant’s rule cannot meet the requested date, the dashboard uses today. These dates count in charts and totals and follow the ship-date filters.</p><details><summary>View scheduling issues ({data.shippingIssues.length})</summary><div className="table-scroll"><table><thead><tr><th>Plant</th><th>Delivery date</th><th>Ship date</th><th>Units</th><th>Review / warning</th></tr></thead><tbody>{data.shippingIssues.map((issue, i) => <tr key={i}><td>{issue.plant}</td><td>{issue.deliveryDate}</td><td>{issue.shipDate}</td><td>{num(issue.quantity)}</td><td>{issue.reason}</td></tr>)}</tbody></table></div></details></section>}
      <dl className="forecast-kpis">{[['Forecast revenue', money(data.totals.revenue)], ['Demand units', num(data.totals.quantity)], ['Forecast SKUs', num(data.skus.length)], ['Priced demand coverage', `${data.totals.quantity ? (100 * data.totals.pricedQuantity / data.totals.quantity).toFixed(1) : '0'}%`]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {data.totals.unpricedQuantity > 0 && <aside>{num(data.totals.unpricedQuantity)} units across {data.skus.filter(s => s.status !== 'Priced').length} SKUs have unresolved pricing. Revenue excludes these units; see pricing status below.</aside>}
      <div className="toolbar"><label>Forecast view<select value={period} onChange={e => setPeriod(e.target.value)}>{['daily', 'weekly', 'monthly', 'yearly'].map(p => <option key={p} value={p}>{p[0].toUpperCase() + p.slice(1)}</option>)}</select></label><button onClick={exportCsv}>Export period totals</button><span className="help">Weeks begin Monday. Boundary weeks and years include only demand within the selected dates.</span></div>
      <Trend rows={rows} field="revenue" title={`${period[0].toUpperCase() + period.slice(1)} revenue forecast`} currency/>
      <div className="forecast-grid"><Bars rows={data.skus.filter(s => s.status === 'Priced').slice(0, 10)} label="sku" title="Top 10 SKUs by forecast sales" onSelect={sku => { const f = { ...applied, search: sku }; setFilters(f); setApplied(f); }}/><Bars rows={data.plants} label="plant" title="Forecast revenue by plant"/></div>
      <Trend rows={rows} field="quantity" title="Demand volume by period"/>
      <section><h2>SKU sales rankings & pricing coverage</h2><p className="help">Sorted by forecast revenue. All selected SKUs included.</p><div className="table-scroll"><table><thead><tr>{['Rank', 'Toro SKU', 'Part name', 'Base Price', 'Demand units', 'Forecast sales', 'Share of revenue', 'Pricing status'].map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>{data.skus.map((r, i) => <tr key={r.skuKey}><td>{i + 1}</td><td>{r.sku}</td><td>{r.itemName || '—'}</td><td>{r.basePrice === null ? '—' : money(r.basePrice)}</td><td>{num(r.quantity)}</td><td>{r.status === 'Priced' ? money(r.revenue) : '—'}</td><td>{data.totals.revenue ? (100 * r.revenue / data.totals.revenue).toFixed(1) : '0'}%</td><td><span className={`badge ${r.status !== 'Priced' ? 'warning' : ''}`}>{r.status}</span></td></tr>)}</tbody></table></div>{!data.skus.length && <p>No demand matches these filters.</p>}</section>
      <section><h2>Forecast period detail</h2>{['daily', 'weekly'].includes(period) && <p className="help">Click a {period === 'daily' ? 'day' : 'week'} to see its parts and quantities. Includes only demand within your selected filters and date basis.</p>}<div className="table-scroll"><table><thead><tr><th>Period {period === 'weekly' && '(Monday)'}</th><th>Forecast revenue</th><th>Demand units</th><th>Unpriced units</th></tr></thead><tbody>{rows.map(r => <React.Fragment key={r.date}><tr><td>{['daily', 'weekly'].includes(period) ? <button className="forecast-week-button" aria-expanded={expandedPeriod === r.date} aria-controls={`period-${r.date}`} onClick={() => setExpandedPeriod(current => current === r.date ? null : r.date)}>{expandedPeriod === r.date ? '▾' : '▸'} {r.date}</button> : r.date}</td><td>{money(r.revenue)}</td><td>{num(r.quantity)}</td><td>{num(r.unpricedQuantity)}</td></tr>{['daily', 'weekly'].includes(period) && expandedPeriod === r.date && <tr><td colSpan="4" id={`period-${r.date}`}><PeriodParts date={r.date} period={period} filters={applied} range={data.range} selection={selection}/></td></tr>}</React.Fragment>)}</tbody></table></div><p className="help">Dates without imported demand contribute zero. Yearly totals reflect available demand, which may cover a partial year.</p></section>
    </>}
  </div>;
}
