import { useRef, useState } from 'react';
import {
  MapPin, Phone, Globe, AtSign, Camera, Trash2, Loader2, Check,
} from 'lucide-react';
import {
  updateSalonProfile, uploadSalonImage, deleteSalonImage, validateImageFile,
  AMENITY_OPTIONS,
  type SalonProfile,
} from '../../services/bookingSetupService';

/**
 * Identity, address, contact, social links, amenities, and the photo gallery.
 *
 * Saves are per-field-group (Identity / Address / Contact / …) rather than one giant
 * form submit, so an owner filling in the address doesn't lose their half-typed tagline
 * if they get interrupted — each card has its own Save and its own dirty state.
 */

type Props = {
  branchId: string;
  profile: SalonProfile;
  onChange: (p: SalonProfile) => void;
  isOwner: boolean;
};

/** Shape every sub-card actually needs — `disabled`, not `isOwner`, is the field name
 *  ProfileTab derives and passes down. */
type CardProps = {
  branchId: string;
  profile: SalonProfile;
  onChange: (p: SalonProfile) => void;
  disabled: boolean;
};

const MAX_GALLERY = 8;

export default function ProfileTab({ branchId, profile, onChange, isOwner }: Props) {
  return (
    <div>
      <IdentityCard branchId={branchId} profile={profile} onChange={onChange} disabled={!isOwner} />
      <AddressCard branchId={branchId} profile={profile} onChange={onChange} disabled={!isOwner} />
      <ContactCard branchId={branchId} profile={profile} onChange={onChange} disabled={!isOwner} />
      <SocialCard branchId={branchId} profile={profile} onChange={onChange} disabled={!isOwner} />
      <AmenitiesCard branchId={branchId} profile={profile} onChange={onChange} disabled={!isOwner} />
      <MediaCard branchId={branchId} profile={profile} onChange={onChange} disabled={!isOwner} />
    </div>
  );
}

/** Shared save-button state machine so every card behaves identically. */
function useSaveState() {
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(fn: () => Promise<void>) {
    setSaving(true);
    setError(null);
    try {
      await fn();
      setSaved(true);
      setTimeout(() => setSaved(false), 1600);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save changes.');
    } finally {
      setSaving(false);
    }
  }

  return { saving, saved, error, run };
}

