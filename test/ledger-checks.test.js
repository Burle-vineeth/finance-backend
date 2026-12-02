// Giving a loan from the business's cash, ledger entries checked before they are saved, and clients taking only their details
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { app, request, startDb, stopDb, clearDb, auth, seedTeam, seedLoan, today, models } = require('./helpers');

before(startDb);
after(stopDb);
beforeEach(clearDb);

const post = (token, path, body) => request(app).post(path).set(auth(token)).send(body);

const setup = async (capital = 10000) => {
  const team = await seedTeam();
  if (capital) await models.Transaction.create({ type: 'CAPITAL_INJECTION', amount: capital });
  const client = await models.Client.create({ name: 'Ramesh Kumar', phone: '9848012345' });
  const lend = (principalAmount, body = {}) => post(team.admin, '/api/loans', {
    client: String(client._id), principalAmount, expectedReturnAmount: principalAmount * 1.2,
    paymentFrequency: 'DAILY', durationDays: 30, startDate: today(), ...body,
  });
  return { ...team, client, lend };
};

describe('giving a loan', () => {
  it('lends from the cash staff hold too, as long as the business has it in all', async () => {
    const { admin, lend } = await setup(0);
    // ₹1,00,000 of capital, ₹1,000 lent; ₹600 repaid to staff, then ₹99,000 handed to staff: ₹600 in hand, ₹99,600 with staff
    const { loan } = await seedLoan();
    assert.equal((await post(admin, '/api/transactions', { type: 'REPAYMENT', loan: String(loan._id), amount: 600, cashWith: 'STAFF', date: today() })).status, 201);
    assert.equal((await post(admin, '/api/transactions', { type: 'CASH_TRANSFER', amount: 99000, cashWith: 'STAFF' })).status, 201);
    const split = (await request(app).get('/api/transactions/cash').set(auth(admin))).body.data;
    assert.deepEqual(split, { total: 99600, withStaff: 99600, inHand: 0 });

    // More than the admin's hand, within what the business has
    assert.equal((await lend(50000)).status, 201);
    assert.equal((await request(app).get('/api/transactions/cash').set(auth(admin))).body.data.total, 49600);
  });

  it('refuses more than the business has, with staff and in hand together', async () => {
    const { admin, lend } = await setup(10000);
    assert.equal((await post(admin, '/api/transactions', { type: 'CASH_TRANSFER', amount: 4000, cashWith: 'STAFF' })).status, 201);

    const res = await lend(10001);
    assert.equal(res.status, 400);
    assert.match(res.body.error[0], /Not enough cash to lend ₹10,001: you and staff have ₹10,000 together/);
    assert.equal(await models.Loan.countDocuments(), 0);
    assert.equal(await models.Transaction.countDocuments({ type: 'DISBURSEMENT' }), 0);

    // Exactly all of it is fine
    assert.equal((await lend(10000)).status, 201);
  });

  it('says what you have when staff hold nothing', async () => {
    const { lend } = await setup(5000);
    const res = await lend(6000);
    assert.equal(res.status, 400);
    assert.match(res.body.error[0], /you have ₹5,000$/);
  });

  it('lets only one of two loans at once spend the same cash', async () => {
    const { lend } = await setup(10000);
    const results = await Promise.all([lend(8000), lend(8000)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 400]);
    assert.equal(await models.Loan.countDocuments(), 1);
    assert.equal(await models.Transaction.countDocuments({ type: 'DISBURSEMENT' }), 1);
  });

  it('creates the loan and its disbursement together, or neither', async () => {
    const { lend } = await setup();
    // A client that doesn't exist
    const missing = await lend(1000, { client: '64b000000000000000000000' });
    assert.equal(missing.status, 404);
    // The loan fails its own checks after the cash check
    const bad = await lend(1000, { paymentFrequency: 'YEARLY' });
    assert.equal(bad.status, 400);
    assert.equal(await models.Loan.countDocuments(), 0);
    assert.equal(await models.Transaction.countDocuments({ type: 'DISBURSEMENT' }), 0);

    const ok = await lend(1000);
    assert.equal(ok.status, 201);
    const disbursement = await models.Transaction.findOne({ type: 'DISBURSEMENT' }).lean();
    assert.equal(String(disbursement.loan), ok.body.data._id);
    assert.equal(disbursement.amount, 1000);
  });

  it('refuses a principal that is not a positive number', async () => {
    const { lend } = await setup();
    for (const principal of [0, -500, '1000']) {
      const res = await lend(principal);
      assert.equal(res.status, 400, `principal ${principal}`);
    }
    assert.equal(await models.Loan.countDocuments(), 0);
  });
});

