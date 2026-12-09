const {
  ValidationError,
  parseRupeesToPaise,
  formatPaise,
  divRoundHalfUp,
} = require('../src/money');
const { buildSchedule, periodsPerYear } = require('../src/schedule');

function utcMs(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

describe('Money helpers and schedule math', () => {
  test('parseRupeesToPaise, formatPaise, and divRoundHalfUp', () => {
    expect(parseRupeesToPaise('12000.50')).toBe(1200050n);
    expect(parseRupeesToPaise('12000.5')).toBe(1200050n);
    expect(parseRupeesToPaise('12000')).toBe(1200000n);
    expect(parseRupeesToPaise('0')).toBe(0n);

    for (const bad of ['12000.505', '-5', '1e3', 'abc', '']) {
      expect(() => parseRupeesToPaise(bad)).toThrow(ValidationError);
    }

    expect(formatPaise(1200050n)).toBe('12000.50');
    expect(formatPaise(5n)).toBe('0.05');
    expect(divRoundHalfUp(5n, 2n)).toBe(3n);
    expect(divRoundHalfUp(14n, 10n)).toBe(1n);
    expect(periodsPerYear).toEqual({ weekly: 52, monthly: 12 });
  });

  test('flat 12000 rupees, 2400 bps, 6 monthly', () => {
    const principalPaise = parseRupeesToPaise('12000');
    const schedule = buildSchedule({
      principalPaise,
      annualRateBps: 2400,
      termPeriods: 6,
      interestType: 'flat',
      frequency: 'monthly',
      firstDueDate: '2026-01-15',
    });

    expect(schedule).toHaveLength(6);
    for (const row of schedule) {
      expect(typeof row.principal_due_paise).toBe('bigint');
      expect(typeof row.interest_due_paise).toBe('bigint');
      expect(row.principal_due_paise).toBe(200000n);
      expect(row.interest_due_paise).toBe(24000n);
      expect(row.principal_due_paise + row.interest_due_paise).toBe(224000n);
    }

    const totalPrincipal = schedule.reduce((s, r) => s + r.principal_due_paise, 0n);
    const totalInterest = schedule.reduce((s, r) => s + r.interest_due_paise, 0n);
    expect(totalPrincipal).toBe(principalPaise);
    expect(totalInterest).toBe(144000n);
  });

  test('reducing 12000 rupees, 2400 bps, 6 monthly', () => {
    const principalPaise = parseRupeesToPaise('12000');
    const schedule = buildSchedule({
      principalPaise,
      annualRateBps: 2400,
      termPeriods: 6,
      interestType: 'reducing',
      frequency: 'monthly',
      firstDueDate: '2026-01-15',
    });

    expect(schedule).toHaveLength(6);
    expect(schedule[0].interest_due_paise).toBe(24000n);

    const emi = schedule[0].principal_due_paise + schedule[0].interest_due_paise;
    expect(emi >= 214230n && emi <= 214232n).toBe(true);

    let balance = principalPaise;
    for (const row of schedule) {
      expect(typeof row.principal_due_paise).toBe('bigint');
      expect(typeof row.interest_due_paise).toBe('bigint');
      balance -= row.principal_due_paise;
    }

    const sumPrincipal = schedule.reduce((s, r) => s + r.principal_due_paise, 0n);
    expect(sumPrincipal).toBe(principalPaise);
    expect(balance).toBe(0n);
  });

  test('remainder test: 10000.01 rupees over 7 periods (flat and reducing)', () => {
    const principalPaise = parseRupeesToPaise('10000.01');

    const flat = buildSchedule({
      principalPaise,
      annualRateBps: 2400,
      termPeriods: 7,
      interestType: 'flat',
      frequency: 'monthly',
      firstDueDate: '2026-01-10',
    });
    expect(flat.reduce((s, r) => s + r.principal_due_paise, 0n)).toBe(principalPaise);
    for (const r of flat) {
      expect(typeof r.principal_due_paise).toBe('bigint');
      expect(typeof r.interest_due_paise).toBe('bigint');
    }

    const reducing = buildSchedule({
      principalPaise,
      annualRateBps: 2400,
      termPeriods: 7,
      interestType: 'reducing',
      frequency: 'monthly',
      firstDueDate: '2026-01-10',
    });
    expect(reducing.reduce((s, r) => s + r.principal_due_paise, 0n)).toBe(principalPaise);
    for (const r of reducing) {
      expect(typeof r.principal_due_paise).toBe('bigint');
      expect(typeof r.interest_due_paise).toBe('bigint');
    }
  });

  test('weekly 52-period reducing loan', () => {
    const principalPaise = parseRupeesToPaise('52000');
    const schedule = buildSchedule({
      principalPaise,
      annualRateBps: 1800,
      termPeriods: 52,
      interestType: 'reducing',
      frequency: 'weekly',
      firstDueDate: '2026-01-05',
    });

    expect(schedule).toHaveLength(52);
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    for (let i = 1; i < schedule.length; i++) {
      expect(utcMs(schedule[i].due_date) - utcMs(schedule[i - 1].due_date)).toBe(sevenDaysMs);
    }

    let balance = principalPaise;
    for (const row of schedule) {
      expect(typeof row.principal_due_paise).toBe('bigint');
      expect(typeof row.interest_due_paise).toBe('bigint');
      balance -= row.principal_due_paise;
    }
    expect(balance).toBe(0n);
    expect(schedule.reduce((s, r) => s + r.principal_due_paise, 0n)).toBe(principalPaise);
  });

  test('month-end clamp from 2026-01-31', () => {
    const schedule = buildSchedule({
      principalPaise: parseRupeesToPaise('4000'),
      annualRateBps: 1200,
      termPeriods: 4,
      interestType: 'flat',
      frequency: 'monthly',
      firstDueDate: '2026-01-31',
    });

    expect(schedule.map((r) => r.due_date)).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]);
  });
});
