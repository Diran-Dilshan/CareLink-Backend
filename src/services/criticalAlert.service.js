import cron from 'node-cron';
import * as webpush from 'web-push';
import { Op } from 'sequelize';
import {
  AlertRule,
  CriticalAlert,
  NotificationDelivery,
  PushSubscription,
  Patient,
  Doctor,
  Nurse,
  Appointment,
  Prescription,
  User,
  HealthUpdate,
  NurseLog,
} from '../models/index.js';
import { emitToUser, emitToAdmins } from './realtime.service.js';
import { sendCriticalAlertSms } from './sms.service.js';
import { DEFAULT_TIMEZONE } from './medicationReminder.service.js';

const MAX_DELIVERY_RETRIES = 3;
const DEFAULT_ESCALATION_MINUTES = Number(process.env.CRITICAL_ALERT_ESCALATION_MINUTES || 10);

let alertMonitorTask = null;

// Configure Web Push VAPID keys if present in environment
let webPushConfigured = false;
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || 'mailto:alerts@carelink.hospital',
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
    webPushConfigured = true;
  } catch (err) {
    console.warn('[WebPush] VAPID configuration skipped:', err.message);
  }
}

export const getVapidPublicKey = () => process.env.VAPID_PUBLIC_KEY || null;

/**
 * Seed clinically-approved baselines when the table is empty; safely advance untouched built-ins.
 * Patient-specific and clinician-customized rules remain authoritative.
 */
