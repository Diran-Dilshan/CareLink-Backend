import { Op } from 'sequelize';
import { User, Patient, Doctor, Nurse, Appointment, NurseLog, WardAdmission } from '../models/index.js';
import sequelize from '../config/database.js';
import { DataTypes } from 'sequelize';
import { evaluateAndCreateCriticalAlerts } from '../services/criticalAlert.service.js';
import { getIo } from '../services/realtime.service.js';

// ─── In-memory vitals log (persists while server runs) ─────────────────────────
// In a production system this would be a database table (VitalLogs)
export const vitalsLogs = [];

// ─── In-memory admissions store shared with admin & doctor ─────────────────────
// Seeded with Figure 13 (CareLink Nurse Dashboard) from the report
export const admissions = [];

const syncAdmissionsFromDb = async () => {
  try {
    const dbRows = await WardAdmission.findAll({ order: [['createdAt', 'DESC']] });
    if (dbRows.length > 0) {
      admissions.length = 0;
      dbRows.forEach((row) => {
        const plain = row.toJSON();
        admissions.push({
          ...plain,
          admittedAt: plain.admittedAt ? new Date(plain.admittedAt).toISOString() : plain.createdAt,
          dischargedAt: plain.dischargedAt ? new Date(plain.dischargedAt).toISOString() : null,
        });
      });
    }
  } catch (err) {
    console.warn('WardAdmission DB sync warning:', err.message);
  }
};

// ─── Nurse Dashboard – GET Admissions & Nurse Profile ───────────────────────────
export const getNurseAdmissions = async (req, res, next) => {
  try {
    await syncAdmissionsFromDb();
    // Load the nurse's own profile from DB
    const nurse = await Nurse.findOne({
      where: { userId: req.user.id },
    });

    const nurseProfile = nurse
      ? {
        name: req.user.name || 'Nurse Sithumi',
        department: nurse.department || 'Surgical Unit',
        licenseNumber: nurse.licenseNumber || 'SLNC-0000',
        status: nurse.status || 'Approved',
      }
      : {
        name: req.user.name || 'Nurse Sithumi',
        department: 'Surgical Unit',
        licenseNumber: 'SLNC-0000',
        status: 'Approved',
      };

    // Only real doctor-ordered WardAdmissions are shown in Ward Admissions
    // (Scheduled outpatient / AI Triage appointments must NOT auto-create ward admissions).
    for (let i = admissions.length - 1; i >= 0; i--) {
      if (String(admissions[i]?.id || '').startsWith('appt-')) {
        admissions.splice(i, 1);
      }
    }

    // Build live occupied bed map from both active admissions and persisted Patient.room values
    const occupiedBedsMap = new Map();
    const parseBedEntry = (wardStr, patientName) => {
      if (!wardStr || typeof wardStr !== 'string') return;
      const match = wardStr.trim().match(/^(Ward\s+[A-D])\s*-\s*Bed\s*0*(\d+)$/i);
      if (match) {
        const wardLabel = match[1].replace(/\s+/g, ' ').replace(/^ward/i, 'Ward').replace(/([a-d])$/i, (c) => c.toUpperCase());
        const bedNum = String(parseInt(match[2], 10)).padStart(2, '0');
        const key = `${wardLabel} - Bed ${bedNum}`;
        occupiedBedsMap.set(key.toLowerCase(), {
          key,
          ward: wardLabel,
          bedNumber: bedNum,
          patientName: patientName || 'Admitted Patient',
        });
      }
    };

    admissions.forEach((a) => {
      if (a.status === 'Admitted') {
        parseBedEntry(a.ward, a.patientName);
      }
    });

    try {
      const admittedPatients = await Patient.findAll({
        include: [{ model: User, attributes: ['name'] }],
      });
      admittedPatients.forEach((p) => {
        if (p.room && p.room !== 'Outpatient' && p.room !== 'Unassigned') {
          parseBedEntry(p.room, p.User?.name || 'Admitted Patient');
        }
      });
    } catch (err) {
      // non-fatal
    }

    res.json({
      success: true,
      data: admissions,
      nurseProfile,
      occupiedBeds: Array.from(occupiedBedsMap.values()),
    });
  } catch (error) {
    next(error);
  }
};

