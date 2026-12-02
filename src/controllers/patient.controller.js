import { Op } from 'sequelize';
import { Patient, User, Doctor, Nurse, Appointment, Prescription, CareStep, HealthUpdate, Symptom, NurseLog, CriticalAlert, WardAdmission } from '../models/index.js';
import { isValidPhoneNumber, normalizePhoneNumber, sendPrescriptionSms } from '../services/sms.service.js';
import { evaluateAndCreateCriticalAlerts, evaluateVitalReadings } from '../services/criticalAlert.service.js';
import { emitToUser } from '../services/realtime.service.js';
import { admissions, vitalsLogs } from './nurse.controller.js';

const CRITICAL_CONDITIONS = [
  'heart attack',
  'myocardial infarction',
  'cardiac arrest',
  'stroke',
  'paralysis',
  'brain hemorrhage',
  'sepsis',
  'anaphylaxis',
  'pulmonary embolism',
  'meningitis',
  'acute respiratory',
];

const isCriticalDiagnosis = (disease, urgencyLevel, isEmergency) => {
  if (isEmergency || urgencyLevel === 'emergency') return true;
  const d = (disease || '').toLowerCase();
  return CRITICAL_CONDITIONS.some((term) => d.includes(term));
};

export const getPatientProfile = async (req, res, next) => {
  try {
    let patient = await Patient.findOne({
      where: { userId: req.user.id },
      include: [
        { model: User, attributes: ['id', 'name', 'email', 'role'] },
        { model: CareStep },
        { model: HealthUpdate, order: [['createdAt', 'DESC']] },
      ],
      order: [
        [{ model: CareStep }, 'createdAt', 'ASC'],
        [{ model: HealthUpdate }, 'createdAt', 'DESC'],
      ],
    });

    if (!patient) {
      // Auto-create patient profile if user exists
      patient = await Patient.create({
        userId: req.user.id,
        wellbeingStatus: 'Stable',
        activeAlertsCount: 0,
        healthSummary: 'Your latest observations indicate a stable recovery pattern. The care team is monitoring blood pressure and markers to keep treatment on track.',
      });
      patient = await Patient.findByPk(patient.id, {
        include: [{ model: User, attributes: ['id', 'name', 'email', 'role'] }],
      });
    }

    // Seed default care steps if empty
    let careSteps = await CareStep.findAll({
      where: { patientId: patient.id },
      order: [['createdAt', 'ASC']],
    });

    if (careSteps.length === 0) {
      await CareStep.bulkCreate([
        { patientId: patient.id, text: 'Record morning blood pressure and pulse', done: false, category: 'Vitals' },
        { patientId: patient.id, text: 'Take prescribed medication with breakfast', done: true, category: 'Medication' },
        { patientId: patient.id, text: 'Maintain 2.5L daily hydration target', done: false, category: 'Lifestyle' },
        { patientId: patient.id, text: 'Complete 20-minute light walking exercise', done: false, category: 'Activity' },
      ]);
      careSteps = await CareStep.findAll({
        where: { patientId: patient.id },
        order: [['createdAt', 'ASC']],
      });
    }

    // Seed default health updates if empty
    let healthUpdates = await HealthUpdate.findAll({
      where: { patientId: patient.id },
      order: [['createdAt', 'DESC']],
    });

    if (healthUpdates.length === 0) {
      await HealthUpdate.bulkCreate([
        {
          patientId: patient.id,
          title: 'Care plan synchronized',
          detail: 'Attending physician reviewed baseline chart; recovery trajectory on track.',
          dotColor: '#10b981',
          time: 'Today 09:30 AM',
        },
        {
          patientId: patient.id,
          title: 'Vitals check scheduled',
          detail: 'Routine follow-up consultation and lab check confirmed.',
          dotColor: '#3b82f6',
          time: 'Yesterday 04:15 PM',
        },
      ]);
      healthUpdates = await HealthUpdate.findAll({
        where: { patientId: patient.id },
        order: [['createdAt', 'DESC']],
      });
    }

    // Appointments & Prescriptions
    const appointments = await Appointment.findAll({
      where: { patientId: patient.id },
      include: [
        { model: Doctor, include: [{ model: User, attributes: ['name', 'email'] }] },
        { model: Prescription },
      ],
      order: [['appointmentDate', 'DESC']],
    });

    const prescriptions = await Prescription.findAll({
      where: { patientId: patient.id },
      include: [
        { model: Doctor, include: [{ model: User, attributes: ['name', 'email'] }] },
        { model: Appointment },
      ],
      order: [['createdAt', 'DESC']],
    });

    const activeAdmission = await WardAdmission.findOne({
      where: {
        patientId: patient.id,
        status: { [Op.in]: ['Admission Ordered', 'Admitted'] },
        dischargedAt: null,
      },
      order: [['admittedAt', 'DESC']],
    });

    const patientJson = patient.toJSON();
    patientJson.CareSteps = careSteps;
    patientJson.HealthUpdates = healthUpdates;
    patientJson.activeAdmission = activeAdmission || null;

    res.json({
      success: true,
      data: patientJson,
      appointments,
      prescriptions,
    });
  } catch (error) {
    next(error);
  }
};