export const seedBaselineAlertRules = async () => {
  const count = await AlertRule.count();

  const approvedAt = new Date();
  const baselineRules = [
    {
      ruleName: 'Adult SpO2 Critical Hypoxemia',
      metric: 'spO2',
      alertType: 'Low SpO2',
      criticalLow: 90,
      criticalHigh: 100,
      highLow: 95,
      unit: '%',
      ageMin: 0,
      ageMax: 150,
      severity: 'Critical',
      isApproved: true,
      approvedBy: 'CareLink Clinical Governance Board',
      approvedAt,
      isActive: true,
    },
    {
      ruleName: 'Adult Heart Rate Abnormalities',
      metric: 'heartRate',
      alertType: 'Abnormal Heart Rate',
      criticalLow: 45,
      criticalHigh: 130,
      highLow: 50,
      highHigh: 120,
      unit: 'bpm',
      ageMin: 13,
      ageMax: 150,
      severity: 'Critical',
      isApproved: true,
      approvedBy: 'CareLink Clinical Governance Board',
      approvedAt,
      isActive: true,
    },
    {
      ruleName: 'Pediatric Heart Rate Abnormalities',
      metric: 'heartRate',
      alertType: 'Pediatric Abnormal Heart Rate',
      criticalLow: 60,
      criticalHigh: 160,
      highLow: 70,
      highHigh: 145,
      unit: 'bpm',
      ageMin: 0,
      ageMax: 12,
      severity: 'Critical',
      isApproved: true,
      approvedBy: 'CareLink Clinical Governance Board',
      approvedAt,
      isActive: true,
    },
    {
      ruleName: 'Adult Systolic Blood Pressure Crisis',
      metric: 'systolicBp',
      alertType: 'Abnormal BP',
      criticalLow: 85,
      criticalHigh: 180,
      highLow: 90,
      highHigh: 140,
      unit: 'mmHg',
      ageMin: 13,
      ageMax: 150,
      severity: 'Critical',
      isApproved: true,
      approvedBy: 'CareLink Clinical Governance Board',
      approvedAt,
      isActive: true,
    },
    {
      ruleName: 'Adult Diastolic Blood Pressure Crisis',
      metric: 'diastolicBp',
      alertType: 'Abnormal BP',
      criticalLow: 50,
      criticalHigh: 120,
      highLow: 60,
      highHigh: 90,
      unit: 'mmHg',
      ageMin: 13,
      ageMax: 150,
      severity: 'Critical',
      isApproved: true,
      approvedBy: 'CareLink Clinical Governance Board',
      approvedAt,
      isActive: true,
    },
    {
      ruleName: 'Respiratory Rate Distress',
      metric: 'respiratoryRate',
      alertType: 'Abnormal Respiratory Rate',
      criticalLow: 8,
      criticalHigh: 30,
      highLow: 12,
      highHigh: 20,
      unit: 'breaths/min',
      ageMin: 13,
      ageMax: 150,
      severity: 'Critical',
      isApproved: true,
      approvedBy: 'CareLink Clinical Governance Board',
      approvedAt,
      isActive: true,
    },
    {
      ruleName: 'Body Temperature Hyperpyrexia / Hypothermia',
      metric: 'temperature',
      alertType: 'Abnormal Body Temperature',
      criticalLow: 95.0,
      criticalHigh: 103.0,
      highLow: 97.0,
      highHigh: 99.5,
      unit: '°F',
      ageMin: 0,
      ageMax: 150,
      severity: 'Critical',
      isApproved: true,
      approvedBy: 'CareLink Clinical Governance Board',
      approvedAt,
      isActive: true,
    },
    {
      ruleName: 'Pediatric Respiratory Rate Distress',
      metric: 'respiratoryRate',
      alertType: 'Abnormal Respiratory Rate',
      criticalLow: 12,
      criticalHigh: 45,
      highLow: 16,
      highHigh: 35,
      unit: 'breaths/min',
      ageMin: 0,
      ageMax: 12,
      severity: 'Critical',
      isApproved: true,
      approvedBy: 'CareLink Clinical Governance Board',
      approvedAt,
      isActive: true,
    },
    {
      ruleName: 'Pediatric Systolic Blood Pressure Crisis',
      metric: 'systolicBp',
      alertType: 'Abnormal BP',
      criticalLow: 70,
      criticalHigh: 140,
      highLow: 80,
      highHigh: 125,
      unit: 'mmHg',
      ageMin: 0,
      ageMax: 12,
      severity: 'Critical',
      isApproved: true,
      approvedBy: 'CareLink Clinical Governance Board',
      approvedAt,
      isActive: true,
    },
    {
      ruleName: 'Pediatric Diastolic Blood Pressure Crisis',
      metric: 'diastolicBp',
      alertType: 'Abnormal BP',
      criticalLow: 40,
      criticalHigh: 95,
      highLow: 50,
      highHigh: 85,
      unit: 'mmHg',
      ageMin: 0,
      ageMax: 12,
      severity: 'Critical',
      isApproved: true,
      approvedBy: 'CareLink Clinical Governance Board',
      approvedAt,
      isActive: true,
    },
  ];

  if (count === 0) {
    await AlertRule.bulkCreate(baselineRules, { ignoreDuplicates: true });
    return;
  }

  const baselineApprover = 'CareLink Clinical Governance Board';
  const legacyThresholds = {
    'Adult SpO2 Critical Hypoxemia': { criticalLow: 90, criticalHigh: null, highLow: 93, highHigh: null },
    'Adult Systolic Blood Pressure Crisis': { criticalLow: 85, criticalHigh: 180, highLow: 90, highHigh: 160 },
    'Adult Diastolic Blood Pressure Crisis': { criticalLow: 50, criticalHigh: 115, highLow: 55, highHigh: 100 },
    'Respiratory Rate Distress': { criticalLow: 8, criticalHigh: 30, highLow: 10, highHigh: 24 },
    'Body Temperature Hyperpyrexia / Hypothermia': { criticalLow: 95, criticalHigh: 103, highLow: 96, highHigh: 101 },
  };
  const rulesByName = new Map(
    (await AlertRule.findAll({
      where: {
        ruleName: { [Op.in]: Object.keys(legacyThresholds) },
        patientId: null,
      },
    })).map((rule) => [rule.ruleName, rule])
  );
  for (const baseline of baselineRules) {
    const rule = rulesByName.get(baseline.ruleName);
    const legacy = legacyThresholds[baseline.ruleName];
    if (!rule || !legacy || !rule.isActive || !rule.isApproved || rule.approvedBy !== baselineApprover) continue;

    const isUnmodifiedBaseline = Object.entries(legacy).every(([key, value]) => {
      const current = rule[key];
      return value === null ? current === null || current === undefined : Number(current) === value;
    });
    if (!isUnmodifiedBaseline) continue;

    await rule.update({
      criticalLow: baseline.criticalLow,
      criticalHigh: baseline.criticalHigh,
      highLow: baseline.highLow,
      highHigh: baseline.highHigh,
    });
  }

  // Ensure baseline SpO2 rule also flags supra-100% erroneous/abnormal values when criticalHigh was left null
  const spo2Baseline = await AlertRule.findOne({
    where: {
      ruleName: 'Adult SpO2 Critical Hypoxemia',
      patientId: null,
      approvedBy: baselineApprover,
      isActive: true,
    },
  });
  if (spo2Baseline && (spo2Baseline.criticalHigh === null || spo2Baseline.criticalHigh === undefined)) {
    await spo2Baseline.update({ criticalHigh: 100 });
  }

  const existingBaselineRules = await AlertRule.findAll({
    where: {
      ruleName: { [Op.in]: baselineRules.map((rule) => rule.ruleName) },
      patientId: null,
    },
    attributes: ['ruleName'],
  });
  const existingBaselineNames = new Set(existingBaselineRules.map((rule) => rule.ruleName));
  const activeGlobalRules = await AlertRule.findAll({
    where: { isApproved: true, isActive: true, patientId: null },
    attributes: ['metric', 'ageMin', 'ageMax'],
  });
  const missingBaselineRules = baselineRules.filter((baseline) => {
    if (existingBaselineNames.has(baseline.ruleName)) return false;
    return !activeGlobalRules.some((rule) =>
      rule.metric === baseline.metric
      && Number(rule.ageMin ?? 0) <= Number(baseline.ageMax ?? 150)
      && Number(rule.ageMax ?? 150) >= Number(baseline.ageMin ?? 0)
    );
  });
  if (missingBaselineRules.length > 0) {
    await AlertRule.bulkCreate(missingBaselineRules, { ignoreDuplicates: true });
  }
};

