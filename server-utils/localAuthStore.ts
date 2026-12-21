import crypto from 'crypto';
import type express from 'express';
import fs from 'fs';
import path from 'path';
import type {BotConfig, MemberFlightAlert} from '../src/types.ts';
import {normalizePhoneE164} from '../src/utils/phone.ts';

export interface StoredLocalSavedDeal {
  id: string;
  userId: string;
  dealType: 'product' | 'flight';
  title: string;
  storeOrAirline: string;
  price: number;
  affiliateUrl: string;
  createdAt: string;
}

export interface StoredLocalWhatsappSub {
  uid: string;
  displayName: string;
  phoneNumber: string;
  optIn: boolean;
  receiveProducts: boolean;
  receiveFlights: boolean;
  selectedProducts: string[];
  createdAt: string;
  updatedAt: string;
}

export interface StoredLocalAccount {
  uid: string;
  authProvider: 'email' | 'phone';
  email: string | null;
  phoneNumber: string | null;
  displayName: string;
  role: 'member' | 'admin';
  preferredCategories: string[];
  passwordSalt: string;
  passwordHash: string;
  savedDeals: StoredLocalSavedDeal[];
  flightAlerts?: MemberFlightAlert[];
  whatsappSubscription: StoredLocalWhatsappSub | null;
  createdAt: string;
  updatedAt: string;
}

const SESSION_COOKIE_NAME = 'ma027_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EMAIL_VALIDATION_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DEFAULT_ADMIN_EMAILS = [
  'heitormodder_yt@hotmail.com',
  'paulogabrielcm26@gmail.com',
] as const;

function buildAdminEmailSet(): Set<string> {
  const rawEnv = [process.env.ADMIN_EMAILS, process.env.ADMIN_EMAIL]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(',');
  const envEmails = rawEnv
    .split(/[,;\s]+/)
    .map((email) => email.trim().toLowerCase())
    .filter((email) => EMAIL_VALIDATION_REGEX.test(email));
  return new Set<string>([...DEFAULT_ADMIN_EMAILS, ...envEmails]);
}

function resolveSessionSecret(dataDir: string): string {
  const envSecret = process.env.SESSION_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) return envSecret;
  const secretFile = path.join(dataDir, '.session-secret');
  try {
    if (fs.existsSync(secretFile)) {
      const stored = fs.readFileSync(secretFile, 'utf-8').trim();
      if (stored.length >= 32) return stored;
    }
    const generated = crypto.randomBytes(32).toString('hex');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, {recursive: true});
    }
    fs.writeFileSync(secretFile, generated, {encoding: 'utf-8', mode: 0o600});
    return generated;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
}

function hashPasswordScrypt(password: string): {salt: string; hash: string} {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return {salt, hash};
}

