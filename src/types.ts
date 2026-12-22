export type AffiliateMode = 'query' | 'path_prefix' | 'template';

export interface StoreConfig {
  id: string;
  name: string;
  domain: string;
  active: boolean;
  accentHex: string;
  affiliateMode: AffiliateMode;
  affiliateParam: string;
  affiliateTag: string;
  affiliateTemplate: string;
  defaultShipping: string;
  installmentsInfo: string;
  isFavorite?: boolean;
  isCustom?: boolean;
}

export interface PricePoint {
  id: string;
  timestamp: string;
  storeId: string;
  storeName: string;
  price: number;
  previousPrice: number;
  deltaValue: number;
  deltaPercent: number;
  rawUrl: string;
}

export interface StoreOffer {
  storeId: string;
  storeName: string;
  price: number;
  pixPrice: number;
  installments: string;
  shipping: string;
  shippingCost: number;
  inStock: boolean;
  rawUrl: string;
  updatedAt: string;
}

export interface MonitoredProduct {
  id: string;
  name: string;
  category: string;
  brand: string;
  sku: string;
  imageUrl: string;
  targetMinPrice: number;
  targetMaxPrice: number;
  minDiscountPercent: number;
  notifyWhatsApp: boolean;
  notifyPush: boolean;
  active: boolean;
  trackedStoreIds: string[];
  offers: StoreOffer[];
  history: PricePoint[];
  lastCheckedAt: string;
  bestPrice: number;
  bestStoreId: string;
  avgPrice: number;
  allTimeLow: number;
  allTimeHigh: number;
}

export type AlertChannel = 'whatsapp' | 'push' | 'dashboard' | 'email';

export interface AlertNotification {
  id: string;
  productId: string;
  productName: string;
  storeId: string;
  storeName: string;
  oldPrice: number;
  newPrice: number;
  discountPercent: number;
  targetMaxPrice: number;
  rawUrl: string;
  affiliateUrl: string;
  channels: AlertChannel[];
  whatsappStatus: 'queued' | 'dispatched' | 'webhook_sent' | 'manual_ready';
  whatsappMessage: string;
  emailStatus?: 'sent' | 'queued' | 'disabled' | 'failed';
  createdAt: string;
  read: boolean;
  purchased: boolean;
  savedAmount: number;
}

export interface MonthlySavingsEntry {
  monthKey: string;
  label: string;
  savedTotal: number;
  dealsPurchased: number;
  alertsTriggered: number;
  avgDiscount: number;
  topStore: string;
}

export interface WhatsappGroupMirrorSource {
  jid: string;
  subject: string;
}

export interface WhatsappGroupMirrorConfig {
  enabled: boolean;
  sourceGroups: WhatsappGroupMirrorSource[];
  onlyWithConvertedAffiliateLink: boolean;
  replaceCompetitorInvites: boolean;
  appendFooter: boolean;
  preserveImage: boolean;
}

export interface WhatsappChannelMirrorSource {
  jid: string;
  name: string;
  inviteCode?: string;
  subscribers?: number;
  verified?: boolean;
}

export interface WhatsappChannelMirrorConfig {
  enabled: boolean;
  sourceChannels: WhatsappChannelMirrorSource[];
  onlyWithConvertedAffiliateLink: boolean;
  replaceCompetitorInvites: boolean;
  appendFooter: boolean;
  preserveImage: boolean;
}

export interface WhatsappMirrorConvertedLink {
  storeId: string;
  storeName: string;
  originalUrl: string;
  resolvedUrl: string;
  convertedUrl: string;
  usedMlLinkBuilder?: boolean;
}

export interface WhatsappMirrorLogEntry {
  id: string;
  sourceType?: 'group' | 'channel' | 'manual';
  sourceGroupJid: string;
  sourceGroupName: string;
  targetGroupName: string;
  originalSnippet: string;
  convertedMessage: string;
  convertedLinks: WhatsappMirrorConvertedLink[];
  hasImage: boolean;
  status: 'queued' | 'sent' | 'skipped' | 'failed';
  detail?: string;
  createdAt: string;
}

