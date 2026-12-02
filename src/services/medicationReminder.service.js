import cron from 'node-cron';
import { Op } from 'sequelize';
import {
  sequelize,
  MedicationReminder,
  ReminderLog,
  Prescription,
  Patient,
  User,
  HealthUpdate,
} from '../models/index.js';
import { sendMedicationReminderSms } from './sms.service.js';

export const DEFAULT_TIMEZONE = 'Asia/Colombo';
const ADVISORY_LOCK_KEY = 88421901;
const MISSED_EXPIRY_MINUTES = 120; // Missed doses older than 2h expire instead of sending stale alerts
const MAX_SMS_RETRIES = 3;
const RETRY_DELAY_MINUTES = 5;

let schedulerTask = null;
let inProcessLock = false;

/**
 * Normalize a time input ("8:00", "08:00", "08:00:00", "08:00 AM") to "HH:MM:00"
 */
export const normalizeTimeString = (rawTime) => {
  if (!rawTime) return '08:00:00';
  const str = String(rawTime).trim();

  // Handle 12-hour format like "08:00 AM" or "2:30 PM"
  const ampmMatch = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (ampmMatch) {
    let h = parseInt(ampmMatch[1], 10);
    const m = parseInt(ampmMatch[2], 10);
    const s = parseInt(ampmMatch[3] || '0', 10);
    const period = ampmMatch[4].toUpperCase();
    if (period === 'PM' && h < 12) h += 12;
    if (period === 'AM' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  // Handle 24-hour format "HH:MM" or "HH:MM:SS"
  const match24 = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (match24) {
    const h = Math.min(23, Math.max(0, parseInt(match24[1], 10)));
    const m = Math.min(59, Math.max(0, parseInt(match24[2], 10)));
    const s = Math.min(59, Math.max(0, parseInt(match24[3] || '0', 10)));
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  return '08:00:00';
};

/**
 * Format "HH:MM:00" as "08:00 AM"
 */
export const formatTime12Hour = (timeStr) => {
  const norm = normalizeTimeString(timeStr);
  const [hRaw, mRaw] = norm.split(':');
  const h = parseInt(hRaw, 10);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${mRaw} ${period}`;
};

/**
 * Return YYYY-MM-DD in the given IANA timezone
 */
export const getDateStrInTimeZone = (date = new Date(), timeZone = DEFAULT_TIMEZONE) => {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || DEFAULT_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    return `${y}-${m}-${d}`;
  } catch {
    return new Date(date).toISOString().slice(0, 10);
  }
};

/**
 * Add days to a YYYY-MM-DD calendar date string safely
 */
export const addDaysToDateStr = (dateStr, days) => {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + days));
  return utc.toISOString().slice(0, 10);
};

/**
 * Convert a wall-clock (YYYY-MM-DD, HH:MM:SS) in a given IANA timezone to a UTC Date object
 */
export const zonedDateTimeToUtc = (dateStr, timeStr, timeZone = DEFAULT_TIMEZONE) => {
  const tz = timeZone || DEFAULT_TIMEZONE;
  const cleanDate = String(dateStr).slice(0, 10);
  const cleanTime = normalizeTimeString(timeStr);
  const [y, m, d] = cleanDate.split('-').map(Number);
  const [hh, mm, ss] = cleanTime.split(':').map(Number);

  // Initial UTC guess
  const utcGuess = new Date(Date.UTC(y, m - 1, d, hh, mm, ss));

  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(utcGuess);
    const get = (type) => parseInt(parts.find((p) => p.type === type)?.value || '0', 10);
    const tzYear = get('year');
    const tzMonth = get('month');
    const tzDay = get('day');
    const tzHour = get('hour') === 24 ? 0 : get('hour');
    const tzMinute = get('minute');
    const tzSecond = get('second');

    const tzAsUtcMs = Date.UTC(tzYear, tzMonth - 1, tzDay, tzHour, tzMinute, tzSecond);
    const offsetMs = tzAsUtcMs - utcGuess.getTime();
    return new Date(utcGuess.getTime() - offsetMs);
  } catch {
    // Asia/Colombo fallback (+05:30)
    return new Date(utcGuess.getTime() - 330 * 60 * 1000);
  }
};

/**
 * Compute the next UTC Date for a medication reminder strictly after `afterDate` (or >= startDate)
 * Returns null if no occurrences remain on or before endDate.
 */
export const computeNextReminderAt = ({
  startDate,
  endDate,
  reminderTime,
  timezone = DEFAULT_TIMEZONE,
  afterDate = new Date(),
  inclusive = false,
}) => {
  const tz = timezone || DEFAULT_TIMEZONE;
  const cleanStart = String(startDate).slice(0, 10);
  const cleanEnd = String(endDate).slice(0, 10);
  if (cleanEnd < cleanStart) return null;

  const todayInTz = getDateStrInTimeZone(afterDate, tz);
  let candidateDate = todayInTz > cleanStart ? todayInTz : cleanStart;

  // Iterate at most 2 days (today or tomorrow) to find the next valid occurrence
  for (let i = 0; i < 3; i++) {
    if (candidateDate > cleanEnd) return null;
    const candidateUtc = zonedDateTimeToUtc(candidateDate, reminderTime, tz);
    if (inclusive ? candidateUtc.getTime() >= afterDate.getTime() : candidateUtc.getTime() > afterDate.getTime()) {
      return candidateUtc;
    }
    candidateDate = addDaysToDateStr(candidateDate, 1);
  }
  return null;
};

/**
 * Infer default reminder times from frequency text when explicit reminderTimes are omitted
 */
export const inferReminderTimesFromFrequency = (frequency, instructions = '') => {
  const text = `${frequency || ''} ${instructions || ''}`.toLowerCase();
  if (/four\s*times|4\s*times|qid|every\s*6\s*h/i.test(text)) {
    return ['06:00', '12:00', '18:00', '22:00'];
  }
  if (/three\s*times|3\s*times|tid|thrice|every\s*8\s*h|after\s*each\s*meal/i.test(text)) {
    return ['08:00', '14:00', '20:00'];
  }
  if (/twice|2\s*times|bid|morning\s*(and|&)\s*night|every\s*12\s*h/i.test(text)) {
    return ['08:00', '20:00'];
  }
  if (/night|bedtime|hs\b/i.test(text)) {
    return ['21:00'];
  }
  return ['08:00'];
};

/**
 * Parse comma-separated medicines string into structured medication entries
 */
export const parseMedicationsList = (medicinesText, defaultDosage = '') => {
  const raw = String(medicinesText || '')
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (raw.length === 0) return [];

  return raw.map((item) => {
    // Extract trailing dosage if present (e.g. "Amoxicillin 500mg")
    const dosageMatch = item.match(/(\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|iu|tablet|tab|capsule|cap|drop|puff)s?)$/i);
    if (dosageMatch && !defaultDosage) {
      const extractedDosage = dosageMatch[1].trim();
      const extractedName = item.slice(0, dosageMatch.index).trim() || item;
      return { medicationName: extractedName, dosage: extractedDosage };
    }
    return {
      medicationName: item,
      dosage: defaultDosage || '',
    };
  });
};

/**
 * Sync MedicationReminders whenever a prescription is created, updated, completed, or cancelled.
 */
export const syncPrescriptionReminders = async (prescription, options = {}) => {
  if (!prescription) return [];

  const rxStatus = String(prescription.status || 'Issued');
  const isInactiveRx = ['Cancelled', 'Completed'].includes(rxStatus);

  if (isInactiveRx) {
    const targetStatus = rxStatus === 'Cancelled' ? 'Cancelled' : 'Completed';
    await MedicationReminder.update(
      { status: targetStatus, nextReminderAt: null },
      {
        where: {
          prescriptionId: prescription.id,
          status: { [Op.in]: ['Active', 'Paused'] },
        },
      }
    );
    return [];
  }

  const timezone = options.timezone || prescription.timezone || DEFAULT_TIMEZONE;
  const todayStr = getDateStrInTimeZone(new Date(), timezone);
  const startDate = options.startDate || prescription.startDate || todayStr;
  const endDate = options.endDate || prescription.endDate || addDaysToDateStr(startDate, 5);
  const frequency = options.frequency || prescription.frequency || 'Once daily';
  const dosage = options.dosage || prescription.dosage || '';
  const instructions = options.instructions || prescription.dosageInstructions || '';

  let reminderTimes = options.reminderTimes || prescription.reminderTimes;
  if (typeof reminderTimes === 'string') {
    reminderTimes = reminderTimes
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }
  if (!Array.isArray(reminderTimes) || reminderTimes.length === 0) {
    reminderTimes = inferReminderTimesFromFrequency(frequency, instructions);
  }

  const normalizedTimes = [...new Set(reminderTimes.map(normalizeTimeString))].sort((a, b) => a.localeCompare(b));
  const meds = parseMedicationsList(prescription.medicines, dosage);

  const existingReminders = await MedicationReminder.findAll({
    where: { prescriptionId: prescription.id },
  });

  const desiredKeys = new Set();
  const syncedReminders = [];
  const now = new Date();

  const existingMedNames = new Set(existingReminders.map((r) => r.medicationName.toLowerCase()));
  const hasNewlyAddedMed = meds.some((m) => !existingMedNames.has(m.medicationName.toLowerCase()));

  for (const med of meds) {
    for (const timeStr of normalizedTimes) {
      const key = `${med.medicationName.toLowerCase()}|${timeStr}`;
      desiredKeys.add(key);

      const existing = existingReminders.find(
        (r) =>
          r.medicationName.toLowerCase() === med.medicationName.toLowerCase() &&
          normalizeTimeString(r.reminderTime) === timeStr
      );

      // When a doctor adds a NEW medicine alongside already-prescribed medicines,
      // preserve each earlier medicine's own unique startDate & endDate instead of overwriting them.
      const effectiveStartDate = existing && hasNewlyAddedMed && existing.startDate ? existing.startDate : startDate;
      const effectiveEndDate = existing && hasNewlyAddedMed && existing.endDate ? existing.endDate : endDate;

      const nextReminderAt = computeNextReminderAt({
        startDate: effectiveStartDate,
        endDate: effectiveEndDate,
        reminderTime: timeStr,
        timezone,
        afterDate: now,
        inclusive: true,
      });

      const status = nextReminderAt ? 'Active' : 'Completed';

      if (existing) {
        existing.dosage = med.dosage || dosage || existing.dosage;
        existing.frequency = frequency;
        existing.instructions = instructions;
        existing.startDate = effectiveStartDate;
        existing.endDate = effectiveEndDate;
        existing.timezone = timezone;
        existing.status = existing.status === 'Paused' && nextReminderAt ? 'Paused' : status;
        existing.nextReminderAt = nextReminderAt;
        existing.retryCount = 0;
        await existing.save();
        syncedReminders.push(existing);
      } else {
        const created = await MedicationReminder.create({
          patientId: prescription.patientId,
          prescriptionId: prescription.id,
          medicationName: med.medicationName,
          dosage: med.dosage || dosage || null,
          frequency,
          instructions,
          reminderTime: timeStr,
          startDate: effectiveStartDate,
          endDate: effectiveEndDate,
          timezone,
          status,
          nextReminderAt,
        });
        syncedReminders.push(created);
      }
    }
  }

  // Cancel any old reminders from this prescription that are no longer in the updated schedule
  for (const old of existingReminders) {
    const oldKey = `${old.medicationName.toLowerCase()}|${normalizeTimeString(old.reminderTime)}`;
    if (!desiredKeys.has(oldKey) && old.status !== 'Cancelled') {
      old.status = 'Cancelled';
      old.nextReminderAt = null;
      await old.save();
    }
  }

  return syncedReminders;
};

/**
 * Acquire DB-level advisory lock (PostgreSQL) or in-process lock (SQLite fallback)
 * to prevent duplicate processing across multiple backend instances.
 */
const acquireSchedulerLock = async () => {
  if (inProcessLock) return false;
  inProcessLock = true;

  if (sequelize.getDialect() === 'postgres') {
    try {
      const [rows] = await sequelize.query(`SELECT pg_try_advisory_lock(${ADVISORY_LOCK_KEY}) AS locked;`);
      const locked = Boolean(rows?.[0]?.locked);
      if (!locked) {
        inProcessLock = false;
      }
      return locked;
    } catch (err) {
      console.warn('[MedicationReminder] Advisory lock fallback:', err.message);
      return true;
    }
  }
  return true;
};

const releaseSchedulerLock = async () => {
  if (sequelize.getDialect() === 'postgres') {
    try {
      await sequelize.query(`SELECT pg_advisory_unlock(${ADVISORY_LOCK_KEY});`);
    } catch {
      // ignore unlock errors
    }
  }
  inProcessLock = false;
};

/**
 * Process all due Active medication reminders (can be invoked by cron or directly in tests)
 */
export const processDueMedicationReminders = async ({ now = new Date(), smsSender = sendMedicationReminderSms } = {}) => {
  const locked = await acquireSchedulerLock();
  if (!locked) {
    return { skipped: true, processed: 0 };
  }

  const summary = {
    skipped: false,
    processed: 0,
    sentSms: 0,
    preRemindersSent: 0,
    failedSms: 0,
    inAppCreated: 0,
    expiredMissed: 0,
    completed: 0,
  };

  try {
    // 0. Process upcoming pre-dose reminders (within 60 mins before dose time: 1 hour, 15 mins, 10 mins)
    const preWindowEnd = new Date(now.getTime() + 60 * 60 * 1000);
    const upcomingReminders = await MedicationReminder.findAll({
      where: {
        status: 'Active',
        nextReminderAt: {
          [Op.gt]: now,
          [Op.lte]: preWindowEnd,
        },
      },
      include: [
        {
          model: Patient,
          include: [{ model: User, attributes: ['id', 'name', 'email'] }],
        },
        {
          model: Prescription,
          required: false,
        },
      ],
    });

    for (const reminder of upcomingReminders) {
      if (reminder.Prescription && ['Cancelled', 'Completed'].includes(reminder.Prescription.status)) {
        continue;
      }

      const tz = reminder.timezone || DEFAULT_TIMEZONE;
      const scheduledUtc = new Date(reminder.nextReminderAt);
      const minutesUntilDose = Math.max(1, Math.round((scheduledUtc.getTime() - now.getTime()) / (60 * 1000)));
      if (minutesUntilDose > 60) continue;

      const stage = minutesUntilDose <= 10 ? '10' : minutesUntilDose <= 15 ? '15' : '60';
      const scheduledDateInTz = getDateStrInTimeZone(scheduledUtc, tz);
      const canonicalScheduledUtc = zonedDateTimeToUtc(scheduledDateInTz, reminder.reminderTime, tz);
      const preDoseKey = `${reminder.id}:${canonicalScheduledUtc.toISOString()}:pre:${stage}`;

      const alreadySentPreSms = await ReminderLog.findOne({
        where: {
          doseKey: preDoseKey,
          notificationType: 'SMS',
          deliveryStatus: { [Op.in]: ['Queued', 'Sent', 'Simulated'] },
        },
      });
      if (alreadySentPreSms) continue;

      const patient = reminder.Patient;
      const patientName = patient?.User?.name || 'Patient';
      const formattedTime = formatTime12Hour(reminder.reminderTime);
      const medDisplay = [reminder.medicationName, reminder.dosage].filter(Boolean).join(' ').trim();

      const smsRes = await smsSender({
        phone: patient?.phone,
        patientName,
        medicationName: reminder.medicationName,
        dosage: reminder.dosage,
        scheduledTimeFormatted: formattedTime,
        minutesBefore: minutesUntilDose,
      });

      const deliveryStatus = smsRes.sent ? 'Queued' : smsRes.simulated ? 'Simulated' : 'Failed';
      await ReminderLog.create({
        reminderId: reminder.id,
        patientId: reminder.patientId,
        notificationType: 'SMS',
        scheduledTime: canonicalScheduledUtc,
        sentTime: smsRes.sent || smsRes.simulated ? now : null,
        deliveryStatus,
        errorDetails: smsRes.sent
          ? (smsRes.providerMessageId
            ? `Pre-reminder (${minutesUntilDose}m before) queued at gateway (batch=${smsRes.providerMessageId}, cid=${smsRes.correlationId})`
            : null)
          : smsRes.reason || null,
        retryAttempt: 0,
        doseKey: preDoseKey,
      });

      if (smsRes.sent || smsRes.simulated) {
        summary.sentSms += 1;
        summary.preRemindersSent += 1;
        summary.processed += 1;
      } else {
        summary.failedSms += 1;
      }

      const existingPreInApp = await ReminderLog.findOne({
        where: {
          doseKey: preDoseKey,
          notificationType: 'IN_APP',
          deliveryStatus: 'Sent',
        },
      });
      if (!existingPreInApp) {
        try {
          const leadText = minutesUntilDose >= 55 ? 'in 1 hour' : `in ${minutesUntilDose} mins`;
          await HealthUpdate.create({
            patientId: reminder.patientId,
            title: `Upcoming Medication (${leadText}): ${medDisplay}`,
            detail: `Reminder to take your ${medDisplay} ${leadText} at ${formattedTime}.`,
            dotColor: '#0284c7',
            time: formattedTime,
            category: 'Medication Reminder',
            isRead: false,
          });
          await ReminderLog.create({
            reminderId: reminder.id,
            patientId: reminder.patientId,
            notificationType: 'IN_APP',
            scheduledTime: canonicalScheduledUtc,
            sentTime: now,
            deliveryStatus: 'Sent',
            errorDetails: null,
            retryAttempt: 0,
            doseKey: preDoseKey,
          });
          summary.inAppCreated += 1;
        } catch {
          // non-fatal
        }
      }
    }

    const dueReminders = await MedicationReminder.findAll({
      where: {
        status: 'Active',
        [Op.or]: [
          { nextReminderAt: { [Op.lte]: now } },
          { nextReminderAt: null },
        ],
      },
      include: [
        {
          model: Patient,
          include: [{ model: User, attributes: ['id', 'name', 'email'] }],
        },
        {
          model: Prescription,
          required: false,
        },
      ],
    });

    for (const reminder of dueReminders) {
      const tz = reminder.timezone || DEFAULT_TIMEZONE;

      // 1. Verify linked prescription is still active
      if (reminder.Prescription && ['Cancelled', 'Completed'].includes(reminder.Prescription.status)) {
        reminder.status = reminder.Prescription.status === 'Cancelled' ? 'Cancelled' : 'Completed';
        reminder.nextReminderAt = null;
        await reminder.save();
        summary.completed += 1;
        continue;
      }

      // 2. Initialize missing nextReminderAt if needed
      if (!reminder.nextReminderAt) {
        const initializedNext = computeNextReminderAt({
          startDate: reminder.startDate,
          endDate: reminder.endDate,
          reminderTime: reminder.reminderTime,
          timezone: tz,
          afterDate: now,
          inclusive: true,
        });
        if (!initializedNext) {
          reminder.status = 'Completed';
          reminder.nextReminderAt = null;
          await reminder.save();
          summary.completed += 1;
        } else {
          reminder.nextReminderAt = initializedNext;
          await reminder.save();
        }
        continue;
      }

      const scheduledUtc = new Date(reminder.nextReminderAt);
      const endOfCourseUtc = zonedDateTimeToUtc(reminder.endDate, '23:59:59', tz);

      // 3. Auto-complete if past prescription end date
      if (scheduledUtc.getTime() > endOfCourseUtc.getTime()) {
        reminder.status = 'Completed';
        reminder.nextReminderAt = null;
        await reminder.save();
        summary.completed += 1;
        continue;
      }

      // Compute canonical scheduled dose key for duplicate prevention
      const scheduledDateInTz = getDateStrInTimeZone(scheduledUtc, tz);
      const canonicalScheduledUtc = zonedDateTimeToUtc(scheduledDateInTz, reminder.reminderTime, tz);
      const doseKey = `${reminder.id}:${canonicalScheduledUtc.toISOString()}`;

      // 4. Missed reminder handling after server downtime
      const lagMinutes = (now.getTime() - canonicalScheduledUtc.getTime()) / (60 * 1000);
      if (lagMinutes > MISSED_EXPIRY_MINUTES && reminder.retryCount === 0) {
        const alreadyLoggedMissed = await ReminderLog.findOne({
          where: { doseKey, notificationType: 'SMS', deliveryStatus: { [Op.in]: ['Missed', 'Expired', 'Queued', 'Sent', 'Simulated'] } },
        });
        if (!alreadyLoggedMissed) {
          await ReminderLog.create({
            reminderId: reminder.id,
            patientId: reminder.patientId,
            notificationType: 'SMS',
            scheduledTime: canonicalScheduledUtc,
            sentTime: null,
            deliveryStatus: 'Expired',
            errorDetails: `Missed reminder exceeded ${MISSED_EXPIRY_MINUTES}-minute grace window after downtime.`,
            retryAttempt: 0,
            doseKey,
          });
        }

        const nextSlot = computeNextReminderAt({
          startDate: reminder.startDate,
          endDate: reminder.endDate,
          reminderTime: reminder.reminderTime,
          timezone: tz,
          afterDate: now,
        });
        reminder.nextReminderAt = nextSlot;
        if (!nextSlot) {
          reminder.status = 'Completed';
          summary.completed += 1;
        }
        await reminder.save();
        summary.expiredMissed += 1;
        continue;
      }

      summary.processed += 1;
      const patient = reminder.Patient;
      const patientName = patient?.User?.name || 'Patient';
      const formattedTime = formatTime12Hour(reminder.reminderTime);
      const medDisplay = [reminder.medicationName, reminder.dosage].filter(Boolean).join(' ').trim();

      // 5. Duplicate-checked SMS delivery
      const existingSmsSuccess = await ReminderLog.findOne({
        where: {
          doseKey,
          notificationType: 'SMS',
          deliveryStatus: { [Op.in]: ['Queued', 'Sent', 'Simulated'] },
        },
      });

      let smsSucceededOrSimulated = Boolean(existingSmsSuccess);
      let shouldRetrySms = false;

      if (!existingSmsSuccess) {
        const smsRes = await smsSender({
          phone: patient?.phone,
          patientName,
          medicationName: reminder.medicationName,
          dosage: reminder.dosage,
          scheduledTimeFormatted: formattedTime,
        });

        const deliveryStatus = smsRes.sent ? 'Queued' : smsRes.simulated ? 'Simulated' : 'Failed';
        await ReminderLog.create({
          reminderId: reminder.id,
          patientId: reminder.patientId,
          notificationType: 'SMS',
          scheduledTime: canonicalScheduledUtc,
          sentTime: smsRes.sent || smsRes.simulated ? now : null,
          deliveryStatus,
          errorDetails: smsRes.sent
            ? (smsRes.providerMessageId ? `Queued at gateway (batch=${smsRes.providerMessageId}, cid=${smsRes.correlationId})` : null)
            : smsRes.reason || null,
          retryAttempt: reminder.retryCount,
          doseKey,
        });

        if (smsRes.sent || smsRes.simulated) {
          smsSucceededOrSimulated = true;
          summary.sentSms += 1;
        } else {
          summary.failedSms += 1;
          // Retry only if patient has a phone number, failure is transient, and max retries not exceeded
          if (patient?.phone && !smsRes.permanentFailure && reminder.retryCount + 1 < MAX_SMS_RETRIES) {
            shouldRetrySms = true;
          }
        }
      }

      // 6. Duplicate-checked In-App Notification via HealthUpdates
      const existingInApp = await ReminderLog.findOne({
        where: {
          doseKey,
          notificationType: 'IN_APP',
          deliveryStatus: 'Sent',
        },
      });

      if (!existingInApp) {
        try {
          await HealthUpdate.create({
            patientId: reminder.patientId,
            title: `Medication Reminder: ${medDisplay}`,
            detail: `Scheduled for ${formattedTime}. ${reminder.instructions ? reminder.instructions : "Please follow your doctor's prescribed instructions."}`,
            dotColor: '#059669',
            time: formattedTime,
            category: 'Medication Reminder',
            isRead: false,
          });

          await ReminderLog.create({
            reminderId: reminder.id,
            patientId: reminder.patientId,
            notificationType: 'IN_APP',
            scheduledTime: canonicalScheduledUtc,
            sentTime: now,
            deliveryStatus: 'Sent',
            errorDetails: null,
            retryAttempt: 0,
            doseKey,
          });
          summary.inAppCreated += 1;
        } catch (inAppErr) {
          await ReminderLog.create({
            reminderId: reminder.id,
            patientId: reminder.patientId,
            notificationType: 'IN_APP',
            scheduledTime: canonicalScheduledUtc,
            sentTime: null,
            deliveryStatus: 'Failed',
            errorDetails: inAppErr.message,
            retryAttempt: 0,
            doseKey,
          });
        }
      }

      // 7. Update nextReminderAt (either schedule retry or advance to next day's dose)
      if (shouldRetrySms) {
        reminder.retryCount = (reminder.retryCount || 0) + 1;
        reminder.nextReminderAt = new Date(now.getTime() + RETRY_DELAY_MINUTES * 60 * 1000);
        await reminder.save();
      } else {
        reminder.retryCount = 0;
        if (smsSucceededOrSimulated || !existingInApp) {
          reminder.lastSentAt = now;
        }
        const nextSlot = computeNextReminderAt({
          startDate: reminder.startDate,
          endDate: reminder.endDate,
          reminderTime: reminder.reminderTime,
          timezone: tz,
          afterDate: new Date(Math.max(now.getTime(), canonicalScheduledUtc.getTime())),
        });
        reminder.nextReminderAt = nextSlot;
        if (!nextSlot) {
          reminder.status = 'Completed';
          summary.completed += 1;
        }
        await reminder.save();
      }
    }
  } finally {
    await releaseSchedulerLock();
  }

  return summary;
};

/**
 * Start the automated cron scheduler (Asia/Colombo timezone, runs every minute)
 */
export const startMedicationReminderScheduler = () => {
  if (schedulerTask) {
    return schedulerTask;
  }

  schedulerTask = cron.schedule(
    '* * * * *',
    async () => {
      try {
        const res = await processDueMedicationReminders();
        if (res.processed > 0 || res.expiredMissed > 0 || res.completed > 0) {
          console.log('[MedicationReminder Scheduler]', JSON.stringify(res));
        }
      } catch (err) {
        console.error('[MedicationReminder Scheduler Error]:', err.message);
      }
    },
    {
      timezone: DEFAULT_TIMEZONE,
    }
  );

  // Catch up any missed reminders shortly after server startup
  setTimeout(() => {
    processDueMedicationReminders().catch((err) =>
      console.error('[MedicationReminder Startup Catchup Error]:', err.message)
    );
  }, 3000);

  console.log(`⏰ Medication Reminder Scheduler started (Timezone: ${DEFAULT_TIMEZONE}, Interval: every minute).`);
  return schedulerTask;
};

export const stopMedicationReminderScheduler = () => {
  if (schedulerTask) {
    schedulerTask.stop();
    schedulerTask = null;
  }
};
