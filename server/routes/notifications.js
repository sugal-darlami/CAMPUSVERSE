const router = require('express').Router();
const pool = require('../config/db');
const { requireVerified } = require('../middleware/auth');

let schemaReady = null;

function ensureNotificationsTable() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const [tables] = await pool.query(
        `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notifications'`
      );
      if (!tables.length) {
        await pool.query(
          `CREATE TABLE IF NOT EXISTS notifications (
            id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
            recipient_id INT UNSIGNED NOT NULL,
            sender_id INT UNSIGNED NOT NULL,
            type ENUM('like','comment','mention','friend_request','friend_accepted') NOT NULL,
            message VARCHAR(255) NOT NULL,
            post_id INT UNSIGNED NULL,
            comment_id INT UNSIGNED NULL,
            friendship_id INT UNSIGNED NULL,
            is_anonymous BOOLEAN NOT NULL DEFAULT 0,
            is_read BOOLEAN NOT NULL DEFAULT 0,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (recipient_id) REFERENCES users(id) ON DELETE CASCADE,
            FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
            FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
            FOREIGN KEY (comment_id) REFERENCES comments(id) ON DELETE CASCADE,
            INDEX idx_notifications_recipient (recipient_id, is_read, id),
            INDEX idx_notifications_dedupe (recipient_id, sender_id, type, post_id, comment_id)
          )`
        );
      }
    })().catch((err) => {
      console.error('Notifications schema check failed:', err.code || '', err.message);
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

async function isDuplicateNotification({ recipientId, senderId, type, postId, commentId, friendshipId }) {
  if (type === 'like') {
    const [rows] = await pool.query(
      'SELECT id FROM notifications WHERE recipient_id = ? AND sender_id = ? AND type = ? AND post_id = ? LIMIT 1',
      [recipientId, senderId, type, postId]
    );
    return rows.length > 0;
  }
  if (type === 'comment') {
    const [rows] = await pool.query(
      'SELECT id FROM notifications WHERE recipient_id = ? AND sender_id = ? AND type = ? AND post_id = ? AND comment_id = ? LIMIT 1',
      [recipientId, senderId, type, postId, commentId]
    );
    return rows.length > 0;
  }
  if (type === 'mention') {
    const [rows] = await pool.query(
      'SELECT id FROM notifications WHERE recipient_id = ? AND sender_id = ? AND type = ? AND post_id <=> ? AND comment_id <=> ? LIMIT 1',
      [recipientId, senderId, type, postId, commentId]
    );
    return rows.length > 0;
  }
  if (type === 'friend_request') {
    const [rows] = await pool.query(
      'SELECT id FROM notifications WHERE recipient_id = ? AND sender_id = ? AND type = ? AND is_read = 0 LIMIT 1',
      [recipientId, senderId, type]
    );
    return rows.length > 0;
  }
  if (type === 'friend_accepted') {
    const [rows] = await pool.query(
      'SELECT id FROM notifications WHERE recipient_id = ? AND sender_id = ? AND type = ? AND friendship_id <=> ? LIMIT 1',
      [recipientId, senderId, type, friendshipId]
    );
    return rows.length > 0;
  }
  return false;
}

async function createNotification({
  recipientId,
  senderId,
  type,
  message,
  postId = null,
  commentId = null,
  friendshipId = null,
  isAnonymous = false,
}) {
  const rId = Number(recipientId);
  const sId = Number(senderId);
  if (!rId || !sId || rId === sId) return null;

  await ensureNotificationsTable();
  const duplicate = await isDuplicateNotification({
    recipientId: rId,
    senderId: sId,
    type,
    postId,
    commentId,
    friendshipId,
  });
  if (duplicate) return null;

  const [ins] = await pool.query(
    `INSERT INTO notifications
      (recipient_id, sender_id, type, message, post_id, comment_id, friendship_id, is_anonymous)
     VALUES (?,?,?,?,?,?,?,?)`,
    [rId, sId, type, String(message || '').slice(0, 255), postId, commentId, friendshipId, isAnonymous ? 1 : 0]
  );
  return ins.insertId;
}

function extractMentions(content) {
  const matches = new Set();
  const text = String(content || '');
  const re = /(?:^|[^a-zA-Z0-9_])@([a-zA-Z0-9_]{3,30})\b/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    matches.add(m[1].toLowerCase());
  }
  return [...matches];
}

async function notifyMentions({
  content,
  senderId,
  postId,
  commentId = null,
  isAnonymous = false,
  excludeUserIds = [],
}) {
  const usernames = extractMentions(content);
  if (!usernames.length) return;

  const [users] = await pool.query(
    `SELECT id, username FROM users WHERE LOWER(username) IN (?) AND status = 'verified'`,
    [usernames]
  );
  if (!users.length) return;

  const excluded = new Set([Number(senderId), ...excludeUserIds.map(Number)]);
  const message = commentId ? 'mentioned you in a comment' : 'mentioned you in a post';

  for (const u of users) {
    if (excluded.has(Number(u.id))) continue;
    await createNotification({
      recipientId: u.id,
      senderId,
      type: 'mention',
      message,
      postId,
      commentId,
      isAnonymous,
    });
  }
}

const VISIBLE_JOINS = `
  JOIN users u ON u.id = n.sender_id
  LEFT JOIN posts p ON p.id = n.post_id
  LEFT JOIN comments c ON c.id = n.comment_id
  LEFT JOIN anonymous_aliases a ON a.post_id = n.post_id AND a.user_id = n.sender_id
`;

const VISIBLE_WHERE = `
  n.recipient_id = ?
  AND (n.post_id IS NULL OR (p.id IS NOT NULL AND p.is_deleted = 0))
  AND (n.comment_id IS NULL OR (c.id IS NOT NULL AND c.is_deleted = 0))
`;

async function getUnreadCount(userId) {
  const [[row]] = await pool.query(
    `SELECT COUNT(*) AS cnt FROM notifications n ${VISIBLE_JOINS} WHERE ${VISIBLE_WHERE} AND n.is_read = 0`,
    [userId]
  );
  return Number(row?.cnt || 0);
}

const shapeNotification = (r) => ({
  id: r.id,
  type: r.type,
  message: r.message,
  postId: r.post_id,
  commentId: r.comment_id,
  friendshipId: r.friendship_id,
  isRead: !!r.is_read,
  createdAt: r.created_at,
  anonymous: !!r.is_anonymous,
  sender: r.is_anonymous
    ? { id: null, name: r.alias || 'Anonymous', username: null, avatarUrl: null, avatar_url: null }
    : {
        id: r.sender_id,
        name: r.sender_full_name || r.sender_username,
        username: r.sender_username,
        avatarUrl: r.sender_avatar_url || null,
        avatar_url: r.sender_avatar_url || null,
      },
});

router.use(requireVerified);

router.get('/unread-count', async (req, res, next) => {
  try {
    await ensureNotificationsTable();
    const unreadCount = await getUnreadCount(req.user.id);
    res.json({ unreadCount });
  } catch (e) { next(e); }
});

router.get('/', async (req, res, next) => {
  try {
    await ensureNotificationsTable();
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const before = Number(req.query.before) || 2147483647;
    const unreadOnly = req.query.filter === 'unread';

    const where = `${VISIBLE_WHERE} AND n.id < ?${unreadOnly ? ' AND n.is_read = 0' : ''}`;
    const [rows] = await pool.query(
      `SELECT n.id, n.sender_id, n.type, n.message, n.post_id, n.comment_id, n.friendship_id,
              n.is_anonymous, n.is_read, n.created_at,
              u.full_name AS sender_full_name, u.username AS sender_username, u.avatar_url AS sender_avatar_url,
              a.alias
       FROM notifications n
       ${VISIBLE_JOINS}
       WHERE ${where}
       ORDER BY n.id DESC
       LIMIT ?`,
      [req.user.id, before, limit]
    );
    const unreadCount = await getUnreadCount(req.user.id);
    res.json({
      notifications: rows.map(shapeNotification),
      unreadCount,
      next: rows.length === limit ? rows[rows.length - 1].id : null,
    });
  } catch (e) { next(e); }
});

router.patch('/read-all', async (req, res, next) => {
  try {
    await ensureNotificationsTable();
    const [r] = await pool.query(
      'UPDATE notifications SET is_read = 1 WHERE recipient_id = ? AND is_read = 0',
      [req.user.id]
    );
    res.json({ ok: true, updated: r.affectedRows, unreadCount: 0 });
  } catch (e) { next(e); }
});

router.patch('/:id/read', async (req, res, next) => {
  try {
    await ensureNotificationsTable();
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid notification id.' });
    }
    const [r] = await pool.query(
      'UPDATE notifications SET is_read = 1 WHERE id = ? AND recipient_id = ?',
      [id, req.user.id]
    );
    if (!r.affectedRows) return res.status(404).json({ error: 'Notification not found.' });
    const unreadCount = await getUnreadCount(req.user.id);
    res.json({ ok: true, id, isRead: true, unreadCount });
  } catch (e) { next(e); }
});

router.createNotification = createNotification;
router.notifyMentions = notifyMentions;
router.ensureNotificationsTable = ensureNotificationsTable;
module.exports = router;
