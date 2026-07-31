import { useState, useEffect, useMemo } from 'react';
import { supabase } from '../lib/supabase';
import { 
  Search, MessageCircle, Clock, IndianRupee, Sparkles, X, UserX, Phone, 
  TrendingUp, Calendar, Zap, Loader2, Star, Repeat, Timer, Megaphone, 
  Coins, Users, History, CheckSquare, Square, CheckCircle2, ArrowRight, Tag,
  Store
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { getWhatsAppSettings, getWhatsAppPermissions, type WhatsAppSettings, type WhatsAppPermissions } from '../services/whatsappService';
import { fetchBranchSlug } from '../services/bookingSetupService';
import './customers.css';

interface InvoiceLineItem {
  item_name: string;
  unit_price?: number;
}

interface Invoice {
  id: string;
  total_amount: number;
  created_at: string;
  status: string;
  invoice_line_items: InvoiceLineItem[];
}

interface Customer {
  id: string;
  full_name: string;
  phone_number: string;
  last_visit_date: string | null;
  birth_month: number | null;
  birth_day: number | null;
  invoices: Invoice[];
  ltv: number;
  totalVisits: number;
  favService: string;
  mostExpensiveService: string;
  mostExpensiveServicePrice: number;
  avgVisitInterval: string;
  joinedDaysAgo: number | null;
}

export default function CustomersPage() {
  const { workspace } = useAuth();
  const orgId = workspace?.orgId || 'default';

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSegment, setActiveSegment] = useState<'ALL' | 'TOP' | 'SLIPPING' | 'BIRTHDAYS' | 'REGULARS'>('ALL');
  
  // Profile Bottom Sheet
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [showHistoryPanel, setShowHistoryPanel] = useState(false);
  
  // AI Message State
  const [aiGoal, setAiGoal] = useState('Bring them back');
  const [aiOffer, setAiOffer] = useState('No Discount');
  const [aiMessage, setAiMessage] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);

  // Tab Navigation: 'DIRECTORY' or 'CAMPAIGNS' or 'PROMOTIONS'
  const [activeTab, setActiveTab] = useState<'DIRECTORY' | 'CAMPAIGNS'>('DIRECTORY');

  // Active Promotions State
  interface Promotion {
    id: string;
    name: string;
    start_date: string;
    end_date: string;
    is_active: boolean;
    campaign_offers: {
      id: string;
      title: string;
      discount_type: 'PERCENTAGE' | 'FLAT';
      discount_value: number;
      applies_to_all_services: boolean;
      invoices: { count: number }[];
    }[];
  }
  const [promotions, setPromotions] = useState<Promotion[]>([]);
  const [loadingPromos, setLoadingPromos] = useState(false);
  const [catalogItems, setCatalogItems] = useState<{id: string, name: string}[]>([]);

  const [waSettings, setWaSettings] = useState<WhatsAppSettings | null>(null);
  const [waPerms, setWaPerms] = useState<WhatsAppPermissions | null>(null);
  const [branchSlug, setBranchSlug] = useState<string | null>(null);
  

  useEffect(() => {
    async function loadWASetup() {
      let targetBranchId = workspace?.branchId;
      if (!targetBranchId && workspace?.orgId && workspace.orgId !== 'default') {
        try {
          const { data } = await supabase.from('branches').select('id').eq('org_id', workspace.orgId).limit(1).maybeSingle();
          if (data) targetBranchId = data.id;
        } catch (e) {
          console.error('Failed to fallback branch lookup', e);
        }
      }

      if (targetBranchId) {
        const perms = await getWhatsAppPermissions(targetBranchId);
        const settings = await getWhatsAppSettings(targetBranchId);
        setWaPerms(perms);
        setWaSettings(settings);

        try {
          const slug = await fetchBranchSlug(targetBranchId);
          setBranchSlug(slug);
        } catch (e) {
          console.error("Failed to load booking info:", e);
        }
      }
    }
    loadWASetup();
  }, [workspace?.branchId, workspace?.orgId]);

  useEffect(() => {
    if (activeTab === 'CAMPAIGNS') {
      fetchPromotions();
      fetchCatalogItems();
    }
  }, [activeTab, orgId]);

  async function fetchCatalogItems() {
    if (!orgId || orgId === 'default') return;
    const { data } = await supabase.from('catalog_items').select('id, name').eq('org_id', orgId);
    if (data) setCatalogItems(data);
  }

  async function fetchPromotions() {
    if (!orgId || orgId === 'default') return;
    setLoadingPromos(true);
    const { data, error } = await supabase
      .from('active_campaigns')
      .select(`
        id, name, start_date, end_date, is_active,
        campaign_offers (
          id, title, discount_type, discount_value, applies_to_all_services,
          invoices:invoices(count)
        )
      `)
      .eq('org_id', orgId)
      .order('created_at', { ascending: false });
    
    if (!error && data) {
      setPromotions(data as any[]);
    }
    setLoadingPromos(false);
  }

  const handleTogglePromo = async (id: string, currentStatus: boolean) => {
    await supabase.from('active_campaigns').update({ is_active: !currentStatus }).eq('id', id);
    fetchPromotions();
  };

    const [applyToWalkins, setApplyToWalkins] = useState(false);
  const [promoAudience, setPromoAudience] = useState<'ALL' | 'TARGETED'>('ALL');
  const [promoStartDate, setPromoStartDate] = useState('');
  const [promoEndDate, setPromoEndDate] = useState('');
  const [promoDiscountType, setPromoDiscountType] = useState<'PERCENTAGE' | 'FLAT'>('PERCENTAGE');
  const [promoDiscountValue, setPromoDiscountValue] = useState('');
  const [promoAppliesToAllServices, setPromoAppliesToAllServices] = useState(true);
  const [promoSelectedServiceIds, setPromoSelectedServiceIds] = useState<string[]>([]);

  // Campaigns & Offers States
  const [campaignStep, setCampaignStep] = useState<1 | 2 | 3 | 4>(1); // 1: Type, 2: Target/Message, 3: Channel/Send, 4: Success
  const [selectedOfferType, setSelectedOfferType] = useState<'BIRTHDAY' | 'CALLBACK' | 'CUSTOM' | null>(null);
  
  // Custom Campaign Inputs
  const [customCampaignName, setCustomCampaignName] = useState('');
  const [customCampaignOffer, setCustomCampaignOffer] = useState('');
  const [customCampaignMessage, setCustomCampaignMessage] = useState('Hi {name}! Special offer just for you: {offer}. Valid this week only. Book now!');
  const [birthdayCampaignMessage, setBirthdayCampaignMessage] = useState('Hi {name}! 🎉 Wishing you a spectacular birthday month! Treat yourself to a relaxing session at our salon this month with a special birthday discount of 20% off all services. Book now!');
  const [callbackCampaignMessage, setCallbackCampaignMessage] = useState('Hi {name}! We noticed it has been over 40 days since your last visit. We miss you! Here is a special flat ₹150 off on your next visit to welcome you back. Valid this week only! Book now!');

  // Recommended Targets
  const [recommendedCustomers, setRecommendedCustomers] = useState<Customer[]>([]);
  const [selectedTargetIds, setSelectedTargetIds] = useState<string[]>([]);
  const [targetSearchQuery, setTargetSearchQuery] = useState('');
  const [spamFilteredCount, setSpamFilteredCount] = useState(0);
  
  // Channel Selection: 'AUTOMATED' | 'MANUAL'
  const [deliveryChannel, setDeliveryChannel] = useState<'AUTOMATED' | 'MANUAL'>('MANUAL');

  // Credits System
  const [credits, setCredits] = useState<number>(120);

  // Recharge modal / state
  const [showRechargeModal, setShowRechargeModal] = useState(false);

  // Active Campaign State (Manual Process Tracking)
  interface ActiveCampaignTarget {
    customerId: string;
    customerName: string;
    phoneNumber: string;
    message: string;
    sent: boolean;
    sentAt?: string;
  }
  interface ActiveCampaign {
    type: 'BIRTHDAY' | 'CALLBACK' | 'CUSTOM';
    title: string;
    messageTemplate: string;
    targets: ActiveCampaignTarget[];
    totalTargets: number;
    sentCount: number;
    channel: 'AUTOMATED' | 'MANUAL';
    dateLaunched: string;
    completed: boolean;
  }
  const [activeCampaign, setActiveCampaign] = useState<ActiveCampaign | null>(null);
  
  // Success report (for step 4)
  const [lastCompletedCampaign, setLastCompletedCampaign] = useState<ActiveCampaign | null>(null);

  // Campaign History
  const [campaignHistory, setCampaignHistory] = useState<ActiveCampaign[]>([]);

  // DB Delivery Logs (for synced spam filters and exclusions)
  const [dbDeliveryLogs, setDbDeliveryLogs] = useState<any[]>([]);

  async function fetchCampaignLogs() {
    if (!orgId || orgId === 'default') return;
    const { data, error } = await supabase
      .from('campaign_delivery_logs')
      .select('customer_id, campaign_type, sent_at')
      .eq('org_id', orgId);
      
    if (error) {
      console.error('Error fetching campaign logs:', error);
      return;
    }
    setDbDeliveryLogs(data || []);
  }

  useEffect(() => {
    fetchCampaignLogs();
  }, [orgId]);

  const logCampaignDelivery = async (
    customerId: string, 
    type: 'BIRTHDAY' | 'CALLBACK' | 'CUSTOM',
    customOffer?: string
  ) => {
    if (!workspace?.orgId || workspace.orgId === 'default') return;
    
    const offerDetails = customOffer || (type === 'BIRTHDAY' 
      ? '20% Off' 
      : type === 'CALLBACK' 
        ? 'Flat ₹150' 
        : customCampaignOffer || 'Special Offer');

    const { error } = await supabase
      .from('campaign_delivery_logs')
      .insert({
        org_id: workspace.orgId,
        branch_id: workspace.branchId || null,
        customer_id: customerId,
        campaign_type: type,
        offer_details: offerDetails,
        sent_at: new Date().toISOString()
      });

    if (error) {
      console.error('Error logging campaign delivery:', error);
    } else {
      fetchCampaignLogs();
    }
  };

  const logBulkCampaignDelivery = async (
    customerIds: string[], 
    type: 'BIRTHDAY' | 'CALLBACK' | 'CUSTOM'
  ) => {
    if (!workspace?.orgId || workspace.orgId === 'default' || customerIds.length === 0) return;
    
    const offerDetails = type === 'BIRTHDAY' 
      ? '20% Off' 
      : type === 'CALLBACK' 
        ? 'Flat ₹150' 
        : customCampaignOffer || 'Special Offer';

    const logRows = customerIds.map(id => ({
      org_id: workspace.orgId,
      branch_id: workspace.branchId || null,
      customer_id: id,
      campaign_type: type,
      offer_details: offerDetails,
      sent_at: new Date().toISOString()
    }));

    const { error } = await supabase
      .from('campaign_delivery_logs')
      .insert(logRows);

    if (error) {
      console.error('Error logging bulk campaign delivery:', error);
    } else {
      fetchCampaignLogs();
    }
  };

  // Persistent Storage Synchronizer
  useEffect(() => {
    if (!orgId) return;

    // Load credits
    const savedCredits = localStorage.getItem(`salon_credits_${orgId}`);
    if (savedCredits !== null) {
      setCredits(Number(savedCredits));
    } else {
      localStorage.setItem(`salon_credits_${orgId}`, '120');
      setCredits(120);
    }

    // Load active manual campaign
    const savedActiveCampaign = localStorage.getItem(`salon_active_campaign_${orgId}`);
    if (savedActiveCampaign) {
      try {
        const parsed = JSON.parse(savedActiveCampaign);
        setActiveCampaign(parsed);
        setActiveTab('CAMPAIGNS');
        setCampaignStep(3);
      } catch (e) {
        console.error('Failed to parse saved active campaign', e);
      }
    } else {
      setActiveCampaign(null);
    }

    // Load campaign history
    const savedHistory = localStorage.getItem(`salon_campaign_history_${orgId}`);
    if (savedHistory) {
      try {
        setCampaignHistory(JSON.parse(savedHistory));
      } catch (e) {
        console.error('Failed to parse campaign history', e);
      }
    } else {
      setCampaignHistory([]);
    }
  }, [orgId]);

  useEffect(() => {
    fetchCustomers();
  }, []);

  async function fetchCustomers() {
    setLoading(true);
    const { data, error } = await supabase
      .from('customers')
      .select(`
        id, full_name, phone_number, last_visit_date, birth_month, birth_day,
        invoices (
          id, total_amount, created_at, status,
          invoice_line_items ( item_name, unit_price )
        )
      `);

    if (error) {
      console.error('Error fetching customers:', error);
      setLoading(false);
      return;
    }

    const processed: Customer[] = (data || []).map((c: any) => {
      const validInvoices = c.invoices?.filter((i: any) => i.status === 'COMPLETED') || [];
      // Sort invoices newest first
      validInvoices.sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

      const ltv = validInvoices.reduce((sum: number, inv: any) => sum + Number(inv.total_amount), 0);
      const totalVisits = validInvoices.length;
      
      const serviceCounts: Record<string, number> = {};
      const serviceRecency: Record<string, number> = {};
      let maxServicePrice = 0;
      let mostExpensiveService = 'N/A';
      
      validInvoices.forEach((inv: any, index: number) => {
        inv.invoice_line_items?.forEach((item: any) => {
          if (!item.item_name) return;
          serviceCounts[item.item_name] = (serviceCounts[item.item_name] || 0) + 1;
          if (serviceRecency[item.item_name] === undefined) {
             serviceRecency[item.item_name] = index;
          }
          
          const price = Number(item.unit_price) || 0;
          if (price > maxServicePrice) {
            maxServicePrice = price;
            mostExpensiveService = item.item_name;
          }
        });
      });
      
      let favService = 'N/A';
      let maxCount = 0;
      let minRecency = Infinity;
      
      for (const [srv, count] of Object.entries(serviceCounts)) {
        if (count > maxCount || (count === maxCount && serviceRecency[srv] < minRecency)) {
          maxCount = count;
          minRecency = serviceRecency[srv];
          favService = srv;
        }
      }

      let avgVisitInterval = 'N/A';
      if (validInvoices.length > 1) {
        const firstVisit = new Date(validInvoices[validInvoices.length - 1].created_at).getTime();
        const lastVisit = new Date(validInvoices[0].created_at).getTime();
        const diffMs = lastVisit - firstVisit;
        const diffDays = Math.round(diffMs / (1000 * 3600 * 24));
        const avgDays = Math.round(diffDays / (validInvoices.length - 1));
        if (avgDays < 30) {
          avgVisitInterval = `${avgDays} day${avgDays !== 1 ? 's' : ''}`;
        } else {
          const months = (avgDays / 30).toFixed(1);
          avgVisitInterval = `${months} month${months !== '1.0' ? 's' : ''}`;
        }
      }

      let joinedDaysAgo: number | null = null;
      if (validInvoices.length > 0) {
        const firstVisit = new Date(validInvoices[validInvoices.length - 1].created_at).getTime();
        const now = new Date().getTime();
        joinedDaysAgo = Math.round((now - firstVisit) / (1000 * 3600 * 24));
      }

      return {
        ...c,
        invoices: validInvoices,
        ltv,
        totalVisits,
        favService,
        mostExpensiveService,
        mostExpensiveServicePrice: maxServicePrice,
        avgVisitInterval,
        joinedDaysAgo
      };
    });

    setCustomers(processed);
    setLoading(false);
  }

  const filteredCustomers = useMemo(() => {
    let result = customers;

    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      result = result.filter(c => 
        (c.full_name && c.full_name.toLowerCase().includes(q)) || 
        (c.phone_number && c.phone_number.includes(q))
      );
    }

    const now = new Date();
    const currentMonth = now.getMonth() + 1; 
    
    if (activeSegment === 'TOP') {
      result = [...result].sort((a, b) => b.ltv - a.ltv);
    } else if (activeSegment === 'SLIPPING') {
      const fortyFiveDaysAgo = new Date();
      fortyFiveDaysAgo.setDate(now.getDate() - 45);
      result = result.filter(c => {
        if (!c.last_visit_date) return false;
        return new Date(c.last_visit_date) < fortyFiveDaysAgo;
      });
    } else if (activeSegment === 'BIRTHDAYS') {
      result = result.filter(c => c.birth_month === currentMonth);
    } else if (activeSegment === 'REGULARS') {
      result = result.filter(c => c.totalVisits >= 3);
    }

    return result;
  }, [customers, searchQuery, activeSegment]);

  const getInitials = (name: string) => {
    if (!name) return '?';
    const parts = name.trim().split(' ');
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return name.substring(0, 2).toUpperCase();
  };

  const getDaysAgo = (dateStr: string | null) => {
    if (!dateStr) return 'Never';
    const diff = new Date().getTime() - new Date(dateStr).getTime();
    const days = Math.floor(diff / (1000 * 3600 * 24));
    if (days === 0) return 'Today';
    if (days === 1) return 'Yesterday';
    return `${days} days ago`;
  };

  const getBirthdayText = (month: number | null, day: number | null) => {
    if (!month || !day) return null;
    const today = new Date();
    today.setHours(0,0,0,0);
    const currentYear = today.getFullYear();
    let bday = new Date(currentYear, month - 1, day);
    
    if (bday.getTime() < today.getTime()) {
      bday = new Date(currentYear + 1, month - 1, day);
    }
    
    const diffTime = bday.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    
    if (diffDays === 0) return "Today! Send a wish! 🎉";
    if (diffDays === 1) return "Tomorrow! Plan an offer 🎁";
    if (diffDays <= 7) return `In ${diffDays} days! Send an early offer`;
    if (diffDays <= 30) return `In ${diffDays} days (${bday.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })})`;
    return bday.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
  };

  const handleGenerateMessage = () => {
    setIsGenerating(true);
    setTimeout(() => {
      const name = selectedCustomer?.full_name?.split(' ')[0] || 'there';
      let msg = '';
      
      if (aiGoal === 'Bring them back') {
        msg = `Hi ${name}! We noticed it's been a while since your last visit. Your hair deserves some love!`;
      } else if (aiGoal === 'Upsell a Service') {
        const srv = selectedCustomer?.favService !== 'N/A' ? selectedCustomer?.favService : 'service';
        msg = `Hi ${name}! Hope you're doing well. It's the perfect time to treat yourself to our premium ${srv}!`;
      } else if (aiGoal === 'Happy Birthday') {
        msg = `Happy Birthday ${name}! 🎉 Wishing you a fantastic year ahead from our team.`;
      }
      
      if (aiOffer === '10% Off') {
        msg += ` Come in this week and get 10% off your next visit. See you soon! 💇‍♀️`;
      } else if (aiOffer === '₹100 Flat Off') {
        msg += ` Come in this week and get a flat ₹100 off. See you soon! 💇‍♀️`;
      } else {
        msg += ` Book your appointment today! 💇‍♀️`;
      }
      
      setAiMessage(msg);
      setIsGenerating(false);
    }, 800); 
  };

  const sendManualWhatsApp = () => {
    if (!selectedCustomer) return;
    const text = encodeURIComponent(aiMessage || `Hi ${selectedCustomer.full_name?.split(' ')[0] || ''}, `);
    window.open(`https://wa.me/91${selectedCustomer.phone_number}?text=${text}`);
    
    // Log the direct single customer campaign delivery to DB
    let campaignType: 'BIRTHDAY' | 'CALLBACK' | 'CUSTOM' = 'CUSTOM';
    if (aiGoal === 'Happy Birthday') campaignType = 'BIRTHDAY';
    else if (aiGoal === 'Bring them back') campaignType = 'CALLBACK';

    logCampaignDelivery(selectedCustomer.id, campaignType, aiOffer || 'No Offer');
  };

  // ====================================================================
  // 📢 MARKETING CAMPAIGNS ACTION ENGINE
  // ====================================================================

  const handleSelectOfferType = (type: 'BIRTHDAY' | 'CALLBACK' | 'CUSTOM') => {
    setSelectedOfferType(type);
    
    // Dynamically calculate recommended customers based on offer type
    let recommended: Customer[] = [];
    const now = new Date();
    const currentYear = now.getFullYear();

    // Find spam exclusions based on campaignHistory and activeCampaign
    const fourteenDaysAgo = new Date();
    fourteenDaysAgo.setDate(now.getDate() - 14);

    const excludedIds14Days = new Set<string>();
    const excludedIdsBirthdayThisYear = new Set<string>();

    // 1. Check database logs
    dbDeliveryLogs.forEach(log => {
      const sentDate = new Date(log.sent_at);
      if (sentDate >= fourteenDaysAgo) {
        excludedIds14Days.add(log.customer_id);
      }
      if (log.campaign_type === 'BIRTHDAY' && sentDate.getFullYear() === currentYear) {
        excludedIdsBirthdayThisYear.add(log.customer_id);
      }
    });

    // 2. Check local history state as well (fallback or unsynced campaigns)
    const checkExclusions = (campaign: any) => {
      campaign.targets?.forEach((target: any) => {
        if (target.sent && target.sentAt) {
          const sentDate = new Date(target.sentAt);
          if (sentDate >= fourteenDaysAgo) {
            excludedIds14Days.add(target.customerId);
          }
          if (campaign.type === 'BIRTHDAY' && sentDate.getFullYear() === currentYear) {
            excludedIdsBirthdayThisYear.add(target.customerId);
          }
        }
      });
    };

    campaignHistory.forEach(checkExclusions);
    if (activeCampaign) checkExclusions(activeCampaign);

    let rawCount = 0;
    if (type === 'BIRTHDAY') {
      const currentMonth = now.getMonth() + 1; // 1-indexed
      const rawCandidates = customers.filter(c => c.birth_month === currentMonth);
      recommended = rawCandidates.filter(c => 
        !excludedIds14Days.has(c.id) &&
        !excludedIdsBirthdayThisYear.has(c.id)
      );
      rawCount = rawCandidates.length;
    } else if (type === 'CALLBACK') {
      const fortyDaysAgo = new Date();
      fortyDaysAgo.setDate(now.getDate() - 40);
      const rawCandidates = customers.filter(c => {
        if (!c.last_visit_date) return false;
        const visitDate = new Date(c.last_visit_date);
        return visitDate <= fortyDaysAgo;
      });
      recommended = rawCandidates.filter(c => !excludedIds14Days.has(c.id));
      rawCount = rawCandidates.length;
    } else {
      recommended = customers.filter(c => !excludedIds14Days.has(c.id));
      rawCount = customers.length;
    }

    setSpamFilteredCount(rawCount - recommended.length);
    setRecommendedCustomers(recommended);
    setSelectedTargetIds(recommended.map(c => c.id));
    setTargetSearchQuery('');
    setCampaignStep(2);
  };

  const handleToggleTarget = (id: string) => {
    setSelectedTargetIds(prev => 
      prev.includes(id) ? prev.filter(t => t !== id) : [...prev, id]
    );
  };

  const handleSelectAllTargets = (checked: boolean, filteredList: Customer[]) => {
    if (checked) {
      const filteredIds = filteredList.map(c => c.id);
      setSelectedTargetIds(prev => {
        const unique = new Set([...prev, ...filteredIds]);
        return Array.from(unique);
      });
    } else {
      const filteredIds = filteredList.map(c => c.id);
      setSelectedTargetIds(prev => prev.filter(id => !filteredIds.includes(id)));
    }
  };

  const handleStartCampaign = async () => {
    if (selectedTargetIds.length === 0) return;

    const nowStr = new Date().toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });

    const campaignTitle = selectedOfferType === 'BIRTHDAY'
      ? '🎂 Birthday Month Campaign'
      : selectedOfferType === 'CALLBACK'
        ? '🔄 Win-Back Callback Campaign'
        : customCampaignName || 'Custom Offer Campaign';

    // Generate specific customized message targets
    const campaignTargets = selectedTargetIds.map(id => {
      const cust = customers.find(c => c.id === id)!;
      const fullName = cust.full_name?.trim() || 'Valued Customer';
      const firstName = fullName.split(' ')[0];
      
      let customizedMsg = '';
      if (selectedOfferType === 'BIRTHDAY') {
        customizedMsg = birthdayCampaignMessage
          .replace(/{name}/g, firstName);
      } else if (selectedOfferType === 'CALLBACK') {
        customizedMsg = callbackCampaignMessage
          .replace(/{name}/g, firstName);
      } else {
        customizedMsg = customCampaignMessage
          .replace(/{name}/g, firstName)
          .replace(/{offer}/g, customCampaignOffer || 'special discount');
      }

      let templateBody = customizedMsg
        .replace(/^Hi\s+[^!\n,]+[!\n,]\s*(?:🎉)?\s*/i, '') // strip "Hi Name! "
        .replace(/Book your appointment here:[\s\S]*/i, '') // strip trailing link
        .replace(/See you soon![\s\S]*/i, '') // strip trailing sign-off
        .trim();
        
      // WhatsApp template variables usually reject literal newlines
      templateBody = templateBody.replace(/\n/g, ' ');

      const bookingLink = branchSlug 
        ? `https://booking.hivance.app/${branchSlug}`
        : 'https://booking.hivance.app';

      return {
        customerId: id,
        customerName: fullName,
        phoneNumber: cust.phone_number,
        message: customizedMsg,
        templateVariables: [
           firstName,
           templateBody,
           bookingLink
        ],
        sent: false
      };
    });

    const campaignTemplate = selectedOfferType === 'BIRTHDAY'
      ? birthdayCampaignMessage
      : selectedOfferType === 'CALLBACK'
        ? callbackCampaignMessage
        : customCampaignMessage;

    const campaignObj = {
      type: selectedOfferType!,
      title: campaignTitle,
      messageTemplate: campaignTemplate,
      targets: campaignTargets,
      totalTargets: campaignTargets.length,
      sentCount: 0,
      channel: deliveryChannel,
      dateLaunched: nowStr,
      completed: false
    };

    
    if (applyToWalkins && orgId && orgId !== 'default') {
      const { data: campData, error: campErr } = await supabase
        .from('active_campaigns')
        .insert({
          org_id: orgId,
          branch_id: workspace?.branchId || null,
          name: campaignTitle,
          start_date: promoStartDate,
          end_date: promoEndDate,
          is_active: true
        })
        .select('id')
        .single();

      if (!campErr && campData) {
        const { data: offerData, error: offerErr } = await supabase
          .from('campaign_offers')
          .insert({
            campaign_id: campData.id,
            title: customCampaignOffer || 'Campaign Offer',
            discount_type: promoDiscountType,
            discount_value: parseFloat(promoDiscountValue),
            applies_to_all_services: promoAppliesToAllServices
          })
          .select('id')
          .single();
          
        if (!offerErr && offerData && !promoAppliesToAllServices && promoSelectedServiceIds.length > 0) {
          const offerServices = promoSelectedServiceIds.map(sid => ({
            offer_id: offerData.id,
            catalog_item_id: sid
          }));
          await supabase.from('offer_services').insert(offerServices);
        }
      }
      fetchPromotions();
    }

    if (deliveryChannel === 'AUTOMATED') {
      try {
        const bridgeUrl = import.meta.env.VITE_WHATSAPP_BRIDGE_URL || 'https://salonosxgemini.onrender.com/api/whatsapp';
        if (bridgeUrl) {
          const res = await fetch(`${bridgeUrl}/campaign/send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              targets: campaignTargets,
              branchId: workspace?.branchId,
              messageType: 'campaign'
            })
          });
          
          if (!res.ok) {
            const errData = await res.json();
            alert(`Campaign failed: ${errData.error || 'Unknown error'}`);
            return;
          }
        } else {
          console.warn('VITE_WHATSAPP_BRIDGE_URL is not set. Sending is mocked.');
        }

        // Deduct local credits for UI feel, but actual wallet is verified by backend
        const newCredits = credits - campaignTargets.length;
        setCredits(newCredits > 0 ? newCredits : 0);
        localStorage.setItem(`salon_credits_${orgId}`, String(newCredits > 0 ? newCredits : 0));

        const completedCampaign = {
          ...campaignObj,
          targets: campaignTargets.map(t => ({ ...t, sent: true, sentAt: new Date().toISOString() })),
          sentCount: campaignTargets.length,
          completed: true
        };

        const newHistory = [completedCampaign, ...campaignHistory];
        setCampaignHistory(newHistory);
        localStorage.setItem(`salon_campaign_history_${orgId}`, JSON.stringify(newHistory));

        setLastCompletedCampaign(completedCampaign);
        setCampaignStep(4);

        // Log bulk campaign delivery to Supabase database
        logBulkCampaignDelivery(selectedTargetIds, selectedOfferType!);
      } catch (err) {
        console.error('Failed to send campaign via bridge', err);
        alert('Error connecting to WhatsApp Bridge');
      }
    } else {
      setActiveCampaign(campaignObj);
      localStorage.setItem(`salon_active_campaign_${orgId}`, JSON.stringify(campaignObj));
      setCampaignStep(3);
    }
  };

  const handleSendManualWhatsAppTarget = (customerId: string) => {
    if (!activeCampaign) return;

    const updatedTargets = activeCampaign.targets.map(target => {
      if (target.customerId === customerId) {
        const text = encodeURIComponent(target.message);
        window.open(`https://wa.me/91${target.phoneNumber}?text=${text}`);
        
        // Log manual campaign delivery to Supabase database
        logCampaignDelivery(customerId, activeCampaign.type);

        return {
          ...target,
          sent: true,
          sentAt: new Date().toISOString()
        };
      }
      return target;
    });

    const sentCount = updatedTargets.filter(t => t.sent).length;
    const updatedCampaign = {
      ...activeCampaign,
      targets: updatedTargets,
      sentCount
    };

    setActiveCampaign(updatedCampaign);
    localStorage.setItem(`salon_active_campaign_${orgId}`, JSON.stringify(updatedCampaign));
  };

  const handleCancelCampaign = () => {
    if (window.confirm('Are you sure you want to cancel this campaign? All unsent message progress will be lost.')) {
      localStorage.removeItem(`salon_active_campaign_${orgId}`);
      setActiveCampaign(null);
      setCampaignStep(1);
    }
  };

  const handleCompleteCampaign = () => {
    if (!activeCampaign) return;

    const completedCampaign = {
      ...activeCampaign,
      completed: true
    };

    const newHistory = [completedCampaign, ...campaignHistory];
    setCampaignHistory(newHistory);
    localStorage.setItem(`salon_campaign_history_${orgId}`, JSON.stringify(newHistory));

    localStorage.removeItem(`salon_active_campaign_${orgId}`);
    setActiveCampaign(null);
    setLastCompletedCampaign(completedCampaign);
    setCampaignStep(4);
  };

  const handleRechargeCredits = () => {
    const newCredits = credits + 200;
    setCredits(newCredits);
    localStorage.setItem(`salon_credits_${orgId}`, String(newCredits));
    setShowRechargeModal(false);
    alert('🎉 Successfully recharged +200 Marketing Credits!');
  };

  const resetCampaignWizard = () => {
    setCampaignStep(1);
    setSelectedOfferType(null);
    setCustomCampaignName('');
    setCustomCampaignOffer('');
    setCustomCampaignMessage('Hi {name}! Special offer just for you: {offer}. Valid this week only. Book now!');
    setBirthdayCampaignMessage('Hi {name}! 🎉 Wishing you a spectacular birthday month! Treat yourself to a relaxing session at our salon this month with a special birthday discount of 20% off all services. Book now!');
    setCallbackCampaignMessage('Hi {name}! We noticed it has been over 40 days since your last visit. We miss you! Here is a special flat ₹150 off on your next visit to welcome you back. Valid this week only! Book now!');
    setSelectedTargetIds([]);
    setRecommendedCustomers([]);
    setSpamFilteredCount(0);
    setLastCompletedCampaign(null);
  };

  return (
    <div className="customers-page animate-fade-in">
      {/* TOP VIEW TOGGLE */}
      <div className="page-toggle-container">
        <button 
          className={`page-toggle-btn ${activeTab === 'DIRECTORY' ? 'active' : ''}`}
          onClick={() => setActiveTab('DIRECTORY')}
        >
          <Users size={16} /> Customer Directory
        </button>
        <button 
          className={`page-toggle-btn ${activeTab === 'CAMPAIGNS' ? 'active' : ''}`}
          onClick={() => setActiveTab('CAMPAIGNS')}
        >
          <Megaphone size={16} /> 
          Campaigns & Offers
          {activeCampaign && (
            <span className="page-toggle-badge animate-pulse">
              Active
            </span>
          )}
        </button>
        
      </div>

      {activeTab === 'DIRECTORY' ? (
        <>
          {/* SEARCH */}
          <div className="search-container">
            <Search className="search-icon" size={18} />
            <input 
              type="text" 
              className="search-input" 
              placeholder="Search by Name or Mobile Number..." 
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          {/* SMART SEGMENTS */}
          <div className="smart-segments">
            <button 
              className={`segment-chip ${activeSegment === 'ALL' ? 'active' : ''}`}
              onClick={() => setActiveSegment('ALL')}
            >
              All Customers
            </button>
            <button 
              className={`segment-chip ${activeSegment === 'TOP' ? 'active' : ''}`}
              onClick={() => setActiveSegment('TOP')}
            >
              <TrendingUp size={14} /> Top Spenders
            </button>
            <button 
              className={`segment-chip ${activeSegment === 'SLIPPING' ? 'active' : ''}`}
              onClick={() => setActiveSegment('SLIPPING')}
            >
              <Zap size={14} /> Slipping Away
            </button>
            <button 
              className={`segment-chip ${activeSegment === 'BIRTHDAYS' ? 'active' : ''}`}
              onClick={() => setActiveSegment('BIRTHDAYS')}
            >
              🎂 Birthdays
            </button>
            <button 
              className={`segment-chip ${activeSegment === 'REGULARS' ? 'active' : ''}`}
              onClick={() => setActiveSegment('REGULARS')}
            >
              🔄 Regulars
            </button>
          </div>

          {/* CUSTOMER LIST / LOADING / EMPTY STATE */}
          <div className="customer-list">
            {loading ? (
              <>
                {[...Array(4)].map((_, i) => (
                  <div key={i} className="skeleton-card">
                    <div className="skeleton-avatar"></div>
                    <div style={{ flex: 1 }}>
                      <div className="skeleton-text-1"></div>
                      <div className="skeleton-text-2"></div>
                    </div>
                  </div>
                ))}
              </>
            ) : filteredCustomers.length === 0 ? (
              <div className="empty-state">
                <UserX className="empty-state-icon" size={48} />
                <h3>No customers found</h3>
                <p>Try adjusting your search or segment filters to find who you're looking for.</p>
              </div>
            ) : (
              filteredCustomers.map(customer => (
                <div 
                  key={customer.id} 
                  className="customer-card"
                  onClick={() => {
                    setSelectedCustomer(customer);
                    setAiMessage(''); 
                  }}
                >
                  <div className="customer-avatar">
                    {getInitials(customer.full_name)}
                  </div>
                  <div className="customer-info">
                    <div className="customer-name">{customer.full_name || 'Unknown'}</div>
                    <div className="customer-subtext">
                      <span style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}><Clock size={12} /> {getDaysAgo(customer.last_visit_date)}</span>
                      <span style={{ opacity: 0.3 }}>•</span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: '0.125rem', color: 'var(--text-secondary)' }}><IndianRupee size={12} /> {customer.ltv.toLocaleString('en-IN')}</span>
                    </div>
                  </div>
                  <button 
                    className="customer-wa-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      window.open(`https://wa.me/91${customer.phone_number}`);
                    }}
                  >
                    <MessageCircle size={20} fill="currentColor" strokeWidth={0} />
                  </button>
                </div>
              ))
            )}
          </div>
        </>
      ) : (
        /* CAMPAIGNS & MARKETING VIEW */
        <div className="campaigns-dashboard">
          {/* CREDITS SYSTEM WIDGET */}
          <div className="credits-dashboard-widget">
            <div className="credits-balance-container">
              <span className="credits-balance-label">Marketing Credits Balance</span>
              <span className="credits-balance-value">
                <Coins size={22} className="text-amber-500" style={{ color: '#f59e0b' }} />
                {credits} <span style={{ fontSize: '0.875rem', fontWeight: 500, color: 'var(--text-tertiary)' }}>credits</span>
              </span>
            </div>
            <button className="btn-recharge-credits" onClick={() => setShowRechargeModal(true)}>
              + Recharge Credits
            </button>
          </div>

          {/* Active campaign in progress view */}
          {activeCampaign ? (
            <div className="active-campaign-panel animate-fade-in">
              <div className="wizard-steps-header">
                <h3 className="wizard-step-title">
                  <Megaphone size={20} className="animate-bounce" style={{ color: 'var(--primary-color)' }} />
                  {activeCampaign.title}
                </h3>
                <span className="wizard-step-indicator">
                  Manual Sending Queue
                </span>
              </div>

              {/* Progress meter */}
              <div className="campaign-progress-banner">
                <div className="progress-stats-row">
                  <span className="progress-percent-label">
                    {Math.round((activeCampaign.sentCount / activeCampaign.totalTargets) * 100)}% Complete
                  </span>
                  <span className="progress-ratio-label">
                    {activeCampaign.sentCount} of {activeCampaign.totalTargets} messages sent
                  </span>
                </div>
                <div className="progress-bar-container">
                  <div 
                    className="progress-bar-fill"
                    style={{ width: `${(activeCampaign.sentCount / activeCampaign.totalTargets) * 100}%` }}
                  />
                </div>
              </div>

              <div className="campaign-label">
                Prefilled Message Template
              </div>
              <div className="campaign-history-body" style={{ marginBottom: '0.5rem', maxHeight: '100px', overflowY: 'auto' }}>
                {activeCampaign.messageTemplate}
              </div>

              <div className="campaign-label">
                Target List
              </div>
              <div className="manual-send-list">
                {activeCampaign.targets.map(target => (
                  <div key={target.customerId} className={`manual-send-item ${target.sent ? 'sent' : ''}`}>
                    <div className="manual-send-item-info">
                      <span className="manual-send-item-name">{target.customerName}</span>
                      <span className="manual-send-item-subtext">
                        <Phone size={11} /> +91 {target.phoneNumber}
                        <span style={{ opacity: 0.3 }}>•</span>
                        {target.sent ? (
                          <span className="status-badge sent">
                            Sent
                          </span>
                        ) : (
                          <span className="status-badge pending">
                            Pending
                          </span>
                        )}
                      </span>
                    </div>

                    <button 
                      className={`btn-send-whatsapp ${target.sent ? 'resent' : ''}`}
                      onClick={() => handleSendManualWhatsAppTarget(target.customerId)}
                    >
                      <MessageCircle size={14} fill="currentColor" strokeWidth={0} />
                      {target.sent ? 'Send Again' : 'Send'}
                    </button>
                  </div>
                ))}
              </div>

              <div className="campaign-action-bar">
                <button className="btn-campaign-cancel" onClick={handleCancelCampaign}>
                  Cancel Campaign
                </button>
                <button className="btn-campaign-finish" onClick={handleCompleteCampaign}>
                  <CheckCircle2 size={16} /> Complete Campaign
                </button>
              </div>
            </div>
          ) : (
            /* WIZARD BUILDER */
            <>
              {campaignStep === 1 && (
                <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
                  <div className="wizard-steps-header" style={{ border: 'none', padding: 0, margin: 0 }}>
                    <h3 className="wizard-step-title" style={{ fontSize: '1rem', color: 'var(--text-secondary)' }}>
                      Select a predefined marketing offer
                    </h3>
                  </div>

                  <div className="campaign-card-grid">
                    <div className="campaign-selector-card" onClick={() => handleSelectOfferType('BIRTHDAY')}>
                      <div className="campaign-card-icon" style={{ background: 'rgba(236, 72, 153, 0.1)', color: '#ec4899' }}>
                        🎂
                      </div>
                      <div className="campaign-card-title">Birthday Offer</div>
                      <div className="campaign-card-desc">
                        Sends a 20% discount coupon valid during the customer's birth month. Filtered dynamically based on current month.
                      </div>
                      <span className="campaign-card-badge" style={{ background: 'rgba(236, 72, 153, 0.1)', color: '#ec4899' }}>
                        Active Birthdays
                      </span>
                    </div>

                    <div className="campaign-selector-card" onClick={() => handleSelectOfferType('CALLBACK')}>
                      <div className="campaign-card-icon" style={{ background: 'rgba(59, 130, 246, 0.1)', color: '#3b82f6' }}>
                        🔄
                      </div>
                      <div className="campaign-card-title">Callback Offer</div>
                      <div className="campaign-card-desc">
                        Bring back slipping clients who haven't visited for 40+ days. Prefills a special flat ₹150 discount coupon code.
                      </div>
                      <span className="campaign-card-badge" style={{ background: 'rgba(59, 130, 246, 0.1)', color: '#3b82f6' }}>
                        40+ Days Absent
                      </span>
                    </div>

                    <div className="campaign-selector-card" onClick={() => handleSelectOfferType('CUSTOM')}>
                      <div className="campaign-card-icon" style={{ background: 'rgba(16, 185, 129, 0.1)', color: '#10b981' }}>
                        ✍️
                      </div>
                      <div className="campaign-card-title">Custom Offer</div>
                      <div className="campaign-card-desc">
                        Draft custom seasonal, holiday, or general marketing template messages with tags dynamically replaced.
                      </div>
                      <span className="campaign-card-badge" style={{ background: 'rgba(16, 185, 129, 0.1)', color: '#10b981' }}>
                        All Customers
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {campaignStep === 2 && (
                <div className="campaign-wizard-container animate-fade-in">
                  <div className="wizard-steps-header">
                    <h3 className="wizard-step-title">
                      <Users size={20} /> Targets & Message Review
                    </h3>
                    <span className="wizard-step-indicator">
                      Step 2 of 3
                    </span>
                  </div>

                  {selectedOfferType === 'CUSTOM' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.875rem', marginBottom: '0.5rem' }}>
                      <div>
                        <div className="campaign-label">Campaign Name</div>
                        <input 
                          type="text" 
                          className="campaign-input" 
                          placeholder="e.g. Monsoon Special Hair Spa"
                          value={customCampaignName}
                          onChange={(e) => setCustomCampaignName(e.target.value)}
                        />
                      </div>
                      <div>
                        <div className="campaign-label">Offer / Discount</div>
                        <input 
                          type="text" 
                          className="campaign-input" 
                          placeholder="e.g. 15% Off / Flat ₹200 Off"
                          value={customCampaignOffer}
                          onChange={(e) => setCustomCampaignOffer(e.target.value)}
                        />
                      </div>
                      
                      <hr style={{ borderColor: 'var(--border-color)', margin: '2rem 0' }} />
                      <div className="glass-panel animate-fade-in" style={{ padding: '1.5rem', border: '1px solid var(--accent-secondary-light)', background: 'linear-gradient(135deg, var(--bg-primary) 0%, var(--bg-tertiary) 100%)', boxShadow: 'var(--shadow-md)', borderRadius: '1rem' }}>
                        <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: '1rem', marginBottom: applyToWalkins ? '1.5rem' : '0' }}>
                          <div style={{ position: 'relative', width: '52px', height: '28px', background: applyToWalkins ? 'var(--accent-secondary)' : 'var(--border-color)', borderRadius: '14px', cursor: 'pointer', transition: 'background 0.3s' }} onClick={() => setApplyToWalkins(!applyToWalkins)}>
                            <div style={{ position: 'absolute', top: '2px', left: applyToWalkins ? '26px' : '2px', width: '24px', height: '24px', background: 'white', borderRadius: '50%', transition: 'left 0.3s', boxShadow: '0 2px 5px rgba(0,0,0,0.2)' }} />
                          </div>
                          <div>
                            <label style={{ marginBottom: '0.125rem', fontWeight: 800, color: 'var(--text-primary)', fontSize: '1.1rem', cursor: 'pointer' }} onClick={() => setApplyToWalkins(!applyToWalkins)}>
                              Enable Auto-Discount at Checkout
                            </label>
                            <div style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)' }}>Automatically apply this campaign's offer to future bills.</div>
                          </div>
                        </div>
                        
                        {applyToWalkins && (
                          <div className="animate-slide-up" style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                              <label style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                <Users size={16} /> Who can use this offer?
                              </label>
                              <select className="input-field" style={{ fontSize: '0.95rem', padding: '0.875rem', fontWeight: 500, width: '100%' }} value={promoAudience} onChange={e => setPromoAudience(e.target.value as 'ALL' | 'TARGETED')}>
                                <option value="ALL">All Customers (Existing & New Walk-ins)</option>
                                <option value="TARGETED">Only Targeted Customers (People in this campaign)</option>
                              </select>
                              <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', background: 'rgba(255,255,255,0.03)', padding: '0.5rem', borderRadius: '0.5rem' }}>
                                {promoAudience === 'ALL' ? "Everyone checking out during the validity period will receive this discount." : "Only the specific clients selected in Step 1 will get this discount at checkout."}
                              </div>
                            </div>

                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '1rem' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                                <label style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)' }}>Valid From</label>
                                <input type="date" className="input-field" style={{ padding: '0.875rem', fontWeight: 500, width: '100%' }} required value={promoStartDate} onChange={e => setPromoStartDate(e.target.value)} />
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                                <label style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)' }}>Valid Until</label>
                                <input type="date" className="input-field" style={{ padding: '0.875rem', fontWeight: 500, width: '100%' }} required value={promoEndDate} onChange={e => setPromoEndDate(e.target.value)} />
                              </div>
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '1rem' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                                <label style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)' }}>Discount Type</label>
                                <select className="input-field" style={{ padding: '0.875rem', fontWeight: 500, width: '100%' }} value={promoDiscountType} onChange={e => setPromoDiscountType(e.target.value as 'PERCENTAGE' | 'FLAT')}>
                                  <option value="PERCENTAGE">Percentage (%)</option>
                                  <option value="FLAT">Flat Amount (₹)</option>
                                </select>
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                                <label style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)' }}>Discount Value</label>
                                <input type="number" step="0.01" className="input-field" style={{ padding: '0.875rem', fontWeight: 500, width: '100%' }} required value={promoDiscountValue} onChange={e => setPromoDiscountValue(e.target.value)} placeholder={promoDiscountType === 'PERCENTAGE' ? '15' : '100'} />
                              </div>
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '1rem' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                <input 
                                  type="checkbox" 
                                  id="allServicesToggle"
                                  checked={promoAppliesToAllServices} 
                                  onChange={e => setPromoAppliesToAllServices(e.target.checked)} 
                                  style={{ width: '16px', height: '16px', accentColor: 'var(--brand-primary)' }}
                                />
                                <label htmlFor="allServicesToggle" style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-primary)', cursor: 'pointer' }}>
                                  Applies to All Services
                                </label>
                              </div>
                              {!promoAppliesToAllServices && (
                                <div style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.5rem', maxHeight: '150px', overflowY: 'auto', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '0.5rem' }}>
                                  {catalogItems.map(item => (
                                    <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                      <input 
                                        type="checkbox"
                                        id={`service-${item.id}`}
                                        checked={promoSelectedServiceIds.includes(item.id)}
                                        onChange={e => {
                                          if (e.target.checked) {
                                            setPromoSelectedServiceIds(prev => [...prev, item.id]);
                                          } else {
                                            setPromoSelectedServiceIds(prev => prev.filter(id => id !== item.id));
                                          }
                                        }}
                                      />
                                      <label htmlFor={`service-${item.id}`} style={{ fontSize: '0.875rem' }}>{item.name}</label>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                      </div>

                      <div>
                        <div className="campaign-label">Message Template</div>
                        <textarea 
                          className="magic-textarea" 
                          style={{ margin: 0, minHeight: '80px' }}
                          value={customCampaignMessage}
                          onChange={(e) => setCustomCampaignMessage(e.target.value)}
                        />
                        <div className="tag-helper-container">
                          <button 
                            className="tag-helper-btn"
                            onClick={() => setCustomCampaignMessage(prev => prev + ' {name}')}
                          >
                            + Add Name Tag
                          </button>
                          <button 
                            className="tag-helper-btn"
                            onClick={() => setCustomCampaignMessage(prev => prev + ' {offer}')}
                          >
                            + Add Offer Tag
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Predefined message templates preview/edit for Birthday/Callback */}
                  {selectedOfferType !== 'CUSTOM' && (
                    <div>
                      <div className="campaign-label">Edit Predefined Message Template</div>
                      <textarea 
                        className="magic-textarea" 
                        style={{ margin: 0, minHeight: '100px' }}
                        value={selectedOfferType === 'BIRTHDAY' ? birthdayCampaignMessage : callbackCampaignMessage}
                        onChange={(e) => {
                          if (selectedOfferType === 'BIRTHDAY') {
                            setBirthdayCampaignMessage(e.target.value);
                          } else {
                            setCallbackCampaignMessage(e.target.value);
                          }
                        }}
                      />
                      <div className="tag-helper-container">
                        <button 
                          className="tag-helper-btn"
                          onClick={() => {
                            if (selectedOfferType === 'BIRTHDAY') {
                              setBirthdayCampaignMessage(prev => prev + ' {name}');
                            } else {
                              setCallbackCampaignMessage(prev => prev + ' {name}');
                            }
                          }}
                        >
                          + Add Name Tag
                        </button>
                      </div>
                    </div>
                  )}

                  <div>
                    {spamFilteredCount > 0 && (
                      <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.5rem',
                        padding: '0.625rem 0.75rem',
                        background: 'rgba(245, 158, 11, 0.1)',
                        border: '1px solid rgba(245, 158, 11, 0.2)',
                        borderRadius: '0.5rem',
                        color: '#d97706',
                        fontSize: '0.75rem',
                        fontWeight: 600,
                        marginBottom: '0.75rem'
                      }}>
                        <span>🛡️</span>
                        <span>
                          Spam Protection: {spamFilteredCount} {spamFilteredCount === 1 ? 'customer was' : 'customers were'} safely filtered out (received an offer within the last 14 days or already got their annual birthday discount).
                        </span>
                      </div>
                    )}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                      <div className="campaign-label" style={{ margin: 0 }}>
                        Select Target Customers ({selectedTargetIds.length} recommended)
                      </div>
                      <div style={{ display: 'flex', gap: '0.5rem' }}>
                        <button 
                          className="btn-text"
                          style={{ fontSize: '0.75rem', padding: '0.125rem 0.375rem' }}
                          onClick={() => handleSelectAllTargets(true, recommendedCustomers)}
                        >
                          Select All
                        </button>
                        <button 
                          className="btn-text"
                          style={{ fontSize: '0.75rem', padding: '0.125rem 0.375rem', color: 'var(--text-tertiary)' }}
                          onClick={() => handleSelectAllTargets(false, recommendedCustomers)}
                        >
                          Deselect All
                        </button>
                      </div>
                    </div>

                    <div className="search-container" style={{ marginBottom: '0.5rem' }}>
                      <Search className="search-icon" size={14} />
                      <input 
                        type="text" 
                        className="search-input" 
                        style={{ padding: '0.5rem 0.5rem 0.5rem 2rem', borderRadius: '0.5rem', fontSize: '0.8125rem' }}
                        placeholder="Search recommended targets..." 
                        value={targetSearchQuery}
                        onChange={(e) => setTargetSearchQuery(e.target.value)}
                      />
                    </div>

                    <div className="targets-selection-list">
                      {recommendedCustomers.filter(c => 
                        (c.full_name || '').toLowerCase().includes((targetSearchQuery || '').toLowerCase())
                      ).length === 0 ? (
                        <div className="empty-targets-state">
                          <Users size={28} className="empty-targets-icon" />
                          <div className="empty-targets-title">No recommended customers</div>
                          <div className="empty-targets-desc">No clients fit this segment or match your search criteria.</div>
                        </div>
                      ) : (
                        recommendedCustomers
                          .filter(c => (c.full_name || '').toLowerCase().includes((targetSearchQuery || '').toLowerCase()))
                          .map(c => (
                            <div 
                              key={c.id} 
                              className={`target-customer-row ${selectedTargetIds.includes(c.id) ? 'selected' : ''}`}
                              onClick={() => handleToggleTarget(c.id)}
                            >
                              <span className="target-checkbox">
                                {selectedTargetIds.includes(c.id) ? (
                                  <CheckSquare size={18} className="checkbox-icon checked" />
                                ) : (
                                  <Square size={18} className="checkbox-icon" />
                                )}
                              </span>
                              <div className="target-customer-info">
                                <div className="target-customer-name">{c.full_name || 'Unknown Client'}</div>
                                <div className="target-customer-meta">
                                  <span className="target-phone">+91 {c.phone_number || 'N/A'}</span>
                                  <span className="bullet-separator">•</span>
                                  <span className="target-ltv">LTV: ₹{(c.ltv || 0).toLocaleString('en-IN')}</span>
                                </div>
                              </div>
                            </div>
                          ))
                      )}
                    </div>
                  </div>

                  <div className="wizard-footer-buttons">
                    <button className="btn-wizard-back" onClick={resetCampaignWizard}>
                      Cancel
                    </button>
                    {(() => {
                      let validationError = '';
                      if (selectedOfferType === 'CUSTOM' && !customCampaignName) validationError = 'Enter Campaign Name';
                      else if (selectedOfferType === 'CUSTOM' && !customCampaignMessage) validationError = 'Enter Message Template';
                      else if (applyToWalkins && (!promoStartDate || !promoEndDate || !promoDiscountValue)) validationError = 'Fill Auto-Discount Details';
                      else if (selectedTargetIds.length === 0) validationError = 'Select at least 1 Customer';

                      return (
                        <button 
                          className="btn-wizard-next"
                          disabled={!!validationError}
                          onClick={() => setCampaignStep(3)}
                        >
                          {validationError || <>Continue to Send <ArrowRight size={16} /></>}
                        </button>
                      );
                    })()}
                  </div>
                </div>
              )}

              {campaignStep === 3 && !activeCampaign && (
                <div className="campaign-wizard-container animate-fade-in">
                  <div className="wizard-steps-header">
                    <h3 className="wizard-step-title">
                      <Zap size={20} /> Choose Delivery Method
                    </h3>
                    <span className="wizard-step-indicator">
                      Step 3 of 3
                    </span>
                  </div>

                  <div className="channel-selector-grid">
                    <div 
                      className={`channel-option-card ${deliveryChannel === 'MANUAL' ? 'active' : ''}`}
                      onClick={() => setDeliveryChannel('MANUAL')}
                    >
                      <div className="channel-icon-header">
                        <div className="channel-icon-box" style={{ background: 'rgba(37, 211, 102, 0.1)', color: '#25D366' }}>
                          <MessageCircle size={18} fill="currentColor" strokeWidth={0} />
                        </div>
                        Manual Dispatch
                      </div>
                      <div className="channel-desc">
                        Generate a progressive messaging queue. Tap "Send" for each client to open their chat on WhatsApp with your prefilled campaign message.
                      </div>
                      <span className="channel-badge" style={{ background: 'rgba(37, 211, 102, 0.1)', color: '#25D366' }}>
                        Free & Unlimited
                      </span>
                    </div>

                    <div 
                      className={`channel-option-card ${deliveryChannel === 'AUTOMATED' ? 'active' : ''}`}
                      onClick={() => {
                        if (waPerms?.is_premium_enabled && waSettings?.is_enabled && waSettings?.enable_campaign_messages) {
                          setDeliveryChannel('AUTOMATED');
                        }
                      }}
                      style={{
                        opacity: (waPerms?.is_premium_enabled && waSettings?.is_enabled && waSettings?.enable_campaign_messages) ? 1 : 0.5,
                        cursor: (waPerms?.is_premium_enabled && waSettings?.is_enabled && waSettings?.enable_campaign_messages) ? 'pointer' : 'not-allowed'
                      }}
                    >
                      <div className="channel-icon-header">
                        <div className="channel-icon-box" style={{ background: 'rgba(139, 92, 246, 0.1)', color: '#8b5cf6' }}>
                          🚀
                        </div>
                        Automated Send
                      </div>
                      <div className="channel-desc">
                        System automatically delivers the campaign messages in the background directly via Hivance automated WhatsApp/SMS gateway.
                      </div>
                      <span className="channel-badge" style={{ background: 'rgba(139, 92, 246, 0.1)', color: '#8b5cf6' }}>
                        Uses {selectedTargetIds.length} Credits (1 / msg)
                      </span>
                      {(!waPerms?.is_premium_enabled || !waSettings?.is_enabled || !waSettings?.enable_campaign_messages) && (
                        <div style={{ marginTop: '0.5rem', fontSize: '0.7rem', color: 'var(--danger-color)', fontWeight: 600 }}>
                          Disabled in WhatsApp Settings
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="wizard-footer-buttons">
                    <button className="btn-wizard-back" onClick={() => setCampaignStep(2)}>
                      Back
                    </button>
                    <button 
                      className="btn-wizard-next"
                      onClick={handleStartCampaign}
                      style={{
                        background: deliveryChannel === 'AUTOMATED' 
                          ? 'linear-gradient(135deg, #8b5cf6 0%, #ec4899 100%)' 
                          : 'var(--text-primary)',
                        color: '#fff'
                      }}
                    >
                      {deliveryChannel === 'AUTOMATED' ? 'Launch Campaign' : 'Start Manual Queue'} <ArrowRight size={16} />
                    </button>
                  </div>
                </div>
              )}

              {campaignStep === 4 && lastCompletedCampaign && (
                <div className="campaign-success-container">
                  <div className="success-icon-box">
                    <CheckCircle2 size={32} />
                  </div>
                  <h3 className="success-title">Campaign Sent Successfully!</h3>
                  <p className="success-desc">
                    Your campaign "<strong>{lastCompletedCampaign.title}</strong>" has been logged and fully processed.
                  </p>

                  <div className="success-stats-grid">
                    <div className="success-stat-card">
                      <div className="success-stat-val" style={{ color: 'var(--primary-color)' }}>
                        {lastCompletedCampaign.totalTargets}
                      </div>
                      <div className="success-stat-lbl">Targets</div>
                    </div>
                    <div className="success-stat-card">
                      <div className="success-stat-val" style={{ color: '#10b981' }}>
                        {lastCompletedCampaign.sentCount}
                      </div>
                      <div className="success-stat-lbl">Delivered</div>
                    </div>
                  </div>

                  <button className="btn-success-dismiss" onClick={resetCampaignWizard}>
                    Back to Dashboard
                  </button>
                </div>
              )}

              {/* SPAM PREVENTION SIMULATOR SANDBOX */}
              {campaignStep === 1 && customers.length > 0 && (
                <div className="campaign-history-section" style={{ marginBottom: '1.25rem', background: 'rgba(99, 102, 241, 0.04)', border: '1px dashed rgba(99, 102, 241, 0.25)', padding: '1rem', borderRadius: '0.75rem' }}>
                  <h4 className="campaign-history-header" style={{ color: 'var(--accent-color)', display: 'flex', alignItems: 'center', gap: '0.5rem', margin: '0 0 0.5rem 0' }}>
                    <span>🛡️</span> Spam Protection Sandbox Simulator
                  </h4>
                  <p style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', margin: '0 0 1rem 0', lineHeight: 1.4 }}>
                    Test Hivance frequency cap constraints instantly. Click an option below to seed mock campaign dispatches into the active session's local logs.
                  </p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <button
                      className="btn-text"
                      style={{
                        background: 'rgba(99, 102, 241, 0.1)',
                        color: 'var(--accent-color)',
                        border: '1px solid rgba(99, 102, 241, 0.15)',
                        padding: '0.5rem 0.75rem',
                        borderRadius: '0.5rem',
                        fontSize: '0.75rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.25rem',
                        transition: 'all 0.2s ease'
                      }}
                      onClick={() => {
                        if (customers.length === 0) return;
                        const targetsToExcludes = customers.slice(0, Math.min(2, customers.length));
                        const fiveDaysAgo = new Date();
                        fiveDaysAgo.setDate(fiveDaysAgo.getDate() - 5);
                        
                        const newCampaign: ActiveCampaign = {
                          type: 'CUSTOM',
                          title: 'Simulated 14-Day Global Spam Test',
                          messageTemplate: 'Hi {name}, hope you are doing well!',
                          totalTargets: targetsToExcludes.length,
                          sentCount: targetsToExcludes.length,
                          channel: 'MANUAL',
                          dateLaunched: fiveDaysAgo.toLocaleDateString(),
                          completed: true,
                          targets: targetsToExcludes.map(c => ({
                            customerId: c.id,
                            customerName: c.full_name || 'Client',
                            phoneNumber: c.phone_number || '',
                            message: `Hi ${c.full_name?.split(' ')[0] || ''}, hope you are doing well!`,
                            sent: true,
                            sentAt: fiveDaysAgo.toISOString()
                          }))
                        };
                        
                        const updatedHistory = [newCampaign, ...campaignHistory];
                        setCampaignHistory(updatedHistory);
                        localStorage.setItem(`salon_campaign_history_${orgId}`, JSON.stringify(updatedHistory));
                        alert(`Simulated campaign sent 5 days ago to: ${targetsToExcludes.map(c => c.full_name).join(', ')}. These customers will be filtered out next time you select an offer!`);
                      }}
                    >
                      🕒 Global Limit: 5 Days Ago
                    </button>
                    
                    <button
                      className="btn-text"
                      style={{
                        background: 'rgba(236, 72, 153, 0.1)',
                        color: '#ec4899',
                        border: '1px solid rgba(236, 72, 153, 0.15)',
                        padding: '0.5rem 0.75rem',
                        borderRadius: '0.5rem',
                        fontSize: '0.75rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.25rem',
                        transition: 'all 0.2s ease'
                      }}
                      onClick={() => {
                        if (customers.length === 0) return;
                        const targetIndex = customers.length >= 3 ? 2 : 0;
                        const targetCustomer = customers[targetIndex];
                        const twoMonthsAgo = new Date();
                        twoMonthsAgo.setMonth(twoMonthsAgo.getMonth() - 2);
                        
                        const newCampaign: ActiveCampaign = {
                          type: 'BIRTHDAY',
                          title: 'Simulated Annual Birthday Offer',
                          messageTemplate: 'Happy Birthday {name}!',
                          totalTargets: 1,
                          sentCount: 1,
                          channel: 'AUTOMATED',
                          dateLaunched: twoMonthsAgo.toLocaleDateString(),
                          completed: true,
                          targets: [{
                            customerId: targetCustomer.id,
                            customerName: targetCustomer.full_name || 'Client',
                            phoneNumber: targetCustomer.phone_number || '',
                            message: `Happy Birthday ${targetCustomer.full_name?.split(' ')[0] || ''}!`,
                            sent: true,
                            sentAt: twoMonthsAgo.toISOString()
                          }]
                        };
                        
                        const updatedHistory = [newCampaign, ...campaignHistory];
                        setCampaignHistory(updatedHistory);
                        localStorage.setItem(`salon_campaign_history_${orgId}`, JSON.stringify(updatedHistory));
                        alert(`Simulated Birthday campaign sent this calendar year to: ${targetCustomer.full_name}. This client will be excluded from birthday offers but allowed in custom campaigns!`);
                      }}
                    >
                      🎂 Birthday Limit: This Year
                    </button>
                    
                    {campaignHistory.length > 0 && (
                      <button
                        className="btn-text"
                        style={{
                          background: 'rgba(239, 68, 68, 0.1)',
                          color: '#ef4444',
                          border: '1px solid rgba(239, 68, 68, 0.15)',
                          padding: '0.5rem 0.75rem',
                          borderRadius: '0.5rem',
                          fontSize: '0.75rem',
                          fontWeight: 600,
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.25rem',
                          transition: 'all 0.2s ease'
                        }}
                        onClick={() => {
                          setCampaignHistory([]);
                          localStorage.removeItem(`salon_campaign_history_${orgId}`);
                          alert('All simulated campaign logs cleared.');
                        }}
                      >
                        🗑️ Reset All Logs
                      </button>
                    )}
                  </div>
                </div>
              )}

              
                  <div className="campaign-history-section" style={{ 
                    marginTop: '2rem', 
                    background: '#ffffff', 
                    borderRadius: '1.25rem', 
                    padding: '1.5rem', 
                    border: '1px solid rgba(0,0,0,0.05)',
                    boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.02), 0 2px 4px -1px rgba(0, 0, 0, 0.02)'
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                        <div style={{ 
                          background: 'linear-gradient(135deg, var(--primary-color) 0%, #ec4899 100%)', 
                          padding: '0.625rem', 
                          borderRadius: '0.75rem', 
                          color: '#fff', 
                          display: 'flex',
                          boxShadow: '0 4px 12px rgba(236, 72, 153, 0.2)'
                        }}>
                          <Store size={22} strokeWidth={2} />
                        </div>
                        <div>
                          <h4 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 800, letterSpacing: '-0.02em', color: 'var(--text-primary)' }}>
                            Active Walk-In Promotions
                          </h4>
                          <p style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--text-secondary)', marginTop: '0.125rem' }}>
                            Live offers automatically applying to walk-in clients
                          </p>
                        </div>
                      </div>
                    </div>

                    {loadingPromos ? (
                      <div style={{ padding: '2rem', display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
                        <Loader2 className="animate-spin" size={24} style={{ color: 'var(--primary-color)' }} />
                      </div>
                    ) : promotions.filter(p => p.is_active).length === 0 ? (
                      <div className="empty-history-card" style={{ 
                        background: '#f8fafc', 
                        border: '1px dashed #cbd5e1', 
                        padding: '2rem 1.5rem',
                        borderRadius: '1rem',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        textAlign: 'center'
                      }}>
                        <div style={{ 
                          background: '#fff', 
                          padding: '1rem', 
                          borderRadius: '50%', 
                          boxShadow: '0 2px 8px rgba(0,0,0,0.04)',
                          marginBottom: '1rem'
                        }}>
                          <Tag size={28} style={{ color: '#94a3b8' }} strokeWidth={1.5} />
                        </div>
                        <div style={{ fontWeight: 700, fontSize: '1rem', color: '#334155', marginBottom: '0.375rem' }}>No active promotions</div>
                        <div style={{ fontSize: '0.875rem', color: '#64748b', maxWidth: '280px', lineHeight: 1.5 }}>
                          When creating a custom campaign, you can automatically apply its offer to walk-ins.
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '1rem' }}>
                        {promotions.filter(p => p.is_active).map(promo => (
                          <div 
                            key={promo.id} 
                            style={{ 
                              display: 'flex', 
                              flexDirection: 'column',
                              justifyContent: 'space-between',
                              background: 'linear-gradient(180deg, #ffffff 0%, #fcfdfd 100%)',
                              border: '1px solid #e2e8f0',
                              borderRadius: '1rem',
                              padding: '1.25rem',
                              boxShadow: '0 2px 4px rgba(0, 0, 0, 0.02)',
                              position: 'relative',
                              overflow: 'hidden',
                              transition: 'transform 0.2s ease, box-shadow 0.2s ease',
                              cursor: 'default'
                            }}
                            onMouseOver={(e) => {
                              e.currentTarget.style.transform = 'translateY(-2px)';
                              e.currentTarget.style.boxShadow = '0 8px 16px rgba(0, 0, 0, 0.04)';
                            }}
                            onMouseOut={(e) => {
                              e.currentTarget.style.transform = 'translateY(0)';
                              e.currentTarget.style.boxShadow = '0 2px 4px rgba(0, 0, 0, 0.02)';
                            }}
                          >
                            <div style={{ 
                              position: 'absolute', 
                              top: 0, 
                              left: 0, 
                              width: '4px', 
                              height: '100%', 
                              background: 'linear-gradient(to bottom, var(--primary-color), #ec4899)' 
                            }} />
                            
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                                <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                                  <div style={{ 
                                    background: 'rgba(var(--primary-color-rgb), 0.1)', 
                                    color: 'var(--primary-color)', 
                                    padding: '0.625rem', 
                                    borderRadius: '0.625rem',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center'
                                  }}>
                                    <Tag size={20} strokeWidth={2} />
                                  </div>
                                  <div>
                                    <h5 style={{ margin: 0, fontSize: '1rem', fontWeight: 700, color: '#1e293b' }}>{promo.name}</h5>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.75rem', color: '#64748b', marginTop: '0.125rem' }}>
                                      <Calendar size={12} />
                                      <span>Valid till {new Date(promo.end_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
                                    </div>
                                  </div>
                                </div>
                                
                                <span style={{ 
                                  display: 'inline-flex', 
                                  alignItems: 'center', 
                                  gap: '0.375rem', 
                                  fontSize: '0.6875rem', 
                                  fontWeight: 700, 
                                  color: '#10b981', 
                                  background: '#d1fae5', 
                                  padding: '0.25rem 0.5rem', 
                                  borderRadius: '999px',
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.05em'
                                }}>
                                  <div style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#10b981', animation: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite' }} />
                                  Live
                                </span>
                              </div>

                              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginLeft: '0.25rem' }}>
                                {promo.campaign_offers?.map(offer => {
                                  const usageCount = offer.invoices?.[0]?.count || 0;
                                  return (
                                    <div key={offer.id} style={{ 
                                      display: 'flex', 
                                      justifyContent: 'space-between',
                                      alignItems: 'center', 
                                      background: '#f8fafc', 
                                      padding: '0.5rem 0.75rem', 
                                      borderRadius: '0.5rem', 
                                      border: '1px solid #f1f5f9' 
                                    }}>
                                      <span style={{ fontWeight: 600, color: '#334155', fontSize: '0.8125rem', display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                                        <Sparkles size={14} style={{ color: 'var(--primary-color)' }} />
                                        {offer.title} ({offer.discount_type === 'PERCENTAGE' ? offer.discount_value + '% Off' : '₹' + offer.discount_value + ' Off'})
                                      </span>
                                      <span style={{ color: '#64748b', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.25rem', fontWeight: 500 }}>
                                        <TrendingUp size={12} /> {usageCount} used
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>

                            {(workspace?.role === 'OWNER' || workspace?.role === 'MANAGER') && (
                              <div style={{ marginTop: '1rem', paddingTop: '1rem', borderTop: '1px solid #f1f5f9', display: 'flex', justifyContent: 'flex-end' }}>
                                <button 
                                  onClick={() => handleTogglePromo(promo.id, true)}
                                  style={{ 
                                    display: 'flex', 
                                    alignItems: 'center', 
                                    gap: '0.375rem', 
                                    padding: '0.375rem 0.75rem', 
                                    fontSize: '0.75rem', 
                                    fontWeight: 600, 
                                    background: '#fff', 
                                    color: '#ef4444', 
                                    border: '1px solid #fecaca', 
                                    borderRadius: '0.375rem',
                                    cursor: 'pointer',
                                    boxShadow: '0 1px 2px rgba(0,0,0,0.02)',
                                    transition: 'all 0.2s ease'
                                  }}
                                  onMouseOver={(e) => { e.currentTarget.style.background = '#fef2f2'; }}
                                  onMouseOut={(e) => { e.currentTarget.style.background = '#fff'; }}
                                >
                                  <X size={12} strokeWidth={2.5} /> Stop Offer
                                </button>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

              {/* CAMPAIGN HISTORY LOG */}
              {campaignStep === 1 && (
                <div className="campaign-history-section">
                  <h4 className="campaign-history-header">Campaign History Log</h4>
                  {campaignHistory.length === 0 ? (
                    <div className="empty-history-card">
                      <History size={28} style={{ opacity: 0.3 }} />
                      <div style={{ fontWeight: 700, fontSize: '0.875rem' }}>No past campaigns</div>
                      <div style={{ fontSize: '0.75rem', maxWidth: '200px' }}>Launched campaigns and history will be logged here.</div>
                    </div>
                  ) : (
                    campaignHistory.map((hist, idx) => (
                      <div key={idx} className="campaign-history-card">
                        <div className="campaign-history-meta">
                          <span className="campaign-history-title">
                            {hist.type === 'BIRTHDAY' ? '🎂' : hist.type === 'CALLBACK' ? '🔄' : '✍️'} {hist.title}
                          </span>
                          <span className="campaign-history-date">{hist.dateLaunched}</span>
                        </div>
                        <div className="campaign-history-body">
                          {hist.messageTemplate}
                        </div>
                        <div className="campaign-history-footer">
                          <span>Sent to {hist.sentCount} of {hist.totalTargets} clients</span>
                          <span className={`campaign-history-tag ${hist.channel === 'AUTOMATED' ? 'automated' : 'manual'}`}>
                            {hist.channel === 'AUTOMATED' ? 'Automated' : 'Manual WA'}
                          </span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* CUSTOMER PROFILE BOTTOM SHEET */}
      {selectedCustomer && (
        <div className="bottom-sheet-overlay" onClick={() => setSelectedCustomer(null)}>
          <div className="bottom-sheet-content" onClick={e => e.stopPropagation()}>
            <div className="sheet-handle" />
            
            <div className="sheet-header">
              <div style={{ flex: 1 }}>
                <h3 className="sheet-customer-name">{selectedCustomer.full_name || 'Customer'}</h3>
                <div className="sheet-meta" style={{ flexWrap: 'wrap', gap: '0.5rem' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}><Phone size={14} /> +91 {selectedCustomer.phone_number}</span>
                  {selectedCustomer.joinedDaysAgo != null && !isNaN(selectedCustomer.joinedDaysAgo) && (
                    <>
                      <span style={{ opacity: 0.3 }}>•</span>
                      <span style={{ background: 'rgba(59, 130, 246, 0.1)', color: '#3b82f6', padding: '0.125rem 0.5rem', borderRadius: '1rem', fontSize: '0.6875rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '0.25rem', letterSpacing: '0.02em' }}>
                        <Clock size={12} strokeWidth={2.5} /> {selectedCustomer.joinedDaysAgo === 0 ? 'Joined today' : `Joined ${selectedCustomer.joinedDaysAgo} day${selectedCustomer.joinedDaysAgo !== 1 ? 's' : ''} ago`}
                      </span>
                    </>
                  )}
                  {selectedCustomer.birth_month && selectedCustomer.birth_day && (
                    <>
                      <span style={{ opacity: 0.3 }}>•</span>
                      <span className="bday-badge">
                        🎂 {getBirthdayText(selectedCustomer.birth_month, selectedCustomer.birth_day)}
                      </span>
                    </>
                  )}
                </div>
              </div>
              <button 
                onClick={() => setSelectedCustomer(null)} 
                style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '50%', padding: '0.5rem', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: 'var(--text-secondary)' }}
              >
                <X size={18} />
              </button>
            </div>

            <div className="profile-stats-row">
              <div className="profile-stat-box" style={{ flex: 1 }}>
                <div className="profile-stat-icon"><Calendar size={16} /></div>
                <div className="profile-stat-content">
                  <div className="profile-stat-value">{selectedCustomer.totalVisits}</div>
                  <div className="profile-stat-label">Total Visits</div>
                </div>
              </div>
              <div className="profile-stat-box" style={{ flex: 1 }}>
                <div className="profile-stat-icon"><IndianRupee size={16} /></div>
                <div className="profile-stat-content">
                  <div className="profile-stat-value">₹{selectedCustomer.ltv >= 1000 ? (selectedCustomer.ltv / 1000).toFixed(1) + 'k' : selectedCustomer.ltv}</div>
                  <div className="profile-stat-label">LTV Spend</div>
                </div>
              </div>
            </div>

            <div className="customer-insights-grid" style={{ display: 'flex', flexDirection: 'column', gap: '0.875rem', marginTop: '1rem', marginBottom: '1.5rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.875rem' }}>
                <div className="insight-card" style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', background: 'var(--bg-secondary)', padding: '1rem', borderRadius: '1rem', border: '1px solid rgba(59, 130, 246, 0.3)', boxShadow: '0 4px 12px rgba(59, 130, 246, 0.05)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <div style={{ background: 'linear-gradient(135deg, rgba(59,130,246,0.15) 0%, rgba(59,130,246,0.05) 100%)', color: '#3b82f6', padding: '0.5rem', borderRadius: '0.5rem', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: 'inset 0 2px 4px rgba(255,255,255,0.1)' }}>
                      <Repeat size={16} strokeWidth={2.5} />
                    </div>
                    <div style={{ fontSize: '0.6875rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: '#3b82f6', fontWeight: 700 }}>Frequent</div>
                  </div>
                  <div style={{ fontSize: '0.9375rem', fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{selectedCustomer.favService}</div>
                </div>

                <div className="insight-card" style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', background: 'var(--bg-secondary)', padding: '1rem', borderRadius: '1rem', border: '1px solid rgba(16, 185, 129, 0.3)', boxShadow: '0 4px 12px rgba(16, 185, 129, 0.05)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <div style={{ background: 'linear-gradient(135deg, rgba(16,185,129,0.15) 0%, rgba(16,185,129,0.05) 100%)', color: '#10b981', padding: '0.5rem', borderRadius: '0.5rem', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: 'inset 0 2px 4px rgba(255,255,255,0.1)' }}>
                      <Timer size={16} strokeWidth={2.5} />
                    </div>
                    <div style={{ fontSize: '0.6875rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: '#10b981', fontWeight: 700 }}>Interval</div>
                  </div>
                  <div style={{ fontSize: '0.9375rem', fontWeight: 700, color: 'var(--text-primary)' }}>{selectedCustomer.avgVisitInterval}</div>
                </div>
              </div>

              <div className="insight-card" style={{ display: 'flex', alignItems: 'center', gap: '1rem', background: 'var(--bg-secondary)', padding: '1.25rem', borderRadius: '1rem', border: '1px solid rgba(236, 72, 153, 0.3)', boxShadow: '0 4px 12px rgba(236, 72, 153, 0.05)' }}>
                <div style={{ background: 'linear-gradient(135deg, rgba(236,72,153,0.15) 0%, rgba(236,72,153,0.05) 100%)', color: '#ec4899', padding: '0.875rem', borderRadius: '0.75rem', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: 'inset 0 2px 4px rgba(255,255,255,0.1)' }}>
                  <Star size={24} strokeWidth={2.5} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: '0.75rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: '#ec4899', fontWeight: 700, marginBottom: '0.375rem' }}>Premium Service</div>
                  <div style={{ fontSize: '1rem', fontWeight: 700, color: 'var(--text-primary)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', paddingRight: '0.5rem' }}>{selectedCustomer.mostExpensiveService}</span>
                    {selectedCustomer.mostExpensiveServicePrice > 0 && (
                      <span style={{ color: '#ec4899', fontSize: '0.9375rem', fontWeight: 800 }}>₹{selectedCustomer.mostExpensiveServicePrice.toLocaleString('en-IN')}</span>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="sheet-section">
              <div className="sheet-section-header">
                <h4 className="sheet-section-title" style={{ marginBottom: 0 }}>Recent Visits ({selectedCustomer.invoices.length})</h4>
                {selectedCustomer.invoices.length > 0 && (
                  <button className="btn-text" onClick={() => setShowHistoryPanel(true)}>
                    View All History
                  </button>
                )}
              </div>
              
              {selectedCustomer.invoices.length === 0 ? (
                <div className="empty-state" style={{ padding: '2rem 1rem' }}>
                  <Calendar size={24} style={{ opacity: 0.2, marginBottom: '0.5rem' }} />
                  <p>No recent visits found.</p>
                </div>
              ) : (
                <div className="history-list" style={{ position: 'relative' }}>
                  {selectedCustomer.invoices.slice(0, 3).map((inv, idx) => (
                    <div key={inv.id || idx} className="history-item compact">
                      <div className="history-item-left">
                        <div className="history-item-title">
                          {inv.invoice_line_items?.map(i => i.item_name).join(', ') || 'Service'}
                        </div>
                        <div className="history-item-date">
                          {new Date(inv.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
                        </div>
                      </div>
                      <div className="history-item-right">
                        ₹{Number(inv.total_amount).toLocaleString('en-IN')}
                      </div>
                    </div>
                  ))}
                  {selectedCustomer.invoices.length > 3 && (
                    <div className="history-list-fade" onClick={() => setShowHistoryPanel(true)}>
                      <span>+ {selectedCustomer.invoices.length - 3} more past visits</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="magic-section">
              <div className="magic-header">
                <Sparkles size={20} style={{ color: '#ec4899', fill: 'rgba(236, 72, 153, 0.2)' }} />
                <span>AI Smart Message</span>
              </div>
              
              <div className="magic-select-group">
                <select className="magic-select" value={aiGoal} onChange={(e) => setAiGoal(e.target.value)}>
                  <option value="Bring them back">Bring them back</option>
                  <option value="Upsell a Service">Upsell a Service</option>
                  <option value="Happy Birthday">Happy Birthday</option>
                </select>
                
                <select className="magic-select" value={aiOffer} onChange={(e) => setAiOffer(e.target.value)}>
                  <option value="No Discount">No Offer</option>
                  <option value="10% Off">10% Off</option>
                  <option value="₹100 Flat Off">₹100 Flat</option>
                </select>
              </div>

              {!aiMessage ? (
                <button 
                  className="btn-generate" 
                  onClick={handleGenerateMessage}
                  disabled={isGenerating}
                >
                  {isGenerating ? <Loader2 size={18} className="animate-spin" /> : <Sparkles size={18} />}
                  {isGenerating ? 'Drafting Message...' : 'Generate Magic Draft'}
                </button>
              ) : (
                <div className="animate-fade-in">
                  <textarea 
                    className="magic-textarea" 
                    value={aiMessage}
                    onChange={(e) => setAiMessage(e.target.value)}
                  />
                  <div className="action-buttons">
                    <button className="btn-wa-manual" onClick={sendManualWhatsApp}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                        <MessageCircle size={18} /> My WhatsApp
                      </span>
                      <span className="ai-credit-label" style={{ color: 'rgba(255,255,255,0.8)' }}>Free & Instant</span>
                    </button>
                    <button className="btn-wa-auto" onClick={() => alert('Automated AI SMS/WhatsApp API integration coming soon!')}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                        🚀 Salon AI
                      </span>
                      <span className="ai-credit-label">Uses 1 AI Credit</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* DEDICATED HISTORY PANEL */}
      {showHistoryPanel && selectedCustomer && (
        <div className="history-panel-overlay animate-fade-in" onClick={() => setShowHistoryPanel(false)}>
          <div className="history-panel-content animate-slide-up" onClick={e => e.stopPropagation()}>
            <div className="history-panel-header">
              <div>
                <h2 className="history-panel-title">{selectedCustomer.full_name}'s History</h2>
                <div className="history-panel-subtitle">{selectedCustomer.totalVisits} total visits • ₹{selectedCustomer.ltv.toLocaleString('en-IN')} LTV</div>
              </div>
              <button 
                onClick={() => setShowHistoryPanel(false)} 
                className="btn-close-panel"
              >
                <X size={20} />
              </button>
            </div>
            
            <div className="history-panel-body">
              <div className="timeline-container">
                {selectedCustomer.invoices.map((inv, idx) => (
                  <div key={inv.id || idx} className="timeline-item">
                    <div className="timeline-marker"></div>
                    <div className="timeline-content">
                      <div className="timeline-header">
                        <div className="timeline-date">
                          <Calendar size={14} />
                          {new Date(inv.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}
                        </div>
                        <div className="timeline-amount">
                          ₹{Number(inv.total_amount).toLocaleString('en-IN')}
                        </div>
                      </div>
                      
                      <div className="timeline-services">
                        <div className="timeline-services-title">Services Provided ({inv.invoice_line_items?.length || 0}):</div>
                        <ul className="timeline-services-list">
                          {inv.invoice_line_items?.map((item, itemIdx) => (
                            <li key={itemIdx}>
                              <div className="bullet-point"></div>
                              <span>{item.item_name}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* GLOBAL RECHARGE CREDITS MODAL */}
      {showRechargeModal && (
        <div className="bottom-sheet-overlay" style={{ zIndex: 10001 }} onClick={() => setShowRechargeModal(false)}>
          <div className="bottom-sheet-content" style={{ padding: '2rem 1.5rem', textAlign: 'center', display: 'flex', flexDirection: 'column', gap: '1.25rem' }} onClick={e => e.stopPropagation()}>
            <div className="sheet-handle" />
            <div className="success-icon-box" style={{ background: 'rgba(245, 158, 11, 0.1)', color: '#f59e0b', margin: '0 auto', boxShadow: 'none' }}>
              <Coins size={32} />
            </div>
            <h3 className="sheet-customer-name" style={{ fontSize: '1.25rem', textAlign: 'center' }}>
              {credits < selectedTargetIds.length && campaignStep === 3 ? 'Insufficient Marketing Credits' : 'Recharge Marketing Credits'}
            </h3>
            <p className="success-desc" style={{ margin: '0 auto', fontSize: '0.875rem' }}>
              {credits < selectedTargetIds.length && campaignStep === 3 ? (
                <>You need at least <strong>{selectedTargetIds.length} credits</strong> to run this campaign. You currently have <strong>{credits} credits</strong>.</>
              ) : (
                <>Automated campaigns cost 1 credit per message. You currently have <strong>{credits} credits</strong> remaining.</>
              )}
            </p>
            <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '1rem', padding: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ textAlign: 'left' }}>
                <div style={{ fontWeight: 800, fontSize: '0.9375rem', color: 'var(--text-primary)' }}>+200 Credits Pack</div>
                <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>Best value for smart outreach campaigns</div>
              </div>
              <button className="btn-recharge-credits" onClick={handleRechargeCredits}>
                Add ₹199 Pack
              </button>
            </div>
            <button className="btn-wizard-back" style={{ width: '100%', marginTop: '0.5rem' }} onClick={() => setShowRechargeModal(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
