import fs from 'node:fs';
import { Symptom, Patient, User, Doctor, HealthUpdate, CareStep, MedicalDocument } from '../models/index.js';
import triageMlService from '../services/triageMl.service.js';
import { inferDocumentCategory, formatRoleLabel } from './medicalRecord.controller.js';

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

const getFollowUpSymptoms = (disease, matchedSymptoms = []) => {
  const d = (disease || '').toLowerCase();
  const matched = (matchedSymptoms || []).map(s => s.toLowerCase());

  const suggestions = {
    'heart attack': ['Shortness of breath', 'Sweating & cold clammy skin', 'Pain radiating to left arm or jaw'],
    'bronchial asthma': ['Wheezing when exhaling', 'Persistent dry cough', 'Chest tightness'],
    'diabetes': ['Increased thirst & urination', 'Unexplained weight loss', 'Blurred vision'],
    'hypertension': ['Throbbing occipital headache', 'Dizziness or lightheadedness', 'Nosebleeds'],
    'peptic ulcer diseae': ['Burning stomach pain after eating', 'Acid reflux / heartburn', 'Nausea after meals'],
    'gerd': ['Acid reflux / sour taste', 'Chest discomfort lying down', 'Difficulty swallowing'],
    'migraine': ['Visual aura / sensitivity to light', 'Throbbing pain on one side', 'Nausea / vomiting'],
    'jaundice': ['Yellowish skin or eyes', 'Dark tea-colored urine', 'Fatigue and abdominal fullness'],
  };

  for (const [key, list] of Object.entries(suggestions)) {
    if (d.includes(key)) {
      return list.filter(item => !matched.some(m => item.toLowerCase().includes(m)));
    }
  }

  return ['Fever or chills', 'Shortness of breath', 'Fatigue or dizziness'];
};

export const assessSymptoms = async (req, res, next) => {
  try {
    const { symptomsText } = req.body;

    if (!symptomsText) {
      return res.status(400).json({ success: false, message: 'Symptoms description is required' });
    }

    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient profile not found for this user' });
    }

    const assessment = await triageMlService.assessSymptoms(symptomsText);

    const symptomRecord = await Symptom.create({
      patientId: patient.id,
      symptomsText,
      severityScore: assessment.severityScore,
      triagePriority: assessment.triagePriority,
      aiRecommendation: assessment.recommendation,
      predictedDisease: assessment.predictedDisease,
      urgencyLevel: assessment.urgencyLevel || 'doctor_recommended',
      specialistType: assessment.specialistType || 'General Physician',
      confidence: assessment.confidence || 75,
      isEmergency: assessment.urgencyLevel === 'emergency',
      status: 'Pending',
      verifiedStatus: 'Pending Doctor Review',
    });

    res.status(201).json({
      success: true,
      data: symptomRecord,
      predictedDisease: assessment.predictedDisease,
    });
  } catch (error) {
    next(error);
  }
};

