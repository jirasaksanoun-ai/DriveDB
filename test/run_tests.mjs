import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bundlePath = path.join(__dirname, '..', 'dist', 'DriveDB.gs');
const bundleCode = fs.readFileSync(bundlePath, 'utf8');

function createMockEnv({ enableDriveV3 = false, simulateV3ArrayBug = false, enableParallelFetch = false } = {}) {
  let seq = 1;
  let parallelBatchCalls = 0;
  const folders = new Map();
  const files = new Map();
  const props = new Map();
  const cacheMap = new Map();

  const rootId = 'ROOT';
  folders.set(rootId, { id: rootId, name: 'My Drive', parentId: null, trashed: false });

  function iter(arr) {
    let i = 0;
    return {
      hasNext: () => i < arr.length,
      next: () => arr[i++]
    };
  }

  function makeFolderObj(id) {
    return {
      getId: () => id,
      getName: () => folders.get(id).name,
      createFolder: (name) => {
        const nid = 'fld_' + seq++;
        folders.set(nid, { id: nid, name, parentId: id, trashed: false });
        return makeFolderObj(nid);
      },
      getFoldersByName: (name) => {
        const matches = [...folders.values()]
          .filter((f) => f.parentId === id && f.name === name && !f.trashed)
          .map((f) => makeFolderObj(f.id));
        return iter(matches);
      },
      createFile: (name, content) => {
        const nid = 'fil_' + seq++;
        files.set(nid, { id: nid, name, parentId: id, content: String(content), trashed: false });
        return makeFileObj(nid);
      },
      getFilesByName: (name) => {
        const matches = [...files.values()]
          .filter((f) => f.parentId === id && f.name === name && !f.trashed)
          .map((f) => makeFileObj(f.id));
        return iter(matches);
      }
    };
  }

  function makeFileObj(id) {
    return {
      getId: () => id,
      getName: () => files.get(id).name,
      getParents: () => {
        const pid = files.get(id).parentId;
        return iter(pid ? [makeFolderObj(pid)] : []);
      },
      getBlob: () => ({
        getDataAsString: () => files.get(id).content,
        getBytes: () => Buffer.from(files.get(id).content, 'utf8')
      }),
      setContent: (txt) => {
        files.get(id).content = String(txt);
      },
      setTrashed: (flag) => {
        files.get(id).trashed = Boolean(flag);
      }
    };
  }

  const sandbox = {
    console,
    Date,
    JSON,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
    parseInt,
    MimeType: { PLAIN_TEXT: 'text/plain' },
    Utilities: {
      newBlob: (str) => ({
        getDataAsString: () => String(str),
        getBytes: () => Buffer.from(String(str), 'utf8')
      }),
      getUuid: () => 'uuid-' + seq++
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (props.has(k) ? props.get(k) : null),
        setProperty: (k, v) => props.set(k, String(v))
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => (cacheMap.has(k) ? cacheMap.get(k) : null),
        getAll: (keys) => {
          const out = {};
          for (const k of keys) {
            if (cacheMap.has(k)) out[k] = cacheMap.get(k);
          }
          return out;
        },
        putAll: (obj) => {
          for (const [k, v] of Object.entries(obj)) {
            assert.ok(Buffer.byteLength(v, 'utf8') <= 100000, `Cache value exceeded 100KB for ${k}`);
            cacheMap.set(k, v);
          }
        },
        removeAll: (keys) => {
          for (const k of keys) cacheMap.delete(k);
        }
      })
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => true,
        releaseLock: () => {}
      })
    },
    DriveApp: {
      getRootFolder: () => makeFolderObj(rootId),
      getFolderById: (id) => {
        assert.ok(folders.has(id), `Folder not found: ${id}`);
        return makeFolderObj(id);
      },
      getFileById: (id) => {
        assert.ok(files.has(id), `File not found: ${id}`);
        return makeFileObj(id);
      }
    }
  };

  if (enableDriveV3) {
    sandbox.Drive = {
      Files: {
        create: (meta, blob) => {
          const nid = (meta.mimeType === 'application/vnd.google-apps.folder' ? 'fld_' : 'fil_') + seq++;
          const parentId = (meta.parents && meta.parents[0]) || rootId;
          if (meta.mimeType === 'application/vnd.google-apps.folder') {
            folders.set(nid, { id: nid, name: meta.name, parentId, trashed: false });
          } else {
            const content = blob ? blob.getDataAsString() : '';
            files.set(nid, { id: nid, name: meta.name, parentId, content, trashed: false });
          }
          return { id: nid, name: meta.name };
        },
        list: ({ q }) => {
          const nameMatch = q.match(/name = '([^']+)'/);
          const parentMatch = q.match(/'([^']+)' in parents/);
          const isFolder = q.includes('application/vnd.google-apps.folder');
          const name = nameMatch ? nameMatch[1] : null;
          const parentId = parentMatch ? parentMatch[1] : null;
          const store = isFolder ? folders : files;
          const matched = [...store.values()].filter(
            (item) =>
              !item.trashed &&
              (!name || item.name === name) &&
              (!parentId || item.parentId === parentId)
          );
          return { files: matched.map((m) => ({ id: m.id, name: m.name })) };
        },
        get: (id, opts) => {
          if (id === 'root' && opts && opts.fields === 'id') {
            return { id: rootId };
          }
          assert.ok(files.has(id), `Drive.Files.get file not found: ${id}`);
          if (opts && opts.fields === 'parents') {
            const pid = files.get(id).parentId;
            return { parents: pid ? [pid] : [] };
          }
          if (opts && opts.fields === 'appProperties') {
            return { appProperties: files.get(id).appProperties ? { ...files.get(id).appProperties } : undefined };
          }
          const content = files.get(id).content;
          if (simulateV3ArrayBug && content.trimStart().startsWith('[')) {
            throw new Error(`HttpResponseException: Response Code: 200. Message: ${content.slice(0, 120)}...`);
          }
          return content;
        },
        update: (meta, id, blob) => {
          assert.ok(files.has(id), `Drive.Files.update file not found: ${id}`);
          if (blob) {
            files.get(id).content = blob.getDataAsString();
          }
          if (meta && meta.appProperties) {
            const f = files.get(id);
            f.appProperties = f.appProperties || {};
            for (const [k, v] of Object.entries(meta.appProperties)) {
              if (v === null) delete f.appProperties[k];
              else f.appProperties[k] = String(v);
            }
          }
          if (meta && meta.trashed !== undefined) {
            files.get(id).trashed = Boolean(meta.trashed);
          }
          return { id, trashed: files.get(id).trashed };
        }
      }
    };
  }

  if (enableParallelFetch) {
    sandbox.ScriptApp = {
      getOAuthToken: () => 'mock-oauth-token'
    };
    sandbox.UrlFetchApp = {
      fetch: (url, req) => {
        const m = url.match(/\/files\/([^?]+)/);
        const id = m ? decodeURIComponent(m[1]) : null;
        assert.ok(id && files.has(id), `PATCH file not found: ${url}`);
        assert.equal(req.method, 'patch');
        assert.equal(req.headers.Authorization, 'Bearer mock-oauth-token');
        if (url.includes('uploadType=media')) {
          files.get(id).content = String(req.payload);
        } else {
          const parsed = JSON.parse(String(req.payload));
          if (parsed && parsed.appProperties) {
            const f = files.get(id);
            f.appProperties = f.appProperties || {};
            for (const [k, v] of Object.entries(parsed.appProperties)) {
              if (v === null) delete f.appProperties[k];
              else f.appProperties[k] = String(v);
            }
          }
        }
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ id })
        };
      },
      fetchAll: (requests) => {
        parallelBatchCalls++;
        return requests.map((req) => {
          const m = req.url.match(/\/files\/([^?]+)/);
          const id = m ? decodeURIComponent(m[1]) : null;
          assert.ok(id && files.has(id), `Parallel PATCH file not found: ${req.url}`);
          assert.equal(req.method, 'patch');
          assert.equal(req.headers.Authorization, 'Bearer mock-oauth-token');
          files.get(id).content = String(req.payload);
          return {
            getResponseCode: () => 200,
            getContentText: () => JSON.stringify({ id })
          };
        });
      }
    };
  }

  const sheets = new Map();
  let sheetWriteCalls = 0;

  function makeMockSheet(name) {
    const cells = new Map();
    let frozenRows = 0;
    const keyOf = (r, c) => `${r}:${c}`;
    const sheetObj = {
      _cells: cells,
      _getFrozenRows: () => frozenRows,
      getName: () => name,
      clearContents: () => {
        cells.clear();
      },
      setFrozenRows: (n) => {
        frozenRows = n;
      },
      getRange: (startRow, startCol, numRows, numCols) => ({
        clearContent: () => {
          for (let r = startRow; r < startRow + numRows; r++) {
            for (let c = startCol; c < startCol + numCols; c++) {
              cells.delete(keyOf(r, c));
            }
          }
        },
        setValues: (matrix) => {
          sheetWriteCalls++;
          for (let r = 0; r < matrix.length; r++) {
            for (let c = 0; c < matrix[r].length; c++) {
              cells.set(keyOf(startRow + r, startCol + c), matrix[r][c]);
            }
          }
        }
      }),
      getCellValue: (r, c) => (cells.has(keyOf(r, c)) ? cells.get(keyOf(r, c)) : '')
    };
    return sheetObj;
  }

  let activeSpreadsheet = null;
  sandbox.SpreadsheetApp = {
    getActiveSpreadsheet: () => activeSpreadsheet,
    openById: () => ({
      getSheetByName: (name) => (sheets.has(name) ? sheets.get(name) : null),
      insertSheet: (name) => {
        const s = makeMockSheet(name);
        sheets.set(name, s);
        return s;
      }
    })
  };

  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);
  return {
    DriveDB: sandbox.DriveDB,
    sandbox,
    files,
    folders,
    cacheMap,
    sheets,
    setActiveSpreadsheet: (ss) => {
      activeSpreadsheet = ss;
    },
    getSheetWriteCalls: () => sheetWriteCalls,
    getParallelBatchCalls: () => parallelBatchCalls
  };
}

