import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from '../services/api.js';
import { useAuth } from './AuthContext.jsx';

const NotificationContext = createContext(null);
export const useNotifications = () => useContext(NotificationContext);

export function formatTimeAgo(dateStr) {
  if (!dateStr) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000));
  if (diffSec < 60) return 'Just now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString();
}

export function NotificationProvider({ children }) {
  const { user } = useAuth();
  const isVerified = Boolean(user && user.status === 'verified');

  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const refreshUnreadCount = useCallback(async () => {
    if (!isVerified) return;
    try {
      const d = await api.get('/notifications/unread-count');
      setUnreadCount(Number(d.unreadCount || 0));
    } catch {
      // Background polling fails silently; explicit views surface errors.
    }
  }, [isVerified]);

  const fetchNotifications = useCallback(async ({ limit = 15, before = null, filter = 'all', append = false } = {}) => {
    if (!isVerified) return null;
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ limit: String(limit), filter });
      if (before) params.set('before', String(before));
      const d = await api.get(`/notifications?${params.toString()}`);
      const list = d.notifications || [];
      setNotifications((prev) => (append ? [...prev, ...list] : list));
      setNextCursor(d.next ?? null);
      if (typeof d.unreadCount === 'number') setUnreadCount(d.unreadCount);
      return d;
    } catch (e) {
      setError(e.message || 'Could not load notifications.');
      return null;
    } finally {
      setLoading(false);
    }
  }, [isVerified]);

  const markAsRead = useCallback(async (id) => {
    if (!isVerified || !id) return;
    let wasUnread = false;
    setNotifications((prev) => prev.map((n) => {
      if (n.id === id) {
        wasUnread = !n.isRead;
        return { ...n, isRead: true };
      }
      return n;
    }));
    if (wasUnread) setUnreadCount((c) => Math.max(0, c - 1));

    try {
      const d = await api.patch(`/notifications/${id}/read`, {});
      if (typeof d.unreadCount === 'number') setUnreadCount(d.unreadCount);
    } catch (e) {
      if (wasUnread) {
        setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, isRead: false } : n)));
        setUnreadCount((c) => c + 1);
      }
      setError(e.message || 'Could not mark notification as read.');
    }
  }, [isVerified]);

  const markAllAsRead = useCallback(async () => {
    if (!isVerified) return;
    setError('');
    const prevList = notifications;
    const prevCount = unreadCount;
    setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
    setUnreadCount(0);
    try {
      const d = await api.patch('/notifications/read-all', {});
      if (typeof d.unreadCount === 'number') setUnreadCount(d.unreadCount);
    } catch (e) {
      setNotifications(prevList);
      setUnreadCount(prevCount);
      setError(e.message || 'Could not mark all notifications as read.');
    }
  }, [isVerified, notifications, unreadCount]);

  useEffect(() => {
    if (!isVerified) {
      setNotifications([]);
      setUnreadCount(0);
      setNextCursor(null);
      setError('');
      return;
    }

    refreshUnreadCount();

    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') refreshUnreadCount();
    }, 10000);

    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshUnreadCount();
    };
    window.addEventListener('focus', refreshUnreadCount);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', refreshUnreadCount);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isVerified, refreshUnreadCount]);

  return (
    <NotificationContext.Provider
      value={{
        notifications,
        unreadCount,
        nextCursor,
        loading,
        error,
        refreshUnreadCount,
        fetchNotifications,
        markAsRead,
        markAllAsRead,
      }}
    >
      {children}
    </NotificationContext.Provider>
  );
}
