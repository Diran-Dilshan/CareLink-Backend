import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const WardAdmission = sequelize.define(
  'WardAdmission',
  {
    id: {
      type: DataTypes.STRING,
      primaryKey: true,
    },
    patientId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    doctorId: {
      type: DataTypes.UUID,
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
    doctorName: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    ward: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: 'TBD',
    },
    assignedNurseId: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    assignedNurseName: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    nurseNotes: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    status: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: 'Admission Ordered',
    },
    admittedAt: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
    dischargedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
  },
  {
    timestamps: true,
  }
);

export default WardAdmission;
