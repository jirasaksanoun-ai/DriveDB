import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, 'src');
const distDir = path.join(__dirname, 'dist');

const MODULE_ORDER = [
  'Constants.gs',
  'StorageAdapter.gs',
  'CacheLayer.gs',
  'IndexEngine.gs',
  'Table.gs',
  'SheetBridge.gs',
  'DriveDB.gs'
];

if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}

const chunks = MODULE_ORDER.map((file) => {
  const fullPath = path.join(srcDir, file);
  const content = fs.readFileSync(fullPath, 'utf8').trim();
  return `// ===== ${file} =====\n${content}`;
});

const bundle = `/**
 * DriveDB v1.0.0 - Single-File Drop-In Bundle for Google Apps Script
 * Plug-and-play indexed database backed by Google Drive.
 * Auto-detects Advanced Drive Service v3 and falls back to DriveApp seamlessly.
 *
 * Usage:
 *   const db = DriveDB.connect();              // zero-config default folder
 *   const db = DriveDB.create('MyAppDB');      // create new DB folder
 *   const db = DriveDB.openById(FOLDER_ID);    // open existing DB folder
 */
var DriveDB = (function () {
${chunks.map((c) => c.split('\n').map((l) => (l ? '  ' + l : l)).join('\n')).join('\n\n')}

  return {
    create: create,
    openById: openById,
    connect: connect,
    connectByName: connectByName,
    connectBesideSheet: connectBesideSheet,
    version: version,
    getErrorCodes: getErrorCodes,
    ERROR_CODES: DriveDBInternal_.clone(DriveDBInternal_.ERROR_CODES)
  };
})();
`;

const outPath = path.join(distDir, 'DriveDB.gs');
fs.writeFileSync(outPath, bundle, 'utf8');
console.log(`Built ${outPath} (${Buffer.byteLength(bundle, 'utf8')} bytes)`);