function runSuite(driverLabel, enableDriveV3, simulateV3ArrayBug = false, enableParallelFetch = false) {
  const {
    DriveDB,
    sandbox,
    files,
    folders,
    cacheMap,
    sheets,
    setActiveSpreadsheet,
    getSheetWriteCalls,
    getParallelBatchCalls
  } = createMockEnv({
    enableDriveV3,
    simulateV3ArrayBug,
    enableParallelFetch
  });
  assert.equal(DriveDB.version(), '1.0.0');

  // 1. Zero-config connect()
  const db = DriveDB.connect();
  assert.equal(db.driver, enableDriveV3 ? 'drive_v3' : 'drive_app');
  const sameDb = DriveDB.connect();
  assert.equal(sameDb.folderId, db.folderId);

  // 2. Define table with sharding (shardSize = 2 to force multi-shard!)
  const students = db.defineTable('students', {
    primaryKey: 'id',
    autoId: 'seq',
    unique: ['code'],
    indexes: ['grade', 'room', 'status'],
    rangeIndexes: ['score'],
    shardSize: 2,
    required: ['name'],
    defaults: { status: 'active' }
  });

  // 3. Batch insert across multiple shards
  students.insertMany([
    { code: '67001', name: 'สมชาย', grade: 'M1', room: '1', score: 85 },
    { code: '67002', name: 'สมหญิง', grade: 'M1', room: '1', score: 92 },
    { code: '67003', name: 'กิตติ', grade: 'M1', room: '2', score: 70 },
    { code: '67004', name: 'มานะ', grade: 'M2', room: '1', score: 60, status: 'inactive' },
    { code: '67005', name: 'ปิติ', grade: 'M2', room: '2', score: 98 }
  ]);
  assert.equal(students.count(), 5);
  assert.equal(students.healthCheck().shards, 3);
  assert.equal(students.healthCheck().ok, true);

  // 4. Primary & Unique lookup
  assert.equal(students.findById('2').name, 'สมหญิง');
  assert.equal(students.findUnique('code', '67003').name, 'กิตติ');
  assert.equal(students.findUnique('code', '99999'), null);

  // 5. Duplicate unique & validation errors
  assert.throws(
    () => students.insert({ code: '67001', name: 'ซ้ำ' }),
    (err) => err.code === DriveDB.ERROR_CODES.UNIQUE_VIOLATION
  );
  assert.throws(
    () => students.insert({ code: '67099' }),
    (err) => err.code === DriveDB.ERROR_CODES.VALIDATION_ERROR
  );

  // 6. Inverted, IN, Range, Text, Sort, Limit, Select queries
  const m1Room1 = students.where({ grade: 'M1', room: '1' });
  assert.equal(m1Room1.length, 2);

  const highScorers = students.where(
    { score: { gte: 85, lt: 98 } },
    { orderBy: 'score', order: 'desc', select: ['name', 'score'] }
  );
  assert.deepEqual(
    Array.from(highScorers.map((r) => r.name)),
    ['สมหญิง', 'สมชาย']
  );

  // Range index orderBy + limit + offset pushdown (desc & asc)
  const top1 = students.where(
    { score: { gte: 70 } },
    { orderBy: 'score', order: 'desc', limit: 1, select: ['name', 'score'] }
  );
  assert.deepEqual(Array.from(top1.map((r) => r.name)), ['ปิติ']);

  const top2Offset1 = students.where(
    { score: { gte: 70 } },
    { orderBy: 'score', order: 'desc', offset: 1, limit: 2, select: ['name', 'score'] }
  );
  assert.deepEqual(Array.from(top2Offset1.map((r) => r.name)), ['สมหญิง', 'สมชาย']);

  const asc2 = students.where(
    { score: { gte: 70 } },
    { orderBy: 'score', order: 'asc', offset: 1, limit: 2, select: ['name', 'score'] }
  );
  assert.deepEqual(Array.from(asc2.map((r) => r.name)), ['สมชาย', 'สมหญิง']);

  // Verify single-key fast path in L2 cache (no :m key for small table meta)
  const metaKeys = [...cacheMap.keys()].filter((k) => k.includes('students:meta'));
  assert.ok(metaKeys.length === 1 && !metaKeys[0].endsWith(':m'), `Expected single-key meta cache, got ${metaKeys}`);

  // Verify cold L1 RAM clear still reads back from L2 single-key cache cleanly
  db.clearCache();
  assert.equal(students.findById('2').name, 'สมหญิง');

  const inRooms = students.where({ room: { in: ['2'] }, status: 'active' });
  assert.equal(inRooms.length, 2);

  const containsThai = students.where({ name: { contains: 'สม' } });
  assert.equal(containsThai.length, 2);

  // 7. Update & Optimistic Locking
  const before = students.findById('1');
  const after = students.update('1', { room: '2', score: 95, code: '67001-NEW' }, { expectedVersion: before._v });
  assert.equal(after.room, '2');
  assert.equal(after._v, 2);
  assert.equal(students.findUnique('code', '67001'), null);
  assert.equal(students.findUnique('code', '67001-NEW').id, '1');
  assert.equal(students.where({ room: '1', grade: 'M1' }).length, 1);

  assert.throws(
    () => students.update('1', { score: 10 }, { expectedVersion: 1 }),
    (err) => err.code === DriveDB.ERROR_CODES.VERSION_CONFLICT
  );

  // 8. Upsert
  const upserted = students.upsert({ id: '6', code: '67006', name: 'ชูใจ', grade: 'M3', room: '1', score: 88 });
  assert.equal(upserted.name, 'ชูใจ');
  assert.equal(students.count(), 6);

  // 9. Soft delete & Compact
  assert.equal(students.delete('4'), true);
  assert.equal(students.delete('4'), false);
  assert.equal(students.findById('4'), null);
  assert.equal(students.count(), 5);
  assert.equal(students.healthCheck().tombstones, 1);

  const compactResult = students.compact();
  assert.equal(compactResult.rowCount, 5);
  assert.equal(compactResult.tombstones, 0);
  assert.equal(students.healthCheck().ok, true);

  // 10. Schema Evolution: add new index on existing populated table
  db.defineTable('students', { indexes: ['name'] });
  const foundAfterEvolve = students.where({ name: 'ชูใจ' });
  assert.equal(foundAfterEvolve.length, 1);

  // 11. Chunked CacheService with > 80KB Thai Unicode payload
  const bigTable = db.defineTable('notes', { primaryKey: 'id' });
  const bigText = 'กขคงจฉชซญฎ'.repeat(12000); // ~360 KB UTF-8
  bigTable.insert({ id: 'N1', body: bigText });
  const gotBig = bigTable.findById('N1');
  assert.equal(gotBig.body.length, bigText.length);
  const chunkKeys = [...cacheMap.keys()].filter((k) => k.includes('notes') && k.includes(':s1:'));
  assert.ok(chunkKeys.length >= 4, `Expected chunked cache entries, got ${chunkKeys.length}`);

  // 12. Batch updateMany & deleteMany
  const updatedBatch = students.updateMany([
    { id: '2', patch: { score: 99 } },
    { id: '3', patch: { score: 77, room: '3' } }
  ]);
  assert.equal(updatedBatch.length, 2);
  assert.equal(students.findById('2').score, 99);
  assert.equal(students.findById('3').room, '3');

  const delBatch = students.deleteMany(['2', '3', '999']);
  assert.equal(delBatch.deleted, 2);
  assert.deepEqual(Array.from(delBatch.notFound), ['999']);
  assert.equal(students.findById('2'), null);
  assert.equal(students.findById('3'), null);
  assert.equal(students.healthCheck().ok, true);

  // 13. Transaction / Batch Buffer API (insert + update + delete + rollback in one commit)
  const tx = students.buffer();
  tx.insert({ id: 'T1', code: 'TX001', name: 'ทดสอบหนึ่ง', grade: 'M1', room: '1', score: 80 })
    .insert({ id: 'T2', code: 'TX002', name: 'ทดสอบสอง', grade: 'M1', room: '2', score: 90 })
    .update('T1', { score: 95, room: '3' })
    .delete('T2');
  assert.equal(tx.size(), 4);
  const txRes = tx.commit();
  assert.equal(txRes.ops, 4);
  assert.equal(txRes.inserted.length, 2);
  assert.equal(txRes.updated.length, 1);
  assert.equal(txRes.deleted, 1);
  assert.equal(students.findById('T1').score, 95);
  assert.equal(students.findById('T1').room, '3');
  assert.equal(students.findById('T2'), null);
  assert.equal(students.healthCheck().ok, true);
  assert.equal(tx.size(), 0);

  // Verify transaction() helper & atomicity (no partial writes on UNIQUE_VIOLATION)
  const countBeforeFail = students.count();
  assert.throws(
    () =>
      students.transaction((t) => {
        t.insert({ id: 'T3', code: 'TX003', name: 'ไม่ควรบันทึก', grade: 'M2', score: 50 });
        t.insert({ id: 'T4', code: 'TX001', name: 'ซ้ำกับ T1', grade: 'M2', score: 60 }); // duplicate unique code
      }),
    (err) => err.code === DriveDB.ERROR_CODES.UNIQUE_VIOLATION
  );
  assert.equal(students.count(), countBeforeFail);
  assert.equal(students.findById('T3'), null);
  assert.equal(students.healthCheck().ok, true);

  // 14. SheetBridge Option 1: syncViewToSheet (version-gated, columns mapping, preserveOutside, freezeHeader)
  const vBefore = students.getVersion();
  assert.ok(vBefore > 0);
  const viewRes1 = db.syncViewToSheet('students', 'MOCK_SS', 'StudentsView', { grade: 'M1' }, {
    columns: [
      { key: 'code', label: 'รหัส' },
      { key: 'name', label: 'ชื่อ' },
      { key: 'score', label: 'คะแนน' }
    ],
    orderBy: 'score',
    order: 'desc'
  });
  assert.equal(viewRes1.skipped, false);
  assert.equal(viewRes1.version, vBefore);
  assert.equal(viewRes1.columns, 3);
  const viewSheet = sheets.get('StudentsView');
  assert.equal(viewSheet._getFrozenRows(), 1);
  assert.equal(viewSheet.getCellValue(1, 1), 'รหัส');
  assert.equal(viewSheet.getCellValue(1, 2), 'ชื่อ');
  assert.equal(viewSheet.getCellValue(1, 3), 'คะแนน');

  // Put a user formula outside the exported table range (column 5)
  viewSheet.getRange(1, 5, 1, 1).setValues([['=SUM(C2:C100)']]);
  const writesBeforeSkip = getSheetWriteCalls();

  // Calling again without any DB change must skip without touching SpreadsheetApp
  const viewResSkip = db.syncViewToSheet('students', 'MOCK_SS', 'StudentsView', { grade: 'M1' }, {
    columns: [
      { key: 'code', label: 'รหัส' },
      { key: 'name', label: 'ชื่อ' },
      { key: 'score', label: 'คะแนน' }
    ]
  });
  assert.equal(viewResSkip.skipped, true);
  assert.equal(viewResSkip.reason, 'unchanged');
  assert.equal(getSheetWriteCalls(), writesBeforeSkip);

  // After mutating the DB, version bumps and syncViewToSheet re-exports while preserving column 5 formula
  students.insert({ id: 'V1', code: 'VIEW01', name: 'นักเรียนใหม่', grade: 'M1', room: '1', score: 100 });
  const vAfter = students.getVersion();
  assert.ok(vAfter > vBefore);
  const viewRes2 = db.syncViewToSheet('students', 'MOCK_SS', 'StudentsView', { grade: 'M1' }, {
    columns: [
      { key: 'code', label: 'รหัส' },
      { key: 'name', label: 'ชื่อ' },
      { key: 'score', label: 'คะแนน' }
    ],
    orderBy: 'score',
    order: 'desc'
  });
  assert.equal(viewRes2.skipped, false);
  assert.equal(viewRes2.version, vAfter);
  assert.equal(viewSheet.getCellValue(2, 1), 'VIEW01');
  assert.equal(viewSheet.getCellValue(1, 5), '=SUM(C2:C100)');

  // 15. Sheet-bound auto-detect for connect() / connect(name) / atRoot override
  const sheetFolderId = 'SHEET_PARENT_FLD';
  const boundSheetId = 'BOUND_SHEET_FILE';
  folders.set(sheetFolderId, { id: sheetFolderId, name: 'School Project', parentId: 'ROOT', trashed: false });
  files.set(boundSheetId, { id: boundSheetId, name: 'StudentApp', parentId: sheetFolderId, content: '', trashed: false });
  setActiveSpreadsheet({ getId: () => boundSheetId, getName: () => 'StudentApp' });

  const sheetDb = DriveDB.connect();
  assert.equal(folders.get(sheetDb.folderId).parentId, sheetFolderId);
  assert.equal(folders.get(sheetDb.folderId).name, 'StudentApp - DB');

  const namedSheetDb = DriveDB.connect('CustomDB');
  assert.equal(folders.get(namedSheetDb.folderId).parentId, sheetFolderId);
  assert.equal(folders.get(namedSheetDb.folderId).name, 'CustomDB');

  const rootOverrideDb = DriveDB.connect('RootDB', { atRoot: true });
  assert.equal(folders.get(rootOverrideDb.folderId).parentId, 'ROOT');
  assert.equal(folders.get(rootOverrideDb.folderId).name, 'RootDB');
  setActiveSpreadsheet(null);

  // 16. Standalone named DBs default inside "DriveDB" container folder instead of My Drive root
  const defaultContainerFolder = folders.get(db.folderId);
  assert.equal(defaultContainerFolder.name, 'DriveDB');
  assert.equal(defaultContainerFolder.parentId, 'ROOT');

  const standaloneNamed = DriveDB.connect('SchoolDB');
  assert.equal(folders.get(standaloneNamed.folderId).name, 'SchoolDB');
  assert.equal(folders.get(standaloneNamed.folderId).parentId, db.folderId);
  assert.equal(DriveDB.connect('SchoolDB').folderId, standaloneNamed.folderId);

  const standaloneCreated = DriveDB.create('CreatedDB');
  assert.equal(folders.get(standaloneCreated.folderId).name, 'CreatedDB');
  assert.equal(folders.get(standaloneCreated.folderId).parentId, db.folderId);

  const standaloneRootOptIn = DriveDB.connect('ExplicitRootDB', { atRoot: true });
  assert.equal(folders.get(standaloneRootOptIn.folderId).name, 'ExplicitRootDB');
  assert.equal(folders.get(standaloneRootOptIn.folderId).parentId, 'ROOT');

  // 17. Standalone script inside a Drive folder places DB beside the script file;
  //     standalone script at My Drive root falls back to "DriveDB" container folder.
  const prevScriptApp = sandbox.ScriptApp;
  const standaloneProjFolderId = 'STANDALONE_PROJ_FLD';
  const standaloneScriptId = 'STANDALONE_SCRIPT_FILE';
  folders.set(standaloneProjFolderId, {
    id: standaloneProjFolderId,
    name: 'Standalone Project',
    parentId: 'ROOT',
    trashed: false
  });
  files.set(standaloneScriptId, {
    id: standaloneScriptId,
    name: 'MyScript',
    parentId: standaloneProjFolderId,
    content: '',
    trashed: false
  });
  sandbox.ScriptApp = Object.assign({}, prevScriptApp || {}, {
    getScriptId: () => standaloneScriptId
  });
  const besideScriptDb = DriveDB.connect('BesideScriptDB');
  assert.equal(folders.get(besideScriptDb.folderId).parentId, standaloneProjFolderId);
  assert.equal(folders.get(besideScriptDb.folderId).name, 'BesideScriptDB');

  const besideScriptCreated = DriveDB.create('BesideCreatedDB');
  assert.equal(folders.get(besideScriptCreated.folderId).parentId, standaloneProjFolderId);
  assert.equal(folders.get(besideScriptCreated.folderId).name, 'BesideCreatedDB');

  // Script sitting directly at My Drive root -> falls back to "DriveDB" container folder
  files.get(standaloneScriptId).parentId = 'ROOT';
  const rootScriptNamed = DriveDB.connect('RootScriptNamedDB');
  assert.equal(folders.get(rootScriptNamed.folderId).parentId, db.folderId);
  assert.equal(folders.get(rootScriptNamed.folderId).name, 'RootScriptNamedDB');

  // Restore ScriptApp
  if (prevScriptApp === undefined) {
    delete sandbox.ScriptApp;
  } else {
    sandbox.ScriptApp = prevScriptApp;
  }

  if (enableParallelFetch) {
    assert.ok(getParallelBatchCalls() >= 5, `Expected parallel fetchAll calls >= 5, got ${getParallelBatchCalls()}`);
  }
  console.log(
    `PASS [${driverLabel}] - all 17 test groups passed! (cache keys: ${cacheMap.size}` +
      (enableParallelFetch ? `, parallel batches: ${getParallelBatchCalls()}` : '') +
      ')'
  );
}

