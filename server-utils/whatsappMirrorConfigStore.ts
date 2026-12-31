import fs from 'fs';
import path from 'path';
import type {
  WhatsappChannelMirrorConfig,
  WhatsappChannelMirrorSource,
  WhatsappGroupMirrorConfig,
  WhatsappGroupMirrorSource,
} from '../src/types.ts';
import {isValidWhatsAppTemplateForDispatch} from '../src/utils/affiliate.ts';

export const DEFAULT_MIRROR_TARGET_GROUP_NAME = 'Mega Achados 📢';
export const PENDING_MIRROR_JID_PREFIX = 'pending-match:';

export const DEFAULT_MIRROR_SOURCE_CHANNEL_NAMES = [
  'Garimpos do Math 😱 Ofertas & Cupons Exclusivos',
  'Mariu (Promoções e Indicações)',
  'PromoNation - Ofertas',
] as const;

export const DEFAULT_MIRROR_SOURCE_GROUP_NAMES = [
  '🎮 #1 OFERTAS GAMER DO BRANQUINHO 🛒🤍',
  '🧊 #8 OFERTAS DO BRANQUINHO 🛒🤍',
  'BICZEIRA PROMOS 🔥🎮 #23',
  'Garimpos do Math - #12',
] as const;

export interface PersistentWhatsappMirrorConfig {
  targetGroupJid: string;
  targetGroupName: string;
  whatsappTemplate?: string;
  groupMirror: WhatsappGroupMirrorConfig;
  channelMirror: WhatsappChannelMirrorConfig;
  updatedAt?: string;
}

export function isPendingMirrorJid(jid: string | null | undefined): boolean {
  return String(jid || '')
    .trim()
    .toLowerCase()
    .startsWith(PENDING_MIRROR_JID_PREFIX);
}

export function isRealWhatsappGroupJid(jid: string | null | undefined): boolean {
  const clean = String(jid || '').trim();
  return clean.endsWith('@g.us') && !isPendingMirrorJid(clean);
}

export function isRealWhatsappChannelJid(jid: string | null | undefined): boolean {
  const clean = String(jid || '').trim();
  return clean.endsWith('@newsletter') && !isPendingMirrorJid(clean);
}

export function makePendingGroupJid(indexOrSlug: number | string): string {
  const safe = String(indexOrSlug)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 40) || '1';
  return `${PENDING_MIRROR_JID_PREFIX}group-${safe}@g.us`;
}

export function makePendingChannelJid(indexOrSlug: number | string): string {
  const safe = String(indexOrSlug)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 40) || '1';
  return `${PENDING_MIRROR_JID_PREFIX}channel-${safe}@newsletter`;
}

export function normalizeMirrorEntityName(raw: string | null | undefined): string {
  return String(raw || '')
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('pt-BR');
}

export function mirrorNamesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const trimmedA = String(a || '').normalize('NFC').trim();
  const trimmedB = String(b || '').normalize('NFC').trim();
  if (!trimmedA || !trimmedB) return false;
  if (trimmedA === trimmedB) return true;
  return normalizeMirrorEntityName(trimmedA) === normalizeMirrorEntityName(trimmedB);
}

export function buildDefaultGroupMirrorConfig(): WhatsappGroupMirrorConfig {
  return {
    enabled: true,
    sourceGroups: DEFAULT_MIRROR_SOURCE_GROUP_NAMES.map((subject, idx) => ({
      jid: makePendingGroupJid(idx + 1),
      subject,
    })),
    onlyWithConvertedAffiliateLink: true,
    replaceCompetitorInvites: true,
    appendFooter: true,
    preserveImage: true,
  };
}

export function buildDefaultChannelMirrorConfig(): WhatsappChannelMirrorConfig {
  return {
    enabled: true,
    sourceChannels: DEFAULT_MIRROR_SOURCE_CHANNEL_NAMES.map((name, idx) => ({
      jid: makePendingChannelJid(idx + 1),
      name,
    })),
    onlyWithConvertedAffiliateLink: true,
    replaceCompetitorInvites: true,
    appendFooter: true,
    preserveImage: true,
  };
}

export const DEFAULT_CONFIG: PersistentWhatsappMirrorConfig = {
  targetGroupJid: '',
  targetGroupName: DEFAULT_MIRROR_TARGET_GROUP_NAME,
  groupMirror: buildDefaultGroupMirrorConfig(),
  channelMirror: buildDefaultChannelMirrorConfig(),
};

export function buildDefaultPersistentMirrorConfig(): PersistentWhatsappMirrorConfig {
  const rawEnvTemplate = String(process.env.WHATSAPP_MESSAGE_TEMPLATE || '')
    .replace(/\\n/g, '\n')
    .trim();
  const envTemplate = isValidWhatsAppTemplateForDispatch(rawEnvTemplate)
    ? rawEnvTemplate.slice(0, 4000)
    : '';
  const envGroupName = String(
    process.env.WHATSAPP_GROUP_NAME || process.env.WHATSAPP_TARGET_GROUP_NAME || '',
  )
    .trim()
    .slice(0, 120);
  return {
    targetGroupJid: String(process.env.WHATSAPP_TARGET_GROUP_JID || '').trim().slice(0, 120),
    targetGroupName: envGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
    ...(envTemplate ? {whatsappTemplate: envTemplate} : {}),
    groupMirror: buildDefaultGroupMirrorConfig(),
    channelMirror: buildDefaultChannelMirrorConfig(),
  };
}