/**
 * Parse bloodPressure string ("156/94" or "180/115 mmHg") into { systolic, diastolic }
 */
export const parseBloodPressure = (bpStr) => {
  if (!bpStr) return { systolic: null, diastolic: null };
  const numberPattern = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?';
  const match = String(bpStr).replace(/,/g, '').match(new RegExp(`(${numberPattern})\\s*\\/\\s*(${numberPattern})`, 'i'));
  if (!match) return { systolic: null, diastolic: null };
  return {
    systolic: Number(match[1]),
    diastolic: Number(match[2]),
  };
};

const parseVitalNumber = (value) => {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const match = String(value).replace(/,/g, '').trim().match(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i);
  if (!match) return null;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
};

const crossesRuleThreshold = (metric, thresholdType, value, threshold) => {
  if (threshold === null || threshold === undefined || !Number.isFinite(Number(threshold))) return false;
  const limit = Number(threshold);

  if (metric === 'respiratoryRate' || metric === 'spO2') {
    return thresholdType.endsWith('Low') ? value < limit : value > limit;
  }
  if (metric === 'temperature') {
    if (thresholdType === 'criticalHigh') return value >= limit;
    return thresholdType.endsWith('Low') ? value < limit : value > limit;
  }

  return thresholdType.endsWith('Low') ? value <= limit : value >= limit;
};

const thresholdOperator = (metric, thresholdType) => {
  if ((metric === 'respiratoryRate' || metric === 'spO2')
    && (thresholdType.endsWith('Low') || thresholdType.endsWith('High'))) {
    return thresholdType.endsWith('Low') ? '<' : '>';
  }
  if (metric === 'temperature') {
    if (thresholdType === 'criticalHigh') return '≥';
    if (thresholdType.endsWith('Low') || thresholdType.endsWith('High')) return thresholdType.endsWith('Low') ? '<' : '>';
  }
  return thresholdType.endsWith('Low') ? '≤' : '≥';
};
/**
 * Evaluate vital readings strictly against approved, active AlertRules in DB
 * (supporting age-appropriate and patient-specific rule overrides).
 */
export const evaluateVitalReadings = async ({
  patientId,
  patientAge = 35,
  bloodPressure,
  heartRate,
  respiratoryRate,
  temperature,
  spO2,
  notes = '',
}) => {
  const age = Number.isFinite(Number(patientAge)) ? Number(patientAge) : 35;

  // Load ONLY clinically approved and active rules
  const allApprovedRules = await AlertRule.findAll({
    where: {
      isApproved: true,
      isActive: true,
      [Op.or]: [
        { patientId: patientId || null },
        { patientId: null },
      ],
    },
  });

  // Select best matching rule per metric (patient-specific overrides age-range rules)
  const ruleByMetric = new Map();
  for (const rule of allApprovedRules) {
    const isPatientSpecific = Boolean(patientId && rule.patientId === patientId);
    const matchesAge = age >= (rule.ageMin ?? 0) && age <= (rule.ageMax ?? 150);
    if (!isPatientSpecific && !matchesAge) continue;

    const existing = ruleByMetric.get(rule.metric);
    if (!existing || (isPatientSpecific && !existing.patientId)) {
      ruleByMetric.set(rule.metric, rule);
    }
  }

  const { systolic, diastolic } = parseBloodPressure(bloodPressure);
  const metrics = {
    spO2: parseVitalNumber(spO2),
    heartRate: parseVitalNumber(heartRate),
    systolicBp: systolic,
    diastolicBp: diastolic,
    respiratoryRate: parseVitalNumber(respiratoryRate),
    temperature: parseVitalNumber(temperature),
  };

  const breaches = [];

  for (const [metricKey, val] of Object.entries(metrics)) {
    if (val === null || Number.isNaN(val)) continue;
    const rule = ruleByMetric.get(metricKey);
    if (!rule) continue;

    let severity = null;
    let direction = null;

    if (crossesRuleThreshold(metricKey, 'criticalLow', val, rule.criticalLow)) {
      severity = 'Critical';
      direction = `critically low (${thresholdOperator(metricKey, 'criticalLow')} ${rule.criticalLow}${rule.unit || ''})`;
    } else if (crossesRuleThreshold(metricKey, 'criticalHigh', val, rule.criticalHigh)) {
      severity = 'Critical';
      direction = `critically high (${thresholdOperator(metricKey, 'criticalHigh')} ${rule.criticalHigh}${rule.unit || ''})`;
    } else if (crossesRuleThreshold(metricKey, 'highLow', val, rule.highLow)) {
      severity = 'Warning';
      direction = `below normal threshold (${thresholdOperator(metricKey, 'highLow')} ${rule.highLow}${rule.unit || ''})`;
    } else if (crossesRuleThreshold(metricKey, 'highHigh', val, rule.highHigh)) {
      severity = 'Warning';
      direction = `above normal threshold (${thresholdOperator(metricKey, 'highHigh')} ${rule.highHigh}${rule.unit || ''})`;
    }

    if (severity) {
      const valueDisplay =
        metricKey === 'systolicBp' || metricKey === 'diastolicBp'
          ? `${bloodPressure} mmHg`
          : `${val}${rule.unit ? ` ${rule.unit}` : ''}`;

      // Merge systolic/diastolic into a single Abnormal BP breach if both breached
      const existingSameType = breaches.find((b) => b.alertType === rule.alertType);
      if (existingSameType) {
        if (severity === 'Critical') existingSameType.severity = 'Critical';
        continue;
      }

      breaches.push({
        alertType: rule.alertType,
        severity,
        metric: metricKey,
        recordedValue: valueDisplay,
        ruleName: rule.ruleName,
        message: `${rule.alertType} detected: ${valueDisplay} is ${direction} (Rule: ${rule.ruleName}).`,
      });
    }
  }

  // Clinical distress keywords in nursing observations (non-AI deterministic clinical safety check)
  if (notes && /\b(unresponsive|cardiac arrest|code blue|severe chest pain|cyanosis|seizure|respiratory distress|unconscious)\b/i.test(notes)) {
    breaches.push({
      alertType: 'Urgent Nursing Observation',
      severity: 'Critical',
      metric: 'observation',
      recordedValue: String(notes).trim().slice(0, 140),
      ruleName: 'Clinical Distress Observation Protocol',
      message: `Urgent nursing clinical observation reported: "${String(notes).trim()}"`,
    });
  }

  return breaches;
};

