const express = require("express");
const cors = require("cors");
const axios = require("axios");
const admin = require("firebase-admin");

const app = express();
const PORT = process.env.PORT || 3000;

const MIN_DEPOSIT_INR = 1;
const ZAP_KEY = process.env.ZAP_KEY || "Zap83743ffd6066bb2a3138487156907f60";
const FRONTEND_URL = (process.env.FRONTEND_URL || "*").trim();
const BACKEND_BASE_URL = (
  process.env.BACKEND_BASE_URL || "https://payment-backend-server-4xhh.onrender.com"
).replace(/\/+$/, "");
const DATABASE_URL =
  process.env.FIREBASE_DATABASE_URL || "https://fx-payment-default-rtdb.firebaseio.com";

function loadServiceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON.trim();
    const parsed = JSON.parse(raw);
    if (parsed.private_key && typeof parsed.private_key === "string") {
      parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
    }
    return parsed;
  }
  return require("./serviceAccountKey.json");
}

const serviceAccount = loadServiceAccount();

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: DATABASE_URL
  });
}

const db = admin.database();

app.use(
  cors({
    origin: FRONTEND_URL === "*" ? true : FRONTEND_URL.split(",").map((s) => s.trim()),
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"]
  })
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get("/", (req, res) => {
  res.status(200).json({
    status: "online",
    service: "RAJ X MODS ZapUPI Payment & Webhook Server",
    minDepositInr: MIN_DEPOSIT_INR,
    zapKeyConfigured: Boolean(ZAP_KEY),
    firebaseProject: serviceAccount.project_id || "fx-payment",
    webhookUrl: `${BACKEND_BASE_URL}/webhook`
  });
});

function extractPaymentUrl(zapData) {
  if (!zapData || typeof zapData !== "object") return "";
  return (
    zapData.payment_url ||
    zapData.paymentUrl ||
    zapData.upi_url ||
    zapData.data?.payment_url ||
    zapData.data?.paymentUrl ||
    zapData.results?.payment_url ||
    ""
  );
}

async function creditOrderToWallet(
  orderId,
  gatewayTxnId = "",
  gatewayUtr = "",
  overrideAmount = null
) {
  if (!orderId) return { ok: false, reason: "missing_order_id" };

  const orderRef = db.ref(`orders/${orderId}`);
  const snapshot = await orderRef.once("value");
  const order = snapshot.val();

  if (!order) {
    return { ok: false, reason: "order_not_found" };
  }

  if (order.status === "Success" || order.credited === true) {
    return {
      ok: true,
      alreadyCredited: true,
      amount: Number(order.paidAmount || order.amount || 0),
      userId: order.userId
    };
  }

  const txnKey = String(gatewayTxnId || gatewayUtr || orderId).replace(/[.#$[\]/]/g, "_");
  const processedRef = db.ref(`processed_txns/${txnKey}`);
  const processedSnap = await processedRef.once("value");

  if (processedSnap.exists()) {
    await orderRef.update({
      status: "Success",
      credited: true,
      txnId: gatewayTxnId,
      utr: gatewayUtr,
      verifiedAt: Date.now()
    });
    return {
      ok: true,
      alreadyCredited: true,
      amount: Number(order.paidAmount || order.amount || 0),
      userId: order.userId
    };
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
    credited: true,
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

  await db.ref(`devices/${order.userId}/balance`).transaction((currentBalance) => {
    return parseFloat((parseFloat(currentBalance || 0) + creditAmount).toFixed(2));
  });

  return { ok: true, creditedAmount: creditAmount, userId: order.userId };
}

async function checkZapOrderAndCredit(orderId) {
  const orderSnap = await db.ref(`orders/${orderId}`).once("value");
  const order = orderSnap.val();
  if (!order) return null;

  const currentStatus = String(order.status || "").toLowerCase();
  if (currentStatus === "success" || order.credited === true) {
    return {
      success: true,
      orderId,
      order_id: orderId,
      userId: order.userId,
      amount: Number(order.paidAmount || order.amount || 0),
      status: "SUCCESS",
      credited: true
    };
  }

  try {
    const statusResp = await axios.post(
      "https://pay.zapupi.com/api/order-status",
      {
        zap_key: ZAP_KEY,
        order_id: orderId
      },
      {
        headers: { "Content-Type": "application/json" }
      }
    );

    const data = statusResp.data || {};
    const status = String(
      data.status || data.txn_status || data.data?.status || data.data?.txn_status || ""
    ).toLowerCase();

    if (status === "success" || status === "paid" || status === "completed") {
      const paidAmt = parseFloat(
        data.pay_amount || data.txn_amount || data.amount || data.data?.amount || order.amount
      );
      await creditOrderToWallet(
        orderId,
        data.txn_id || data.data?.txn_id || "",
        data.utr || data.data?.utr || "",
        isNaN(paidAmt) ? null : paidAmt
      );

      return {
        success: true,
        orderId,
        order_id: orderId,
        userId: order.userId,
        amount: isNaN(paidAmt) ? Number(order.amount) : paidAmt,
        status: "SUCCESS",
        credited: true,
        data
      };
    }

    return {
      success: true,
      orderId,
      order_id: orderId,
      userId: order.userId,
      amount: Number(order.amount) || 0,
      status: status ? status.toUpperCase() : "PENDING",
      credited: false,
      data
    };
  } catch (err) {
    return {
      success: true,
      orderId,
      order_id: orderId,
      userId: order.userId,
      amount: Number(order.amount) || 0,
      status: "PENDING",
      credited: false
    };
  }
}

app.post("/api/create-order", async (req, res) => {
  try {
    const { userId, amount, mobile } = req.body;
    const depositAmount = parseFloat(amount);

    if (!userId) {
      return res.status(400).json({
        success: false,
        status: false,
        message: "userId is required."
      });
    }

    if (isNaN(depositAmount) || depositAmount < MIN_DEPOSIT_INR) {
      return res.status(400).json({
        success: false,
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
      credited: false,
      createdAt: Date.now()
    });

    await db.ref(`users/${userId}/deposits/${orderId}`).set({
      orderId,
      amount: depositAmount,
      status: "Pending",
      timestamp: Date.now()
    });

    const redirectBase =
      FRONTEND_URL !== "*" ? FRONTEND_URL.split(",")[0].trim() : BACKEND_BASE_URL;
    const sep = redirectBase.includes("?") ? "&" : "?";

    const zapResponse = await axios.post(
      "https://pay.zapupi.com/api/create-order",
      {
        zap_key: ZAP_KEY,
        order_id: orderId,
        amount: depositAmount.toFixed(2),
        customer_mobile: mobile || "9999999999",
        remark: `Wallet Deposit|${userId}`,
        redirect_url: `${redirectBase}${sep}order_id=${orderId}`,
        webhook_url: `${BACKEND_BASE_URL}/webhook`
      },
      {
        headers: { "Content-Type": "application/json" }
      }
    );

    const zapData = zapResponse.data || {};
    const paymentUrl = extractPaymentUrl(zapData);

    console.log("ZapUPI create-order response:", JSON.stringify(zapData));

    if ((zapData?.status === "success" || zapData?.status === true) && paymentUrl) {
      await db.ref(`orders/${orderId}`).update({
        payment_url: paymentUrl,
        txnId: zapData?.txn_id || zapData?.data?.txn_id || ""
      });

      return res.status(200).json({
        success: true,
        status: true,
        orderId,
        order_id: orderId,
        txn_id: zapData?.txn_id || zapData?.data?.txn_id || "",
        payment_url: paymentUrl,
        paymentUrl
      });
    }

    return res.status(400).json({
      success: false,
      status: false,
      orderId,
      order_id: orderId,
      message: zapData?.message || zapData?.msg || "Failed to generate ZapUPI payment URL.",
      raw: zapData
    });
  } catch (error) {
    console.error("Create Order Error:", error.response?.data || error.message);
    return res.status(500).json({
      success: false,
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

    const status = String(
      payload.status || payload.txn_status || payload.data?.status || ""
    ).toLowerCase();
    const orderId = String(
      payload.order_id || payload.orderId || payload.data?.order_id || ""
    ).trim();

    if (orderId === "Abc123" && !payload.userId) {
      return res.status(200).json({ status: "ok", test: true });
    }

    if (orderId) {
      await db.ref(`orders/${orderId}`).update({
        webhookStatus: status || "received",
        rawWebhook: payload,
        updatedAt: Date.now()
      });
    }

    if ((status === "success" || status === "paid" || status === "completed") && orderId) {
      const paidAmount = parseFloat(
        payload.pay_amount || payload.txn_amount || payload.amount || payload.data?.amount
      );
      const result = await creditOrderToWallet(
        orderId,
        payload.txn_id || payload.data?.txn_id || "",
        payload.utr || payload.data?.utr || "",
        isNaN(paidAmount) ? null : paidAmount
      );
      console.log("Webhook Credit Result:", result);
    }

    return res.status(200).json({ status: "ok" });
  } catch (error) {
    console.error("Webhook Error:", error);
    return res.status(200).json({ status: "ok" });
  }
});

app.get("/api/order-status/:orderId", async (req, res) => {
  try {
    const orderId = String(req.params.orderId || "").trim();
    if (!orderId) {
      return res.status(400).json({ success: false, message: "order_id is required" });
    }

    const result = await checkZapOrderAndCredit(orderId);
    if (!result) {
      return res.status(404).json({ success: false, status: "NOT_FOUND", message: "Order not found" });
    }

    return res.status(200).json(result);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.response?.data || error.message
    });
  }
});

app.post("/api/sync-order", async (req, res) => {
  try {
    const { order_id } = req.body;
    if (!order_id) {
      return res.status(400).json({ status: false, message: "order_id is required" });
    }

    const result = await checkZapOrderAndCredit(String(order_id).trim());
    if (!result) {
      return res.status(404).json({ status: false, message: "Order not found" });
    }

    return res.status(200).json({ status: true, ...result });
  } catch (error) {
    return res.status(500).json({
      status: false,
      message: error.response?.data || error.message
    });
  }
});

app.get("/api/wallet/:userId", async (req, res) => {
  try {
    const userId = String(req.params.userId || "").trim();
    if (!userId) {
      return res.status(400).json({ success: false, message: "Invalid userId" });
    }

    const [devSnap, usrSnap] = await Promise.all([
      db.ref(`devices/${userId}/balance`).once("value"),
      db.ref(`users/${userId}/balance`).once("value")
    ]);

    const devBal = devSnap.exists() ? Number(devSnap.val()) || 0 : 0;
    const usrBal = usrSnap.exists() ? Number(usrSnap.val()) || 0 : 0;
    const balance = Math.max(devBal, usrBal);

    if (balance > 0) {
      if (devBal < balance) await db.ref(`devices/${userId}/balance`).set(balance);
      if (usrBal < balance) await db.ref(`users/${userId}/balance`).set(balance);
    }

    return res.status(200).json({
      success: true,
      userId,
      balance
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} with MIN_DEPOSIT_INR=${MIN_DEPOSIT_INR}`);
});