describe('ledger entries', () => {
  it('refuses capital, withdrawals and expenses that are not positive amounts', async () => {
    const { admin } = await seedTeam();
    for (const type of ['CAPITAL_INJECTION', 'CAPITAL_WITHDRAWAL', 'BUSINESS_EXPENSE']) {
      for (const amount of [0, -100, '500', null, Infinity]) {
        const res = await post(admin, '/api/transactions', { type, amount });
        assert.equal(res.status, 400, `${type} ${amount}`);
        assert.match(res.body.error, /greater than zero/);
      }
    }
    assert.equal(await models.Transaction.countDocuments(), 0);
  });

  it('saves a good capital entry, rounded to the paisa, without a client or loan', async () => {
    const { admin } = await seedTeam();
    const { client, loan } = await seedLoan();
    const res = await post(admin, '/api/transactions', {
      type: 'BUSINESS_EXPENSE', amount: 250.456, date: today(), notes: '  Fuel  ', client: String(client._id), loan: String(loan._id),
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.amount, 250.46);
    assert.equal(res.body.data.notes, 'Fuel');
    assert.equal(res.body.data.client, undefined);
    assert.equal(res.body.data.loan, undefined);
  });

  it('refuses a bad date, an unknown type, and a disbursement without a loan', async () => {
    const { admin } = await seedTeam();
    assert.equal((await post(admin, '/api/transactions', { type: 'CAPITAL_INJECTION', amount: 100, date: 'soon' })).status, 400);
    assert.equal((await post(admin, '/api/transactions', { type: 'GIFT', amount: 100 })).status, 400);
    const disbursement = await post(admin, '/api/transactions', { type: 'DISBURSEMENT', amount: 100 });
    assert.equal(disbursement.status, 400);
    assert.equal(await models.Transaction.countDocuments(), 0);
  });

  it('refuses a cash transfer with a bad amount', async () => {
    const { admin } = await seedTeam();
    await models.Transaction.create({ type: 'CAPITAL_INJECTION', amount: 1000 });
    for (const amount of [0, -5, '100']) {
      assert.equal((await post(admin, '/api/transactions', { type: 'CASH_TRANSFER', amount, cashWith: 'STAFF' })).status, 400);
    }
  });
});

describe('adding a client', () => {
  it('takes only the client\'s details, and starts them ACTIVE', async () => {
    const { admin } = await seedTeam();
    const res = await post(admin, '/api/clients', {
      name: '  Sita Devi ', phone: '9000000001', address: 'Main road', idProof: 'XXXX-1234',
      status: 'DEFAULTER', _id: '64b000000000000000000001', createdAt: '2001-01-01',
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.name, 'Sita Devi');
    assert.equal(res.body.data.status, 'ACTIVE');
    assert.notEqual(res.body.data._id, '64b000000000000000000001');
    assert.notEqual(new Date(res.body.data.createdAt).getFullYear(), 2001);
  });

  it('refuses a client without a name or phone, or with fields that are not text', async () => {
    const { admin } = await seedTeam();
    assert.equal((await post(admin, '/api/clients', { phone: '9000000001' })).status, 400);
    assert.equal((await post(admin, '/api/clients', { name: 'Sita', phone: '   ' })).status, 400);
    assert.equal((await post(admin, '/api/clients', { name: { $gt: '' }, phone: '9000000001' })).status, 400);
    assert.equal(await models.Client.countDocuments(), 0);
  });

  it('is the admin\'s only', async () => {
    const { staff } = await seedTeam();
    assert.equal((await post(staff, '/api/clients', { name: 'Sita', phone: '9000000001' })).status, 403);
  });
});
