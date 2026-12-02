import cron from 'node-cron';
import { Op } from 'sequelize';
import {
  sequelize,
  Appointment,
  AppointmentReminder,
  Patient,
  Doctor,
  User,
  HealthUpdate,
} from '../models/index.js';
import { sendAppointmentReminderSms } from './sms.service.js';
import {
  DEFAULT_TIMEZONE,
  normalizeTimeString,
  zonedDateTimeToUtc,
} from './medicationReminder.service.js';

const APPT_ADVISORY_LOCK_KEY = 88421902;
const ACTIVE_APPOINTMENT_STATUSES = ['Approved', 'Scheduled'];
const INACTIVE_APPOINTMENT_STATUSES = ['Cancelled', 'Completed', 'Attended', 'Not Attended', 'Missed', 'No-Show'];
const MAX_SMS_RETRIES = 3;
const RETRY_DELAY_MINUTES = 5;

let appointmentSchedulerTask = null;
let inProcessLock = false;

/**
 * Parse an appointment's date + timeSlot (e.g. "2026-11-30", "10:00 AM") into a UTC Date using Asia/Colombo
 */
export const getAppointmentUtcDate = (appointmentDate, timeSlot, timezone = DEFAULT_TIMEZONE) => {
  if (!appointmentDate) return null;
  const cleanDate = String(appointmentDate).slice(0, 10);
  // Extract first time token if timeSlot is a range like "10:00 AM - 10:30 AM"
  const rawTime = String(timeSlot || '09:00 AM').split('-')[0].trim();
  const normalizedTime = normalizeTimeString(rawTime);
  return zonedDateTimeToUtc(cleanDate, normalizedTime, timezone || DEFAULT_TIMEZONE);
};

/**
 * Sync 24-hour, 2-hour, and 30-minute AppointmentReminders whenever an appointment is created, approved, rescheduled, cancelled, or completed.
 */
export const syncAppointmentReminders = async (appointment, { now = new Date(), timezone = DEFAULT_TIMEZONE } = {}) => {
  if (!appointment) return [];

  const status = String(appointment.status || '');

  // Rule 4: Do not schedule reminders while status is Pending
  if (status === 'Pending') {
    return [];
  }

  // Rules 1 & 2: Cancel all pending reminders if Cancelled, Completed, Attended, etc.
  if (INACTIVE_APPOINTMENT_STATUSES.includes(status) || !ACTIVE_APPOINTMENT_STATUSES.includes(status)) {
    await AppointmentReminder.update(
      { status: 'Cancelled', errorMessage: `Appointment status changed to ${status}` },
      {
        where: {
          appointmentId: appointment.id,
          status: { [Op.in]: ['Pending', 'Failed'] },
        },
      }
    );
    return [];
  }

  const appointmentUtc = getAppointmentUtcDate(appointment.appointmentDate, appointment.timeSlot, timezone);
  if (!appointmentUtc || Number.isNaN(appointmentUtc.getTime())) {
    return [];
  }

  // If the appointment itself is already in the past, cancel any pending reminders and do not create new ones
  if (appointmentUtc.getTime() <= now.getTime()) {
    await AppointmentReminder.update(
      { status: 'Cancelled', errorMessage: 'Appointment time has already passed' },
      { where: { appointmentId: appointment.id, status: 'Pending' } }
    );
    return [];
  }

  const desiredSpecs = [
    {
      reminderType: '24_HOURS',
      scheduledAt: new Date(appointmentUtc.getTime() - 24 * 60 * 60 * 1000),
    },
    {
      reminderType: '2_HOURS',
      scheduledAt: new Date(appointmentUtc.getTime() - 2 * 60 * 60 * 1000),
    },
    {
      reminderType: '30_MINUTES',
      scheduledAt: new Date(appointmentUtc.getTime() - 30 * 60 * 1000),
    },
  ];

  const desiredKeys = new Set(
    desiredSpecs.map((spec) => `${appointment.id}:${spec.reminderType}:${spec.scheduledAt.toISOString()}`)
  );

  // Rule 3 (Reschedule): Cancel any old auto-generated Pending/Failed reminders that no longer match the current date/time
  // Preserve patient-customized reminders (CUSTOM or isCustomTime) unless the appointment itself is inactive/past.
  const existingReminders = await AppointmentReminder.findAll({
    where: { appointmentId: appointment.id },
  });

  for (const old of existingReminders) {
    if (old.reminderType === 'CUSTOM' || old.isCustomTime) {
      continue;
    }
    if (!desiredKeys.has(old.idempotencyKey) && ['Pending', 'Failed'].includes(old.status)) {
      old.status = 'Cancelled';
      old.errorMessage = 'Appointment rescheduled';
      await old.save();
    }
  }

  const createdOrExisting = [];

  for (const spec of desiredSpecs) {
    // If the patient customized this standard reminder type's time/toggle, keep their version instead of duplicating
    const customizedSameType = existingReminders.find(
      (r) => r.reminderType === spec.reminderType && r.isCustomTime
    );
    if (customizedSameType) {
      createdOrExisting.push(customizedSameType);
      continue;
    }

    // If a reminder's scheduled time has already passed by more than 5 minutes before creation, skip creating a stale reminder
    // (e.g., booking an appointment 4 hours from now should still create the 2-hour reminder, not a past 24-hour reminder)
    if (spec.scheduledAt.getTime() < now.getTime() - 5 * 60 * 1000) {
      continue;
    }

    const idempotencyKey = `${appointment.id}:${spec.reminderType}:${spec.scheduledAt.toISOString()}`;
    const [reminder] = await AppointmentReminder.findOrCreate({
      where: { idempotencyKey },
      defaults: {
        appointmentId: appointment.id,
        patientId: appointment.patientId,
        reminderType: spec.reminderType,
        scheduledAt: spec.scheduledAt,
        status: 'Pending',
        retryCount: 0,
        inAppSent: false,
        isCustomTime: false,
        idempotencyKey,
      },
    });
    createdOrExisting.push(reminder);
  }

  return createdOrExisting;
};

