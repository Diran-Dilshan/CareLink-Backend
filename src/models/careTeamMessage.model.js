import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const CareTeamMessage = sequelize.define(
  'CareTeamMessage',
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    alertId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    patientId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    doctorId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    senderUserId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    senderName: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    senderRole: {
      type: DataTypes.ENUM('nurse', 'doctor', 'admin'),
      allowNull: false,
    },
    message: {
      type: DataTypes.TEXT,
      allowNull: false,
    },
    isCoveringDoctor: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    requiresAction: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    taskText: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    taskStatus: {
      type: DataTypes.ENUM('Pending', 'Verified'),
      allowNull: true,
    },
    verifiedBy: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    verifiedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    readAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
  },
  {
    tableName: 'CareTeamMessages',
    timestamps: true,
  }
);

export default CareTeamMessage;
