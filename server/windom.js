import express from 'express';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { addDays, businessDay, chicagoDate, formatSalesDate, nextTruckDay, parseSalesDate, truckDate, weekday } from '../shared/sales-dates.js';
import { dictionaryEntries } from './dictionaries.js';
import { INTIMIDATOR_CUSTOMER, unknownDesignation } from '../shared/sales-customers.js';

export const WINDOM = 'Toro Company : The Toro Company - 02';
export const JUAREZ_1030 = 'Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd 1030';
export const plants = {
  windom: { name: 'Windom', customer: WINDOM, day: 2, carrier: 'ABF Freight - 3rd Party Billing' },
  exmark: { name: 'Exmark', customer: 'Toro Company : The Toro Company - 27', day: 3, carrier: 'SAIA - 3rd Party Billing' },
  tomah: { name: 'Tomah', customer: 'Toro Company : The Toro Company - 06', day: 1, carrier: 'XPO - 3rd Party Billing' },
  plymouth: { name: 'Plymouth', customer: 'Toro Company : The Toro Company - 05', day: 5, carrier: 'UPS Ground', groundOnly: true },
  intimidator: { name: 'Intimidator', customer: INTIMIDATOR_CUSTOMER, day: 5, carrier: 'UPS Ground', groundOnly: true },
  juarez1030: { name: 'Juarez 1030', customer: JUAREZ_1030, day: 4, carrier: 'Other', noDesignation: true, crossDock: 'PROTRANS' },
  juarez1029: { name: 'Juarez 1029', customer: 'Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd. 1029', day: 5, carrier: 'UPS Ground', noDesignation: true, crossDock: 'UPS' },
};

