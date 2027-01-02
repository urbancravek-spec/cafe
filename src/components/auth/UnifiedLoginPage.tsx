import { FormEvent, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  ShieldCheck,
  Smartphone,
  User as UserIcon,
} from 'lucide-react';
import {
  RecaptchaVerifier,
  signInWithPhoneNumber,
  type ConfirmationResult,
} from 'firebase/auth';
import { Capacitor } from '@capacitor/core';
import { SocialLogin } from '@capgo/capacitor-social-login';
import { API_BASE, BackendSession, setSession } from '../../lib/backend';
import { getFirebaseAuth, isFirebasePhoneConfigured } from '../../lib/firebase';
import { requestCustomerLocation } from '../../lib/location';
import { addSlugToStorefrontCart, consumePendingCartItem } from '../../lib/storefrontCart';

interface UnifiedLoginPageProps {
  initialMode?: 'login' | 'signup';
  redirectPath?: string | null;
  pendingAddSlug?: string | null;
  cafeSlug?: string | null;
  onAuthComplete: (session: BackendSession, targetHash: string) => void;
}

function GoogleIcon() {
  return (
    <svg className="w-4 h-4" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.56-5.17 3.56-8.65z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.88-3c-1.07.72-2.45 1.15-4.05 1.15-3.12 0-5.76-2.11-6.7-4.94H1.3v3.09A12 12 0 0 0 12 24z" />
      <path fill="#FBBC05" d="M5.3 14.3a7.2 7.2 0 0 1 0-4.6V6.61H1.3a12 12 0 0 0 0 10.78l4-3.09z" />
      <path fill="#EA4335" d="M12 4.76c1.76 0 3.34.61 4.58 1.8l3.43-3.43C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.3 6.61l4 3.09c.94-2.83 3.58-4.94 6.7-4.94z" />
    </svg>
  );
}

function extractOtp6(raw: string): string {
  const exact6 = raw.match(/\b(\d{6})\b/);
  if (exact6) return exact6[1];
  return raw.replace(/\D/g, '').slice(0, 6);
}

export function getPostLoginHash(role: BackendSession['role'], redirectPath?: string | null): string {
  switch (role) {
    case 'SUPER_ADMIN':
      return '#/super-admin';
    case 'CAFE_ADMIN':
    case 'OWNER':
      return '#/admin';
    case 'CASHIER':
      return '#/register';
    case 'KITCHEN':
      return '#/kitchen';
    case 'CAPTAIN':
      return '#/tables';
    case 'CUSTOMER':
    default: {
      if (redirectPath && redirectPath.startsWith('/')) {
        return `#${redirectPath}`;
      }
      return '#/menu';
    }
  }
}

