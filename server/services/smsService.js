import axios from 'axios';

const VALID_PROVIDERS = ['twilio', 'fast2sms', 'textbee'];
const VALID_FAST2SMS_ROUTES = ['otp', 'q', 'dlt'];

const isSet = (val, placeholder) =>
  Boolean(val && val.trim() !== '' && (!placeholder || val.trim() !== placeholder));

/**
 * Get active SMS provider configuration from environment variables
 */
export const getSmsConfig = () => {
  const forceSimulation = process.env.SMS_SIMULATION === 'true';
  const rawProvider = (process.env.SMS_PROVIDER || 'twilio').trim().toLowerCase();
  const providerKey = VALID_PROVIDERS.includes(rawProvider) ? rawProvider : 'twilio';

  if (providerKey === 'twilio') {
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
  }

  if (providerKey === 'textbee') {
    const key = process.env.TEXTBEE_API_KEY;
    const hasApiKey = isSet(key, 'YOUR_TEXTBEE_API_KEY');
    const deviceId = (process.env.TEXTBEE_DEVICE_ID || '').trim();
    const configured = hasApiKey && !forceSimulation;

    return {
      provider: 'TextBee',
      providerKey: 'textbee',
      route: deviceId ? 'device' : 'default-device',
      usesManagedVerification: false,
      hasApiKey,
      hasDeviceId: Boolean(deviceId),
      forceSimulation,
      configured,
      mode: configured ? 'live' : 'simulation'
    };
  }

  // Fast2SMS configuration
  const key = process.env.FAST2SMS_API_KEY;
  const hasApiKey = isSet(key, 'YOUR_FAST2SMS_API_KEY');
  const rawRoute = (process.env.FAST2SMS_ROUTE || 'q').trim().toLowerCase();
  const route = VALID_FAST2SMS_ROUTES.includes(rawRoute) ? rawRoute : 'q';
  const configured = hasApiKey && !forceSimulation;

  return {
    provider: 'Fast2SMS',
    providerKey: 'fast2sms',
    route,
    usesManagedVerification: false,
    hasApiKey,
    forceSimulation,
    configured,
    mode: configured ? 'live' : 'simulation'
  };
};

/**
 * Check if live SMS provider is active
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
  const countryCode = (process.env.SMS_COUNTRY_CODE || process.env.TEXTBEE_COUNTRY_CODE || '+91').trim();
  const normalizedCode = countryCode.startsWith('+') ? countryCode : `+${countryCode}`;
  return `${normalizedCode}${digits10}`;
};

/**
 * Format OTP SMS message body
 */