/**
 * Identify the responsible Doctor and assigned Nurse for a given patient.
 */
export const resolveCareTeamForPatient = async (patientId, { admission = null, fallbackNurseUserId = null } = {}) => {
  let assignedDoctor = null;
  let assignedNurse = null;

  // 1. Check admission record first if available
  if (admission?.doctorId) {
    assignedDoctor = await Doctor.findByPk(admission.doctorId, {
      include: [{ model: User, attributes: ['id', 'name', 'email'] }],
    });
  }
  const admissionNurseId = admission?.assignedNurseId || admission?.nurseId;
  if (admissionNurseId) {
    assignedNurse = await Nurse.findByPk(admissionNurseId, {
      include: [{ model: User, attributes: ['id', 'name', 'email'] }],
    });
  }

  // 2. Fallback to latest Appointment for this patient to find responsible Doctor
  if (!assignedDoctor && patientId) {
    const latestApt = await Appointment.findOne({
      where: { patientId },
      order: [['appointmentDate', 'DESC'], ['createdAt', 'DESC']],
      include: [
        { model: Doctor, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
      ],
    });
    if (latestApt?.Doctor) {
      assignedDoctor = latestApt.Doctor;
    }
  }

  // 3. Fallback to latest Prescription for responsible Doctor
  if (!assignedDoctor && patientId) {
    const latestRx = await Prescription.findOne({
      where: { patientId },
      order: [['createdAt', 'DESC']],
      include: [
        { model: Doctor, include: [{ model: User, attributes: ['id', 'name', 'email'] }] },
      ],
    });
    if (latestRx?.Doctor) {
      assignedDoctor = latestRx.Doctor;
    }
  }

  // 4. Resolve reporting nurse profile if assignedNurse wasn't specified on admission
  if (!assignedNurse && fallbackNurseUserId) {
    assignedNurse = await Nurse.findOne({
      where: { userId: fallbackNurseUserId },
      include: [{ model: User, attributes: ['id', 'name', 'email'] }],
    });
  }

  return { assignedDoctor, assignedNurse };
};

/**
 * Send browser Web Push notifications to all stored subscriptions for a user
 */
const defaultWebPushSender = async (userId, payload) => {
  const subs = await PushSubscription.findAll({ where: { userId } });
  if (subs.length === 0) {
    return { delivered: false, skipped: true, reason: 'No active browser push subscription' };
  }
  if (!webPushConfigured) {
    return { delivered: false, skipped: true, reason: 'VAPID keys not configured in .env' };
  }

  let anySuccess = false;
  let lastError = null;
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        JSON.stringify(payload)
      );
      anySuccess = true;
    } catch (err) {
      lastError = err.message;
      // Remove expired/unsubscribed browser endpoints (HTTP 410 / 404)
      if (err.statusCode === 410 || err.statusCode === 404) {
        await sub.destroy();
      }
    }
  }
  return anySuccess
    ? { delivered: true }
    : { delivered: false, skipped: false, reason: lastError || 'Web Push delivery failed' };
};

/**
 * Dispatch real-time Socket.IO + Web Push + optional SMS fallback for a CriticalAlert
 * and persist every attempt in NotificationDeliveries.
 */
