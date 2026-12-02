import assert from 'node:assert/strict';

// Use isolated in-memory SQLite so production Supabase data is untouched during test runs
process.env.DB_CONNECTION_STRING = '';
process.env.DB_STORAGE = ':memory:';
process.env.TEXTBEE_API_KEY = '';
process.env.TEXTBEE_DEVICE_ID = '';
process.env.SMSLENZ_API_KEY = '';

const {
  sequelize,
  User,
  Patient,
  Doctor,
  Appointment,
  Prescription,
  MedicationReminder,
  ReminderLog,
  HealthUpdate,
} = await import('../src/models/index.js');

const {
  syncPrescriptionReminders,
  processDueMedicationReminders,
  zonedDateTimeToUtc,
  DEFAULT_TIMEZONE,
} = await import('../src/services/medicationReminder.service.js');

const {
  createMedicationReminder,
  recordMedicationTaken,
  recordMedicationNotTaken,
  pauseMedicationReminder,
  completeMedicationReminder,
  getMedicationReminders,
} = await import('../src/controllers/medicationReminder.controller.js');

const { validatePrescriptionPayload } = await import('../src/utils/prescriptionValidation.js');
const { writePrescription } = await import('../src/controllers/appointment.controller.js');

const createMockRes = () => {
  const res = {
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
  };
  return res;
};

