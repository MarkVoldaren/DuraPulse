import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { SalesWorkbench, DictionaryWorkbench } from './workbenches.jsx';
import { ProductionQueue } from './production-queue.jsx';
import { LargeUnitsControl, ToroSalesDashboard, useLargeUnitsSelection } from './toro-sales.jsx';
import { AbcDashboard, AbcInputs } from './abc.jsx';
import { LockedAbcDashboard } from './locked-abc.jsx';
import { ExecutiveStockHealth } from './executive-stock-health.jsx';
import { ToroShipHistory, ToroShipHistoryImports } from './toro-ship-history.jsx';
import { maxForecastWorkbookMiB } from '../shared/toro-forecast.js';

const files = { itemMaster: 'Item master', bomConnectors: 'BOM connectors', bomComponents: 'BOM components' };
const warnings = { connectorsWithoutItem: 'BOM connector rows with no matching item', componentsWithoutItem: 'BOM component rows with no matching item', connectorsWithoutComponents: 'BOM connector rows with no matching components', componentsWithoutConnector: 'BOM component rows with no matching connector' };
const number = new Intl.NumberFormat();
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
async function api(path, options) {
  const response = await fetch(path, options);
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('The server returned an unexpected response.');
  const result = await response.json();
  if (!response.ok) { const location = [result.file, result.record && `record ${result.record}`].filter(Boolean).join(', '); throw new Error(location ? `${location} — ${result.error}` : result.error); }
  return result;
}
function Snapshot({ summary }) {
  if (!summary) return null;
  if (!summary.importedAt) return <p>No parts data has been imported yet.</p>;
  const unresolved = Object.entries(warnings).filter(([field]) => summary.warnings[field] > 0);
  return <><p>Last successful import <time dateTime={summary.importedAt}>{date.format(new Date(summary.importedAt))}</time></p><dl className="counts">{Object.entries(files).map(([field, label]) => <div key={field}><dt>{label}</dt><dd>{number.format(summary.counts[field])}</dd></div>)}</dl>{unresolved.length > 0 && <aside aria-labelledby="references"><h3 id="references">Unresolved references</h3><p>These rows were retained.</p><ul>{unresolved.map(([field, label]) => <li key={field}>{number.format(summary.warnings[field])} {label}</li>)}</ul></aside>}</>;
}
function ImportPanel({ kind, forecastControl }) {
  const forecast = kind === 'forecast';
  const path = forecast ? '/api/toro-forecast' : '/api/sales-orders';
  const localWorkbook = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(window.location.hostname) &&
    window.location.protocol === 'http:';
  const passwordInput = useRef(null);
  const [summary, setSummary] = useState(null), [error, setError] = useState(''), [pending, setPending] = useState(false), [message, setMessage] = useState('');
  useEffect(() => { api(path).then(setSummary).catch(e => setError(e.message)); }, [path]);
  async function submit(e) {
    e.preventDefault(); const form = e.currentTarget; const body = new FormData(form); setPending(true); setError(''); setMessage('Uploading…');
    try { setSummary(await api(`${path}/import`, { method: 'POST', body, headers: forecast && !localWorkbook ? passwordHeaders() : undefined })); form.reset(); setMessage(forecast ? 'Toro forecast replaced successfully.' : 'Sales orders snapshot replaced successfully.'); } catch(e) { setMessage(''); setError(e.message); } finally { setPending(false); }
  }
  function passwordHeaders() {
    const password = passwordInput.current.value;
    if (!password) {
      passwordInput.current.focus();
      throw new Error('Enter the snapshot password.');
    }
    return { Authorization: `Bearer ${encodeURIComponent(password)}` };
  }
  async function transferSnapshot(form) {
    setError('');
    setMessage('');
    setPending(true);
    try {
      const headers = passwordHeaders();
      if (form) {
        setSummary(await api(`${path}/snapshot`, { method: 'POST', headers, body: new FormData(form) }));
        form.reset();
        setMessage('Toro forecast snapshot imported successfully.');
      } else {
        const response = await fetch(`${path}/snapshot`, { headers });
        if (!response.ok) {
          const result = await response.json().catch(() => null);
          throw new Error(result?.error ?? 'Could not export the Toro forecast snapshot.');
        }
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = url;
        link.download = 'toro-forecast-snapshot.ndjson';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        setMessage('Toro forecast snapshot downloaded.');
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setPending(false);
    }
  }
  return <section><div className="forecast-panel-heading"><h2>{forecast ? 'Toro daily forecast' : 'Sales orders'}</h2>{forecastControl}</div>{!summary && !error && <p role="status">Loading import status…</p>}{summary && (summary.importedAt ? <><p>Last successful import <time dateTime={summary.importedAt}>{date.format(new Date(summary.importedAt))}</time></p><dl className="counts">{(forecast ? [['Part and plant pairs with demand', summary.partPlantCount], ['Dated demand rows', summary.demandRowCount]] : [['Sales order rows', summary.rowCount]]).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{number.format(value)}</dd></div>)}</dl></> : <p>No {forecast ? 'Toro forecast' : 'sales orders'} has been imported yet.</p>)}
  <p id={`${kind}-help`}>{forecast ? `Select the daily forecast workbook (up to ${maxForecastWorkbookMiB} MiB). A successful upload replaces current Toro demand. The workbook is discarded after processing.` : 'Upload the 17-field sales orders CSV (up to 25 MiB), including Toro Prod Line #, Delivery Requested, and Memo (Main). A successful upload replaces the sales snapshot and clears all saved workbench edits and Windom reviews. Failed uploads preserve the current snapshot, edits, and reviews.'}</p>
  {forecast && <label>Snapshot password<input type="password" ref={passwordInput} autoComplete="off" /></label>}
  <form onSubmit={submit} aria-describedby={`${kind}-help`}><fieldset disabled={pending || (forecast && !summary && !error)}><legend className="sr-only">{forecast ? 'Toro forecast upload' : 'Sales orders upload'}</legend><label>{forecast ? 'Toro forecast workbook' : 'Sales orders CSV'}<input type="file" name={forecast ? 'forecast' : 'salesOrders'} accept={forecast ? '.xlsx' : '.csv,text/csv'} required /></label><button>{forecast ? 'Replace Toro forecast from workbook' : pending ? 'Replacing…' : 'Replace sales orders'}</button></fieldset></form>
  {forecast && <div>
    <h3>Forecast snapshot</h3>
    <p id="forecast-snapshot-help">Download the full processed forecast or replace current Toro demand with a snapshot from another DuraPulse instance.</p>
    <form aria-describedby="forecast-snapshot-help" onSubmit={e => { e.preventDefault(); void transferSnapshot(e.currentTarget); }}>
      <fieldset disabled={pending}>
        <legend className="sr-only">Toro forecast snapshot import</legend>
        <label>Toro forecast snapshot<input type="file" name="snapshot" accept=".ndjson" required /></label>
        <button>Import forecast snapshot</button>
      </fieldset>
    </form>
    <button type="button" disabled={pending || !summary?.importedAt} onClick={() => void transferSnapshot()}>Export forecast snapshot</button>
  </div>}
  <div className="message" role="status">{pending && !message ? 'Working on forecast snapshot…' : message}</div>{error && <p className="error" role="alert">{error}</p>}</section>;
}
function Navigation({ view, changeView, summary }) {
  const dialog = useRef(null);
  return <><button className="navigation-trigger" aria-label="Open navigation menu" aria-haspopup="dialog" onClick={() => dialog.current.showModal()}><span>DuraPulse</span><span aria-hidden="true">☰</span></button><dialog ref={dialog} className="navigation-drawer" aria-labelledby="navigation-title" onClick={e => { if (e.target === e.currentTarget) dialog.current.close(); }}><div className="drawer-content"><button className="drawer-close" aria-label="Close navigation menu" onClick={() => dialog.current.close()}>×</button><p className="section-kicker">Navigation</p><h2 id="navigation-title">DuraPulse</h2><p className="help">Production planning, sales, and the data behind your work.</p><nav aria-label="Main navigation">{[['production', 'Queue'], ['sales', 'Sales Order Workbench'], ['forecast', 'Toro Sales Forecast'], ['shipHistory', 'Toro Ship History'], ['abc', 'ABC Analysis'], ['lockedAbc', 'Locked ABC'], ['executiveStock', 'Executive Stock Health'], ['dictionaries', 'Dictionaries'], ['snapshots', 'Snapshots & imports']].map(([key, label]) => <button key={key} aria-current={view === key ? 'page' : undefined} onClick={() => { changeView(key); dialog.current.close(); }}>{label}</button>)}</nav><div className="drawer-status"><p className="section-kicker">Parts database</p><strong>{summary?.importedAt ? 'Snapshot loaded' : 'None loaded'}</strong><p className="help">{summary?.importedAt ? date.format(new Date(summary.importedAt)) : 'Upload a snapshot to get started.'}</p></div></div></dialog></>;
}
function App() {
  const [largeUnits, setLargeUnits] = useLargeUnitsSelection();
  const [view, setView] = useState(() => { const saved = sessionStorage.getItem('durapulse.mainView'); return ['sales', 'production', 'forecast', 'shipHistory', 'abc', 'lockedAbc', 'executiveStock', 'dictionaries', 'snapshots'].includes(saved) ? saved : 'sales'; });
  useEffect(() => { sessionStorage.setItem('durapulse.mainView', view); }, [view]);
  const [summary, setSummary] = useState(null), [loadError, setLoadError] = useState(''), [pending, setPending] = useState(false), [message, setMessage] = useState(''), [error, setError] = useState('');
  useEffect(() => { api('/api/database').then(setSummary).catch(e => setLoadError(e.message)); }, []);
  async function submit(e) {
    e.preventDefault();
    const form = e.currentTarget;
    const body = new FormData(form);
    const signal = AbortSignal.timeout(5 * 60 * 1000);
    setPending(true);
    setError('');
    setMessage('Uploading and validating the three CSV files…');
    try {
      setSummary(await api('/api/import', { method: 'POST', body, signal }));
      setLoadError('');
      form.reset();
      setMessage('Database replaced successfully.');
    } catch (error) {
      setMessage('');
      setError(signal.aborted
        ? 'The upload timed out. Refresh and check the current database before retrying.'
        : error.message);
    } finally {
      setPending(false);
    }
  }
  return <main><Navigation view={view} changeView={setView} summary={summary} />{view === 'sales' && <SalesWorkbench />}{view === 'production' && <ProductionQueue />}{view === 'forecast' && <ToroSalesDashboard selection={largeUnits} setSelection={setLargeUnits} />}{view === 'shipHistory' && <ToroShipHistory />}{view === 'abc' && <AbcDashboard />}{view === 'lockedAbc' && <LockedAbcDashboard />}{view === 'executiveStock' && <ExecutiveStockHealth api={api} />}{view === 'dictionaries' && <DictionaryWorkbench />}<div hidden={view !== 'snapshots'}><h1>Snapshots &amp; imports</h1><section aria-labelledby="snapshot"><h2 id="snapshot">Current database</h2>{loadError && <p role="alert">Could not load the current database. {loadError}</p>}{!summary && !loadError && <p role="status">Loading database status…</p>}<Snapshot summary={summary} /></section><section aria-labelledby="replace"><h2 id="replace">Upload a new snapshot</h2><p id="upload-help">Select all three CSV exports. A successful upload replaces all current parts and BOM data. Each file can be up to 25 MiB.</p><form onSubmit={submit} aria-describedby="upload-help"><fieldset disabled={pending || (!summary && !loadError)}><legend className="sr-only">CSV exports</legend>{Object.entries(files).map(([field, label]) => <label key={field}>{label} CSV<input type="file" name={field} accept=".csv,text/csv" required /></label>)}<button>{pending ? 'Replacing database…' : 'Replace database'}</button></fieldset></form><div className="message" role="status">{message}</div>{error && <p className="error" role="alert">{error}</p>}</section><ImportPanel kind="forecast" forecastControl={view === 'snapshots' && <LargeUnitsControl selection={largeUnits} setSelection={setLargeUnits} />} /><ImportPanel kind="sales" /><ToroShipHistoryImports /><AbcInputs active={view === 'snapshots'} /><section aria-labelledby="exports"><h2 id="exports">Exports</h2><p>Download Toro demand for the next 16 weeks, grouped by Monday and separated by part and plant.</p><a href="/api/exports/toro-forecast-16-week" download>Download 16 week Toro Forecast</a></section></div></main>;
}
createRoot(document.getElementById('root')).render(<App />);