export const dispatchAlertNotifications = async (
  alert,
  {
    patientName = 'Patient',
    assignedDoctor = null,
    assignedNurse = null,
    socketEmitter = emitToUser,
    pushSender = defaultWebPushSender,
    smsSender = sendCriticalAlertSms,
  } = {}
) => {
  const now = new Date();
  const payload = {
    id: alert.id,
    patientId: alert.patientId,
    patientName,
    admissionId: alert.admissionId,
    ward: alert.ward || 'Outpatient',
    alertType: alert.alertType,
    severity: alert.severity,
    message: alert.message,
    recordedValue: alert.recordedValue,
    vitalsSnapshot: alert.vitalsSnapshot,
    reportedByName: alert.reportedByName,
    status: alert.status,
    assignedDoctorId: alert.assignedDoctorId,
    assignedNurseId: alert.assignedNurseId,
    createdAt: alert.createdAt,
  };

  const deliveries = [];
  const recipients = [];

  if (assignedDoctor?.userId) {
    recipients.push({
      userId: assignedDoctor.userId,
      role: 'doctor',
      name: assignedDoctor.User?.name ? `Dr. ${assignedDoctor.User.name.replace(/^Dr\.?\s*/i, '')}` : 'Doctor',
      phone: assignedDoctor.phone || null,
    });
  }
  if (assignedNurse?.userId) {
    recipients.push({
      userId: assignedNurse.userId,
      role: 'nurse',
      name: assignedNurse.User?.name || 'Nurse',
      phone: assignedNurse.phone || null,
    });
  }

  for (const recipient of recipients) {
    // 1. Socket.IO Real-Time Delivery (private user room only!)
    const socketDedupKey = `${alert.id}:${recipient.userId}:SOCKET_IO`;
    const alreadySocketSent = await NotificationDelivery.findOne({
      where: { dedupKey: socketDedupKey, deliveryStatus: 'Delivered' },
    });

    let socketDelivered = Boolean(alreadySocketSent);
    if (!alreadySocketSent) {
      const emitResult = socketEmitter(recipient.userId, 'critical_alert:new', payload);
      socketDelivered = Boolean(emitResult?.delivered);

      const deliveryRow = await NotificationDelivery.create({
        alertId: alert.id,
        recipientUserId: recipient.userId,
        recipientRole: recipient.role,
        channel: 'SOCKET_IO',
        deliveryStatus: socketDelivered ? 'Delivered' : 'Failed',
        attemptCount: 1,
        lastAttemptAt: now,
        deliveredAt: socketDelivered ? now : null,
        errorDetails: socketDelivered ? null : emitResult?.reason || 'Socket.IO client offline',
        dedupKey: socketDedupKey,
      });
      deliveries.push(deliveryRow);
    }

    // 2. Web Push (for closed browser tabs / background clinicians)
    const pushRes = await pushSender(recipient.userId, {
      title: `CareLink ${alert.severity} Alert: ${alert.alertType}`,
      body: `${patientName} (${alert.ward || 'Ward'}): ${alert.recordedValue || alert.message}`,
      alertId: alert.id,
      url: recipient.role === 'doctor' ? '/dashboard/doctor' : '/dashboard/nurse',
    });

    if (!pushRes.skipped) {
      const pushRow = await NotificationDelivery.create({
        alertId: alert.id,
        recipientUserId: recipient.userId,
        recipientRole: recipient.role,
        channel: 'WEB_PUSH',
        deliveryStatus: pushRes.delivered ? 'Delivered' : 'Failed',
        attemptCount: 1,
        lastAttemptAt: now,
        deliveredAt: pushRes.delivered ? now : null,
        errorDetails: pushRes.delivered ? null : pushRes.reason || 'Web Push error',
        dedupKey: `${alert.id}:${recipient.userId}:WEB_PUSH`,
      });
      deliveries.push(pushRow);
    }

    // 3. Optional SMS Fallback if responsible doctor's Socket.IO client is offline and phone is configured
    if (recipient.role === 'doctor' && !socketDelivered && recipient.phone) {
      const smsRes = await smsSender({
        phone: recipient.phone,
        recipientName: recipient.name,
        alertType: alert.alertType,
        severity: alert.severity,
        ward: alert.ward,
      });
      const smsRow = await NotificationDelivery.create({
        alertId: alert.id,
        recipientUserId: recipient.userId,
        recipientRole: recipient.role,
        channel: 'SMS',
        deliveryStatus: smsRes.sent || smsRes.simulated ? 'Delivered' : 'Failed',
        attemptCount: 1,
        lastAttemptAt: now,
        deliveredAt: smsRes.sent || smsRes.simulated ? now : null,
        errorDetails: smsRes.sent ? null : smsRes.reason || null,
        dedupKey: `${alert.id}:${recipient.userId}:SMS`,
      });
      deliveries.push(smsRow);
    }
  }

  return deliveries;
};

/**
 * Main entry point invoked when a nurse records or updates patient vitals.
 * Evaluates vitals against approved AlertRules, deduplicates ongoing alerts,
 * persists CriticalAlerts, and dispatches real-time notifications.
 */
