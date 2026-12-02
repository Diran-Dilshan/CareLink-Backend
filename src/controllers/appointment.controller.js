import { Op } from 'sequelize';
import { Appointment, AppointmentReminder, MedicationReminder, MedicalDocument, Prescription, Patient, Doctor, User, CareStep, HealthUpdate, WardAdmission } from '../models/index.js';
import { sendPrescriptionSms, sendAllPrescribedMedicinesSms, sendAppointmentBookedSms, isValidPhoneNumber, normalizePhoneNumber } from '../services/sms.service.js';
import { syncPrescriptionReminders, parseMedicationsList, DEFAULT_TIMEZONE, getDateStrInTimeZone, addDaysToDateStr } from '../services/medicationReminder.service.js';
import { syncAppointmentReminders, getAppointmentUtcDate } from '../services/appointmentReminder.service.js';
import { validatePrescriptionPayload, normalizeMedicineType } from '../utils/prescriptionValidation.js';
import { inferDocumentCategory } from './medicalRecord.controller.js';

export const createAppointment = async (req, res, next) => {
  try {
    const { doctorId, appointmentDate, timeSlot, notes, reportUrl, predictedDisease, specialistType, triageId } = req.body;

    if (!appointmentDate) {
      return res.status(400).json({ success: false, message: 'Appointment date is required' });
    }

    const now = new Date();
    const todayStr = getDateStrInTimeZone(now, DEFAULT_TIMEZONE);
    const cleanDate = String(appointmentDate).slice(0, 10);
    if (cleanDate < todayStr) {
      return res.status(400).json({
        success: false,
        message: `Appointment date cannot be in the past. Please select ${todayStr} or a future date.`,
      });
    }
    if (cleanDate === todayStr && timeSlot) {
      const slotUtc = getAppointmentUtcDate(cleanDate, timeSlot, DEFAULT_TIMEZONE);
      if (slotUtc && slotUtc.getTime() < now.getTime()) {
        return res.status(400).json({
          success: false,
          message: `Selected time slot (${timeSlot}) has already passed for today. Please choose a later time slot or a future date.`,
        });
      }
    }

    const patient = await Patient.findOne({
      where: { userId: req.user.id },
      include: [{ model: User, attributes: ['name', 'email'] }],
    });
    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient profile not found' });
    }

    const activeAdmission = await WardAdmission.findOne({
      where: {
        patientId: patient.id,
        status: { [Op.in]: ['Admission Ordered', 'Admitted'] },
        dischargedAt: null,
      },
      order: [['admittedAt', 'DESC']],
    });
    const cleanRoom = String(patient.room || '').trim();
    const hasAdmittedRoom = cleanRoom && !['outpatient', 'unassigned', 'none', 'tbd'].includes(cleanRoom.toLowerCase());
    if (activeAdmission || hasAdmittedRoom) {
      const wardLabel = activeAdmission?.ward && activeAdmission.ward !== 'TBD'
        ? activeAdmission.ward
        : (hasAdmittedRoom ? cleanRoom : 'Inpatient Ward');
      return res.status(400).json({
        success: false,
        message: `You are currently admitted in the hospital (${wardLabel}). New appointments cannot be booked while admitted.`,
      });
    }

    const doctor = await Doctor.findByPk(doctorId, {
      include: [{ model: User, attributes: ['name', 'email'] }],
    });
    if (!doctor) {
      return res.status(404).json({ success: false, message: 'Doctor not found' });
    }

    const appointment = await Appointment.create({
      patientId: patient.id,
      doctorId,
      appointmentDate,
      timeSlot,
      notes,
      reportUrl: reportUrl || null,
      predictedDisease: predictedDisease || null,
      specialistType: specialistType || null,
      triageId: triageId || null,
      status: req.body.status === 'Pending' ? 'Pending' : 'Scheduled',
    });

    // Automatically schedule 24-hour, 2-hour, and 30-minute reminders if appointment is active (Scheduled/Approved)
    let reminders = [];
    try {
      reminders = await syncAppointmentReminders(appointment);
    } catch (remErr) {
      console.warn('Non-fatal appointment reminder sync warning:', remErr.message);
    }

    // Send immediate appointment booking confirmation SMS to the patient's profile phone
    let smsResult = { sent: false, simulated: false, reason: 'Not attempted' };
    try {
      const patientName = patient.User?.name || req.user?.name || 'Patient';
      const doctorName = doctor.User?.name || 'Attending Doctor';
      smsResult = await sendAppointmentBookedSms({
        phone: patient.phone,
        patientName,
        doctorName,
        appointmentDate: cleanDate,
        appointmentTime: timeSlot,
      });

      await HealthUpdate.create({
        patientId: patient.id,
        title: `Appointment Booked with Dr. ${doctorName.replace(/^Dr\.?\s*/i, '').trim()}`,
        detail: `Scheduled for ${cleanDate}${timeSlot ? ` at ${timeSlot}` : ''}.${smsResult.sent
          ? ` Confirmation SMS sent to ${smsResult.contact}.`
          : smsResult.contact
            ? ` Confirmation SMS could not be sent (${smsResult.reason || 'Gateway error'}).`
            : ' Add your mobile number under Profile to receive SMS alerts.'}`,
        dotColor: '#2563eb',
        time: 'Just now',
        category: 'Appointment Reminder',
        isRead: false,
      }).catch(() => {});
    } catch (smsErr) {
      console.warn('Non-fatal appointment confirmation SMS warning:', smsErr.message);
    }

    res.status(201).json({
      success: true,
      data: appointment,
      reminders,
      sms: smsResult,
    });
  } catch (error) {
    next(error);
  }
};

