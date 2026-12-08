const router = require('express').Router();
const pool = require('../config/db');
const { requireVerified } = require('../middleware/auth');
const { createNotification, notifyMentions } = require('./notifications');
router.use(requireVerified);

const ADJ = ['Quiet', 'Curious', 'Sleepy', 'Brave', 'Sunny', 'Midnight', 'Gentle', 'Wandering'];
const ANI = ['Panda', 'Fox', 'Owl', 'Otter', 'Yak', 'Lynx', 'Heron', 'Gecko'];
const pick = (a) => a[Math.floor(Math.random() * a.length)];

async function aliasFor(postId, userId, db = pool) {
  await db.query('INSERT IGNORE INTO anonymous_aliases (post_id, user_id, alias) VALUES (?,?,?)',
    [postId, userId, `${pick(ADJ)} ${pick(ANI)} ${Math.floor(Math.random() * 90 + 10)}`]);
}

async function getPollOptions(postIds) {
  const byPost = new Map();
  if (!postIds.length) return byPost;
  const [rows] = await pool.query(
    `SELECT o.id, o.post_id, o.option_text, COUNT(v.user_id) AS vote_count
     FROM poll_options o
     LEFT JOIN poll_votes v ON v.option_id = o.id
     WHERE o.post_id IN (?)
     GROUP BY o.id, o.post_id, o.option_text, o.position
     ORDER BY o.post_id, o.position, o.id`, [postIds]);
  for (const r of rows) {
    if (!byPost.has(r.post_id)) byPost.set(r.post_id, []);
    byPost.get(r.post_id).push({ id: r.id, option_text: r.option_text, vote_count: Number(r.vote_count) });
  }
  return byPost;
}

// The ONLY place an author becomes public: anonymous rows never expose name, username, avatar or id.
const shape = (r, me) => ({
  id: r.id, type: r.type, content: r.content, createdAt: r.created_at, edited: !!r.edited_at,
  likes: r.likes, comments: r.comments, liked: !!r.liked, anonymous: !!r.is_anonymous,
  mine: r.author_id === me,
  author: r.is_anonymous
    ? { name: r.alias || 'Anonymous', username: null, avatarUrl: null }
    : { name: r.full_name, username: r.username, avatarUrl: r.avatar_url || null },
});

const POST_SELECT = `
  SELECT p.*, u.full_name, u.username, u.avatar_url, a.alias,
    (SELECT COUNT(*) FROM reactions r WHERE r.post_id = p.id) likes,
    (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id AND c.is_deleted = 0) comments,
    EXISTS(SELECT 1 FROM reactions r WHERE r.post_id = p.id AND r.user_id = ?) liked
  FROM posts p JOIN users u ON u.id = p.author_id
  LEFT JOIN anonymous_aliases a ON a.post_id = p.id AND a.user_id = p.author_id
`;

async function hydratePosts(rows, userId) {
  const pollIds = rows.filter((r) => r.type === 'poll').map((r) => r.id);
  const optionsByPost = await getPollOptions(pollIds);
  const userVotes = new Map();
  if (pollIds.length) {
    const [voteRows] = await pool.query(
      'SELECT post_id, option_id FROM poll_votes WHERE user_id = ? AND post_id IN (?)',
      [userId, pollIds]);
    for (const v of voteRows) userVotes.set(v.post_id, v.option_id);
  }
  return rows.map((r) => {
    const base = shape(r, userId);
    if (r.type === 'poll') {
      base.poll_options = optionsByPost.get(r.id) || [];
      base.user_voted_option_id = userVotes.get(r.id) ?? null;
    }
    return base;
  });
}

router.get('/', async (req, res, next) => {
  try {
    const before = Number(req.query.before) || 2147483647;
    const [rows] = await pool.query(
      `${POST_SELECT} WHERE p.is_deleted = 0 AND p.id < ? ORDER BY p.id DESC LIMIT 10`,
      [req.user.id, before]);
    const posts = await hydratePosts(rows, req.user.id);
    res.json({ posts, next: rows.length === 10 ? rows[9].id : null });
  } catch (e) { next(e); }
});

