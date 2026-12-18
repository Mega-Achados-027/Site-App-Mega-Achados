import React, {createContext, useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {useAuth} from './AuthContext.tsx';

export interface WhatsappDirectStatusPayload {
  status: 'disconnected' | 'connecting' | 'qr_ready' | 'connected' | 'error';
  connected: boolean;
  qrDataUrl: string | null;
  pairingCode: string | null;
  connectedPhone: string | null;
  connectedName: string | null;
  connectedAt: string | null;
  lastError: string | null;
  groupsCount: number;
  groupJid?: string;
  groupName?: string;
  hasLocalSession?: boolean;
  requiresQrPairing?: boolean;
  sessionRevision?: number;
  serverBootId?: string;
  envBackupConfigured?: boolean;
  persistentAuthDirConfigured?: boolean;
}

export interface WhatsappDirectGroup {
  id: string;
  subject: string;
  size: number;
  announce?: boolean;
  isCommunityAnnounce?: boolean;
}

interface WhatsappBootstrapResponse {
  ok?: boolean;
  status?: WhatsappDirectStatusPayload;
  groups?: WhatsappDirectGroup[];
  activeGroup?: {
    jid: string;
    name: string;
  };
  whatsappTemplate?: string;
  whatsappPhone?: string;
  whatsappWebhookUrl?: string;
  error?: string;
}

interface WhatsappAdminContextValue {
  status: WhatsappDirectStatusPayload | null;
  groups: WhatsappDirectGroup[];
  activeGroupJid: string;
  activeGroupName: string;
  whatsappTemplate: string | null;
  loadingInitial: boolean;
  refreshingStatus: boolean;
  loadingGroups: boolean;
  groupsError: string | null;
  refreshBootstrap: (opts?: {forceRefreshGroups?: boolean; notifyChildren?: boolean}) => Promise<void>;
  refreshGroups: () => Promise<WhatsappDirectGroup[]>;
  applyStatusUpdate: (next: WhatsappDirectStatusPayload | null) => void;
  setActiveGroupLocal: (jid: string, name: string) => void;
}

const WhatsappAdminContext = createContext<WhatsappAdminContextValue | null>(null);

export const WhatsappAdminProvider: React.FC<{children: React.ReactNode}> = ({children}) => {
  const {isAdmin, getAdminAuthHeaders} = useAuth();

  const [status, setStatus] = useState<WhatsappDirectStatusPayload | null>(null);
  const [groups, setGroups] = useState<WhatsappDirectGroup[]>([]);
  const [activeGroupJid, setActiveGroupJid] = useState<string>('');
  const [activeGroupName, setActiveGroupName] = useState<string>('');
  const [whatsappTemplate, setWhatsappTemplate] = useState<string | null>(null);
  const [loadingInitial, setLoadingInitial] = useState<boolean>(true);
  const [refreshingStatus, setRefreshingStatus] = useState<boolean>(false);
  const [loadingGroups, setLoadingGroups] = useState<boolean>(false);
  const [groupsError, setGroupsError] = useState<string | null>(null);

  const bootstrapInFlightRef = useRef<Promise<void> | null>(null);
  const groupsInFlightRef = useRef<Promise<WhatsappDirectGroup[]> | null>(null);
  const groupsCountRef = useRef<number>(0);

  useEffect(() => {
    groupsCountRef.current = groups.length;
  }, [groups.length]);

  const applyStatusUpdate = useCallback((next: WhatsappDirectStatusPayload | null) => {
    setStatus(next);
    if (next && !next.connected && next.status === 'disconnected') {
      setGroups([]);
    }
    if (next?.groupJid !== undefined) {
      setActiveGroupJid(next.groupJid || '');
    }
    if (next?.groupName !== undefined) {
      setActiveGroupName(next.groupName || '');
    }
  }, []);

  const setActiveGroupLocal = useCallback((jid: string, name: string) => {
    setActiveGroupJid(jid);
    setActiveGroupName(name);
    setStatus((prev) => (prev ? {...prev, groupJid: jid, groupName: name} : prev));
  }, []);

  const refreshBootstrap = useCallback(
    async (opts?: {forceRefreshGroups?: boolean; notifyChildren?: boolean}) => {
      if (!isAdmin) {
        setLoadingInitial(false);
        return;
      }
      if (bootstrapInFlightRef.current && !opts?.forceRefreshGroups) {
        return bootstrapInFlightRef.current;
      }

      const task = (async () => {
        setRefreshingStatus(true);
        if (opts?.forceRefreshGroups) {
          setLoadingGroups(true);
        }
        try {
          const headers = await getAdminAuthHeaders();
          if (!headers.Authorization) return;
          const url = opts?.forceRefreshGroups
            ? '/api/admin/whatsapp-direct/bootstrap?refresh=1'
            : '/api/admin/whatsapp-direct/bootstrap';
          const res = await fetch(url, {headers, cache: 'no-store'});
          if (!res.ok) return;
          const data = (await res.json()) as WhatsappBootstrapResponse;
          if (data.status) {
            setStatus(data.status);
          }
          if (Array.isArray(data.groups)) {
            setGroups(data.groups);
            setGroupsError(null);
          }
          if (data.activeGroup) {
            setActiveGroupJid(data.activeGroup.jid || '');
            setActiveGroupName(data.activeGroup.name || '');
          }
          if (typeof data.whatsappTemplate === 'string') {
            setWhatsappTemplate(data.whatsappTemplate);
          }
          if (opts?.notifyChildren && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('megaachados:whatsapp-session-restored'));
          }
        } catch {
          // Ignore transient network errors
        } finally {
          setLoadingInitial(false);
          setRefreshingStatus(false);
          if (opts?.forceRefreshGroups) {
            setLoadingGroups(false);
          }
        }
      })();

      bootstrapInFlightRef.current = task;
      try {
        await task;
      } finally {
        if (bootstrapInFlightRef.current === task) {
          bootstrapInFlightRef.current = null;
        }
      }
    },
    [isAdmin, getAdminAuthHeaders],
  );

  // Always queries the live connected WhatsApp account and updates the shared list immediately
  const refreshGroups = useCallback(async (): Promise<WhatsappDirectGroup[]> => {
    if (!isAdmin) return [];
    if (groupsInFlightRef.current) {
      return groupsInFlightRef.current;
    }

    const task = (async (): Promise<WhatsappDirectGroup[]> => {
      setLoadingGroups(true);
      setGroupsError(null);
      try {
        const headers = await getAdminAuthHeaders();
        if (!headers.Authorization) return [];
        const res = await fetch('/api/admin/whatsapp-direct/groups?refresh=1', {
          headers,
          cache: 'no-store',
        });
        const data = (await res.json().catch(() => ({}))) as {
          groups?: WhatsappDirectGroup[];
          activeGroup?: {jid: string; name: string};
          error?: string;
        };
        if (!res.ok) {
          setGroupsError(data.error || `Falha ao consultar grupos no WhatsApp (HTTP ${res.status}).`);
          return [];
        }
        const nextGroups = Array.isArray(data.groups) ? data.groups : [];
        setGroups(nextGroups);
        setStatus((prev) => (prev ? {...prev, groupsCount: nextGroups.length} : prev));
        if (data.activeGroup) {
          setActiveGroupJid(data.activeGroup.jid || '');
          setActiveGroupName(data.activeGroup.name || '');
        }
        return nextGroups;
      } catch {
        setGroupsError('Erro de conexão ao consultar os grupos do WhatsApp.');
        return [];
      } finally {
        setLoadingGroups(false);
      }
    })();

    groupsInFlightRef.current = task;
    try {
      return await task;
    } finally {
      if (groupsInFlightRef.current === task) {
        groupsInFlightRef.current = null;
      }
    }
  }, [isAdmin, getAdminAuthHeaders]);

  // Single initial centralized load as soon as the admin opens the app/panel
  useEffect(() => {
    if (!isAdmin) {
      setStatus(null);
      setGroups([]);
      setActiveGroupJid('');
      setActiveGroupName('');
      setWhatsappTemplate(null);
      setLoadingInitial(false);
      return;
    }
    void refreshBootstrap();
  }, [isAdmin, refreshBootstrap]);

  // Listen for live WebSocket pushes from the backend (status transitions, groups loaded, session restored)
  useEffect(() => {
    if (!isAdmin || typeof window === 'undefined') return;

    const onStatusChanged = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          status?: WhatsappDirectStatusPayload['status'];
          connected?: boolean;
          connectedPhone?: string | null;
          connectedName?: string | null;
          connectedAt?: string | null;
          groupsCount?: number;
          lastError?: string | null;
          activeGroupJid?: string;
          activeGroupName?: string;
        }>
      ).detail;
      if (!detail) return;
      const isConn = Boolean(detail.connected);
      setStatus((prev) => {
        const base: WhatsappDirectStatusPayload = prev || {
          status: detail.status || (isConn ? 'connected' : 'disconnected'),
          connected: isConn,
          qrDataUrl: null,
          pairingCode: null,
          connectedPhone: detail.connectedPhone ?? null,
          connectedName: detail.connectedName ?? null,
          connectedAt: detail.connectedAt ?? null,
          lastError: isConn ? null : (detail.lastError ?? null),
          groupsCount: typeof detail.groupsCount === 'number' ? detail.groupsCount : 0,
        };
        return {
          ...base,
          status: detail.status || (isConn ? 'connected' : 'disconnected'),
          connected: isConn,
          connectedPhone:
            detail.connectedPhone !== undefined ? detail.connectedPhone : base.connectedPhone,
          connectedName:
            detail.connectedName !== undefined ? detail.connectedName : base.connectedName,
          connectedAt: detail.connectedAt !== undefined ? detail.connectedAt : base.connectedAt,
          groupsCount:
            typeof detail.groupsCount === 'number' ? detail.groupsCount : base.groupsCount,
          lastError: isConn ? null : (detail.lastError ?? base.lastError),
          groupJid: detail.activeGroupJid !== undefined ? detail.activeGroupJid : base.groupJid,
          groupName: detail.activeGroupName !== undefined ? detail.activeGroupName : base.groupName,
        };
      });
      if (detail.activeGroupJid !== undefined) {
        setActiveGroupJid(detail.activeGroupJid);
      }
      if (detail.activeGroupName !== undefined) {
        setActiveGroupName(detail.activeGroupName);
      }
      if (!isConn && detail.status === 'disconnected') {
        setGroups([]);
      } else if (
        isConn &&
        groupsCountRef.current === 0 &&
        (typeof document === 'undefined' || document.visibilityState === 'visible')
      ) {
        void refreshBootstrap();
      }
    };

    const onGroupsUpdated = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          count?: number;
          groups?: WhatsappDirectGroup[];
          activeGroupJid?: string;
          activeGroupName?: string;
        }>
      ).detail;
      if (!detail) return;
      if (Array.isArray(detail.groups)) {
        setGroups(detail.groups);
        setGroupsError(null);
        setStatus((prev) => (prev ? {...prev, groupsCount: detail.groups!.length} : prev));
      } else if (typeof detail.count === 'number') {
        setStatus((prev) => (prev ? {...prev, groupsCount: detail.count!} : prev));
        if (
          detail.count > 0 &&
          groupsCountRef.current === 0 &&
          (typeof document === 'undefined' || document.visibilityState === 'visible')
        ) {
          void refreshBootstrap();
        }
      }
      if (typeof detail.activeGroupJid === 'string') {
        setActiveGroupJid(detail.activeGroupJid);
      }
      if (typeof detail.activeGroupName === 'string') {
        setActiveGroupName(detail.activeGroupName);
      }
    };

    const onSessionRestored = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshBootstrap();
    };

    window.addEventListener('megaachados:whatsapp-status-changed', onStatusChanged);
    window.addEventListener('megaachados:whatsapp-groups-updated', onGroupsUpdated);
    window.addEventListener('megaachados:whatsapp-session-restored', onSessionRestored);
    return () => {
      window.removeEventListener('megaachados:whatsapp-status-changed', onStatusChanged);
      window.removeEventListener('megaachados:whatsapp-groups-updated', onGroupsUpdated);
      window.removeEventListener('megaachados:whatsapp-session-restored', onSessionRestored);
    };
  }, [isAdmin, refreshBootstrap]);

  const value = useMemo<WhatsappAdminContextValue>(
    () => ({
      status,
      groups,
      activeGroupJid,
      activeGroupName,
      whatsappTemplate,
      loadingInitial,
      refreshingStatus,
      loadingGroups,
      groupsError,
      refreshBootstrap,
      refreshGroups,
      applyStatusUpdate,
      setActiveGroupLocal,
    }),
    [
      status,
      groups,
      activeGroupJid,
      activeGroupName,
      whatsappTemplate,
      loadingInitial,
      refreshingStatus,
      loadingGroups,
      groupsError,
      refreshBootstrap,
      refreshGroups,
      applyStatusUpdate,
      setActiveGroupLocal,
    ],
  );

  return <WhatsappAdminContext.Provider value={value}>{children}</WhatsappAdminContext.Provider>;
};

export function useWhatsappAdmin(): WhatsappAdminContextValue {
  const ctx = useContext(WhatsappAdminContext);
  if (!ctx) {
    throw new Error('useWhatsappAdmin must be used within a WhatsappAdminProvider');
  }
  return ctx;
}
