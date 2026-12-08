const { Router } = require('express');
const pool = require('../config/db');
const { createNotification } = require('./notifications');

const router = Router();

function getMeId(req) {
    return Number(req.user?.id ?? req.session?.userId ?? req.session?.user?.id);
}

async function resolveUserIdByUsername(username) {
    const uname = String(username || '').trim();
    if (!uname) return null;
    const [rows] = await pool.query('SELECT id FROM users WHERE username = ? LIMIT 1', [uname]);
    return rows.length ? Number(rows[0].id) : null;
}

async function areUsersFriends(userA, userB) {
    const a = Number(userA);
    const b = Number(userB);
    if (!a || !b || a === b) return false;
    const pairKey = `${Math.min(a, b)}:${Math.max(a, b)}`;
    const [rows] = await pool.query(
        `SELECT id FROM friendships WHERE pair_key = ? AND status = 'accepted' LIMIT 1`,
        [pairKey]
    );
    return rows.length > 0;
}

async function getStatusBetween(meId, otherId) {
    const pairKey = `${Math.min(meId, otherId)}:${Math.max(meId, otherId)}`;
    const [rows] = await pool.query(
        `SELECT id, requester_id, addressee_id, status FROM friendships WHERE pair_key = ? LIMIT 1`,
        [pairKey]
    );
    if (!rows.length) return { status: 'none', friendshipId: null };
    const row = rows[0];
    if (row.status === 'accepted') return { status: 'friends', friendshipId: row.id };
    if (row.status === 'pending') {
        return {
            status: Number(row.requester_id) === meId ? 'outgoing_pending' : 'incoming_pending',
            friendshipId: row.id,
        };
    }
    return { status: 'none', friendshipId: row.id };
}

async function createOrReopenRequest(meId, targetId) {
    const pairKey = `${Math.min(meId, targetId)}:${Math.max(meId, targetId)}`;
    const [existing] = await pool.query(
        `SELECT id, requester_id, addressee_id, status FROM friendships WHERE pair_key = ? LIMIT 1`,
        [pairKey]
    );
    if (existing.length) {
        const row = existing[0];
        if (row.status === 'accepted') {
            return { code: 200, body: { status: 'friends', friendshipId: row.id } };
        }
        if (row.status === 'pending') {
            return {
                code: 200,
                body: {
                    status: Number(row.requester_id) === meId ? 'outgoing_pending' : 'incoming_pending',
                    friendshipId: row.id,
                },
            };
        }
        await pool.query(
            `UPDATE friendships SET requester_id = ?, addressee_id = ?, status = 'pending' WHERE id = ?`,
            [meId, targetId, row.id]
        );
        createNotification({
            recipientId: targetId,
            senderId: meId,
            type: 'friend_request',
            message: 'sent you a friend request',
            friendshipId: row.id,
        }).catch((err) => console.error('Friend request notification error:', err.message));
        return { code: 201, body: { status: 'outgoing_pending', friendshipId: row.id } };
    }

    const [ins] = await pool.query(
        `INSERT INTO friendships (requester_id, addressee_id, status) VALUES (?, ?, 'pending')`,
        [meId, targetId]
    );
    createNotification({
        recipientId: targetId,
        senderId: meId,
        type: 'friend_request',
        message: 'sent you a friend request',
        friendshipId: ins.insertId,
    }).catch((err) => console.error('Friend request notification error:', err.message));
    return { code: 201, body: { status: 'outgoing_pending', friendshipId: ins.insertId } };
}

// GET /api/friends/status/by-username/:username
router.get('/status/by-username/:username', async (req, res) => {
    try {
        const meId = getMeId(req);
        const otherId = await resolveUserIdByUsername(req.params.username);
        if (!otherId || otherId === meId) {
            return res.json({ status: otherId === meId ? 'self' : 'none', friendshipId: null });
        }
        const result = await getStatusBetween(meId, otherId);
        res.json(result);
    } catch (err) {
        console.error('GET /api/friends/status/by-username/:username error:', err);
        res.status(500).json({ message: 'Failed to check friend status.' });
    }
});

// GET /api/friends/status/:otherUserId
router.get('/status/:otherUserId', async (req, res) => {
    try {
        const meId = getMeId(req);
        const otherId = Number(req.params.otherUserId);
        if (!otherId || otherId === meId) {
            return res.json({ status: 'self', friendshipId: null });
        }
        const result = await getStatusBetween(meId, otherId);
        res.json(result);
    } catch (err) {
        console.error('GET /api/friends/status/:otherUserId error:', err);
        res.status(500).json({ message: 'Failed to check friend status.' });
    }
});

