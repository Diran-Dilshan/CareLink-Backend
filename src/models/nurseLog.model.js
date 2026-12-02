import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const NurseLog = sequelize.define('NurseLog', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  patientId: {
    type: DataTypes.UUID,
    allowNull: true,
  },
  admissionId: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  nurseId: {
    type: DataTypes.UUID,
    allowNull: true,
  },
  patientName: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  vitals: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  bloodPressure: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  heartRate: {
    type: DataTypes.FLOAT,
    allowNull: true,
  },
  respiratoryRate: {
    type: DataTypes.FLOAT,
    allowNull: true,
  },
  temperature: {
    type: DataTypes.FLOAT,
    allowNull: true,
  },
  spO2: {
    type: DataTypes.FLOAT,
    allowNull: true,
  },
  notes: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  loggedBy: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  loggedAt: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  escalated: {
    type: DataTypes.BOOLEAN,
    defaultValue: false,
  },
  escalationLevel: {
    type: DataTypes.STRING, // 'Normal' | 'Warning' | 'Critical'
    defaultValue: 'Normal',
  },
  escalationStatus: {
    type: DataTypes.STRING, // 'Normal' | 'Warning' | 'Critical' | 'Acknowledged' | 'Reviewed' | 'Resolved'
    defaultValue: 'Normal',
  },
  reviewedBy: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  reviewedAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  clinicalAction: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
});

export default NurseLog;
