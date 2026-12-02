// Client credit scores: worked out only when the admin refreshes them, and stored with when that was
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { app, request, startDb, stopDb, clearDb, auth, seedTeam, seedLoan, today, models } = require('./helpers');
const { scoreClient, latenessCredit, bandFor } = require('../src/services/clientScore');
const { addDays } = require('../src/services/schedule');

before(startDb);
after(stopDb);
beforeEach(clearDb);

const refresh = (token, clientId) => request(app).post(`/api/clients/${clientId}/credit-score`).set(auth(token));
const clientsOf = async (token) => (await request(app).get('/api/clients').set(auth(token))).body.data;
const scoreOf = async (token, clientId) => (await clientsOf(token)).find((c) => String(c._id) === String(clientId)).creditScore;
const repay = (token, loan, amount, day) => request(app).post('/api/transactions').set(auth(token))
  .send({ type: 'REPAYMENT', loan: String(loan._id), amount, date: day, cashWith: 'ADMIN' });

const daysAgo = (n) => addDays(today(), -n);
const at = (key) => new Date(`${key}T00:00:00.000Z`);
// ₹1,200 back in 10 daily installments of ₹120 (₹1,000 lent). Given 40 days ago: last due 30 days ago, and its
// 15-day grace ended 15 days ago. Given 20 days ago: last due 10 days ago, grace ends in 5 days.
const oldLoan = () => seedLoan({ startDate: at(daysAgo(40)) });

