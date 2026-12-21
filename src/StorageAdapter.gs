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