export function isLegacyEmptyMirrorConfig(
  groupMirror?: Partial<WhatsappGroupMirrorConfig> | null,
  channelMirror?: Partial<WhatsappChannelMirrorConfig> | null,
): boolean {
  const gEmpty =
    !groupMirror ||
    (!groupMirror.enabled &&
      (!Array.isArray(groupMirror.sourceGroups) || groupMirror.sourceGroups.length === 0));
  const cEmpty =
    !channelMirror ||
    (!channelMirror.enabled &&
      (!Array.isArray(channelMirror.sourceChannels) || channelMirror.sourceChannels.length === 0));
  return gEmpty && cEmpty;
}

export function sanitizeGroupMirrorSources(
  rawList: unknown,
  targetGroupJid?: string,
  targetGroupName?: string,
): WhatsappGroupMirrorSource[] {
  const targetCleanJid = String(targetGroupJid || '').trim();
  const targetCleanName = String(targetGroupName || '').trim();
  const seenJids = new Set<string>();
  const seenNames = new Set<string>();
  const result: WhatsappGroupMirrorSource[] = [];
  let pendingCounter = 1;

  if (!Array.isArray(rawList)) return result;

  for (const item of rawList) {
    let rawJid = '';
    let rawSubject = '';
    if (typeof item === 'string') {
      const s = item.trim();
      if (!s) continue;
      if (s.endsWith('@g.us')) {
        rawJid = s;
        rawSubject = s;
      } else {
        rawSubject = s;
      }
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      rawJid = String(rec.jid || rec.id || '').trim().slice(0, 120);
      rawSubject = String(rec.subject || rec.name || '').trim().slice(0, 120);
    } else {
      continue;
    }

    if (!rawJid && !rawSubject) continue;
    let finalJid = rawJid;
    if (!finalJid) {
      finalJid = makePendingGroupJid(pendingCounter++);
    }
    if (!finalJid.endsWith('@g.us')) continue;
    const finalSubject = rawSubject || finalJid;

    if (targetCleanJid && isRealWhatsappGroupJid(targetCleanJid) && finalJid === targetCleanJid) {
      continue;
    }
    if (targetCleanName && isPendingMirrorJid(finalJid) && mirrorNamesMatch(finalSubject, targetCleanName)) {
      continue;
    }

    const normName = normalizeMirrorEntityName(finalSubject);
    if (seenJids.has(finalJid)) continue;
    if (normName && seenNames.has(normName)) {
      // Prefer replacing an earlier pending-match item if a real JID for the same name arrives
      if (isRealWhatsappGroupJid(finalJid)) {
        const existingIdx = result.findIndex(
          (r) => isPendingMirrorJid(r.jid) && normalizeMirrorEntityName(r.subject) === normName,
        );
        if (existingIdx >= 0) {
          seenJids.delete(result[existingIdx].jid);
          result[existingIdx] = {jid: finalJid, subject: finalSubject};
          seenJids.add(finalJid);
        }
      }
      continue;
    }

    seenJids.add(finalJid);
    if (normName) seenNames.add(normName);
    result.push({jid: finalJid, subject: finalSubject});
    if (result.length >= 15) break;
  }

  return result;
}

export function sanitizeChannelMirrorSources(rawList: unknown): WhatsappChannelMirrorSource[] {
  const seenJids = new Set<string>();
  const seenNames = new Set<string>();
  const result: WhatsappChannelMirrorSource[] = [];
  let pendingCounter = 1;

  if (!Array.isArray(rawList)) return result;

  for (const item of rawList) {
    let rawJid = '';
    let rawName = '';
    let inviteCode: string | undefined;
    let subscribers: number | undefined;
    let verified: boolean | undefined;

    if (typeof item === 'string') {
      const s = item.trim();
      if (!s) continue;
      if (s.endsWith('@newsletter')) {
        rawJid = s;
        rawName = s;
      } else {
        rawName = s;
      }
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      rawJid = String(rec.jid || rec.id || '').trim().slice(0, 120);
      rawName = String(rec.name || rec.subject || '').trim().slice(0, 120);
      if (typeof rec.inviteCode === 'string' && rec.inviteCode.trim()) {
        inviteCode = rec.inviteCode.trim().slice(0, 80);
      }
      if (
        typeof rec.subscribers === 'number' &&
        Number.isFinite(rec.subscribers) &&
        rec.subscribers >= 0
      ) {
        subscribers = Math.floor(rec.subscribers);
      }
      if (typeof rec.verified === 'boolean') {
        verified = rec.verified;
      }
    } else {
      continue;
    }

    if (!rawJid && !rawName) continue;
    let finalJid = rawJid;
    if (!finalJid) {
      finalJid = makePendingChannelJid(pendingCounter++);
    }
    if (!finalJid.endsWith('@newsletter')) continue;
    const finalName = rawName || finalJid;

    const normName = normalizeMirrorEntityName(finalName);
    if (seenJids.has(finalJid)) continue;
    if (normName && seenNames.has(normName)) {
      if (isRealWhatsappChannelJid(finalJid)) {
        const existingIdx = result.findIndex(
          (r) => isPendingMirrorJid(r.jid) && normalizeMirrorEntityName(r.name) === normName,
        );
        if (existingIdx >= 0) {
          seenJids.delete(result[existingIdx].jid);
          result[existingIdx] = {
            jid: finalJid,
            name: finalName,
            ...(inviteCode ? {inviteCode} : {}),
            ...(subscribers !== undefined ? {subscribers} : {}),
            ...(verified !== undefined ? {verified} : {}),
          };
          seenJids.add(finalJid);
        }
      }
      continue;
    }

    seenJids.add(finalJid);
    if (normName) seenNames.add(normName);
    result.push({
      jid: finalJid,
      name: finalName,
      ...(inviteCode ? {inviteCode} : {}),
      ...(subscribers !== undefined ? {subscribers} : {}),
      ...(verified !== undefined ? {verified} : {}),
    });
    if (result.length >= 15) break;
  }

  return result;
}

