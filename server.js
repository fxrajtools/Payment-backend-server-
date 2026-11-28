const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

const app = express();
const PORT = process.env.PORT || 10000;

const MIN_DEPOSIT_INR = 1;
const ZAP_KEY = process.env.ZAP_KEY || '';
const BACKEND_BASE_URL = (process.env.BACKEND_BASE_URL || 'https://payment-backend-server-4xhh.onrender.com').replace(/\/+$/, '');
const FRONTEND_URL = process.env.FRONTEND_URL || '*';
const DATABASE_URL = process.env.FIREBASE_DATABASE_URL || 'https://fx-payment-default-rtdb.firebaseio.com';

// Initialize Firebase Admin SDK from single-line JSON env var
let db = null;
try {
  if (!admin.apps.length) {
    const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (rawJson) {
      const serviceAccount = JSON.parse(rawJson);
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: DATABASE_URL
      });
    } else {
      admin.initializeApp({
        credential: admin.credential.applicationDefault(),
        databaseURL: DATABASE_URL
      });
    }
  }
  db = admin.database();
} catch (err) {
  console.error('Firebase Admin init error:', err.message);
}

app.use(
  cors({
    origin: FRONTEND_URL === '*' ? true : FRONTEND_URL.split(',').map((s) => s.trim()),
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  })
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Health check
app.get('/', (req, res) => {
  res.json({
    status: 'online',
    service: 'RAJ X MODS Payment Backend',
    minDeposit: MIN_DEPOSIT_INR,
    database: DATABASE_URL
  });
});

// Helper: credit verified payment once per orderId
async function creditOrderOnce(orderId, fallbackAmount, fallbackUserId) {
  if (!db || !orderId) return null;

  const orderRef = db.ref(`orders/${orderId}`);
  const snap = await orderRef.get();
  const order = snap.exists() ? snap.val() : null;

  const userId = (order && order.userId) || fallbackUserId;
  const amount = Number((order && order.amount) || fallbackAmount || 0);

  if (!userId || !Number.isFinite(amount) || amount <= 0) {
    return order;
  }

  if (order && order.credited === true) {
    return { ...order, status: 'SUCCESS' };
  }

  const walletRef = db.ref(`devices/${userId}/balance`);
  await walletRef.transaction((currentBal) => {
    const cur = Number(currentBal) || 0;
    return Number((cur + amount).toFixed(2));
  });

  const updatedOrder = {
    ...(order || {}),
    orderId,
    userId,
    amount,
    status: 'SUCCESS',
    credited: true,
    verifiedAt: Date.now()
  };

  await orderRef.set(updatedOrder);
  return updatedOrder;
}

// Create order (Minimum ₹1)
app.post('/api/create-order', async (req, res) => {
  try {
    const userId = String(req.body.userId || '').trim();
    const amount = Number(req.body.amount);

    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }

    if (!Number.isFinite(amount) || amount < MIN_DEPOSIT_INR) {
      return res.status(400).json({
        success: false,
        message: `Minimum deposit amount is ₹${MIN_DEPOSIT_INR}`
      });
    }

    const orderId = `ORD_${Date.now()}_${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    let paymentUrl = '';

    // Call ZapUPI create order endpoint if ZAP_KEY is configured
    if (ZAP_KEY) {
      try {
        const zapRes = await fetch('https://api.zapupi.com/api/create-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token_key: ZAP_KEY,
            order_id: orderId,
            txn_amount: String(amount),
            txn_note: `Coins Deposit ${userId}`,
            redirect_url: FRONTEND_URL !== '*' ? FRONTEND_URL : BACKEND_BASE_URL,
            callback_url: `${BACKEND_BASE_URL}/webhook`
          })
        });
        const zapData = await zapRes.json().catch(() => ({}));
        paymentUrl =
          zapData.payment_url ||
          zapData.paymentUrl ||
          zapData.upi_url ||
          zapData.data?.payment_url ||
          zapData.data?.upi_url ||
          '';
      } catch (zapErr) {
        console.error('ZapUPI create-order error:', zapErr.message);
      }
    }

    const record = {
      orderId,
      userId,
      amount,
      status: 'PENDING',
      credited: false,
      payment_url: paymentUrl,
      createdAt: Date.now()
    };

    if (db) {
      await db.ref(`orders/${orderId}`).set(record);
    }

    return res.json({
      success: true,
      orderId,
      order_id: orderId,
      amount,
      status: 'PENDING',
      payment_url: paymentUrl,
      paymentUrl
    });
  } catch (err) {
    console.error('create-order error:', err);
    return res.status(500).json({ success: false, message: 'Server error creating order' });
  }
});

// Check order status & auto-credit if completed
app.get('/api/order-status/:orderId', async (req, res) => {
  try {
    const orderId = String(req.params.orderId || '').trim();
    if (!orderId) {
      return res.status(400).json({ success: false, message: 'Invalid orderId' });
    }

    let order = null;
    if (db) {
      const snap = await db.ref(`orders/${orderId}`).get();
      if (snap.exists()) order = snap.val();
    }

    if (!order) {
      return res.status(404).json({ success: false, status: 'NOT_FOUND', message: 'Order not found' });
    }

    const st = String(order.status || 'PENDING').toUpperCase();
    if ((st === 'SUCCESS' || st === 'PAID' || st === 'COMPLETED') && !order.credited) {
      order = await creditOrderOnce(orderId, order.amount, order.userId);
    }

    return res.json({
      success: true,
      orderId: order.orderId,
      userId: order.userId,
      amount: Number(order.amount) || 0,
      status: order.status || 'PENDING',
      credited: Boolean(order.credited)
    });
  } catch (err) {
    console.error('order-status error:', err);
    return res.status(500).json({ success: false, message: 'Error fetching order status' });
  }
});

// Get wallet balance for a locked device ID
app.get('/api/wallet/:userId', async (req, res) => {
  try {
    const userId = String(req.params.userId || '').trim();
    if (!userId) {
      return res.status(400).json({ success: false, message: 'Invalid userId' });
    }

    let balance = 0;
    if (db) {
      const snap = await db.ref(`devices/${userId}/balance`).get();
      if (snap.exists()) balance = Number(snap.val()) || 0;
    }

    return res.json({
      success: true,
      userId,
      balance
    });
  } catch (err) {
    console.error('wallet fetch error:', err);
    return res.status(500).json({ success: false, message: 'Error fetching wallet' });
  }
});

// ZapUPI Webhook handler (/webhook)
app.post('/webhook', async (req, res) => {
  try {
    const payload = req.body || {};
    console.log('Webhook received:', JSON.stringify(payload));

    const orderId = String(
      payload.order_id ||
      payload.orderId ||
      payload.client_txn_id ||
      payload.data?.order_id ||
      ''
    ).trim();

    const status = String(
      payload.status ||
      payload.txn_status ||
      payload.payment_status ||
      payload.data?.status ||
      ''
    ).toUpperCase();

    const amount = Number(
      payload.amount ||
      payload.txn_amount ||
      payload.data?.amount ||
      0
    );

    if (orderId && db) {
      await db.ref(`orders/${orderId}`).update({
        webhookStatus: status || 'RECEIVED',
        webhookAmount: amount || undefined,
        updatedAt: Date.now()
      });
    }

    const isSuccess =
      status === 'SUCCESS' ||
      status === 'PAID' ||
      status === 'COMPLETED' ||
      status === 'TXN_SUCCESS';

    if (isSuccess && orderId) {
      await creditOrderOnce(orderId, amount);
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error('Webhook error:', err);
    return res.status(200).json({ received: true });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} with MIN_DEPOSIT_INR=${MIN_DEPOSIT_INR}`);
});
