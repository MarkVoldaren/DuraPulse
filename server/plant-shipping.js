import express from 'express';
import { INTIMIDATOR_CUSTOMER } from '../shared/sales-customers.js';

export const WINDOM = 'Toro Company : The Toro Company - 02';
export const JUAREZ_1030 = 'Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd 1030';
export const plants = {
  windom: { name: 'Windom', customer: WINDOM, day: 2, carrier: 'ABF Freight - 3rd Party Billing' },
  exmark: { name: 'Exmark', customer: 'Toro Company : The Toro Company - 27', day: 3, carrier: 'SAIA - 3rd Party Billing', upsDays: 2 },
  tomah: { name: 'Tomah', customer: 'Toro Company : The Toro Company - 06', day: 1, carrier: 'XPO - 3rd Party Billing', shipOverdueToday: true },
  plymouth: { name: 'Plymouth', customer: 'Toro Company : The Toro Company - 05', day: 5, carrier: 'UPS Ground', groundOnly: true },
  intimidator: { name: 'Intimidator', customer: INTIMIDATOR_CUSTOMER, day: 5, carrier: 'UPS Ground', groundOnly: true },
  juarez1030: { name: 'Juarez 1030', customer: JUAREZ_1030, day: 4, carrier: 'Other', noDesignation: true, crossDock: 'PROTRANS' },
  juarez1029: { name: 'Juarez 1029', customer: 'Toro Company : Toro Princ. Mfg. Singapore Pte.Ltd. 1029', day: 5, carrier: 'UPS Ground', noDesignation: true, crossDock: 'UPS' },
};

export function defaultShippingRule(plant) {
  return {
    day: plant.day,
    transitDays: plant.crossDock ? 5 : 1,
    earlyDays: plant.crossDock ? 15 : 5,
    upsDays: plant.groundOnly || plant.crossDock ? null : plant.upsDays ?? 1,
    allowSameDay: Boolean(plant.groundOnly),
    shipOverdueToday: Boolean(plant.shipOverdueToday),
  };
}

export function createPlantShippingRules(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS plant_shipping_rules (
    plant TEXT PRIMARY KEY, rule TEXT NOT NULL, version INTEGER NOT NULL
  ) STRICT`);
}

export function plantShippingRules(db) {
  const saved = new Map(db.prepare('SELECT plant, rule, version FROM plant_shipping_rules').all().map(row => [row.plant, row]));
  return Object.fromEntries(Object.entries(plants).map(([key, plant]) => {
    const row = saved.get(key);
    return [key, { ...defaultShippingRule(plant), ...(row && JSON.parse(row.rule)), version: row?.version ?? 0 }];
  }));
}

export function addPlantShippingRoutes(app, db, writeAccess) {
  const path = '/api/dictionaries/plant-shipping';
  app.get(path, (req, res) => {
    const rules = plantShippingRules(db);
    res.json({ rows: Object.entries(plants).map(([key, plant]) => ({ key, name: plant.name, carrier: plant.carrier,
      mode: plant.crossDock ? 'Cross-dock' : plant.groundOnly ? 'Weekly UPS Ground' : 'Truck with UPS fallback', ...rules[key] })) });
  });
  app.post(`${path}/entry`, writeAccess, express.json({ limit: '8kb' }), (req, res) => {
    const { key, version, day, transitDays, earlyDays, upsDays, allowSameDay, shipOverdueToday } = req.body ?? {};
    if (typeof key !== 'string' || !Object.hasOwn(plants, key)) return res.status(404).json({ error: 'Unknown plant.' });
    const plant = plants[key];
    const hasFallback = defaultShippingRule(plant).upsDays !== null;
    const integerInRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
    if (!Number.isSafeInteger(version) || version < 0 || !integerInRange(day, 1, 5) || !integerInRange(transitDays, 1, 60) ||
      !integerInRange(earlyDays, 0, 60) || (hasFallback ? !integerInRange(upsDays, 1, 60) : upsDays !== null) ||
      typeof allowSameDay !== 'boolean' || typeof shipOverdueToday !== 'boolean') {
      return res.status(400).json({ error: 'Choose a weekday, transit days from 1 to 60, and an early-arrival window from 0 to 60.' });
    }
    const rule = { day, transitDays, earlyDays, upsDays, allowSameDay, shipOverdueToday };
    db.exec('BEGIN IMMEDIATE');
    try {
      const { version: currentVersion, ...current } = plantShippingRules(db)[key];
      if (version !== currentVersion) {
        db.exec('ROLLBACK');
        return res.status(409).json({ error: 'This plant rule changed in another session. Reload the table and review the saved rule.' });
      }
      if (JSON.stringify(current) !== JSON.stringify(rule)) {
        db.prepare('INSERT OR REPLACE INTO plant_shipping_rules (plant, rule, version) VALUES (?, ?, ?)')
          .run(key, JSON.stringify(rule), version + 1);
        db.prepare(`UPDATE windom_orders SET status = 'review', reasons = ? WHERE internal_id IN (
          SELECT internal_id FROM sales_orders WHERE name = ? AND status = 'Pending Approval'
        )`).run(JSON.stringify(['Plant shipping rules changed. Run the plant preview and apply again.']), plant.customer);
      }
      db.exec('COMMIT');
      res.json({ saved: true });
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  });
}