runSuite('DriveApp fallback', false);
runSuite('Drive API v3', true);
runSuite('Drive API v3 (GAS array Response Code 200 fallback)', true, true);
runSuite('Drive API v3 + Parallel UrlFetchApp.fetchAll', true, false, true);

// 16. Library mode: Drive API enabled in Library, NOT enabled in caller's project -> seamless DriveApp fallback
{
  const { DriveDB, files, folders, setActiveSpreadsheet } = createMockEnv({ enableDriveV3: true });
  // Simulate Drive.Files.* throwing GAS "has not been enabled" exception (caller didn't enable Drive API service)
  const disabledErr = () => {
    throw new Error(
      'Exception: Service Google Drive API has not been enabled for your Apps Script-managed Cloud Platform project. If you recently turned on this advanced Google service, wait a few minutes for the action to propagate to our systems and retry.'
    );
  };
  const { Drive: _unused } = {};
  const ctxEnv = {
    console,
    Date,
    JSON,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
    parseInt,
    MimeType: { PLAIN_TEXT: 'text/plain' },
    Utilities: {
      newBlob: (str) => ({ getDataAsString: () => String(str), getBytes: () => Buffer.from(String(str), 'utf8') }),
      getUuid: () => 'uuid-fallback-' + Math.random().toString(16).slice(2, 10)
    },
    Drive: {
      Files: {
        get: disabledErr,
        list: disabledErr,
        create: disabledErr,
        update: disabledErr
      }
    },
    DriveApp: {
      getRootFolder: () => ({
        createFolder: (name) => {
          const id = 'fb_fld_' + Math.random().toString(16).slice(2, 8);
          folders.set(id, { id, name, parentId: 'ROOT', trashed: false });
          return makeSimpleFolder(id);
        },
        getFoldersByName: () => ({ hasNext: () => false }),
        getFilesByName: () => ({ hasNext: () => false })
      }),
      getFolderById: (id) => makeSimpleFolder(id),
      getFileById: (id) => makeSimpleFile(id)
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({ getId: () => 'CALLER_SHEET', getName: () => 'CallerSheet' })
    }
  };
  function makeSimpleFolder(id) {
    return {
      getId: () => id,
      getName: () => folders.get(id).name,
      createFolder: (name) => {
        const nid = 'fb_fld_' + Math.random().toString(16).slice(2, 8);
        folders.set(nid, { id: nid, name, parentId: id, trashed: false });
        return makeSimpleFolder(nid);
      },
      getFoldersByName: (name) => {
        const list = [...folders.values()].filter((f) => f.parentId === id && f.name === name && !f.trashed);
        let i = 0;
        return { hasNext: () => i < list.length, next: () => makeSimpleFolder(list[i++].id) };
      },
      createFile: (name, content) => {
        const nid = 'fb_fil_' + Math.random().toString(16).slice(2, 8);
        files.set(nid, { id: nid, name, parentId: id, content: String(content), trashed: false });
        return makeSimpleFile(nid);
      },
      getFilesByName: (name) => {
        const list = [...files.values()].filter((f) => f.parentId === id && f.name === name && !f.trashed);
        let i = 0;
        return { hasNext: () => i < list.length, next: () => makeSimpleFile(list[i++].id) };
      }
    };
  }
  function makeSimpleFile(id) {
    return {
      getId: () => id,
      getName: () => files.get(id).name,
      getParents: () => {
        const pid = files.get(id).parentId;
        let done = !pid;
        return { hasNext: () => !done, next: () => ((done = true), makeSimpleFolder(pid)) };
      },
      getBlob: () => ({ getDataAsString: () => files.get(id).content }),
      setContent: (txt) => {
        files.get(id).content = String(txt);
      },
      setTrashed: (flag) => {
        files.get(id).trashed = Boolean(flag);
      }
    };
  }
  folders.set('CALLER_PARENT', { id: 'CALLER_PARENT', name: 'Caller Folder', parentId: 'ROOT', trashed: false });
  files.set('CALLER_SHEET', { id: 'CALLER_SHEET', name: 'CallerSheet', parentId: 'CALLER_PARENT', content: '', trashed: false });
  vm.createContext(ctxEnv);
  vm.runInContext(bundleCode, ctxEnv);
  const fbDb = ctxEnv.DriveDB.connect();
  assert.equal(folders.get(fbDb.folderId).parentId, 'CALLER_PARENT');
  assert.equal(folders.get(fbDb.folderId).name, 'CallerSheet - DB');
  assert.equal(fbDb.driver, 'drive_app');
  const tbl = fbDb.defineTable('students', { autoId: 'seq' });
  const row = tbl.insert({ name: 'ทดสอบ fallback' });
  assert.equal(tbl.findById(row.id).name, 'ทดสอบ fallback');
  assert.equal(typeof DriveDB.version(), 'string');
  setActiveSpreadsheet(null);
  console.log('PASS [Library caller without Drive API service -> DriveApp fallback] - passed!');
}