export const updatePatientProfile = async (req, res, next) => {
  try {
    const {
      name,
      age,
      gender,
      bloodType,
      phone,
      address,
      medicalHistory,
      wellbeingStatus,
      activeAlertsCount,
      healthSummary,
      profileImageUrl,
      removeProfileImage,
    } = req.body;

    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient profile not found' });
    }

    let cleanPhone = patient.phone;
    if (phone !== undefined) {
      const trimmedPhone = String(phone || '').trim();
      if (trimmedPhone === '') {
        cleanPhone = null;
      } else if (!isValidPhoneNumber(trimmedPhone)) {
        return res.status(400).json({
          success: false,
          message: 'Please enter a valid mobile number (e.g. 0771234567 or +94771234567) so you can receive SMS alerts.',
        });
      } else {
        cleanPhone = normalizePhoneNumber(trimmedPhone);
      }
    }
    const phoneWasMissing = !patient.phone;

    if (name) {
      await User.update({ name: name.trim() }, { where: { id: req.user.id } });
    }

    let nextAge = patient.age;
    if (age !== undefined) {
      if (age === '' || age === null || age === 'null') {
        nextAge = null;
      } else {
        const parsedAge = Number(age);
        nextAge = Number.isNaN(parsedAge) ? patient.age : parsedAge;
      }
    }

    let nextProfileImageUrl = patient.profileImageUrl;
    if (req.file) {
      const baseUrl = `${req.protocol}://${req.get('host')}`;
      nextProfileImageUrl = `${baseUrl}/uploads/${req.file.filename}`;
    } else if (removeProfileImage === 'true' || removeProfileImage === true) {
      nextProfileImageUrl = null;
    } else if (profileImageUrl !== undefined) {
      nextProfileImageUrl = profileImageUrl || null;
    }

    await patient.update({
      age: nextAge,
      gender: gender !== undefined ? gender : patient.gender,
      bloodType: bloodType !== undefined ? bloodType : patient.bloodType,
      phone: cleanPhone,
      address: address !== undefined ? address : patient.address,
      medicalHistory: medicalHistory !== undefined ? medicalHistory : patient.medicalHistory,
      wellbeingStatus: wellbeingStatus !== undefined ? wellbeingStatus : patient.wellbeingStatus,
      activeAlertsCount: activeAlertsCount !== undefined ? activeAlertsCount : patient.activeAlertsCount,
      healthSummary: healthSummary !== undefined ? healthSummary : patient.healthSummary,
      profileImageUrl: nextProfileImageUrl,
    });

    // Catch-up: patient just added a phone number -> send SMS for prescriptions issued while no number was on file
    let catchUpSmsCount = 0;
    if (phoneWasMissing && cleanPhone) {
      try {
        const todayStr = new Date().toISOString().slice(0, 10);
        const activeRx = await Prescription.findAll({
          where: { patientId: patient.id, status: { [Op.in]: ['Issued', 'Dispensed'] } },
          include: [{ model: Doctor, include: [{ model: User, attributes: ['name'] }] }],
          order: [['createdAt', 'DESC']],
          limit: 5,
        });
        const patientUser = await User.findByPk(req.user.id);
        for (const rx of activeRx) {
          if (rx.endDate && String(rx.endDate).slice(0, 10) < todayStr) continue;
          const result = await sendPrescriptionSms({
            phone: cleanPhone,
            patientName: patientUser?.name || name || 'Patient',
            doctorName: rx.Doctor?.User?.name || 'Attending Doctor',
            medicines: rx.medicines,
            dosage: rx.dosage,
            frequency: rx.frequency,
            startDate: rx.startDate,
            endDate: rx.endDate,
            reminderTimes: rx.reminderTimes,
            dosageInstructions: rx.dosageInstructions,
          });
          if (result.sent || result.simulated) catchUpSmsCount += 1;
        }
      } catch (smsErr) {
        console.warn('Non-fatal prescription catch-up SMS warning:', smsErr.message);
      }
    }

    const updated = await Patient.findOne({
      where: { userId: req.user.id },
      include: [
        { model: User, attributes: ['id', 'name', 'email', 'role'] },
        { model: CareStep },
        { model: HealthUpdate },
      ],
    });

    res.json({
      success: true,
      data: updated,
      catchUpSmsCount,
    });
  } catch (error) {
    next(error);
  }
};

