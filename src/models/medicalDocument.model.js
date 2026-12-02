import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

export const MEDICAL_DOCUMENT_CATEGORIES = [
  'Laboratory Reports',
  'Diagnostic and Imaging Reports',
  'Patient-Uploaded Medical Documents',
  'AI-Generated Report Summaries',
];

const MedicalDocument = sequelize.define(
  'MedicalDocument',
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    patientId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    uploadedByUserId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    uploadedByName: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: 'Patient',
    },
    uploadedByRole: {
      type: DataTypes.ENUM('Patient', 'Doctor', 'Nurse', 'Admin'),
      allowNull: false,
      defaultValue: 'Patient',
    },
    documentName: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    category: {
      type: DataTypes.ENUM(
        'Laboratory Reports',
        'Diagnostic and Imaging Reports',
        'Patient-Uploaded Medical Documents',
        'AI-Generated Report Summaries'
      ),
      allowNull: false,
      defaultValue: 'Patient-Uploaded Medical Documents',
    },
    fileName: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    fileUrl: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    mimeType: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    fileSize: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    reviewStatus: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: 'Available',
    },
    reviewedBy: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    notes: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    aiSummary: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    aiFindings: {
      type: DataTypes.JSON,
      allowNull: true,
    },
    predictedCondition: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    sourceSymptomId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    sourceAppointmentId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
  },
  {
    tableName: 'MedicalDocuments',
    indexes: [
      { fields: ['patientId'] },
      { fields: ['category'] },
      { fields: ['sourceSymptomId'] },
      { fields: ['sourceAppointmentId'] },
    ],
  }
);

export default MedicalDocument;