function juarezShipment(delivery, firstShipment, departureDay) {
  // Arrival is one week after departure (five business days).
  // Round up to the first departure that meets the 15-business-day window.
  let earliestArrival = delivery;
  for (let i = 0; i < 15; i++) earliestArrival = businessDay(earliestArrival, -1);
  const earliestDeparture = nextTruckDay(addDays(earliestArrival, -8), departureDay);
  return earliestDeparture < firstShipment ? firstShipment : earliestDeparture;
}
export function invalidateWindom(db, order) {
  db.prepare("UPDATE windom_orders SET status='review', reasons=? WHERE internal_id=?").run(JSON.stringify(['Saved edits changed. Run the plant preview and apply again.']), order);
}
export function windomPreview(rows, todayString, designate, plant = plants.windom, maps = {}) {
  const today = parseSalesDate(todayString);
  const cutoff = plant.groundOnly ? addDays(today, -1) : today;
  const firstShipment = nextTruckDay(cutoff, plant.day);
  const selected = new Set(rows.filter(r => r.name === plant.customer && r.status === 'Pending Approval').map(r => r.internal_id));
  const groups = new Map();
  for (const row of rows) if (selected.has(row.internal_id)) {
    if (!groups.has(row.internal_id)) groups.set(row.internal_id, []);
    groups.get(row.internal_id).push(row);
  }
  const orders = [];
  for (const [id, lines] of groups) {
    const reasons = [];
    const warnings = [];
    const keys = lines.map(r => r.line_id?.trim());
    if (!id?.trim() || keys.some(k => !k) || new Set(keys).size !== keys.length) reasons.push('Missing or duplicate order/line identifiers.');
    if (lines.some(r => r.name !== plant.customer || r.status !== 'Pending Approval')) reasons.push(`Order contains lines outside the exact ${plant.name} Pending Approval scope.`);
    const manualCarriers = [...new Set(lines.filter(row => row.provenance.ship_via === 'manual').map(row => row.ship_via))];
    const manualCarrier = manualCarriers.length === 1 ? manualCarriers[0] : null;
    if (manualCarriers.length > 1) reasons.push('Conflicting manual Ship Via values. Save the same value or revert the extra overrides.');
    if (manualCarrier) warnings.push(`Using saved Ship Via ${manualCarrier} for the whole order. Review calculated ship dates for this carrier.`);
    let ups = plant.groundOnly === true;
    const proposals = lines.map(row => {
      const delivery = parseSalesDate(row.delivery_requested);
      const manualShip = row.provenance.ship_date === 'manual' ? parseSalesDate(row.proposed.ship_date) : null;
      const deliveryIssues = manualShip ? warnings : reasons;
      if (!delivery) deliveryIssues.push(`Line ${row.line_id || '?'}: missing or invalid Delivery Requested.`);
      else if (!weekday(delivery) && !(plant === plants.tomah && delivery < today)) deliveryIssues.push(`Line ${row.line_id || '?'}: weekend Delivery Requested.`);
      const manual = row.provenance.toro_prod_line === 'manual' && row.proposed.toro_prod_line?.trim();
      const designation = plant.groundOnly || plant.noDesignation ? (row.toro_prod_line ?? '') : manual ? row.proposed.toro_prod_line : designate(plant.customer, row.upc_code, maps);
      if (plant === plants.windom && (!designation?.trim() || unknownDesignation(designation))) reasons.push(`Line ${row.line_id || '?'}: unknown ${plant.name} designation; save a manual Toro Prod Line #.`);
      let truck = delivery && weekday(delivery) ? truckDate(delivery, cutoff, plant.day) : null;
      if (manualShip) {
        const arrival = plant.groundOnly && (!manualCarrier || manualCarrier === 'UPS Ground') ? businessDay(manualShip, 1) : null;
        warnings.push(`Line ${row.line_id || '?'}: using saved Ship Date ${formatSalesDate(manualShip)}.` +
          (arrival ? ` Estimated UPS Ground arrival ${formatSalesDate(arrival)}${delivery && arrival > delivery ? ' is after the requested date' : ''}.` :
            delivery && manualShip > delivery ? ' Ship Date is after the requested date.' : ''));
      }
      if (!manualShip && plant.crossDock && delivery) {
        truck = juarezShipment(delivery, firstShipment, plant.day);
        const arrival = addDays(truck, 7);
        if (arrival > delivery) warnings.push(`Line ${row.line_id || '?'}: estimated arrival ${formatSalesDate(arrival)} is after the requested date. Scheduled on the next available ${plant.day === 4 ? 'Thursday' : 'Friday'}.`);
      }
      if (!manualShip && plant.groundOnly && delivery && weekday(delivery) && !truck) reasons.push(`Line ${row.line_id || '?'}: no Friday UPS Ground shipment can meet the requested date.`);
      if (!truck && !manualShip) ups = true;
      return { rowId: row.row_id, lineId: row.line_id, item: row.item, upc: row.upc_code, deliveryRequested: row.delivery_requested,
        original: row.original, current: Object.fromEntries(['toro_prod_line', 'ship_date', 'ship_via'].map(f => [f, row[f] ?? ''])),
        designation, manualDesignation: Boolean(manual), manualShipDate: Boolean(manualShip), manualShip, manualShipVia: row.provenance.ship_via === 'manual', truck, delivery };
    });
    const carrier = manualCarrier || (ups ? 'UPS Ground' : plant.carrier);
    for (const line of proposals) {
      let ship = ups && !plant.groundOnly && line.delivery ? businessDay(line.delivery, -1) : line.truck;
      if (ship && ups && plant === plants.exmark) ship = businessDay(ship, -1);
      if (plant === plants.tomah && line.delivery && line.delivery < today) ship = today;
      if (line.manualShipDate) ship = line.manualShip;
      line.proposed = { toro_prod_line: line.designation, ship_date: ship ? formatSalesDate(ship) : '', ship_via: line.manualShipVia ? line.current.ship_via : carrier };
      if (ship && ship < today) reasons.push(`Line ${line.lineId || '?'}: ${line.manualShipDate ? 'saved' : 'calculated'} Ship Date ${formatSalesDate(ship)} is before today.`);
      delete line.delivery; delete line.truck; delete line.designation; delete line.manualShip;
    }
    orders.push({ internalId: id, documentNumber: lines[0].document_number, method: manualCarrier ? 'Manual Ship Via' : carrier.startsWith('UPS ') ? 'UPS' : 'Truck', held: reasons.length > 0, reasons: [...new Set(reasons)], warnings, lines: proposals });
  }
  return { calculationDate: todayString, nextShipment: formatSalesDate(firstShipment), nextTruck: plant.groundOnly ? null : formatSalesDate(firstShipment), ...(plant === plants.windom ? { nextTuesday: formatSalesDate(firstShipment) } : {}), orders,
    summary: { orders: orders.length, lines: orders.reduce((n, o) => n + o.lines.length, 0), held: orders.filter(o => o.held).length,
      unknown: orders.flatMap(order => order.lines).filter(line => unknownDesignation(line.proposed.toro_prod_line)).length,
      manual: orders.filter(o => !o.held && o.method === 'Manual Ship Via').length,
      truck: orders.filter(o => !o.held && o.method === 'Truck').length, ups: orders.filter(o => !o.held && o.method === 'UPS').length } };
}