describe('refreshing a client\'s credit score', () => {
  it('leaves scores unset until refreshed', async () => {
    const { admin } = await seedTeam();
    const { client } = await oldLoan();
    assert.equal(await scoreOf(admin, client._id), undefined);
  });

  it('scores a loan repaid in full before its term ends highly, and stores when', async () => {
    const { admin } = await seedTeam();
    const { client, loan } = await oldLoan();
    assert.equal((await repay(admin, loan, 1200, daysAgo(35))).status, 201);

    const before = Date.now();
    const res = await refresh(admin, client._id);
    assert.equal(res.status, 200);
    assert.equal(String(res.body.data._id), String(client._id));
    const { creditScore } = res.body.data;
    assert.equal(creditScore.band, 'Excellent');
    assert.ok(new Date(creditScore.calculatedAt).getTime() >= before - 1000);
    const byKey = Object.fromEntries(creditScore.factors.map((f) => [f.key, f]));
    assert.deepEqual(Object.keys(byKey), ['onTime', 'currentDues', 'trackRecord', 'history']);
    assert.equal(byKey.onTime.score, 100);
    assert.equal(byKey.onTime.summary, '1 of 1 loan completed within 15 days of the due date');
    assert.equal(byKey.currentDues.score, 100);
    assert.equal(byKey.trackRecord.summary, '1 loan repaid in full');
    assert.equal(creditScore.factors.reduce((sum, f) => sum + f.weight, 0), 100);
    // 100×45 + 100×30 + 70×15 + 11×10, over 100
    assert.equal(creditScore.score, 87);

    // Stored: a plain read returns it
    assert.equal((await scoreOf(admin, client._id)).score, 87);
  });

  it('counts a loan repaid after its term but within the 15-day grace as on time', async () => {
    const { admin } = await seedTeam();
    const { client, loan } = await oldLoan();
    // Installments ran late (nothing paid until after the last due date), but the loan was repaid 10 days after it
    await repay(admin, loan, 1200, daysAgo(20));
    const { creditScore } = (await refresh(admin, client._id)).body.data;
    assert.equal(creditScore.factors.find((f) => f.key === 'onTime').score, 100);
  });

  it('marks down a loan unpaid past its grace, by how long', async () => {
    const { admin } = await seedTeam();
    const { client } = await oldLoan();
    const { creditScore } = (await refresh(admin, client._id)).body.data;
    const byKey = Object.fromEntries(creditScore.factors.map((f) => [f.key, f]));
    // 15 days past the grace: 40%
    assert.equal(byKey.onTime.score, 40);
    assert.equal(byKey.onTime.summary, '0 of 1 loan completed within 15 days of the due date');
    assert.equal(byKey.currentDues.score, 40);
    assert.equal(byKey.currentDues.summary, 'Behind by 15 days, beyond the 15-day allowance');
    assert.equal(creditScore.band, 'Poor');
  });

  it('judges a running loan by its installments, each with 15 days\' allowance', async () => {
    const { admin } = await seedTeam();
    // Given 20 days ago: installments from 19 days ago, so 5 (₹600) fell due more than 15 days ago
    const { client: behind } = await seedLoan({ startDate: at(daysAgo(20)) });
    const { client: onTrack, loan } = await seedLoan({ startDate: at(daysAgo(20)) });
    await repay(admin, loan, 600, daysAgo(3));

    const behindScore = (await refresh(admin, behind._id)).body.data.creditScore;
    const byKey = Object.fromEntries(behindScore.factors.map((f) => [f.key, f]));
    assert.equal(byKey.onTime.score, 0);
    assert.equal(byKey.onTime.summary, '0% paid of installments due 15+ days ago');
    // The first installment (19 days ago) is 4 days past its 15 days
    assert.equal(byKey.currentDues.summary, 'Behind by 4 days, beyond the 15-day allowance');

    const onTrackScore = (await refresh(admin, onTrack._id)).body.data.creditScore;
    assert.equal(onTrackScore.factors.find((f) => f.key === 'onTime').score, 100);
    assert.equal(onTrackScore.factors.find((f) => f.key === 'currentDues').score, 100);
    assert.ok(onTrackScore.score > behindScore.score);
  });

  it('calls a new loan with nothing late yet on track, and one with nothing due yet unscored', async () => {
    const { admin } = await seedTeam();
    const { client: recent } = await seedLoan({ startDate: at(daysAgo(3)) });
    const recentScore = (await refresh(admin, recent._id)).body.data.creditScore;
    assert.equal(recentScore.factors.find((f) => f.key === 'onTime').summary, '1 running loan on track');
    assert.equal(recentScore.factors.find((f) => f.key === 'currentDues').score, 100);

    const { client: fresh } = await seedLoan({ startDate: new Date() });
    const freshScore = (await refresh(admin, fresh._id)).body.data.creditScore;
    assert.equal(freshScore.score, null);
    assert.equal(freshScore.reason, 'No installment due yet');
  });

  it('combines all of a client\'s loans, each weighted by its expected return', async () => {
    const { admin } = await seedTeam();
    const { client, loan: first } = await oldLoan();
    // A second, smaller loan for the same client, also past its grace and unpaid
    const second = await models.Loan.create({
      client: client._id, principalAmount: 500, expectedReturnAmount: 600, paymentFrequency: 'DAILY', durationDays: 10, startDate: at(daysAgo(40)),
    });
    // And a third, still within its term: not judged yet
    await models.Loan.create({
      client: client._id, principalAmount: 500, expectedReturnAmount: 600, paymentFrequency: 'DAILY', durationDays: 10, startDate: at(daysAgo(2)),
    });
    await repay(admin, first, 1200, daysAgo(32));

    const { creditScore } = (await refresh(admin, client._id)).body.data;
    const onTime = creditScore.factors.find((f) => f.key === 'onTime');
    // ₹1,200 on time (100%), ₹600 15 days past its grace (40%), and the new loan's ₹120 so far on track (100%):
    // (1200×100 + 600×40 + 120×100) / 1920 = 81
    assert.equal(onTime.score, 81);
    assert.equal(onTime.summary, '1 of 2 loans completed within 15 days of the due date · 1 running loan on track');
    assert.equal(creditScore.factors.find((f) => f.key === 'currentDues').summary, 'Behind by 15 days, beyond the 15-day allowance');
    assert.ok(second);
  });

  it('leaves late fees out: a loan whose installments are repaid counts as repaid', async () => {
    const { admin } = await seedTeam();
    const { client, loan } = await oldLoan();
    assert.equal((await request(app).post(`/api/loans/${loan._id}/late-fees`).set(auth(admin)).send({ amount: 300, date: daysAgo(25) })).status, 201);
    // The ₹1,200 of installments is repaid within the grace; the ₹300 fee is not
    await repay(admin, loan, 1200, daysAgo(22));

    const { creditScore } = (await refresh(admin, client._id)).body.data;
    assert.equal(creditScore.factors.find((f) => f.key === 'onTime').score, 100);
    assert.equal(creditScore.factors.find((f) => f.key === 'currentDues').score, 100);
    assert.ok(!creditScore.factors.some((f) => /fee/i.test(f.name)));
  });

  it('refreshes only the client asked for', async () => {
    const { admin } = await seedTeam();
    const { client: one } = await oldLoan();
    const { client: two } = await oldLoan();
    await refresh(admin, two._id);
    assert.equal(await scoreOf(admin, one._id), undefined);
    const stored = await scoreOf(admin, two._id);
    await refresh(admin, one._id);
    assert.deepEqual(await scoreOf(admin, two._id), stored);
  });

  it('does not change until refreshed again', async () => {
    const { admin } = await seedTeam();
    const { client, loan } = await oldLoan();
    await refresh(admin, client._id);
    const first = await scoreOf(admin, client._id);

    await repay(admin, loan, 1200, today());
    assert.deepEqual(await scoreOf(admin, client._id), first);

    await refresh(admin, client._id);
    const second = await scoreOf(admin, client._id);
    // Repaid now, 15 days past the grace: on-time stays marked down, but nothing is overdue any more
    assert.equal(second.factors.find((f) => f.key === 'currentDues').score, 100);
    assert.ok(second.score > first.score, `${second.score} > ${first.score}`);
  });

  it('gives no score to a client without loans', async () => {
    const { admin } = await seedTeam();
    const noLoans = await models.Client.create({ name: 'No Loans', phone: '9000000001' });
    const res = await refresh(admin, noLoans._id);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.creditScore.score, null);
    assert.equal(res.body.data.creditScore.reason, 'No loans yet');
    assert.ok(res.body.data.creditScore.calculatedAt);
  });

  it('answers 404 for a client that does not exist', async () => {
    const { admin } = await seedTeam();
    assert.equal((await refresh(admin, '64b000000000000000000000')).status, 404);
    assert.equal((await refresh(admin, 'not-an-id')).status, 404);
  });

  it('is the admin\'s only', async () => {
    const { admin, staff } = await seedTeam();
    const { client } = await oldLoan();
    assert.equal((await refresh(staff, client._id)).status, 403);
    assert.equal(await scoreOf(admin, client._id), undefined);
  });

  it('no longer offers refreshing every client at once', async () => {
    const { admin } = await seedTeam();
    assert.equal((await request(app).post('/api/clients/credit-scores').set(auth(admin))).status, 404);
  });
});

