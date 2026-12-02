import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import net from 'node:net';
import { Sequelize } from 'sequelize';
import dotenv from 'dotenv';

// Prefer IPv4 DNS resolution first to prevent ETIMEDOUT on networks without IPv6 routing
dns.setDefaultResultOrder('ipv4first');

dotenv.config();

const isPostgres = Boolean(process.env.DB_CONNECTION_STRING);

// Parse original DB hostname once so fallback DNS resolution preserves TLS SNI
let originalPgHost = null;
if (isPostgres) {
  try {
    originalPgHost = new URL(process.env.DB_CONNECTION_STRING).hostname;
  } catch {
    originalPgHost = null;
  }
}

const publicDnsResolver = new dnsPromises.Resolver({ timeout: 2000, tries: 1 });
publicDnsResolver.setServers(['1.1.1.1', '8.8.8.8', '8.8.4.4']);

let cachedResolvedHost = { ip: null, expiresAt: 0 };

export const clearDnsCache = () => {
  cachedResolvedHost = { ip: null, expiresAt: 0 };
};

const resolveHostWithFallback = async (hostname) => {
  if (!hostname || net.isIP(hostname) !== 0) return hostname;

  // 1. Try OS DNS resolver (IPv4) first
  try {
    const { address } = await dnsPromises.lookup(hostname, { family: 4 });
    if (address) {
      cachedResolvedHost = { ip: address, expiresAt: Date.now() + 5 * 60 * 1000 };
      return address;
    }
  } catch {
    // Fall through to public DNS resolvers when local ISP/router DNS drops or times out
  }

  // 2. Fallback to Cloudflare / Google public DNS (1.1.1.1 / 8.8.8.8)
  try {
    const addresses = await publicDnsResolver.resolve4(hostname);
    if (addresses && addresses.length > 0) {
      const address = addresses[0];
      cachedResolvedHost = { ip: address, expiresAt: Date.now() + 5 * 60 * 1000 };
      return address;
    }
  } catch {
    // Fall through to recently cached IP if available
  }

  // 3. Fallback to recently cached valid IP (within 5 min TTL)
  if (cachedResolvedHost.ip && cachedResolvedHost.expiresAt > Date.now()) {
    return cachedResolvedHost.ip;
  }

  return hostname;
};

const sequelize = isPostgres
  ? new Sequelize(process.env.DB_CONNECTION_STRING, {
    dialect: 'postgres',
    dialectOptions: {
      ssl: {
        require: true,
        rejectUnauthorized: false,
        ...(originalPgHost && net.isIP(originalPgHost) === 0
          ? { servername: originalPgHost }
          : {}),
      },
      keepAlive: true,
      connectionTimeoutMillis: 15000,
    },
    pool: {
      max: 5,
      min: 0,
      acquire: 30000,
      idle: 10000,
    },
    retry: {
      max: 3,
      match: [
        /SequelizeHostNotFoundError/,
        /SequelizeHostNotReachableError/,
        /SequelizeConnectionError/,
        /SequelizeConnectionRefusedError/,
        /SequelizeConnectionTimedOutError/,
        /ENOTFOUND/,
        /EAI_AGAIN/,
        /ETIMEDOUT/,
        /ECONNRESET/,
      ],
    },
    hooks: {
      beforeConnect: async (config) => {
        if (originalPgHost && net.isIP(originalPgHost) === 0) {
          const resolvedIp = await resolveHostWithFallback(originalPgHost);
          config.host = resolvedIp;
          config.dialectOptions = {
            ...(config.dialectOptions || {}),
            ssl: {
              require: true,
              rejectUnauthorized: false,
              ...(config.dialectOptions?.ssl || {}),
              servername: originalPgHost,
            },
          };
        }
      },
    },
    logging: false,
  })
  : new Sequelize({
    dialect: 'sqlite',
    storage: process.env.DB_STORAGE || './database.sqlite',
    logging: false,
  });

export default sequelize;
