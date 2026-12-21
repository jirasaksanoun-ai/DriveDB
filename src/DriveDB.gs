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