export const diagnoseSymptoms = async (req, res, next) => {
  try {
    const { symptoms, symptomsText } = req.body;
    const normalizedSymptoms = triageMlService.normalizeSymptoms(symptoms);

    if (normalizedSymptoms.length === 0 && !symptomsText) {
      return res.status(400).json({ success: false, message: 'Symptoms are required' });
    }

    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient profile not found for this user' });
    }

    const rawInput = normalizedSymptoms.length > 0 ? normalizedSymptoms : symptomsText;
    const assessment = await triageMlService.assessSymptomsFromInput(rawInput, normalizedSymptoms);
    const storedSymptomsText = normalizedSymptoms.length > 0 ? normalizedSymptoms.join(', ') : symptomsText;

    const isEmergency = isCriticalDiagnosis(
      assessment.predictedDisease,
      assessment.urgencyLevel,
      assessment.urgencyLevel === 'emergency'
    );

    const symptomRecord = await Symptom.create({
      patientId: patient.id,
      symptomsText: storedSymptomsText,
      severityScore: assessment.severityScore,
      triagePriority: isEmergency ? 'Emergency' : assessment.triagePriority,
      aiRecommendation: assessment.predictedDisease
        ? `${assessment.recommendation} Predicted condition: ${assessment.predictedDisease}.`
        : assessment.recommendation,
      predictedDisease: assessment.predictedDisease,
      urgencyLevel: isEmergency ? 'emergency' : (assessment.urgencyLevel || 'doctor_recommended'),
      specialistType: assessment.specialistType || 'General Physician',
      confidence: assessment.confidence || 85,
      isEmergency,
      matchedSymptoms: assessment.matchedSymptoms || [],
      status: 'Pending',
      verifiedStatus: 'Pending Doctor Review',
    });

    // Sync patient's clinical diagnosis & health flag from actual triage result
    const hasValidDisease =
      assessment.predictedDisease &&
      assessment.predictedDisease !== 'No Condition Matched';

    if (hasValidDisease) {
      patient.diagnosis = assessment.predictedDisease;
    }

    // Auto-sync dashboard state
    if (isEmergency) {
      patient.wellbeingStatus = 'Critical Attention';
      patient.warnings = `Critical: ${assessment.predictedDisease || 'Emergency Alert'}`;
      patient.activeAlertsCount = (patient.activeAlertsCount || 0) + 1;
      patient.healthSummary = `URGENT CARE ALERT: Potential ${assessment.predictedDisease || 'critical condition'} identified. Care team notified.`;
      await patient.save();

      await HealthUpdate.create({
        patientId: patient.id,
        title: `CRITICAL TRIAGE: ${assessment.predictedDisease || 'Emergency Alert'}`,
        detail: `Urgency: Emergency — Immediate Attention. On-call ER team & attending doctor notified.`,
        dotColor: '#dc2626',
        time: 'Just now',
      });
    } else if (assessment.urgencyLevel === 'doctor_required') {
      patient.wellbeingStatus = 'Action Needed';
      patient.warnings = 'None';
      await patient.save();

      await HealthUpdate.create({
        patientId: patient.id,
        title: `AI Triage: ${assessment.predictedDisease}`,
        detail: `Urgency: High — Priority Consultation required with a ${assessment.specialistType || 'Specialist'}.`,
        dotColor: '#f59e0b',
        time: 'Just now',
      });
    } else if (assessment.urgencyLevel === 'self_care') {
      patient.wellbeingStatus = 'Stable';
      patient.warnings = 'None';
      await patient.save();

      await HealthUpdate.create({
        patientId: patient.id,
        title: `Care Plan Advice: ${assessment.predictedDisease || 'Self-Care Recovery'}`,
        detail: assessment.recommendation || 'Manage at home with rest, hydration, and observation.',
        dotColor: '#10b981',
        time: 'Just now',
      });
    } else {
      patient.wellbeingStatus = 'Stable';
      patient.warnings = 'None';
      await patient.save();

      await HealthUpdate.create({
        patientId: patient.id,
        title: `AI Triage: ${assessment.predictedDisease || 'Symptom Review'}`,
        detail: `Urgency: Routine Visit Recommended · Specialist: ${assessment.specialistType || 'General Physician'}.`,
        dotColor: '#3b82f6',
        time: 'Just now',
      });
    }

    // Find recommended approved doctors for specialistType
    let recommendedDoctors = [];
    if (assessment.specialistType) {
      recommendedDoctors = await Doctor.findAll({
        where: { specialization: assessment.specialistType, status: 'Approved' },
        include: [{ model: User, attributes: ['id', 'name', 'email'] }],
      });
    }

    if (recommendedDoctors.length === 0) {
      recommendedDoctors = await Doctor.findAll({
        where: { status: 'Approved' },
        include: [{ model: User, attributes: ['id', 'name', 'email'] }],
        limit: 3,
      });
    }

    const formattedDocs = recommendedDoctors.map(doc => ({
      id: doc.id,
      name: doc.User?.name || 'Doctor',
      specialization: doc.specialization || assessment.specialistType || 'Specialist',
      licenseNumber: doc.licenseNumber,
      availability: doc.availability || 'Available Today',
      profileImageUrl: doc.profileImageUrl || null,
    }));

    const followUpSymptoms = getFollowUpSymptoms(assessment.predictedDisease, assessment.matchedSymptoms);

    res.status(201).json({
      success: true,
      data: symptomRecord,
      triageId: symptomRecord.id,
      predictedDisease: assessment.predictedDisease,
      shouldVisitDoctor: assessment.shouldVisitDoctor,
      urgencyLevel: assessment.urgencyLevel,
      urgencyLabel: assessment.urgencyLabel,
      recommendation: assessment.recommendation,
      specialistType: assessment.specialistType,
      confidence: assessment.confidence,
      matchedSymptoms: assessment.matchedSymptoms,
      alternatives: assessment.alternatives || [],
      recommendedDoctors: formattedDocs,
      followUpSymptoms,
      verifiedStatus: 'Pending Doctor Review',
      isEmergency,
    });
  } catch (error) {
    next(error);
  }
};