try {
  await sequelize.sync({ force: true });

  // Seed Doctor + Patient A + Patient B
  const docUser = await User.create({ name: 'Dr. Maya Fernando', email: 'maya@test.lk', password: 'hash', role: 'doctor' });
  const doctor = await Doctor.create({ userId: docUser.id, specialization: 'Cardiologist', licenseNumber: 'LIC-9001', status: 'Approved' });

  const patAUser = await User.create({ name: 'Alex Perera', email: 'alex@test.lk', password: 'hash', role: 'patient' });
  const patientA = await Patient.create({ userId: patAUser.id, phone: '0771234567', age: 40, gender: 'Male' });

  const patBUser = await User.create({ name: 'Nimal Silva', email: 'nimal@test.lk', password: 'hash', role: 'patient' });
  const patientB = await Patient.create({ userId: patBUser.id, phone: '0777654321', age: 35, gender: 'Male' });

  const appt = await Appointment.create({
    patientId: patientA.id,
    doctorId: doctor.id,
    appointmentDate: '2026-11-25',
    timeSlot: '09:00 AM',
    status: 'Scheduled',
  });

  // 1 & 2. Doctor creates prescription with multiple reminder times -> auto-generates reminders
  const rx = await Prescription.create({
    appointmentId: appt.id,
    patientId: patientA.id,
    doctorId: doctor.id,
    medicines: 'Amoxicillin 500mg',
    dosage: '500mg',
    frequency: 'Three times daily',
    reminderTimes: ['08:00', '14:00', '20:00'],
    startDate: '2026-11-25',
    endDate: '2026-12-28',
    timezone: DEFAULT_TIMEZONE,
    dosageInstructions: 'Take after meals',
    status: 'Issued',
  });

  const generated = await syncPrescriptionReminders(rx);
  assert.equal(generated.length, 3, 'Should generate 3 reminders for 3 reminder times');
  console.log('✅ Test 1 & 2 passed: Prescription automatically generated 3 medication reminders');

  // 3 & 4. Due reminder triggers SMS + In-App HealthUpdate + ReminderLogs
  const morningRem = generated.find((r) => String(r.reminderTime).startsWith('08:00'));
  const dueUtc = zonedDateTimeToUtc('2026-11-26', '08:00:00', DEFAULT_TIMEZONE);
  morningRem.nextReminderAt = dueUtc;
  await morningRem.save();

  const sentMessages = [];
  const mockSmsSuccess = async (payload) => {
    sentMessages.push(payload);
    return { sent: true, simulated: false, contact: '+94771234567', message: 'ok' };
  };

  const run1 = await processDueMedicationReminders({ now: new Date(dueUtc.getTime() + 60 * 1000), smsSender: mockSmsSuccess });
  assert.equal(run1.sentSms, 1, 'Should send 1 SMS');
  assert.equal(run1.inAppCreated, 1, 'Should create 1 in-app HealthUpdate');
  assert.equal(sentMessages[0].patientName, 'Alex Perera');

  const updates = await HealthUpdate.findAll({ where: { patientId: patientA.id, category: 'Medication Reminder' } });
  assert.equal(updates.length, 1, 'Patient should have 1 in-app Medication Reminder notification');
  console.log('✅ Test 3 & 4 passed: SMS & In-App notification sent at scheduled Asia/Colombo time');

  // 5. Duplicate prevention: re-running with same nextReminderAt does NOT send duplicate SMS
  morningRem.nextReminderAt = dueUtc;
  await morningRem.save();
  const runDup = await processDueMedicationReminders({ now: new Date(dueUtc.getTime() + 120 * 1000), smsSender: mockSmsSuccess });
  assert.equal(runDup.sentSms, 0, 'Duplicate SMS must be prevented for same scheduled dose');
  assert.equal(runDup.inAppCreated, 0, 'Duplicate in-app notification must be prevented');
  console.log('✅ Test 5 passed: Duplicate notifications prevented');

  // 6. Patient marks Taken and Not Taken
  const resTaken = createMockRes();
  await recordMedicationTaken({ user: { id: patAUser.id, role: 'patient' }, params: { id: morningRem.id }, body: {} }, resTaken, (e) => { throw e; });
  assert.equal(resTaken.statusCode, 200);
  assert.equal(resTaken.body.data.lastTakenStatus, 'Taken');

  const resNotTaken = createMockRes();
  await recordMedicationNotTaken({ user: { id: patAUser.id, role: 'patient' }, params: { id: morningRem.id }, body: { reason: 'Forgot' } }, resNotTaken, (e) => { throw e; });
  assert.equal(resNotTaken.statusCode, 200);
  assert.equal(resNotTaken.body.data.lastTakenStatus, 'Not Taken');
  assert.equal(resNotTaken.body.medicationAdherence, 50, 'Adherence should update to 50% (1 Taken, 1 Not Taken)');
  console.log('✅ Test 6 passed: Patient Taken / Not Taken recorded & adherence recalculated');

  // 7. Unauthorized user cannot access another patient's reminders
  const resUnauth = createMockRes();
  await recordMedicationTaken({ user: { id: patBUser.id, role: 'patient' }, params: { id: morningRem.id }, body: {} }, resUnauth, (e) => { throw e; });
  assert.equal(resUnauth.statusCode, 403, 'Patient B must receive 403 for Patient A reminder');

  const resListB = createMockRes();
  await getMedicationReminders({ user: { id: patBUser.id, role: 'patient' }, query: {} }, resListB, (e) => { throw e; });
  assert.equal(resListB.body.data.length, 0, 'Patient B must not see Patient A reminders');
  console.log('✅ Test 7 passed: Patient privacy enforced (403 on cross-patient access)');

  // 8. Failed SMS logged and retried
  const afternoonRem = generated.find((r) => String(r.reminderTime).startsWith('14:00'));
  const afternoonUtc = zonedDateTimeToUtc('2026-11-26', '14:00:00', DEFAULT_TIMEZONE);
  afternoonRem.nextReminderAt = afternoonUtc;
  await afternoonRem.save();

  const mockSmsFail = async () => ({ sent: false, simulated: false, contact: '+94771234567', reason: 'Gateway timeout' });
  const failRun = await processDueMedicationReminders({ now: new Date(afternoonUtc.getTime() + 30 * 1000), smsSender: mockSmsFail });
  assert.equal(failRun.failedSms, 1);
  await afternoonRem.reload();
  assert.equal(afternoonRem.retryCount, 1, 'Retry count should increment to 1');
  assert.ok(afternoonRem.nextReminderAt > afternoonUtc, 'Next retry should be scheduled 5 minutes later');

  const retryRun = await processDueMedicationReminders({ now: new Date(afternoonRem.nextReminderAt.getTime() + 1000), smsSender: mockSmsSuccess });
  assert.equal(retryRun.sentSms, 1, 'Retry should succeed on second attempt');
  await afternoonRem.reload();
  assert.equal(afternoonRem.retryCount, 0, 'Retry count should reset after success');
  console.log('✅ Test 8 passed: Failed SMS logged, retried after 5m, and succeeded');

  // 9. Missed reminder after server downtime (>2h late) expires cleanly without stale SMS
  const eveningRem = generated.find((r) => String(r.reminderTime).startsWith('20:00'));
  const eveningUtc = zonedDateTimeToUtc('2026-11-26', '20:00:00', DEFAULT_TIMEZONE);
  eveningRem.nextReminderAt = eveningUtc;
  await eveningRem.save();

  const missedRun = await processDueMedicationReminders({ now: new Date(eveningUtc.getTime() + 4 * 60 * 60 * 1000), smsSender: mockSmsSuccess });
  assert.equal(missedRun.expiredMissed, 1, 'Stale missed reminder should be marked Expired');
  assert.equal(missedRun.sentSms, 0, 'Stale missed reminder must not blast late SMS');
  console.log('✅ Test 9 passed: Missed reminder after downtime expired and advanced cleanly');

  // 10. Pause & Complete API endpoints + Expiration after endDate
  const resPause = createMockRes();
  await pauseMedicationReminder({ user: { id: patAUser.id, role: 'patient' }, params: { id: eveningRem.id }, body: {} }, resPause, (e) => { throw e; });
  assert.equal(resPause.body.data.status, 'Paused');

  const resComplete = createMockRes();
  await completeMedicationReminder({ user: { id: patAUser.id, role: 'patient' }, params: { id: eveningRem.id }, body: {} }, resComplete, (e) => { throw e; });
  assert.equal(resComplete.body.data.status, 'Completed');

  // Expiration past endDate
  const expiredRem = await MedicationReminder.create({
    patientId: patientA.id,
    prescriptionId: rx.id,
    medicationName: 'Vitamin C',
    dosage: '500mg',
    reminderTime: '09:00:00',
    startDate: '2026-11-20',
    endDate: '2026-11-22',
    timezone: DEFAULT_TIMEZONE,
    status: 'Active',
    nextReminderAt: zonedDateTimeToUtc('2026-11-23', '09:00:00', DEFAULT_TIMEZONE),
  });
  await processDueMedicationReminders({ now: zonedDateTimeToUtc('2026-11-25', '10:00:00', DEFAULT_TIMEZONE), smsSender: mockSmsSuccess });
  await expiredRem.reload();
  assert.equal(expiredRem.status, 'Completed', 'Reminder past endDate must auto-complete');
  console.log('✅ Test 10 passed: Pause, Complete, and auto-expiration past endDate verified');

  // 11. Doctor updates & cancels prescription -> reminders updated / deactivated
  rx.reminderTimes = ['09:00'];
  await rx.save();
  await syncPrescriptionReminders(rx);
  const afterEdit = await MedicationReminder.findAll({ where: { prescriptionId: rx.id } });
  const activeAfterEdit = afterEdit.filter((r) => r.status === 'Active');
  assert.equal(activeAfterEdit.length, 1, 'Updating prescription should keep only the new 09:00 reminder Active');

  rx.status = 'Cancelled';
  await rx.save();
  await syncPrescriptionReminders(rx);
  const activeAfterCancel = await MedicationReminder.count({ where: { prescriptionId: rx.id, status: 'Active' } });
  assert.equal(activeAfterCancel, 0, 'Cancelling prescription must deactivate all active reminders');
  console.log('✅ Test 11 passed: Prescription update & cancellation sync verified');

  // 12. Prescription clinical validation rules (invalid dosage unit, frequency mismatch, reminder count, duration mismatch, chronological sort)
  const badRxCheck = validatePrescriptionPayload({
    medicines: 'amoxilin 500GB',
    dosage: '6000GB',
    frequency: 'Twice daily',
    reminderTimes: ['09:00', '20:02', '12:00'],
    startDate: '2026-11-25',
    endDate: '2026-11-30',
    dosageInstructions: '3 times daily after meals; Complete full 5-day course',
    status: 'Issued',
  });
  assert.equal(badRxCheck.valid, false, 'Conflicting prescription must fail validation');
  assert.ok(badRxCheck.errors.some((e) => /medication name/i.test(e)), 'Must catch 500GB in medication name');
  assert.ok(badRxCheck.errors.some((e) => /dosage format/i.test(e)), 'Must catch 6000GB dosage');
  assert.ok(badRxCheck.errors.some((e) => /requires exactly 2 reminder times/i.test(e)), 'Must catch 3 times on Twice daily');
  assert.ok(badRxCheck.errors.some((e) => /Frequency mismatch/i.test(e)), 'Must catch Twice daily vs 3 times daily');
  assert.ok(badRxCheck.errors.some((e) => /duration mismatch/i.test(e)), 'Must catch 6 calendar days vs 5-day course');
  assert.deepEqual(badRxCheck.sortedReminderTimes, ['09:00', '12:00', '20:02'], 'Must sort reminder times chronologically');

  const validRxCheck = validatePrescriptionPayload({
    medicines: 'Amoxicillin 500mg',
    dosage: '500mg',
    frequency: 'Three times daily',
    reminderTimes: ['20:00', '08:00', '14:00'],
    startDate: '2026-11-25',
    endDate: '2026-11-29',
    dosageInstructions: '3 times daily after meals; Complete full 5-day course',
    status: 'Issued',
  });
  assert.equal(validRxCheck.valid, true, 'Valid prescription must pass validation');
  assert.deepEqual(validRxCheck.sortedReminderTimes, ['08:00', '14:00', '20:00']);
  console.log('✅ Test 12 passed: Clinical prescription validation & chronological sorting verified');

  // 13. Per-appointment duplicate medicine prevention & sequential multi-medicine SMS
  process.env.SMSLENZ_USER_ID = '';
  process.env.SMSLENZ_API_KEY = '';
  const dupInlineCheck = validatePrescriptionPayload({
    medicines: 'Amoxicillin 500mg, amoxicillin 250mg',
    dosage: '500mg',
    frequency: 'Twice daily',
    reminderTimes: ['08:00', '20:00'],
    startDate: '2026-11-25',
    endDate: '2026-11-29',
    dosageInstructions: 'Twice daily',
    status: 'Issued',
  });
  assert.equal(dupInlineCheck.valid, false, 'Duplicate medicine in same prescription must fail validation');
  assert.ok(dupInlineCheck.errors.some((e) => /Duplicate medication/i.test(e)));

  const apptA1 = await Appointment.create({
    patientId: patientB.id,
    doctorId: doctor.id,
    appointmentDate: '2026-11-25',
    timeSlot: '10:00 AM',
    status: 'Scheduled',
  });
  const apptA2 = await Appointment.create({
    patientId: patientB.id,
    doctorId: doctor.id,
    appointmentDate: '2026-11-26',
    timeSlot: '11:00 AM',
    status: 'Scheduled',
  });

  const resRx1 = createMockRes();
  await writePrescription(
    {
      user: { id: docUser.id, role: 'doctor', name: docUser.name },
      body: {
        appointmentId: apptA1.id,
        medicines: 'Amoxicillin 500mg',
        dosage: '500mg',
        frequency: 'Twice daily',
        reminderTimes: ['08:00', '20:00'],
        startDate: '2026-11-25',
        endDate: '2026-12-05',
        dosageInstructions: 'Twice daily',
      },
    },
    resRx1,
    (e) => { throw e; }
  );
  assert.equal(resRx1.statusCode, 201, 'First prescription for Amoxicillin should succeed');

  const resRxSameAptDup = createMockRes();
  await writePrescription(
    {
      user: { id: docUser.id, role: 'doctor', name: docUser.name },
      body: {
        appointmentId: apptA1.id,
        medicines: 'amoxicillin 250mg',
        dosage: '250mg',
        frequency: 'Twice daily',
        reminderTimes: ['09:00', '21:00'],
        startDate: '2026-11-25',
        endDate: '2026-12-05',
        dosageInstructions: 'Twice daily',
        appendMedicine: true,
      },
    },
    resRxSameAptDup,
    (e) => { throw e; }
  );
  assert.equal(resRxSameAptDup.statusCode, 409, 'Prescribing same medicine type twice on the SAME appointment must return 409 Conflict');
  assert.ok(/already prescribed for this appointment/i.test(resRxSameAptDup.body.message));

  // On a NEW appointment (apptA2), prescribing the SAME medicine type while the active course has NOT expired must be blocked (409)
  const resRxActiveDupAcrossApts = createMockRes();
  await writePrescription(
    {
      user: { id: docUser.id, role: 'doctor', name: docUser.name },
      body: {
        appointmentId: apptA2.id,
        medicines: 'amoxicillin 250mg, paracetamol 500mg',
        dosage: '500mg',
        frequency: 'Twice daily',
        reminderTimes: ['09:00', '21:00'],
        startDate: '2026-11-26',
        endDate: '2026-12-05',
        dosageInstructions: 'Twice daily',
      },
    },
    resRxActiveDupAcrossApts,
    (e) => { throw e; }
  );
  assert.equal(resRxActiveDupAcrossApts.statusCode, 409, 'Prescribing an already-active unexpired medicine on another appointment must return 409 Conflict');
  assert.ok(/already prescribed to this patient/i.test(resRxActiveDupAcrossApts.body.message));

  // Once the previous course expires (endDate < today), prescribing the same medicine type on a NEW appointment IS allowed
  await MedicationReminder.update(
    { endDate: '2026-11-28' },
    { where: { patientId: patientB.id } }
  );
  const resRxNewAptSameMed = createMockRes();
  await writePrescription(
    {
      user: { id: docUser.id, role: 'doctor', name: docUser.name },
      body: {
        appointmentId: apptA2.id,
        medicines: 'amoxicillin 250mg, paracetamol 500mg',
        dosage: '500mg',
        frequency: 'Twice daily',
        reminderTimes: ['09:00', '21:00'],
        startDate: '2026-12-02',
        endDate: '2026-12-08',
        dosageInstructions: 'Twice daily',
      },
    },
    resRxNewAptSameMed,
    (e) => { throw e; }
  );
  assert.equal(resRxNewAptSameMed.statusCode, 201, 'Prescribing same medicine type on a NEW appointment after previous course expired must succeed');
  assert.equal(resRxNewAptSameMed.body.sms.totalMedicines, 2, 'SMS must be dispatched one after another for all prescribed medicines');
  assert.equal(resRxNewAptSameMed.body.sms.results.length, 2, 'Two sequential SMS messages must be generated for the 2 medicines');
  console.log('✅ Test 13 passed: Active unexpired duplicate medicine blocked with doctor alert (409), post-expiry re-prescription allowed, and sequential multi-medicine SMS verified');

  // 14. Patient can re-enable a Completed reminder, create custom-time alert, and receive 60m / 15m / 10m pre-dose SMS
  const completedRem = await MedicationReminder.create({
    patientId: patientA.id,
    medicationName: 'Cetirizine',
    dosage: '10mg',
    reminderTime: '18:00:00',
    startDate: '2026-11-20',
    endDate: '2026-11-25',
    timezone: DEFAULT_TIMEZONE,
    status: 'Completed',
    nextReminderAt: null,
  });

  const resReactivate = createMockRes();
  await pauseMedicationReminder(
    { user: { id: patAUser.id, role: 'patient' }, params: { id: completedRem.id }, body: { resume: true } },
    resReactivate,
    (e) => { throw e; }
  );
  assert.equal(resReactivate.statusCode, 200);
  assert.equal(resReactivate.body.data.status, 'Active', 'Patient must be able to re-enable a Completed reminder');
  assert.ok(resReactivate.body.data.nextReminderAt, 'Re-enabled reminder must have a valid nextReminderAt');

  const resCustom = createMockRes();
  await createMedicationReminder(
    {
      user: { id: patAUser.id, role: 'patient' },
      body: {
        medicationName: 'Ibuprofen',
        dosage: '200mg',
        reminderTime: '19:00',
        startDate: '2026-12-10',
        endDate: '2026-12-15',
        timezone: DEFAULT_TIMEZONE,
      },
    },
    resCustom,
    (e) => { throw e; }
  );
  assert.equal(resCustom.statusCode, 201, 'Patient must be able to create a custom-time reminder');
  const customRem = await MedicationReminder.findByPk(resCustom.body.data.id);
  const targetDoseUtc = zonedDateTimeToUtc('2026-12-10', '19:00:00', DEFAULT_TIMEZONE);
  customRem.nextReminderAt = targetDoseUtc;
  await customRem.save();

  const prePayloads = [];
  const mockPreSms = async (payload) => {
    prePayloads.push(payload);
    return { sent: true, simulated: false, contact: '+94771234567' };
  };

  // 60 mins before
  const run60 = await processDueMedicationReminders({ now: new Date(targetDoseUtc.getTime() - 60 * 60 * 1000), smsSender: mockPreSms });
  assert.equal(run60.preRemindersSent, 1, 'Should send 60-min (1 hour) pre-dose SMS');
  assert.equal(prePayloads[0].minutesBefore, 60);

  // 15 mins before
  const run15 = await processDueMedicationReminders({ now: new Date(targetDoseUtc.getTime() - 15 * 60 * 1000), smsSender: mockPreSms });
  assert.equal(run15.preRemindersSent, 1, 'Should send 15-min pre-dose SMS');
  assert.equal(prePayloads[1].minutesBefore, 15);

  // 10 mins before
  const run10 = await processDueMedicationReminders({ now: new Date(targetDoseUtc.getTime() - 10 * 60 * 1000), smsSender: mockPreSms });
  assert.equal(run10.preRemindersSent, 1, 'Should send 10-min pre-dose SMS');
  assert.equal(prePayloads[2].minutesBefore, 10);

  // Duplicate check at 9 mins before (same 10-min bucket -> 0 sent)
  const runDup10 = await processDueMedicationReminders({ now: new Date(targetDoseUtc.getTime() - 9 * 60 * 1000), smsSender: mockPreSms });
  assert.equal(runDup10.preRemindersSent, 0, 'Must not send duplicate 10-min pre-dose SMS');

  // Exact dose time
  const runExact = await processDueMedicationReminders({ now: new Date(targetDoseUtc.getTime() + 10 * 1000), smsSender: mockPreSms });
  assert.equal(runExact.sentSms, 1, 'Should send exact dose-time SMS');
  assert.equal(prePayloads[3].minutesBefore, undefined);
  console.log('✅ Test 14 passed: Re-enabling Completed reminders, patient custom alert time, and 60m/15m/10m pre-dose SMS verified');

  console.log('\n🎉 ALL 14 AUTOMATED MEDICATION REMINDER & VALIDATION TESTS PASSED!');
  await sequelize.close();
  process.exit(0);
} catch (err) {
  console.error('❌ Test failed:', err);
  await sequelize.close();
  process.exit(1);
}
