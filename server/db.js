import './env.js';
import mysql from 'mysql2/promise';

const base = {
  // DB_SOCKET 이 있으면 같은 컴퓨터의 소켓으로 붙는다(로컬 개발용). 없으면 주소·포트로 붙는다.
  ...(process.env.DB_SOCKET
    ? { socketPath: process.env.DB_SOCKET }
    : { host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306) }),
  // 원격 DB 는 암호화 연결을 쓴다(DB_SSL=1)
  ...(process.env.DB_SSL === '1' ? { ssl: { rejectUnauthorized: true } } : {}),
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
};
const DB_NAME = process.env.DB_NAME || 'stock_insight';
if (!/^[A-Za-z0-9_]+$/.test(DB_NAME)) throw new Error('DB_NAME 형식이 올바르지 않습니다');

export let pool;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(190) NOT NULL UNIQUE,
    password_hash VARCHAR(100) NOT NULL,
    nickname VARCHAR(40) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash CHAR(64) PRIMARY KEY,
    user_id BIGINT UNSIGNED NOT NULL,
    expires_at DATETIME NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS watchlist (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT UNSIGNED NOT NULL,
    market ENUM('kr','us','coin') NOT NULL,
    code VARCHAR(20) NOT NULL,
    name VARCHAR(120) NOT NULL,
    sym VARCHAR(20) NULL,
    ex VARCHAR(20) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_user_item (user_id, market, code),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS alerts (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT UNSIGNED NOT NULL,
    market ENUM('kr','us','coin') NOT NULL,
    code VARCHAR(20) NOT NULL,
    name VARCHAR(120) NOT NULL,
    sym VARCHAR(20) NULL,
    ex VARCHAR(20) NULL,
    direction ENUM('above','below') NOT NULL,
    target_price DECIMAL(24,8) NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    triggered_at DATETIME NULL,
    triggered_price DECIMAL(24,8) NULL,
    seen TINYINT(1) NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX (user_id),
    INDEX (active),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS ai_reports (
    market ENUM('kr','us','coin') NOT NULL,
    code VARCHAR(20) NOT NULL,
    content MEDIUMTEXT NOT NULL,
    model VARCHAR(60) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (market, code)
  )`,
  `CREATE TABLE IF NOT EXISTS ai_chart_reports (
    market ENUM('kr','us','coin') NOT NULL,
    code VARCHAR(20) NOT NULL,
    tf VARCHAR(4) NOT NULL,
    content MEDIUMTEXT NOT NULL,
    model VARCHAR(60) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (market, code, tf)
  )`,
];

export async function initDb() {
  const conn = await mysql.createConnection(base);
  await conn.query(
    `CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  await conn.end();
  pool = mysql.createPool({
    ...base,
    database: DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    decimalNumbers: true,
    timezone: 'Z',
  });
  for (const sql of TABLES) await pool.query(sql);
}

export async function q(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}
