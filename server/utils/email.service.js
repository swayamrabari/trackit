const crypto = require('crypto');
const logger = require('./logger');
require('dotenv').config();

const OTP_EXPIRY_MINUTES = 10;
const SENDGRID_API_URL = 'https://api.sendgrid.com/v3/mail/send';
const DEFAULT_RETRY_ATTEMPTS = 2;
const DEFAULT_RETRY_BACKOFF_MS = 350;
const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
const MAX_RETRY_ATTEMPTS = 4;
const MAX_RETRY_BACKOFF_MS = 5000;
const MAX_REQUEST_TIMEOUT_MS = 30000;
const FONT_STACK =
  "'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO_FONT_STACK =
  "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Courier New', monospace";

function getEnvString(name, fallback = '') {
  return String(process.env[name] ?? fallback).trim();
}

function getEnvBoolean(name, fallback = false) {
  const value = getEnvString(name);
  if (!value) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function toSafeInteger(rawValue, fallback, min, max) {
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.round(parsed);
  return Math.min(Math.max(rounded, min), max);
}

function sanitizeCredential(rawValue) {
  let value = String(rawValue || '').trim();

  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }

  if (value.toLowerCase().startsWith('bearer ')) {
    value = value.slice(7).trim();
  }

  return value.replace(/[\r\n\t]/g, '');
}

function getCredentialFingerprint(value) {
  if (!value) return 'missing';
  const hash = crypto.createHash('sha256').update(value).digest('hex');
  return `sha256:${hash.slice(0, 10)} (len=${value.length})`;
}

function isConsoleFallbackEnabled() {
  return (
    getEnvBoolean('ALLOW_EMAIL_CONSOLE_FALLBACK', false) &&
    process.env.NODE_ENV !== 'production'
  );
}