export const uploadAppointmentReport = async (req, res, next) => {
  try {
    const { id } = req.params;
    const file = req.file;

    if (!file) {
      return res.status(400).json({ success: false, message: 'Medical report file is required' });
    }

    const appointment = await Appointment.findByPk(id);
    if (!appointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }

    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const reportUrl = `${baseUrl}/uploads/${file.filename}`;

    appointment.reportUrl = reportUrl;
    await appointment.save();

    // Mirror appointment report into MedicalDocuments so it appears in Patient Medical Records
    try {
      const cleanName = file.originalname || `Consultation_Report_${appointment.appointmentDate}`;
      const existingDoc = await MedicalDocument.findOne({ where: { sourceAppointmentId: appointment.id } });
      const category = inferDocumentCategory({ fileName: cleanName, notes: appointment.notes || '', role: 'patient' });
      if (existingDoc) {
        existingDoc.documentName = cleanName;
        existingDoc.category = category;
        existingDoc.fileName = file.filename;
        existingDoc.fileUrl = reportUrl;
        existingDoc.mimeType = file.mimetype || null;
        existingDoc.fileSize = file.size || null;
        await existingDoc.save();
      } else {
        await MedicalDocument.create({
          patientId: appointment.patientId,
          uploadedByUserId: req.user.id,
          uploadedByName: req.user.name || 'Patient',
          uploadedByRole: 'Patient',
          documentName: cleanName,
          category,
          fileName: file.filename,
          fileUrl: reportUrl,
          mimeType: file.mimetype || null,
          fileSize: file.size || null,
          reviewStatus: 'Available',
          notes: appointment.notes || `Attached to consultation on ${appointment.appointmentDate}`,
          sourceAppointmentId: appointment.id,
        });
      }
    } catch (docErr) {
      console.warn('Non-fatal appointment MedicalDocument sync warning:', docErr.message);
    }

    res.json({
      success: true,
      message: 'Medical report attached to appointment successfully',
      reportUrl,
      data: appointment,
    });
  } catch (error) {
    next(error);
  }
};

export const getAppointments = async (req, res, next) => {
  try {
    let appointments;

    if (req.user.role === 'patient') {
      const patient = await Patient.findOne({ where: { userId: req.user.id } });
      if (!patient) return res.status(404).json({ success: false, message: 'Patient not found' });

      appointments = await Appointment.findAll({
        where: { patientId: patient.id },
        include: [
          {
            model: Doctor,
            include: [{ model: User, attributes: ['name', 'email'] }]
          },
          {
            model: Prescription
          }
        ],
        order: [['appointmentDate', 'DESC']]
      });
    } else if (req.user.role === 'doctor') {
      const doctor = await Doctor.findOne({ where: { userId: req.user.id } });
      if (!doctor) return res.status(404).json({ success: false, message: 'Doctor not found' });

      appointments = await Appointment.findAll({
        where: { doctorId: doctor.id },
        include: [
          {
            model: Patient,
            include: [{ model: User, attributes: ['name', 'email'] }]
          },
          {
            model: Prescription
          }
        ],
        order: [['appointmentDate', 'DESC']]
      });
    } else {
      // Admins / Nurses can see all appointments
      appointments = await Appointment.findAll({
        include: [
          { model: Patient, include: [{ model: User, attributes: ['name'] }] },
          { model: Doctor, include: [{ model: User, attributes: ['name'] }] },
          { model: Prescription }
        ],
        order: [['appointmentDate', 'DESC']]
      });
    }

    res.json({
      success: true,
      data: appointments,
    });
  } catch (error) {
    next(error);
  }
};

