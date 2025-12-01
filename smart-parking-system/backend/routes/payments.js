const express = require('express');
const Razorpay = require('razorpay');
const PDFDocument = require('pdfkit');
const pool = require('../db');
const auth = require('../middleware/auth');

const router = express.Router();

/**
 * POST /api/payments/create-order
 * Creates a Razorpay order (or mock order if keys missing)
 * and inserts a row in the payments table with status = 'created'
 */
router.post('/create-order', auth(['user', 'admin', 'owner']), async (req, res) => {
  try {
    const { reservation_id } = req.body;
    if (!reservation_id) {
      return res.status(400).json({ error: 'reservation_id required' });
    }

    // Get amount + user from reservation
    const [rows] = await pool.query(
      'SELECT total_amount, user_id FROM reservations WHERE reservation_id = ?',
      [reservation_id]
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'Reservation not found' });
    }

    const totalAmount = Number(rows[0].total_amount);
    const user_id = rows[0].user_id;
    const amountPaise = Math.round(totalAmount * 100); // Razorpay wants paise

    const key_id = process.env.RAZORPAY_KEY_ID;
    const key_secret = process.env.RAZORPAY_KEY_SECRET;

    let order;
    let provider = 'mock';

    if (!key_id || !key_secret) {
      // ------- MOCK ORDER (if keys not set) -------
      order = {
        id: 'order_mock_' + reservation_id,
        amount: amountPaise,
        currency: 'INR',
        receipt: 'rcpt_' + reservation_id,
      };
    } else {
      // ------- REAL RAZORPAY ORDER -------
      const rzp = new Razorpay({ key_id, key_secret });
      order = await rzp.orders.create({
        amount: amountPaise,
        currency: 'INR',
        receipt: 'rcpt_' + reservation_id,
      });
      provider = 'razorpay';
    }

    // Insert into payments table with status = 'created'
    await pool.query(
      `INSERT INTO payments
       (reservation_id, user_id, amount, currency, provider, provider_order_id, status)
       VALUES (?, ?, ?, 'INR', ?, ?, 'created')`,
      [reservation_id, user_id, totalAmount, provider, order.id]
    );

    return res.json({
      ...order,
      key: key_id || 'mock_key',
      mock: provider === 'mock',
    });
  } catch (err) {
    console.error('create-order error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/payments/mark-paid
 * Marks a payment as successful (or failed) and updates reservation status.
 * In real mode you should verify Razorpay signature here.
 */
router.post('/mark-paid', auth(['user', 'admin', 'owner']), async (req, res) => {
  try {
    const { reservation_id, order_id, payment_id, signature, success } = req.body;

    // TODO: if using real Razorpay, verify signature with order_id & payment_id here.

    const [resRows] = await pool.query(
      'SELECT total_amount, user_id FROM reservations WHERE reservation_id=?',
      [reservation_id]
    );
    if (!resRows.length) {
      return res.status(404).json({ error: 'Reservation not found' });
    }

    const status = success === false ? 'failed' : 'success';
    const providerPaymentId = payment_id || 'mock_payment_' + reservation_id;

    // Update existing payments row for this order
    await pool.query(
      `UPDATE payments
       SET provider_payment_id = ?, status = ?
       WHERE provider_order_id = ?`,
      [providerPaymentId, status, order_id]
    );

    // Optional: set reservation status as paid only on success
    if (status === 'success') {
      await pool.query(
        'UPDATE reservations SET status = ? WHERE reservation_id = ?',
        ['paid', reservation_id]
      );
    }

    return res.json({ ok: true, status });
  } catch (err) {
    console.error('mark-paid error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/payments/receipt/:reservation_id
 * Streams a PDF receipt
 */
router.get('/receipt/:reservation_id', auth(['user', 'admin', 'owner']), async (req, res) => {
  try {
    const reservation_id = req.params.reservation_id;

    const [rows] = await pool.query(
      `
      SELECT r.*, u.username, u.email, l.lot_name, l.address
      FROM reservations r
      JOIN users u ON u.user_id = r.user_id
      JOIN parking_lots l ON l.lot_id = r.lot_id
      WHERE r.reservation_id = ?
      `,
      [reservation_id]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Not found' });
    }

    const r = rows[0];

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      'inline; filename=receipt_' + reservation_id + '.pdf'
    );

    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    doc.pipe(res); // <-- pipe first

    doc.fontSize(20).text('Smart Parking - Payment Receipt', { align: 'center' }).moveDown();

    doc.fontSize(12).text('Reservation ID: ' + r.reservation_id);
    doc.text('User: ' + r.username + ' (' + r.email + ')');
    doc.text('Lot: ' + r.lot_name);
    doc.text('Address: ' + (r.address || 'N/A'));
    doc.text('Space ID: ' + r.space_id);
    doc.text('Start: ' + r.start_time);
    doc.text('End: ' + r.end_time);
    doc.text('Amount: ₹' + r.total_amount);
    doc.moveDown().text('Status: ' + r.status);

    // Optional QR code
    if (r.qr_code) {
      try {
        const prefix = 'data:image/png;base64,';
        if (r.qr_code.startsWith(prefix)) {
          const base64 = r.qr_code.slice(prefix.length);
          const buf = Buffer.from(base64, 'base64');
          doc.moveDown().text('QR Code:', { underline: true });
          doc.image(buf, { fit: [150, 150] });
        }
      } catch (e) {
        console.error('QR drawing error:', e);
      }
    }

    doc.end(); // <-- end last
  } catch (err) {
    console.error('receipt error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

/**
 * Analytics endpoints
 */
router.get('/analytics/revenue-by-lot', auth(['admin', 'owner']), async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM vw_revenue_by_lot');
    res.json(rows);
  } catch (err) {
    console.error('analytics revenue error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/analytics/counters', auth(['admin', 'owner']), async (req, res) => {
  try {
    const [[u]] = await pool.query('SELECT COUNT(*) AS users FROM users');
    const [[l]] = await pool.query('SELECT COUNT(*) AS lots FROM parking_lots');
    const [[s]] = await pool.query('SELECT COUNT(*) AS spaces FROM parking_spaces');
    const [[r]] = await pool.query('SELECT COUNT(*) AS reservations FROM reservations');
    res.json({
      users: u.users,
      lots: l.lots,
      spaces: s.spaces,
      reservations: r.reservations,
    });
  } catch (err) {
    console.error('analytics counters error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