// 17. DocumentProperties isolation + stale/inaccessible saved folderId recovery + descriptive Access denied error
{
  const files = new Map();
  const folders = new Map();
  const scriptProps = new Map();
  const docPropsBySheet = new Map();
  let currentSheetId = 'SHEET_A';
  let currentSheetName = 'Sheet A';
  let currentParentId = 'PARENT_A';
  let denyFileId = 'FORBIDDEN_FILE_123';

  folders.set('ROOT', { id: 'ROOT', name: 'My Drive', parentId: null, trashed: false });
  folders.set('PARENT_A', { id: 'PARENT_A', name: 'Folder A', parentId: 'ROOT', trashed: false });
  folders.set('PARENT_B', { id: 'PARENT_B', name: 'Folder B', parentId: 'ROOT', trashed: false });
  files.set('SHEET_A', { id: 'SHEET_A', name: 'Sheet A', parentId: 'PARENT_A', content: '', trashed: false });
  files.set('SHEET_B', { id: 'SHEET_B', name: 'Sheet B', parentId: 'PARENT_B', content: '', trashed: false });

  function getDocMap() {
    if (!docPropsBySheet.has(currentSheetId)) docPropsBySheet.set(currentSheetId, new Map());
    return docPropsBySheet.get(currentSheetId);
  }
  function makeF(id) {
    return {
      getId: () => id,
      getName: () => folders.get(id).name,
      createFolder: (name) => {
        const nid = 'd_fld_' + Math.random().toString(16).slice(2, 9);
        folders.set(nid, { id: nid, name, parentId: id, trashed: false });
        return makeF(nid);
      },
      getFoldersByName: (name) => {
        const list = [...folders.values()].filter((f) => f.parentId === id && f.name === name && !f.trashed);
        let i = 0;
        return { hasNext: () => i < list.length, next: () => makeF(list[i++].id) };
      },
      createFile: (name, content) => {
        const nid = 'd_fil_' + Math.random().toString(16).slice(2, 9);
        files.set(nid, { id: nid, name, parentId: id, content: String(content), trashed: false });
        return makeFile(nid);
      },
      getFilesByName: (name) => {
        const list = [...files.values()].filter((f) => f.parentId === id && f.name === name && !f.trashed);
        let i = 0;
        return { hasNext: () => i < list.length, next: () => makeFile(list[i++].id) };
      }
    };
  }
  function makeFile(id) {
    if (id === denyFileId) {
      throw new Error('Exception: Access denied: DriveApp.');
    }
    return {
      getId: () => id,
      getName: () => files.get(id).name,
      getParents: () => {
        const pid = files.get(id).parentId;
        let done = !pid;
        return { hasNext: () => !done, next: () => ((done = true), makeF(pid)) };
      },
      getBlob: () => ({ getDataAsString: () => files.get(id).content }),
      setContent: (txt) => {
        files.get(id).content = String(txt);
      },
      setTrashed: (flag) => {
        files.get(id).trashed = Boolean(flag);
      }
    };
  }

  const env = {
    console,
    Date,
    JSON,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
    parseInt,
    MimeType: { PLAIN_TEXT: 'text/plain' },
    Utilities: {
      newBlob: (str) => ({ getDataAsString: () => String(str), getBytes: () => Buffer.from(String(str), 'utf8') }),
      getUuid: () => 'uuid-doc-' + Math.random().toString(16).slice(2, 10)
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (scriptProps.has(k) ? scriptProps.get(k) : null),
        setProperty: (k, v) => scriptProps.set(k, String(v))
      }),
      getDocumentProperties: () => ({
        getProperty: (k) => {
          const m = getDocMap();
          return m.has(k) ? m.get(k) : null;
        },
        setProperty: (k, v) => getDocMap().set(k, String(v))
      })
    },
    DriveApp: {
      getRootFolder: () => makeF('ROOT'),
      getFolderById: (id) => {
        if (id === 'STALE_DENIED_FOLDER') throw new Error('Exception: Access denied: DriveApp.');
        return makeF(id);
      },
      getFileById: (id) => makeFile(id)
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({ getId: () => currentSheetId, getName: () => currentSheetName })
    }
  };
  vm.createContext(env);
  vm.runInContext(bundleCode, env);

  // Sheet A writes to DocumentProperties (not ScriptProperties)
  const dbA = env.DriveDB.connect();
  assert.equal(folders.get(dbA.folderId).parentId, 'PARENT_A');
  assert.equal(scriptProps.size, 0);
  assert.equal(docPropsBySheet.get('SHEET_A').size, 1);

  // Sheet B has a separate DocumentProperties store and does not collide with Sheet A
  currentSheetId = 'SHEET_B';
  currentSheetName = 'Sheet B';
  currentParentId = 'PARENT_B';
  const dbB = env.DriveDB.connect();
  assert.equal(folders.get(dbB.folderId).parentId, 'PARENT_B');
  assert.notEqual(dbA.folderId, dbB.folderId);

  // Explicit read of an inaccessible file includes the fileId and helpful message
  const tblB = dbB.defineTable('students', { autoId: 'seq' });
  const bundleEntry = [...files.values()].find((f) => f.name === '_idx_bundle.json' && folders.get(folders.get(f.parentId).parentId).parentId === dbB.folderId);
  assert.ok(bundleEntry);
  denyFileId = bundleEntry.id;
  assert.throws(
    () => tblB.insert({ name: 'should fail with clear error' }),
    (err) => err.code === env.DriveDB.ERROR_CODES.STORAGE_ERROR && err.message.includes(bundleEntry.id)
  );
  console.log('PASS [DocumentProperties isolation + descriptive Access denied error] - passed!');
}

