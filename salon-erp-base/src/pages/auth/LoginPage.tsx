import { useState, useRef, useEffect } from 'react';
import { Scissors, ArrowRight, ArrowLeft, Loader2, ShieldCheck, Mail, UserPlus, LogIn } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import './auth.css';

type AuthMode = 'login' | 'signup';
type Step = 'form' | 'otp';

interface SignupData {
  fullName: string;
  phone: string;
  email: string;
}

const PHONE_REGEX = /^[6-9]\d{9}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_LENGTH = 6;

export default function LoginPage() {
  const [mode, setMode] = useState<AuthMode>('login');
  const [step, setStep] = useState<Step>('form');
  const [signupData, setSignupData] = useState<SignupData>({ fullName: '', phone: '', email: '' });
  const [loginEmail, setLoginEmail] = useState('');
  const [otp, setOtp] = useState<string[]>(Array(OTP_LENGTH).fill(''));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [apiError, setApiError] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);

  const otpRefs = useRef<(HTMLInputElement | null)[]>([]);
  const cooldownRef = useRef<ReturnType<typeof setInterval> | null>(null);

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

  function getActiveEmail(): string {
    return mode === 'login'
      ? loginEmail.trim().toLowerCase()
      : signupData.email.trim().toLowerCase();
  }

  function validateLoginForm(): boolean {
    const email = loginEmail.trim().toLowerCase();
    if (!email) {
      setErrors({ email: 'Email is required' });
      return false;
    }
    if (!EMAIL_REGEX.test(email)) {
      setErrors({ email: 'Enter a valid email address' });
      return false;
    }
    setErrors({});
    return true;
  }

  function validateSignupForm(): boolean {
    const newErrors: Record<string, string> = {};

    const name = signupData.fullName.trim();
    if (!name) {
      newErrors.fullName = 'Name is required';
    } else if (name.length < 2) {
      newErrors.fullName = 'Name must be at least 2 characters';
    } else if (name.length > 100) {
      newErrors.fullName = 'Name is too long';
    }

    const phone = signupData.phone.replace(/\s/g, '');
    if (!phone) {
      newErrors.phone = 'Phone number is required';
    } else if (!PHONE_REGEX.test(phone)) {
      newErrors.phone = 'Enter a valid 10-digit Indian mobile number';
    }

    const email = signupData.email.trim().toLowerCase();
    if (!email) {
      newErrors.email = 'Email is required';
    } else if (!EMAIL_REGEX.test(email)) {
      newErrors.email = 'Enter a valid email address';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  }

  async function handleSendOtp() {
    const valid = mode === 'login' ? validateLoginForm() : validateSignupForm();
    if (!valid) return;

    setLoading(true);
    setApiError('');

    const email = getActiveEmail();

    const options: any = {
      shouldCreateUser: mode === 'signup',
    };

    if (mode === 'signup') {
      options.data = {
        full_name: signupData.fullName.trim(),
        phone_number: signupData.phone.replace(/\s/g, ''),
      };
    }

    const { error } = await supabase.auth.signInWithOtp({ email, options });

    setLoading(false);

    if (error) {
      if (mode === 'login' && error.message.toLowerCase().includes('not found')) {
        setApiError('No account found with this email. Please sign up first.');
      } else if (mode === 'signup' && error.message.toLowerCase().includes('already')) {
        setApiError('An account with this email already exists. Please log in instead.');
      } else {
        setApiError(error.message);
      }
      return;
    }

    setStep('otp');
    startCooldown();
    setTimeout(() => otpRefs.current[0]?.focus(), 100);
  }

  async function handleVerifyOtp(codeToVerify?: string) {
    const code = codeToVerify ?? otp.join('');
    if (code.length !== OTP_LENGTH) {
      setApiError('Please enter the full 6-digit code');
      return;
    }

    setLoading(true);
    setApiError('');

    const { error } = await supabase.auth.verifyOtp({
      email: getActiveEmail(),
      token: code,
      type: 'email',
    });

    setLoading(false);

    if (error) {
      setApiError(error.message);
      setOtp(Array(OTP_LENGTH).fill(''));
      otpRefs.current[0]?.focus();
    }
    // On success, the AuthContext listener handles navigation
  }

  async function handleResendOtp() {
    if (resendCooldown > 0) return;
    setLoading(true);
    setApiError('');

    const email = getActiveEmail();
    const options: any = { shouldCreateUser: mode === 'signup' };
    if (mode === 'signup') {
      options.data = {
        full_name: signupData.fullName.trim(),
        phone_number: signupData.phone.replace(/\s/g, ''),
      };
    }

    const { error } = await supabase.auth.signInWithOtp({ email, options });

    setLoading(false);
    if (error) {
      setApiError(error.message);
    } else {
      startCooldown();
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

  function switchMode(newMode: AuthMode) {
    setMode(newMode);
    setStep('form');
    setErrors({});
    setApiError('');
    setOtp(Array(OTP_LENGTH).fill(''));
  }

  function handleSignupChange(field: keyof SignupData, value: string) {
    setSignupData(prev => ({ ...prev, [field]: value }));
    if (errors[field]) setErrors(prev => { const n = { ...prev }; delete n[field]; return n; });
    setApiError('');
  }

  return (
    <div className="auth-container">
      <div className="auth-bg-gradient" />

      <div className="auth-content animate-slide-up">
        {/* Logo */}
        <div className="auth-logo">
          <div className="auth-logo-icon">
            <Scissors size={32} />
          </div>
          <h1 className="auth-title">SalonOS</h1>
          <p className="auth-subtitle">
            {step === 'otp'
              ? 'Verify your email'
              : mode === 'login'
                ? 'Welcome back'
                : 'Create your account'}
          </p>
        </div>

        {/* Mode toggle */}
        {step === 'form' && (
          <div className="auth-mode-toggle">
            <button
              type="button"
              className={`auth-mode-btn ${mode === 'login' ? 'active' : ''}`}
              onClick={() => switchMode('login')}
            >
              <LogIn size={15} />
              Log In
            </button>
            <button
              type="button"
              className={`auth-mode-btn ${mode === 'signup' ? 'active' : ''}`}
              onClick={() => switchMode('signup')}
            >
              <UserPlus size={15} />
              Sign Up
            </button>
          </div>
        )}

        {/* Error banner */}
        {apiError && (
          <div className="auth-error animate-slide-up">
            <span>{apiError}</span>
          </div>
        )}

        {/* LOGIN FORM */}
        {step === 'form' && mode === 'login' && (
          <form
            className="auth-form"
            onSubmit={e => { e.preventDefault(); handleSendOtp(); }}
            noValidate
          >
            <div className="auth-field">
              <label htmlFor="loginEmail" className="auth-label">Email Address</label>
              <input
                id="loginEmail"
                type="email"
                className={`auth-input ${errors.email ? 'auth-input-error' : ''}`}
                placeholder="amit@salon.com"
                value={loginEmail}
                onChange={e => { setLoginEmail(e.target.value); setErrors({}); setApiError(''); }}
                autoComplete="email"
                inputMode="email"
                autoFocus
                disabled={loading}
              />
              {errors.email && <span className="auth-field-error">{errors.email}</span>}
            </div>

            <button type="submit" className="btn btn-primary auth-btn" disabled={loading}>
              {loading ? (
                <Loader2 size={20} className="auth-spinner" />
              ) : (
                <>
                  Send Login Code
                  <ArrowRight size={18} />
                </>
              )}
            </button>

            <p className="auth-footer-text">
              <ShieldCheck size={14} />
              We'll send a one-time code to your email
            </p>
          </form>
        )}

        {/* SIGNUP FORM */}
        {step === 'form' && mode === 'signup' && (
          <form
            className="auth-form"
            onSubmit={e => { e.preventDefault(); handleSendOtp(); }}
            noValidate
          >
            <div className="auth-field">
              <label htmlFor="fullName" className="auth-label">Full Name</label>
              <input
                id="fullName"
                type="text"
                className={`auth-input ${errors.fullName ? 'auth-input-error' : ''}`}
                placeholder="Amit Sharma"
                value={signupData.fullName}
                onChange={e => handleSignupChange('fullName', e.target.value)}
                autoComplete="name"
                autoFocus
                disabled={loading}
              />
              {errors.fullName && <span className="auth-field-error">{errors.fullName}</span>}
            </div>

            <div className="auth-field">
              <label htmlFor="phone" className="auth-label">Phone Number</label>
              <div className="auth-phone-wrapper">
                <span className="auth-phone-prefix">+91</span>
                <input
                  id="phone"
                  type="tel"
                  className={`auth-input auth-input-phone ${errors.phone ? 'auth-input-error' : ''}`}
                  placeholder="9876543210"
                  value={signupData.phone}
                  onChange={e => handleSignupChange('phone', e.target.value.replace(/\D/g, '').slice(0, 10))}
                  autoComplete="tel-national"
                  inputMode="numeric"
                  maxLength={10}
                  disabled={loading}
                />
              </div>
              {errors.phone && <span className="auth-field-error">{errors.phone}</span>}
            </div>

            <div className="auth-field">
              <label htmlFor="signupEmail" className="auth-label">Email Address</label>
              <input
                id="signupEmail"
                type="email"
                className={`auth-input ${errors.email ? 'auth-input-error' : ''}`}
                placeholder="amit@salon.com"
                value={signupData.email}
                onChange={e => handleSignupChange('email', e.target.value)}
                autoComplete="email"
                inputMode="email"
                disabled={loading}
              />
              {errors.email && <span className="auth-field-error">{errors.email}</span>}
            </div>

            <button type="submit" className="btn btn-primary auth-btn" disabled={loading}>
              {loading ? (
                <Loader2 size={20} className="auth-spinner" />
              ) : (
                <>
                  Continue
                  <ArrowRight size={18} />
                </>
              )}
            </button>

            <p className="auth-footer-text">
              <ShieldCheck size={14} />
              We'll verify your email with a one-time code
            </p>
          </form>
        )}

        {/* OTP VERIFICATION */}
        {step === 'otp' && (
          <div className="auth-form">
            <div className="auth-otp-info">
              <Mail size={20} className="text-secondary" />
              <span>Code sent to <strong>{getActiveEmail()}</strong></span>
            </div>

            <div className="auth-otp-grid" onPaste={handleOtpPaste}>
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
                  maxLength={1}
                  autoComplete={i === 0 ? 'one-time-code' : 'off'}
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
                onClick={() => { setStep('form'); setOtp(Array(OTP_LENGTH).fill('')); setApiError(''); }}
                disabled={loading}
              >
                <ArrowLeft size={14} />
                Change email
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
      </div>
    </div>
  );
}