export function UnifiedLoginPage({
  redirectPath,
  pendingAddSlug,
  cafeSlug,
  onAuthComplete,
}: UnifiedLoginPageProps) {
  const activeCafeSlug = (cafeSlug || 'urban-crave').trim().toLowerCase();
  const [tab, setTab] = useState<'email_otp' | 'phone_otp' | 'staff_pin'>('email_otp');

  // Email OTP state
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [isNewUser, setIsNewUser] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [devCodeHint, setDevCodeHint] = useState<string | null>(null);
  const [resendTimer, setResendTimer] = useState(0);

  // Firebase Phone OTP state
  const [phoneInput, setPhoneInput] = useState('');
  const [phoneName, setPhoneName] = useState('');
  const [phoneOtpSent, setPhoneOtpSent] = useState(false);
  const [phoneOtpCode, setPhoneOtpCode] = useState('');
  const [phoneConfirmation, setPhoneConfirmation] = useState<ConfirmationResult | null>(null);
  const recaptchaRef = useRef<RecaptchaVerifier | null>(null);

  // Staff PIN state (Owner / Cashier / Kitchen counter devices)
  const [staffIdentifier, setStaffIdentifier] = useState('');
  const [staffPin, setStaffPin] = useState('');

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [dpdpConsent, setDpdpConsent] = useState(false);

  const googleBtnRef = useRef<HTMLDivElement | null>(null);
  const googleClientId = (((import.meta as any).env?.VITE_GOOGLE_CLIENT_ID as string | undefined) || '').trim();
  const isNativeApp = Capacitor.isNativePlatform();
  const nativeGoogleInitRef = useRef(false);

  const exchangeGoogleIdToken = async (idToken: string) => {
    setError('');
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: idToken, cafe_slug: activeCafeSlug }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data?.detail === 'string' ? data.detail : 'Google sign-in failed');
        return;
      }
      if (data?.token) {
        finalizeSession(data as BackendSession);
      } else {
        setError(typeof data?.detail === 'string' ? data.detail : 'Google sign-in did not return a session token.');
      }
    } catch {
      setError('Unable to complete Google sign-in.');
    } finally {
      setLoading(false);
    }
  };

  const handleNativeGoogleSignIn = async () => {
    if (!googleClientId) {
      setError('Google Sign-In is not configured (set VITE_GOOGLE_CLIENT_ID in .env before building the APK).');
      return;
    }
    setError('');
    setLoading(true);
    try {
      if (!nativeGoogleInitRef.current) {
        await SocialLogin.initialize({
          google: {
            webClientId: googleClientId,
            mode: 'online',
            skipAuthOnlyAuthorizationAfterSignIn: true,
          } as any,
        });
        nativeGoogleInitRef.current = true;
      }
      const res = await SocialLogin.login({
        provider: 'google',
        options: {
          style: 'standard',
          filterByAuthorizedAccounts: false,
        } as any,
      });
      const idToken = (res?.result as any)?.idToken as string | undefined;
      if (!idToken) {
        setError('Google sign-in did not return an ID token.');
        setLoading(false);
        return;
      }
      await exchangeGoogleIdToken(idToken);
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      if (!/cancel/i.test(msg)) {
        setError(msg || 'Google sign-in failed on device.');
      }
      setLoading(false);
    }
  };

  const finalizeSession = (session: BackendSession) => {
    setSession(session);
    if (session.role === 'CUSTOMER') {
      // Record explicit DPDP Act (2023) consent audit timestamp on the backend
      fetch(`${API_BASE}/auth/me/consent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({
          consent_version: '2026-12-dpdp-v1',
          accepted: true,
          whatsapp_opt_in: true,
        }),
      }).catch(() => undefined);
      // Prompt for GPS location right after customer sign-in (Swiggy/Zomato style)
      requestCustomerLocation().catch(() => undefined);
    }
    const pendingSlug = consumePendingCartItem(pendingAddSlug);
    if (session.role === 'CUSTOMER' && pendingSlug) {
      addSlugToStorefrontCart(pendingSlug);
      onAuthComplete(session, '#/menu?cart=open');
      return;
    }
    const target = getPostLoginHash(session.role, redirectPath);
    onAuthComplete(session, target);
  };

  useEffect(() => {
    if (resendTimer <= 0) return;
    const t = window.setInterval(() => setResendTimer((s) => Math.max(0, s - 1)), 1000);
    return () => window.clearInterval(t);
  }, [resendTimer]);

  // Cleanup Firebase reCAPTCHA on unmount
  useEffect(() => {
    return () => {
      try {
        recaptchaRef.current?.clear();
      } catch {
        // ignore
      }
      recaptchaRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!googleClientId || isNativeApp) return;
    const initGoogle = () => {
      const gsi = (window as any).google?.accounts?.id;
      if (!gsi || !googleBtnRef.current) return;
      gsi.initialize({
        client_id: googleClientId,
        callback: async (resp: { credential?: string }) => {
          if (!resp.credential) return;
          await exchangeGoogleIdToken(resp.credential);
        },
      });
      googleBtnRef.current.innerHTML = '';
      gsi.renderButton(googleBtnRef.current, {
        theme: 'outline',
        size: 'large',
        width: 360,
        shape: 'rectangular',
        text: 'continue_with',
      });
    };

    if ((window as any).google?.accounts?.id) {
      initGoogle();
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = initGoogle;
    document.head.appendChild(script);
  }, [googleClientId, isNativeApp]);

  const formatPhoneE164 = (raw: string) => {
    const cleaned = raw.replace(/[^\d+]/g, '');
    if (cleaned.startsWith('+')) return cleaned;
    return `+91${cleaned}`;
  };

  const handleRequestEmailOtp = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!dpdpConsent) {
      setError('Please tick the consent box to agree to our Privacy Policy & Terms before continuing.');
      return;
    }
    setError('');
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/auth/email-otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg =
          typeof data?.detail === 'string'
            ? data.detail
            : (Array.isArray(data?.detail) ? data.detail[0]?.msg : null) ||
              'Enter a valid email address.';
        setError(msg);
        return;
      }
      setOtpSent(true);
      setIsNewUser(Boolean(data?.is_new_user));
      setResendTimer(30);
      setDevCodeHint(data?.dev_code ?? null);
    } catch {
      setError('Unable to reach the server. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyEmailOtp = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/auth/email-otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          code: otpCode.trim(),
          name: name.trim() || undefined,
          cafe_slug: activeCafeSlug,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg =
          typeof data?.detail === 'string'
            ? data.detail
            : (Array.isArray(data?.detail) ? data.detail[0]?.msg : null) ||
              'Invalid or expired code.';
        setError(msg);
        return;
      }
      if (data?.token) {
        finalizeSession(data as BackendSession);
      } else {
        setError('Unable to complete sign-in. Please try again.');
      }
    } catch {
      setError('Unable to verify code right now.');
    } finally {
      setLoading(false);
    }
  };

  const handleRequestPhoneOtp = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!dpdpConsent) {
      setError('Please tick the consent box to agree to our Privacy Policy & Terms before continuing.');
      return;
    }
    setError('');
    const e164 = formatPhoneE164(phoneInput);
    if (!/^\+\d{10,15}$/.test(e164)) {
      setError('Enter a valid 10-digit WhatsApp mobile number.');
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/auth/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: e164 }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data?.detail === 'string' ? data.detail : 'Unable to send WhatsApp OTP. Please try again.');
        return;
      }
      setPhoneOtpSent(true);
      setResendTimer(30);
    } catch {
      setError('Unable to reach the server. Please check your connection and try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyPhoneOtp = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const e164 = formatPhoneE164(phoneInput);
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/auth/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: e164,
          code: phoneOtpCode.trim(),
          name: phoneName.trim() || undefined,
          cafe_slug: activeCafeSlug,
          auto_create_customer: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data?.detail === 'string' ? data.detail : 'Invalid or expired WhatsApp OTP.');
        return;
      }
      if (data?.token) {
        finalizeSession(data as BackendSession);
      } else {
        setError('Unable to complete WhatsApp sign-in.');
      }
    } catch {
      setError('Unable to verify WhatsApp OTP. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleStaffPinLogin = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: staffIdentifier.trim(),
          pin: staffPin.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data?.detail === 'string' ? data.detail : 'Invalid username or PIN.');
        return;
      }
      if (data?.token) {
        finalizeSession(data as BackendSession);
      }
    } catch {
      setError('Unable to reach the server. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const consentCheckbox = (
    <label className="flex items-start gap-2.5 p-3 rounded-xl bg-[#FAF6EC] border border-[#E3D5BE] text-[12px] text-[#4A382D] leading-snug cursor-pointer select-none">
      <input
        type="checkbox"
        checked={dpdpConsent}
        onChange={(e) => {
          setDpdpConsent(e.target.checked);
          if (e.target.checked && error.includes('consent')) setError('');
        }}
        className="mt-0.5 w-4 h-4 accent-[#6E1414] rounded cursor-pointer shrink-0"
      />
      <span>
        I confirm I am 18+ (or have guardian consent) and agree to the{' '}
        <a href="#/privacy" className="text-[#6E1414] font-semibold underline">
          Privacy Policy
        </a>{' '}
        &amp;{' '}
        <a href="#/terms" className="text-[#6E1414] font-semibold underline">
          Terms
        </a>{' '}
        for order processing and WhatsApp/email OTP updates.
      </span>
    </label>
  );

  return (
    <div className="min-h-screen bg-[#FAF6EC] text-[#2B1B12] flex flex-col lg:flex-row">
      {/* Left Brand Showcase (Desktop) */}
      <div className="hidden lg:flex lg:w-5/12 bg-gradient-to-br from-[#231815] via-[#4A1212] to-[#6E1414] text-white p-12 flex-col justify-between">
        <a href="#/" className="inline-flex items-center gap-3">
          <img
            src="/urban-crave-logo.jpg"
            alt="Urban Crave"
            className="w-11 h-11 rounded-full object-cover ring-2 ring-white/30"
          />
          <div>
            <div className="font-serif text-xl font-bold leading-tight">Urban Crave</div>
            <div className="text-[11px] uppercase tracking-[0.2em] text-amber-200/80">
              Urban Crave · POS &amp; Storefront
            </div>
          </div>
        </a>

        <div className="space-y-4">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 text-amber-200 text-[12px] font-semibold uppercase tracking-wider">
            <ShieldCheck className="w-3.5 h-3.5" />
            Passwordless Access
          </span>
          <h1 className="font-serif text-4xl font-bold leading-tight">
            Sign in with Email OTP, Phone OTP, Google, or Staff PIN.
          </h1>
          <p className="text-white/75 text-[15px] leading-relaxed max-w-md">
            No passwords to remember. Guests go straight to the menu &amp; cart, while cafe owners, cashiers, and kitchen staff route directly to their POS workspace.
          </p>
        </div>

        <div className="text-[12px] text-white/55">
          © 2026 Urban Crave · Powered by CravePOS
        </div>
      </div>

      {/* Right Auth Card */}
      <div className="flex-1 flex items-center justify-center p-5 sm:p-8">
        <div className="w-full max-w-md bg-white rounded-2xl border border-[#E3D5BE] shadow-sm p-6 sm:p-8 space-y-5">
          <div className="flex items-center justify-between">
            <a
              href="#/"
              className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#6B584C] hover:text-[#6E1414]"
            >
              <ArrowLeft className="w-4 h-4" />
              Back to Home
            </a>
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#B88635]">
              {activeCafeSlug.replace(/-/g, ' ')}
            </span>
          </div>

          {pendingAddSlug && (
            <div className="px-3.5 py-2.5 rounded-xl bg-[#FDF4E7] border border-[#E3D5BE] text-[13px] text-[#6E1414] font-medium">
              Sign in with Email OTP, Phone OTP, or Google to add your selected dish to the cart and view the full menu.
            </div>
          )}

          {/* Mode Tabs: Email OTP | Phone OTP | Staff PIN */}
          <div className="grid grid-cols-3 p-1 rounded-xl bg-[#FAF6EC] border border-[#E3D5BE] gap-1">
            <button
              type="button"
              onClick={() => { setTab('email_otp'); setError(''); }}
              className={`h-10 rounded-lg text-[12px] font-bold inline-flex items-center justify-center gap-1 transition-colors cursor-pointer ${
                tab === 'email_otp' ? 'bg-[#6E1414] text-white shadow-sm' : 'text-[#6B584C] hover:text-[#2B1B12]'
              }`}
            >
              <Mail className="w-3.5 h-3.5" />
              Email OTP
            </button>
            <button
              type="button"
              onClick={() => { setTab('phone_otp'); setError(''); }}
              className={`h-10 rounded-lg text-[12px] font-bold inline-flex items-center justify-center gap-1 transition-colors cursor-pointer ${
                tab === 'phone_otp' ? 'bg-[#6E1414] text-white shadow-sm' : 'text-[#6B584C] hover:text-[#2B1B12]'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5" />
              Phone OTP
            </button>
            <button
              type="button"
              onClick={() => { setTab('staff_pin'); setError(''); }}
              className={`h-10 rounded-lg text-[12px] font-bold inline-flex items-center justify-center gap-1 transition-colors cursor-pointer ${
                tab === 'staff_pin' ? 'bg-[#6E1414] text-white shadow-sm' : 'text-[#6B584C] hover:text-[#2B1B12]'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />
              Staff PIN
            </button>
          </div>

          {tab === 'email_otp' ? (
            !otpSent ? (
              <form onSubmit={handleRequestEmailOtp} className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-[12px] font-bold uppercase tracking-wider text-[#6B584C]">
                    Email Address
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-[#6B584C] absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      className="w-full h-12 pl-10 pr-4 rounded-xl border border-[#E3D5BE] focus:outline-none focus:ring-2 focus:ring-[#6E1414]/30 focus:border-[#6E1414] text-[15px]"
                    />
                  </div>
                  <p className="text-[12px] text-[#6B584C]">
                    We&apos;ll send a 6-digit one-time code to sign you in instantly.
                  </p>
                </div>

                {consentCheckbox}

                {error && (
                  <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-[13px] text-red-700 font-medium">
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full h-12 rounded-xl bg-[#6E1414] hover:bg-[#550E0E] disabled:opacity-60 text-white font-bold text-[15px] flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer"
                >
                  {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>Send 6-Digit Code</span>
                </button>
              </form>
            ) : (
              <form onSubmit={handleVerifyEmailOtp} className="space-y-4">
                <div className="flex items-center justify-between text-[12px] text-[#6B584C]">
                  <span className="truncate pr-2">
                    Code sent to <b>{email.trim()}</b>
                  </span>
                  <button
                    type="button"
                    onClick={() => { setOtpSent(false); setOtpCode(''); setDevCodeHint(null); setError(''); }}
                    className="font-bold text-[#6E1414] hover:underline shrink-0 cursor-pointer"
                  >
                    Change email
                  </button>
                </div>

                {devCodeHint && (
                  <div className="p-2.5 rounded-xl bg-[#FDF4E7] border border-[#E3D5BE] text-[12px] text-[#6E1414]">
                    Dev Mode OTP: <b className="font-mono tracking-widest">{devCodeHint}</b>
                  </div>
                )}

                {isNewUser && (
                  <div className="space-y-1.5">
                    <label className="text-[12px] font-bold uppercase tracking-wider text-[#6B584C]">
                      Your Name
                    </label>
                    <div className="relative">
                      <UserIcon className="w-4 h-4 text-[#6B584C] absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Aarav Sharma"
                        className="w-full h-12 pl-10 pr-4 rounded-xl border border-[#E3D5BE] focus:outline-none focus:ring-2 focus:ring-[#6E1414]/30 focus:border-[#6E1414] text-[15px]"
                      />
                    </div>
                  </div>
                )}

                <div className="space-y-1.5">
                  <label className="text-[12px] font-bold uppercase tracking-wider text-[#6B584C]">
                    6-Digit Verification Code
                  </label>
                  <div className="relative">
                    <KeyRound className="w-4 h-4 text-[#6B584C] absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      required
                      autoFocus
                      value={otpCode}
                      onChange={(e) => setOtpCode(extractOtp6(e.target.value))}
                      onPaste={(e) => {
                        const text = e.clipboardData?.getData('text') || '';
                        const digits = extractOtp6(text);
                        if (digits) {
                          e.preventDefault();
                          setOtpCode(digits);
                        }
                      }}
                      placeholder="123456"
                      className="w-full h-12 pl-10 pr-20 rounded-xl border border-[#E3D5BE] font-mono tracking-[0.35em] text-[16px] focus:outline-none focus:ring-2 focus:ring-[#6E1414]/30 focus:border-[#6E1414]"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          const text = await navigator.clipboard.readText();
                          const digits = extractOtp6(text);
                          if (digits) setOtpCode(digits);
                        } catch {
                          // ignore if clipboard permission is unavailable
                        }
                      }}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 px-2.5 py-1 rounded-lg bg-[#FAF6EC] hover:bg-[#F1E8D6] border border-[#E3D5BE] text-[11px] font-bold text-[#6E1414] cursor-pointer"
                    >
                      Paste
                    </button>
                  </div>
                </div>

                {error && (
                  <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-[13px] text-red-700 font-medium">
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading || otpCode.length < 6}
                  className="w-full h-12 rounded-xl bg-[#6E1414] hover:bg-[#550E0E] disabled:opacity-60 text-white font-bold text-[15px] flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer"
                >
                  {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>Verify &amp; Continue</span>
                </button>

                <div className="text-center">
                  <button
                    type="button"
                    disabled={resendTimer > 0 || loading}
                    onClick={() => handleRequestEmailOtp()}
                    className="text-[12px] font-semibold text-[#6B584C] hover:text-[#2B1B12] disabled:opacity-50 cursor-pointer"
                  >
                    {resendTimer > 0 ? `Resend code in ${resendTimer}s` : 'Resend code'}
                  </button>
                </div>
              </form>
            )
          ) : tab === 'phone_otp' ? (
            !phoneOtpSent ? (
              <form onSubmit={handleRequestPhoneOtp} className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-[12px] font-bold uppercase tracking-wider text-[#6B584C]">
                    Mobile Number
                  </label>
                  <div className="flex gap-2">
                    <span className="h-12 px-3.5 rounded-xl border border-[#E3D5BE] bg-[#FAF6EC] text-[14px] font-bold text-[#2B1B12] inline-flex items-center">
                      +91
                    </span>
                    <input
                      type="tel"
                      required
                      value={phoneInput}
                      onChange={(e) => setPhoneInput(e.target.value)}
                      placeholder="98765 43210"
                      className="flex-1 h-12 px-4 rounded-xl border border-[#E3D5BE] focus:outline-none focus:ring-2 focus:ring-[#6E1414]/30 focus:border-[#6E1414] text-[15px]"
                    />
                  </div>
                  <p className="text-[12px] text-[#6B584C]">
                    We&apos;ll send a 6-digit verification code directly to your WhatsApp.
                  </p>
                </div>

                {consentCheckbox}

                {error && (
                  <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-[13px] text-red-700 font-medium">
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full h-12 rounded-xl bg-[#6E1414] hover:bg-[#550E0E] disabled:opacity-60 text-white font-bold text-[15px] flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer"
                >
                  {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>Send WhatsApp OTP</span>
                </button>
              </form>
            ) : (
              <form onSubmit={handleVerifyPhoneOtp} className="space-y-4">
                <div className="flex items-center justify-between text-[12px] text-[#6B584C]">
                  <span>WhatsApp OTP sent to <b>{formatPhoneE164(phoneInput)}</b></span>
                  <button
                    type="button"
                    onClick={() => {
                      setPhoneOtpSent(false);
                      setPhoneOtpCode('');
                      setPhoneConfirmation(null);
                      setError('');
                    }}
                    className="font-bold text-[#6E1414] hover:underline cursor-pointer"
                  >
                    Change number
                  </button>
                </div>

                <div className="space-y-1.5">
                  <label className="text-[12px] font-bold uppercase tracking-wider text-[#6B584C]">
                    Your Name (Optional)
                  </label>
                  <div className="relative">
                    <UserIcon className="w-4 h-4 text-[#6B584C] absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={phoneName}
                      onChange={(e) => setPhoneName(e.target.value)}
                      placeholder="Aarav Sharma"
                      className="w-full h-12 pl-10 pr-4 rounded-xl border border-[#E3D5BE] focus:outline-none focus:ring-2 focus:ring-[#6E1414]/30 focus:border-[#6E1414] text-[15px]"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="text-[12px] font-bold uppercase tracking-wider text-[#6B584C]">
                    6-Digit WhatsApp Code
                  </label>
                  <div className="relative">
                    <KeyRound className="w-4 h-4 text-[#6B584C] absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      required
                      autoFocus
                      value={phoneOtpCode}
                      onChange={(e) => setPhoneOtpCode(extractOtp6(e.target.value))}
                      onPaste={(e) => {
                        const text = e.clipboardData?.getData('text') || '';
                        const digits = extractOtp6(text);
                        if (digits) {
                          e.preventDefault();
                          setPhoneOtpCode(digits);
                        }
                      }}
                      placeholder="123456"
                      className="w-full h-12 pl-10 pr-20 rounded-xl border border-[#E3D5BE] font-mono tracking-[0.35em] text-[16px] focus:outline-none focus:ring-2 focus:ring-[#6E1414]/30 focus:border-[#6E1414]"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          const text = await navigator.clipboard.readText();
                          const digits = extractOtp6(text);
                          if (digits) setPhoneOtpCode(digits);
                        } catch {
                          // ignore if clipboard permission is unavailable
                        }
                      }}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 px-2.5 py-1 rounded-lg bg-[#FAF6EC] hover:bg-[#F1E8D6] border border-[#E3D5BE] text-[11px] font-bold text-[#6E1414] cursor-pointer"
                    >
                      Paste
                    </button>
                  </div>
                </div>

                {error && (
                  <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-[13px] text-red-700 font-medium">
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading || phoneOtpCode.length < 6}
                  className="w-full h-12 rounded-xl bg-[#6E1414] hover:bg-[#550E0E] disabled:opacity-60 text-white font-bold text-[15px] flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer"
                >
                  {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>Verify &amp; Continue</span>
                </button>

                <div className="text-center">
                  <button
                    type="button"
                    disabled={resendTimer > 0 || loading}
                    onClick={() => handleRequestPhoneOtp()}
                    className="text-[12px] font-semibold text-[#6B584C] hover:text-[#2B1B12] disabled:opacity-50 cursor-pointer"
                  >
                    {resendTimer > 0 ? `Resend WhatsApp OTP in ${resendTimer}s` : 'Resend WhatsApp OTP'}
                  </button>
                </div>
              </form>
            )
          ) : (
            <form onSubmit={handleStaffPinLogin} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-[12px] font-bold uppercase tracking-wider text-[#6B584C]">
                  Staff Username or Email
                </label>
                <div className="relative">
                  <UserIcon className="w-4 h-4 text-[#6B584C] absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    required
                    value={staffIdentifier}
                    onChange={(e) => setStaffIdentifier(e.target.value)}
                    placeholder="owner / cashier / kitchen"
                    className="w-full h-12 pl-10 pr-4 rounded-xl border border-[#E3D5BE] focus:outline-none focus:ring-2 focus:ring-[#6E1414]/30 focus:border-[#6E1414] text-[15px]"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-[12px] font-bold uppercase tracking-wider text-[#6B584C]">
                  Staff PIN (4–6 digits)
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-[#6B584C] absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={staffPin}
                    onChange={(e) => setStaffPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="••••"
                    className="w-full h-12 pl-10 pr-4 rounded-xl border border-[#E3D5BE] font-mono tracking-[0.35em] text-[16px] focus:outline-none focus:ring-2 focus:ring-[#6E1414]/30 focus:border-[#6E1414]"
                  />
                </div>
                <p className="text-[12px] text-[#6B584C]">
                  Quick counter sign-in for Owners, Cashiers, and Kitchen Display tablets.
                </p>
              </div>

              {error && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-[13px] text-red-700 font-medium">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading || staffPin.length < 4}
                className="w-full h-12 rounded-xl bg-[#6E1414] hover:bg-[#550E0E] disabled:opacity-60 text-white font-bold text-[15px] flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                <span>Open Staff Workspace</span>
              </button>
            </form>
          )}

          {/* Invisible reCAPTCHA anchor for Firebase Phone Auth */}
          <div id="firebase-recaptcha-container" />

          {/* Divider + Google Sign-In */}
          <div className="relative py-1">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-[#E3D5BE]" />
            </div>
            <div className="relative flex justify-center text-[12px]">
              <span className="bg-white px-3 text-[#6B584C]">or continue with</span>
            </div>
          </div>

          {isNativeApp ? (
            <button
              type="button"
              disabled={loading}
              onClick={handleNativeGoogleSignIn}
              className="w-full h-12 rounded-xl border border-[#E3D5BE] bg-white hover:bg-[#FAF6EC] disabled:opacity-60 text-[#2B1B12] text-[14px] font-semibold inline-flex items-center justify-center gap-2.5 transition-colors cursor-pointer"
            >
              <GoogleIcon />
              <span>Continue with Google</span>
            </button>
          ) : googleClientId ? (
            <div ref={googleBtnRef} className="flex justify-center" />
          ) : (
            <button
              type="button"
              onClick={() =>
                setError(
                  'Google Sign-In is ready — set VITE_GOOGLE_CLIENT_ID in Vercel and GOOGLE_CLIENT_ID in Render to enable live Google OAuth.'
                )
              }
              className="w-full h-12 rounded-xl border border-[#E3D5BE] bg-white hover:bg-[#FAF6EC] text-[#2B1B12] text-[14px] font-semibold inline-flex items-center justify-center gap-2.5 transition-colors cursor-pointer"
            >
              <GoogleIcon />
              <span>Continue with Google</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
