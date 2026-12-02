import path from 'path';
import fs from 'fs';
import {
  MedicalDocument,
  Patient,
  Symptom,
  Appointment,
  HealthUpdate,
  User,
} from '../models/index.js';
import { MEDICAL_DOCUMENT_CATEGORIES } from '../models/medicalDocument.model.js';

const UPLOADS_DIR = path.join(process.cwd(), 'uploads');

/**
 * Infer one of the 4 official CareLink document categories from metadata/filename/role
 */
export const inferDocumentCategory = ({ explicitCategory, fileName = '', notes = '', role = 'patient', isAiOnly = false }) => {
  if (explicitCategory && MEDICAL_DOCUMENT_CATEGORIES.includes(explicitCategory)) {
    return explicitCategory;
  }
  if (isAiOnly) {
    return 'AI-Generated Report Summaries';
  }
  const combined = `${fileName} ${notes}`.toLowerCase();
  if (/(x-?ray|xray|mri|ct\s*scan|ultrasound|echo|ecg|ekg|scan|radiology|imaging|mammogram|cardio)/i.test(combined)) {
    return 'Diagnostic and Imaging Reports';
  }
  if (/(lab|cbc|blood|tsh|thyroid|lipid|glucose|urine|renal|liver|pathology|troponin|hba1c|biopsy|panel)/i.test(combined)) {
    return 'Laboratory Reports';
  }
  if (String(role).toLowerCase() === 'patient') {
    return 'Patient-Uploaded Medical Documents';
  }
  return 'Laboratory Reports';
};

export const formatRoleLabel = (role = 'patient') => {
  const r = String(role || 'patient').toLowerCase();
  if (r === 'doctor') return 'Doctor';
  if (r === 'nurse') return 'Nurse';
  if (r === 'admin') return 'Admin';
  return 'Patient';
};

const guessMimeType = (fileNameOrUrl = '') => {
  const ext = path.extname(String(fileNameOrUrl || '').split('?')[0]).toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'application/octet-stream';
};

const extractFileNameFromUrl = (url = '') => {
  if (!url) return null;
  const clean = String(url).split('?')[0];
  const parts = clean.split('/');
  const last = parts[parts.length - 1];
  return last ? path.basename(last) : null;
};

/**
 * Build unified medical records list for a patient by merging MedicalDocuments
 * with any legacy Symptom documents / AI summaries and Appointment reports (zero fake data).
 */