function normalizeEmailAddress(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function isLikelyEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeHtmlWithLineBreaks(value) {
  return escapeHtml(value).replace(/\r?\n/g, '<br/>');
}

function getSendGridApiConfig() {
  return {
    apiKey: sanitizeCredential(getEnvString('SENDGRID_API_KEY')),
    apiUrl: SENDGRID_API_URL,
  };
}

function getConfiguredFromEmailCandidate() {
  const primary = normalizeEmailAddress(process.env.SENDGRID_FROM_EMAIL);
  if (primary) {
    return { email: primary, source: 'SENDGRID_FROM_EMAIL' };
  }

  return { email: '', source: 'none' };
}

function getFromEmail() {
  const { email: fromEmail, source } = getConfiguredFromEmailCandidate();

  if (!fromEmail) {
    throw new Error(
      'SENDGRID_FROM_EMAIL is required when SendGrid credentials are configured. Add a SendGrid-verified single sender email in your environment variables.',
    );
  }

  if (!isLikelyEmail(fromEmail)) {
    throw new Error(`${source} appears invalid.`);
  }

  return fromEmail;
}

function getFromField() {
  const fromEmail = getFromEmail();
  const fromName = getEnvString('SENDGRID_FROM_NAME');

  if (!fromName) {
    return { email: fromEmail };
  }

  return {
    email: fromEmail,
    name: fromName.slice(0, 100),
  };
}

function getRetryConfig() {
  const attempts = toSafeInteger(
    process.env.SENDGRID_RETRY_ATTEMPTS,
    DEFAULT_RETRY_ATTEMPTS,
    1,
    MAX_RETRY_ATTEMPTS,
  );
  const backoffMs = toSafeInteger(
    process.env.SENDGRID_RETRY_BACKOFF_MS,
    DEFAULT_RETRY_BACKOFF_MS,
    50,
    MAX_RETRY_BACKOFF_MS,
  );
  const requestTimeoutMs = toSafeInteger(
    process.env.SENDGRID_REQUEST_TIMEOUT_MS,
    DEFAULT_REQUEST_TIMEOUT_MS,
    1000,
    MAX_REQUEST_TIMEOUT_MS,
  );

  return { attempts, backoffMs, requestTimeoutMs };
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function resolveProviderMode(contextLabel) {
  const api = getSendGridApiConfig();
  const fallbackEnabled = isConsoleFallbackEnabled();

  if (!api.apiKey) {
    if (fallbackEnabled) {
      logger.warn(
        `WARNING: SendGrid API key is not set. Using console fallback for ${contextLabel}.`,
      );
      return {
        mode: 'console',
        reason: 'SENDGRID_API_KEY is not set',
      };
    }

    throw new Error(
      'SendGrid credentials are required for email delivery. Configure SENDGRID_API_KEY and SENDGRID_FROM_EMAIL, or set ALLOW_EMAIL_CONSOLE_FALLBACK=true for local development only.',
    );
  }

  return { mode: 'sendgrid-api' };
}

function extractSendGridApiErrorDetails(error) {
  const statusCode = Number(error?.statusCode || error?.responseCode) || 0;
  const code = String(error?.code || '')
    .trim()
    .toUpperCase();
  const response = String(error?.response || '').trim();

  const parts = [];
  if (statusCode) parts.push(`status=${statusCode}`);
  if (code) parts.push(`code=${code}`);
  if (response) parts.push(response);
  if (parts.length === 0 && error?.message) parts.push(String(error.message));

  return {
    statusCode,
    code,
    message: parts.join(' - ') || 'Unknown SendGrid API error',
  };
}

function isSendGridAuthError(details) {
  return [401, 403].includes(details.statusCode);
}

function isSendGridSenderError(details) {
  if (![400, 403, 422].includes(details.statusCode)) {
    return false;
  }

  return /sender|from|permission|not verified|unauthorized/i.test(
    details.message,
  );
}

function isRetryableSendGridApiError(details) {
  const retryableCodes = [
    'ETIMEOUT',
    'ETIMEDOUT',
    'ECONNECTION',
    'ESOCKET',
    'EPROTOCOL',
    'ECONNRESET',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
  ];
  const retryableStatuses = [408, 409, 421, 425, 429];

  if (retryableCodes.includes(details.code)) {
    return true;
  }

  if (retryableStatuses.includes(details.statusCode)) {
    return true;
  }

  return details.statusCode >= 500 && details.statusCode <= 599;
}

function withSendGridAuthHint(message) {
  return `${message}. Verify SENDGRID_API_KEY is valid, has the "Mail Send" permission, and the service was restarted after secret updates.`;
}

function withSendGridSenderHint(message) {
  return `${message}. Verify SENDGRID_FROM_EMAIL is a verified Single Sender in SendGrid (Settings → Sender Authentication).`;
}

function buildDeliveryErrorMessage(details) {
  if (isSendGridSenderError(details)) {
    return withSendGridSenderHint(details.message);
  }

  if (isSendGridAuthError(details)) {
    return withSendGridAuthHint(details.message);
  }

  return details.message;
}

function createSendGridApiError({ statusCode, code = '', message = '' }) {
  const normalizedCode = String(code || '')
    .trim()
    .toUpperCase();
  const normalizedMessage = String(message || '').trim();

  const parts = [];
  if (statusCode) parts.push(`status=${statusCode}`);
  if (normalizedCode) parts.push(`code=${normalizedCode}`);
  if (normalizedMessage) parts.push(normalizedMessage);

  const error = new Error(parts.join(' - ') || 'Unknown SendGrid API error');
  error.statusCode = Number(statusCode) || 0;
  error.code = normalizedCode;
  error.response = normalizedMessage;
  return error;
}

function parseJsonSafely(rawBody) {
  if (!rawBody) return null;

  try {
    return JSON.parse(rawBody);
  } catch {
    return null;
  }
}

function extractSendGridMessageId(parsedBody) {
  const single = String(parsedBody?.messageId || '').trim();
  if (single) return single;
  return 'accepted';
}

async function postToSendGridEmailApi({ apiConfig, payload, requestTimeoutMs }) {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => {
    controller.abort();
  }, requestTimeoutMs);

  try {
    const response = await fetch(apiConfig.apiUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiConfig.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const rawBody = await response.text();
    const parsedBody = parseJsonSafely(rawBody);

    if (!response.ok) {
      const firstError = Array.isArray(parsedBody?.errors)
        ? parsedBody.errors[0]
        : null;

      throw createSendGridApiError({
        statusCode: response.status,
        code:
          firstError?.error_id ||
          firstError?.code ||
          parsedBody?.code ||
          parsedBody?.errorCode,
        message:
          firstError?.message ||
          parsedBody?.message ||
          parsedBody?.error ||
          rawBody ||
          'SendGrid API request failed',
      });
    }

    return {
      acceptedCount: 1,
      rejectedCount: 0,
      messageId: extractSendGridMessageId(parsedBody),
      response: rawBody,
    };
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw createSendGridApiError({
        code: 'ETIMEOUT',
        message: `Request timeout after ${requestTimeoutMs}ms`,
      });
    }

    throw error;
  } finally {
    clearTimeout(timeoutHandle);
  }
}

async function sendThroughSendGridApi({ contextLabel, payload }) {
  const apiConfig = getSendGridApiConfig();
  const { attempts, backoffMs, requestTimeoutMs } = getRetryConfig();
  let lastErrorMessage = '';

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const acceptedMeta = await postToSendGridEmailApi({
        apiConfig,
        payload,
        requestTimeoutMs,
      });

      logger.info(`SendGrid API accepted ${contextLabel}`, {
        acceptedCount: acceptedMeta.acceptedCount,
        rejectedCount: acceptedMeta.rejectedCount,
        messageId: acceptedMeta.messageId,
        attempt,
      });

      if (attempt > 1) {
        logger.info(
          `Email send recovered on retry (${contextLabel}, attempt ${attempt}/${attempts}).`,
        );
      }

      return acceptedMeta;
    } catch (error) {
      const details = extractSendGridApiErrorDetails(error);
      const enrichedMessage = buildDeliveryErrorMessage(details);
      lastErrorMessage = enrichedMessage;

      const retryable = isRetryableSendGridApiError(details);
      const canRetry = retryable && attempt < attempts;

      logger.error(
        `SendGrid API ${contextLabel} attempt ${attempt}/${attempts} failed`,
        {
          statusCode: details.statusCode || 'unknown',
          code: details.code || 'unknown',
          message: enrichedMessage,
        },
      );

      if (!canRetry) {
        break;
      }

      await delay(backoffMs * attempt);
    }
  }

  throw new Error(lastErrorMessage || `SendGrid API ${contextLabel} failed`);
}

