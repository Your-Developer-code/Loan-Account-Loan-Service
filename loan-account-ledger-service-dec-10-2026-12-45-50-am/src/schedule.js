const { ValidationError, divRoundHalfUp } = require('./money');

const SCALE = 10n ** 18n;

const periodsPerYear = Object.freeze({
  weekly: 52,
  monthly: 12,
});

function parseIsoDate(dateStr) {
  if (typeof dateStr !== 'string') {
    throw new ValidationError('firstDueDate must be a YYYY-MM-DD string');
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    throw new ValidationError(`Invalid date format: "${dateStr}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() + 1 !== month ||
    utc.getUTCDate() !== day
  ) {
    throw new ValidationError(`Invalid calendar date: "${dateStr}"`);
  }
  return { year, month, day };
}

function formatUtcDate(date) {
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function computeDueDate(anchor, frequency, periodOffset) {
  if (frequency === 'weekly') {
    const dt = new Date(Date.UTC(anchor.year, anchor.month - 1, anchor.day + 7 * periodOffset));
    return formatUtcDate(dt);
  }
  if (frequency === 'monthly') {
    const totalMonths = anchor.year * 12 + (anchor.month - 1) + periodOffset;
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonthIndex = totalMonths % 12;
    const daysInMonth = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
    const targetDay = Math.min(anchor.day, daysInMonth);
    const dt = new Date(Date.UTC(targetYear, targetMonthIndex, targetDay));
    return formatUtcDate(dt);
  }
  throw new ValidationError(`Unsupported frequency: "${frequency}"`);
}

function buildSchedule({
  principalPaise,
  annualRateBps,
  termPeriods,
  interestType,
  frequency,
  firstDueDate,
}) {
  if (typeof principalPaise !== 'bigint' || principalPaise <= 0n) {
    throw new ValidationError('principalPaise must be a positive BigInt');
  }
  if (!Number.isInteger(annualRateBps) || annualRateBps < 0) {
    throw new ValidationError('annualRateBps must be a non-negative integer');
  }
  if (!Number.isInteger(termPeriods) || termPeriods <= 0) {
    throw new ValidationError('termPeriods must be a positive integer');
  }
  if (interestType !== 'flat' && interestType !== 'reducing') {
    throw new ValidationError(`Unsupported interestType: "${interestType}"`);
  }
  const ppyNum = periodsPerYear[frequency];
  if (!ppyNum) {
    throw new ValidationError(`Unsupported frequency: "${frequency}"`);
  }

  const anchor = parseIsoDate(firstDueDate);
  const bps = BigInt(annualRateBps);
  const term = BigInt(termPeriods);
  const ppy = BigInt(ppyNum);
  const items = [];

  if (interestType === 'flat') {
    const totalInterest = divRoundHalfUp(principalPaise * bps * term, 10000n * ppy);
    const basePrincipal = principalPaise / term;
    const principalRem = principalPaise - basePrincipal * term;
    const baseInterest = totalInterest / term;
    const interestRem = totalInterest - baseInterest * term;

    for (let i = 0; i < termPeriods; i++) {
      const isLast = i === termPeriods - 1;
      items.push({
        instalment_no: i + 1,
        due_date: computeDueDate(anchor, frequency, i),
        principal_due_paise: isLast ? basePrincipal + principalRem : basePrincipal,
        interest_due_paise: isLast ? baseInterest + interestRem : baseInterest,
      });
    }
    return items;
  }

  // Reducing-balance EMI schedule using fixed-point SCALE = 10n**18n.
  let emi;
  if (bps === 0n) {
    emi = divRoundHalfUp(principalPaise, term);
  } else {
    const rScaled = divRoundHalfUp(bps * SCALE, 10000n * ppy);
    const onePlusR = SCALE + rScaled;
    let pow = SCALE;
    for (let i = 0; i < termPeriods; i++) {
      pow = divRoundHalfUp(pow * onePlusR, SCALE);
    }
    emi = divRoundHalfUp(principalPaise * rScaled * pow, SCALE * (pow - SCALE));
  }

  let balance = principalPaise;
  for (let i = 0; i < termPeriods; i++) {
    const interest = divRoundHalfUp(balance * bps, 10000n * ppy);
    let principal;
    if (i === termPeriods - 1) {
      principal = balance;
    } else {
      principal = emi - interest;
      if (principal < 0n) principal = 0n;
      if (principal > balance) principal = balance;
    }
    balance -= principal;

    items.push({
      instalment_no: i + 1,
      due_date: computeDueDate(anchor, frequency, i),
      principal_due_paise: principal,
      interest_due_paise: interest,
    });
  }

  return items;
}

module.exports = {
  buildSchedule,
  periodsPerYear,
};
