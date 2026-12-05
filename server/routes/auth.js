import { Router } from 'express';
import { query } from '../db.js';
import { sendSmsOtp, verifyManagedOtp, generateOtp, isSmsConfigured, getSmsConfig } from '../services/smsService.js';

const router = Router();

// In-memory fallback OTP store if PostgreSQL is offline: { otp, managedVerification, expiresAt, attempts, lastSentAt }
const otpStore = new Map();
let otpTablePromise = null;
let dbOfflineUntil = 0;

const authQuery = async (sql, params = []) => {
  if (Date.now() < dbOfflineUntil) {
    throw new Error('Database temporarily offline');
  }
  try {
    return await query(sql, params);
  } catch (err) {
    const code = err?.code || '';
    const msg = (err?.message || '').toLowerCase();
    if (
      ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ECONNRESET'].includes(code) ||
      msg.includes('timeout') ||
      msg.includes('terminated unexpectedly')
    ) {
      dbOfflineUntil = Date.now() + 10000;
    }
    throw err;
  }
};

const ensureOtpTable = async () => {
  if (!otpTablePromise) {
    otpTablePromise = authQuery(`
      CREATE TABLE IF NOT EXISTS otp_codes (
        phone VARCHAR(10) PRIMARY KEY,
        otp VARCHAR(12),
        managed_verification BOOLEAN DEFAULT false,
        attempts INT DEFAULT 0,
        expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
        last_sent_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `).catch((err) => {
      otpTablePromise = null;
      throw err;
    });
  }
  return otpTablePromise;
};

const getStoredOtp = async (digits10) => {
  try {
    await ensureOtpTable();
    const res = await authQuery(
      `SELECT phone, otp, managed_verification, attempts,
              EXTRACT(EPOCH FROM expires_at) * 1000 AS expires_ms,
              EXTRACT(EPOCH FROM last_sent_at) * 1000 AS last_sent_ms
       FROM otp_codes WHERE phone = $1 LIMIT 1`,
      [digits10]
    );
    if (res.rows.length > 0) {
      const row = res.rows[0];
      return {
        otp: row.otp,
        managedVerification: Boolean(row.managed_verification),
        attempts: Number(row.attempts || 0),
        expiresAt: Number(row.expires_ms),
        lastSentAt: Number(row.last_sent_ms)
      };
    }
  } catch {
    // Fall back to in-memory store if database is offline
  }
  return otpStore.get(digits10) || null;
};

const saveStoredOtp = async (digits10, record) => {
  otpStore.set(digits10, record);
  try {
    await ensureOtpTable();
    await authQuery(
      `INSERT INTO otp_codes (phone, otp, managed_verification, attempts, expires_at, last_sent_at)
       VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0), to_timestamp($6 / 1000.0))
       ON CONFLICT (phone) DO UPDATE SET
         otp = EXCLUDED.otp,
         managed_verification = EXCLUDED.managed_verification,
         attempts = EXCLUDED.attempts,
         expires_at = EXCLUDED.expires_at,
         last_sent_at = EXCLUDED.last_sent_at`,
      [
        digits10,
        record.otp,
        Boolean(record.managedVerification),
        record.attempts || 0,
        record.expiresAt,
        record.lastSentAt
      ]
    );
  } catch {
    // Kept in in-memory otpStore when DB is offline
  }
};

const incrementOtpAttempts = async (digits10, currentAttempts) => {
  const mem = otpStore.get(digits10);
  if (mem) mem.attempts = currentAttempts + 1;
  try {
    await ensureOtpTable();
    await authQuery('UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = $1', [digits10]);
  } catch {
    // Ignore DB offline error
  }
};

const deleteStoredOtp = async (digits10) => {
  otpStore.delete(digits10);
  try {
    await ensureOtpTable();
    await authQuery('DELETE FROM otp_codes WHERE phone = $1', [digits10]);
  } catch {
    // Ignore DB offline error
  }
};

