import { Op } from 'sequelize';
import {
  CriticalAlert,
  NotificationDelivery,
  AlertRule,
  PushSubscription,
  Patient,
  Doctor,
  Nurse,
  User,
  NurseLog,
  Prescription,
  Appointment,
  CareTeamMessage,
  WardAdmission,
} from '../models/index.js';
import {
  seedBaselineAlertRules,
  dispatchAlertNotifications,
  getVapidPublicKey,
} from '../services/criticalAlert.service.js';
import { emitToUser, isUserOnline } from '../services/realtime.service.js';
import { admissions } from './nurse.controller.js';

const formatClinicianName = (user) => {
  const raw = (user?.name || 'Clinician').trim();
  if (user?.role === 'doctor') {
    return /^Dr\.?/i.test(raw) ? raw : `Dr. ${raw}`;
  }
  if (user?.role === 'nurse') {
    return /^Nurse\s/i.test(raw) ? raw : `Nurse ${raw}`;
  }
  return raw;
};

const getActiveAdmissionPatientIds = (activeAdmissions, matchesAssignment) => Array.from(
  new Set(
    activeAdmissions
      .filter(matchesAssignment)
      .map((admission) => admission.patientId)
      .filter(Boolean)
      .map(String)
  )
);

/**
 * Resolve CriticalAlert and enforce strict patient-doctor / patient-nurse assignment authorization.
 */
