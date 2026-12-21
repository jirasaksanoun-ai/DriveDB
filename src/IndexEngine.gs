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