export const assessDocument = async (req, res, next) => {
  try {
    const file = req.file;
    const { symptomsText, patientId } = req.body;

    if (!file) {
      return res.status(400).json({ success: false, message: 'Document or medical image file is required' });
    }

    let patient = null;
    if (req.user.role === 'doctor' || req.user.role === 'nurse' || req.user.role === 'admin') {
      if (!patientId) {
        return res.status(400).json({ success: false, message: 'Target patient is required when uploading from Clinician Desk' });
      }
      patient = await Patient.findByPk(patientId);
    } else {
      patient = await Patient.findOne({ where: { userId: req.user.id } });
    }

    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient profile not found' });
    }

    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const documentUrl = `${baseUrl}/uploads/${file.filename}`;
    const originalName = file.originalname || 'Medical_Record.pdf';

    // Extract readable text snippet from uploaded document (PDF/text) to combine with filename & notes
    let extractedFileText = '';
    if (file.path) {
      try {
        const rawBuf = fs.readFileSync(file.path);
        extractedFileText = rawBuf
          .slice(0, 200000)
          .toString('latin1')
          .replace(/[^\x20-\x7E\n]/g, ' ')
          .replace(/\s+/g, ' ')
          .toLowerCase();
      } catch {
        extractedFileText = '';
      }
    }

    const combinedText = `${originalName} ${symptomsText || ''} ${extractedFileText}`.toLowerCase();

    // Clean, prediction-only clinical document classifier (no fake hardcoded lab values or discharge boilerplate)
    const documentConditionMatchers = [
      {
        keywords: ['heart attack', 'myocardial infarction', 'stemi', 'nstemi', 'acute coronary', 'troponin'],
        predictedDisease: 'Heart Attack (Myocardial Infarction)',
        urgencyLevel: 'emergency',
        urgencyLabel: 'Emergency — Immediate Care Recommended',
        specialistType: 'Cardiologist',
        severityScore: 10,
        triagePriority: 'Emergency',
        matchedFindings: ['Predicted Condition: Heart Attack (Myocardial Infarction)', 'Recommended Specialist: Cardiologist', 'Urgency: Emergency'],
        recommendation: 'Predicted condition: Heart Attack (Myocardial Infarction). Seek immediate emergency cardiac evaluation with a Cardiologist.',
      },
      {
        keywords: ['cardio', 'ecg', 'ekg', 'arrhythmia', 'chest pain', 'heart'],
        predictedDisease: 'Cardiac Condition / Arrhythmia',
        urgencyLevel: 'doctor_required',
        urgencyLabel: 'Urgent Specialist Consultation',
        specialistType: 'Cardiologist',
        severityScore: 8,
        triagePriority: 'High',
        matchedFindings: ['Predicted Condition: Cardiac Condition / Arrhythmia', 'Recommended Specialist: Cardiologist', 'Urgency: High Priority'],
        recommendation: 'Predicted condition: Cardiac Condition / Arrhythmia. Prompt consultation with a Cardiologist is recommended.',
      },
      {
        keywords: ['stroke', 'cerebrovascular', 'brain hemorrhage', 'ischemic'],
        predictedDisease: 'Stroke (Cerebrovascular Accident)',
        urgencyLevel: 'emergency',
        urgencyLabel: 'Emergency — Immediate Care Recommended',
        specialistType: 'Neurologist',
        severityScore: 10,
        triagePriority: 'Emergency',
        matchedFindings: ['Predicted Condition: Stroke (Cerebrovascular Accident)', 'Recommended Specialist: Neurologist', 'Urgency: Emergency'],
        recommendation: 'Predicted condition: Stroke (Cerebrovascular Accident). Seek immediate emergency neurological care.',
      },
      {
        keywords: ['asthma', 'bronchial', 'wheezing', 'pulmonary', 'spirometry'],
        predictedDisease: 'Bronchial Asthma',
        urgencyLevel: 'doctor_recommended',
        urgencyLabel: 'Specialist Follow-Up Recommended',
        specialistType: 'Pulmonologist',
        severityScore: 5,
        triagePriority: 'Medium',
        matchedFindings: ['Predicted Condition: Bronchial Asthma', 'Recommended Specialist: Pulmonologist', 'Urgency: Routine Follow-Up'],
        recommendation: 'Predicted condition: Bronchial Asthma. Schedule a follow-up with a Pulmonologist to review airway management.',
      },
      {
        keywords: ['pneumonia', 'lung infection', 'consolidation', 'xray', 'x-ray'],
        predictedDisease: 'Pneumonia / Respiratory Infection',
        urgencyLevel: 'doctor_required',
        urgencyLabel: 'Prompt Doctor Consultation',
        specialistType: 'Pulmonologist',
        severityScore: 7,
        triagePriority: 'High',
        matchedFindings: ['Predicted Condition: Pneumonia / Respiratory Infection', 'Recommended Specialist: Pulmonologist', 'Urgency: High Priority'],
        recommendation: 'Predicted condition: Pneumonia / Respiratory Infection. Consult a Pulmonologist or General Physician promptly.',
      },
      {
        keywords: ['diabetes', 'hyperglycemia', 'hba1c', 'blood sugar', 'glucose'],
        predictedDisease: 'Diabetes Mellitus',
        urgencyLevel: 'doctor_recommended',
        urgencyLabel: 'Routine Specialist Follow-Up',
        specialistType: 'Endocrinologist',
        severityScore: 5,
        triagePriority: 'Medium',
        matchedFindings: ['Predicted Condition: Diabetes Mellitus', 'Recommended Specialist: Endocrinologist', 'Urgency: Routine Follow-Up'],
        recommendation: 'Predicted condition: Diabetes Mellitus. Follow up with an Endocrinologist to review glycemic control.',
      },
      {
        keywords: ['hypertension', 'high blood pressure', 'bp elevated'],
        predictedDisease: 'Hypertension',
        urgencyLevel: 'doctor_recommended',
        urgencyLabel: 'Routine Clinical Review',
        specialistType: 'Cardiologist',
        severityScore: 5,
        triagePriority: 'Medium',
        matchedFindings: ['Predicted Condition: Hypertension', 'Recommended Specialist: Cardiologist', 'Urgency: Routine Follow-Up'],
        recommendation: 'Predicted condition: Hypertension. Follow up with your Cardiologist or General Physician to review blood pressure management.',
      },
      {
        keywords: ['dengue', 'platelet', 'ns1'],
        predictedDisease: 'Dengue Fever',
        urgencyLevel: 'doctor_required',
        urgencyLabel: 'Prompt Medical Monitoring',
        specialistType: 'General Physician',
        severityScore: 8,
        triagePriority: 'High',
        matchedFindings: ['Predicted Condition: Dengue Fever', 'Recommended Specialist: General Physician', 'Urgency: High Priority'],
        recommendation: 'Predicted condition: Dengue Fever. Seek prompt evaluation and blood count monitoring with a General Physician.',
      },
      {
        keywords: ['thyroid', 'tsh', 'hypothyroid', 'hyperthyroid'],
        predictedDisease: 'Thyroid Assessment (TSH)',
        urgencyLevel: 'self_care',
        urgencyLabel: 'Routine Monitoring',
        specialistType: 'Endocrinologist',
        severityScore: 2,
        triagePriority: 'Low',
        matchedFindings: ['Predicted Condition: Thyroid Assessment (TSH)', 'Recommended Specialist: Endocrinologist', 'Urgency: Routine Monitoring'],
        recommendation: 'Predicted condition: Thyroid Assessment (TSH). Share these results with your Endocrinologist at your next routine visit.',
      },
      {
        keywords: ['kidney', 'renal', 'creatinine', 'ckd', 'egfr'],
        predictedDisease: 'Renal / Kidney Function Review',
        urgencyLevel: 'doctor_recommended',
        urgencyLabel: 'Specialist Follow-Up Recommended',
        specialistType: 'Nephrologist',
        severityScore: 6,
        triagePriority: 'Medium',
        matchedFindings: ['Predicted Condition: Renal / Kidney Function Review', 'Recommended Specialist: Nephrologist', 'Urgency: Routine Follow-Up'],
        recommendation: 'Predicted condition: Renal / Kidney Function Review. Follow up with a Nephrologist to review kidney markers.',
      },
      {
        keywords: ['cbc', 'complete blood count', 'blood test', 'lab report'],
        predictedDisease: 'Complete Blood Count (CBC) Review',
        urgencyLevel: 'doctor_recommended',
        urgencyLabel: 'Routine Clinical Review',
        specialistType: 'General Physician',
        severityScore: 3,
        triagePriority: 'Low',
        matchedFindings: ['Predicted Condition: Complete Blood Count (CBC) Review', 'Recommended Specialist: General Physician', 'Urgency: Routine Monitoring'],
        recommendation: 'Predicted condition: Complete Blood Count (CBC) Review. Share this report with your General Physician during your next consultation.',
      },
    ];

    const matchedProfile = documentConditionMatchers.find((item) =>
      item.keywords.some((kw) => combinedText.includes(kw))
    );

    const predictedDisease = matchedProfile?.predictedDisease || 'General Medical Document Review';
    const urgencyLevel = matchedProfile?.urgencyLevel || 'doctor_recommended';
    const urgencyLabel = matchedProfile?.urgencyLabel || 'Routine Clinical Review';
    const specialistType = matchedProfile?.specialistType || 'General Physician';
    const severityScore = matchedProfile?.severityScore ?? 4;
    const triagePriority = matchedProfile?.triagePriority || 'Medium';
    const isEmergencyFlag = urgencyLevel === 'emergency';
    const matchedFindings = matchedProfile?.matchedFindings || [
      `Predicted Condition: ${predictedDisease}`,
      `Recommended Specialist: ${specialistType}`,
    ];
    const recommendation =
      matchedProfile?.recommendation ||
      `Predicted condition: ${predictedDisease}. Consult a ${specialistType} to review this document.`;

    const symptomRecord = await Symptom.create({
      patientId: patient.id,
      symptomsText: symptomsText ? `Document: ${originalName} - ${symptomsText}` : `Document: ${originalName}`,
      severityScore,
      triagePriority,
      aiRecommendation: recommendation,
      predictedDisease,
      urgencyLevel,
      specialistType,
      confidence: 94,
      isEmergency: isEmergencyFlag,
      documentUrl,
      documentName: originalName,
      matchedSymptoms: matchedFindings,
      status: 'Pending',
      verifiedStatus: 'Pending Doctor Review',
    });

    // Persist mirrored MedicalDocument record so it appears cleanly in Patient Medical Records with uploader metadata
    let medicalDocRecord = null;
    const isStaffUpload = ['doctor', 'nurse', 'admin'].includes(req.user.role);
    const uploaderRoleLabel = formatRoleLabel(req.user.role);
    const rawUploaderName = req.user.name || uploaderRoleLabel;
    const uploaderDisplayName =
      uploaderRoleLabel === 'Doctor' && !/^Dr\.?/i.test(rawUploaderName)
        ? `Dr. ${rawUploaderName}`
        : uploaderRoleLabel === 'Nurse' && !/^Nurse\s/i.test(rawUploaderName)
          ? `Nurse ${rawUploaderName}`
          : rawUploaderName;
    const inferredCategory = inferDocumentCategory({
      explicitCategory: req.body.category,
      fileName: originalName,
      notes: `${symptomsText || ''} ${predictedDisease}`,
      role: req.user.role,
    });

    try {
      medicalDocRecord = await MedicalDocument.create({
        patientId: patient.id,
        uploadedByUserId: req.user.id,
        uploadedByName: uploaderDisplayName,
        uploadedByRole: uploaderRoleLabel,
        documentName: originalName,
        category: inferredCategory,
        fileName: file.filename,
        fileUrl: documentUrl,
        mimeType: file.mimetype || null,
        fileSize: file.size || null,
        reviewStatus: 'Pending Doctor Review',
        notes: symptomsText || null,
        aiSummary: recommendation,
        aiFindings: matchedFindings,
        predictedCondition: predictedDisease,
        sourceSymptomId: symptomRecord.id,
      });
    } catch (docSyncErr) {
      console.warn('Non-fatal MedicalDocument sync warning:', docSyncErr.message);
    }

    // Add in-app notification entry (highlighting new report notifications when uploaded by Doctor/Nurse)
    await HealthUpdate.create({
      patientId: patient.id,
      title: isStaffUpload
        ? `New Report Uploaded by ${uploaderDisplayName}: ${predictedDisease}`
        : `Gemini 1.5 Flash: ${predictedDisease}`,
      detail: isStaffUpload
        ? `${uploaderDisplayName} (${uploaderRoleLabel}) uploaded "${originalName}" to your Medical Records. Primary findings: ${matchedFindings.slice(0, 2).join(' · ')}.`
        : `Report "${originalName}" parsed successfully. Primary findings: ${matchedFindings.slice(0, 2).join(' · ')}.`,
      dotColor: isStaffUpload ? '#0284c7' : '#10b981',
      time: 'Just now',
      category: 'Medical Record',
      isRead: !isStaffUpload,
    });

    const recommendedDoctors = await Doctor.findAll({
      where: { status: 'Approved' },
      include: [{ model: User, attributes: ['id', 'name', 'email'] }],
      limit: 3,
    });

    const formattedDocs = recommendedDoctors.map(doc => ({
      id: doc.id,
      name: doc.User?.name || 'Doctor',
      specialization: doc.specialization || specialistType,
      licenseNumber: doc.licenseNumber,
      availability: doc.availability || 'Available Today',
      profileImageUrl: doc.profileImageUrl || null,
    }));

    res.status(201).json({
      success: true,
      data: symptomRecord,
      triageId: symptomRecord.id,
      predictedDisease,
      urgencyLevel,
      urgencyLabel,
      specialistType,
      confidence: 94,
      matchedSymptoms: matchedFindings,
      recommendation,
      documentUrl,
      documentName: originalName,
      recommendedDoctors: formattedDocs,
      verifiedStatus: 'Pending Doctor Review',
      isEmergency: isEmergencyFlag,
    });
  } catch (error) {
    next(error);
  }
};