async function sendEmail({
  toEmail,
  subject,
  html,
  text,
  contextLabel,
  fallbackLogger,
  consoleLabel,
}) {
  const recipient = normalizeEmailAddress(toEmail);
  if (!isLikelyEmail(recipient)) {
    throw new Error(`Invalid recipient email: ${toEmail}`);
  }

  let providerMode;
  try {
    providerMode = resolveProviderMode(contextLabel);
  } catch (error) {
    if (!isConsoleFallbackEnabled()) {
      throw error;
    }

    fallbackLogger(error.message);
    return { delivered: false, mode: 'console-fallback' };
  }

  if (providerMode.mode === 'console') {
    fallbackLogger(providerMode.reason);
    return { delivered: false, mode: 'console' };
  }

  try {
    await sendThroughSendGridApi({
      contextLabel,
      payload: {
        personalizations: [{ to: [{ email: recipient }] }],
        from: getFromField(),
        subject,
        content: [
          { type: 'text/plain', value: text },
          { type: 'text/html', value: html },
        ],
      },
    });

    logger.info(`Email sent (${consoleLabel}) to ${recipient}`);
    return { delivered: true, mode: 'sendgrid-api' };
  } catch (error) {
    const detail = String(error?.message || error);
    if (isConsoleFallbackEnabled()) {
      fallbackLogger(`SendGrid API failed (${detail})`);
      return { delivered: false, mode: 'console-fallback' };
    }

    throw new Error(`SendGrid API ${contextLabel} failed: ${detail}`);
  }
}