export type SoundAlertTone =
  | 'radar_siren'
  | 'cash_register'
  | 'sonar_pulse'
  | 'crystal_bell'
  | 'urgent_triple';

export interface BotConfig {
  enabled: boolean;
  scanIntervalSec: number;
  botScheduleMode?: '24h' | 'custom';
  botScheduleStart?: string;
  botScheduleEnd?: string;
  botScheduleDays?: number[];
  whatsappPhone: string;
  whatsappGroupName: string;
  whatsappGroupInviteUrl?: string;
  whatsappGroupJid?: string;
  autoForwardAllDealsToGroup?: boolean;
  autoForwardCouponsToGroup?: boolean;
  couponGroupIntervalHours?: number;
  lastCouponGroupSentAt?: string;
  nextCouponGroupSendAt?: string;
  whatsappWebhookUrl: string;
  whatsappTemplate: string;
  whatsappGroupMirror?: WhatsappGroupMirrorConfig;
  whatsappChannelMirror?: WhatsappChannelMirrorConfig;
  pushEnabled: boolean;
  pushMinDiscount: number;
  globalSilentMode?: boolean;
  soundAlertsEnabled?: boolean;
  soundAlertTone?: SoundAlertTone;
  soundAlertVolume?: number;
  soundAlertMinDiscount?: number;
  soundAlertCriticalOnly?: boolean;
  emailAlertsEnabled?: boolean;
  emailRecipient?: string;
  emailOnlyTargetPrice?: boolean;
  emailWebhookUrl?: string;
  lastEmailSentAt?: string;
  lastEmailStatus?: string;
  diagnosticLogRetentionHours?: number;
  lastDiagnosticCleanupAt?: string;
  lastDiagnosticPrunedCount?: number;
  performanceAlertThresholdMs?: number;
  maxAcceptablePingMs?: number;
  quietHoursStart: string;
  quietHoursEnd: string;
  autoDispatchWhatsApp: boolean;
  lastGreetingPeriodKey?: string;
  telegramGroupEnabled?: boolean;
  telegramBotToken?: string;
  telegramBotTokenConfigured?: boolean;
  telegramChatId?: string;
  telegramGroupName?: string;
  telegramImportedCount: number;
  lastScanAt: string;
}

export interface GroupForwardEntry {
  id: string;
  dealId: string;
  productName: string;
  storeName: string;
  price: number;
  referencePrice: number;
  discountPercent: number;
  couponCode?: string;
  affiliateUrl: string;
  groupName: string;
  message: string;
  status: 'webhook_sent' | 'ready_for_group' | 'sent_manually';
  createdAt: string;
  lastAttemptDetail?: string;
}

export interface AnnouncedDeal {
  id: string;
  productId: string;
  productName: string;
  category: string;
  brand: string;
  imageUrl: string;
  storeId: string;
  storeName: string;
  announcedPrice: number;
  referencePrice: number;
  announcedDiscountPercent: number;
  installments: string;
  shipping: string;
  rawUrl: string;
  affiliateUrl: string;
  verifiedByManualSearch: true;
  isLiveDiscovered?: boolean;
  couponCode?: string;
  couponLabel?: string;
  couponRule?: string;
  couponIsPageActivation?: boolean;
  announcedAt: string;
  expiresAt: string;
  lastVerifiedAt: string;
}

export interface StoreCoupon {
  id: string;
  storeId: string;
  storeName: string;
  storeDomain: string;
  storeAccentHex: string;
  code: string;
  title: string;
  description: string;
  discountLabel: string;
  minPurchaseLabel: string;
  category: string;
  affiliateUrl: string;
  verifiedAt: string;
  nextRefreshAt: string;
  verificationSource: 'google_search' | 'store_verified';
  sourceUrl?: string;
  active: boolean;
}

export interface CouponSyncMeta {
  lastRefreshedAt: string;
  nextRefreshAt: string;
  refreshIntervalMinutes: number;
  isRefreshing: boolean;
  verifiedStoresCount: number;
}