export const getUpcomingAppointments = async (req, res, next) => {
  try {
    const todayStr = getDateStrInTimeZone(new Date(), DEFAULT_TIMEZONE);
    const whereClause = {
      status: { [Op.in]: ['Approved', 'Scheduled'] },
      appointmentDate: { [Op.gte]: todayStr },
    };

    if (req.user.role === 'patient') {
      const patient = await Patient.findOne({ where: { userId: req.user.id } });
      if (!patient) return res.status(404).json({ success: false, message: 'Patient not found' });
      whereClause.patientId = patient.id;
    } else if (req.user.role === 'doctor') {
      const doctor = await Doctor.findOne({ where: { userId: req.user.id } });
      if (!doctor) return res.status(404).json({ success: false, message: 'Doctor not found' });
      whereClause.doctorId = doctor.id;
    }

    const appointments = await Appointment.findAll({
      where: whereClause,
      include: [
        { model: Doctor, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
        { model: Patient, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
        { model: AppointmentReminder, separate: true, order: [['scheduledAt', 'ASC']] },
      ],
      order: [['appointmentDate', 'ASC'], ['timeSlot', 'ASC']],
    });

    res.json({
      success: true,
      data: appointments,
    });
  } catch (error) {
    next(error);
  }
};

export const rescheduleAppointment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { appointmentDate, timeSlot, notes } = req.body;

    if (!appointmentDate || !timeSlot) {
      return res.status(400).json({ success: false, message: 'New appointmentDate and timeSlot are required' });
    }

    const now = new Date();
    const todayStr = getDateStrInTimeZone(now, DEFAULT_TIMEZONE);
    const cleanDate = String(appointmentDate).slice(0, 10);
    if (cleanDate < todayStr) {
      return res.status(400).json({
        success: false,
        message: `Appointment date cannot be in the past. Please select ${todayStr} or a future date.`,
      });
    }
    if (cleanDate === todayStr) {
      const slotUtc = getAppointmentUtcDate(cleanDate, timeSlot, DEFAULT_TIMEZONE);
      if (slotUtc && slotUtc.getTime() < now.getTime()) {
        return res.status(400).json({
          success: false,
          message: `Selected time slot (${timeSlot}) has already passed for today. Please choose a later time slot or a future date.`,
        });
      }
    }

    const appointment = await Appointment.findByPk(id);
    if (!appointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }

    if (req.user.role === 'patient') {
      const patient = await Patient.findOne({ where: { userId: req.user.id } });
      if (!patient || appointment.patientId !== patient.id) {
        return res.status(403).json({ success: false, message: 'Not authorized to reschedule this appointment' });
      }
    }

    appointment.appointmentDate = appointmentDate;
    appointment.timeSlot = timeSlot;
    if (notes !== undefined) appointment.notes = notes;
    await appointment.save();

    // Cancel old pending reminders and create fresh 24h & 2h reminders for the new schedule
    const reminders = await syncAppointmentReminders(appointment);

    try {
      await HealthUpdate.create({
        patientId: appointment.patientId,
        title: 'Appointment Rescheduled',
        detail: `Your appointment has been rescheduled to ${appointmentDate} at ${timeSlot}. Automated reminders have been updated.`,
        dotColor: '#2563eb',
        time: 'Just now',
        category: 'Appointment Reminder',
        isRead: false,
      });
    } catch {
      // non-fatal
    }

    res.json({
      success: true,
      message: 'Appointment rescheduled and reminders updated',
      data: appointment,
      reminders,
    });
  } catch (error) {
    next(error);
  }
};

