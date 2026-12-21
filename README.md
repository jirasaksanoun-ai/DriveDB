# DriveDB for Google Apps Script

[![Engine](https://img.shields.io/badge/version-1.0.0-2563eb.svg)](./dist/DriveDB.gs)
[![Runtime](https://img.shields.io/badge/GAS%20Runtime-V8-34a853.svg)](https://developers.google.com/apps-script)
[![Docs](https://img.shields.io/badge/GitHub%20Pages-Live%20Docs-0ea5e9.svg)](https://allstartech999.github.io/drivedb-gas/)
[![Tests](https://img.shields.io/badge/tests-14%20groups%20%C3%97%204%20drivers-16a34a.svg)](./test/run_tests.mjs)

ฐานข้อมูลแบบ **Plug & Play** สำหรับ **Google Apps Script (V8)** ที่เก็บข้อมูลและ Index ไว้บน **Google Drive** ใช้งานได้ทันทีทั้งแบบ **Single-File Drop-In** (`dist/DriveDB.gs`) และ **GAS Library** (`src/`)

> **เอกสารออนไลน์ (GitHub Pages):** https://allstartech999.github.io/drivedb-gas/

> **หมายเหตุสำคัญ:** DriveDB เก็บข้อมูลเป็น **ไฟล์ JSON บน Google Drive** (`manifest.json`, `_meta.json`, `_idx_bundle.json`, `shard_N.json`) **ไม่ได้เขียนลงแถวใน Google Sheet อัตโนมัติ** เมื่อเรียก `insert()` / `update()` / `delete()`  
> หากต้องการแสดงข้อมูลในแท็บ Google Sheet ให้เรียก `db.exportToSheet(...)` หรือ `db.syncViewToSheet(...)` เพิ่มเติม

---

## จุดเด่น (Features)

* **Zero-Config Connection:** เรียก `DriveDB.connect()` สร้าง/จำโฟลเดอร์ฐานข้อมูลให้อัตโนมัติ หรือส่ง `folderId` / Drive URL / ชื่อโฟลเดอร์ก็ได้
* **Auto Storage Driver:** ใช้ **Advanced Drive Service v3** อัตโนมัติเมื่อเปิดใช้งาน และ fallback กลับไปใช้ `DriveApp` แบบไร้รอยต่อเมื่อไม่ได้เปิด
* **Parallel Writes (`UrlFetchApp.fetchAll()`):** เขียน `shard` + `bundle` + `meta` พร้อมกันในรอบเดียวผ่าน Drive REST API v3 ช่วยลดเวลา Write ลง **2.1× – 2.6×**
* **2-Layer Cache (L1 RAM + L2 Chunked CacheService):**
  * **Single-Key Fast Path:** ข้อมูล ≤ 80 KB เก็บใน key เดียว ลด RPC ของ CacheService ลงครึ่งหนึ่ง
  * **Batched L2 Commit (`cache.setMany()`):** รวมการอัปเดต `shard` + `_idx_bundle` + `_meta` หลังเขียนเสร็จใน `cache.putAll()` รอบเดียว
  * **Auto-Chunking:** ข้อมูล > 80 KB (รองรับภาษาไทย/UTF-8 เต็มรูปแบบ) ถูกหั่นอัตโนมัติไม่ให้เกินลิมิต 100 KB ของ GAS
  * **Zero-Clone L1 Read:** อ่านภายใน execution เดียวกันได้เร็วระดับ **0–2 ms**
* **Fast 2PC Metadata Commit (`appProperties`):** Phase 2 commit pointer ของ `_meta.json` ใช้ metadata-only `PATCH` ผ่าน Drive API v3 (`appProperties`, ~2.2× เร็วกว่า `uploadType=media` และตัด spike 3–4.7 วิ) พร้อม fallback กลับไปเขียนไฟล์ `_meta.json` อัตโนมัติเมื่อเกินงบขนาดหรือไม่ได้เปิด Drive v3
* **4 Index Types (Bundled in `_idx_bundle.json`):** Primary Key (`O(1)`), Unique (`O(1)`), Inverted (`=`, `in`), และ Range Index (`gt`, `gte`, `lt`, `lte` + `orderBy`/`limit` pushdown)
* **Atomic Transactions & Batch Buffer:** รวม `insert` + `update` + `delete` หลายคำสั่งไว้ใน RAM แล้ว `.commit()` ลง Drive รอบเดียว พร้อม rollback อัตโนมัติหากติด error
* **Reliability:** รองรับ `LockService`, Optimistic Locking (`_v` / `expectedVersion`), Soft Delete (Tombstone), `compact()`, `rebuildIndex()`, `healthCheck()`, และ Schema Evolution
* **Google Sheets Bridge:** `migrateFromSpreadsheet()` (one-call idempotent migration + `dryRun`), `importFromSheet()`, `exportToSheet()`, และ `syncViewToSheet()` (version-gated, zero-impact read-only view) ในตัว

---

## ผล Benchmark จริงบน Google Apps Script

ทดสอบบนตาราง `students` จำนวน **1,000 แถว** (`drive_v3`, มี `unique: ['code']`, `indexes: ['grade','room','status']`, `rangeIndexes: ['score']`):

### Write & L1 Read (`benchWrite()` — Library Version `9`)

| คำสั่ง | Sequential Writes (เดิม) | Parallel + `appProperties` 2PC + `setMany()` (v9) | ผลต่าง |
| :--- | ---: | ---: | ---: |
| `insertMany(1000)` | 3,920 ms | **2,570 ms** | **-34% (1.5×)** |
| `update(1 row)` | 4,716 ms | **1,238 ms** | **-74% (3.8×)** |
| `updateMany(50 rows)` | 3,983 ms | **1,266 ms** | **-68% (3.1×)** |
| `delete(1 row)` | 5,066 ms | **1,433 ms** | **-72% (3.5×)** |
| `deleteMany(50 rows)` | 4,317 ms | **1,244 ms** | **-71% (3.5×)** |
| `transaction(10 ins + 10 upd + 5 del)` | — | **1,290 ms** | — |
| `compact()` | 4,914 ms | **1,307 ms** | **-73% (3.8×)** |
| `rebuildIndex()` | 3,055 ms | **1,508 ms** | **-51% (2.0×)** |
| `healthCheck()` (`forceFresh`) | — | **416–519 ms** | — |
| `findById` (L1 warm) | 0 ms | **0 ms** | — |
| `findUnique` (L1 warm) | 0 ms | **0 ms** | — |
| `where` compound index (L1 warm) | 0 ms | **2 ms** | — |
| `where` range + sort + limit (L1 warm) | 0 ms | **0 ms** | — |

### Write Overhead Breakdown (`benchWriteBreakdown()` — 5 runs avg)

| รายการ | ค่าเฉลี่ย | หมายเหตุ |
| :--- | ---: | :--- |
| `cache_getAll` | **41 ms** | อ่าน L2 CacheService |
| `props_get` | **77 ms** | อ่าน PropertiesService |
| `cache_putAll` | **139 ms** | เขียน L2 CacheService (รวมรอบเดียวผ่าน `setMany()`) |
| `lock_try_release` | **288 ms** | `LockService.tryLock()` + `releaseLock()` |
| `props_set` | **388 ms** | เขียน PropertiesService |
| `drive_patch_appProperties_1file` | **652 ms** | metadata-only `PATCH` (Phase 2 ใหม่) |
| `drive_1phase_parallel_2media` | **1,421 ms** | ยิง 2 ไฟล์พร้อมกันใน `fetchAll()` |
| `drive_patch_media_1file` | **1,455 ms** | `uploadType=media` 1 ไฟล์ |
| `drive_2phase_media_then_appProps` | **1,960 ms** | 2PC แบบใหม่ (**-42%** เทียบ `media → media`) |
| `drive_2phase_media_then_media` | **3,387 ms** | 2PC แบบเดิม (แกว่ง 2,545–4,702 ms) |

### Cold Execution L2 CacheService (`benchReadL2()`)

| คำสั่ง | ก่อน (v2) | หลัง Prefetch (v4) |
| :--- | ---: | ---: |
| `findById("1")` (New exec → L2 CacheService) | 98 ms | **90 ms** |
| `findById("1")` (Same exec → L1 warm) | 1 ms | **0 ms** |
| `where(score >= 80, order desc, limit 20)` (L2/warm) | 2 ms | **2 ms** |
| `where(score >= 80, order desc, limit 20)` (L1 warm) | 1 ms | **1 ms** |

> ค่า L2 / Write อาจแกว่งเล็กน้อยตามความเร็วเซิร์ฟเวอร์ Google Drive / GAS ในแต่ละช่วงเวลา (ค่าข้างต้นเป็นผลที่ดีที่สุดที่วัดได้จริงบน `drive_v3`) และระบบ versioned L2 envelope ใน `v4` ช่วยลดจำนวน cache keys ลง **61%** (`36` → `14` keys ในชุดทดสอบ)

---

## สถาปัตยกรรม (Architecture)

```mermaid
flowchart LR
  App["GAS Web App / Trigger"] --> API["DriveDB API / Table"]
  API --> L1["L1 RAM Cache (0 ms)"]
  L1 -->|miss| L2["L2 CacheService (Single-Key / Chunked <= 80 KB)"]
  L2 -->|miss| Drive["Google Drive (manifest, _meta, _idx_bundle, shard_N)"]
  API -->|"flushWriteBatch_()"| Parallel["UrlFetchApp.fetchAll() -> Drive REST v3 PATCH"]
  Parallel --> Drive
```

โครงสร้างโฟลเดอร์บน Google Drive:

```text
DriveDB/
├── manifest.json              # dbId, version, รายชื่อตารางและ schema
└── tables/
    └── students/
        ├── _meta.json         # rowCount, tombstones, version, shard/index maps
        ├── _idx_bundle.json   # รวม PK + Unique + Inverted + Range index ไว้ไฟล์เดียว
        └── shard_1.json       # ข้อมูลแถว wrapped เป็น { "_s": 1, "rows": [...] }
```

---

## การติดตั้ง (Installation)

### วิธีที่ 1: Single-File Drop-In (แนะนำสำหรับโปรเจกต์เดียว)
1. คัดลอกโค้ดทั้งหมดจาก [`dist/DriveDB.gs`](./dist/DriveDB.gs)
2. ใน Google Apps Script Editor กด **`+`** → **Script** → ตั้งชื่อ `DriveDB` → วางโค้ด
3. *(แนะนำอย่างยิ่ง)* เปิด **Services** → **Drive API (`v3`)** เพื่อใช้โหมดความเร็วสูงและ Parallel Write
4. เรียกใช้ `DriveDB.connect()` ได้ทันที

### วิธีที่ 2: เพิ่มเป็น GAS Library (แชร์ใช้หลายโปรเจกต์)

> **Library Script ID:** `1cVgGEn0-txROQBDTkoEV21Zqkn7GTcZPGpkNo2KBHkEHuL9BZsL37WpV`  
> **Version ล่าสุด:** `10` · **Identifier:** `DriveDB`

1. *(ฝั่งเจ้าของ Library)* แชร์สิทธิ์โปรเจกต์ DriveDB ให้ผู้ใช้งานอย่างน้อย **Viewer (ผู้มีสิทธิ์อ่าน)**
2. *(ฝั่งผู้ใช้)* เปิดโปรเจกต์ GAS ของตัวเอง → เมนูซ้าย **Libraries** → กด **`+`**
3. วาง Script ID ด้านบน → กด **Look up** → เลือก **Version `10`** → ตั้ง Identifier เป็น **`DriveDB`** → กด **Add**
4. เปิด **Services** → **Drive API (`v3`)** ในโปรเจกต์ของผู้ใช้ เพื่อให้ Library ใช้โหมดความเร็วสูงและ Parallel Write อัตโนมัติ
5. กด Run ครั้งแรกเพื่ออนุญาตสิทธิ์ Google Drive (และ Google Sheets ถ้าใช้ `connectBesideSheet` / `syncViewToSheet`)

### วิธีที่ 3: ใช้กับ `clasp`
```bash
git clone https://github.com/allstartech999/drivedb-gas.git
cd drivedb-gas
node build.mjs
node test/run_tests.mjs
```

---

## การเชื่อมต่อฐานข้อมูล (Connection)

```javascript
// 1. Zero-Config:
//    - ถ้าเรียกจากสคริปต์ที่ผูกกับ Google Sheet: สร้าง/เปิดโฟลเดอร์ "<ชื่อไฟล์ Sheet> - DB" ข้างไฟล์ Sheet อัตโนมัติ
//    - ถ้าเรียกจาก Standalone script ที่อยู่ในโฟลเดอร์: สร้าง/เปิดโฟลเดอร์ DB ข้างไฟล์ Apps Script อัตโนมัติ
//    - ถ้า Standalone script อยู่ที่ My Drive (root) หรือหาโฟลเดอร์แม่ไม่ได้: เก็บไว้ในโฟลเดอร์ "DriveDB/" (ไม่วาง DB อื่นกระจัดกระจายที่ root)
const db = DriveDB.connect();

// 2. ส่งชื่อโฟลเดอร์ / Folder ID / Google Drive URL ได้หมด
//    (กรณีส่งชื่อโฟลเดอร์ใน Sheet-bound script จะสร้างข้างไฟล์ Sheet ให้เช่นกัน)
const db2 = DriveDB.connect('SchoolDB');
const db3 = DriveDB.connect('https://drive.google.com/drive/folders/YOUR_FOLDER_ID');
const db4 = DriveDB.openById('YOUR_FOLDER_ID', { cache: true, lockTimeoutMs: 15000 });

// 3. บังคับวางโฟลเดอร์คู่กับไฟล์ Sheet โดยตรง หรือระบุ parentFolderId / atRoot
const db5 = DriveDB.connectBesideSheet();               // ค่าเริ่มต้น "<ชื่อไฟล์ Sheet> - DB"
const db6 = DriveDB.connect('DriveDB', { atRoot: true }); // บังคับสร้างที่ My Drive (root)
const db7 = DriveDB.create('MyAppDB', 'PARENT_FOLDER_ID');
```

### Options ที่รองรับ
| Option | Default | คำอธิบาย |
| :--- | :--- | :--- |
| `cache` | `true` | เปิด/ปิด L1 + L2 CacheService |
| `lockTimeoutMs` | `15000` | เวลารอ `LockService` ก่อนโยน `LOCK_TIMEOUT` |
| `byName` | `false` | บังคับให้ `connect(str, { byName: true })` ค้นหาตามชื่อโฟลเดอร์ |
| `parentFolderId` | `null` | โฟลเดอร์แม่สำหรับ `connect()` / `connectByName()` / `create()` |
| `atRoot` | `false` | ตั้งเป็น `true` เพื่อบังคับสร้างที่ My Drive (root) แม้รันจาก Sheet-bound หรือ Standalone script |

### ตัวอย่างเริ่มต้นสำหรับ Google Sheet (Connect → Insert → แสดงผลใน Sheet)
```javascript
function quickStart() {
  // 1) สร้าง/เปิดโฟลเดอร์ "<ชื่อไฟล์ Sheet> - DB" ข้างไฟล์ Sheet
  const db = DriveDB.connect();

  // 2) สร้างตารางและเพิ่มข้อมูล (ข้อมูลถูกเก็บเป็นไฟล์ JSON บน Drive)
  const students = db.defineTable('students', {
    primaryKey: 'id',
    autoId: 'seq',
    unique: ['code'],
    indexes: ['grade']
  });
  students.insert({ code: '67001', name: 'สมชาย', grade: 'M1', score: 85 });

  // 3) ส่งออกข้อมูลไปแสดงในแท็บ Google Sheet (insert ไม่เขียนลง Sheet อัตโนมัติ)
  const ssId = SpreadsheetApp.getActiveSpreadsheet().getId();
  db.syncViewToSheet('students', ssId, 'StudentsView');
}
```

---

## Schema & CRUD API

### กำหนดตาราง (`defineTable`)
```javascript
db.defineTable('students', {
  primaryKey: 'id',                  // default: 'id'
  autoId: 'seq',                     // 'uuid' (default) | 'seq'
  unique: ['code'],                  // ห้ามซ้ำ + O(1) findUnique()
  indexes: ['grade', 'room', 'status'], // inverted index สำหรับ = และ in
  rangeIndexes: ['score'],           // sorted binary search + orderBy/limit pushdown
  shardSize: 1500,                   // จำนวนแถวต่อไฟล์ shard
  timestamps: true,                  // auto _createdAt / _updatedAt
  required: ['name'],                // ตรวจบังคับกรอก
  defaults: { status: 'active' }     // ค่าเริ่มต้นเมื่อ insert
});

// หรือประกาศหลายตารางรวดเดียวด้วย defineTables()
const tables = db.defineTables({
  students: { autoId: 'seq', unique: ['code'], indexes: ['grade'] },
  teachers: { autoId: 'uuid', unique: ['email'] }
});

const students = tables.students;
```

> เรียก `defineTable()` ซ้ำเพื่อเพิ่ม index ใหม่ได้ (**Schema Evolution**) ระบบจะ merge schema และเรียก `rebuildIndex()` ให้อัตโนมัติโดยข้อมูลเดิมไม่หาย

### Insert / Read / Update / Delete
```javascript
// Insert
const row = students.insert({ code: '67001', name: 'สมชาย', grade: 'M1', room: '1', score: 85 });
students.insertMany([
  { code: '67002', name: 'สมหญิง', grade: 'M1', room: '1', score: 92 },
  { code: '67003', name: 'กิตติ', grade: 'M1', room: '2', score: 70 }
]);

// Read
const byId = students.findById('1');
const hasId = students.exists('1');                   // true / false
const allRows = students.all({ orderBy: 'score', order: 'desc' });
const byCode = students.findUnique('code', '67002');
const one = students.findOne({ grade: 'M1', room: '1' });
const total = students.count();                       // O(1) จาก _meta.json
const filteredCount = students.count({ grade: 'M1' });

// Query (รองรับ eq, ne, in, gt, gte, lt, lte, contains, startsWith)
const top20 = students.where(
  { score: { gte: 80 } },
  { orderBy: 'score', order: 'desc', offset: 0, limit: 20, select: ['id', 'name', 'score'] }
);

// หรือใช้ Chainable Query Builder (.query()) ที่อ่านง่ายกว่า
const topM1 = students.query()
  .where('score', '>=', 80)
  .whereIn('grade', ['M1', 'M2'])
  .orderBy('score', 'desc')
  .offset(0)
  .limit(20)
  .select(['id', 'name', 'score'])
  .get(); // รองรับ .get() / .all() / .first() / .count() / .update(patch) / .delete()

// Update (รองรับ Optimistic Locking)
students.update('1', { room: '2', score: 95 }, { expectedVersion: byId._v });
students.updateMany([
  { id: '2', patch: { score: 99 } },
  { id: '3', patch: { room: '3' } }
]);
students.updateWhere({ grade: 'M1' }, { status: 'active' });
students.upsert({ id: '4', code: '67004', name: 'มานะ', grade: 'M2', score: 78 });
students.upsertMany([
  { id: '4', code: '67004', name: 'มานะ (แก้)', grade: 'M2', score: 82 },
  { id: '5', code: '67005', name: 'ปิติ', grade: 'M2', score: 75 }
]);

// Delete (Soft Delete / Tombstone) & Truncate
students.delete('4');
students.deleteMany(['2', '3']);
students.deleteWhere({ status: 'inactive' });
students.truncate(); // ล้างข้อมูล + tombstone ทั้งตารางและรีเซ็ต shard_1
```

### Atomic Transaction & Batch Buffer (แนะนำสำหรับงานเขียนหลายรายการ)
```javascript
// แบบ callback (auto-commit และเขียนลง Drive parallel เพียง 1 รอบ)
const res = students.transaction((tx) => {
  tx.insert({ code: '67010', name: 'สมศักดิ์', grade: 'M1', score: 85 })
    .update('1', { score: 98 })
    .delete('3');
});

// หรือควบคุมเองด้วย buffer()
const tx = students.buffer();
tx.insert(rowA).insertMany([rowB, rowC]).update('1', { room: '4' }).delete('5');
console.log(tx.size()); // 5
tx.commit();
```

### Maintenance & Google Sheets Bridge
```javascript
students.healthCheck();     // ตรวจสอบความสอดคล้องของ PK index กับ rowCount
students.compact();         // ล้าง tombstone ที่ถูกลบแล้ว และจัดเรียง shard ใหม่
db.compactAll();            // compact ทุกตารางในฐานข้อมูล
students.rebuildIndex();    // สร้าง _idx_bundle.json ใหม่จากทุก shard

// One-call migration จาก Google Spreadsheet ทั้งไฟล์ (idempotent ด้วย upsertMany + มี dryRun)
const preview = db.migrateFromSpreadsheet('SPREADSHEET_ID', {
  dryRun: true,
  excludeSheets: ['Dashboard', 'Summary'],
  headerRows: { Students: 2 },
  tableNames: { Students: 'students' },
  keepLegacyRow: true
});
Logger.log(JSON.stringify(preview, null, 2)); // ตรวจตาราง/PK/คำเตือนก่อนย้ายจริง

const migrated = db.migrateFromSpreadsheet('SPREADSHEET_ID', {
  excludeSheets: ['Dashboard', 'Summary'],
  headerRows: { Students: 2 },
  tableNames: { Students: 'students' },
  keepLegacyRow: true
});

// เมื่อรันใน Sheet-bound script สามารถละ spreadsheetId และ sheetName ได้ (default เป็น Active Sheet)
db.importFromSheet('students');
db.syncViewToSheet('students');
db.syncAllToSheet(); // sync ทุกตารางลงแท็บชื่อเดียวกับตาราง

// หรือระบุ spreadsheetId / sheetName / filter / options แบบเต็ม
db.importFromSheet('students', 'SPREADSHEET_ID', 'Sheet1', { batchSize: 500 });
db.exportToSheet('students', 'SPREADSHEET_ID', 'Exported', { status: 'active' });
db.syncViewToSheet('students', 'SPREADSHEET_ID', 'ReportView', { status: 'active' }, {
  columns: [
    { key: 'code', label: 'รหัส' },
    { key: 'name', label: 'ชื่อ-สกุล' },
    { key: 'score', label: 'คะแนน' }
  ],
  orderBy: 'score',
  order: 'desc'
});

// สร้างเมนู DriveDB บน Google Sheet (เรียกใน onOpen)
function onOpen() {
  DriveDB.connect().createSheetMenu({
    handlers: {
      migrate: 'drivedbMigrateAll' // ตัวเลือก: เพิ่มปุ่ม Migrate Sheet to DriveDB
    }
  });
}
function drivedbMigrateAll() { DriveDB.connect().migrateFromSpreadsheet(); }
function drivedbSyncAll() { DriveDB.connect().syncAllToSheet(); }
function drivedbShowStatus() { Logger.log(JSON.stringify(DriveDB.connect().status(), null, 2)); }
function drivedbCompactAll() { DriveDB.connect().compactAll(); }

students.getVersion();      // อ่าน version จาก _meta.json (L1/L2 cache)
db.getFolderUrl();          // ลิงก์เปิดโฟลเดอร์ฐานข้อมูลบน Google Drive
db.status();                // สรุปสถานะรวม (driveApiV3Enabled, totalRows, tombstones, tips)
db.clearCache();            // ล้าง L1 RAM cache ใน execution ปัจจุบัน
db.info();                  // ข้อมูล engineVersion, dbId, folderId, folderUrl, driver, tables
```

---

## แนวทางใช้งานให้เร็วที่สุด (Best Practices)

1. **เปิด Advanced Drive Service v3 เสมอ** เพื่อปลดล็อกทั้ง `Drive.Files` และ Parallel `UrlFetchApp.fetchAll()`
2. **ใช้ Batch / Transaction แทนลูปทีละแถว:** `insertMany()`, `updateMany()`, `deleteMany()`, หรือ `transaction()` จะใช้เวลาเพียง **~1.9 วินาที** ต่อรอบ แทนที่จะเป็น `N × ~2s`
3. **ประกาศ `rangeIndexes`** สำหรับฟิลด์ที่ใช้ `orderBy` + `limit` คู่กับ `gt/gte/lt/lte` เพื่อใช้งาน pushdown
4. **ตั้ง `shardSize` ให้เหมาะกับขนาดข้อมูล** (default `1500` แถว/ไฟล์) เพื่อให้อยู่ในโควต้า L2 CacheService ได้ดี
5. **รัน `compact()` เป็นระยะ** (เช่น สัปดาห์ละครั้งผ่าน Time-driven trigger) หากมีการลบข้อมูลบ่อย

---

## ข้อจำกัด & คำแนะนำสำหรับ AI / นักพัฒนา (Important Notes for AI & Developers)

เมื่อให้ AI ช่วยเขียนโค้ดหรือแนะนำผู้ใช้ติดตั้ง DriveDB แบบ **GAS Library** ให้ยึดข้อเท็จจริงเหล่านี้เสมอ:

1. **ไม่สามารถเปิด Drive API v3 อัตโนมัติจากโค้ดได้:**  
   - Google Apps Script ไม่มี API ให้โค้ดหรือ Library สั่งเปิด Advanced Service หรือเด้ง popup ขอเปิด `Drive API v3` ในโปรเจกต์ผู้เรียกได้ (popup "Review Permissions" เป็นเพียงการขอ OAuth scope เท่านั้น)
   - หากผู้ใช้ต้องการโหมดความเร็วสูง + Parallel `UrlFetchApp.fetchAll()` ต้องแนะนำให้ผู้ใช้กดเปิดเอง **1 ครั้ง** ในโปรเจกต์ของตัวเองที่ **Services → `+` → Drive API (`v3`)** (หรือเพิ่มใน `appsscript.json` ถ้าใช้ `clasp`)
   - หากผู้ใช้ไม่ได้เปิด Drive API v3 ระบบจะ **fallback ไปใช้ `DriveApp` ให้อัตโนมัติ** (ไม่ crash, `db.driver === 'drive_app'`)
2. **DriveDB ไม่เขียนลงแถว Google Sheet อัตโนมัติ:**  
   - `insert()` / `update()` / `delete()` เก็บข้อมูลเป็นไฟล์ JSON บน Google Drive เท่านั้น
   - หากผู้ใช้ต้องการแสดงข้อมูลในแท็บ Google Sheet ต้องเรียก `db.exportToSheet()` หรือ `db.syncViewToSheet()` เพิ่มเติม
3. **ตำแหน่งโฟลเดอร์เริ่มต้น (`DriveDB.connect()`):**  
   - ใน **Sheet-bound script**: สร้าง/เปิดโฟลเดอร์ `<ชื่อไฟล์ Sheet> - DB` วางข้างไฟล์ Sheet อัตโนมัติ และเก็บ `folderId` ใน `PropertiesService.getDocumentProperties()` แยกตาม `ss.getId()` (ไม่ชนกันข้ามโปรเจกต์ที่ใช้ Library เดียวกัน)
   - ใน **Standalone script**: สร้าง/เปิดโฟลเดอร์ `DriveDB` ที่ My Drive (root)
   - หากต้องการบังคับสร้างที่ root จาก Sheet-bound script ให้ส่ง `{ atRoot: true }`

---

## Error Codes มาตรฐาน

เข้าถึงได้ผ่าน `DriveDB.ERROR_CODES` หรือ `DriveDB.getErrorCodes()`:

| Code | ความหมาย |
| :--- | :--- |
| `LOCK_TIMEOUT` | รอ `LockService` นานเกิน `lockTimeoutMs` |
| `UNIQUE_VIOLATION` | Primary Key หรือ Unique field ซ้ำ |
| `NOT_FOUND` | ไม่พบ record / sheet |
| `VALIDATION_ERROR` | ขาด required field หรือรูปแบบ record ไม่ถูกต้อง |
| `VERSION_CONFLICT` | `_v` ไม่ตรงกับ `expectedVersion` (Optimistic Lock) |
| `STORAGE_ERROR` | เกิดข้อผิดพลาดในการเข้าถึง Google Drive / SpreadsheetApp |
| `INVALID_ARGUMENT` | ส่ง parameter ไม่ถูกต้อง |

---

## DB Viewer (ดูข้อมูลแบบตาราง)

รองรับทั้งการเปิดดูจาก **GitHub Pages / GitLab Pages** และการ Deploy เป็น **Google Apps Script Web App**:

### 1. Static DB Viewer (`docs/viewer.html`)
- **GitHub Pages:** https://allstartech999.github.io/drivedb-gas/viewer.html
- **GitLab Pages:** https://attane007.gitlab.io/drivedb-gas/viewer.html
- รองรับ 3 โหมด:
  1. **Demo DB** — กดดูหน้าตาตารางตัวอย่างได้ทันที
  2. **เลือกโฟลเดอร์ / ไฟล์จากเครื่อง** (`manifest.json` + `tables/`) — ทำงาน offline 100% ไม่อัปโหลดข้อมูลออกจากเครื่อง
  3. **Google Drive URL / ID** (รองรับพารามิเตอร์ `?folder=<FOLDER_ID>`) — ใช้ Google API Key สำหรับโฟลเดอร์สาธารณะ หรือ OAuth Access Token สำหรับโฟลเดอร์ส่วนตัว
- ฟีเจอร์: ค้นหาทุกคอลัมน์, เรียงลำดับ (Sort), ซ่อน/แสดงคอลัมน์, แบ่งหน้า, แสดง/ซ่อนแถวที่ถูก Soft Delete (`_d: 1`), ดู JSON ของแถวแบบ modal, Export CSV (UTF-8 BOM เปิดภาษาไทยใน Excel ได้) และ Export JSON

### 2. GAS Web App Viewer (`viewer/DriveDBViewer.gs` + `viewer/index.html`)
สำหรับแชร์ลิงก์ดูฐานข้อมูลส่วนตัวโดย **ไม่ติด CORS และไม่ต้องตั้งค่า API Key**:
1. สร้างหรือเปิดโปรเจกต์ Google Apps Script
2. วางไฟล์ `viewer/DriveDBViewer.gs` เป็นไฟล์สคริปต์ และสร้างไฟล์ HTML ชื่อ **`Viewer`** โดยวางเนื้อหาจาก `viewer/index.html`
3. (ตัวเลือก) ตั้งค่า Script Properties ชื่อ `DRIVEDB_DEFAULT_FOLDER_ID` หรือส่ง `?folder=<FOLDER_ID>` ใน URL
4. กด **Deploy → New deployment → Web app** แล้วแชร์ลิงก์ให้ทีมเปิดดูแบบตารางได้ทันที

---

## โครงสร้างโปรเจกต์

```text
drivedb-gas/
├── src/
│   ├── appsscript.json       # เปิด Drive API v3
│   ├── Constants.gs          # Config, Error Codes, pure JS byteLength & clone helpers
│   ├── StorageAdapter.gs     # Drive v3 / DriveApp + UrlFetchApp.fetchAll() parallel write
│   ├── CacheLayer.gs         # L1 RAM + L2 Single-Key / Chunked CacheService
│   ├── IndexEngine.gs        # PK / Unique / Inverted / Range Index + pushdown
│   ├── Table.gs              # CRUD, Sharding, Transaction/Buffer, Compact, Rebuild
│   ├── SheetBridge.gs        # migrateFromSpreadsheet / importFromSheet / exportToSheet / syncViewToSheet
│   ├── DriveDB.gs            # Public Factory API (connect / openById / create)
│   ├── Benchmark.gs          # benchWrite() / benchReadL2() / benchSingleInsert() / benchWriteBreakdown()
│   └── Test.gs               # Smoke test ใน GAS Editor
├── dist/
│   └── DriveDB.gs            # Single-file drop-in bundle
├── docs/
│   ├── index.html            # GitHub/GitLab Pages documentation site
│   └── viewer.html           # Static DriveDB Table Viewer (Demo / Local / Drive API)
├── viewer/
│   ├── DriveDBViewer.gs      # GAS Web App Viewer backend (doGet)
│   └── index.html            # GAS Web App Viewer frontend (ตั้งชื่อไฟล์ HTML ว่า Viewer)
├── test/
│   └── run_tests.mjs         # Unit tests (13 groups × 4 driver configs)
└── build.mjs                 # สคริปต์รวม src/*.gs -> dist/DriveDB.gs
```

## Build & Test

```bash
node build.mjs            # รวม src/*.gs -> dist/DriveDB.gs
node test/run_tests.mjs   # ทดสอบทั้ง DriveApp, Drive v3, array fallback, และ parallel fetchAll
```