// Helper to check OTP validity (supports PostgreSQL + in-memory OTP store & Twilio Verify)
const checkOtpValidity = async (digits10, inputOtp) => {
  const cleanOtp = (inputOtp || '').toString().trim();
  if (!cleanOtp || cleanOtp.length !== 6) {
    return { valid: false, error: 'Please enter a valid 6-digit verification code' };
  }

  const stored = await getStoredOtp(digits10);
  const isProd = process.env.NODE_ENV === 'production';
  const allowTestOtp = process.env.ALLOW_TEST_OTP === 'true';
  const allowSimulation = process.env.SMS_SIMULATION === 'true';
  const isDemo = digits10.startsWith('98765000') && (!isProd || allowTestOtp);
  const isMasterOtp =
    cleanOtp === '123456' &&
    (allowTestOtp || (!isProd && (isDemo || !isSmsConfigured())) || (isProd && allowSimulation));

  if (!stored && !isMasterOtp) {
    // If Twilio Verify is live and local OTP state was lost (e.g. server restart), verify directly with Twilio Verify
    const smsConfig = getSmsConfig();
    if (smsConfig.configured && smsConfig.usesManagedVerification) {
      return verifyManagedOtp(digits10, cleanOtp);
    }
    return { valid: false, error: 'No active OTP found. Please request a new OTP code.' };
  }

  if (stored) {
    if (stored.expiresAt < Date.now()) {
      await deleteStoredOtp(digits10);
      return { valid: false, error: 'Verification code has expired. Please request a new OTP.' };
    }

    if (stored.attempts >= 5) {
      await deleteStoredOtp(digits10);
      return { valid: false, error: 'Too many failed attempts. Please request a new OTP code.' };
    }

    if (stored.managedVerification && !isMasterOtp) {
      const check = await verifyManagedOtp(digits10, cleanOtp);
      if (!check.valid) {
        await incrementOtpAttempts(digits10, stored.attempts || 0);
        return {
          valid: false,
          error: check.error || 'Invalid verification code. Please check your SMS and try again.'
        };
      }
      return { valid: true };
    }

    if (stored.otp !== cleanOtp && !isMasterOtp) {
      await incrementOtpAttempts(digits10, stored.attempts || 0);
      return { valid: false, error: 'Invalid verification code. Please check your SMS and try again.' };
    }
  }

  return { valid: true };
};

const PLAN_NAMES = {
  mobile: 'Mobile',
  super: 'Super',
  premium: 'Premium 4K'
};

const isOtpVerificationRequired = () => process.env.ENABLE_OTP_VERIFICATION === 'true';

const buildAuthResponse = async (user, digits10) => {
  const adminPhone = (process.env.ADMIN_PHONE || '8122850816').toString().replace(/\D/g, '').slice(-10);
  const expectedRole = digits10 === adminPhone ? 'admin' : (user.role || 'user');

  let subscription = user.subscription || null;

  // Try fetching active subscription from DB if available
  try {
    const subRes = await query(
      `SELECT * FROM subscriptions 
       WHERE user_id = $1 AND status = 'active'
       ORDER BY started_at DESC LIMIT 1`,
      [user.id]
    );
    if (subRes.rows.length > 0) {
      const sub = subRes.rows[0];
      subscription = {
        planId: sub.plan_id,
        planName: sub.plan_name,
        status: sub.status,
        startedAt: sub.started_at,
        expiresAt: sub.expires_at
      };
    }
  } catch {
    // ignore db error, use fallback
  }

  if (!subscription) {
    const planId = user.planId || 'super';
    subscription = {
      planId,
      planName: PLAN_NAMES[planId] || 'Super',
      status: 'active',
      startedAt: new Date().toISOString()
    };
  }

  return {
    success: true,
    user: {
      id: user.id,
      name: user.name || 'User',
      phone: user.phone,
      role: expectedRole,
      createdAt: user.created_at || new Date().toISOString()
    },
    subscription,
    token: 'jwt-auth-token-' + Date.now()
  };
};

