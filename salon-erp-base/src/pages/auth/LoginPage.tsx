import { useState, useRef, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Scissors, ArrowRight, ArrowLeft, Loader2, ShieldCheck, Smartphone } from 'lucide-react';
import { sendOtp, verifyOtpAndLogin, initRecaptcha } from '../../lib/phoneAuth';
import './auth.css';

type Step = 'phone' | 'otp';

const PHONE_REGEX = /^[6-9]\d{9}$/;
const OTP_LENGTH = 6;

export default function LoginPage() {
  const [step, setStep] = useState<Step>('phone');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [otp, setOtp] = useState<string[]>(Array(OTP_LENGTH).fill(''));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [apiError, setApiError] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);

  const otpRefs = useRef<(HTMLInputElement | null)[]>([]);
  const cooldownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const webOtpAbort = useRef<AbortController | null>(null);

  // Pre-render reCAPTCHA on mount so it's ready when user clicks "Get OTP"
  useEffect(() => {
    initRecaptcha('recaptcha-container');
  }, []);

  // Web OTP API for Android auto-fill
  useEffect(() => {
    if (step !== 'otp') return;
    if (!('OTPCredential' in window)) return;

    const ac = new AbortController();
    webOtpAbort.current = ac;

    (navigator.credentials as CredentialsContainer).get({
      // @ts-expect-error Web OTP API types not in standard lib
      otp: { transport: ['sms'] },
      signal: ac.signal,
    }).then((credential: unknown) => {
      const otpCredential = credential as { code?: string } | null;
      if (otpCredential?.code && otpCredential.code.length === OTP_LENGTH) {
        const digits = otpCredential.code.split('');
        setOtp(digits);
        handleVerifyOtp(otpCredential.code);
      }
    }).catch(() => {});

    return () => {
      ac.abort();
      webOtpAbort.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  useEffect(() => {
    return () => {
      if (cooldownRef.current) clearInterval(cooldownRef.current);
    };
  }, []);

  function startCooldown() {
    setResendCooldown(60);
    if (cooldownRef.current) clearInterval(cooldownRef.current);
    cooldownRef.current = setInterval(() => {
      setResendCooldown(prev => {
        if (prev <= 1) {
          clearInterval(cooldownRef.current!);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  }

  async function handleSendOtp() {
    const digits = phoneNumber.replace(/\D/g, '');
    if (!digits) {
      setErrors({ phone: 'Phone number is required' });
      return;
    }
    if (!PHONE_REGEX.test(digits)) {
      setErrors({ phone: 'Enter a valid 10-digit Indian mobile number' });
      return;
    }

    setLoading(true);
    setApiError('');
    setErrors({});

    try {
      await sendOtp(digits, 'recaptcha-container');
      setStep('otp');
      startCooldown();
      setTimeout(() => otpRefs.current[0]?.focus(), 100);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to send OTP';
      if (msg.includes('too-many-requests')) {
        setApiError('Too many attempts. Please wait a few minutes.');
      } else if (msg.includes('invalid-phone-number')) {
        setApiError('Invalid phone number. Please check and try again.');
      } else {
        setApiError(msg);
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyOtp(codeToVerify?: string) {
    const code = codeToVerify ?? otp.join('');
    if (code.length !== OTP_LENGTH) {
      setApiError('Please enter the full 6-digit code');
      return;
    }

    setLoading(true);
    setApiError('');

    try {
      await verifyOtpAndLogin(code);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Verification failed';
      if (msg.includes('invalid-verification-code') || msg.includes('code-expired')) {
        setApiError('Invalid or expired code. Please try again.');
      } else {
        setApiError(msg);
      }
      setOtp(Array(OTP_LENGTH).fill(''));
      otpRefs.current[0]?.focus();
    } finally {
      setLoading(false);
    }
  }

  async function handleResendOtp() {
    if (resendCooldown > 0) return;
    setLoading(true);
    setApiError('');

    try {
      const digits = phoneNumber.replace(/\D/g, '');
      await sendOtp(digits, 'recaptcha-container');
      startCooldown();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Failed to resend';
      setApiError(msg);
    } finally {
      setLoading(false);
    }
  }

  function handleOtpChange(index: number, value: string) {
    if (!/^\d*$/.test(value)) return;

    const newOtp = [...otp];
    newOtp[index] = value.slice(-1);
    setOtp(newOtp);

    if (value && index < OTP_LENGTH - 1) {
      otpRefs.current[index + 1]?.focus();
    }

    if (newOtp.every(d => d !== '') && newOtp.join('').length === OTP_LENGTH) {
      setTimeout(() => handleVerifyOtp(newOtp.join('')), 150);
    }
  }

  function handleOtpKeyDown(index: number, e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Backspace' && !otp[index] && index > 0) {
      otpRefs.current[index - 1]?.focus();
    }
  }

  function handleOtpPaste(e: React.ClipboardEvent) {
    e.preventDefault();
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, OTP_LENGTH);
    if (!pasted) return;
    const newOtp = Array(OTP_LENGTH).fill('');
    pasted.split('').forEach((ch, i) => { newOtp[i] = ch; });
    setOtp(newOtp);
    const focusIndex = Math.min(pasted.length, OTP_LENGTH - 1);
    otpRefs.current[focusIndex]?.focus();

    if (pasted.length === OTP_LENGTH) {
      setTimeout(() => handleVerifyOtp(pasted), 150);
    }
  }

  return (
    <div className="auth-container">
      <div className="auth-bg-gradient" />
      <div id="recaptcha-container" />

      <div className="auth-content animate-slide-up">
        {/* Logo */}
        <div className="auth-logo">
          <div className="auth-logo-icon">
            <Scissors size={32} />
          </div>
          <h1 className="auth-title">SalonOS</h1>
          <p className="auth-subtitle">
            {step === 'phone' && 'Sign in with your phone number'}
            {step === 'otp' && 'Enter the code we sent you'}
          </p>
        </div>

        {/* Error banner */}
        {apiError && (
          <div className="auth-error animate-slide-up">
            <span>{apiError}</span>
          </div>
        )}

        {/* PHONE INPUT STEP */}
        {step === 'phone' && (
          <form
            className="auth-form"
            onSubmit={e => { e.preventDefault(); handleSendOtp(); }}
            noValidate
          >
            <div className="auth-field">
              <label htmlFor="phone" className="auth-label">Phone Number</label>
              <div className="auth-phone-wrapper">
                <span className="auth-phone-prefix">+91</span>
                <input
                  id="phone"
                  type="tel"
                  className={`auth-input auth-input-phone ${errors.phone ? 'auth-input-error' : ''}`}
                  placeholder="9876543210"
                  value={phoneNumber}
                  onChange={e => {
                    setPhoneNumber(e.target.value.replace(/\D/g, '').slice(0, 10));
                    setErrors({});
                    setApiError('');
                  }}
                  autoComplete="tel-national"
                  inputMode="numeric"
                  maxLength={10}
                  autoFocus
                  disabled={loading}
                />
              </div>
              {errors.phone && <span className="auth-field-error">{errors.phone}</span>}
            </div>

            <button type="submit" className="btn btn-primary auth-btn" disabled={loading}>
              {loading ? (
                <Loader2 size={20} className="auth-spinner" />
              ) : (
                <>
                  Get OTP
                  <ArrowRight size={18} />
                </>
              )}
            </button>

            <p className="auth-footer-text">
              <ShieldCheck size={14} />
              We'll send a one-time code to your phone
            </p>
          </form>
        )}

        {/* OTP VERIFICATION STEP */}
        {step === 'otp' && (
          <div className="auth-form">
            <div className="auth-otp-info">
              <Smartphone size={20} className="text-secondary" />
              <span>Code sent to <strong>+91 {phoneNumber}</strong></span>
            </div>

            <div className="auth-otp-grid">
              {otp.map((digit, i) => (
                <input
                  key={i}
                  ref={el => { otpRefs.current[i] = el; }}
                  type="text"
                  inputMode="numeric"
                  className="auth-otp-input"
                  value={digit}
                  onChange={e => handleOtpChange(i, e.target.value)}
                  onKeyDown={e => handleOtpKeyDown(i, e)}
                  onPaste={handleOtpPaste}
                  maxLength={1}
                  autoComplete="one-time-code"
                  disabled={loading}
                />
              ))}
            </div>

            <button
              className="btn btn-primary auth-btn"
              onClick={() => handleVerifyOtp()}
              disabled={loading || otp.join('').length !== OTP_LENGTH}
            >
              {loading ? (
                <Loader2 size={20} className="auth-spinner" />
              ) : (
                <>
                  Verify & Continue
                  <ShieldCheck size={18} />
                </>
              )}
            </button>

            <div className="auth-otp-actions">
              <button
                type="button"
                className="auth-link-btn"
                onClick={() => { setStep('phone'); setOtp(Array(OTP_LENGTH).fill('')); setApiError(''); }}
                disabled={loading}
              >
                <ArrowLeft size={14} />
                Change number
              </button>
              <button
                type="button"
                className="auth-link-btn"
                onClick={handleResendOtp}
                disabled={loading || resendCooldown > 0}
              >
                {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : 'Resend code'}
              </button>
            </div>
          </div>
        )}

        <nav className="auth-legal-links">
          <Link to="/terms">Terms</Link>
          <Link to="/privacy">Privacy</Link>
          <Link to="/pricing">Pricing</Link>
          <Link to="/refunds">Refunds</Link>
          <Link to="/contact">Contact</Link>
        </nav>
      </div>
    </div>
  );
}
