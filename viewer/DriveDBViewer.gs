/**
 * DriveDB Web App Viewer (Zero-CORS, Native Google Auth)
 *
 * วิธีติดตั้ง (ใช้คู่กับไฟล์ index.html ในโฟลเดอร์นี้):
 *   1. สร้างโปรเจกต์ Google Apps Script หรือเปิดโปรเจกต์ที่ใช้ DriveDB อยู่แล้ว
 *   2. วางไฟล์นี้เป็น DriveDBViewer.gs และสร้าง HTML file ชื่อ `Viewer` (วางเนื้อหาจาก viewer/index.html)
 *   3. (ตัวเลือก) ตั้งค่า Script Properties ชื่อ `DRIVEDB_DEFAULT_FOLDER_ID` เป็น Folder ID ของฐานข้อมูล
 *      หรือเปิดลิงก์แบบส่งพารามิเตอร์ ?folder=<FOLDER_ID> ได้เลย
 *   4. กด Deploy -> New deployment -> Web app -> Deploy
 *      - Execute as: Me (ถ้าต้องการแชร์ให้คนที่มีลิงก์ดูได้ตามสิทธิ์ของคุณ)
 *      - หรือ Execute as: User accessing the web app (เคารพสิทธิ์บัญชี Google ของคนเปิด)
 */

function doGet(e) {
  var folderId = '';
  if (e && e.parameter) {
    folderId = e.parameter.folder || e.parameter.folderId || '';
  }
  if (!folderId) {
    try {
      folderId =
        PropertiesService.getDocumentProperties().getProperty('DRIVEDB_DEFAULT_FOLDER_ID') ||
        PropertiesService.getScriptProperties().getProperty('DRIVEDB_DEFAULT_FOLDER_ID') ||
        '';
    } catch (err) {
      folderId = '';
    }
  }

  var template = HtmlService.createTemplateFromFile('Viewer');
  template.initialFolderId = folderId;
  return template
    .evaluate()
    .setTitle('DriveDB Viewer')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * โหลดข้อมูล manifest + tables + rows ทั้งหมดจาก Google Drive folder ID
 * @param {string} rawFolderInput - Folder URL หรือ Folder ID
 * @returns {Object}
 */
function drivedbViewerLoadFolder(rawFolderInput) {
  var folderId = drivedbViewerExtractFolderId_(rawFolderInput);
  if (!folderId) {
    throw new Error('กรุณาระบุ Folder ID หรือลิงก์โฟลเดอร์ Google Drive');
  }

  var folder = DriveApp.getFolderById(folderId);
  var manifestIt = folder.getFilesByName('manifest.json');
  if (!manifestIt.hasNext()) {
    throw new Error('ไม่พบไฟล์ manifest.json ในโฟลเดอร์ "' + folder.getName() + '"');
  }

  var manifest = JSON.parse(manifestIt.next().getBlob().getDataAsString());
  var tables = {};
  var tableNames = Object.keys(manifest.tables || {});

  for (var i = 0; i < tableNames.length; i++) {
    var name = tableNames[i];
    var tInfo = manifest.tables[name] || {};
    var meta = {};
    if (tInfo.metaFileId) {
      if (typeof Drive !== 'undefined' && Drive && Drive.Files && typeof Drive.Files.get === 'function') {
        try {
          var metaRes = Drive.Files.get(tInfo.metaFileId, { fields: 'appProperties' });
          var ap = metaRes && metaRes.appProperties;
          if (ap && ap.mn) {
            var count = parseInt(ap.mn, 10);
            var joined = '';
            var ok = count >= 1;
            for (var mp = 0; ok && mp < count; mp++) {
              if (ap['m' + mp] === undefined || ap['m' + mp] === null) {
                ok = false;
              } else {
                joined += ap['m' + mp];
              }
            }
            if (ok) {
              meta = JSON.parse(ap.me === '1' ? decodeURIComponent(joined) : joined);
            }
          }
        } catch (metaErr) {
          meta = {};
        }
      }
      if (!meta || !meta.shards) {
        meta = JSON.parse(DriveApp.getFileById(tInfo.metaFileId).getBlob().getDataAsString());
      }
    }

    var shardKeys = Object.keys(meta.shards || {}).sort(function (a, b) {
      return Number(a) - Number(b);
    });

    var allRows = [];
    for (var s = 0; s < shardKeys.length; s++) {
      var shardFileId = meta.shards[shardKeys[s]];
      var rawText = DriveApp.getFileById(shardFileId).getBlob().getDataAsString();
      var parsed = JSON.parse(rawText);
      var rows = drivedbViewerUnwrapShard_(parsed);
      for (var r = 0; r < rows.length; r++) {
        if (rows[r] && typeof rows[r] === 'object') {
          allRows.push(rows[r]);
        }
      }
    }

    tables[name] = {
      name: name,
      schema: tInfo.schema || {},
      meta: meta,
      allRows: allRows,
      shardCount: shardKeys.length
    };
  }

  return {
    folderName: folder.getName(),
    dbInfo: {
      dbId: manifest.dbId || folderId.slice(0, 8),
      engineVersion: manifest.engineVersion || '-',
      updatedAt: manifest.updatedAt || '-',
      folderId: folderId
    },
    tables: tables
  };
}

function drivedbViewerUnwrapShard_(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || !Array.isArray(raw.rows)) return [];
  if (raw._s === 2 && Array.isArray(raw._h)) {
    var headers = raw._h;
    var src = raw.rows;
    var out = new Array(src.length);
    for (var i = 0; i < src.length; i++) {
      var tuple = src[i];
      if (!Array.isArray(tuple)) {
        out[i] = tuple;
        continue;
      }
      var h = headers[tuple[0]] || [];
      var obj = {};
      for (var j = 0; j < h.length; j++) {
        obj[h[j]] = tuple[j + 1];
      }
      out[i] = obj;
    }
    return out;
  }
  return raw.rows;
}

function drivedbViewerExtractFolderId_(raw) {
  if (!raw) return '';
  var s = String(raw).trim();
  var m1 = s.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (m1) return m1[1];
  var m2 = s.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m2) return m2[1];
  return s.replace(/[^a-zA-Z0-9_-]/g, '');
}