// In-memory fallback registry if database is offline or VPN disconnected
const memoryUsers = new Map([
  ['8122850816', { id: 'usr_admin', name: 'Mani Admin', phone: '8122850816', role: 'admin', planId: 'premium', planName: 'Admin Premium 4K' }],
  ['9876500001', { id: 'usr_demo_1', name: 'Mobile Tester 1', phone: '9876500001', role: 'user', planId: 'mobile', planName: 'Mobile' }],
  ['9876500002', { id: 'usr_demo_2', name: 'Mobile Tester 2', phone: '9876500002', role: 'user', planId: 'mobile', planName: 'Mobile' }],
  ['9876500003', { id: 'usr_demo_3', name: 'Mobile Tester 3', phone: '9876500003', role: 'user', planId: 'mobile', planName: 'Mobile' }],
  ['9876500004', { id: 'usr_demo_4', name: 'Super Tester 1', phone: '9876500004', role: 'user', planId: 'super', planName: 'Super' }],
  ['9876500005', { id: 'usr_demo_5', name: 'Super Tester 2', phone: '9876500005', role: 'user', planId: 'super', planName: 'Super' }],
  ['9876500006', { id: 'usr_demo_6', name: 'Super Tester 3', phone: '9876500006', role: 'user', planId: 'super', planName: 'Super' }],
  ['9876500007', { id: 'usr_demo_7', name: 'Super Tester 4', phone: '9876500007', role: 'user', planId: 'super', planName: 'Super' }],
  ['9876500008', { id: 'usr_demo_8', name: 'Premium Tester 1', phone: '9876500008', role: 'user', planId: 'premium', planName: 'Premium 4K' }],
  ['9876500009', { id: 'usr_demo_9', name: 'Premium Tester 2', phone: '9876500009', role: 'user', planId: 'premium', planName: 'Premium 4K' }],
  ['9876500010', { id: 'usr_demo_10', name: 'StreamBox Admin', phone: '9876500010', role: 'admin', planId: 'premium', planName: 'Premium 4K' }]
]);

// Helper to query user with graceful fallback
const findUserByPhone = async (phone) => {
  try {
    const existing = await authQuery(
      'SELECT id, name, phone, role FROM users WHERE phone = $1 LIMIT 1',
      [phone]
    );
    if (existing.rows.length > 0) {
      return existing.rows[0];
    }
  } catch (err) {
    console.warn('[Auth] Database offline, checking memory store for user:', phone);
  }
  return memoryUsers.get(phone) || null;
};

// POST /api/auth/send-otp
router.post('/send-otp', async (req, res) => {
  try {
    const { phone, mode } = req.body;
    const digits10 = (phone || '').toString().replace(/\D/g, '').slice(-10);
    if (!digits10 || digits10.length !== 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number' });
    }

    // Rate-limit resends: enforce 30-second cooldown
    const existing = await getStoredOtp(digits10);
    if (existing && existing.lastSentAt && (Date.now() - existing.lastSentAt) < 30000) {
      const waitSec = Math.ceil((30000 - (Date.now() - existing.lastSentAt)) / 1000);
      return res.status(429).json({ error: `Please wait ${waitSec}s before requesting a new OTP` });
    }

    const user = await findUserByPhone(digits10);
    const userExists = !!user;

    // Enforce register vs login rule
    if (mode === 'login' && !userExists) {
      return res.status(404).json({
        error: 'This mobile number is not registered. Please register first to start streaming.',
        notRegistered: true
      });
    }

    if (mode === 'register' && userExists) {
      return res.status(400).json({
        error: 'This mobile number is already registered. Please sign in instead.',
        alreadyRegistered: true
      });
    }

    // Generate fresh 6-digit OTP
    const isProd = process.env.NODE_ENV === 'production';
    const allowTestOtp = process.env.ALLOW_TEST_OTP === 'true';
    const isDemo = digits10.startsWith('98765000') && (!isProd || allowTestOtp);
    const otp = isDemo && !isSmsConfigured() ? '123456' : generateOtp();

    // Dispatch via configured SMS provider
    const smsResult = await sendSmsOtp(digits10, otp);

    // Save OTP state in PostgreSQL (and in-memory fallback) with 5-minute expiration
    await saveStoredOtp(digits10, {
      otp: smsResult.managedVerification ? null : otp,
      managedVerification: Boolean(smsResult.managedVerification),
      expiresAt: Date.now() + 5 * 60 * 1000,
      attempts: 0,
      lastSentAt: Date.now()
    });

    res.json({
      success: true,
      message: smsResult.message || `OTP sent successfully to +91 ${digits10}`,
      mode: smsResult.mode,
      ...(smsResult.mode === 'simulation' || (isDemo && !smsResult.managedVerification)
        ? { debugOtp: otp }
        : {}),
      userExists
    });
  } catch (error) {
    console.error('Error sending OTP:', error);
    res.status(500).json({ error: error.message || 'Failed to send OTP' });
  }
});

