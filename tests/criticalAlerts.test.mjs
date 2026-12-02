import assert from 'node:assert/strict';
import { Op } from 'sequelize';

// Isolated SQLite file (so we can also verify Test 10: persistence across Sequelize/backend restart!)
import fs from 'node:fs';
import path from 'node:path';

const testDbPath = path.join(process.cwd(), 'tests', 'tmp_critical_alerts_test.sqlite');
if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

process.env.DB_CONNECTION_STRING = '';
process.env.DB_STORAGE = testDbPath;

const {
  sequelize,
  User,
  Patient,
  Doctor,
  Nurse,
  Appointment,
  NurseLog,
  WardAdmission,
  AlertRule,
  CriticalAlert,
  NotificationDelivery,
} = await import('../src/models/index.js');

const {
  seedBaselineAlertRules,
  evaluateVitalReadings,
  evaluateAndCreateCriticalAlerts,
  processAlertRetriesAndEscalations,
} = await import('../src/services/criticalAlert.service.js');

const {
  getCriticalAlerts,
  acknowledgeCriticalAlert,
  resolveCriticalAlert,
  saveInterimOrders,
  toggleInterimOrderItem,
} = await import('../src/controllers/criticalAlert.controller.js');
const { recordVitals, confirmAdmission } = await import('../src/controllers/nurse.controller.js');
const { orderAdmission } = await import('../src/controllers/patient.controller.js');

const createMockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