// GET /api/friends
router.get('/', async (req, res) => {
    try {
        const meId = getMeId(req);

        const [incomingRows] = await pool.query(
            `
      SELECT f.id AS friendship_id, f.created_at, u.id, u.username, u.avatar_url
      FROM friendships f
      JOIN users u ON u.id = f.requester_id
      WHERE f.addressee_id = ? AND f.status = 'pending'
      ORDER BY f.created_at DESC
      `,
            [meId]
        );

        const [friendRows] = await pool.query(
            `
      SELECT f.id AS friendship_id, u.id, u.username, u.avatar_url
      FROM friendships f
      JOIN users u
        ON u.id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END
      WHERE (f.requester_id = ? OR f.addressee_id = ?) AND f.status = 'accepted'
      ORDER BY u.username ASC
      `,
            [meId, meId, meId]
        );

        res.json({
            incoming: incomingRows.map((r) => ({
                friendshipId: r.friendship_id,
                createdAt: r.created_at,
                user: {
                    id: r.id,
                    name: r.username,
                    username: r.username,
                    avatarUrl: r.avatar_url || '',
                    avatar_url: r.avatar_url || '',
                },
            })),
            friends: friendRows.map((r) => ({
                friendshipId: r.friendship_id,
                user: {
                    id: r.id,
                    name: r.username,
                    username: r.username,
                    avatarUrl: r.avatar_url || '',
                    avatar_url: r.avatar_url || '',
                },
            })),
        });
    } catch (err) {
        console.error('GET /api/friends error:', err);
        res.status(500).json({ message: 'Failed to load friends.' });
    }
});

// POST /api/friends/request (by username in body)
router.post('/request', async (req, res) => {
    try {
        const meId = getMeId(req);
        const targetId = await resolveUserIdByUsername(req.body?.username);
        if (!targetId) return res.status(404).json({ message: 'User not found.' });
        if (targetId === meId) return res.status(400).json({ message: 'Invalid target user.' });

        const { code, body } = await createOrReopenRequest(meId, targetId);
        res.status(code).json(body);
    } catch (err) {
        console.error('POST /api/friends/request error:', err);
        res.status(500).json({ message: 'Failed to send friend request.' });
    }
});

// POST /api/friends/request/:targetUserId
router.post('/request/:targetUserId', async (req, res) => {
    try {
        const meId = getMeId(req);
        const targetId = Number(req.params.targetUserId);
        if (!targetId || targetId === meId) {
            return res.status(400).json({ message: 'Invalid target user.' });
        }

        const [users] = await pool.query('SELECT id FROM users WHERE id = ? LIMIT 1', [targetId]);
        if (!users.length) {
            return res.status(404).json({ message: 'User not found.' });
        }

        const { code, body } = await createOrReopenRequest(meId, targetId);
        res.status(code).json(body);
    } catch (err) {
        console.error('POST /api/friends/request/:targetUserId error:', err);
        res.status(500).json({ message: 'Failed to send friend request.' });
    }
});

// POST /api/friends/:friendshipId/accept
router.post('/:friendshipId/accept', async (req, res) => {
    try {
        const meId = getMeId(req);
        const id = Number(req.params.friendshipId);

        const [rows] = await pool.query(
            `SELECT id, requester_id, addressee_id, status FROM friendships WHERE id = ? LIMIT 1`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: 'Request not found.' });
        if (Number(rows[0].addressee_id) !== meId) {
            return res.status(403).json({ message: 'Only the recipient can accept this request.' });
        }

        const prevStatus = rows[0].status;
        await pool.query(`UPDATE friendships SET status = 'accepted' WHERE id = ?`, [id]);
        if (prevStatus !== 'accepted') {
            createNotification({
                recipientId: Number(rows[0].requester_id),
                senderId: meId,
                type: 'friend_accepted',
                message: 'accepted your friend request',
                friendshipId: id,
            }).catch((err) => console.error('Friend accepted notification error:', err.message));
        }
        res.json({ status: 'friends', friendshipId: id });
    } catch (err) {
        console.error('POST /api/friends/:friendshipId/accept error:', err);
        res.status(500).json({ message: 'Failed to accept request.' });
    }
});

// POST /api/friends/:friendshipId/decline
router.post('/:friendshipId/decline', async (req, res) => {
    try {
        const meId = getMeId(req);
        const id = Number(req.params.friendshipId);

        const [rows] = await pool.query(
            `SELECT id, addressee_id, status FROM friendships WHERE id = ? LIMIT 1`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: 'Request not found.' });
        if (Number(rows[0].addressee_id) !== meId) {
            return res.status(403).json({ message: 'Only the recipient can decline this request.' });
        }

        await pool.query(`UPDATE friendships SET status = 'declined' WHERE id = ?`, [id]);
        res.json({ status: 'none', friendshipId: id });
    } catch (err) {
        console.error('POST /api/friends/:friendshipId/decline error:', err);
        res.status(500).json({ message: 'Failed to decline request.' });
    }
});

router.areUsersFriends = areUsersFriends;
module.exports = router;