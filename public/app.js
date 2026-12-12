let applicantData = {};
let latestCalc = {};

function validateAndFormatTNM(rawInput) {
  const cleaned = rawInput.replace(/[\s\-()]/g, "");
  const tnmRegex = /^(?:\+?2650?|0)(88|84)\d{7}$/;
  const match = cleaned.match(tnmRegex);

  if (!match) return null;

  const digitsOnly = cleaned.replace(/\D/g, "");
  const nationalNine = digitsOnly.slice(-9);
  return `+265 ${nationalNine.slice(0, 3)} ${nationalNine.slice(3, 6)} ${nationalNine.slice(6)}`;
}

function formatMK(amount) {
  return "MK " + Math.round(amount).toLocaleString("en-US");
}

function toggleError(id, show) {
  document.getElementById(id).style.display = show ? "block" : "none";
}

async function requestOTP() {
  const fullName = document.getElementById("full-name").value.trim();
  const phoneRaw = document.getElementById("tnm-number").value.trim();
  const address = document.getElementById("residential-address").value.trim();
  const incomeSource = document.getElementById("income-source").value;
  const monthlyIncome = parseFloat(document.getElementById("monthly-income").value);
  const consentChecked = document.getElementById("consent-check").checked;

  const formattedTNM = validateAndFormatTNM(phoneRaw);

  toggleError("name-error", fullName.length < 2);
  toggleError("phone-error", !formattedTNM);
  toggleError("address-error", address.length < 4);
  toggleError("income-type-error", !incomeSource);
  toggleError("income-amount-error", isNaN(monthlyIncome) || monthlyIncome < 10000);
  toggleError("consent-error", !consentChecked);

  if (
    fullName.length < 2 ||
    !formattedTNM ||
    address.length < 4 ||
    !incomeSource ||
    isNaN(monthlyIncome) ||
    monthlyIncome < 10000 ||
    !consentChecked
  ) {
    return;
  }

  applicantData = {
    fullName,
    tnmNumber: formattedTNM,
    address,
    incomeSource,
    monthlyIncome
  };

  const btn = document.getElementById("send-otp-btn");
  toggleError("otp-request-error", false);
  btn.disabled = true;
  btn.textContent = "Sending OTP...";

  try {
    const res = await fetch("/api/request-otp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tnmNumber: formattedTNM })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Failed to send OTP.");
    }

    const devNote = data.devOtpCode
      ? `<br><strong>Test OTP Code:</strong> ${data.devOtpCode}`
      : "";
    document.getElementById("otp-info-banner").innerHTML =
      `6-digit OTP sent to <strong>${formattedTNM}</strong>.${devNote}`;
    document.getElementById("otp-input").value = "";
    switchStep("step-otp");
  } catch (err) {
    const errEl = document.getElementById("otp-request-error");
    errEl.textContent = err.message;
    errEl.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = "Send Verification OTP";
  }
}

async function verifyOTP() {
  const otpCode = document.getElementById("otp-input").value.trim();
  const otpError = document.getElementById("otp-error");
  const btn = document.getElementById("verify-otp-btn");

  if (!/^\d{6}$/.test(otpCode)) {
    otpError.textContent = "Please enter a valid 6-digit OTP code.";
    otpError.style.display = "block";
    return;
  }

  otpError.style.display = "none";
  btn.disabled = true;
  btn.textContent = "Verifying...";

  try {
    const res = await fetch("/api/verify-otp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tnmNumber: applicantData.tnmNumber,
        otp: otpCode
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "OTP verification failed.");
    }

    document.getElementById("logged-user-badge").textContent =
      `Verified: ${applicantData.fullName} • ${applicantData.tnmNumber}`;

    switchStep("step-calculator");
    calculateLoan();
  } catch (err) {
    otpError.textContent = err.message;
    otpError.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = "Verify & Open Loan Calculator";
  }
}

function calculateLoan() {
  const principal = parseFloat(document.getElementById("loan-amount").value);
  const termSelect = document.getElementById("loan-term");
  const months = parseInt(termSelect.value, 10);
  const rate = parseFloat(termSelect.options[termSelect.selectedIndex].getAttribute("data-rate"));

  const interest = Math.round(principal * rate);
  const totalRepayment = principal + interest;
  const monthlyInstallment = Math.round(totalRepayment / months);
  const incomeRatio = applicantData.monthlyIncome
    ? ((monthlyInstallment / applicantData.monthlyIncome) * 100).toFixed(1) + "%"
    : "—";

  latestCalc = { principal, months, interest, totalRepayment, monthlyInstallment };

  document.getElementById("amount-display").textContent = formatMK(principal);
  document.getElementById("summary-principal").textContent = formatMK(principal);
  document.getElementById("summary-interest").textContent = formatMK(interest);
  document.getElementById("summary-monthly").textContent = `${formatMK(monthlyInstallment)} / mo`;
  document.getElementById("summary-ratio").textContent = incomeRatio;
  document.getElementById("summary-total").textContent = formatMK(totalRepayment);
}

async function submitApplication() {
  const submitBtn = document.getElementById("submit-btn");
  const submitError = document.getElementById("submit-error");
  const purpose = document.getElementById("loan-purpose").value;

  submitError.style.display = "none";
  submitBtn.disabled = true;
  submitBtn.textContent = "Submitting...";

  const payload = {
    fullName: applicantData.fullName,
    tnmNumber: applicantData.tnmNumber,
    address: applicantData.address,
    incomeSource: applicantData.incomeSource,
    monthlyIncome: applicantData.monthlyIncome,
    loanPurpose: purpose,
    principal: latestCalc.principal,
    months: latestCalc.months
  };

  try {
    const response = await fetch("/api/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await response.json();

    if (!response.ok || !data.ok) {
      throw new Error(data.error || "Could not submit application.");
    }

    document.getElementById("confirmation-text").innerHTML =
      `Reference: <strong>${data.referenceId}</strong> (${data.storage})<br>` +
      `Thank you, <strong>${applicantData.fullName}</strong>.<br>` +
      `Your <strong>${purpose}</strong> loan request of <strong>${formatMK(latestCalc.principal)}</strong> ` +
      `(Total Repayment: <strong>${formatMK(latestCalc.totalRepayment)}</strong>) for TNM number ` +
      `<strong>${applicantData.tnmNumber}</strong> has been saved and sent.`;

    switchStep("step-success");
  } catch (err) {
    submitError.textContent = err.message || "Network error submitting application.";
    submitError.style.display = "block";
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Submit Loan Application";
  }
}

function logout() {
  switchStep("step-login");
}

function resetApp() {
  switchStep("step-calculator");
}

function switchStep(stepId) {
  document.querySelectorAll(".step").forEach(el => el.classList.remove("active"));
  document.getElementById(stepId).classList.add("active");
    }