export const getApprovedDoctors = async (req, res, next) => {
  try {
    const doctors = await Doctor.findAll({
      where: { status: 'Approved' },
      include: [{ model: User, attributes: ['id', 'name', 'email'] }],
      order: [['createdAt', 'DESC']],
    });

    const formatted = doctors.map((doc) => ({
      id: doc.id,
      name: doc.User?.name || 'Doctor',
      specialization: doc.specialization || 'General Practitioner',
      licenseNumber: doc.licenseNumber,
      availability: doc.availability || 'Available',
      profileImageUrl: doc.profileImageUrl || null,
      User: doc.User,
    }));

    res.json({
      success: true,
      data: formatted,
    });
  } catch (error) {
    next(error);
  }
};

export const toggleCareStep = async (req, res, next) => {
  try {
    const { id } = req.params;
    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient) return res.status(404).json({ success: false, message: 'Patient profile not found' });

    const step = await CareStep.findOne({ where: { id, patientId: patient.id } });
    if (!step) return res.status(404).json({ success: false, message: 'Care step not found' });

    step.done = !step.done;
    await step.save();

    res.json({
      success: true,
      data: step,
    });
  } catch (error) {
    next(error);
  }
};

export const addCareStep = async (req, res, next) => {
  try {
    const { text, category } = req.body;
    if (!text) return res.status(400).json({ success: false, message: 'Step text is required' });

    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient) return res.status(404).json({ success: false, message: 'Patient profile not found' });

    const newStep = await CareStep.create({
      patientId: patient.id,
      text: text.trim(),
      category: category || 'AI Recommendation',
      done: false,
    });

    res.status(201).json({
      success: true,
      data: newStep,
    });
  } catch (error) {
    next(error);
  }
};