export const evaluateAndCreateCriticalAlerts = async ({
  patient,
  nurseUser,
  admission = null,
  vitalLog = null,
  vitalsInput = {},
  socketEmitter = emitToUser,
  pushSender = defaultWebPushSender,
  smsSender = sendCriticalAlertSms,
}) => {
  if (!patient) return { alerts: [], breaches: [] };

  await seedBaselineAlertRules();

  const breaches = await evaluateVitalReadings({
    patientId: patient.id,
    patientAge: patient.age,
    bloodPressure: vitalsInput.bloodPressure,
    heartRate: vitalsInput.pulseRate ?? vitalsInput.heartRate,
    respiratoryRate: vitalsInput.respiratoryRate,
    temperature: vitalsInput.temperature,
    spO2: vitalsInput.spO2,
    notes: vitalsInput.notes,
  });

  const { assignedDoctor, assignedNurse } = await resolveCareTeamForPatient(patient.id, {
    admission,
    fallbackNurseUserId: nurseUser?.id || null,
  });

  const patientName = patient.User?.name || vitalsInput.patientName || 'Patient';
  const reporterName = nurseUser?.name || 'Assigned Nurse';
  const ward = admission?.ward || patient.room || 'Outpatient';
  const createdOrUpdatedAlerts = [];

  for (const breach of breaches) {
    const dedupKey = `${patient.id}:${breach.alertType}`;

    // Prevent duplicate active/open alerts for the same ongoing event
    const existingOpenAlert = await CriticalAlert.findOne({
      where: {
        dedupKey,
        status: { [Op.in]: ['Active', 'Acknowledged', 'Under Review'] },
      },
      order: [['createdAt', 'DESC']],
    });

    if (existingOpenAlert) {
      const recordedAt = new Date();
      const history = Array.isArray(existingOpenAlert.statusHistory) ? [...existingOpenAlert.statusHistory] : [];
      history.push({
        status: existingOpenAlert.status,
        action: 'Repeat Abnormal Reading Recorded',
        userId: nurseUser?.id || null,
        userName: reporterName,
        role: nurseUser?.role || 'nurse',
        recordedValue: breach.recordedValue,
        timestamp: recordedAt.toISOString(),
      });
      existingOpenAlert.recordedValue = breach.recordedValue;
      existingOpenAlert.severity = breach.severity;
      existingOpenAlert.message = breach.message;
      existingOpenAlert.vitalsSnapshot = {
        ...vitalsInput,
        recordedAt: recordedAt.toISOString(),
      };
      existingOpenAlert.admissionId = admission?.id || existingOpenAlert.admissionId;
      existingOpenAlert.vitalLogId = vitalLog?.id || existingOpenAlert.vitalLogId;
      existingOpenAlert.assignedDoctorId = assignedDoctor?.id || null;
      existingOpenAlert.assignedNurseId = assignedNurse?.id || null;
      existingOpenAlert.reportedByName = reporterName;
      existingOpenAlert.ward = ward;
      existingOpenAlert.statusHistory = history;
      await existingOpenAlert.save();

      const updatePayload = {
        ...existingOpenAlert.toJSON(),
        patientName,
        recordedAt: recordedAt.toISOString(),
      };
      for (const recipient of [assignedDoctor, assignedNurse]) {
        if (recipient?.userId) {
          socketEmitter(recipient.userId, 'critical_alert:updated', updatePayload);
        }
      }

      createdOrUpdatedAlerts.push({ alert: existingOpenAlert, isDuplicate: true });
      continue;
    }

    const now = new Date();
    const newAlert = await CriticalAlert.create({
      patientId: patient.id,
      admissionId: admission?.id || null,
      vitalLogId: vitalLog?.id || null,
      assignedDoctorId: assignedDoctor?.id || null,
      assignedNurseId: assignedNurse?.id || null,
      reportedByName: reporterName,
      ward,
      alertType: breach.alertType,
      severity: breach.severity,
      message: breach.message,
      recordedValue: breach.recordedValue,
      vitalsSnapshot: {
        bloodPressure: vitalsInput.bloodPressure ?? null,
        heartRate: vitalsInput.pulseRate ?? vitalsInput.heartRate ?? null,
        respiratoryRate: vitalsInput.respiratoryRate ?? null,
        temperature: vitalsInput.temperature ?? null,
        spO2: vitalsInput.spO2 ?? null,
        notes: vitalsInput.notes || null,
        recordedAt: now.toISOString(),
      },
      status: 'Active',
      statusHistory: [
        {
          status: 'Active',
          action: 'Alert Generated',
          userId: nurseUser?.id || null,
          userName: reporterName,
          role: nurseUser?.role || 'nurse',
          ruleName: breach.ruleName,
          timestamp: now.toISOString(),
        },
      ],
      dedupKey,
    });

    await dispatchAlertNotifications(newAlert, {
      patientName,
      assignedDoctor,
      assignedNurse,
      socketEmitter,
      pushSender,
      smsSender,
    });

    createdOrUpdatedAlerts.push({ alert: newAlert, isDuplicate: false });
  }

  // Continuously update vitalsSnapshot & latest recordedValue on any other open alerts for this patient
  const handledAlertTypes = new Set(breaches.map((b) => b.alertType));
  const otherOpenAlerts = await CriticalAlert.findAll({
    where: {
      patientId: patient.id,
      status: { [Op.in]: ['Active', 'Acknowledged', 'Under Review'] },
    },
  });

  const latestRecordedAt = new Date();
  const latestSnapshot = {
    bloodPressure: vitalsInput.bloodPressure ?? null,
    heartRate: vitalsInput.pulseRate ?? vitalsInput.heartRate ?? null,
    respiratoryRate: vitalsInput.respiratoryRate ?? null,
    temperature: vitalsInput.temperature ?? null,
    spO2: vitalsInput.spO2 ?? null,
    notes: vitalsInput.notes || null,
    recordedAt: latestRecordedAt.toISOString(),
  };

  for (const openAlert of otherOpenAlerts) {
    if (handledAlertTypes.has(openAlert.alertType)) continue;
    const typeLower = String(openAlert.alertType || '').toLowerCase();
    let updatedValue = openAlert.recordedValue;
    if (typeLower.includes('bp') || typeLower.includes('blood pressure')) {
      if (latestSnapshot.bloodPressure) updatedValue = `${latestSnapshot.bloodPressure} mmHg`;
    } else if (typeLower.includes('heart') || typeLower.includes('pulse')) {
      if (latestSnapshot.heartRate !== null) updatedValue = `${latestSnapshot.heartRate} bpm`;
    } else if (typeLower.includes('respiratory')) {
      if (latestSnapshot.respiratoryRate !== null) updatedValue = `${latestSnapshot.respiratoryRate} breaths/min`;
    } else if (typeLower.includes('temp')) {
      if (latestSnapshot.temperature !== null) updatedValue = `${latestSnapshot.temperature} °F`;
    } else if (typeLower.includes('spo2') || typeLower.includes('oxygen')) {
      if (latestSnapshot.spO2 !== null) updatedValue = `${latestSnapshot.spO2} %`;
    }

    openAlert.recordedValue = updatedValue;
    openAlert.vitalsSnapshot = latestSnapshot;
    openAlert.vitalLogId = vitalLog?.id || openAlert.vitalLogId;
    openAlert.admissionId = admission?.id || openAlert.admissionId;
    await openAlert.save();

    const updatePayload = {
      ...openAlert.toJSON(),
      patientName,
      recordedAt: latestRecordedAt.toISOString(),
    };
    for (const recipient of [assignedDoctor, assignedNurse]) {
      if (recipient?.userId) {
        socketEmitter(recipient.userId, 'critical_alert:updated', updatePayload);
      }
    }
  }

  return { alerts: createdOrUpdatedAlerts, breaches };
};

