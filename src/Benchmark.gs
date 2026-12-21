/**
 * DriveDB - Performance Benchmark Suite (run inside Google Apps Script editor)
 * Public benchmark entry points (without trailing underscore so they appear
 * in the GAS editor Run/Debug dropdown). Internal helpers end with `_`.
 *
 * Recommended run order:
 *   1. benchWrite()        -> Write / L1 Read / Update / Delete / Compact / Rebuild
 *   2. benchReadL2()       -> Separate execution to measure L2 CacheService hit vs L1 RAM
 *   3. benchSingleInsert()    -> (Optional) Compare single insert() overhead vs insertMany()
 *   4. benchWriteBreakdown()  -> Measure exact ms of Lock, Cache, Properties, Drive media vs appProperties
 *   5. benchCleanup()         -> Trash benchmark folder & clear property
 */
var DRIVEDB_BENCH_PROP_KEY_ = 'DRIVEDB_BENCH_FOLDER_ID';

function benchTime_(label, fn) {
  var t0 = Date.now();
  var result = fn();
  var ms = Date.now() - t0;
  Logger.log('[BENCH] ' + label + ': ' + ms + ' ms');
  return { ms: ms, result: result };
}

function benchBuildRows_(count, prefix) {
  var rows = [];
  for (var i = 1; i <= count; i++) {
    var num = String(i);
    while (num.length < 5) num = '0' + num;
    rows.push({
      code: prefix + num,
      name: 'นักเรียน ' + i,
      grade: 'M' + ((i % 6) + 1),
      room: String((i % 10) + 1),
      score: Math.floor(Math.random() * 101),
      status: i % 5 === 0 ? 'inactive' : 'active'
    });
  }
  return rows;
}

function benchWrite(rowCount) {
  var N = rowCount || 1000;
  var db = create('DriveDB_Bench_' + Date.now());
  var info = db.info();
  PropertiesService.getScriptProperties().setProperty(DRIVEDB_BENCH_PROP_KEY_, info.folderId);

  Logger.log('=== DriveDB Write & L1 Benchmark ===');
  Logger.log('Engine: v' + info.engineVersion + ' | Driver: ' + info.driver + ' | Rows: ' + N);
  Logger.log('Folder ID: ' + info.folderId);

  db.defineTable('students', {
    primaryKey: 'id',
    autoId: 'seq',
    unique: ['code'],
    indexes: ['grade', 'room', 'status'],
    rangeIndexes: ['score'],
    shardSize: 1500,
    required: ['name']
  });

  var table = db.table('students');
  var rows = benchBuildRows_(N, 'S');
  var midId = String(Math.floor(N / 2));
  var midCode = rows[Math.floor(N / 2) - 1].code;

  var summary = {
    driver: info.driver,
    rows: N,
    timingsMs: {}
  };

  summary.timingsMs.insertMany = benchTime_('insertMany(' + N + ')', function () {
    return table.insertMany(rows);
  }).ms;

  summary.timingsMs.findByIdL1 = benchTime_('findById(' + midId + ') [L1 warm]', function () {
    return table.findById(midId);
  }).ms;

  summary.timingsMs.findUniqueL1 = benchTime_('findUnique(code=' + midCode + ') [L1 warm]', function () {
    return table.findUnique('code', midCode);
  }).ms;

  summary.timingsMs.whereIndexL1 = benchTime_('where(grade=M1, status=active) [L1 warm]', function () {
    return table.where({ grade: 'M1', status: 'active' });
  }).ms;

  summary.timingsMs.whereRangeL1 = benchTime_('where(score>=80, order desc, limit 20) [L1 warm]', function () {
    return table.where({ score: { gte: 80 } }, { orderBy: 'score', order: 'desc', limit: 20 });
  }).ms;

  summary.timingsMs.update1 = benchTime_('update(1 row)', function () {
    return table.update(midId, { score: 99 });
  }).ms;

  summary.timingsMs.updateMany50 = benchTime_('updateMany(50 rows)', function () {
    var batch = [];
    for (var u = 1; u <= 50; u++) {
      batch.push({ id: String(u), patch: { score: 88 } });
    }
    return table.updateMany(batch);
  }).ms;

  summary.timingsMs.delete1 = benchTime_('delete(1 row)', function () {
    return table.delete(String(N));
  }).ms;

  summary.timingsMs.deleteMany50 = benchTime_('deleteMany(50 rows)', function () {
    var ids = [];
    for (var d = N - 50; d < N; d++) {
      ids.push(String(d));
    }
    return table.deleteMany(ids);
  }).ms;

  summary.timingsMs.transactionMixed = benchTime_('transaction(10 ins + 10 upd + 5 del)', function () {
    return table.transaction(function (tx) {
      for (var ti = 1; ti <= 10; ti++) {
        tx.insert({ code: 'TX' + ti, name: 'TX ' + ti, grade: 'M1', room: '1', score: 70 + ti, status: 'active' });
      }
      for (var tu = 1; tu <= 10; tu++) {
        tx.update(String(tu), { score: 90 });
      }
      for (var td = 51; td <= 55; td++) {
        tx.delete(String(td));
      }
    });
  }).ms;

  summary.timingsMs.compact = benchTime_('compact()', function () {
    return table.compact();
  }).ms;

  summary.timingsMs.rebuildIndex = benchTime_('rebuildIndex()', function () {
    return table.rebuildIndex();
  }).ms;

  var health = benchTime_('healthCheck()', function () {
    return table.healthCheck();
  });
  summary.timingsMs.healthCheck = health.ms;
  summary.healthOk = health.result && health.result.ok;

  Logger.log('=== Summary ===\n' + JSON.stringify(summary, null, 2));
  return summary;
}