export const updateAppointmentStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const appointment = await Appointment.findByPk(id);
    if (!appointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }

    appointment.status = status || 'Attended';
    await appointment.save();

    // Sync AppointmentReminders: creates 24h/2h on Approved/Scheduled, cancels on Cancelled/Completed/Attended
    try {
      await syncAppointmentReminders(appointment);
    } catch (remErr) {
      console.warn('Non-fatal appointment reminder sync warning:', remErr.message);
    }

    // Log attendance update to the patient's HealthUpdates timeline
    try {
      const isMissed = appointment.status === 'Not Attended' || appointment.status === 'Missed';
      await HealthUpdate.create({
        patientId: appointment.patientId,
        title: isMissed ? 'Clinic Appointment Missed' : `Clinic Consultation ${appointment.status}`,
        detail: isMissed
          ? `Your scheduled appointment on ${appointment.appointmentDate} (${appointment.timeSlot || 'Scheduled slot'}) was marked as Not Attended. Please reschedule if needed.`
          : `Your clinic visit on ${appointment.appointmentDate} (${appointment.timeSlot || 'Scheduled slot'}) has been marked as ${appointment.status} by your doctor.`,
        dotColor: isMissed ? '#f59e0b' : '#10b981',
        time: 'Just now',
      });
    } catch (syncErr) {
      // non-fatal
    }

    res.json({
      success: true,
      message: `Appointment status updated to ${appointment.status}`,
      data: appointment,
    });
  } catch (error) {
    next(error);
  }
};

