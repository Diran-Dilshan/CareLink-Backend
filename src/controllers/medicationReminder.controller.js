import { Op } from 'sequelize';
import {
  MedicationReminder,
  ReminderLog,
  Patient,
  Prescription,
  HealthUpdate,
} from '../models/index.js';
import {
  DEFAULT_TIMEZONE,
  normalizeTimeString,
  computeNextReminderAt,
  getDateStrInTimeZone,
  addDaysToDateStr,
  formatTime12Hour,
  processDueMedicationReminders,
} from '../services/medicationReminder.service.js';
import { normalizeMedicineType } from '../utils/prescriptionValidation.js';

/**
 * Helper to resolve and enforce patient ownership / clinician access
 */
const resolveAuthorizedReminder = async (req, reminderId) => {
  const reminder = await MedicationReminder.findByPk(reminderId, {
    include: [{ model: ReminderLog, separate: true, order: [['createdAt', 'DESC']], limit: 20 }],
  });
  if (!reminder) {
    return { errorStatus: 404, errorMessage: 'Medication reminder not found' };
  }

  if (req.user.role === 'patient') {
    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient || reminder.patientId !== patient.id) {
      return { errorStatus: 403, errorMessage: 'Not authorized to access another patient’s medication reminder' };
    }
  }

  return { reminder };
};

/**
 * Recalculate patient's medicationAdherence based on Taken vs Not Taken actions
 */
const updatePatientAdherence = async (patientId) => {
  try {
    const logs = await ReminderLog.findAll({
      where: {
        patientId,
        notificationType: 'PATIENT_ACTION',
        deliveryStatus: { [Op.in]: ['Taken', 'Not Taken'] },
      },
      order: [['createdAt', 'DESC']],
      limit: 50,
    });
    if (logs.length === 0) return null;
    const takenCount = logs.filter((l) => l.deliveryStatus === 'Taken').length;
    const adherence = Math.round((takenCount / logs.length) * 100);
    await Patient.update({ medicationAdherence: adherence }, { where: { id: patientId } });
    return adherence;
  } catch {
    return null;
  }
};

