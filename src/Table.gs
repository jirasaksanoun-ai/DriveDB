/**
 * DriveDB - Table Engine
 * Handles sharding, CRUD, Query Planner, LockService, soft delete (tombstone),
 * compact(), rebuildIndex(), healthCheck(), and Schema evolution.
 */
var DriveDBInternal_ = DriveDBInternal_ || {};

DriveDBInternal_.createTable = function (dbContext, tableName) {
  var Storage = DriveDBInternal_.Storage;
  var Idx = DriveDBInternal_.IndexEngine;
  var ERR = DriveDBInternal_.ERROR_CODES;
  var cache = dbContext.cache;
  var lockTimeout = dbContext.options.lockTimeoutMs || DriveDBInternal_.DEFAULT_LOCK_TIMEOUT_MS;
  var lockMode = dbContext.options.locking === 'none' ? 'none' : 'script';

  function withLock_(fn) {
    if (lockMode === 'none') {
      return fn();
    }
    var hasLockService = typeof LockService !== 'undefined' && LockService.getScriptLock;
    if (!hasLockService) {
      return fn();
    }
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(lockTimeout)) {
      throw DriveDBInternal_.makeError(
        ERR.LOCK_TIMEOUT,
        'Could not acquire lock for table "' + tableName + '" within ' + lockTimeout + 'ms'
      );
    }
    try {
      return fn();
    } finally {
      lock.releaseLock();
    }
  }

  function getTableInfo_() {
    var manifest = dbContext.getManifest();
    var info = manifest.tables[tableName];
    if (!info) {
      dbContext.defineTable(tableName, {});
      manifest = dbContext.getManifest();
      info = manifest.tables[tableName];
    }
    return info;
  }

  function metaCacheKey_() {
    return 't:' + tableName + ':meta';
  }

  function loadMeta_(forceFresh, readOnly) {
    var info = getTableInfo_();
    if (!forceFresh) {
      var cached = readOnly ? cache.getRef(metaCacheKey_()) : cache.get(metaCacheKey_());
      if (cached) return cached;
    }
    var meta = Storage.readMetaFast(info.metaFileId);
    cache.set(metaCacheKey_(), meta, undefined, undefined, !!readOnly);
    return meta;
  }

  /**
   * Load table meta inside LockService for write paths:
   * evicts stale L1 RAM so we always pick up the latest version written by another
   * execution via L2 CacheService (~25ms), falling back to Drive GET only on L2 miss.
   */
  function loadMetaForWrite_() {
    cache.evictRam(metaCacheKey_());
    return loadMeta_(false, false);
  }

  function prepareMetaWrite_(meta) {
    var info = getTableInfo_();
    meta.updatedAt = DriveDBInternal_.nowIso();
    var text = JSON.stringify(meta);
    return {
      job: { fileId: info.metaFileId, serializedText: text },
      cacheKey: metaCacheKey_(),
      value: meta,
      text: text,
      isCommitPointer: true
    };
  }

  /**
   * Lightweight Two-Phase Commit (2PC):
   *  Phase 1: write all shard and index files concurrently via writeJsonFilesBatch().
   *  Phase 2: only after Phase 1 succeeds, commit _meta.json as the final pointer.
   *  Cache is updated only after both phases succeed so uncommitted state is never exposed.
   */
  function flushWriteBatch_(pending) {
    var dataJobs = [];
    var dataEntries = [];
    var metaEntries = [];
    for (var i = 0; i < pending.length; i++) {
      var item = pending[i];
      if (!item) continue;
      if (item.isCommitPointer) {
        metaEntries.push(item);
      } else {
        dataJobs.push(item.job);
        dataEntries.push(item);
      }
    }
    if (dataJobs.length === 0 && metaEntries.length === 0) return;

    if (dataJobs.length > 0) {
      Storage.writeJsonFilesBatch(dataJobs);
    }
    if (metaEntries.length > 0) {
      if (metaEntries.length === 1) {
        var singleMeta = metaEntries[0];
        Storage.writeMetaFast(singleMeta.job.fileId, singleMeta.value, singleMeta.text);
      } else {
        for (var m = 0; m < metaEntries.length; m++) {
          var meItem = metaEntries[m];
          Storage.writeMetaFast(meItem.job.fileId, meItem.value, meItem.text);
        }
      }
    }

    var cacheEntries = [];
    for (var c = 0; c < dataEntries.length; c++) {
      var e = dataEntries[c];
      cacheEntries.push({ key: e.cacheKey, value: e.value, text: e.text, skipL1Clone: true });
    }
    for (var mc = 0; mc < metaEntries.length; mc++) {
      var me = metaEntries[mc];
      cacheEntries.push({ key: me.cacheKey, value: me.value, text: me.text, skipL1Clone: true });
    }
    if (cacheEntries.length > 0) {
      if (typeof cache.setMany === 'function') {
        cache.setMany(cacheEntries);
      } else {
        for (var ce = 0; ce < cacheEntries.length; ce++) {
          var entry = cacheEntries[ce];
          cache.set(entry.key, entry.value, undefined, entry.text, true);
        }
      }
    }
  }

  function getIndexVersion_(meta, fileKey) {
    if (meta.indexVersions && meta.indexVersions[fileKey] !== undefined) {
      return meta.indexVersions[fileKey];
    }
    return meta.version || 1;
  }

  function idxCacheKey_(meta, fileKey) {
    return 't:' + tableName + ':' + fileKey;
  }

  function shardCacheKey_(shardNo) {
    return 't:' + tableName + ':s' + shardNo;
  }

  function unwrapEnvelope_(env, expectedVersion) {
    if (env && typeof env === 'object' && env._v === expectedVersion && Object.prototype.hasOwnProperty.call(env, '_d')) {
      return env._d;
    }
    return undefined;
  }

  function prefetchHotL2_() {
    if (cache.hasRam(metaCacheKey_())) return;
    cache.prefetch([metaCacheKey_(), 't:' + tableName + ':bundle', shardCacheKey_(1)]);
  }

  function ensureBundleShape_(bundle, schema) {
    var b = bundle && typeof bundle === 'object' ? bundle : {};
    if (!b.pk || typeof b.pk !== 'object') b.pk = {};
    if (!b.unique || typeof b.unique !== 'object') b.unique = {};
    if (!b.inverted || typeof b.inverted !== 'object') b.inverted = {};
    if (!b.range || typeof b.range !== 'object') b.range = {};
    if (schema) {
      for (var u = 0; u < schema.unique.length; u++) {
        var uf = schema.unique[u];
        if (!b.unique[uf]) b.unique[uf] = {};
      }
      for (var ix = 0; ix < schema.indexes.length; ix++) {
        var f = schema.indexes[ix];
        if (!b.inverted[f]) b.inverted[f] = {};
      }
      for (var rg = 0; rg < schema.rangeIndexes.length; rg++) {
        var rf = schema.rangeIndexes[rg];
        if (!Array.isArray(b.range[rf])) b.range[rf] = [];
      }
    }
    return b;
  }

  function loadBundle_(meta, schema, forceFresh, readOnly) {
    var info = getTableInfo_();
    var fileId = meta.indexFiles.bundle;
    if (!fileId) {
      // Auto-migrate legacy per-field index files (if any) into a single bundle file
      var migrated = ensureBundleShape_({}, schema);
      if (meta.indexFiles.pk) {
        migrated.pk = Storage.readJsonFile(meta.indexFiles.pk) || {};
      }
      if (schema) {
        for (var u = 0; u < schema.unique.length; u++) {
          var uf = schema.unique[u];
          var uk = 'u_' + uf;
          if (meta.indexFiles[uk]) migrated.unique[uf] = Storage.readJsonFile(meta.indexFiles[uk]) || {};
        }
        for (var ix = 0; ix < schema.indexes.length; ix++) {
          var f = schema.indexes[ix];
          var ik = 'i_' + f;
          if (meta.indexFiles[ik]) migrated.inverted[f] = Storage.readJsonFile(meta.indexFiles[ik]) || {};
        }
        for (var rg = 0; rg < schema.rangeIndexes.length; rg++) {
          var rf = schema.rangeIndexes[rg];
          var rk = 'r_' + rf;
          if (meta.indexFiles[rk]) migrated.range[rf] = Storage.readJsonFile(meta.indexFiles[rk]) || [];
        }
      }
      var fNew = Storage.createJsonFile('_idx_bundle.json', info.folderId, migrated);
      meta.indexFiles.bundle = fNew.id;
      if (!meta.indexVersions) meta.indexVersions = {};
      meta.indexVersions.bundle = 1;
      saveMeta_(meta);
      cache.set(idxCacheKey_(meta, 'bundle'), { _v: 1, _d: migrated });
      return migrated;
    }
    var expectedVer = getIndexVersion_(meta, 'bundle');
    if (!forceFresh) {
      var cached = readOnly
        ? cache.getRef(idxCacheKey_(meta, 'bundle'))
        : cache.get(idxCacheKey_(meta, 'bundle'));
      var unwrapped = unwrapEnvelope_(cached, expectedVer);
      if (unwrapped !== undefined) return readOnly ? unwrapped : ensureBundleShape_(unwrapped, schema);
    }
    var data = ensureBundleShape_(Storage.readJsonFile(fileId), schema);
    cache.set(idxCacheKey_(meta, 'bundle'), { _v: expectedVer, _d: data }, undefined, undefined, !!readOnly);
    return data;
  }

  function saveMeta_(meta) {
    flushWriteBatch_([prepareMetaWrite_(meta)]);
  }

  function prepareBundleWrite_(meta, bundle) {
    var info = getTableInfo_();
    if (!meta.indexVersions) meta.indexVersions = {};
    var nextVer = getIndexVersion_(meta, 'bundle') + 1;
    meta.indexVersions.bundle = nextVer;
    var text = JSON.stringify(bundle);
    var envObj = { _v: nextVer, _d: bundle };
    var envText = '{"_v":' + nextVer + ',"_d":' + text + '}';
    if (!meta.indexFiles.bundle) {
      var fNew = Storage.createJsonFile('_idx_bundle.json', info.folderId, bundle, text);
      meta.indexFiles.bundle = fNew.id;
      cache.set(idxCacheKey_(meta, 'bundle'), envObj, undefined, envText, true);
      return null;
    }
    return {
      job: { fileId: meta.indexFiles.bundle, serializedText: text },
      cacheKey: idxCacheKey_(meta, 'bundle'),
      value: envObj,
      text: envText
    };
  }

  function loadIndex_(meta, fileKey, fileName, defaultVal, forceFresh) {
    var info = getTableInfo_();
    var schema = getSchema_(info);
    var bundle = loadBundle_(meta, schema, forceFresh);
    if (fileKey === 'pk') return bundle.pk;
    if (fileKey.indexOf('u_') === 0) return bundle.unique[fileKey.slice(2)] || defaultVal;
    if (fileKey.indexOf('i_') === 0) return bundle.inverted[fileKey.slice(2)] || defaultVal;
    if (fileKey.indexOf('r_') === 0) return bundle.range[fileKey.slice(2)] || defaultVal;
    return defaultVal;
  }

  /**
   * Encode rows into compact, 100% lossless multi-header tuple format (_s: 2).
   * Preserves exact distinction between absent/undefined keys and explicit null values,
   * with zero sentinel collisions and ~35-50% smaller JSON payloads.
   * @param {Object[]} rows
   * @returns {string} JSON string of {"_s":2,"_h":[[...]],"rows":[[hIdx,...]]}
   */
  function encodeShardTupleText_(rows) {
    var headers = [];
    var headerMap = Object.create(null);
    var encodedRows = new Array(rows.length);
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!row || typeof row !== 'object') {
        encodedRows[i] = row;
        continue;
      }
      var keys = Object.keys(row);
      var definedKeys = [];
      var vals = [];
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        var v = row[key];
        if (v !== undefined) {
          definedKeys.push(key);
          vals.push(v);
        }
      }
      var sig = definedKeys.join('\x00');
      var hIdx = headerMap[sig];
      if (hIdx === undefined) {
        hIdx = headers.length;
        headerMap[sig] = hIdx;
        headers.push(definedKeys);
      }
      var tuple = new Array(vals.length + 1);
      tuple[0] = hIdx;
      for (var j = 0; j < vals.length; j++) {
        tuple[j + 1] = vals[j];
      }
      encodedRows[i] = tuple;
    }
    return JSON.stringify({ _s: 2, _h: headers, rows: encodedRows });
  }

  /**
   * Decode any shard format into plain row objects:
   *  - Legacy top-level array: [rowObj, ...]
   *  - v1-v4 object wrapper:   { _s: 1, rows: [rowObj, ...] }
   *  - v5 tuple format:        { _s: 2, _h: [[k1,...]], rows: [[hIdx, v1, ...]] }
   */
  function unwrapShard_(raw) {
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

  function loadShard_(meta, shardNo, forceFresh, readOnly) {
    var shardKey = String(shardNo);
    var fileId = meta.shards[shardKey];
    if (!fileId) {
      return [];
    }
    var expectedVer = meta.shardVersions[shardKey] || 1;
    var cKey = shardCacheKey_(shardNo);
    if (!forceFresh) {
      var cached = readOnly ? cache.getRef(cKey) : cache.get(cKey);
      var unwrapped = unwrapEnvelope_(cached, expectedVer);
      if (unwrapped !== undefined) {
        if (Array.isArray(unwrapped)) return unwrapped;
        var decoded = unwrapShard_(unwrapped);
        if (readOnly && cached && typeof cached === 'object') {
          // Decode tuple envelope once in L1 RAM so subsequent L1 reads stay 0 ms
          cached._d = decoded;
        }
        return decoded;
      }
    }
    var rows = unwrapShard_(Storage.readJsonFile(fileId));
    cache.set(cKey, { _v: expectedVer, _d: rows }, undefined, undefined, !!readOnly);
    return rows;
  }

  function prefetchShards_(meta, shardNos, forceFresh, readOnly) {
    var missing = [];
    var missingIds = [];
    var seen = {};
    for (var i = 0; i < shardNos.length; i++) {
      var shardNo = Number(shardNos[i]);
      var shardKey = String(shardNo);
      if (seen[shardKey]) continue;
      seen[shardKey] = true;
      var fileId = meta.shards[shardKey];
      if (!fileId) continue;
      var expectedVer = meta.shardVersions[shardKey] || 1;
      var cKey = shardCacheKey_(shardNo);
      if (!forceFresh && unwrapEnvelope_(cache.getRef(cKey), expectedVer) !== undefined) continue;
      missing.push({ fileId: fileId, cKey: cKey, expectedVer: expectedVer });
      missingIds.push(fileId);
    }
    if (missing.length <= 1) return false;
    var fetched = Storage.readJsonFilesBatch(missingIds);
    var allLoaded = true;
    for (var m = 0; m < missing.length; m++) {
      var item = missing[m];
      if (Object.prototype.hasOwnProperty.call(fetched, item.fileId)) {
        var rows = unwrapShard_(fetched[item.fileId]);
        cache.set(item.cKey, { _v: item.expectedVer, _d: rows }, undefined, undefined, !!readOnly);
      } else {
        allLoaded = false;
      }
    }
    return allLoaded;
  }

  function prepareShardWrite_(meta, shardNo, rows) {
    var info = getTableInfo_();
    var shardKey = String(shardNo);
    // Encode Drive payload as compact lossless tuple JSON (_s: 2), wrapped in an object
    // so GAS Drive v3 alt=media never throws Response Code: 200 on top-level arrays.
    var payloadText = encodeShardTupleText_(rows);
    var nextVer = meta.shards[shardKey] ? (meta.shardVersions[shardKey] || 0) + 1 : 1;
    var envText = '{"_v":' + nextVer + ',"_d":' + payloadText + '}';
    if (!meta.shards[shardKey]) {
      var created = Storage.createJsonFile('shard_' + shardNo + '.json', info.folderId, null, payloadText);
      meta.shards[shardKey] = created.id;
      meta.shardVersions[shardKey] = 1;
      cache.set(shardCacheKey_(shardNo), { _v: 1, _d: rows }, undefined, envText, true);
      return null;
    }
    meta.shardVersions[shardKey] = nextVer;
    return {
      job: { fileId: meta.shards[shardKey], serializedText: payloadText },
      cacheKey: shardCacheKey_(shardNo),
      value: { _v: nextVer, _d: rows },
      text: envText
    };
  }

  function getSchema_(info) {
    var s = info.schema || {};
    return {
      primaryKey: s.primaryKey || 'id',
      autoId: s.autoId || 'uuid',
      unique: s.unique || [],
      indexes: s.indexes || [],
      rangeIndexes: s.rangeIndexes || [],
      shardSize: s.shardSize || DriveDBInternal_.DEFAULT_SHARD_SIZE,
      timestamps: s.timestamps !== false,
      required: s.required || [],
      defaults: s.defaults || {}
    };
  }

  function applyDefaultsAndValidate_(record, schema, meta, isInsert, skipClone) {
    var out = skipClone ? record : DriveDBInternal_.clone(record);
    if (!out || typeof out !== 'object' || Array.isArray(out)) {
      throw DriveDBInternal_.makeError(ERR.VALIDATION_ERROR, 'Record must be a plain object');
    }
    if (isInsert) {
      var defKeys = Object.keys(schema.defaults);
      for (var d = 0; d < defKeys.length; d++) {
        var dk = defKeys[d];
        if (out[dk] === undefined) {
          out[dk] = DriveDBInternal_.clone(schema.defaults[dk]);
        }
      }
      if (out[schema.primaryKey] === undefined || out[schema.primaryKey] === null || out[schema.primaryKey] === '') {
        if (schema.autoId === 'seq') {
          meta.nextSeqId = (meta.nextSeqId || 0) + 1;
          out[schema.primaryKey] = String(meta.nextSeqId);
        } else {
          out[schema.primaryKey] = DriveDBInternal_.uuid();
        }
      } else {
        out[schema.primaryKey] = String(out[schema.primaryKey]);
      }
      if (schema.timestamps) {
        var now = DriveDBInternal_.nowIso();
        if (!out._createdAt) out._createdAt = now;
        out._updatedAt = now;
      }
      out._v = 1;
    }
    for (var r = 0; r < schema.required.length; r++) {
      var req = schema.required[r];
      if (out[req] === undefined || out[req] === null || out[req] === '') {
        throw DriveDBInternal_.makeError(
          ERR.VALIDATION_ERROR,
          'Missing required field "' + req + '" in table "' + tableName + '"'
        );
      }
    }
    return out;
  }

  function stripInternal_(row, selectFields) {
    if (!row) return null;
    if (selectFields && selectFields.length > 0) {
      var picked = {};
      for (var i = 0; i < selectFields.length; i++) {
        var f = selectFields[i];
        if (row[f] !== undefined) picked[f] = row[f];
      }
      return picked;
    }
    var copy = DriveDBInternal_.shallowClone(row);
    delete copy._d;
    return copy;
  }

  function loadAllActiveRows_(meta, pkIdx, forceFresh, readOnly) {
    var rows = [];
    var shardNos = Object.keys(meta.shards);
    shardNos.sort(function (a, b) {
      return Number(a) - Number(b);
    });
    prefetchShards_(meta, shardNos, forceFresh, readOnly);
    for (var s = 0; s < shardNos.length; s++) {
      var shardRows = loadShard_(meta, Number(shardNos[s]), forceFresh, readOnly);
      for (var r = 0; r < shardRows.length; r++) {
        if (!shardRows[r]._d) rows.push(shardRows[r]);
      }
    }
    return rows;
  }

  function fetchRowsByIds_(meta, pkIdx, ids, readOnly) {
    var byShard = {};
    for (var i = 0; i < ids.length; i++) {
      var loc = pkIdx[String(ids[i])];
      if (!loc) continue;
      var sNo = loc[0];
      var pos = loc[1];
      if (!byShard[sNo]) byShard[sNo] = [];
      byShard[sNo].push(pos);
    }
    var result = [];
    var shardKeys = Object.keys(byShard);
    prefetchShards_(meta, shardKeys, false, readOnly);
    for (var s = 0; s < shardKeys.length; s++) {
      var shardNo = Number(shardKeys[s]);
      var shardRows = loadShard_(meta, shardNo, false, readOnly);
      var positions = byShard[shardKeys[s]];
      for (var p = 0; p < positions.length; p++) {
        var row = shardRows[positions[p]];
        if (row && !row._d) result.push(row);
      }
    }
    return result;
  }

  function applySortSlice_(rows, options) {
    var out = rows.slice();
    if (options && options.orderBy) {
      var field = options.orderBy;
      var dir = String(options.order || 'asc').toLowerCase() === 'desc' ? -1 : 1;
      out.sort(function (a, b) {
        var va = a[field];
        var vb = b[field];
        if (va === vb) return 0;
        if (va === undefined || va === null) return 1;
        if (vb === undefined || vb === null) return -1;
        return Idx.compareVals(Idx.toComparable(va), Idx.toComparable(vb)) * dir;
      });
    }
    var offset = (options && options.offset) || 0;
    var limit = options && options.limit !== undefined ? options.limit : out.length;
    var sliced = out.slice(offset, offset + limit);
    var selectFields = options && options.select ? options.select : null;
    var mapped = [];
    for (var i = 0; i < sliced.length; i++) {
      mapped.push(stripInternal_(sliced[i], selectFields));
    }
    return mapped;
  }

  function loadAllIndexes_(meta, schema, forceFresh) {
    return loadBundle_(meta, schema, forceFresh);
  }

  function prepareAllIndexesWrite_(meta, schema, indexes) {
    return prepareBundleWrite_(meta, ensureBundleShape_(indexes, schema));
  }

  function insertManyInternal_(records) {
    if (!Array.isArray(records)) {
      throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'insertMany expects an array of records');
    }
    if (records.length === 0) return [];
    return withLock_(function () {
      var info = getTableInfo_();
      var schema = getSchema_(info);
      var meta = loadMetaForWrite_();
      var indexes = loadAllIndexes_(meta, schema, false);

      var shardNo = meta.activeShard || 1;
      var activeShard = loadShard_(meta, shardNo, false);
      var dirtyShards = {};
      dirtyShards[shardNo] = activeShard;

      var dirtyRangeFields = {};
      var inserted = [];
      for (var i = 0; i < records.length; i++) {
        var doc = applyDefaultsAndValidate_(records[i], schema, meta, true);
        var id = String(doc[schema.primaryKey]);
        if (indexes.pk[id]) {
          throw DriveDBInternal_.makeError(
            ERR.UNIQUE_VIOLATION,
            'Duplicate primary key "' + id + '" in table "' + tableName + '"',
            { id: id }
          );
        }
        for (var u = 0; u < schema.unique.length; u++) {
          var uf = schema.unique[u];
          Idx.uniqueCheck(indexes.unique[uf], doc[uf], id);
        }

        if (activeShard.length >= schema.shardSize) {
          shardNo += 1;
          activeShard = loadShard_(meta, shardNo, false);
          dirtyShards[shardNo] = activeShard;
        }
        var pos = activeShard.length;
        activeShard.push(doc);
        indexes.pk[id] = [shardNo, pos];

        for (var u2 = 0; u2 < schema.unique.length; u2++) {
          var uf2 = schema.unique[u2];
          Idx.uniqueSet(indexes.unique[uf2], doc[uf2], id);
        }
        for (var ix = 0; ix < schema.indexes.length; ix++) {
          var f = schema.indexes[ix];
          Idx.invertedAdd(indexes.inverted[f], doc[f], id, true);
        }
        for (var rg = 0; rg < schema.rangeIndexes.length; rg++) {
          var rf = schema.rangeIndexes[rg];
          var cVal = Idx.toComparable(doc[rf]);
          if (cVal !== null) {
            indexes.range[rf].push([cVal, id]);
            dirtyRangeFields[rf] = true;
          }
        }

        meta.rowCount = (meta.rowCount || 0) + 1;
        inserted.push(stripInternal_(doc));
      }

      // Sort each modified range index once: O(N log N) instead of O(N^2) splice inserts
      var rangeKeys = Object.keys(dirtyRangeFields);
      for (var rk = 0; rk < rangeKeys.length; rk++) {
        indexes.range[rangeKeys[rk]].sort(Idx.comparePair);
      }

      meta.activeShard = shardNo;
      meta.version = (meta.version || 0) + 1;

      var pendingWrites = [];
      var dirtyKeys = Object.keys(dirtyShards);
      for (var d = 0; d < dirtyKeys.length; d++) {
        pendingWrites.push(prepareShardWrite_(meta, Number(dirtyKeys[d]), dirtyShards[dirtyKeys[d]]));
      }
      pendingWrites.push(prepareAllIndexesWrite_(meta, schema, indexes));
      pendingWrites.push(prepareMetaWrite_(meta));
      flushWriteBatch_(pendingWrites);
      return inserted;
    });
  }

  function insert(record) {
    return insertManyInternal_([record])[0];
  }

  function insertMany(records) {
    return insertManyInternal_(records);
  }

  function findById(id, options) {
    if (id === undefined || id === null) return null;
    var info = getTableInfo_();
    var schema = getSchema_(info);
    prefetchHotL2_();
    var meta = loadMeta_(false, true);
    var bundle = loadBundle_(meta, schema, false, true);
    var loc = bundle.pk && bundle.pk[String(id)];
    if (!loc) return null;
    var shardRows = loadShard_(meta, loc[0], false, true);
    var row = shardRows[loc[1]];
    if (!row || row._d) return null;
    return stripInternal_(row, options && options.select ? options.select : null);
  }

  function findUnique(field, value, options) {
    var info = getTableInfo_();
    var schema = getSchema_(info);
    if (schema.unique.indexOf(field) !== -1) {
      prefetchHotL2_();
      var meta = loadMeta_(false, true);
      var bundle = loadBundle_(meta, schema, false, true);
      var uIdx = (bundle.unique && bundle.unique[field]) || {};
      var id = uIdx[Idx.toKey(value)];
      if (!id) return null;
      var loc = bundle.pk && bundle.pk[String(id)];
      if (!loc) return null;
      var shardRows = loadShard_(meta, loc[0], false, true);
      var row = shardRows[loc[1]];
      if (!row || row._d) return null;
      return stripInternal_(row, options && options.select ? options.select : null);
    }
    var filter = {};
    filter[field] = value;
    return findOne(filter, options);
  }

  function whereRaw_(filter, options) {
    var info = getTableInfo_();
    var schema = getSchema_(info);
    prefetchHotL2_();
    var meta = loadMeta_(false, true);
    var bundle = loadBundle_(meta, schema, false, true);
    var pk = bundle.pk || {};
    var uniqueMap = bundle.unique || {};
    var invertedMap = bundle.inverted || {};
    var rangeMap = bundle.range || {};
    var filterObj = filter || {};
    var fields = Object.keys(filterObj);

    var candidateLists = [];
    var pushedDownRange = false;

    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      var val = filterObj[field];

      if (field === schema.primaryKey && (typeof val !== 'object' || val === null)) {
        var found = pk[String(val)] ? [String(val)] : [];
        candidateLists.push(found);
        continue;
      }

      if (schema.unique.indexOf(field) !== -1 && (typeof val !== 'object' || val === null)) {
        var uIdx = uniqueMap[field] || {};
        var uid = uIdx[Idx.toKey(val)];
        candidateLists.push(uid ? [String(uid)] : []);
        continue;
      }

      if (schema.indexes.indexOf(field) !== -1) {
        if (val !== null && typeof val === 'object' && Array.isArray(val.in)) {
          var invIdxIn = invertedMap[field] || {};
          var unionSet = {};
          for (var k = 0; k < val.in.length; k++) {
            var idsForVal = invIdxIn[Idx.toKey(val.in[k])] || [];
            for (var m = 0; m < idsForVal.length; m++) {
              unionSet[idsForVal[m]] = true;
            }
          }
          candidateLists.push(Object.keys(unionSet));
          continue;
        } else if (typeof val !== 'object' || val === null) {
          var invIdx = invertedMap[field] || {};
          candidateLists.push((invIdx[Idx.toKey(val)] || []).slice());
          continue;
        }
      }

      if (
        schema.rangeIndexes.indexOf(field) !== -1 &&
        val !== null &&
        typeof val === 'object' &&
        (val.gt !== undefined || val.gte !== undefined || val.lt !== undefined || val.lte !== undefined)
      ) {
        var rIdx = rangeMap[field] || [];
        var canPushdown =
          fields.length === 1 &&
          options &&
          options.orderBy === field &&
          options.limit !== undefined &&
          val.eq === undefined &&
          val.ne === undefined &&
          val.in === undefined &&
          val.contains === undefined &&
          val.startsWith === undefined;
        if (canPushdown) {
          pushedDownRange = true;
          var desc = String(options.order || 'asc').toLowerCase() === 'desc';
          candidateLists.push(
            Idx.rangeQuery(rIdx, val, {
              desc: desc,
              offset: options.offset || 0,
              limit: options.limit
            })
          );
        } else {
          candidateLists.push(Idx.rangeQuery(rIdx, val));
        }
      }
    }

    var candidateIds = candidateLists.length > 0 ? Idx.intersectIds(candidateLists) : null;
    var rows;
    if (candidateIds !== null) {
      if (candidateIds.length === 0) return [];
      rows = fetchRowsByIds_(meta, pk, candidateIds, true);
    } else {
      rows = loadAllActiveRows_(meta, pk, false, true);
    }

    if (pushedDownRange) {
      return { rows: rows, pushedDownRange: true };
    }

    var canEarlyExit = !(options && options.orderBy) && options && options.limit !== undefined;
    var targetLen = canEarlyExit ? ((options.offset || 0) + options.limit) : Infinity;

    var matched = [];
    for (var r = 0; r < rows.length; r++) {
      if (Idx.matchesFilter(rows[r], filterObj)) {
        matched.push(rows[r]);
        if (matched.length >= targetLen) break;
      }
    }
    return { rows: matched, pushedDownRange: false };
  }

  function where(filter, options) {
    var res = whereRaw_(filter, options);
    if (Array.isArray(res)) return res;
    if (res.pushedDownRange) {
      // Already filtered & sliced to exact offset/limit in range index; sort only the small slice
      return applySortSlice_(res.rows, {
        orderBy: options.orderBy,
        order: options.order,
        select: options.select,
        offset: 0,
        limit: options.limit
      });
    }
    return applySortSlice_(res.rows, options);
  }

  function findOne(filter, options) {
    var opts = options ? DriveDBInternal_.shallowClone(options) : {};
    opts.limit = 1;
    var res = where(filter, opts);
    return res.length > 0 ? res[0] : null;
  }

  function count(filter) {
    if (!filter || Object.keys(filter).length === 0) {
      return loadMeta_(false, true).rowCount || 0;
    }
    var res = whereRaw_(filter, null);
    return Array.isArray(res) ? res.length : res.rows.length;
  }

  function updateMany(items, options) {
    if (!Array.isArray(items)) {
      throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'updateMany expects an array of { id, patch } objects');
    }
    if (items.length === 0) return [];
    return withLock_(function () {
      var info = getTableInfo_();
      var schema = getSchema_(info);
      var meta = loadMetaForWrite_();
      var indexes = loadBundle_(meta, schema, false);
      var loadedShards = {};
      var dirtyShards = {};
      var indexChanged = false;
      var results = [];
      var now = schema.timestamps ? DriveDBInternal_.nowIso() : null;

      for (var n = 0; n < items.length; n++) {
        var entry = items[n];
        if (!entry || entry.id === undefined || entry.id === null) {
          throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'Each updateMany item must include an id');
        }
        var sid = String(entry.id);
        var patch = entry.patch || {};
        var loc = indexes.pk[sid];
        if (!loc) {
          throw DriveDBInternal_.makeError(ERR.NOT_FOUND, 'Record "' + sid + '" not found in "' + tableName + '"');
        }
        var shardNo = loc[0];
        var pos = loc[1];
        if (!loadedShards[shardNo]) {
          loadedShards[shardNo] = loadShard_(meta, shardNo, false);
        }
        var shardRows = loadedShards[shardNo];
        var existing = shardRows[pos];
        if (!existing || existing._d) {
          throw DriveDBInternal_.makeError(ERR.NOT_FOUND, 'Record "' + sid + '" not found in "' + tableName + '"');
        }

        if (options && options.expectedVersion !== undefined && existing._v !== options.expectedVersion) {
          throw DriveDBInternal_.makeError(
            ERR.VERSION_CONFLICT,
            'Version conflict for record "' + sid + '"',
            { expected: options.expectedVersion, actual: existing._v }
          );
        }
        if (entry.expectedVersion !== undefined && existing._v !== entry.expectedVersion) {
          throw DriveDBInternal_.makeError(
            ERR.VERSION_CONFLICT,
            'Version conflict for record "' + sid + '"',
            { expected: entry.expectedVersion, actual: existing._v }
          );
        }

        var updated = DriveDBInternal_.shallowClone(existing);
        var patchKeys = Object.keys(patch);
        for (var i = 0; i < patchKeys.length; i++) {
          var pkField = patchKeys[i];
          if (pkField === schema.primaryKey || pkField === '_createdAt' || pkField === '_v' || pkField === '_d') {
            continue;
          }
          updated[pkField] = patch[pkField];
        }

        if (now) {
          updated._updatedAt = now;
        }
        updated._v = (existing._v || 1) + 1;

        applyDefaultsAndValidate_(updated, schema, meta, false, true);

        for (var u = 0; u < schema.unique.length; u++) {
          var uf = schema.unique[u];
          if (updated[uf] !== existing[uf]) {
            Idx.uniqueCheck(indexes.unique[uf], updated[uf], sid);
          }
        }
        for (var u2 = 0; u2 < schema.unique.length; u2++) {
          var uf2 = schema.unique[u2];
          if (updated[uf2] !== existing[uf2]) {
            Idx.uniqueRemove(indexes.unique[uf2], existing[uf2], sid);
            Idx.uniqueSet(indexes.unique[uf2], updated[uf2], sid);
            indexChanged = true;
          }
        }
        for (var ix = 0; ix < schema.indexes.length; ix++) {
          var f = schema.indexes[ix];
          if (updated[f] !== existing[f]) {
            Idx.invertedRemove(indexes.inverted[f], existing[f], sid);
            Idx.invertedAdd(indexes.inverted[f], updated[f], sid);
            indexChanged = true;
          }
        }
        for (var rg = 0; rg < schema.rangeIndexes.length; rg++) {
          var rf = schema.rangeIndexes[rg];
          if (updated[rf] !== existing[rf]) {
            Idx.rangeRemove(indexes.range[rf], existing[rf], sid);
            Idx.rangeInsert(indexes.range[rf], updated[rf], sid);
            indexChanged = true;
          }
        }

        shardRows[pos] = updated;
        dirtyShards[shardNo] = shardRows;
        results.push(stripInternal_(updated));
      }

      meta.version = (meta.version || 0) + 1;

      var pendingWrites = [];
      var dirtyKeys = Object.keys(dirtyShards);
      for (var d = 0; d < dirtyKeys.length; d++) {
        pendingWrites.push(prepareShardWrite_(meta, Number(dirtyKeys[d]), dirtyShards[dirtyKeys[d]]));
      }
      if (indexChanged) {
        pendingWrites.push(prepareBundleWrite_(meta, indexes));
      }
      pendingWrites.push(prepareMetaWrite_(meta));
      flushWriteBatch_(pendingWrites);
      return results;
    });
  }

  function update(id, patch, options) {
    return updateMany([{ id: id, patch: patch }], options)[0];
  }

  function upsert(record) {
    var res = upsertMany([record]);
    return res.updated.length > 0 ? res.updated[0] : res.inserted[0];
  }

  function deleteMany(ids) {
    if (!Array.isArray(ids)) {
      throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'deleteMany expects an array of IDs');
    }
    if (ids.length === 0) return { deleted: 0, notFound: [] };
    return withLock_(function () {
      var info = getTableInfo_();
      var schema = getSchema_(info);
      var meta = loadMetaForWrite_();
      var indexes = loadAllIndexes_(meta, schema, false);
      var loadedShards = {};
      var dirtyShards = {};
      var deleted = 0;
      var notFound = [];
      var now = schema.timestamps ? DriveDBInternal_.nowIso() : null;

      for (var i = 0; i < ids.length; i++) {
        var sid = String(ids[i]);
        var loc = indexes.pk[sid];
        if (!loc) {
          notFound.push(sid);
          continue;
        }
        var shardNo = loc[0];
        var pos = loc[1];
        if (!loadedShards[shardNo]) {
          loadedShards[shardNo] = loadShard_(meta, shardNo, false);
        }
        var shardRows = loadedShards[shardNo];
        var existing = shardRows[pos];
        if (!existing || existing._d) {
          notFound.push(sid);
          continue;
        }

        existing._d = 1;
        if (now) {
          existing._updatedAt = now;
        }
        delete indexes.pk[sid];

        for (var u = 0; u < schema.unique.length; u++) {
          var uf = schema.unique[u];
          Idx.uniqueRemove(indexes.unique[uf], existing[uf], sid);
        }
        for (var ix = 0; ix < schema.indexes.length; ix++) {
          var f = schema.indexes[ix];
          Idx.invertedRemove(indexes.inverted[f], existing[f], sid);
        }
        for (var rg = 0; rg < schema.rangeIndexes.length; rg++) {
          var rf = schema.rangeIndexes[rg];
          Idx.rangeRemove(indexes.range[rf], existing[rf], sid);
        }

        dirtyShards[shardNo] = shardRows;
        meta.rowCount = Math.max(0, (meta.rowCount || 0) - 1);
        meta.tombstones = (meta.tombstones || 0) + 1;
        deleted++;
      }

      if (deleted > 0) {
        meta.version = (meta.version || 0) + 1;
        var pendingWrites = [];
        var dirtyKeys = Object.keys(dirtyShards);
        for (var d = 0; d < dirtyKeys.length; d++) {
          pendingWrites.push(prepareShardWrite_(meta, Number(dirtyKeys[d]), dirtyShards[dirtyKeys[d]]));
        }
        pendingWrites.push(prepareAllIndexesWrite_(meta, schema, indexes));
        pendingWrites.push(prepareMetaWrite_(meta));
        flushWriteBatch_(pendingWrites);
      }
      return { deleted: deleted, notFound: notFound };
    });
  }

  function remove(id) {
    return deleteMany([id]).deleted === 1;
  }

  function rebuildIndex() {
    return withLock_(function () {
      var info = getTableInfo_();
      var schema = getSchema_(info);
      var meta = loadMeta_(true);

      var pk = {};
      var unique = {};
      var inverted = {};
      var range = {};
      for (var u = 0; u < schema.unique.length; u++) unique[schema.unique[u]] = {};
      for (var ix = 0; ix < schema.indexes.length; ix++) inverted[schema.indexes[ix]] = {};
      for (var rg = 0; rg < schema.rangeIndexes.length; rg++) range[schema.rangeIndexes[rg]] = [];

      var activeCount = 0;
      var tombstoneCount = 0;
      var shardNos = Object.keys(meta.shards).sort(function (a, b) {
        return Number(a) - Number(b);
      });
      var prefetched = prefetchShards_(meta, shardNos, true, true);

      for (var s = 0; s < shardNos.length; s++) {
        var shardNo = Number(shardNos[s]);
        var rows = loadShard_(meta, shardNo, !prefetched, true);
        for (var pos = 0; pos < rows.length; pos++) {
          var row = rows[pos];
          if (row._d) {
            tombstoneCount++;
            continue;
          }
          var id = String(row[schema.primaryKey]);
          pk[id] = [shardNo, pos];
          activeCount++;
          for (var u2 = 0; u2 < schema.unique.length; u2++) {
            var uf = schema.unique[u2];
            Idx.uniqueSet(unique[uf], row[uf], id);
          }
          for (var ix2 = 0; ix2 < schema.indexes.length; ix2++) {
            var f = schema.indexes[ix2];
            Idx.invertedAdd(inverted[f], row[f], id, true);
          }
          for (var rg2 = 0; rg2 < schema.rangeIndexes.length; rg2++) {
            var rf = schema.rangeIndexes[rg2];
            var rcVal = Idx.toComparable(row[rf]);
            if (rcVal !== null) range[rf].push([rcVal, id]);
          }
        }
      }

      for (var rgSort = 0; rgSort < schema.rangeIndexes.length; rgSort++) {
        range[schema.rangeIndexes[rgSort]].sort(Idx.comparePair);
      }

      meta.rowCount = activeCount;
      meta.tombstones = tombstoneCount;
      meta.version = (meta.version || 0) + 1;

      flushWriteBatch_([
        prepareAllIndexesWrite_(meta, schema, { pk: pk, unique: unique, inverted: inverted, range: range }),
        prepareMetaWrite_(meta)
      ]);
      return { rowCount: activeCount, tombstones: tombstoneCount, shards: shardNos.length };
    });
  }

  function compact() {
    return withLock_(function () {
      var info = getTableInfo_();
      var schema = getSchema_(info);
      var meta = loadMeta_(true);

      var allRows = [];
      var shardNos = Object.keys(meta.shards).sort(function (a, b) {
        return Number(a) - Number(b);
      });
      var existingShardRows = {};
      var shardDirty = {};
      prefetchShards_(meta, shardNos, false, true);
      for (var s = 0; s < shardNos.length; s++) {
        var sNo = Number(shardNos[s]);
        var rows = loadShard_(meta, sNo, false, true);
        existingShardRows[sNo] = rows;
        var hasTombstone = false;
        for (var r = 0; r < rows.length; r++) {
          if (rows[r]._d) hasTombstone = true;
          else allRows.push(rows[r]);
        }
        shardDirty[sNo] = hasTombstone;
      }

      var bundle = ensureBundleShape_({}, schema);
      var newShardCount = Math.max(1, Math.ceil(allRows.length / schema.shardSize));
      var shifted = false;
      var pendingWrites = [];
      for (var n = 1; n <= newShardCount; n++) {
        var chunk = allRows.slice((n - 1) * schema.shardSize, n * schema.shardSize);
        var prevRows = existingShardRows[n];
        // Skip rewriting shards that stayed identical (no prior shift, no tombstones, same length)
        var unchanged = !shifted && !shardDirty[n] && prevRows && prevRows.length === chunk.length;
        if (!unchanged) {
          pendingWrites.push(prepareShardWrite_(meta, n, chunk));
          shifted = true;
        }
        for (var pos = 0; pos < chunk.length; pos++) {
          var row = chunk[pos];
          var id = String(row[schema.primaryKey]);
          bundle.pk[id] = [n, pos];
          for (var u2 = 0; u2 < schema.unique.length; u2++) {
            var uf = schema.unique[u2];
            Idx.uniqueSet(bundle.unique[uf], row[uf], id);
          }
          for (var ix2 = 0; ix2 < schema.indexes.length; ix2++) {
            var f = schema.indexes[ix2];
            Idx.invertedAdd(bundle.inverted[f], row[f], id, true);
          }
          for (var rg2 = 0; rg2 < schema.rangeIndexes.length; rg2++) {
            var rf = schema.rangeIndexes[rg2];
            var ccVal = Idx.toComparable(row[rf]);
            if (ccVal !== null) bundle.range[rf].push([ccVal, id]);
          }
        }
      }

      for (var crg = 0; crg < schema.rangeIndexes.length; crg++) {
        bundle.range[schema.rangeIndexes[crg]].sort(Idx.comparePair);
      }

      // Trash unused trailing shards
      for (var s2 = 0; s2 < shardNos.length; s2++) {
        var oldNo = Number(shardNos[s2]);
        if (oldNo > newShardCount) {
          Storage.trashFile(meta.shards[String(oldNo)]);
          delete meta.shards[String(oldNo)];
          delete meta.shardVersions[String(oldNo)];
        }
      }

      meta.activeShard = newShardCount;
      meta.tombstones = 0;
      meta.rowCount = allRows.length;
      meta.version = (meta.version || 0) + 1;
      pendingWrites.push(prepareBundleWrite_(meta, bundle));
      pendingWrites.push(prepareMetaWrite_(meta));
      flushWriteBatch_(pendingWrites);

      return { rowCount: allRows.length, tombstones: 0, shards: newShardCount };
    });
  }

  function healthCheck() {
    var info = getTableInfo_();
    var meta = loadMeta_(true);
    var pk = loadIndex_(meta, 'pk', '_idx_pk.json', {}, true);
    var pkCount = Object.keys(pk).length;
    var ok = pkCount === meta.rowCount;
    return {
      ok: ok,
      table: tableName,
      driver: Storage.getDriverName(),
      rowCount: meta.rowCount,
      indexedCount: pkCount,
      tombstones: meta.tombstones || 0,
      shards: Object.keys(meta.shards).length,
      version: meta.version,
      schema: getSchema_(info)
    };
  }

  function rangeRemoveSafe_(arr, val, id, isUnsorted) {
    if (!isUnsorted) {
      Idx.rangeRemove(arr, val, id);
      return;
    }
    var cVal = Idx.toComparable(val);
    if (cVal === null) return;
    var sid = String(id);
    for (var i = 0; i < arr.length; i++) {
      if (Idx.compareVals(arr[i][0], cVal) === 0 && String(arr[i][1]) === sid) {
        arr.splice(i, 1);
        return;
      }
    }
  }

  function buffer() {
    var ops = [];

    function commitInternal_(snapshot) {
      var info = getTableInfo_();
      var schema = getSchema_(info);
      var meta = loadMetaForWrite_();
      var indexes = loadBundle_(meta, schema, false);
      var loadedShards = {};
      var dirtyShards = {};
      var dirtyRangeFields = {};
      var indexChanged = false;
      var mutated = false;
      var shardNo = meta.activeShard || 1;
      var now = schema.timestamps ? DriveDBInternal_.nowIso() : null;

      var inserted = [];
      var updatedList = [];
      var deleted = 0;
      var notFound = [];

          function ensureShard_(sNo) {
            if (!loadedShards[sNo]) {
              loadedShards[sNo] = loadShard_(meta, sNo, false);
            }
            return loadedShards[sNo];
          }

          for (var o = 0; o < snapshot.length; o++) {
            var op = snapshot[o];
            if (op.type === 'insert') {
              var doc = applyDefaultsAndValidate_(op.record, schema, meta, true);
              var newId = String(doc[schema.primaryKey]);
              if (indexes.pk[newId]) {
                throw DriveDBInternal_.makeError(
                  ERR.UNIQUE_VIOLATION,
                  'Duplicate primary key "' + newId + '" in table "' + tableName + '"',
                  { id: newId }
                );
              }
              for (var u = 0; u < schema.unique.length; u++) {
                var uf = schema.unique[u];
                Idx.uniqueCheck(indexes.unique[uf], doc[uf], newId);
              }
              var activeShard = ensureShard_(shardNo);
              if (activeShard.length >= schema.shardSize) {
                shardNo += 1;
                activeShard = ensureShard_(shardNo);
              }
              var pos = activeShard.length;
              activeShard.push(doc);
              dirtyShards[shardNo] = activeShard;
              indexes.pk[newId] = [shardNo, pos];

              for (var u2 = 0; u2 < schema.unique.length; u2++) {
                var uf2 = schema.unique[u2];
                Idx.uniqueSet(indexes.unique[uf2], doc[uf2], newId);
              }
              for (var ix = 0; ix < schema.indexes.length; ix++) {
                var f = schema.indexes[ix];
                Idx.invertedAdd(indexes.inverted[f], doc[f], newId, true);
              }
              for (var rg = 0; rg < schema.rangeIndexes.length; rg++) {
                var rf = schema.rangeIndexes[rg];
                var cVal = Idx.toComparable(doc[rf]);
                if (cVal !== null) {
                  indexes.range[rf].push([cVal, newId]);
                  dirtyRangeFields[rf] = true;
                }
              }
              meta.rowCount = (meta.rowCount || 0) + 1;
              indexChanged = true;
              mutated = true;
              inserted.push(stripInternal_(doc));
            } else if (op.type === 'update') {
              if (op.id === undefined || op.id === null) {
                throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'Transaction update requires an id');
              }
              var uid = String(op.id);
              var uLoc = indexes.pk[uid];
              if (!uLoc) {
                throw DriveDBInternal_.makeError(ERR.NOT_FOUND, 'Record "' + uid + '" not found in "' + tableName + '"');
              }
              var uShardNo = uLoc[0];
              var uPos = uLoc[1];
              var uShardRows = ensureShard_(uShardNo);
              var existing = uShardRows[uPos];
              if (!existing || existing._d) {
                throw DriveDBInternal_.makeError(ERR.NOT_FOUND, 'Record "' + uid + '" not found in "' + tableName + '"');
              }
              if (op.expectedVersion !== undefined && existing._v !== op.expectedVersion) {
                throw DriveDBInternal_.makeError(
                  ERR.VERSION_CONFLICT,
                  'Version conflict for record "' + uid + '"',
                  { expected: op.expectedVersion, actual: existing._v }
                );
              }
              var updated = DriveDBInternal_.shallowClone(existing);
              var patchKeys = Object.keys(op.patch);
              for (var pkIdx = 0; pkIdx < patchKeys.length; pkIdx++) {
                var pkField = patchKeys[pkIdx];
                if (pkField === schema.primaryKey || pkField === '_createdAt' || pkField === '_v' || pkField === '_d') {
                  continue;
                }
                updated[pkField] = op.patch[pkField];
              }
              if (now) {
                updated._updatedAt = now;
              }
              updated._v = (existing._v || 1) + 1;
              applyDefaultsAndValidate_(updated, schema, meta, false, true);

              for (var uu = 0; uu < schema.unique.length; uu++) {
                var uuf = schema.unique[uu];
                if (updated[uuf] !== existing[uuf]) {
                  Idx.uniqueCheck(indexes.unique[uuf], updated[uuf], uid);
                }
              }
              for (var uu2 = 0; uu2 < schema.unique.length; uu2++) {
                var uuf2 = schema.unique[uu2];
                if (updated[uuf2] !== existing[uuf2]) {
                  Idx.uniqueRemove(indexes.unique[uuf2], existing[uuf2], uid);
                  Idx.uniqueSet(indexes.unique[uuf2], updated[uuf2], uid);
                  indexChanged = true;
                }
              }
              for (var uix = 0; uix < schema.indexes.length; uix++) {
                var ufi = schema.indexes[uix];
                if (updated[ufi] !== existing[ufi]) {
                  Idx.invertedRemove(indexes.inverted[ufi], existing[ufi], uid);
                  Idx.invertedAdd(indexes.inverted[ufi], updated[ufi], uid);
                  indexChanged = true;
                }
              }
              for (var urg = 0; urg < schema.rangeIndexes.length; urg++) {
                var urf = schema.rangeIndexes[urg];
                if (updated[urf] !== existing[urf]) {
                  rangeRemoveSafe_(indexes.range[urf], existing[urf], uid, !!dirtyRangeFields[urf]);
                  var newCVal = Idx.toComparable(updated[urf]);
                  if (newCVal !== null) {
                    indexes.range[urf].push([newCVal, uid]);
                    dirtyRangeFields[urf] = true;
                  }
                  indexChanged = true;
                }
              }
              uShardRows[uPos] = updated;
              dirtyShards[uShardNo] = uShardRows;
              mutated = true;
              updatedList.push(stripInternal_(updated));
            } else if (op.type === 'delete') {
              var did = String(op.id);
              var dLoc = indexes.pk[did];
              if (!dLoc) {
                notFound.push(did);
                continue;
              }
              var dShardNo = dLoc[0];
              var dPos = dLoc[1];
              var dShardRows = ensureShard_(dShardNo);
              var dExisting = dShardRows[dPos];
              if (!dExisting || dExisting._d) {
                notFound.push(did);
                continue;
              }
              dExisting._d = 1;
              if (now) {
                dExisting._updatedAt = now;
              }
              delete indexes.pk[did];
              for (var du = 0; du < schema.unique.length; du++) {
                var duf = schema.unique[du];
                Idx.uniqueRemove(indexes.unique[duf], dExisting[duf], did);
              }
              for (var dix = 0; dix < schema.indexes.length; dix++) {
                var dfi = schema.indexes[dix];
                Idx.invertedRemove(indexes.inverted[dfi], dExisting[dfi], did);
              }
              for (var drg = 0; drg < schema.rangeIndexes.length; drg++) {
                var drf = schema.rangeIndexes[drg];
                rangeRemoveSafe_(indexes.range[drf], dExisting[drf], did, !!dirtyRangeFields[drf]);
              }
              dirtyShards[dShardNo] = dShardRows;
              meta.rowCount = Math.max(0, (meta.rowCount || 0) - 1);
              meta.tombstones = (meta.tombstones || 0) + 1;
              indexChanged = true;
              mutated = true;
              deleted++;
            }
          }

          var rangeKeys = Object.keys(dirtyRangeFields);
          for (var rk = 0; rk < rangeKeys.length; rk++) {
            indexes.range[rangeKeys[rk]].sort(Idx.comparePair);
          }

          if (mutated) {
            meta.activeShard = shardNo;
            meta.version = (meta.version || 0) + 1;
            var pendingWrites = [];
            var dirtyKeys = Object.keys(dirtyShards);
            for (var d = 0; d < dirtyKeys.length; d++) {
              pendingWrites.push(prepareShardWrite_(meta, Number(dirtyKeys[d]), dirtyShards[dirtyKeys[d]]));
            }
            if (indexChanged) {
              pendingWrites.push(prepareBundleWrite_(meta, indexes));
            }
            pendingWrites.push(prepareMetaWrite_(meta));
            flushWriteBatch_(pendingWrites);
          }

          ops = [];
          return {
            inserted: inserted,
            updated: updatedList,
            deleted: deleted,
            notFound: notFound,
            ops: snapshot.length
          };
    }

    var tx = {
      insert: function (record) {
        ops.push({ type: 'insert', record: record });
        return tx;
      },
      insertMany: function (records) {
        if (!Array.isArray(records)) {
          throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'tx.insertMany expects an array of records');
        }
        for (var i = 0; i < records.length; i++) {
          ops.push({ type: 'insert', record: records[i] });
        }
        return tx;
      },
      update: function (id, patch, options) {
        ops.push({
          type: 'update',
          id: id,
          patch: patch || {},
          expectedVersion: options && options.expectedVersion
        });
        return tx;
      },
      updateMany: function (items, options) {
        if (!Array.isArray(items)) {
          throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'tx.updateMany expects an array of { id, patch } objects');
        }
        for (var i = 0; i < items.length; i++) {
          var entry = items[i];
          ops.push({
            type: 'update',
            id: entry && entry.id,
            patch: (entry && entry.patch) || {},
            expectedVersion:
              entry && entry.expectedVersion !== undefined
                ? entry.expectedVersion
                : options && options.expectedVersion
          });
        }
        return tx;
      },
      delete: function (id) {
        ops.push({ type: 'delete', id: id });
        return tx;
      },
      deleteMany: function (ids) {
        if (!Array.isArray(ids)) {
          throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'tx.deleteMany expects an array of IDs');
        }
        for (var i = 0; i < ids.length; i++) {
          ops.push({ type: 'delete', id: ids[i] });
        }
        return tx;
      },
      size: function () {
        return ops.length;
      },
      clear: function () {
        ops = [];
        return tx;
      },
      commit: function () {
        if (ops.length === 0) {
          return { inserted: [], updated: [], deleted: 0, notFound: [], ops: 0 };
        }
        var snapshot = ops;
        return withLock_(function () {
          return commitInternal_(snapshot);
        });
      },
      _commitUnlocked: function () {
        if (ops.length === 0) {
          return { inserted: [], updated: [], deleted: 0, notFound: [], ops: 0 };
        }
        return commitInternal_(ops);
      }
    };

    return tx;
  }

  function transaction(fn) {
    if (typeof fn !== 'function') {
      throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'transaction expects a callback function');
    }
    var tx = buffer();
    fn(tx);
    return tx.commit();
  }

  function getVersion() {
    var meta = loadMeta_(false, true);
    return meta && typeof meta.version === 'number' ? meta.version : 0;
  }

  function all(options) {
    return where({}, options);
  }

  function exists(id) {
    if (id === undefined || id === null || String(id) === '') return false;
    return findById(id) !== null;
  }

  function upsertMany(records) {
    if (!Array.isArray(records)) {
      throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'upsertMany expects an array of objects');
    }
    if (records.length === 0) return { inserted: [], updated: [], count: 0 };
    return withLock_(function () {
      var info = getTableInfo_();
      var schema = getSchema_(info);
      var pk = schema.primaryKey;
      var meta = loadMetaForWrite_();
      var indexes = loadBundle_(meta, schema, false);
      var tx = buffer();
      var seenInBatch = {};
      for (var i = 0; i < records.length; i++) {
        var rec = records[i];
        if (!rec || typeof rec !== 'object') {
          throw DriveDBInternal_.makeError(ERR.INVALID_ARGUMENT, 'upsertMany item must be an object');
        }
        var rawId = rec[pk];
        var hasId = rawId !== undefined && rawId !== null && String(rawId) !== '';
        var idStr = hasId ? String(rawId) : null;
        if (idStr !== null && (indexes.pk[idStr] || seenInBatch[idStr])) {
          tx.update(idStr, rec);
        } else {
          tx.insert(rec);
          if (idStr !== null) seenInBatch[idStr] = true;
        }
      }
      var res = tx._commitUnlocked();
      return {
        inserted: res.inserted,
        updated: res.updated,
        count: res.inserted.length + res.updated.length
      };
    });
  }

  function updateWhere(filter, patch) {
    var info = getTableInfo_();
    var schema = getSchema_(info);
    var pk = schema.primaryKey;
    var rows = where(filter || {}, { select: [pk] });
    if (rows.length === 0) return [];
    var items = new Array(rows.length);
    for (var i = 0; i < rows.length; i++) {
      items[i] = { id: rows[i][pk], patch: patch };
    }
    return updateMany(items);
  }

  function deleteWhere(filter) {
    var info = getTableInfo_();
    var schema = getSchema_(info);
    var pk = schema.primaryKey;
    var rows = where(filter || {}, { select: [pk] });
    if (rows.length === 0) return { deleted: 0, notFound: [] };
    var ids = new Array(rows.length);
    for (var i = 0; i < rows.length; i++) {
      ids[i] = rows[i][pk];
    }
    return deleteMany(ids);
  }

  function truncate() {
    return withLock_(function () {
      var info = getTableInfo_();
      var schema = getSchema_(info);
      var meta = loadMeta_(true);
      var cleared = meta.rowCount || 0;
      var shardNos = Object.keys(meta.shards || {}).sort(function (a, b) {
        return Number(a) - Number(b);
      });
      for (var i = 0; i < shardNos.length; i++) {
        var sNo = Number(shardNos[i]);
        if (sNo > 1 && meta.shards[sNo]) {
          Storage.trashFile(meta.shards[sNo]);
          delete meta.shards[sNo];
          if (meta.shardVersions) delete meta.shardVersions[sNo];
        }
      }
      var emptyBundle = ensureBundleShape_({}, schema);
      meta.activeShard = 1;
      meta.rowCount = 0;
      meta.tombstones = 0;
      meta.nextSeqId = 0;
      meta.version = (meta.version || 0) + 1;
      var pendingWrites = [
        prepareShardWrite_(meta, 1, []),
        prepareBundleWrite_(meta, emptyBundle),
        prepareMetaWrite_(meta)
      ];
      flushWriteBatch_(pendingWrites);
      return { cleared: cleared };
    });
  }

  function query() {
    var filter = {};
    var opts = {};

    function normalizeOp_(op) {
      switch (String(op)) {
        case '=':
        case '==':
        case '===':
        case 'eq':
          return 'eq';
        case '!=':
        case '!==':
        case '<>':
        case 'ne':
          return 'ne';
        case '>':
        case 'gt':
          return 'gt';
        case '>=':
        case 'gte':
          return 'gte';
        case '<':
        case 'lt':
          return 'lt';
        case '<=':
        case 'lte':
          return 'lte';
        case 'in':
          return 'in';
        case 'contains':
        case 'like':
          return 'contains';
        case 'startsWith':
          return 'startsWith';
        default:
          throw DriveDBInternal_.makeError(
            ERR.INVALID_ARGUMENT,
            'Unsupported query operator: ' + op
          );
      }
    }

    function applyCondition_(field, op, value) {
      var normalized = normalizeOp_(op);
      if (normalized === 'eq' && !(filter[field] && typeof filter[field] === 'object' && !Array.isArray(filter[field]))) {
        filter[field] = value;
        return;
      }
      if (!filter[field] || typeof filter[field] !== 'object' || Array.isArray(filter[field])) {
        var existing = filter[field];
        filter[field] = existing !== undefined ? { eq: existing } : {};
      }
      filter[field][normalized] = value;
    }

    var builder = {
      where: function (field, opOrValue, maybeValue) {
        if (arguments.length === 2) {
          applyCondition_(field, 'eq', opOrValue);
        } else {
          applyCondition_(field, opOrValue, maybeValue);
        }
        return builder;
      },
      whereIn: function (field, values) {
        applyCondition_(field, 'in', values);
        return builder;
      },
      orderBy: function (field, direction) {
        opts.orderBy = field;
        opts.order = direction === 'desc' ? 'desc' : 'asc';
        return builder;
      },
      offset: function (n) {
        opts.offset = n;
        return builder;
      },
      limit: function (n) {
        opts.limit = n;
        return builder;
      },
      select: function (fields) {
        if (Array.isArray(fields)) {
          opts.select = fields.slice();
        } else {
          opts.select = Array.prototype.slice.call(arguments);
        }
        return builder;
      },
      get: function () {
        return where(filter, opts);
      },
      all: function () {
        return where(filter, opts);
      },
      first: function () {
        var firstOpts = DriveDBInternal_.clone(opts);
        firstOpts.limit = 1;
        var rows = where(filter, firstOpts);
        return rows.length > 0 ? rows[0] : null;
      },
      count: function () {
        return count(filter);
      },
      update: function (patch) {
        return updateWhere(filter, patch);
      },
      delete: function () {
        return deleteWhere(filter);
      }
    };

    return builder;
  }

  return {
    name: tableName,
    getVersion: getVersion,
    all: all,
    exists: exists,
    query: query,
    insert: insert,
    insertMany: insertMany,
    upsert: upsert,
    upsertMany: upsertMany,
    findById: findById,
    findUnique: findUnique,
    findOne: findOne,
    where: where,
    count: count,
    update: update,
    updateMany: updateMany,
    updateWhere: updateWhere,
    delete: remove,
    deleteMany: deleteMany,
    deleteWhere: deleteWhere,
    truncate: truncate,
    buffer: buffer,
    transaction: transaction,
    rebuildIndex: rebuildIndex,
    compact: compact,
    healthCheck: healthCheck
  };
};
