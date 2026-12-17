
const mysql = require('mysql2/promise');
const fs = require('fs');

const requiredEnv = ['DB_HOST', 'DB_USER', 'DB_NAME'];
const missingEnv = requiredEnv.filter((key) => !process.env[key]);

if (missingEnv.length) {
  throw new Error(
    `Missing database environment variables: ${missingEnv.join(', ')}`
  );
}

const isIntegrationTest = process.env.NODE_ENV === 'test';
const isProduction = process.env.NODE_ENV === 'production';

if (
  isIntegrationTest &&
  process.env.DB_NAME !== 'wandernest_test'
) {
  throw new Error(
    `Integration tests blocked: expected database "wandernest_test", ` +
    `but received "${process.env.DB_NAME}".`
  );
}

// Optional pinned RSA public key for local MySQL authentication.
const publicKeyPath = process.env.MYSQL_SERVER_PUBLIC_KEY_PATH;

let serverPublicKey;

if (publicKeyPath) {
  try {
    serverPublicKey = fs.readFileSync(publicKeyPath);
  } catch {
    throw new Error(
      'Configured MySQL server public key cannot be read.'
    );
  }
}

// TiDB Cloud SSL/TLS CA certificate.
// Supports either a certificate provided through an environment variable
// or a certificate file path.
let sslCa = null;

if (process.env.MYSQL_SSL_CA) {
  sslCa = process.env.MYSQL_SSL_CA.replace(/\\n/g, '\n');
} else if (process.env.MYSQL_SSL_CA_PATH) {
  try {
    sslCa = fs.readFileSync(process.env.MYSQL_SSL_CA_PATH);
  } catch {
    throw new Error(
      'Configured MySQL SSL CA certificate cannot be read.'
    );
  }
}

// Require verified TLS in production.
if (isProduction && !sslCa) {
  throw new Error(
    'Production database connection requires MYSQL_SSL_CA or MYSQL_SSL_CA_PATH.'
  );
}

const sslConfig = sslCa
  ? {
      ca: sslCa,
      rejectUnauthorized: true,
    }
  : undefined;

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME,

  ...(serverPublicKey ? { serverPublicKey } : {}),
  ...(sslConfig ? { ssl: sslConfig } : {}),

  waitForConnections: true,
  connectionLimit: 10,
  maxIdle: 10,
  idleTimeout: 60000,
  queueLimit: 0,
  charset: 'utf8mb4',
  timezone: 'Z',
  decimalNumbers: true,
});

async function testDatabaseConnection() {
  const connection = await pool.getConnection();

  try {
    const [rows] = await connection.query(
      'SELECT DATABASE() AS databaseName, VERSION() AS version'
    );

    return rows[0];
  } finally {
    connection.release();
  }
}

module.exports = { pool, testDatabaseConnection };