// POST /api/medication-reminders
export const createMedicationReminder = async (req, res, next) => {
  try {
    const {
      patientId: bodyPatientId,
      prescriptionId,
      medicationName,
      dosage,
      frequency,
      instructions,
      reminderTime,
      startDate,
      endDate,
      timezone,
    } = req.body;

    if (!medicationName || !String(medicationName).trim()) {
      return res.status(400).json({ success: false, message: 'Medication name is required' });
    }

    let targetPatientId = bodyPatientId;
    if (req.user.role === 'patient') {
      const patient = await Patient.findOne({ where: { userId: req.user.id } });
      if (!patient) return res.status(404).json({ success: false, message: 'Patient profile not found' });
      // Enforce strict privacy: patients can only create reminders for themselves
      targetPatientId = patient.id;
    }

    if (!targetPatientId) {
      return res.status(400).json({ success: false, message: 'patientId is required' });
    }

    const tz = timezone || DEFAULT_TIMEZONE;
    const now = new Date();
    const todayStr = getDateStrInTimeZone(now, tz);
    const cleanStart = startDate || todayStr;
    let cleanEnd = endDate || addDaysToDateStr(cleanStart, 5);
    const cleanTime = normalizeTimeString(reminderTime || '08:00');
    const cleanMedName = String(medicationName).trim();
    const targetMedBase = normalizeMedicineType(cleanMedName) || cleanMedName.toLowerCase();

    // Prevent duplicate active reminder for the same medicine type at the same scheduled time
    const existingActive = await MedicationReminder.findAll({
      where: {
        patientId: targetPatientId,
        status: { [Op.in]: ['Active', 'Paused'] },
      },
    });
    const duplicate = existingActive.find((r) => {
      const existingBase = normalizeMedicineType(r.medicationName) || r.medicationName.toLowerCase();
      return existingBase === targetMedBase && normalizeTimeString(r.reminderTime) === cleanTime;
    });
    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: `Medication "${cleanMedName}" is already prescribed and scheduled at ${formatTime12Hour(cleanTime)}.`,
      });
    }

    let nextReminderAt = computeNextReminderAt({
      startDate: cleanStart,
      endDate: cleanEnd,
      reminderTime: cleanTime,
      timezone: tz,
      afterDate: now,
      inclusive: true,
    });
    if (!nextReminderAt) {
      // Allow patients/clinicians to schedule a reminder for any time even if today's slot passed
      cleanEnd = addDaysToDateStr(todayStr, 5);
      nextReminderAt = computeNextReminderAt({
        startDate: todayStr,
        endDate: cleanEnd,
        reminderTime: cleanTime,
        timezone: tz,
        afterDate: now,
        inclusive: true,
      });
    }

    const reminder = await MedicationReminder.create({
      patientId: targetPatientId,
      prescriptionId: prescriptionId || null,
      medicationName: String(medicationName).trim(),
      dosage: dosage ? String(dosage).trim() : null,
      frequency: frequency ? String(frequency).trim() : null,
      instructions: instructions ? String(instructions).trim() : null,
      reminderTime: cleanTime,
      startDate: cleanStart,
      endDate: cleanEnd,
      timezone: tz,
      status: nextReminderAt ? 'Active' : 'Completed',
      nextReminderAt,
    });

    // If the scheduled dose is within the next 60 minutes, dispatch pre-reminder SMS immediately
    if (
      process.env.DB_STORAGE !== ':memory:' &&
      nextReminderAt &&
      nextReminderAt.getTime() - now.getTime() <= 60 * 60 * 1000
    ) {
      processDueMedicationReminders().catch((err) =>
        console.warn('[MedicationReminder Immediate Trigger]:', err.message)
      );
    }

    res.status(201).json({
      success: true,
      message: 'Medication reminder created successfully',
      data: reminder,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/medication-reminders
export const getMedicationReminders = async (req, res, next) => {
  try {
    const whereClause = {};

    if (req.user.role === 'patient') {
      const patient = await Patient.findOne({ where: { userId: req.user.id } });
      if (!patient) return res.status(404).json({ success: false, message: 'Patient profile not found' });
      whereClause.patientId = patient.id;
    } else if (req.query.patientId) {
      whereClause.patientId = req.query.patientId;
    }

    if (req.query.status) {
      whereClause.status = req.query.status;
    }

    const reminders = await MedicationReminder.findAll({
      where: whereClause,
      include: [
        {
          model: ReminderLog,
          separate: true,
          order: [['createdAt', 'DESC']],
          limit: 15,
        },
        {
          model: Prescription,
          required: false,
          attributes: ['id', 'medicines', 'dosageInstructions', 'status', 'frequency', 'startDate', 'endDate'],
        },
      ],
      order: [
        ['status', 'ASC'],
        ['reminderTime', 'ASC'],
        ['createdAt', 'DESC'],
      ],
    });

    let unreadNotifications = 0;
    if (whereClause.patientId) {
      unreadNotifications = await HealthUpdate.count({
        where: {
          patientId: whereClause.patientId,
          category: 'Medication Reminder',
          isRead: false,
        },
      });
    }

    res.json({
      success: true,
      data: reminders,
      unreadNotifications,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/medication-reminders/:id
export const updateMedicationReminder = async (req, res, next) => {
  try {
    const { reminder, errorStatus, errorMessage } = await resolveAuthorizedReminder(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }

    const {
      medicationName,
      dosage,
      frequency,
      instructions,
      reminderTime,
      startDate,
      endDate,
      timezone,
      status,
    } = req.body;

    if (medicationName !== undefined) reminder.medicationName = String(medicationName).trim();
    if (dosage !== undefined) reminder.dosage = dosage ? String(dosage).trim() : null;
    if (frequency !== undefined) reminder.frequency = frequency ? String(frequency).trim() : null;
    if (instructions !== undefined) reminder.instructions = instructions ? String(instructions).trim() : null;
    if (reminderTime !== undefined) reminder.reminderTime = normalizeTimeString(reminderTime);
    if (startDate !== undefined) reminder.startDate = startDate;
    if (endDate !== undefined) reminder.endDate = endDate;
    if (timezone !== undefined) reminder.timezone = timezone || DEFAULT_TIMEZONE;
    if (status !== undefined && ['Active', 'Paused', 'Completed', 'Cancelled'].includes(status)) {
      reminder.status = status;
    }

    const now = new Date();
    const tz = reminder.timezone || DEFAULT_TIMEZONE;
    const todayStr = getDateStrInTimeZone(now, tz);

    if (reminder.status === 'Active') {
      let nextAt = computeNextReminderAt({
        startDate: reminder.startDate,
        endDate: reminder.endDate,
        reminderTime: reminder.reminderTime,
        timezone: tz,
        afterDate: now,
        inclusive: true,
      });
      if (!nextAt) {
        reminder.endDate = addDaysToDateStr(todayStr, 5);
        nextAt = computeNextReminderAt({
          startDate: todayStr,
          endDate: reminder.endDate,
          reminderTime: reminder.reminderTime,
          timezone: tz,
          afterDate: now,
          inclusive: true,
        });
      }
      reminder.nextReminderAt = nextAt;
      if (!reminder.nextReminderAt) {
        reminder.status = 'Completed';
      }
    } else if (reminder.status === 'Completed' || reminder.status === 'Cancelled') {
      reminder.nextReminderAt = null;
    }

    await reminder.save();

    if (
      process.env.DB_STORAGE !== ':memory:' &&
      reminder.status === 'Active' &&
      reminder.nextReminderAt &&
      reminder.nextReminderAt.getTime() - now.getTime() <= 60 * 60 * 1000
    ) {
      processDueMedicationReminders().catch((err) =>
        console.warn('[MedicationReminder Update Trigger]:', err.message)
      );
    }

    res.json({
      success: true,
      message: 'Medication reminder updated successfully',
      data: reminder,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/medication-reminders/:id/pause
export const pauseMedicationReminder = async (req, res, next) => {
  try {
    const { reminder, errorStatus, errorMessage } = await resolveAuthorizedReminder(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }

    const now = new Date();
    const tz = reminder.timezone || DEFAULT_TIMEZONE;
    const todayStr = getDateStrInTimeZone(now, tz);
    const resumeRequested = req.body?.resume === true || reminder.status !== 'Active';

    if (resumeRequested && reminder.status !== 'Active') {
      if (req.body?.reminderTime) {
        reminder.reminderTime = normalizeTimeString(req.body.reminderTime);
      }
      let nextAt = computeNextReminderAt({
        startDate: reminder.startDate,
        endDate: reminder.endDate,
        reminderTime: reminder.reminderTime,
        timezone: tz,
        afterDate: now,
        inclusive: true,
      });
      if (!nextAt) {
        reminder.endDate = addDaysToDateStr(todayStr, 5);
        nextAt = computeNextReminderAt({
          startDate: todayStr,
          endDate: reminder.endDate,
          reminderTime: reminder.reminderTime,
          timezone: tz,
          afterDate: now,
          inclusive: true,
        });
      }
      reminder.status = nextAt ? 'Active' : 'Completed';
      reminder.nextReminderAt = nextAt;
    } else {
      reminder.status = 'Paused';
    }

    await reminder.save();

    if (
      process.env.DB_STORAGE !== ':memory:' &&
      reminder.status === 'Active' &&
      reminder.nextReminderAt &&
      reminder.nextReminderAt.getTime() - now.getTime() <= 60 * 60 * 1000
    ) {
      processDueMedicationReminders().catch((err) =>
        console.warn('[MedicationReminder Resume Trigger]:', err.message)
      );
    }

    res.json({
      success: true,
      message: reminder.status === 'Paused' ? 'Medication reminder paused' : 'Medication reminder resumed',
      data: reminder,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/medication-reminders/:id/complete
export const completeMedicationReminder = async (req, res, next) => {
  try {
    const { reminder, errorStatus, errorMessage } = await resolveAuthorizedReminder(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }

    reminder.status = 'Completed';
    reminder.nextReminderAt = null;
    await reminder.save();

    res.json({
      success: true,
      message: 'Medication reminder marked as completed',
      data: reminder,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/medication-reminders/:id/taken
export const recordMedicationTaken = async (req, res, next) => {
  try {
    const { reminder, errorStatus, errorMessage } = await resolveAuthorizedReminder(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }

    const now = new Date();
    const formattedTime = formatTime12Hour(reminder.reminderTime);
    const medDisplay = [reminder.medicationName, reminder.dosage].filter(Boolean).join(' ').trim();

    const log = await ReminderLog.create({
      reminderId: reminder.id,
      patientId: reminder.patientId,
      notificationType: 'PATIENT_ACTION',
      scheduledTime: reminder.lastSentAt || reminder.nextReminderAt || now,
      sentTime: now,
      deliveryStatus: 'Taken',
      errorDetails: req.body?.notes || null,
      retryAttempt: 0,
      doseKey: `${reminder.id}:action:${now.toISOString()}`,
    });

    reminder.lastTakenAt = now;
    reminder.lastTakenStatus = 'Taken';
    await reminder.save();

    const adherence = await updatePatientAdherence(reminder.patientId);

    // Record confirmation in HealthUpdates & mark unread reminder notifications as read
    try {
      await HealthUpdate.update(
        { isRead: true },
        { where: { patientId: reminder.patientId, category: 'Medication Reminder', isRead: false } }
      );
      await HealthUpdate.create({
        patientId: reminder.patientId,
        title: `Dose Taken: ${medDisplay}`,
        detail: `Confirmed taken for the ${formattedTime} scheduled reminder.`,
        dotColor: '#10b981',
        time: 'Just now',
        category: 'Medication Activity',
        isRead: true,
      });
    } catch {
      // non-fatal
    }

    res.json({
      success: true,
      message: `${medDisplay} marked as Taken`,
      data: reminder,
      log,
      medicationAdherence: adherence,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/medication-reminders/:id/not-taken
export const recordMedicationNotTaken = async (req, res, next) => {
  try {
    const { reminder, errorStatus, errorMessage } = await resolveAuthorizedReminder(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }

    const now = new Date();
    const formattedTime = formatTime12Hour(reminder.reminderTime);
    const medDisplay = [reminder.medicationName, reminder.dosage].filter(Boolean).join(' ').trim();

    const log = await ReminderLog.create({
      reminderId: reminder.id,
      patientId: reminder.patientId,
      notificationType: 'PATIENT_ACTION',
      scheduledTime: reminder.lastSentAt || reminder.nextReminderAt || now,
      sentTime: now,
      deliveryStatus: 'Not Taken',
      errorDetails: req.body?.reason || req.body?.notes || 'Patient reported dose not taken',
      retryAttempt: 0,
      doseKey: `${reminder.id}:action:${now.toISOString()}`,
    });

    reminder.lastTakenAt = now;
    reminder.lastTakenStatus = 'Not Taken';
    await reminder.save();

    const adherence = await updatePatientAdherence(reminder.patientId);

    try {
      await HealthUpdate.update(
        { isRead: true },
        { where: { patientId: reminder.patientId, category: 'Medication Reminder', isRead: false } }
      );
      await HealthUpdate.create({
        patientId: reminder.patientId,
        title: `Dose Missed: ${medDisplay}`,
        detail: `Recorded as Not Taken for the ${formattedTime} reminder. Please follow your doctor's advice.`,
        dotColor: '#f59e0b',
        time: 'Just now',
        category: 'Medication Activity',
        isRead: true,
      });
    } catch {
      // non-fatal
    }

    res.json({
      success: true,
      message: `${medDisplay} recorded as Not Taken`,
      data: reminder,
      log,
      medicationAdherence: adherence,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/medication-reminders/notifications/mark-read
export const markReminderNotificationsRead = async (req, res, next) => {
  try {
    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient) return res.status(404).json({ success: false, message: 'Patient profile not found' });

    const [updatedCount] = await HealthUpdate.update(
      { isRead: true },
      { where: { patientId: patient.id, category: 'Medication Reminder', isRead: false } }
    );

    res.json({
      success: true,
      updatedCount,
    });
  } catch (error) {
    next(error);
  }
};
