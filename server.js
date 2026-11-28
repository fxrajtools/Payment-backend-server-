const express = require("express");
const cors = require("cors");
const axios = require("axios");
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
} else {
  serviceAccount = require("./serviceAccountKey.json");
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: "https://fx-payment-default-rtdb.firebaseio.com"
});

const db = admin.database();

const ZAP_KEY = process.env.ZAP_KEY || "Zap83743ffd6066bb2a3138487156907f60";
const MIN_DEPOSIT_INR = 100;
const FRONTEND_URL = process.env.FRONTEND_URL || "https://your-frontend-url.com";
const BACKEND_BASE_URL = process.env.BACKEND_BASE_URL || "https://your-backend-url.onrender.com";

app.get("/", (req, res) => {
  res.status(200).json({
    status: "online",
    service: "FX KeyGen ZapUPI Payment & Webhook Server",
    minDepositInr: MIN_DEPOSIT_INR
  });
});

async function creditOrderToWallet(orderId, gatewayTxnId = "", gatewayUtr = "", overrideAmount = null) {
  const orderRef = db.ref(`orders/${orderId}`);
  const snapshot = await orderRef.once("value");
  const order = snapshot.val();

  if (!order) {
    return { ok: false, reason: "order_not_found" };
  }

  if (order.status === "Success") {
    return { ok: true, alreadyCredited: true };
  }

  const txnKey = String(gatewayTxnId || gatewayUtr || orderId).replace(/[.#$[\]/]/g, "_");
  const processedRef = db.ref(`processed_txns/${txnKey}`);
  const processedSnap = await processedRef.once("value");

  if (processedSnap.exists()) {
    await orderRef.update({
      status: "Success",
      txnId: gatewayTxnId,
      utr: gatewayUtr
    });
    return { ok: true, alreadyCredited: true };
  }

  const creditAmount = parseFloat(overrideAmount ?? order.amount);
  if (isNaN(creditAmount) || creditAmount < MIN_DEPOSIT_INR || !order.userId) {
    return { ok: false, reason: "invalid_amount_or_user" };
  }

  await processedRef.set({
    orderId,
    userId: order.userId,
    amount: creditAmount,
    txnId: gatewayTxnId,
    utr: gatewayUtr,
    processedAt: Date.now()
  });

  await orderRef.update({
    status: "Success",
    paidAmount: creditAmount,
    txnId: gatewayTxnId,
    utr: gatewayUtr,
    verifiedAt: Date.now()
  });

  await db.ref(`users/${order.userId}/deposits/${orderId}`).update({
    status: "Success",
    amount: creditAmount,
    txnId: gatewayTxnId,
    utr: gatewayUtr,
    verifiedAt: Date.now()
  });

  await db.ref(`users/${order.userId}/ledger/${orderId}`).set({
    type: "CREDIT",
    amount: creditAmount,
    note: `ZapUPI Deposit (${orderId})`,
    timestamp: Date.now()
  });

  await db.ref(`users/${order.userId}/balance`).transaction((currentBalance) => {
    return parseFloat((parseFloat(currentBalance || 0) + creditAmount).toFixed(2));
  });

  return { ok: true, creditedAmount: creditAmount, userId: order.userId };
}

app.post("/api/create-order", async (req, res) => {
  try {
    const { userId, amount, mobile } = req.body;
    const depositAmount = parseFloat(amount);

    if (!userId) {
      return res.status(400).json({
        status: false,
        message: "userId is required."
      });
    }

    if (isNaN(depositAmount) || depositAmount < MIN_DEPOSIT_INR) {
      return res.status(400).json({
        status: false,
        message: `Minimum deposit amount is ₹${MIN_DEPOSIT_INR}.`
      });
    }

    const orderId = `FX${Date.now()}${Math.floor(100 + Math.random() * 900)}`;

    await db.ref(`orders/${orderId}`).set({
      orderId,
      userId,
      amount: depositAmount,
      mobile: mobile || "",
      status: "Pending",
      createdAt: Date.now()
    });

    await db.ref(`users/${userId}/deposits/${orderId}`).set({
      orderId,
      amount: depositAmount,
      status: "Pending",
      timestamp: Date.now()
    });

    const zapResponse = await axios.post(
      "https://pay.zapupi.com/api/create-order",
      {
        zap_key: ZAP_KEY,
        order_id: orderId,
        amount: depositAmount.toFixed(2),
        customer_mobile: mobile || "",
        remark: `Wallet Deposit|${userId}`,
        redirect_url: `${FRONTEND_URL}?order_id=${orderId}`,
        webhook_url: `${BACKEND_BASE_URL}/webhook`
      },
      {
        headers: { "Content-Type": "application/json" }
      }
    );

    const zapData = zapResponse.data || {};
    const paymentUrl =
      zapData?.payment_url ||
      zapData?.data?.payment_url ||
      zapData?.results?.payment_url;

    if ((zapData?.status === "success" || zapData?.status === true) && paymentUrl) {
      return res.status(200).json({
        status: true,
        order_id: orderId,
        txn_id: zapData?.txn_id || "",
        payment_url: paymentUrl
      });
    }

    return res.status(400).json({
      status: false,
      message: zapData?.message || "Failed to generate ZapUPI payment URL.",
      raw: zapData
    });
  } catch (error) {
    console.error("Create Order Error:", error.response?.data || error.message);
    return res.status(500).json({
      status: false,
      message: "Server error while creating payment order.",
      error: error.response?.data || error.message
    });
  }
});

app.post("/webhook", async (req, res) => {
  try {
    const payload = req.body || {};
    console.log("Webhook Payload:", JSON.stringify(payload));

    const status = String(payload.status || "").toLowerCase();
    const orderId = payload.order_id;

    if (orderId === "Abc123" && !payload.userId) {
      return res.status(200).json({ status: "ok", test: true });
    }

    if (status === "success" && orderId) {
      const paidAmount = parseFloat(payload.pay_amount || payload.amount);
      const result = await creditOrderToWallet(
        orderId,
        payload.txn_id || "",
        payload.utr || "",
        isNaN(paidAmount) ? null : paidAmount
      );
      console.log("Webhook Credit Result:", result);
    }

    return res.status(200).json({ status: "ok" });
  } catch (error) {
    console.error("Webhook Error:", error);
    return res.status(500).json({ status: "error", message: error.message });
  }
});

app.post("/api/sync-order", async (req, res) => {
  try {
    const { order_id } = req.body;
    if (!order_id) {
      return res.status(400).json({ status: false, message: "order_id is required" });
    }

    const statusResp = await axios.post(
      "https://pay.zapupi.com/api/order-status",
      {
        zap_key: ZAP_KEY,
        order_id
      },
      {
        headers: { "Content-Type": "application/json" }
      }
    );

    const data = statusResp.data || {};
    const status = String(data.status || data.data?.status || "").toLowerCase();

    if (status === "success") {
      const paidAmt = parseFloat(data.pay_amount || data.amount || data.data?.amount);
      await creditOrderToWallet(
        order_id,
        data.txn_id || data.data?.txn_id || "",
        data.utr || data.data?.utr || "",
        isNaN(paidAmt) ? null : paidAmt
      );
    }

    return res.status(200).json({ status: true, data });
  } catch (error) {
    return res.status(500).json({
      status: false,
      message: error.response?.data || error.message
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
