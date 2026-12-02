import { Op } from 'sequelize';
import {
  AppointmentReminder,
  Appointment,
  Patient,
  Doctor,
  User,
  HealthUpdate,
} from '../models/index.js';
import {
  getAppointmentUtcDate,
  processDueAppointmentReminders,
} from '../services/appointmentReminder.service.js';
import {
  DEFAULT_TIMEZONE,
  normalizeTimeString,
  zonedDateTimeToUtc,
} from '../services/medicationReminder.service.js';

const parseReminderScheduledAt = ({ scheduledAt, scheduledDate, scheduledTime }) => {
  if (scheduledDate && scheduledTime) {
    const cleanDate = String(scheduledDate).slice(0, 10);
    const normalizedTime = normalizeTimeString(String(scheduledTime).trim());
    const utcDate = zonedDateTimeToUtc(cleanDate, normalizedTime, DEFAULT_TIMEZONE);
    if (utcDate && !Number.isNaN(utcDate.getTime())) return utcDate;
  }
  if (scheduledAt) {
    const d = new Date(scheduledAt);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
};

const makeUniqueIdempotencyKey = (appointmentId, reminderType, scheduledDateObj) =>
  `${appointmentId}:${reminderType}:${scheduledDateObj.toISOString()}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`;

const resolveAuthorizedAppointmentReminder = async (req, reminderId) => {
  const reminder = await AppointmentReminder.findByPk(reminderId, {
    include: [
      {
        model: Appointment,
        include: [
          { model: Doctor, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
        ],
      },
    ],
  });

  if (!reminder) {
    return { errorStatus: 404, errorMessage: 'Appointment reminder not found' };
  }

  if (req.user.role === 'patient') {
    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient || reminder.patientId !== patient.id) {
      return { errorStatus: 403, errorMessage: 'Not authorized to access another patient’s appointment reminder' };
    }
  }

  return { reminder };
};

// GET /api/appointment-reminders
export const getAppointmentReminders = async (req, res, next) => {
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

    const reminders = await AppointmentReminder.findAll({
      where: whereClause,
      include: [
        {
          model: Appointment,
          include: [
            { model: Doctor, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
          ],
        },
      ],
      order: [['scheduledAt', 'ASC']],
    });

    let notificationHistory = [];
    if (whereClause.patientId) {
      notificationHistory = await HealthUpdate.findAll({
        where: {
          patientId: whereClause.patientId,
          category: 'Appointment Reminder',
        },
        order: [['createdAt', 'DESC']],
        limit: 20,
      });
    }

    res.json({
      success: true,
      data: reminders,
      notificationHistory,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/appointment-reminders/:id
export const getAppointmentReminderById = async (req, res, next) => {
  try {
    const { reminder, errorStatus, errorMessage } = await resolveAuthorizedAppointmentReminder(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }

    res.json({
      success: true,
      data: reminder,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/appointment-reminders/:id/cancel
export const cancelAppointmentReminder = async (req, res, next) => {
  try {
    const { reminder, errorStatus, errorMessage } = await resolveAuthorizedAppointmentReminder(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }

    if (reminder.status === 'Sent') {
      return res.status(400).json({ success: false, message: 'Reminder has already been sent' });
    }

    reminder.status = 'Cancelled';
    reminder.errorMessage = req.body?.reason || 'Cancelled by user';
    await reminder.save();

    res.json({
      success: true,
      message: 'Appointment reminder cancelled successfully',
      data: reminder,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/appointment-reminders/appointment/:appointmentId/toggle
// Toggles reminders for an upcoming appointment:
// - If any Pending/Failed reminders exist -> stops (cancels) them and waits until next click.
// - If stopped -> restarts reminders (including 30-min before appointment SMS reminder).
export const toggleAppointmentReminders = async (req, res, next) => {
  try {
    const { appointmentId } = req.params;
    const appointment = await Appointment.findByPk(appointmentId);

    if (!appointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }

    if (req.user.role === 'patient') {
      const patient = await Patient.findOne({ where: { userId: req.user.id } });
      if (!patient || appointment.patientId !== patient.id) {
        return res.status(403).json({
          success: false,
          message: 'Not authorized to modify reminders for another patient’s appointment',
        });
      }
    }

    if (!['Approved', 'Scheduled'].includes(String(appointment.status || ''))) {
      return res.status(400).json({
        success: false,
        message: 'Reminders can only be toggled for scheduled or approved appointments.',
      });
    }

    const existingReminders = await AppointmentReminder.findAll({
      where: { appointmentId: appointment.id },
      order: [['scheduledAt', 'ASC']],
    });

    const activeReminders = existingReminders.filter((r) => ['Pending', 'Failed'].includes(r.status));

    // STOP reminders if currently active
    if (activeReminders.length > 0) {
      await AppointmentReminder.update(
        { status: 'Cancelled', errorMessage: 'Stopped by patient from dashboard' },
        {
          where: {
            appointmentId: appointment.id,
            status: { [Op.in]: ['Pending', 'Failed'] },
          },
        }
      );

      const updated = await AppointmentReminder.findAll({
        where: { appointmentId: appointment.id },
        order: [['scheduledAt', 'ASC']],
      });

      return res.json({
        success: true,
        enabled: false,
        message: 'Appointment reminder stopped. Click Set Reminder again to resume SMS alerts.',
        data: updated,
      });
    }

    // START / RE-ENABLE reminders (including 30-minute before appointment SMS reminder)
    const now = new Date();
    const appointmentUtc = getAppointmentUtcDate(
      appointment.appointmentDate,
      appointment.timeSlot,
      DEFAULT_TIMEZONE
    );

    if (!appointmentUtc || Number.isNaN(appointmentUtc.getTime()) || appointmentUtc.getTime() <= now.getTime()) {
      return res.status(400).json({
        success: false,
        message: 'Cannot start reminders because the appointment time has already passed.',
      });
    }

    const specs = [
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

    for (const spec of specs) {
      // Keep 24h/2h only if still upcoming; always allow 30_MINUTES as long as appointment itself is in the future
      const isTooOld =
        spec.reminderType !== '30_MINUTES' &&
        spec.scheduledAt.getTime() < now.getTime() - 5 * 60 * 1000;
      if (isTooOld) continue;

      const idempotencyKey = `${appointment.id}:${spec.reminderType}:${spec.scheduledAt.toISOString()}`;
      const existing = existingReminders.find(
        (r) => r.idempotencyKey === idempotencyKey || r.reminderType === spec.reminderType
      );

      if (existing) {
        if (existing.status !== 'Sent') {
          existing.status = 'Pending';
          existing.scheduledAt = spec.scheduledAt;
          existing.retryCount = 0;
          existing.errorMessage = null;
          existing.inAppSent = false;
          existing.idempotencyKey = idempotencyKey;
          await existing.save();
        }
      } else {
        await AppointmentReminder.create({
          appointmentId: appointment.id,
          patientId: appointment.patientId,
          reminderType: spec.reminderType,
          scheduledAt: spec.scheduledAt,
          status: 'Pending',
          retryCount: 0,
          inAppSent: false,
          idempotencyKey,
        });
      }
    }

    const updated = await AppointmentReminder.findAll({
      where: { appointmentId: appointment.id },
      order: [['scheduledAt', 'ASC']],
    });

    return res.json({
      success: true,
      enabled: true,
      message: 'Appointment reminder started! An SMS reminder will be sent 30 minutes before your appointment.',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/appointment-reminders
// Add a custom reminder at a patient-chosen date & time (supports multiple custom reminders per appointment)
export const createCustomAppointmentReminder = async (req, res, next) => {
  try {
    const { appointmentId, scheduledAt, scheduledDate, scheduledTime, customLabel } = req.body || {};

    if (!appointmentId) {
      return res.status(400).json({ success: false, message: 'appointmentId is required' });
    }

    const appointment = await Appointment.findByPk(appointmentId);
    if (!appointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }

    if (req.user.role === 'patient') {
      const patient = await Patient.findOne({ where: { userId: req.user.id } });
      if (!patient || appointment.patientId !== patient.id) {
        return res.status(403).json({
          success: false,
          message: 'Not authorized to add reminders for another patient’s appointment',
        });
      }
    }

    if (!['Approved', 'Scheduled'].includes(String(appointment.status || ''))) {
      return res.status(400).json({
        success: false,
        message: 'Reminders can only be added for scheduled or approved appointments.',
      });
    }

    const parsedDate = parseReminderScheduledAt({ scheduledAt, scheduledDate, scheduledTime });
    if (!parsedDate) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid reminder date and time.',
      });
    }

    const appointmentUtc = getAppointmentUtcDate(
      appointment.appointmentDate,
      appointment.timeSlot,
      DEFAULT_TIMEZONE
    );
    if (appointmentUtc && parsedDate.getTime() > appointmentUtc.getTime()) {
      return res.status(400).json({
        success: false,
        message: 'Reminder time must be before the scheduled appointment time.',
      });
    }

    const created = await AppointmentReminder.create({
      appointmentId: appointment.id,
      patientId: appointment.patientId,
      reminderType: 'CUSTOM',
      customLabel: customLabel && String(customLabel).trim() ? String(customLabel).trim().slice(0, 80) : 'Custom Reminder',
      isCustomTime: true,
      scheduledAt: parsedDate,
      status: 'Pending',
      retryCount: 0,
      inAppSent: false,
      idempotencyKey: makeUniqueIdempotencyKey(appointment.id, 'CUSTOM', parsedDate),
    });

    if (parsedDate.getTime() <= Date.now()) {
      setImmediate(() => {
        processDueAppointmentReminders().catch((err) =>
          console.warn('[AppointmentReminder] Immediate dispatch notice:', err.message)
        );
      });
    }

    const allForAppt = await AppointmentReminder.findAll({
      where: { appointmentId: appointment.id },
      order: [['scheduledAt', 'ASC']],
    });

    return res.status(201).json({
      success: true,
      message: 'Custom appointment reminder added.',
      data: created,
      reminders: allForAppt,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/appointment-reminders/:id
// Update a single reminder's scheduled time, customLabel, or ON/OFF toggle
export const updateAppointmentReminder = async (req, res, next) => {
  try {
    const { reminder, errorStatus, errorMessage } = await resolveAuthorizedAppointmentReminder(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }

    const { scheduledAt, scheduledDate, scheduledTime, enabled, customLabel } = req.body || {};
    let shouldCheckNow = false;

    if (scheduledAt || (scheduledDate && scheduledTime)) {
      const parsedDate = parseReminderScheduledAt({ scheduledAt, scheduledDate, scheduledTime });
      if (!parsedDate) {
        return res.status(400).json({ success: false, message: 'Invalid reminder date/time.' });
      }
      const appt = reminder.Appointment;
      if (appt) {
        const apptUtc = getAppointmentUtcDate(appt.appointmentDate, appt.timeSlot, DEFAULT_TIMEZONE);
        if (apptUtc && parsedDate.getTime() > apptUtc.getTime()) {
          return res.status(400).json({
            success: false,
            message: 'Reminder time must be before the scheduled appointment time.',
          });
        }
      }
      reminder.scheduledAt = parsedDate;
      reminder.isCustomTime = true;
      reminder.idempotencyKey = makeUniqueIdempotencyKey(reminder.appointmentId, reminder.reminderType, parsedDate);
      // Reset delivery state so SMS will be sent at the newly set time
      if (enabled !== false) {
        reminder.status = 'Pending';
        reminder.sentAt = null;
        reminder.retryCount = 0;
        reminder.inAppSent = false;
        reminder.errorMessage = null;
      }
      if (parsedDate.getTime() <= Date.now()) {
        shouldCheckNow = true;
      }
    }

    if (typeof customLabel === 'string' && customLabel.trim()) {
      reminder.customLabel = customLabel.trim().slice(0, 80);
    }

    if (typeof enabled === 'boolean') {
      reminder.isCustomTime = true;
      if (enabled) {
        if (reminder.status !== 'Sent') {
          reminder.status = 'Pending';
          reminder.retryCount = 0;
          reminder.errorMessage = null;
          if (reminder.scheduledAt && new Date(reminder.scheduledAt).getTime() <= Date.now()) {
            shouldCheckNow = true;
          }
        }
      } else if (reminder.status !== 'Sent') {
        reminder.status = 'Cancelled';
        reminder.errorMessage = 'Paused by patient';
      }
    }

    await reminder.save();

    if (shouldCheckNow && reminder.status === 'Pending') {
      setImmediate(() => {
        processDueAppointmentReminders().catch((err) =>
          console.warn('[AppointmentReminder] Immediate dispatch notice:', err.message)
        );
      });
    }

    return res.json({
      success: true,
      message: 'Appointment reminder updated.',
      data: reminder,
    });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/appointment-reminders/:id
// Permanently delete a reminder (used by the three-dots Delete option)
export const deleteAppointmentReminder = async (req, res, next) => {
  try {
    const { reminder, errorStatus, errorMessage } = await resolveAuthorizedAppointmentReminder(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }

    const appointmentId = reminder.appointmentId;
    await reminder.destroy();

    const remaining = await AppointmentReminder.findAll({
      where: { appointmentId },
      order: [['scheduledAt', 'ASC']],
    });

    return res.json({
      success: true,
      message: 'Appointment reminder deleted.',
      reminders: remaining,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/appointment-reminders/appointment/:appointmentId/save
// Batch-save modal edits: updates (time/toggle), new custom reminders, and deletions in one call
export const saveAppointmentRemindersBatch = async (req, res, next) => {
  try {
    const { appointmentId } = req.params;
    const { updates = [], additions = [], deletions = [] } = req.body || {};

    const appointment = await Appointment.findByPk(appointmentId);
    if (!appointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }

    if (req.user.role === 'patient') {
      const patient = await Patient.findOne({ where: { userId: req.user.id } });
      if (!patient || appointment.patientId !== patient.id) {
        return res.status(403).json({
          success: false,
          message: 'Not authorized to modify reminders for another patient’s appointment',
        });
      }
    }

    if (!['Approved', 'Scheduled'].includes(String(appointment.status || ''))) {
      return res.status(400).json({
        success: false,
        message: 'Reminders can only be modified for scheduled or approved appointments.',
      });
    }

    const appointmentUtc = getAppointmentUtcDate(
      appointment.appointmentDate,
      appointment.timeSlot,
      DEFAULT_TIMEZONE
    );
    let hasImmediateDue = false;

    // 1. Apply deletions
    if (Array.isArray(deletions) && deletions.length > 0) {
      await AppointmentReminder.destroy({
        where: {
          id: { [Op.in]: deletions },
          appointmentId: appointment.id,
        },
      });
    }

    // 2. Apply updates to existing reminders
    if (Array.isArray(updates)) {
      for (const item of updates) {
        if (!item?.id) continue;
        const existing = await AppointmentReminder.findOne({
          where: { id: item.id, appointmentId: appointment.id },
        });
        if (!existing) continue;

        let timeChanged = false;
        if (item.scheduledAt || (item.scheduledDate && item.scheduledTime)) {
          const parsed = parseReminderScheduledAt(item);
          if (!parsed) {
            return res.status(400).json({ success: false, message: 'One of the reminder times is invalid.' });
          }
          if (appointmentUtc && parsed.getTime() > appointmentUtc.getTime()) {
            return res.status(400).json({
              success: false,
              message: 'Reminder time must be before the scheduled appointment time.',
            });
          }
          if (Math.abs(parsed.getTime() - new Date(existing.scheduledAt).getTime()) > 1000) {
            existing.scheduledAt = parsed;
            existing.isCustomTime = true;
            existing.idempotencyKey = makeUniqueIdempotencyKey(appointment.id, existing.reminderType, parsed);
            existing.sentAt = null;
            existing.retryCount = 0;
            existing.inAppSent = false;
            existing.errorMessage = null;
            timeChanged = true;
          }
        }

        if (typeof item.customLabel === 'string' && item.customLabel.trim()) {
          existing.customLabel = item.customLabel.trim().slice(0, 80);
        }

        if (typeof item.enabled === 'boolean') {
          existing.isCustomTime = true;
          if (item.enabled) {
            if (existing.status !== 'Sent' || timeChanged) {
              existing.status = 'Pending';
              existing.retryCount = 0;
              existing.errorMessage = null;
            }
          } else if (existing.status !== 'Sent') {
            existing.status = 'Cancelled';
            existing.errorMessage = 'Paused by patient';
          }
        } else if (timeChanged) {
          existing.status = 'Pending';
        }

        await existing.save();

        if (existing.status === 'Pending' && new Date(existing.scheduledAt).getTime() <= Date.now()) {
          hasImmediateDue = true;
        }
      }
    }

    // 3. Apply new custom reminders
    if (Array.isArray(additions)) {
      for (const item of additions) {
        const parsed = parseReminderScheduledAt(item || {});
        if (!parsed) {
          return res.status(400).json({ success: false, message: 'Please provide a valid date and time for each new reminder.' });
        }
        if (appointmentUtc && parsed.getTime() > appointmentUtc.getTime()) {
          return res.status(400).json({
            success: false,
            message: 'New reminder time must be before the scheduled appointment time.',
          });
        }
        const isEnabled = item?.enabled !== false;
        const created = await AppointmentReminder.create({
          appointmentId: appointment.id,
          patientId: appointment.patientId,
          reminderType: 'CUSTOM',
          customLabel:
            item?.customLabel && String(item.customLabel).trim()
              ? String(item.customLabel).trim().slice(0, 80)
              : 'Custom Reminder',
          isCustomTime: true,
          scheduledAt: parsed,
          status: isEnabled ? 'Pending' : 'Cancelled',
          retryCount: 0,
          inAppSent: false,
          errorMessage: isEnabled ? null : 'Paused by patient',
          idempotencyKey: makeUniqueIdempotencyKey(appointment.id, 'CUSTOM', parsed),
        });
        if (created.status === 'Pending' && parsed.getTime() <= Date.now()) {
          hasImmediateDue = true;
        }
      }
    }

    if (hasImmediateDue) {
      setImmediate(() => {
        processDueAppointmentReminders().catch((err) =>
          console.warn('[AppointmentReminder] Immediate dispatch notice:', err.message)
        );
      });
    }

    const refreshed = await AppointmentReminder.findAll({
      where: { appointmentId: appointment.id },
      order: [['scheduledAt', 'ASC']],
    });

    return res.json({
      success: true,
      message: 'Appointment reminders saved! SMS alerts will be sent at your scheduled reminder times.',
      data: refreshed,
    });
  } catch (error) {
    next(error);
  }
};
