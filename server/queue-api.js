import express from 'express';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { activeSession, createQueueSchema, id, now, queueState, rowView, transaction } from './queue-database.js';
import { partChoices, resolvePart, searchParts } from './queue-parts.js';
import { calculateCombo, routingPart, validDate, validateRoutes } from '../shared/queue.js';
import { appendDemand, choosePartRoute } from './queue-demand.js';
import { comboArtifacts, routeWorkbook } from './queue-exports.js';
import { schedulePreview, scheduleFingerprint, applySchedule } from './queue-schedule.js';
import { centralToday } from '../shared/queue.js';
import { toroRequirements } from './toro-requirements.js';
import { applySalesCoverage, salesCoveragePreview } from './queue-sales-coverage.js';

const fail = (message, status = 400) => { const e = new Error(message); e.status = status; throw e; };
const handler = fn => async (req, res, next) => { try { await fn(req, res); } catch (e) { if (e.status) res.status(e.status).json({ error: e.message }); else next(e); } };
function fresh(db, body) {
  body ??= {};
  const session = activeSession(db);
  if (!session || session.id !== body.sessionId || session.version !== body.sessionVersion) fail('The active queue changed. Refresh before continuing.', 409);
  return session;
}
function requestInfo(body, action) {
  if (!body || typeof body.requestId !== 'string' || body.requestId.length < 16 || body.requestId.length > 100) fail('A request ID is required.');
  return { key: body.requestId, action, payload: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
}
function replay(db, info) {
  const prior = db.prepare('SELECT * FROM queue_requests WHERE request_key=?').get(info.key);
  if (!prior) return null;
  if (prior.action !== info.action || prior.payload !== info.payload) fail('This request ID was already used for a different action.', 409);
  return JSON.parse(prior.response);
}
function remember(db, info, result) { db.prepare('INSERT INTO queue_requests VALUES(?,?,?,?)').run(info.key, info.action, info.payload, JSON.stringify(result)); return result; }
function mutation(db, body, action, fn) {
  const info = requestInfo(body, action);
  return transaction(db, () => replay(db, info) ?? remember(db, info, fn()));
}
function selectRows(db, body) {
  const session = fresh(db, body);
  if (!Array.isArray(body.rows) || !body.rows.length || body.rows.length > 1000 || body.rows.some(r => !r || typeof r.id !== 'string' || !Number.isInteger(r.version)) || new Set(body.rows.map(r => r.id)).size !== body.rows.length) fail('Select between 1 and 1000 unique rows.');
  if (typeof body.routeId !== 'string') fail('Select a route.');
  const rows = body.rows.map(selected => {
    const row = db.prepare("SELECT * FROM queue_rows WHERE id=? AND session_id=? AND route_id=? AND status='ACTIVE'").get(String(selected.id), session.id, body.routeId);
    if (!row || selected.version !== row.version) fail('One or more selected rows changed or were exported. Refresh the queue.', 409);
    return row;
  });
  return { session, rows, route: JSON.parse(session.routes).find(r => r.id === body.routeId) };
}
function batchView(db, batch) {
  return { id: batch.id, sessionId: batch.session_id, routeId: batch.route_id, routeName: batch.route_name, type: batch.type, state: batch.state, createdAt: batch.created_at, exportDate: batch.export_date, netSuiteUrl: batch.net_suite_url, finalizedAt: batch.finalized_at, restoredAt: batch.restored_at, inputs: batch.inputs ? JSON.parse(batch.inputs) : null,
    rowCount: db.prepare('SELECT count(*) n FROM queue_export_rows WHERE batch_id=?').get(batch.id).n, hasFiles: Boolean(batch.has_files) };
}
export function addQueueRoutes(app, db, writeAccess, clock = () => new Date(), abcClock = () => new Date()) {
  createQueueSchema(db);
  const scheduleSecret = randomBytes(32);
  const scheduleToken = (session, mode, today) => createHmac('sha256', scheduleSecret).update(scheduleFingerprint(db, session, mode, today)).digest('hex');
  const coverageToken = (session, preview) => createHmac('sha256', scheduleSecret)
    .update(JSON.stringify(['salesCoverage', session.id, session.version, preview])).digest('hex');
  const json = express.json({ limit: '2mb' });
  const get = (path, fn) => app.get(path, handler(fn));
  const post = (path, fn) => app.post(path, writeAccess, json, handler(fn));
  get('/api/production-queue', (req, res) => res.json(queueState(db, centralToday(abcClock()))));
  post('/api/production-queue/schedule/preview', (req, res) => {
    res.json(transaction(db, () => {
      const session = fresh(db, req.body), today = centralToday(clock());
      let preview; try { preview = schedulePreview(db, session, req.body.mode, today); } catch (error) { fail(error.message); }
      return { ...preview, token: scheduleToken(session, req.body.mode, today) };
    }));
  });
  post('/api/production-queue/schedule/apply', (req, res) => res.json(mutation(db, req.body, 'schedule', () => {
    const session = fresh(db, req.body), today = centralToday(clock());
    if (!['append', 'replace'].includes(req.body.mode)) fail('Choose Append or Replace.');
    if (typeof req.body.token !== 'string' || req.body.token !== scheduleToken(session, req.body.mode, today)) fail('The forecast, inventory, routes, queue, or calculation date changed. Preview again.', 409);
    const preview = schedulePreview(db, session, req.body.mode, today);
    return applySchedule(db, session, preview, req.body.requestId);
  })));
  post('/api/production-queue/sales-coverage/preview', (req, res) => res.json(transaction(db, () => {
    const session = fresh(db, req.body);
    let preview;
    try { preview = salesCoveragePreview(db, session, centralToday(clock()), req.body.scope); }
    catch (error) { fail(error.message); }
    return { ...preview, token: coverageToken(session, preview) };
  })));
  post('/api/production-queue/sales-coverage/apply', (req, res) => res.json(mutation(db, req.body, req.body?.scope === 'bush-hog' ? 'bushHogSalesCoverage' : 'toroSalesCoverage', () => {
    const session = fresh(db, req.body);
    let preview;
    try { preview = salesCoveragePreview(db, session, centralToday(clock()), req.body.scope); }
    catch (error) { fail(error.message, 409); }
    if (req.body.token !== coverageToken(session, preview)) fail('Sales coverage changed. Preview again.', 409);
    return applySalesCoverage(db, session, preview, req.body.requestId);
  })));
  get('/api/production-queue/parts', (req, res) => res.json({ items: searchParts(db, req.query.q) }));
  get('/api/production-queue/parts/:id', (req, res) => { const choice = partChoices(db, req.params.id); if (!choice) fail('Item not found.', 404); res.json(choice); });
  get('/api/production-queue/requirements/:id', (req, res) => {
    const session = activeSession(db);
    const row = db.prepare("SELECT * FROM queue_rows WHERE id=? AND session_id=? AND status='ACTIVE'").get(req.params.id, session?.id ?? '');
    if (!row) fail('Active queue row not found.', 404);
    const part = rowView(row);
    res.json({ row: part, forecast: toroRequirements(db, part, centralToday(clock())), demands: db.prepare('SELECT * FROM queue_demands WHERE row_id=? ORDER BY first_need,created_at').all(row.id).map(d => ({ ...d, source: JSON.parse(d.source) })) });
  });
  post('/api/production-queue/sessions', (req, res) => res.json(mutation(db, req.body, 'session', () => {
    const current = activeSession(db);
    if (current) fresh(db, req.body); else if (req.body.sessionId) fail('The active queue changed.', 409);
    const label = typeof req.body.label === 'string' ? req.body.label.trim() : '';
    if (!label || label.length > 120) fail('Enter a queue name of up to 120 characters.');
    const config = db.prepare('SELECT * FROM queue_routes WHERE id=1').get();
    // Compatibility for older clients: reset the one queue instead of archiving it.
    db.prepare("UPDATE queue_rows SET status='CLEARED',version=version+1 WHERE session_id=? AND status='ACTIVE'").run(current.id);
    db.prepare('UPDATE queue_sessions SET label=?,routes=?,route_version=?,version=version+1 WHERE id=?').run('Production queue', config.routes, config.version, current.id);
    return { sessionId: current.id };
  })));
  post('/api/production-queue/demand', (req, res) => res.json(mutation(db, req.body, 'demand', () => {
    const session = fresh(db, req.body);
    try { return appendDemand(db, session, { ...req.body, source: { kind: 'manual', key: req.body.requestId } }); }
    catch (e) { fail(e.message); }
  })));
  post('/api/production-queue/refresh-data', (req, res) => res.json(mutation(db, req.body, 'refresh-data', () => {
    const { session, rows } = selectRows(db, req.body);
    if (rows.length !== 1) fail('Select one queue row to refresh.');
    const [row] = rows;
    const data = JSON.parse(row.data);
    let part;
    try {
      part = resolvePart(db, data.itemId, data.bomId, data.revisionId);
    } catch (error) {
      fail(error.message);
    }
    const identity = JSON.stringify([part.itemId, part.bomId, part.revisionId]);
    const duplicate = db.prepare("SELECT id FROM queue_rows WHERE session_id=? AND identity_key=? AND status='ACTIVE' AND id<>?")
      .get(session.id, identity, row.id);
    if (duplicate) fail('Another active row already uses this item, BOM, and revision.', 409);
    const refreshed = { ...data, ...part, plants: data.plants, jobMemo: data.jobMemo, quoteMemo: data.quoteMemo, notes: data.notes };
    if (data.abc) refreshed.unavailableFields = part.unavailableFields.filter(field => !['ABC classification', 'WIP', 'Safety Stock', 'Reorder Point'].includes(field));
    const { route } = choosePartRoute(refreshed, JSON.parse(session.routes));
    db.prepare('UPDATE queue_rows SET data=?,identity_key=?,route_id=?,route_name=?,version=version+1 WHERE id=?')
      .run(JSON.stringify(refreshed), identity, route.id, route.name, row.id);
    db.prepare('UPDATE queue_sessions SET version=version+1 WHERE id=?').run(session.id);
    return { partNumber: part.partNumber, routeName: route.name, moved: route.id !== row.route_id };
  })));
  post('/api/production-queue/empty', (req, res) => res.json(mutation(db, req.body, 'empty', () => {
    const session = fresh(db, req.body);
    const result = db.prepare("UPDATE queue_rows SET status='CLEARED',version=version+1 WHERE session_id=? AND status='ACTIVE'").run(session.id);
    db.prepare('UPDATE queue_sessions SET version=version+1 WHERE id=?').run(session.id);
    return { removed: result.changes };
  })));
  get('/api/queue-routes', (req, res) => { const config = db.prepare('SELECT * FROM queue_routes WHERE id=1').get(); res.json({ version: config.version, routes: JSON.parse(config.routes) }); });
  post('/api/queue-routes/save', (req, res) => {
    let routes; try { routes = validateRoutes(req.body.routes); } catch (e) { fail(e.message); }
    res.json(transaction(db, () => {
      const current = db.prepare('SELECT * FROM queue_routes WHERE id=1').get();
      if (current.version !== req.body.version) fail('Routes changed in another window. Reload before saving.', 409);
      if (JSON.parse(current.routes).some(r => !routes.some(n => n.id === r.id))) fail('Existing routes cannot be removed. Disable them instead.');
      db.prepare('UPDATE queue_routes SET routes=?,version=version+1 WHERE id=1').run(JSON.stringify(routes));
      return { version: current.version + 1, routes };
    }));
  });
  post('/api/queue-routes/test', (req, res) => {
    let routes, part; try { routes = validateRoutes(req.body.routes); part = resolvePart(db, req.body.itemId, req.body.bomId, req.body.revisionId); } catch (e) { fail(e.message); }
    const result = choosePartRoute(part, routes); res.json({ routeName: result.route.name, groupIndex: result.groupIndex, conditions: result.conditions, explanation: result.explanation, part });
  });
  get('/api/production-queue/workbook', async (req, res) => {
    const state = queueState(db, centralToday(abcClock())); if (!state.session) fail('Start a queue first.', 404);
    const routes = req.query.all === '1' ? state.routes : state.routes.filter(r => r.id === req.query.routeId);
    if (!routes.length) fail('Route not found.', 404);
    const buffer = await routeWorkbook(routes.map(route => ({ route, rows: state.rows.filter(r => r.routeId === route.id) })));
    res.attachment('production-queue.xlsx').send(buffer);
  });
  post('/api/production-exports', async (req, res) => {
    const info = requestInfo(req.body, 'export'); const prior = replay(db, info); if (prior) return res.json(prior);
    const selected = selectRows(db, req.body), type = req.body.type;
    if (!['COMBO', 'MANUAL'].includes(type)) fail('Select a valid export action.');
    const rows = selected.rows.map(rowView), batchId = id();
    let artifacts = { xlsx: null, csv: null }, metrics = null, exportDate = null;
    if (type === 'COMBO') {
      for (const overrides of [req.body.numberUpOverrides ?? {}, req.body.unitOverrides ?? {}]) {
        if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || Object.keys(overrides).some(key => !rows.some(r => r.id === key))) fail('Overrides must belong to selected active rows.');
      }
      try { metrics = calculateCombo(rows, req.body.input, req.body.numberUpOverrides, req.body.unitOverrides); } catch (e) { fail(e.message); }
      if (metrics.hasInvalidRows || rows.some(r => r.needsInfo || !r.netSuitePart?.trim())) fail('Complete source production information before exporting. Unit can be overridden in this combo.');
      exportDate = rows.map(r => r.firstNeedDate).filter(validDate).sort()[0] ?? req.body.exportDate;
      if (!validDate(exportDate)) fail('Enter a valid export date.');
      artifacts = await comboArtifacts(batchId, selected.route.name, exportDate, req.body.input, metrics);
    }
    res.json(transaction(db, () => {
      const duplicate = replay(db, info); if (duplicate) return duplicate;
      selectRows(db, req.body); // files were built outside the transaction: verify again before consuming rows
      db.prepare("INSERT INTO queue_exports(id,session_id,route_id,route_name,type,state,created_at,export_date,inputs,metrics,xlsx,csv) VALUES(?,?,?,?,?,'OPEN',?,?,?,?,?,?)")
        .run(batchId, selected.session.id, selected.route.id, selected.route.name, type, now(), exportDate, type === 'COMBO' ? JSON.stringify(req.body.input) : null, metrics ? JSON.stringify(metrics) : null, artifacts.xlsx, artifacts.csv);
      const insert = db.prepare('INSERT INTO queue_export_rows VALUES(?,?,?,?)');
      for (const raw of selected.rows) {
        const snapshot = rowView(raw); const effective = metrics?.rows.find(r => r.id === raw.id);
        if (effective) snapshot.unit = effective.unit;
        insert.run(batchId, raw.id, raw.identity_key, JSON.stringify(snapshot));
        db.prepare("UPDATE queue_rows SET status='EXPORTED',version=version+1 WHERE id=?").run(raw.id);
      }
      db.prepare('UPDATE queue_sessions SET version=version+1 WHERE id=?').run(selected.session.id);
      return remember(db, info, { batchId, type });
    }));
  });
  get('/api/production-exports', (req, res) => res.json({ batches: db.prepare('SELECT id,session_id,route_id,route_name,type,state,created_at,export_date,net_suite_url,finalized_at,restored_at,inputs,xlsx IS NOT NULL AS has_files FROM queue_exports ORDER BY created_at DESC,id').all().map(b => batchView(db, b)) }));
  get('/api/production-exports/:id', (req, res) => {
    if (!db.prepare('SELECT 1 FROM queue_exports WHERE id=?').get(req.params.id)) fail('Export not found.', 404);
    res.json({ rows: db.prepare('SELECT snapshot FROM queue_export_rows WHERE batch_id=?').all(req.params.id).map(r => JSON.parse(r.snapshot)) });
  });
  get('/api/production-exports/:id/:kind', (req, res) => {
    const batch = db.prepare('SELECT * FROM queue_exports WHERE id=?').get(req.params.id);
    const kind = req.params.kind;
    if (!batch || !['xlsx', 'csv'].includes(kind) || !batch[kind]) fail('Export file not found.', 404);
    res.attachment(`${batch.route_name.replace(/[^\w-]/g, '_')}_${batch.id}.${kind}`).send(Buffer.from(batch[kind]));
  });
  post('/api/production-exports/:id/finalize', (req, res) => res.json(transaction(db, () => {
    const batch = db.prepare('SELECT * FROM queue_exports WHERE id=?').get(req.params.id);
    if (!batch) fail('Export not found.', 404);
    if (batch.state !== 'OPEN') fail('Only an open batch can be finalized.', 409);
    let url; try { url = new URL(req.body.url); } catch { fail('Enter a valid NetSuite URL.'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) fail('Use an HTTP or HTTPS URL without credentials.');
    db.prepare("UPDATE queue_exports SET state='FINALIZED',net_suite_url=?,finalized_at=? WHERE id=?").run(url.href, now(), batch.id);
    return { finalized: true };
  })));
  post('/api/production-exports/:id/restore', (req, res) => res.json(mutation(db, req.body, `restore:${req.params.id}`, () => {
    const session = fresh(db, req.body), batch = db.prepare('SELECT * FROM queue_exports WHERE id=?').get(req.params.id);
    if (!batch) fail('Export not found.', 404);
    if (batch.state !== 'OPEN') fail('Finalized or restored batches cannot be restored.', 409);
    const snapshots = db.prepare('SELECT * FROM queue_export_rows WHERE batch_id=?').all(batch.id);
    for (const snapshot of snapshots) {
      if (db.prepare("SELECT 1 FROM queue_rows WHERE session_id=? AND identity_key=? AND status='ACTIVE'").get(session.id, snapshot.identity_key)) fail('An exported part already has active demand. Resolve that work before restoring this batch.', 409);
    }
    const routes = JSON.parse(session.routes);
    for (const snapshot of snapshots) {
      const data = routingPart(JSON.parse(snapshot.snapshot)), original = db.prepare('SELECT * FROM queue_rows WHERE id=?').get(snapshot.row_id);
      const target = batch.route_id === 'need-more-info' ? choosePartRoute(data, routes).route
        : routes.find(r => r.id === batch.route_id) ?? routes.find(r => r.id === 'unrouted');
      let rowId;
      if (original?.session_id === session.id && original.status === 'EXPORTED') {
        rowId = original.id;
        db.prepare("UPDATE queue_rows SET status='ACTIVE',data=?,route_id=?,route_name=?,version=version+1 WHERE id=?").run(JSON.stringify(data), target.id, target.name, rowId);
      } else {
        rowId = id();
        db.prepare("INSERT INTO queue_rows(id,session_id,route_id,route_name,identity_key,status,data,created_at) VALUES(?,?,?,?,?,'ACTIVE',?,?)").run(rowId, session.id, target.id, target.name, snapshot.identity_key, JSON.stringify(data), now());
        const originalDemands = db.prepare('SELECT * FROM queue_demands WHERE row_id=? ORDER BY first_need,created_at').all(snapshot.row_id);
        if (originalDemands.length) {
          for (const demand of originalDemands) db.prepare('INSERT INTO queue_demands VALUES(?,?,?,?,?,?,?)').run(id(), session.id, rowId, demand.quantity, demand.first_need, demand.source, demand.created_at);
        } else db.prepare('INSERT INTO queue_demands VALUES(?,?,?,?,?,?,?)').run(id(), session.id, rowId, data.quantity, data.firstNeedDate, JSON.stringify({ kind: 'restore', batchId: batch.id }), now());
      }
    }
    db.prepare("UPDATE queue_exports SET state='RESTORED',restored_at=? WHERE id=?").run(now(), batch.id);
    db.prepare('UPDATE queue_sessions SET version=version+1 WHERE id=?').run(session.id);
    return { restored: snapshots.length };
  })));
  post('/api/production-exports/:id/delete', (req, res) => res.json(transaction(db, () => {
    if (!db.prepare('SELECT 1 FROM queue_exports WHERE id=?').get(req.params.id)) fail('Export not found.', 404);
    db.prepare('DELETE FROM queue_export_rows WHERE batch_id=?').run(req.params.id);
    db.prepare('DELETE FROM queue_exports WHERE id=?').run(req.params.id);
    return { deleted: true };
  })));
}