function SaveButton({ saving, saved, onClick, disabled }: { saving: boolean; saved: boolean; onClick: () => void; disabled?: boolean }) {
  return (
    <button className="btn btn-secondary btn-sm" onClick={onClick} disabled={disabled || saving} style={{ marginTop: '0.75rem' }}>
      {saving ? <Loader2 size={14} className="auth-spinner" /> : saved ? <Check size={14} /> : null}
      {saving ? 'Saving…' : saved ? 'Saved' : 'Save'}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

function IdentityCard({ branchId, profile, onChange, disabled }: CardProps) {
  const [displayName, setDisplayName] = useState(profile.display_name ?? '');
  const [tagline, setTagline] = useState(profile.tagline ?? '');
  const [about, setAbout] = useState(profile.about ?? '');
  const { saving, saved, error, run } = useSaveState();

  const dirty = displayName !== (profile.display_name ?? '') || tagline !== (profile.tagline ?? '') || about !== (profile.about ?? '');

  function save() {
    run(async () => {
      const patch = {
        display_name: displayName.trim() || null,
        tagline: tagline.trim() || null,
        about: about.trim() || null,
      };
      await updateSalonProfile(branchId, patch);
      onChange({ ...profile, ...patch });
    });
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title">Identity</p>
      <div className="bset-card">
        <div className="bset-field">
          <label className="bset-label">
            Display name <span className="bset-label-optional">(leave blank to use your salon name)</span>
          </label>
          <input
            className="bset-input"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="e.g. Trance Unisex Studio"
            maxLength={100}
            disabled={disabled}
          />
          <p className="bset-hint">A generic label like "Main Branch" is never shown — your salon's real name is used instead.</p>
        </div>
        <div className="bset-field">
          <label className="bset-label">Tagline <span className="bset-label-optional">(optional)</span></label>
          <input
            className="bset-input"
            value={tagline}
            onChange={(e) => setTagline(e.target.value)}
            placeholder="Cuts, colour and calm since 2012"
            maxLength={140}
            disabled={disabled}
          />
        </div>
        <div className="bset-field">
          <label className="bset-label">About <span className="bset-label-optional">(optional)</span></label>
          <textarea
            className="bset-textarea"
            value={about}
            onChange={(e) => setAbout(e.target.value)}
            placeholder="A short paragraph customers see on your booking page."
            maxLength={1000}
            disabled={disabled}
          />
        </div>
        {error && <p className="bset-error-text">{error}</p>}
        {dirty && !disabled && <SaveButton saving={saving} saved={saved} onClick={save} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Address
// ---------------------------------------------------------------------------

function AddressCard({ branchId, profile, onChange, disabled }: CardProps) {
  const [addr1, setAddr1] = useState(profile.address_line1 ?? '');
  const [addr2, setAddr2] = useState(profile.address_line2 ?? '');
  const [landmark, setLandmark] = useState(profile.landmark ?? '');
  const [locality, setLocality] = useState(profile.locality ?? '');
  const [city, setCity] = useState(profile.city ?? '');
  const [state, setState] = useState(profile.state ?? '');
  const [pincode, setPincode] = useState(profile.pincode ?? '');
  const [mapsUrl, setMapsUrl] = useState(profile.google_maps_url ?? '');
  const { saving, saved, error, run } = useSaveState();
  const [pincodeError, setPincodeError] = useState<string | null>(null);

  const dirty =
    addr1 !== (profile.address_line1 ?? '') || addr2 !== (profile.address_line2 ?? '') ||
    landmark !== (profile.landmark ?? '') || locality !== (profile.locality ?? '') ||
    city !== (profile.city ?? '') || state !== (profile.state ?? '') ||
    pincode !== (profile.pincode ?? '') || mapsUrl !== (profile.google_maps_url ?? '');

  function save() {
    if (pincode && !/^[1-9][0-9]{5}$/.test(pincode)) {
      setPincodeError('Enter a valid 6-digit PIN code.');
      return;
    }
    setPincodeError(null);
    run(async () => {
      const patch = {
        address_line1: addr1.trim() || null,
        address_line2: addr2.trim() || null,
        landmark: landmark.trim() || null,
        locality: locality.trim() || null,
        city: city.trim() || null,
        state: state.trim() || null,
        pincode: pincode.trim() || null,
        google_maps_url: mapsUrl.trim() || null,
      };
      await updateSalonProfile(branchId, patch);
      onChange({ ...profile, ...patch });
    });
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title"><MapPin size={12} /> Address</p>
      <div className="bset-card">
        <div className="bset-field">
          <label className="bset-label">Address line 1</label>
          <input className="bset-input" value={addr1} onChange={(e) => setAddr1(e.target.value)} placeholder="Shop no., building name" disabled={disabled} maxLength={200} />
        </div>
        <div className="bset-field">
          <label className="bset-label">Address line 2 <span className="bset-label-optional">(optional)</span></label>
          <input className="bset-input" value={addr2} onChange={(e) => setAddr2(e.target.value)} placeholder="Street, area" disabled={disabled} maxLength={200} />
        </div>
        <div className="bset-field">
          <label className="bset-label">Landmark <span className="bset-label-optional">(optional)</span></label>
          <input className="bset-input" value={landmark} onChange={(e) => setLandmark(e.target.value)} placeholder="Opposite XYZ" disabled={disabled} maxLength={150} />
        </div>
        <div className="bset-field-row">
          <div className="bset-field">
            <label className="bset-label">Locality</label>
            <input className="bset-input" value={locality} onChange={(e) => setLocality(e.target.value)} placeholder="Kothrud" disabled={disabled} maxLength={100} />
            <p className="bset-hint">Used in your booking link for multi-branch salons.</p>
          </div>
          <div className="bset-field">
            <label className="bset-label">City</label>
            <input className="bset-input" value={city} onChange={(e) => setCity(e.target.value)} placeholder="Pune" disabled={disabled} maxLength={100} />
          </div>
        </div>
        <div className="bset-field-row">
          <div className="bset-field">
            <label className="bset-label">State <span className="bset-label-optional">(optional)</span></label>
            <input className="bset-input" value={state} onChange={(e) => setState(e.target.value)} placeholder="Maharashtra" disabled={disabled} maxLength={100} />
          </div>
          <div className="bset-field">
            <label className="bset-label">PIN code <span className="bset-label-optional">(optional)</span></label>
            <input
              className="bset-input"
              value={pincode}
              onChange={(e) => { setPincode(e.target.value.replace(/\D/g, '').slice(0, 6)); setPincodeError(null); }}
              placeholder="411038"
              inputMode="numeric"
              disabled={disabled}
            />
            {pincodeError && <p className="bset-error-text">{pincodeError}</p>}
          </div>
        </div>
        <div className="bset-field">
          <label className="bset-label">Google Maps link <span className="bset-label-optional">(optional)</span></label>
          <input className="bset-input" value={mapsUrl} onChange={(e) => setMapsUrl(e.target.value)} placeholder="https://maps.google.com/…" disabled={disabled} type="url" />
          <p className="bset-hint">Paste your salon's "Share" link from Google Maps for a Directions button.</p>
        </div>
        {error && <p className="bset-error-text">{error}</p>}
        {dirty && !disabled && <SaveButton saving={saving} saved={saved} onClick={save} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Contact
// ---------------------------------------------------------------------------

function ContactCard({ branchId, profile, onChange, disabled }: CardProps) {
  const [phone, setPhone] = useState((profile.public_phone ?? '').replace(/^\+?91/, ''));
  const [email, setEmail] = useState(profile.public_email ?? '');
  const [whatsapp, setWhatsapp] = useState((profile.whatsapp_number ?? '').replace(/^\+?91/, ''));
  const { saving, saved, error, run } = useSaveState();
  const [fieldError, setFieldError] = useState<string | null>(null);

  const dirty =
    phone !== (profile.public_phone ?? '').replace(/^\+?91/, '') ||
    email !== (profile.public_email ?? '') ||
    whatsapp !== (profile.whatsapp_number ?? '').replace(/^\+?91/, '');

  function save() {
    if (phone && !/^[6-9]\d{9}$/.test(phone)) {
      setFieldError('Enter a valid 10-digit mobile or landline number.');
      return;
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setFieldError('Enter a valid email address.');
      return;
    }
    setFieldError(null);
    run(async () => {
      const patch = {
        public_phone: phone ? `+91${phone}` : null,
        public_email: email.trim() || null,
        whatsapp_number: whatsapp ? `+91${whatsapp}` : null,
      };
      await updateSalonProfile(branchId, patch);
      onChange({ ...profile, ...patch });
    });
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title"><Phone size={12} /> Contact</p>
      <div className="bset-card">
        <div className="bset-field">
          <label className="bset-label">Phone number</label>
          <div className="bset-prefix-input">
            <span>+91</span>
            <input value={phone} onChange={(e) => { setPhone(e.target.value.replace(/\D/g, '').slice(0, 10)); setFieldError(null); }} placeholder="98765 43210" inputMode="numeric" disabled={disabled} />
          </div>
          <p className="bset-hint">Shown as a "Call" button on your booking page.</p>
        </div>
        <div className="bset-field">
          <label className="bset-label">WhatsApp number <span className="bset-label-optional">(optional, if different)</span></label>
          <div className="bset-prefix-input">
            <span>+91</span>
            <input value={whatsapp} onChange={(e) => { setWhatsapp(e.target.value.replace(/\D/g, '').slice(0, 10)); setFieldError(null); }} placeholder="Same as phone number" inputMode="numeric" disabled={disabled} />
          </div>
        </div>
        <div className="bset-field">
          <label className="bset-label">Email <span className="bset-label-optional">(optional)</span></label>
          <input className="bset-input" value={email} onChange={(e) => { setEmail(e.target.value); setFieldError(null); }} placeholder="salon@example.com" type="email" disabled={disabled} />
        </div>
        {(fieldError || error) && <p className="bset-error-text">{fieldError || error}</p>}
        {dirty && !disabled && <SaveButton saving={saving} saved={saved} onClick={save} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Social
// ---------------------------------------------------------------------------

function SocialCard({ branchId, profile, onChange, disabled }: CardProps) {
  const [instagram, setInstagram] = useState(profile.instagram_url ?? '');
  const [facebook, setFacebook] = useState(profile.facebook_url ?? '');
  const [website, setWebsite] = useState(profile.website_url ?? '');
  const { saving, saved, error, run } = useSaveState();

  const dirty =
    instagram !== (profile.instagram_url ?? '') ||
    facebook !== (profile.facebook_url ?? '') ||
    website !== (profile.website_url ?? '');

  function save() {
    run(async () => {
      const patch = {
        instagram_url: instagram.trim() || null,
        facebook_url: facebook.trim() || null,
        website_url: website.trim() || null,
      };
      await updateSalonProfile(branchId, patch);
      onChange({ ...profile, ...patch });
    });
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title"><Globe size={12} /> Social links</p>
      <div className="bset-card">
        <div className="bset-field">
          <label className="bset-label"><AtSign size={12} style={{ verticalAlign: -1 }} /> Instagram <span className="bset-label-optional">(optional)</span></label>
          <input className="bset-input" value={instagram} onChange={(e) => setInstagram(e.target.value)} placeholder="https://instagram.com/yoursalon" type="url" disabled={disabled} />
        </div>
        <div className="bset-field">
          <label className="bset-label">Facebook <span className="bset-label-optional">(optional)</span></label>
          <input className="bset-input" value={facebook} onChange={(e) => setFacebook(e.target.value)} placeholder="https://facebook.com/yoursalon" type="url" disabled={disabled} />
        </div>
        <div className="bset-field">
          <label className="bset-label">Website <span className="bset-label-optional">(optional)</span></label>
          <input className="bset-input" value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="https://yoursalon.com" type="url" disabled={disabled} />
        </div>
        {error && <p className="bset-error-text">{error}</p>}
        {dirty && !disabled && <SaveButton saving={saving} saved={saved} onClick={save} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Amenities
// ---------------------------------------------------------------------------

function AmenitiesCard({ branchId, profile, onChange, disabled }: CardProps) {
  const [selected, setSelected] = useState<string[]>(profile.amenities ?? []);
  const { saving, saved, error, run } = useSaveState();

  const dirty = JSON.stringify([...selected].sort()) !== JSON.stringify([...(profile.amenities ?? [])].sort());

  function toggle(code: string) {
    if (disabled) return;
    setSelected((prev) => (prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]));
  }

  function save() {
    run(async () => {
      await updateSalonProfile(branchId, { amenities: selected });
      onChange({ ...profile, amenities: selected });
    });
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title">Amenities</p>
      <div className="bset-card">
        <div className="bset-chips">
          {AMENITY_OPTIONS.map(({ code, label }) => (
            <button key={code} type="button" className={`bset-chip ${selected.includes(code) ? 'selected' : ''}`} onClick={() => toggle(code)} disabled={disabled}>
              {label}
            </button>
          ))}
        </div>
        {error && <p className="bset-error-text">{error}</p>}
        {dirty && !disabled && <SaveButton saving={saving} saved={saved} onClick={save} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Media (logo, cover, gallery)
// ---------------------------------------------------------------------------

function MediaCard({ branchId, profile, onChange, disabled }: CardProps) {
  const [busy, setBusy] = useState<'logo' | 'cover' | 'gallery' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const logoInput = useRef<HTMLInputElement>(null);
  const coverInput = useRef<HTMLInputElement>(null);
  const galleryInput = useRef<HTMLInputElement>(null);

  async function handleUpload(file: File | undefined, purpose: 'logo' | 'cover' | 'gallery') {
    if (!file) return;
    const validationError = validateImageFile(file);
    if (validationError) {
      setError(validationError);
      return;
    }
    setError(null);
    setBusy(purpose);
    try {
      const url = await uploadSalonImage(branchId, file, purpose);
      if (purpose === 'logo') {
        await updateSalonProfile(branchId, { logo_url: url });
        onChange({ ...profile, logo_url: url });
      } else if (purpose === 'cover') {
        await updateSalonProfile(branchId, { cover_image_url: url });
        onChange({ ...profile, cover_image_url: url });
      } else {
        const next = [...(profile.gallery_urls ?? []), url];
        await updateSalonProfile(branchId, { gallery_urls: next });
        onChange({ ...profile, gallery_urls: next });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed. Please try again.');
    } finally {
      setBusy(null);
    }
  }

  async function removeGalleryImage(url: string) {
    const next = (profile.gallery_urls ?? []).filter((u) => u !== url);
    try {
      await updateSalonProfile(branchId, { gallery_urls: next });
      onChange({ ...profile, gallery_urls: next });
      void deleteSalonImage(url); // best-effort cleanup, doesn't block the UI update
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove photo.');
    }
  }

  async function removeSingle(field: 'logo_url' | 'cover_image_url') {
    const url = profile[field];
    try {
      await updateSalonProfile(branchId, { [field]: null });
      onChange({ ...profile, [field]: null });
      if (url) void deleteSalonImage(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove image.');
    }
  }

  const galleryFull = (profile.gallery_urls ?? []).length >= MAX_GALLERY;

  return (
    <div className="bset-section">
      <p className="bset-section-title"><Camera size={12} /> Photos</p>
      <div className="bset-card">
        <div className="bset-field">
          <label className="bset-label">Logo <span className="bset-label-optional">(square works best)</span></label>
          {profile.logo_url ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              <img src={profile.logo_url} alt="Salon logo" style={{ width: 56, height: 56, borderRadius: 'var(--radius-md)', objectFit: 'cover', border: '1px solid var(--border-color)' }} />
              {!disabled && (
                <button className="btn btn-secondary btn-sm" onClick={() => removeSingle('logo_url')}>
                  <Trash2 size={14} /> Remove
                </button>
              )}
            </div>
          ) : (
            !disabled && (
              <button className="settings-action-btn" onClick={() => logoInput.current?.click()} disabled={busy === 'logo'}>
                {busy === 'logo' ? <Loader2 size={16} className="auth-spinner" /> : <Camera size={16} />}
                <span>{busy === 'logo' ? 'Uploading…' : 'Upload logo'}</span>
              </button>
            )
          )}
          <input ref={logoInput} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => handleUpload(e.target.files?.[0], 'logo')} />
        </div>

        <div className="bset-field">
          <label className="bset-label">Cover photo <span className="bset-label-optional">(wide, shown at the top of your page)</span></label>
          {profile.cover_image_url ? (
            <div>
              <img src={profile.cover_image_url} alt="Salon cover" style={{ width: '100%', aspectRatio: '16/9', borderRadius: 'var(--radius-md)', objectFit: 'cover', border: '1px solid var(--border-color)', marginBottom: '0.5rem' }} />
              {!disabled && (
                <button className="btn btn-secondary btn-sm" onClick={() => removeSingle('cover_image_url')}>
                  <Trash2 size={14} /> Remove
                </button>
              )}
            </div>
          ) : (
            !disabled && (
              <button className="settings-action-btn" onClick={() => coverInput.current?.click()} disabled={busy === 'cover'}>
                {busy === 'cover' ? <Loader2 size={16} className="auth-spinner" /> : <Camera size={16} />}
                <span>{busy === 'cover' ? 'Uploading…' : 'Upload cover photo'}</span>
              </button>
            )
          )}
          <input ref={coverInput} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => handleUpload(e.target.files?.[0], 'cover')} />
        </div>

        <div className="bset-field">
          <label className="bset-label">Gallery <span className="bset-label-optional">(up to {MAX_GALLERY} photos)</span></label>
          <div className="bset-gallery">
            {(profile.gallery_urls ?? []).map((url) => (
              <div className="bset-gallery-item" key={url}>
                <img src={url} alt="" />
                {!disabled && (
                  <button className="bset-gallery-remove" onClick={() => removeGalleryImage(url)} aria-label="Remove photo">
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            ))}
            {!disabled && !galleryFull && (
              <button className="bset-gallery-add" onClick={() => galleryInput.current?.click()} disabled={busy === 'gallery'}>
                {busy === 'gallery' ? <Loader2 size={18} className="auth-spinner" /> : <Camera size={18} />}
                <span>{busy === 'gallery' ? 'Uploading' : 'Add photo'}</span>
              </button>
            )}
          </div>
          <input ref={galleryInput} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => handleUpload(e.target.files?.[0], 'gallery')} />
        </div>

        {error && <p className="bset-error-text">{error}</p>}
      </div>
    </div>
  );
}