function benchReadL2() {
  var folderId = PropertiesService.getScriptProperties().getProperty(DRIVEDB_BENCH_PROP_KEY_);
  if (!folderId) {
    throw new Error('No benchmark DB found. Run benchWrite() first.');
  }

  var db = openById(folderId);
  var info = db.info();
  var table = db.table('students');

  Logger.log('=== DriveDB L2 CacheService Read Benchmark ===');
  Logger.log('Driver: ' + info.driver + ' | Folder ID: ' + info.folderId);

  var r1 = benchTime_('findById("1") [New exec -> L2/Cold]', function () {
    return table.findById('1');
  });
  var r2 = benchTime_('findById("1") [Same exec -> L1 warm]', function () {
    return table.findById('1');
  });
  var r3 = benchTime_('where(score>=80, limit 20) [New exec -> L2/Cold]', function () {
    return table.where({ score: { gte: 80 } }, { orderBy: 'score', order: 'desc', limit: 20 });
  });
  var r4 = benchTime_('where(score>=80, limit 20) [Same exec -> L1 warm]', function () {
    return table.where({ score: { gte: 80 } }, { orderBy: 'score', order: 'desc', limit: 20 });
  });

  var summary = {
    driver: info.driver,
    findByIdL2Ms: r1.ms,
    findByIdL1Ms: r2.ms,
    whereRangeL2Ms: r3.ms,
    whereRangeL1Ms: r4.ms,
    foundId1: !!r1.result,
    rangeCount: r3.result.length
  };
  Logger.log('=== Summary ===\n' + JSON.stringify(summary, null, 2));
  return summary;
}

function benchSingleInsert(count) {
  var N = count || 25;
  var db = create('DriveDB_BenchSingle_' + Date.now());
  var info = db.info();

  Logger.log('=== DriveDB Single insert() Benchmark ===');
  Logger.log('Driver: ' + info.driver + ' | Count: ' + N + ' | Folder ID: ' + info.folderId);

  db.defineTable('single_test', {
    primaryKey: 'id',
    autoId: 'seq',
    unique: ['code'],
    indexes: ['grade', 'status'],
    rangeIndexes: ['score'],
    required: ['name']
  });

  var table = db.table('single_test');
  var rows = benchBuildRows_(N, 'X');
  var total = benchTime_('insert() x ' + N + ' (one-by-one)', function () {
    for (var i = 0; i < rows.length; i++) {
      table.insert(rows[i]);
    }
  }).ms;

  var avg = Math.round(total / N);
  Logger.log('[BENCH] Average per insert(): ' + avg + ' ms');

  // Auto-trash temp single-insert DB
  try {
    DriveDBInternal_.Storage.trashFile(info.folderId);
    Logger.log('Cleaned up temp folder: ' + info.folderId);
  } catch (e) {
    Logger.log('Manual cleanup needed for folder: ' + info.folderId + ' (' + e.message + ')');
  }

  return { driver: info.driver, count: N, totalMs: total, avgMs: avg };
}