describe('the score itself', () => {
  const day = today();
  const loanOf = (overrides = {}) => ({
    _id: 'L1', client: 'C1', status: 'CLOSED', principalAmount: 1000, expectedReturnAmount: 1200,
    expectedDailyMonthlyPayment: 120, paymentFrequency: 'DAILY', durationDays: 10,
    startDate: `${addDays(day, -400)}T00:00:00.000Z`, totalRepaid: 1200, pendingAmount: 0, ...overrides,
  });
  const paidOnTime = (id = 'L1') => [[id, [{ day: addDays(day, -395), amount: 1200 }]]];

  it('reaches 100 for a long, clean record', () => {
    const loans = ['L1', 'L2', 'L3'].map((id) => loanOf({ _id: id }));
    const result = scoreClient(loans, new Map(loans.flatMap((l) => paidOnTime(l._id))), day);
    assert.equal(result.score, 100);
    assert.equal(result.band, 'Excellent');
  });

  it('marks down a written-off loan', () => {
    const clean = scoreClient([loanOf()], new Map(paidOnTime()), day).score;
    const writtenOff = scoreClient([loanOf({ status: 'DEFAULTED', totalRepaid: 0, pendingAmount: 1200 })], new Map(), day).score;
    assert.ok(writtenOff < clean, `${writtenOff} < ${clean}`);
  });

  it('gives less credit the longer past the grace a loan is repaid', () => {
    assert.deepEqual([0, 1, 7, 8, 30, 31, 90, 91].map(latenessCredit), [1, 0.75, 0.75, 0.4, 0.4, 0.15, 0.15, 0]);
  });

  it('stays between 0 and 100 for the worst record', () => {
    const result = scoreClient([loanOf({ status: 'DEFAULTED', totalRepaid: 0, pendingAmount: 1200 })], new Map(), day);
    assert.ok(result.score >= 0 && result.score <= 100);
    assert.equal(result.band, 'Poor');
  });

  it('puts scores in bands: Excellent 80-100, Good 60-79, Fair 40-59, Poor 0-39', () => {
    assert.deepEqual([100, 80, 79, 60, 59, 40, 39, 0].map(bandFor), ['Excellent', 'Excellent', 'Good', 'Good', 'Fair', 'Fair', 'Poor', 'Poor']);
  });
});
