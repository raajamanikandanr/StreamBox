import axios from 'axios';

const VALID_ROUTES = ['otp', 'q', 'dlt'];

/**
 * Get active Fast2SMS configuration from environment variables
 */
export const getSmsConfig = () => {
  const key = process.env.FAST2SMS_API_KEY;
  const hasApiKey = Boolean(key && key.trim() !== '' && key !== 'YOUR_FAST2SMS_API_KEY');
  const forceSimulation = process.env.SMS_SIMULATION === 'true';
  const rawRoute = (process.env.FAST2SMS_ROUTE || 'q').trim().toLowerCase();
  const route = VALID_ROUTES.includes(rawRoute) ? rawRoute : 'q';
  const configured = hasApiKey && !forceSimulation;

  return {
    provider: 'Fast2SMS',
    route,
    hasApiKey,
    forceSimulation,
    configured,
    mode: configured ? 'live' : 'simulation'
  };
};

/**
 * Check if Fast2SMS live provider is active
 */
export const isSmsConfigured = () => getSmsConfig().configured;

/**
 * Generate a random 6-digit numeric OTP code
 */
export const generateOtp = () => {
  return Math.floor(100000 + Math.random() * 900000).toString();
};

/**
 * Build Fast2SMS bulkV2 request payload based on configured route
 */
const buildFast2SmsPayload = (route, digits10, otp) => {
  if (route === 'q') {
    const template = process.env.FAST2SMS_OTP_MESSAGE || 'Your StreamBox verification code is {OTP}. Valid for 5 minutes.';
    return {
      route: 'q',
      message: template.replace('{OTP}', otp),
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

  // Default: 'otp' (OTP Message API - requires Website Verification in Fast2SMS dashboard)
  return {
    variables_values: otp,
    route: 'otp',
    numbers: digits10
  };
};

/**
 * Send an OTP code via Fast2SMS
 * @param {string} phone 10-digit Indian mobile number
 * @param {string} otp 6-digit OTP code
 * @returns {Promise<{success: boolean, mode: string, route: string, message: string, requestId?: string, otp?: string}>}
 */
export const sendSmsOtp = async (phone, otp) => {
  const digits10 = (phone || '').toString().replace(/\D/g, '').slice(-10);

  if (!digits10 || digits10.length !== 10) {
    throw new Error('Please enter a valid 10-digit mobile number');
  }

  const config = getSmsConfig();

  // Simulation mode when API key is missing or SMS_SIMULATION=true
  if (!config.configured) {
    console.log('\n======================================================');
    console.log('📱 [SMS SERVICE - SIMULATION / DEV MODE]');
    console.log(`👤 Recipient: +91 ${digits10}`);
    console.log(`🔑 Verification Code (OTP): ${otp}`);
    console.log(`⏱️  Valid for: 5 minutes`);
    console.log(
      config.forceSimulation
        ? 'ℹ️  SMS_SIMULATION=true is set in .env'
        : '💡 Tip: Add FAST2SMS_API_KEY in your .env to send real SMS'
    );
    console.log('======================================================\n');

    return {
      success: true,
      mode: 'simulation',
      route: config.route,
      message: `Verification code generated for +91 ${digits10}`,
      otp
    };
  }

  const apiKey = process.env.FAST2SMS_API_KEY.trim();
  const payload = buildFast2SmsPayload(config.route, digits10, otp);
  const endpoint = (process.env.FAST2SMS_API_URL || 'https://www.fast2sms.com/dev/bulkV2').trim();

  try {
    console.log(`[Fast2SMS] Dispatching OTP via route="${config.route}" to +91 ${digits10}...`);

    const response = await axios.post(
      endpoint,
      payload,
      {
        headers: {
          Authorization: apiKey,
          'Content-Type': 'application/json'
        },
        timeout: 10000
      }
    );

    if (response.data && response.data.return === true) {
      console.log(`[Fast2SMS] Successfully delivered to +91 ${digits10}:`, response.data);
      return {
        success: true,
        mode: 'live',
        route: config.route,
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