export const writePrescription = async (req, res, next) => {
  try {
    const {
      appointmentId,
      medicines,
      dosageInstructions,
      dosage,
      frequency,
      reminderTimes,
      startDate,
      endDate,
      timezone,
      status,
      patientPhone,
    } = req.body;

    if (!medicines || !String(medicines).trim()) {
      return res.status(400).json({ success: false, message: 'Prescribed medication names are required' });
    }

    const appointment = await Appointment.findByPk(appointmentId, {
      include: [
        { model: Patient, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
      ],
    });
    if (!appointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }

    const doctor = await Doctor.findOne({
      where: { userId: req.user.id },
      include: [{ model: User, attributes: ['id', 'name', 'email'] }],
    });
    if (!doctor || appointment.doctorId !== doctor.id) {
      return res.status(403).json({ success: false, message: 'Not authorized to prescribe for this appointment' });
    }

    const cleanMeds = String(medicines).trim();
    const cleanDosage = dosageInstructions ? String(dosageInstructions).trim() : '';
    const cleanDosageAmount = dosage ? String(dosage).trim() : null;
    const cleanFrequency = frequency ? String(frequency).trim() : null;
    const tz = timezone || DEFAULT_TIMEZONE;
    const todayStr = getDateStrInTimeZone(new Date(), tz);
    const cleanStartDate = startDate || todayStr;
    const cleanEndDate = endDate || addDaysToDateStr(cleanStartDate, 4); // 5 inclusive days default
    const rawReminderTimes = Array.isArray(reminderTimes)
      ? reminderTimes.map((t) => String(t).trim()).filter(Boolean)
      : typeof reminderTimes === 'string'
        ? reminderTimes.split(',').map((t) => t.trim()).filter(Boolean)
        : null;
    const cleanStatus = status && ['Issued', 'Dispensed', 'Completed', 'Cancelled'].includes(status) ? status : 'Issued';

    // Validate prescription clinically & structurally BEFORE saving or activating reminders
    const validation = validatePrescriptionPayload({
      medicines: cleanMeds,
      dosage: cleanDosageAmount,
      frequency: cleanFrequency,
      reminderTimes: rawReminderTimes && rawReminderTimes.length > 0 ? rawReminderTimes : ['08:00'],
      startDate: cleanStartDate,
      endDate: cleanEndDate,
      dosageInstructions: cleanDosage,
      status: cleanStatus,
    });

    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: validation.errors[0],
        errors: validation.errors,
      });
    }

    // Store reminder times strictly in chronological order
    const parsedReminderTimes = validation.sortedReminderTimes;

    // Upsert lookup for this appointment (allows editing the SAME appointment's prescription)
    let prescription = await Prescription.findOne({ where: { appointmentId } });

    // Per-appointment duplicate medicine check:
    // The same medicine type can only be prescribed ONCE per scheduled appointment.
    // If the patient schedules a NEW/DIFFERENT appointment, the doctor CAN prescribe that same medicine type again.
    if (cleanStatus !== 'Cancelled' && cleanStatus !== 'Completed') {
      const requestedMeds = parseMedicationsList(cleanMeds, cleanDosageAmount || '');
      const requestedTypes = requestedMeds.map((m) => ({
        raw: m.medicationName,
        base: normalizeMedicineType(m.medicationName) || m.medicationName.toLowerCase(),
      }));

      // If the doctor passes appendMedicine=true on the same appointment, block if that medicine type is already in this appointment's prescription
      if (req.body.appendMedicine && prescription) {
        const existingSameAptMeds = parseMedicationsList(prescription.medicines, prescription.dosage || '');
        for (const existingMed of existingSameAptMeds) {
          const existingBase = normalizeMedicineType(existingMed.medicationName) || existingMed.medicationName.toLowerCase();
          const conflict = requestedTypes.find((r) => r.base === existingBase);
          if (conflict) {
            const conflictMsg = `Medication "${conflict.raw}" is already prescribed for this appointment. Each medicine type can only be prescribed once per appointment.`;
            return res.status(409).json({
              success: false,
              message: conflictMsg,
              errors: [conflictMsg],
            });
          }
        }
      }

      // Cross-appointment duplicate medicine check:
      // Block prescribing the same medicine type to the same patient if an active/unexpired course is still ongoing.
      const todayStr = getDateStrInTimeZone(new Date(), tz);
      const otherActiveReminders = await MedicationReminder.findAll({
        where: {
          patientId: appointment.patientId,
          status: { [Op.in]: ['Active', 'Paused'] },
          ...(prescription ? { prescriptionId: { [Op.or]: [{ [Op.ne]: prescription.id }, { [Op.is]: null }] } } : {}),
        },
      });

      for (const oldRem of otherActiveReminders) {
        const remBase = normalizeMedicineType(oldRem.medicationName) || oldRem.medicationName.toLowerCase();
        const conflict = requestedTypes.find((r) => r.base === remBase);
        if (!conflict) continue;

        const remEndDate = oldRem.endDate ? String(oldRem.endDate).slice(0, 10) : '';
        const isCourseStillActive = !remEndDate || remEndDate >= todayStr;

        if (isCourseStillActive) {
          const untilLabel = remEndDate ? ` (active until ${remEndDate})` : '';
          const conflictMsg = `Medication "${conflict.raw}" is already prescribed to this patient${untilLabel}. You cannot prescribe the same medicine again before the current course expires.`;
          return res.status(409).json({
            success: false,
            message: conflictMsg,
            errors: [conflictMsg],
          });
        }

        // Previous course has already expired — mark old reminder Completed before creating the new schedule
        oldRem.status = 'Completed';
        oldRem.nextReminderAt = null;
        await oldRem.save();
      }
    }

    if (prescription) {
      prescription.medicines = cleanMeds;
      prescription.dosageInstructions = cleanDosage;
      prescription.dosage = cleanDosageAmount;
      prescription.frequency = cleanFrequency;
      prescription.reminderTimes = parsedReminderTimes;
      prescription.startDate = cleanStartDate;
      prescription.endDate = cleanEndDate;
      prescription.timezone = tz;
      prescription.status = cleanStatus;
      await prescription.save();
    } else {
      prescription = await Prescription.create({
        appointmentId,
        patientId: appointment.patientId,
        doctorId: doctor.id,
        medicines: cleanMeds,
        dosageInstructions: cleanDosage,
        dosage: cleanDosageAmount,
        frequency: cleanFrequency,
        reminderTimes: parsedReminderTimes,
        startDate: cleanStartDate,
        endDate: cleanEndDate,
        timezone: tz,
        status: cleanStatus,
      });
    }

    // Fetch patient record & persist any updated patientPhone from the Digital Prescription modal first
    const patientRecord =
      (await Patient.findByPk(appointment.patientId, {
        include: [{ model: User, attributes: ['id', 'name', 'email'] }],
      })) || appointment.Patient;

    const patientName = patientRecord?.User?.name || 'Patient';

    let resolvedPhone = null;
    if (patientPhone && String(patientPhone).trim()) {
      const trimmedInputPhone = String(patientPhone).trim();
      if (!isValidPhoneNumber(trimmedInputPhone)) {
        return res.status(400).json({
          success: false,
          message: 'Please enter a valid patient mobile number (e.g. 0771234567 or +94771234567) for SMS delivery.',
        });
      }
      resolvedPhone = normalizePhoneNumber(trimmedInputPhone);
      if (patientRecord && patientRecord.phone !== resolvedPhone) {
        patientRecord.phone = resolvedPhone;
        await patientRecord.save();
      }
    }

    // Automatically create/update/deactivate MedicationReminders schedule for this prescription
    let syncedReminders = [];
    try {
      syncedReminders = await syncPrescriptionReminders(prescription, {
        dosage: cleanDosageAmount,
        frequency: cleanFrequency,
        reminderTimes: parsedReminderTimes,
        startDate: cleanStartDate,
        endDate: cleanEndDate,
        timezone: tz,
        instructions: cleanDosage,
      });
    } catch (remErr) {
      console.warn('Non-fatal medication reminder sync warning:', remErr.message);
    }

    // Mark consultation as Attended (matches Report Figures 10 & 11)
    appointment.status = 'Attended';
    await appointment.save();

    // 2. Otherwise use patientRecord.phone
    if (!resolvedPhone && patientRecord?.phone) {
      resolvedPhone = patientRecord.phone;
    }

    // 3. Fallback: check sibling Patient rows with same userId or same User.name (handles duplicate test patient accounts)
    if (!resolvedPhone && patientRecord) {
      if (patientRecord.userId) {
        const siblingWithPhone = await Patient.findOne({
          where: { userId: patientRecord.userId, phone: { [Op.ne]: null } },
        });
        if (siblingWithPhone?.phone) {
          resolvedPhone = siblingWithPhone.phone;
        }
      }
      if (!resolvedPhone && patientName && patientName !== 'Patient') {
        const allWithPhone = await Patient.findAll({
          where: { phone: { [Op.ne]: null } },
          include: [{ model: User, attributes: ['name'] }],
        });
        const sameNameMatch = allWithPhone.find(
          (p) => String(p.User?.name || '').trim().toLowerCase() === patientName.trim().toLowerCase()
        );
        if (sameNameMatch?.phone) {
          resolvedPhone = sameNameMatch.phone;
        }
      }
      if (resolvedPhone && !patientRecord.phone) {
        patientRecord.phone = resolvedPhone;
        await patientRecord.save().catch(() => { });
      }
    }

    const doctorName = doctor.User?.name || req.user.name || 'Doctor';
    const cleanDocTitle = doctorName.replace(/^Dr\.?\s*/i, '').trim();

    // Send SMS only for the medicines in this issued/updated prescription (avoids re-sending older prescriptions)
    const uniqueMedicinesMap = new Map();
    const currentMeds = parseMedicationsList(cleanMeds, cleanDosageAmount || '');
    for (const medObj of currentMeds) {
      const baseKey = normalizeMedicineType(medObj.medicationName) || medObj.medicationName.toLowerCase();
      uniqueMedicinesMap.set(baseKey, {
        medicines: medObj.medicationName,
        dosage: medObj.dosage || cleanDosageAmount,
        frequency: cleanFrequency,
        startDate: cleanStartDate,
        endDate: cleanEndDate,
        reminderTimes: parsedReminderTimes,
        dosageInstructions: cleanDosage,
        doctorName: cleanDocTitle,
      });
    }

    const medicineItemsToSend = Array.from(uniqueMedicinesMap.values());

    // Dispatch SMS notifications one after another for ALL prescribed medicines of this patient
    const smsResult = await sendAllPrescribedMedicinesSms({
      phone: resolvedPhone,
      patientName,
      doctorName: cleanDocTitle,
      medicineItems: medicineItemsToSend,
    });

    // Sync to Patient Dashboard -> Latest from your care team (HealthUpdates) & Today's Actions (CareSteps)
    try {
      await HealthUpdate.create({
        patientId: appointment.patientId,
        title: `New Prescription Issued by Dr. ${cleanDocTitle}`,
        detail: `Prescribed: ${cleanMeds}${cleanDosage ? ` — ${cleanDosage}` : ''}.${syncedReminders.length > 0 ? ` ${syncedReminders.length} automated medication reminder(s) scheduled.` : ''}${smsResult.sent
          ? ` SMS alert queued via gateway for ${smsResult.contact}.`
          : smsResult.contact
            ? ` SMS alert could not be queued for ${smsResult.contact}${smsResult.reason ? ` (${smsResult.reason})` : ''}.`
            : ' No mobile number on your profile — add it under Profile to receive prescription SMS alerts.'
          }`,
        dotColor: '#10b981',
        time: 'Just now',
      });

      const stepText = `Take prescribed medication: ${cleanMeds}${cleanDosage ? ` (${cleanDosage})` : ''}`;
      const existingStep = await CareStep.findOne({
        where: { patientId: appointment.patientId, text: stepText },
      });
      if (!existingStep) {
        await CareStep.create({
          patientId: appointment.patientId,
          text: stepText,
          category: 'Medication',
          done: false,
        });
      }
    } catch (syncErr) {
      console.warn('Non-fatal patient dashboard sync warning:', syncErr.message);
    }

    const fullPrescription = await Prescription.findByPk(prescription.id, {
      include: [
        { model: Doctor, include: [{ model: User, attributes: ['name', 'email'] }] },
        { model: Appointment },
      ],
    });

    res.status(201).json({
      success: true,
      message: smsResult.sent
        ? `Prescription issued, ${syncedReminders.length} reminder(s) scheduled, and SMS queued at gateway for ${smsResult.contact}`
        : `Prescription issued and ${syncedReminders.length} medication reminder(s) scheduled`,
      data: fullPrescription,
      reminders: syncedReminders,
      sms: smsResult,
    });
  } catch (error) {
    next(error);
  }
};

