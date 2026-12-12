const express = require("express");
const path = require("path");
const fs = require("fs");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;

// Requirement 5: Specific MWK loan limits & term-based interest rates
const LOAN_CONFIG = {
  minAmount: 10000,
  maxAmount: 500000,
  ratesByMonths: {
    1: 0.10,
    2: 0.18,
    3: 0.25,
    6: 0.45
  }
};

// Requirement 8: PostgreSQL via DATABASE_URL (with local JSONL fallback if unset)
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSL === "false" ? false : { rejectUnauthorized: false }
    })
  : null;

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS loan_applications (
      id SERIAL PRIMARY KEY,
      reference_id VARCHAR(40) UNIQUE NOT NULL,
      full_name VARCHAR(150) NOT NULL,
      tnm_number VARCHAR(30) NOT NULL,
      address TEXT NOT NULL,
      income_source VARCHAR(100) NOT NULL,
      monthly_income BIGINT NOT NULL,
      loan_purpose VARCHAR(100) NOT NULL,
      principal BIGINT NOT NULL,
      months INT NOT NULL,
      interest BIGINT NOT NULL,
      total_repayment BIGINT NOT NULL,
      monthly_installment BIGINT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
}

// Requirement 6: OTP store with 5-minute expiry
const otpStore = new Map();

app.use(express.static(path.join(__dirname, "public")));
app.use(express.json());

function normalizeTNM(rawInput = "") {
  const cleaned = String(rawInput).replace(/[\s\-()]/g, "");
  const match = cleaned.match(/^(?:\+?2650?|0)(88|84)\d{7}$/);
  if (!match) return null;
  const digitsOnly = cleaned.replace(/\D/g, "");
  const nationalNine = digitsOnly.slice(-9);
  return `+265 ${nationalNine.slice(0, 3)} ${nationalNine.slice(3, 6)} ${nationalNine.slice(6)}`;
}

// Requirement 7: Telegram Bot submission alert
async function sendTelegramAlert(record) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId || typeof fetch !== "function") return;

  const text = [
    `🆕 *New Malawi TNM Loan Application*`,
    `• *Ref:* \`${record.referenceId}\``,
    `• *Name:* ${record.fullName}`,
    `• *TNM:* ${record.tnmNumber}`,
    `• *Address:* ${record.address}`,
    `• *Income:* ${record.incomeSource} (MK ${Number(record.monthlyIncome).toLocaleString("en-US")}/mo)`,
    `• *Purpose:* ${record.loanPurpose}`,
    `• *Principal:* MK ${Number(record.principal).toLocaleString("en-US")} (${record.months} mo)`,
    `• *Interest:* MK ${Number(record.interest).toLocaleString("en-US")}`,
    `• *Monthly Installment:* MK ${Number(record.monthlyInstallment).toLocaleString("en-US")}`,
    `• *Total Repayment:* MK ${Number(record.totalRepayment).toLocaleString("en-US")}`
  ].join("\n");

  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "Markdown"
    })
  });
}

app.post("/api/request-otp", (req, res) => {
  const formattedTNM = normalizeTNM(req.body?.tnmNumber);
  if (!formattedTNM) {
    return res.status(400).json({ ok: false, error: "Invalid TNM Malawi phone number." });
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  otpStore.set(formattedTNM, {
    code,
    expiresAt: Date.now() + 5 * 60 * 1000
  });

  console.log(`[OTP] Code ${code} generated for ${formattedTNM}`);

  const payload = {
    ok: true,
    tnmNumber: formattedTNM,
    message: `6-digit verification code sent to ${formattedTNM}.`
  };
  if (!process.env.SMS_GATEWAY_CONFIGURED) {
    payload.devOtpCode = code;
  }

  return res.json(payload);
});

app.post("/api/verify-otp", (req, res) => {
  const formattedTNM = normalizeTNM(req.body?.tnmNumber);
  const otp = String(req.body?.otp || "").trim();

  if (!formattedTNM || !otp) {
    return res.status(400).json({ ok: false, error: "TNM number and OTP code are required." });
  }

  const entry = otpStore.get(formattedTNM);
  if (!entry || Date.now() > entry.expiresAt) {
    otpStore.delete(formattedTNM);
    return res.status(400).json({ ok: false, error: "OTP expired or not found. Request a new code." });
  }

  if (entry.code !== otp) {
    return res.status(400).json({ ok: false, error: "Incorrect OTP code." });
  }

  otpStore.delete(formattedTNM);
  return res.json({ ok: true, verified: true, tnmNumber: formattedTNM });
});

app.post("/api/apply", async (req, res) => {
  try {
    const {
      fullName,
      tnmNumber,
      address,
      incomeSource,
      monthlyIncome,
      loanPurpose,
      principal,
      months
    } = req.body || {};

    const formattedTNM = normalizeTNM(tnmNumber);

    if (!fullName || !formattedTNM || !address || !incomeSource || !monthlyIncome) {
      return res.status(400).json({ ok: false, error: "Missing required applicant fields." });
    }

    const numPrincipal = Number(principal);
    const numMonths = Number(months);
    const numIncome = Number(monthlyIncome);
    const rate = LOAN_CONFIG.ratesByMonths[numMonths];

    if (
      Number.isNaN(numPrincipal) ||
      numPrincipal < LOAN_CONFIG.minAmount ||
      numPrincipal > LOAN_CONFIG.maxAmount ||
      !rate
    ) {
      return res.status(400).json({
        ok: false,
        error: `Loan amount must be between MK ${LOAN_CONFIG.minAmount} and MK ${LOAN_CONFIG.maxAmount} for a valid term.`
      });
    }

    const interest = Math.round(numPrincipal * rate);
    const totalRepayment = numPrincipal + interest;
    const monthlyInstallment = Math.round(totalRepayment / numMonths);

    const record = {
      referenceId: `MWK-${Date.now()}`,
      submittedAt: new Date().toISOString(),
      fullName: String(fullName).trim(),
      tnmNumber: formattedTNM,
      address: String(address).trim(),
      incomeSource: String(incomeSource).trim(),
      monthlyIncome: Math.round(numIncome),
      loanPurpose: String(loanPurpose || "Personal / Household").trim(),
      principal: numPrincipal,
      months: numMonths,
      interest,
      totalRepayment,
      monthlyInstallment
    };

    if (pool) {
      await pool.query(
        `INSERT INTO loan_applications (
          reference_id, full_name, tnm_number, address, income_source,
          monthly_income, loan_purpose, principal, months, interest, total_repayment,
          monthly_installment
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          record.referenceId,
          record.fullName,
          record.tnmNumber,
          record.address,
          record.incomeSource,
          record.monthlyIncome,
          record.loanPurpose,
          record.principal,
          record.months,
          record.interest,
          record.totalRepayment,
          record.monthlyInstallment
        ]
      );
    } else {
      fs.appendFileSync(
        path.join(__dirname, "applications.jsonl"),
        JSON.stringify(record) + "\n"
      );
    }

    await sendTelegramAlert(record).catch((err) => {
      console.error("Telegram alert error:", err.message);
    });

    return res.status(201).json({
      ok: true,
      referenceId: record.referenceId,
      storage: pool ? "postgresql" : "local_jsonl",
      message: "Loan application saved."
    });
  } catch (err) {
    console.error("Apply error:", err);
    return res.status(500).json({ ok: false, error: "Server error processing application." });
  }
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Malawi TNM Loan Portal running on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Database setup error:", err.message);
    process.exit(1);
  });
    
