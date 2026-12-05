// Email delivery for verification codes (Gmail SMTP, free).
// nodemailer is lazy-required here so merely loading this module never
// touches the network and tests without SMTP still pass.
// If SMTP is NOT configured (no SMTP_USER / SMTP_PASS), sending is a
// no-op that returns { sent: false } and the caller falls back to the
// owner-forward flow (code shown in the owner panel). Sending a code
// email must NEVER crash registration or a withdrawal request.
// Tests inject a fake transport with setTestTransport(fn); the fake
// receives { to, subject, text, code, purpose } and no real mail is sent.
let nodemailer = null;
let transporter = null;
let testTransport = null;

function isConfigured() {
  return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
}

function setTestTransport(fn) {
  testTransport = typeof fn === 'function' ? fn : null;
}

function getTransporter() {
  if (transporter) return transporter;
  if (!nodemailer) nodemailer = require('nodemailer');
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port,
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return transporter;
}

// Send a 6-digit verification code by email.
// purpose: 'register' | 'withdrawal'. Returns { sent: true } or
// { sent: false, reason } — never throws.
async function sendCodeEmail(to, code, purpose) {
  const subject = purpose === 'withdrawal'
    ? 'Expense Investment — withdrawal code ' + code
    : 'Expense Investment — verification code ' + code;
  const what = purpose === 'withdrawal'
    ? 'withdrawal request'
    : 'account verification';
  const text =
    'Your Expense Investment code is: ' + code + '\n\n' +
    'Use this code to confirm your ' + what + '.\n' +
    'The code is valid for 15 minutes. If you did not request it, ignore this email.';
  const mail = { to, subject, text, code, purpose };
  if (testTransport) {
    try {
      await testTransport(mail);
      return { sent: true, test: true };
    } catch (e) {
      console.error('test mail transport error', e && e.message);
      return { sent: false, reason: 'test_transport_error' };
    }
  }
  if (!isConfigured()) {
    console.warn('SMTP not configured (SMTP_USER/SMTP_PASS missing) — code email not sent; owner must forward the code.');
    return { sent: false, reason: 'smtp_not_configured' };
  }
  try {
    await getTransporter().sendMail({
      from: '"Expense Investment" <' + process.env.SMTP_USER + '>',
      to,
      subject,
      text,
    });
    return { sent: true };
  } catch (e) {
    console.error('SMTP send failed', e && e.message);
    return { sent: false, reason: 'smtp_error' };
  }
}

module.exports = { sendCodeEmail, isConfigured, setTestTransport };
