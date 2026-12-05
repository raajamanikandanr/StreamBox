import axios from 'axios';

const isSet = (val, placeholder) =>
  Boolean(val && val.trim() !== '' && (!placeholder || val.trim() !== placeholder));

const VERIFY_FRIENDLY_NAME = 'StreamBox';

// In-memory cache of auto-resolved Verify Service SID keyed by auth credential fingerprint
let cachedVerifyService = { authKey: null, sid: null };
let verifyServicePromise = null;

/**
 * Resolve Twilio Basic Auth credentials from env vars.
 * Supports Account SID + Auth Token, API Key SID (SK...) + Secret Key, or Account SID + Secret Key.
 */
const getTwilioCredentials = () => {
  const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const apiKeySid = (process.env.TWILIO_API_KEY_SID || '').trim();
  const apiKeySecret = (
    process.env.TWILIO_API_KEY_SECRET ||
    process.env.TWILIO_SECRET_KEY ||
    ''
  ).trim();

  const hasApiKeySid = isSet(apiKeySid, 'YOUR_TWILIO_API_KEY_SID');
  const hasApiKeySecret = isSet(apiKeySecret, 'YOUR_TWILIO_API_KEY_SECRET');
  const hasAccountSid = isSet(accountSid, 'YOUR_TWILIO_ACCOUNT_SID');
  const hasAuthToken = isSet(authToken, 'YOUR_TWILIO_AUTH_TOKEN');

  const acAccountSid = hasAccountSid && accountSid.startsWith('AC') ? accountSid : '';

  // Prefer explicit API Key SID + Secret when provided
  if (hasApiKeySid && hasApiKeySecret) {
    return {
      hasCredentials: true,
      username: apiKeySid,
      password: apiKeySecret,
      acAccountSid,
      authType: 'api-key'
    };
  }

  // Support Account SID (AC...) or API Key SID (SK...) paired with Auth Token / Secret Key
  const secret = hasAuthToken ? authToken : hasApiKeySecret ? apiKeySecret : '';
  if (hasAccountSid && secret) {
    return {
      hasCredentials: true,
      username: accountSid,
      password: secret,
      acAccountSid,
      authType: accountSid.startsWith('SK') ? 'api-key' : 'account-token'
    };
  }

  return {
    hasCredentials: false,
    username: '',
    password: '',
    acAccountSid: '',
    authType: 'none'
  };
};

/**
 * Get active Twilio SMS configuration from environment variables
 */
export const getSmsConfig = () => {
  const forceSimulation = process.env.SMS_SIMULATION === 'true';
  const creds = getTwilioCredentials();

  const verifyServiceSid = (process.env.TWILIO_VERIFY_SERVICE_SID || '').trim();
  const phoneNumber = (process.env.TWILIO_PHONE_NUMBER || '').trim();
  const messagingServiceSid = (process.env.TWILIO_MESSAGING_SERVICE_SID || '').trim();

  const hasVerify = isSet(verifyServiceSid, 'YOUR_TWILIO_VERIFY_SERVICE_SID');
  const hasSender =
    Boolean(creds.acAccountSid) &&
    (isSet(phoneNumber, 'YOUR_TWILIO_PHONE_NUMBER') ||
      isSet(messagingServiceSid, 'YOUR_TWILIO_MESSAGING_SERVICE_SID'));

  const requestedMode = (process.env.TWILIO_MODE || 'auto').trim().toLowerCase();
  let route = 'unconfigured';

  if (requestedMode === 'messaging' && hasSender) {
    route = 'messaging';
  } else if (hasVerify) {
    route = 'verify';
  } else if (requestedMode !== 'verify' && hasSender) {
    route = 'messaging';
  } else if (creds.hasCredentials) {
    // No Twilio phone number or pre-configured Verify SID needed: auto-provision Twilio Verify
    route = 'verify-auto';
  }

  const configured = creds.hasCredentials && route !== 'unconfigured' && !forceSimulation;

  return {
    provider: 'Twilio',
    providerKey: 'twilio',
    route,
    authType: creds.authType,
    usesManagedVerification: configured && (route === 'verify' || route === 'verify-auto'),
    hasApiKey: creds.hasCredentials,
    forceSimulation,
    configured,
    mode: configured ? 'live' : 'simulation'
  };
};