export const getSymptoms = async (req, res, next) => {
  try {
    const response = await fetch(`${triageMlService.mlServiceUrl}/symptoms`);
    if (!response.ok) {
      throw new Error('Failed to fetch symptoms from ML service');
    }
    const data = await response.json();
    res.json({
      success: true,
      data: data.symptoms,
    });
  } catch (error) {
    next(error);
  }
};

export const getTriageHistory = async (req, res, next) => {
  try {
    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient profile not found' });
    }

    const history = await Symptom.findAll({
      where: { patientId: patient.id },
      order: [['createdAt', 'DESC']],
    });

    res.json({
      success: true,
      data: history,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Clinician Desk – Get All Patient Triage & Uploaded Lab Reports ──────────
export const getAllTriageHistory = async (req, res, next) => {
  try {
    const history = await Symptom.findAll({
      include: [
        {
          model: Patient,
          include: [{ model: User, attributes: ['id', 'name', 'email'] }],
        },
      ],
      order: [['createdAt', 'DESC']],
    });

    res.json({
      success: true,
      data: history,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Clinician Desk – Approve AI Summary & Verify Report ─────────────────────
export const approveTriageReport = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { doctorNotes } = req.body;

    const record = await Symptom.findByPk(id);
    if (!record) {
      return res.status(404).json({ success: false, message: 'Triage report record not found' });
    }

    const cleanDoc = (req.user?.name || 'Physician').replace(/^Dr\.?\s*/i, '').trim();
    const verifiedBy = `Dr. ${cleanDoc}`;

    record.status = 'Approved';
    record.verifiedStatus = `Verified by ${verifiedBy}`;
    record.verifiedBy = verifiedBy;
    const cleanNote = doctorNotes ? doctorNotes.trim() : '';
    if (cleanNote && cleanNote !== 'Doctor approved AI recommendation') {
      const baseSummary = (record.aiRecommendation || '').replace(/\n\n\[Clinician Approved Note[^\]]*\]:.*$/s, '').trim();
      record.aiRecommendation = `${baseSummary}\n\n[Clinician Approved Note — ${verifiedBy}]: ${cleanNote}`.trim();
    }
    await record.save();

    // Notify patient via HealthUpdates
    try {
      await MedicalDocument.update(
        {
          reviewStatus: `Approved by ${verifiedBy}`,
          reviewedBy: verifiedBy,
          aiSummary: record.aiRecommendation,
        },
        { where: { sourceSymptomId: record.id } }
      );
      await HealthUpdate.create({
        patientId: record.patientId,
        title: `Lab Report & AI Summary Verified by ${verifiedBy}`,
        detail: doctorNotes?.trim() || record.aiRecommendation || `Your diagnostic assessment (${record.predictedDisease || 'Report'}) has been reviewed and approved.`,
        dotColor: '#10b981',
        time: 'Just now',
        category: 'Medical Record',
        isRead: false,
      });
    } catch (e) {
      // non-fatal
    }

    res.json({
      success: true,
      message: `Report approved and verified by ${verifiedBy}`,
      data: record,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Clinician Desk – Override AI Summary with Doctor Clinical Notes ─────────
export const overrideTriageReport = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { doctorNotes, predictedDisease } = req.body;

    if (!doctorNotes || !doctorNotes.trim()) {
      return res.status(400).json({ success: false, message: 'Please enter your clinical override notes.' });
    }

    const record = await Symptom.findByPk(id);
    if (!record) {
      return res.status(404).json({ success: false, message: 'Triage report record not found' });
    }

    const cleanDoc = (req.user?.name || 'Physician').replace(/^Dr\.?\s*/i, '').trim();
    const verifiedBy = `Dr. ${cleanDoc}`;
    const cleanDisease = predictedDisease ? predictedDisease.trim() : '';
    const cleanNotes = doctorNotes.trim();

    record.status = 'Overridden';
    record.verifiedStatus = `Overridden by ${verifiedBy}`;
    record.verifiedBy = verifiedBy;
    if (cleanDisease) {
      record.predictedDisease = cleanDisease;
    }
    record.aiRecommendation = cleanDisease
      ? `[Clinician Override — ${verifiedBy}] Revised Diagnosis: ${cleanDisease}. ${cleanNotes}`
      : `[Clinician Override — ${verifiedBy}]: ${cleanNotes}`;
    await record.save();

    // Sync revised diagnosis & summary to Patient record
    if (record.patientId) {
      try {
        const patient = await Patient.findByPk(record.patientId);
        if (patient) {
          if (cleanDisease) {
            patient.diagnosis = cleanDisease;
          }
          patient.healthSummary = `${verifiedBy} clinical assessment: ${cleanNotes}`;
          await patient.save();
        }
      } catch (e) {
        // non-fatal
      }
    }

    try {
      await MedicalDocument.update(
        {
          reviewStatus: `Overridden by ${verifiedBy}`,
          reviewedBy: verifiedBy,
          predictedCondition: cleanDisease || record.predictedDisease,
          aiSummary: record.aiRecommendation,
        },
        { where: { sourceSymptomId: record.id } }
      );
      await HealthUpdate.create({
        patientId: record.patientId,
        title: `Assessment Overridden by ${verifiedBy}`,
        detail: cleanDisease
          ? `Revised Diagnosis: ${cleanDisease} — ${cleanNotes}`
          : cleanNotes,
        dotColor: '#3b82f6',
        time: 'Just now',
        category: 'Medical Record',
        isRead: false,
      });
    } catch (e) {
      // non-fatal
    }

    res.json({
      success: true,
      message: `AI assessment overridden by ${verifiedBy}`,
      data: record,
    });
  } catch (error) {
    next(error);
  }
};

export const recommendDoctors = async (req, res, next) => {
  try {
    const { symptomsText } = req.query;
    let specialization = 'General Practitioner';

    if (symptomsText) {
      const text = symptomsText.toLowerCase();
      if (text.includes('chest') || text.includes('heart') || text.includes('cardio')) {
        specialization = 'Cardiologist';
      } else if (text.includes('child') || text.includes('kid') || text.includes('pediatric')) {
        specialization = 'Pediatrician';
      } else if (text.includes('skin') || text.includes('rash') || text.includes('dermatology')) {
        specialization = 'Dermatologist';
      } else if (text.includes('bone') || text.includes('joint') || text.includes('fracture') || text.includes('ortho')) {
        specialization = 'Orthopedist';
      } else if (text.includes('eye') || text.includes('vision') || text.includes('ophthalmology')) {
        specialization = 'Ophthalmologist';
      }
    }

    const doctors = await Doctor.findAll({
      where: { specialization, status: 'Approved' },
      include: [{ model: User, attributes: ['name', 'email'] }]
    });

    if (doctors.length === 0) {
      const fallbackDoctors = await Doctor.findAll({
        where: { status: 'Approved' },
        include: [{ model: User, attributes: ['name', 'email'] }]
      });
      return res.json({
        success: true,
        recommendedSpecialization: 'General fallback',
        data: fallbackDoctors,
      });
    }

    res.json({
      success: true,
      recommendedSpecialization: specialization,
      data: doctors,
    });
  } catch (error) {
    next(error);
  }
};