export function sanitizePersistentMirrorPayload(
  raw: unknown,
  fallbackTargetName = DEFAULT_MIRROR_TARGET_GROUP_NAME,
): PersistentWhatsappMirrorConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const targetGroupJid = String(obj.targetGroupJid || '').trim().slice(0, 120);
  const targetGroupName =
    String(obj.targetGroupName || '').trim().slice(0, 120) || fallbackTargetName;

  const rawGroup = (obj.groupMirror || obj.whatsappGroupMirror) as Record<string, unknown> | undefined;
  const rawChannel = (obj.channelMirror || obj.whatsappChannelMirror) as
    | Record<string, unknown>
    | undefined;

  if (!rawGroup && !rawChannel) return null;

  const defaultCfg = buildDefaultPersistentMirrorConfig();
  const groupMirror: WhatsappGroupMirrorConfig = rawGroup
    ? {
        enabled: typeof rawGroup.enabled === 'boolean' ? rawGroup.enabled : true,
        sourceGroups: sanitizeGroupMirrorSources(
          rawGroup.sourceGroups,
          targetGroupJid,
          targetGroupName,
        ),
        onlyWithConvertedAffiliateLink:
          typeof rawGroup.onlyWithConvertedAffiliateLink === 'boolean'
            ? rawGroup.onlyWithConvertedAffiliateLink
            : true,
        replaceCompetitorInvites:
          typeof rawGroup.replaceCompetitorInvites === 'boolean'
            ? rawGroup.replaceCompetitorInvites
            : true,
        appendFooter: typeof rawGroup.appendFooter === 'boolean' ? rawGroup.appendFooter : true,
        preserveImage: typeof rawGroup.preserveImage === 'boolean' ? rawGroup.preserveImage : true,
      }
    : defaultCfg.groupMirror;

  const channelMirror: WhatsappChannelMirrorConfig = rawChannel
    ? {
        enabled: typeof rawChannel.enabled === 'boolean' ? rawChannel.enabled : true,
        sourceChannels: sanitizeChannelMirrorSources(rawChannel.sourceChannels),
        onlyWithConvertedAffiliateLink:
          typeof rawChannel.onlyWithConvertedAffiliateLink === 'boolean'
            ? rawChannel.onlyWithConvertedAffiliateLink
            : true,
        replaceCompetitorInvites:
          typeof rawChannel.replaceCompetitorInvites === 'boolean'
            ? rawChannel.replaceCompetitorInvites
            : true,
        appendFooter: typeof rawChannel.appendFooter === 'boolean' ? rawChannel.appendFooter : true,
        preserveImage:
          typeof rawChannel.preserveImage === 'boolean' ? rawChannel.preserveImage : true,
      }
    : defaultCfg.channelMirror;

  const rawTemplate = isValidWhatsAppTemplateForDispatch(obj.whatsappTemplate)
    ? obj.whatsappTemplate.slice(0, 4000)
    : undefined;

  return {
    targetGroupJid,
    targetGroupName,
    ...(rawTemplate ? {whatsappTemplate: rawTemplate} : {}),
    groupMirror,
    channelMirror,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : undefined,
  };
}

function parseMirrorConfigFromEnv(): PersistentWhatsappMirrorConfig | null {
  const rawEnv = String(process.env.WHATSAPP_MIRROR_CONFIG_JSON || '').trim();
  if (!rawEnv) return null;

  const candidates: string[] = [rawEnv];
  if (!rawEnv.startsWith('{')) {
    try {
      const decoded = Buffer.from(rawEnv, 'base64').toString('utf-8').trim();
      if (decoded.startsWith('{')) candidates.push(decoded);
    } catch {
      // Not base64
    }
  }

  for (const jsonStr of candidates) {
    try {
      const parsed = JSON.parse(jsonStr);
      const sanitized = sanitizePersistentMirrorPayload(parsed);
      if (sanitized) return sanitized;
    } catch {
      // Try next candidate
    }
  }
  console.warn('[MirrorConfig] WHATSAPP_MIRROR_CONFIG_JSON inválido — ignorando variável.');
  return null;
}

