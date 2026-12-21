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
  // ── 주인 계좌 주문 기록. 보내기 전에 먼저 적고, 결과를 나중에 채운다(unknown = 접수 여부 모름) ──
  `CREATE TABLE IF NOT EXISTS trade_orders (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    nonce CHAR(36) NOT NULL UNIQUE,
    side ENUM('buy','sell') NOT NULL,
    code VARCHAR(20) NOT NULL,
    qty INT NOT NULL,
    price INT NOT NULL,
    status ENUM('sending','accepted','rejected','unknown') NOT NULL DEFAULT 'sending',
    order_no VARCHAR(20) NULL,
    message VARCHAR(300) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  // ── 과거 시세(모델 학습·검증용). 일봉만, 액면분할 반영 가격 ──
  `CREATE TABLE IF NOT EXISTS price_symbols (
    market ENUM('kr','us') NOT NULL,
    code VARCHAR(20) NOT NULL,
    name VARCHAR(120) NOT NULL,
    sym VARCHAR(20) NULL,
    ex VARCHAR(20) NULL,
    listed TINYINT NOT NULL DEFAULT 1,
    first_d DATE NULL,
    last_d DATE NULL,
    bars INT NOT NULL DEFAULT 0,
    synced_at DATETIME NULL,
    volume_at DATETIME NULL,
    error VARCHAR(200) NULL,
    PRIMARY KEY (market, code)
  )`,
  // 거래량에 곱할 배수(분할·병합 보정). from_d 부터 다음 줄 전날까지 적용. 줄이 없는 종목은 검증에 쓰지 않는다
  `CREATE TABLE IF NOT EXISTS volume_factors (
    market ENUM('kr','us') NOT NULL,
    code VARCHAR(20) NOT NULL,
    from_d DATE NOT NULL,
    f DOUBLE NOT NULL,
    PRIMARY KEY (market, code, from_d)
  )`,
  `CREATE TABLE IF NOT EXISTS price_bars (
    market ENUM('kr','us') NOT NULL,
    code VARCHAR(20) NOT NULL,
    d DATE NOT NULL,
    o DOUBLE NOT NULL,
    h DOUBLE NOT NULL,
    l DOUBLE NOT NULL,
    c DOUBLE NOT NULL,
    v BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (market, code, d)
  )`,
  // ── 매매 규칙과 검증 결과. spec 은 조건식(영상에서 뽑은 규칙도 같은 형식으로 들어온다) ──
  `CREATE TABLE IF NOT EXISTS trade_rules (
    rule_key VARCHAR(60) PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    dir ENUM('up','down') NOT NULL,
    descr VARCHAR(400) NOT NULL,
    spec JSON NOT NULL,
    source_url VARCHAR(300) NULL,
    active TINYINT NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  // ── 규칙을 뽑을 유튜브 영상. extracted 는 AI 가 뽑은 원본(조건식으로 못 바꾼 규칙 포함) ──
  `CREATE TABLE IF NOT EXISTS rule_videos (
    video_id VARCHAR(20) PRIMARY KEY,
    title VARCHAR(300) NOT NULL,
    channel VARCHAR(120) NOT NULL,
    market ENUM('kr','us') NOT NULL,
    style ENUM('short','long') NOT NULL,
    seconds INT NOT NULL,
    views BIGINT UNSIGNED NOT NULL DEFAULT 0,
    published_at DATETIME NULL,
    status ENUM('new','done','error') NOT NULL DEFAULT 'new',
    summary TEXT NULL,
    extracted JSON NULL,
    model VARCHAR(60) NULL,
    tokens INT NULL,
    error VARCHAR(300) NULL,
    read_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  // 같은 조건식이 여러 영상에서 나오면 규칙은 하나, 출처만 여러 줄
  `CREATE TABLE IF NOT EXISTS rule_sources (
    rule_key VARCHAR(60) NOT NULL,
    video_id VARCHAR(20) NOT NULL,
    at_sec INT NULL,
    note VARCHAR(500) NULL,
    PRIMARY KEY (rule_key, video_id)
  )`,
  `CREATE TABLE IF NOT EXISTS rule_results (
    market ENUM('kr','us') NOT NULL,
    rule_key VARCHAR(60) NOT NULL,
    horizon SMALLINT NOT NULL,
    period ENUM('select','confirm') NOT NULL,
    n INT NOT NULL,
    win_rate DOUBLE NULL,
    avg_net DOUBLE NULL,
    median_net DOUBLE NULL,
    p5_net DOUBLE NULL,
    edge DOUBLE NULL,
    t_stat DOUBLE NULL,
    from_d DATE NULL,
    to_d DATE NULL,
    run_at DATETIME NOT NULL,
    PRIMARY KEY (market, rule_key, horizon, period)
  )`,
  // ── 단타(5일)·장투(60일) AI 의 성적표와, 가장 최근 거래일에 매긴 종목별 점수 ──
  `CREATE TABLE IF NOT EXISTS ai_models (
    market ENUM('kr','us') NOT NULL,
    horizon SMALLINT NOT NULL,
    score_d DATE NOT NULL,
    metrics JSON NOT NULL,
    trained_at DATETIME NOT NULL,
    PRIMARY KEY (market, horizon)
  )`,
  // 자동 매매가 맡은 종목과 한 일
  `CREATE TABLE IF NOT EXISTS auto_positions (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    mode ENUM('short','long') NOT NULL,
    code VARCHAR(20) NOT NULL,
    name VARCHAR(120) NOT NULL,
    qty INT NOT NULL,
    signal_d DATE NOT NULL,
    buy_p INT NOT NULL,
    sell_p INT NOT NULL,
    stop_p INT NOT NULL,
    buy_until DATE NOT NULL,
    sell_by DATE NULL,
    status ENUM('buying','holding','closing','done','cancelled') NOT NULL,
    order_no VARCHAR(20) NULL,
    order_d DATE NULL,
    entry INT NULL,
    exit_p INT NULL,
    reason VARCHAR(20) NULL,
    touched BIGINT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY (status), KEY (mode, signal_d)
  )`,
  `CREATE TABLE IF NOT EXISTS auto_log (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    mode ENUM('short','long') NOT NULL,
    text VARCHAR(300) NOT NULL,
    at DATETIME NOT NULL
  )`,
  // 스스로 찾은 차트 모양 묶음과 그 성적
  `CREATE TABLE IF NOT EXISTS shape_clusters (
    market ENUM('kr','us') NOT NULL,
    id SMALLINT NOT NULL,
    points JSON NOT NULL,
    share DOUBLE NOT NULL,
    results JSON NOT NULL,
    run_at DATETIME NOT NULL,
    PRIMARY KEY (market, id)
  )`,
  // 가격 안내: 그날 종가 기준 매수가·매도가·손절가
  `CREATE TABLE IF NOT EXISTS ai_bands (
    market ENUM('kr','us') NOT NULL,
    horizon SMALLINT NOT NULL,
    code VARCHAR(20) NOT NULL,
    close DOUBLE NOT NULL,
    buy_p DOUBLE NOT NULL,
    sell_p DOUBLE NOT NULL,
    stop_p DOUBLE NOT NULL,
    PRIMARY KEY (market, horizon, code)
  )`,
  `CREATE TABLE IF NOT EXISTS ai_scores (
    market ENUM('kr','us') NOT NULL,
    horizon SMALLINT NOT NULL,
    code VARCHAR(20) NOT NULL,
    pct DOUBLE NOT NULL,
    reasons JSON NOT NULL,
    PRIMARY KEY (market, horizon, code)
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
  // 모의·실전 구분이 없던 때의 주문 기록은 모두 실전이었다
  for (const t of ['trade_orders', 'auto_positions', 'auto_log']) {
    const [cols] = await pool.query(`SHOW COLUMNS FROM ${t} LIKE 'env'`);
    if (cols.length) continue;
    try {
      await pool.query(`ALTER TABLE ${t} ADD COLUMN env ENUM('live','paper') NOT NULL DEFAULT 'live' AFTER id`);
    } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e; // 다른 프로세스가 방금 넣었다
    }
  }
}

export async function q(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}