const formatOtpMessage = (otp) => {
  const template =
    process.env.SMS_OTP_MESSAGE ||
    process.env.FAST2SMS_OTP_MESSAGE ||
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
 * Parse Twilio REST API error messages with helpful trial/geo guidance
 */
const formatTwilioError = (err, fallbackMsg) => {
  const data = err.response?.data;
  const code = data?.code;
  const rawMessage = data?.message || err.message || fallbackMsg;

  console.error(`[Twilio Error${code ? ` ${code}` : ''}]:`, rawMessage);

  if (code === 21608) {
    return `${rawMessage} (Twilio Trial accounts can only send to Verified Caller IDs in your Twilio Console.)`;
  }
  if (code === 21408 || code === 60200) {
    return `${rawMessage} (Make sure India (+91) is enabled in Twilio Geo Permissions.)`;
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
  const verifySid = process.env.TWILIO_VERIFY_SERVICE_SID.trim();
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
 * Dispatch SMS via TextBee (Free Android SMS Gateway - 300 SMS/mo free)
 */
const sendViaTextBee = async (digits10, otp) => {
  const apiKey = process.env.TEXTBEE_API_KEY.trim();
  const deviceId = (process.env.TEXTBEE_DEVICE_ID || '').trim();
  const recipient = toE164(digits10);
  const endpoint = (process.env.TEXTBEE_API_URL || 'https://api.textbee.dev/api/v1/gateway/send-sms').trim();

  const payload = {
    recipients: [recipient],
    message: formatOtpMessage(otp)
  };

  if (deviceId) {
    payload.deviceId = deviceId;
  }

  if (process.env.TEXTBEE_SIM_SLOT !== undefined && process.env.TEXTBEE_SIM_SLOT !== '') {
    const simSlot = Number(process.env.TEXTBEE_SIM_SLOT);
    if (!Number.isNaN(simSlot) && simSlot >= 0 && simSlot <= 7) {
      payload.simSlotIndex = simSlot;
    }
  }

  try {
    console.log(`[TextBee] Dispatching OTP to ${recipient}...`);

    const response = await axios.post(endpoint, payload, {
      headers: {
        'x-api-key': apiKey,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    });

    console.log(`[TextBee] SMS queued for ${recipient}:`, response.data);

    return {
      success: true,
      mode: 'live',
      provider: 'TextBee',
      route: deviceId ? 'device' : 'default-device',
      managedVerification: false,
      requestId: response.data?.data?.smsBatchId || response.data?.data?._id || response.data?.id,
      message: `OTP sent successfully via SMS to ${recipient}`
    };
  } catch (err) {
    const apiError =
      err.response?.data?.message ||
      err.response?.data?.error ||
      err.message ||
      'Failed to dispatch SMS via TextBee';
    const cleanError = Array.isArray(apiError) ? apiError.join(', ') : apiError;
    console.error('[TextBee Error]:', cleanError);
    throw new Error(typeof cleanError === 'string' ? cleanError : 'Failed to send OTP via TextBee');
  }
};

/**
 * Build Fast2SMS bulkV2 request payload based on configured route
 */
const buildFast2SmsPayload = (route, digits10, otp) => {
  if (route === 'q') {
    return {
      route: 'q',
      message: formatOtpMessage(otp),
      numbers: digits10
    };
  }

  if (route === 'dlt') {
    const senderId = (process.env.FAST2SMS_SENDER_ID || '').trim();
    const messageId = (process.env.FAST2SMS_TEMPLATE_ID || '').trim();

    if (!senderId || !messageId) {
      throw new Error('DLT route requires FAST2SMS_SENDER_ID and FAST2SMS_TEMPLATE_ID in .env');
    }

    return {
      route: 'dlt',
      sender_id: senderId,
      message: messageId,
      variables_values: otp,
      numbers: digits10
    };
  }

  return {
    variables_values: otp,
    route: 'otp',
    numbers: digits10
  };
};

/**
 * Dispatch SMS via Fast2SMS
 */
const sendViaFast2Sms = async (digits10, otp, route) => {
  const apiKey = process.env.FAST2SMS_API_KEY.trim();
  const payload = buildFast2SmsPayload(route, digits10, otp);
  const endpoint = (process.env.FAST2SMS_API_URL || 'https://www.fast2sms.com/dev/bulkV2').trim();

  try {
    console.log(`[Fast2SMS] Dispatching OTP via route="${route}" to +91 ${digits10}...`);

    const response = await axios.post(endpoint, payload, {
      headers: {
        Authorization: apiKey,
        'Content-Type': 'application/json'
      },
      timeout: 10000
    });

    if (response.data && response.data.return === true) {
      console.log(`[Fast2SMS] Successfully delivered to +91 ${digits10}:`, response.data);
      return {
        success: true,
        mode: 'live',
        provider: 'Fast2SMS',
        route,
        managedVerification: false,
        requestId: response.data.request_id,
        message: `OTP sent successfully via SMS to +91 ${digits10}`
      };
    }

    const errorMsg = Array.isArray(response.data?.message)
      ? response.data.message.join(', ')
      : (response.data?.message || 'Fast2SMS returned an unsuccessful response');

    console.error('[Fast2SMS Error Response]:', errorMsg);
    throw new Error(errorMsg);
  } catch (err) {
    const apiError = err.response?.data?.message || err.message || 'Failed to dispatch SMS';
    const cleanError = Array.isArray(apiError) ? apiError.join(', ') : apiError;
    console.error('[Fast2SMS Network/API Error]:', cleanError);
    throw new Error(typeof cleanError === 'string' ? cleanError : 'Failed to send OTP via SMS');
  }
};

/**
 * Send an OTP code via configured SMS provider (Twilio, Fast2SMS, or TextBee)
 * @param {string} phone 10-digit mobile number
 * @param {string} otp 6-digit OTP code
 */
export const sendSmsOtp = async (phone, otp) => {
  const digits10 = (phone || '').toString().replace(/\D/g, '').slice(-10);

  if (!digits10 || digits10.length !== 10) {
    throw new Error('Please enter a valid 10-digit mobile number');
  }

  const config = getSmsConfig();

  // Simulation mode when provider credentials are missing or SMS_SIMULATION=true
  if (!config.configured) {
    const recipient = toE164(digits10);
    console.log('\n======================================================');
    console.log(`📱 [SMS SERVICE - SIMULATION / DEV MODE (${config.provider})]`);
    console.log(`👤 Recipient: ${recipient}`);
    console.log(`🔑 Verification Code (OTP): ${otp}`);
    console.log(`⏱️  Valid for: 5 minutes`);
    console.log(
      config.forceSimulation
        ? 'ℹ️  SMS_SIMULATION=true is set in .env'
        : config.providerKey === 'twilio'
        ? '💡 Tip: Add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN & TWILIO_VERIFY_SERVICE_SID (or TWILIO_PHONE_NUMBER) in .env'
        : config.providerKey === 'textbee'
        ? '💡 Tip: Add TEXTBEE_API_KEY in .env to send real SMS'
        : '💡 Tip: Add FAST2SMS_API_KEY in .env to send real SMS'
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

  if (config.providerKey === 'twilio') {
    return sendViaTwilio(digits10, otp, config.route);
  }

  if (config.providerKey === 'textbee') {
    return sendViaTextBee(digits10, otp);
  }

  return sendViaFast2Sms(digits10, otp, config.route);
};