try {
  await sequelize.sync({ force: true });
  await seedBaselineAlertRules();

  const legacySpo2Rule = await AlertRule.findOne({ where: { ruleName: 'Adult SpO2 Critical Hypoxemia' } });
  await legacySpo2Rule.update({ criticalHigh: null, highLow: 93, highHigh: null });
  await seedBaselineAlertRules();
  await legacySpo2Rule.reload();
  assert.equal(legacySpo2Rule.highLow, 95, 'Unmodified legacy built-in SpO2 rule should adopt the baseline cutoff');
  assert.equal(legacySpo2Rule.criticalHigh, 100, 'Built-in SpO2 rule should flag values above 100');

  const systolicBaseline = await AlertRule.findOne({ where: { ruleName: 'Adult Systolic Blood Pressure Crisis' } });
  await systolicBaseline.update({ highHigh: 141 });
  await seedBaselineAlertRules();
  await systolicBaseline.reload();
  assert.equal(systolicBaseline.highHigh, 141, 'Customized built-in threshold must not be overwritten');
  await systolicBaseline.update({ highHigh: 140 });

  await AlertRule.destroy({
    where: {
      ruleName: {
        [Op.in]: [
          'Adult SpO2 Critical Hypoxemia',
          'Adult Systolic Blood Pressure Crisis',
          'Respiratory Rate Distress',
        ],
      },
    },
  });
  await seedBaselineAlertRules();
  for (const ruleName of [
    'Adult SpO2 Critical Hypoxemia',
    'Adult Systolic Blood Pressure Crisis',
    'Respiratory Rate Distress',
  ]) {
    assert.ok(
      await AlertRule.findOne({ where: { ruleName } }),
      `Missing built-in rule ${ruleName} must be restored when other rules already exist`
    );
  }
  console.log('✅ Test 0 passed: Legacy built-in rules update safely without overwriting customized thresholds');

  // Seed simulated test entities (no real patient data)
  const patUser = await User.create({ name: 'Simulated Test Patient', email: 'sim.pat@test.local', password: 'hash', role: 'patient' });
  const patient = await Patient.create({ userId: patUser.id, age: 45, gender: 'Male', room: 'Ward 02 - Bed 04' });

  const docAUser = await User.create({ name: 'Assigned Doctor', email: 'sim.docA@test.local', password: 'hash', role: 'doctor' });
  const doctorA = await Doctor.create({ userId: docAUser.id, specialization: 'Cardiologist', licenseNumber: 'SIM-DOC-A', phone: '0771112222', status: 'Approved' });

  const docBUser = await User.create({ name: 'Unrelated Doctor', email: 'sim.docB@test.local', password: 'hash', role: 'doctor' });
  await Doctor.create({ userId: docBUser.id, specialization: 'Dermatologist', licenseNumber: 'SIM-DOC-B', status: 'Approved' });

  const nurseUser = await User.create({ name: 'Assigned Nurse', email: 'sim.nurse@test.local', password: 'hash', role: 'nurse' });
  const nurse = await Nurse.create({ userId: nurseUser.id, department: 'Ward 02', licenseNumber: 'SIM-NUR-1', status: 'Approved' });

  const adminUser = await User.create({ name: 'Backup Admin', email: 'sim.admin@test.local', password: 'hash', role: 'admin' });

  const evaluateReadings = (overrides = {}) => evaluateVitalReadings({
    patientId: patient.id,
    patientAge: patient.age,
    bloodPressure: '120/80',
    heartRate: 80,
    respiratoryRate: 16,
    temperature: 98.6,
    spO2: 98,
    ...overrides,
  });
  const metricSeverity = (breaches, metric) => breaches.find((breach) => breach.metric === metric)?.severity || null;

  // Built-in baseline rules use the requested cutoffs across all five vitals without capping outliers.
  assert.equal((await evaluateReadings()).length, 0, 'Normal five-vital measurements must not breach baseline rules');
  for (const [metric, overrides] of [
    ['systolicBp', { bloodPressure: '90/80' }],
    ['systolicBp', { bloodPressure: '140/80' }],
    ['diastolicBp', { bloodPressure: '120/60' }],
    ['diastolicBp', { bloodPressure: '120/90' }],
    ['heartRate', { heartRate: 120 }],
    ['respiratoryRate', { respiratoryRate: 11 }],
    ['spO2', { spO2: 94 }],
    ['spO2', { spO2: 90 }],
    ['temperature', { temperature: 96.9 }],
    ['temperature', { temperature: 99.6 }],
  ]) {
    assert.equal(metricSeverity(await evaluateReadings(overrides), metric), 'Warning', `${metric} warning threshold`);
  }
  for (const [metric, overrides] of [
    ['systolicBp', { bloodPressure: '85/80' }],
    ['systolicBp', { bloodPressure: '180/80' }],
    ['diastolicBp', { bloodPressure: '120/50' }],
    ['diastolicBp', { bloodPressure: '120/120' }],
    ['heartRate', { heartRate: 130 }],
    ['respiratoryRate', { respiratoryRate: 7 }],
    ['spO2', { spO2: 89 }],
    ['temperature', { temperature: 94.9 }],
    ['temperature', { temperature: 103 }],
  ]) {
    assert.equal(metricSeverity(await evaluateReadings(overrides), metric), 'Critical', `${metric} critical threshold`);
  }
  assert.equal(metricSeverity(await evaluateReadings({ respiratoryRate: 2000 }), 'respiratoryRate'), 'Critical');
  assert.equal(metricSeverity(await evaluateReadings({ spO2: 2000 }), 'spO2'), 'Critical');
  assert.equal(metricSeverity(await evaluateReadings({ spO2: 29 }), 'spO2'), 'Critical');
  assert.equal(metricSeverity(await evaluateReadings({ heartRate: 2000 }), 'heartRate'), 'Critical');
  assert.equal(metricSeverity(await evaluateReadings({ heartRate: -2000 }), 'heartRate'), 'Critical');
  for (const bloodPressure of ['1000/67', '200000/80', '120/200']) {
    const breaches = await evaluateReadings({ bloodPressure });
    assert.equal(breaches.find((breach) => breach.alertType === 'Abnormal BP')?.severity, 'Critical', `${bloodPressure} must remain critical`);
    assert.match(breaches.find((breach) => breach.alertType === 'Abnormal BP')?.recordedValue || '', new RegExp(bloodPressure.replace('/', '\\/')));
  }
  assert.equal(metricSeverity(await evaluateReadings({ respiratoryRate: 12 }), 'respiratoryRate'), null);
  assert.equal(metricSeverity(await evaluateReadings({ respiratoryRate: 20 }), 'respiratoryRate'), null);
  assert.equal(metricSeverity(await evaluateReadings({ respiratoryRate: 8 }), 'respiratoryRate'), 'Warning');
  assert.equal(metricSeverity(await evaluateReadings({ respiratoryRate: 30 }), 'respiratoryRate'), 'Warning');
  assert.equal(metricSeverity(await evaluateReadings({ spO2: 95 }), 'spO2'), null);
  assert.equal(metricSeverity(await evaluateReadings({ spO2: 100 }), 'spO2'), null);
  assert.equal(metricSeverity(await evaluateReadings({ temperature: 97 }), 'temperature'), null);
  assert.equal(metricSeverity(await evaluateReadings({ temperature: 99.5 }), 'temperature'), null);
  assert.equal(metricSeverity(await evaluateReadings({ temperature: 95 }), 'temperature'), 'Warning');
  console.log('✅ Test 1a passed: All five vital metrics classify normal, warning, critical, and extreme values');

  const overridePatientId = '00000000-0000-4000-8000-000000000001';
  await AlertRule.create({
    ruleName: 'Simulated patient-specific HR override',
    metric: 'heartRate',
    alertType: 'Patient-specific Heart Rate',
    criticalLow: 30,
    criticalHigh: 180,
    highLow: 40,
    highHigh: 130,
    unit: 'bpm',
    ageMin: 0,
    ageMax: 150,
    patientId: overridePatientId,
    severity: 'Critical',
    isApproved: true,
    approvedBy: 'Simulated test clinician',
    approvedAt: new Date(),
    isActive: true,
  });
  const overrideBreaches = await evaluateVitalReadings({
    patientId: overridePatientId,
    patientAge: 35,
    heartRate: 134,
  });
  assert.equal(metricSeverity(overrideBreaches, 'heartRate'), 'Warning', 'Approved patient-specific thresholds remain authoritative');
  console.log('✅ Test 1b passed: Approved patient-specific alert thresholds remain authoritative');

  // Assign Doctor A to Simulated Test Patient via Appointment
  await Appointment.create({
    patientId: patient.id,
    doctorId: doctorA.id,
    appointmentDate: '2026-12-01',
    timeSlot: '10:00 AM',
    status: 'Scheduled',
  });

  const emittedEvents = [];
  const mockSocketEmitterOnline = (userId, event, payload) => {
    emittedEvents.push({ userId, event, payload });
    return { delivered: true, socketCount: 1 };
  };
  const mockPushSkipped = async () => ({ delivered: false, skipped: true });
  const mockSmsOk = async () => ({ sent: true, simulated: false });

  // 1. Normal vital readings do NOT create critical alerts
  const normalResult = await evaluateAndCreateCriticalAlerts({
    patient: { ...patient.toJSON(), User: patUser.toJSON() },
    nurseUser,
    admission: { id: 'adm-sim-1', ward: 'Ward 02', doctorId: doctorA.id, assignedNurseId: nurse.id },
    vitalsInput: { bloodPressure: '118/76', pulseRate: '74', respiratoryRate: '16', temperature: '98.6', spO2: '99', notes: 'Resting comfortably' },
    socketEmitter: mockSocketEmitterOnline,
    pushSender: mockPushSkipped,
    smsSender: mockSmsOk,
  });
  assert.equal(normalResult.alerts.length, 0, 'Normal vitals must not create critical alerts');
  console.log('✅ Test 1 passed: Normal vital readings do not create critical alerts');

  // 2, 3, 4. Configured critical reading creates alert -> notifies responsible doctor & assigned nurse
  const vitalLog = await NurseLog.create({
    patientId: patient.id,
    admissionId: 'adm-sim-1',
    nurseId: nurse.id,
    patientName: patUser.name,
    vitals: 'BP: 120/80 | HR: 82 bpm | RR: 18/min | SpO2: 86% | Temp: 98.6°F',
    spO2: 86,
    loggedBy: nurseUser.name,
  });

  const critResult = await evaluateAndCreateCriticalAlerts({
    patient: { ...patient.toJSON(), User: patUser.toJSON() },
    nurseUser,
    admission: { id: 'adm-sim-1', ward: 'Ward 02', doctorId: doctorA.id, assignedNurseId: nurse.id },
    vitalLog,
    vitalsInput: { bloodPressure: '120/80', pulseRate: '82', respiratoryRate: '18', temperature: '98.6', spO2: '86', notes: 'Simulated test hypoxemia reading' },
    socketEmitter: mockSocketEmitterOnline,
    pushSender: mockPushSkipped,
    smsSender: mockSmsOk,
  });

  assert.equal(critResult.alerts.length, 1, 'Critical SpO2 reading must create 1 alert');
  const alertId = critResult.alerts[0].alert.id;
  assert.equal(critResult.alerts[0].alert.assignedDoctorId, doctorA.id);
  assert.equal(critResult.alerts[0].alert.assignedNurseId, nurse.id);
  assert.ok(emittedEvents.some((e) => e.userId === docAUser.id && e.event === 'critical_alert:new'), 'Responsible Doctor must receive real-time alert');
  assert.ok(emittedEvents.some((e) => e.userId === nurseUser.id && e.event === 'critical_alert:new'), 'Assigned Nurse must receive real-time alert');
  assert.ok(!emittedEvents.some((e) => e.userId === docBUser.id), 'Unrelated Doctor must NEVER receive alert');
  console.log('✅ Tests 2, 3 & 4 passed: Critical alert created and routed in real time to responsible doctor & assigned nurse');

  // 5. Unauthorized doctor cannot access or acknowledge unrelated patient alert
  const resDocBList = createMockRes();
  await getCriticalAlerts({ user: { id: docBUser.id, role: 'doctor' }, query: {} }, resDocBList, (e) => { throw e; });
  assert.equal(resDocBList.body.data.length, 0, 'Unrelated Doctor B must not see Doctor A alert');

  const resDocBAck = createMockRes();
  await acknowledgeCriticalAlert({ user: { id: docBUser.id, role: 'doctor', name: docBUser.name }, params: { id: alertId }, body: {} }, resDocBAck, (e) => { throw e; });
  assert.equal(resDocBAck.statusCode, 403, 'Unauthorized Doctor B must receive 403 Forbidden');
  console.log('✅ Test 5 passed: Unauthorized doctor blocked (403 Forbidden) from unrelated patient alerts');

  // 6. Duplicate alerts are prevented for the same ongoing event
  const dupResult = await evaluateAndCreateCriticalAlerts({
    patient: { ...patient.toJSON(), User: patUser.toJSON() },
    nurseUser,
    admission: { id: 'adm-sim-1', ward: 'Ward 02', doctorId: doctorA.id, assignedNurseId: nurse.id },
    vitalsInput: { bloodPressure: '120/80', pulseRate: '84', respiratoryRate: '18', temperature: '98.6', spO2: '85', notes: 'Repeat low SpO2' },
    socketEmitter: mockSocketEmitterOnline,
    pushSender: mockPushSkipped,
    smsSender: mockSmsOk,
  });
  assert.equal(dupResult.alerts[0].isDuplicate, true, 'Ongoing event must be deduplicated');
  assert.ok(
    emittedEvents.some((e) => e.userId === docAUser.id && e.event === 'critical_alert:updated'),
    'Repeated abnormal readings must trigger an immediate doctor dashboard update'
  );
  assert.ok(
    emittedEvents.some((e) => e.userId === nurseUser.id && e.event === 'critical_alert:updated'),
    'Repeated abnormal readings must trigger an immediate nurse dashboard update'
  );
  const totalOpenSpO2 = await CriticalAlert.count({ where: { patientId: patient.id, alertType: 'Low SpO2', status: 'Active' } });
  assert.equal(totalOpenSpO2, 1, 'Only 1 active Low SpO2 alert should exist');
  console.log('✅ Test 6 passed: Duplicate alerts prevented for same ongoing event');

  // 7. Acknowledgement updates alert status with user & timestamp
  const resAck = createMockRes();
  await acknowledgeCriticalAlert(
    { user: { id: docAUser.id, role: 'doctor', name: docAUser.name }, params: { id: alertId }, body: { clinicalNotes: 'Bedside oxygen review initiated.' } },
    resAck,
    (e) => { throw e; }
  );
  assert.equal(resAck.statusCode, 200);
  assert.equal(resAck.body.data.status, 'Acknowledged');
  assert.ok(resAck.body.data.acknowledgedAt && resAck.body.data.acknowledgedBy.includes('Assigned Doctor'));
  console.log('✅ Test 7 passed: Acknowledgement updated alert status with doctor & timestamp');

  // 8. Resolution recorded with user & timestamp
  const resResolve = createMockRes();
  await resolveCriticalAlert(
    { user: { id: docAUser.id, role: 'doctor', name: docAUser.name }, params: { id: alertId }, body: { clinicalNotes: 'SpO2 stabilized at 97%.' } },
    resResolve,
    (e) => { throw e; }
  );
  assert.equal(resResolve.statusCode, 200);
  assert.equal(resResolve.body.data.status, 'Resolved');
  assert.ok(resResolve.body.data.resolvedAt && resResolve.body.data.resolvedBy.includes('Assigned Doctor'));
  console.log('✅ Test 8 passed: Resolution recorded with user, notes, and timestamp');

  // 9. Notification failures are logged, retried, and unacknowledged alerts escalate
  const offlineEmitter = () => ({ delivered: false, socketCount: 0, reason: 'Client disconnected' });
  const failResult = await evaluateAndCreateCriticalAlerts({
    patient: { ...patient.toJSON(), User: patUser.toJSON() },
    nurseUser,
    admission: { id: 'adm-sim-1', ward: 'Ward 02', doctorId: doctorA.id, assignedNurseId: nurse.id },
    vitalsInput: { bloodPressure: '190/120', pulseRate: '80', respiratoryRate: '16', temperature: '98.6', spO2: '98', notes: 'Simulated hypertensive test reading' },
    socketEmitter: offlineEmitter,
    pushSender: mockPushSkipped,
    smsSender: async () => ({ sent: false, simulated: false, reason: 'SMS timeout' }),
  });
  const bpAlert = failResult.alerts[0].alert;
  const failedRowsBefore = await NotificationDelivery.count({ where: { alertId: bpAlert.id, deliveryStatus: 'Failed' } });
  assert.ok(failedRowsBefore >= 2, 'Disconnected socket & failed SMS must be logged as Failed');

  // Retry succeeds when client reconnects + escalates unacknowledged alert past timeout
  const futureNow = new Date(Date.now() + 15 * 60 * 1000);
  const monitorRes = await processAlertRetriesAndEscalations({
    now: futureNow,
    escalationMinutes: 10,
    socketEmitter: mockSocketEmitterOnline,
    adminEmitter: () => ({ delivered: true, socketCount: 1 }),
    pushSender: mockPushSkipped,
    smsSender: mockSmsOk,
  });
  assert.ok(monitorRes.retried >= 2 && monitorRes.recovered >= 2, 'Failed deliveries must be retried and recovered');
  assert.equal(monitorRes.escalated, 1, 'Unacknowledged alert past 10m must escalate to backup pathway');
  await bpAlert.reload();
  assert.equal(bpAlert.escalatedLevel, 1);
  console.log('✅ Test 9 passed: Notification failures logged/retried & unacknowledged alert escalated');

  // 9b. Doctor issues Interim Bedside Orders (medications + checklist + ETA) & Nurse marks items Given/Completed
  const resOrders = createMockRes();
  await saveInterimOrders(
    {
      user: { id: docAUser.id, role: 'doctor', name: docAUser.name },
      params: { id: bpAlert.id },
      body: {
        medications: [{ name: 'Aspirin', dosage: '300mg', route: 'Oral' }],
        checklist: [{ task: 'Monitor pulse & SpO2 every 5 mins' }],
        etaNote: 'Arriving at Ward 02 in 10 minutes.',
      },
    },
    resOrders,
    (e) => { throw e; }
  );
  assert.equal(resOrders.statusCode, 200);
  const medItemId = resOrders.body.data.interimOrders.medications[0].id;
  const chkItemId = resOrders.body.data.interimOrders.checklist[0].id;

  const resToggleMed = createMockRes();
  await toggleInterimOrderItem(
    { user: { id: nurseUser.id, role: 'nurse', name: nurseUser.name }, params: { id: bpAlert.id, itemId: medItemId }, body: { itemType: 'medication' } },
    resToggleMed,
    (e) => { throw e; }
  );
  assert.equal(resToggleMed.statusCode, 200);
  assert.equal(resToggleMed.body.data.interimOrders.medications[0].given, true);

  const resToggleChk = createMockRes();
  await toggleInterimOrderItem(
    { user: { id: nurseUser.id, role: 'nurse', name: nurseUser.name }, params: { id: bpAlert.id, itemId: chkItemId }, body: { itemType: 'checklist' } },
    resToggleChk,
    (e) => { throw e; }
  );
  assert.equal(resToggleChk.statusCode, 200);
  assert.equal(resToggleChk.body.data.interimOrders.checklist[0].completed, true);
  console.log('✅ Test 9b passed: Doctor interim bedside medications/checklist issued & Nurse marked Given/Done');

  // 10. Logging abnormal vitals for a new admission creates and exposes a linked alert
  const admittedPatientUser = await User.create({
    name: 'New Ward Patient',
    email: 'sim.new-ward-patient@test.local',
    password: 'hash',
    role: 'patient',
  });
  const admittedPatient = await Patient.create({
    userId: admittedPatientUser.id,
    age: 35,
    gender: 'Female',
    room: 'Outpatient',
  });
  const attendingUser = await User.create({
    name: 'New Admission Doctor',
    email: 'sim.new-admission-doctor@test.local',
    password: 'hash',
    role: 'doctor',
  });
  const attendingDoctor = await Doctor.create({
    userId: attendingUser.id,
    specialization: 'General Medicine',
    licenseNumber: 'SIM-DOC-NEW-ADMISSION',
    status: 'Approved',
  });
  const previousNurseUser = await User.create({
    name: 'Previous Ward Nurse',
    email: 'sim.previous-ward-nurse@test.local',
    password: 'hash',
    role: 'nurse',
  });
  const previousNurse = await Nurse.create({
    userId: previousNurseUser.id,
    department: 'Ward 02',
    licenseNumber: 'SIM-NUR-PREVIOUS',
    status: 'Approved',
  });
  const admissionOrderRes = createMockRes();
  await orderAdmission(
    {
      user: { id: attendingUser.id, name: attendingUser.name, role: 'doctor' },
      body: {
        patientId: admittedPatient.id,
        patientName: admittedPatientUser.name,
        ward: 'TBD',
        assignedNurseId: nurse.id,
        assignedNurseName: nurseUser.name,
        admissionReason: 'Simulated admission for vitals alert regression coverage',
      },
    },
    admissionOrderRes,
    (e) => { throw e; }
  );
  assert.equal(admissionOrderRes.statusCode, 201);
  const activeAdmissionId = admissionOrderRes.body.data.id;
  assert.equal(admissionOrderRes.body.data.doctorId, attendingDoctor.id);

  const admissionConfirmRes = createMockRes();
  await confirmAdmission(
    {
      params: { id: activeAdmissionId },
      user: { id: nurseUser.id, name: nurseUser.name, role: 'nurse' },
      body: { ward: 'Ward A - Bed 10', bedNumber: '10' },
    },
    admissionConfirmRes,
    (e) => { throw e; }
  );
  assert.equal(admissionConfirmRes.statusCode, 200);
  const activeAdmission = await WardAdmission.findByPk(activeAdmissionId);
  assert.equal(activeAdmission.doctorId, attendingDoctor.id);
  assert.equal(activeAdmission.nurseId, nurse.id);

  const vitalsRes = createMockRes();
  await recordVitals(
    {
      user: { id: nurseUser.id, name: nurseUser.name, role: 'nurse' },
      body: {
        patientId: admittedPatient.id,
        patientName: admittedPatientUser.name,
        admissionId: activeAdmissionId,
        bloodPressure: '200000/80',
        pulseRate: '134',
        respiratoryRate: '2000',
        temperature: '103',
        spO2: '2000',
        notes: 'Simulated newly admitted patient extreme vitals',
      },
    },
    vitalsRes,
    (e) => { throw e; }
  );
  assert.equal(vitalsRes.statusCode, 201);
  assert.equal(vitalsRes.body.criticalAlerts.length, 5, 'All five abnormal vital measurements must generate alerts');
  for (const alertType of [
    'Abnormal BP',
    'Abnormal Heart Rate',
    'Abnormal Respiratory Rate',
    'Abnormal Body Temperature',
    'Low SpO2',
  ]) {
    const alert = vitalsRes.body.criticalAlerts.find((item) => item.alertType === alertType);
    assert.ok(alert, `${alertType} must be generated from the saved vitals`);
    assert.equal(alert.severity, 'Critical');
    assert.equal(alert.patientId, admittedPatient.id);
    assert.equal(alert.admissionId, activeAdmissionId);
    assert.equal(alert.assignedDoctorId, attendingDoctor.id);
    assert.equal(alert.assignedNurseId, nurse.id);
  }
  const generatedHeartRateAlert = vitalsRes.body.criticalAlerts.find((alert) => /heart/i.test(alert.alertType));
  assert.ok(generatedHeartRateAlert, 'HR 134 must generate a heart-rate alert from the active alert rules');
  assert.equal(generatedHeartRateAlert.status, 'Active');
  assert.ok(generatedHeartRateAlert.vitalLogId, 'Generated alert must link to the saved NurseLog');

  // Simulate older/stale direct assignments; active admission assignments still grant current-care-team visibility.
  await generatedHeartRateAlert.update({
    assignedDoctorId: doctorA.id,
    assignedNurseId: previousNurse.id,
  });
  const resNewAdmissionNurse = createMockRes();
  await getCriticalAlerts(
    { user: { id: nurseUser.id, role: 'nurse' }, query: {} },
    resNewAdmissionNurse,
    (e) => { throw e; }
  );
  assert.ok(
    resNewAdmissionNurse.body.data.some((alert) => alert.id === generatedHeartRateAlert.id),
    'Assigned nurse must see an alert through the active WardAdmission assignment'
  );
  const resNewAdmissionDoctor = createMockRes();
  await getCriticalAlerts(
    { user: { id: attendingUser.id, role: 'doctor' }, query: {} },
    resNewAdmissionDoctor,
    (e) => { throw e; }
  );
  assert.ok(
    resNewAdmissionDoctor.body.data.some((alert) => alert.id === generatedHeartRateAlert.id),
    'Attending doctor must see an alert through the active WardAdmission assignment'
  );
  const resNewAdmissionAcknowledge = createMockRes();
  await acknowledgeCriticalAlert(
    {
      user: { id: attendingUser.id, role: 'doctor', name: attendingUser.name },
      params: { id: generatedHeartRateAlert.id },
      body: {},
    },
    resNewAdmissionAcknowledge,
    (e) => { throw e; }
  );
  assert.equal(
    resNewAdmissionAcknowledge.statusCode,
    200,
    'Attending doctor can act on the alert through the active admission assignment'
  );
  console.log('✅ Test 10 passed: New-admission logging generates all five extreme-vital alerts and exposes them through both active-care-team assignments');

  // 11. Active ward patients remain visible even if an alert has a stale Outpatient ward label
  await WardAdmission.create({
    id: 'adm-sim-active-ward',
    patientId: patient.id,
    patientName: patUser.name,
    ward: 'Ward 02 - Bed 04',
    status: 'Admitted',
  });
  await bpAlert.update({ ward: 'Outpatient' });

  const resNurseAdmittedAlert = createMockRes();
  await getCriticalAlerts(
    { user: { id: nurseUser.id, role: 'nurse' }, query: {} },
    resNurseAdmittedAlert,
    (e) => { throw e; }
  );
  assert.ok(
    resNurseAdmittedAlert.body.data.some((alert) => alert.id === bpAlert.id),
    'Nurse must see alerts for a database-confirmed admitted patient even if the alert ward label is stale'
  );

  const resDoctorAdmittedAlert = createMockRes();
  await getCriticalAlerts(
    { user: { id: docAUser.id, role: 'doctor' }, query: {} },
    resDoctorAdmittedAlert,
    (e) => { throw e; }
  );
  assert.ok(
    resDoctorAdmittedAlert.body.data.some((alert) => alert.id === bpAlert.id),
    'Responsible doctor must see alerts for a database-confirmed admitted patient even if the alert ward label is stale'
  );
  console.log('✅ Test 11 passed: Both care roles see alerts for currently admitted patients');

  // 12. Alerts remain persisted after backend restart (re-opening SQLite database cleanly)
  const persistedCountBeforeClose = await CriticalAlert.count();
  await sequelize.close();

  const { Sequelize } = await import('sequelize');
  const freshConn = new Sequelize({ dialect: 'sqlite', storage: testDbPath, logging: false });
  const [rows] = await freshConn.query('SELECT COUNT(*) AS cnt FROM "CriticalAlerts"');
  assert.equal(Number(rows[0].cnt), persistedCountBeforeClose, 'Alerts must survive backend restart');
  await freshConn.close();
  console.log('✅ Test 12 passed: Critical alerts persisted across backend restart');

  console.log('\n🎉 ALL 12 REAL-TIME CRITICAL PATIENT ALERT TESTS PASSED!');
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  process.exit(0);
} catch (err) {
  console.error('❌ Test failed:', err);
  try { await sequelize.close(); } catch { /* ignore */ }
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  process.exit(1);
}
