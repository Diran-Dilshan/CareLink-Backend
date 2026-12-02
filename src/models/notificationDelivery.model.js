import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const NotificationDelivery = sequelize.define(
  'NotificationDelivery',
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
    recipientUserId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    recipientRole: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    channel: {
      type: DataTypes.ENUM('SOCKET_IO', 'WEB_PUSH', 'IN_APP', 'SMS'),
      allowNull: false,
    },
    deliveryStatus: {
      type: DataTypes.ENUM('Pending', 'Delivered', 'Failed', 'Retrying'),
      allowNull: false,
      defaultValue: 'Pending',
    },
    attemptCount: {
      type: DataTypes.INTEGER,
      defaultValue: 1,
    },
    lastAttemptAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    deliveredAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    errorDetails: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    dedupKey: {
      type: DataTypes.STRING,
      allowNull: true,
    },
  },
  {
    tableName: 'NotificationDeliveries',
    indexes: [
      { fields: ['alertId'] },
      { fields: ['recipientUserId'] },
      { fields: ['deliveryStatus'] },
      { fields: ['dedupKey'] },
    ],
  }
);

export default NotificationDelivery;
