import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const CriticalAlert = sequelize.define(
  'CriticalAlert',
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
    admissionId: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    vitalLogId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    assignedDoctorId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    assignedNurseId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    reportedByName: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    ward: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    alertType: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    severity: {
      type: DataTypes.ENUM('Critical', 'Warning', 'High'),
      allowNull: false,
      defaultValue: 'Critical',
    },
    message: {
      type: DataTypes.TEXT,
      allowNull: false,
    },
    recordedValue: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    vitalsSnapshot: {
      type: DataTypes.JSON,
      allowNull: true,
    },
    status: {
      type: DataTypes.ENUM('Active', 'Acknowledged', 'Under Review', 'Resolved'),
      allowNull: false,
      defaultValue: 'Active',
    },
    acknowledgedBy: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    acknowledgedByUserId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    acknowledgedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    resolvedBy: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    resolvedByUserId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    resolvedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    clinicalNotes: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    interimOrders: {
      type: DataTypes.JSON,
      allowNull: true,
    },
    statusHistory: {
      type: DataTypes.JSON,
      defaultValue: [],
    },
    escalatedLevel: {
      type: DataTypes.INTEGER,
      defaultValue: 0,
    },
    escalatedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    escalatedTo: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    dedupKey: {
      type: DataTypes.STRING,
      allowNull: true,
    },
  },
  {
    tableName: 'CriticalAlerts',
    indexes: [
      { fields: ['patientId'] },
      { fields: ['assignedDoctorId'] },
      { fields: ['assignedNurseId'] },
      { fields: ['status', 'createdAt'] },
      { fields: ['dedupKey', 'status'] },
    ],
  }
);

export default CriticalAlert;
