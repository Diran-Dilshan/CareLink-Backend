import assert from 'node:assert/strict';

// Use isolated in-memory SQLite so production Supabase data is untouched
process.env.DB_CONNECTION_STRING = '';
process.env.DB_STORAGE = ':memory:';

const {
  sequelize,
  User,
  Patient,
  Doctor,
  Appointment,
  AppointmentReminder,
  HealthUpdate,
} = await import('../src/models/index.js');

const {
  syncAppointmentReminders,
  processDueAppointmentReminders,
  processOverdueAppointments,
  getAppointmentUtcDate,
} = await import('../src/services/appointmentReminder.service.js');

const {
  getAppointmentReminders,
  cancelAppointmentReminder,
  saveAppointmentRemindersBatch,
  deleteAppointmentReminder,
} = await import('../src/controllers/appointmentReminder.controller.js');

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

  const docUser = await User.create({ name: 'John Perera', email: 'john@test.lk', password: 'hash', role: 'doctor' });
  const doctor = await Doctor.create({ userId: docUser.id, specialization: 'General Physician', licenseNumber: 'LIC-8001', status: 'Approved' });

  const patAUser = await User.create({ name: 'Diran Dilshan', email: 'diran@test.lk', password: 'hash', role: 'patient' });
  const patientA = await Patient.create({ userId: patAUser.id, phone: '0771234567', age: 25, gender: 'Male' });

  const patBUser = await User.create({ name: 'Other Patient', email: 'other@test.lk', password: 'hash', role: 'patient' });
  const patientB = await Patient.create({ userId: patBUser.id, phone: '0777654321', age: 30, gender: 'Female' });

  const baseNow = getAppointmentUtcDate('2026-11-28', '08:00 AM');

  // 1. Pending appointment must NOT schedule reminders until Approved
  const appt = await Appointment.create({
    patientId: patientA.id,
    doctorId: doctor.id,
    appointmentDate: '2026-11-30',
    timeSlot: '10:00 AM',
    status: 'Pending',
  });
  const pendingRems = await syncAppointmentReminders(appt, { now: baseNow });
  assert.equal(pendingRems.length, 0, 'Pending appointment must not create reminders');
  console.log('✅ Test 1 passed: Pending appointment does not schedule reminders');

  // 2. Approved appointment creates exactly 3 reminders (24_HOURS, 2_HOURS & 30_MINUTES)
  appt.status = 'Approved';
  await appt.save();
  const approvedRems = await syncAppointmentReminders(appt, { now: baseNow });
  assert.equal(approvedRems.length, 3, 'Approved appointment must create 3 reminders');

  const rem24 = approvedRems.find((r) => r.reminderType === '24_HOURS');
  const rem2 = approvedRems.find((r) => r.reminderType === '2_HOURS');
  const rem30 = approvedRems.find((r) => r.reminderType === '30_MINUTES');
  assert.ok(rem24 && rem2 && rem30, '24_HOURS, 2_HOURS, and 30_MINUTES reminders must all exist');

  const expected24Utc = getAppointmentUtcDate('2026-11-29', '10:00 AM');
  const expected2Utc = getAppointmentUtcDate('2026-11-30', '08:00 AM');
  const expected30Utc = getAppointmentUtcDate('2026-11-30', '09:30 AM');
  assert.equal(rem24.scheduledAt.toISOString(), expected24Utc.toISOString(), '24-hour reminder must be at 2026-11-29 10:00 AM Asia/Colombo');
  assert.equal(rem2.scheduledAt.toISOString(), expected2Utc.toISOString(), '2-hour reminder must be at 2026-11-30 08:00 AM Asia/Colombo');
  assert.equal(rem30.scheduledAt.toISOString(), expected30Utc.toISOString(), '30-minute reminder must be at 2026-11-30 09:30 AM Asia/Colombo');
  console.log('✅ Test 2 passed: Approved appointment created 24-hour, 2-hour, and 30-minute reminders in Asia/Colombo');

  // 3. Duplicate prevention on re-sync
  const reSync = await syncAppointmentReminders(appt, { now: baseNow });
  assert.equal(reSync.length, 3);
  const totalCount = await AppointmentReminder.count({ where: { appointmentId: appt.id } });
  assert.equal(totalCount, 3, 'Idempotency key must prevent duplicate reminders');
  console.log('✅ Test 3 passed: Duplicate reminders prevented');

  // 4. 24-hour reminder sent at exact scheduled time (SMS + In-App HealthUpdate)
  const sentSmsPayloads = [];
  const mockSmsOk = async (payload) => {
    sentSmsPayloads.push(payload);
    return { sent: true, simulated: false, contact: '+94771234567' };
  };

  const run24 = await processDueAppointmentReminders({ now: new Date(expected24Utc.getTime() + 1000), smsSender: mockSmsOk });
  assert.equal(run24.sent, 1, '24-hour reminder should be sent');
  assert.equal(run24.inAppCreated, 1, 'In-app HealthUpdate should be created');
  assert.equal(sentSmsPayloads[0].patientName, 'Diran Dilshan');
  assert.equal(sentSmsPayloads[0].doctorName, 'John Perera');

  // Re-running at same time must NOT re-send
  const run24Dup = await processDueAppointmentReminders({ now: new Date(expected24Utc.getTime() + 60 * 1000), smsSender: mockSmsOk });
  assert.equal(run24Dup.sent, 0, 'Already-sent 24-hour reminder must not send twice');
  console.log('✅ Test 4 passed: 24-hour reminder sent via SMS & In-App without duplicates');

  // 5. SMS failure is logged and safely retried on 2-hour reminder
  const mockSmsFail = async () => ({ sent: false, simulated: false, contact: '+94771234567', reason: 'SMS gateway timeout' });
  const failRun = await processDueAppointmentReminders({ now: new Date(expected2Utc.getTime() + 1000), smsSender: mockSmsFail });
  assert.equal(failRun.failed, 1);
  await rem2.reload();
  assert.equal(rem2.status, 'Failed');
  assert.equal(rem2.retryCount, 1);
  assert.equal(rem2.errorMessage, 'SMS gateway timeout');

  const retryRun = await processDueAppointmentReminders({ now: new Date(rem2.scheduledAt.getTime() + 1000), smsSender: mockSmsOk });
  assert.equal(retryRun.sent, 1, '2-hour reminder retry should succeed');
  assert.equal(retryRun.inAppCreated, 0, 'In-app notification must not duplicate on SMS retry');
  await rem2.reload();
  assert.equal(rem2.status, 'Sent');
  console.log('✅ Test 5 passed: 2-hour reminder SMS failure logged, retried safely, and sent');

  // 5b. 30-minute (half-hour) reminder sent via SMS to patient phone 30 minutes before appointment
  const run30 = await processDueAppointmentReminders({ now: new Date(expected30Utc.getTime() + 1000), smsSender: mockSmsOk });
  assert.equal(run30.sent, 1, '30-minute reminder should be sent');
  assert.equal(run30.inAppCreated, 1, '30-minute in-app HealthUpdate should be created');
  await rem30.reload();
  assert.equal(rem30.status, 'Sent');
  const lastSms = sentSmsPayloads[sentSmsPayloads.length - 1];
  assert.equal(lastSms.phone, '0771234567');
  assert.equal(lastSms.reminderType, '30_MINUTES');
  console.log('✅ Test 5b passed: 30-minute (half-hour) SMS reminder sent to patient phone before appointment');

  // 6. Rescheduled appointment cancels old reminders and creates updated reminders
  const appt2 = await Appointment.create({
    patientId: patientA.id,
    doctorId: doctor.id,
    appointmentDate: '2026-12-05',
    timeSlot: '10:00 AM',
    status: 'Approved',
  });
  await syncAppointmentReminders(appt2, { now: baseNow });
  appt2.appointmentDate = '2026-12-07';
  appt2.timeSlot = '02:00 PM';
  await appt2.save();
  await syncAppointmentReminders(appt2, { now: baseNow });

  const oldCancelled = await AppointmentReminder.count({ where: { appointmentId: appt2.id, status: 'Cancelled' } });
  const newPending = await AppointmentReminder.count({ where: { appointmentId: appt2.id, status: 'Pending' } });
  assert.equal(oldCancelled, 3, 'Old 3 reminders must be cancelled on reschedule');
  assert.equal(newPending, 3, 'New 3 reminders must be created for rescheduled time');
  console.log('✅ Test 6 passed: Rescheduled appointment cancelled old reminders and created new ones');

  // 7. Cancelled appointment cancels all pending reminders and sends none
  appt2.status = 'Cancelled';
  await appt2.save();
  await syncAppointmentReminders(appt2, { now: baseNow });
  const remainingPending = await AppointmentReminder.count({ where: { appointmentId: appt2.id, status: 'Pending' } });
  assert.equal(remainingPending, 0, 'Cancelled appointment must have 0 pending reminders');
  console.log('✅ Test 7 passed: Cancelled appointment receives no reminders');

  // 8. Patient privacy: Patient B cannot view or cancel Patient A's reminders
  const resListB = createMockRes();
  await getAppointmentReminders({ user: { id: patBUser.id, role: 'patient' }, query: {} }, resListB, (e) => { throw e; });
  assert.equal(resListB.body.data.length, 0, 'Patient B must not see Patient A reminders');

  const resCancelB = createMockRes();
  await cancelAppointmentReminder({ user: { id: patBUser.id, role: 'patient' }, params: { id: rem24.id }, body: {} }, resCancelB, (e) => { throw e; });
  assert.equal(resCancelB.statusCode, 403, 'Patient B must receive 403 when trying to cancel Patient A reminder');

  const inAppCount = await HealthUpdate.count({ where: { patientId: patientA.id, category: 'Appointment Reminder' } });
  assert.equal(inAppCount, 3, 'Patient A should have 3 In-App Appointment Reminder notifications');
  console.log('✅ Test 8 passed: Patient privacy & In-App notification history verified');

  // 9. Custom reminder time change, multiple custom reminders, delete reminder & SMS at exact custom time
  const appt3 = await Appointment.create({
    patientId: patientA.id,
    doctorId: doctor.id,
    appointmentDate: '2026-12-10',
    timeSlot: '11:00 AM',
    status: 'Scheduled',
  });
  const seeded3 = await syncAppointmentReminders(appt3, { now: baseNow });
  assert.equal(seeded3.length, 3);
  const seeded24 = seeded3.find((r) => r.reminderType === '24_HOURS');
  const seeded30 = seeded3.find((r) => r.reminderType === '30_MINUTES');

  const batchRes = createMockRes();
  await saveAppointmentRemindersBatch(
    {
      user: { id: patAUser.id, role: 'patient' },
      params: { appointmentId: appt3.id },
      body: {
        updates: [
          {
            id: seeded24.id,
            scheduledDate: '2026-12-09',
            scheduledTime: '18:30',
            enabled: true,
          },
        ],
        additions: [
          {
            scheduledDate: '2026-12-10',
            scheduledTime: '09:45',
            customLabel: 'Morning Check-in',
            enabled: true,
          },
          {
            scheduledDate: '2026-12-10',
            scheduledTime: '10:15',
            customLabel: 'Leave Home Alert',
            enabled: true,
          },
        ],
        deletions: [seeded30.id],
      },
    },
    batchRes,
    (e) => { throw e; }
  );
  assert.equal(batchRes.statusCode, 200);
  assert.equal(batchRes.body.success, true);
  assert.equal(batchRes.body.data.length, 4, 'Should have 2 remaining defaults + 2 new custom reminders (1 deleted)');

  // Verify deleted reminder is permanently gone
  const deletedRow = await AppointmentReminder.findByPk(seeded30.id);
  assert.equal(deletedRow, null, 'Deleted reminder must be permanently removed');

  // Verify custom SMS fires at the exact custom time (2026-12-09 18:30 Asia/Colombo)
  const customChangedUtc = getAppointmentUtcDate('2026-12-09', '06:30 PM');
  const customSmsLog = [];
  const customRun = await processDueAppointmentReminders({
    now: new Date(customChangedUtc.getTime() + 1000),
    smsSender: async (payload) => {
      customSmsLog.push(payload);
      return { sent: true, simulated: false, contact: '+94771234567' };
    },
  });
  assert.equal(customRun.sent, 1, 'Changed reminder time must fire SMS at the exact new scheduled time');
  assert.equal(customSmsLog[0].phone, '0771234567');

  // Verify first custom-added reminder fires at 2026-12-10 09:45 Asia/Colombo
  const customAddedUtc = getAppointmentUtcDate('2026-12-10', '09:45 AM');
  const customRun2 = await processDueAppointmentReminders({
    now: new Date(customAddedUtc.getTime() + 1000),
    smsSender: async (payload) => {
      customSmsLog.push(payload);
      return { sent: true, simulated: false, contact: '+94771234567' };
    },
  });
  assert.ok(customRun2.sent >= 1, 'Custom added reminder must fire SMS at its custom time');
  assert.ok(customSmsLog.some((p) => p.reminderType === 'CUSTOM' && p.customLabel === 'Morning Check-in'));

  // Verify DELETE endpoint directly
  const customToDelete = batchRes.body.data.find((r) => r.customLabel === 'Leave Home Alert');
  const delRes = createMockRes();
  await deleteAppointmentReminder(
    { user: { id: patAUser.id, role: 'patient' }, params: { id: customToDelete.id } },
    delRes,
    (e) => { throw e; }
  );
  assert.equal(delRes.body.success, true);
  assert.equal(await AppointmentReminder.findByPk(customToDelete.id), null);
  console.log('✅ Test 9 passed: Custom time change, multiple custom reminders, delete & exact-time SMS verified');

  // 10. Overdue confirmed appointments are marked once; future or doctor-updated appointments are preserved
  const overdueAppointment = await Appointment.create({
    patientId: patientA.id,
    doctorId: doctor.id,
    appointmentDate: '2026-12-01',
    timeSlot: '11:00 AM',
    status: 'Scheduled',
    reason: 'Follow-up',
  });
  const futureAppointment = await Appointment.create({
    patientId: patientA.id,
    doctorId: doctor.id,
    appointmentDate: '2026-12-10',
    timeSlot: '04:00 PM',
    status: 'Scheduled',
    reason: 'Follow-up',
  });
  const attendedAppointment = await Appointment.create({
    patientId: patientA.id,
    doctorId: doctor.id,
    appointmentDate: '2026-12-01',
    timeSlot: '12:00 PM',
    status: 'Attended',
    reason: 'Follow-up',
  });
  const attendanceRun = await processOverdueAppointments({
    now: getAppointmentUtcDate('2026-12-02', '12:00 PM'),
  });
  assert.ok(attendanceRun.marked >= 1, 'An overdue scheduled appointment must be marked Not Attended');
  await overdueAppointment.reload();
  await futureAppointment.reload();
  await attendedAppointment.reload();
  assert.equal(overdueAppointment.status, 'Not Attended');
  assert.equal(futureAppointment.status, 'Scheduled');
  assert.equal(attendedAppointment.status, 'Attended');

  await overdueAppointment.update({ status: 'Attended' });
  const repeatedAttendanceRun = await processOverdueAppointments({
    now: getAppointmentUtcDate('2026-12-03', '12:00 PM'),
  });
  await overdueAppointment.reload();
  assert.equal(overdueAppointment.status, 'Attended', 'A later doctor status change must not be overwritten');
  assert.equal(repeatedAttendanceRun.marked, 0, 'Processing must not re-mark appointments after their status changes');
  console.log('✅ Test 10 passed: Overdue appointments marked once without overriding future or doctor-updated statuses');

  console.log('\n🎉 ALL 10 AUTOMATED APPOINTMENT REMINDER TESTS PASSED!');
  await sequelize.close();
  process.exit(0);
} catch (err) {
  console.error('❌ Test failed:', err);
  await sequelize.close();
  process.exit(1);
}