const resolveAuthorizedAlert = async (req, alertId) => {
  const alert = await CriticalAlert.findByPk(alertId, {
    include: [
      { model: Patient, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
      { model: Doctor, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
      { model: Nurse, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
      { model: NurseLog, required: false },
      { model: NotificationDelivery, separate: true, order: [['createdAt', 'DESC']], limit: 20 },
    ],
  });

  if (!alert) {
    return { errorStatus: 404, errorMessage: 'Critical alert not found' };
  }

  if (req.user.role === 'doctor') {
    const doctor = await Doctor.findOne({ where: { userId: req.user.id } });
    if (!doctor) {
      return { errorStatus: 403, errorMessage: 'Doctor profile not found' };
    }
    const assignedByAdmission = alert.assignedDoctorId && alert.assignedDoctorId !== doctor.id
      ? await WardAdmission.findOne({
        where: {
          patientId: alert.patientId,
          status: 'Admitted',
          dischargedAt: null,
          [Op.or]: [{ doctorId: doctor.id }, { doctorId: req.user.id }],
        },
      })
      : true;
    if (!assignedByAdmission) {
      return {
        errorStatus: 403,
        errorMessage: 'Access denied: this critical alert belongs to another physician’s assigned patient.',
      };
    }
    return { alert, doctor };
  }

  if (req.user.role === 'nurse') {
    const nurse = await Nurse.findOne({ where: { userId: req.user.id } });
    if (!nurse) {
      return { errorStatus: 403, errorMessage: 'Nurse profile not found' };
    }
    const assignedByAdmission = alert.assignedNurseId && alert.assignedNurseId !== nurse.id
      ? await WardAdmission.findOne({
        where: {
          patientId: alert.patientId,
          status: 'Admitted',
          dischargedAt: null,
          [Op.or]: [
            { nurseId: nurse.id },
            { nurseId: req.user.id },
            { assignedNurseId: nurse.id },
            { assignedNurseId: req.user.id },
          ],
        },
      })
      : true;
    if (!assignedByAdmission) {
      return {
        errorStatus: 403,
        errorMessage: 'Access denied: this critical alert is not assigned to your care desk.',
      };
    }
    return { alert, nurse };
  }

  if (req.user.role === 'admin') {
    return { alert };
  }

  return { errorStatus: 403, errorMessage: 'Unauthorized role for critical alerts' };
};

const emitAlertUpdateToCareTeam = (alert, extraEvent = null) => {
  const payload = {
    id: alert.id,
    patientId: alert.patientId,
    patientName: alert.Patient?.User?.name || 'Patient',
    ward: alert.ward,
    alertType: alert.alertType,
    severity: alert.severity,
    status: alert.status,
    acknowledgedBy: alert.acknowledgedBy,
    acknowledgedAt: alert.acknowledgedAt,
    resolvedBy: alert.resolvedBy,
    resolvedAt: alert.resolvedAt,
    clinicalNotes: alert.clinicalNotes,
    interimOrders: alert.interimOrders || null,
    statusHistory: alert.statusHistory,
    escalatedLevel: alert.escalatedLevel,
    updatedAt: alert.updatedAt,
  };
  if (alert.Doctor?.userId) {
    emitToUser(alert.Doctor.userId, 'critical_alert:updated', payload);
    if (extraEvent) emitToUser(alert.Doctor.userId, extraEvent, payload);
  }
  if (alert.Nurse?.userId) {
    emitToUser(alert.Nurse.userId, 'critical_alert:updated', payload);
    if (extraEvent) emitToUser(alert.Nurse.userId, extraEvent, payload);
  }
};

// GET /api/critical-alerts
export const getCriticalAlerts = async (req, res, next) => {
  try {
    const whereClause = {};
    const activeAdmissions = await WardAdmission.findAll({
      where: { status: 'Admitted', dischargedAt: null },
      attributes: ['patientId', 'doctorId', 'nurseId', 'assignedNurseId'],
    });

    if (req.user.role === 'doctor') {
      const doctor = await Doctor.findOne({ where: { userId: req.user.id } });
      if (!doctor) return res.status(404).json({ success: false, message: 'Doctor profile not found' });
      const admissionPatientIds = getActiveAdmissionPatientIds(
        activeAdmissions,
        (admission) => [doctor.id, req.user.id].some((id) =>
          id && String(admission.doctorId) === String(id)
        )
      );
      whereClause[Op.or] = [
        { assignedDoctorId: doctor.id },
        { assignedDoctorId: null },
        ...(admissionPatientIds.length ? [{ patientId: { [Op.in]: admissionPatientIds } }] : []),
      ];
    } else if (req.user.role === 'nurse') {
      const nurse = await Nurse.findOne({ where: { userId: req.user.id } });
      if (!nurse) return res.status(404).json({ success: false, message: 'Nurse profile not found' });
      const nurseIds = [nurse.id, req.user.id].filter(Boolean).map(String);
      const admissionPatientIds = getActiveAdmissionPatientIds(
        activeAdmissions,
        (admission) => [admission.nurseId, admission.assignedNurseId]
          .some((id) => id != null && nurseIds.includes(String(id)))
      );
      whereClause[Op.or] = [
        { assignedNurseId: nurse.id },
        { assignedNurseId: null },
        ...(admissionPatientIds.length ? [{ patientId: { [Op.in]: admissionPatientIds } }] : []),
      ];
    }

    if (req.query.status && ['Active', 'Acknowledged', 'Under Review', 'Resolved'].includes(req.query.status)) {
      whereClause.status = req.query.status;
    }

    const rawAlerts = await CriticalAlert.findAll({
      where: whereClause,
      include: [
        { model: Patient, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
        { model: Doctor, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
        { model: Nurse, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
        { model: NurseLog, required: false },
        { model: NotificationDelivery, separate: true, order: [['createdAt', 'DESC']], limit: 10 },
      ],
      order: [['createdAt', 'DESC']],
      limit: 100,
    });

    const admittedPatientIds = new Set(
      activeAdmissions.map((r) => String(r.patientId)).filter(Boolean)
    );
    admissions.forEach((adm) => {
      if (adm.patientId && adm.status === 'Admitted') {
        admittedPatientIds.add(String(adm.patientId));
      }
    });

    const alerts = rawAlerts.filter((a) => {
      if (a.patientId && admittedPatientIds.has(String(a.patientId))) return true;

      const alertWard = String(a.ward || '').trim();
      if (!alertWard || alertWard === 'Outpatient' || alertWard === 'TBD') return false;
      const patRoom = String(a.Patient?.room || '').trim();
      return Boolean(patRoom && patRoom !== 'Outpatient' && patRoom !== 'TBD');
    });

    const activeCount = alerts.filter((a) => a.status === 'Active').length;
    const acknowledgedCount = alerts.filter((a) => a.status === 'Acknowledged' || a.status === 'Under Review').length;

    res.json({
      success: true,
      data: alerts,
      counts: {
        total: alerts.length,
        active: activeCount,
        inProgress: acknowledgedCount,
        resolved: alerts.filter((a) => a.status === 'Resolved').length,
      },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/critical-alerts/:id
export const getCriticalAlertById = async (req, res, next) => {
  try {
    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    res.json({ success: true, data: alert });
  } catch (error) {
    next(error);
  }
};

// GET /api/critical-alerts/:id/vitals-history
export const getAlertPatientVitalsHistory = async (req, res, next) => {
  try {
    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const vitalsHistory = await NurseLog.findAll({
      where: { patientId: alert.patientId },
      order: [['createdAt', 'DESC']],
      limit: 20,
    });

    res.json({
      success: true,
      patient: alert.Patient,
      data: vitalsHistory,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/critical-alerts/:id/acknowledge
export const acknowledgeCriticalAlert = async (req, res, next) => {
  try {
    if (!['doctor', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Only authorized physicians or admins can acknowledge critical alerts.' });
    }

    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const now = new Date();
    const actorName = formatClinicianName(req.user);
    const notes = req.body?.clinicalNotes ? String(req.body.clinicalNotes).trim() : null;

    alert.status = 'Acknowledged';
    alert.acknowledgedBy = actorName;
    alert.acknowledgedByUserId = req.user.id;
    alert.acknowledgedAt = now;
    if (notes) {
      alert.clinicalNotes = alert.clinicalNotes ? `${alert.clinicalNotes}\n[${actorName}]: ${notes}` : `[${actorName}]: ${notes}`;
    }

    const history = Array.isArray(alert.statusHistory) ? [...alert.statusHistory] : [];
    history.push({
      status: 'Acknowledged',
      action: 'Alert Acknowledged',
      userId: req.user.id,
      userName: actorName,
      role: req.user.role,
      notes,
      timestamp: now.toISOString(),
    });
    alert.statusHistory = history;
    await alert.save();
    await syncInterimOrdersToSiblingAlerts(alert);
    emitAlertUpdateToCareTeam(alert);

    if (alert.vitalLogId) {
      try {
        await NurseLog.update(
          {
            escalationStatus: 'Acknowledged',
            reviewedBy: actorName,
            reviewedAt: now,
            ...(notes ? { clinicalAction: notes } : {}),
          },
          { where: { id: alert.vitalLogId } }
        );
      } catch {
        // non-fatal
      }
    }

    emitAlertUpdateToCareTeam(alert);

    res.json({
      success: true,
      message: `Critical alert acknowledged by ${actorName}`,
      data: alert,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/critical-alerts/:id/status
export const updateCriticalAlertStatus = async (req, res, next) => {
  try {
    if (!['doctor', 'nurse', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Only authorized clinicians can update alert lifecycle status.' });
    }

    const { status, clinicalNotes } = req.body;
    if (!['Active', 'Acknowledged', 'Under Review', 'Resolved'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Status must be Active, Acknowledged, Under Review, or Resolved.' });
    }
    if (req.user.role === 'nurse' && !['Active', 'Resolved'].includes(status)) {
      return res.status(403).json({ success: false, message: 'Nurses can only reopen an alert to Active or mark it Resolved.' });
    }

    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const now = new Date();
    const actorName = formatClinicianName(req.user);
    const wasResolved = alert.status === 'Resolved';

    alert.status = status;
    if (status === 'Active') {
      alert.acknowledgedBy = null;
      alert.acknowledgedByUserId = null;
      alert.acknowledgedAt = null;
      alert.resolvedBy = null;
      alert.resolvedByUserId = null;
      alert.resolvedAt = null;
      if (alert.interimOrders && typeof alert.interimOrders === 'object' && alert.interimOrders.etaNote) {
        alert.interimOrders = { ...alert.interimOrders, etaNote: '' };
      }
    }
    if (status === 'Acknowledged' && !alert.acknowledgedAt) {
      alert.acknowledgedBy = actorName;
      alert.acknowledgedByUserId = req.user.id;
      alert.acknowledgedAt = now;
    }
    if (status === 'Resolved') {
      alert.resolvedBy = actorName;
      alert.resolvedByUserId = req.user.id;
      alert.resolvedAt = now;
    }
    if (clinicalNotes && String(clinicalNotes).trim()) {
      const clean = String(clinicalNotes).trim();
      alert.clinicalNotes = alert.clinicalNotes ? `${alert.clinicalNotes}\n[${actorName}]: ${clean}` : `[${actorName}]: ${clean}`;
    }

    const history = Array.isArray(alert.statusHistory) ? [...alert.statusHistory] : [];
    history.push({
      status,
      action: `Status Changed to ${status}`,
      userId: req.user.id,
      userName: actorName,
      role: req.user.role,
      notes: clinicalNotes ? String(clinicalNotes).trim() : null,
      timestamp: now.toISOString(),
    });
    alert.statusHistory = history;
    await alert.save();
    await syncInterimOrdersToSiblingAlerts(alert);
    emitAlertUpdateToCareTeam(alert);

    if (alert.vitalLogId && req.user.role === 'doctor') {
      try {
        await NurseLog.update(
          {
            escalationStatus: status,
            ...(clinicalNotes && String(clinicalNotes).trim() ? { clinicalAction: String(clinicalNotes).trim() } : {}),
            reviewedBy: actorName,
            reviewedAt: now,
          },
          { where: { id: alert.vitalLogId } }
        );
      } catch {
        // non-fatal
      }
    }

    emitAlertUpdateToCareTeam(alert);

    if (status === 'Active' && wasResolved) {
      await dispatchAlertNotifications(alert, {
        patientName: alert.Patient?.User?.name || 'Patient',
        assignedDoctor: alert.Doctor || null,
        assignedNurse: alert.Nurse || null,
      });
    }

    res.json({
      success: true,
      message: `Alert status updated to ${status}`,
      data: alert,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/critical-alerts/:id/resolve
export const resolveCriticalAlert = async (req, res, next) => {
  try {
    if (!['doctor', 'nurse', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Only authorized physicians or admins can resolve critical alerts.' });
    }

    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const now = new Date();
    const actorName = formatClinicianName(req.user);
    const notes = req.body?.clinicalNotes ? String(req.body.clinicalNotes).trim() : null;

    // Clinical safety check: require clinical review/action notes or prior acknowledgement + action before resolving
    const hasExistingClinicalAction = Boolean(alert.clinicalNotes && String(alert.clinicalNotes).trim());
    if (!notes && !hasExistingClinicalAction && alert.status === 'Active') {
      return res.status(400).json({
        success: false,
        message: 'Please acknowledge the alert and document your clinical action before marking it as Resolved.',
      });
    }

    if (!alert.acknowledgedAt) {
      alert.acknowledgedBy = actorName;
      alert.acknowledgedByUserId = req.user.id;
      alert.acknowledgedAt = now;
    }
    alert.status = 'Resolved';
    alert.resolvedBy = actorName;
    alert.resolvedByUserId = req.user.id;
    alert.resolvedAt = now;
    if (notes) {
      alert.clinicalNotes = alert.clinicalNotes ? `${alert.clinicalNotes}\n[${actorName} — Resolution]: ${notes}` : `[${actorName} — Resolution]: ${notes}`;
    }

    const history = Array.isArray(alert.statusHistory) ? [...alert.statusHistory] : [];
    history.push({
      status: 'Resolved',
      action: 'Alert Resolved',
      userId: req.user.id,
      userName: actorName,
      role: req.user.role,
      notes,
      timestamp: now.toISOString(),
    });
    alert.statusHistory = history;
    await alert.save();
    await syncInterimOrdersToSiblingAlerts(alert);
    emitAlertUpdateToCareTeam(alert);

    if (alert.vitalLogId) {
      try {
        await NurseLog.update(
          {
            escalated: false,
            escalationStatus: 'Resolved',
            reviewedBy: actorName,
            reviewedAt: now,
            ...(notes ? { clinicalAction: notes } : {}),
          },
          { where: { id: alert.vitalLogId } }
        );
      } catch {
        // non-fatal
      }
    }

    emitAlertUpdateToCareTeam(alert);

    res.json({
      success: true,
      message: `Critical alert resolved by ${actorName}`,
      data: alert,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/critical-alerts/:id/notes (Doctor or Nurse adds clinical notes / observations)
export const addCriticalAlertNotes = async (req, res, next) => {
  try {
    const { notes } = req.body;
    if (!notes || !String(notes).trim()) {
      return res.status(400).json({ success: false, message: 'Clinical note or observation text is required.' });
    }

    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const now = new Date();
    const actorName = formatClinicianName(req.user);
    const cleanNotes = String(notes).trim();

    if (req.user.role === 'doctor' && alert.status !== 'Under Review') {
      alert.status = 'Under Review';
      if (!alert.acknowledgedAt) {
        alert.acknowledgedBy = actorName;
        alert.acknowledgedByUserId = req.user.id;
        alert.acknowledgedAt = now;
      }
      alert.resolvedBy = null;
      alert.resolvedByUserId = null;
      alert.resolvedAt = null;
    }

    alert.clinicalNotes = alert.clinicalNotes
      ? `${alert.clinicalNotes}\n[${actorName}]: ${cleanNotes}`
      : `[${actorName}]: ${cleanNotes}`;

    const history = Array.isArray(alert.statusHistory) ? [...alert.statusHistory] : [];
    history.push({
      status: alert.status,
      action: req.user.role === 'nurse' ? 'Nurse Observation Added' : 'Doctor Clinical Note Added',
      userId: req.user.id,
      userName: actorName,
      role: req.user.role,
      notes: cleanNotes,
      timestamp: now.toISOString(),
    });
    alert.statusHistory = history;
    await alert.save();
    await syncInterimOrdersToSiblingAlerts(alert);
    emitAlertUpdateToCareTeam(alert);

    if (alert.vitalLogId && req.user.role === 'doctor') {
      try {
        await NurseLog.update(
          {
            clinicalAction: cleanNotes,
            reviewedBy: actorName,
            reviewedAt: now,
          },
          { where: { id: alert.vitalLogId } }
        );
      } catch {
        // non-fatal
      }
    }

    emitAlertUpdateToCareTeam(alert);

    res.json({
      success: true,
      message: 'Clinical note recorded on alert.',
      data: alert,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/critical-alerts/:id/interim-orders
// Doctor issues interim medications & bedside tasks for the nurse while doctor is en route
const syncInterimOrdersToSiblingAlerts = async (sourceAlert) => {
  if (!sourceAlert?.patientId || !sourceAlert?.interimOrders) return;
  const siblings = await CriticalAlert.findAll({
    where: {
      patientId: sourceAlert.patientId,
      id: { [Op.ne]: sourceAlert.id },
      status: { [Op.in]: ['Active', 'Acknowledged', 'Under Review'] },
    },
  });
  for (const sib of siblings) {
    sib.interimOrders = JSON.parse(JSON.stringify(sourceAlert.interimOrders));
    await sib.save();
  }
};

export const saveInterimOrders = async (req, res, next) => {
  try {
    if (!['doctor', 'admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Only authorized doctors or admins can issue interim bedside medication and care orders.',
      });
    }

    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const { medications = [], checklist = [], etaNote = '' } = req.body || {};
    const existing = alert.interimOrders && typeof alert.interimOrders === 'object' ? alert.interimOrders : {};
    const existingMeds = Array.isArray(existing.medications) ? existing.medications : [];
    const existingChecks = Array.isArray(existing.checklist) ? existing.checklist : [];

    const now = new Date();
    const actorName = formatClinicianName(req.user);

    const normalizedMeds = (Array.isArray(medications) ? medications : [])
      .map((m, idx) => {
        if (typeof m === 'string') {
          const clean = m.trim();
          if (!clean) return null;
          return {
            id: `med-${Date.now()}-${idx}`,
            name: clean,
            dosage: '',
            route: '',
            given: false,
            givenBy: null,
            givenAt: null,
          };
        }
        const name = String(m?.name || '').trim();
        if (!name) return null;
        const prev = m?.id ? existingMeds.find((em) => em.id === m.id) : null;
        return {
          id: m.id || `med-${Date.now()}-${idx}`,
          name,
          dosage: String(m.dosage || '').trim(),
          route: String(m.route || '').trim(),
          given: prev ? Boolean(prev.given) : Boolean(m.given),
          givenBy: prev ? prev.givenBy : m.givenBy || null,
          givenAt: prev ? prev.givenAt : m.givenAt || null,
        };
      })
      .filter(Boolean);

    const normalizedChecklist = (Array.isArray(checklist) ? checklist : [])
      .map((c, idx) => {
        if (typeof c === 'string') {
          const clean = c.trim();
          if (!clean) return null;
          return {
            id: `chk-${Date.now()}-${idx}`,
            task: clean,
            completed: false,
            completedBy: null,
            completedAt: null,
          };
        }
        const task = String(c?.task || '').trim();
        if (!task) return null;
        const prev = c?.id ? existingChecks.find((ec) => ec.id === c.id) : null;
        return {
          id: c.id || `chk-${Date.now()}-${idx}`,
          task,
          completed: prev ? Boolean(prev.completed) : Boolean(c.completed),
          completedBy: prev ? prev.completedBy : c.completedBy || null,
          completedAt: prev ? prev.completedAt : c.completedAt || null,
        };
      })
      .filter(Boolean);

    if (normalizedMeds.length === 0 && normalizedChecklist.length === 0 && !String(etaNote || '').trim()) {
      return res.status(400).json({
        success: false,
        message: 'Please provide at least one interim medication, bedside task, or ETA guidance note for the nurse.',
      });
    }

    alert.interimOrders = {
      medications: normalizedMeds,
      checklist: normalizedChecklist,
      etaNote: String(etaNote || '').trim(),
      issuedBy: actorName,
      issuedAt: now.toISOString(),
    };

    // While doctor is issuing orders/coming to bedside, categorize as Under Review (Under Monitoring)
    if (alert.status !== 'Under Review') {
      alert.status = 'Under Review';
      if (!alert.acknowledgedAt) {
        alert.acknowledgedBy = actorName;
        alert.acknowledgedByUserId = req.user.id;
        alert.acknowledgedAt = now;
      }
      alert.resolvedBy = null;
      alert.resolvedByUserId = null;
      alert.resolvedAt = null;
    }

    const summaryParts = [];
    if (normalizedMeds.length > 0) {
      summaryParts.push(`Meds: ${normalizedMeds.map((m) => [m.name, m.dosage, m.route].filter(Boolean).join(' ')).join(', ')}`);
    }
    if (normalizedChecklist.length > 0) {
      summaryParts.push(`Tasks: ${normalizedChecklist.map((c) => c.task).join('; ')}`);
    }
    if (String(etaNote || '').trim()) {
      summaryParts.push(`ETA/Note: ${String(etaNote).trim()}`);
    }

    const summaryStr = summaryParts.join(' | ');
    const history = Array.isArray(alert.statusHistory) ? [...alert.statusHistory] : [];
    history.push({
      status: alert.status,
      action: 'Interim Bedside Orders Sent to Nurse',
      userId: req.user.id,
      userName: actorName,
      role: req.user.role,
      notes: summaryStr,
      timestamp: now.toISOString(),
    });
    alert.statusHistory = history;
    await alert.save();
    await syncInterimOrdersToSiblingAlerts(alert);
    emitAlertUpdateToCareTeam(alert);

    if (alert.vitalLogId) {
      try {
        await NurseLog.update(
          {
            clinicalAction: summaryStr,
            reviewedBy: actorName,
            reviewedAt: now,
            escalationStatus: alert.status === 'Resolved' ? 'Resolved' : 'Under Review',
          },
          { where: { id: alert.vitalLogId } }
        );
      } catch {
        // non-fatal
      }
    }

    emitAlertUpdateToCareTeam(alert, 'critical_alert:orders_issued');

    res.json({
      success: true,
      message: `Interim medications and bedside instructions sent to nurse by ${actorName}.`,
      data: alert,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/critical-alerts/:id/interim-orders/:itemId/toggle
// Nurse (or Doctor) checks off an interim medication as Given or a bedside task as Completed
export const toggleInterimOrderItem = async (req, res, next) => {
  try {
    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const { itemId } = req.params;
    const { itemType } = req.body || {}; // 'medication' | 'checklist'
    const orders = alert.interimOrders && typeof alert.interimOrders === 'object'
      ? JSON.parse(JSON.stringify(alert.interimOrders))
      : null;

    if (!orders) {
      return res.status(404).json({ success: false, message: 'No interim orders found on this alert.' });
    }

    const now = new Date();
    const actorName = formatClinicianName(req.user);
    let actionLabel = null;

    const meds = Array.isArray(orders.medications) ? orders.medications : [];
    const checks = Array.isArray(orders.checklist) ? orders.checklist : [];

    const medTarget = (!itemType || itemType === 'medication') ? meds.find((m) => m.id === itemId) : null;
    const checkTarget = (!medTarget && (!itemType || itemType === 'checklist')) ? checks.find((c) => c.id === itemId) : null;

    if (medTarget) {
      medTarget.given = !medTarget.given;
      medTarget.givenBy = medTarget.given ? actorName : null;
      medTarget.givenAt = medTarget.given ? now.toISOString() : null;
      actionLabel = medTarget.given
        ? `Interim Medication Administered: ${[medTarget.name, medTarget.dosage].filter(Boolean).join(' ')}`
        : `Interim Medication Unmarked: ${medTarget.name}`;
    } else if (checkTarget) {
      checkTarget.completed = !checkTarget.completed;
      checkTarget.completedBy = checkTarget.completed ? actorName : null;
      checkTarget.completedAt = checkTarget.completed ? now.toISOString() : null;
      actionLabel = checkTarget.completed
        ? `Bedside Task Completed: ${checkTarget.task}`
        : `Bedside Task Unmarked: ${checkTarget.task}`;

      if (checkTarget.sourceMessageId) {
        const linkedMsg = await CareTeamMessage.findOne({
          where: { id: checkTarget.sourceMessageId, alertId: alert.id },
        });
        if (linkedMsg) {
          linkedMsg.requiresAction = true;
          linkedMsg.taskStatus = checkTarget.completed ? 'Verified' : 'Pending';
          linkedMsg.verifiedBy = checkTarget.completed ? actorName : null;
          linkedMsg.verifiedAt = checkTarget.completed ? now : null;
          await linkedMsg.save();
          const targetDoctor = await Doctor.findByPk(linkedMsg.doctorId);
          const taskPayload = { alertId: alert.id, doctorId: linkedMsg.doctorId, message: linkedMsg };
          if (targetDoctor?.userId) emitToUser(targetDoctor.userId, 'care_team:task_verified', taskPayload);
          if (alert.Nurse?.userId) emitToUser(alert.Nurse.userId, 'care_team:task_verified', taskPayload);
        }
      }
    } else {
      return res.status(404).json({ success: false, message: 'Interim order item not found.' });
    }

    orders.medications = meds;
    orders.checklist = checks;
    alert.interimOrders = orders;

    const history = Array.isArray(alert.statusHistory) ? [...alert.statusHistory] : [];
    history.push({
      status: alert.status,
      action: actionLabel,
      userId: req.user.id,
      userName: actorName,
      role: req.user.role,
      timestamp: now.toISOString(),
    });
    alert.statusHistory = history;
    await alert.save();
    await syncInterimOrdersToSiblingAlerts(alert);

    emitAlertUpdateToCareTeam(alert);

    res.json({
      success: true,
      message: actionLabel,
      data: alert,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/critical-alerts/:id/interim-orders/verify
// Nurse verifies completed interim orders & nursing checklist tasks to the doctor
export const verifyInterimOrders = async (req, res, next) => {
  try {
    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const orders = alert.interimOrders && typeof alert.interimOrders === 'object'
      ? JSON.parse(JSON.stringify(alert.interimOrders))
      : null;

    if (!orders) {
      return res.status(404).json({ success: false, message: 'No interim orders found on this alert.' });
    }

    const now = new Date();
    const actorName = formatClinicianName(req.user);

    orders.verifiedBy = actorName;
    orders.verifiedAt = now.toISOString();
    alert.interimOrders = orders;

    const history = Array.isArray(alert.statusHistory) ? [...alert.statusHistory] : [];
    history.push({
      status: alert.status,
      action: 'Interim Orders & Nursing Tasks Verified',
      userId: req.user.id,
      userName: actorName,
      role: req.user.role,
      timestamp: now.toISOString(),
    });
    alert.statusHistory = history;
    await alert.save();
    await syncInterimOrdersToSiblingAlerts(alert);

    emitAlertUpdateToCareTeam(alert);

    res.json({
      success: true,
      message: `Completed tasks verified by ${actorName} and synced to doctor.`,
      data: alert,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/critical-alerts/:id/escalate (Nurse manually escalates alert to responsible Doctor)
export const escalateCriticalAlert = async (req, res, next) => {
  try {
    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const now = new Date();
    const actorName = formatClinicianName(req.user);
    const reason = req.body?.reason ? String(req.body.reason).trim() : 'Urgent manual escalation requested by bedside nurse.';

    const latestVitalsWhere = { patientId: alert.patientId };
    if (alert.admissionId) latestVitalsWhere.admissionId = alert.admissionId;
    const latestVitalsLog = await NurseLog.findOne({
      where: latestVitalsWhere,
      order: [['createdAt', 'DESC']],
    });

    if (latestVitalsLog) {
      const vitalsSnapshot = {
        bloodPressure: latestVitalsLog.bloodPressure || null,
        heartRate: latestVitalsLog.heartRate ?? latestVitalsLog.pulseRate ?? null,
        respiratoryRate: latestVitalsLog.respiratoryRate ?? null,
        temperature: latestVitalsLog.temperature ?? null,
        spO2: latestVitalsLog.spO2 ?? latestVitalsLog.spo2 ?? null,
        notes: latestVitalsLog.notes || null,
        recordedAt: latestVitalsLog.createdAt
          ? new Date(latestVitalsLog.createdAt).toISOString()
          : now.toISOString(),
      };
      alert.vitalLogId = latestVitalsLog.id;
      alert.vitalsSnapshot = vitalsSnapshot;
    }

    alert.escalatedLevel = (alert.escalatedLevel || 0) + 1;
    alert.escalatedAt = now;
    alert.escalatedTo = alert.Doctor?.User?.name ? `Dr. ${alert.Doctor.User.name.replace(/^Dr\.?\s*/i, '')}` : 'Attending Physician';

    const history = Array.isArray(alert.statusHistory) ? [...alert.statusHistory] : [];
    history.push({
      status: alert.status,
      action: 'Manual Escalation to Responsible Doctor',
      userId: req.user.id,
      userName: actorName,
      role: req.user.role,
      notes: reason,
      timestamp: now.toISOString(),
    });
    alert.statusHistory = history;
    await alert.save();

    await dispatchAlertNotifications(alert, {
      patientName: alert.Patient?.User?.name || 'Patient',
      assignedDoctor: alert.Doctor || null,
      assignedNurse: null,
    });

    emitAlertUpdateToCareTeam(alert);

    res.json({
      success: true,
      message: `Alert escalated to ${alert.escalatedTo}`,
      data: alert,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/critical-alerts/rules
export const getAlertRules = async (req, res, next) => {
  try {
    await seedBaselineAlertRules();
    const rules = await AlertRule.findAll({ order: [['metric', 'ASC'], ['ageMin', 'ASC']] });
    res.json({ success: true, data: rules });
  } catch (error) {
    next(error);
  }
};

// POST /api/critical-alerts/rules
export const createAlertRule = async (req, res, next) => {
  try {
    const {
      ruleName,
      metric,
      alertType,
      criticalLow,
      criticalHigh,
      highLow,
      highHigh,
      unit,
      ageMin,
      ageMax,
      patientId,
      severity,
      approve,
    } = req.body;

    if (!ruleName || !metric || !alertType) {
      return res.status(400).json({ success: false, message: 'ruleName, metric, and alertType are required.' });
    }

    const canApprove = ['doctor', 'admin'].includes(req.user.role);
    const isApproved = Boolean(approve) && canApprove;
    const rule = await AlertRule.create({
      ruleName,
      metric,
      alertType,
      criticalLow: criticalLow ?? null,
      criticalHigh: criticalHigh ?? null,
      highLow: highLow ?? null,
      highHigh: highHigh ?? null,
      unit: unit || null,
      ageMin: ageMin ?? 0,
      ageMax: ageMax ?? 150,
      patientId: patientId || null,
      severity: severity || 'Critical',
      isApproved,
      approvedBy: isApproved ? formatClinicianName(req.user) : null,
      approvedAt: isApproved ? new Date() : null,
      isActive: true,
    });

    res.status(201).json({ success: true, data: rule });
  } catch (error) {
    next(error);
  }
};

// GET /api/critical-alerts/push/vapid-public-key
export const getWebPushKey = (req, res) => {
  res.json({ success: true, publicKey: getVapidPublicKey() });
};

// POST /api/critical-alerts/push/subscribe
export const subscribeWebPush = async (req, res, next) => {
  try {
    const { subscription } = req.body;
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ success: false, message: 'Valid PushSubscription object is required.' });
    }

    const existing = await PushSubscription.findOne({
      where: { userId: req.user.id, endpoint: subscription.endpoint },
    });

    if (existing) {
      existing.p256dh = subscription.keys.p256dh;
      existing.auth = subscription.keys.auth;
      await existing.save();
      return res.json({ success: true, data: existing });
    }

    const created = await PushSubscription.create({
      userId: req.user.id,
      role: req.user.role,
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
      userAgent: req.get('user-agent') || null,
    });

    res.status(201).json({ success: true, data: created });
  } catch (error) {
    next(error);
  }
};

const isDoctorMarkedUnavailable = (doc) =>
  typeof doc?.availability === 'string' &&
  /\b(unavailable|offline|off\s*duty|on\s*leave)\b/i.test(doc.availability);

const serializeDoctorForChat = (doc, isPrimary = false) => {
  if (!doc) return null;
  const rawName = doc.User?.name || 'Attending Physician';
  const displayName = /^Dr\.?/i.test(rawName) ? rawName : `Dr. ${rawName}`;
  const online = doc.userId ? isUserOnline(doc.userId) : false;
  const available = online && !isDoctorMarkedUnavailable(doc);
  return {
    id: doc.id,
    userId: doc.userId,
    name: displayName,
    specialization: doc.specialization || 'Attending Physician',
    isPrimary,
    isOnline: online,
    isAvailable: available,
  };
};

const resolveCareTeamChatContext = async (alert) => {
  // 1. Identify the doctor who prescribed the medicines or ordered admission
  let primaryDoctorId = null;

  const latestRx = await Prescription.findOne({
    where: { patientId: alert.patientId },
    order: [['createdAt', 'DESC']],
  });
  if (latestRx?.doctorId) {
    primaryDoctorId = latestRx.doctorId;
  } else if (alert.assignedDoctorId) {
    primaryDoctorId = alert.assignedDoctorId;
  } else {
    const latestAppt = await Appointment.findOne({
      where: { patientId: alert.patientId },
      order: [['appointmentDate', 'DESC'], ['createdAt', 'DESC']],
    });
    if (latestAppt?.doctorId) {
      primaryDoctorId = latestAppt.doctorId;
    }
  }

  let primaryDoctorRecord = null;
  if (primaryDoctorId) {
    primaryDoctorRecord = await Doctor.findByPk(primaryDoctorId, {
      include: [{ model: User, attributes: ['id', 'name', 'email'] }],
    });
  }

  const primaryDoctor = serializeDoctorForChat(primaryDoctorRecord, true);
  const primaryDoctorAvailable = Boolean(primaryDoctor?.isAvailable);

  // 2. If primary prescribing/admitting doctor is unavailable, find other available doctors
  let coveringDoctors = [];
  if (!primaryDoctorAvailable) {
    const approvedDoctors = await Doctor.findAll({
      where: { status: 'Approved' },
      include: [{ model: User, attributes: ['id', 'name', 'email'] }],
    });
    coveringDoctors = approvedDoctors
      .filter((d) => !primaryDoctorRecord || d.id !== primaryDoctorRecord.id)
      .map((d) => serializeDoctorForChat(d, false))
      .filter((d) => d && !isDoctorMarkedUnavailable(approvedDoctors.find((x) => x.id === d.id)))
      .sort((a, b) => Number(b.isAvailable) - Number(a.isAvailable));
  }

  return {
    primaryDoctor,
    primaryDoctorAvailable,
    coveringDoctors,
  };
};

// GET /api/critical-alerts/:id/chat
export const getCareTeamChat = async (req, res, next) => {
  try {
    const { alert, doctor, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const { primaryDoctor, primaryDoctorAvailable, coveringDoctors } = await resolveCareTeamChatContext(alert);

    const requestedDoctorId = req.query.doctorId || null;
    let activeDoctor = primaryDoctor;
    if (req.user.role === 'doctor' && doctor) {
      const selfDoc = await Doctor.findByPk(doctor.id, {
        include: [{ model: User, attributes: ['id', 'name', 'email'] }],
      });
      activeDoctor = serializeDoctorForChat(selfDoc, primaryDoctor?.id === doctor.id);
    } else if (!primaryDoctorAvailable && requestedDoctorId) {
      const matched = coveringDoctors.find((d) => d.id === requestedDoctorId);
      if (matched) activeDoctor = matched;
    } else if (!primaryDoctorAvailable && !primaryDoctor && coveringDoctors.length > 0) {
      activeDoctor = coveringDoctors[0];
    }

    const whereMsg = { alertId: alert.id };
    if (activeDoctor?.id) {
      whereMsg.doctorId = activeDoctor.id;
    }

    const messages = await CareTeamMessage.findAll({
      where: whereMsg,
      order: [['createdAt', 'ASC']],
      limit: 100,
    });

    res.json({
      success: true,
      data: {
        messages,
        primaryDoctor,
        primaryDoctorAvailable,
        activeDoctor,
        coveringDoctors,
      },
    });
  } catch (error) {
    next(error);
  }
};

const isActionableDoctorInstruction = (text) => {
  const normalized = String(text || '').trim().toLowerCase();
  if (!normalized || normalized.length < 4) return false;
  if (/^(ok|okay|thanks|thank you|noted|hi|hello|yes|no|sure|alright)[.!?\s]*$/i.test(normalized)) {
    return false;
  }
  return /\b(check|monitor|give|administer|inform|notify|record|measure|assess|repeat|observe|update|verify|prepare|start|stop|call|keep|take|send|fever|temp|temperature|bp|hr|heart|pulse|spo2|oxygen|o2|ecg|iv|fluid|water|med|medication|tablet|dose|ml|mg|bpm|every)\b/i.test(normalized);
};

// POST /api/critical-alerts/:id/chat
export const sendCareTeamMessage = async (req, res, next) => {
  try {
    const { alert, doctor, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const text = String(req.body?.message || '').trim();
    if (!text) {
      return res.status(400).json({ success: false, message: 'Message text is required.' });
    }

    const { primaryDoctor, primaryDoctorAvailable, coveringDoctors } = await resolveCareTeamChatContext(alert);
    const requestedDoctorId = req.body?.doctorId || null;

    let targetDoctor = primaryDoctor;
    let isCoveringDoctor = false;

    if (req.user.role === 'nurse') {
      if (primaryDoctorAvailable) {
        if (requestedDoctorId && primaryDoctor && requestedDoctorId !== primaryDoctor.id) {
          return res.status(403).json({
            success: false,
            message: `Chat is restricted to ${primaryDoctor.name} (the prescribing & admitting doctor) while they are available.`,
          });
        }
        targetDoctor = primaryDoctor;
      } else {
        // Primary doctor is unavailable -> allow chatting with an available covering doctor
        if (requestedDoctorId && primaryDoctor && requestedDoctorId === primaryDoctor.id) {
          targetDoctor = primaryDoctor;
        } else if (requestedDoctorId) {
          const found = coveringDoctors.find((d) => d.id === requestedDoctorId);
          if (!found) {
            return res.status(404).json({ success: false, message: 'Selected covering doctor not found or unavailable.' });
          }
          targetDoctor = found;
          isCoveringDoctor = true;
        } else if (coveringDoctors.length > 0 && coveringDoctors[0].isAvailable) {
          targetDoctor = coveringDoctors[0];
          isCoveringDoctor = true;
        } else if (!primaryDoctor && coveringDoctors.length > 0) {
          targetDoctor = coveringDoctors[0];
          isCoveringDoctor = true;
        }
      }
    } else if (req.user.role === 'doctor' && doctor) {
      targetDoctor = {
        id: doctor.id,
        userId: req.user.id,
        name: formatClinicianName(req.user),
      };
      isCoveringDoctor = Boolean(primaryDoctor && primaryDoctor.id !== doctor.id);
    }

    if (!targetDoctor?.id) {
      return res.status(400).json({
        success: false,
        message: 'No prescribing, admitting, or covering doctor is currently available for this patient.',
      });
    }

    const senderName = formatClinicianName(req.user);
    const explicitFalse = req.body?.requiresAction === false;
    const requiresAction = req.user.role === 'doctor' && !explicitFalse && (
      Boolean(req.body?.requiresAction || req.body?.taskText) || isActionableDoctorInstruction(text)
    );
    const taskText = requiresAction
      ? String(req.body?.taskText || text).trim().slice(0, 250)
      : null;

    const created = await CareTeamMessage.create({
      alertId: alert.id,
      patientId: alert.patientId,
      doctorId: targetDoctor.id,
      senderUserId: req.user.id,
      senderName,
      senderRole: req.user.role,
      message: text,
      isCoveringDoctor,
      requiresAction,
      taskText,
      taskStatus: requiresAction ? 'Pending' : null,
    });

    if (requiresAction && taskText) {
      const now = new Date();
      const existingOrders = alert.interimOrders && typeof alert.interimOrders === 'object'
        ? JSON.parse(JSON.stringify(alert.interimOrders))
        : { medications: [], checklist: [], etaNote: '' };
      const existingChecklist = Array.isArray(existingOrders.checklist) ? existingOrders.checklist : [];
      const newCheckId = `chk-msg-${created.id}`;
      if (!existingChecklist.some((c) => c.id === newCheckId || c.sourceMessageId === created.id)) {
        existingChecklist.push({
          id: newCheckId,
          task: taskText,
          completed: false,
          completedBy: null,
          completedAt: null,
          sourceMessageId: created.id,
        });
      }
      alert.interimOrders = {
        ...existingOrders,
        medications: Array.isArray(existingOrders.medications) ? existingOrders.medications : [],
        checklist: existingChecklist,
        orderedBy: existingOrders.orderedBy || senderName,
        orderedAt: existingOrders.orderedAt || now.toISOString(),
      };
      await alert.save();
      emitAlertUpdateToCareTeam(alert);
    }

    if (req.user.role === 'doctor' && alert.status !== 'Under Review') {
      const now = new Date();
      alert.status = 'Under Review';
      if (!alert.acknowledgedAt) {
        alert.acknowledgedBy = senderName;
        alert.acknowledgedByUserId = req.user.id;
        alert.acknowledgedAt = now;
      }
      alert.resolvedBy = null;
      alert.resolvedByUserId = null;
      alert.resolvedAt = null;
      await alert.save();
      emitAlertUpdateToCareTeam(alert);
    }

    const socketPayload = {
      alertId: alert.id,
      doctorId: targetDoctor.id,
      message: created,
    };

    if (targetDoctor.userId) {
      emitToUser(targetDoctor.userId, 'care_team:message', socketPayload);
    }
    if (alert.Nurse?.userId) {
      emitToUser(alert.Nurse.userId, 'care_team:message', socketPayload);
    }

    res.status(201).json({
      success: true,
      data: created,
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/critical-alerts/:id/chat/:messageId/verify
export const verifyCareTeamTask = async (req, res, next) => {
  try {
    const { alert, errorStatus, errorMessage } = await resolveAuthorizedAlert(req, req.params.id);
    if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

    const msg = await CareTeamMessage.findOne({
      where: { id: req.params.messageId, alertId: alert.id },
    });
    if (!msg) {
      return res.status(404).json({ success: false, message: 'Care team instruction not found.' });
    }

    const now = new Date();
    const actorName = formatClinicianName(req.user);
    const nextStatus = msg.taskStatus === 'Verified' ? 'Pending' : 'Verified';

    msg.requiresAction = true;
    msg.taskStatus = nextStatus;
    msg.verifiedBy = nextStatus === 'Verified' ? actorName : null;
    msg.verifiedAt = nextStatus === 'Verified' ? now : null;
    await msg.save();

    if (alert.interimOrders && typeof alert.interimOrders === 'object') {
      const orders = JSON.parse(JSON.stringify(alert.interimOrders));
      if (Array.isArray(orders.checklist)) {
        const linkedItem = orders.checklist.find((c) => c.sourceMessageId === msg.id || c.id === `chk-msg-${msg.id}`);
        if (linkedItem) {
          linkedItem.completed = nextStatus === 'Verified';
          linkedItem.completedBy = nextStatus === 'Verified' ? actorName : null;
          linkedItem.completedAt = nextStatus === 'Verified' ? now.toISOString() : null;
          alert.interimOrders = orders;
        }
      }
    }

    const history = Array.isArray(alert.statusHistory) ? [...alert.statusHistory] : [];
    history.push({
      status: alert.status,
      action: nextStatus === 'Verified'
        ? `Nurse Task Verified: ${msg.taskText || msg.message}`
        : `Nurse Task Reopened: ${msg.taskText || msg.message}`,
      userId: req.user.id,
      userName: actorName,
      role: req.user.role,
      timestamp: now.toISOString(),
    });
    alert.statusHistory = history;
    await alert.save();
    await syncInterimOrdersToSiblingAlerts(alert);
    emitAlertUpdateToCareTeam(alert);

    const targetDoctor = await Doctor.findByPk(msg.doctorId);
    const socketPayload = {
      alertId: alert.id,
      doctorId: msg.doctorId,
      message: msg,
    };

    if (targetDoctor?.userId) {
      emitToUser(targetDoctor.userId, 'care_team:task_verified', socketPayload);
    }
    if (alert.Nurse?.userId) {
      emitToUser(alert.Nurse.userId, 'care_team:task_verified', socketPayload);
    }

    res.json({
      success: true,
      message: nextStatus === 'Verified' ? `Task verified and sent to doctor.` : 'Task marked pending.',
      data: msg,
    });
  } catch (error) {
    next(error);
  }
};