// ─── Confirm Ward Bed Assignment ─────────────────────────────────────────────
export const confirmAdmission = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { ward, nurseNotes, bedNumber } = req.body;
    const confirmingNurse = req.user?.role === 'nurse'
      ? await Nurse.findOne({ where: { userId: req.user.id } })
      : null;

    if (!ward || !String(ward).trim()) {
      return res.status(400).json({
        success: false,
        message: 'Please select an available ward and bed before confirming admission.',
      });
    }

    const normalizedWard = String(ward).trim().toLowerCase();

    // Prevent double-booking a bed already occupied by another currently admitted patient
    const conflictingAdmission = admissions.find(
      (a) =>
        a.id !== id &&
        a.status === 'Admitted' &&
        a.ward &&
        String(a.ward).trim().toLowerCase() === normalizedWard
    );
    if (conflictingAdmission) {
      return res.status(409).json({
        success: false,
        message: `${ward} is already assigned to ${conflictingAdmission.patientName}. Please select an available green bed.`,
      });
    }

    let admission = admissions.find((a) => a.id === id);

    // Check DB Patients.room as well to protect against double-booking after server restart
    try {
      const allPatients = await Patient.findAll({
        include: [{ model: User, attributes: ['name'] }],
      });
      const currentPatientId = admission?.patientId || null;
      const conflictingPatient = allPatients.find(
        (p) =>
          p.id !== currentPatientId &&
          p.room &&
          String(p.room).trim().toLowerCase() === normalizedWard
      );
      if (conflictingPatient) {
        return res.status(409).json({
          success: false,
          message: `${ward} is already assigned to ${conflictingPatient.User?.name || 'another patient'}. Please select an available green bed.`,
        });
      }
    } catch (e) {
      // non-fatal
    }

    // If not in memory yet (e.g. server restarted while modal was open on an appointment-backed order)
    if (!admission && id.startsWith('appt-')) {
      const rawApptId = id.replace(/^appt-/, '');
      try {
        const appt = await Appointment.findByPk(rawApptId, {
          include: [
            { model: Patient, include: [{ model: User, attributes: ['name', 'email'] }] },
            { model: Doctor, include: [{ model: User, attributes: ['name', 'email'] }] },
          ],
        });
        if (appt) {
          admission = {
            id,
            patientName: appt.Patient?.User?.name || 'Patient',
            patientId: appt.patientId,
            doctorId: appt.doctorId,
            doctorName: appt.Doctor?.User?.name ? `Dr. ${appt.Doctor.User.name}` : 'Attending Doctor',
            ward: ward || 'Ward 4B',
            status: 'Admitted',
            admittedAt: appt.appointmentDate,
            nurseNotes: nurseNotes || appt.notes || '',
            timeSlot: appt.timeSlot || '',
            bedNumber: bedNumber || null,
          };
          admissions.push(admission);
        }
      } catch (e) {
        // fallback below
      }
    }

    if (!admission) {
      admission = {
        id,
        patientName: 'Admitted Patient',
        patientId: null,
        doctorName: 'Attending Doctor',
        ward: ward || 'Ward 4B',
        status: 'Admitted',
        admittedAt: new Date().toISOString(),
        nurseNotes: nurseNotes || '',
        bedNumber: bedNumber || null,
      };
      admissions.push(admission);
    }

    if (admission.patientId) {
      const otherDbAdmitted = await WardAdmission.findOne({
        where: {
          patientId: admission.patientId,
          id: { [Op.ne]: admission.id },
          status: 'Admitted',
          dischargedAt: null,
        },
      });
      const otherMemAdmitted = admissions.find(
        (a) =>
          a.id !== admission.id &&
          a.patientId &&
          String(a.patientId) === String(admission.patientId) &&
          a.status === 'Admitted'
      );
      const otherActive = otherDbAdmitted || otherMemAdmitted;
      if (otherActive) {
        return res.status(400).json({
          success: false,
          message: `${admission.patientName || 'This patient'} is already admitted in ${otherActive.ward || 'another ward'}. Discharge the existing admission first.`,
        });
      }
    }

    admission.ward = ward || admission.ward;
    admission.nurseNotes = nurseNotes || admission.nurseNotes;
    admission.bedNumber = bedNumber || admission.bedNumber;
    admission.assignedNurseId = admission.assignedNurseId || admission.nurseId || confirmingNurse?.id || null;
    admission.nurseId = admission.nurseId || admission.assignedNurseId;
    admission.assignedNurseName = admission.assignedNurseName || (confirmingNurse ? req.user.name : null);
    admission.status = 'Admitted';
    admission.confirmedAt = new Date().toISOString();
    admission.confirmedBy = req.user.name;

    try {
      await WardAdmission.upsert({
        id: admission.id,
        patientId: admission.patientId || null,
        doctorId: admission.doctorId || null,
        nurseId: admission.nurseId || admission.assignedNurseId || null,
        patientName: admission.patientName || 'Admitted Patient',
        doctorName: admission.doctorName || 'Attending Doctor',
        ward: admission.ward,
        assignedNurseId: admission.assignedNurseId || null,
        assignedNurseName: admission.assignedNurseName || null,
        nurseNotes: admission.nurseNotes || '',
        status: 'Admitted',
        admittedAt: admission.admittedAt ? new Date(admission.admittedAt) : new Date(),
        dischargedAt: null,
      });
    } catch (e) {
      console.warn('WardAdmission upsert warning:', e.message);
    }

    // Persist confirmed ward/room to the Patient record in DB if patientId is linked
    if (admission.patientId && admission.ward) {
      try {
        await Patient.update(
          { room: admission.ward, status: 'Active' },
          { where: { id: admission.patientId } }
        );
      } catch (e) {
        // non-fatal
      }
    }

    res.json({
      success: true,
      message: 'Patient bed admission confirmed successfully!',
      data: admission,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Patient Discharge ────────────────────────────────────────────────────────
export const dischargePatient = async (req, res, next) => {
  try {
    const { id } = req.params;

    let admission = admissions.find((a) => a.id === id);

    // If the in-memory row was created from appointment ID, find it via appt lookup
    if (!admission && id.startsWith('appt-')) {
      const rawApptId = id.replace(/^appt-/, '');
      try {
        const appt = await Appointment.findByPk(rawApptId, {
          include: [
            { model: Patient, include: [{ model: User, attributes: ['name', 'email'] }] },
            { model: Doctor, include: [{ model: User, attributes: ['name', 'email'] }] },
          ],
        });
        if (appt) {
          admission = {
            id,
            patientName: appt.Patient?.User?.name || 'Patient',
            patientId: appt.patientId,
            doctorName: appt.Doctor?.User?.name ? `Dr. ${appt.Doctor.User.name}` : 'Attending Doctor',
            ward: 'Discharged',
            status: 'Discharged',
            admittedAt: appt.appointmentDate,
            nurseNotes: appt.notes || '',
          };
          admissions.push(admission);
        }
      } catch (e) {
        // ignore
      }
    }

    if (!admission) {
      return res.status(404).json({ success: false, message: 'Admission record not found' });
    }

    // Capture the bed name BEFORE clearing it (for the success message)
    const freedBed = admission.ward && admission.ward !== 'TBD' && admission.ward !== 'Discharged'
      ? admission.ward
      : null;

    // ── CRITICAL: clear the ward so buildOccupiedBedsList() stops counting this bed ──
    admission.status = 'Discharged';
    admission.ward = 'Discharged';
    admission.bedNumber = null;
    admission.dischargedAt = new Date().toISOString();
    admission.dischargedBy = req.user.name;

    // Clear any duplicate in-memory rows for the same patient (e.g. from reconciliation after restart)
    if (admission.patientId) {
      admissions.forEach((a) => {
        if (a.id !== admission.id && a.patientId === admission.patientId && a.status !== 'Discharged') {
          a.status = 'Discharged';
          a.ward = 'Discharged';
          a.bedNumber = null;
        }
      });
    }

    try {
      await WardAdmission.update(
        { status: 'Discharged', ward: 'Discharged', dischargedAt: new Date() },
        {
          where: admission.patientId
            ? { [Op.or]: [{ id: admission.id }, { patientId: admission.patientId, status: { [Op.ne]: 'Discharged' } }] }
            : { id: admission.id },
        }
      );
      getIo()?.emit('critical_alert:updated', { patientId: admission.patientId || null, discharged: true });
    } catch (e) {
      console.warn('WardAdmission discharge DB update warning:', e.message);
    }

    // Reset the patient's room in DB so the bed is permanently freed across server restarts
    if (admission.patientId) {
      try {
        await Patient.update(
          { room: 'Outpatient' },
          { where: { id: admission.patientId } }
        );
      } catch (e) {
        // non-fatal
      }
    }

    // Also reset any other Patient rows that still hold the freed bed key (defensive cleanup)
    if (freedBed) {
      try {
        await Patient.update({ room: 'Outpatient' }, { where: { room: freedBed } });
      } catch (e) {
        // non-fatal
      }
    }

    // Build updated occupied beds list from clean in-memory + DB state and return it
    // so the frontend can immediately re-render the bed grid without waiting for a full refresh
    const occupiedBedsMap = new Map();
    const parseBedEntry = (wardStr, patientName) => {
      if (!wardStr || typeof wardStr !== 'string') return;
      const match = wardStr.trim().match(/^(Ward\s+[A-D])\s*-\s*Bed\s*0*(\d+)$/i);
      if (match) {
        const wardLabel = match[1].replace(/\s+/g, ' ').replace(/^ward/i, 'Ward').replace(/([a-d])$/i, (c) => c.toUpperCase());
        const bedNum = String(parseInt(match[2], 10)).padStart(2, '0');
        const key = `${wardLabel} - Bed ${bedNum}`;
        occupiedBedsMap.set(key.toLowerCase(), { key, ward: wardLabel, bedNumber: bedNum, patientName: patientName || 'Admitted Patient' });
      }
    };

    admissions.forEach((a) => {
      if (a.status === 'Admitted') parseBedEntry(a.ward, a.patientName);
    });

    try {
      const admittedPatients = await Patient.findAll({
        include: [{ model: User, attributes: ['name'] }],
      });
      admittedPatients.forEach((p) => {
        if (p.room && p.room !== 'Outpatient' && p.room !== 'Unassigned') {
          parseBedEntry(p.room, p.User?.name || 'Admitted Patient');
        }
      });
    } catch (e) {
      // non-fatal
    }

    res.json({
      success: true,
      message: freedBed
        ? `Patient discharged. ${freedBed} is now available.`
        : 'Patient hospital discharge completed.',
      data: admission,
      occupiedBeds: Array.from(occupiedBedsMap.values()),
    });
  } catch (error) {
    next(error);
  }
};

// ─── Log Patient Vitals & Clinical Notes ─────────────────────────────────────
export const recordVitals = async (req, res, next) => {
  try {
    const {
      patientId,
      patientName,
      admissionId,
      bloodPressure,
      pulseRate,
      respiratoryRate,
      temperature,
      spO2,
      notes,
      isEscalation,
    } = req.body;

    if (!patientName && !patientId) {
      return res.status(400).json({
        success: false,
        message: 'Patient name or ID is required to record vitals',
      });
    }

    const nurseUser = await User.findByPk(req.user.id, { attributes: ['id', 'name', 'role'] });
    const nurseProfile = await Nurse.findOne({ where: { userId: req.user.id } });
    const actualNurseName = nurseUser?.name || req.user.name || 'Staff Nurse';
    const hasReading = (value) => value !== undefined && value !== null && String(value).trim() !== '';
    const bp = hasReading(bloodPressure) ? String(bloodPressure).trim() : '120/80';
    const hr = hasReading(pulseRate) ? String(pulseRate).trim() : '75';
    const rr = hasReading(respiratoryRate) ? String(respiratoryRate).trim() : '';
    const temp = hasReading(temperature) ? String(temperature).trim() : '98.6';
    const oxygen = hasReading(spO2) ? String(spO2).trim() : '98';
    const vitalsSummary = `BP: ${bp} | HR: ${hr} bpm${rr ? ` | RR: ${rr}/min` : ''} | SpO2: ${oxygen}% | Temp: ${temp}°F`;

    // Resolve patient & matching admission record so CriticalAlerts link accurately to Patient + Doctor + Ward
    let resolvedPatient = null;
    if (patientId) {
      resolvedPatient = await Patient.findByPk(patientId, {
        include: [{ model: User, attributes: ['id', 'name', 'email'] }],
      });
    }
    if (!resolvedPatient && patientName) {
      const matchedUser = await User.findOne({ where: { name: patientName, role: 'patient' } });
      if (matchedUser) {
        resolvedPatient = await Patient.findOne({
          where: { userId: matchedUser.id },
          include: [{ model: User, attributes: ['id', 'name', 'email'] }],
        });
      }
    }

    const dbActiveAdm = await WardAdmission.findOne({
      where: {
        status: 'Admitted',
        dischargedAt: null,
        ...(resolvedPatient?.id ? { patientId: resolvedPatient.id } : admissionId ? { id: admissionId } : {}),
      },
      order: [['updatedAt', 'DESC']],
    });

    const matchedAdmission = dbActiveAdm || admissions.find(
      (a) =>
        (admissionId && a.id === admissionId)
        || (resolvedPatient && String(a.patientId) === String(resolvedPatient.id))
        || (patientName && a.patientName === patientName)
    ) || null;

    const isAdmittedPatient =
      Boolean(dbActiveAdm) ||
      (matchedAdmission && matchedAdmission.status === 'Admitted') ||
      Boolean(resolvedPatient?.room && resolvedPatient.room !== 'Outpatient' && resolvedPatient.room !== 'TBD');

    if (!isAdmittedPatient) {
      return res.status(400).json({
        success: false,
        message: 'Cannot record ward vitals or send critical alerts for outpatient/discharged patients. Only admitted patients are monitored.',
      });
    }

    const formattedTime = new Date().toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

    // Persist vital reading to PostgreSQL NurseLogs table
    let savedLog = null;
    try {
      savedLog = await NurseLog.create({
        patientId: resolvedPatient?.id || patientId || null,
        admissionId: dbActiveAdm?.id || matchedAdmission?.id || admissionId || null,
        nurseId: nurseProfile?.id || null,
        patientName: resolvedPatient?.User?.name || patientName || 'Unknown Patient',
        vitals: vitalsSummary,
        bloodPressure: bp,
        heartRate: !Number.isNaN(parseFloat(hr)) ? parseFloat(hr) : null,
        respiratoryRate: rr && !Number.isNaN(parseFloat(rr)) ? parseFloat(rr) : null,
        temperature: !Number.isNaN(parseFloat(temp)) ? parseFloat(temp) : null,
        spO2: !Number.isNaN(parseFloat(oxygen)) ? parseFloat(oxygen) : null,
        notes: notes || 'Routine vitals recorded.',
        loggedBy: actualNurseName,
        loggedAt: formattedTime,
        escalated: Boolean(isEscalation),
        escalationStatus: isEscalation ? 'Escalated to Doctor' : 'Normal',
      });
    } catch (dbErr) {
      console.warn('NurseLog DB write fallback:', dbErr.message);
    }

    // Evaluate against configurable, clinically-approved AlertRules & dispatch real-time CriticalAlerts
    let triggeredAlerts = [];
    if (resolvedPatient) {
      try {
        const evalResult = await evaluateAndCreateCriticalAlerts({
          patient: resolvedPatient,
          nurseUser: nurseUser || req.user,
          admission: matchedAdmission,
          vitalLog: savedLog,
          vitalsInput: {
            patientName: resolvedPatient.User?.name || patientName,
            bloodPressure: bp,
            pulseRate: hr,
            respiratoryRate: rr || null,
            temperature: temp,
            spO2: oxygen,
            notes: notes || '',
          },
        });
        triggeredAlerts = evalResult.alerts || [];

        if (triggeredAlerts.length > 0 && savedLog) {
          const hasCritical = triggeredAlerts.some((t) => t.alert?.severity === 'Critical');
          savedLog.escalated = true;
          savedLog.escalationLevel = hasCritical ? 'Critical' : 'Warning';
          savedLog.escalationStatus = hasCritical ? 'Critical' : 'Warning';
          await savedLog.save();
        }
      } catch (alertErr) {
        console.warn('Non-fatal CriticalAlert evaluation warning:', alertErr.message);
      }
    }

    const wasEscalated = Boolean(isEscalation) || triggeredAlerts.length > 0;
    try {
      getIo()?.emit('nurse_log:created', {
        patientId: resolvedPatient?.id || patientId || null,
        log: savedLog,
      });
    } catch {
      // non-fatal
    }

    const vitalsEntry = {
      id: savedLog?.id || `vit-${Date.now()}`,
      patientId: resolvedPatient?.id || patientId || null,
      patientName: resolvedPatient?.User?.name || patientName || 'Unknown Patient',
      bloodPressure: bp,
      pulseRate: hr,
      respiratoryRate: rr || null,
      temperature: temp,
      spO2: oxygen,
      vitals: vitalsSummary,
      notes: notes || '',
      isEscalation: wasEscalated,
      recordedBy: actualNurseName,
      loggedBy: actualNurseName,
      recordedAt: new Date().toISOString(),
      loggedAt: formattedTime,
      criticalAlertsTriggered: triggeredAlerts.length,
    };

    vitalsLogs.unshift(vitalsEntry);

    if (wasEscalated) {
      console.log(`[ESCALATION ALERT] Nurse ${actualNurseName} triggered ${triggeredAlerts.length} critical alert(s) for patient: ${vitalsEntry.patientName}`);
    }

    res.status(201).json({
      success: true,
      message:
        triggeredAlerts.length > 0
          ? `Vitals recorded by ${actualNurseName} — ${triggeredAlerts.length} critical alert(s) dispatched to responsible doctor!`
          : `Vitals recorded successfully by ${actualNurseName}`,
      data: vitalsEntry,
      criticalAlerts: triggeredAlerts.map((t) => t.alert),
    });
  } catch (error) {
    next(error);
  }
};

// ─── Get Vitals Log History ───────────────────────────────────────────────────
export const getVitalsHistory = async (req, res, next) => {
  try {
    const dbLogs = await NurseLog.findAll({ order: [['createdAt', 'DESC']], limit: 50 });
    res.json({
      success: true,
      data: dbLogs.length > 0 ? dbLogs : vitalsLogs,
    });
  } catch (error) {
    next(error);
  }
};

// ─── New Admission Order (Nurse creates) ─────────────────────────────────────
export const createAdmissionOrder = async (req, res, next) => {
  try {
    const { patientName, doctorName, ward, nurseNotes, bedNumber } = req.body;

    if (!patientName) {
      return res.status(400).json({ success: false, message: 'Patient name is required' });
    }

    const newAdmission = {
      id: `adm-${Date.now()}`,
      patientName,
      patientId: null,
      doctorName: doctorName || 'Attending Doctor',
      ward: ward || 'TBD',
      status: 'Admitted',
      admittedAt: new Date().toISOString(),
      nurseNotes: nurseNotes || '',
      bedNumber: bedNumber || null,
      createdBy: req.user.name,
    };

    admissions.push(newAdmission);

    res.status(201).json({
      success: true,
      message: 'Admission record created.',
      data: newAdmission,
    });
  } catch (error) {
    next(error);
  }
};
