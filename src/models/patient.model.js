import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const Patient = sequelize.define('Patient', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  userId: {
    type: DataTypes.UUID,
    allowNull: false,
  },
  age: {
    type: DataTypes.INTEGER,
    allowNull: true,
  },
  gender: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  bloodType: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  phone: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  address: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  medicalHistory: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  wellbeingStatus: {
    type: DataTypes.STRING,
    defaultValue: 'Stable',
  },
  activeAlertsCount: {
    type: DataTypes.INTEGER,
    defaultValue: 0,
  },
  healthSummary: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  diagnosis: {
    type: DataTypes.STRING,
    defaultValue: 'Pending Assessment',
  },
  room: {
    type: DataTypes.STRING,
    defaultValue: 'Outpatient',
  },
  medicationAdherence: {
    type: DataTypes.INTEGER,
    defaultValue: 96,
  },
  allergies: {
    type: DataTypes.STRING,
    defaultValue: 'None',
  },
  warnings: {
    type: DataTypes.STRING,
    defaultValue: 'None',
  },
  status: {
    type: DataTypes.STRING,
    defaultValue: 'Active',
  },
  alertDetail: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  profileImageUrl: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
});

export default Patient;
