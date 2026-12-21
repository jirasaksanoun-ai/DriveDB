/**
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
  // ===== Constants.gs =====
  /**
   * DriveDB - Internal Error Helpers & Constants
   * Trailing underscore hides internal symbols from GAS Library autocomplete.
   */
  var DriveDBInternal_ = DriveDBInternal_ || {};

  DriveDBInternal_.ENGINE_VERSION = '1.0.0';
  DriveDBInternal_.MANIFEST_FILE = 'manifest.json';
  DriveDBInternal_.TABLES_FOLDER = 'tables';
  DriveDBInternal_.DEFAULT_DB_NAME = 'DriveDB';
  DriveDBInternal_.DEFAULT_SHARD_SIZE = 1500;
  DriveDBInternal_.DEFAULT_LOCK_TIMEOUT_MS = 15000;
  DriveDBInternal_.CACHE_CHUNK_BYTES = 80000; // safe margin below GAS 100 KB limit
  DriveDBInternal_.CACHE_GZIP_THRESHOLD_BYTES = 40000; // compress L2 entries above ~40 KB
  DriveDBInternal_.CACHE_GZIP_PREFIX = 'gz:';
  DriveDBInternal_.CACHE_TTL_SEC = 21600;     // 6 hours max for CacheService
  DriveDBInternal_.BATCH_MAX_RETRIES = 3;
  DriveDBInternal_.BATCH_RETRY_BASE_MS = 200;
  DriveDBInternal_.DEFAULT_PROP_KEY = 'DRIVEDB_DEFAULT_FOLDER_ID';
  DriveDBInternal_.SHEET_EXPORT_PROP_PREFIX = 'ddb:sheet_export:';

  DriveDBInternal_.ERROR_CODES = {
    LOCK_TIMEOUT: 'LOCK_TIMEOUT',
    UNIQUE_VIOLATION: 'UNIQUE_VIOLATION',
    NOT_FOUND: 'NOT_FOUND',
    VALIDATION_ERROR: 'VALIDATION_ERROR',
    VERSION_CONFLICT: 'VERSION_CONFLICT',
    OWNER_CONFLICT: 'OWNER_CONFLICT',
    STORAGE_ERROR: 'STORAGE_ERROR',
    INVALID_ARGUMENT: 'INVALID_ARGUMENT'
  };

  /**
   * Create a standardized Error with a `.code` property.
   * @param {string} code
   * @param {string} message
   * @param {Object=} details
   * @returns {Error}
   */
  DriveDBInternal_.makeError = function (code, message, details) {
    var err = new Error('[' + code + '] ' + message);
    err.name = 'DriveDBError';
    err.code = code;
    if (details !== undefined) {
      err.details = details;
    }
    return err;
  };

  /**
   * Deep clone a JSON-serializable value.
   * @param {*} val
   * @returns {*}
   */
  DriveDBInternal_.clone = function (val) {
    if (val === undefined || val === null) return val;
    if (typeof val !== 'object') return val;
    return JSON.parse(JSON.stringify(val));
  };

  /**
   * Measure UTF-8 byte length in pure JS (avoids slow V8 <-> Java bridge in GAS Utilities.newBlob).
   * @param {string} str
   * @returns {number}
   */
  DriveDBInternal_.byteLength = function (str) {
    var len = 0;
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code <= 0x7f) len += 1;
      else if (code <= 0x7ff) len += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        len += 4;
        i++;
      } else len += 3;
    }
    return len;
  };

  /**
   * Shallow-clone a plain object (much faster than JSON round-trip for flat records).
   * @param {Object} obj
   * @returns {Object}
   */
  DriveDBInternal_.shallowClone = function (obj) {
    if (!obj || typeof obj !== 'object') return obj;
    var out = {};
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      out[k] = obj[k];
    }
    return out;
  };

  /**
   * Generate a UUID v4 string.
   * @returns {string}
   */
  DriveDBInternal_.uuid = function () {
    if (typeof Utilities !== 'undefined' && Utilities.getUuid) {
      return Utilities.getUuid();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  };

  /**
   * Generate an ISO timestamp string.
   * @returns {string}
   */
  DriveDBInternal_.nowIso = function () {
    return new Date().toISOString();
  };

  // ===== StorageAdapter.gs =====
  /**
   * DriveDB - StorageAdapter
   * Automatically uses Advanced Drive Service v3 (fast) when enabled,
   * and falls back seamlessly to DriveApp when not enabled.
   */
  var DriveDBInternal_ = DriveDBInternal_ || {};

  DriveDBInternal_.Storage = (function () {
    var driveV3Disabled_ = false;
    var rootFolderIdCache_ = null;

    function hasDriveV3_() {
      if (driveV3Disabled_) return false;
      return (
        typeof Drive !== 'undefined' &&
        Drive &&
        Drive.Files &&
        typeof Drive.Files.get === 'function' &&
        typeof Drive.Files.create === 'function' &&
        typeof Drive.Files.update === 'function'
      );
    }

    function isDriveV3DisabledError_(err) {
      if (!err) return false;
      var msg = err.message ? String(err.message) : String(err);
      return (
        msg.indexOf('has not been enabled') !== -1 ||
        msg.indexOf('has not been used in project') !== -1 ||
        msg.indexOf('accessNotConfigured') !== -1
      );
    }

    function createFolder(name, parentFolderId) {
      if (hasDriveV3_()) {
        try {
          var meta = {
            name: name,
            mimeType: 'application/vnd.google-apps.folder'
          };
          if (parentFolderId) {
            meta.parents = [parentFolderId];
          }
          var res = Drive.Files.create(meta, null, { fields: 'id,name' });
          return { id: res.id, name: res.name };
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          } else {
            throw err;
          }
        }
      }
      var parent = parentFolderId ? DriveApp.getFolderById(parentFolderId) : DriveApp.getRootFolder();
      var folder = parent.createFolder(name);
      return { id: folder.getId(), name: folder.getName() };
    }

    function findFolderByName(name, parentFolderId) {
      var escaped = String(name).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      if (hasDriveV3_()) {
        try {
          var q =
            "name = '" +
            escaped +
            "' and mimeType = 'application/vnd.google-apps.folder' and trashed = false";
          if (parentFolderId) {
            q += " and '" + parentFolderId + "' in parents";
          }
          var res = Drive.Files.list({
            q: q,
            pageSize: 5,
            fields: 'files(id,name)'
          });
          if (res && res.files && res.files.length > 0) {
            return { id: res.files[0].id, name: res.files[0].name };
          }
          return null;
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          } else {
            throw err;
          }
        }
      }
      var parent = parentFolderId ? DriveApp.getFolderById(parentFolderId) : DriveApp.getRootFolder();
      var it = parent.getFoldersByName(name);
      if (it.hasNext()) {
        var f = it.next();
        return { id: f.getId(), name: f.getName() };
      }
      return null;
    }

    function findFileByName(name, parentFolderId) {
      var escaped = String(name).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      if (hasDriveV3_()) {
        try {
          var q = "name = '" + escaped + "' and trashed = false";
          if (parentFolderId) {
            q += " and '" + parentFolderId + "' in parents";
          }
          var res = Drive.Files.list({
            q: q,
            pageSize: 5,
            fields: 'files(id,name)'
          });
          if (res && res.files && res.files.length > 0) {
            return { id: res.files[0].id, name: res.files[0].name };
          }
          return null;
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          } else {
            throw err;
          }
        }
      }
      var parent = parentFolderId ? DriveApp.getFolderById(parentFolderId) : DriveApp.getRootFolder();
      var it = parent.getFilesByName(name);
      if (it.hasNext()) {
        var f = it.next();
        return { id: f.getId(), name: f.getName() };
      }
      return null;
    }

    function createJsonFile(name, parentFolderId, data, serializedText) {
      var text = typeof serializedText === 'string' ? serializedText : JSON.stringify(data);
      if (hasDriveV3_()) {
        try {
          var blob = Utilities.newBlob(text, 'application/json', name);
          var meta = { name: name, mimeType: 'application/json' };
          if (parentFolderId) {
            meta.parents = [parentFolderId];
          }
          var created = Drive.Files.create(meta, blob, { fields: 'id,name' });
          return { id: created.id, name: created.name };
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          } else {
            throw err;
          }
        }
      }
      var parent = parentFolderId ? DriveApp.getFolderById(parentFolderId) : DriveApp.getRootFolder();
      var file = parent.createFile(name, text, MimeType.PLAIN_TEXT);
      return { id: file.getId(), name: file.getName() };
    }

    function readJsonFile(fileId) {
      if (hasDriveV3_()) {
        try {
          var content = Drive.Files.get(fileId, { alt: 'media' });
          if (typeof content === 'string') {
            return JSON.parse(content);
          }
          if (content && typeof content.getDataAsString === 'function') {
            return JSON.parse(content.getDataAsString());
          }
          // Some GAS Drive v3 wrappers already parse JSON responses into objects
          if (content && typeof content === 'object') {
            return DriveDBInternal_.clone(content);
          }
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          } else {
            // GAS Advanced Drive v3 throws HttpResponseException with Response Code: 200
            // when alt=media returns a top-level JSON array (e.g. shards, range indexes).
            var msg = err && err.message ? String(err.message) : '';
            if (msg.indexOf('Response Code: 200') === -1) {
              throw err;
            }
          }
        }
        try {
          return JSON.parse(DriveApp.getFileById(fileId).getBlob().getDataAsString());
        } catch (driveAppErr) {
          var daMsg = driveAppErr && driveAppErr.message ? String(driveAppErr.message) : String(driveAppErr);
          if (daMsg.indexOf('Access denied') !== -1) {
            throw DriveDBInternal_.makeError(
              DriveDBInternal_.ERROR_CODES.STORAGE_ERROR,
              'Access denied reading Drive file "' +
                fileId +
                '". Ensure this Google account has access to the DB folder (if signed in to multiple Google accounts, try an incognito window) or clear stale ScriptProperties.'
            );
          }
          throw driveAppErr;
        }
      }
      try {
        var text = DriveApp.getFileById(fileId).getBlob().getDataAsString();
        return JSON.parse(text);
      } catch (driveAppErr2) {
        var daMsg2 = driveAppErr2 && driveAppErr2.message ? String(driveAppErr2.message) : String(driveAppErr2);
        if (daMsg2.indexOf('Access denied') !== -1) {
          throw DriveDBInternal_.makeError(
            DriveDBInternal_.ERROR_CODES.STORAGE_ERROR,
            'Access denied reading Drive file "' +
              fileId +
              '". Ensure this Google account has access to the DB folder (if signed in to multiple Google accounts, try an incognito window) or clear stale ScriptProperties.'
          );
        }
        throw driveAppErr2;
      }
    }

    function writeJsonFile(fileId, data, serializedText) {
      var text = typeof serializedText === 'string' ? serializedText : JSON.stringify(data);
      if (hasDriveV3_()) {
        try {
          var blob = Utilities.newBlob(text, 'application/json');
          Drive.Files.update({}, fileId, blob, { fields: 'id' });
          return;
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          } else {
            throw err;
          }
        }
      }
      DriveApp.getFileById(fileId).setContent(text);
    }

    function canParallelHttp_() {
      return (
        hasDriveV3_() &&
        typeof UrlFetchApp !== 'undefined' &&
        UrlFetchApp &&
        typeof UrlFetchApp.fetchAll === 'function' &&
        typeof ScriptApp !== 'undefined' &&
        ScriptApp &&
        typeof ScriptApp.getOAuthToken === 'function'
      );
    }

    function isRetryableHttpCode_(code) {
      return code === 429 || (code >= 500 && code < 600);
    }

    function sleepBackoff_(attempt) {
      var baseMs = DriveDBInternal_.BATCH_RETRY_BASE_MS || 200;
      var delayMs = baseMs * Math.pow(2, attempt) + Math.floor(Math.random() * 50);
      if (typeof Utilities !== 'undefined' && Utilities && typeof Utilities.sleep === 'function') {
        Utilities.sleep(delayMs);
      }
    }

    /**
     * Read multiple JSON files concurrently using Drive REST API v3 + UrlFetchApp.fetchAll().
     * Retries only transient HTTP 429/5xx failures with exponential backoff before falling back
     * cleanly to sequential readJsonFile().
     * @param {string[]} fileIds
     * @returns {Object.<string, *>} map of fileId -> parsed JSON value
     */
    function readJsonFilesBatch(fileIds) {
      var result = {};
      if (!fileIds || fileIds.length === 0) return result;
      var uniqueIds = [];
      var seen = {};
      for (var u = 0; u < fileIds.length; u++) {
        var fid = fileIds[u];
        if (!fid || seen[fid]) continue;
        seen[fid] = true;
        uniqueIds.push(fid);
      }
      if (uniqueIds.length === 0) return result;
      if (uniqueIds.length === 1) {
        result[uniqueIds[0]] = readJsonFile(uniqueIds[0]);
        return result;
      }
      if (!canParallelHttp_()) {
        for (var s = 0; s < uniqueIds.length; s++) {
          result[uniqueIds[s]] = readJsonFile(uniqueIds[s]);
        }
        return result;
      }
      var token = ScriptApp.getOAuthToken();
      var pending = [];
      for (var i = 0; i < uniqueIds.length; i++) {
        pending.push({
          id: uniqueIds[i],
          req: {
            url:
              'https://www.googleapis.com/drive/v3/files/' +
              encodeURIComponent(uniqueIds[i]) +
              '?alt=media',
            method: 'get',
            headers: { Authorization: 'Bearer ' + token },
            muteHttpExceptions: true
          }
        });
      }
      var maxRetries = DriveDBInternal_.BATCH_MAX_RETRIES || 3;
      for (var attempt = 0; attempt <= maxRetries && pending.length > 0; attempt++) {
        if (attempt > 0) {
          sleepBackoff_(attempt - 1);
        }
        var reqs = [];
        for (var p = 0; p < pending.length; p++) {
          reqs.push(pending[p].req);
        }
        var responses;
        try {
          responses = UrlFetchApp.fetchAll(reqs);
        } catch (e) {
          if (attempt < maxRetries) {
            continue;
          }
          for (var f = 0; f < pending.length; f++) {
            result[pending[f].id] = readJsonFile(pending[f].id);
          }
          return result;
        }
        var nextPending = [];
        for (var r = 0; r < responses.length; r++) {
          var entry = pending[r];
          var code = responses[r].getResponseCode();
          if (code >= 200 && code < 300) {
            try {
              result[entry.id] = JSON.parse(responses[r].getContentText());
              continue;
            } catch (parseErr) {
              result[entry.id] = readJsonFile(entry.id);
              continue;
            }
          }
          if (isRetryableHttpCode_(code) && attempt < maxRetries) {
            nextPending.push(entry);
          } else {
            result[entry.id] = readJsonFile(entry.id);
          }
        }
        pending = nextPending;
      }
      return result;
    }

    /**
     * Write multiple existing JSON files concurrently using Drive REST API v3 + UrlFetchApp.fetchAll().
     * Retries only transient HTTP 429/5xx failures with exponential backoff before falling back
     * cleanly to sequential writeJsonFile().
     * @param {Array<{fileId: string, data?: *, serializedText?: string}>} items
     */
    function writeJsonFilesBatch(items) {
      if (!items || items.length === 0) return;
      if (items.length === 1) {
        writeJsonFile(items[0].fileId, items[0].data, items[0].serializedText);
        return;
      }
      if (!canParallelHttp_()) {
        for (var s = 0; s < items.length; s++) {
          writeJsonFile(items[s].fileId, items[s].data, items[s].serializedText);
        }
        return;
      }
      var token = ScriptApp.getOAuthToken();
      var pending = [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var text = typeof it.serializedText === 'string' ? it.serializedText : JSON.stringify(it.data);
        pending.push({
          item: it,
          text: text,
          req: {
            url:
              'https://www.googleapis.com/upload/drive/v3/files/' +
              encodeURIComponent(it.fileId) +
              '?uploadType=media&fields=id',
            method: 'patch',
            contentType: 'application/json; charset=UTF-8',
            headers: { Authorization: 'Bearer ' + token },
            payload: text,
            muteHttpExceptions: true
          }
        });
      }
      var maxRetries = DriveDBInternal_.BATCH_MAX_RETRIES || 3;
      for (var attempt = 0; attempt <= maxRetries && pending.length > 0; attempt++) {
        if (attempt > 0) {
          sleepBackoff_(attempt - 1);
        }
        var reqs = [];
        for (var p = 0; p < pending.length; p++) {
          reqs.push(pending[p].req);
        }
        var responses;
        try {
          responses = UrlFetchApp.fetchAll(reqs);
        } catch (e) {
          if (attempt < maxRetries) {
            continue;
          }
          for (var f = 0; f < pending.length; f++) {
            writeJsonFile(pending[f].item.fileId, pending[f].item.data, pending[f].text);
          }
          return;
        }
        var nextPending = [];
        for (var r = 0; r < responses.length; r++) {
          var entry = pending[r];
          var code = responses[r].getResponseCode();
          if (code >= 200 && code < 300) {
            continue;
          }
          if (isRetryableHttpCode_(code) && attempt < maxRetries) {
            nextPending.push(entry);
          } else {
            writeJsonFile(entry.item.fileId, entry.item.data, entry.text);
          }
        }
        pending = nextPending;
      }
    }

    var APP_PROPS_MAX_CHUNKS_ = 25;
    var APP_PROPS_CHUNK_LEN_ = 120;

    function isAsciiOnly_(str) {
      for (var i = 0; i < str.length; i++) {
        if (str.charCodeAt(i) > 127) return false;
      }
      return true;
    }

    function encodeMetaToAppProps_(text, version) {
      var needsUriEncode = !isAsciiOnly_(text);
      var encoded = needsUriEncode ? encodeURIComponent(text) : text;
      var maxTotal = APP_PROPS_MAX_CHUNKS_ * APP_PROPS_CHUNK_LEN_;
      if (encoded.length > maxTotal) return null;
      var chunks = Math.ceil(encoded.length / APP_PROPS_CHUNK_LEN_);
      var appProps = {
        mn: String(chunks),
        mv: version !== undefined && version !== null ? String(version) : '1',
        me: needsUriEncode ? '1' : '0'
      };
      for (var i = 0; i < chunks; i++) {
        appProps['m' + i] = encoded.slice(i * APP_PROPS_CHUNK_LEN_, (i + 1) * APP_PROPS_CHUNK_LEN_);
      }
      return appProps;
    }

    function decodeMetaFromAppProps_(appProps) {
      if (!appProps || !appProps.mn) return null;
      var count = parseInt(appProps.mn, 10);
      if (!count || count < 1 || count > APP_PROPS_MAX_CHUNKS_) return null;
      var joined = '';
      for (var i = 0; i < count; i++) {
        var part = appProps['m' + i];
        if (part === undefined || part === null) return null;
        joined += part;
      }
      try {
        var raw = appProps.me === '1' ? decodeURIComponent(joined) : joined;
        return JSON.parse(raw);
      } catch (e) {
        return null;
      }
    }

    /**
     * Fast metadata read for _meta.json:
     *  - Uses Drive API v3 metadata-only GET (fields=appProperties) when available.
     *  - Falls back cleanly to readJsonFile() (media download) if not stored in appProperties
     *    or when Drive v3 is unavailable.
     * @param {string} fileId
     * @returns {Object}
     */
    function readMetaFast(fileId) {
      if (hasDriveV3_()) {
        try {
          var metaRes = Drive.Files.get(fileId, { fields: 'appProperties' });
          if (metaRes && metaRes.appProperties) {
            var decoded = decodeMetaFromAppProps_(metaRes.appProperties);
            if (decoded) return decoded;
          }
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          }
        }
      }
      return readJsonFile(fileId);
    }

    /**
     * Fast Phase-2 commit pointer write for _meta.json:
     *  - When Drive API v3 is enabled and serialized meta fits inside appProperties budget
     *    (<= 25 chunks x 120 ASCII bytes), performs a metadata-only PATCH (~2.2x faster
     *    than uploadType=media on Google Drive).
     *  - Automatically falls back to writeJsonFile() (media upload) and clears mn if larger
     *    or if metadata PATCH fails / Drive v3 is disabled.
     * @param {string} fileId
     * @param {Object} data
     * @param {string=} serializedText
     */
    function writeMetaFast(fileId, data, serializedText) {
      var text = typeof serializedText === 'string' ? serializedText : JSON.stringify(data);
      if (hasDriveV3_()) {
        var appProps = encodeMetaToAppProps_(text, data && data.version);
        if (appProps) {
          try {
            if (
              typeof UrlFetchApp !== 'undefined' &&
              UrlFetchApp &&
              typeof UrlFetchApp.fetch === 'function' &&
              typeof ScriptApp !== 'undefined' &&
              ScriptApp &&
              typeof ScriptApp.getOAuthToken === 'function'
            ) {
              var token = ScriptApp.getOAuthToken();
              var res = UrlFetchApp.fetch(
                'https://www.googleapis.com/drive/v3/files/' +
                  encodeURIComponent(fileId) +
                  '?fields=id',
                {
                  method: 'patch',
                  contentType: 'application/json; charset=UTF-8',
                  headers: { Authorization: 'Bearer ' + token },
                  payload: JSON.stringify({ appProperties: appProps }),
                  muteHttpExceptions: true
                }
              );
              var code = res.getResponseCode();
              if (code >= 200 && code < 300) {
                return;
              }
            } else {
              Drive.Files.update({ appProperties: appProps }, fileId, null, { fields: 'id' });
              return;
            }
          } catch (err) {
            if (isDriveV3DisabledError_(err)) {
              driveV3Disabled_ = true;
            }
          }
        } else {
          // Meta outgrew appProperties budget: write file content & clear stale appProperties pointer
          writeJsonFile(fileId, data, text);
          try {
            Drive.Files.update({ appProperties: { mn: null } }, fileId, null, { fields: 'id' });
          } catch (clearErr) {
            // ignore cleanup failure
          }
          return;
        }
      }
      writeJsonFile(fileId, data, text);
    }

    function trashFile(fileId) {
      if (hasDriveV3_()) {
        try {
          Drive.Files.update({ trashed: true }, fileId, null, { fields: 'id,trashed' });
          return;
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          } else {
            throw err;
          }
        }
      }
      DriveApp.getFileById(fileId).setTrashed(true);
    }

    function getFileParentId(fileId) {
      if (hasDriveV3_()) {
        try {
          var res = Drive.Files.get(fileId, { fields: 'parents' });
          if (res && res.parents && res.parents.length > 0) {
            return res.parents[0];
          }
          return null;
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          } else {
            throw err;
          }
        }
      }
      var file = DriveApp.getFileById(fileId);
      var parents = file.getParents();
      if (parents.hasNext()) {
        return parents.next().getId();
      }
      return null;
    }

    function getFileName(fileId) {
      if (hasDriveV3_()) {
        try {
          var res = Drive.Files.get(fileId, { fields: 'name' });
          return res && res.name ? String(res.name) : null;
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          } else {
            throw err;
          }
        }
      }
      var file = DriveApp.getFileById(fileId);
      var name = file && typeof file.getName === 'function' ? file.getName() : null;
      return name ? String(name) : null;
    }

    function getRootFolderId() {
      if (rootFolderIdCache_) return rootFolderIdCache_;
      if (hasDriveV3_()) {
        try {
          var res = Drive.Files.get('root', { fields: 'id' });
          if (res && res.id) {
            rootFolderIdCache_ = res.id;
            return rootFolderIdCache_;
          }
        } catch (err) {
          if (isDriveV3DisabledError_(err)) {
            driveV3Disabled_ = true;
          }
        }
      }
      try {
        rootFolderIdCache_ = DriveApp.getRootFolder().getId();
        return rootFolderIdCache_;
      } catch (e) {
        return null;
      }
    }

    function getDriverName() {
      return hasDriveV3_() ? 'drive_v3' : 'drive_app';
    }

    return {
      createFolder: createFolder,
      findFolderByName: findFolderByName,
      findFileByName: findFileByName,
      createJsonFile: createJsonFile,
      readJsonFile: readJsonFile,
      readJsonFilesBatch: readJsonFilesBatch,
      readMetaFast: readMetaFast,
      writeJsonFile: writeJsonFile,
      writeJsonFilesBatch: writeJsonFilesBatch,
      writeMetaFast: writeMetaFast,
      trashFile: trashFile,
      getFileParentId: getFileParentId,
      getFileName: getFileName,
      getRootFolderId: getRootFolderId,
      getDriverName: getDriverName
    };
  })();

  // ===== CacheLayer.gs =====
  /**
   * DriveDB - 2-Layer Cache (L1 Execution RAM + L2 Chunked CacheService)
   * Safely splits large JSON strings into <= 80 KB chunks (below GAS 100 KB limit)
   * and namespaces keys by dbId + version to prevent collisions.
   */
  var DriveDBInternal_ = DriveDBInternal_ || {};

  DriveDBInternal_.createCache = function (dbId, enabled) {
    var ram = {};
    var chunkCounts = {};
    var isEnabled = enabled !== false;
    var scriptCache = null;

    function getScriptCache_() {
      if (!isEnabled) return null;
      if (scriptCache) return scriptCache;
      if (typeof CacheService !== 'undefined' && CacheService.getScriptCache) {
        scriptCache = CacheService.getScriptCache();
      }
      return scriptCache;
    }

    function makeKey_(key) {
      return 'ddb:' + dbId + ':' + key;
    }

    function canGzip_() {
      return (
        typeof Utilities !== 'undefined' &&
        Utilities &&
        typeof Utilities.newBlob === 'function' &&
        typeof Utilities.gzip === 'function' &&
        typeof Utilities.ungzip === 'function' &&
        typeof Utilities.base64Encode === 'function' &&
        typeof Utilities.base64Decode === 'function'
      );
    }

    function encodeForL2_(text) {
      var threshold = DriveDBInternal_.CACHE_GZIP_THRESHOLD_BYTES || 40000;
      var prefix = DriveDBInternal_.CACHE_GZIP_PREFIX || 'gz:';
      if (!canGzip_() || text.length < Math.floor(threshold / 3)) {
        return text;
      }
      if (DriveDBInternal_.byteLength(text) <= threshold) {
        return text;
      }
      try {
        var gzBlob = Utilities.gzip(Utilities.newBlob(text, 'application/json'));
        var encoded = prefix + Utilities.base64Encode(gzBlob.getBytes());
        return encoded.length < text.length ? encoded : text;
      } catch (e) {
        return text;
      }
    }

    function decodeFromL2_(raw) {
      var prefix = DriveDBInternal_.CACHE_GZIP_PREFIX || 'gz:';
      if (raw.indexOf(prefix) === 0 && canGzip_()) {
        var bytes = Utilities.base64Decode(raw.slice(prefix.length));
        var jsonText = Utilities.ungzip(Utilities.newBlob(bytes, 'application/x-gzip')).getDataAsString('UTF-8');
        return JSON.parse(jsonText);
      }
      return JSON.parse(raw);
    }

    /**
     * Split a string into chunks that each fit within CACHE_CHUNK_BYTES (UTF-8 safe).
     * @param {string} str
     * @returns {string[]}
     */
    function splitIntoChunks_(str) {
      var maxBytes = DriveDBInternal_.CACHE_CHUNK_BYTES;
      var step = Math.floor(maxBytes / 3);
      // Fast path: BMP chars take at most 3 bytes each, so length <= step guarantees fit
      if (str.length <= step) {
        return [str];
      }
      if (DriveDBInternal_.byteLength(str) <= maxBytes) {
        return [str];
      }
      var chunks = [];
      // Conservative char step (~3 bytes/char for Thai/Unicode safety, then trim if needed)
      var pos = 0;
      while (pos < str.length) {
        var end = Math.min(pos + step, str.length);
        var slice = str.slice(pos, end);
        while (DriveDBInternal_.byteLength(slice) > maxBytes && end > pos + 1) {
          end = pos + Math.floor((end - pos) * 0.8);
          slice = str.slice(pos, end);
        }
        chunks.push(slice);
        pos = end;
      }
      return chunks;
    }

    function loadFromL2_(fullKey) {
      var cache = getScriptCache_();
      if (!cache) return undefined;
      try {
        // Single RPC covers both single-key fast path (<= 80 KB) and chunked metadata lookup
        var probe = cache.getAll([fullKey, fullKey + ':m']);
        if (probe[fullKey] !== undefined && probe[fullKey] !== null) {
          var singleParsed = decodeFromL2_(probe[fullKey]);
          ram[fullKey] = singleParsed;
          return singleParsed;
        }
        var metaRaw = probe[fullKey + ':m'];
        if (!metaRaw) return undefined;
        var count = parseInt(metaRaw, 10);
        if (!count || count < 1) return undefined;
        var keys = [];
        for (var i = 0; i < count; i++) {
          keys.push(fullKey + ':' + i);
        }
        var parts = cache.getAll(keys);
        var joined = '';
        for (var j = 0; j < count; j++) {
          var part = parts[keys[j]];
          if (part === undefined || part === null) {
            return undefined; // evicted chunk -> treat as cache miss
          }
          joined += part;
        }
        if (count > 0) chunkCounts[fullKey] = count;
        var parsed = decodeFromL2_(joined);
        ram[fullKey] = parsed;
        return parsed;
      } catch (e) {
        return undefined;
      }
    }

    /**
     * Read-only internal cache lookup returning the L1 RAM reference directly (zero clone).
     * Callers MUST NOT mutate the returned object.
     */
    function getRef(key) {
      if (!isEnabled) return null;
      var fullKey = makeKey_(key);
      if (Object.prototype.hasOwnProperty.call(ram, fullKey)) {
        return ram[fullKey];
      }
      var loaded = loadFromL2_(fullKey);
      return loaded === undefined ? null : loaded;
    }

    function get(key) {
      var val = getRef(key);
      return val === null ? null : DriveDBInternal_.clone(val);
    }

    function set(key, value, ttlSec, preSerializedText, skipL1Clone) {
      if (!isEnabled) return;
      var fullKey = makeKey_(key);
      var text = null;
      var cache = getScriptCache_();
      if (cache) {
        try {
          text = typeof preSerializedText === 'string' ? preSerializedText : JSON.stringify(value);
          // Skip redundant JSON.parse() for internal immutable/freshly-committed objects
          ram[fullKey] = skipL1Clone ? value : JSON.parse(text);
          var chunks = splitIntoChunks_(encodeForL2_(text));
          var ttl = ttlSec || DriveDBInternal_.CACHE_TTL_SEC;
          if (chunks.length === 1) {
            // Single-key fast path: avoids storing/reading separate :m metadata key
            var singleMap = {};
            singleMap[fullKey] = chunks[0];
            if (chunkCounts[fullKey]) {
              var staleKeys = [fullKey + ':m'];
              for (var sc = 0; sc < chunkCounts[fullKey]; sc++) {
                staleKeys.push(fullKey + ':' + sc);
              }
              cache.removeAll(staleKeys);
              delete chunkCounts[fullKey];
            }
            cache.putAll(singleMap, ttl);
          } else if (chunks.length <= 25) {
            // Skip CacheService if insanely large (> 25 chunks ~2 MB) to avoid quota waste
            var map = {};
            map[fullKey + ':m'] = String(chunks.length);
            for (var i = 0; i < chunks.length; i++) {
              map[fullKey + ':' + i] = chunks[i];
            }
            chunkCounts[fullKey] = chunks.length;
            // Remove any previous single-key entry so chunked data is never shadowed
            cache.removeAll([fullKey]);
            cache.putAll(map, ttl);
          }
        } catch (e) {
          if (!Object.prototype.hasOwnProperty.call(ram, fullKey)) {
            ram[fullKey] = skipL1Clone ? value : DriveDBInternal_.clone(value);
          }
        }
        return;
      }
      if (skipL1Clone) {
        ram[fullKey] = value;
        return;
      }
      ram[fullKey] =
        typeof preSerializedText === 'string'
          ? JSON.parse(preSerializedText)
          : DriveDBInternal_.clone(value);
    }

    /**
     * Batch-write multiple cache entries into L1 RAM and L2 CacheService using
     * a single cache.putAll() RPC (and at most one cache.removeAll() for stale keys).
     * Each entry: { key: string, value: *, text?: string, skipL1Clone?: boolean }
     * @param {Array.<Object>} entries
     * @param {number=} ttlSec
     */
    function setMany(entries, ttlSec) {
      if (!isEnabled || !entries || entries.length === 0) return;
      if (entries.length === 1) {
        var one = entries[0];
        set(one.key, one.value, ttlSec, one.text, one.skipL1Clone);
        return;
      }
      var cache = getScriptCache_();
      var ttl = ttlSec || DriveDBInternal_.CACHE_TTL_SEC;
      var putMap = {};
      var hasPut = false;
      var staleKeys = [];
      var staged = [];

      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (!entry) continue;
        var fullKey = makeKey_(entry.key);
        var text = typeof entry.text === 'string' ? entry.text : JSON.stringify(entry.value);
        ram[fullKey] = entry.skipL1Clone ? entry.value : JSON.parse(text);
        staged.push({ fullKey: fullKey, value: entry.value, text: text, skipL1Clone: entry.skipL1Clone });
        if (!cache) continue;
        try {
          var chunks = splitIntoChunks_(encodeForL2_(text));
          if (chunks.length === 1) {
            putMap[fullKey] = chunks[0];
            hasPut = true;
            if (chunkCounts[fullKey]) {
              staleKeys.push(fullKey + ':m');
              for (var sc = 0; sc < chunkCounts[fullKey]; sc++) {
                staleKeys.push(fullKey + ':' + sc);
              }
              delete chunkCounts[fullKey];
            }
          } else if (chunks.length <= 25) {
            putMap[fullKey + ':m'] = String(chunks.length);
            for (var c = 0; c < chunks.length; c++) {
              putMap[fullKey + ':' + c] = chunks[c];
            }
            chunkCounts[fullKey] = chunks.length;
            staleKeys.push(fullKey);
            hasPut = true;
          }
        } catch (e) {
          // L1 RAM is already updated above
        }
      }

      if (!cache) return;
      try {
        if (staleKeys.length > 0) {
          cache.removeAll(staleKeys);
        }
        if (hasPut) {
          cache.putAll(putMap, ttl);
        }
      } catch (e2) {
        // L1 RAM already holds committed values; L2 miss will safely re-read from Drive
      }
    }

    function remove(key) {
      var fullKey = makeKey_(key);
      delete ram[fullKey];
      var cache = getScriptCache_();
      if (!cache) return;
      try {
        var metaRaw = cache.get(fullKey + ':m');
        var keys = [fullKey, fullKey + ':m'];
        if (metaRaw) {
          var count = parseInt(metaRaw, 10);
          for (var i = 0; i < count; i++) {
            keys.push(fullKey + ':' + i);
          }
        }
        cache.removeAll(keys);
      } catch (e) {
        // ignore
      }
    }

    function clearRam() {
      ram = {};
    }

    function evictRam(key) {
      delete ram[makeKey_(key)];
    }

    function hasRam(key) {
      if (!isEnabled) return false;
      return Object.prototype.hasOwnProperty.call(ram, makeKey_(key));
    }

    /**
     * Batch-load multiple keys from L2 CacheService into L1 RAM in 1 round-trip
     * (plus at most 1 extra round-trip if any key is chunked > 80 KB).
     * @param {string[]} keys
     */
    function prefetch(keys) {
      if (!isEnabled || !keys || keys.length === 0) return;
      var cache = getScriptCache_();
      if (!cache) return;
      var missing = [];
      var probeKeys = [];
      var seen = {};
      for (var i = 0; i < keys.length; i++) {
        var fullKey = makeKey_(keys[i]);
        if (seen[fullKey] || Object.prototype.hasOwnProperty.call(ram, fullKey)) continue;
        seen[fullKey] = true;
        missing.push(fullKey);
        probeKeys.push(fullKey);
        probeKeys.push(fullKey + ':m');
      }
      if (missing.length === 0) return;
      try {
        var probe = cache.getAll(probeKeys);
        var chunkMeta = [];
        var allChunkKeys = [];
        for (var m = 0; m < missing.length; m++) {
          var fk = missing[m];
          if (probe[fk] !== undefined && probe[fk] !== null) {
            try {
              ram[fk] = decodeFromL2_(probe[fk]);
            } catch (pe) {
              // ignore corrupted single entry
            }
            continue;
          }
          var metaRaw = probe[fk + ':m'];
          if (!metaRaw) continue;
          var count = parseInt(metaRaw, 10);
          if (!count || count < 1) continue;
          var partKeys = [];
          for (var c = 0; c < count; c++) {
            var pk = fk + ':' + c;
            partKeys.push(pk);
            allChunkKeys.push(pk);
          }
          chunkMeta.push({ fullKey: fk, partKeys: partKeys });
        }
        if (allChunkKeys.length === 0) return;
        var parts = cache.getAll(allChunkKeys);
        for (var cm = 0; cm < chunkMeta.length; cm++) {
          var entry = chunkMeta[cm];
          var joined = '';
          var complete = true;
          for (var p = 0; p < entry.partKeys.length; p++) {
            var part = parts[entry.partKeys[p]];
            if (part === undefined || part === null) {
              complete = false;
              break;
            }
            joined += part;
          }
          if (complete) {
            try {
              ram[entry.fullKey] = decodeFromL2_(joined);
            } catch (pe2) {
              // ignore corrupted chunked entry
            }
          }
        }
      } catch (e) {
        // ignore prefetch errors; normal get/getRef will fall back cleanly
      }
    }

    return {
      get: get,
      getRef: getRef,
      set: set,
      setMany: setMany,
      remove: remove,
      clearRam: clearRam,
      evictRam: evictRam,
      hasRam: hasRam,
      prefetch: prefetch
    };
  };

  // ===== IndexEngine.gs =====
  /**
   * DriveDB - IndexEngine
   * Supports 4 index types:
   *  - Primary Key index:  { id: [shardNo, arrayPos] }
   *  - Unique index:       { valueKey: id }
   *  - Inverted index:     { valueKey: [id1, id2, ...] }
   *  - Range index:        sorted array [[comparableValue, id], ...]
   */
  var DriveDBInternal_ = DriveDBInternal_ || {};

  DriveDBInternal_.IndexEngine = (function () {
    function isNullish_(v) {
      return v === undefined || v === null;
    }

    function toKey_(v) {
      if (isNullish_(v)) return '__NULL__';
      if (typeof v === 'object') return JSON.stringify(v);
      return String(v);
    }

    function toComparable_(v) {
      if (isNullish_(v)) return null;
      if (typeof v === 'number') return v;
      if (v instanceof Date) return v.getTime();
      return String(v);
    }

    function compareVals_(a, b) {
      if (a === b) return 0;
      if (typeof a === 'number' && typeof b === 'number') {
        return a < b ? -1 : 1;
      }
      var sa = String(a);
      var sb = String(b);
      return sa < sb ? -1 : 1;
    }

    function comparePair_(a, b) {
      var c = compareVals_(a[0], b[0]);
      if (c !== 0) return c;
      return String(a[1]) < String(b[1]) ? -1 : String(a[1]) > String(b[1]) ? 1 : 0;
    }

    /**
     * Binary search lower bound for value in sorted [[val, id], ...] array.
     */
    function lowerBound_(arr, target) {
      var lo = 0;
      var hi = arr.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (compareVals_(arr[mid][0], target) < 0) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      return lo;
    }

    /**
     * Binary search upper bound for value in sorted [[val, id], ...] array.
     */
    function upperBound_(arr, target) {
      var lo = 0;
      var hi = arr.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (compareVals_(arr[mid][0], target) <= 0) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      return lo;
    }

    function rangeInsert_(arr, val, id) {
      var cVal = toComparable_(val);
      if (cVal === null) return;
      var pair = [cVal, String(id)];
      var lo = 0;
      var hi = arr.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (comparePair_(arr[mid], pair) < 0) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      arr.splice(lo, 0, pair);
    }

    function rangeRemove_(arr, val, id) {
      var cVal = toComparable_(val);
      if (cVal === null) return;
      var sid = String(id);
      var lo = lowerBound_(arr, cVal);
      for (var i = lo; i < arr.length && compareVals_(arr[i][0], cVal) === 0; i++) {
        if (String(arr[i][1]) === sid) {
          arr.splice(i, 1);
          return;
        }
      }
    }

    function rangeQuery_(arr, cond, sliceOpts) {
      var start = 0;
      var end = arr.length;
      if (cond.gt !== undefined) {
        start = Math.max(start, upperBound_(arr, toComparable_(cond.gt)));
      }
      if (cond.gte !== undefined) {
        start = Math.max(start, lowerBound_(arr, toComparable_(cond.gte)));
      }
      if (cond.lt !== undefined) {
        end = Math.min(end, lowerBound_(arr, toComparable_(cond.lt)));
      }
      if (cond.lte !== undefined) {
        end = Math.min(end, upperBound_(arr, toComparable_(cond.lte)));
      }
      var ids = [];
      if (sliceOpts && sliceOpts.limit !== undefined) {
        var offset = sliceOpts.offset || 0;
        var limit = sliceOpts.limit;
        if (limit <= 0 || start >= end) return ids;
        if (sliceOpts.desc) {
          var dEnd = Math.max(start, end - offset);
          var dStart = Math.max(start, dEnd - limit);
          for (var d = dEnd - 1; d >= dStart; d--) {
            ids.push(arr[d][1]);
          }
        } else {
          var aStart = Math.min(end, start + offset);
          var aEnd = Math.min(end, aStart + limit);
          for (var a = aStart; a < aEnd; a++) {
            ids.push(arr[a][1]);
          }
        }
        return ids;
      }
      for (var i = start; i < end; i++) {
        ids.push(arr[i][1]);
      }
      return ids;
    }

    function invertedAdd_(idx, val, id, skipDupCheck) {
      if (isNullish_(val)) return;
      var key = toKey_(val);
      var sid = String(id);
      if (!idx[key]) {
        idx[key] = [sid];
        return;
      }
      if (!skipDupCheck && idx[key].indexOf(sid) !== -1) {
        return;
      }
      idx[key].push(sid);
    }

    function invertedRemove_(idx, val, id) {
      if (isNullish_(val)) return;
      var key = toKey_(val);
      var list = idx[key];
      if (!list) return;
      var sid = String(id);
      var pos = list.indexOf(sid);
      if (pos !== -1) {
        list.splice(pos, 1);
      }
      if (list.length === 0) {
        delete idx[key];
      }
    }

    function uniqueCheck_(idx, val, ignoreId) {
      if (isNullish_(val)) return;
      var key = toKey_(val);
      var existing = idx[key];
      if (existing !== undefined && String(existing) !== String(ignoreId)) {
        throw DriveDBInternal_.makeError(
          DriveDBInternal_.ERROR_CODES.UNIQUE_VIOLATION,
          'Duplicate unique value: ' + key,
          { value: val, existingId: existing }
        );
      }
    }

    function uniqueSet_(idx, val, id) {
      if (isNullish_(val)) return;
      idx[toKey_(val)] = String(id);
    }

    function uniqueRemove_(idx, val, id) {
      if (isNullish_(val)) return;
      var key = toKey_(val);
      if (idx[key] !== undefined && String(idx[key]) === String(id)) {
        delete idx[key];
      }
    }

    function intersectIds_(lists) {
      if (!lists || lists.length === 0) return null;
      lists.sort(function (a, b) {
        return a.length - b.length;
      });
      if (lists[0].length === 0) return [];
      var set = {};
      for (var i = 0; i < lists[0].length; i++) {
        set[lists[0][i]] = true;
      }
      for (var l = 1; l < lists.length; l++) {
        var nextSet = {};
        var current = lists[l];
        for (var j = 0; j < current.length; j++) {
          var id = current[j];
          if (set[id]) nextSet[id] = true;
        }
        set = nextSet;
      }
      return Object.keys(set);
    }

    function matchesFilter_(record, filter) {
      if (!filter) return true;
      var fields = Object.keys(filter);
      for (var i = 0; i < fields.length; i++) {
        var field = fields[i];
        var expected = filter[field];
        var actual = record[field];
        if (expected !== null && typeof expected === 'object' && !(expected instanceof Date)) {
          if (expected.eq !== undefined && actual !== expected.eq) return false;
          if (expected.ne !== undefined && actual === expected.ne) return false;
          if (expected.in !== undefined && expected.in.indexOf(actual) === -1) return false;
          if (
            expected.gt !== undefined ||
            expected.gte !== undefined ||
            expected.lt !== undefined ||
            expected.lte !== undefined
          ) {
            var cActual = toComparable_(actual);
            if (cActual === null) return false;
            if (expected.gt !== undefined && !(cActual > toComparable_(expected.gt))) return false;
            if (expected.gte !== undefined && !(cActual >= toComparable_(expected.gte))) return false;
            if (expected.lt !== undefined && !(cActual < toComparable_(expected.lt))) return false;
            if (expected.lte !== undefined && !(cActual <= toComparable_(expected.lte))) return false;
          }
          if (expected.contains !== undefined) {
            if (isNullish_(actual) || String(actual).toLowerCase().indexOf(String(expected.contains).toLowerCase()) === -1) {
              return false;
            }
          }
          if (expected.startsWith !== undefined) {
            if (isNullish_(actual) || String(actual).toLowerCase().indexOf(String(expected.startsWith).toLowerCase()) !== 0) {
              return false;
            }
          }
        } else {
          if (actual !== expected) return false;
        }
      }
      return true;
    }

    return {
      toKey: toKey_,
      toComparable: toComparable_,
      compareVals: compareVals_,
      comparePair: comparePair_,
      rangeInsert: rangeInsert_,
      rangeRemove: rangeRemove_,
      rangeQuery: rangeQuery_,
      invertedAdd: invertedAdd_,
      invertedRemove: invertedRemove_,
      uniqueCheck: uniqueCheck_,
      uniqueSet: uniqueSet_,
      uniqueRemove: uniqueRemove_,
      intersectIds: intersectIds_,
      matchesFilter: matchesFilter_
    };
  })();

  // ===== Table.gs =====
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

  // ===== SheetBridge.gs =====
  /**
   * DriveDB - SheetBridge
   * Import/Export between Google Sheets and DriveDB tables.
   *
   * Option 1 (Zero-Impact Read-Only View):
   *   - Use `syncViewToSheet()` or `exportToSheet(..., { onlyIfChanged: true })`
   *     from a Time-driven trigger or manual menu button.
   *   - Checks cached `_meta.json` version before reading shards or touching SpreadsheetApp.
   */
  var DriveDBInternal_ = DriveDBInternal_ || {};

  DriveDBInternal_.SheetBridge = (function () {
    var EXPORT_STATE_PREFIX = DriveDBInternal_.SHEET_EXPORT_PROP_PREFIX || 'ddb:sheet_export:';

    function getProps_() {
      if (typeof PropertiesService === 'undefined') return null;
      if (
        typeof SpreadsheetApp !== 'undefined' &&
        SpreadsheetApp.getActiveSpreadsheet &&
        PropertiesService.getDocumentProperties
      ) {
        try {
          if (SpreadsheetApp.getActiveSpreadsheet()) {
            var docProps = PropertiesService.getDocumentProperties();
            if (docProps) return docProps;
          }
        } catch (e) {
          // fall through to ScriptProperties
        }
      }
      if (PropertiesService.getScriptProperties) {
        return PropertiesService.getScriptProperties();
      }
      return null;
    }

    function exportStateKey_(tableName, spreadsheetId, sheetName) {
      return EXPORT_STATE_PREFIX + tableName + ':' + spreadsheetId + ':' + sheetName;
    }

    function readExportState_(key) {
      var props = getProps_();
      if (!props) return null;
      try {
        var raw = props.getProperty(key);
        return raw ? JSON.parse(raw) : null;
      } catch (e) {
        return null;
      }
    }

    function writeExportState_(key, state) {
      var props = getProps_();
      if (!props) return;
      try {
        props.setProperty(key, JSON.stringify(state));
      } catch (e) {
        // ignore property errors
      }
    }

    function normalizeColumns_(columnsOpt, rows) {
      if (Array.isArray(columnsOpt) && columnsOpt.length > 0) {
        return columnsOpt.map(function (col) {
          if (typeof col === 'string') {
            return { key: col, label: col };
          }
          return {
            key: String(col.key),
            label: col.label !== undefined ? String(col.label) : String(col.key)
          };
        });
      }
      var headerSet = {};
      var cols = [];
      for (var i = 0; i < rows.length; i++) {
        var keys = Object.keys(rows[i]);
        for (var k = 0; k < keys.length; k++) {
          if (!headerSet[keys[k]]) {
            headerSet[keys[k]] = true;
            cols.push({ key: keys[k], label: keys[k] });
          }
        }
      }
      return cols;
    }

    function getTableVersion_(table) {
      if (table && typeof table.getVersion === 'function') {
        return table.getVersion();
      }
      return null;
    }

    function resolveSpreadsheet_(spreadsheetId) {
      if (spreadsheetId) {
        return SpreadsheetApp.openById(spreadsheetId);
      }
      if (typeof SpreadsheetApp !== 'undefined' && typeof SpreadsheetApp.getActiveSpreadsheet === 'function') {
        var active = SpreadsheetApp.getActiveSpreadsheet();
        if (active) return active;
      }
      throw DriveDBInternal_.makeError(
        DriveDBInternal_.ERROR_CODES.INVALID_ARGUMENT,
        'spreadsheetId is required when not running inside a Sheet-bound script'
      );
    }

    function importFromSheet(table, spreadsheetId, sheetName, options) {
      var ss = resolveSpreadsheet_(spreadsheetId);
      var sheet = sheetName ? ss.getSheetByName(sheetName) : ss.getSheets()[0];
      if (!sheet) {
        throw DriveDBInternal_.makeError(
          DriveDBInternal_.ERROR_CODES.NOT_FOUND,
          'Sheet "' + sheetName + '" not found'
        );
      }
      var values = sheet.getDataRange().getValues();
      if (values.length < 2) return { imported: 0 };

      var headers = values[0].map(function (h) {
        return String(h).trim();
      });
      var batchSize = (options && options.batchSize) || 500;
      var total = 0;
      var batch = [];

      for (var r = 1; r < values.length; r++) {
        var row = values[r];
        var obj = {};
        var hasData = false;
        for (var c = 0; c < headers.length; c++) {
          var key = headers[c];
          if (!key) continue;
          var val = row[c];
          if (val !== '' && val !== null && val !== undefined) hasData = true;
          obj[key] = val instanceof Date ? val.toISOString() : val;
        }
        if (!hasData) continue;
        batch.push(obj);
        if (batch.length >= batchSize) {
          table.insertMany(batch);
          total += batch.length;
          batch = [];
        }
      }
      if (batch.length > 0) {
        table.insertMany(batch);
        total += batch.length;
      }
      return { imported: total };
    }

    function exportToSheet(table, spreadsheetId, sheetName, filter, options) {
      var opts = options || {};
      var ss = resolveSpreadsheet_(spreadsheetId);
      var resolvedSpreadsheetId = spreadsheetId || (typeof ss.getId === 'function' ? ss.getId() : 'active');
      var targetName = sheetName || table.name;
      var stateKey = exportStateKey_(table.name, resolvedSpreadsheetId, targetName);
      var prevState = readExportState_(stateKey);
      var currentVersion = getTableVersion_(table);
      var onlyIfChanged = opts.onlyIfChanged === true;

      if (onlyIfChanged && currentVersion !== null) {
        var lastVersion =
          opts.lastVersion !== undefined
            ? opts.lastVersion
            : prevState
              ? prevState.version
              : undefined;
        if (lastVersion !== undefined && lastVersion === currentVersion) {
          return {
            exported: 0,
            columns: prevState ? prevState.cols || 0 : 0,
            version: currentVersion,
            skipped: true,
            reason: 'unchanged'
          };
        }
      }

      var sheet = ss.getSheetByName(targetName);
      if (!sheet) {
        sheet = ss.insertSheet(targetName);
      }

      var queryOpts = {};
      if (opts.orderBy !== undefined) queryOpts.orderBy = opts.orderBy;
      if (opts.order !== undefined) queryOpts.order = opts.order;
      if (opts.offset !== undefined) queryOpts.offset = opts.offset;
      if (opts.limit !== undefined) queryOpts.limit = opts.limit;
      if (opts.select !== undefined) queryOpts.select = opts.select;

      var rows = table.where(filter || {}, queryOpts);
      var startRow = opts.startRow >= 1 ? opts.startRow : 1;
      var startCol = opts.startCol >= 1 ? opts.startCol : 1;
      var preserveOutside = opts.preserveOutside === true;

      var columns = normalizeColumns_(opts.columns, rows);
      var headerLabels = columns.map(function (c) {
        return c.label;
      });

      if (rows.length === 0 && columns.length === 0) {
        if (!preserveOutside) {
          sheet.clearContents();
        } else if (prevState && prevState.rows > 0 && prevState.cols > 0) {
          sheet.getRange(startRow, startCol, prevState.rows, prevState.cols).clearContent();
        }
        if (currentVersion !== null) {
          writeExportState_(stateKey, { version: currentVersion, rows: 0, cols: 0 });
        }
        return { exported: 0, columns: 0, version: currentVersion, skipped: false };
      }

      var matrix = [headerLabels];
      for (var r = 0; r < rows.length; r++) {
        var line = [];
        for (var c = 0; c < columns.length; c++) {
          var v = rows[r][columns[c].key];
          if (v === undefined || v === null) line.push('');
          else if (typeof v === 'object') line.push(JSON.stringify(v));
          else line.push(v);
        }
        matrix.push(line);
      }

      if (preserveOutside) {
        if (prevState && prevState.rows > 0 && prevState.cols > 0) {
          var clearRows = Math.max(prevState.rows, matrix.length);
          var clearCols = Math.max(prevState.cols, columns.length);
          sheet.getRange(startRow, startCol, clearRows, clearCols).clearContent();
        }
      } else {
        sheet.clearContents();
      }

      sheet.getRange(startRow, startCol, matrix.length, columns.length).setValues(matrix);

      if (opts.freezeHeader === true && typeof sheet.setFrozenRows === 'function') {
        sheet.setFrozenRows(startRow);
      }

      if (currentVersion !== null) {
        writeExportState_(stateKey, {
          version: currentVersion,
          rows: matrix.length,
          cols: columns.length
        });
      }

      return {
        exported: rows.length,
        columns: columns.length,
        version: currentVersion,
        skipped: false
      };
    }

    function syncViewToSheet(table, spreadsheetId, sheetName, filter, options) {
      var base = options ? DriveDBInternal_.clone(options) : {};
      if (base.onlyIfChanged === undefined) base.onlyIfChanged = true;
      if (base.freezeHeader === undefined) base.freezeHeader = true;
      if (base.preserveOutside === undefined) base.preserveOutside = true;
      return exportToSheet(table, spreadsheetId, sheetName, filter, base);
    }

    var PK_CANDIDATES_ = ['id', '_id', 'uuid', 'uid', 'code', 'key'];

    function normalizeTableName_(sheetName, tableNamesMap) {
      if (tableNamesMap && tableNamesMap[sheetName]) {
        return String(tableNamesMap[sheetName]);
      }
      return String(sheetName).trim();
    }

    function makeSheetSlug_(sheetName) {
      var slug = String(sheetName)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
      return slug || 'sheet';
    }

    function resolveHeaderInfo_(rawHeaderRow) {
      var seen = {};
      var headers = [];
      var duplicates = [];
      var blankCount = 0;

      for (var c = 0; c < rawHeaderRow.length; c++) {
        var h = String(rawHeaderRow[c] === null || rawHeaderRow[c] === undefined ? '' : rawHeaderRow[c]).trim();
        if (!h) {
          blankCount++;
          headers.push('');
          continue;
        }
        if (seen[h] !== undefined) {
          seen[h]++;
          duplicates.push(h);
          headers.push(h + '_' + seen[h]);
        } else {
          seen[h] = 1;
          headers.push(h);
        }
      }

      return {
        headers: headers,
        duplicates: duplicates,
        blankCount: blankCount
      };
    }

    function detectPrimaryKey_(headers, explicitPk) {
      if (explicitPk) {
        return {
          primaryKey: String(explicitPk),
          autoGenerated: headers.indexOf(String(explicitPk)) === -1,
          source: 'explicit'
        };
      }
      var lowerMap = {};
      for (var i = 0; i < headers.length; i++) {
        if (headers[i]) {
          lowerMap[headers[i].toLowerCase()] = headers[i];
        }
      }
      for (var p = 0; p < PK_CANDIDATES_.length; p++) {
        var cand = PK_CANDIDATES_[p];
        if (lowerMap[cand]) {
          return {
            primaryKey: lowerMap[cand],
            autoGenerated: false,
            source: 'detected'
          };
        }
      }
      return {
        primaryKey: 'id',
        autoGenerated: true,
        source: 'generated'
      };
    }

    function isSheetSelected_(sheetName, includeList, excludeList) {
      if (Array.isArray(includeList) && includeList.length > 0) {
        if (includeList.indexOf(sheetName) === -1) return false;
      }
      if (Array.isArray(excludeList) && excludeList.length > 0) {
        if (excludeList.indexOf(sheetName) !== -1) return false;
      }
      return true;
    }

    function normalizeCellValue_(val, trimValues) {
      if (val instanceof Date) return val.toISOString();
      if (trimValues && typeof val === 'string') return val.trim();
      return val;
    }

    /**
     * One-call, idempotent migration from a Google Spreadsheet into DriveDB.
     * Supports `dryRun: true` to inspect detected tables, headers, primary keys,
     * row counts, duplicates, and warnings without creating tables or writing data.
     */
    function migrateFromSpreadsheet(dbHandle, spreadsheetId, options) {
      var opts = options || {};
      var ss = resolveSpreadsheet_(spreadsheetId);
      var resolvedSpreadsheetId = spreadsheetId || (typeof ss.getId === 'function' ? ss.getId() : 'active');
      var dryRun = opts.dryRun === true;
      var batchSize = opts.batchSize >= 1 ? Math.floor(opts.batchSize) : 500;
      var skipEmptyRows = opts.skipEmptyRows !== false;
      var trimValues = opts.trimValues === true;
      var keepLegacyRow = opts.keepLegacyRow === true;
      var defaultHeaderRow = opts.headerRow >= 1 ? Math.floor(opts.headerRow) : 1;
      var headerRowsMap = opts.headerRows || {};
      var primaryKeysMap = opts.primaryKeys || {};
      var tableNamesMap = opts.tableNames || {};
      var includeSheets = opts.includeSheets || null;
      var excludeSheets = opts.excludeSheets || null;
      var schemasMap = opts.schemas || {};

      var sheets = ss.getSheets();
      var tablesReport = [];
      var skippedSheets = [];
      var totalRows = 0;
      var totalInserted = 0;
      var totalUpdated = 0;
      var totalWarnings = 0;

      for (var s = 0; s < sheets.length; s++) {
        var sheet = sheets[s];
        var sheetName = sheet.getName();

        if (!isSheetSelected_(sheetName, includeSheets, excludeSheets)) {
          skippedSheets.push({ sheetName: sheetName, reason: 'excluded' });
          continue;
        }

        var values = sheet.getDataRange().getValues();
        var headerRowNum = headerRowsMap[sheetName] >= 1 ? Math.floor(headerRowsMap[sheetName]) : defaultHeaderRow;
        var headerIdx = headerRowNum - 1;

        if (!values || values.length <= headerIdx) {
          skippedSheets.push({ sheetName: sheetName, reason: 'empty' });
          continue;
        }

        var headerInfo = resolveHeaderInfo_(values[headerIdx]);
        var headers = headerInfo.headers;
        var activeHeaders = headers.filter(function (h) {
          return h !== '';
        });

        if (activeHeaders.length === 0) {
          skippedSheets.push({ sheetName: sheetName, reason: 'no_headers' });
          continue;
        }

        var tableName = normalizeTableName_(sheetName, tableNamesMap);
        var explicitPk = primaryKeysMap[sheetName] || opts.primaryKey || null;
        var pkInfo = detectPrimaryKey_(activeHeaders, explicitPk);
        var sheetSlug = makeSheetSlug_(sheetName);
        var warnings = [];

        if (headerInfo.duplicates.length > 0) {
          warnings.push('Duplicate headers renamed: ' + headerInfo.duplicates.join(', '));
        }
        if (pkInfo.autoGenerated && pkInfo.source === 'generated') {
          warnings.push(
            'No primary key column detected; deterministic IDs (<slug>_r<row>) will be generated in "' +
              pkInfo.primaryKey +
              '"'
          );
        }

        var records = [];
        var skippedEmptyRows = 0;
        var blankPkRows = 0;

        for (var r = headerIdx + 1; r < values.length; r++) {
          var row = values[r];
          var sheetRowNum = r + 1;
          var obj = {};
          var hasData = false;

          for (var c = 0; c < headers.length; c++) {
            var key = headers[c];
            if (!key) continue;
            var val = normalizeCellValue_(row[c], trimValues);
            if (val !== '' && val !== null && val !== undefined) {
              hasData = true;
            }
            obj[key] = val;
          }

          if (skipEmptyRows && !hasData) {
            skippedEmptyRows++;
            continue;
          }

          var pkVal = obj[pkInfo.primaryKey];
          if (pkVal === undefined || pkVal === null || String(pkVal) === '') {
            if (pkInfo.autoGenerated) {
              obj[pkInfo.primaryKey] = sheetSlug + '_r' + sheetRowNum;
            } else {
              obj[pkInfo.primaryKey] = sheetSlug + '_r' + sheetRowNum;
              blankPkRows++;
            }
          }

          if (keepLegacyRow) {
            obj._legacyRow = sheetRowNum;
          }

          records.push(obj);
        }

        if (blankPkRows > 0) {
          warnings.push(
            blankPkRows + ' row(s) had blank "' + pkInfo.primaryKey + '" and received deterministic fallback IDs'
          );
        }

        var columns = activeHeaders.slice();
        if (pkInfo.autoGenerated && columns.indexOf(pkInfo.primaryKey) === -1) {
          columns.unshift(pkInfo.primaryKey);
        }
        if (keepLegacyRow && columns.indexOf('_legacyRow') === -1) {
          columns.push('_legacyRow');
        }

        var inserted = 0;
        var updated = 0;

        if (!dryRun && records.length > 0) {
          var tableSchema = schemasMap[sheetName]
            ? DriveDBInternal_.clone(schemasMap[sheetName])
            : opts.schema
              ? DriveDBInternal_.clone(opts.schema)
              : {};
          if (!tableSchema.primaryKey) {
            tableSchema.primaryKey = pkInfo.primaryKey;
          }
          var table = dbHandle.defineTable(tableName, tableSchema);

          for (var i = 0; i < records.length; i += batchSize) {
            var batch = records.slice(i, i + batchSize);
            var res = table.upsertMany(batch);
            inserted += res.inserted ? res.inserted.length : 0;
            updated += res.updated ? res.updated.length : 0;
          }
        }

        totalRows += records.length;
        totalInserted += inserted;
        totalUpdated += updated;
        totalWarnings += warnings.length;

        tablesReport.push({
          sheetName: sheetName,
          tableName: tableName,
          headerRow: headerRowNum,
          primaryKey: pkInfo.primaryKey,
          primaryKeySource: pkInfo.source,
          columns: columns,
          rowCount: records.length,
          inserted: inserted,
          updated: updated,
          skippedEmptyRows: skippedEmptyRows,
          duplicateHeaders: headerInfo.duplicates,
          warnings: warnings,
          sampleRow: records.length > 0 ? records[0] : null
        });
      }

      return {
        spreadsheetId: resolvedSpreadsheetId,
        dryRun: dryRun,
        tables: tablesReport,
        skippedSheets: skippedSheets,
        totals: {
          tables: tablesReport.length,
          rows: totalRows,
          inserted: totalInserted,
          updated: totalUpdated,
          warnings: totalWarnings
        }
      };
    }

    return {
      importFromSheet: importFromSheet,
      exportToSheet: exportToSheet,
      syncViewToSheet: syncViewToSheet,
      migrateFromSpreadsheet: migrateFromSpreadsheet
    };
  })();

  // ===== DriveDB.gs =====
  /**
   * DriveDB - Public API (Factory Style for GAS Library + Single-File Drop-in)
   *
   * Usage (Library or Single-File):
   *   const db = DriveDB.connect();              // auto-creates & remembers folder
   *   const db = DriveDB.create('SchoolDB');     // creates new DB folder
   *   const db = DriveDB.openById(FOLDER_ID);    // connects to existing DB folder
   */

  DriveDBInternal_.buildDbHandle_ = function (rootFolderId, options) {
    var Storage = DriveDBInternal_.Storage;
    var opts = options || {};
    var manifestFileId = null;
    var manifestCache = null;
    var cacheEnabled = opts.cache !== false;
    var manifestCacheKey = 'ddb:manifest:' + rootFolderId;

    function readManifestFromL2_() {
      if (!cacheEnabled || typeof CacheService === 'undefined' || !CacheService.getScriptCache) {
        return null;
      }
      try {
        var raw = CacheService.getScriptCache().get(manifestCacheKey);
        if (!raw) return null;
        var parsed = JSON.parse(raw);
        if (parsed && parsed.manifest && parsed.fileId) return parsed;
      } catch (e) {
        // ignore cache errors
      }
      return null;
    }

    function writeManifestToL2_(fileId, manifest) {
      if (!cacheEnabled || typeof CacheService === 'undefined' || !CacheService.getScriptCache) {
        return;
      }
      try {
        var payload = JSON.stringify({ fileId: fileId, manifest: manifest });
        if (DriveDBInternal_.byteLength(payload) <= DriveDBInternal_.CACHE_CHUNK_BYTES) {
          CacheService.getScriptCache().put(manifestCacheKey, payload, DriveDBInternal_.CACHE_TTL_SEC);
        }
      } catch (e) {
        // ignore cache errors
      }
    }

    function ensureManifest_() {
      if (manifestCache) return manifestCache;
      var cached = readManifestFromL2_();
      if (cached) {
        manifestFileId = cached.fileId;
        manifestCache = cached.manifest;
        return manifestCache;
      }
      var existing = Storage.findFileByName(DriveDBInternal_.MANIFEST_FILE, rootFolderId);
      if (existing) {
        manifestFileId = existing.id;
        manifestCache = Storage.readJsonFile(existing.id);
        writeManifestToL2_(manifestFileId, manifestCache);
        return manifestCache;
      }
      var tablesFolder = Storage.findFolderByName(DriveDBInternal_.TABLES_FOLDER, rootFolderId);
      if (!tablesFolder) {
        tablesFolder = Storage.createFolder(DriveDBInternal_.TABLES_FOLDER, rootFolderId);
      }
      var manifest = {
        engineVersion: DriveDBInternal_.ENGINE_VERSION,
        dbId: DriveDBInternal_.uuid().slice(0, 8),
        rootFolderId: rootFolderId,
        tablesFolderId: tablesFolder.id,
        ownerScriptId: DriveDBInternal_.getCurrentScriptId_(),
        createdAt: DriveDBInternal_.nowIso(),
        updatedAt: DriveDBInternal_.nowIso(),
        tables: {}
      };
      var created = Storage.createJsonFile(DriveDBInternal_.MANIFEST_FILE, rootFolderId, manifest);
      manifestFileId = created.id;
      manifestCache = manifest;
      writeManifestToL2_(manifestFileId, manifestCache);
      return manifestCache;
    }

    function saveManifest_() {
      manifestCache.updatedAt = DriveDBInternal_.nowIso();
      Storage.writeJsonFile(manifestFileId, manifestCache);
      writeManifestToL2_(manifestFileId, manifestCache);
    }

    var initialManifest = ensureManifest_();
    var cache = DriveDBInternal_.createCache(initialManifest.dbId, opts.cache !== false);
    var tableInstances = {};

    var context = {
      rootFolderId: rootFolderId,
      options: opts,
      cache: cache,
      getManifest: function () {
        return ensureManifest_();
      },
      defineTable: function (name, schema) {
        var manifest = ensureManifest_();
        if (manifest.tables[name]) {
          // Schema evolution: merge new indexes/fields without losing existing data
          var current = manifest.tables[name].schema || {};
          var merged = DriveDBInternal_.clone(current);
          var next = schema || {};
          if (next.primaryKey) merged.primaryKey = next.primaryKey;
          if (next.autoId) merged.autoId = next.autoId;
          if (next.shardSize) merged.shardSize = next.shardSize;
          if (next.timestamps !== undefined) merged.timestamps = next.timestamps;
          if (next.defaults) merged.defaults = next.defaults;
          if (next.required) merged.required = next.required;
          var needsRebuild = false;

          ['unique', 'indexes', 'rangeIndexes'].forEach(function (k) {
            if (next[k]) {
              var existingList = merged[k] || [];
              next[k].forEach(function (field) {
                if (existingList.indexOf(field) === -1) {
                  existingList.push(field);
                  needsRebuild = true;
                }
              });
              merged[k] = existingList;
            }
          });

          manifest.tables[name].schema = merged;
          manifest.tables[name].schemaVersion = (manifest.tables[name].schemaVersion || 1) + (needsRebuild ? 1 : 0);
          saveManifest_();
          if (needsRebuild) {
            var t = DriveDBInternal_.createTable(context, name);
            t.rebuildIndex();
          }
          return dbHandle.table(name);
        }

        var tableFolder = Storage.createFolder(name, manifest.tablesFolderId);
        var bundleFile = Storage.createJsonFile('_idx_bundle.json', tableFolder.id, {
          pk: {},
          unique: {},
          inverted: {},
          range: {}
        });
        var meta = {
          table: name,
          schemaVersion: 1,
          version: 1,
          activeShard: 1,
          rowCount: 0,
          tombstones: 0,
          nextSeqId: 0,
          shards: {},
          shardVersions: {},
          indexFiles: { bundle: bundleFile.id },
          indexVersions: { bundle: 1 },
          createdAt: DriveDBInternal_.nowIso(),
          updatedAt: DriveDBInternal_.nowIso()
        };
        var metaFile = Storage.createJsonFile('_meta.json', tableFolder.id, meta);

        manifest.tables[name] = {
          folderId: tableFolder.id,
          metaFileId: metaFile.id,
          schemaVersion: 1,
          schema: DriveDBInternal_.clone(schema || {})
        };
        saveManifest_();
        return dbHandle.table(name);
      }
    };

    var dbHandle = {
      id: initialManifest.dbId,
      folderId: rootFolderId,
      ownerScriptId: initialManifest.ownerScriptId || null,
      driver: Storage.getDriverName(),
      defineTable: function (name, schema) {
        return context.defineTable(name, schema);
      },
      defineTables: function (schemas) {
        if (!schemas || typeof schemas !== 'object' || Array.isArray(schemas)) {
          throw DriveDBInternal_.makeError(
            DriveDBInternal_.ERROR_CODES.INVALID_ARGUMENT,
            'defineTables expects an object mapping tableName -> schema'
          );
        }
        var result = {};
        var names = Object.keys(schemas);
        for (var i = 0; i < names.length; i++) {
          var name = names[i];
          result[name] = context.defineTable(name, schemas[name] || {});
        }
        return result;
      },
      table: function (name) {
        if (!tableInstances[name]) {
          tableInstances[name] = DriveDBInternal_.createTable(context, name);
        }
        return tableInstances[name];
      },
      listTables: function () {
        return Object.keys(ensureManifest_().tables);
      },
      syncAllToSheet: function (spreadsheetId, options) {
        var names = Object.keys(ensureManifest_().tables);
        var results = {};
        for (var i = 0; i < names.length; i++) {
          var name = names[i];
          results[name] = dbHandle.syncViewToSheet(name, spreadsheetId, name, {}, options);
        }
        return results;
      },
      compactAll: function () {
        var names = Object.keys(ensureManifest_().tables);
        var results = {};
        for (var i = 0; i < names.length; i++) {
          var name = names[i];
          results[name] = dbHandle.table(name).compact();
        }
        return results;
      },
      createSheetMenu: function (options) {
        if (typeof SpreadsheetApp === 'undefined' || typeof SpreadsheetApp.getUi !== 'function') {
          throw DriveDBInternal_.makeError(
            DriveDBInternal_.ERROR_CODES.STORAGE_ERROR,
            'SpreadsheetApp.getUi() is not available outside a Sheet-bound script'
          );
        }
        var opts = options || {};
        var title = opts.title || 'DriveDB';
        var handlers = opts.handlers || {};
        var menu = SpreadsheetApp.getUi().createMenu(title);
        menu.addItem(opts.syncLabel || 'Sync All Tables to Sheet', handlers.sync || 'drivedbSyncAll');
        if (handlers.migrate) {
          menu.addItem(opts.migrateLabel || 'Migrate Sheet to DriveDB', handlers.migrate);
        }
        menu.addItem(opts.statusLabel || 'Database Status', handlers.status || 'drivedbShowStatus');
        menu.addItem(opts.compactLabel || 'Compact Tables', handlers.compact || 'drivedbCompactAll');
        if (handlers.openFolder) {
          menu.addSeparator();
          menu.addItem(opts.openFolderLabel || 'Open DB Folder', handlers.openFolder);
        }
        menu.addToUi();
        return menu;
      },
      importFromSheet: function (tableName, spreadsheetId, sheetName, options) {
        return DriveDBInternal_.SheetBridge.importFromSheet(
          dbHandle.table(tableName),
          spreadsheetId,
          sheetName,
          options
        );
      },
      exportToSheet: function (tableName, spreadsheetId, sheetName, filter, options) {
        return DriveDBInternal_.SheetBridge.exportToSheet(
          dbHandle.table(tableName),
          spreadsheetId,
          sheetName,
          filter,
          options
        );
      },
      syncViewToSheet: function (tableName, spreadsheetId, sheetName, filter, options) {
        return DriveDBInternal_.SheetBridge.syncViewToSheet(
          dbHandle.table(tableName),
          spreadsheetId,
          sheetName,
          filter,
          options
        );
      },
      migrateFromSpreadsheet: function (spreadsheetId, options) {
        return DriveDBInternal_.SheetBridge.migrateFromSpreadsheet(
          dbHandle,
          spreadsheetId,
          options
        );
      },
      getFolderUrl: function () {
        return 'https://drive.google.com/drive/folders/' + rootFolderId;
      },
      clearCache: function () {
        cache.clearRam();
      },
      info: function () {
        var m = ensureManifest_();
        return {
          engineVersion: m.engineVersion,
          dbId: m.dbId,
          folderId: m.rootFolderId,
          folderUrl: 'https://drive.google.com/drive/folders/' + m.rootFolderId,
          ownerScriptId: m.ownerScriptId || null,
          driver: Storage.getDriverName(),
          tables: Object.keys(m.tables),
          createdAt: m.createdAt,
          updatedAt: m.updatedAt
        };
      },
      status: function () {
        var m = ensureManifest_();
        var driver = Storage.getDriverName();
        var tableNames = Object.keys(m.tables);
        var tableStats = [];
        var totalRows = 0;
        var totalTombstones = 0;
        var tips = [];

        if (driver !== 'drive_v3') {
          tips.push('Enable Advanced Drive Service (v3) under Services -> Drive API for 2x faster parallel writes.');
        }

        for (var i = 0; i < tableNames.length; i++) {
          var name = tableNames[i];
          var t = dbHandle.table(name);
          var hc = t.healthCheck();
          var rows = hc.rowCount || 0;
          var tombs = hc.tombstones || 0;
          totalRows += rows;
          totalTombstones += tombs;
          if (tombs > 0 && (rows === 0 || tombs / (rows + tombs) >= 0.2)) {
            tips.push('Table "' + name + '" has ' + tombs + ' tombstones; consider running compact().');
          }
          tableStats.push({
            name: name,
            rowCount: rows,
            tombstones: tombs,
            indexedCount: hc.indexedCount || 0,
            shards: hc.shards || 0,
            version: hc.version || 0,
            healthy: hc.ok === true
          });
        }

        return {
          engineVersion: m.engineVersion,
          dbId: m.dbId,
          folderId: m.rootFolderId,
          folderUrl: 'https://drive.google.com/drive/folders/' + m.rootFolderId,
          ownerScriptId: m.ownerScriptId || null,
          driver: driver,
          driveApiV3Enabled: driver === 'drive_v3',
          tableCount: tableNames.length,
          totalRows: totalRows,
          totalTombstones: totalTombstones,
          tables: tableStats,
          tips: tips,
          updatedAt: m.updatedAt
        };
      }
    };

    return dbHandle;
  };

  /**
   * Return the current Apps Script project ID, or null if unavailable.
   * @returns {string|null}
   */
  DriveDBInternal_.getCurrentScriptId_ = function () {
    if (typeof ScriptApp === 'undefined' || !ScriptApp || typeof ScriptApp.getScriptId !== 'function') {
      return null;
    }
    try {
      var scriptId = ScriptApp.getScriptId();
      return scriptId ? String(scriptId).trim() : null;
    } catch (e) {
      return null;
    }
  };

  /**
   * Try to get the file name of the given Apps Script project ID from Google Drive.
   * Returns null if unavailable or inaccessible.
   * @param {string} scriptId
   * @returns {string|null}
   */
  DriveDBInternal_.getScriptFileName_ = function (scriptId) {
    if (!scriptId || !DriveDBInternal_.Storage || typeof DriveDBInternal_.Storage.getFileName !== 'function') {
      return null;
    }
    try {
      var name = DriveDBInternal_.Storage.getFileName(scriptId);
      var trimmed = name ? String(name).trim() : '';
      return trimmed || null;
    } catch (e) {
      return null;
    }
  };

  /**
   * Resolve the default database folder name for a standalone Apps Script project:
   *   - Uses "<Script Name> - DB" when ScriptApp.getScriptId() and file name are available.
   *   - Falls back to "DriveDB - <scriptId[:8]>" when only scriptId is available.
   *   - Falls back to "DriveDB" when running outside Apps Script / scriptId is unavailable.
   * @returns {string}
   */
  DriveDBInternal_.resolveStandaloneDefaultDbName_ = function () {
    var scriptId = DriveDBInternal_.getCurrentScriptId_();
    if (!scriptId) {
      return DriveDBInternal_.DEFAULT_DB_NAME;
    }
    var scriptName = DriveDBInternal_.getScriptFileName_(scriptId);
    if (scriptName) {
      return scriptName + ' - DB';
    }
    return DriveDBInternal_.DEFAULT_DB_NAME + ' - ' + scriptId.slice(0, 8);
  };

  /**
   * Guard against two different Apps Script projects silently attaching to the same DB folder
   * via connect() / connectByName(). Explicit openById() bypasses this check for intentional sharing.
   * @param {Object} db
   * @param {string} dbName
   */
  DriveDBInternal_.assertOwnerMatch_ = function (db, dbName) {
    var currentScriptId = DriveDBInternal_.getCurrentScriptId_();
    if (!currentScriptId || !db) return;
    var ownerScriptId = db.ownerScriptId || null;
    if (ownerScriptId && ownerScriptId !== currentScriptId) {
      throw DriveDBInternal_.makeError(
        DriveDBInternal_.ERROR_CODES.OWNER_CONFLICT,
        'Database folder "' +
          dbName +
          '" (' +
          db.folderId +
          ') belongs to another Apps Script project (' +
          ownerScriptId +
          '). Use a unique DB name or call DriveDB.openById("' +
          db.folderId +
          '") to share it intentionally.',
        {
          folderId: db.folderId,
          dbName: dbName,
          ownerScriptId: ownerScriptId,
          currentScriptId: currentScriptId
        }
      );
    }
  };

  /**
   * Try to get the parent folder ID of the currently running standalone Apps Script file.
   * Returns null if unavailable, inaccessible, or if the script sits directly at My Drive root.
   * @returns {string|null}
   */
  DriveDBInternal_.getScriptParentFolderId_ = function () {
    var scriptId = DriveDBInternal_.getCurrentScriptId_();
    if (!scriptId) return null;
    try {
      var parentId = DriveDBInternal_.Storage.getFileParentId(scriptId);
      if (!parentId) return null;
      var rootId = DriveDBInternal_.Storage.getRootFolderId
        ? DriveDBInternal_.Storage.getRootFolderId()
        : null;
      if (rootId && parentId === rootId) {
        return null;
      }
      return parentId;
    } catch (e) {
      return null;
    }
  };

  /**
   * Ensure the default container folder ("DriveDB") exists at My Drive root
   * so standalone databases are grouped inside one folder instead of cluttering My Drive root.
   * @returns {string} Folder ID of the default container folder
   */
  DriveDBInternal_.ensureDefaultContainerFolder_ = function () {
    var containerName = DriveDBInternal_.DEFAULT_DB_NAME;
    var existing = DriveDBInternal_.Storage.findFolderByName(containerName, null);
    if (existing) return existing.id;
    var created = DriveDBInternal_.Storage.createFolder(containerName, null);
    return created.id;
  };

  /**
   * Resolve the default parent folder for a standalone Apps Script project:
   *   1. If the Apps Script file itself sits inside a subfolder (not My Drive root), place DB beside it.
   *   2. Otherwise, fall back to the shared "DriveDB" container folder at My Drive root
   *      (without double-nesting if dbName is already "DriveDB").
   * @param {string} dbName
   * @returns {string|null}
   */
  DriveDBInternal_.resolveStandaloneParentId_ = function (dbName) {
    var scriptParentId = DriveDBInternal_.getScriptParentFolderId_();
    if (scriptParentId) {
      return scriptParentId;
    }
    if (dbName === DriveDBInternal_.DEFAULT_DB_NAME) {
      return null;
    }
    return DriveDBInternal_.ensureDefaultContainerFolder_();
  };

  /**
   * Create a new DriveDB database folder in Google Drive.
   * When parentFolderId is omitted and options.atRoot is not true:
   *   - Standalone script inside a Drive folder: places DB beside the script file.
   *   - Standalone script at My Drive root (or parent unavailable): places non-default DB names
   *     inside the default "DriveDB" container folder instead of My Drive root.
   * @param {string} name Database folder name
   * @param {string=} parentFolderId Optional parent Google Drive folder ID
   * @param {Object=} options Optional settings ({ cache: true, lockTimeoutMs: 15000, atRoot: false })
   * @returns {Object} DriveDB instance
   */
  function create(name, parentFolderId, options) {
    var opts = options || {};
    var dbName = name || DriveDBInternal_.DEFAULT_DB_NAME;
    var resolvedParentId = parentFolderId
      ? DriveDBInternal_.extractFolderId_(String(parentFolderId).trim()) || String(parentFolderId).trim()
      : null;
    if (!resolvedParentId && opts.atRoot !== true) {
      resolvedParentId = DriveDBInternal_.resolveStandaloneParentId_(dbName);
    }
    var folder = DriveDBInternal_.Storage.createFolder(dbName, resolvedParentId);
    return DriveDBInternal_.buildDbHandle_(folder.id, opts);
  }

  /**
   * Extract a Google Drive folder ID from a Drive folder URL.
   * Supports:
   *   - https://drive.google.com/drive/folders/<ID>
   *   - https://drive.google.com/drive/u/0/folders/<ID>?usp=sharing
   *   - https://drive.google.com/open?id=<ID>
   * @param {string} input
   * @returns {string|null}
   */
  DriveDBInternal_.extractFolderId_ = function (input) {
    if (typeof input !== 'string') return null;
    var str = input.trim();
    if (!/^https?:\/\//i.test(str)) return null;
    var m = str.match(/\/folders\/([A-Za-z0-9_-]+)/);
    if (m && m[1]) return m[1];
    m = str.match(/[?&]id=([A-Za-z0-9_-]+)/);
    if (m && m[1]) return m[1];
    return null;
  };

  /**
   * Heuristic check for whether a string looks like a raw Google Drive folder ID.
   * @param {string} input
   * @returns {boolean}
   */
  DriveDBInternal_.looksLikeFolderId_ = function (input) {
    if (typeof input !== 'string') return false;
    var str = input.trim();
    return /^[A-Za-z0-9_-]{25,}$/.test(str);
  };

  /**
   * Open an existing DriveDB database by its root Google Drive folder ID or folder URL.
   * Auto-initializes manifest.json if the folder is empty.
   * @param {string} folderIdOrUrl Root Google Drive folder ID or full folder URL
   * @param {Object=} options Optional settings ({ cache: true, lockTimeoutMs: 15000 })
   * @returns {Object} DriveDB instance
   */
  function openById(folderIdOrUrl, options) {
    if (!folderIdOrUrl) {
      throw DriveDBInternal_.makeError(
        DriveDBInternal_.ERROR_CODES.INVALID_ARGUMENT,
        'folderId is required for openById()'
      );
    }
    var raw = String(folderIdOrUrl).trim();
    var resolvedId = DriveDBInternal_.extractFolderId_(raw) || raw;
    return DriveDBInternal_.buildDbHandle_(resolvedId, options);
  }

  /**
   * Return DocumentProperties for Sheet-bound scripts (never collides across projects using a shared Library),
   * falling back to ScriptProperties for standalone scripts.
   * @param {boolean} preferDocument
   * @returns {GoogleAppsScript.Properties.Properties|null}
   */
  DriveDBInternal_.getPropsStore_ = function (preferDocument) {
    if (typeof PropertiesService === 'undefined') return null;
    if (preferDocument && PropertiesService.getDocumentProperties) {
      try {
        var docProps = PropertiesService.getDocumentProperties();
        if (docProps) return docProps;
      } catch (e) {
        // fall through to ScriptProperties
      }
    }
    if (PropertiesService.getScriptProperties) {
      return PropertiesService.getScriptProperties();
    }
    return null;
  };

  DriveDBInternal_.isAccessOrNotFoundError_ = function (err) {
    if (!err) return false;
    var msg = err.message ? String(err.message) : String(err);
    return (
      msg.indexOf('Access denied') !== -1 ||
      msg.indexOf('No item with the given ID') !== -1 ||
      msg.indexOf('File not found') !== -1 ||
      msg.indexOf('notFound') !== -1
    );
  };

  DriveDBInternal_.connectByName_ = function (name, parentFolderId, options, customPropKey, useDocProps) {
    var opts = options || {};
    var dbName = String(name || DriveDBInternal_.DEFAULT_DB_NAME).trim();
    var parentId = parentFolderId
      ? DriveDBInternal_.extractFolderId_(String(parentFolderId).trim()) || String(parentFolderId).trim()
      : null;
    var forceRoot = opts.atRoot === true;
    var useStandaloneAutoParent = !parentId && !forceRoot && !useDocProps;

    var propScope = parentId || (forceRoot ? 'root' : useStandaloneAutoParent ? 'auto' : 'root');
    var propKey =
      customPropKey ||
      (dbName === DriveDBInternal_.DEFAULT_DB_NAME && !parentId
        ? DriveDBInternal_.DEFAULT_PROP_KEY
        : DriveDBInternal_.DEFAULT_PROP_KEY + ':' + propScope + ':' + dbName);

    var props = DriveDBInternal_.getPropsStore_(Boolean(useDocProps));

    if (props) {
      var savedId = props.getProperty(propKey);
      if (savedId) {
        try {
          return openById(savedId, opts);
        } catch (err) {
          if (!DriveDBInternal_.isAccessOrNotFoundError_(err)) {
            throw err;
          }
          // Saved ID is stale, deleted, or inaccessible to this account/project — recreate/rebind below.
        }
      }
    }

    var resolvedParentId = useStandaloneAutoParent
      ? DriveDBInternal_.resolveStandaloneParentId_(dbName)
      : parentId;

    var existing = DriveDBInternal_.Storage.findFolderByName(dbName, resolvedParentId);
    var db = existing
      ? openById(existing.id, opts)
      : create(dbName, resolvedParentId, opts);

    if (existing) {
      DriveDBInternal_.assertOwnerMatch_(db, dbName);
    }

    if (props) {
      props.setProperty(propKey, db.folderId);
    }
    return db;
  };

  /**
   * Find or create a DriveDB folder by name (optionally inside a parent folder)
   * and remember its folder ID in Script Properties.
   * @param {string} name Database folder name
   * @param {string=} parentFolderId Optional parent Google Drive folder ID or URL
   * @param {Object=} options Optional settings ({ cache: true, lockTimeoutMs: 15000 })
   * @returns {Object} DriveDB instance
   */
  function connectByName(name, parentFolderId, options) {
    return DriveDBInternal_.connectByName_(name, parentFolderId, options, null, false);
  }

  /**
   * Safely return the active bound Google Sheet, or null if not running in a Sheet-bound script.
   * @returns {GoogleAppsScript.Spreadsheet.Spreadsheet|null}
   */
  DriveDBInternal_.getActiveSpreadsheetSafe_ = function () {
    if (typeof SpreadsheetApp === 'undefined' || !SpreadsheetApp.getActiveSpreadsheet) {
      return null;
    }
    try {
      return SpreadsheetApp.getActiveSpreadsheet() || null;
    } catch (e) {
      return null;
    }
  };

  /**
   * Connect to a DriveDB folder placed right next to the currently bound Google Sheet.
   * Stores the folder ID in DocumentProperties keyed by spreadsheet ID to avoid collisions
   * when multiple Sheets share the same DriveDB GAS Library.
   * @param {string=} name Optional DB folder name (defaults to "<Sheet Name> - DB")
   * @param {Object=} options Optional settings ({ cache: true, lockTimeoutMs: 15000 })
   * @returns {Object} DriveDB instance
   */
  function connectBesideSheet(name, options) {
    if (typeof SpreadsheetApp === 'undefined' || !SpreadsheetApp.getActiveSpreadsheet) {
      throw DriveDBInternal_.makeError(
        DriveDBInternal_.ERROR_CODES.STORAGE_ERROR,
        'SpreadsheetApp is not available for connectBesideSheet()'
      );
    }
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) {
      throw DriveDBInternal_.makeError(
        DriveDBInternal_.ERROR_CODES.NOT_FOUND,
        'No active spreadsheet found. connectBesideSheet() must be run from a Sheet-bound script.'
      );
    }
    var ssId = ss.getId();
    var parentId = DriveDBInternal_.Storage.getFileParentId(ssId);
    var dbName = name ? String(name).trim() : ss.getName() + ' - DB';
    var propKey = DriveDBInternal_.DEFAULT_PROP_KEY + ':sheet:' + ssId + ':' + dbName;
    return DriveDBInternal_.connectByName_(dbName, parentId, options, propKey, true);
  }

  /**
   * Smart Zero-Config connect:
   *   - connect()                 -> in a Sheet-bound script: creates/opens "<Sheet Name> - DB" beside the Sheet;
   *                                  in a standalone script: finds/creates "DriveDB" at Drive root & remembers it
   *   - connect(folderUrl)        -> extracts folder ID from Drive URL & opens it
   *   - connect(folderId)         -> opens existing folder ID directly (25+ chars)
   *   - connect('SchoolDB')       -> finds/creates folder named "SchoolDB" (beside the Sheet if bound, else root)
   * @param {string=} target Optional folder ID, Drive folder URL, or DB folder name
   * @param {Object=} options Optional settings ({ cache: true, lockTimeoutMs: 15000, byName: false, parentFolderId: null, atRoot: false })
   * @returns {Object} DriveDB instance
   */
  function connect(target, options) {
    var opts = options || {};
    var hasExplicitParent = opts.parentFolderId !== undefined && opts.parentFolderId !== null;
    var forceRoot = opts.atRoot === true;

    if (!target) {
      if (!hasExplicitParent && !forceRoot && DriveDBInternal_.getActiveSpreadsheetSafe_()) {
        return connectBesideSheet(null, opts);
      }
      return connectByName(
        DriveDBInternal_.resolveStandaloneDefaultDbName_(),
        hasExplicitParent ? opts.parentFolderId : null,
        opts
      );
    }
    var str = String(target).trim();
    if (opts.byName === true) {
      if (!hasExplicitParent && !forceRoot && DriveDBInternal_.getActiveSpreadsheetSafe_()) {
        return connectBesideSheet(str, opts);
      }
      return connectByName(str, hasExplicitParent ? opts.parentFolderId : null, opts);
    }
    var urlId = DriveDBInternal_.extractFolderId_(str);
    if (urlId) {
      return openById(urlId, opts);
    }
    if (DriveDBInternal_.looksLikeFolderId_(str)) {
      return openById(str, opts);
    }
    if (!hasExplicitParent && !forceRoot && DriveDBInternal_.getActiveSpreadsheetSafe_()) {
      return connectBesideSheet(str, opts);
    }
    return connectByName(str, hasExplicitParent ? opts.parentFolderId : null, opts);
  }

  /**
   * Get DriveDB engine version.
   * @returns {string}
   */
  function version() {
    return DriveDBInternal_.ENGINE_VERSION;
  }

  /**
   * Get standard DriveDB error codes.
   * @returns {Object}
   */
  function getErrorCodes() {
    return DriveDBInternal_.clone(DriveDBInternal_.ERROR_CODES);
  }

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