const buildUnifiedPatientRecords = async (patientId) => {
  const [docs, symptoms, appointments] = await Promise.all([
    MedicalDocument.findAll({
      where: { patientId },
      order: [['createdAt', 'DESC']],
    }),
    Symptom.findAll({
      where: { patientId },
      order: [['createdAt', 'DESC']],
    }),
    Appointment.findAll({
      where: { patientId },
      order: [['createdAt', 'DESC']],
    }),
  ]);

  const records = [];
  const linkedSymptomIds = new Set();
  const linkedAppointmentIds = new Set();
  const seenFileNames = new Set();

  for (const doc of docs) {
    if (doc.sourceSymptomId) linkedSymptomIds.add(doc.sourceSymptomId);
    if (doc.sourceAppointmentId) linkedAppointmentIds.add(doc.sourceAppointmentId);
    if (doc.fileName) seenFileNames.add(doc.fileName);

    records.push({
      id: doc.id,
      recordSource: 'document',
      patientId: doc.patientId,
      documentName: doc.documentName,
      category: doc.category,
      uploadedAt: doc.createdAt,
      uploadedByRole: doc.uploadedByRole,
      uploadedByName: doc.uploadedByName,
      reviewStatus: doc.reviewStatus,
      reviewedBy: doc.reviewedBy,
      notes: doc.notes,
      fileName: doc.fileName,
      fileUrl: doc.fileUrl,
      mimeType: doc.mimeType || guessMimeType(doc.fileName || doc.fileUrl),
      fileSize: doc.fileSize,
      hasFile: Boolean(doc.fileName || doc.fileUrl),
      aiSummary: doc.aiSummary,
      aiFindings: Array.isArray(doc.aiFindings) ? doc.aiFindings : [],
      predictedCondition: doc.predictedCondition,
    });
  }

  // Merge historical Symptom documents & AI summaries not yet mirrored into MedicalDocuments
  for (const sym of symptoms) {
    if (linkedSymptomIds.has(sym.id)) continue;

    const fileName = extractFileNameFromUrl(sym.documentUrl);
    if (fileName && seenFileNames.has(fileName)) continue;
    if (fileName) seenFileNames.add(fileName);

    const hasDoc = Boolean(sym.documentUrl);
    const hasAi = Boolean(sym.aiRecommendation || sym.predictedDisease);
    if (!hasDoc && !hasAi) continue;

    const cleanName = sym.documentName
      || (fileName ? fileName.replace(/^[a-fA-F0-9-]{36}_\d+_/g, '').replace(/^document-\d+-\d+/i, 'Medical_Report') : null)
      || (sym.predictedDisease ? `AI Summary — ${sym.predictedDisease}` : 'AI Clinical Triage Summary');

    const category = hasDoc
      ? inferDocumentCategory({
          fileName: cleanName,
          notes: sym.symptomsText || sym.predictedDisease || '',
          role: 'patient',
        })
      : 'AI-Generated Report Summaries';

    records.push({
      id: `symptom:${sym.id}`,
      recordSource: 'symptom',
      patientId: sym.patientId,
      documentName: cleanName,
      category,
      uploadedAt: sym.createdAt,
      uploadedByRole: hasDoc ? 'Patient' : 'Doctor',
      uploadedByName: hasDoc ? 'Patient Upload' : 'CareLink AI Triage',
      reviewStatus: sym.verifiedStatus && !/pending/i.test(sym.verifiedStatus) ? sym.verifiedStatus : 'Available',
      reviewedBy: sym.verifiedBy || null,
      notes: sym.symptomsText || null,
      fileName,
      fileUrl: sym.documentUrl || null,
      mimeType: hasDoc ? guessMimeType(sym.documentName || sym.documentUrl) : 'text/plain',
      fileSize: null,
      hasFile: hasDoc,
      aiSummary: sym.aiRecommendation || null,
      aiFindings: Array.isArray(sym.matchedSymptoms) ? sym.matchedSymptoms : [],
      predictedCondition: sym.predictedDisease || null,
    });
  }

  // Merge historical Appointment reports not yet mirrored into MedicalDocuments
  for (const apt of appointments) {
    if (!apt.reportUrl || linkedAppointmentIds.has(apt.id)) continue;
    const fileName = extractFileNameFromUrl(apt.reportUrl);
    if (fileName && seenFileNames.has(fileName)) continue;
    if (fileName) seenFileNames.add(fileName);

    records.push({
      id: `appointment:${apt.id}`,
      recordSource: 'appointment',
      patientId: apt.patientId,
      documentName: apt.reportName || fileName || `Consultation Report (${apt.appointmentDate})`,
      category: inferDocumentCategory({ fileName: fileName || '', notes: apt.notes || '', role: 'patient' }),
      uploadedAt: apt.updatedAt || apt.createdAt,
      uploadedByRole: 'Patient',
      uploadedByName: 'Patient (Appointment Attachment)',
      reviewStatus: apt.status === 'Attended' ? 'Reviewed in Consultation' : 'Available',
      reviewedBy: null,
      notes: apt.notes || `Attached to consultation on ${apt.appointmentDate}`,
      fileName,
      fileUrl: apt.reportUrl,
      mimeType: guessMimeType(apt.reportUrl),
      fileSize: null,
      hasFile: true,
      aiSummary: null,
      aiFindings: [],
      predictedCondition: apt.predictedDisease || null,
    });
  }

  return records;
};

/**
 * Resolve a record ID (UUID, `symptom:<uuid>`, or `appointment:<uuid>`) with strict ownership check
 */
const resolveAuthorizedRecord = async (req, rawId) => {
  let targetRecord = null;
  let ownerPatientId = null;

  if (String(rawId).startsWith('symptom:')) {
    const symId = rawId.slice('symptom:'.length);
    const sym = await Symptom.findByPk(symId);
    if (!sym) return { errorStatus: 404, errorMessage: 'Medical record not found' };
    ownerPatientId = sym.patientId;
    targetRecord = {
      id: rawId,
      patientId: sym.patientId,
      documentName: sym.documentName || sym.predictedDisease || 'Medical Report',
      fileName: extractFileNameFromUrl(sym.documentUrl),
      fileUrl: sym.documentUrl,
      mimeType: guessMimeType(sym.documentName || sym.documentUrl),
      aiSummary: sym.aiRecommendation,
      aiFindings: Array.isArray(sym.matchedSymptoms) ? sym.matchedSymptoms : [],
      predictedCondition: sym.predictedDisease,
      reviewStatus: sym.verifiedStatus || 'Pending Doctor Review',
    };
  } else if (String(rawId).startsWith('appointment:')) {
    const aptId = rawId.slice('appointment:'.length);
    const apt = await Appointment.findByPk(aptId);
    if (!apt || !apt.reportUrl) return { errorStatus: 404, errorMessage: 'Medical record not found' };
    ownerPatientId = apt.patientId;
    targetRecord = {
      id: rawId,
      patientId: apt.patientId,
      documentName: apt.reportName || extractFileNameFromUrl(apt.reportUrl) || 'Appointment Report',
      fileName: extractFileNameFromUrl(apt.reportUrl),
      fileUrl: apt.reportUrl,
      mimeType: guessMimeType(apt.reportUrl),
      aiSummary: null,
      aiFindings: [],
      predictedCondition: apt.predictedDisease,
      reviewStatus: 'Available',
    };
  } else {
    const doc = await MedicalDocument.findByPk(rawId);
    if (!doc) return { errorStatus: 404, errorMessage: 'Medical record not found' };
    ownerPatientId = doc.patientId;
    targetRecord = doc.toJSON();
  }

  // Strict patient privacy enforcement: patients can NEVER access another patient's documents
  if (req.user.role === 'patient') {
    const patient = await Patient.findOne({ where: { userId: req.user.id } });
    if (!patient || ownerPatientId !== patient.id) {
      return { errorStatus: 403, errorMessage: 'Access denied: you are not authorized to view another patient’s medical documents.' };
    }
  }

  return { record: targetRecord };
};