/**
 * Check if live Twilio SMS provider is active
 */
export const isSmsConfigured = () => getSmsConfig().configured;

/**
 * Generate a random 6-digit numeric OTP code
 */
export const generateOtp = () => {
  return Math.floor(100000 + Math.random() * 900000).toString();
};

/**
 * Format phone number to E.164 (defaulting to +91 for 10-digit numbers)
 */
const toE164 = (digits10) => {
  const countryCode = (process.env.SMS_COUNTRY_CODE || '+91').trim();
  const normalizedCode = countryCode.startsWith('+') ? countryCode : `+${countryCode}`;
  return `${normalizedCode}${digits10}`;
};

/**
 * Format OTP SMS message body (used by Twilio Programmable Messaging route)
 */
const formatOtpMessage = (otp) => {
  const template =
    process.env.SMS_OTP_MESSAGE ||
    'Your StreamBox verification code is {OTP}. Valid for 5 minutes.';
  return template.replace('{OTP}', otp);
};

/**
 * Build Basic Auth header for Twilio REST APIs
 */
const getTwilioAuthHeader = (creds = getTwilioCredentials()) => {
  const encoded = Buffer.from(`${creds.username}:${creds.password}`).toString('base64');
  return `Basic ${encoded}`;
};

/**
 * Parse Twilio REST API error messages with helpful setup/trial/geo guidance
 */
const formatTwilioError = (err, fallbackMsg) => {
  const data = err.response?.data;
  const code = data?.code;
  const rawMessage = data?.message || err.message || fallbackMsg;

  console.error(`[Twilio Error${code ? ` ${code}` : ''}]:`, rawMessage);

  if (code === 20003) {
    return `${rawMessage} (Check your Twilio SID and Auth Token / Secret Key in .env.)`;
  }
  if (code === 20404) {
    return `${rawMessage} (Verify that TWILIO_VERIFY_SERVICE_SID exists in your Twilio account.)`;
  }
  if (code === 21606) {
    return `${rawMessage} (Verify that TWILIO_PHONE_NUMBER is SMS-capable and belongs to your Twilio account.)`;
  }
  if (code === 21608) {
    return `${rawMessage} (Twilio Trial accounts can only send to Verified Caller IDs in your Twilio Console.)`;
  }
  if (code === 21408 || code === 60200) {
    return `${rawMessage} (Make sure the destination country code, e.g. India +91, is enabled in Twilio Geo Permissions.)`;
  }
  return rawMessage;
};

/**
 * Resolve TWILIO_VERIFY_SERVICE_SID or auto-create/reuse a Twilio Verify Service
 * using only SID + Secret Key (no Twilio phone number required).
 */