export function getMirrorConfigFilePath(dataDir: string): string {
  const custom = String(process.env.WHATSAPP_MIRROR_CONFIG_FILE || '').trim();
  if (custom) return path.resolve(custom);
  return path.join(dataDir, 'whatsapp-mirror-config.json');
}

export function loadMirrorConfigFromDisk(dataDir: string): PersistentWhatsappMirrorConfig | null {
  try {
    const filePath = getMirrorConfigFilePath(dataDir);
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return sanitizePersistentMirrorPayload(parsed);
  } catch (err) {
    console.warn('[MirrorConfig] Não foi possível ler whatsapp-mirror-config.json:', err);
    return null;
  }
}

export function saveMirrorConfigToDisk(
  dataDir: string,
  config: PersistentWhatsappMirrorConfig,
): void {
  try {
    const filePath = getMirrorConfigFilePath(dataDir);
    const parentDir = path.dirname(filePath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, {recursive: true});
    }
    const cleanTemplate = isValidWhatsAppTemplateForDispatch(config.whatsappTemplate)
      ? config.whatsappTemplate.slice(0, 4000)
      : undefined;
    const payload: PersistentWhatsappMirrorConfig = {
      targetGroupJid: String(config.targetGroupJid || '').trim().slice(0, 120),
      targetGroupName:
        String(config.targetGroupName || '').trim().slice(0, 120) ||
        DEFAULT_MIRROR_TARGET_GROUP_NAME,
      ...(cleanTemplate ? {whatsappTemplate: cleanTemplate} : {}),
      groupMirror: {
        ...config.groupMirror,
        sourceGroups: sanitizeGroupMirrorSources(
          config.groupMirror.sourceGroups,
          config.targetGroupJid,
          config.targetGroupName,
        ),
      },
      channelMirror: {
        ...config.channelMirror,
        sourceChannels: sanitizeChannelMirrorSources(config.channelMirror.sourceChannels),
      },
      updatedAt: new Date().toISOString(),
    };
    const tmpFile = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf-8');
    fs.renameSync(tmpFile, filePath);
  } catch (err) {
    console.warn('[MirrorConfig] Não foi possível salvar whatsapp-mirror-config.json:', err);
  }
}

/**
 * Loads the authoritative initial Mirror configuration on server startup:
 * 1. Dedicated persistent file (`whatsapp-mirror-config.json` in DATA_DIR / Render Disk)
 * 2. Environment variable (`WHATSAPP_MIRROR_CONFIG_JSON`, raw JSON or base64)
 * 3. Existing `ofertaradar-db.json` values (unless they are the legacy empty/disabled default)
 * 4. Built-in `DEFAULT_CONFIG` fallback (both mirrors ENABLED, target "Mega Achados 📢", 3 channels + 4 groups + all 4 rules true)
 */
export function resolveInitialMirrorConfig(
  dataDir: string,
  existingDbValues?: {
    targetGroupJid?: string;
    targetGroupName?: string;
    whatsappTemplate?: string;
    groupMirror?: Partial<WhatsappGroupMirrorConfig> | null;
    channelMirror?: Partial<WhatsappChannelMirrorConfig> | null;
  },
): {
  config: PersistentWhatsappMirrorConfig;
  source: 'disk_file' | 'env_var' | 'db_state' | 'default_fallback';
} {
  const envTargetJid = String(process.env.WHATSAPP_TARGET_GROUP_JID || '').trim().slice(0, 120);
  const envTargetName = String(
    process.env.WHATSAPP_GROUP_NAME || process.env.WHATSAPP_TARGET_GROUP_NAME || '',
  )
    .trim()
    .slice(0, 120);
  const rawEnvTemplate = String(process.env.WHATSAPP_MESSAGE_TEMPLATE || '')
    .replace(/\\n/g, '\n')
    .trim();
  const envTemplate = isValidWhatsAppTemplateForDispatch(rawEnvTemplate)
    ? rawEnvTemplate.slice(0, 4000)
    : '';

  const fromDisk = loadMirrorConfigFromDisk(dataDir);
  if (fromDisk && !isLegacyEmptyMirrorConfig(fromDisk.groupMirror, fromDisk.channelMirror)) {
    const resolvedTemplate =
      fromDisk.whatsappTemplate || existingDbValues?.whatsappTemplate?.trim() || envTemplate || undefined;
    return {
      source: 'disk_file',
      config: {
        ...fromDisk,
        targetGroupJid: fromDisk.targetGroupJid || envTargetJid,
        targetGroupName: fromDisk.targetGroupName || envTargetName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
        ...(resolvedTemplate ? {whatsappTemplate: resolvedTemplate} : {}),
      },
    };
  }

  const fromEnv = parseMirrorConfigFromEnv();
  if (fromEnv) {
    const mergedEnv: PersistentWhatsappMirrorConfig = {
      ...fromEnv,
      targetGroupJid: fromEnv.targetGroupJid || envTargetJid,
      targetGroupName: fromEnv.targetGroupName || envTargetName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
      ...(fromEnv.whatsappTemplate || envTemplate
        ? {whatsappTemplate: fromEnv.whatsappTemplate || envTemplate}
        : {}),
    };
    saveMirrorConfigToDisk(dataDir, mergedEnv);
    return {
      source: 'env_var',
      config: mergedEnv,
    };
  }

  if (
    existingDbValues &&
    !isLegacyEmptyMirrorConfig(existingDbValues.groupMirror, existingDbValues.channelMirror)
  ) {
    const dbSanitized = sanitizePersistentMirrorPayload(
      {
        targetGroupJid: existingDbValues.targetGroupJid || envTargetJid,
        targetGroupName:
          existingDbValues.targetGroupName &&
          existingDbValues.targetGroupName !== 'Grupo VIP Mega Achados 027'
            ? existingDbValues.targetGroupName
            : envTargetName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
        whatsappTemplate: existingDbValues.whatsappTemplate || envTemplate || undefined,
        groupMirror: existingDbValues.groupMirror,
        channelMirror: existingDbValues.channelMirror,
      },
      envTargetName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
    );
    if (dbSanitized) {
      saveMirrorConfigToDisk(dataDir, dbSanitized);
      return {source: 'db_state', config: dbSanitized};
    }
  }

  const fallback = buildDefaultPersistentMirrorConfig();
  if (existingDbValues?.targetGroupJid && !fallback.targetGroupJid) {
    fallback.targetGroupJid = String(existingDbValues.targetGroupJid).trim().slice(0, 120);
  }
  if (
    existingDbValues?.targetGroupName &&
    existingDbValues.targetGroupName.trim() &&
    existingDbValues.targetGroupName.trim() !== 'Grupo VIP Mega Achados 027' &&
    !envTargetName
  ) {
    fallback.targetGroupName = existingDbValues.targetGroupName.trim().slice(0, 120);
  }
  if (isValidWhatsAppTemplateForDispatch(existingDbValues?.whatsappTemplate) && !fallback.whatsappTemplate) {
    fallback.whatsappTemplate = existingDbValues.whatsappTemplate.slice(0, 4000);
  }
  saveMirrorConfigToDisk(dataDir, fallback);
  return {source: 'default_fallback', config: fallback};
}