function buildCardShell({ subtitle, bodyHtml, footerHtml, maxWidth = 480 }) {
  return `
    <div style="font-family: ${FONT_STACK}; max-width: ${maxWidth}px; margin: 0 auto; padding: 32px 24px; background: #0a0a0a; border-radius: 14px; border: 1px solid #202028;">
      <div style="text-align: center; margin-bottom: 28px;">
        <div style="margin-bottom: 10px;">
          <span style="display: inline-block; width: 10px; height: 10px; border-radius: 3px; background: #ffffff; margin-right: 8px; vertical-align: middle;"></span>
          <span style="color: #ffffff; font-size: 26px; font-weight: 700; letter-spacing: 0.3px; line-height: 1; vertical-align: middle;">TrackIt</span>
        </div>
        <p style="color: #a1a1aa; font-size: 14px; font-weight: 500; margin: 0;">${escapeHtml(subtitle)}</p>
      </div>
      <div style="background: #18181b; border: 1px solid #2f2f37; border-radius: 12px; padding: 24px;">
        ${bodyHtml}
      </div>
      <p style="color: #71717a; font-size: 12px; text-align: center; margin-top: 20px; margin-bottom: 0; line-height: 1.5;">
        ${footerHtml}
      </p>
    </div>
  `;
}

function buildOtpEmailHtml({ subtitle, toName, code, instruction, footer }) {
  const safeName = escapeHtml(toName || 'there');
  const safeCode = escapeHtml(String(code || '').replace(/\s+/g, ''));
  const safeInstruction = escapeHtml(instruction);
  const safeFooter = escapeHtml(footer);

  return buildCardShell({
    subtitle,
    bodyHtml: `
      <p style="color: #d4d4d8; font-size: 15px; margin: 0 0 8px;">Hey <strong style="color: #fff;">${safeName}</strong>,</p>
      <p style="color: #a1a1aa; font-size: 14px; margin: 0 0 24px;">${safeInstruction}</p>
      <div style="background: #09090b; border: 1px solid #3f3f46; border-radius: 8px; padding: 20px; margin: 0 0 20px; letter-spacing: 8px; font-size: 32px; font-weight: 700; color: #ffffff; font-family: ${MONO_FONT_STACK}; text-align: center;">
        ${safeCode}
      </div>
      <p style="color: #71717a; font-size: 12px; margin: 0; text-align: center;">This code expires in <strong>${OTP_EXPIRY_MINUTES} minutes</strong>.</p>
    `,
    footerHtml: safeFooter,
  });
}

function buildAdminNoticeHtml({ toName, subject, message }) {
  const safeName = escapeHtml(toName || 'there');
  const safeSubject = escapeHtml(subject);
  const safeMessage = escapeHtmlWithLineBreaks(message);

  return buildCardShell({
    subtitle: 'Admin Notification',
    maxWidth: 560,
    bodyHtml: `
      <p style="color: #d4d4d8; font-size: 15px; margin: 0 0 14px;">Hi <strong style="color: #fff;">${safeName}</strong>,</p>
      <p style="color: #e4e4e7; font-size: 15px; margin: 0 0 18px; font-weight: 600;">${safeSubject}</p>
      <div style="color: #c4c4cc; font-size: 14px; line-height: 1.6;">${safeMessage}</div>
    `,
    footerHtml: 'This message was sent by a TrackIt administrator.',
  });
}

function logOtpFallback(toEmail, code, label, reason) {
  logger.warn('Email fallback activated', {
    label,
    to: toEmail,
    code,
    expiresInMinutes: OTP_EXPIRY_MINUTES,
    reason: reason || null,
  });
}

function logNoticeFallback(toEmail, subject, message, reason) {
  logger.warn('Email fallback activated', {
    label: 'Admin notification',
    to: toEmail,
    subject,
    message,
    reason: reason || null,
  });
}

function generateVerificationCode() {
  return crypto.randomInt(100000, 1000000).toString();
}