export const updatePrescriptionStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!status || !['Issued', 'Dispensed', 'Completed', 'Cancelled'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Valid status is required (Issued, Dispensed, Completed, Cancelled)' });
    }

    const prescription = await Prescription.findByPk(id);
    if (!prescription) {
      return res.status(404).json({ success: false, message: 'Prescription not found' });
    }

    if (req.user.role === 'doctor') {
      const doctor = await Doctor.findOne({ where: { userId: req.user.id } });
      if (!doctor || prescription.doctorId !== doctor.id) {
        return res.status(403).json({ success: false, message: 'Not authorized to update this prescription' });
      }
    }

    prescription.status = status;
    await prescription.save();

    await syncPrescriptionReminders(prescription);

    res.json({
      success: true,
      message: `Prescription marked as ${status} and associated reminders updated`,
      data: prescription,
    });
  } catch (error) {
    next(error);
  }
};

export const getPrescriptions = async (req, res, next) => {
  try {
    let prescriptions;

    if (req.user.role === 'patient') {
      const patient = await Patient.findOne({ where: { userId: req.user.id } });
      if (!patient) return res.status(404).json({ success: false, message: 'Patient not found' });

      prescriptions = await Prescription.findAll({
        where: { patientId: patient.id },
        include: [
          { model: Doctor, include: [{ model: User, attributes: ['name', 'email'] }] },
          { model: Appointment },
        ],
        order: [['createdAt', 'DESC']],
      });
    } else if (req.user.role === 'doctor') {
      const doctor = await Doctor.findOne({ where: { userId: req.user.id } });
      if (!doctor) return res.status(404).json({ success: false, message: 'Doctor not found' });

      prescriptions = await Prescription.findAll({
        where: { doctorId: doctor.id },
        include: [
          { model: Patient, include: [{ model: User, attributes: ['name', 'email'] }] },
          { model: Appointment },
        ],
        order: [['createdAt', 'DESC']],
      });
    } else {
      prescriptions = await Prescription.findAll({
        include: [
          { model: Patient, include: [{ model: User, attributes: ['name'] }] },
          { model: Doctor, include: [{ model: User, attributes: ['name'] }] },
          { model: Appointment },
        ],
        order: [['createdAt', 'DESC']],
      });
    }

    res.json({
      success: true,
      data: prescriptions,
    });
  } catch (error) {
    next(error);
  }
};