function benchWriteBreakdown(iterations) {
  var N = iterations || 5;
  var summary = {
    iterations: N,
    driver: DriveDBInternal_.Storage.getDriverName(),
    avgMs: {},
    samplesMs: {}
  };

  function runAvg_(label, fn) {
    var samples = [];
    var total = 0;
    for (var i = 0; i < N; i++) {
      var t0 = Date.now();
      fn(i);
      var ms = Date.now() - t0;
      samples.push(ms);
      total += ms;
    }
    var avg = Math.round(total / N);
    summary.avgMs[label] = avg;
    summary.samplesMs[label] = samples;
    Logger.log('[BENCH] ' + label + ' avg: ' + avg + ' ms (samples: ' + samples.join(', ') + ')');
    return avg;
  }

  Logger.log('=== DriveDB Write Overhead Breakdown (' + N + ' runs each) ===');
  Logger.log('Driver: ' + summary.driver);

  // 1. LockService overhead
  if (typeof LockService !== 'undefined' && LockService.getScriptLock) {
    runAvg_('lock_try_release', function () {
      var lock = LockService.getScriptLock();
      if (lock.tryLock(5000)) {
        lock.releaseLock();
      }
    });
  } else {
    Logger.log('[BENCH] LockService not available.');
  }

  // 2. CacheService overhead (putAll + getAll)
  var cacheKey = 'ddb_bench_breakdown_' + Date.now();
  var smallPayload = JSON.stringify({
    v: 1,
    rowCount: 1000,
    tombstones: 12,
    updatedAt: new Date().toISOString(),
    note: 'sample-meta-payload-for-drivedb-latency-breakdown'
  });
  if (typeof CacheService !== 'undefined' && CacheService.getScriptCache) {
    var cache = CacheService.getScriptCache();
    runAvg_('cache_putAll', function (i) {
      var m = {};
      m[cacheKey] = smallPayload + i;
      cache.putAll(m, 300);
    });
    runAvg_('cache_getAll', function () {
      cache.getAll([cacheKey]);
    });
    try {
      cache.remove(cacheKey);
    } catch (e) {
      // ignore cleanup error
    }
  } else {
    Logger.log('[BENCH] CacheService not available.');
  }

  // 3. PropertiesService overhead (Mini-WAL candidate)
  var propKey = 'DRIVEDB_BENCH_BREAKDOWN_PROP';
  if (typeof PropertiesService !== 'undefined' && PropertiesService.getScriptProperties) {
    var props = PropertiesService.getScriptProperties();
    runAvg_('props_set', function (i) {
      props.setProperty(propKey, smallPayload + i);
    });
    runAvg_('props_get', function () {
      props.getProperty(propKey);
    });
    try {
      props.deleteProperty(propKey);
    } catch (e2) {
      // ignore cleanup error
    }
  } else {
    Logger.log('[BENCH] PropertiesService not available.');
  }

  // 4. Google Drive REST v3: media upload vs metadata appProperties PATCH
  var canHttp =
    summary.driver === 'drive_v3' &&
    typeof UrlFetchApp !== 'undefined' &&
    UrlFetchApp &&
    typeof UrlFetchApp.fetch === 'function' &&
    typeof UrlFetchApp.fetchAll === 'function' &&
    typeof ScriptApp !== 'undefined' &&
    ScriptApp &&
    typeof ScriptApp.getOAuthToken === 'function';

  if (canHttp) {
    var f1 = DriveDBInternal_.Storage.createJsonFile(
      'ddb_bench_tmp_1_' + Date.now() + '.json',
      null,
      { init: true }
    );
    var f2 = DriveDBInternal_.Storage.createJsonFile(
      'ddb_bench_tmp_2_' + Date.now() + '.json',
      null,
      { init: true }
    );
    var token = ScriptApp.getOAuthToken();
    var authHeader = { Authorization: 'Bearer ' + token };

    function makeMediaPatchReq_(fileId, body) {
      return {
        url:
          'https://www.googleapis.com/upload/drive/v3/files/' +
          encodeURIComponent(fileId) +
          '?uploadType=media&fields=id',
        method: 'patch',
        contentType: 'application/json; charset=UTF-8',
        headers: authHeader,
        payload: body,
        muteHttpExceptions: true
      };
    }

    function makeMetaPatchReq_(fileId, versionNo) {
      return {
        url:
          'https://www.googleapis.com/drive/v3/files/' +
          encodeURIComponent(fileId) +
          '?fields=id,appProperties',
        method: 'patch',
        contentType: 'application/json; charset=UTF-8',
        headers: authHeader,
        payload: JSON.stringify({
          appProperties: {
            v: String(versionNo),
            rc: '1000',
            tb: '12',
            ts: String(Date.now())
          }
        }),
        muteHttpExceptions: true
      };
    }

    try {
      runAvg_('drive_patch_media_1file', function (i) {
        UrlFetchApp.fetch(
          'https://www.googleapis.com/upload/drive/v3/files/' +
            encodeURIComponent(f1.id) +
            '?uploadType=media&fields=id',
          {
            method: 'patch',
            contentType: 'application/json; charset=UTF-8',
            headers: authHeader,
            payload: smallPayload + i,
            muteHttpExceptions: true
          }
        );
      });

      runAvg_('drive_patch_appProperties_1file', function (i) {
        UrlFetchApp.fetch(
          'https://www.googleapis.com/drive/v3/files/' +
            encodeURIComponent(f2.id) +
            '?fields=id,appProperties',
          {
            method: 'patch',
            contentType: 'application/json; charset=UTF-8',
            headers: authHeader,
            payload: JSON.stringify({
              appProperties: {
                v: String(i + 1),
                rc: '1000',
                tb: '12',
                ts: String(Date.now())
              }
            }),
            muteHttpExceptions: true
          }
        );
      });

      runAvg_('drive_1phase_parallel_2media', function (i) {
        UrlFetchApp.fetchAll([
          makeMediaPatchReq_(f1.id, smallPayload + i),
          makeMediaPatchReq_(f2.id, smallPayload + i)
        ]);
      });

      runAvg_('drive_2phase_media_then_media', function (i) {
        UrlFetchApp.fetchAll([makeMediaPatchReq_(f1.id, smallPayload + i)]);
        UrlFetchApp.fetchAll([makeMediaPatchReq_(f2.id, smallPayload + i)]);
      });

      runAvg_('drive_2phase_media_then_appProps', function (i) {
        UrlFetchApp.fetchAll([makeMediaPatchReq_(f1.id, smallPayload + i)]);
        UrlFetchApp.fetchAll([makeMetaPatchReq_(f2.id, i + 1)]);
      });
    } finally {
      try {
        DriveDBInternal_.Storage.trashFile(f1.id);
      } catch (ce1) {
        Logger.log('Manual cleanup needed for temp file: ' + f1.id);
      }
      try {
        DriveDBInternal_.Storage.trashFile(f2.id);
      } catch (ce2) {
        Logger.log('Manual cleanup needed for temp file: ' + f2.id);
      }
    }
  } else {
    Logger.log('[BENCH] Drive REST v3 HTTP tests skipped (enable Drive API v3 to run).');
  }

  Logger.log('=== Summary ===\n' + JSON.stringify(summary, null, 2));
  return summary;
}

function benchCleanup() {
  var props = PropertiesService.getScriptProperties();
  var folderId = props.getProperty(DRIVEDB_BENCH_PROP_KEY_);
  if (!folderId) {
    Logger.log('No benchmark folder ID stored.');
    return { cleaned: false };
  }

  try {
    DriveDBInternal_.Storage.trashFile(folderId);
    props.deleteProperty(DRIVEDB_BENCH_PROP_KEY_);
    Logger.log('Trashed benchmark folder: ' + folderId);
    return { cleaned: true, folderId: folderId };
  } catch (e) {
    Logger.log('Failed to trash folder ' + folderId + ': ' + e.message);
    return { cleaned: false, folderId: folderId, error: e.message };
  }
}