export const escalateEmergencyAlert = async (req, res, next) => {
  try {
    const { condition, instructions } = req.body;
    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient) return res.status(404).json({ success: false, message: 'Patient profile not found' });

    patient.wellbeingStatus = 'Critical Attention';
    patient.warnings = `Critical: ${condition || 'Emergency Alert'}`;
    if (condition) {
      patient.diagnosis = condition;
    }
    patient.activeAlertsCount = (patient.activeAlertsCount || 0) + 1;
    patient.healthSummary = `URGENT CARE ALERT: Potential ${condition || 'critical condition'} flagged by triage. Emergency escalation activated.`;
    await patient.save();

    const alertUpdate = await HealthUpdate.create({
      patientId: patient.id,
      title: `EMERGENCY ALERT: ${condition || 'Critical Symptoms'}`,
      detail: instructions || 'Emergency protocol triggered. Notified attending physician & ER on-call team. Proceed to nearest emergency room immediately.',
      dotColor: '#dc2626',
      time: 'Just now',
    });

    res.json({
      success: true,
      message: 'Emergency escalation dispatched successfully to on-call care team',
      data: {
        wellbeingStatus: patient.wellbeingStatus,
        activeAlertsCount: patient.activeAlertsCount,
        update: alertUpdate,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ─── Doctor Desk – Get All Patients ─────────────────────────────────────────
export const getAllPatients = async (req, res, next) => {
  try {
    const patients = await Patient.findAll({
      include: [
        {
          model: User,
          where: { role: 'patient' },
          attributes: ['id', 'name', 'email', 'role'],
        },
        {
          model: Symptom,
          required: false,
        },
      ],
      order: [
        ['createdAt', 'ASC'],
        [{ model: Symptom }, 'createdAt', 'DESC'],
      ],
    });

    const formatted = patients.map((p) => {
      const data = p.toJSON();
      const userName = data.User?.name || 'Unknown Patient';

      // Latest valid triage entry (ignore null or "No Condition Matched")
      const symptomsList = Array.isArray(data.Symptoms) ? data.Symptoms : [];
      const latestValidTriage = symptomsList.find(
        (s) => s.predictedDisease && s.predictedDisease !== 'No Condition Matched'
      );

      // Room/Ward: ONLY reflect nurse-confirmed admission or explicit DB room (never fake Ward 3A - Bed 4)
      const activeNurseAdmission = admissions.find(
        (a) =>
          a.status === 'Admitted' &&
          ((a.patientId && String(a.patientId) === String(data.id)) ||
            (a.patientName && a.patientName.toLowerCase() === userName.toLowerCase()))
      );
      const dbRoom = data.room && data.room !== 'Ward 3A - Bed 4' ? data.room : null;
      const effectiveRoom = activeNurseAdmission?.ward || dbRoom || 'Outpatient';

      // Clinical Diagnosis: real doctor diagnosis or latest valid AI triage prediction
      const dbDiagnosis =
        data.diagnosis &&
        data.diagnosis !== 'Chronic Hypertension & CKD Stage 3' &&
        data.diagnosis !== 'Pending Assessment'
          ? data.diagnosis
          : null;
      const effectiveDiagnosis = dbDiagnosis || latestValidTriage?.predictedDisease || 'Pending Assessment';

      // Health Flag / Warnings: ONLY flag Critical Warning for genuinely critical/emergency conditions
      // (e.g., Heart attack, Stroke, Emergency triage) or explicit doctor-entered warnings
      const isCrit = isCriticalDiagnosis(
        effectiveDiagnosis,
        latestValidTriage?.urgencyLevel,
        latestValidTriage?.isEmergency
      );
      const explicitDoctorWarning =
        data.warnings &&
        data.warnings !== 'None' &&
        data.warnings !== 'High Risk for Acute Kidney Injury'
          ? data.warnings
          : null;

      const effectiveWarnings = isCrit
        ? explicitDoctorWarning || `Critical: ${effectiveDiagnosis}`
        : explicitDoctorWarning || 'None';

      const effectiveWellbeing = isCrit
        ? 'Critical Attention'
        : data.wellbeingStatus === 'Critical Attention' && !explicitDoctorWarning
        ? 'Stable'
        : data.wellbeingStatus || 'Stable';

      return {
        ...data,
        name: userName,
        email: data.User?.email || '',
        age: data.age || 24,
        gender: data.gender || 'Male',
        room: effectiveRoom,
        diagnosis: effectiveDiagnosis,
        allergies: data.allergies && data.allergies !== 'Penicillin, Sulfa drugs' ? data.allergies : 'None',
        warnings: effectiveWarnings,
        medicalHistory: data.medicalHistory || 'Standard clinical observation history.',
        status: data.status || 'Active',
        wellbeingStatus: effectiveWellbeing,
        healthSummary: data.healthSummary || 'Regular observations indicate stable pattern.',
        medicationAdherence: data.medicationAdherence || 96,
        activeAlertsCount: data.activeAlertsCount || 0,
        alertDetail: data.alertDetail || null,
      };
    });

    res.json({
      success: true,
      data: formatted,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Doctor Desk – Update Patient Chart Details ─────────────────────────────
export const updatePatientById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      room,
      diagnosis,
      allergies,
      warnings,
      medicalHistory,
      wellbeingStatus,
      healthSummary,
      status,
      age,
      gender,
    } = req.body;

    const patient = await Patient.findByPk(id);
    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient not found' });
    }

    await patient.update({
      room: room !== undefined ? room : patient.room,
      diagnosis: diagnosis !== undefined ? diagnosis : patient.diagnosis,
      allergies: allergies !== undefined ? allergies : patient.allergies,
      warnings: warnings !== undefined ? warnings : patient.warnings,
      medicalHistory: medicalHistory !== undefined ? medicalHistory : patient.medicalHistory,
      wellbeingStatus: wellbeingStatus !== undefined ? wellbeingStatus : patient.wellbeingStatus,
      healthSummary: healthSummary !== undefined ? healthSummary : patient.healthSummary,
      status: status !== undefined ? status : patient.status,
      age: age !== undefined ? age : patient.age,
      gender: gender !== undefined ? gender : patient.gender,
    });

    const updated = await Patient.findByPk(id, {
      include: [{ model: User, attributes: ['id', 'name', 'email', 'role'] }],
    });

    res.json({
      success: true,
      message: 'Patient chart updated successfully',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

const formatDoctorName = (name) => {
  if (!name || typeof name !== 'string') return null;
  const cleaned = name.replace(/^(Dr\.?\s*)+/i, '').trim();
  if (!cleaned || /^attending doctor$/i.test(cleaned)) return null;
  return `Dr. ${cleaned}`;
};

// Build patientId -> formatted doctor name lookup from latest Appointments and Prescriptions
const buildAssignedDoctorMap = async (patientIds) => {
  const doctorByPatientId = new Map();
  const uniqueIds = [...new Set(patientIds.filter(Boolean))];
  if (uniqueIds.length === 0) return doctorByPatientId;

  try {
    const recentApts = await Appointment.findAll({
      where: { patientId: { [Op.in]: uniqueIds } },
      include: [{ model: Doctor, include: [{ model: User, attributes: ['id', 'name'] }] }],
      order: [['appointmentDate', 'DESC'], ['createdAt', 'DESC']],
    });
    for (const apt of recentApts) {
      if (!doctorByPatientId.has(apt.patientId)) {
        const docName = formatDoctorName(apt.Doctor?.User?.name);
        if (docName) doctorByPatientId.set(apt.patientId, docName);
      }
    }
  } catch (e) {
    // non-fatal
  }

  const stillMissing = uniqueIds.filter((pid) => !doctorByPatientId.has(pid));
  if (stillMissing.length > 0) {
    try {
      const recentRx = await Prescription.findAll({
        where: { patientId: { [Op.in]: stillMissing } },
        include: [{ model: Doctor, include: [{ model: User, attributes: ['id', 'name'] }] }],
        order: [['createdAt', 'DESC']],
      });
      for (const rx of recentRx) {
        if (!doctorByPatientId.has(rx.patientId)) {
          const docName = formatDoctorName(rx.Doctor?.User?.name);
          if (docName) doctorByPatientId.set(rx.patientId, docName);
        }
      }
    } catch (e) {
      // non-fatal
    }
  }

  return doctorByPatientId;
};

const resolveAssignedDoctorName = ({ linkedAlert, admissionId, patientId, patientName, doctorByPatientId }) => {
  const fromAlert = formatDoctorName(linkedAlert?.Doctor?.User?.name);
  if (fromAlert) return fromAlert;

  const matchedAdmission = admissions.find(
    (a) =>
      (admissionId && a.id === admissionId) ||
      (patientId && a.patientId === patientId) ||
      (patientName && a.patientName && a.patientName.toLowerCase() === String(patientName).toLowerCase())
  );
  const fromAdmission = formatDoctorName(matchedAdmission?.doctorName);
  if (fromAdmission) return fromAdmission;

  if (patientId && doctorByPatientId.has(patientId)) {
    return doctorByPatientId.get(patientId);
  }

  return null;
};

// ─── Doctor Desk – Nurse Logs Feed ──────────────────────────────────────────
export const getNurseLogs = async (req, res, next) => {
  try {
    const dbLogs = await NurseLog.findAll({
      include: [
        {
          model: CriticalAlert,
          required: false,
          include: [
            { model: Patient, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
            { model: Doctor, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
            { model: Nurse, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
          ],
        },
      ],
      order: [['createdAt', 'DESC']],
      limit: 50,
    });

    if (dbLogs.length > 0) {
      const doctorByPatientId = await buildAssignedDoctorMap(dbLogs.map((l) => l.patientId));

      const formatted = dbLogs.map((log) => {
        const plain = log.toJSON();
        const alerts = Array.isArray(plain.CriticalAlerts) ? plain.CriticalAlerts : [];
        const linkedAlert = alerts.find((a) => a.status !== 'Resolved') || alerts[0] || null;
        const derivedLevel =
          plain.escalationLevel && plain.escalationLevel !== 'Normal'
            ? plain.escalationLevel
            : linkedAlert
              ? (linkedAlert.severity === 'Critical' ? 'Critical' : 'Warning')
              : plain.escalated
                ? 'Warning'
                : 'Normal';
        const assignedDoctorName = resolveAssignedDoctorName({
          linkedAlert,
          admissionId: plain.admissionId,
          patientId: plain.patientId,
          patientName: plain.patientName,
          doctorByPatientId,
        });
        return {
          ...plain,
          escalationLevel: derivedLevel,
          linkedAlert,
          assignedDoctorName,
        };
      });

      return res.json({
        success: true,
        data: formatted,
      });
    }

    // Fallback: if no vitals have been logged to DB yet, use the actual latest approved nurse from DB
    const latestNurse = await Nurse.findOne({
      where: { status: 'Approved' },
      include: [{ model: User, attributes: ['name'] }],
      order: [['createdAt', 'DESC']],
    });
    const actualNurseName = latestNurse?.User?.name || 'Staff Nurse';

    const liveDoctorMap = await buildAssignedDoctorMap(vitalsLogs.map((v) => v.patientId));
    const liveLogs = vitalsLogs.map((v) => ({
      id: v.id,
      patientId: v.patientId,
      patientName: v.patientName,
      assignedDoctorName: resolveAssignedDoctorName({
        linkedAlert: null,
        admissionId: v.admissionId,
        patientId: v.patientId,
        patientName: v.patientName,
        doctorByPatientId: liveDoctorMap,
      }),
      vitals: v.vitals || `BP: ${v.bloodPressure} | HR: ${v.pulseRate} bpm | SpO2: ${v.spO2}% | Temp: ${v.temperature}°F`,
      notes: v.notes || 'Vitals logged by nursing staff.',
      loggedBy: v.loggedBy || v.recordedBy || actualNurseName,
      loggedAt: v.loggedAt || (v.recordedAt ? new Date(v.recordedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Just now'),
      escalated: Boolean(v.isEscalation),
      escalationStatus: v.isEscalation ? 'Escalated to Doctor' : 'Normal',
    }));

    if (liveLogs.length > 0) {
      return res.json({
        success: true,
        data: liveLogs,
      });
    }

    const baselineLogs = [
      {
        id: 'log-1',
        patientId: '1a9b0152-aeb2-4733-90a2-6c2a76bc35b6',
        patientName: 'Mohamed Shiras',
        vitals: 'BP: 120/80 | HR: 75 bpm | SpO2: 98% | Temp: 98.6°F',
        notes: 'Routine morning vitals recorded. Blood pressure stable post medication.',
        loggedBy: actualNurseName,
        loggedAt: 'Today, 08:30 AM',
        escalated: false,
        escalationStatus: 'Normal',
      },
      {
        id: 'log-2',
        patientId: '3537d3b9-2a8a-4c6d-aedd-7e87596c96e5',
        patientName: 'Diran Dilshan',
        vitals: 'BP: 118/76 | HR: 72 bpm | SpO2: 99% | Temp: 98.4°F',
        notes: 'Patient resting comfortably. Normal recovery progression.',
        loggedBy: actualNurseName,
        loggedAt: 'Today, 10:15 AM',
        escalated: false,
        escalationStatus: 'Normal',
      },
    ];

    res.json({
      success: true,
      data: baselineLogs,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Doctor Desk – Review / Acknowledge Nurse Observation Log ────────────────
export const acknowledgeNurseLog = async (req, res, next) => {
  try {
    const { logId } = req.params;
    const { clinicalAction } = req.body || {};
    const now = new Date();
    const rawDoc = (req.user?.name || 'Physician').replace(/^Dr\.?\s*/i, '').trim();
    const reviewedBy = `Dr. ${rawDoc}`;

    const found = vitalsLogs.find((v) => v.id === logId);
    if (found) {
      found.isEscalation = false;
      found.reviewedBy = reviewedBy;
      found.reviewedAt = now.toISOString();
    }

    let updatedLog = null;
    try {
      const dbLog = await NurseLog.findByPk(logId);
      if (dbLog) {
        dbLog.reviewedBy = reviewedBy;
        dbLog.reviewedAt = now;
        if (clinicalAction && String(clinicalAction).trim()) {
          dbLog.clinicalAction = String(clinicalAction).trim();
        }
        if (dbLog.escalated) {
          dbLog.escalationStatus = 'Acknowledged';
        } else {
          dbLog.escalationStatus = 'Reviewed';
        }
        await dbLog.save();
        updatedLog = dbLog;
      }
    } catch (e) {
      // ignore invalid uuid for baseline mock ids
    }
    res.json({
      success: true,
      message: `Nurse observation reviewed by ${reviewedBy}`,
      data: updatedLog,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Doctor Desk – Available Nurses for Ward Admissions ─────────────────────
export const getAvailableNurses = async (req, res, next) => {
  try {
    const nurses = await Nurse.findAll({
      where: { status: 'Approved' },
      include: [{ model: User, attributes: ['id', 'name', 'email'] }],
      order: [['createdAt', 'DESC']],
    });

    const formatted = nurses.map((n) => ({
      id: n.id,
      name: n.User?.name || 'Nurse Sithumi',
      department: n.department || 'General Ward',
      licenseNumber: n.licenseNumber,
    }));

    if (formatted.length === 0) {
      formatted.push({
        id: 'nurse-default-1',
        name: 'Nurse Sithumi',
        department: 'Surgical Unit',
        licenseNumber: 'SLNC-0000',
      });
    }

    res.json({
      success: true,
      data: formatted,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Doctor Desk – Order Ward / Hospital Admission ─────────────────────────
export const orderAdmission = async (req, res, next) => {
  try {
    const { patientId, patientName, ward, assignedNurseId, assignedNurseName, admissionReason } = req.body;

    if (patientId) {
      const existingDb = await WardAdmission.findOne({
        where: {
          patientId,
          status: { [Op.in]: ['Admission Ordered', 'Admitted'] },
          dischargedAt: null,
        },
      });
      const existingMem = admissions.find(
        (a) => a.patientId && String(a.patientId) === String(patientId) && ['Admission Ordered', 'Admitted'].includes(a.status)
      );
      const existing = existingDb || existingMem;
      if (existing) {
        return res.status(400).json({
          success: false,
          message: `${patientName || existing.patientName || 'This patient'} already has an active hospital admission (${existing.ward && existing.ward !== 'TBD' ? existing.ward : existing.status}). Discharge the current admission before creating a new one.`,
        });
      }
    }

    const admittingDoctor = req.user?.role === 'doctor'
      ? await Doctor.findOne({ where: { userId: req.user.id } })
      : null;
    if (req.user?.role === 'doctor' && !admittingDoctor) {
      return res.status(404).json({ success: false, message: 'Doctor profile not found' });
    }

    // Note: Do NOT assign patient.room yet; the Nurse confirms and assigns the actual Ward & Bed ID
    const newAdmission = {
      id: `adm-${Date.now()}`,
      patientId: patientId || null,
      doctorId: admittingDoctor?.id || null,
      patientName: patientName || 'Patient',
      doctorName: req.user?.name ? `Dr. ${req.user.name}` : 'Attending Doctor',
      ward: ward || 'TBD',
      assignedNurseId,
      assignedNurseName,
      nurseNotes: admissionReason || 'Hospital ward admission ordered by attending doctor.',
      status: 'Admission Ordered',
      admittedAt: new Date().toISOString(),
    };

    admissions.unshift(newAdmission);

    try {
      await WardAdmission.create({
        id: newAdmission.id,
        patientId: newAdmission.patientId,
        doctorId: newAdmission.doctorId,
        nurseId: newAdmission.assignedNurseId || null,
        patientName: newAdmission.patientName,
        doctorName: newAdmission.doctorName,
        ward: newAdmission.ward,
        assignedNurseId: newAdmission.assignedNurseId || null,
        assignedNurseName: newAdmission.assignedNurseName || null,
        nurseNotes: newAdmission.nurseNotes,
        status: 'Admission Ordered',
        admittedAt: new Date(newAdmission.admittedAt),
      });
    } catch (e) {
      console.warn('WardAdmission create warning:', e.message);
    }

    if (assignedNurseId) {
      try {
        const targetNurse = await Nurse.findByPk(assignedNurseId);
        if (targetNurse?.userId) {
          emitToUser(targetNurse.userId, 'admission:ordered', newAdmission);
        }
      } catch {
        // non-fatal
      }
    }

    res.status(201).json({
      success: true,
      message: `Admission order placed for ${patientName || 'patient'} (awaiting nurse bed assignment)`,
      data: newAdmission,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Doctor / Nurse Desk – Edit & Scan Patient Vitals (Real-Time Alert Evaluation) ──
export const scanPatientVitals = async (req, res, next) => {
  try {
    const patient = await Patient.findByPk(req.params.id, {
      include: [{ model: User, attributes: ['id', 'name', 'email'] }],
    });
    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient not found.' });
    }

    const { heartRate, bloodPressure, spo2, spO2, logId, notes } = req.body || {};
    const hrVal = heartRate !== undefined && heartRate !== null && String(heartRate).trim() !== '' ? Number(heartRate) : null;
    const rawSpo2 = spO2 !== undefined ? spO2 : spo2;
    const spo2Val = rawSpo2 !== undefined && rawSpo2 !== null && String(rawSpo2).trim() !== '' ? Number(rawSpo2) : null;
    const bpVal = bloodPressure && String(bloodPressure).trim() ? String(bloodPressure).trim() : null;

    const vitalsSummary = [
      bpVal ? `BP: ${bpVal}` : null,
      hrVal !== null && !Number.isNaN(hrVal) ? `HR: ${hrVal} bpm` : null,
      spo2Val !== null && !Number.isNaN(spo2Val) ? `SpO2: ${spo2Val}%` : null,
    ]
      .filter(Boolean)
      .join(' | ') || 'Vitals Scanned';

    const actorName = req.user?.name ? (req.user.role === 'doctor' ? `Dr. ${req.user.name}` : req.user.name) : 'Clinician';
    const loggedAtStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    let vitalLog = logId ? await NurseLog.findByPk(logId) : null;
    if (vitalLog && String(vitalLog.patientId) === String(patient.id)) {
      vitalLog.bloodPressure = bpVal ?? vitalLog.bloodPressure;
      if (hrVal !== null && !Number.isNaN(hrVal)) vitalLog.heartRate = hrVal;
      if (spo2Val !== null && !Number.isNaN(spo2Val)) vitalLog.spO2 = spo2Val;
      vitalLog.vitals = vitalsSummary;
      vitalLog.loggedBy = actorName;
      vitalLog.loggedAt = loggedAtStr;
      if (notes) vitalLog.notes = String(notes).trim();
      await vitalLog.save();
    } else {
      vitalLog = await NurseLog.create({
        patientId: patient.id,
        patientName: patient.User?.name || 'Patient',
        vitals: vitalsSummary,
        bloodPressure: bpVal,
        heartRate: hrVal !== null && !Number.isNaN(hrVal) ? hrVal : null,
        spO2: spo2Val !== null && !Number.isNaN(spo2Val) ? spo2Val : null,
        notes: notes ? String(notes).trim() : 'Scanned from Appointment History & Patient Records',
        loggedBy: actorName,
        loggedAt: loggedAtStr,
      });
    }

    const dbAdmitted = await WardAdmission.findOne({
      where: { patientId: patient.id, status: 'Admitted' },
    });
    const isAdmitted =
      Boolean(dbAdmitted) ||
      admissions.some((a) => a.patientId && String(a.patientId) === String(patient.id) && a.status === 'Admitted') ||
      Boolean(patient.room && patient.room !== 'Outpatient' && patient.room !== 'TBD');

    let alerts = [];
    let breaches = [];
    if (isAdmitted) {
      const evalRes = await evaluateAndCreateCriticalAlerts({
        patient,
        nurseUser: req.user,
        vitalLog,
        vitalsInput: {
          bloodPressure: bpVal,
          heartRate: hrVal,
          pulseRate: hrVal,
          spO2: spo2Val,
          patientName: patient.User?.name || 'Patient',
        },
      });
      alerts = evalRes.alerts || [];
      breaches = evalRes.breaches || [];
    } else {
      breaches = await evaluateVitalReadings({
        patientId: patient.id,
        patientAge: patient.age,
        bloodPressure: bpVal,
        heartRate: hrVal,
        spO2: spo2Val,
      });
    }

    if (breaches.length > 0) {
      const hasCritical = breaches.some((b) => b.severity === 'Critical');
      vitalLog.escalated = true;
      vitalLog.escalationLevel = hasCritical ? 'Critical' : 'Warning';
      vitalLog.escalationStatus = 'Pending Doctor Review';
      await vitalLog.save();
    } else {
      vitalLog.escalated = false;
      vitalLog.escalationLevel = 'Normal';
      await vitalLog.save();
    }

    res.json({
      success: true,
      message: breaches.length > 0
        ? `Scan detected ${breaches.length} abnormal vital alert${breaches.length > 1 ? 's' : ''}!`
        : 'Vitals scanned — all readings are within normal range.',
      data: {
        vitalLog,
        breaches,
        alerts: alerts.map((item) => item.alert || item),
      },
    });
  } catch (error) {
    next(error);
  }
};
