import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const AlertRule = sequelize.define(
  'AlertRule',
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    ruleName: {
      type: DataTypes.STRING,
      allowNull: false,
      unique: true,
    },
    metric: {
      type: DataTypes.ENUM(
        'heartRate',
        'systolicBp',
        'diastolicBp',
        'spO2',
        'respiratoryRate',
        'temperature',
        'observation'
      ),
      allowNull: false,
    },
    alertType: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    criticalLow: {
      type: DataTypes.FLOAT,
      allowNull: true,
    },
    criticalHigh: {
      type: DataTypes.FLOAT,
      allowNull: true,
    },
    highLow: {
      type: DataTypes.FLOAT,
      allowNull: true,
    },
    highHigh: {
      type: DataTypes.FLOAT,
      allowNull: true,
    },
    unit: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    ageMin: {
      type: DataTypes.INTEGER,
      defaultValue: 0,
    },
    ageMax: {
      type: DataTypes.INTEGER,
      defaultValue: 150,
    },
    patientId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    severity: {
      type: DataTypes.ENUM('Critical', 'High'),
      defaultValue: 'Critical',
    },
    isApproved: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    approvedBy: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    approvedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    isActive: {
      type: DataTypes.BOOLEAN,
      defaultValue: true,
    },
  },
  {
    tableName: 'AlertRules',
    indexes: [
      { fields: ['metric', 'isActive', 'isApproved'] },
      { fields: ['patientId'] },
    ],
  }
);

export default AlertRule;