export interface CouponVerificationResult {
  ok: boolean;
  valid: boolean;
  status: 'valid' | 'expired';
  couponId: string;
  code?: string;
  storeName?: string;
  affectedDealsCount: number;
  detail: string;
}

export interface CouponRefreshResult {
  removedExpired?: Array<{id: string; code: string; storeName: string}>;
  affectedDealsCount?: number;
}

export interface StoreScanDiagnostic {
  storeId: string;
  storeName: string;
  encontradas_brutas: number;
  descartadas_por_duplicidade: number;
  descartadas_por_filtro: number;
  novas_salvas: number;
  erro: string | null;
  durationMs: number;
  pagesTried: number;
  sourceLabel?: string;
  timedOut?: boolean;
}

export interface DealScanCycleReport {
  cycleId: string;
  trigger: 'scheduler' | 'cron' | 'manual';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  activeStoresCount: number;
  totalRaw: number;
  totalDuplicate: number;
  totalFiltered: number;
  totalSaved: number;
  perStore: StoreScanDiagnostic[];
}

export interface DealFeedMeta {
  lastPublishedAt: string;
  nextPublishAt: string;
  publishIntervalMinutes: number;
  isPublishing: boolean;
  scanStartedAt?: string | null;
  lastScanCompletedAt?: string | null;
  lastScanTrigger?: 'scheduler' | 'cron' | 'manual';
  lastCycleReport?: DealScanCycleReport;
  recentCycleReports?: DealScanCycleReport[];
}

export interface StoreProductCoupon {
  code: string;
  title: string;
  discountLabel: string;
  minPurchaseLabel?: string;
  rule?: string;
  isProductSpecific: boolean;
  isPageActivation?: boolean;
  verifiedAt?: string;
}

export interface CrossStoreProductOffer {
  storeId: string;
  storeName: string;
  storeDomain: string;
  storeAccentHex: string;
  foundLivePrice: boolean;
  productTitle: string;
  imageUrl?: string;
  price: number | null;
  referencePrice?: number | null;
  discountPercent?: number | null;
  installments?: string;
  shipping?: string;
  rawUrl: string;
  affiliateUrl: string;
  sourceLabel: string;
  coupons: StoreProductCoupon[];
  matchSimilarity?: number;
}

export interface LiveProductStoreSearchResult {
  query: string;
  searchedAt: string;
  bestStoreName?: string;
  lowestPrice?: number | null;
  storesWithPriceCount: number;
  storesWithCouponCount: number;
  totalConfiguredStores: number;
  productImageUrl?: string;
  productNotFound?: boolean;
  results: CrossStoreProductOffer[];
}

export interface WhatsappQueueStatus {
  pendingCount: number;
  isProcessing: boolean;
  currentDealTitle: string | null;
  nextDelaySec: number | null;
  nextSendAt: string | null;
  remainingSec?: number | null;
  lastSentAt: string | null;
  lastSentTitle: string | null;
  minDelaySec: number;
  maxDelaySec: number;
}

export interface AppStateSnapshot {
  products: MonitoredProduct[];
  stores: StoreConfig[];
  alerts: AlertNotification[];
  monthlySavings: MonthlySavingsEntry[];
  botConfig: BotConfig;
  announcedDeals: AnnouncedDeal[];
  dealFeedMeta?: DealFeedMeta;
  publishedProductHistory?: string[];
  groupForwardLog?: GroupForwardEntry[];
  whatsappMirrorLog?: WhatsappMirrorLogEntry[];
  whatsappQueueStatus?: WhatsappQueueStatus;
  coupons: StoreCoupon[];
  couponMeta: CouponSyncMeta;
}

export interface ParsedTelegramRule {
  name: string;
  category: string;
  targetMinPrice: number;
  targetMaxPrice: number;
  minDiscountPercent: number;
  storeIds: string[];
  sourceFormat: string;
}

export type TravelScope = 'national' | 'international';

export interface Airport {
  iata: string;
  name: string;
  city: string;
  stateOrCountry: string;
  region: string;
  isBrazilian: boolean;
  hasInternationalFlights: boolean;
  lat: number;
  lon: number;
}