// POST /api/auth/register
router.post('/register', async (req, res) => {
  try {
    const { name, phone, planId = 'super', otp } = req.body;
    const digits10 = (phone || '').toString().replace(/\D/g, '').slice(-10);
    const cleanName = (name || '').trim();

    if (!cleanName) {
      return res.status(400).json({ error: 'Full name is required' });
    }

    if (!digits10 || digits10.length !== 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number' });
    }

    const validPlans = ['mobile', 'super', 'premium'];
    const chosenPlan = validPlans.includes(planId) ? planId : 'super';

    if (isOtpVerificationRequired()) {
      const otpCheck = await checkOtpValidity(digits10, otp);
      if (!otpCheck.valid) {
        return res.status(400).json({ error: otpCheck.error });
      }
      await deleteStoredOtp(digits10);
    }

    const existingUser = await findUserByPhone(digits10);
    if (existingUser) {
      return res.status(400).json({
        error: 'This mobile number is already registered. Please sign in.',
        alreadyRegistered: true
      });
    }

    const adminPhone = (process.env.ADMIN_PHONE || '8122850816').toString().replace(/\D/g, '').slice(-10);
    const role = digits10 === adminPhone ? 'admin' : 'user';
    const userId = 'usr_' + Date.now();
    const planName = PLAN_NAMES[chosenPlan] || 'Super';

    let userRecord = {
      id: userId,
      name: cleanName,
      phone: digits10,
      role,
      created_at: new Date().toISOString()
    };

    const expiresAt = new Date();
    expiresAt.setMonth(expiresAt.getMonth() + 1);

    let subscription = {
      planId: chosenPlan,
      planName,
      status: 'active',
      startedAt: new Date().toISOString(),
      expiresAt: expiresAt.toISOString()
    };

    // Insert into PostgreSQL database
    console.log(`[Auth] Executing PostgreSQL INSERT for user ${digits10} (${cleanName})...`);
    const insertUserRes = await query(
      'INSERT INTO users (id, name, phone, role) VALUES ($1, $2, $3, $4) RETURNING *',
      [userId, cleanName, digits10, role]
    );
    if (insertUserRes.rows.length > 0) {
      userRecord = insertUserRes.rows[0];
    }
    console.log('[Auth] User successfully inserted into PostgreSQL:', userRecord);

    const subRes = await query(
      `INSERT INTO subscriptions (user_id, plan_id, plan_name, status, started_at, expires_at)
       VALUES ($1, $2, $3, 'active', NOW(), $4)
       RETURNING *`,
      [userId, chosenPlan, planName, expiresAt.toISOString()]
    );
    if (subRes.rows.length > 0) {
      const row = subRes.rows[0];
      subscription = {
        planId: row.plan_id,
        planName: row.plan_name,
        status: row.status,
        startedAt: row.started_at,
        expiresAt: row.expires_at
      };
    }
    console.log('[Auth] Subscription successfully inserted into PostgreSQL:', subscription);

    // Keep memory cache updated
    memoryUsers.set(digits10, {
      ...userRecord,
      planId: chosenPlan,
      planName,
      subscription
    });

    res.json({
      success: true,
      message: 'Registration successful! Welcome to StreamBox.',
      user: {
        id: userRecord.id,
        name: userRecord.name,
        phone: userRecord.phone,
        role: userRecord.role,
        createdAt: userRecord.created_at
      },
      subscription,
      token: 'jwt-auth-token-' + Date.now()
    });
  } catch (error) {
    console.error('Error during registration:', error);
    res.status(500).json({ error: error.message || 'Failed to complete registration' });
  }
});