router.get('/:id', async (req, res, next) => {
  try {
    const postId = Number(req.params.id);
    if (!Number.isInteger(postId) || postId <= 0) return res.status(400).json({ error: 'Invalid post id.' });
    const [rows] = await pool.query(`${POST_SELECT} WHERE p.id = ? AND p.is_deleted = 0 LIMIT 1`, [req.user.id, postId]);
    if (!rows.length) return res.status(404).json({ error: 'Post not found.' });
    const [post] = await hydratePosts(rows, req.user.id);
    res.json({ post });
  } catch (e) { next(e); }
});

router.post('/', async (req, res, next) => {
  try {
    const { content, type = 'text', anonymous = false, options } = req.body;
    if (!content?.trim() || content.length > 2000) return res.status(400).json({ error: 'Write 1-2000 characters.' });
    if (!['text', 'question', 'discussion', 'announcement', 'poll'].includes(type)) return res.status(400).json({ error: 'Bad post type.' });
    if (type === 'announcement' && req.user.role === 'student') return res.status(403).json({ error: 'Only staff can post announcements.' });

    let cleanOptions = [];
    if (type === 'poll') {
      if (!Array.isArray(options) || options.length < 2 || options.length > 4) {
        return res.status(400).json({ error: 'Polls must have 2 to 4 options.' });
      }
      cleanOptions = options.map((o) => (typeof o === 'string' ? o.trim() : ''));
      if (cleanOptions.some((o) => !o || o.length > 120)) {
        return res.status(400).json({ error: 'Each poll option must be 1-120 characters.' });
      }
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [r] = await conn.query('INSERT INTO posts (author_id, type, content, is_anonymous) VALUES (?,?,?,?)',
        [req.user.id, type, content.trim(), anonymous ? 1 : 0]);
      if (anonymous) await aliasFor(r.insertId, req.user.id, conn);
      if (type === 'poll') {
        const values = cleanOptions.map((text, idx) => [r.insertId, text, idx]);
        await conn.query('INSERT INTO poll_options (post_id, option_text, position) VALUES ?', [values]);
      }
      await conn.commit();
      notifyMentions({
        content: content.trim(),
        senderId: req.user.id,
        postId: r.insertId,
        isAnonymous: !!anonymous,
      }).catch((err) => console.error('Post mention notification error:', err.message));
      res.status(201).json({ id: r.insertId });
    } catch (e) {
      await conn.rollback().catch(() => { });
      throw e;
    } finally {
      conn.release();
    }
  } catch (e) { next(e); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const c = (req.body.content || '').trim();
    if (!c || c.length > 2000) return res.status(400).json({ error: 'Write 1-2000 characters.' });
    const [r] = await pool.query('UPDATE posts SET content = ?, edited_at = NOW() WHERE id = ? AND author_id = ? AND is_deleted = 0', [c, req.params.id, req.user.id]);
    r.affectedRows ? res.json({ ok: true }) : res.status(404).json({ error: 'Post not found.' });
  } catch (e) { next(e); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const [r] = await pool.query('UPDATE posts SET is_deleted = 1 WHERE id = ? AND author_id = ?', [req.params.id, req.user.id]);
    r.affectedRows ? res.json({ ok: true }) : res.status(404).json({ error: 'Post not found.' });
  } catch (e) { next(e); }
});

router.post('/:id/vote', async (req, res, next) => {
  try {
    const postId = Number(req.params.id);
    const optionId = Number(req.body.optionId);
    if (!Number.isInteger(postId) || postId <= 0 || !Number.isInteger(optionId) || optionId <= 0) {
      return res.status(400).json({ error: 'Invalid poll or option.' });
    }
    const [[post]] = await pool.query('SELECT id, type FROM posts WHERE id = ? AND is_deleted = 0', [postId]);
    if (!post) return res.status(404).json({ error: 'Post not found.' });
    if (post.type !== 'poll') return res.status(400).json({ error: 'Post is not a poll.' });

    const [[opt]] = await pool.query('SELECT id FROM poll_options WHERE id = ? AND post_id = ?', [optionId, postId]);
    if (!opt) return res.status(400).json({ error: 'Option does not belong to this poll.' });

    await pool.query(
      'INSERT INTO poll_votes (post_id, option_id, user_id) VALUES (?,?,?) ON DUPLICATE KEY UPDATE option_id = ?',
      [postId, optionId, req.user.id, optionId]);
    const optionsByPost = await getPollOptions([postId]);
    res.json({ poll_options: optionsByPost.get(postId) || [], user_voted_option_id: optionId });
  } catch (e) { next(e); }
});