export interface FlightGroundingSource {
  title: string;
  url: string;
  domain: string;
  isOfficialAirline: boolean;
}

export interface FlightLegDetail {
  originIata: string;
  originCity: string;
  destinationIata: string;
  destinationCity: string;
  airlineCode: string;
  airlineName: string;
  airlineAccent: string;
  flightNumber: string;
  departureTime: string;
  arrivalTime: string;
  durationMinutes: number;
  stops: number;
  stopLabel: string;
  priceBrl: number;
  rawUrl: string;
  officialUrl: string;
  hasDirectAirlineDeepLink?: boolean;
  affiliatePartnerUrl: string;
}

export interface FlightReturnLeg {
  originIata: string;
  destinationIata: string;
  airlineCode: string;
  airlineName: string;
  airlineAccent: string;
  flightNumber: string;
  aircraft?: string;
  isMultiAirline?: boolean;
  departureTime: string;
  arrivalTime: string;
  durationMinutes: number;
  stops: number;
  stopLabel: string;
  stopAirports?: string[];
}

export interface FlightFareOffer {
  id: string;
  airlineCode: string;
  airlineName: string;
  airlineAccent: string;
  flightNumber: string;
  aircraft?: string;
  isMultiAirline?: boolean;
  departureTime: string;
  arrivalTime: string;
  durationMinutes: number;
  stops: number;
  stopLabel: string;
  returnLeg?: FlightReturnLeg;
  cabinClass: 'Econômica' | 'Econômica Premium' | 'Executiva';
  baggageIncluded: string;
  priceCash: number;
  taxIncluded: number;
  roundTripTotal: number;
  priceIncludesTaxes?: boolean;
  priceUpdatedAt?: string;
  milesEstimate: number;
  rawUrl: string;
  officialUrl: string;
  hasDirectAirlineDeepLink?: boolean;
  affiliatePartnerUrl: string;
  sourceLabel: string;
  isLiveVerified?: boolean;
  connectionHubIata?: string;
  connectionHubCity?: string;
  isSplitConnection?: boolean;
  legs?: [FlightLegDetail, FlightLegDetail];
}

export interface FlightPriceHistoryPoint {
  date: string;
  minPrice: number;
  avgPrice: number;
}

export type TripType = 'roundtrip' | 'oneway' | 'returnonly';

export interface FlightComparisonResult {
  scope: TravelScope;
  origin: Airport;
  destination: Airport;
  connectionHub?: Airport;
  connectionMode?: 'direct_international' | 'auto_hub' | 'custom_hub';
  recommendedHubIata?: string;
  departureDate: string;
  returnDate?: string;
  tripType: TripType;
  passengers: number;
  cabinClass: 'Econômica' | 'Econômica Premium' | 'Executiva';
  distanceKm: number;
  lowestPrice: number;
  avgPrice: number;
  highestPrice: number;
  typicalPriceLow?: number;
  typicalPriceHigh?: number;
  bestAirlineName: string;
  offers: FlightFareOffer[];
  priceHistory: FlightPriceHistoryPoint[];
  isLiveData?: boolean;
  fetchedAt?: string;
  stale?: boolean;
  cachedAt?: string;
  staleReason?: string;
  cooldownUntil?: string;
  cooldownRemainingSec?: number;
  googleFlightsAllUrl?: string;
  groundingSources?: FlightGroundingSource[];
  liveSearchSummary?: string;
  providerName?: string;
  providerSource?: 'google_html' | 'google_rpc' | 'google_proxy' | 'kiwi_fallback';
  isAlternativeProvider?: boolean;
  providerWarning?: string;
  avoidThirdParty?: boolean;
  totalBeforeThirdPartyFilter?: number;
  filteredOutByThirdPartyCount?: number;
}

export interface FlightCalendarDayPrice {
  date: string;
  returnDate?: string;
  lowestPrice: number | null;
  airlineCode?: string;
  isCheapest?: boolean;
  isBelowAverage?: boolean;
  isPast?: boolean;
}