// GET /api/medical-records
export const getMedicalRecords = async (req, res, next) => {
  try {
    let targetPatientId = null;

    if (req.user.role === 'patient') {
      const patient = await Patient.findOne({ where: { userId: req.user.id } });
      if (!patient) return res.status(404).json({ success: false, message: 'Patient profile not found' });
      targetPatientId = patient.id;
    } else if (req.query.patientId) {
      targetPatientId = req.query.patientId;
    } else {
      return res.status(400).json({ success: false, message: 'patientId query parameter is required for staff' });
    }

    const allRecords = await buildUnifiedPatientRecords(targetPatientId);

    // Compute counts across all 4 official categories before filtering
    const categoryCounts = {
      All: allRecords.length,
      'Laboratory Reports': 0,
      'Diagnostic and Imaging Reports': 0,
      'Patient-Uploaded Medical Documents': 0,
      'AI-Generated Report Summaries': 0,
    };

    for (const r of allRecords) {
      if (categoryCounts[r.category] !== undefined) {
        categoryCounts[r.category] += 1;
      }
      // Documents that also carry an AI summary are counted under AI-Generated Report Summaries too
      if (r.category !== 'AI-Generated Report Summaries' && r.aiSummary) {
        categoryCounts['AI-Generated Report Summaries'] += 1;
      }
    }

    let filtered = [...allRecords];

    // Category filter
    const { category, search, sort } = req.query;
    if (category && category !== 'All') {
      if (category === 'AI-Generated Report Summaries') {
        filtered = filtered.filter((r) => r.category === 'AI-Generated Report Summaries' || Boolean(r.aiSummary));
      } else {
        filtered = filtered.filter((r) => r.category === category);
      }
    }

    // Search filter
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      filtered = filtered.filter(
        (r) =>
          String(r.documentName || '').toLowerCase().includes(q) ||
          String(r.category || '').toLowerCase().includes(q) ||
          String(r.uploadedByName || '').toLowerCase().includes(q) ||
          String(r.uploadedByRole || '').toLowerCase().includes(q) ||
          String(r.notes || '').toLowerCase().includes(q) ||
          String(r.predictedCondition || '').toLowerCase().includes(q) ||
          String(r.aiSummary || '').toLowerCase().includes(q)
      );
    }

    // Sort by upload date
    const sortDir = sort === 'oldest' ? 1 : -1;
    filtered.sort((a, b) => sortDir * (new Date(a.uploadedAt).getTime() - new Date(b.uploadedAt).getTime()));

    res.json({
      success: true,
      data: filtered,
      categoryCounts,
      categories: MEDICAL_DOCUMENT_CATEGORIES,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/medical-records/upload
export const uploadMedicalRecord = async (req, res, next) => {
  try {
    const file = req.file;
    const { documentName, category, notes, patientId: bodyPatientId } = req.body;

    if (!file) {
      return res.status(400).json({ success: false, message: 'A PDF or image document file is required.' });
    }

    const allowedExt = /\.(pdf|png|jpg|jpeg|webp|gif)$/i;
    if (!allowedExt.test(file.originalname || file.filename || '')) {
      try { fs.unlinkSync(file.path); } catch { /* ignore */ }
      return res.status(400).json({ success: false, message: 'Only PDF and medical image files (PNG, JPG, WEBP) are permitted.' });
    }

    let patient = null;
    if (req.user.role === 'patient') {
      patient = await Patient.findOne({ where: { userId: req.user.id } });
    } else {
      if (!bodyPatientId) {
        return res.status(400).json({ success: false, message: 'Target patientId is required when uploading as staff.' });
      }
      patient = await Patient.findByPk(bodyPatientId);
    }

    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient profile not found.' });
    }

    const uploaderUser = await User.findByPk(req.user.id, { attributes: ['name'] });
    const uploaderRoleLabel = formatRoleLabel(req.user.role);
    const rawName = uploaderUser?.name || req.user.name || uploaderRoleLabel;
    const uploaderDisplayName =
      uploaderRoleLabel === 'Doctor' && !/^Dr\.?/i.test(rawName)
        ? `Dr. ${rawName}`
        : uploaderRoleLabel === 'Nurse' && !/^Nurse\s/i.test(rawName)
          ? `Nurse ${rawName}`
          : rawName;

    const cleanDocName = (documentName && String(documentName).trim()) || file.originalname || 'Medical_Document';
    const resolvedCategory = inferDocumentCategory({
      explicitCategory: category,
      fileName: cleanDocName,
      notes: notes || '',
      role: req.user.role,
    });

    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const fileUrl = `${baseUrl}/uploads/${file.filename}`;
    const isStaffUpload = ['doctor', 'nurse', 'admin'].includes(req.user.role);

    const record = await MedicalDocument.create({
      patientId: patient.id,
      uploadedByUserId: req.user.id,
      uploadedByName: uploaderDisplayName,
      uploadedByRole: uploaderRoleLabel,
      documentName: cleanDocName,
      category: resolvedCategory,
      fileName: file.filename,
      fileUrl,
      mimeType: file.mimetype || guessMimeType(file.originalname),
      fileSize: file.size || null,
      reviewStatus: isStaffUpload ? 'Clinician Verified' : 'Available',
      reviewedBy: isStaffUpload ? uploaderDisplayName : null,
      notes: notes ? String(notes).trim() : null,
    });

    // Requirement 6: Create in-app notification in HealthUpdates when Doctor/Nurse uploads a report (and log patient uploads)
    try {
      await HealthUpdate.create({
        patientId: patient.id,
        title: isStaffUpload
          ? `New ${resolvedCategory.replace(/s$/, '')} Uploaded by ${uploaderDisplayName}`
          : `Medical Document Uploaded: ${cleanDocName}`,
        detail: isStaffUpload
          ? `${uploaderDisplayName} (${uploaderRoleLabel}) uploaded "${cleanDocName}" to your Medical Records.${notes ? ` Notes: ${notes}` : ''}`
          : `Your document "${cleanDocName}" (${resolvedCategory}) has been saved securely to your Medical Records.`,
        dotColor: isStaffUpload ? '#0284c7' : '#10b981',
        time: 'Just now',
        category: 'Medical Record',
        isRead: !isStaffUpload,
      });
    } catch (notifErr) {
      console.warn('Non-fatal medical record notification warning:', notifErr.message);
    }

    res.status(201).json({
      success: true,
      message: 'Medical document uploaded securely to Medical Records.',
      data: record,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/medical-records/:id
export const getMedicalRecordById = async (req, res, next) => {
  try {
    const { record, errorStatus, errorMessage } = await resolveAuthorizedRecord(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }
    res.json({ success: true, data: record });
  } catch (error) {
    next(error);
  }
};

// GET /api/medical-records/:id/file (Authenticated View & Download with strict patient ownership check)
export const streamMedicalRecordFile = async (req, res, next) => {
  try {
    const { record, errorStatus, errorMessage } = await resolveAuthorizedRecord(req, req.params.id);
    if (errorStatus) {
      return res.status(errorStatus).json({ success: false, message: errorMessage });
    }

    const safeFileName = record.fileName ? path.basename(record.fileName) : extractFileNameFromUrl(record.fileUrl);
    if (!safeFileName) {
      return res.status(404).json({ success: false, message: 'No downloadable file attached to this record.' });
    }

    const fullPath = path.resolve(UPLOADS_DIR, safeFileName);
    if (!fullPath.startsWith(path.resolve(UPLOADS_DIR)) || !fs.existsSync(fullPath)) {
      return res.status(404).json({ success: false, message: 'Document file not found on storage.' });
    }

    const mimeType = record.mimeType || guessMimeType(safeFileName);
    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const downloadFileName = String(record.documentName || safeFileName).replace(/["\r\n]/g, '');
    const ext = path.extname(safeFileName);
    const finalName = downloadFileName.toLowerCase().endsWith(ext.toLowerCase())
      ? downloadFileName
      : `${downloadFileName}${ext}`;

    res.setHeader('Content-Type', mimeType);
    res.setHeader(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${finalName}"`
    );
    return res.sendFile(fullPath);
  } catch (error) {
    next(error);
  }
};