const ensureVerifyServiceSid = async () => {
  const explicitSid = (process.env.TWILIO_VERIFY_SERVICE_SID || '').trim();
  if (isSet(explicitSid, 'YOUR_TWILIO_VERIFY_SERVICE_SID')) {
    return explicitSid;
  }

  const creds = getTwilioCredentials();
  if (!creds.hasCredentials) {
    throw new Error('Twilio SID and Auth Token / Secret Key are not configured.');
  }

  const baseUrl = (process.env.TWILIO_VERIFY_BASE_URL || 'https://verify.twilio.com').replace(/\/+$/, '');
  const authKey = `${baseUrl}|${creds.username}:${creds.password}`;
  if (cachedVerifyService.authKey === authKey && cachedVerifyService.sid) {
    return cachedVerifyService.sid;
  }

  if (verifyServicePromise) {
    return verifyServicePromise;
  }

  verifyServicePromise = (async () => {
    const authHeader = getTwilioAuthHeader(creds);

    try {
      const listRes = await axios.get(`${baseUrl}/v2/Services?PageSize=20`, {
        headers: { Authorization: authHeader },
        timeout: 15000
      });

      const services = Array.isArray(listRes.data?.services) ? listRes.data.services : [];
      const existing =
        services.find((svc) => svc.friendly_name === VERIFY_FRIENDLY_NAME) || services[0];

      if (existing?.sid) {
        cachedVerifyService = { authKey, sid: existing.sid };
        console.log(`[Twilio Verify] Reusing Verify Service ${existing.sid} (${existing.friendly_name})`);
        return existing.sid;
      }

      const params = new URLSearchParams();
      params.append('FriendlyName', VERIFY_FRIENDLY_NAME);
      params.append('CodeLength', '6');

      const createRes = await axios.post(`${baseUrl}/v2/Services`, params.toString(), {
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        timeout: 15000
      });

      const newSid = createRes.data?.sid;
      if (!newSid) {
        throw new Error('Twilio did not return a Verify Service SID.');
      }

      cachedVerifyService = { authKey, sid: newSid };
      console.log(
        `[Twilio Verify] Auto-created Verify Service ${newSid}. You can optionally set TWILIO_VERIFY_SERVICE_SID=${newSid} in .env.`
      );
      return newSid;
    } catch (err) {
      throw new Error(formatTwilioError(err, 'Failed to initialize Twilio Verify service'));
    } finally {
      verifyServicePromise = null;
    }
  })();

  return verifyServicePromise;
};

/**
 * Send OTP via Twilio (Verify v2 API or Programmable Messaging API)
 */
const sendViaTwilio = async (digits10, otp, route) => {
  const recipient = toE164(digits10);
  const creds = getTwilioCredentials();
  const authHeader = getTwilioAuthHeader(creds);

  if (route === 'verify' || route === 'verify-auto') {
    const verifySid = await ensureVerifyServiceSid();
    const baseUrl = (process.env.TWILIO_VERIFY_BASE_URL || 'https://verify.twilio.com').replace(/\/+$/, '');
    const endpoint = `${baseUrl}/v2/Services/${verifySid}/Verifications`;

    const params = new URLSearchParams();
    params.append('To', recipient);
    params.append('Channel', 'sms');

    try {
      console.log(`[Twilio Verify] Sending SMS verification to ${recipient}...`);

      const response = await axios.post(endpoint, params.toString(), {
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        timeout: 15000
      });

      console.log(`[Twilio Verify] Dispatched to ${recipient}:`, {
        sid: response.data?.sid,
        status: response.data?.status
      });

      return {
        success: true,
        mode: 'live',
        provider: 'Twilio',
        route,
        managedVerification: true,
        requestId: response.data?.sid,
        message: `OTP sent successfully via Twilio SMS to ${recipient}`
      };
    } catch (err) {
      throw new Error(formatTwilioError(err, 'Failed to send verification code via Twilio Verify'));
    }
  }

  // Twilio Programmable Messaging (/Messages.json)
  const accountSid = creds.acAccountSid;
  const baseUrl = (process.env.TWILIO_API_BASE_URL || 'https://api.twilio.com').replace(/\/+$/, '');
  const endpoint = `${baseUrl}/2010-04-01/Accounts/${accountSid}/Messages.json`;

  const fromPhone = (process.env.TWILIO_PHONE_NUMBER || '').trim();
  const messagingSid = (process.env.TWILIO_MESSAGING_SERVICE_SID || '').trim();

  const params = new URLSearchParams();
  params.append('To', recipient);
  if (isSet(messagingSid, 'YOUR_TWILIO_MESSAGING_SERVICE_SID')) {
    params.append('MessagingServiceSid', messagingSid);
  } else {
    params.append('From', fromPhone);
  }
  params.append('Body', formatOtpMessage(otp));

  try {
    console.log(`[Twilio Messaging] Sending OTP SMS to ${recipient}...`);

    const response = await axios.post(endpoint, params.toString(), {
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      timeout: 15000
    });

    console.log(`[Twilio Messaging] Queued for ${recipient}:`, {
      sid: response.data?.sid,
      status: response.data?.status
    });

    return {
      success: true,
      mode: 'live',
      provider: 'Twilio',
      route: 'messaging',
      managedVerification: false,
      requestId: response.data?.sid,
      message: `OTP sent successfully via Twilio SMS to ${recipient}`
    };
  } catch (err) {
    throw new Error(formatTwilioError(err, 'Failed to send SMS via Twilio'));
  }
};