export function addWindomRoutes(app, db, localOnly, helpers, clock = () => new Date()) {
  for (const [key, plant] of Object.entries(plants)) {
    const entries = () => key === 'exmark' || key === 'tomah' ? dictionaryEntries(db, key) : [];
    const secret = randomBytes(32);
    const state = () => createHash('sha256').update(JSON.stringify({ revision: helpers.revision(db), dictionary: entries(),
      drafts: db.prepare('SELECT * FROM sales_drafts ORDER BY row_id, field').all(), reviews: db.prepare('SELECT * FROM windom_orders ORDER BY internal_id').all() })).digest('hex');
    const signature = payload => createHmac('sha256', secret).update(payload).digest('base64url');
    const token = payload => { const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url'); return `${encoded}.${signature(encoded)}`; };
    const requireFormat = (req, res, next) => {
      if (req.body?.revision !== helpers.revision(db)) return res.status(409).json({ error: 'The sales snapshot changed. Reload the queue.' });
      if (db.prepare('SELECT version FROM sales_format WHERE id=1').get().version !== 2) return res.status(409).json({ error: 'Import the new sales snapshot with Toro Prod Line #, Delivery Requested, and Memo (Main) before scheduling.' });
      next();
    };
    const previewFor = date => windomPreview(helpers.queueData(db).rows, date, helpers.designate, plant, { [key]: new Map(entries().map(row => [row[0], row])) });
    app.post(`/api/sales-orders/${key}/preview`, localOnly, express.json(), requireFormat, (req, res) => {
      const date = chicagoDate(clock());
      const preview = previewFor(date);
      res.json({ ...preview, token: token({ state: state(), date }) });
    });
    app.post(`/api/sales-orders/${key}/apply`, localOnly, express.json(), requireFormat, (req, res) => {
      let payload;
      try {
        const [encoded, signed, extra] = (req.body.token ?? '').split('.');
        const expected = Buffer.from(signature(encoded)); const actual = Buffer.from(signed ?? '');
        if (extra || expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error();
        payload = JSON.parse(Buffer.from(encoded, 'base64url').toString());
      } catch { return res.status(409).json({ error: 'Invalid or expired preview. Preview again.' }); }
      const date = chicagoDate(clock());
      db.exec('BEGIN IMMEDIATE');
      try {
        if (payload.state !== state() || payload.date !== date) {
          db.exec('ROLLBACK');
          return res.status(409).json({ error: 'The snapshot, dictionary, saved edits, review state, or Chicago date changed. Preview again.' });
        }
        const preview = previewFor(date);
        for (const order of preview.orders) {
          if (!order.held) for (const line of order.lines) for (const [field, value] of Object.entries(line.proposed)) {
            if (field === 'toro_prod_line' && (plant.groundOnly || plant.noDesignation || line.manualDesignation)) continue;
            if (field === 'ship_date' && line.manualShipDate) continue;
            if (field === 'ship_via' && line.manualShipVia) continue;
            helpers.saveDraft(db, line.rowId, field, value, key);
          }
          db.prepare('INSERT OR REPLACE INTO windom_orders VALUES (?, ?, ?)').run(order.internalId ?? '', order.held ? 'held' : 'validated', JSON.stringify(order.reasons));
        }
        db.exec('COMMIT');
        res.json(preview.summary);
      } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
    });
  }
}
