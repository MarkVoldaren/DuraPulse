import React, { useEffect, useMemo, useRef, useState } from 'react';
import { bucketSales, forecastWeekRange, mondaysInMonth, salesForecastRange, salesPeriodCsv } from '../shared/toro-sales.js';
import { chicagoDate, parseSalesDate } from '../shared/sales-dates.js';
import { toroPlantName } from '../shared/sales-customers.js';

const money = v => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(v);
const num = v => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(v);
const axisNumber = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const compact = v => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(v);
const shortDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const fullDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const month = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });
const monthHeading = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const monthDay = new Intl.DateTimeFormat('en-US', { day: 'numeric', timeZone: 'UTC' });
const targetsPath = '/api/toro-sales/targets';

function plantLabel(code) {
  const name = toroPlantName(code);
  return name ? `${name} (${code})` : `Plant ${code}`;
}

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

export function useLargeUnitsSelection() {
  const [selection, setSelection] = useState(loadLargeUnitsSelection);
  useEffect(() => {
    try {
      if (selection) localStorage.setItem(largeUnitsStorageKey, JSON.stringify(selection));
      else localStorage.removeItem(largeUnitsStorageKey);
    } catch {
      // Selection stays available for this session without browser storage.
    }
  }, [selection]);
  return [selection, setSelection];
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

function selectionMatches(selection, data) {
  return selection?.importedAt === data.importedAt && selection?.salesOrdersImportedAt === data.salesOrdersImportedAt;
}

export function LargeUnitsControl({ selection, setSelection }) {
  const dialog = useRef(null);
  const request = useRef(null);
  const [data, setData] = useState(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const excluded = new Set(selection?.excludedItemIds);
  useEffect(() => () => request.current?.abort(), []);

  async function open() {
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError('');
    try {
      const result = await fetchToroSales(salesForecastRange(chicagoDate(), '4'), null, controller.signal, 'Could not load Large Units.');
      if (controller.signal.aborted) return;
      setData(result);
      setSelection(current => selectionMatches(current, result) ? current : null);
      dialog.current.showModal();
    } catch (error) {
      if (!controller.signal.aborted) setError(error.message);
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function toggle(itemId, included) {
    const { importedAt, salesOrdersImportedAt } = data;
    setSelection(current => {
      const ids = new Set(selectionMatches(current, data) ? current.excludedItemIds : []);
      if (included) ids.delete(itemId);
      else ids.add(itemId);
      return ids.size ? { importedAt, salesOrdersImportedAt, excludedItemIds: [...ids] } : null;
    });
  }

  return <div>
    <button type="button" onClick={open} disabled={pending} aria-haspopup="dialog">
      {pending ? 'Loading Large Units…' : `Large Units${excluded.size ? ` (${excluded.size} excluded)` : ''}`}
    </button>
    {error && <p className="error" role="alert">{error}</p>}
    <LargeUnitsDialog dialogRef={dialog} parts={data?.largeUnits ?? []} excluded={excluded} onToggle={toggle} />
  </div>;
}

function SalesOrderReview({ issues }) {
  return <details className="forecast-detail">
    <summary>Sales order review ({num(issues.length)})</summary>
    <p className="help">These open lines need a valid date or quantity. When Delivery Requested is blank, the dashboard uses Ship Date. The review covers all dates.</p>
    <div className="table-scroll"><table>
      <thead><tr><th>Order</th><th>Line</th><th>Plant</th><th>SKU</th><th>Delivery Requested</th><th>Issue</th></tr></thead>
      <tbody>{issues.map(issue => <tr key={issue.rowId}><td>{issue.order}</td><td>{issue.line || '—'}</td><td>{plantLabel(issue.plant)}</td><td>{issue.sku || '—'}</td><td>{issue.deliveryRequested || '—'}</td><td>{issue.reason}</td></tr>)}</tbody>
    </table></div>
  </details>;
}

function PeriodParts({ date, filters, range, selection }) {
  const label = `week of ${date}`;
  const [data, setData] = useState(null), [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setData(null); setError('');
    const dates = forecastWeekRange(date, range);
    fetchToroSales({ ...filters, ...dates }, selection, controller.signal, 'Could not load period parts.').then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(e => { if (e.name !== 'AbortError') setError(e.message); });
    return () => controller.abort();
  }, [date, filters, range, selection, attempt]);
  return <div className="forecast-week-parts"><h3>Parts for {label}</h3>
    {!data && !error && <p role="status">Loading parts…</p>}
    {error && <p role="alert" className="error">{error} <button onClick={() => setAttempt(v => v + 1)}>Retry</button></p>}
    {data && (data.skus.length ? <table aria-label={`Parts for ${label}`}><thead><tr><th>Toro SKU</th><th>Part name</th><th>Quantity</th><th>Base Price</th><th>Forecast sales</th><th>Pricing status</th></tr></thead><tbody>{data.skus.map(part => <tr key={part.skuKey}><td>{part.sku}</td><td>{part.itemName || '—'}</td><td>{num(part.quantity)}</td><td>{part.basePrice === null ? '—' : money(part.basePrice)}</td><td>{part.status === 'Priced' ? money(part.revenue) : '—'}</td><td>{part.status}</td></tr>)}</tbody><tfoot><tr><th colSpan="2">Period total</th><td>{num(data.totals.quantity)}</td><td/><td>{money(data.totals.revenue)}</td><td/></tr></tfoot></table> : <p>No parts with demand in this period.</p>)}
  </div>;
}

function ForecastSourceBar({ row, metric, scale, label, orientation }) {
  const currency = metric === 'revenue';
  const format = currency ? money : num;
  const orders = row[currency ? 'orderRevenue' : 'orderQuantity'] ?? 0;
  const forecast = Math.max(0, row[metric] - orders);
  const description = `${label} · Toro Daily Forecast: ${format(forecast)} · Open sales orders: ${format(orders)} · Total: ${format(row[metric])}`;
  const size = orientation === 'vertical' ? 'height' : 'width';
  return <div className={`forecast-source-bar ${orientation}`} role="img" aria-label={description} title={description}>
    {orders > 0 && <div className="forecast-source-orders" style={{ [size]: `${100 * orders / scale}%` }} />}
    {forecast > 0 && <div className="forecast-source-daily" style={{ [size]: `${100 * forecast / scale}%` }} />}
  </div>;
}

function RevenueTargetControl({ targets, setTargets, defaultMonth }) {
  const dialog = useRef(null);
  const [editingMonth, setEditingMonth] = useState(defaultMonth);
  const [amount, setAmount] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const weeks = mondaysInMonth(editingMonth);

  function chooseMonth(value) {
    setEditingMonth(value);
    const cents = targets?.[value];
    setAmount(cents == null ? '' : (cents / 100).toFixed(2));
    setError('');
  }

  async function save(cents) {
    setError('');
    if (!weeks || (cents !== null && (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(amount) || !Number.isSafeInteger(cents)))) {
      setError('Enter a valid month and a USD amount with up to two decimal places.');
      return;
    }
    setPending(true);
    try {
      const response = await fetch(`${targetsPath}/${editingMonth}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cents })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save the revenue target.');
      setTargets(current => {
        const updated = { ...current };
        if (result.cents === null) delete updated[result.month];
        else updated[result.month] = result.cents;
        return updated;
      });
      dialog.current.close();
    } catch (error) {
      setError(error.message);
    } finally {
      setPending(false);
    }
  }

  return <>
    <button type="button" aria-haspopup="dialog" disabled={!targets} onClick={() => {
      chooseMonth(defaultMonth);
      dialog.current.showModal();
    }}>Revenue targets</button>
    <dialog ref={dialog} className="modal forecast-target-dialog" aria-labelledby="forecast-target-title"
      onCancel={event => { if (pending) event.preventDefault(); }}>
      <h2 id="forecast-target-title">Monthly revenue target</h2>
      <form onSubmit={event => { event.preventDefault(); void save(Math.round(Number(amount) * 100)); }}>
        <label>Month<input type="month" value={editingMonth} onChange={event => chooseMonth(event.target.value)} required disabled={pending} /></label>
        <label>Target revenue (USD)<input type="number" min="0" step="0.01" value={amount}
          onChange={event => setAmount(event.target.value)} required disabled={pending} /></label>
        <p className="help">Each week belongs to the month of its Monday. The monthly target is divided equally among those weeks.</p>
        {weeks > 0 && amount !== '' && Number.isFinite(Number(amount)) &&
          <p>{money(Number(amount) / weeks)} per week across {weeks} weeks</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="forecast-panel-heading">
          <button type="submit" disabled={pending}>{pending ? 'Saving…' : 'Save target'}</button>
          {targets?.[editingMonth] != null && <button type="button" disabled={pending} onClick={() => void save(null)}>Remove target</button>}
          <button type="button" disabled={pending} onClick={() => dialog.current.close()}>Close</button>
        </div>
      </form>
    </dialog>
  </>;
}

function ForecastTrend({ rows, period, metric, setMetric, targets }) {
  const currency = metric === 'revenue';
  const format = currency ? money : num;
  const dateFormat = period === 'weekly' ? shortDate : month;
  const label = row => dateFormat.format(parseSalesDate(period === 'weekly' ? row.date : `${row.date}-01`));
  const groups = new Map();
  const bars = rows.map((row, index) => {
    const monthKey = row.date.slice(0, 7);
    const startsMonth = !groups.has(monthKey);
    if (startsMonth) groups.set(monthKey, { start: index + 1, weeks: 0 });
    groups.get(monthKey).weeks++;
    const cents = targets?.[monthKey];
    const target = currency && cents != null ? cents / 100 / (period === 'weekly' ? mondaysInMonth(monthKey) : 1) : null;
    return { row, startsMonth, target };
  });
  const peak = Math.max(0, ...bars.map(({ row }) => row[metric]));
  const hasTargets = bars.some(bar => bar.target !== null);
  const max = Math.max(peak, ...bars.map(bar => bar.target ?? 0));
  const title = `${period === 'weekly' ? 'Weekly' : 'Monthly'} ${currency ? 'revenue' : 'demand units'}`;
  const xLabel = period === 'weekly' ? 'Week starting Monday' : 'Calendar month';
  const yLabel = currency ? 'Revenue (USD)' : 'Demand units';
  const magnitude = max > 0 ? 10 ** Math.floor(Math.log10(max / 6)) : 1;
  const step = magnitude * ([1, 2, 2.5, 5, 10].find(value => value * magnitude * 6 >= max) ?? 10);
  const scale = step * 6;
  return <section className="forecast-chart" aria-labelledby="forecast-trend-title">
    <div className="forecast-panel-heading">
      <h2 id="forecast-trend-title">{title}</h2>
      <div className="forecast-segment" role="group" aria-label="Chart measure">
        <button type="button" aria-pressed={currency} onClick={() => setMetric('revenue')}>Revenue</button>
        <button type="button" aria-pressed={!currency} onClick={() => setMetric('quantity')}>Units</button>
      </div>
    </div>
    <ul className="forecast-legend" aria-label="Demand sources">
      <li><span className="forecast-source-orders" aria-hidden="true" />Open sales orders</li>
      <li><span className="forecast-source-daily" aria-hidden="true" />Toro forecast</li>
      {currency && <li><span className="forecast-target-key" aria-hidden="true" />Revenue target</li>}
    </ul>
    {peak > 0 || hasTargets ? <>
      <div className="forecast-axis-title">{yLabel}</div>
      <div className="forecast-chart-scroll"><div className="forecast-axis-layout" style={{ '--forecast-periods': rows.length }}>
        <div className="forecast-axis-ticks" aria-hidden="true">
          {[6, 5, 4, 3, 2, 1, 0].map(tick => <span key={tick}>
            {currency ? '$' : ''}{axisNumber.format(tick * step)}
          </span>)}
        </div>
        <div className="forecast-plot" style={{ gridTemplateColumns: `repeat(${rows.length}, minmax(0, 1fr))` }}>
          {bars.map(({ row, startsMonth, target }, index) => <div
            className={`forecast-column${period === 'weekly' && startsMonth && index > 0 ? ' forecast-month-start' : ''}`} key={row.date}>
            <div className="forecast-column-track">
              <ForecastSourceBar row={row} metric={metric} scale={scale} label={label(row)} orientation="vertical" />
              {row[metric] > 0 && <span className={`forecast-total${row[metric] === peak ? ' peak' : ''}`}
                style={{ bottom: `${100 * row[metric] / scale}%` }} title={format(row[metric])}>
                {currency ? '$' : ''}{compact(row[metric])}
              </span>}
              {target !== null && <div className="forecast-target-line" style={{ bottom: `${100 * target / scale}%` }}
                role="img" aria-label={`${label(row)} revenue target: ${money(target)}`} title={`Revenue target: ${money(target)}`} />}
            </div>
            <span className="forecast-period-label">{period === 'weekly' ? monthDay.format(parseSalesDate(row.date)) : label(row)}</span>
          </div>)}
          {period === 'weekly' && [...groups].map(([key, group]) => <div className="forecast-month-label" key={key}
            style={{ gridColumn: `${group.start} / span ${group.weeks}` }}>
            {monthHeading.format(parseSalesDate(`${key}-01`))}
          </div>)}
          <div className="forecast-axis-caption">{xLabel}</div>
        </div>
      </div></div>
    </> : <p>No {currency ? 'priced demand' : 'demand'} in this period.</p>}
  </section>;
}

function PlantForecast({ plants, metric, total }) {
  const currency = metric === 'revenue';
  const title = currency ? 'Revenue by plant' : 'Demand units by plant';
  const format = currency ? money : num;
  const ranked = plants.filter(plant => plant[metric] > 0).sort((a, b) => b[metric] - a[metric]);
  return <section className={`forecast-plant-chart forecast-plant-${metric}`} aria-label={title}>
    <h2>{title}</h2>
    <p className="help">Share of {currency ? 'forecast revenue' : 'total demand units'}</p>
    {ranked.length ? <div className="forecast-bars">{ranked.map(plant => {
      const share = 100 * plant[metric] / total;
      const label = plantLabel(plant.plant);
      return <div key={plant.plant}>
        <div className="forecast-bar-label">
          <span>{label}</span>
          <span>{format(plant[metric])} <strong>{num(share)}%</strong></span>
        </div>
        <div className="forecast-bar-track">
          <ForecastSourceBar row={plant} metric={metric} scale={total} label={label} orientation="horizontal" />
        </div>
      </div>;
    })}</div> : <p>No {currency ? 'priced demand' : 'demand'} in this period.</p>}
  </section>;
}

export function ToroSalesDashboard({ selection, setSelection }) {
  const [horizon, setHorizon] = useState('12');
  const [year, setYear] = useState(() => chicagoDate().slice(0, 4));
  const [useShipDates, setUseShipDates] = useState(false);
  const [metric, setMetric] = useState('revenue');
  const [targets, setTargets] = useState(null);
  const [targetError, setTargetError] = useState('');
  const [targetAttempt, setTargetAttempt] = useState(0);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [expandedPeriod, setExpandedPeriod] = useState(null);
  const today = chicagoDate();
  const period = horizon === 'year' ? 'monthly' : 'weekly';
  const { start, end } = salesForecastRange(today, horizon, year);
  const filters = useMemo(() => ({ start, end, useShipDates: String(useShipDates) }), [start, end, useShipDates]);
  const rows = useMemo(() => data ? bucketSales(data.daily, period, data.range) : [], [data, period]);
  const currentYear = Number(today.slice(0, 4));
  const lastYear = Math.max(currentYear, Number(year), Number(data?.bounds.end?.slice(0, 4) ?? currentYear),
    ...Object.keys(targets ?? {}).map(value => Number(value.slice(0, 4))));
  const years = Array.from({ length: lastYear - currentYear + 1 }, (_, index) => currentYear + index);

  useEffect(() => {
    const controller = new AbortController();
    setTargetError('');
    fetch(targetsPath, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Could not load revenue targets.');
      const entries = await response.json();
      if (!controller.signal.aborted) setTargets(Object.fromEntries(entries.map(({ month, cents }) => [month, cents])));
    }).catch(() => {
      if (!controller.signal.aborted) setTargetError('Could not load revenue targets.');
    });
    return () => controller.abort();
  }, [targetAttempt]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setExpandedPeriod(null);
    fetchToroSales(filters, selection, controller.signal, 'Could not load sales forecast.').then(result => {
      if (controller.signal.aborted) return;
      if (selection && !selectionMatches(selection, result)) setSelection(current => current === selection ? null : current);
      setData(result);
    }).catch(error => {
      if (!controller.signal.aborted) setError(error.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [filters, revision, selection, setSelection]);

  function exportCsv() {
    const url = URL.createObjectURL(new Blob([salesPeriodCsv(rows, data.useShipDates)], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `Toro-sales-${data.useShipDates ? 'ship' : 'delivery'}-${period}-${data.range.start}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const totals = data?.totals;
  const showForecast = !loading && !error && data?.range.start === start && data.range.end === end && data.useShipDates === useShipDates;
  const coverage = totals?.quantity ? `${(100 * totals.pricedQuantity / totals.quantity).toFixed(1)}%` : '—';
  return <div className="forecast-dashboard">
    <div className="forecast-heading">
      <div>
        <p className="forecast-eyebrow">TORO · SALES INTELLIGENCE</p>
        <h1>Toro Sales Forecast</h1>
        <p className="help">All plants · {fullDate.format(parseSalesDate(start))} – {fullDate.format(parseSalesDate(end))} · {useShipDates ? 'Ship' : 'Delivery'} date basis</p>
      </div>
      <div className="forecast-freshness help">
        <div>Forecast import · {data?.importedAt ? new Date(data.importedAt).toLocaleString() : data ? 'Unavailable' : '—'}</div>
        <div>Sales orders import · {data?.salesOrdersImportedAt ? new Date(data.salesOrdersImportedAt).toLocaleString() : data ? 'Unavailable' : '—'}</div>
      </div>
    </div>
    <div className="forecast-controls">
      <div className="forecast-segment" role="group" aria-label="Forecast horizon">
        {[['4', '4 weeks'], ['12', '12 weeks'], ['year', 'Year']].map(([value, label]) =>
          <button type="button" key={value} aria-pressed={horizon === value} onClick={() => setHorizon(value)}>{label}</button>)}
      </div>
      {horizon === 'year' && <label className="forecast-year">Calendar year
        <select value={year} onChange={event => setYear(event.target.value)}>
          {years.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>}
      <label className="checkbox-label"><input type="checkbox" role="switch" className="large-unit-switch" checked={useShipDates}
        onChange={event => setUseShipDates(event.target.checked)} />Use Ship Dates</label>
      <RevenueTargetControl targets={targets} setTargets={setTargets} defaultMonth={start.slice(0, 7)} />
    </div>
    {targetError && <p className="error" role="alert">{targetError} <button type="button" onClick={() => setTargetAttempt(value => value + 1)}>Retry</button></p>}
    {loading && <p role="status">Loading sales forecast…</p>}
    {error && <p className="error" role="alert">{error} <button type="button" onClick={() => setRevision(value => value + 1)}>Retry</button></p>}
    {showForecast && <>
      <dl className="forecast-kpis">
        <div><dt>Forecast revenue</dt><dd>{money(totals.revenue)}</dd><small className="help">USD at current Base Price</small></div>
        <div><dt>Demand units</dt><dd>{num(totals.quantity)}</dd><small className="help">Forecast + open orders</small></div>
        <div><dt>Priced demand coverage</dt><dd>{coverage}</dd><small className="help">{num(totals.unpricedQuantity)} units without pricing</small></div>
      </dl>
      <div className="forecast-grid">
        <ForecastTrend rows={rows} period={period} metric={metric} setMetric={setMetric} targets={targets} />
        <PlantForecast plants={data.plants} metric="revenue" total={totals.revenue} />
        <PlantForecast plants={data.plants} metric="quantity" total={totals.quantity} />
      </div>
      <details className="forecast-detail">
        <summary>{period === 'weekly' ? 'Weekly' : 'Monthly'} totals</summary>
        <div className="forecast-panel-heading">
          <p className="help">{period === 'weekly' ? 'Weeks begin Monday. Select a week to see its parts.' : 'Calendar months with no demand show zero.'}</p>
          <button type="button" onClick={exportCsv}>Export period totals</button>
        </div>
        <div className="table-scroll"><table>
          <thead><tr><th>{period === 'weekly' ? 'Week of (Monday)' : 'Month'}</th><th>Forecast revenue</th><th>Demand units</th><th>Unpriced units</th></tr></thead>
          <tbody>{rows.map(row => <React.Fragment key={row.date}>
            <tr><td>{period === 'weekly' ?
              <button className="forecast-week-button" aria-expanded={expandedPeriod === row.date}
                onClick={() => setExpandedPeriod(current => current === row.date ? null : row.date)}>
                {expandedPeriod === row.date ? '▾' : '▸'} {row.date}
              </button> : row.date}</td><td>{money(row.revenue)}</td><td>{num(row.quantity)}</td><td>{num(row.unpricedQuantity)}</td></tr>
            {period === 'weekly' && expandedPeriod === row.date && <tr><td colSpan="4">
              <PeriodParts date={row.date} filters={filters} range={data.range} selection={selection} />
            </td></tr>}
          </React.Fragment>)}</tbody>
        </table></div>
      </details>
      <details className="forecast-detail"><summary>SKU rankings & pricing</summary><div className="table-scroll"><table><thead><tr>{['Rank', 'Toro SKU', 'Part name', 'Base Price', 'Demand units', 'Forecast sales', 'Share of revenue', 'Pricing status'].map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>{data.skus.map((r, i) => <tr key={r.skuKey}><td>{i + 1}</td><td>{r.sku}</td><td>{r.itemName || '—'}</td><td>{r.basePrice === null ? '—' : money(r.basePrice)}</td><td>{num(r.quantity)}</td><td>{r.status === 'Priced' ? money(r.revenue) : '—'}</td><td>{data.totals.revenue ? (100 * r.revenue / data.totals.revenue).toFixed(1) : '0'}%</td><td><span className={`badge ${r.status !== 'Priced' ? 'warning' : ''}`}>{r.status}</span></td></tr>)}</tbody></table></div>{!data.skus.length && <p>No demand in this period.</p>}</details>
      {data.salesOrderIssues.length > 0 && <SalesOrderReview issues={data.salesOrderIssues} />}
      {data.shippingIssues.length > 0 && <details className="forecast-detail">
        <summary>Shipping review ({num(data.shippingIssues.length)})</summary>
        <p className="help">Plants without a shipping rule use the delivery date. If a rule cannot meet the requested date, the dashboard uses today.</p>
        <div className="table-scroll"><table><thead><tr><th>Plant</th><th>Delivery date</th><th>Ship date</th><th>Units</th><th>Review / warning</th></tr></thead>
          <tbody>{data.shippingIssues.map(issue => <tr key={`${issue.plant}-${issue.deliveryDate}-${issue.reason}`}><td>{plantLabel(issue.plant)}</td><td>{issue.deliveryDate}</td><td>{issue.shipDate}</td><td>{num(issue.quantity)}</td><td>{issue.reason}</td></tr>)}</tbody>
        </table></div>
      </details>}
      <p className="help forecast-note">Revenue combines Toro Daily Forecast and outstanding sales orders. Units without pricing are excluded from revenue. Past demand rolls into today (Chicago).</p>
    </>}
  </div>;
}