/**
 * Acquire DB-level advisory lock (PostgreSQL) or in-process lock (SQLite fallback)
 */
const acquireAppointmentLock = async () => {
  if (inProcessLock) return false;
  inProcessLock = true;

  if (sequelize.getDialect() === 'postgres') {
    try {
      const [rows] = await sequelize.query(`SELECT pg_try_advisory_lock(${APPT_ADVISORY_LOCK_KEY}) AS locked;`);
      const locked = Boolean(rows?.[0]?.locked);
      if (!locked) inProcessLock = false;
      return locked;
    } catch (err) {
      console.warn('[AppointmentReminder] Advisory lock fallback:', err.message);
      return true;
    }
  }
  return true;
};

const releaseAppointmentLock = async () => {
  if (sequelize.getDialect() === 'postgres') {
    try {
      await sequelize.query(`SELECT pg_advisory_unlock(${APPT_ADVISORY_LOCK_KEY});`);
    } catch {
      // ignore unlock errors
    }
  }
  inProcessLock = false;
};

/**
 * Mark confirmed appointments as unattended once their scheduled time passes.
 */
export const processOverdueAppointments = async ({ now = new Date() } = {}) => {
  const appointments = await Appointment.findAll({
    where: { status: { [Op.in]: ACTIVE_APPOINTMENT_STATUSES } },
  });
  const summary = { checked: appointments.length, marked: 0 };

  for (const appointment of appointments) {
    const appointmentDate = getAppointmentUtcDate(
      appointment.appointmentDate,
      appointment.timeSlot,
      DEFAULT_TIMEZONE
    );
    if (!appointmentDate || appointmentDate > now) continue;

    const [updatedCount] = await Appointment.update(
      { status: 'Not Attended' },
      {
        where: {
          id: appointment.id,
          status: { [Op.in]: ACTIVE_APPOINTMENT_STATUSES },
        },
      }
    );
    if (!updatedCount) continue;

    summary.marked += 1;
    appointment.status = 'Not Attended';

    try {
      await syncAppointmentReminders(appointment, { now });
    } catch (err) {
      console.warn('[AppointmentAttendance] Failed to sync reminders:', err.message);
    }

    try {
      await HealthUpdate.create({
        patientId: appointment.patientId,
        title: 'Appointment Not Attended',
        detail: `Your appointment scheduled for ${appointment.appointmentDate} at ${appointment.timeSlot} was marked as Not Attended because its scheduled time passed.`,
        category: 'Appointment Reminder',
        dotColor: '#f59e0b',
        time: 'Just now',
        isRead: false,
      });
    } catch (err) {
      console.warn('[AppointmentAttendance] Failed to create patient update:', err.message);
    }
  }

  return summary;
};