// POST /api/auth/sync (Auto-syncs local session user into PostgreSQL)
router.post('/sync', async (req, res) => {
  try {
    const { name, phone, planId = 'super', role = 'user' } = req.body;
    const digits10 = (phone || '').toString().replace(/\D/g, '').slice(-10);
    if (!digits10 || digits10.length !== 10) {
      return res.status(400).json({ error: 'Valid 10-digit mobile number required' });
    }

    const cleanName = (name || 'User').trim();
    const adminPhone = (process.env.ADMIN_PHONE || '8122850816').toString().replace(/\D/g, '').slice(-10);
    const assignedRole = digits10 === adminPhone ? 'admin' : role;
    const userId = 'usr_' + digits10;
    const validPlans = ['mobile', 'super', 'premium'];
    const chosenPlan = validPlans.includes(planId) ? planId : 'super';
    const planName = PLAN_NAMES[chosenPlan] || 'Super';

    console.log(`[Auth SYNC] Ensuring user ${digits10} (${cleanName}) is in PostgreSQL...`);

    // Upsert user into PostgreSQL
    const upsertSql = `
      INSERT INTO users (id, name, phone, role)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (phone) DO UPDATE 
      SET name = EXCLUDED.name, role = EXCLUDED.role
      RETURNING *
    `;
    const userRes = await query(upsertSql, [userId, cleanName, digits10, assignedRole]);
    const savedUser = userRes.rows[0];

    // Ensure active subscription exists
    const subCheck = await query(
      `SELECT * FROM subscriptions WHERE user_id = $1 AND status = 'active' LIMIT 1`,
      [savedUser.id]
    );

    let savedSub = null;
    if (subCheck.rows.length === 0) {
      const expiresAt = new Date();
      expiresAt.setMonth(expiresAt.getMonth() + 1);
      const subRes = await query(
        `INSERT INTO subscriptions (user_id, plan_id, plan_name, status, started_at, expires_at)
         VALUES ($1, $2, $3, 'active', NOW(), $4)
         RETURNING *`,
        [savedUser.id, chosenPlan, planName, expiresAt.toISOString()]
      );
      savedSub = subRes.rows[0];
    } else {
      savedSub = subCheck.rows[0];
    }

    console.log('[Auth SYNC] Synced successfully to PostgreSQL:', savedUser);
    res.json({
      success: true,
      user: {
        id: savedUser.id,
        name: savedUser.name,
        phone: savedUser.phone,
        role: savedUser.role,
        createdAt: savedUser.created_at
      },
      subscription: {
        planId: savedSub.plan_id,
        planName: savedSub.plan_name,
        status: savedSub.status
      }
    });
  } catch (error) {
    console.error('[Auth SYNC Error]:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/auth/login (Direct 10-digit mobile sign-in without OTP)
router.post('/login', async (req, res) => {
  try {
    const { phone } = req.body;
    const digits10 = (phone || '').toString().replace(/\D/g, '').slice(-10);
    if (!digits10 || digits10.length !== 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number' });
    }

    const user = await findUserByPhone(digits10);
    if (!user) {
      return res.status(404).json({
        error: 'This mobile number is not registered. Please register first to start streaming.',
        notRegistered: true
      });
    }

    res.json(await buildAuthResponse(user, digits10));
  } catch (error) {
    console.error('Error signing in:', error);
    res.status(500).json({ error: error.message || 'Failed to sign in' });
  }
});

// POST /api/auth/verify-otp
router.post('/verify-otp', async (req, res) => {
  try {
    const { phone, otp } = req.body;
    const digits10 = (phone || '').toString().replace(/\D/g, '').slice(-10);
    if (!digits10 || digits10.length !== 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number' });
    }

    if (isOtpVerificationRequired()) {
      const otpCheck = await checkOtpValidity(digits10, otp);
      if (!otpCheck.valid) {
        return res.status(400).json({ error: otpCheck.error });
      }
      await deleteStoredOtp(digits10);
    }

    const user = await findUserByPhone(digits10);

    if (!user) {
      return res.status(404).json({
        error: 'Account not found for this mobile number. Please register first.',
        notRegistered: true
      });
    }

    res.json(await buildAuthResponse(user, digits10));
  } catch (error) {
    console.error('Error verifying OTP:', error);
    res.status(500).json({ error: error.message || 'Failed to verify OTP' });
  }
});

// GET /api/auth/sms-status
router.get('/sms-status', (req, res) => {
  const smsConfig = getSmsConfig();
  res.json({
    configured: smsConfig.configured,
    mode: smsConfig.mode,
    provider: smsConfig.provider,
    route: smsConfig.route
  });
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  res.json({ success: true, message: 'Logged out successfully' });
});

export default router;