function verifyPasswordScrypt(password: string, salt: string, expectedHashHex: string): boolean {
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHashHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    if (pair.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(pair.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isHttpsRequest(req: express.Request): boolean {
  if (req.secure) return true;
  const forwarded = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return forwarded.split(',')[0].trim() === 'https';
}

function setSessionCookie(req: express.Request, res: express.Response, token: string) {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const https = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`,
    https ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (https) parts.push('Secure', 'Partitioned');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: express.Request, res: express.Response) {
  const https = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    https ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (https) parts.push('Secure', 'Partitioned');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function registerAuthRoutes(
  app: express.Express,
  deps: {dataDir: string; rootDir: string; getBotConfig: () => BotConfig},
) {
  const accountsFile = path.join(deps.dataDir, 'accounts-db.json');
  const sessionSecret = resolveSessionSecret(deps.dataDir);
  const authRateBuckets = new Map<string, number[]>();
  const adminEmailSet = buildAdminEmailSet();
  const isAdminEmail = (email?: string | null): boolean => {
    const normalized = String(email || '').trim().toLowerCase();
    return normalized.length >= 3 && adminEmailSet.has(normalized);
  };

  const loadLocalAccounts = (): StoredLocalAccount[] => {
    try {
      if (fs.existsSync(accountsFile)) {
        const parsed = JSON.parse(fs.readFileSync(accountsFile, 'utf-8')) as unknown;
        if (Array.isArray(parsed)) return parsed as StoredLocalAccount[];
      }
    } catch (err) {
      console.warn('Could not read local accounts DB:', err);
    }
    return [];
  };

  const saveLocalAccounts = (accounts: StoredLocalAccount[]) => {
    try {
      if (!fs.existsSync(deps.dataDir)) {
        fs.mkdirSync(deps.dataDir, {recursive: true});
      }
      const tmpFile = `${accountsFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(accounts, null, 2), 'utf-8');
      fs.renameSync(tmpFile, accountsFile);
    } catch (err) {
      console.warn('Could not persist local accounts DB:', err);
    }
  };

  const localAccounts: StoredLocalAccount[] = loadLocalAccounts();

  const signAccountSessionToken = (uid: string): string => {
    const payloadB64 = Buffer.from(
      JSON.stringify({uid, exp: Date.now() + SESSION_TTL_MS}),
      'utf8',
    ).toString('base64url');
    const sigB64 = crypto
      .createHmac('sha256', sessionSecret)
      .update(payloadB64)
      .digest('base64url');
    return `${payloadB64}.${sigB64}`;
  };

  const verifyAccountSessionToken = (token: string): string | null => {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return null;
    try {
      const expectedSig = crypto
        .createHmac('sha256', sessionSecret)
        .update(payloadB64)
        .digest('base64url');
      const a = Buffer.from(sigB64, 'utf8');
      const b = Buffer.from(expectedSig, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
      const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        uid?: string;
        exp?: number;
      };
      if (!decoded.uid || typeof decoded.exp !== 'number' || Date.now() > decoded.exp) {
        return null;
      }
      return decoded.uid;
    } catch {
      return null;
    }
  };

  const isAuthRateLimited = (ipKey: string): boolean => {
    const now = Date.now();
    const windowMs = 5 * 60 * 1000;
    if (authRateBuckets.size > 500) {
      for (const [key, timestamps] of authRateBuckets.entries()) {
        const valid = timestamps.filter((ts) => now - ts < windowMs);
        if (valid.length === 0) authRateBuckets.delete(key);
        else authRateBuckets.set(key, valid);
      }
    }
    const recent = (authRateBuckets.get(ipKey) || []).filter((ts) => now - ts < windowMs);
    if (recent.length >= 20) {
      authRateBuckets.set(ipKey, recent);
      return true;
    }
    recent.push(now);
    authRateBuckets.set(ipKey, recent);
    return false;
  };

  const sanitizeAccountPayload = (account: StoredLocalAccount) => {
    const botConfig = deps.getBotConfig();
    return {
      user: {
        uid: account.uid,
        displayName: account.displayName,
        email: account.email,
        phoneNumber: account.phoneNumber,
        photoURL: null,
        authProvider: account.authProvider,
      },
      profile: {
        uid: account.uid,
        displayName: account.displayName,
        role: 'member' as const,
        preferredCategories: account.preferredCategories,
      },
      savedDeals: account.savedDeals,
      flightAlerts: Array.isArray(account.flightAlerts) ? account.flightAlerts : [],
      whatsappSubscription: account.whatsappSubscription,
      forwarderSettings:
        botConfig.whatsappGroupInviteUrl || botConfig.whatsappPhone
          ? {
              senderPhone: botConfig.whatsappPhone || '',
              senderDisplayName: 'Mega Achados 027',
              enabled: Boolean(botConfig.autoDispatchWhatsApp || botConfig.enabled),
              welcomeMessage: '',
              groupName: botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027',
              groupInviteUrl: botConfig.whatsappGroupInviteUrl || '',
              autoForwardAllDealsToGroup: botConfig.autoForwardAllDealsToGroup !== false,
              updatedByUid: 'server',
            }
          : null,
    };
  };

  const getAuthenticatedLocalAccount = (
    req: express.Request,
    requireCsrfHeader = false,
  ): StoredLocalAccount | null => {
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) {
      const uid = verifyAccountSessionToken(header.slice(7).trim());
      return uid ? localAccounts.find((a) => a.uid === uid) || null : null;
    }
    const cookieToken = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
    if (!cookieToken) return null;
    if (requireCsrfHeader && req.headers['x-requested-with'] !== 'MegaAchadosApp') return null;
    const uid = verifyAccountSessionToken(cookieToken);
    return uid ? localAccounts.find((a) => a.uid === uid) || null : null;
  };

  app.post('/api/auth/register', (req, res) => {
    const ipKey = req.ip || req.socket.remoteAddress || 'unknown';
    if (isAuthRateLimited(ipKey)) {
      res.status(429).json({error: 'Muitas tentativas seguidas. Aguarde alguns minutos e tente novamente.'});
      return;
    }

    const body = req.body || {};
    const method: 'email' | 'phone' = body.method === 'phone' ? 'phone' : 'email';
    const rawIdentifier = String(body.identifier || '').trim();
    const rawPassword = String(body.password || '');
    const rawName = String(body.displayName || '').trim().slice(0, 80);
    const rawCategories: string[] = Array.isArray(body.preferredCategories)
      ? Array.from(
          new Set<string>(
            (body.preferredCategories as unknown[])
              .map((c: unknown) => String(c || '').trim().slice(0, 40))
              .filter((c): c is string => c.length > 0),
          ),
        ).slice(0, 8)
      : [];

    if (rawPassword.length < 6 || rawPassword.length > 128) {
      res.status(400).json({error: 'A senha precisa ter pelo menos 6 caracteres.'});
      return;
    }

    let email: string | null = null;
    let phoneNumber: string | null = null;

    if (method === 'email') {
      const normalizedEmail = rawIdentifier.toLowerCase().slice(0, 160);
      if (!EMAIL_VALIDATION_REGEX.test(normalizedEmail)) {
        res.status(400).json({error: 'Informe um endereço de e-mail válido.'});
        return;
      }
      if (isAdminEmail(normalizedEmail)) {
        res.status(403).json({
          error: 'Esta conta de administrador utiliza autenticação verificada via Google. Use o botão Entrar com Google.',
        });
        return;
      }
      if (localAccounts.some((a) => a.email && a.email.toLowerCase() === normalizedEmail)) {
        res.status(409).json({error: 'Já existe uma conta cadastrada com este e-mail. Use a aba Entrar.'});
        return;
      }
      email = normalizedEmail;
      const optionalPhone = String(body.whatsappPhone || '').trim();
      if (optionalPhone) phoneNumber = normalizePhoneE164(optionalPhone);
    } else {
      const normalizedPhone = normalizePhoneE164(rawIdentifier);
      if (!normalizedPhone) {
        res.status(400).json({
          error: 'Informe um número de celular válido com DDD (ex: (27) 99999-9999).',
        });
        return;
      }
      if (localAccounts.some((a) => a.phoneNumber === normalizedPhone)) {
        res.status(409).json({
          error: 'Já existe uma conta cadastrada com este número de celular. Use a aba Entrar.',
        });
        return;
      }
      phoneNumber = normalizedPhone;
    }

    const displayName =
      rawName ||
      (email ? email.split('@')[0].slice(0, 40) : `Membro ${phoneNumber?.slice(-4) || '027'}`);
    const nowIso = new Date().toISOString();
    const uid = `acc_${crypto.randomBytes(12).toString('hex')}`;
    const {salt, hash} = hashPasswordScrypt(rawPassword);

    const whatsappSubscription: StoredLocalWhatsappSub | null = phoneNumber
      ? {
          uid,
          displayName,
          phoneNumber,
          optIn: true,
          receiveProducts: true,
          receiveFlights: false,
          selectedProducts: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        }
      : null;

    const newAccount: StoredLocalAccount = {
      uid,
      authProvider: method,
      email,
      phoneNumber,
      displayName,
      role: 'member',
      preferredCategories: rawCategories,
      passwordSalt: salt,
      passwordHash: hash,
      savedDeals: [],
      flightAlerts: [],
      whatsappSubscription,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    localAccounts.push(newAccount);
    saveLocalAccounts(localAccounts);

    const token = signAccountSessionToken(newAccount.uid);
    setSessionCookie(req, res, token);
    res.status(201).json({token, ...sanitizeAccountPayload(newAccount)});
  });

  app.post('/api/auth/login', (req, res) => {
    const ipKey = req.ip || req.socket.remoteAddress || 'unknown';
    if (isAuthRateLimited(ipKey)) {
      res.status(429).json({error: 'Muitas tentativas seguidas. Aguarde alguns minutos e tente novamente.'});
      return;
    }

    const body = req.body || {};
    const rawIdentifier = String(body.identifier || '').trim();
    const rawPassword = String(body.password || '');

    if (!rawIdentifier || !rawPassword) {
      res.status(400).json({error: 'Informe seu e-mail ou número de celular e sua senha.'});
      return;
    }

    let account: StoredLocalAccount | undefined;
    if (rawIdentifier.includes('@')) {
      const normEmail = rawIdentifier.toLowerCase();
      account = localAccounts.find((a) => a.email && a.email.toLowerCase() === normEmail);
    } else {
      const normPhone = normalizePhoneE164(rawIdentifier);
      if (normPhone) account = localAccounts.find((a) => a.phoneNumber === normPhone);
    }

    if (!account || !verifyPasswordScrypt(rawPassword, account.passwordSalt, account.passwordHash)) {
      res.status(401).json({error: 'E-mail/celular ou senha incorretos. Verifique e tente novamente.'});
      return;
    }

    const token = signAccountSessionToken(account.uid);
    setSessionCookie(req, res, token);
    res.json({token, ...sanitizeAccountPayload(account)});
  });

  app.post('/api/auth/logout', (req, res) => {
    if (
      !req.headers.authorization?.startsWith('Bearer ') &&
      req.headers['x-requested-with'] !== 'MegaAchadosApp'
    ) {
      res.status(403).json({error: 'Requisição inválida.'});
      return;
    }
    clearSessionCookie(req, res);
    res.json({ok: true});
  });

  app.get('/api/auth/me', (req, res) => {
    const account = getAuthenticatedLocalAccount(req, false);
    if (!account) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    res.json({token: signAccountSessionToken(account.uid), ...sanitizeAccountPayload(account)});
  });

  app.put('/api/account/profile', (req, res) => {
    const account = getAuthenticatedLocalAccount(req, true);
    if (!account) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    const body = req.body || {};
    const cleanName = String(body.displayName || '').trim().slice(0, 80);
    if (cleanName) {
      account.displayName = cleanName;
      if (account.whatsappSubscription) {
        account.whatsappSubscription.displayName = cleanName;
        account.whatsappSubscription.updatedAt = new Date().toISOString();
      }
    }
    if (Array.isArray(body.preferredCategories)) {
      account.preferredCategories = Array.from(
        new Set<string>(
          (body.preferredCategories as unknown[])
            .map((c: unknown) => String(c || '').trim().slice(0, 40))
            .filter((c): c is string => c.length > 0),
        ),
      ).slice(0, 8);
    }
    account.updatedAt = new Date().toISOString();
    saveLocalAccounts(localAccounts);
    res.json(sanitizeAccountPayload(account));
  });

  app.post('/api/account/saved-deals/toggle', (req, res) => {
    const account = getAuthenticatedLocalAccount(req, true);
    if (!account) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    const body = req.body || {};
    const cleanId = String(body.id || '')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120);
    if (!cleanId) {
      res.status(400).json({error: 'Identificador da oferta inválido.'});
      return;
    }

    const existingIdx = account.savedDeals.findIndex((d) => d.id === cleanId);
    let saved = false;
    if (existingIdx >= 0) {
      account.savedDeals.splice(existingIdx, 1);
    } else {
      const rawUrl = String(body.affiliateUrl || '').trim().slice(0, 1200);
      const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : 'https://megaachados027.app';
      account.savedDeals.unshift({
        id: cleanId,
        userId: account.uid,
        dealType: body.dealType === 'flight' ? 'flight' : 'product',
        title: String(body.title || 'Oferta Mega Achados 027').trim().slice(0, 180),
        storeOrAirline: String(body.storeOrAirline || 'Loja Parceira').trim().slice(0, 80),
        price: Math.max(0, Math.min(1000000, Number(body.price) || 0)),
        affiliateUrl: safeUrl,
        createdAt: new Date().toISOString(),
      });
      account.savedDeals = account.savedDeals.slice(0, 100);
      saved = true;
    }

    account.updatedAt = new Date().toISOString();
    saveLocalAccounts(localAccounts);
    res.json({saved, savedDeals: account.savedDeals});
  });

  app.put('/api/account/whatsapp', (req, res) => {
    const account = getAuthenticatedLocalAccount(req, true);
    if (!account) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    const body = req.body || {};
    const normalizedPhone = normalizePhoneE164(String(body.phoneNumber || ''));
    if (!normalizedPhone) {
      res.status(400).json({
        error: 'Informe um número de WhatsApp válido com DDD (ex: (27) 99999-9999).',
      });
      return;
    }

    const selectedProducts: string[] = Array.isArray(body.selectedProducts)
      ? Array.from(
          new Set<string>(
            (body.selectedProducts as unknown[])
              .map((p: unknown) => String(p || '').trim().slice(0, 80))
              .filter((p): p is string => p.length > 0),
          ),
        ).slice(0, 20)
      : account.whatsappSubscription?.selectedProducts || [];

    const nowIso = new Date().toISOString();
    account.whatsappSubscription = {
      uid: account.uid,
      displayName: account.displayName,
      phoneNumber: normalizedPhone,
      optIn: body.optIn !== false,
      receiveProducts: body.receiveProducts !== false,
      receiveFlights: Boolean(body.receiveFlights),
      selectedProducts,
      createdAt: account.whatsappSubscription?.createdAt || nowIso,
      updatedAt: nowIso,
    };
    account.updatedAt = nowIso;
    saveLocalAccounts(localAccounts);
    res.json({whatsappSubscription: account.whatsappSubscription});
  });

  app.delete('/api/account/whatsapp', (req, res) => {
    const account = getAuthenticatedLocalAccount(req, true);
    if (!account) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    account.whatsappSubscription = null;
    account.updatedAt = new Date().toISOString();
    saveLocalAccounts(localAccounts);
    res.json({ok: true});
  });

  // --- Member Personal Flight Price Alerts (Local Accounts + Firebase Fallback Store) ---
  const externalFlightAlertsFile = path.join(deps.dataDir, 'member-flight-alerts.json');
  const loadExternalFlightAlerts = (): Record<string, MemberFlightAlert[]> => {
    try {
      if (fs.existsSync(externalFlightAlertsFile)) {
        const parsed = JSON.parse(fs.readFileSync(externalFlightAlertsFile, 'utf-8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, MemberFlightAlert[]>;
        }
      }
    } catch {
      // Ignore corrupt cache
    }
    return {};
  };
  const saveExternalFlightAlerts = (store: Record<string, MemberFlightAlert[]>) => {
    try {
      if (!fs.existsSync(deps.dataDir)) fs.mkdirSync(deps.dataDir, {recursive: true});
      const tmp = `${externalFlightAlertsFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf-8');
      fs.renameSync(tmp, externalFlightAlertsFile);
    } catch {
      // Ignore write errors
    }
  };
  const externalFlightAlertsByUid: Record<string, MemberFlightAlert[]> = loadExternalFlightAlerts();

  const resolveFlightAlertsOwner = async (
    req: express.Request,
  ): Promise<{
    uid: string;
    getList: () => MemberFlightAlert[];
    setList: (next: MemberFlightAlert[]) => void;
  } | null> => {
    const localAcc = getAuthenticatedLocalAccount(req, true);
    if (localAcc) {
      return {
        uid: localAcc.uid,
        getList: () => (Array.isArray(localAcc.flightAlerts) ? localAcc.flightAlerts : []),
        setList: (next) => {
          localAcc.flightAlerts = next;
          localAcc.updatedAt = new Date().toISOString();
          saveLocalAccounts(localAccounts);
        },
      };
    }
    const customer = await verifyAuthenticatedCustomer(req);
    if (customer) {
      return {
        uid: customer.uid,
        getList: () =>
          Array.isArray(externalFlightAlertsByUid[customer.uid])
            ? externalFlightAlertsByUid[customer.uid]
            : [],
        setList: (next) => {
          externalFlightAlertsByUid[customer.uid] = next;
          saveExternalFlightAlerts(externalFlightAlertsByUid);
        },
      };
    }
    return null;
  };

  app.get('/api/account/flight-alerts', async (req, res) => {
    const owner = await resolveFlightAlertsOwner(req);
    if (!owner) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    res.json({flightAlerts: owner.getList()});
  });

  app.post('/api/account/flight-alerts', async (req, res) => {
    const owner = await resolveFlightAlertsOwner(req);
    if (!owner) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    const body = req.body || {};
    const originIata = String(body.originIata || '').trim().toUpperCase();
    const destinationIata = String(body.destinationIata || '').trim().toUpperCase();
    const departureDate = String(body.departureDate || '').trim();
    const returnDate = body.returnDate ? String(body.returnDate).trim() : '';
    if (
      !/^[A-Z]{3}$/.test(originIata) ||
      !/^[A-Z]{3}$/.test(destinationIata) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(departureDate)
    ) {
      res.status(400).json({error: 'Informe rota e data válidas para criar o alerta de voo.'});
      return;
    }
    const tripType: 'roundtrip' | 'oneway' | 'returnonly' =
      body.tripType === 'returnonly'
        ? 'returnonly'
        : body.tripType === 'oneway'
          ? 'oneway'
          : 'roundtrip';
    const scope = body.scope === 'international' ? 'international' : 'national';
    const passengers = Math.max(1, Math.min(9, Math.round(Number(body.passengers) || 1)));
    const cabinClass: 'Econômica' | 'Econômica Premium' | 'Executiva' =
      body.cabinClass === 'Executiva'
        ? 'Executiva'
        : body.cabinClass === 'Econômica Premium'
          ? 'Econômica Premium'
          : 'Econômica';
    const targetMaxPrice = Math.max(50, Math.min(500000, Math.round(Number(body.targetMaxPrice) || 0)));
    const lastKnownPrice = Math.max(0, Math.min(500000, Math.round(Number(body.lastKnownPrice) || 0)));
    const rawId = String(body.id || `flt-${originIata}-${destinationIata}-${departureDate}-${tripType}`)
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .slice(0, 120);
    const nowIso = new Date().toISOString();
    const cleanBookingUrl = String(body.bookingUrl || 'https://www.google.com/travel/flights').trim().slice(0, 1200);

    const list = [...owner.getList()];
    const existingIdx = list.findIndex((a) => a.id === rawId);
    const entry: MemberFlightAlert = {
      id: rawId,
      userId: owner.uid,
      scope,
      originIata,
      originCity: String(body.originCity || originIata).trim().slice(0, 80) || originIata,
      destinationIata,
      destinationCity: String(body.destinationCity || destinationIata).trim().slice(0, 80) || destinationIata,
      departureDate,
      ...(tripType === 'roundtrip' && /^\d{4}-\d{2}-\d{2}$/.test(returnDate) ? {returnDate} : {}),
      tripType,
      passengers,
      cabinClass,
      targetMaxPrice,
      lastKnownPrice,
      lastKnownAirline: String(body.lastKnownAirline || '').trim().slice(0, 80),
      bookingUrl: cleanBookingUrl.length >= 8 ? cleanBookingUrl : 'https://www.google.com/travel/flights',
      active: true,
      triggered: lastKnownPrice > 0 && lastKnownPrice <= targetMaxPrice,
      lastCheckedAt: nowIso,
      createdAt: existingIdx >= 0 ? list[existingIdx].createdAt || nowIso : nowIso,
      updatedAt: nowIso,
    };

    if (existingIdx >= 0) {
      list[existingIdx] = entry;
    } else {
      list.unshift(entry);
    }
    const nextList = list.slice(0, 20);
    owner.setList(nextList);
    res.status(201).json({alert: entry, flightAlerts: nextList});
  });

  app.patch('/api/account/flight-alerts/:alertId', async (req, res) => {
    const owner = await resolveFlightAlertsOwner(req);
    if (!owner) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    const alertId = String(req.params.alertId || '').trim();
    const list = [...owner.getList()];
    const idx = list.findIndex((a) => a.id === alertId);
    if (idx < 0) {
      res.status(404).json({error: 'Alerta de voo não encontrado.'});
      return;
    }
    const body = req.body || {};
    const current = list[idx];
    const nextTarget =
      typeof body.targetMaxPrice === 'number' && Number.isFinite(body.targetMaxPrice)
        ? Math.max(50, Math.min(500000, Math.round(body.targetMaxPrice)))
        : current.targetMaxPrice;
    const nextPrice =
      typeof body.lastKnownPrice === 'number' && Number.isFinite(body.lastKnownPrice)
        ? Math.max(0, Math.min(500000, Math.round(body.lastKnownPrice)))
        : current.lastKnownPrice;
    const nowIso = new Date().toISOString();

    const updated: MemberFlightAlert = {
      ...current,
      targetMaxPrice: nextTarget,
      lastKnownPrice: nextPrice,
      lastKnownAirline:
        typeof body.lastKnownAirline === 'string'
          ? body.lastKnownAirline.trim().slice(0, 80)
          : current.lastKnownAirline,
      bookingUrl:
        typeof body.bookingUrl === 'string' && body.bookingUrl.trim().length >= 8
          ? body.bookingUrl.trim().slice(0, 1200)
          : current.bookingUrl,
      active: typeof body.active === 'boolean' ? body.active : current.active,
      triggered: nextPrice > 0 && nextPrice <= nextTarget,
      lastCheckedAt: typeof body.lastCheckedAt === 'string' ? body.lastCheckedAt.slice(0, 40) : nowIso,
      updatedAt: nowIso,
    };

    list[idx] = updated;
    owner.setList(list);
    res.json({alert: updated, flightAlerts: list});
  });

  app.delete('/api/account/flight-alerts/:alertId', async (req, res) => {
    const owner = await resolveFlightAlertsOwner(req);
    if (!owner) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    const alertId = String(req.params.alertId || '').trim();
    const nextList = owner.getList().filter((a) => a.id !== alertId);
    owner.setList(nextList);
    res.json({ok: true, flightAlerts: nextList});
  });

  const firebaseWebApiKey = (() => {
    try {
      const cfgPath = path.resolve(deps.rootDir, 'firebase-applet-config.json');
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as {apiKey?: string};
        return typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
      }
    } catch {
      // Ignore
    }
    return '';
  })();

  const verifiedFirebaseAdminCache = new Map<string, {email: string; expiresAt: number}>();
  const verifiedFirebaseUserCache = new Map<
    string,
    {uid: string; email: string; displayName: string; emailVerified: boolean; expiresAt: number}
  >();

  async function verifyAdminRequest(req: express.Request): Promise<boolean> {
    const localAccount = getAuthenticatedLocalAccount(req, true);
    if (localAccount?.role === 'admin' && isAdminEmail(localAccount.email)) {
      return true;
    }

    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ') || !firebaseWebApiKey) {
      return false;
    }
    const idToken = authHeader.slice(7).trim();
    if (!idToken || idToken.length < 40 || idToken.length > 4096) {
      return false;
    }

    const tokenHash = crypto.createHash('sha256').update(idToken).digest('hex');
    const cached = verifiedFirebaseAdminCache.get(tokenHash);
    if (cached && cached.expiresAt > Date.now()) {
      return isAdminEmail(cached.email);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const lookupRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseWebApiKey)}`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({idToken}),
        },
      );
      if (!lookupRes.ok) return false;
      const lookupJson = (await lookupRes.json()) as {
        users?: Array<{email?: string; emailVerified?: boolean}>;
      };
      const firstUser = lookupJson.users?.[0];
      const email = (firstUser?.email || '').trim().toLowerCase();
      if (firstUser?.emailVerified && isAdminEmail(email)) {
        verifiedFirebaseAdminCache.set(tokenHash, {
          email,
          expiresAt: Date.now() + 2 * 60 * 1000,
        });
        if (verifiedFirebaseAdminCache.size > 100) {
          const oldest = verifiedFirebaseAdminCache.keys().next().value;
          if (oldest) verifiedFirebaseAdminCache.delete(oldest);
        }
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  app.get('/api/auth/admin-status', async (req, res) => {
    const isAdmin = await verifyAdminRequest(req);
    res.json({isAdmin});
  });

  async function verifyAuthenticatedCustomer(
    req: express.Request,
  ): Promise<{uid: string; displayName: string; email?: string; isAdmin: boolean} | null> {
    const localAccount = getAuthenticatedLocalAccount(req, true);
    if (localAccount) {
      return {
        uid: localAccount.uid,
        displayName: localAccount.displayName || 'Cliente',
        email: localAccount.email || undefined,
        isAdmin: Boolean(localAccount.role === 'admin' && isAdminEmail(localAccount.email)),
      };
    }

    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ') || !firebaseWebApiKey) {
      return null;
    }
    const idToken = authHeader.slice(7).trim();
    if (!idToken || idToken.length < 40 || idToken.length > 4096) {
      return null;
    }

    const tokenHash = crypto.createHash('sha256').update(idToken).digest('hex');
    const cached = verifiedFirebaseUserCache.get(tokenHash);
    if (cached && cached.expiresAt > Date.now()) {
      return {
        uid: cached.uid,
        displayName: cached.displayName,
        email: cached.email || undefined,
        isAdmin: cached.emailVerified && isAdminEmail(cached.email),
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const lookupRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseWebApiKey)}`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({idToken}),
        },
      );
      if (!lookupRes.ok) return null;
      const lookupJson = (await lookupRes.json()) as {
        users?: Array<{
          localId?: string;
          email?: string;
          displayName?: string;
          emailVerified?: boolean;
        }>;
      };
      const firstUser = lookupJson.users?.[0];
      const uid = String(firstUser?.localId || '').trim();
      if (!uid) return null;
      const email = String(firstUser?.email || '').trim().toLowerCase();
      const displayName =
        String(firstUser?.displayName || '').trim() ||
        (email ? email.split('@')[0] : 'Cliente');
      const emailVerified = Boolean(firstUser?.emailVerified);
      verifiedFirebaseUserCache.set(tokenHash, {
        uid,
        email,
        displayName,
        emailVerified,
        expiresAt: Date.now() + 2 * 60 * 1000,
      });
      if (verifiedFirebaseUserCache.size > 300) {
        const oldest = verifiedFirebaseUserCache.keys().next().value;
        if (oldest) verifiedFirebaseUserCache.delete(oldest);
      }
      return {
        uid,
        displayName,
        email: email || undefined,
        isAdmin: emailVerified && isAdminEmail(email),
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    getAuthenticatedLocalAccount,
    verifyAdminRequest,
    verifyAuthenticatedCustomer,
  };
}

export type AuthRouteHelpers = ReturnType<typeof registerAuthRoutes>;
