import { useState, useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { ArrowLeft, Search, CheckCircle2, User, Plus, X, IndianRupee, Loader2, Gift, CreditCard, Wallet, Banknote, Scissors, Calendar, Tag, FileText, History, Mic, MicOff, Trash2, Split } from 'lucide-react';
import { GoogleGenAI, Type } from '@google/genai';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { bridgePost } from '../services/whatsappService';
import {
  upsertWalkInCustomer,
  fetchCustomerRetention,
  readApprenticeBillCount,
  bumpApprenticeBillCount,
  APPRENTICE_DAILY_INVOICE_LIMIT,
} from '../services/customerService';
import { todayPlus, todayString } from '../lib/dates';
import * as fmt from '../lib/messageFormat';
import { fetchBranchPublicPhone } from '../services/bookingService';
import CreateBookingSheet from '../components/CreateBookingSheet';
import './dashboard.css';
import './auth/auth.css';
import '../components/InvoiceEditModal.css';

// Voice assistant UI is implemented but hidden pending a later rollout — flip to re-enable.
const SHOW_VOICE_UI = false;

interface CatalogItem {
  id: string;
  name: string;
  default_price: number;
}

type PaymentMethod = 'CASH' | 'UPI' | 'CARD' | 'WALLET';

interface SplitPaymentRow {
  key: string;
  method: PaymentMethod;
  amount: number;
}

let splitPaymentKeyCounter = 0;
function nextSplitPaymentKey() { return `split-${++splitPaymentKeyCounter}`; }

interface SelectedService {
  id: string;
  name: string;
  price: number;
  isCustom: boolean;
  catalogItemId: string | null;
  staffId: string;
}

interface StaffMember {
  id: string;
  name: string;
}

const MONTHS = [
  { value: 1, label: 'January' }, { value: 2, label: 'February' }, { value: 3, label: 'March' },
  { value: 4, label: 'April' }, { value: 5, label: 'May' }, { value: 6, label: 'June' },
  { value: 7, label: 'July' }, { value: 8, label: 'August' }, { value: 9, label: 'September' },
  { value: 10, label: 'October' }, { value: 11, label: 'November' }, { value: 12, label: 'December' }
];

const PRESET_TAGS = ['Student', 'Working Professional', 'Senior Citizen'];

type NoteCategory = 'GENERAL' | 'HAIR_FORMULA' | 'SKIN_SENSITIVITY' | 'PREFERENCE';

interface Customer {
  id: string;
  phone_number: string;
  full_name?: string | null;
  gender?: string | null;
  birth_day?: number | string | null;
  birth_month?: number | string | null;
  birth_year?: number | string | null;
  next_callback_date?: string | null;
  tags?: string[] | null;
}

interface PastNote {
  id: string;
  category: NoteCategory;
  content: string;
  created_at: string;
  users: {
    full_name: string | null;
  } | {
    full_name: string | null;
  }[] | null;
}

export default function NewWalkInPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const draftId = searchParams.get('draftId');

  const { workspace, user } = useAuth();
  const workflowMode = workspace?.workflowMode ?? 'BILLING_FIRST';
  const hasWalletModule = !!workspace?.enableWallets;

  // Guards against setState-after-unmount if the user navigates away mid-checkout.
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  // Wizard Step (only for CUSTOMER_FIRST flow)
  const [step, setStep] = useState<'customer' | 'services' | 'charge'>('customer');
  const [activeInvoiceId, setActiveInvoiceId] = useState<string | null>(null);

  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [loadingDraft, setLoadingDraft] = useState(false);

  /**
   * The salon's public phone, for the receipt's "call us about this bill" line.
   *
   * Loaded once per branch. A failure leaves it null, and fmt.contactNumber(null) yields
   * "the salon" — so the sentence stays grammatical rather than printing "call ." to a customer.
   */
  const [salonPublicPhone, setSalonPublicPhone] = useState<string | null>(null);

  const [staffMembers, setStaffMembers] = useState<StaffMember[]>([]);

  // Customer State
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [existingCustomer, setExistingCustomer] = useState<Customer | null>(null);
  const [searchResults, setSearchResults] = useState<Customer[]>([]);
  const noMatchPrefixRef = useRef<string | null>(null);

  // Gender State — preset based on salon type
  const salonType = workspace?.salonType ?? 'UNISEX';
  const defaultGender = salonType === 'MENS' ? 'MALE' : salonType === 'WOMENS' ? 'FEMALE' : '';
  const [gender, setGender] = useState<string>(defaultGender);

  // DOB State
  const [showDobModal, setShowDobModal] = useState(false);
  const [birthDay, setBirthDay] = useState<string>('');
  const [birthMonth, setBirthMonth] = useState<string>('');
  const [birthYear, setBirthYear] = useState<string>('');

  // Retention States (Callbacks, Tags, Notes)
  const [nextCallbackDate, setNextCallbackDate] = useState('');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [customTag, setCustomTag] = useState('');
  const [noteText, setNoteText] = useState('');
  const [noteCategory, setNoteCategory] = useState<NoteCategory>('GENERAL');
  const [callbackType, setCallbackType] = useState<'NONE' | '15_DAYS' | '45_DAYS' | 'CUSTOM_DAYS' | 'CUSTOM_DATE'>('NONE');
  const [customDays, setCustomDays] = useState<number>(30);

  /**
   * Retention (recall + tags) is not an apprentice's call — they bill, they don't own client
   * relationships. The RPC ignores their recall input server-side regardless; this hides the
   * controls so they aren't offered a decision that won't be saved.
   */
  const canSetRecall = workspace?.role !== 'APPRENTICE';

  /**
   * Which customer-search path this role takes.
   *
   * OWNER/MANAGER query the customers table directly (they hold the SELECT policy); everyone
   * else goes through search_walkin_customer, which returns no recall/tags. selectCustomer()
   * needs to know which, since the RPC path has to recover those fields separately.
   */
  const isAdminRole = workspace?.role === 'OWNER' || workspace?.role === 'MANAGER';

  /**
   * Apprentice daily bill cap — the client half.
   *
   * Deliberately a courtesy check, not a control: it reads a localStorage tally, so devtools or
   * a cleared cache defeats it. Its only job is to say "you're at your limit" before the
   * apprentice types out a whole bill, instead of letting them find out at CHARGE. The limit
   * that actually holds is the BEFORE INSERT trigger from migration 018, and this returns the
   * same number so the two can't disagree in the UI.
   */
  const apprenticeBillsToday = workspace?.role === 'APPRENTICE' && user?.id
    ? readApprenticeBillCount(user.id, todayString())
    : 0;
  const apprenticeAtLimit =
    workspace?.role === 'APPRENTICE' && apprenticeBillsToday >= APPRENTICE_DAILY_INVOICE_LIMIT;

  /**
   * Whether the stylist actually opened the retention modal this session.
   *
   * Load-bearing, not bookkeeping: recall/tags are sent to the RPC only when true. Sending
   * them unconditionally is what made the old code destructive — staff never load a returning
   * customer's stored recall/tags, so writing their blank local state back erased both on
   * every repeat checkout.
   */
  const [retentionTouched, setRetentionTouched] = useState(false);

  /**
   * Whether this customer arrived with a recall date already set.
   *
   * Distinguishes "cleared it deliberately" from "never had one", which is the difference
   * between asking the RPC to clear and asking it to leave things alone.
   */
  const [hadStoredRecall, setHadStoredRecall] = useState(false);

  /**
   * Who was just billed, captured at checkout so the success screen can offer to rebook them.
   *
   * Held apart from `existingCustomer` because the billing-first flow only learns the customer
   * id during the charge itself. Null when the walk-in had no phone number — then there is
   * nobody to rebook and nowhere to send a confirmation.
   */
  const [billedCustomer, setBilledCustomer] =
    useState<{ id: string; phone: string; name: string | null } | null>(null);

  /** Opens the rebooking sheet over the success screen. */
  const [showRebookSheet, setShowRebookSheet] = useState(false);

  // Modal Toggles & Calculations
  const [showRetentionModal, setShowRetentionModal] = useState(false);
  const [showHistoryModal, setShowHistoryModal] = useState(false);

  const calculateCallbackDate = (type: 'NONE' | '15_DAYS' | '45_DAYS' | 'CUSTOM_DAYS' | 'CUSTOM_DATE', daysVal?: number) => {
    if (type === 'NONE') return '';
    if (type === '15_DAYS') return todayPlus(15);
    if (type === '45_DAYS') return todayPlus(45);
    if (type === 'CUSTOM_DAYS') return todayPlus(daysVal || 0);
    return nextCallbackDate; // for CUSTOM_DATE, keep current value
  };

  const handleCallbackTypeChange = (type: 'NONE' | '15_DAYS' | '45_DAYS' | 'CUSTOM_DAYS' | 'CUSTOM_DATE', daysVal?: number) => {
    setCallbackType(type);
    const date = calculateCallbackDate(type, daysVal);
    setNextCallbackDate(date);
  };

  // Notes History
  const [pastNotes, setPastNotes] = useState<PastNote[]>([]);
  const [loadingPastNotes, setLoadingPastNotes] = useState(false);

  // Services State
  const [selectedServices, setSelectedServices] = useState<SelectedService[]>([]);
  const [showCustomService, setShowCustomService] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customPrice, setCustomPrice] = useState('');
  const [discount, setDiscount] = useState('');

  // Payment State
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'UPI' | 'CARD' | 'WALLET'>('UPI');

  // Split payment: off by default (single method, existing behavior unchanged).
  // When on, splitPayments replaces paymentMethod as the source of truth for charging.
  const [isSplitPayment, setIsSplitPayment] = useState(false);
  const [splitPayments, setSplitPayments] = useState<SplitPaymentRow[]>([]);

  // Active Offers State
  interface ActiveOffer {
    id: string;
    title: string;
    discount_type: 'PERCENTAGE' | 'FLAT';
    discount_value: number;
    applies_to_all_services: boolean;
    applies_to_all_customers: boolean;
    target_customer_ids: string[];
    offer_services?: { catalog_item_id: string }[];
  }
  const [activeOffers, setActiveOffers] = useState<ActiveOffer[]>([]);
  const [appliedOffer, setAppliedOffer] = useState<ActiveOffer | null>(null);
  const [removedOfferId, setRemovedOfferId] = useState<string | null>(null);

  useEffect(() => {
    async function fetchActiveOffers() {
      if (!workspace?.orgId) return;
      const today = todayString();
      const { data, error } = await supabase
        .from('active_campaigns')
        .select(`
          id, applies_to_all_customers, target_customer_ids,
          campaign_offers ( id, title, discount_type, discount_value, applies_to_all_services, offer_services(catalog_item_id) )
        `)
        .eq('org_id', workspace.orgId)
        .eq('is_active', true)
        .lte('start_date', today)
        .gte('end_date', today);

      if (!error && data) {
        let offers: ActiveOffer[] = [];
        data.forEach((camp: any) => {
          if (camp.campaign_offers) {
            camp.campaign_offers.forEach((co: any) => {
              offers.push({
                ...co,
                applies_to_all_customers: camp.applies_to_all_customers,
                target_customer_ids: camp.target_customer_ids
              });
            });
          }
        });
        setActiveOffers(offers);
      }
    }
    fetchActiveOffers();
  }, [workspace?.orgId]);

  // Submission / Success Notification
  // Tracks which specific action is in flight, so two buttons on the same screen
  // (e.g. Generate Draft / Add Services) don't both show a spinner when only one was clicked.
  const [savingAction, setSavingAction] = useState<'draft' | 'addServices' | 'proceed' | 'charge' | null>(null);
  const isSaving = savingAction !== null;
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const [draftGenerated, setDraftGenerated] = useState(false);

  // Voice-to-Invoice State
  const [isListening, setIsListening] = useState(false);
  const [voiceText, setVoiceText] = useState('');
  const [isProcessingVoice, setIsProcessingVoice] = useState(false);
  const [speechLang, setSpeechLang] = useState('en-IN');
  const recognitionRef = useRef<any>(null);

  // Load Catalog items and Staff members
  useEffect(() => {
    async function fetchCatalog() {
      if (!workspace?.orgId) {
        setLoadingCatalog(false);
        return;
      }
      let query = supabase
        .from('catalog_items')
        .select('id, name, default_price')
        .eq('org_id', workspace.orgId)
        .eq('is_active', true)
        .eq('type', 'SERVICE')
        .order('name');

      if (workspace.branchId) {
        query = query.or(`branch_id.eq.${workspace.branchId},branch_id.is.null`);
      }

      const { data } = await query;

      if (data) setCatalog(data);
      setLoadingCatalog(false);
    }
    async function fetchStaff() {
      if (!workspace?.orgId) return;
      const { data } = await supabase
        .from('memberships')
        .select('user_id, users(full_name)')
        .eq('org_id', workspace.orgId)
        .eq('is_active', true);

      if (data) {
        setStaffMembers((data as unknown as { user_id: string; users: { full_name: string | null } | null }[]).map(m => ({
          id: m.user_id,
          name: m.users?.full_name || 'Unknown'
        })));
      }
    }
    fetchCatalog();
    fetchStaff();
  }, [workspace?.orgId]);

  useEffect(() => {
    const branchId = workspace?.branchId;
    if (!branchId) return;
    let cancelled = false;
    fetchBranchPublicPhone(branchId)
      .then(p => { if (!cancelled) setSalonPublicPhone(p); })
      .catch(() => { /* non-fatal: the receipt falls back to "the salon" */ });
    return () => { cancelled = true; };
  }, [workspace?.branchId]);

  // Load draft if draftId query parameter is provided
  useEffect(() => {
    async function loadDraft() {
      if (!draftId || !workspace?.orgId) return;
      setLoadingDraft(true);
      setError('');
      try {
        const { data: invoice, error: invoiceErr } = await supabase
          .from('invoices')
          .select(`
            id, customer_id, subtotal_amount, discount_amount, total_amount,
            customers ( id, phone_number, full_name, gender, birth_day, birth_month, birth_year, next_callback_date, tags )
          `)
          .eq('id', draftId)
          .single();

        if (invoiceErr) throw invoiceErr;
        if (invoice) {
          setActiveInvoiceId(invoice.id);
          // Pre-fill customer details
          if (invoice.customers) {
            const cust = invoice.customers as unknown as Customer;
            setExistingCustomer(cust);
            setPhone(cust.phone_number);
            setName(cust.full_name || '');
            if (cust.gender) setGender(cust.gender);
            if (cust.birth_day) setBirthDay(cust.birth_day.toString());
            if (cust.birth_month) setBirthMonth(cust.birth_month.toString());
            if (cust.birth_year) setBirthYear(cust.birth_year.toString());
            if (cust.next_callback_date) {
              setNextCallbackDate(cust.next_callback_date);
              setCallbackType('CUSTOM_DATE');
              // Without this, choosing "No Recall" on a resumed draft would compute
              // clearRecall=false and the RPC would keep the stored date — a silent no-op.
              setHadStoredRecall(true);
            } else {
              setCallbackType('NONE');
              setHadStoredRecall(false);
            }
            if (cust.tags) setSelectedTags(cust.tags);
          }
          setDiscount(invoice.discount_amount ? Number(invoice.discount_amount).toString() : '');

          // Fetch any line items currently saved for the draft
          const { data: items } = await supabase
            .from('invoice_line_items')
            .select('*')
            .eq('invoice_id', draftId);

          if (items && items.length > 0) {
            setSelectedServices(items.map(item => ({
              id: item.id,
              name: item.item_name,
              price: Number(item.unit_price),
              isCustom: !item.catalog_item_id,
              catalogItemId: item.catalog_item_id,
              staffId: item.staff_user_id || ''
            })));
          }

          // Resumed drafts start directly on the service selection stage
          setStep('services');
        }
      } catch (err) {
        console.error('Failed to load draft:', err);
        setError('Failed to load draft invoice. ' + ((err as Error).message || ''));
      } finally {
        setLoadingDraft(false);
      }
    }
    loadDraft();
  }, [draftId, workspace?.orgId]);

  // Customer search logic
  useEffect(() => {
    let isMounted = true;
    const cleanPhone = phone.replace(/\D/g, '').slice(0, 10);

    const searchCustomer = async () => {
      if (cleanPhone.length < 3 || existingCustomer) {
        if (isMounted) { setSearchResults([]); setIsSearching(false); }
        return;
      }

      if (noMatchPrefixRef.current && cleanPhone.startsWith(noMatchPrefixRef.current)) {
        if (isMounted) { setSearchResults([]); setIsSearching(false); }
        return;
      }
      if (noMatchPrefixRef.current && !cleanPhone.startsWith(noMatchPrefixRef.current)) {
        noMatchPrefixRef.current = null;
      }

      if (isMounted) setIsSearching(true);

      try {
        let results: Customer[] = [];

        if (isAdminRole) {
          const { data, error: tableErr } = await supabase
            .from('customers')
            .select('id, phone_number, full_name, gender, birth_day, birth_month, birth_year, next_callback_date, tags')
            .eq('org_id', workspace?.orgId)
            .like('phone_number', `${cleanPhone}%`)
            .limit(5);

          if (tableErr) throw tableErr;
          results = (data as unknown as Customer[]) ?? [];
        } else {
          // If staff search, search_walkin_customer RPC is called.
          // Since the RPC does not return tags & next_callback_date, when we select the customer we will query them directly.
          const { data, error: rpcErr } = await supabase.rpc('search_walkin_customer', {
            p_search_term: cleanPhone,
          });

          if (rpcErr) throw rpcErr;
          results = ((data ?? []) as unknown as {
            customer_id: string;
            phone_number: string;
            full_name: string | null;
            birth_day: number | null;
            birth_month: number | null;
          }[]).map((r) => ({
            id: r.customer_id,
            phone_number: r.phone_number,
            full_name: r.full_name,
            gender: null,
            birth_day: r.birth_day,
            birth_month: r.birth_month,
            birth_year: null,
            next_callback_date: null,
            tags: [],
          }));
        }

        if (!isMounted) return;

        if (results.length > 0) {
          setSearchResults(results);
          noMatchPrefixRef.current = null;
        } else {
          setSearchResults([]);
          noMatchPrefixRef.current = cleanPhone;
        }
      } catch (err) {
        console.error('Customer search failed:', err);
        if (isMounted) setSearchResults([]);
      } finally {
        if (isMounted) setIsSearching(false);
      }
    };

    const timeoutId = setTimeout(searchCustomer, 200);
    return () => {
      isMounted = false;
      clearTimeout(timeoutId);
    };
    // isAdminRole is derived from workspace.role, so it adds no new trigger — it's listed
    // because the effect reads it now that it's hoisted to component scope.
  }, [phone, workspace?.orgId, workspace?.role, isAdminRole, existingCustomer]);

  const handlePhoneChange = (val: string) => {
    const cleanPhone = val.replace(/\D/g, '').slice(0, 10);
    setPhone(cleanPhone);
    if (existingCustomer && cleanPhone !== existingCustomer.phone_number) {
      setExistingCustomer(null);
      setNextCallbackDate('');
      setCallbackType('NONE');
      setSelectedTags([]);
      setNoteText('');
      setPastNotes([]);
      setShowHistoryModal(false);
      setShowRetentionModal(false);
      // Typing a different number means this is a different person. Both flags must reset, or
      // the previous customer's "I edited this" / "they had a recall" would carry over and be
      // applied to whoever is typed next.
      setRetentionTouched(false);
      setHadStoredRecall(false);
    }
  };

  const processVoiceText = async (text: string) => {
    if (!text.trim() || !workspace?.orgId) return;
    setIsProcessingVoice(true);
    setError('');

    try {
      const geminiKey = import.meta.env.VITE_GEMINI_API_KEY;
      const groqKey = import.meta.env.VITE_GROQ_API_KEY;

      if (!geminiKey && !groqKey) {
        throw new Error('API Keys are missing. Please add VITE_GEMINI_API_KEY and/or VITE_GROQ_API_KEY to your .env.local file.');
      }

      const catalogContext = catalog.map(c => c.name).join(', ');
      const staffContext = staffMembers.map(s => s.name).join(', ');

      const prompt = `
        You are a smart salon assistant. Analyze the user's spoken text and extract the walk-in details.
        The text was transcribed by voice recognition, so it may contain phonetic misspellings (e.g., "head cut" instead of "haircut", or "a meet" instead of "Amit"). 
        The input may be in English, Hindi, Marathi, or a mix (Hinglish/Marathi-English). You are fluent in all of them. Translate and extract the details intelligently.
        
        Available Services: ${catalogContext || 'None'}
        Available Staff: ${staffContext || 'None'}

        Text: "${text}"

        Instructions:
        1. Extract the customer name. Also extract their mobile/phone number if mentioned. Convert words like "double nine" or "nine eight" into a continuous 10-digit number without any spaces, dashes, or country codes (e.g., "9876543210").
        2. Infer the customer's gender based on their name or explicit mention (MALE, FEMALE, or OTHER).
        3. Match the spoken services to the closest ones in the "Available Services" using phonetic similarity.
        4. Match the staff name to the closest one in "Available Staff" using phonetic similarity.
        5. Extract the payment method if mentioned (CASH, UPI, CARD, WALLET). 'online' or 'gpay' or 'paytm' means UPI. 'card' means CARD.
        6. Extract payment amount if mentioned.

        IMPORTANT: Your output MUST be a valid JSON object matching this exact structure, with no markdown formatting or other text:
        {
          "customer_name": string | null,
          "customer_gender": "MALE" | "FEMALE" | "OTHER" | null,
          "customer_phone": string | null,
          "services_detected": string[] | null,
          "staff_name": string | null,
          "payment_method": "CASH" | "UPI" | "CARD" | "WALLET" | null,
          "payment_amount": number | null
        }
      `;

      let data: any = null;

      if (geminiKey) {
        try {
          const ai = new GoogleGenAI({ apiKey: geminiKey });
          const response = await ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: prompt,
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  customer_name: { type: Type.STRING, nullable: true },
                  customer_gender: { type: Type.STRING, enum: ['MALE', 'FEMALE', 'OTHER'], nullable: true },
                  customer_phone: { type: Type.STRING, nullable: true },
                  services_detected: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                    nullable: true
                  },
                  staff_name: { type: Type.STRING, nullable: true },
                  payment_method: { type: Type.STRING, enum: ['CASH', 'UPI', 'CARD', 'WALLET'], nullable: true },
                  payment_amount: { type: Type.NUMBER, nullable: true }
                }
              }
            }
          });

          if (response.text) {
            data = JSON.parse(response.text);
          }
        } catch (geminiErr: any) {
          console.warn('Gemini request failed, falling back to Groq:', geminiErr);
          if (!groqKey) {
            throw new Error('Gemini failed and Groq API key is missing for fallback.');
          }
        }
      }

      if (!data && groqKey) {
        try {
          const groqResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${groqKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model: 'llama-3.3-70b-versatile',
              messages: [
                { role: 'system', content: 'You must output strictly in JSON format. Do not include markdown tags like ```json.' },
                { role: 'user', content: prompt }
              ],
              response_format: { type: "json_object" }
            })
          });

          if (!groqResponse.ok) {
            const errText = await groqResponse.text();
            throw new Error(`Groq API error: ${errText}`);
          }

          const groqData = await groqResponse.json();
          data = JSON.parse(groqData.choices[0].message.content);
        } catch (groqErr: any) {
          console.error('Groq fallback failed:', groqErr);
          throw new Error('Both Gemini and Groq fallback failed to process voice input.');
        }
      }

      if (data) {

        if (data.customer_phone) {
          handlePhoneChange(data.customer_phone);
        }
        if (data.customer_name) {
          setName(data.customer_name);
        }
        if (data.customer_gender) {
          setGender(data.customer_gender);
        }

        let matchedStaffId = user?.id || '';
        if (data.staff_name) {
          const matchedStaff = staffMembers.find(s => s.name.toLowerCase().includes(data.staff_name!.toLowerCase()));
          if (matchedStaff) {
            matchedStaffId = matchedStaff.id;
          }
        }

        if (data.services_detected && data.services_detected.length > 0) {
          data.services_detected.forEach((serviceName: string) => {
            const matchedCatalogItem = catalog.find(c => c.name.toLowerCase() === serviceName.toLowerCase() || c.name.toLowerCase().includes(serviceName.toLowerCase()));

            if (matchedCatalogItem) {
              setSelectedServices(prev => [
                ...prev,
                {
                  id: crypto.randomUUID(),
                  name: matchedCatalogItem.name,
                  price: matchedCatalogItem.default_price,
                  isCustom: false,
                  catalogItemId: matchedCatalogItem.id,
                  staffId: matchedStaffId
                }
              ]);
            } else {
              setSelectedServices(prev => [
                ...prev,
                {
                  id: crypto.randomUUID(),
                  name: serviceName,
                  price: 0,
                  isCustom: true,
                  catalogItemId: null,
                  staffId: matchedStaffId
                }
              ]);
            }
          });
        }

        if (data.payment_method) {
          setPaymentMethod(data.payment_method);
        }

        setVoiceText('');
      }

    } catch (err) {
      console.error('Voice processing error:', err);
      setError((err as Error).message || 'Failed to process voice input.');
    } finally {
      setIsProcessingVoice(false);
    }
  };

  const toggleListening = () => {
    if (isListening) {
      if (recognitionRef.current) {
        recognitionRef.current.stop();
      }
      setIsListening(false);
    } else {
      const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (!SpeechRecognition) {
        setError("Your browser does not support voice recognition. Try Google Chrome.");
        return;
      }

      const recognition = new SpeechRecognition();
      recognition.continuous = true;
      recognition.interimResults = true; // Use interim results for speed
      recognition.lang = speechLang; // Dynamic language selection

      const transcriptRef = { current: '' };

      recognition.onstart = () => {
        setIsListening(true);
        setError('');
        setVoiceText('');
      };

      recognition.onresult = (event: any) => {
        let interimTranscript = '';
        let finalTrans = '';
        for (let i = 0; i < event.results.length; ++i) {
          if (event.results[i].isFinal) {
            finalTrans += event.results[i][0].transcript;
          } else {
            interimTranscript += event.results[i][0].transcript;
          }
        }
        transcriptRef.current = finalTrans + interimTranscript;
        setVoiceText(transcriptRef.current);
      };

      recognition.onerror = (event: any) => {
        console.error("Speech recognition error:", event.error);
        setIsListening(false);
        if (event.error !== 'no-speech') {
          setError('Voice error: ' + event.error);
        }
      };

      recognition.onend = () => {
        setIsListening(false);
        if (transcriptRef.current.trim()) {
          processVoiceText(transcriptRef.current);
        }
      };

      recognitionRef.current = recognition;
      recognition.start();
    }
  };

  // Helper to check if a callback date is in the past
  const isCallbackInvalidated = (dateStr: string) => {
    if (!dateStr) return false;
    const todayStr = todayString();
    return dateStr < todayStr;
  };

  // Fetch past notes for a customer on demand
  const fetchPastNotes = async (customerId: string) => {
    if (!customerId) return;
    setLoadingPastNotes(true);
    try {
      const { data, error: err } = await supabase
        .from('customer_notes')
        .select(`
          id, category, content, created_at,
          users ( full_name )
        `)
        .eq('customer_id', customerId)
        .order('created_at', { ascending: false });

      if (err) throw err;
      setPastNotes((data ?? []) as unknown as PastNote[]);
    } catch (err) {
      console.error('Failed to load past notes:', err);
      setError('Could not load past notes history.');
    } finally {
      setLoadingPastNotes(false);
    }
  };

  const selectCustomer = async (customer: Customer) => {
    setPhone(customer.phone_number);
    setExistingCustomer(customer);
    setName(customer.full_name || '');
    if (customer.gender && customer.gender !== 'UNKNOWN') setGender(customer.gender);
    if (customer.birth_day) setBirthDay(customer.birth_day.toString());
    if (customer.birth_month) setBirthMonth(customer.birth_month.toString());
    if (customer.birth_year) setBirthYear(customer.birth_year.toString());

    // Set callback date & tags if they exist (Managers/Owners get them directly from table query)
    if (customer.next_callback_date) {
      setNextCallbackDate(customer.next_callback_date);
      setCallbackType('CUSTOM_DATE');
      setHadStoredRecall(true);
    } else {
      setNextCallbackDate('');
      setCallbackType('NONE');
      setHadStoredRecall(false);
    }
    if (customer.tags) setSelectedTags(customer.tags);
    else setSelectedTags([]);
    setRetentionTouched(false);

    // Recover recall/tags for roles whose search path can't return them.
    //
    // The previous guard was `!customer.tags || customer.next_callback_date === undefined`,
    // which could NEVER be true: the staff RPC mapping sets `tags: []` (truthy) and
    // `next_callback_date: null` (not undefined). So this never ran for staff, their
    // recall/tags never loaded — and the blank state was written back at checkout, erasing
    // both. It also used a direct SELECT on customers, which staff aren't granted anyway, so
    // fixing only the condition would have swapped a silent skip for a silent 42501.
    //
    // Both halves are fixed: keyed on the search path taken, and reading through
    // get_walkin_customer_retention() (migration 018), which staff can actually call.
    if (customer.id && !isAdminRole) {
      const retention = await fetchCustomerRetention(customer.id);
      if (retention) {
        setSelectedTags(retention.tags);
        if (retention.recallDate) {
          setNextCallbackDate(retention.recallDate);
          setCallbackType('CUSTOM_DATE');
          setHadStoredRecall(true);
        }
      }
    }

    setNoteText('');
    setNoteCategory('GENERAL');
    setPastNotes([]);
    setShowHistoryModal(false);
    setSearchResults([]);
  };

  const handleToggleTag = (tag: string) => {
    setSelectedTags(prev =>
      prev.includes(tag) ? prev.filter(t => t !== tag) : [...prev, tag]
    );
  };

  const handleRemoveTag = (tagToRemove: string) => {
    setSelectedTags(prev => prev.filter(t => t !== tagToRemove));
  };

  const subtotalAmount = selectedServices.reduce((sum, s) => sum + s.price, 0);

  useEffect(() => {
    if (activeOffers.length > 0 && selectedServices.length > 0) {
      let bestOffer: ActiveOffer | null = null;
      let maxDiscount = 0;

      activeOffers.forEach(offer => {
        if (offer.id === removedOfferId) return;

        const isEligible = offer.applies_to_all_customers !== false ||
          (offer.target_customer_ids && existingCustomer?.id && offer.target_customer_ids.includes(existingCustomer.id));

        if (!isEligible) return;

        let eligibleSubtotal = 0;
        let isEligibleService = false;

        if (offer.applies_to_all_services) {
          eligibleSubtotal = subtotalAmount;
          isEligibleService = true;
        } else if (offer.offer_services && offer.offer_services.length > 0) {
          const validCatalogItemIds = offer.offer_services.map(os => os.catalog_item_id);
          selectedServices.forEach(s => {
            if (s.catalogItemId && validCatalogItemIds.includes(s.catalogItemId)) {
              eligibleSubtotal += s.price;
              isEligibleService = true;
            }
          });
        }

        if (isEligibleService) {
          let currentDiscount = 0;
          if (offer.discount_type === 'PERCENTAGE') {
            currentDiscount = eligibleSubtotal * (offer.discount_value / 100);
          } else {
            // Flat discount: cap it at the subtotal so we don't have negative totals
            currentDiscount = offer.discount_value;
          }

          if (currentDiscount > maxDiscount) {
            maxDiscount = currentDiscount;
            bestOffer = offer;
          }
        }
      });
      setAppliedOffer(bestOffer);
    } else {
      setAppliedOffer(null);
    }
  }, [activeOffers, selectedServices, subtotalAmount, removedOfferId, existingCustomer]);

  const autoDiscountAmount = appliedOffer
    ? (() => {
      let eligibleSubtotal = 0;
      if (appliedOffer.applies_to_all_services) {
        eligibleSubtotal = subtotalAmount;
      } else if (appliedOffer.offer_services) {
        const validIds = appliedOffer.offer_services.map(os => os.catalog_item_id);
        selectedServices.forEach(s => {
          if (s.catalogItemId && validIds.includes(s.catalogItemId)) {
            eligibleSubtotal += s.price;
          }
        });
      }

      if (appliedOffer.discount_type === 'PERCENTAGE') {
        return eligibleSubtotal * (appliedOffer.discount_value / 100);
      }
      return appliedOffer.discount_value;
    })()
    : 0;

  const manualDiscountAmount = parseFloat(discount) || 0;
  const discountAmount = Math.max(autoDiscountAmount, manualDiscountAmount);
  const totalAmount = Math.max(0, subtotalAmount - discountAmount);

  // ─── Split Payment helpers ──────────────────────────────────────────
  const splitPaymentsTotal = Math.round(splitPayments.reduce((s, p) => s + p.amount, 0) * 100) / 100;
  const splitPaymentBalanced = Math.abs(splitPaymentsTotal - Math.round(totalAmount * 100) / 100) < 0.01;
  const splitPaymentDelta = splitPaymentsTotal - totalAmount;

  function handleToggleSplitPayment() {
    setIsSplitPayment(prev => {
      const next = !prev;
      if (next && splitPayments.length === 0) {
        // Seed with the currently-selected single method so switching to split
        // starts from a balanced state instead of an empty, unbalanced list.
        setSplitPayments([{ key: nextSplitPaymentKey(), method: paymentMethod, amount: totalAmount }]);
      }
      return next;
    });
  }

  function handleAddSplitPayment() {
    const allMethods: PaymentMethod[] = hasWalletModule ? ['UPI', 'CASH', 'CARD', 'WALLET'] : ['UPI', 'CASH', 'CARD'];
    const usedMethods = splitPayments.map(p => p.method);
    const available = allMethods.find(m => !usedMethods.includes(m)) ?? 'CASH';
    setSplitPayments(prev => [...prev, { key: nextSplitPaymentKey(), method: available, amount: 0 }]);
  }

  function handleUpdateSplitPayment(key: string, patch: Partial<Pick<SplitPaymentRow, 'method' | 'amount'>>) {
    setSplitPayments(prev => prev.map(p => p.key === key ? { ...p, ...patch } : p));
  }

  function handleRemoveSplitPayment(key: string) {
    setSplitPayments(prev => prev.filter(p => p.key !== key));
  }

  // One row for a single method (existing default), or one row per split-payment
  // entry — either way, sum(amount) always equals totalAmount by the time this is
  // called, since the charge buttons are disabled while a split is unbalanced.
  /**
   * Send the T5 receipt (`hivance_receipt_v1`).
   *
   * ONE function for both checkout paths. These were two copies of the same payload — the design
   * doc flags them explicitly as "duplicated, must not drift" — and they had already drifted from
   * the approved template: the old order was [customerName, salonName, services, total], which is
   * a different shape entirely and would have printed the customer's name where the salon belongs,
   * with no bill line, no payment method, no date and no phone number to call.
   *
   * T5's eight variables, in order:
   *   {{1}} salon name   {{2}} customer first name   {{3}} services   {{4}} billLine
   *   {{5}} total        {{6}} payment method        {{7}} bill date  {{8}} salon phone
   *
   * The total carries no rupee symbol: the template supplies it, so including one here would
   * render it twice.
   *
   * `invoiceId` lets the bridge resolve this bill's public_token for the `View bill` button
   * (migration 015) — read from the database, never sent as a URL, so a caller cannot aim a
   * salon's button at someone else's bill.
   *
   * Fire-and-forget: a receipt that fails to send must never block the success screen.
   */
  const sendReceipt = (invoiceId: string, cleanPhone: string) => {
    const salonName = fmt.nonEmpty(workspace?.orgName, 'Your salon');
    const total = fmt.inr(totalAmount);

    bridgePost('send', {
      to: cleanPhone,
      invoiceId,
      // Fallback text, and what gets stored on the conversation thread.
      text: `Thank you for visiting ${salonName}. Your bill total is ₹${total}.`,
      templateVariables: [
        salonName,
        fmt.firstName(name),
        fmt.serviceSummary(selectedServices.map(s => s.name)),
        fmt.billLine(subtotalAmount, discountAmount),
        total,
        fmt.paymentLabel(buildPaymentRows(invoiceId).map(r => ({ method: r.payment_method }))),
        fmt.mediumDate(todayString()),
        fmt.contactNumber(salonPublicPhone),
      ],
      messageType: 'billing',
    }).catch(e => console.error('Failed to send receipt via WhatsApp', e));
  };

  function buildPaymentRows(invoiceId: string) {
    if (isSplitPayment) {
      return splitPayments
        .filter(p => p.amount > 0)
        .map(p => ({ invoice_id: invoiceId, payment_method: p.method, amount: p.amount }));
    }
    return [{ invoice_id: invoiceId, payment_method: paymentMethod, amount: totalAmount }];
  }

  // Shared between the Billing-First and Customer-First charge screens so the split
  // payment editor only exists in one place — the two screens previously duplicated
  // the single-method picker outright, which is exactly the pattern that caused the
  // isSaving spinner bug, so new payment UI goes through one function instead.
  const renderPaymentSection = () => {
    const allMethods: { id: PaymentMethod; label: string; icon: typeof Banknote }[] = [
      { id: 'UPI', label: 'UPI', icon: Banknote },
      { id: 'CASH', label: 'Cash', icon: Wallet },
      { id: 'CARD', label: 'Card', icon: CreditCard },
      ...(hasWalletModule ? [{ id: 'WALLET' as PaymentMethod, label: 'Wallet', icon: Wallet }] : [])
    ];

    if (!isSplitPayment) {
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            {allMethods.map(method => {
              const Icon = method.icon;
              const isActive = paymentMethod === method.id;
              return (
                <button
                  key={method.id}
                  onClick={() => setPaymentMethod(method.id)}
                  style={{
                    flex: 1, padding: '0.625rem', borderRadius: 'var(--radius-full)',
                    border: `1.5px solid ${isActive ? 'var(--accent-primary)' : 'var(--border-color)'}`,
                    background: isActive ? 'var(--accent-primary)' : 'transparent',
                    color: isActive ? 'var(--accent-primary-fg)' : 'var(--text-secondary)',
                    fontSize: '0.8125rem', fontWeight: 600, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.375rem',
                    transition: 'all 0.2s', boxShadow: isActive ? 'var(--shadow-glow)' : 'none'
                  }}
                >
                  <Icon size={14} /> {method.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={handleToggleSplitPayment}
            style={{
              alignSelf: 'flex-start', display: 'flex', alignItems: 'center', gap: '0.3rem',
              background: 'none', border: 'none', padding: 0, cursor: 'pointer',
              fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-tertiary)'
            }}
          >
            <Split size={12} /> Split payment
          </button>
        </div>
      );
    }

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
        <div className="iem-items" style={{ gap: '0.5rem' }}>
          {splitPayments.map(p => (
            <div key={p.key} className="iem-payment-row-edit">
              <select
                className="iem-input iem-select"
                value={p.method}
                onChange={e => handleUpdateSplitPayment(p.key, { method: e.target.value as PaymentMethod })}
                style={{ flex: 1 }}
              >
                {allMethods.map(m => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
              <input
                type="text" inputMode="decimal"
                className="iem-input"
                value={p.amount}
                onChange={e => handleUpdateSplitPayment(p.key, { amount: Number(e.target.value) || 0 })}
                onWheel={e => (e.target as HTMLInputElement).blur()}
                style={{ flex: 1 }}
                placeholder="Amount (₹)"
              />
              <button
                className="iem-remove-btn"
                type="button"
                onClick={() => handleRemoveSplitPayment(p.key)}
                disabled={splitPayments.length <= 1}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>

        {!splitPaymentBalanced && splitPayments.length > 0 && (
          <div className={`iem-payment-mismatch ${splitPaymentDelta > 0 ? 'iem-payment-mismatch-over' : 'iem-payment-mismatch-short'}`}>
            {splitPaymentDelta > 0
              ? `₹${splitPaymentDelta.toFixed(2)} over — payments must equal ₹${totalAmount.toFixed(2)}`
              : `₹${Math.abs(splitPaymentDelta).toFixed(2)} short — payments must equal ₹${totalAmount.toFixed(2)}`}
          </div>
        )}

        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          {splitPayments.length < allMethods.length && (
            <button className="iem-add-btn" type="button" onClick={handleAddSplitPayment} style={{ flex: 1 }}>
              <Plus size={14} /> Add method
            </button>
          )}
          <button
            type="button"
            onClick={handleToggleSplitPayment}
            style={{
              flexShrink: 0, display: 'flex', alignItems: 'center', gap: '0.3rem',
              background: 'none', border: 'none', padding: '0.625rem 0.25rem', cursor: 'pointer',
              fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-tertiary)'
            }}
          >
            Use one method
          </button>
        </div>
      </div>
    );
  };

  const handleAddCatalogItem = (item: CatalogItem) => {
    setSelectedServices(prev => [
      ...prev,
      {
        id: crypto.randomUUID(),
        name: item.name,
        price: item.default_price,
        isCustom: false,
        catalogItemId: item.id,
        staffId: user?.id || ''
      }
    ]);
  };

  const handleAddCustom = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customName.trim() || !customPrice) return;

    setSelectedServices(prev => [
      ...prev,
      {
        id: crypto.randomUUID(),
        name: customName.trim(),
        price: parseFloat(customPrice),
        isCustom: true,
        catalogItemId: null,
        staffId: user?.id || ''
      }
    ]);
    setCustomName('');
    setCustomPrice('');
    setShowCustomService(false);
  };

  const handleUpdatePrice = (id: string, newPrice: string) => {
    const price = parseFloat(newPrice);
    if (isNaN(price)) return;
    setSelectedServices(prev => prev.map(s => s.id === id ? { ...s, price } : s));
  };

  const handleUpdateStaff = (id: string, newStaffId: string) => {
    setSelectedServices(prev => prev.map(s => s.id === id ? { ...s, staffId: newStaffId } : s));
  };

  const handleRemoveService = (id: string) => {
    setSelectedServices(prev => prev.filter(s => s.id !== id));
  };

  const handleRemoveOneCatalogItem = (catalogItemId: string) => {
    setSelectedServices(prev => {
      const idx = prev.findLastIndex(s => s.catalogItemId === catalogItemId);
      if (idx === -1) return prev;
      return prev.filter((_, i) => i !== idx);
    });
  };

  // Helper function to save customer details and any note to DB
  const saveCustomerRetentionData = async (customerId: string) => {
    // 1. If note is typed, save note
    if (noteText.trim()) {
      const { error: noteError } = await supabase
        .from('customer_notes')
        .insert({
          org_id: workspace!.orgId,
          branch_id: workspace!.branchId,
          customer_id: customerId,
          created_by_user_id: user!.id,
          category: noteCategory,
          content: noteText.trim()
        });

      if (noteError) throw new Error('Failed to save customer notes: ' + noteError.message);
    }
  };

  // Shared upsert used by every checkout flow (draft / proceed-to-services / billing-first).
  // Centralizing this avoids the copy-paste drift that caused past bugs in this file.
  //
  // Goes through upsert_walkin_customer() (migration 018) rather than a direct .upsert().
  // The direct version compiled to INSERT ... ON CONFLICT DO UPDATE for any returning
  // customer, and customers.UPDATE is OWNER/MANAGER-only — so STAFF and APPRENTICE got 42501
  // permission denied, which threw before the invoice INSERT and killed the entire bill. A
  // first-time walk-in worked (plain INSERT), which is why it presented as flaky.
  //
  // The RPC is also omitted-means-keep, which fixes a second bug class: the old call sent
  // every column unconditionally, so a blank form field NULLED stored data. Staff never load
  // a returning customer's recall/tags (the recovery guard below can never be true), so every
  // staff checkout silently erased both.
  const upsertCustomerAndNote = async (cleanPhone: string) => {
    const { customerId } = await upsertWalkInCustomer({
      phone: cleanPhone,
      name,
      gender,
      birthDay: parseInt(birthDay),
      birthMonth: parseInt(birthMonth),
      birthYear: parseInt(birthYear),
      // Only send retention data when this user owns it and the modal was actually used.
      // Sending `[]`/'' would ask the RPC to blank what's stored; omitting keeps it.
      tags: canSetRecall && retentionTouched ? selectedTags : undefined,
      recallDate: canSetRecall && retentionTouched ? (nextCallbackDate || undefined) : undefined,
      // A recall is removed only when the stylist explicitly chose "No Recall" on a customer
      // who had one — never as a side effect of an untouched form.
      clearRecall: canSetRecall && retentionTouched && !nextCallbackDate && hadStoredRecall,
    });

    await saveCustomerRetentionData(customerId);

    // Shaped like the row the old .select() returned, so callers (which set this straight
    // into existingCustomer) keep working unchanged.
    return {
      id: customerId,
      phone_number: cleanPhone,
      full_name: name.trim() || null,
      gender: gender || 'UNKNOWN',
      birth_day: birthDay || null,
      birth_month: birthMonth || null,
      birth_year: birthYear || null,
      next_callback_date: nextCallbackDate || null,
      tags: selectedTags,
    } as Customer;
  };

  // ─── CUSTOMER FIRST Flow: Step 1 Actions ───────────────────────

  const handleGenerateDraft = async () => {
    if (isSaving) return;
    const cleanPhone = phone.replace(/\D/g, '').slice(0, 10);
    if (cleanPhone.length !== 10) {
      setError('Please enter a valid 10-digit phone number.');
      return;
    }
    if (!workspace?.orgId || !workspace?.branchId || !user?.id) {
      setError('Missing workspace context.');
      return;
    }
    if (apprenticeAtLimit) {
      setError(`You've reached your daily limit of ${APPRENTICE_DAILY_INVOICE_LIMIT} bills. Ask a manager to open this ticket.`);
      return;
    }

    setSavingAction('draft');
    setError('');

    try {
      const customerData = await upsertCustomerAndNote(cleanPhone);

      const invoiceId = crypto.randomUUID();
      const { error: invoiceError } = await supabase.from('invoices').insert({
        id: invoiceId,
        org_id: workspace.orgId,
        branch_id: workspace.branchId,
        customer_id: customerData.id,
        subtotal_amount: 0,
        discount_amount: 0,
        total_amount: 0,
        status: 'DRAFT',
        created_by_user_id: user.id
      });
      if (invoiceError) throw new Error('Failed to create draft invoice.');

      // A draft is an invoice row, so it counts against the cap — that's what the server's
      // trigger counts too, and the two must agree or the UI will promise capacity the DB
      // then refuses.
      if (workspace.role === 'APPRENTICE') bumpApprenticeBillCount(user.id, todayString());

      if (!isMountedRef.current) return;
      setDraftGenerated(true);
      setTimeout(() => navigate('/'), 1500);

    } catch (err) {
      if (isMountedRef.current) setError((err as Error).message || 'An unexpected error occurred.');
    } finally {
      if (isMountedRef.current) setSavingAction(null);
    }
  };

  const handleProceedToServices = async () => {
    if (isSaving) return;
    const cleanPhone = phone.replace(/\D/g, '').slice(0, 10);
    if (cleanPhone.length !== 10) {
      setError('Please enter a valid 10-digit phone number.');
      return;
    }
    if (!workspace?.orgId || !workspace?.branchId || !user?.id) {
      setError('Missing workspace context.');
      return;
    }

    setSavingAction('addServices');
    setError('');

    try {
      const customerData = await upsertCustomerAndNote(cleanPhone);

      if (!isMountedRef.current) return;
      setExistingCustomer(customerData);
      setStep('services');
    } catch (err) {
      if (isMountedRef.current) setError((err as Error).message || 'An unexpected error occurred.');
    } finally {
      if (isMountedRef.current) setSavingAction(null);
    }
  };

  // ─── CUSTOMER FIRST Flow: Step 2 Save Services Action ─────────

  const handleSaveServices = async () => {
    if (isSaving) return;
    if (selectedServices.length === 0) {
      setError('Please select at least one service.');
      return;
    }
    if (!workspace?.orgId || !workspace?.branchId || !user?.id || !existingCustomer) {
      setError('Missing session or customer context.');
      return;
    }
    // Only guard when this would OPEN a new invoice. Resuming an existing draft
    // (activeInvoiceId set) is an UPDATE, so it neither hits the trigger nor spends quota.
    if (!activeInvoiceId && apprenticeAtLimit) {
      setError(`You've reached your daily limit of ${APPRENTICE_DAILY_INVOICE_LIMIT} bills. Ask a manager to take over this bill.`);
      return;
    }

    setSavingAction('proceed');
    setError('');

    try {
      let invoiceId = activeInvoiceId;

      if (invoiceId) {
        const { error: invoiceError } = await supabase
          .from('invoices')
          .update({
            subtotal_amount: subtotalAmount,
            discount_amount: discountAmount,
            total_amount: totalAmount
          })
          .eq('id', invoiceId);

        if (invoiceError) throw new Error('Failed to update draft invoice: ' + invoiceError.message);

        const { error: deleteError } = await supabase
          .from('invoice_line_items')
          .delete()
          .eq('invoice_id', invoiceId);

        if (deleteError) throw new Error('Failed to update line items: ' + deleteError.message);
      } else {
        invoiceId = crypto.randomUUID();
        const { error: invoiceError } = await supabase.from('invoices').insert({
          id: invoiceId,
          org_id: workspace.orgId,
          branch_id: workspace.branchId,
          customer_id: existingCustomer.id,
          subtotal_amount: subtotalAmount,
          discount_amount: discountAmount,
          total_amount: totalAmount,
          created_by_user_id: user.id,
          status: 'DRAFT',
          applied_campaign_offer_id: appliedOffer ? appliedOffer.id : null
        });

        if (invoiceError) throw new Error('Failed to create draft invoice: ' + invoiceError.message);
        if (workspace.role === 'APPRENTICE') bumpApprenticeBillCount(user.id, todayString());
        setActiveInvoiceId(invoiceId);
      }

      const lineItems = selectedServices.map(s => ({
        invoice_id: invoiceId!,
        catalog_item_id: s.catalogItemId,
        item_name: s.name,
        staff_user_id: s.staffId || user.id,
        unit_price: s.price,
        quantity: 1
      }));

      const { error: linesError } = await supabase.from('invoice_line_items').insert(lineItems);
      if (linesError) throw new Error('Failed to save line items: ' + linesError.message);

      if (!isMountedRef.current) return;
      setStep('charge');
    } catch (err) {
      if (isMountedRef.current) setError((err as Error).message || 'An unexpected error occurred.');
    } finally {
      if (isMountedRef.current) setSavingAction(null);
    }
  };

  // ─── CUSTOMER FIRST Flow: Step 3 Final Charge Action ──────────

  const handleFinalCharge = async () => {
    if (isSaving) return;
    if (!activeInvoiceId) {
      setError('No active invoice to charge.');
      return;
    }
    if (isSplitPayment && !splitPaymentBalanced) {
      setError('Split payments must add up to the total before charging.');
      return;
    }

    setSavingAction('charge');
    setError('');

    try {
      const { error: paymentError } = await supabase.from('invoice_payments').insert(buildPaymentRows(activeInvoiceId));
      if (paymentError) throw new Error('Failed to record payment: ' + paymentError.message);

      const { error: completeError } = await supabase
        .from('invoices')
        .update({ status: 'COMPLETED' })
        .eq('id', activeInvoiceId);

      if (completeError) throw new Error('Failed to complete invoice: ' + completeError.message);

      if (!isMountedRef.current) return;
      setSuccess(true);

      const cleanPhone = phone.replace(/\D/g, '').slice(0, 10);
      if (cleanPhone.length === 10) {
        sendReceipt(activeInvoiceId, cleanPhone);
      }

      // Offer to rebook rather than bouncing to the dashboard. See the success screen for why
      // the auto-navigate is conditional.
      const rebookable = canSetRecall && existingCustomer?.id && cleanPhone.length === 10;
      if (rebookable) {
        setBilledCustomer({ id: existingCustomer.id, phone: cleanPhone, name: name.trim() || null });
      } else {
        setTimeout(() => navigate('/'), 1500);
      }
    } catch (err) {
      if (isMountedRef.current) setError((err as Error).message || 'An unexpected error occurred.');
    } finally {
      if (isMountedRef.current) setSavingAction(null);
    }
  };

  // ─── BILLING FIRST Flow: Traditional Direct Checkout ───────────

  const handleSaveBillingFirst = async () => {
    if (isSaving) return;
    if (selectedServices.length === 0) {
      setError('Please select at least one service.');
      return;
    }
    if (!workspace?.orgId || !workspace?.branchId || !user?.id) {
      setError('Missing workspace context.');
      return;
    }
    if (isSplitPayment && !splitPaymentBalanced) {
      setError('Split payments must add up to the total before charging.');
      return;
    }
    if (apprenticeAtLimit) {
      setError(`You've reached your daily limit of ${APPRENTICE_DAILY_INVOICE_LIMIT} bills. Ask a manager to take over this bill.`);
      return;
    }

    setSavingAction('charge');
    setError('');

    try {
      let customerId = null;
      const cleanPhone = phone.replace(/\D/g, '').slice(0, 10);

      if (cleanPhone.length === 10) {
        const customerData = await upsertCustomerAndNote(cleanPhone);
        customerId = customerData.id;
      } else if (phone.length > 0) {
        throw new Error('Please enter a valid 10-digit phone number or leave it blank.');
      }

      const invoiceId = crypto.randomUUID();
      const { error: invoiceError } = await supabase.from('invoices').insert({
        id: invoiceId,
        org_id: workspace.orgId,
        branch_id: workspace.branchId,
        customer_id: customerId,
        subtotal_amount: subtotalAmount,
        discount_amount: discountAmount,
        total_amount: totalAmount,
        created_by_user_id: user.id,
        applied_campaign_offer_id: appliedOffer ? appliedOffer.id : null
      });
      if (invoiceError) throw new Error('Failed to create invoice.');

      // Count it only once the row is actually in. Bumping before the insert would let a
      // failed bill consume an apprentice's quota.
      if (workspace.role === 'APPRENTICE') bumpApprenticeBillCount(user.id, todayString());

      const lineItems = selectedServices.map(s => ({
        invoice_id: invoiceId,
        catalog_item_id: s.catalogItemId,
        item_name: s.name,
        staff_user_id: s.staffId || user.id,
        unit_price: s.price,
        quantity: 1
      }));
      const { error: linesError } = await supabase.from('invoice_line_items').insert(lineItems);
      if (linesError) throw new Error('Failed to save line items.');

      const { error: paymentError } = await supabase.from('invoice_payments').insert(buildPaymentRows(invoiceId));
      if (paymentError) throw new Error('Failed to record payment.');

      if (!isMountedRef.current) return;
      setSuccess(true);

      // Send automated WhatsApp Receipt if phone exists.
      // Fire-and-forget: must never block the success screen's navigation.
      if (cleanPhone.length === 10) {
        sendReceipt(invoiceId, cleanPhone);
      }

      // customerId comes from the upsert above — the billing-first flow doesn't have it until
      // now, which is why this is read here rather than from existingCustomer. It stays null for
      // a walk-in billed without a phone number, and there's nobody to rebook in that case.
      if (canSetRecall && customerId && cleanPhone.length === 10) {
        setBilledCustomer({ id: customerId, phone: cleanPhone, name: name.trim() || null });
      } else {
        setTimeout(() => navigate('/'), 1500);
      }

    } catch (err) {
      if (isMountedRef.current) setError((err as Error).message || 'An unexpected error occurred.');
    } finally {
      if (isMountedRef.current) setSavingAction(null);
    }
  };

  const hasDob = birthDay && birthMonth;

  /**
   * Single entry point for the retention modal.
   *
   * Opening it is what marks retention as edited — from here on, recall and tags are submitted
   * to the RPC. Every trigger goes through this so no call site can open the modal without
   * that flag being set, which is what stops a half-edited state from being written back.
   *
   * Apprentices still get the modal, because stylist notes are theirs to write (customer_notes
   * carries no role gate, and "client wanted a shorter fringe" is worth recording whoever
   * logs it). What they don't get is the recall and tag sections, so the touched flag stays
   * false for them and their checkout submits no retention data at all.
   */
  const openRetentionModal = () => {
    if (canSetRecall) setRetentionTouched(true);
    setShowRetentionModal(true);
  };

  // ─── CLIENT RETENTION SETTINGS MODAL ───────────────────────────
  const renderRetentionSettingsModal = () => {
    if (!showRetentionModal) return null;

    const formattedDatePreview = nextCallbackDate
      ? new Date(nextCallbackDate).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' })
      : '';

    return createPortal(
      <div className="modal-overlay animate-fade-in" onClick={e => { if (e.target === e.currentTarget) setShowRetentionModal(false); }} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
        <div className="modal-content animate-slide-up glass-panel" style={{ width: '90%', maxWidth: '480px', padding: '1.5rem', maxHeight: '90dvh', overflowY: 'auto', border: '1px solid var(--border-color)', display: 'flex', flexDirection: 'column', gap: '1.25rem', backgroundColor: 'var(--bg-primary)' }}>

          {/* Header */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.75rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--accent-secondary)' }}>
              <Tag size={20} />
              <h3 className="h3" style={{ margin: 0, fontWeight: 700 }}>{canSetRecall ? 'Recall & Stylist Notes' : 'Stylist Notes'}</h3>
            </div>
            <button className="modal-close" onClick={() => setShowRetentionModal(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--text-tertiary)' }}><X size={20} /></button>
          </div>

          {/* Section 1: Tags — retention, so not shown to apprentices */}
          {canSetRecall && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <label className="auth-label" style={{ display: 'flex', alignItems: 'center', gap: '4px', margin: 0, fontSize: '0.8125rem', color: 'var(--text-primary)' }}>
              <Tag size={13} style={{ color: 'var(--accent-secondary)' }} /> Client Tags
            </label>

            {/* Preset Tags */}
            <div style={{ display: 'flex', gap: '0.375rem', flexWrap: 'wrap' }}>
              {PRESET_TAGS.map(tag => {
                const isSelected = selectedTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => handleToggleTag(tag)}
                    style={{
                      padding: '0.375rem 0.75rem',
                      borderRadius: 'var(--radius-full)',
                      fontSize: '0.75rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                      border: `1.5px solid ${isSelected ? 'var(--accent-secondary)' : 'var(--border-color)'}`,
                      background: isSelected ? 'var(--accent-secondary-light)' : 'var(--bg-primary)',
                      color: isSelected ? 'var(--accent-secondary)' : 'var(--text-secondary)',
                      transition: 'all 0.15s'
                    }}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>

            {/* Custom Tag Form */}
            <div style={{ display: 'flex', gap: '0.375rem', marginTop: '0.25rem' }}>
              <input
                type="text"
                placeholder="Add custom tag (e.g. VIP, Blonde)"
                className="auth-input"
                value={customTag}
                onChange={e => setCustomTag(e.target.value)}
                style={{ fontSize: '0.75rem', padding: '0.5rem 0.75rem', flex: 1 }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    const tag = customTag.trim();
                    if (tag && !selectedTags.includes(tag)) {
                      setSelectedTags(prev => [...prev, tag]);
                    }
                    setCustomTag('');
                  }
                }}
              />
              <button
                type="button"
                onClick={() => {
                  const tag = customTag.trim();
                  if (tag && !selectedTags.includes(tag)) {
                    setSelectedTags(prev => [...prev, tag]);
                  }
                  setCustomTag('');
                }}
                className="btn btn-secondary btn-sm"
                style={{ padding: '0.5rem 0.75rem', borderRadius: 'var(--radius-md)' }}
              >
                Add
              </button>
            </div>

            {/* Selected tags list */}
            {selectedTags.length > 0 && (
              <div style={{ display: 'flex', gap: '0.25rem', flexWrap: 'wrap', marginTop: '0.25rem' }}>
                {selectedTags.map(tag => (
                  <span
                    key={tag}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '0.25rem 0.625rem',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-tertiary)',
                      border: '1px solid var(--border-color)',
                      fontSize: '0.75rem',
                      color: 'var(--text-primary)'
                    }}
                  >
                    {tag}
                    <button type="button" onClick={() => handleRemoveTag(tag)} style={{ border: 'none', background: 'transparent', color: 'var(--text-tertiary)', cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center' }}>
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
          )}

          {/* Section 2: Callback Scheduler — retention, so not shown to apprentices */}
          {canSetRecall && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <label className="auth-label" style={{ display: 'flex', alignItems: 'center', gap: '4px', margin: 0, fontSize: '0.8125rem', color: 'var(--text-primary)' }}>
              <Calendar size={13} style={{ color: 'var(--accent-secondary)' }} /> Recall Scheduling
            </label>

            <div className="recall-grid">
              <button
                type="button"
                className={`recall-btn ${callbackType === 'NONE' ? 'active' : ''}`}
                onClick={() => handleCallbackTypeChange('NONE')}
              >
                No Recall
              </button>
              <button
                type="button"
                className={`recall-btn ${callbackType === '15_DAYS' ? 'active' : ''}`}
                onClick={() => handleCallbackTypeChange('15_DAYS')}
              >
                15 Days
              </button>
              <button
                type="button"
                className={`recall-btn ${callbackType === '45_DAYS' ? 'active' : ''}`}
                onClick={() => handleCallbackTypeChange('45_DAYS')}
              >
                45 Days
              </button>
              <button
                type="button"
                className={`recall-btn ${callbackType === 'CUSTOM_DAYS' ? 'active' : ''}`}
                onClick={() => handleCallbackTypeChange('CUSTOM_DAYS', customDays)}
              >
                Custom Days
              </button>
            </div>

            {callbackType === 'CUSTOM_DAYS' && (
              <div className="animate-slide-up" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.25rem' }}>
                <input
                  type="number"
                  min="1"
                  max="365"
                  className="auth-input"
                  value={customDays}
                  onChange={e => {
                    const val = Math.max(1, parseInt(e.target.value) || 1);
                    setCustomDays(val);
                    handleCallbackTypeChange('CUSTOM_DAYS', val);
                  }}
                  style={{ fontSize: '0.8125rem', padding: '0.5rem', width: '80px', textAlign: 'center' }}
                />
                <span style={{ fontSize: '0.8125rem', color: 'var(--text-secondary)' }}>Days ahead</span>
              </div>
            )}

            {callbackType === 'CUSTOM_DATE' && (
              <div className="animate-slide-up" style={{ marginTop: '0.25rem' }}>
                <input
                  type="date"
                  className="auth-input"
                  value={nextCallbackDate}
                  onChange={e => setNextCallbackDate(e.target.value)}
                  style={{ fontSize: '0.875rem', padding: '0.5rem' }}
                />
              </div>
            )}

            {callbackType !== 'CUSTOM_DATE' && callbackType !== 'NONE' && (
              <button
                type="button"
                onClick={() => setCallbackType('CUSTOM_DATE')}
                style={{ alignSelf: 'flex-start', background: 'none', border: 'none', color: 'var(--accent-secondary)', fontSize: '0.75rem', textDecoration: 'underline', cursor: 'pointer', padding: 0 }}
              >
                Or pick a specific calendar date
              </button>
            )}

            {nextCallbackDate && (
              <div className="glass-panel" style={{ padding: '0.625rem 0.75rem', fontSize: '0.8125rem', color: 'var(--accent-secondary)', background: 'var(--accent-secondary-light)', border: '1px solid rgba(155, 133, 102, 0.2)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>Scheduled for: <strong>{formattedDatePreview}</strong></span>
                {isCallbackInvalidated(nextCallbackDate) && (
                  <span style={{ fontSize: '0.6875rem', fontWeight: 700, padding: '0.125rem 0.375rem', borderRadius: '3px', color: '#ef4444', background: 'rgba(239, 68, 68, 0.1)' }}>
                    Invalidated (Past)
                  </span>
                )}
              </div>
            )}
          </div>
          )}

          {/* Section 3: Notes — available to every role, apprentices included */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label className="auth-label" style={{ display: 'flex', alignItems: 'center', gap: '4px', margin: 0, fontSize: '0.8125rem', color: 'var(--text-primary)' }}>
                <FileText size={13} style={{ color: 'var(--accent-secondary)' }} /> Stylist Note / Formula
              </label>
            </div>

            {/* Category Tab Selector */}
            <div className="selector-tab-group">
              {(['GENERAL', 'HAIR_FORMULA', 'SKIN_SENSITIVITY', 'PREFERENCE'] as const).map(cat => (
                <button
                  key={cat}
                  type="button"
                  className={`selector-tab ${noteCategory === cat ? 'active' : ''}`}
                  onClick={() => setNoteCategory(cat)}
                >
                  {cat === 'GENERAL' ? 'Gen' : cat === 'HAIR_FORMULA' ? 'Hair' : cat === 'SKIN_SENSITIVITY' ? 'Skin' : 'Pref'}
                </button>
              ))}
            </div>

            <textarea
              placeholder="Type technical formula, skin sensitivities, client preferences..."
              className="auth-input"
              value={noteText}
              onChange={e => setNoteText(e.target.value)}
              style={{ fontSize: '0.8125rem', padding: '0.75rem', minHeight: '80px', resize: 'vertical', marginTop: '0.25rem' }}
            />
          </div>

          {/* Actions */}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setShowRetentionModal(false)}
            style={{ width: '100%', padding: '0.875rem', borderRadius: 'var(--radius-md)', marginTop: '0.5rem', justifyContent: 'center' }}
          >
            Apply Settings
          </button>
        </div>
      </div>,
      document.body
    );
  };

  // ─── CLIENT VISIT HISTORY & TIMELINE MODAL ───────────────────────
  const renderHistoryModal = () => {
    if (!showHistoryModal) return null;

    return createPortal(
      <div className="modal-overlay animate-fade-in" onClick={e => { if (e.target === e.currentTarget) setShowHistoryModal(false); }} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
        <div className="modal-content animate-slide-up glass-panel" style={{ width: '90%', maxWidth: '480px', padding: '1.5rem', maxHeight: '80dvh', overflowY: 'auto', border: '1px solid var(--border-color)', display: 'flex', flexDirection: 'column', gap: '1rem', backgroundColor: 'var(--bg-primary)' }}>

          {/* Header */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.75rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--accent-secondary)' }}>
              <History size={20} />
              <h3 className="h3" style={{ margin: 0, fontWeight: 700 }}>Stylist Notes & Visit History</h3>
            </div>
            <button className="modal-close" onClick={() => setShowHistoryModal(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--text-tertiary)' }}><X size={20} /></button>
          </div>

          {/* Customer Metadata Summary */}
          <div style={{ background: 'var(--bg-tertiary)', borderRadius: 'var(--radius-md)', padding: '0.75rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
            <div style={{ fontWeight: 700, fontSize: '0.9375rem', color: 'var(--text-primary)' }}>{name || 'Walk-in Customer'}</div>
            <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>Mobile: +91 {phone}</div>
          </div>

          {/* Timeline Wrapper */}
          <div style={{ flex: 1, overflowY: 'auto', maxHeight: '45dvh', paddingRight: '0.25rem' }}>
            {loadingPastNotes ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', padding: '1rem 0' }}>
                <div className="skeleton-pulse skeleton-text" style={{ height: '50px' }} />
                <div className="skeleton-pulse skeleton-text" style={{ height: '50px' }} />
              </div>
            ) : pastNotes.length === 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.5rem', padding: '2rem 0', textAlign: 'center' }}>
                <span style={{ fontSize: '0.875rem', color: 'var(--text-tertiary)', fontStyle: 'italic' }}>No past styling logs or formulas recorded.</span>
              </div>
            ) : (
              <div className="timeline-container">
                {pastNotes.map((note) => {
                  let badgeClass = 'timeline-badge-general';
                  if (note.category === 'HAIR_FORMULA') badgeClass = 'timeline-badge-hair';
                  else if (note.category === 'SKIN_SENSITIVITY') badgeClass = 'timeline-badge-skin';
                  else if (note.category === 'PREFERENCE') badgeClass = 'timeline-badge-preference';

                  const stylistName = (() => {
                    const u = note.users;
                    if (!u) return 'System';
                    if (Array.isArray(u)) return u[0]?.full_name || 'System';
                    return u.full_name || 'System';
                  })();

                  return (
                    <div key={note.id} className="timeline-item">
                      <div className={`timeline-badge ${badgeClass}`} />
                      <div className="timeline-content">
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.375rem' }}>
                          <span style={{
                            fontSize: '0.6875rem',
                            fontWeight: 700,
                            padding: '0.125rem 0.5rem',
                            borderRadius: 'var(--radius-sm)',
                            color: note.category === 'HAIR_FORMULA' ? '#ec4899' : note.category === 'SKIN_SENSITIVITY' ? '#ef4444' : note.category === 'PREFERENCE' ? '#3b82f6' : 'var(--text-secondary)',
                            background: note.category === 'HAIR_FORMULA' ? 'rgba(236, 72, 153, 0.08)' : note.category === 'SKIN_SENSITIVITY' ? 'rgba(239, 68, 68, 0.08)' : note.category === 'PREFERENCE' ? 'rgba(59, 130, 246, 0.08)' : 'var(--bg-tertiary)'
                          }}>
                            {note.category.replace('_', ' ')}
                          </span>
                          <span style={{ fontSize: '0.6875rem', color: 'var(--text-tertiary)' }}>
                            {new Date(note.created_at).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}
                          </span>
                        </div>
                        <p style={{ fontSize: '0.8125rem', color: 'var(--text-primary)', whiteSpace: 'pre-wrap', margin: 0 }}>{note.content}</p>
                        <div style={{ fontSize: '0.6875rem', color: 'var(--text-tertiary)', display: 'flex', gap: '3px', justifyContent: 'flex-end', borderTop: '1px dashed var(--border-color)', paddingTop: '0.375rem', marginTop: '0.25rem' }}>
                          <span>Stylist: <strong>{stylistName}</strong></span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setShowHistoryModal(false)}
            style={{ width: '100%', padding: '0.75rem', borderRadius: 'var(--radius-md)', justifyContent: 'center' }}
          >
            Close History
          </button>
        </div>
      </div>,
      document.body
    );
  };

  if (success) {
    /*
      The rebooking moment.

      This screen used to say "Payment Collected" and bounce to the dashboard after 1.5s. That
      1.5s was the single best opportunity in the whole product and it was being spent on an
      animation: the service is done, the money is in, and the client is still standing there.
      Asking "same time in 5 weeks?" costs one tap here and a phone call tomorrow otherwise.

      So when there is somebody to rebook, the auto-navigate is suppressed and the screen waits.
      It is not suppressed when there isn't (no phone number, or an apprentice, who doesn't own
      retention) — those checkouts behave exactly as before, because a screen that waits for an
      action nobody can take is just a screen that stopped working.
    */
    return (
      <div className="app-container" style={{ alignItems: 'center', justifyContent: 'center', padding: '2rem' }}>
        <div className="glass-panel" style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1rem', padding: '3rem 2rem', maxWidth: '380px', width: '100%' }}>
          <div style={{ width: '80px', height: '80px', borderRadius: 'var(--radius-full)', background: 'var(--accent-secondary-light)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent-secondary)', marginBottom: '0.5rem' }}>
            <CheckCircle2 size={40} />
          </div>
          <h2 className="h2" style={{ margin: 0 }}>Payment Collected</h2>

          {billedCustomer ? (
            <>
              <p className="text-body" style={{ color: 'var(--text-tertiary)', margin: 0 }}>
                Receipt sent{billedCustomer.name ? ` to ${billedCustomer.name}` : ''}. Book their next visit while they're here?
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.625rem', width: '100%', marginTop: '0.5rem' }}>
                <button
                  className="btn btn-primary"
                  onClick={() => setShowRebookSheet(true)}
                  style={{ width: '100%', padding: '0.875rem', fontSize: '1rem', fontWeight: 700, justifyContent: 'center', borderRadius: 'var(--radius-full)', gap: '0.5rem' }}
                >
                  <Calendar size={18} /> Book Next Visit
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={() => navigate('/')}
                  style={{ width: '100%', padding: '0.75rem', justifyContent: 'center', borderRadius: 'var(--radius-full)', background: 'transparent' }}
                >
                  Not now
                </button>
              </div>
            </>
          ) : (
            <p className="text-body" style={{ color: 'var(--text-tertiary)' }}>The transaction was recorded beautifully.</p>
          )}
        </div>

        {showRebookSheet && billedCustomer && workspace?.branchId && (
          <CreateBookingSheet
            initialDate={todayString()}
            initialTime={null}
            rebookCustomer={billedCustomer}
            onClose={() => setShowRebookSheet(false)}
            onCreated={() => {
              // create_staff_booking() has committed the appointment, so the existing reminder
              // scheduler (migration 012) now owns the pre-visit nudge — there is no separate
              // recall flow to feed. Leaving is the right end state.
              setShowRebookSheet(false);
              navigate('/');
            }}
          />
        )}
      </div>
    );
  }

  if (draftGenerated) {
    return (
      <div className="app-container" style={{ alignItems: 'center', justifyContent: 'center', padding: '2rem' }}>
        <div className="glass-panel" style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1rem', padding: '3rem 2rem' }}>
          <div style={{ width: '80px', height: '80px', borderRadius: 'var(--radius-full)', background: 'rgba(245, 158, 11, 0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#f59e0b', marginBottom: '0.5rem' }}>
            <CheckCircle2 size={40} />
          </div>
          <h2 className="h2" style={{ margin: 0 }}>Draft Created</h2>
          <p className="text-body" style={{ color: 'var(--text-tertiary)' }}>The walk-in ticket has been added to the queue.</p>
        </div>
      </div>
    );
  }

  if (loadingDraft) {
    return (
      <div className="app-container" style={{ alignItems: 'center', justifyContent: 'center', padding: '2rem' }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1rem' }}>
          <Loader2 size={36} className="auth-spinner text-secondary" />
          <span style={{ fontSize: '0.9375rem', fontWeight: 600, color: 'var(--text-secondary)' }}>Loading Draft Ticket...</span>
        </div>
      </div>
    );
  }

  // ──────────────────────────────────────────────────────────────────
  // ── RENDER WORKFLOW: BILLING FIRST ────────────────────────────────
  // ──────────────────────────────────────────────────────────────────
  if (workflowMode === 'BILLING_FIRST') {
    return (
      <div className="app-container" style={{ display: 'flex', flexDirection: 'column', height: '100dvh', overflow: 'hidden' }}>
        {/* HEADER */}
        <header className="header" style={{ paddingLeft: '0.75rem', zIndex: 50, borderBottom: 'none' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <button className="theme-toggle" onClick={() => navigate('/')} style={{ padding: '0.5rem' }}>
              <ArrowLeft size={22} />
            </button>
            <h1 className="h3" style={{ margin: 0, fontWeight: 700, letterSpacing: '-0.02em' }}>New Walk-in</h1>
          </div>
        </header>

        <main style={{ padding: '0 1.25rem 220px 1.25rem', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column' }}>
          {error && (
            <div className="auth-error" style={{ marginBottom: '1rem' }}>
              <span>{error}</span>
            </div>
          )}

          {/* CUSTOMER ZONE (Top 20%) */}
          <section style={{ marginBottom: '1.5rem', marginTop: '0.5rem', position: 'relative', zIndex: 50 }}>
            {/* AI Voice Assistant Card - Premium Mobile UI */}
            {SHOW_VOICE_UI && (
            <div className="glass-panel animate-fade-in" style={{ padding: '1.25rem', marginBottom: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem', border: '1px solid var(--accent-secondary-light)', background: 'linear-gradient(to bottom right, var(--bg-primary), var(--bg-tertiary))' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <div style={{ background: 'var(--accent-secondary-light)', color: 'var(--accent-secondary)', padding: '0.4rem', borderRadius: 'var(--radius-md)' }}>
                    <Mic size={16} />
                  </div>
                  <div style={{ fontSize: '0.9375rem', fontWeight: 700, color: 'var(--text-primary)' }}>AI Assistant</div>
                </div>

                <select
                  value={speechLang}
                  onChange={e => setSpeechLang(e.target.value)}
                  disabled={isListening || isProcessingVoice}
                  style={{
                    appearance: 'none',
                    background: 'var(--bg-primary)',
                    border: '1px solid var(--border-color)',
                    borderRadius: 'var(--radius-full)',
                    fontSize: '0.75rem',
                    fontWeight: 600,
                    padding: '0.4rem 1rem',
                    color: 'var(--text-secondary)',
                    cursor: 'pointer',
                    outline: 'none',
                    boxShadow: 'var(--shadow-sm)'
                  }}
                >
                  <option value="en-IN">🇬🇧 English</option>
                  <option value="hi-IN">🇮🇳 हिंदी</option>
                  <option value="mr-IN">🇮🇳 मराठी</option>
                </select>
              </div>

              <div style={{ fontSize: '0.8125rem', color: 'var(--text-tertiary)', lineHeight: '1.4' }}>
                "Rahul got a haircut from Amit for 500 cash"
              </div>

              <button
                onClick={toggleListening}
                disabled={isProcessingVoice}
                style={{
                  width: '100%',
                  background: isListening ? '#ef4444' : isProcessingVoice ? 'var(--bg-tertiary)' : 'var(--accent-secondary)',
                  color: isProcessingVoice ? 'var(--text-tertiary)' : 'white',
                  border: 'none',
                  borderRadius: 'var(--radius-md)',
                  padding: '0.875rem',
                  fontSize: '0.875rem',
                  fontWeight: 600,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '0.5rem',
                  transition: 'all 0.3s',
                  boxShadow: isListening ? '0 4px 12px rgba(239, 68, 68, 0.3)' : 'var(--shadow-md)',
                  cursor: 'pointer'
                }}
              >
                {isProcessingVoice ? (
                  <><Loader2 size={18} className="auth-spinner" /> Processing...</>
                ) : isListening ? (
                  <><MicOff size={18} /> Stop Listening</>
                ) : (
                  <><Mic size={18} /> Tap to Speak</>
                )}
              </button>

              {(voiceText || isListening) && (
                <div className="animate-fade-in" style={{ padding: '0.875rem', background: 'var(--bg-primary)', border: '1px dashed var(--border-color)', borderRadius: 'var(--radius-md)', fontSize: '0.8125rem', color: 'var(--text-secondary)', fontStyle: 'italic', marginTop: '-0.25rem' }}>
                  {isListening && !voiceText ? (
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <span className="skeleton-pulse skeleton-text" style={{ width: '150px', height: '14px', display: 'inline-block' }}></span>
                      Listening...
                    </span>
                  ) : (
                    `"${voiceText}"`
                  )}
                </div>
              )}
            </div>
            )}

            <div className="glass-panel" style={{ padding: '1.25rem', overflow: 'visible' }}>
              {/* Phone Search Wrapper */}
              <div style={{ position: 'relative' }}>
                <div className="auth-phone-wrapper" style={{ boxShadow: 'var(--shadow-sm)', transition: 'all 0.3s' }}>
                  <span className="auth-phone-prefix" style={{ fontWeight: 600, color: 'var(--text-tertiary)' }}>+91</span>
                  <input
                    type="tel"
                    className="auth-input auth-input-phone"
                    placeholder="Enter Mobile Number"
                    value={phone}
                    onChange={e => handlePhoneChange(e.target.value)}
                    inputMode="numeric"
                    maxLength={10}
                    autoFocus
                    style={{ fontSize: '1.0625rem', fontWeight: 600, padding: '0.875rem 0.5rem' }}
                  />
                  <div style={{ paddingRight: '1rem', display: 'flex', alignItems: 'center' }}>
                    {isSearching ? (
                      <Loader2 size={20} className="auth-spinner text-tertiary" />
                    ) : existingCustomer ? (
                      <CheckCircle2 size={22} style={{ color: 'var(--accent-secondary)' }} />
                    ) : (
                      <Search size={20} style={{ color: 'var(--text-tertiary)' }} />
                    )}
                  </div>
                </div>

                {/* Search Results Dropdown */}
                {searchResults.length > 0 && (
                  <div className="animate-slide-up" style={{
                    position: 'absolute', top: '100%', left: 0, right: 0, marginTop: '0.5rem',
                    padding: '0.5rem', zIndex: 30, boxShadow: 'var(--shadow-lg)', border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)', borderRadius: 'var(--radius-md)'
                  }}>
                    {searchResults.map((c, i) => (
                      <div
                        key={c.id}
                        onClick={() => selectCustomer(c)}
                        style={{
                          padding: '0.75rem 1rem', cursor: 'pointer', borderRadius: 'var(--radius-sm)',
                          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                          background: 'transparent', transition: 'background 0.2s',
                          borderBottom: i === searchResults.length - 1 ? 'none' : '1px solid var(--border-color)'
                        }}
                        onMouseOver={(e) => e.currentTarget.style.background = 'var(--bg-tertiary)'}
                        onMouseOut={(e) => e.currentTarget.style.background = 'transparent'}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                          <div style={{ width: '32px', height: '32px', borderRadius: 'var(--radius-full)', background: 'var(--accent-primary-light)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent-primary)' }}>
                            <User size={16} />
                          </div>
                          <div>
                            <div style={{ fontWeight: 600, fontSize: '0.9375rem', color: 'var(--text-primary)' }}>{c.phone_number}</div>
                            <div style={{ fontSize: '0.8125rem', color: 'var(--text-tertiary)' }}>{c.full_name || 'No name'}</div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Optional Details sliding in */}
              {phone.length >= 3 && !searchResults.length && !isSearching && (
                <div className="animate-slide-up" style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', marginTop: '1rem' }}>
                  <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                    <div className="auth-field" style={{ flex: 1, margin: 0 }}>
                      <input
                        type="text"
                        className="auth-input"
                        placeholder="Customer Name (Opt)"
                        value={name}
                        onChange={e => setName(e.target.value)}
                        style={{ fontSize: '0.9375rem', padding: '0.75rem 1rem' }}
                      />
                    </div>

                    {!hasDob ? (
                      <button
                        onClick={() => setShowDobModal(true)}
                        style={{
                          background: 'var(--accent-secondary)',
                          color: 'var(--bg-primary)',
                          border: 'none',
                          borderRadius: 'var(--radius-full)',
                          padding: '0.75rem 1.25rem',
                          fontSize: '0.875rem',
                          fontWeight: 600,
                          display: 'flex',
                          alignItems: 'center',
                          gap: '0.375rem',
                          boxShadow: 'var(--shadow-md)',
                          cursor: 'pointer',
                          transition: 'transform 0.1s',
                          whiteSpace: 'nowrap'
                        }}
                        onPointerDown={(e) => { (e.target as HTMLElement).style.transform = 'scale(0.95)'; }}
                      >
                        <Gift size={16} /> B'Day
                      </button>
                    ) : (
                      <button
                        onClick={() => setShowDobModal(true)}
                        style={{
                          background: 'var(--bg-tertiary)',
                          color: 'var(--text-primary)',
                          border: '1px solid var(--border-color)',
                          borderRadius: 'var(--radius-full)',
                          padding: '0.75rem 1.25rem',
                          fontSize: '0.875rem',
                          fontWeight: 600,
                          display: 'flex',
                          alignItems: 'center',
                          gap: '0.375rem',
                          cursor: 'pointer',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        <Gift size={16} style={{ color: 'var(--accent-secondary)' }} />
                        {birthDay}/{birthMonth}{birthYear ? `/${birthYear}` : ''}
                      </button>
                    )}
                  </div>

                  {/* Gender Selector */}
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    {(['MALE', 'FEMALE', 'OTHER'] as const).map(g => {
                      const isActive = gender === g;
                      return (
                        <button
                          key={g}
                          type="button"
                          onClick={() => setGender(isActive ? '' : g)}
                          style={{
                            flex: 1,
                            padding: '0.5rem',
                            borderRadius: 'var(--radius-full)',
                            border: `1.5px solid ${isActive ? 'var(--accent-primary)' : 'var(--border-color)'}`,
                            background: isActive ? 'var(--accent-primary)' : 'transparent',
                            color: isActive ? 'var(--accent-primary-fg)' : 'var(--text-secondary)',
                            fontSize: '0.8125rem',
                            fontWeight: 600,
                            cursor: 'pointer',
                            transition: 'all 0.2s'
                          }}
                        >
                          {g === 'MALE' ? 'Male' : g === 'FEMALE' ? 'Female' : 'Other'}
                        </button>
                      );
                    })}
                  </div>

                  {/* Recall & Styling Settings Trigger Card */}
                  <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '0.875rem', marginTop: '0.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                    <div style={{ display: 'flex', gap: '0.5rem' }}>
                      <button
                        type="button"
                        onClick={openRetentionModal}
                        className="btn btn-secondary btn-sm"
                        style={{
                          flex: 1,
                          borderRadius: 'var(--radius-md)',
                          padding: '0.625rem 0.875rem',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '0.375rem',
                          background: 'var(--bg-tertiary)',
                          fontSize: '0.8125rem',
                          fontWeight: 600
                        }}
                      >
                        <Tag size={14} style={{ color: 'var(--accent-secondary)' }} />
                        {canSetRecall ? (selectedTags.length > 0 || nextCallbackDate || noteText ? 'Edit Recall & Notes' : 'Recall & Notes...') : (noteText ? 'Edit Stylist Note' : 'Stylist Note...')}
                      </button>

                      {existingCustomer?.id && (
                        <button
                          type="button"
                          onClick={() => {
                            fetchPastNotes(existingCustomer.id);
                            setShowHistoryModal(true);
                          }}
                          className="btn btn-secondary btn-sm"
                          style={{
                            flex: 1,
                            borderRadius: 'var(--radius-md)',
                            padding: '0.625rem 0.875rem',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '0.375rem',
                            background: 'var(--bg-tertiary)',
                            fontSize: '0.8125rem',
                            fontWeight: 600
                          }}
                        >
                          <History size={14} style={{ color: 'var(--accent-secondary)' }} />
                          View History Log
                        </button>
                      )}
                    </div>

                    {/* Quick Configured Summary Indicators */}
                    {(selectedTags.length > 0 || nextCallbackDate || noteText) && (
                      <div className="recall-summary-card animate-slide-up" onClick={openRetentionModal}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem', alignItems: 'center' }}>
                          {nextCallbackDate && (
                            <span style={{ fontSize: '0.75rem', fontWeight: 700, padding: '0.25rem 0.5rem', borderRadius: '4px', background: 'var(--accent-secondary-light)', color: 'var(--accent-secondary)', border: '1px solid rgba(155, 133, 102, 0.2)', display: 'flex', alignItems: 'center', gap: '3px' }}>
                              <Calendar size={11} /> Recall: {nextCallbackDate}
                            </span>
                          )}
                          {selectedTags.map(tag => (
                            <span key={tag} style={{ fontSize: '0.75rem', fontWeight: 600, padding: '0.25rem 0.5rem', borderRadius: '4px', background: 'var(--bg-primary)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}>
                              #{tag}
                            </span>
                          ))}
                          {noteText.trim() && (
                            <span style={{ fontSize: '0.75rem', fontWeight: 600, padding: '0.25rem 0.5rem', borderRadius: '4px', background: 'var(--bg-primary)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '3px' }}>
                              <FileText size={11} /> Formula Added
                            </span>
                          )}
                        </div>
                        <Plus size={14} style={{ color: 'var(--text-tertiary)' }} />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* SERVICE ZONE (Middle 60%) */}
          <section style={{ position: 'relative', zIndex: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem' }}>
              <h3 className="h3" style={{ fontSize: '1.125rem', display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0 }}>
                <Scissors size={18} className="text-primary" /> Service Menu
              </h3>
              <button onClick={() => setShowCustomService(!showCustomService)} className="btn btn-secondary btn-sm" style={{ padding: '0.375rem 0.75rem', borderRadius: 'var(--radius-full)' }}>
                {showCustomService ? <X size={14} /> : <Plus size={14} />} Custom
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: '0.75rem', marginBottom: '1.5rem' }}>
              {loadingCatalog ? (
                [1, 2, 3, 4, 5, 6].map((n) => (
                  <div
                    key={n}
                    className="glass-panel"
                    style={{
                      padding: '0.875rem 1rem',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.625rem',
                      pointerEvents: 'none'
                    }}
                  >
                    <div className="skeleton-pulse skeleton-text" style={{ width: '80%', height: '0.875rem', borderRadius: '4px' }} />
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.25rem' }}>
                      <div className="skeleton-pulse skeleton-text" style={{ width: '40%', height: '1rem', borderRadius: '4px' }} />
                    </div>
                  </div>
                ))
              ) : catalog.map(item => {
                const selectedCount = selectedServices.filter(s => s.catalogItemId === item.id).length;
                return (
                  <div
                    key={item.id}
                    onClick={() => { if (selectedCount === 0) handleAddCatalogItem(item); }}
                    className="glass-panel"
                    style={{
                      padding: '0.875rem 1rem',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.625rem',
                      cursor: selectedCount === 0 ? 'pointer' : 'default',
                      border: `1px solid ${selectedCount > 0 ? 'var(--accent-secondary)' : 'transparent'}`,
                      background: selectedCount > 0 ? 'var(--bg-tertiary)' : undefined,
                      transition: 'all 0.2s',
                      position: 'relative',
                      overflow: 'hidden'
                    }}
                    onMouseOver={(e) => { if (selectedCount === 0) e.currentTarget.style.borderColor = 'var(--accent-secondary)'; }}
                    onMouseOut={(e) => { e.currentTarget.style.borderColor = selectedCount > 0 ? 'var(--accent-secondary)' : 'transparent'; }}
                  >
                    <div style={{ position: 'absolute', top: '-10px', right: '-10px', width: '40px', height: '40px', background: 'var(--accent-primary-light)', borderRadius: '50%', opacity: 0.5, pointerEvents: 'none' }} />

                    <span style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.3, zIndex: 1, paddingRight: '0.25rem' }}>{item.name}</span>

                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', zIndex: 1 }}>
                      <span style={{ fontSize: '1rem', color: 'var(--accent-primary)', fontWeight: 700 }}>₹{item.default_price}</span>

                      {selectedCount > 0 && (
                        <div className="animate-slide-up" style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); handleRemoveOneCatalogItem(item.id); }}
                            style={{
                              width: '20px', height: '20px', borderRadius: 'var(--radius-full)',
                              border: '1px solid var(--border-color)', background: 'var(--bg-secondary)',
                              color: 'var(--text-secondary)', display: 'flex', alignItems: 'center',
                              justifyContent: 'center', cursor: 'pointer', padding: 0,
                              fontSize: '13px', lineHeight: 1, flexShrink: 0
                            }}
                          >&minus;</button>
                          <span style={{
                            minWidth: '14px', textAlign: 'center',
                            fontSize: '0.75rem', fontWeight: 500,
                            color: 'var(--text-secondary)', letterSpacing: '0.01em'
                          }}>{selectedCount}</span>
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); handleAddCatalogItem(item); }}
                            style={{
                              width: '20px', height: '20px', borderRadius: 'var(--radius-full)',
                              border: '1px solid var(--border-color)', background: 'var(--bg-secondary)',
                              color: 'var(--text-secondary)', display: 'flex', alignItems: 'center',
                              justifyContent: 'center', cursor: 'pointer', padding: 0,
                              fontSize: '13px', lineHeight: 1, flexShrink: 0
                            }}
                          >+</button>
                        </div>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            {/* Custom Service Input */}
            {showCustomService && (
              <form onSubmit={handleAddCustom} className="glass-panel animate-slide-up" style={{ padding: '1.25rem', marginBottom: '1.5rem', border: '1px solid var(--accent-primary-light)' }}>
                <div style={{ display: 'flex', gap: '0.75rem', marginBottom: '0.75rem' }}>
                  <input type="text" placeholder="Service Name" className="auth-input" value={customName} onChange={e => setCustomName(e.target.value)} style={{ flex: 1 }} autoFocus />
                  <div style={{ position: 'relative', width: '100px' }}>
                    <IndianRupee size={14} style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)' }} />
                    <input type="number" placeholder="Price" className="auth-input" value={customPrice} onChange={e => setCustomPrice(e.target.value)} style={{ width: '100%', paddingLeft: '1.75rem' }} />
                  </div>
                </div>
                <button type="submit" className="btn btn-primary" style={{ width: '100%', padding: '0.75rem' }}>Add to Bill</button>
              </form>
            )}

            {/* Selected Services Bill */}
            {selectedServices.length > 0 && (
              <div className="glass-panel" style={{ padding: '1rem', border: '1px solid var(--border-color)' }}>
                <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.75rem' }}>Current Bill Items</div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {selectedServices.map(service => (
                    <div key={service.id} style={{ display: 'flex', flexDirection: 'column', gap: '0.625rem', padding: '0.75rem 0', borderBottom: '1px dashed var(--border-color)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span style={{ fontSize: '0.9375rem', fontWeight: 600, color: 'var(--text-primary)' }}>{service.name}</span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                          <div style={{ position: 'relative', width: '85px' }}>
                            <IndianRupee size={12} style={{ position: 'absolute', left: '0.5rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)' }} />
                            <input type="number" value={service.price} onChange={(e) => handleUpdatePrice(service.id, e.target.value)} className="auth-input" style={{ padding: '0.375rem 0.5rem 0.375rem 1.5rem', fontSize: '1rem', width: '100%', textAlign: 'right', background: 'var(--bg-tertiary)', border: 'none', borderRadius: 'var(--radius-sm)' }} />
                          </div>
                          <button onClick={() => handleRemoveService(service.id)} style={{ background: 'var(--bg-tertiary)', border: 'none', color: 'var(--error-color)', padding: '0.375rem', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>
                            <X size={16} />
                          </button>
                        </div>
                      </div>

                      {/* Staff Selector */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', alignSelf: 'flex-start' }}>
                        <div style={{ padding: '0.25rem', borderRadius: 'var(--radius-full)', background: 'var(--accent-primary-light)', color: 'var(--accent-primary)', display: 'flex' }}>
                          <User size={12} />
                        </div>
                        <div style={{ position: 'relative' }}>
                          <select
                            value={service.staffId}
                            onChange={(e) => handleUpdateStaff(service.id, e.target.value)}
                            style={{
                              padding: '0.25rem 1.25rem 0.25rem 0.25rem',
                              fontSize: '0.75rem',
                              fontWeight: 600,
                              background: 'transparent',
                              border: 'none',
                              color: 'var(--text-secondary)',
                              appearance: 'none',
                              WebkitAppearance: 'none',
                              cursor: 'pointer',
                              outline: 'none'
                            }}
                          >
                            {staffMembers.map(staff => (
                              <option key={staff.id} value={staff.id}>{staff.name}</option>
                            ))}
                          </select>
                          <svg style={{ position: 'absolute', right: '0', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)', pointerEvents: 'none', width: 12, height: 12 }} fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7"></path></svg>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '1rem', marginTop: '0.5rem' }}>
                  <span style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--accent-secondary)' }}>Apply Discount {activeOffers.length > 0 ? `(${activeOffers.length} offers available)` : '(No offers available)'}</span>
                  <div style={{ position: 'relative', width: '100px' }}>
                    <IndianRupee size={12} style={{ position: 'absolute', left: '0.5rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--accent-secondary)' }} />
                    <input type="number" value={discount} onChange={(e) => setDiscount(e.target.value)} className="auth-input" placeholder="0" style={{ padding: '0.375rem 0.5rem 0.375rem 1.5rem', fontSize: '1rem', width: '100%', textAlign: 'right', border: '1px solid var(--accent-secondary-light)', color: 'var(--accent-secondary)', background: 'var(--accent-secondary-light)', borderRadius: 'var(--radius-sm)' }} />
                  </div>
                </div>
              </div>
            )}

            {appliedOffer && (
              <div className="applied-offer-banner animate-slide-up" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'var(--primary-color-10, #eff6ff)', color: 'var(--primary-color)', padding: '0.75rem 1rem', borderRadius: '8px', border: '1px solid #bfdbfe', marginTop: '1rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <Gift size={18} />
                  <span style={{ fontWeight: 500 }}>{appliedOffer.title} Applied!</span>
                  <span style={{ fontSize: '0.875rem' }}>(-₹{autoDiscountAmount.toFixed(2)})</span>
                </div>
                <button
                  onClick={() => { setRemovedOfferId(appliedOffer.id); setAppliedOffer(null); }}
                  style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: 'var(--primary-color)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                  title="Remove Offer"
                >
                  <X size={16} />
                </button>
              </div>
            )}
          </section>
        </main>

        {/* DOB MODAL (Bottom Sheet) */}
        {showDobModal && createPortal(
          <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowDobModal(false); }} style={{ alignItems: 'flex-end', padding: 0 }}>
            <div className="modal-content animate-slide-up" style={{ borderBottomLeftRadius: 0, borderBottomRightRadius: 0, margin: 0, width: '100%', padding: '1.5rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--accent-secondary)' }}>
                  <Gift size={20} />
                  <h3 className="h3" style={{ margin: 0 }}>Add Birthday</h3>
                </div>
                <button className="modal-close" onClick={() => setShowDobModal(false)}><X size={20} /></button>
              </div>

              <p className="text-small" style={{ marginBottom: '1.25rem', color: 'var(--text-tertiary)' }}>Keep track of birthdays to offer special discounts and build loyalty.</p>

              <div style={{ display: 'flex', gap: '0.75rem', marginBottom: '1.5rem' }}>
                <div className="auth-field" style={{ flex: 1 }}>
                  <label className="auth-label">Day</label>
                  <input type="number" min="1" max="31" placeholder="DD" className="auth-input" value={birthDay} onChange={e => setBirthDay(e.target.value)} />
                </div>
                <div className="auth-field" style={{ flex: 1.5 }}>
                  <label className="auth-label">Month</label>
                  <select className="auth-input auth-select" value={birthMonth} onChange={e => setBirthMonth(e.target.value)}>
                    <option value="">Select</option>
                    {MONTHS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                  </select>
                </div>
                <div className="auth-field" style={{ flex: 1 }}>
                  <label className="auth-label">Year <span style={{ opacity: 0.5 }}>(Opt)</span></label>
                  <input type="number" placeholder="YYYY" className="auth-input" value={birthYear} onChange={e => setBirthYear(e.target.value)} />
                </div>
              </div>
              <button className="btn btn-primary" style={{ width: '100%', padding: '0.875rem', fontSize: '1rem' }} onClick={() => setShowDobModal(false)}>
                Save Birthday
              </button>
            </div>
          </div>,
          document.body
        )}

        {/* STICKY BILLING BAR */}
        <div style={{
          position: 'fixed', bottom: 0, left: 0, right: 0,
          padding: '1rem 1.25rem',
          paddingBottom: 'calc(1rem + env(safe-area-inset-bottom))',
          display: 'flex',
          flexDirection: 'column',
          gap: '1rem',
          boxShadow: '0 -10px 40px rgba(0,0,0,0.3)',
          zIndex: 100,
          borderTop: '1px solid var(--border-color)',
          background: 'var(--header-bg)',
          backdropFilter: 'blur(12px)',
          WebkitBackdropFilter: 'blur(12px)'
        }}>
          {/* Payment Methods */}
          {renderPaymentSection()}

          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.5px', fontWeight: 700 }}>Total Payable</span>
              <div style={{ display: 'flex', alignItems: 'center', color: 'var(--text-primary)' }}>
                <IndianRupee size={22} style={{ marginTop: '2px' }} />
                <span style={{ fontSize: '2rem', fontWeight: 800, lineHeight: 1, letterSpacing: '-0.03em' }}>{totalAmount.toFixed(2)}</span>
              </div>
            </div>
            <button
              className="btn btn-primary"
              onClick={handleSaveBillingFirst}
              disabled={isSaving || selectedServices.length === 0 || (isSplitPayment && !splitPaymentBalanced)}
              style={{
                flex: 1, padding: '1.125rem', fontSize: '1.25rem', fontWeight: 700,
                justifyContent: 'center', borderRadius: 'var(--radius-full)',
                boxShadow: isSaving || selectedServices.length === 0 ? 'none' : 'var(--shadow-glow)',
                transform: isSaving || selectedServices.length === 0 ? 'none' : 'translateY(-2px)',
                transition: 'all 0.2s'
              }}
            >
              {isSaving ? <Loader2 size={24} className="auth-spinner" /> : `CHARGE`}
            </button>
          </div>
        </div>
        {renderRetentionSettingsModal()}
        {renderHistoryModal()}
      </div>
    );
  }

  // ──────────────────────────────────────────────────────────────────
  // ── RENDER WORKFLOW: CUSTOMER FIRST ───────────────────────────────
  // ──────────────────────────────────────────────────────────────────
  return (
    <div className="app-container" style={{ display: 'flex', flexDirection: 'column', height: '100dvh', overflow: 'hidden' }}>
      {/* HEADER */}
      <header className="header" style={{ paddingLeft: '0.75rem', zIndex: 50, borderBottom: 'none' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <button
            className="theme-toggle"
            onClick={() => {
              if (step === 'customer' || draftId) {
                navigate('/');
              } else if (step === 'services') {
                setStep('customer');
              } else if (step === 'charge') {
                setStep('services');
              }
            }}
            style={{ padding: '0.5rem' }}
          >
            <ArrowLeft size={22} />
          </button>
          <h1 className="h3" style={{ margin: 0, fontWeight: 700, letterSpacing: '-0.02em' }}>
            {step === 'customer' && 'Customer Details'}
            {step === 'services' && 'Select Services'}
            {step === 'charge' && 'Collect Payment'}
          </h1>
        </div>
      </header>

      <main style={{ padding: '0 1.25rem 220px 1.25rem', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column' }}>
        {error && (
          <div className="auth-error" style={{ marginBottom: '1rem' }}>
            <span>{error}</span>
          </div>
        )}

        {/* ─── STEP 1: CUSTOMER DETAILS ─── */}
        {step === 'customer' && (
          <section className="animate-slide-up" style={{ marginTop: '0.5rem' }}>
            {/* AI Voice Assistant Card - Premium Mobile UI */}
            {SHOW_VOICE_UI && (
            <div className="glass-panel animate-fade-in" style={{ padding: '1.25rem', marginBottom: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem', border: '1px solid var(--accent-secondary-light)', background: 'linear-gradient(to bottom right, var(--bg-primary), var(--bg-tertiary))' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <div style={{ background: 'var(--accent-secondary-light)', color: 'var(--accent-secondary)', padding: '0.4rem', borderRadius: 'var(--radius-md)' }}>
                    <Mic size={16} />
                  </div>
                  <div style={{ fontSize: '0.9375rem', fontWeight: 700, color: 'var(--text-primary)' }}>AI Assistant</div>
                </div>

                <select
                  value={speechLang}
                  onChange={e => setSpeechLang(e.target.value)}
                  disabled={isListening || isProcessingVoice}
                  style={{
                    appearance: 'none',
                    background: 'var(--bg-primary)',
                    border: '1px solid var(--border-color)',
                    borderRadius: 'var(--radius-full)',
                    fontSize: '0.75rem',
                    fontWeight: 600,
                    padding: '0.4rem 1rem',
                    color: 'var(--text-secondary)',
                    cursor: 'pointer',
                    outline: 'none',
                    boxShadow: 'var(--shadow-sm)'
                  }}
                >
                  <option value="en-IN">🇬🇧 English</option>
                  <option value="hi-IN">🇮🇳 हिंदी</option>
                  <option value="mr-IN">🇮🇳 मराठी</option>
                </select>
              </div>

              <div style={{ fontSize: '0.8125rem', color: 'var(--text-tertiary)', lineHeight: '1.4' }}>
                "Rahul got a haircut from Amit for 500 cash"
              </div>

              <button
                onClick={toggleListening}
                disabled={isProcessingVoice}
                style={{
                  width: '100%',
                  background: isListening ? '#ef4444' : isProcessingVoice ? 'var(--bg-tertiary)' : 'var(--accent-secondary)',
                  color: isProcessingVoice ? 'var(--text-tertiary)' : 'white',
                  border: 'none',
                  borderRadius: 'var(--radius-md)',
                  padding: '0.875rem',
                  fontSize: '0.875rem',
                  fontWeight: 600,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '0.5rem',
                  transition: 'all 0.3s',
                  boxShadow: isListening ? '0 4px 12px rgba(239, 68, 68, 0.3)' : 'var(--shadow-md)',
                  cursor: 'pointer'
                }}
              >
                {isProcessingVoice ? (
                  <><Loader2 size={18} className="auth-spinner" /> Processing...</>
                ) : isListening ? (
                  <><MicOff size={18} /> Stop Listening</>
                ) : (
                  <><Mic size={18} /> Tap to Speak</>
                )}
              </button>

              {(voiceText || isListening) && (
                <div className="animate-fade-in" style={{ padding: '0.875rem', background: 'var(--bg-primary)', border: '1px dashed var(--border-color)', borderRadius: 'var(--radius-md)', fontSize: '0.8125rem', color: 'var(--text-secondary)', fontStyle: 'italic', marginTop: '-0.25rem' }}>
                  {isListening && !voiceText ? (
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <span className="skeleton-pulse skeleton-text" style={{ width: '150px', height: '14px', display: 'inline-block' }}></span>
                      Listening...
                    </span>
                  ) : (
                    `"${voiceText}"`
                  )}
                </div>
              )}
            </div>
            )}

            <div className="glass-panel" style={{ padding: '1.5rem', overflow: 'visible', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                <h4 style={{ fontSize: '1rem', fontWeight: 700, margin: 0 }}>Client Check-In</h4>
                <p style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', margin: 0 }}>Enter client mobile to search, check-in, or add details.</p>
              </div>

              {/* Phone Search Wrapper */}
              <div style={{ position: 'relative' }}>
                <div className="auth-phone-wrapper" style={{ boxShadow: 'var(--shadow-sm)', transition: 'all 0.3s' }}>
                  <span className="auth-phone-prefix" style={{ fontWeight: 600, color: 'var(--text-tertiary)' }}>+91</span>
                  <input
                    type="tel"
                    className="auth-input auth-input-phone"
                    placeholder="Mobile Number"
                    value={phone}
                    onChange={e => handlePhoneChange(e.target.value)}
                    inputMode="numeric"
                    maxLength={10}
                    autoFocus
                    style={{ fontSize: '1.0625rem', fontWeight: 600, padding: '0.875rem 0.5rem' }}
                  />
                  <div style={{ paddingRight: '1rem', display: 'flex', alignItems: 'center' }}>
                    {isSearching ? (
                      <Loader2 size={20} className="auth-spinner text-tertiary" />
                    ) : existingCustomer ? (
                      <CheckCircle2 size={22} style={{ color: 'var(--accent-secondary)' }} />
                    ) : (
                      <Search size={20} style={{ color: 'var(--text-tertiary)' }} />
                    )}
                  </div>
                </div>

                {/* Search Results Dropdown */}
                {searchResults.length > 0 && (
                  <div className="animate-slide-up" style={{
                    position: 'absolute', top: '100%', left: 0, right: 0, marginTop: '0.5rem',
                    padding: '0.5rem', zIndex: 30, boxShadow: 'var(--shadow-lg)', border: '1px solid var(--border-color)',
                    background: 'var(--bg-primary)', borderRadius: 'var(--radius-md)'
                  }}>
                    {searchResults.map((c, i) => (
                      <div
                        key={c.id}
                        onClick={() => selectCustomer(c)}
                        style={{
                          padding: '0.75rem 1rem', cursor: 'pointer', borderRadius: 'var(--radius-sm)',
                          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                          background: 'transparent', transition: 'background 0.2s',
                          borderBottom: i === searchResults.length - 1 ? 'none' : '1px solid var(--border-color)'
                        }}
                        onMouseOver={(e) => e.currentTarget.style.background = 'var(--bg-tertiary)'}
                        onMouseOut={(e) => e.currentTarget.style.background = 'transparent'}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                          <div style={{ width: '32px', height: '32px', borderRadius: 'var(--radius-full)', background: 'var(--accent-primary-light)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent-primary)' }}>
                            <User size={16} />
                          </div>
                          <div>
                            <div style={{ fontWeight: 600, fontSize: '0.9375rem', color: 'var(--text-primary)' }}>{c.phone_number}</div>
                            <div style={{ fontSize: '0.8125rem', color: 'var(--text-tertiary)' }}>{c.full_name || 'No name'}</div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* PREMIUM CUSTOMER PROFILE CARD (For Existing Customers) */}
              {existingCustomer && (
                <div className="animate-slide-up" style={{
                  padding: '1.25rem',
                  borderRadius: 'var(--radius-lg)',
                  background: 'linear-gradient(135deg, var(--bg-tertiary) 0%, var(--bg-secondary) 100%)',
                  border: '1px solid var(--accent-primary-light)',
                  boxShadow: 'var(--shadow-md)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.875rem',
                  position: 'relative',
                  overflow: 'hidden'
                }}>
                  <div style={{ position: 'absolute', top: '-10px', right: '-10px', width: '60px', height: '60px', borderRadius: '50%', background: 'rgba(var(--accent-primary-rgb), 0.05)', filter: 'blur(8px)' }} />

                  {/* Customer Main Info */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.875rem', zIndex: 1 }}>
                    <div style={{ width: '48px', height: '48px', borderRadius: 'var(--radius-full)', background: 'var(--accent-primary-light)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent-primary)', flexShrink: 0 }}>
                      <User size={24} />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                      <span style={{ fontSize: '1.0625rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                        {name || 'Walk-in Customer'}
                      </span>
                      <span style={{ fontSize: '0.8125rem', color: 'var(--text-tertiary)' }}>
                        Mobile: +91 {phone}
                      </span>
                    </div>
                  </div>

                  {/* Profile Badges Line (Gender & Birthday) */}
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', zIndex: 1 }}>
                    {gender && (
                      <span style={{ fontSize: '0.75rem', fontWeight: 600, padding: '0.25rem 0.625rem', borderRadius: 'var(--radius-full)', background: 'var(--bg-primary)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}>
                        {gender === 'MALE' ? 'Male' : gender === 'FEMALE' ? 'Female' : 'Other'}
                      </span>
                    )}
                    {hasDob && (
                      <span style={{ fontSize: '0.75rem', fontWeight: 600, padding: '0.25rem 0.625rem', borderRadius: 'var(--radius-full)', background: 'var(--bg-primary)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '3px' }}>
                        <Gift size={11} style={{ color: 'var(--accent-secondary)' }} /> {birthDay}/{birthMonth}
                      </span>
                    )}
                  </div>

                  {/* Display Current Tags list */}
                  {selectedTags.length > 0 && (
                    <div style={{ display: 'flex', gap: '0.25rem', flexWrap: 'wrap', zIndex: 1 }}>
                      {selectedTags.map(tag => (
                        <span
                          key={tag}
                          style={{
                            padding: '0.125rem 0.5rem',
                            borderRadius: '4px',
                            background: 'rgba(var(--accent-primary-rgb), 0.08)',
                            fontSize: '0.6875rem',
                            fontWeight: 600,
                            color: 'var(--accent-primary)',
                            border: '1px solid var(--accent-primary-light)'
                          }}
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Actions & Summary Row */}
                  <div style={{ borderTop: '1px dashed var(--border-color)', paddingTop: '0.75rem', marginTop: '0.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem', zIndex: 1 }}>
                    <div style={{ display: 'flex', gap: '0.5rem' }}>
                      <button
                        type="button"
                        onClick={openRetentionModal}
                        className="btn btn-secondary btn-sm"
                        style={{
                          flex: 1,
                          borderRadius: 'var(--radius-md)',
                          padding: '0.5rem 0.75rem',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '0.375rem',
                          background: 'var(--bg-primary)',
                          border: '1px solid var(--border-color)',
                          fontSize: '0.75rem',
                          fontWeight: 600
                        }}
                      >
                        <Tag size={12} style={{ color: 'var(--accent-secondary)' }} />
                        {canSetRecall ? 'Edit Recall & Notes' : 'Edit Stylist Note'}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          fetchPastNotes(existingCustomer.id);
                          setShowHistoryModal(true);
                        }}
                        className="btn btn-secondary btn-sm"
                        style={{
                          flex: 1,
                          borderRadius: 'var(--radius-md)',
                          padding: '0.5rem 0.75rem',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '0.375rem',
                          background: 'var(--bg-primary)',
                          border: '1px solid var(--border-color)',
                          fontSize: '0.75rem',
                          fontWeight: 600
                        }}
                      >
                        <History size={12} style={{ color: 'var(--accent-secondary)' }} />
                        View History Log
                      </button>
                    </div>

                    {/* Configured details summary indicators */}
                    {(selectedTags.length > 0 || nextCallbackDate || noteText) && (
                      <div className="recall-summary-card animate-slide-up" style={{ padding: '0.75rem 1rem', cursor: 'default' }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem', alignItems: 'center' }}>
                          {nextCallbackDate && (
                            <span style={{ fontSize: '0.6875rem', fontWeight: 750, padding: '0.125rem 0.375rem', borderRadius: '3px', background: 'var(--accent-secondary-light)', color: 'var(--accent-secondary)', border: '1px solid rgba(155, 133, 102, 0.15)', display: 'flex', alignItems: 'center', gap: '3px' }}>
                              <Calendar size={10} /> Recall: {nextCallbackDate}
                            </span>
                          )}
                          {selectedTags.map(tag => (
                            <span key={tag} style={{ fontSize: '0.6875rem', fontWeight: 600, padding: '0.125rem 0.375rem', borderRadius: '3px', background: 'var(--bg-primary)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}>
                              #{tag}
                            </span>
                          ))}
                          {noteText.trim() && (
                            <span style={{ fontSize: '0.6875rem', fontWeight: 600, padding: '0.125rem 0.375rem', borderRadius: '3px', background: 'var(--bg-primary)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '3px' }}>
                              <FileText size={10} /> Note Added
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Input details form (for New Customers or to Edit fields) */}
              {phone.length >= 3 && !searchResults.length && !isSearching && (
                <div className="animate-slide-up" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>

                  {/* Name and Birthday button (only show inputs if not selected existing customer, or let them update it) */}
                  {!existingCustomer && (
                    <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                      <div className="auth-field" style={{ flex: 1, margin: 0 }}>
                        <label className="auth-label">Customer Name</label>
                        <input
                          type="text"
                          className="auth-input"
                          placeholder="Customer Name (Optional)"
                          value={name}
                          onChange={e => setName(e.target.value)}
                          style={{ fontSize: '0.9375rem', padding: '0.75rem 1rem' }}
                        />
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <label className="auth-label">Birthday</label>
                        {!hasDob ? (
                          <button
                            type="button"
                            onClick={() => setShowDobModal(true)}
                            style={{
                              background: 'var(--accent-secondary)',
                              color: 'var(--bg-primary)',
                              border: 'none',
                              borderRadius: 'var(--radius-md)',
                              padding: '0.82rem 1.25rem',
                              fontSize: '0.875rem',
                              fontWeight: 600,
                              display: 'flex',
                              alignItems: 'center',
                              gap: '0.375rem',
                              boxShadow: 'var(--shadow-md)',
                              cursor: 'pointer',
                              whiteSpace: 'nowrap'
                            }}
                          >
                            <Gift size={16} /> Add B'Day
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setShowDobModal(true)}
                            style={{
                              background: 'var(--bg-tertiary)',
                              color: 'var(--text-primary)',
                              border: '1px solid var(--border-color)',
                              borderRadius: 'var(--radius-md)',
                              padding: '0.82rem 1.25rem',
                              fontSize: '0.875rem',
                              fontWeight: 600,
                              display: 'flex',
                              alignItems: 'center',
                              gap: '0.375rem',
                              cursor: 'pointer',
                              whiteSpace: 'nowrap'
                            }}
                          >
                            <Gift size={16} style={{ color: 'var(--accent-secondary)' }} />
                            {birthDay}/{birthMonth}{birthYear ? `/${birthYear}` : ''}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Gender Selector (only show if new customer) */}
                  {!existingCustomer && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      <label className="auth-label">Gender</label>
                      <div style={{ display: 'flex', gap: '0.5rem' }}>
                        {(['MALE', 'FEMALE', 'OTHER'] as const).map(g => {
                          const isActive = gender === g;
                          return (
                            <button
                              key={g}
                              type="button"
                              onClick={() => setGender(isActive ? '' : g)}
                              style={{
                                flex: 1,
                                padding: '0.625rem',
                                borderRadius: 'var(--radius-md)',
                                border: `1.5px solid ${isActive ? 'var(--accent-primary)' : 'var(--border-color)'}`,
                                background: isActive ? 'var(--accent-primary)' : 'transparent',
                                color: isActive ? 'var(--accent-primary-fg)' : 'var(--text-secondary)',
                                fontSize: '0.8125rem',
                                fontWeight: 600,
                                cursor: 'pointer',
                                transition: 'all 0.2s'
                              }}
                            >
                              {g === 'MALE' ? 'Male' : g === 'FEMALE' ? 'Female' : 'Other'}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Recall & Styling Settings Trigger Block */}
                  <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '0.875rem', marginTop: '0.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                    <button
                      type="button"
                      onClick={openRetentionModal}
                      className="btn btn-secondary btn-sm"
                      style={{
                        width: '100%',
                        borderRadius: 'var(--radius-md)',
                        padding: '0.625rem 0.875rem',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '0.375rem',
                        background: 'var(--bg-tertiary)',
                        fontSize: '0.8125rem',
                        fontWeight: 600
                      }}
                    >
                      <Tag size={14} style={{ color: 'var(--accent-secondary)' }} />
                      {canSetRecall ? (selectedTags.length > 0 || nextCallbackDate || noteText ? 'Edit Recall & Notes' : 'Recall & Notes...') : (noteText ? 'Edit Stylist Note' : 'Stylist Note...')}
                    </button>

                    {/* Quick Configured Summary Indicators */}
                    {(selectedTags.length > 0 || nextCallbackDate || noteText) && (
                      <div className="recall-summary-card animate-slide-up" onClick={openRetentionModal}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem', alignItems: 'center' }}>
                          {nextCallbackDate && (
                            <span style={{ fontSize: '0.75rem', fontWeight: 700, padding: '0.25rem 0.5rem', borderRadius: '4px', background: 'var(--accent-secondary-light)', color: 'var(--accent-secondary)', border: '1px solid rgba(155, 133, 102, 0.2)', display: 'flex', alignItems: 'center', gap: '3px' }}>
                              <Calendar size={11} /> Recall: {nextCallbackDate}
                            </span>
                          )}
                          {selectedTags.map(tag => (
                            <span key={tag} style={{ fontSize: '0.75rem', fontWeight: 600, padding: '0.25rem 0.5rem', borderRadius: '4px', background: 'var(--bg-primary)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}>
                              #{tag}
                            </span>
                          ))}
                          {noteText.trim() && (
                            <span style={{ fontSize: '0.75rem', fontWeight: 600, padding: '0.25rem 0.5rem', borderRadius: '4px', background: 'var(--bg-primary)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '3px' }}>
                              <FileText size={11} /> Formula Added
                            </span>
                          )}
                        </div>
                        <Plus size={14} style={{ color: 'var(--text-tertiary)' }} />
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Action Buttons */}
              <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.5rem' }}>
                <button
                  type="button"
                  onClick={handleGenerateDraft}
                  disabled={isSaving || phone.length !== 10}
                  aria-busy={savingAction === 'draft'}
                  className="btn btn-secondary"
                  style={{ flex: 1, padding: '1rem', borderRadius: 'var(--radius-md)', justifyContent: 'center', fontWeight: 600 }}
                >
                  {savingAction === 'draft' ? <Loader2 size={18} className="auth-spinner" aria-label="Generating draft" /> : 'Generate Draft'}
                </button>
                <button
                  type="button"
                  onClick={handleProceedToServices}
                  disabled={isSaving || phone.length !== 10}
                  aria-busy={savingAction === 'addServices'}
                  className="btn btn-primary"
                  style={{ flex: 1, padding: '1rem', borderRadius: 'var(--radius-md)', justifyContent: 'center', fontWeight: 700 }}
                >
                  {savingAction === 'addServices' ? <Loader2 size={18} className="auth-spinner" aria-label="Adding services" /> : 'Add Services'}
                </button>
              </div>
            </div>
          </section>
        )}

        {/* ─── STEP 2: SERVICE SELECTION ─── */}
        {step === 'services' && (
          <section className="animate-slide-up" style={{ position: 'relative', zIndex: 10, marginTop: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem' }}>
              <h3 className="h3" style={{ fontSize: '1.125rem', display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0 }}>
                <Scissors size={18} className="text-primary" /> Service Menu
              </h3>
              <button onClick={() => setShowCustomService(!showCustomService)} className="btn btn-secondary btn-sm" style={{ padding: '0.375rem 0.75rem', borderRadius: 'var(--radius-full)' }}>
                {showCustomService ? <X size={14} /> : <Plus size={14} />} Custom
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: '0.75rem', marginBottom: '1.5rem' }}>
              {loadingCatalog ? (
                [1, 2, 3, 4, 5, 6].map((n) => (
                  <div
                    key={n}
                    className="glass-panel"
                    style={{
                      padding: '0.875rem 1rem',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.625rem',
                      pointerEvents: 'none'
                    }}
                  >
                    <div className="skeleton-pulse skeleton-text" style={{ width: '80%', height: '0.875rem', borderRadius: '4px' }} />
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.25rem' }}>
                      <div className="skeleton-pulse skeleton-text" style={{ width: '40%', height: '1rem', borderRadius: '4px' }} />
                    </div>
                  </div>
                ))
              ) : catalog.map(item => {
                const selectedCount = selectedServices.filter(s => s.catalogItemId === item.id).length;
                return (
                  <div
                    key={item.id}
                    onClick={() => { if (selectedCount === 0) handleAddCatalogItem(item); }}
                    className="glass-panel"
                    style={{
                      padding: '0.875rem 1rem',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.625rem',
                      cursor: selectedCount === 0 ? 'pointer' : 'default',
                      border: `1px solid ${selectedCount > 0 ? 'var(--accent-secondary)' : 'transparent'}`,
                      background: selectedCount > 0 ? 'var(--bg-tertiary)' : undefined,
                      transition: 'all 0.2s',
                      position: 'relative',
                      overflow: 'hidden'
                    }}
                    onMouseOver={(e) => { if (selectedCount === 0) e.currentTarget.style.borderColor = 'var(--accent-secondary)'; }}
                    onMouseOut={(e) => { e.currentTarget.style.borderColor = selectedCount > 0 ? 'var(--accent-secondary)' : 'transparent'; }}
                  >
                    <div style={{ position: 'absolute', top: '-10px', right: '-10px', width: '40px', height: '40px', background: 'var(--accent-primary-light)', borderRadius: '50%', opacity: 0.5, pointerEvents: 'none' }} />

                    <span style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.3, zIndex: 1, paddingRight: '0.25rem' }}>{item.name}</span>

                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', zIndex: 1 }}>
                      <span style={{ fontSize: '1rem', color: 'var(--accent-primary)', fontWeight: 700 }}>₹{item.default_price}</span>

                      {selectedCount > 0 && (
                        <div className="animate-slide-up" style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); handleRemoveOneCatalogItem(item.id); }}
                            style={{
                              width: '20px', height: '20px', borderRadius: 'var(--radius-full)',
                              border: '1px solid var(--border-color)', background: 'var(--bg-secondary)',
                              color: 'var(--text-secondary)', display: 'flex', alignItems: 'center',
                              justifyContent: 'center', cursor: 'pointer', padding: 0,
                              fontSize: '13px', lineHeight: 1, flexShrink: 0
                            }}
                          >&minus;</button>
                          <span style={{
                            minWidth: '14px', textAlign: 'center',
                            fontSize: '0.75rem', fontWeight: 500,
                            color: 'var(--text-secondary)', letterSpacing: '0.01em'
                          }}>{selectedCount}</span>
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); handleAddCatalogItem(item); }}
                            style={{
                              width: '20px', height: '20px', borderRadius: 'var(--radius-full)',
                              border: '1px solid var(--border-color)', background: 'var(--bg-secondary)',
                              color: 'var(--text-secondary)', display: 'flex', alignItems: 'center',
                              justifyContent: 'center', cursor: 'pointer', padding: 0,
                              fontSize: '13px', lineHeight: 1, flexShrink: 0
                            }}
                          >+</button>
                        </div>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            {/* Custom Service Input */}
            {showCustomService && (
              <form onSubmit={handleAddCustom} className="glass-panel animate-slide-up" style={{ padding: '1.25rem', marginBottom: '1.5rem', border: '1px solid var(--accent-primary-light)' }}>
                <div style={{ display: 'flex', gap: '0.75rem', marginBottom: '0.75rem' }}>
                  <input type="text" placeholder="Service Name" className="auth-input" value={customName} onChange={e => setCustomName(e.target.value)} style={{ flex: 1 }} autoFocus />
                  <div style={{ position: 'relative', width: '100px' }}>
                    <IndianRupee size={14} style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)' }} />
                    <input type="number" placeholder="Price" className="auth-input" value={customPrice} onChange={e => setCustomPrice(e.target.value)} style={{ width: '100%', paddingLeft: '1.75rem' }} />
                  </div>
                </div>
                <button type="submit" className="btn btn-primary" style={{ width: '100%', padding: '0.75rem' }}>Add to Bill</button>
              </form>
            )}

            {/* Selected Services Bill */}
            {selectedServices.length > 0 && (
              <div className="glass-panel" style={{ padding: '1rem', border: '1px solid var(--border-color)', marginBottom: '2rem' }}>
                <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.75rem' }}>Current Bill Items</div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {selectedServices.map(service => (
                    <div key={service.id} style={{ display: 'flex', flexDirection: 'column', gap: '0.625rem', padding: '0.75rem 0', borderBottom: '1px dashed var(--border-color)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span style={{ fontSize: '0.9375rem', fontWeight: 600, color: 'var(--text-primary)' }}>{service.name}</span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                          <div style={{ position: 'relative', width: '85px' }}>
                            <IndianRupee size={12} style={{ position: 'absolute', left: '0.5rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)' }} />
                            <input type="number" value={service.price} onChange={(e) => handleUpdatePrice(service.id, e.target.value)} className="auth-input" style={{ padding: '0.375rem 0.5rem 0.375rem 1.5rem', fontSize: '1rem', width: '100%', textAlign: 'right', background: 'var(--bg-tertiary)', border: 'none', borderRadius: 'var(--radius-sm)' }} />
                          </div>
                          <button onClick={() => handleRemoveService(service.id)} style={{ background: 'var(--bg-tertiary)', border: 'none', color: 'var(--error-color)', padding: '0.375rem', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>
                            <X size={16} />
                          </button>
                        </div>
                      </div>

                      {/* Staff Selector */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', alignSelf: 'flex-start' }}>
                        <div style={{ padding: '0.25rem', borderRadius: 'var(--radius-full)', background: 'var(--accent-primary-light)', color: 'var(--accent-primary)', display: 'flex' }}>
                          <User size={12} />
                        </div>
                        <div style={{ position: 'relative' }}>
                          <select
                            value={service.staffId}
                            onChange={(e) => handleUpdateStaff(service.id, e.target.value)}
                            style={{
                              padding: '0.25rem 1.25rem 0.25rem 0.25rem',
                              fontSize: '0.75rem',
                              fontWeight: 600,
                              background: 'transparent',
                              border: 'none',
                              color: 'var(--text-secondary)',
                              appearance: 'none',
                              WebkitAppearance: 'none',
                              cursor: 'pointer',
                              outline: 'none'
                            }}
                          >
                            {staffMembers.map(staff => (
                              <option key={staff.id} value={staff.id}>{staff.name}</option>
                            ))}
                          </select>
                          <svg style={{ position: 'absolute', right: '0', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)', pointerEvents: 'none', width: 12, height: 12 }} fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7"></path></svg>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '1rem', marginTop: '0.5rem' }}>
                  <span style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--accent-secondary)' }}>Apply Discount {activeOffers.length > 0 ? `(${activeOffers.length} offers available)` : '(No offers available)'}</span>
                  <div style={{ position: 'relative', width: '100px' }}>
                    <IndianRupee size={12} style={{ position: 'absolute', left: '0.5rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--accent-secondary)' }} />
                    <input type="number" value={discount} onChange={(e) => setDiscount(e.target.value)} className="auth-input" placeholder="0" style={{ padding: '0.375rem 0.5rem 0.375rem 1.5rem', fontSize: '1rem', width: '100%', textAlign: 'right', border: '1px solid var(--accent-secondary-light)', color: 'var(--accent-secondary)', background: 'var(--accent-secondary-light)', borderRadius: 'var(--radius-sm)' }} />
                  </div>
                </div>
              </div>
            )}

            {appliedOffer && (
              <div className="applied-offer-banner animate-slide-up" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'var(--primary-color-10, #eff6ff)', color: 'var(--primary-color)', padding: '0.75rem 1rem', borderRadius: '8px', border: '1px solid #bfdbfe', marginTop: '1rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <Gift size={18} />
                  <span style={{ fontWeight: 500 }}>{appliedOffer.title} Applied!</span>
                  <span style={{ fontSize: '0.875rem' }}>(-₹{autoDiscountAmount.toFixed(2)})</span>
                </div>
                <button
                  onClick={() => { setRemovedOfferId(appliedOffer.id); setAppliedOffer(null); }}
                  style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: 'var(--primary-color)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                  title="Remove Offer"
                >
                  <X size={16} />
                </button>
              </div>
            )}
          </section>
        )}

        {/* ─── STEP 3: COLLECT PAYMENT ─── */}
        {step === 'charge' && (
          <section className="animate-slide-up" style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
            <div className="glass-panel" style={{ padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              <div style={{ borderBottom: '1px solid var(--border-color)', paddingBottom: '1rem' }}>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Customer Profile</span>
                <h3 style={{ margin: '0.25rem 0 0.125rem 0', fontSize: '1.125rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                  {existingCustomer?.full_name || 'Walk-in Customer'}
                </h3>
                <p style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--text-secondary)' }}>
                  Mobile: +91 {existingCustomer?.phone_number}
                </p>
              </div>

              <div>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Summary of Bill</span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '0.5rem' }}>
                  {selectedServices.map(s => (
                    <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.875rem', color: 'var(--text-secondary)' }}>
                      <span>{s.name}</span>
                      <span>₹{s.price}</span>
                    </div>
                  ))}
                  {discountAmount > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.875rem', color: 'var(--accent-secondary)', fontWeight: 600 }}>
                      <span>Discount</span>
                      <span>-₹{discountAmount}</span>
                    </div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '1rem', color: 'var(--text-primary)', fontWeight: 700, borderTop: '1px dashed var(--border-color)', paddingTop: '0.5rem', marginTop: '0.25rem' }}>
                    <span>Amount Due</span>
                    <span>₹{totalAmount}</span>
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}
      </main>

      {/* DOB MODAL (Bottom Sheet) */}
      {showDobModal && createPortal(
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowDobModal(false); }} style={{ alignItems: 'flex-end', padding: 0 }}>
          <div className="modal-content animate-slide-up" style={{ borderBottomLeftRadius: 0, borderBottomRightRadius: 0, margin: 0, width: '100%', padding: '1.5rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--accent-secondary)' }}>
                <Gift size={20} />
                <h3 className="h3" style={{ margin: 0 }}>Add Birthday</h3>
              </div>
              <button className="modal-close" onClick={() => setShowDobModal(false)}><X size={20} /></button>
            </div>

            <p className="text-small" style={{ marginBottom: '1.25rem', color: 'var(--text-tertiary)' }}>Keep track of birthdays to offer special discounts and build loyalty.</p>

            <div style={{ display: 'flex', gap: '0.75rem', marginBottom: '1.5rem' }}>
              <div className="auth-field" style={{ flex: 1 }}>
                <label className="auth-label">Day</label>
                <input type="number" min="1" max="31" placeholder="DD" className="auth-input" value={birthDay} onChange={e => setBirthDay(e.target.value)} />
              </div>
              <div className="auth-field" style={{ flex: 1.5 }}>
                <label className="auth-label">Month</label>
                <select className="auth-input auth-select" value={birthMonth} onChange={e => setBirthMonth(e.target.value)}>
                  <option value="">Select</option>
                  {MONTHS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
              </div>
              <div className="auth-field" style={{ flex: 1 }}>
                <label className="auth-label">Year <span style={{ opacity: 0.5 }}>(Opt)</span></label>
                <input type="number" placeholder="YYYY" className="auth-input" value={birthYear} onChange={e => setBirthYear(e.target.value)} />
              </div>
            </div>
            <button className="btn btn-primary" style={{ width: '100%', padding: '0.875rem', fontSize: '1rem' }} onClick={() => setShowDobModal(false)}>
              Save Birthday
            </button>
          </div>
        </div>,
        document.body
      )}

      {/* STICKY BILLING BAR (For Step 2 and Step 3) */}
      {(step === 'services' || step === 'charge') && (
        <div style={{
          position: 'fixed', bottom: 0, left: 0, right: 0,
          padding: '1rem 1.25rem',
          paddingBottom: 'calc(1rem + env(safe-area-inset-bottom))',
          display: 'flex',
          flexDirection: 'column',
          gap: '1rem',
          boxShadow: '0 -10px 40px rgba(0,0,0,0.3)',
          zIndex: 100,
          borderTop: '1px solid var(--border-color)',
          background: 'var(--header-bg)',
          backdropFilter: 'blur(12px)',
          WebkitBackdropFilter: 'blur(12px)'
        }}>
          {/* Payment Methods (Step 3 only) */}
          {step === 'charge' && (
            <div className="animate-slide-up">
              {renderPaymentSection()}
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.5px', fontWeight: 700 }}>Total Payable</span>
              <div style={{ display: 'flex', alignItems: 'center', color: 'var(--text-primary)' }}>
                <IndianRupee size={22} style={{ marginTop: '2px' }} />
                <span style={{ fontSize: '2rem', fontWeight: 800, lineHeight: 1, letterSpacing: '-0.03em' }}>{totalAmount.toFixed(2)}</span>
              </div>
            </div>
            {step === 'services' ? (
              <button
                className="btn btn-primary"
                onClick={handleSaveServices}
                disabled={isSaving || selectedServices.length === 0}
                style={{
                  flex: 1, padding: '1.125rem', fontSize: '1.25rem', fontWeight: 700,
                  justifyContent: 'center', borderRadius: 'var(--radius-full)',
                  boxShadow: isSaving || selectedServices.length === 0 ? 'none' : 'var(--shadow-glow)',
                  transform: isSaving || selectedServices.length === 0 ? 'none' : 'translateY(-2px)',
                  transition: 'all 0.2s'
                }}
              >
                {isSaving ? <Loader2 size={24} className="auth-spinner" /> : `PROCEED`}
              </button>
            ) : (
              <button
                className="btn btn-primary"
                onClick={handleFinalCharge}
                disabled={isSaving || (isSplitPayment && !splitPaymentBalanced)}
                style={{
                  flex: 1, padding: '1.125rem', fontSize: '1.25rem', fontWeight: 700,
                  justifyContent: 'center', borderRadius: 'var(--radius-full)',
                  boxShadow: isSaving ? 'none' : 'var(--shadow-glow)',
                  transform: isSaving ? 'none' : 'translateY(-2px)',
                  transition: 'all 0.2s'
                }}
              >
                {isSaving ? <Loader2 size={24} className="auth-spinner" /> : `CHARGE`}
              </button>
            )}
          </div>
        </div>
      )}
      {renderRetentionSettingsModal()}
      {renderHistoryModal()}
    </div>
  );
}
