import axios from 'axios';

const isSet = (val, placeholder) =>
  Boolean(val && val.trim() !== '' && (!placeholder || val.trim() !== placeholder));

/**
 * Get active Twilio SMS configuration from environment variables
 */
export const getSmsConfig = () => {
  const forceSimulation = process.env.SMS_SIMULATION === 'true';
  const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const verifyServiceSid = (process.env.TWILIO_VERIFY_SERVICE_SID || '').trim();
  const phoneNumber = (process.env.TWILIO_PHONE_NUMBER || '').trim();
  const messagingServiceSid = (process.env.TWILIO_MESSAGING_SERVICE_SID || '').trim();

  const hasAccount =
    isSet(accountSid, 'YOUR_TWILIO_ACCOUNT_SID') &&
    isSet(authToken, 'YOUR_TWILIO_AUTH_TOKEN');

  const hasVerify = isSet(verifyServiceSid, 'YOUR_TWILIO_VERIFY_SERVICE_SID');
  const hasSender =
    isSet(phoneNumber, 'YOUR_TWILIO_PHONE_NUMBER') ||
    isSet(messagingServiceSid, 'YOUR_TWILIO_MESSAGING_SERVICE_SID');

  const requestedMode = (process.env.TWILIO_MODE || 'auto').trim().toLowerCase();
  let route = 'unconfigured';
  if (requestedMode === 'verify' && hasVerify) {
    route = 'verify';
  } else if (requestedMode === 'messaging' && hasSender) {
    route = 'messaging';
  } else if (hasVerify) {
    route = 'verify';
  } else if (hasSender) {
    route = 'messaging';
  }

  const configured = hasAccount && route !== 'unconfigured' && !forceSimulation;

  return {
    provider: 'Twilio',
    providerKey: 'twilio',
    route,
    usesManagedVerification: configured && route === 'verify',
    hasApiKey: hasAccount,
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
const getTwilioAuthHeader = () => {
  const sid = process.env.TWILIO_ACCOUNT_SID.trim();
  const token = process.env.TWILIO_AUTH_TOKEN.trim();
  const encoded = Buffer.from(`${sid}:${token}`).toString('base64');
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
    return `${rawMessage} (Check TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.)`;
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
 * Send OTP via Twilio (Verify v2 API or Programmable Messaging API)
 */
const sendViaTwilio = async (digits10, otp, route) => {
  const recipient = toE164(digits10);
  const authHeader = getTwilioAuthHeader();

  if (route === 'verify') {
    const verifySid = process.env.TWILIO_VERIFY_SERVICE_SID.trim();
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
        route: 'verify',
        managedVerification: true,
        requestId: response.data?.sid,
        message: `OTP sent successfully via Twilio SMS to ${recipient}`
      };
    } catch (err) {
      throw new Error(formatTwilioError(err, 'Failed to send verification code via Twilio Verify'));
    }
  }

  // Twilio Programmable Messaging (/Messages.json)
  const accountSid = process.env.TWILIO_ACCOUNT_SID.trim();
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
  const verifySid = (process.env.TWILIO_VERIFY_SERVICE_SID || '').trim();
  if (!verifySid) {
    return {
      valid: false,
      error: 'Twilio Verify Service SID is not configured on the server.'
    };
  }

  const baseUrl = (process.env.TWILIO_VERIFY_BASE_URL || 'https://verify.twilio.com').replace(/\/+$/, '');
  const endpoint = `${baseUrl}/v2/Services/${verifySid}/VerificationCheck`;

  const params = new URLSearchParams();
  params.append('To', recipient);
  params.append('Code', code);

  try {
    const response = await axios.post(endpoint, params.toString(), {
      headers: {
        Authorization: getTwilioAuthHeader(),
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
    if (status === 404) {
      return {
        valid: false,
        error: 'Verification code has expired. Please request a new OTP.'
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
        'Twilio SMS is not configured. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_VERIFY_SERVICE_SID (or TWILIO_PHONE_NUMBER).'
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
        : '💡 Tip: Add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN & TWILIO_VERIFY_SERVICE_SID (or TWILIO_PHONE_NUMBER) in .env'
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
