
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

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME,

  ...(serverPublicKey ? { serverPublicKey } : {}),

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
