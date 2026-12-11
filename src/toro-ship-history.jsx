import React, { useEffect, useState } from 'react';

const base = '/api/toro-ship-history';
const num = value => new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 }).format(value);
async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error([data.error, data.file, data.record && `record ${data.record}`].filter(Boolean).join(' — '));
  return data;
}
function ImportStatus({ label, value }) {
  return <div className="ship-import-status"><h3>{label}</h3>{value ? <><p>{value.filename} · <time dateTime={value.importedAt}>{new Date(value.importedAt).toLocaleString()}</time></p><p>{num(value.processedRows)} processed rows · {num(value.insertedKeys)} inserted keys · {num(value.updatedKeys)} updated keys · {num(value.skippedFooterCount)} total footers excluded</p></> : <p>No successful import yet.</p>}</div>;
}
export function ToroShipHistoryImports() {
  const [status, setStatus] = useState(null), [error, setError] = useState(''), [message, setMessage] = useState(''), [pending, setPending] = useState(false);
  useEffect(() => { api(base).then(setStatus).catch(e => setError(e.message)); }, []);
  async function submit(event, recent) {
    event.preventDefault();
    const form = event.currentTarget, body = new FormData(form);
    if (!recent && status?.rowCount && !window.confirm('Replace all Toro Ship History? This also clears the latest recent-file snapshot and its status.')) return;
    setPending(true); setError(''); setMessage('Validating and importing…');
    try { setStatus(await api(`${base}/${recent ? 'recent/' : ''}import`, { method: 'POST', body })); form.reset(); setMessage(recent ? 'Toro Ship History updated.' : 'Toro Ship History replaced.'); }
    catch (e) { setError(e.message); setMessage(''); } finally { setPending(false); }
  }
  return <section><h2>Toro Ship History</h2><p>Load the full baseline initially, then upload recently shipped CSVs as needed. Matching part/date/plant totals are replaced; absent keys stay in history. Reuploading the same recent file does not add quantities again. Each CSV can be up to 25 MiB.</p>
    {status && <><p>{num(status.rowCount)} daily records · {status.start ?? '—'} through {status.end ?? '—'}</p><ImportStatus label="Baseline import" value={status.baseline}/><ImportStatus label="Latest recent update" value={status.recent}/></>}
    {[false, true].map(recent => <form key={String(recent)} onSubmit={e => submit(e, recent)}><fieldset disabled={pending || !status}><legend>{recent ? 'Recently shipped update' : 'Full history replacement'}</legend><label>{recent ? 'Recently shipped CSV' : 'Six-column history CSV'}<input type="file" name={recent ? 'recentShipments' : 'shipHistory'} accept=".csv,text/csv" required/></label><button>{pending ? 'Importing…' : recent ? 'Update Toro Ship History' : 'Replace Toro Ship History'}</button></fieldset></form>)}
    <p><a href={`${base}/export`} download>Download Toro Ship History CSV</a></p><div role="status">{message}</div>{error && <p className="error" role="alert">{error}</p>}
  </section>;
}
export function ToroShipHistory() {
  const [filters, setFilters] = useState({ search: '', plant: '', start: '', end: '' });
  const [query, setQuery] = useState({ ...filters, page: 1 }), [data, setData] = useState(null), [error, setError] = useState(''), [loading, setLoading] = useState(true), [attempt, setAttempt] = useState(0);
  const [exporting, setExporting] = useState(false), [exportError, setExportError] = useState('');
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError('');
    api(`${base}/rows?${new URLSearchParams(query)}`, { signal: controller.signal }).then(setData).catch(e => { if (e.name !== 'AbortError') setError(e.message); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [query, attempt]);
  function field(name, value) { setFilters(f => ({ ...f, [name]: value })); }
  async function downloadParts() {
    const { start, end } = filters;
    setExportError('');
    setExporting(true);
    try {
      const response = await fetch(`${base}/parts-by-plant?${new URLSearchParams({ start, end })}`);
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error ?? 'Could not download parts by plant.');
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `toro-parts-by-plant-${start}-to-${end}.xlsx`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setExportError(e.message);
    } finally {
      setExporting(false);
    }
  }
  return <div className="ship-history"><h1>Toro Ship History</h1><p>Daily shipments by Toro part and plant. Manage baseline and recent-file uploads in Snapshots &amp; imports.</p>
    <form className="toolbar" onSubmit={e => { e.preventDefault(); setQuery({ ...filters, page: 1 }); }}>
      <label>Part number<input value={filters.search} onChange={e => field('search', e.target.value)} placeholder="Search part number"/></label>
      <label>Plant<select value={filters.plant} onChange={e => field('plant', e.target.value)}><option value="">All plants</option>{data?.plants.map(p => <option key={p}>{p}</option>)}</select></label>
      <label>From<input type="date" value={filters.start} onChange={e => field('start', e.target.value)}/></label><label>Through<input type="date" value={filters.end} onChange={e => field('end', e.target.value)}/></label>
      <button>Search</button><button type="button" onClick={() => setAttempt(n => n + 1)}>Refresh</button>
      <button type="button" disabled={exporting || !filters.start || !filters.end} onClick={downloadParts}>{exporting ? 'Preparing workbook…' : 'Download Parts by Plant (Excel)'}</button>
    </form><p><a href={`${base}/export`} download>Download full Toro Ship History CSV</a></p>
    {exportError && <p className="error" role="alert">{exportError}</p>}
    {loading && <p role="status">Loading history…</p>}{error && <p className="error" role="alert">{error}</p>}
    {!loading && !error && data && <><dl className="counts"><div><dt>Matching daily records</dt><dd>{num(data.totals.rowCount)}</dd></div><div><dt>Total quantity</dt><dd>{num(data.totals.quantityTotal)}</dd></div><div><dt>Date range</dt><dd>{data.totals.start ?? '—'} — {data.totals.end ?? '—'}</dd></div></dl>
      {data.rows.length ? <div className="ship-history-table"><table><caption className="sr-only">Toro daily shipment records</caption><thead><tr>{['Part number', 'Ship date', 'Plant', 'Quantity', 'Source rows', 'Customers'].map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>{data.rows.map(r => <tr key={JSON.stringify([r.partNumber, r.shipDate, r.plantName])}><td>{r.partNumber}</td><td>{r.shipDate}</td><td>{r.plantName}</td><td>{num(r.quantityTotal)}</td><td>{num(r.sourceRowCount)}</td><td>{num(r.distinctCustomerCount)}</td></tr>)}</tbody></table></div> : <p>No shipment records match. If history is empty, upload a baseline under Snapshots &amp; imports.</p>}
      <div className="pagination"><span>Page {data.page} of {data.pageCount} · 50 rows per page</span><button disabled={data.page <= 1} onClick={() => setQuery(q => ({ ...q, page: data.page - 1 }))}>Previous</button><button disabled={data.page >= data.pageCount} onClick={() => setQuery(q => ({ ...q, page: data.page + 1 }))}>Next</button></div></>}
  </div>;
}
