import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Isolated in-memory SQLite so production Supabase data is untouched
process.env.DB_CONNECTION_STRING = '';
process.env.DB_STORAGE = ':memory:';

const {
  sequelize,
  User,
  Patient,
  Doctor,
  Nurse,
  MedicalDocument,
  HealthUpdate,
} = await import('../src/models/index.js');

const {
  getMedicalRecords,
  uploadMedicalRecord,
  getMedicalRecordById,
  streamMedicalRecordFile,
} = await import('../src/controllers/medicalRecord.controller.js');

const {
  assessDocument,
  approveTriageReport,
} = await import('../src/controllers/triage.controller.js');

const createMockRes = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  sentFile: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  setHeader(k, v) {
    this.headers[k.toLowerCase()] = v;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
  sendFile(filePath) {
    this.sentFile = filePath;
    return this;
  },
});

const createdTempFiles = [];
const makeTempUpload = (filename, content = '%PDF-1.4 test') => {
  const uploadsDir = path.join(process.cwd(), 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const fullPath = path.join(uploadsDir, filename);
  fs.writeFileSync(fullPath, content);
  createdTempFiles.push(fullPath);
  return {
    filename,
    originalname: filename,
    path: fullPath,
    mimetype: filename.endsWith('.pdf') ? 'application/pdf' : 'image/png',
    size: Buffer.byteLength(content),
  };
};

try {
  await sequelize.sync({ force: true });

  const patAUser = await User.create({ name: 'Diran Dilshan', email: 'diran.rec@test.lk', password: 'hash', role: 'patient' });
  const patientA = await Patient.create({ userId: patAUser.id, age: 25, gender: 'Male' });

  const patBUser = await User.create({ name: 'Nimal Perera', email: 'nimal.rec@test.lk', password: 'hash', role: 'patient' });
  const patientB = await Patient.create({ userId: patBUser.id, age: 30, gender: 'Male' });

  const docUser = await User.create({ name: 'Maya Fernando', email: 'maya.rec@test.lk', password: 'hash', role: 'doctor' });
  await Doctor.create({ userId: docUser.id, specialization: 'Cardiologist', licenseNumber: 'LIC-REC-1', status: 'Approved' });

  const nurseUser = await User.create({ name: 'Sithumi', email: 'sithumi.rec@test.lk', password: 'hash', role: 'nurse' });
  await Nurse.create({ userId: nurseUser.id, department: 'Cardiology', licenseNumber: 'NUR-REC-1', status: 'Approved' });

  // 1. Patient uploads a personal medical document
  const patFile = makeTempUpload(`test-patient-cbc-${Date.now()}.pdf`);
  const resPatUpload = createMockRes();
  await uploadMedicalRecord(
    {
      user: { id: patAUser.id, role: 'patient', name: patAUser.name },
      file: patFile,
      body: { documentName: 'Previous CBC Lab Report.pdf', category: 'Patient-Uploaded Medical Documents', notes: 'From private lab' },
      protocol: 'http',
      get: () => 'localhost:5000',
    },
    resPatUpload,
    (e) => { throw e; }
  );
  assert.equal(resPatUpload.statusCode, 201);
  assert.equal(resPatUpload.body.data.uploadedByRole, 'Patient');
  const patDocId = resPatUpload.body.data.id;
  console.log('✅ Test 1 passed: Patient document uploaded and stored securely');

  // 2. Doctor uploads a Diagnostic & Imaging Report -> creates HealthUpdate notification
  const docFile = makeTempUpload(`test-doctor-ecg-${Date.now()}.png`, 'PNGDATA');
  const resDocUpload = createMockRes();
  await uploadMedicalRecord(
    {
      user: { id: docUser.id, role: 'doctor', name: docUser.name },
      file: docFile,
      body: { patientId: patientA.id, documentName: '12-Lead Cardiac ECG.png', category: 'Diagnostic and Imaging Reports', notes: 'Baseline ECG' },
      protocol: 'http',
      get: () => 'localhost:5000',
    },
    resDocUpload,
    (e) => { throw e; }
  );
  assert.equal(resDocUpload.statusCode, 201);
  assert.equal(resDocUpload.body.data.uploadedByRole, 'Doctor');
  assert.equal(resDocUpload.body.data.reviewStatus, 'Clinician Verified');

  const docNotif = await HealthUpdate.findOne({
    where: { patientId: patientA.id, category: 'Medical Record', isRead: false },
  });
  assert.ok(docNotif, 'Doctor report upload must create an unread in-app notification for the patient');
  console.log('✅ Test 2 passed: Doctor report uploaded & in-app patient notification created');

  // 3. Nurse uploads lab report with AI summary via assessDocument -> synced to MedicalDocuments + AI summary + Doctor approve sync
  const nurseFile = makeTempUpload(`test-nurse-tsh-lab-${Date.now()}.pdf`);
  const resNurseUpload = createMockRes();
  await assessDocument(
    {
      user: { id: nurseUser.id, role: 'nurse', name: nurseUser.name },
      file: nurseFile,
      body: { patientId: patientA.id, symptomsText: 'Thyroid TSH lab panel' },
      protocol: 'http',
      get: () => 'localhost:5000',
    },
    resNurseUpload,
    (e) => { throw e; }
  );
  assert.equal(resNurseUpload.statusCode, 201);
  const symId = resNurseUpload.body.triageId;

  const resApprove = createMockRes();
  await approveTriageReport(
    { user: { id: docUser.id, role: 'doctor', name: docUser.name }, params: { id: symId }, body: { doctorNotes: 'Normal TSH confirmed.' } },
    resApprove,
    (e) => { throw e; }
  );
  assert.equal(resApprove.statusCode, 200);
  const mirroredNurseDoc = await MedicalDocument.findOne({ where: { sourceSymptomId: symId } });
  assert.ok(mirroredNurseDoc, 'Nurse upload via assessDocument must mirror into MedicalDocuments');
  assert.equal(mirroredNurseDoc.uploadedByRole, 'Nurse');
  assert.match(mirroredNurseDoc.reviewStatus, /Approved by Dr\. Maya Fernando/i);
  console.log('✅ Test 3 passed: Nurse upload mirrored with AI summary & doctor approval synced');

  // 4. Category filtering, search, and sorting
  const resAll = createMockRes();
  await getMedicalRecords({ user: { id: patAUser.id, role: 'patient' }, query: {} }, resAll, (e) => { throw e; });
  assert.equal(resAll.body.data.length, 3, 'Patient A should see all 3 medical records');
  assert.equal(resAll.body.categoryCounts['Diagnostic and Imaging Reports'], 1);
  assert.equal(resAll.body.categoryCounts['Laboratory Reports'], 1);
  assert.equal(resAll.body.categoryCounts['Patient-Uploaded Medical Documents'], 1);
  assert.equal(resAll.body.categoryCounts['AI-Generated Report Summaries'], 1);

  const resSearch = createMockRes();
  await getMedicalRecords({ user: { id: patAUser.id, role: 'patient' }, query: { search: 'ECG', sort: 'oldest' } }, resSearch, (e) => { throw e; });
  assert.equal(resSearch.body.data.length, 1);
  assert.equal(resSearch.body.data[0].documentName, '12-Lead Cardiac ECG.png');
  console.log('✅ Test 4 passed: Category counts, filtering, search, and sorting verified');

  // 5. Secure document viewing (inline) & downloading (attachment) for owner patient
  const resView = createMockRes();
  await streamMedicalRecordFile({ user: { id: patAUser.id, role: 'patient' }, params: { id: patDocId }, query: {} }, resView, (e) => { throw e; });
  assert.equal(resView.statusCode, 200);
  assert.match(resView.headers['content-disposition'], /^inline;/);
  assert.ok(resView.sentFile);

  const resDownload = createMockRes();
  await streamMedicalRecordFile({ user: { id: patAUser.id, role: 'patient' }, params: { id: patDocId }, query: { download: '1' } }, resDownload, (e) => { throw e; });
  assert.equal(resDownload.statusCode, 200);
  assert.match(resDownload.headers['content-disposition'], /^attachment;/);
  console.log('✅ Test 5 passed: Secure inline viewing and attachment download verified');

  // 6. Strict patient privacy: Patient B gets 0 records and 403 on metadata & file stream
  const resListB = createMockRes();
  await getMedicalRecords({ user: { id: patBUser.id, role: 'patient' }, query: {} }, resListB, (e) => { throw e; });
  assert.equal(resListB.body.data.length, 0, 'Patient B must not see Patient A documents');

  const resMetaB = createMockRes();
  await getMedicalRecordById({ user: { id: patBUser.id, role: 'patient' }, params: { id: patDocId } }, resMetaB, (e) => { throw e; });
  assert.equal(resMetaB.statusCode, 403, 'Patient B must receive 403 for Patient A record metadata');

  const resFileB = createMockRes();
  await streamMedicalRecordFile({ user: { id: patBUser.id, role: 'patient' }, params: { id: patDocId }, query: {} }, resFileB, (e) => { throw e; });
  assert.equal(resFileB.statusCode, 403, 'Patient B must receive 403 for Patient A file download');
  console.log('✅ Test 6 passed: Cross-patient document privacy strictly enforced (403 Forbidden)');

  // 7. Emergency report prediction uses the supported Symptoms enum value
  const emergencyFile = makeTempUpload(`test-heart-attack-report-${Date.now()}.pdf`);
  const resEmergencyUpload = createMockRes();
  await assessDocument(
    {
      user: { id: nurseUser.id, role: 'nurse', name: nurseUser.name },
      file: emergencyFile,
      body: { patientId: patientA.id, symptomsText: 'myocardial infarction, chest pain' },
      protocol: 'http',
      get: () => 'localhost:5000',
    },
    resEmergencyUpload,
    (e) => { throw e; }
  );
  assert.equal(resEmergencyUpload.statusCode, 201);
  assert.equal(resEmergencyUpload.body.predictedDisease, 'Heart Attack (Myocardial Infarction)');
  assert.equal(resEmergencyUpload.body.data.triagePriority, 'Emergency');
  assert.equal(resEmergencyUpload.body.data.isEmergency, true);
  console.log('✅ Test 7 passed: Emergency report prediction is saved with a valid triage priority');

  console.log('\n🎉 ALL 7 MEDICAL RECORDS END-TO-END TESTS PASSED!');
  await sequelize.close();
  for (const f of createdTempFiles) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
  process.exit(0);
} catch (err) {
  console.error('❌ Test failed:', err);
  await sequelize.close();
  for (const f of createdTempFiles) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
  process.exit(1);
}