router.post('/:id/like', async (req, res, next) => {
  try {
    const postId = Number(req.params.id);
    if (!Number.isInteger(postId) || postId <= 0) return res.status(400).json({ error: 'Invalid post id.' });
    const [[post]] = await pool.query('SELECT author_id FROM posts WHERE id = ? AND is_deleted = 0', [postId]);
    if (!post) return res.status(404).json({ error: 'Post not found.' });
    const [ins] = await pool.query('INSERT IGNORE INTO reactions (user_id, post_id) VALUES (?,?)', [req.user.id, postId]);
    if (!ins.affectedRows) {
      await pool.query('DELETE FROM reactions WHERE user_id = ? AND post_id = ?', [req.user.id, postId]);
    } else {
      createNotification({
        recipientId: post.author_id,
        senderId: req.user.id,
        type: 'like',
        message: 'liked your post',
        postId,
      }).catch((err) => console.error('Like notification error:', err.message));
    }
    res.json({ liked: !!ins.affectedRows });
  } catch (e) { next(e); }
});

router.get('/:id/comments', async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      `SELECT c.*, u.full_name, u.username, u.avatar_url, a.alias FROM comments c JOIN users u ON u.id = c.author_id
       LEFT JOIN anonymous_aliases a ON a.post_id = c.post_id AND a.user_id = c.author_id
       WHERE c.post_id = ? AND c.is_deleted = 0 ORDER BY c.id`, [req.params.id]);
    res.json({
      comments: rows.map((r) => ({
        id: r.id,
        content: r.content,
        createdAt: r.created_at,
        author: r.is_anonymous
          ? { name: r.alias || 'Anonymous', username: null, avatarUrl: null }
          : { name: r.full_name, username: r.username, avatarUrl: r.avatar_url || null }
      }))
    });
  } catch (e) { next(e); }
});

router.post('/:id/comments', async (req, res, next) => {
  try {
    const postId = Number(req.params.id);
    if (!Number.isInteger(postId) || postId <= 0) return res.status(400).json({ error: 'Invalid post id.' });
    const content = (req.body.content || '').trim();
    if (!content || content.length > 1000) return res.status(400).json({ error: 'Write 1-1000 characters.' });
    const [[post]] = await pool.query('SELECT author_id FROM posts WHERE id = ? AND is_deleted = 0', [postId]);
    if (!post) return res.status(404).json({ error: 'Post not found.' });
    const anon = req.body.anonymous ? 1 : 0;
    if (anon) await aliasFor(postId, req.user.id);
    const [ins] = await pool.query('INSERT INTO comments (post_id, author_id, content, is_anonymous) VALUES (?,?,?,?)', [postId, req.user.id, content, anon]);
    createNotification({
      recipientId: post.author_id,
      senderId: req.user.id,
      type: 'comment',
      message: 'commented on your post',
      postId,
      commentId: ins.insertId,
      isAnonymous: !!anon,
    }).catch((err) => console.error('Comment notification error:', err.message));
    notifyMentions({
      content,
      senderId: req.user.id,
      postId,
      commentId: ins.insertId,
      isAnonymous: !!anon,
      excludeUserIds: [post.author_id],
    }).catch((err) => console.error('Comment mention notification error:', err.message));
    res.status(201).json({ ok: true });
  } catch (e) { e.code === 'ER_NO_REFERENCED_ROW_2' ? res.status(404).json({ error: 'Post not found.' }) : next(e); }
});

router.post('/:id/report', async (req, res, next) => {
  try {
    await pool.query('INSERT INTO reports (reporter_id, post_id, category, details) VALUES (?,?,?,?)',
      [req.user.id, req.params.id, req.body.category, (req.body.details || '').slice(0, 500) || null]);
    res.status(201).json({ ok: true });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'You already reported this post.' });
    if (e.code === 'WARN_DATA_TRUNCATED' || e.code === 'ER_NO_REFERENCED_ROW_2') return res.status(400).json({ error: 'Invalid report.' });
    next(e);
  }
});
module.exports = router;