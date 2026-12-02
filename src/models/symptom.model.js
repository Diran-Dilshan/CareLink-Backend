import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const Symptom = sequelize.define('Symptom', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  patientId: {
    type: DataTypes.UUID,
    allowNull: false,
  },
  symptomsText: {
    type: DataTypes.TEXT,
    allowNull: false,
  },
  severityScore: {
    type: DataTypes.INTEGER,
    allowNull: true,
  },
  triagePriority: {
    type: DataTypes.ENUM('Low', 'Medium', 'High', 'Emergency'),
    allowNull: false,
    defaultValue: 'Low',
  },
  aiRecommendation: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  predictedDisease: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  urgencyLevel: {
    type: DataTypes.STRING,
    defaultValue: 'doctor_recommended',
  },
  specialistType: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  confidence: {
    type: DataTypes.FLOAT,
    allowNull: true,
  },
  isEmergency: {
    type: DataTypes.BOOLEAN,
    defaultValue: false,
  },
  verifiedStatus: {
    type: DataTypes.STRING,
    defaultValue: 'Pending Doctor Review',
  },
  verifiedBy: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  documentUrl: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  documentName: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  matchedSymptoms: {
    type: DataTypes.JSON,
    allowNull: true,
  },
  status: {
    type: DataTypes.STRING,
    defaultValue: 'Pending',
  },
});

export default Symptom;