function logEmailProviderStatus() {
  const api = getSendGridApiConfig();
  const { email: fromEmail } = getConfiguredFromEmailCandidate();

  if (!api.apiKey) {
    if (isConsoleFallbackEnabled()) {
      logger.warn(
        'Email provider in console fallback mode: SendGrid API key is missing.',
      );
      return;
    }

    logger.warn('Email provider not configured: SENDGRID_API_KEY is missing.');
    return;
  }

  if (!fromEmail) {
    logger.warn(
      'Email provider not fully configured: SENDGRID_FROM_EMAIL is missing.',
    );
    return;
  }

  if (!isLikelyEmail(fromEmail)) {
    logger.warn(
      'Email provider misconfigured: SENDGRID_FROM_EMAIL format looks invalid.',
    );
    return;
  }

  const fromName = getEnvString('SENDGRID_FROM_NAME');
  const { attempts, requestTimeoutMs } = getRetryConfig();

  logger.info('Email provider ready', {
    provider: 'sendgrid',
    endpoint: api.apiUrl,
    from: fromName ? `${fromName} <${fromEmail}>` : fromEmail,
    keyFingerprint: getCredentialFingerprint(api.apiKey),
    retryAttempts: attempts,
    requestTimeoutMs,
  });
}

async function sendVerificationEmail(toEmail, name, code) {
  const htmlContent = buildOtpEmailHtml({
    subtitle: 'Email Verification',
    toName: name,
    code,
    instruction: 'Use the code below to verify your email address:',
    footer:
      'If you did not create a TrackIt account, you can ignore this email.',
  });

  const textContent = [
    `Hey ${name || 'there'},`,
    '',
    'Use the code below to verify your email address:',
    String(code),
    '',
    `This code expires in ${OTP_EXPIRY_MINUTES} minutes.`,
  ].join('\n');

  return sendEmail({
    toEmail,
    subject: `${code} is your TrackIt verification code`,
    html: htmlContent,
    text: textContent,
    contextLabel: 'verification email delivery',
    consoleLabel: 'verification email',
    fallbackLogger: (reason) => {
      logOtpFallback(toEmail, code, 'Verification email', reason);
    },
  });
}

async function sendPasswordResetEmail(
  toEmail,
  name,
  code,
  type = 'forgot-password',
) {
  const isForgotPassword = type === 'forgot-password';
  const subtitle = isForgotPassword ? 'Password Reset' : 'Password Change';
  const action = isForgotPassword ? 'reset' : 'change';

  const htmlContent = buildOtpEmailHtml({
    subtitle,
    toName: name,
    code,
    instruction: `Use the code below to ${action} your password:`,
    footer: isForgotPassword
      ? 'If you did not request a password reset, you can ignore this email.'
      : 'If you did not request a password change, you can ignore this email.',
  });

  const textContent = [
    `Hey ${name || 'there'},`,
    '',
    `Use the code below to ${action} your password:`,
    String(code),
    '',
    `This code expires in ${OTP_EXPIRY_MINUTES} minutes.`,
  ].join('\n');

  return sendEmail({
    toEmail,
    subject: `${code} is your TrackIt password ${isForgotPassword ? 'reset' : 'change'} code`,
    html: htmlContent,
    text: textContent,
    contextLabel: 'password reset email delivery',
    consoleLabel: isForgotPassword ? 'password reset email' : 'password change email',
    fallbackLogger: (reason) => {
      logOtpFallback(
        toEmail,
        code,
        isForgotPassword ? 'Password reset email' : 'Password change email',
        reason,
      );
    },
  });
}

async function sendAdminNoticeEmail(toEmail, name, subject, message) {
  const normalizedSubject = String(
    subject || 'Important update from TrackIt',
  ).trim();
  const normalizedMessage = String(message || '').trim();

  if (!normalizedMessage) {
    throw new Error('Notification message is required');
  }

  const htmlContent = buildAdminNoticeHtml({
    toName: name,
    subject: normalizedSubject,
    message: normalizedMessage,
  });

  const textContent = [
    `Hi ${name || 'there'},`,
    '',
    normalizedSubject,
    '',
    normalizedMessage,
    '',
    'This message was sent by a TrackIt administrator.',
  ].join('\n');

  return sendEmail({
    toEmail,
    subject: normalizedSubject,
    html: htmlContent,
    text: textContent,
    contextLabel: 'admin notification email delivery',
    consoleLabel: 'admin notification',
    fallbackLogger: (reason) => {
      logNoticeFallback(toEmail, normalizedSubject, normalizedMessage, reason);
    },
  });
}

module.exports = {
  generateVerificationCode,
  logEmailProviderStatus,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendAdminNoticeEmail,
};
