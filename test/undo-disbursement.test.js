// Undoing a loan's disbursement in the ledger undoes the loan itself, once nothing has happened on it yet
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { app, request, startDb, stopDb, clearDb, auth, seedTeam, seedLoan, today, models } = require('./helpers');

before(startDb);
after(stopDb);
beforeEach(clearDb);

const disbursementOf = (loan) => models.Transaction.findOne({ type: 'DISBURSEMENT', loan: loan._id }).lean();
const undo = (token, id) => request(app).delete(`/api/transactions/${id}`).set(auth(token));

describe('undoing a disbursement', () => {
  it('removes the loan with it, so it is no longer money lent out', async () => {
    const { admin } = await seedTeam();
    const { loan } = await seedLoan({ principal: 1000 });
    const disbursement = await disbursementOf(loan);

    const res = await undo(admin, disbursement._id);
    assert.equal(res.status, 200);
    assert.equal(await models.Loan.countDocuments(), 0);
    assert.equal(await models.Transaction.countDocuments({ type: 'DISBURSEMENT' }), 0);

    const dash = (await request(app).get('/api/dashboard').set(auth(admin))).body.data;
    assert.equal(dash.finances.moneyInMarket, 0);
    assert.equal(dash.finances.cashOnHand, 100000);
    assert.equal(dash.collections.activeLoans.length, 0);
  });

  it('refuses while the loan has repayments, and works once they are undone', async () => {
    const { admin } = await seedTeam();
    const { loan } = await seedLoan();
    const disbursement = await disbursementOf(loan);
    const paid = await request(app).post('/api/transactions').set(auth(admin))
      .send({ type: 'REPAYMENT', loan: String(loan._id), amount: 120, date: today() });
    assert.equal(paid.status, 201);

    const refused = await undo(admin, disbursement._id);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /1 repayment\. Undo it first/);
    assert.equal(await models.Loan.countDocuments(), 1);
    assert.ok(await disbursementOf(loan));

    assert.equal((await undo(admin, paid.body.data._id)).status, 200);
    assert.equal((await undo(admin, disbursement._id)).status, 200);
    assert.equal(await models.Loan.countDocuments(), 0);
  });

  it('refuses while staff collections for the loan wait for approval', async () => {
    const { admin, staff } = await seedTeam();
    const { loan } = await seedLoan();
    const disbursement = await disbursementOf(loan);
    const sent = await request(app).post('/api/collections').set(auth(staff))
      .send({ loan: String(loan._id), amount: 120, date: today() });
    assert.equal(sent.status, 201);

    const refused = await undo(admin, disbursement._id);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /waiting for approval/);
    assert.equal(await models.Loan.countDocuments(), 1);

    // Rejected, it no longer stands in the way; the staff member's entry stays on record
    const rejected = await request(app).post(`/api/collections/${sent.body.data._id}/reject`).set(auth(admin)).send({ reason: 'Wrong loan' });
    assert.equal(rejected.status, 200);
    assert.equal((await undo(admin, disbursement._id)).status, 200);
    assert.equal(await models.Loan.countDocuments(), 0);
    assert.equal(await models.CollectionEntry.countDocuments({ status: 'REJECTED' }), 1);

    const entries = await request(app).get('/api/collections').set(auth(staff));
    assert.equal(entries.status, 200);
    assert.equal(entries.body.data[0].client.name, 'Ramesh Kumar');
  });

  it('removes a disbursement whose loan is already gone', async () => {
    const { admin } = await seedTeam();
    const { loan } = await seedLoan();
    const disbursement = await disbursementOf(loan);
    await models.Loan.deleteOne({ _id: loan._id });

    assert.equal((await undo(admin, disbursement._id)).status, 200);
    assert.equal(await models.Transaction.countDocuments({ type: 'DISBURSEMENT' }), 0);
  });

  it('leaves the other loans alone', async () => {
    const { admin } = await seedTeam();
    const { loan } = await seedLoan();
    const { loan: other } = await seedLoan();
    assert.equal((await undo(admin, (await disbursementOf(loan))._id)).status, 200);
    assert.ok(await models.Loan.exists({ _id: other._id }));
    assert.ok(await disbursementOf(other));
  });
});
