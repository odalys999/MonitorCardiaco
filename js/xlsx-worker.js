/* global fflate, importScripts, postMessage */
importScripts('../assets/vendor/fflate-0.8.2.js');

const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const sheetNS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const packageNS = 'http://schemas.openxmlformats.org/package/2006/';
const relationshipNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const maxRows = 1_048_576;
let zip;
let sheet;
let sheetNumber = 0;
let rowNumber = 0;
let columns;
let parts = [];

function escaped(value) {
  return value.replace(/_x[0-9a-fA-F]{4}_|[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[&<>]/g, match => {
    if (match.length > 1) return '_x005F_' + match.slice(1);
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[match] ?? '_x' + match.charCodeAt(0).toString(16).padStart(4, '0') + '_';
  }).replaceAll('\r', '&#13;');
}
function push(object, text, final = false) {
  object.push(fflate.strToU8(text), final);
}
function file(name, content) {
  const entry = new fflate.ZipDeflate(name);
  zip.add(entry);
  push(entry, xml + content, true);
}
function newSheet() {
  if (sheet) push(sheet, '</sheetData></worksheet>', true);
  sheetNumber++;
  rowNumber = 0;
  sheet = new fflate.ZipDeflate('xl/worksheets/sheet' + sheetNumber + '.xml');
  zip.add(sheet);
  push(sheet, xml + '<worksheet xmlns="' + sheetNS + '"><sheetData>');
  addRows([columns]);
}
function addRows(rows) {
  let chunk = '';
  for (const values of rows) {
    if (rowNumber === maxRows) {
      if (chunk) push(sheet, chunk);
      chunk = '';
      newSheet();
    }
    rowNumber++;
    const cells = values.map((value, index) => '<c r="' + String.fromCharCode(65 + index) + rowNumber
      + '" t="inlineStr"><is><t xml:space="preserve">' + escaped(value) + '</t></is></c>').join('');
    chunk += '<row r="' + rowNumber + '">' + cells + '</row>';
  }
  if (chunk) push(sheet, chunk);
}
function finish() {
  push(sheet, '</sheetData></worksheet>', true);
  const ids = Array.from({ length: sheetNumber }, (_, index) => index + 1);
  const ooxml = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
  const relType = 'application/vnd.openxmlformats-package.relationships+xml';
  file('[Content_Types].xml', '<Types xmlns="' + packageNS + 'content-types"><Default Extension="rels" ContentType="' + relType
    + '"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="' + ooxml
    + 'sheet.main+xml"/>' + ids.map(id => '<Override PartName="/xl/worksheets/sheet' + id + '.xml" ContentType="' + ooxml
      + 'worksheet+xml"/>').join('') + '</Types>');
  file('_rels/.rels', '<Relationships xmlns="' + packageNS + 'relationships"><Relationship Id="rId1" Type="'
    + relationshipNS + '/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  file('xl/workbook.xml', '<workbook xmlns="' + sheetNS + '" xmlns:r="' + relationshipNS + '"><sheets>'
    + ids.map(id => '<sheet name="Mediciones ' + id + '" sheetId="' + id + '" r:id="rId' + id + '"/>').join('') + '</sheets></workbook>');
  file('xl/_rels/workbook.xml.rels', '<Relationships xmlns="' + packageNS + 'relationships">' + ids.map(id =>
    '<Relationship Id="rId' + id + '" Type="' + relationshipNS + '/worksheet" Target="worksheets/sheet' + id + '.xml"/>').join('') + '</Relationships>');
  zip.end();
}

self.onmessage = ({ data }) => {
  parts = [];
  try {
    if (data.action === 'open') {
      columns = data.rows[0];
      zip = new fflate.Zip((error, buffer) => {
        if (error) throw error;
        if (buffer.length) parts.push(buffer.slice().buffer);
      });
      newSheet();
    } else if (data.action === 'rows') {
      addRows(data.rows);
    } else if (data.action === 'finish') {
      finish();
    }
    postMessage({ parts }, parts);
  } catch {
    postMessage({ error: true });
  }
};
