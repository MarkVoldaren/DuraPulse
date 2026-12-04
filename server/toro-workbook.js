import { posix } from 'node:path';
import { SaxesParser } from 'saxes';
import yauzl from 'yauzl';

const MiB = 1024 * 1024;
const day = 86400000;
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const headers = ['Customer part no.', 'Plant ID', 'Key figures'];

export class ForecastError extends Error {}

function dateValue(text) {
  const match = /^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})$/.exec(text);
  if (!match) return NaN;
  const month = months.indexOf(match[2]);
  if (month < 0) return NaN;
  const value = Date.UTC(Number(match[3]), month, Number(match[1]));
  return new Date(value).getUTCMonth() === month ? value : NaN;
}

function column(ref) {
  let index = 0;
  for (let i = 0; i < ref.length; i++) {
    const digit = ref.charCodeAt(i) - 64;
    if (digit < 1 || digit > 26) break;
    index = index * 26 + digit;
  }
  return index;
}

async function readXml(zip, entry, maxBytes, handlers) {
  if (!entry || entry.uncompressedSize > maxBytes) {
    throw new ForecastError('The workbook is missing a required sheet or exceeds the expanded size limit.');
  }
  const parser = new SaxesParser();
  parser.on('doctype', () => { throw new ForecastError('XML document types are unsupported.'); });
  for (const [event, handler] of Object.entries(handlers)) parser.on(event, handler);
  const stream = await zip.openReadStreamPromise(entry);
  for await (const chunk of stream.setEncoding('utf8')) parser.write(chunk);
  parser.close();
}

async function readStrings(zip, entry) {
  const strings = [];
  if (!entry) return strings;
  let value;
  let text = false;
  let phonetic = false;
  await readXml(zip, entry, 32 * MiB, {
    opentag({ name }) {
      if (name === 'si') value = '';
      if (name === 'rPh') phonetic = true;
      if (name === 't' && !phonetic) text = true;
    },
    text(chunk) { if (text) value += chunk; },
    closetag({ name }) {
      if (name === 't') text = false;
      if (name === 'rPh') phonetic = false;
      if (name === 'si') strings.push(value);
    },
  });
  return strings;
}

async function readProduct(zip, entry, strings, save) {
  let columns;
  let row;
  let cell;
  let capture = false;
  let orderRows = 0;

  await readXml(zip, entry, 2 * 1024 * MiB, {
    opentag({ name, attributes }) {
      if (name === 'row') {
        const index = Number(attributes.r);
        if (index >= 4) row = { index, cells: new Map(), lastColumn: 0 };
      } else if (name === 'c' && row) {
        const ref = attributes.r ?? '';
        const index = column(ref);
        if (index <= row.lastColumn) throw new ForecastError(`Invalid cell order in Product row ${row.index}.`);
        row.lastColumn = index;
        if (row.index === 4 || columns?.ids.includes(index) ||
            (columns?.dates.has(index) && row.cells.get(columns.ids[2])?.value === 'Order forecast')) {
          cell = { index, ref, type: attributes.t ?? 'n', value: '' };
        }
      } else if (cell && (name === 'v' || (name === 't' && cell.type === 'inlineStr'))) {
        capture = true;
      }
    },
    text(value) { if (capture) cell.value += value; },
    closetag({ name }) {
      if (name === 'v' || name === 't') capture = false;
      if (name === 'c' && cell) {
        if (cell.type === 's') {
          if (!/^\d+$/.test(cell.value) || strings[Number(cell.value)] === undefined) {
            throw new ForecastError(`Invalid shared text at Product!${cell.ref}.`);
          }
          cell.value = strings[Number(cell.value)];
        }
        cell.value = cell.value.trim();
        row.cells.set(cell.index, cell);
        cell = undefined;
      }
      if (name !== 'row' || !row) return;

      if (row.index === 4) {
        const ids = headers.map(header => {
          const matches = [...row.cells.values()].filter(cell => cell.value === header);
          return matches.length === 1 ? matches[0].index : 0;
        });
        if (ids.some(id => !id) || ids[0] >= ids[2] || ids[1] >= ids[2] ||
            [...row.cells.values()].some(cell => cell.index > ids[2] + 365 && cell.value)) {
          throw new ForecastError('Invalid headers in Product row 4.');
        }
        const dates = new Map();
        let first;
        for (let offset = 0; offset < 365; offset++) {
          const index = ids[2] + offset + 1;
          const value = dateValue(row.cells.get(index)?.value ?? '');
          if (offset === 0) first = value;
          if (!Number.isFinite(value) || value !== first + offset * day) {
            throw new ForecastError('Expected 365 consecutive daily dates in Product row 4.');
          }
          dates.set(index, new Date(value).toISOString().slice(0, 10));
        }
        columns = { ids, dates };
      } else if (columns && row.cells.get(columns.ids[2])?.value === 'Order forecast') {
        orderRows++;
        const part = row.cells.get(columns.ids[0])?.value;
        const plant = row.cells.get(columns.ids[1])?.value;
        for (const [index, entry] of row.cells) {
          if (!columns.dates.has(index) || (!entry.value && entry.type !== 'e')) continue;
          const quantity = Number(entry.value);
          if (entry.type !== 'n' || !Number.isFinite(quantity) || quantity < 0 ||
              !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(entry.value)) {
            throw new ForecastError(`Expected a nonnegative number at Product!${entry.ref}.`);
          }
          if (quantity === 0) continue;
          if (!part || !plant) throw new ForecastError(`Missing customer part number or plant ID in Product row ${row.index}.`);
          const date = columns.dates.get(index);
          if (!save(part, plant, date, quantity)) {
            throw new ForecastError(`Duplicate customer part, plant and date at Product!${entry.ref}.`);
          }
        }
      }
      row = undefined;
    },
  });
  if (!columns) throw new ForecastError('Expected the forecast headers in Product row 4.');
  if (!orderRows) throw new ForecastError('No Order forecast rows were found on the Product sheet.');
}

export async function readForecast(path, save) {
  const zip = await yauzl.openPromise(path, { lazyEntries: true, autoClose: false });
  try {
    if (zip.entryCount > 4096) throw new ForecastError('The workbook has too many archive entries.');
    const entries = new Map();
    for await (const entry of zip.eachEntry()) {
      if (entries.has(entry.fileName)) throw new ForecastError('Duplicate workbook archive entries.');
      entries.set(entry.fileName, entry);
    }
    let productId;
    await readXml(zip, entries.get('xl/workbook.xml'), MiB, {
      opentag({ name, attributes }) {
        if (name === 'sheet' && attributes.name === 'Product') productId = attributes['r:id'];
      },
    });
    if (!productId) throw new ForecastError('The workbook must contain a Product sheet.');
    let target;
    await readXml(zip, entries.get('xl/_rels/workbook.xml.rels'), MiB, {
      opentag({ name, attributes }) {
        if (name === 'Relationship' && attributes.Id === productId &&
            attributes.Type?.endsWith('/worksheet') && attributes.TargetMode !== 'External') {
          target = attributes.Target;
        }
      },
    });
    if (!target) throw new ForecastError('The Product sheet could not be located.');
    const sheet = target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join('xl', target));
    if (!sheet.startsWith('xl/worksheets/')) throw new ForecastError('Invalid Product sheet location.');
    const strings = await readStrings(zip, entries.get('xl/sharedStrings.xml'));
    await readProduct(zip, entries.get(sheet), strings, save);
  } finally {
    zip.close();
  }
}
