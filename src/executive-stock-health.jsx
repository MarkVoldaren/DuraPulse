import React, { useEffect, useState } from 'react';
import './executive-stock-health.css';

import { classes, stockHealth } from '../shared/executive-stock-health.js';
import { parseSalesDate } from '../shared/sales-dates.js';
const counts = new Intl.NumberFormat();
const quantities = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const weekLabel = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const uploadDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Chicago' });

function classValue(group, metric) {
  if (metric === 'below') return group?.below ?? null;
  const scored = group ? group.atSafety + group.below : 0;
  return scored ? group.atSafety / scored : null;
}

function captureLabel(capture) {
  if (!capture) return 'No capture recorded';
  if (capture.observedOn) return `Screenshot · ${capture.observedOn}`;
  const captured = uploadDate.format(new Date(capture.importedAt));
  return capture.fromLoadedSnapshot ? `Loaded item snapshot · ${captured}` : captured;
}

function TotalTrend({ totals, ceiling }) {
  const points = totals.flatMap((total, index) => total === null ? [] : [{
    total,
    index,
    x: (index + .5) / totals.length * 100,
    y: (1 - total / ceiling) * 100,
  }]);
  return <div className="executive-total-trend">
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false">
      {points.slice(1).map((point, index) => {
        const previous = points[index];
        return <line key={point.index} x1={previous.x} y1={previous.y} x2={point.x} y2={point.y}
          vectorEffect="non-scaling-stroke" strokeDasharray={point.index - previous.index > 1 ? '5 5' : undefined} />;
      })}
    </svg>
    {points.map(({ total, index, x, y }) => <span key={index} className="executive-total-point"
      style={{ left: `${x}%`, top: `${y}%` }}>
      <span>{counts.format(total)}</span>
    </span>)}
  </div>;
}

