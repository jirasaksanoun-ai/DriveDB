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
