import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';

// Force instant offline fallback so tests never touch a remote database
process.env.DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:1/none';
process.env.PGSSL = 'false';
process.env.PG_CONNECTION_TIMEOUT_MS = '50';
process.env.SMS_SIMULATION = 'true';
process.env.ADMIN_PHONE = '8122850816';

const { pool } = await import('../server/db.js');
const { default: authRouter } = await import('../server/routes/auth.js');
const { formatMovie, requireAdmin } = await import('../server/routes/movies.js');
const { getSmsConfig } = await import('../server/services/smsService.js');

describe('StreamBox backend tests', () => {
  let server;
  let baseUrl;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await pool.end();
  });

  it('rejects invalid phone number on /api/auth/login', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '12345' })
    });
    assert.equal(res.status, 400);
  });

  it('returns 404 with notRegistered for unknown phone on /api/auth/login', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '9999999999' })
    });
    const body = await res.json();
    assert.equal(res.status, 404);
    assert.equal(body.notRegistered, true);
  });

  it('logs in seeded demo user without OTP on /api/auth/login', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '9876500001' })
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.user.phone, '9876500001');
    assert.equal(body.user.role, 'user');
    assert.equal(body.subscription.planId, 'mobile');
  });

  it('assigns admin role for configured ADMIN_PHONE on /api/auth/login', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '8122850816' })
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.user.role, 'admin');
  });

  it('validates registration fields without requiring OTP on /api/auth/register', async () => {
    const missingName = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ', phone: '9999999999' })
    });
    assert.equal(missingName.status, 400);

    const existing = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Demo User', phone: '9876500001', planId: 'super' })
    });
    const existingBody = await existing.json();
    assert.equal(existing.status, 400);
    assert.equal(existingBody.alreadyRegistered, true);
  });

  it('enforces admin access via requireAdmin middleware', () => {
    let statusCode = null;
    let nextCalled = false;
    const res = {
      status(code) {
        statusCode = code;
        return { json: () => {} };
      }
    };

    requireAdmin({ headers: { 'x-user-phone': '9876500001', 'x-user-role': 'user' } }, res, () => {
      nextCalled = true;
    });
    assert.equal(statusCode, 403);
    assert.equal(nextCalled, false);

    requireAdmin({ headers: { 'x-user-phone': '8122850816' } }, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
  });

  it('formats movie records with expected defaults', () => {
    const formatted = formatMovie(
      {
        id: 'mov-test',
        title: 'Test Movie',
        year: 2026,
        genres: ['Action'],
        cast_members: ['Actor A']
      },
      { percent: 55, position: 120 }
    );
    assert.equal(formatted.id, 'mov-test');
    assert.deepEqual(formatted.cast, ['Actor A']);
    assert.equal(formatted.status, 'ready');
    assert.equal(formatted.progress, 55);
    assert.equal(formatted.lastPosition, 120);
  });

  it('reports simulation mode when SMS_SIMULATION is true', () => {
    const sms = getSmsConfig();
    assert.equal(sms.mode, 'simulation');
    assert.equal(sms.provider, 'Twilio');
  });
});
