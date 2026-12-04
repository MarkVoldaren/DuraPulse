import { parse } from 'csv-parse/sync';

export const datasets = {
  itemMaster: {
    label: 'Item master',
    table: 'items',
    key: ['item_id'],
    columns: {
      item_id: 'Item Internal ID',
      item_name: 'Item Name',
      description: 'Description',
      upc_code: 'UPC Code',
      length: 'LENGTH',
      width: 'WIDTH',
      label_length: 'Label Length',
      label_width: 'Label Width',
      item_no_1: 'ITEMNO1',
      item_no_2: 'ITEMNO2',
      over_item_no: 'OVERITEMNO',
      colors: 'COLORS',
      cutouts: 'Cutouts',
      customer_approval: 'Customer Approval',
      approval_date: 'Approval Date',
      machine_type: 'Machine Type',
      variable_data: 'Variable Data',
      inactive: 'Inactive',
      express_image_item: 'Express Image Item',
      duramark_approved: 'DuraMark Approved',
      no_up_l: 'NOUPL',
      no_up_w: 'NOUPW',
      outsourced: 'Outsourced?',
      item_type: 'Type',
      costing_method: 'Costing Method',
      material_sandwich: 'Material Sandwich',
      overlaminate: 'Overlaminate',
      base_material: 'Base Material',
      base_price: 'Base Price',
      on_hand: 'On Hand',
      on_order: 'On Order',
      art_memo: 'ARTMEMO',
      customer_revision_id: 'Customer Revision ID',
    },
    optional: ['cutouts', 'description', 'art_memo', 'customer_revision_id'],
  },
  bomConnectors: {
    label: 'BOM connectors',
    table: 'bom_connectors',
    key: ['item_id', 'bom_id'],
    columns: {
      item_id: 'Item Internal ID',
      item_name: 'Item Name',
      bom_id: 'Bill of Materials Internal ID',
      bom_name: 'Item Bill of Materials',
      master_default: 'Master Default?',
    },
  },
  bomComponents: {
    label: 'BOM components',
    table: 'bom_components',
    key: [],
    requiredIds: ['bom_id', 'revision_id', 'component_id'],
    columns: {
      bom_id: 'Bill of Materials Internal ID',
      bom_name: 'Bill of Materials Name',
      revision_id: 'Bill of Materials Revision Internal ID',
      revision_name: 'Bill of Materials Revision Name',
      component_id: 'Component Internal ID',
      component_name: 'Component Name',
      quantity: 'Component Quantity',
      units: 'Units',
    },
  },
};

export class ImportError extends Error {
  constructor(message, file, record) {
    super(message);
    this.file = file;
    this.record = record;
  }
}

export function readCsv(file, dataset) {
  const name = file.originalname;
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
  } catch {
    throw new ImportError('Expected a UTF-8 CSV file.', name);
  }

  const fields = Object.entries(dataset.columns);
  const keyIndexes = dataset.key.map(key => fields.findIndex(([field]) => field === key));
  const idFields = dataset.requiredIds ?? dataset.key;
  const ids = new Set();
  const hasTotalsFooter = dataset === datasets.itemMaster;
  const input = Buffer.from(content);
  let indexes;
  let rows;
  try {
    rows = parse(input, {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: hasTotalsFooter,
      on_record(record, context) {
        if (hasTotalsFooter && context.records > 1 && record[0]?.trim() === 'Overall Total'
          && /^[\r\n]*$/.test(input.toString('utf8', context.bytes))) {
          return null;
        }
        if (context.error) throw context.error;

        if (context.records === 1) {
          const headers = record.map(value => value.trim());
          if (new Set(headers).size !== headers.length) {
            throw new ImportError('Column headers must be unique.', name, 1);
          }
          indexes = fields.map(([field, header]) => {
            const index = headers.indexOf(header);
            return index === -1 && field === 'cutouts' ? headers.indexOf('CUTOUTS') : index;
          });
          const missing = fields.filter(([field], i) =>
            indexes[i] === -1 && !dataset.optional?.includes(field));
          if (missing.length) {
            const names = missing.map(([, header]) => header).join(', ');
            throw new ImportError(`Expected the ${dataset.label} export. Missing columns: ${names}.`, name, 1);
          }
          return null;
        }

        const values = fields.map(([field, header], i) => {
          const value = record[indexes[i]] ?? '';
          if (idFields.includes(field) && !value.trim()) {
            throw new ImportError(`Missing ${header}.`, name, context.records);
          }
          return value === '' ? null : value;
        });
        if (keyIndexes.length) {
          const key = JSON.stringify(keyIndexes.map(i => values[i]));
          if (ids.has(key)) {
            throw new ImportError('Duplicate identifier or identifier pair.', name, context.records);
          }
          ids.add(key);
        }
        return values;
      },
    });
  } catch (error) {
    if (error.code?.startsWith('CSV_')) {
      throw new ImportError(`Malformed CSV (line ${error.lines}).`, name, error.records + 1);
    }
    throw error;
  }
  if (!rows.length) throw new ImportError('The CSV must contain at least one data record.', name);
  return rows;
}

export function validateImport(files) {
  for (const [field, dataset] of Object.entries(datasets)) {
    if (!files?.[field]?.[0]) throw new ImportError(`Select the ${dataset.label} CSV.`);
  }
  return Object.fromEntries(Object.entries(datasets).map(([field, dataset]) =>
    [field, readCsv(files[field][0], dataset)]));
}