// Test Quick Win #1: table helpers (all, exists, upsertMany, updateWhere, deleteWhere, truncate),
// db.getFolderUrl(), db.status(), and active-sheet defaults in SheetBridge.
{
  const { sandbox } = createMockEnv({ enableDriveV3: true, enableParallelFetch: true });
  const sheetData = new Map();
  function makeSheetObj(name) {
    if (!sheetData.has(name)) sheetData.set(name, []);
    return {
      getName: () => name,
      getDataRange: () => ({ getValues: () => sheetData.get(name) }),
      clearContents: () => sheetData.set(name, []),
      setFrozenRows: () => {},
      getRange: (r, c, nr, nc) => ({
        clearContent: () => {},
        setValues: (vals) => {
          sheetData.set(name, vals.map((row) => row.slice()));
        }
      })
    };
  }
  sandbox.SpreadsheetApp = {
    openById: () => {
      throw new Error('openById should not be called when using active sheet default');
    },
    getActiveSpreadsheet: () => ({
      getId: () => 'ACTIVE_SS_1',
      getName: () => 'Active Sheet',
      getSheetByName: (n) => (sheetData.has(n) ? makeSheetObj(n) : null),
      insertSheet: (n) => makeSheetObj(n),
      getSheets: () => [makeSheetObj('students')]
    })
  };
  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);

  const db = sandbox.DriveDB.connect('QuickWinDB', { atRoot: true });
  assert.equal(db.getFolderUrl(), `https://drive.google.com/drive/folders/${db.folderId}`);

  const students = db.defineTable('students', {
    primaryKey: 'id',
    autoId: 'seq',
    unique: ['code'],
    indexes: ['grade'],
    rangeIndexes: ['score']
  });

  // upsertMany: mix of new and existing + duplicate within batch
  const upRes = students.upsertMany([
    { id: '1', code: '67001', name: 'Somchai', grade: 'M1', score: 80 },
    { id: '2', code: '67002', name: 'Somsri', grade: 'M1', score: 90 },
    { id: '1', code: '67001', name: 'Somchai Updated', grade: 'M1', score: 85 }
  ]);
  assert.equal(upRes.inserted.length, 2);
  assert.equal(upRes.updated.length, 1);
  assert.equal(upRes.count, 3);
  assert.equal(students.findById('1').name, 'Somchai Updated');
  assert.equal(students.exists('1'), true);
  assert.equal(students.exists('999'), false);
  assert.equal(students.exists(null), false);

  // all()
  const allRows = students.all({ orderBy: 'score', order: 'desc' });
  assert.equal(allRows.length, 2);
  assert.equal(allRows[0].name, 'Somsri');

  // SheetBridge active-sheet defaults (no spreadsheetId or sheetName passed)
  const syncRes = db.syncViewToSheet('students');
  assert.equal(syncRes.exported, 2);
  assert.equal(sheetData.get('students').length, 3); // header + 2 rows
  const syncSkipped = db.syncViewToSheet('students');
  assert.equal(syncSkipped.skipped, true);

  // updateWhere
  students.insert({ id: '3', code: '67003', name: 'Kitti', grade: 'M2', score: 70 });
  const uwRes = students.updateWhere({ grade: 'M1' }, { grade: 'M1-A' });
  assert.equal(uwRes.length, 2);
  assert.equal(students.count({ grade: 'M1-A' }), 2);

  // deleteWhere
  const dwRes = students.deleteWhere({ grade: 'M2' });
  assert.equal(dwRes.deleted, 1);
  assert.equal(students.count(), 2);

  // db.status()
  const status = db.status();
  assert.equal(status.folderUrl, db.getFolderUrl());
  assert.equal(status.driveApiV3Enabled, true);
  assert.equal(status.tableCount, 1);
  assert.equal(status.totalRows, 2);
  assert.equal(status.totalTombstones, 1);
  assert.equal(status.tables[0].name, 'students');
  assert.equal(status.tables[0].healthy, true);

  // importFromSheet active-sheet default
  students.truncate();
  assert.equal(students.count(), 0);
  const impRes = db.importFromSheet('students');
  assert.equal(impRes.imported, 2);
  assert.equal(students.count(), 2);

  // truncate resets rows & tombstones
  students.delete('1');
  const truncRes = students.truncate();
  assert.equal(truncRes.cleared, 1);
  assert.equal(students.count(), 0);
  assert.equal(students.all().length, 0);
  assert.equal(students.healthCheck().tombstones, 0);
  assert.equal(students.healthCheck().ok, true);

  console.log('PASS [Quick Win #1: table helpers, db.status, getFolderUrl, active-sheet SheetBridge] - passed!');
}

