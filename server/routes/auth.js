import { Router } from 'express';
import { query } from '../db.js';
import { sendSmsOtp, verifyManagedOtp, generateOtp, isSmsConfigured, getSmsConfig } from '../services/smsService.js';

const router = Router();

// Store temporary OTPs in-memory: { otp, managedVerification, expiresAt, attempts, lastSentAt }
const otpStore = new Map();

// Helper to check OTP validity (supports local OTP store & Twilio Verify)
const checkOtpValidity = async (digits10, inputOtp) => {
  const cleanOtp = (inputOtp || '').toString().trim();
  if (!cleanOtp || cleanOtp.length !== 6) {
    return { valid: false, error: 'Please enter a valid 6-digit verification code' };
  }

  const stored = otpStore.get(digits10);
  const isProd = process.env.NODE_ENV === 'production';
  const allowTestOtp = process.env.ALLOW_TEST_OTP === 'true';
  const allowSimulation = process.env.SMS_SIMULATION === 'true';
  const isDemo = digits10.startsWith('98765000') && (!isProd || allowTestOtp);
  const isMasterOtp =
    cleanOtp === '123456' &&
    (allowTestOtp || (!isProd && (isDemo || !isSmsConfigured())) || (isProd && allowSimulation));

  if (!stored && !isMasterOtp) {
    return { valid: false, error: 'No active OTP found. Please request a new OTP code.' };
  }

  if (stored) {
    if (stored.expiresAt < Date.now()) {
      otpStore.delete(digits10);
      return { valid: false, error: 'Verification code has expired. Please request a new OTP.' };
    }

    if (stored.attempts >= 5) {
      otpStore.delete(digits10);
      return { valid: false, error: 'Too many failed attempts. Please request a new OTP code.' };
    }

    if (stored.managedVerification && !isMasterOtp) {
      const check = await verifyManagedOtp(digits10, cleanOtp);
      if (!check.valid) {
        stored.attempts = (stored.attempts || 0) + 1;
        return {
          valid: false,
          error: check.error || 'Invalid verification code. Please check your SMS and try again.'
        };
      }
      return { valid: true };
    }

    if (stored.otp !== cleanOtp && !isMasterOtp) {
      stored.attempts = (stored.attempts || 0) + 1;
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
    const existing = await query(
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
    const existing = otpStore.get(digits10);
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

    // Save in in-memory OTP store (5 minutes expiration)
    otpStore.set(digits10, {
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

    // Verify OTP sent via SMS
    const otpCheck = await checkOtpValidity(digits10, otp);
    if (!otpCheck.valid) {
      return res.status(400).json({ error: otpCheck.error });
    }
    otpStore.delete(digits10);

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

// POST /api/auth/verify-otp
router.post('/verify-otp', async (req, res) => {
  try {
    const { phone, otp } = req.body;
    const digits10 = (phone || '').toString().replace(/\D/g, '').slice(-10);
    if (!digits10 || digits10.length !== 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number' });
    }

    // Verify OTP code
    const otpCheck = await checkOtpValidity(digits10, otp);
    if (!otpCheck.valid) {
      return res.status(400).json({ error: otpCheck.error });
    }

    otpStore.delete(digits10);

    const user = await findUserByPhone(digits10);

    if (!user) {
      return res.status(404).json({
        error: 'Account not found for this mobile number. Please register first.',
        notRegistered: true
      });
    }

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

    res.json({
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
    });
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