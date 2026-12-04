import yauzl from 'yauzl';
import { SaxesParser } from 'saxes';
import { posix } from 'node:path';

// Read the first worksheet only; preserve text and sparse column positions.
export async function firstWorksheet(buffer) {
  const zip = await new Promise((resolve, reject) => yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false }, (e, z) => e ? reject(e) : resolve(z)));
  try {
    const entries = new Map();
    for await (const entry of zip.eachEntry()) {
      if (entries.size >= 4096 || entries.has(entry.fileName)) throw new Error('Invalid workbook archive.');
      entries.set(entry.fileName, entry);
    }
    async function xml(path, handlers) {
      const entry = entries.get(path);
      if (!entry || entry.uncompressedSize > 32 * 1024 * 1024) throw new Error('Missing or oversized workbook content.');
      const parser = new SaxesParser();
      parser.on('doctype', () => { throw new Error('XML document types are unsupported.'); });
      for (const [event, fn] of Object.entries(handlers)) parser.on(event, fn);
      const stream = await zip.openReadStreamPromise(entry);
      let bytes = 0;
      for await (const chunk of stream.setEncoding('utf8')) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 32 * 1024 * 1024) throw new Error('Expanded workbook content is too large.');
        parser.write(chunk);
      }
      parser.close();
    }
    let sheetId;
    await xml('xl/workbook.xml', { opentag: t => { if (t.name === 'sheet' && !sheetId) sheetId = t.attributes['r:id']; } });
    let target;
    await xml('xl/_rels/workbook.xml.rels', { opentag: t => { if (t.attributes.Id === sheetId) target = t.attributes.Target; } });
    if (!target) throw new Error('Missing first worksheet.');
    const sheetPath = target.startsWith('/') ? target.slice(1) : posix.normalize(`xl/${target}`);
    const strings = [];
    let text = '', capture = false, phonetic = false;
    if (entries.has('xl/sharedStrings.xml')) await xml('xl/sharedStrings.xml', {
      opentag(t) { if (t.name === 'si') text = ''; if (t.name === 'rPh') phonetic = true; if (t.name === 't' && !phonetic) capture = true; },
      text(v) { if (capture) text += v; },
      closetag(t) { if (t.name === 't') capture = false; if (t.name === 'rPh') phonetic = false; if (t.name === 'si') strings.push(text); },
    });
    const rows = [];
    let row, cell;
    await xml(sheetPath, {
      opentag(t) {
        if (t.name === 'row') row = [];
        if (t.name === 'c') {
          const letters = /^([A-Z]+)/.exec(t.attributes.r ?? '')?.[1];
          if (!letters) throw new Error('Invalid cell reference.');
          let index = 0; for (const letter of letters) index = index * 26 + letter.charCodeAt(0) - 64;
          cell = { index: index - 1, type: t.attributes.t, value: '' };
        }
        if (cell && (t.name === 'v' || t.name === 't')) capture = true;
      },
      text(v) { if (capture && cell) cell.value += v; },
      closetag(t) {
        if (t.name === 'v' || t.name === 't') capture = false;
        if (t.name === 'c' && cell) {
          if (cell.type === 'e') throw new Error('Workbook contains an error cell.');
          const value = cell.type === 's' ? strings[Number(cell.value)] : cell.value;
          if (value === undefined) throw new Error('Invalid shared string.');
          row[cell.index] = value; cell = null;
        }
        if (t.name === 'row') { rows.push(row); row = null; }
      },
    });
    return rows;
  } finally { zip.close(); }
}
