require('dotenv').config();
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { pool, withTransaction } = require('../src/db');
const { formatPaise } = require('../src/money');
const { createBorrower, createProduct, createLoan, disburseLoan } = require('../src/loans');

function createRng(seed = 20261209) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addDaysUtc(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

async function ensureUsers(defaultPassword) {
  const passwordHash = await bcrypt.hash(defaultPassword, 10);
  const specs = [
    { username: 'officer1', role: 'loan_officer' },
    { username: 'manager1', role: 'manager' },
    { username: 'auditor1', role: 'auditor' },
  ];
  const users = {};
  for (const spec of specs) {
    const existing = await pool.query('SELECT id, username, role FROM users WHERE username = $1', [
      spec.username,
    ]);
    if (existing.rows.length > 0) {
      users[spec.role] = existing.rows[0];
    } else {
      const inserted = await pool.query(
        `INSERT INTO users (username, password_hash, role)
         VALUES ($1, $2, $3)
         RETURNING id, username, role`,
        [spec.username, passwordHash, spec.role]
      );
      users[spec.role] = inserted.rows[0];
    }
  }
  return users;
}

async function ensureProducts(managerId) {
  const specs = [
    {
      name: 'Weekly Group Loan',
      interestType: 'reducing',
      frequency: 'weekly',
      annualRateBps: 1800,
      penaltyDailyBps: 5,
    },
    {
      name: 'Monthly EMI Loan',
      interestType: 'reducing',
      frequency: 'monthly',
      annualRateBps: 2400,
      penaltyDailyBps: 5,
    },
    {
      name: 'Flat Rate Loan',
      interestType: 'flat',
      frequency: 'monthly',
      annualRateBps: 2400,
      penaltyDailyBps: 5,
    },
  ];
  const existing = await pool.query('SELECT * FROM loan_products');
  const byName = new Map(existing.rows.map((r) => [r.name, r]));
  const products = [];
  for (const spec of specs) {
    if (byName.has(spec.name)) {
      products.push(byName.get(spec.name));
    } else {
      products.push(await createProduct({ ...spec, userId: managerId }));
    }
  }
  return products;
}

function generateSyntheticEvents({
  disbursedLoans,
  undisbursedLoanIds,
  totalEvents = 5000,
  seed = 20261209,
}) {
  const rng = createRng(seed);
  const events = [];
  const emittedPerLoan = new Map();
  let seq = 1;

  function nextEventId(prefix = 'evt') {
    const id = `${prefix}-${String(seq).padStart(5, '0')}`;
    seq += 1;
    return id;
  }

  // Reserve ~1% (up to 50) intentional invalid/rejectable events and ~5% duplicates + ~5% out-of-order.
  const invalidTarget = Math.min(50, Math.max(1, Math.floor(totalEvents * 0.02)));
  const duplicateTarget = Math.min(250, Math.max(1, Math.floor(totalEvents * 0.05)));
  const outOfOrderTarget = Math.min(250, Math.max(1, Math.floor(totalEvents * 0.05)));
  const validInOrderTarget = Math.max(
    1,
    totalEvents - invalidTarget - duplicateTarget - outOfOrderTarget
  );

  // Pick up to 5 non-overdue loans (or slice when >= 6 loans) to pay off completely so later events hit closed_loan.
  const payoffCount = disbursedLoans.length >= 6 ? 5 : 0;
  const payoffLoans = disbursedLoans.slice(0, payoffCount);
  const streamLoans = disbursedLoans.slice(payoffCount);

  for (const loan of payoffLoans) {
    const totalDuePaise = loan.schedule.reduce(
      (s, it) => s + it.principal_due_paise + it.interest_due_paise,
      0n
    );
    const paidDate = addDaysUtc(loan.disbursed_on, 5);
    const ev = {
      event_id: nextEventId('payoff'),
      loan_id: loan.id.toString(),
      amount: formatPaise(totalDuePaise),
      paid_at: `${paidDate}T10:00:00.000Z`,
    };
    events.push(ev);
    emittedPerLoan.set(loan.id.toString(), [ev]);

    // Subsequent payment on the closed loan -> triggers closed_loan rejection.
    events.push({
      event_id: nextEventId('closed'),
      loan_id: loan.id.toString(),
      amount: '100.00',
      paid_at: `${addDaysUtc(paidDate, 1)}T10:00:00.000Z`,
    });
  }

  // Generate normal in-order partial/instalment payments across the remaining disbursed loans.
  const loanCursorDay = new Map();
  for (const loan of streamLoans) {
    loanCursorDay.set(loan.id.toString(), 2);
  }

  const validEventsPool = [];
  let genGuard = 0;
  while (events.length < validInOrderTarget && streamLoans.length > 0 && genGuard < totalEvents * 10) {
    genGuard += 1;
    const loan = streamLoans[Math.floor(rng() * streamLoans.length)];
    const loanKey = loan.id.toString();
    const curOffset = loanCursorDay.get(loanKey);
    const nextOffset = curOffset + 1 + Math.floor(rng() * 3);
    const paidDate = addDaysUtc(loan.disbursed_on, nextOffset);
    if (paidDate > '2026-11-25') {
      continue;
    }
    loanCursorDay.set(loanKey, nextOffset);

    // Small partial repayments (10% - 40% of one instalment) keep balances positive across many events.
    const inst = loan.schedule[0];
    const instTotal = inst.principal_due_paise + inst.interest_due_paise;
    const pct = BigInt(10 + Math.floor(rng() * 30));
    const partPaise = (instTotal * pct) / 100n;
    const safePaise = partPaise > 100n ? partPaise : 100n;

    const hour = String(8 + Math.floor(rng() * 10)).padStart(2, '0');
    const min = String(Math.floor(rng() * 60)).padStart(2, '0');
    const ev = {
      event_id: nextEventId('rep'),
      loan_id: loanKey,
      amount: formatPaise(safePaise),
      paid_at: `${paidDate}T${hour}:${min}:00.000Z`,
    };
    events.push(ev);
    validEventsPool.push({ ev, loan });
    if (!emittedPerLoan.has(loanKey)) {
      emittedPerLoan.set(loanKey, []);
    }
    emittedPerLoan.get(loanKey).push(ev);
  }

  // Add out-of-order events (paid_at earlier than an already-emitted event for the same loan).
  let oooAdded = 0;
  let guard = 0;
  while (oooAdded < outOfOrderTarget && validEventsPool.length > 0 && guard < 10000) {
    guard += 1;
    const pick = validEventsPool[Math.floor(rng() * validEventsPool.length)];
    const loan = pick.loan;
    const prevList = emittedPerLoan.get(loan.id.toString()) || [];
    if (prevList.length === 0) continue;
    const latestPaidDate = prevList[prevList.length - 1].paid_at.slice(0, 10);
    if (latestPaidDate <= addDaysUtc(loan.disbursed_on, 1)) continue;

    // Choose a paid_at right after disbursed_on and strictly earlier than latestPaidDate.
    const earlierDate = addDaysUtc(loan.disbursed_on, 1);
    if (earlierDate >= latestPaidDate) continue;

    const ev = {
      event_id: nextEventId('ooo'),
      loan_id: loan.id.toString(),
      amount: '50.00',
      paid_at: `${earlierDate}T09:15:00.000Z`,
    };
    events.push(ev);
    oooAdded += 1;
  }

  // Add controlled invalid events covering all rejection reasons.
  const sampleDisbursed = streamLoans[0] || disbursedLoans[0];
  let invalidAdded = 0;
  while (events.length < totalEvents - duplicateTarget && invalidAdded < invalidTarget) {
    const kind = invalidAdded % 5;
    if (kind === 0) {
      events.push({
        event_id: nextEventId('inv'),
        loan_id: '999999999',
        amount: '100.00',
        paid_at: '2026-06-01T10:00:00.000Z',
      });
    } else if (kind === 1 && undisbursedLoanIds.length > 0) {
      events.push({
        event_id: nextEventId('inv'),
        loan_id: undisbursedLoanIds[invalidAdded % undisbursedLoanIds.length].toString(),
        amount: '100.00',
        paid_at: '2026-06-01T10:00:00.000Z',
      });
    } else if (kind === 2) {
      events.push({
        event_id: nextEventId('inv'),
        loan_id: sampleDisbursed.id.toString(),
        amount: '-25.00',
        paid_at: '2026-06-01T10:00:00.000Z',
      });
    } else if (kind === 3) {
      events.push({
        event_id: nextEventId('inv'),
        loan_id: sampleDisbursed.id.toString(),
        amount: '99999999.00',
        paid_at: '2026-06-01T10:00:00.000Z',
      });
    } else {
      events.push({
        event_id: nextEventId('inv'),
        loan_id: sampleDisbursed.id.toString(),
        amount: '100.00',
        paid_at: addDaysUtc(sampleDisbursed.disbursed_on, -2) + 'T10:00:00.000Z',
      });
    }
    invalidAdded += 1;
  }

  // Fill remaining slots up to exact totalEvents with exact duplicate copies (~5%).
  while (events.length < totalEvents && validEventsPool.length > 0) {
    const source = validEventsPool[Math.floor(rng() * validEventsPool.length)].ev;
    events.push({
      event_id: source.event_id,
      loan_id: source.loan_id,
      amount: source.amount,
      paid_at: source.paid_at,
    });
  }

  return events.map(({ event_id, loan_id, amount, paid_at }) => ({
    event_id,
    loan_id,
    amount,
    paid_at,
  }));
}

async function seedDatabase({
  borrowerCount = 220,
  loanCount = 300,
  totalEvents = 5000,
  eventsPath = path.join(__dirname, '..', 'data', 'events.json'),
} = {}) {
  const defaultPassword = process.env.SEED_DEFAULT_PASSWORD || 'demo-pass-123';
  const users = await ensureUsers(defaultPassword);
  const officerId = users.loan_officer.id;
  const managerId = users.manager.id;
  const products = await ensureProducts(managerId);

  const existingBorrowersRes = await pool.query('SELECT COUNT(*)::INT AS cnt FROM borrowers');
  let borrowers;
  if (existingBorrowersRes.rows[0].cnt >= borrowerCount) {
    const bRes = await pool.query('SELECT * FROM borrowers ORDER BY id ASC LIMIT $1', [
      borrowerCount,
    ]);
    borrowers = bRes.rows;
  } else {
    const villages = ['Rampur', 'Sitapur', 'Devgarh', 'Kalyanpur', 'Nandgaon', 'Suryapur'];
    borrowers = [];
    for (let i = 1; i <= borrowerCount; i++) {
      const hasGroup = i % 3 === 1;
      const b = await createBorrower({
        name: `Borrower ${String(i).padStart(3, '0')}`,
        phone: `90000${String(10000 + i).slice(-5)}`,
        village: villages[i % villages.length],
        groupId: hasGroup ? `GRP-${String(Math.ceil(i / 10)).padStart(3, '0')}` : null,
        userId: officerId,
      });
      borrowers.push(b);
    }
  }

  const existingLoansRes = await pool.query('SELECT COUNT(*)::INT AS cnt FROM loans');
  const disbursedLoans = [];
  const undisbursedLoanIds = [];

  if (existingLoansRes.rows[0].cnt >= loanCount) {
    const lRes = await pool.query('SELECT * FROM loans ORDER BY id ASC LIMIT $1', [loanCount]);
    for (const loan of lRes.rows) {
      if (loan.status === 'disbursed') {
        const sRes = await pool.query(
          'SELECT * FROM schedule_items WHERE loan_id = $1 ORDER BY instalment_no ASC',
          [loan.id.toString()]
        );
        disbursedLoans.push({ ...loan, schedule: sRes.rows });
      } else if (loan.status === 'created') {
        undisbursedLoanIds.push(loan.id);
      }
    }
  } else {
    const rng = createRng(998877);
    const principals = ['10000.00', '12000.00', '15000.00', '24000.00', '30000.00'];
    for (let i = 0; i < loanCount; i++) {
      const borrower = borrowers[i % borrowers.length];
      const product = products[i % products.length];
      const termPeriods = product.frequency === 'weekly' ? 24 : 12;
      const dayOffset = Math.floor(rng() * 180);
      const disbursedOn = i < 5 ? '2026-11-15' : addDaysUtc('2025-02-01', dayOffset);
      const firstDueDate =
        i < 5 ? '2026-12-15' : addDaysUtc(disbursedOn, product.frequency === 'weekly' ? 7 : 30);

      const created = await createLoan({
        borrowerId: borrower.id,
        productId: product.id,
        principalStr: principals[i % principals.length],
        termPeriods,
        firstDueDate,
        userId: officerId,
      });

      if (i < loanCount - 10) {
        const disbursed = await disburseLoan({
          loanId: created.loan.id,
          disbursedOn,
          userId: managerId,
        });
        disbursedLoans.push({ ...disbursed.loan, schedule: created.schedule_items });
      } else {
        undisbursedLoanIds.push(created.loan.id);
      }
    }
  }

  if (
    existingLoansRes.rows[0].cnt >= loanCount &&
    fs.existsSync(eventsPath) &&
    process.env.FORCE_REGEN_EVENTS !== '1'
  ) {
    const existingEvents = JSON.parse(fs.readFileSync(eventsPath, 'utf8'));
    return {
      borrowers_count: borrowers.length,
      products_count: products.length,
      disbursed_loans_count: disbursedLoans.length,
      undisbursed_loans_count: undisbursedLoanIds.length,
      events_count: existingEvents.length,
      events_path: eventsPath,
      note: 'Already seeded; reused existing events.json (reset DB volume for a fresh run).',
    };
  }

  const events = generateSyntheticEvents({
    disbursedLoans,
    undisbursedLoanIds,
    totalEvents,
  });

  fs.mkdirSync(path.dirname(eventsPath), { recursive: true });
  fs.writeFileSync(eventsPath, JSON.stringify(events, null, 2));

  return {
    borrowers_count: borrowers.length,
    products_count: products.length,
    disbursed_loans_count: disbursedLoans.length,
    undisbursed_loans_count: undisbursedLoanIds.length,
    events_count: events.length,
    events_path: eventsPath,
  };
}

if (require.main === module) {
  seedDatabase()
    .then(async (summary) => {
      console.log('Seed complete:', summary);
      await pool.end();
    })
    .catch(async (err) => {
      console.error('Seed failed:', err);
      await pool.end();
      process.exit(1);
    });
}

module.exports = {
  seedDatabase,
  generateSyntheticEvents,
};