// Test Round 2: chainable query() builder, defineTables(), syncAllToSheet(), compactAll(), createSheetMenu()
{
  const { sandbox } = createMockEnv({ enableDriveV3: true, enableParallelFetch: true });
  const sheetData = new Map();
  const menuItems = [];
  let menuAddedToUi = false;
  function makeSheetObj(name) {
    if (!sheetData.has(name)) sheetData.set(name, []);
    return {
      getName: () => name,
      getDataRange: () => ({ getValues: () => sheetData.get(name) }),
      clearContents: () => sheetData.set(name, []),
      setFrozenRows: () => {},
      getRange: (r, c, nr, nc) => ({
        clearContent: () => {},
        setValues: (vals) => sheetData.set(name, vals.map((row) => row.slice()))
      })
    };
  }
  sandbox.SpreadsheetApp = {
    getActiveSpreadsheet: () => ({
      getId: () => 'ACTIVE_SS_2',
      getName: () => 'Round 2 Sheet',
      getSheetByName: (n) => (sheetData.has(n) ? makeSheetObj(n) : null),
      insertSheet: (n) => makeSheetObj(n),
      getSheets: () => [makeSheetObj('students')]
    }),
    getUi: () => ({
      createMenu: (title) => {
        const menu = {
          title,
          addItem: (label, fn) => {
            menuItems.push({ label, fn });
            return menu;
          },
          addSeparator: () => menu,
          addToUi: () => {
            menuAddedToUi = true;
          }
        };
        return menu;
      }
    })
  };
  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);

  const db = sandbox.DriveDB.connect('Round2DB', { atRoot: true });
  const { students, teachers } = db.defineTables({
    students: { autoId: 'seq', unique: ['code'], indexes: ['grade'], rangeIndexes: ['score'] },
    teachers: { autoId: 'seq', unique: ['email'] }
  });
  assert.deepEqual(Array.from(db.listTables()).sort(), ['students', 'teachers']);

  students.insertMany([
    { code: '1', name: 'A', grade: 'M1', score: 60 },
    { code: '2', name: 'B', grade: 'M1', score: 85 },
    { code: '3', name: 'C', grade: 'M2', score: 92 },
    { code: '4', name: 'D', grade: 'M3', score: 75 }
  ]);
  teachers.insert({ email: 't1@school.ac.th', name: 'Kru One' });

  // Chainable query()
  const qRows = students
    .query()
    .where('score', '>=', 70)
    .where('score', '<=', 92)
    .whereIn('grade', ['M1', 'M2'])
    .orderBy('score', 'desc')
    .select('name', 'score')
    .get();
  assert.deepEqual(
    Array.from(qRows.map((r) => r.name)),
    ['C', 'B']
  );

  const first = students.query().where('grade', 'M1').orderBy('score', 'desc').first();
  assert.equal(first.name, 'B');
  assert.equal(students.query().where('score', '>', 70).count(), 3);
  assert.equal(students.query().where('grade', 'M9').first(), null);

  // query().update() & query().delete()
  const uRes = students.query().where('grade', 'M1').update({ grade: 'M1-X' });
  assert.equal(uRes.length, 2);
  assert.equal(students.query().where('grade', 'M1-X').count(), 2);

  const dRes = students.query().where('score', '<', 70).delete();
  assert.equal(dRes.deleted, 1);
  assert.equal(students.count(), 3);

  // syncAllToSheet()
  const syncRes = db.syncAllToSheet();
  assert.equal(syncRes.students.exported, 3);
  assert.equal(syncRes.teachers.exported, 1);
  assert.equal(sheetData.get('students').length, 4);
  assert.equal(sheetData.get('teachers').length, 2);

  // compactAll()
  const compactRes = db.compactAll();
  assert.equal(students.healthCheck().tombstones, 0);
  assert.equal(compactRes.students.tombstones, 0);
  assert.equal(compactRes.students.rowCount, 3);

  // createSheetMenu()
  db.createSheetMenu({ title: 'DB Tools', handlers: { openFolder: 'openMyDbFolder' } });
  assert.equal(menuAddedToUi, true);
  assert.equal(menuItems.length, 4);
  assert.equal(menuItems[3].fn, 'openMyDbFolder');

  console.log('PASS [Round 2: query() builder, defineTables, syncAllToSheet, compactAll, createSheetMenu] - passed!');
}

