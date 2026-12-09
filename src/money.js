class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.status = 400;
  }
}

const RUPEE_REGEX = /^(\d+)(?:\.(\d{1,2}))?$/;

function parseRupeesToPaise(str) {
  if (typeof str !== 'string') {
    throw new ValidationError('Amount must be a rupee string');
  }
  const match = RUPEE_REGEX.exec(str);
  if (!match) {
    throw new ValidationError(`Invalid rupee amount: "${str}"`);
  }
  const whole = BigInt(match[1]);
  const frac = BigInt((match[2] || '').padEnd(2, '0'));
  return whole * 100n + frac;
}

function formatPaise(paise) {
  if (typeof paise !== 'bigint') {
    throw new ValidationError('Paise value must be a BigInt');
  }
  const sign = paise < 0n ? '-' : '';
  const abs = paise < 0n ? -paise : paise;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${sign}${whole.toString()}.${frac}`;
}

function divRoundHalfUp(n, d) {
  if (typeof n !== 'bigint' || typeof d !== 'bigint') {
    throw new ValidationError('divRoundHalfUp requires BigInt arguments');
  }
  if (n < 0n) {
    throw new ValidationError('divRoundHalfUp requires non-negative numerator');
  }
  if (d <= 0n) {
    throw new ValidationError('divRoundHalfUp requires positive denominator');
  }
  return (n * 2n + d) / (2n * d);
}

module.exports = {
  ValidationError,
  parseRupeesToPaise,
  formatPaise,
  divRoundHalfUp,
};