/**
 * Process due Pending (and retryable Failed) appointment reminders
 */
export const processDueAppointmentReminders = async ({
  now = new Date(),
  smsSender = sendAppointmentReminderSms,
} = {}) => {
  const locked = await acquireAppointmentLock();
  if (!locked) {
    return { skipped: true, processed: 0 };
  }

  const summary = {
    skipped: false,
    processed: 0,
    sent: 0,
    failed: 0,
    cancelled: 0,
    inAppCreated: 0,
  };

  try {
    const dueReminders = await AppointmentReminder.findAll({
      where: {
        scheduledAt: { [Op.lte]: now },
        [Op.or]: [
          { status: 'Pending' },
          {
            status: 'Failed',
            retryCount: { [Op.lt]: MAX_SMS_RETRIES },
          },
        ],
      },
      include: [
        {
          model: Appointment,
          include: [
            { model: Doctor, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
          ],
        },
        {
          model: Patient,
          include: [{ model: User, attributes: ['id', 'name', 'email'] }],
        },
      ],
    });

    for (const reminder of dueReminders) {
      const appt = reminder.Appointment;

      // Verify appointment still exists and is active (Approved or Scheduled)
      if (!appt || !ACTIVE_APPOINTMENT_STATUSES.includes(appt.status)) {
        reminder.status = 'Cancelled';
        reminder.errorMessage = appt
          ? `Skipped because appointment status is ${appt.status}`
          : 'Associated appointment not found';
        await reminder.save();
        summary.cancelled += 1;
        continue;
      }

      // Skip if appointment time has already passed
      const apptUtc = getAppointmentUtcDate(appt.appointmentDate, appt.timeSlot, DEFAULT_TIMEZONE);
      if (apptUtc && apptUtc.getTime() < now.getTime()) {
        reminder.status = 'Cancelled';
        reminder.errorMessage = 'Appointment time already passed';
        await reminder.save();
        summary.cancelled += 1;
        continue;
      }

      summary.processed += 1;

      const patient = reminder.Patient;
      const patientName = patient?.User?.name || 'Patient';
      const doctorName = appt.Doctor?.User?.name || 'Attending Doctor';
      const cleanDoc = doctorName.replace(/^Dr\.?\s*/i, '').trim();
      const label =
        reminder.reminderType === '24_HOURS'
          ? '24-Hour'
          : reminder.reminderType === '2_HOURS'
            ? '2-Hour'
            : reminder.reminderType === '30_MINUTES'
              ? '30-Minute'
              : (reminder.customLabel && String(reminder.customLabel).trim()) || 'Custom';

      // 1. Send In-App notification via HealthUpdates (once per reminder)
      if (!reminder.inAppSent) {
        try {
          const detailText =
            reminder.reminderType === '30_MINUTES'
              ? `Your appointment with Dr. ${cleanDoc} starts in 30 minutes (${appt.appointmentDate} at ${appt.timeSlot || 'Scheduled time'}). Please arrive on time.`
              : `You have an upcoming appointment with Dr. ${cleanDoc} on ${appt.appointmentDate} at ${appt.timeSlot || 'Scheduled time'}. Please arrive on time.`;
          await HealthUpdate.create({
            patientId: reminder.patientId,
            title: `${label} Appointment Reminder: Dr. ${cleanDoc}`,
            detail: detailText,
            dotColor: '#2563eb',
            time: 'Just now',
            category: 'Appointment Reminder',
            isRead: false,
          });
          reminder.inAppSent = true;
          summary.inAppCreated += 1;
        } catch (inAppErr) {
          console.warn('[AppointmentReminder] In-app notification warning:', inAppErr.message);
        }
      }

      // 2. Send SMS notification via existing Notify.lk / SMSlenz integration
      const smsRes = await smsSender({
        phone: patient?.phone,
        patientName,
        doctorName: cleanDoc,
        appointmentDate: appt.appointmentDate,
        appointmentTime: appt.timeSlot,
        reminderType: reminder.reminderType,
        customLabel: reminder.customLabel || null,
      });

      if (smsRes.sent || smsRes.simulated) {
        reminder.status = 'Sent';
        reminder.sentAt = now;
        reminder.errorMessage = smsRes.simulated ? smsRes.reason || 'Simulated (SMSlenz preview)' : null;
        await reminder.save();
        summary.sent += 1;
      } else {
        reminder.retryCount = (reminder.retryCount || 0) + 1;
        reminder.status = 'Failed';
        reminder.errorMessage = smsRes.reason || 'SMS delivery failed';
        // Schedule safe retry 5 minutes later if patient has a phone number and retries remain
        if (patient?.phone && reminder.retryCount < MAX_SMS_RETRIES) {
          reminder.scheduledAt = new Date(now.getTime() + RETRY_DELAY_MINUTES * 60 * 1000);
        }
        await reminder.save();
        summary.failed += 1;
      }
    }
  } finally {
    await releaseAppointmentLock();
  }

  return summary;
};

/**
 * Ensure all existing active upcoming appointments have 24-hour, 2-hour, and 30-minute reminders synced.
 */
export const backfillUpcomingAppointmentReminders = async ({ now = new Date() } = {}) => {
  const activeAppointments = await Appointment.findAll({
    where: {
      status: { [Op.in]: ACTIVE_APPOINTMENT_STATUSES },
    },
  });

  let syncedCount = 0;
  for (const appt of activeAppointments) {
    const apptUtc = getAppointmentUtcDate(appt.appointmentDate, appt.timeSlot, DEFAULT_TIMEZONE);
    if (apptUtc && apptUtc.getTime() > now.getTime()) {
      // Only seed default reminders on startup for appointments that have none yet
      // (so patient-deleted or customized reminders are never overwritten on restart)
      const existingCount = await AppointmentReminder.count({ where: { appointmentId: appt.id } });
      if (existingCount === 0) {
        await syncAppointmentReminders(appt, { now });
        syncedCount += 1;
      }
    }
  }
  return syncedCount;
};

/**
 * Start the automated Appointment Reminder cron scheduler (Asia/Colombo, every minute)
 */
export const startAppointmentReminderScheduler = () => {
  if (appointmentSchedulerTask) {
    return appointmentSchedulerTask;
  }

  appointmentSchedulerTask = cron.schedule(
    '* * * * *',
    async () => {
      try {
        const attendance = await processOverdueAppointments();
        if (attendance.marked > 0) {
          console.log('[AppointmentAttendance Scheduler]', JSON.stringify(attendance));
        }
        const res = await processDueAppointmentReminders();
        if (res.processed > 0 || res.cancelled > 0) {
          console.log('[AppointmentReminder Scheduler]', JSON.stringify(res));
        }
      } catch (err) {
        console.error('[AppointmentReminder Scheduler Error]:', err.message);
      }
    },
    {
      timezone: DEFAULT_TIMEZONE,
    }
  );

  // Backfill any newly added reminder intervals (e.g. 30-minute SMS) and catch up due reminders shortly after startup
  setTimeout(async () => {
    try {
      await backfillUpcomingAppointmentReminders();
      const attendance = await processOverdueAppointments();
      if (attendance.marked > 0) {
        console.log('[AppointmentAttendance Startup Catchup]', JSON.stringify(attendance));
      }
      await processDueAppointmentReminders();
    } catch (err) {
      console.error('[AppointmentReminder Startup Catchup Error]:', err.message);
    }
  }, 4000);

  console.log(`📅 Appointment Reminder Scheduler started (Timezone: ${DEFAULT_TIMEZONE}, Interval: every minute).`);
  return appointmentSchedulerTask;
};

export const stopAppointmentReminderScheduler = () => {
  if (appointmentSchedulerTask) {
    appointmentSchedulerTask.stop();
    appointmentSchedulerTask = null;
  }
};