/**
 * Verify a user-submitted OTP via Twilio Verify API
 */
export const verifyManagedOtp = async (phone, code) => {
  const digits10 = (phone || '').toString().replace(/\D/g, '').slice(-10);
  const recipient = toE164(digits10);
  const creds = getTwilioCredentials();
  if (!creds.hasCredentials) {
    return {
      valid: false,
      error: 'Twilio credentials are not configured on the server.'
    };
  }

  let verifySid;
  try {
    verifySid = await ensureVerifyServiceSid();
  } catch (err) {
    return { valid: false, error: err.message };
  }

  const baseUrl = (process.env.TWILIO_VERIFY_BASE_URL || 'https://verify.twilio.com').replace(/\/+$/, '');
  const endpoint = `${baseUrl}/v2/Services/${verifySid}/VerificationCheck`;

  const params = new URLSearchParams();
  params.append('To', recipient);
  params.append('Code', code);

  try {
    const response = await axios.post(endpoint, params.toString(), {
      headers: {
        Authorization: getTwilioAuthHeader(creds),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      timeout: 15000
    });

    const isApproved = response.data?.status === 'approved' && response.data?.valid === true;
    if (!isApproved) {
      return {
        valid: false,
        error: 'Invalid verification code. Please check your SMS and try again.'
      };
    }

    return { valid: true };
  } catch (err) {
    const status = err.response?.status;
    const data = err.response?.data;
    if (status === 404) {
      console.warn('[Twilio Verify 404]:', data?.code || 404, data?.message || err.message);
      return {
        valid: false,
        error: 'Verification code has expired or was already used. Please click Resend OTP to get a new code.'
      };
    }
    const msg = formatTwilioError(err, 'Failed to verify OTP with Twilio');
    return { valid: false, error: msg };
  }
};

/**
 * Send an OTP code via Twilio SMS
 * @param {string} phone 10-digit mobile number
 * @param {string} otp 6-digit OTP code
 */
export const sendSmsOtp = async (phone, otp) => {
  const digits10 = (phone || '').toString().replace(/\D/g, '').slice(-10);

  if (!digits10 || digits10.length !== 10) {
    throw new Error('Please enter a valid 10-digit mobile number');
  }

  const config = getSmsConfig();

  if (!config.configured) {
    if (process.env.NODE_ENV === 'production' && !config.forceSimulation) {
      throw new Error(
        'Twilio SMS is not configured. Set TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN (or TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET).'
      );
    }

    const recipient = toE164(digits10);
    console.log('\n======================================================');
    console.log('📱 [TWILIO SMS SERVICE - SIMULATION / DEV MODE]');
    console.log(`👤 Recipient: ${recipient}`);
    console.log(`🔑 Verification Code (OTP): ${otp}`);
    console.log('⏱️  Valid for: 5 minutes');
    console.log(
      config.forceSimulation
        ? 'ℹ️  SMS_SIMULATION=true is set in .env'
        : '💡 Tip: Set TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN (or TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET) in .env — no Twilio phone number needed!'
    );
    console.log('======================================================\n');

    return {
      success: true,
      mode: 'simulation',
      provider: config.provider,
      route: config.route,
      managedVerification: false,
      message: `Verification code generated for ${recipient}`,
      otp
    };
  }

  return sendViaTwilio(digits10, otp, config.route);
};
