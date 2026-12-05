import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bell,
  Heart,
  MessageCircle,
  AtSign,
  UserPlus,
  UserCheck,
  Check,
  CheckCheck,
  EyeOff,
} from 'lucide-react';
import { formatTimeAgo, useNotifications } from '../context/NotificationContext.jsx';

const TYPE_ICON = {
  like: Heart,
  comment: MessageCircle,
  mention: AtSign,
  friend_request: UserPlus,
  friend_accepted: UserCheck,
};

export function useNotificationNavigator(onNavigate) {
  const navigate = useNavigate();
  const { markAsRead } = useNotifications();

  return (n) => {
    if (!n.isRead) markAsRead(n.id);
    onNavigate?.();

    if (n.type === 'friend_request' || n.type === 'friend_accepted') {
      if (n.sender && (n.sender.id || n.sender.username)) {
        navigate('/profile', { state: { viewedUser: n.sender } });
      } else {
        navigate('/chats');
      }
      return;
    }

    if (n.postId) {
      const params = new URLSearchParams({ post: String(n.postId) });
      if (n.commentId) params.set('comment', String(n.commentId));
      navigate(`/home?${params.toString()}`);
    }
  };
}

export function NotificationItem({ notification, onOpen, onMarkRead }) {
  const Icon = TYPE_ICON[notification.type] || Bell;
  const sender = notification.sender || {};
  const displayName = notification.anonymous
    ? (sender.name || 'Anonymous')
    : (sender.username ? `@${sender.username}` : (sender.name || 'Student'));
  const avatarUrl = sender.avatarUrl || sender.avatar_url || '';

  return (
    <div
      className={`notif-item${notification.isRead ? ' is-read' : ' is-unread'}`}
      role="button"
      tabIndex={0}
      onClick={() => onOpen(notification)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(notification);
        }
      }}
    >
      <div className="notif-avatar-wrap">
        <div className={`avatar notif-avatar${notification.anonymous ? ' anon' : ''}`} aria-hidden>
          {notification.anonymous ? (
            <EyeOff size={16} />
          ) : avatarUrl ? (
            <img src={avatarUrl} alt={displayName} />
          ) : (
            (sender.name || sender.username || 'S')[0].toUpperCase()
          )}
        </div>
        <span className={`notif-type-badge type-${notification.type}`} aria-hidden>
          <Icon size={11} />
        </span>
      </div>

      <div className="notif-body">
        <div className="notif-text">
          <strong>{displayName}</strong> {notification.message}
        </div>
        <div className="muted small notif-time">{formatTimeAgo(notification.createdAt)}</div>
      </div>

      <div className="notif-actions">
        {!notification.isRead && (
          <>
            <span className="notif-unread-dot" aria-label="Unread" />
            <button
              type="button"
              className="notif-mark-btn"
              title="Mark as read"
              aria-label="Mark notification as read"
              onClick={(e) => {
                e.stopPropagation();
                onMarkRead(notification.id);
              }}
            >
              <Check size={14} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export default function Notifications() {
  const {
    notifications,
    unreadCount,
    nextCursor,
    loading,
    error,
    fetchNotifications,
    markAsRead,
    markAllAsRead,
  } = useNotifications();
  const [filter, setFilter] = useState('all');
  const openNotification = useNotificationNavigator();

  useEffect(() => {
    fetchNotifications({ limit: 20, filter });
  }, [filter, fetchNotifications]);

  const displayed = filter === 'unread'
    ? notifications.filter((n) => !n.isRead)
    : notifications;

  return (
    <section className="notif-page">
      <div className="row notif-page-head">
        <div>
          <h1 style={{ marginBottom: 4 }}>Notifications</h1>
          <p className="muted small" style={{ margin: 0 }}>
            {unreadCount > 0 ? `${unreadCount} unread` : 'All caught up'}
          </p>
        </div>

        <button
          type="button"
          className="btn btn-ghost"
          disabled={unreadCount === 0 || loading}
          onClick={markAllAsRead}
        >
          <CheckCheck size={16} />
          <span style={{ marginLeft: 6 }}>Mark all as read</span>
        </button>
      </div>

      <div className="row notif-tabs" role="tablist" aria-label="Filter notifications">
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'all'}
          className={`btn ${filter === 'all' ? '' : 'btn-ghost'}`}
          onClick={() => setFilter('all')}
        >
          All
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'unread'}
          className={`btn ${filter === 'unread' ? '' : 'btn-ghost'}`}
          onClick={() => setFilter('unread')}
        >
          Unread{unreadCount > 0 ? ` (${unreadCount})` : ''}
        </button>
      </div>

      {error && (
        <div className="card notif-error" role="alert">
          <p className="error" style={{ margin: 0 }}>{error}</p>
          <button
            type="button"
            className="btn btn-ghost small"
            onClick={() => fetchNotifications({ limit: 20, filter })}
          >
            Retry
          </button>
        </div>
      )}

      {loading && notifications.length === 0 && <div className="card skeleton" />}

      {!loading && displayed.length === 0 && !error && (
        <div className="card empty notif-empty">
          <Bell size={28} />
          <h3>{filter === 'unread' ? 'No unread notifications' : 'No notifications yet'}</h3>
          <p className="muted small" style={{ margin: 0 }}>
            {filter === 'unread'
              ? 'You have read all of your notifications.'
              : 'Likes, comments, mentions, and friend updates will show up here.'}
          </p>
        </div>
      )}

      {displayed.length > 0 && (
        <div className="card notif-list-card">
          {displayed.map((n) => (
            <NotificationItem
              key={n.id}
              notification={n}
              onOpen={openNotification}
              onMarkRead={markAsRead}
            />
          ))}
        </div>
      )}

      {nextCursor && (
        <button
          type="button"
          className="btn btn-ghost"
          disabled={loading}
          onClick={() => fetchNotifications({ limit: 20, before: nextCursor, filter, append: true })}
        >
          {loading ? 'Loading...' : 'Load more'}
        </button>
      )}
    </section>
  );
}
