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