function ClassHealth({ weeks }) {
  const [metric, setMetric] = useState('below');
  const countView = metric === 'below';
  const weeklyCounts = weeks.map(({ capture }) => classes.map(key => capture?.byClass?.[key]?.below ?? null));
  const totals = weeklyCounts.map(values => values.includes(null) ? null : values.reduce((sum, value) => sum + value, 0));
  const peak = Math.max(0, ...totals, ...weeklyCounts.flat());
  const ceiling = countView ? Math.max(4, Math.ceil(peak / 4) * 4) : 1;
  const formatValue = value => value === null ? '—' : (countView ? counts : percent).format(value);
  return <section aria-labelledby="executive-class-heading">
    <div className="executive-panel-heading">
      <h2 id="executive-class-heading">Health by ABC class</h2>
      <ul className="forecast-legend" aria-label="Chart legend">
        {classes.map(key => <li key={key} className={`executive-series-${key}`}>
          <i className="executive-series-swatch" aria-hidden="true" />Class {key}
        </li>)}
        {countView && <li><i className="executive-total-key" aria-hidden="true" />Total below safety stock</li>}
      </ul>
    </div>
    <div className="forecast-segment" role="group" aria-label="Chart measure">
      <button type="button" aria-pressed={countView} onClick={() => setMetric('below')}>Parts below safety stock</button>
      <button type="button" aria-pressed={!countView} onClick={() => setMetric('rate')}>% at or above safety stock</button>
    </div>
    <p className="help">Saved on the first item upload each week, starting Sunday in Central time.
      {!countView && ' Screenshot percentages use the December 6 scored class totals.'}</p>
    {!weeks.length ? <p>No captures in the last 13 weeks.</p> : <>
      <div className="executive-trend-scroll" tabIndex={0} role="region" aria-label="Weekly chart">
        <div className="executive-trend" style={{ '--trend-weeks': weeks.length }} aria-hidden="true">
          <div className="executive-trend-axis">
            {[1, .75, .5, .25, 0].map(tick => <span key={tick}>{formatValue(tick * ceiling)}</span>)}
          </div>
          <div className="executive-trend-weeks">
            {countView && <TotalTrend totals={totals} ceiling={ceiling} />}
            {weeks.map(({ weekStart, capture }) => <div key={weekStart} className="executive-week">
              <div className="executive-week-bars">
                {classes.map(key => {
                  const value = classValue(capture?.byClass?.[key], metric);
                  return <div key={key} className={`executive-series-${key}`}>
                    {value !== null && <div className="executive-trend-bar"
                      style={{ '--trend-value': `${value / ceiling * 100}%` }}
                      title={`Class ${key} · ${formatValue(value)}`}>
                      <span className="executive-trend-total">{formatValue(value)}</span>
                      <span className="executive-trend-class">{key}</span>
                    </div>}
                  </div>;
                })}
              </div>
              <time dateTime={weekStart}>{weekLabel.format(parseSalesDate(weekStart))}</time>
            </div>)}
          </div>
        </div>
      </div>
      <details className="executive-trend-values">
        <summary>Weekly values and sources</summary>
        <div className="executive-table" tabIndex={0} role="region" aria-label="Weekly stock health values">
          <table>
            <thead><tr>{['Week of', 'Capture source (Central)', 'Locked ABC baseline',
              ...classes.map(key => `Class ${key}`), ...(countView ? ['Total below safety stock'] : [])]
              .map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
            <tbody>{weeks.map(({ weekStart, capture }, index) => <tr key={weekStart}>
              <th scope="row"><time dateTime={weekStart}>{weekStart}</time></th>
              <td>{captureLabel(capture)}</td>
              <td>{capture?.baseline?.label ?? (capture?.observedOn ? 'Historical Locked ABC' : '—')}</td>
              {classes.map(key => <td key={key}>{formatValue(classValue(capture?.byClass?.[key], metric))}</td>)}
              {countView && <td>{formatValue(totals[index])}</td>}
            </tr>)}</tbody>
          </table>
        </div>
      </details>
    </>}
  </section>;
}

function Exceptions({ rows, selected, setSelected }) {
  const visible = selected ? rows.filter(row => row.abcClass === selected) : rows;
  return <section id="executive-exceptions" aria-labelledby="executive-exceptions-heading">
    <div className="executive-panel-heading">
      <h2 id="executive-exceptions-heading">Priority exceptions</h2>
      <div className="forecast-segment" role="group" aria-label="Filter priority exceptions by class">
        {[null, ...classes].map(key => <button key={key ?? 'all'} type="button"
          aria-pressed={selected === key} onClick={() => setSelected(key)}>{key ? `Class ${key}` : 'All classes'}</button>)}
      </div>
    </div>
    <p className="help" role="status">{counts.format(visible.length)} below safety stock{selected ? ` in Class ${selected}` : ''}</p>
    {visible.length > 0 && <div className="executive-table" tabIndex={0} role="region" aria-labelledby="executive-exceptions-heading">
      <table>
        <thead><tr>{['Part number', 'Description', 'Class', 'On Hand', 'Safety stock', 'Shortfall', 'WIP'].map(label =>
          <th scope="col" key={label}>{label}</th>)}</tr></thead>
        <tbody>{visible.map(row => <tr key={row.partNumber}>
          <th scope="row">{row.partNumber}</th><td>{row.description || '—'}</td><td>{row.abcClass}</td>
          <td>{quantities.format(row.onHand)}</td><td>{quantities.format(row.safetyStock)}</td>
          <td className="executive-shortfall">{quantities.format(row.shortfall)}</td>
          <td>{row.onOrder === null ? 'Unavailable' : quantities.format(row.onOrder)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </section>;
}

export function ExecutiveStockHealth({ api }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState(null);
  useEffect(() => {
    const request = new AbortController();
    api('/api/executive-stock-health', { signal: request.signal })
      .then(data => { if (!request.signal.aborted) setResult(data); })
      .catch(error => { if (!request.signal.aborted) setError(error.message); });
    return () => request.abort();
  }, [api, attempt]);

  const ready = result?.baseline && result.itemImportedAt;
  const rows = ready ? result.rows : [];
  const { exceptions, belowSafetyWithoutWip, belowReorderWithoutWip, atSafety } = stockHealth(rows);
  const scored = atSafety + exceptions.length;
  const scorecard = [
    ['At or above safety stock', scored ? percent.format(atSafety / scored) : '—',
      scored ? `${counts.format(atSafety)} of ${counts.format(scored)} scored parts` : 'No parts with a stock reading and target'],
    ['Below safety stock', counts.format(exceptions.length), 'Physical On Hand below target'],
    ['Below safety stock without WIP', counts.format(belowSafetyWithoutWip), 'WIP is zero or less'],
    ['Items below reorder without WIP', counts.format(belowReorderWithoutWip), 'Physical On Hand below locked reorder point and WIP is zero or less'],
  ];

  return <div className="executive-dashboard">
    <header className="executive-heading">
      <h1>Executive Safety Stock &amp; Toro Health</h1>
      {result && <dl className="executive-sources">
        <div><dt>Locked ABC baseline</dt><dd>{result.baseline?.label ?? 'No baseline loaded'}</dd></div>
        <div><dt>Item snapshot imported</dt><dd>{result.itemImportedAt ?
          <time dateTime={result.itemImportedAt}>{date.format(new Date(result.itemImportedAt))}</time> : 'No item snapshot loaded'}</dd></div>
      </dl>}
    </header>
    {error && <section><p role="alert">Could not load the stock health dashboard. {error}</p>
      <button type="button" onClick={() => { setError(''); setAttempt(value => value + 1); }}>Retry</button>
    </section>}
    {!error && !result && <p role="status">Loading stock health…</p>}
    {result && !ready && <section aria-label="Dashboard data">
      {!result.baseline && <p>Activate a baseline in Locked ABC to load Toro safety-stock targets.</p>}
      {!result.itemImportedAt && <p>Load the item snapshot in Snapshots &amp; imports to compare physical inventory with the targets.</p>}
    </section>}
    {(ready || result?.weeks.length > 0) && (
      <p className="help">Active non-outsourced A–C parts · held parts excluded</p>
    )}
    {ready && <>
      {!rows.length && <p role="status">No eligible non-outsourced parts.</p>}
      <dl className="executive-scorecard" aria-label="Executive scorecard">
        {scorecard.map(([label, value, detail]) => <div key={label}>
          <dt>{label}</dt><dd>{value}</dd><dd className="help">{detail}</dd>
        </div>)}
      </dl>
    </>}
    {result && <ClassHealth weeks={result.weeks} />}
    {ready && <Exceptions rows={exceptions} selected={selected} setSelected={setSelected} />}
  </div>;
}