/**
 * Retry failed NotificationDeliveries AND escalate alerts unacknowledged past the configured window.
 */
export const processAlertRetriesAndEscalations = async ({
  now = new Date(),
  escalationMinutes = DEFAULT_ESCALATION_MINUTES,
  socketEmitter = emitToUser,
  adminEmitter = emitToAdmins,
  pushSender = defaultWebPushSender,
  smsSender = sendCriticalAlertSms,
} = {}) => {
  const summary = {
    retried: 0,
    recovered: 0,
    escalated: 0,
  };

  // 1. Retry failed deliveries (never silently discard failed notifications)
  const failedDeliveries = await NotificationDelivery.findAll({
    where: {
      deliveryStatus: { [Op.in]: ['Failed', 'Retrying'] },
      attemptCount: { [Op.lt]: MAX_DELIVERY_RETRIES },
    },
    include: [
      {
        model: CriticalAlert,
        include: [{ model: Patient, include: [{ model: User, attributes: ['name'] }] }],
      },
    ],
    limit: 50,
  });

  for (const delivery of failedDeliveries) {
    const alert = delivery.CriticalAlert;
    if (!alert || alert.status === 'Resolved') continue;

    summary.retried += 1;
    delivery.attemptCount += 1;
    delivery.lastAttemptAt = now;

    const patientName = alert.Patient?.User?.name || 'Patient';
    const payload = {
      id: alert.id,
      patientId: alert.patientId,
      patientName,
      ward: alert.ward,
      alertType: alert.alertType,
      severity: alert.severity,
      message: alert.message,
      recordedValue: alert.recordedValue,
      status: alert.status,
      retryAttempt: delivery.attemptCount,
      createdAt: alert.createdAt,
    };

    let succeeded = false;
    let errText = null;

    if (delivery.channel === 'SOCKET_IO') {
      const res = socketEmitter(delivery.recipientUserId, 'critical_alert:new', payload);
      succeeded = Boolean(res?.delivered);
      errText = res?.reason || 'Socket client still offline';
    } else if (delivery.channel === 'WEB_PUSH') {
      const res = await pushSender(delivery.recipientUserId, {
        title: `Retry: CareLink ${alert.severity} Alert`,
        body: `${patientName}: ${alert.alertType}`,
        alertId: alert.id,
      });
      succeeded = Boolean(res?.delivered);
      errText = res?.reason || 'Web Push retry failed';
    } else if (delivery.channel === 'SMS') {
      const doc = await Doctor.findOne({ where: { userId: delivery.recipientUserId }, include: [{ model: User, attributes: ['name'] }] });
      const res = await smsSender({
        phone: doc?.phone,
        recipientName: doc?.User?.name || 'Clinician',
        alertType: alert.alertType,
        severity: alert.severity,
        ward: alert.ward,
      });
      succeeded = Boolean(res?.sent || res?.simulated);
      errText = res?.reason || 'SMS retry failed';
    }

    if (succeeded) {
      delivery.deliveryStatus = 'Delivered';
      delivery.deliveredAt = now;
      delivery.errorDetails = null;
      summary.recovered += 1;
    } else {
      delivery.deliveryStatus = delivery.attemptCount < MAX_DELIVERY_RETRIES ? 'Retrying' : 'Failed';
      delivery.errorDetails = errText;
    }
    await delivery.save();
  }

  // 2. Escalate unacknowledged Active alerts beyond the configurable window
  const cutoff = new Date(now.getTime() - escalationMinutes * 60 * 1000);
  const unacknowledgedAlerts = await CriticalAlert.findAll({
    where: {
      status: 'Active',
      escalatedLevel: 0,
      createdAt: { [Op.lte]: cutoff },
    },
    include: [
      { model: Patient, include: [{ model: User, attributes: ['name'] }] },
      { model: Doctor, include: [{ model: User, attributes: ['id', 'name'] }] },
    ],
  });

  for (const alert of unacknowledgedAlerts) {
    const history = Array.isArray(alert.statusHistory) ? [...alert.statusHistory] : [];
    const backupTarget = 'Hospital On-Call Escalation Desk (Admin / Backup Clinician)';

    alert.escalatedLevel = 1;
    alert.escalatedAt = now;
    alert.escalatedTo = backupTarget;
    history.push({
      status: alert.status,
      action: 'Auto-Escalated (Unacknowledged Timeout)',
      userName: 'CareLink Escalation Monitor',
      role: 'system',
      notes: `Alert remained Active without clinician acknowledgement for > ${escalationMinutes} minutes. Escalated to ${backupTarget}.`,
      timestamp: now.toISOString(),
    });
    alert.statusHistory = history;
    await alert.save();

    adminEmitter('critical_alert:escalated', {
      id: alert.id,
      patientId: alert.patientId,
      patientName: alert.Patient?.User?.name || 'Patient',
      alertType: alert.alertType,
      severity: alert.severity,
      ward: alert.ward,
      escalatedAt: now.toISOString(),
      escalatedTo: backupTarget,
    });

    // Also notify backup admin user(s) in NotificationDeliveries
    const admins = await User.findAll({ where: { role: 'admin' }, attributes: ['id', 'name'], limit: 3 });
    for (const adm of admins) {
      const admEmit = socketEmitter(adm.id, 'critical_alert:escalated', {
        id: alert.id,
        patientName: alert.Patient?.User?.name || 'Patient',
        alertType: alert.alertType,
        severity: alert.severity,
      });
      await NotificationDelivery.create({
        alertId: alert.id,
        recipientUserId: adm.id,
        recipientRole: 'admin',
        channel: 'SOCKET_IO',
        deliveryStatus: admEmit?.delivered ? 'Delivered' : 'Failed',
        attemptCount: 1,
        lastAttemptAt: now,
        deliveredAt: admEmit?.delivered ? now : null,
        errorDetails: admEmit?.delivered ? null : admEmit?.reason || 'Backup admin offline',
        dedupKey: `${alert.id}:${adm.id}:ESCALATION`,
      });
    }

    summary.escalated += 1;
  }

  return summary;
};

/**
 * Start background monitor for failed notification retries and unacknowledged alert escalations
 */
export const startCriticalAlertMonitor = () => {
  if (alertMonitorTask) return alertMonitorTask;

  seedBaselineAlertRules().catch((err) =>
    console.warn('[CriticalAlert] Baseline rules seed notice:', err.message)
  );

  alertMonitorTask = cron.schedule(
    '* * * * *',
    async () => {
      try {
        const res = await processAlertRetriesAndEscalations();
        if (res.retried > 0 || res.escalated > 0) {
          console.log('[CriticalAlert Monitor]', JSON.stringify(res));
        }
      } catch (err) {
        console.error('[CriticalAlert Monitor Error]:', err.message);
      }
    },
    { timezone: DEFAULT_TIMEZONE }
  );

  console.log(`🚨 Critical Patient Alert Monitor started (Escalation timeout: ${DEFAULT_ESCALATION_MINUTES}m, Timezone: ${DEFAULT_TIMEZONE}).`);
  return alertMonitorTask;
};