// ============================================================
// Round 3: Partial retry (429/5xx), L2 gzip cache, 2PC, locking
// ============================================================
{
  const zlib = await import('node:zlib');
  const srcDir = path.join(__dirname, '..', 'src');

  // 1) Partial Retry on 429 / 503 in readJsonFilesBatch & writeJsonFilesBatch
  {
    const files = new Map([
      ['f1', JSON.stringify({ id: 1 })],
      ['f2', JSON.stringify({ id: 2 })],
      ['f3', JSON.stringify({ id: 3 })]
    ]);
    const batchSizes = [];
    const slept = [];
    let readAttempt = 0;
    let writeAttempt = 0;

    const sandbox = {
      console,
      Utilities: {
        newBlob: (str) => ({ getDataAsString: () => str }),
        sleep: (ms) => slept.push(ms)
      },
      ScriptApp: { getOAuthToken: () => 'tok' },
      Drive: {
        Files: {
          get: (id) => files.get(id),
          create: () => ({ id: 'x', name: 'x' }),
          update: (_meta, id, blob) => files.set(id, blob.getDataAsString())
        }
      },
      UrlFetchApp: {
        fetchAll: (reqs) => {
          batchSizes.push(reqs.length);
          const isWrite = reqs[0].method === 'patch';
          if (!isWrite) {
            readAttempt++;
            if (readAttempt === 1) {
              return reqs.map((_r, i) => ({
                getResponseCode: () => (i === 0 ? 200 : i === 1 ? 429 : 503),
                getContentText: () => files.get('f' + (i + 1))
              }));
            }
            return reqs.map((r) => {
              const m = r.url.match(/files\/([^?]+)/);
              return { getResponseCode: () => 200, getContentText: () => files.get(m[1]) };
            });
          } else {
            writeAttempt++;
            if (writeAttempt === 1) {
              return reqs.map((_r, i) => ({
                getResponseCode: () => (i === 0 ? 200 : 429),
                getContentText: () => '{}'
              }));
            }
            return reqs.map((r) => {
              const m = r.url.match(/files\/([^?]+)/);
              files.set(m[1], r.payload);
              return { getResponseCode: () => 200, getContentText: () => '{}' };
            });
          }
        }
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(
      `${fs.readFileSync(path.join(srcDir, 'Constants.gs'), 'utf8')}\n` +
        `${fs.readFileSync(path.join(srcDir, 'StorageAdapter.gs'), 'utf8')}`,
      sandbox
    );

    const readOut = sandbox.DriveDBInternal_.Storage.readJsonFilesBatch(['f1', 'f2', 'f3']);
    assert.deepEqual(
      { f1: readOut.f1.id, f2: readOut.f2.id, f3: readOut.f3.id },
      { f1: 1, f2: 2, f3: 3 }
    );
    assert.deepEqual(batchSizes.slice(0, 2), [3, 2]); // retried ONLY the 2 failed files

    sandbox.DriveDBInternal_.Storage.writeJsonFilesBatch([
      { fileId: 'f1', serializedText: JSON.stringify({ id: 10 }) },
      { fileId: 'f2', serializedText: JSON.stringify({ id: 20 }) },
      { fileId: 'f3', serializedText: JSON.stringify({ id: 30 }) }
    ]);
    assert.deepEqual(batchSizes.slice(2), [3, 2]); // retried ONLY the 2 failed files
    assert.equal(JSON.parse(files.get('f2')).id, 20);
    assert.equal(JSON.parse(files.get('f3')).id, 30);
    assert.equal(slept.length, 2);
  }

  // 2) Adaptive Utilities.gzip() L2 Cache (single-key compressed + legacy raw fallback)
  {
    const store = new Map();
    const makeBlob = (input, mime) => ({
      mime: mime || 'application/json',
      buf: Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8'),
      getBytes() {
        return Array.from(this.buf);
      },
      getDataAsString() {
        return this.buf.toString('utf8');
      }
    });
    const sandbox = {
      console,
      CacheService: {
        getScriptCache: () => ({
          get: (k) => (store.has(k) ? store.get(k) : null),
          getAll: (ks) => {
            const out = {};
            for (const k of ks) {
              if (store.has(k)) out[k] = store.get(k);
            }
            return out;
          },
          putAll: (map) => {
            for (const [k, v] of Object.entries(map)) store.set(k, v);
          },
          removeAll: (ks) => {
            for (const k of ks) store.delete(k);
          }
        })
      },
      Utilities: {
        newBlob: (data, mime) => {
          if (Array.isArray(data)) return makeBlob(Buffer.from(data.map((b) => b & 0xff)), mime);
          return makeBlob(data, mime);
        },
        gzip: (blob) => makeBlob(zlib.gzipSync(blob.buf), 'application/x-gzip'),
        ungzip: (blob) => makeBlob(zlib.gunzipSync(blob.buf), 'application/json'),
        base64Encode: (bytes) => Buffer.from(bytes.map((b) => b & 0xff)).toString('base64'),
        base64Decode: (str) => Array.from(Buffer.from(str, 'base64'))
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(
      `${fs.readFileSync(path.join(srcDir, 'Constants.gs'), 'utf8')}\n` +
        `${fs.readFileSync(path.join(srcDir, 'CacheLayer.gs'), 'utf8')}`,
      sandbox
    );

    const cache = sandbox.DriveDBInternal_.createCache('dbgz', true);
    const bigPayload = Array.from({ length: 1200 }, (_, i) => ({
      id: 'row_' + i,
      note: 'repeated Thai text ทดสอบข้อมูลขนาดใหญ่ เพื่อตรวจสอบการบีบอัด'
    }));
    const rawText = JSON.stringify(bigPayload);
    assert.ok(Buffer.byteLength(rawText, 'utf8') > 80000);

    cache.set('big', bigPayload, 3600, rawText, true);
    assert.equal(store.has('ddb:dbgz:big'), true); // fits in 1 key after gzip!
    assert.equal(store.has('ddb:dbgz:big:m'), false); // no chunking needed!
    assert.ok(store.get('ddb:dbgz:big').startsWith('gz:'));
    assert.ok(store.get('ddb:dbgz:big').length < rawText.length * 0.25);

    cache.clearRam();
    const loaded = cache.get('big');
    assert.equal(loaded.length, 1200);
    assert.equal(loaded[5].id, 'row_5');

    // prefetch also decompresses transparently
    cache.clearRam();
    cache.prefetch(['big']);
    assert.equal(cache.hasRam('big'), true);
    assert.equal(cache.getRef('big')[1199].id, 'row_1199');

    // legacy uncompressed entry still loads cleanly
    store.set('ddb:dbgz:legacy', JSON.stringify({ ok: true }));
    assert.equal(cache.get('legacy').ok, true);
  }

  // 3) Lightweight 2PC ordering (_meta.json committed last) + locking: 'none'
  {
    const { sandbox, files } = createMockEnv({ enableDriveV3: true, enableParallelFetch: false });
    vm.runInContext(bundleCode, sandbox);
    const writeOrder = [];
    const origUpdate = sandbox.Drive.Files.update;
    sandbox.Drive.Files.update = function (meta, fileId, blob, opts) {
      const f = files.get(fileId);
      if (f) writeOrder.push(f.name);
      return origUpdate.call(this, meta, fileId, blob, opts);
    };

    let lockCalls = 0;
    const origGetScriptLock = sandbox.LockService.getScriptLock;
    sandbox.LockService.getScriptLock = function () {
      lockCalls++;
      return origGetScriptLock();
    };

    const dbLocked = sandbox.DriveDB.create('TwoPcDB');
    const tLocked = dbLocked.defineTable('items', { primaryKey: 'id', indexes: ['cat'] });
    writeOrder.length = 0;
    lockCalls = 0;
    tLocked.insert({ id: '1', cat: 'A', name: 'One' });
    assert.ok(lockCalls > 0, 'default locking must acquire ScriptLock');
    assert.equal(writeOrder[writeOrder.length - 1], '_meta.json', '_meta.json must be committed last (2PC)');
    assert.ok(writeOrder.indexOf('_idx_bundle.json') < writeOrder.indexOf('_meta.json'));

    // locking: 'none' skips LockService
    const dbNoLock = sandbox.DriveDB.openById(dbLocked.folderId, { locking: 'none' });
    const tNoLock = dbNoLock.table('items');
    lockCalls = 0;
    tNoLock.insert({ id: '2', cat: 'B', name: 'Two' });
    assert.equal(lockCalls, 0, "locking: 'none' must skip LockService");
    assert.equal(tNoLock.count(), 2);
  }

  console.log('PASS [Round 3: partial retry 429/5xx, gzip L2 cache, 2PC commit ordering, locking option] - passed!');
}

// Round 4: _s:2 viewer decoding, null/undefined range filter guard, atomic upsert/upsertMany, count(filter)
{
  const { sandbox } = createMockEnv({ enableDriveV3: true, enableParallelFetch: false });
  let lockHeld = false;
  let lockAcquires = 0;
  sandbox.LockService = {
    getScriptLock: () => ({
      tryLock: () => {
        if (lockHeld) return false;
        lockHeld = true;
        lockAcquires++;
        return true;
      },
      releaseLock: () => {
        lockHeld = false;
      }
    })
  };
  vm.runInContext(bundleCode, sandbox);

  const db = sandbox.DriveDB.create('AuditFixDB');
  const tbl = db.defineTable('scores', {
    primaryKey: 'id',
    indexes: ['group'],
    rangeIndexes: ['score']
  });

  // 1) Atomic upsert / upsertMany under a non-reentrant lock (must acquire lock exactly once per call)
  lockAcquires = 0;
  const u1 = tbl.upsert({ id: '1', group: 'A', score: 80 });
  assert.equal(u1.score, 80);
  assert.equal(lockAcquires, 1, 'upsert insert must acquire lock once');

  lockAcquires = 0;
  const u2 = tbl.upsert({ id: '1', group: 'A', score: 90 });
  assert.equal(u2.score, 90);
  assert.equal(lockAcquires, 1, 'upsert update must acquire lock once');

  lockAcquires = 0;
  const um = tbl.upsertMany([
    { id: '1', group: 'A', score: 95 },
    { id: '2', group: 'A', score: 40 },
    { id: '3', group: 'B' }, // score is undefined
    { id: '4', group: 'B', score: null } // score is explicit null
  ]);
  assert.equal(um.updated.length, 1);
  assert.equal(um.inserted.length, 3);
  assert.equal(lockAcquires, 1, 'upsertMany must acquire lock once');

  // 2) null/undefined must NOT match lt/lte/gt/gte filters (e.g. null < 50 in JS is true)
  const lt50 = tbl.where({ group: 'B', score: { lt: 50 } });
  assert.equal(lt50.length, 0, 'undefined/null score must not match lt: 50');
  const lte0 = tbl.where({ score: { lte: 0 } });
  assert.equal(lte0.length, 0, 'undefined/null score must not match lte: 0');
  const lt50All = tbl.where({ score: { lt: 50 } });
  assert.equal(lt50All.length, 1);
  assert.equal(lt50All[0].id, '2');

  // 3) count(filter) accuracy
  assert.equal(tbl.count({ group: 'A' }), 2);
  assert.equal(tbl.count({ group: 'B' }), 2);
  assert.equal(tbl.count({ group: 'MISSING' }), 0);

  // 4) viewer/DriveDBViewer.gs decodes _s:2 tuple shards cleanly
  const viewerGsCode = fs.readFileSync(path.join(__dirname, '..', 'viewer', 'DriveDBViewer.gs'), 'utf8');
  const viewerSandbox = {};
  vm.createContext(viewerSandbox);
  vm.runInContext(viewerGsCode, viewerSandbox);
  const tupleSample = {
    _s: 2,
    _h: [['id', 'name'], ['id', 'name', 'score']],
    rows: [
      [0, '10', 'NoScore'],
      [1, '11', 'WithNull', null],
      [1, '12', 'WithNum', 88]
    ]
  };
  const decodedViewer = viewerSandbox.drivedbViewerUnwrapShard_(tupleSample);
  assert.equal(decodedViewer.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(decodedViewer[0])), { id: '10', name: 'NoScore' });
  assert.equal('score' in decodedViewer[0], false);
  assert.equal(decodedViewer[1].score, null);
  assert.equal('score' in decodedViewer[1], true);
  assert.equal(decodedViewer[2].score, 88);

  // 5) docs/viewer.html also decodes _s:2 tuple shards cleanly
  const docsViewerHtml = fs.readFileSync(path.join(__dirname, '..', 'docs', 'viewer.html'), 'utf8');
  assert.ok(docsViewerHtml.includes('raw._s === 2 && Array.isArray(raw._h)'), 'docs/viewer.html must decode _s:2 tuple shards');

  console.log('PASS [Round 4: _s:2 viewer decoding, null range guard, atomic upsert, count(filter)] - passed!');
}

// Round 5: Standalone auto-naming by script name + ownerScriptId collision guard
{
  const sharedEnv = createMockEnv({ useDriveV3: true });
  const sharedFolderId = 'SHARED_SCRIPTS_FOLDER';
  const scriptAId = 'SCRIPT_ALPHA_123456';
  const scriptBId = 'SCRIPT_BETA_987654';
  const scriptCId = 'SCRIPT_GAMMA_555555';

  sharedEnv.folders.set(sharedFolderId, {
    id: sharedFolderId,
    name: 'Shared Scripts',
    parentId: 'ROOT',
    trashed: false
  });
  sharedEnv.files.set(scriptAId, {
    id: scriptAId,
    name: 'LeaveApp',
    parentId: sharedFolderId,
    content: '',
    trashed: false
  });
  sharedEnv.files.set(scriptBId, {
    id: scriptBId,
    name: 'InventoryApp',
    parentId: sharedFolderId,
    content: '',
    trashed: false
  });
  sharedEnv.files.set(scriptCId, {
    id: scriptCId,
    name: '   ', // blank name -> triggers scriptId[:8] fallback
    parentId: sharedFolderId,
    content: '',
    trashed: false
  });

  function makeScriptCtx(scriptId) {
    const scriptProps = new Map();
    const scriptCache = new Map();
    const ctxSandbox = Object.assign({}, sharedEnv.sandbox, {
      ScriptApp: { getScriptId: () => scriptId },
      PropertiesService: {
        getScriptProperties: () => ({
          getProperty: (k) => (scriptProps.has(k) ? scriptProps.get(k) : null),
          setProperty: (k, v) => scriptProps.set(k, String(v)),
          deleteProperty: (k) => scriptProps.delete(k)
        })
      },
      CacheService: {
        getScriptCache: () => ({
          get: (k) => (scriptCache.has(k) ? scriptCache.get(k) : null),
          put: (k, v) => scriptCache.set(k, v),
          remove: (k) => scriptCache.delete(k),
          getAll: (keys) => {
            const out = {};
            for (const k of keys) if (scriptCache.has(k)) out[k] = scriptCache.get(k);
            return out;
          },
          putAll: (obj) => {
            for (const [k, v] of Object.entries(obj)) scriptCache.set(k, v);
          },
          removeAll: (keys) => {
            for (const k of keys) scriptCache.delete(k);
          }
        })
      }
    });
    vm.createContext(ctxSandbox);
    vm.runInContext(bundleCode, ctxSandbox);
    return ctxSandbox.DriveDB;
  }

  const dbApiA = makeScriptCtx(scriptAId);
  const dbApiB = makeScriptCtx(scriptBId);
  const dbApiC = makeScriptCtx(scriptCId);

  // 1) Zero-config connect() in same folder isolates DBs by script name
  const dbA = dbApiA.connect();
  const dbB = dbApiB.connect();
  const dbC = dbApiC.connect();

  assert.notEqual(dbA.folderId, dbB.folderId);
  assert.notEqual(dbA.folderId, dbC.folderId);
  assert.equal(sharedEnv.folders.get(dbA.folderId).name, 'LeaveApp - DB');
  assert.equal(sharedEnv.folders.get(dbA.folderId).parentId, sharedFolderId);
  assert.equal(sharedEnv.folders.get(dbB.folderId).name, 'InventoryApp - DB');
  assert.equal(sharedEnv.folders.get(dbB.folderId).parentId, sharedFolderId);
  assert.equal(sharedEnv.folders.get(dbC.folderId).name, 'DriveDB - SCRIPT_G');
  assert.equal(dbA.ownerScriptId, scriptAId);
  assert.equal(dbB.ownerScriptId, scriptBId);
  assert.equal(dbA.info().ownerScriptId, scriptAId);
  assert.equal(dbA.status().ownerScriptId, scriptAId);

  // Re-connecting from Script A returns the exact same DB
  assert.equal(dbApiA.connect().folderId, dbA.folderId);

  // 2) Same explicit DB name in same folder throws OWNER_CONFLICT for another script
  const namedA = dbApiA.connect('SharedNameDB');
  assert.equal(namedA.ownerScriptId, scriptAId);
  assert.throws(
    () => dbApiB.connect('SharedNameDB'),
    (err) => err && err.code === 'OWNER_CONFLICT' && err.details && err.details.ownerScriptId === scriptAId
  );

  // 3) Explicit openById() bypasses owner guard for intentional sharing
  const sharedOpen = dbApiB.openById(namedA.folderId);
  assert.equal(sharedOpen.folderId, namedA.folderId);
  assert.equal(sharedOpen.ownerScriptId, scriptAId);

  console.log('PASS [Round 5: standalone auto-naming + ownerScriptId collision guard] - passed!');
}

// ============================================================
// ROUND 6: One-call migrateFromSpreadsheet() + dryRun + idempotency
// ============================================================
{
  const { sandbox } = createMockEnv({ enableDriveV3: true, enableParallelFetch: true });
  const sheetsMap = new Map([
    [
      'Students',
      [
        ['Report Title', '', '', ''],
        ['id', 'name', 'score', 'enrolledAt', 'note', 'note'],
        ['S001', 'Alice', 95, new Date('2026-01-15T00:00:00.000Z'), 'a', 'b'],
        ['', '', '', '', '', ''],
        ['', 'Bob', 88, new Date('2026-02-20T00:00:00.000Z'), 'c', 'd']
      ]
    ],
    [
      'Logs',
      [
        ['timestamp', 'message'],
        ['2026-03-01T10:00:00Z', 'started'],
        ['2026-03-01T10:05:00Z', 'done']
      ]
    ],
    [
      'Dashboard',
      [
        ['Total Students', 2]
      ]
    ]
  ]);

  function makeMockSheet(name) {
    return {
      getName: () => name,
      getDataRange: () => ({
        getValues: () => (sheetsMap.get(name) || []).map((row) => row.slice())
      })
    };
  }

  const menuItems = [];
  sandbox.SpreadsheetApp = {
    getActiveSpreadsheet: () => ({
      getId: () => 'MIGRATE_SS_1',
      getName: () => 'School Legacy Sheet',
      getSheets: () => Array.from(sheetsMap.keys()).map(makeMockSheet),
      getSheetByName: (n) => (sheetsMap.has(n) ? makeMockSheet(n) : null)
    }),
    openById: (id) => ({
      getId: () => id,
      getName: () => 'School Legacy Sheet',
      getSheets: () => Array.from(sheetsMap.keys()).map(makeMockSheet),
      getSheetByName: (n) => (sheetsMap.has(n) ? makeMockSheet(n) : null)
    }),
    getUi: () => ({
      createMenu: (title) => {
        const menu = {
          title,
          addItem: (label, fn) => {
            menuItems.push({ label, fn });
            return menu;
          },
          addSeparator: () => menu,
          addToUi: () => {}
        };
        return menu;
      }
    })
  };

  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);

  const db = sandbox.DriveDB.connect('MigrateTestDB', { atRoot: true });

  // 1) dryRun must inspect accurately without creating any tables
  const dry = db.migrateFromSpreadsheet(null, {
    dryRun: true,
    excludeSheets: ['Dashboard'],
    headerRows: { Students: 2 },
    tableNames: { Students: 'students', Logs: 'logs' },
    keepLegacyRow: true
  });

  assert.equal(dry.dryRun, true);
  assert.equal(dry.spreadsheetId, 'MIGRATE_SS_1');
  assert.deepEqual(Array.from(db.listTables()), []);
  assert.equal(dry.totals.tables, 2);
  assert.equal(dry.totals.rows, 4);
  assert.equal(dry.totals.inserted, 0);
  assert.equal(dry.totals.updated, 0);
  assert.equal(dry.skippedSheets.length, 1);
  assert.equal(dry.skippedSheets[0].sheetName, 'Dashboard');

  const dryStudents = dry.tables.find((t) => t.tableName === 'students');
  assert.ok(dryStudents);
  assert.equal(dryStudents.headerRow, 2);
  assert.equal(dryStudents.primaryKey, 'id');
  assert.equal(dryStudents.primaryKeySource, 'detected');
  assert.equal(dryStudents.skippedEmptyRows, 1);
  assert.deepEqual(Array.from(dryStudents.duplicateHeaders), ['note']);
  assert.equal(dryStudents.rowCount, 2);
  assert.equal(dryStudents.sampleRow.enrolledAt, '2026-01-15T00:00:00.000Z');
  assert.equal(dryStudents.sampleRow.note, 'a');
  assert.equal(dryStudents.sampleRow.note_2, 'b');
  assert.equal(dryStudents.sampleRow._legacyRow, 3);
  assert.ok(dryStudents.warnings.length >= 2);

  const dryLogs = dry.tables.find((t) => t.tableName === 'logs');
  assert.ok(dryLogs);
  assert.equal(dryLogs.primaryKey, 'id');
  assert.equal(dryLogs.primaryKeySource, 'generated');
  assert.equal(dryLogs.sampleRow.id, 'logs_r2');

  // 2) Execute real migration
  const res1 = db.migrateFromSpreadsheet('MIGRATE_SS_1', {
    excludeSheets: ['Dashboard'],
    headerRows: { Students: 2 },
    tableNames: { Students: 'students', Logs: 'logs' },
    keepLegacyRow: true,
    batchSize: 1
  });
  assert.equal(res1.dryRun, false);
  assert.equal(res1.totals.inserted, 4);
  assert.equal(res1.totals.updated, 0);
  assert.deepEqual(Array.from(db.listTables()).sort(), ['logs', 'students']);
  assert.equal(db.table('students').findById('S001').name, 'Alice');
  assert.equal(db.table('students').findById('students_r5').name, 'Bob');
  assert.equal(db.table('logs').findById('logs_r2').message, 'started');
  assert.equal(db.table('logs').findById('logs_r3').message, 'done');

  // 3) Re-running migration is idempotent (updates in place, zero duplicates)
  const res2 = db.migrateFromSpreadsheet('MIGRATE_SS_1', {
    excludeSheets: ['Dashboard'],
    headerRows: { Students: 2 },
    tableNames: { Students: 'students', Logs: 'logs' },
    keepLegacyRow: true
  });
  assert.equal(res2.totals.inserted, 0);
  assert.equal(res2.totals.updated, 4);
  assert.equal(db.table('students').count(), 2);
  assert.equal(db.table('logs').count(), 2);

  // 4) Optional handlers.migrate menu item
  db.createSheetMenu({ handlers: { migrate: 'runMigrate' } });
  assert.ok(menuItems.some((m) => m.fn === 'runMigrate'));

  console.log('PASS [Round 6: migrateFromSpreadsheet + dryRun + idempotency] - passed!');
}
