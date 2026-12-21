/**
 * DriveDB - Quick Smoke Test (run directly inside Google Apps Script editor)
 */
function runDriveDBSmokeTest_() {
  var db = create('DriveDB_SmokeTest_' + Date.now());
  Logger.log('Created DB: ' + JSON.stringify(db.info()));

  db.defineTable('students', {
    primaryKey: 'id',
    autoId: 'seq',
    unique: ['code'],
    indexes: ['grade', 'room', 'status'],
    rangeIndexes: ['score'],
    shardSize: 500,
    required: ['name']
  });

  var students = db.table('students');
  students.insertMany([
    { code: '67001', name: 'สมชาย', grade: 'M1', room: '1', score: 85, status: 'active' },
    { code: '67002', name: 'สมหญิง', grade: 'M1', room: '1', score: 92, status: 'active' },
    { code: '67003', name: 'กิตติ', grade: 'M1', room: '2', score: 70, status: 'active' },
    { code: '67004', name: 'มานะ', grade: 'M2', room: '1', score: 60, status: 'inactive' }
  ]);

  Logger.log('Find by unique code: ' + JSON.stringify(students.findUnique('code', '67002')));
  Logger.log('Range query score >= 80: ' + JSON.stringify(students.where({ score: { gte: 80 } }, { orderBy: 'score', order: 'desc' })));
  Logger.log('Health: ' + JSON.stringify(students.healthCheck()));

  students.update('1', { room: '2', score: 95 });
  students.delete('4');
  Logger.log('After compact: ' + JSON.stringify(students.compact()));
}
