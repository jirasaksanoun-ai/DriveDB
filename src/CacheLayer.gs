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
