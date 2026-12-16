// 기술 지표 계산. 서버(AI 요약용 수치)와 화면(차트)이 같이 쓴다.
// 모든 함수는 입력과 같은 길이의 배열을 돌려주고, 값이 없는 구간은 null.

export function sma(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = 0;
  for (let i = 0; i < period; i++) prev += values[i];
  prev /= period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

// 와일더 방식 RSI
export function rsi(values, period = 14) {
  const out = new Array(values.length).fill(null);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

export function macd(values, fast = 12, slow = 26, signalPeriod = 9) {
  const f = ema(values, fast);
  const s = ema(values, slow);
  const line = values.map((_, i) => (f[i] == null || s[i] == null ? null : f[i] - s[i]));
  const start = line.findIndex((v) => v != null);
  const signal = new Array(values.length).fill(null);
  if (start >= 0) {
    const sig = ema(line.slice(start), signalPeriod);
    for (let i = 0; i < sig.length; i++) signal[start + i] = sig[i];
  }
  const hist = line.map((v, i) => (v == null || signal[i] == null ? null : v - signal[i]));
  return { line, signal, hist };
}

export function bollinger(values, period = 20, mult = 2) {
  const mid = sma(values, period);
  const upper = new Array(values.length).fill(null);
  const lower = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) sq += (values[j] - mid[i]) ** 2;
    const sd = Math.sqrt(sq / period);
    upper[i] = mid[i] + mult * sd;
    lower[i] = mid[i] - mult * sd;
  }
  return { mid, upper, lower };
}

// 일봉 종가 배열에서 요약 수치를 뽑는다(지표 카드·AI 요약 공용).
export function summarize(closes) {
  const n = closes.length;
  if (n < 2) return null;
  const last = closes[n - 1];
  const at = (arr) => arr[n - 1];
  const ret = (days) => (n > days ? ((last / closes[n - 1 - days] - 1) * 100) : null);
  const m = macd(closes);
  const b = bollinger(closes);
  return {
    last,
    rsi14: at(rsi(closes)),
    ma5: at(sma(closes, 5)),
    ma20: at(sma(closes, 20)),
    ma60: at(sma(closes, 60)),
    ma120: at(sma(closes, 120)),
    macd: at(m.line),
    macdSignal: at(m.signal),
    macdHist: at(m.hist),
    bbUpper: at(b.upper),
    bbLower: at(b.lower),
    ret5: ret(5),
    ret20: ret(20),
    ret60: ret(60),
    ret120: ret(120),
  };
}