export interface FlightMonthlyCalendarResult {
  originIata: string;
  originCity: string;
  destinationIata: string;
  destinationCity: string;
  yearMonth: string; // YYYY-MM
  tripType: TripType;
  stayDays: number;
  passengers: number;
  cabinClass: 'Econômica' | 'Econômica Premium' | 'Executiva';
  days: FlightCalendarDayPrice[];
  lowestMonthPrice: number | null;
  avgMonthPrice: number | null;
  cheapestDate: string | null;
  cheapestReturnDate?: string | null;
  pricedDaysCount: number;
  providerName: string;
  fetchedAt: string;
  stale?: boolean;
}

export interface MemberFlightAlert {
  id: string;
  userId: string;
  scope: TravelScope;
  originIata: string;
  originCity: string;
  destinationIata: string;
  destinationCity: string;
  departureDate: string;
  returnDate?: string;
  tripType: TripType;
  passengers: number;
  cabinClass: 'Econômica' | 'Econômica Premium' | 'Executiva';
  targetMaxPrice: number;
  lastKnownPrice: number;
  lastKnownAirline?: string;
  bookingUrl: string;
  active: boolean;
  triggered: boolean;
  lastCheckedAt: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface WhatsappForwarderSettings {
  senderPhone: string;
  senderDisplayName: string;
  enabled: boolean;
  welcomeMessage: string;
  groupName?: string;
  groupInviteUrl?: string;
  autoForwardAllDealsToGroup?: boolean;
  updatedByUid: string;
  updatedAt?: string;
}

export interface WhatsappSubscriber {
  uid: string;
  displayName: string;
  phoneNumber: string;
  optIn: boolean;
  receiveProducts: boolean;
  receiveFlights: boolean;
  selectedProducts: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface WhatsappForwarderDispatchResult {
  sentCount: number;
  failedCount: number;
  totalCount: number;
  mode: 'webhook' | 'manual_only';
  results: Array<{
    uid: string;
    phoneNumber: string;
    displayName: string;
    ok: boolean;
    detail?: string;
  }>;
}

export interface StorePriceHistoryPoint {
  date: string;
  label: string;
  price: number;
  isLive?: boolean;
}

export interface LinkCompareStoreOffer extends CrossStoreProductOffer {
  history: StorePriceHistoryPoint[];
  lowestHistoricalPrice: number | null;
  averageHistoricalPrice: number | null;
  highestHistoricalPrice: number | null;
  pricePositionLabel?: string;
  isEstimatedHistory: boolean;
}

export interface CustomerLinkCompareResult {
  inputRaw: string;
  isUrlInput: boolean;
  sourceDomain?: string;
  sourceStoreName?: string;
  resolvedTitle: string;
  resolvedQuery: string;
  resolvedImageUrl?: string;
  sourceExtractedPrice?: number | null;
  searchedAt: string;
  bestStoreName?: string;
  lowestPrice?: number | null;
  highestPrice?: number | null;
  potentialSavings?: number | null;
  storesWithPriceCount: number;
  totalConfiguredStores: number;
  productNotFound?: boolean;
  extractedIdentity?: {
    brand?: string;
    model?: string;
    sku?: string;
    specs?: string[];
    primaryNoun?: string;
  };
  results: LinkCompareStoreOffer[];
}

export interface CustomerPriceWatch {
  id: string;
  ownerUid: string;
  ownerName: string;
  phoneNumber: string;
  productName: string;
  searchQuery: string;
  sourceUrl?: string;
  imageUrl?: string;
  targetMaxPrice: number;
  currentBestPrice: number | null;
  currentBestStoreId?: string;
  currentBestStoreName?: string;
  currentBestAffiliateUrl?: string;
  status: 'watching' | 'notified' | 'paused';
  createdAt: string;
  updatedAt: string;
  lastCheckedAt?: string;
  lastNotifiedAt?: string;
  lastNotifiedPrice?: number;
  lastNotifyDetail?: string;
}

export type ActiveTab =
  | 'deals'
  | 'link-compare'
  | 'coupons'
  | 'radar'
  | 'compare'
  | 'travel'
  | 'alerts'
  | 'savings'
  | 'stores'
  | 'automation'
  | 'forwarder';