export interface WhatsappDiscoveredGroupLike {
  id: string;
  subject: string;
}

export interface WhatsappDiscoveredChannelLike {
  id: string;
  name: string;
  inviteCode?: string;
  subscribers?: number;
  verified?: boolean;
}

export function normalizeMirrorNameLoose(raw: string | null | undefined): string {
  return normalizeMirrorEntityName(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\p{Extended_Pictographic}\uFE0E\uFE0F]/gu, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function findRealWhatsappTargetGroup(
  liveGroups: WhatsappDiscoveredGroupLike[],
  params: {
    targetGroupJid?: string;
    targetGroupName?: string;
    allowFallbackToDefault?: boolean;
  },
): {
  group: WhatsappDiscoveredGroupLike | null;
  matchedBy: 'jid' | 'name' | 'default_fallback' | 'none';
} {
  const realGroups = liveGroups.filter((g) => isRealWhatsappGroupJid(g?.id));
  if (realGroups.length === 0) {
    return {group: null, matchedBy: 'none'};
  }

  const cleanJid = String(params.targetGroupJid || '').trim();
  if (isRealWhatsappGroupJid(cleanJid)) {
    const byJid = realGroups.find((g) => g.id === cleanJid);
    if (byJid) {
      return {group: byJid, matchedBy: 'jid'};
    }
  }

  const cleanName = String(params.targetGroupName || '').trim();
  if (cleanName) {
    const byExactName = realGroups.find((g) => mirrorNamesMatch(g.subject, cleanName));
    if (byExactName) {
      return {group: byExactName, matchedBy: 'name'};
    }
  }

  if (params.allowFallbackToDefault !== false) {
    const byDefaultExact = realGroups.find((g) =>
      mirrorNamesMatch(g.subject, DEFAULT_MIRROR_TARGET_GROUP_NAME),
    );
    if (byDefaultExact) {
      return {group: byDefaultExact, matchedBy: 'default_fallback'};
    }
    const defaultLoose = normalizeMirrorNameLoose(DEFAULT_MIRROR_TARGET_GROUP_NAME);
    const byDefaultLoose =
      realGroups.find((g) => normalizeMirrorNameLoose(g.subject) === defaultLoose) ||
      realGroups.find((g) => normalizeMirrorNameLoose(g.subject).includes(defaultLoose));
    if (byDefaultLoose) {
      return {group: byDefaultLoose, matchedBy: 'default_fallback'};
    }
  }

  return {group: null, matchedBy: 'none'};
}

export function mergeMirrorConfigPreservingRealSources(
  current: PersistentWhatsappMirrorConfig,
  incoming: PersistentWhatsappMirrorConfig,
): PersistentWhatsappMirrorConfig {
  const mergeGroups = (
    curList: WhatsappGroupMirrorSource[],
    incList: WhatsappGroupMirrorSource[],
  ): WhatsappGroupMirrorSource[] => {
    const out: WhatsappGroupMirrorSource[] = [];
    const seenJids = new Set<string>();
    const seenNames = new Set<string>();

    const addItem = (item: WhatsappGroupMirrorSource) => {
      const jid = String(item?.jid || '').trim();
      const subject = String(item?.subject || '').trim();
      if (!jid || seenJids.has(jid)) return;
      const normName = normalizeMirrorNameLoose(subject);
      if (isRealWhatsappGroupJid(jid)) {
        // Replace any pending entry with matching name
        const pendingIdx = out.findIndex(
          (existing) =>
            isPendingMirrorJid(existing.jid) &&
            (mirrorNamesMatch(existing.subject, subject) ||
              (normName && normalizeMirrorNameLoose(existing.subject) === normName)),
        );
        if (pendingIdx >= 0) {
          out[pendingIdx] = {jid, subject: subject || out[pendingIdx].subject};
          seenJids.add(jid);
          if (normName) seenNames.add(normName);
          return;
        }
        seenJids.add(jid);
        if (normName) seenNames.add(normName);
        out.push({jid, subject: subject || jid});
        return;
      }
      if (normName && seenNames.has(normName)) return;
      seenJids.add(jid);
      if (normName) seenNames.add(normName);
      out.push({jid, subject: subject || jid});
    };

    // Prioritize real JIDs from incoming, then real JIDs from current, then pending entries
    for (const g of incList) {
      if (isRealWhatsappGroupJid(g?.jid)) addItem(g);
    }
    for (const g of curList) {
      if (isRealWhatsappGroupJid(g?.jid)) addItem(g);
    }
    for (const g of incList) {
      if (!isRealWhatsappGroupJid(g?.jid)) addItem(g);
    }
    for (const g of curList) {
      if (!isRealWhatsappGroupJid(g?.jid)) addItem(g);
    }
    return out;
  };

  const mergeChannels = (
    curList: WhatsappChannelMirrorSource[],
    incList: WhatsappChannelMirrorSource[],
  ): WhatsappChannelMirrorSource[] => {
    const out: WhatsappChannelMirrorSource[] = [];
    const seenJids = new Set<string>();
    const seenNames = new Set<string>();

    const addItem = (item: WhatsappChannelMirrorSource) => {
      const jid = String(item?.jid || '').trim();
      const name = String(item?.name || '').trim();
      if (!jid || seenJids.has(jid)) return;
      const normName = normalizeMirrorNameLoose(name);
      if (isRealWhatsappChannelJid(jid)) {
        const pendingIdx = out.findIndex(
          (existing) =>
            isPendingMirrorJid(existing.jid) &&
            (mirrorNamesMatch(existing.name, name) ||
              (normName && normalizeMirrorNameLoose(existing.name) === normName)),
        );
        const cleanItem: WhatsappChannelMirrorSource = {
          jid,
          name: name && name !== jid ? name : jid,
          ...(item.inviteCode ? {inviteCode: item.inviteCode} : {}),
          ...(item.subscribers !== undefined ? {subscribers: item.subscribers} : {}),
          ...(typeof item.verified === 'boolean' ? {verified: item.verified} : {}),
        };
        if (pendingIdx >= 0) {
          const prev = out[pendingIdx];
          out[pendingIdx] = {
            ...prev,
            ...cleanItem,
            name: cleanItem.name !== jid ? cleanItem.name : prev.name || jid,
            ...(cleanItem.inviteCode || prev.inviteCode
              ? {inviteCode: cleanItem.inviteCode || prev.inviteCode}
              : {}),
          };
          seenJids.add(jid);
          if (normName) seenNames.add(normName);
          return;
        }
        seenJids.add(jid);
        if (normName) seenNames.add(normName);
        out.push(cleanItem);
        return;
      }
      if (normName && seenNames.has(normName)) return;
      seenJids.add(jid);
      if (normName) seenNames.add(normName);
      out.push({...item, jid, name: name || jid});
    };

    // Prioritize real @newsletter JIDs from incoming, then real @newsletter JIDs from current
    for (const ch of incList) {
      if (isRealWhatsappChannelJid(ch?.jid)) addItem(ch);
    }
    for (const ch of curList) {
      if (isRealWhatsappChannelJid(ch?.jid)) addItem(ch);
    }
    for (const ch of incList) {
      if (!isRealWhatsappChannelJid(ch?.jid)) addItem(ch);
    }
    for (const ch of curList) {
      if (!isRealWhatsappChannelJid(ch?.jid)) addItem(ch);
    }
    return out;
  };

  const mergedTargetJid = isRealWhatsappGroupJid(incoming.targetGroupJid)
    ? incoming.targetGroupJid
    : isRealWhatsappGroupJid(current.targetGroupJid)
      ? current.targetGroupJid
      : incoming.targetGroupJid || current.targetGroupJid || '';

  const mergedTargetName =
    incoming.targetGroupName || current.targetGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME;

  return {
    targetGroupJid: mergedTargetJid,
    targetGroupName: mergedTargetName,
    ...(incoming.whatsappTemplate || current.whatsappTemplate
      ? {whatsappTemplate: incoming.whatsappTemplate || current.whatsappTemplate}
      : {}),
    groupMirror: {
      ...current.groupMirror,
      ...incoming.groupMirror,
      sourceGroups: sanitizeGroupMirrorSources(
        mergeGroups(
          current.groupMirror?.sourceGroups || [],
          incoming.groupMirror?.sourceGroups || [],
        ),
        mergedTargetJid,
        mergedTargetName,
      ),
    },
    channelMirror: {
      ...current.channelMirror,
      ...incoming.channelMirror,
      sourceChannels: sanitizeChannelMirrorSources(
        mergeChannels(
          current.channelMirror?.sourceChannels || [],
          incoming.channelMirror?.sourceChannels || [],
        ),
      ),
    },
    updatedAt: incoming.updatedAt || current.updatedAt || new Date().toISOString(),
  };
}

/**
 * Reconciles saved mirror target group, source groups, and source channels against
 * live WhatsApp groups/channels: matches by JID first, then falls back to exact
 * (and normalized) name matching and automatic fallback to "Mega Achados 📢"
 * so auto-monitoring and dispatching resume immediately after restart/deploy.
 * Never wipes or downgrades saved real @newsletter or @g.us JIDs when live lists
 * are empty or incomplete right after startup.
 */
export function reconcileMirrorConfigWithWhatsapp(params: {
  targetGroupJid: string;
  targetGroupName: string;
  groupMirror: WhatsappGroupMirrorConfig;
  channelMirror: WhatsappChannelMirrorConfig;
  liveGroups?: WhatsappDiscoveredGroupLike[];
  liveChannels?: WhatsappDiscoveredChannelLike[];
}): {
  changed: boolean;
  targetGroupJid: string;
  targetGroupName: string;
  groupMirror: WhatsappGroupMirrorConfig;
  channelMirror: WhatsappChannelMirrorConfig;
  matchedTarget: boolean;
  fallbackToDefaultTarget: boolean;
  matchedGroupCount: number;
  matchedChannelCount: number;
  linkedGroupCount: number;
  linkedChannelCount: number;
  pendingGroupCount: number;
  pendingChannelCount: number;
} {
  let changed = false;
  let targetGroupJid = String(params.targetGroupJid || '').trim();
  let targetGroupName =
    String(params.targetGroupName || '').trim() || DEFAULT_MIRROR_TARGET_GROUP_NAME;
  let matchedTarget = false;
  let fallbackToDefaultTarget = false;
  let matchedGroupCount = 0;
  let matchedChannelCount = 0;

  const liveGroups = Array.isArray(params.liveGroups) ? params.liveGroups : [];
  const liveChannels = Array.isArray(params.liveChannels) ? params.liveChannels : [];

  // 1. Reconcile destination target group (must be a real group; falls back automatically to "Mega Achados 📢")
  if (liveGroups.length > 0) {
    const resolved = findRealWhatsappTargetGroup(liveGroups, {
      targetGroupJid,
      targetGroupName,
      allowFallbackToDefault: true,
    });
    if (resolved.group) {
      const nextJid = resolved.group.id;
      const nextName = (resolved.group.subject || DEFAULT_MIRROR_TARGET_GROUP_NAME).slice(0, 120);
      if (targetGroupJid !== nextJid || targetGroupName !== nextName) {
        if (targetGroupJid !== nextJid) {
          matchedTarget = true;
        }
        if (resolved.matchedBy === 'default_fallback') {
          fallbackToDefaultTarget = true;
        }
        targetGroupJid = nextJid;
        targetGroupName = nextName;
        changed = true;
      }
    }
  }

  // 2. Reconcile monitored source groups (JID first -> exact/loose name fallback; preserve saved real JIDs)
  let nextSourceGroups = params.groupMirror.sourceGroups.map((src) => ({...src}));
  if (liveGroups.length > 0 && nextSourceGroups.length > 0) {
    const updatedGroups: WhatsappGroupMirrorSource[] = [];
    const seenRealJids = new Set<string>();
    for (const src of nextSourceGroups) {
      if (isRealWhatsappGroupJid(src.jid)) {
        if (targetGroupJid && src.jid === targetGroupJid) {
          changed = true;
          continue;
        }
        if (seenRealJids.has(src.jid)) {
          changed = true;
          continue;
        }
        seenRealJids.add(src.jid);
        const matchByJid = liveGroups.find((g) => g.id === src.jid);
        if (matchByJid) {
          const nextSubject = (matchByJid.subject || src.subject).slice(0, 120);
          if (nextSubject !== src.subject) changed = true;
          updatedGroups.push({jid: matchByJid.id, subject: nextSubject});
        } else {
          // Preserve real saved group JID even if not in current live snapshot
          updatedGroups.push(src);
        }
        continue;
      }

      const srcLoose = normalizeMirrorNameLoose(src.subject);
      const matchByName =
        liveGroups.find(
          (g) =>
            isRealWhatsappGroupJid(g.id) &&
            (!targetGroupJid || g.id !== targetGroupJid) &&
            mirrorNamesMatch(g.subject, src.subject),
        ) ||
        (srcLoose
          ? liveGroups.find(
              (g) =>
                isRealWhatsappGroupJid(g.id) &&
                (!targetGroupJid || g.id !== targetGroupJid) &&
                normalizeMirrorNameLoose(g.subject) === srcLoose,
            )
          : undefined);
      if (matchByName) {
        if (seenRealJids.has(matchByName.id)) {
          changed = true;
          continue;
        }
        seenRealJids.add(matchByName.id);
        if (src.jid !== matchByName.id || src.subject !== matchByName.subject) {
          changed = true;
          matchedGroupCount += 1;
        }
        updatedGroups.push({
          jid: matchByName.id,
          subject: (matchByName.subject || src.subject).slice(0, 120),
        });
      } else {
        updatedGroups.push(src);
      }
    }
    nextSourceGroups = updatedGroups;
  }

  // 3. Reconcile monitored source channels (JID first -> exact/loose name fallback; NEVER wipe saved real @newsletter JIDs)
  let nextSourceChannels = params.channelMirror.sourceChannels.map((src) => ({...src}));
  if (liveChannels.length > 0 && nextSourceChannels.length > 0) {
    const updatedChannels: WhatsappChannelMirrorSource[] = [];
    const seenRealChannelJids = new Set<string>();
    for (const src of nextSourceChannels) {
      if (isRealWhatsappChannelJid(src.jid)) {
        if (seenRealChannelJids.has(src.jid)) {
          changed = true;
          continue;
        }
        seenRealChannelJids.add(src.jid);
        const matchByJid = liveChannels.find((ch) => ch.id === src.jid);
        if (matchByJid) {
          const resolvedName =
            matchByJid.name && matchByJid.name !== matchByJid.id
              ? matchByJid.name.slice(0, 120)
              : src.name;
          const merged: WhatsappChannelMirrorSource = {
            jid: matchByJid.id,
            name: resolvedName,
            ...(matchByJid.inviteCode || src.inviteCode
              ? {inviteCode: matchByJid.inviteCode || src.inviteCode}
              : {}),
            ...(matchByJid.subscribers !== undefined
              ? {subscribers: matchByJid.subscribers}
              : src.subscribers !== undefined
                ? {subscribers: src.subscribers}
                : {}),
            ...(typeof matchByJid.verified === 'boolean'
              ? {verified: matchByJid.verified}
              : typeof src.verified === 'boolean'
                ? {verified: src.verified}
                : {}),
          };
          if (merged.name !== src.name || merged.inviteCode !== src.inviteCode) {
            changed = true;
          }
          updatedChannels.push(merged);
        } else {
          // Preserve real saved @newsletter JID even if Baileys has not returned it yet
          updatedChannels.push(src);
        }
        continue;
      }

      const srcLoose = normalizeMirrorNameLoose(src.name);
      const matchByName =
        liveChannels.find(
          (ch) =>
            isRealWhatsappChannelJid(ch.id) &&
            ch.name &&
            ch.name !== ch.id &&
            mirrorNamesMatch(ch.name, src.name),
        ) ||
        (srcLoose
          ? liveChannels.find(
              (ch) =>
                isRealWhatsappChannelJid(ch.id) &&
                ch.name &&
                ch.name !== ch.id &&
                normalizeMirrorNameLoose(ch.name) === srcLoose,
            )
          : undefined);
      if (matchByName) {
        if (seenRealChannelJids.has(matchByName.id)) {
          changed = true;
          continue;
        }
        seenRealChannelJids.add(matchByName.id);
        if (src.jid !== matchByName.id || src.name !== matchByName.name) {
          changed = true;
          matchedChannelCount += 1;
        }
        updatedChannels.push({
          jid: matchByName.id,
          name: matchByName.name.slice(0, 120),
          ...(matchByName.inviteCode || src.inviteCode
            ? {inviteCode: matchByName.inviteCode || src.inviteCode}
            : {}),
          ...(matchByName.subscribers !== undefined
            ? {subscribers: matchByName.subscribers}
            : src.subscribers !== undefined
              ? {subscribers: src.subscribers}
              : {}),
          ...(typeof matchByName.verified === 'boolean'
            ? {verified: matchByName.verified}
            : typeof src.verified === 'boolean'
              ? {verified: src.verified}
              : {}),
        });
      } else {
        updatedChannels.push(src);
      }
    }
    nextSourceChannels = updatedChannels;
  }

  const linkedGroupCount = nextSourceGroups.filter((g) => isRealWhatsappGroupJid(g.jid)).length;
  const linkedChannelCount = nextSourceChannels.filter((c) => isRealWhatsappChannelJid(c.jid)).length;
  const pendingGroupCount = nextSourceGroups.length - linkedGroupCount;
  const pendingChannelCount = nextSourceChannels.length - linkedChannelCount;

  return {
    changed,
    targetGroupJid,
    targetGroupName,
    groupMirror: {
      ...params.groupMirror,
      sourceGroups: nextSourceGroups,
    },
    channelMirror: {
      ...params.channelMirror,
      sourceChannels: nextSourceChannels,
    },
    matchedTarget,
    fallbackToDefaultTarget,
    matchedGroupCount,
    matchedChannelCount,
    linkedGroupCount,
    linkedChannelCount,
    pendingGroupCount,
    pendingChannelCount,
  };
}
