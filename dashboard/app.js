// ----- state: what the page is currently showing -----
let currentFilter = "ALL";
let selectedShipment = null;
let allIncidents = []; // filled by listIncidents() from api.js
let isReviewer = true;  // false = signed in but not in the "reviewers" group (view-only)

// ----- keeping the dashboard in sync -----
const REFRESH_SECONDS = 30;  // how often to check for new alerts and status changes
let refreshTimer = null;
let syncing = false;
let lastDetailKey = "";      // what the open incident looked like when it was last drawn
let unseenAlerts = 0;        // shown in the browser tab title until the page is looked at

// characters that are unsafe to put straight into HTML (notes are typed by people)
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// readable names for issue types and actions
const ISSUE_LABEL = {
  sustained_excursion: "Temperature excursion",
  sensor_silence: "Sensor silent",
};
const ACTION_LABEL = {
  inspect_or_reroute_request: "Inspect or reroute requested",
  sensor_check_request: "Sensor check requested",
};

// ISO time -> "Nov 2, 09:20:12 AM"
function formatTime(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString([], {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

// ----- draw the incident list (left panel) -----
function renderList() {
  const list = document.getElementById("incident-list");

  // keep only incidents that match the filter
  const visible = allIncidents.filter(
    (inc) => currentFilter === "ALL" || inc.status === currentFilter
  );

  if (visible.length === 0) {
    list.innerHTML = `<li class="muted">No incidents.</li>`;
    return;
  }

  list.innerHTML = visible.map((inc) => `
    <li class="incident ${inc.shipment_id === selectedShipment ? "selected" : ""} ${flashing.has(inc.shipment_id) ? "flash" : ""}"
        data-shipment="${esc(inc.shipment_id)}">
      <span class="badge ${esc(inc.status)}">${esc(inc.status)}</span>
      <b>${esc(inc.shipment_id)}</b> · ${esc(inc.sensor_id)}<br>
      <small>${esc(ISSUE_LABEL[inc.issue_type] || inc.issue_type)}</small>
    </li>
  `).join("");
}

// ----- build the history: merge events from all tables, sort by time -----
function buildTimeline(d) {
  const inc = d.incident;
  const events = [];

  // 1. incident opened (incidents table)
  events.push({
    ts: inc.opened_at, type: "open", title: "Incident opened",
    body: inc.issue_type === "sustained_excursion"
      ? "4 readings in a row outside 0–5 °C"
      : `No reading for ${inc.silent_for_seconds}s`,
  });

  // 2. actions (actions table)
  d.actions.forEach((a) => {
    events.push({ ts: a.action_ts, type: "action",
      title: ACTION_LABEL[a.action_type] || a.action_type, body: `by ${a.requested_by}` });
  });

  // 3. follow-up checks (followups table)
  d.followups.forEach((f) => {
    events.push({ ts: f.check_ts, type: f.problem_still_present ? "bad" : "good",
      title: `Follow-up check ${f.attempt + 1}: ` +
             (f.problem_still_present ? "problem still present" : "problem cleared"),
      body: f.detail });
  });

  // 4. notes (notes table)
  d.notes.forEach((n) => {
    events.push({ ts: n.note_ts, type: n.override_flag ? "override" : "note",
      title: n.override_flag ? "Reviewer override" : "Note", body: `${n.author}: ${n.text}` });
  });

  // 5. workflow result (closed_at on the incident)
  if (inc.closed_at) {
    const result = inc.workflow_status || inc.status; // what the workflow decided (before any override)
    events.push({ ts: inc.closed_at, type: result === "RESOLVED" ? "good" : "bad",
      title: `Workflow marked ${result}`, body: "" });
  }

  // oldest first
  events.sort((a, b) => new Date(a.ts) - new Date(b.ts));

  return events.map((e) => `
    <li class="tl ${e.type}">
      <span class="tl-time">${formatTime(e.ts)}</span>
      <b>${esc(e.title)}</b>
      <div class="muted">${esc(e.body)}</div>
    </li>
  `).join("");
}

// ----- temperature chart (uses Chart.js) -----
let chart = null; // keep the chart so we can delete it before drawing a new one

function drawChart(data) {
  if (typeof Chart === "undefined") { // library failed to load: show the rest of the page anyway
    document.querySelector(".chart-box").innerHTML = `<p class="muted">Chart unavailable (chart library did not load).</p>`;
    return;
  }
  const labels = data.map((r) => new Date(r.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  const temps = data.map((r) => r.temp_c);

  // red dots for readings outside the safe range (0 to 5 C)
  const dotColors = temps.map((t) => (t < 0 || t > 5 ? "#c53030" : "#0f6e8c"));

  if (chart) chart.destroy(); // remove the old chart

  chart = new Chart(document.getElementById("temp-chart"), {
    type: "line",
    data: {
      labels: labels,
      datasets: [
        // 1. the actual temperatures
        { label: "Temperature (°C)", data: temps, borderColor: "#0f6e8c",
          pointBackgroundColor: dotColors, pointBorderColor: dotColors, pointRadius: 4, tension: 0.2 },
        // 2 + 3. two flat lines at 0 and 5; the area between them is shaded green = safe range
        { label: "Safe range", data: temps.map(() => 5), borderColor: "rgba(47,133,90,0.4)",
          borderDash: [5, 5], pointRadius: 0, fill: "+1", backgroundColor: "rgba(47,133,90,0.08)" },
        { label: "", data: temps.map(() => 0), borderColor: "rgba(47,133,90,0.4)",
          borderDash: [5, 5], pointRadius: 0 },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { labels: { filter: (item) => item.text !== "" } } },
      scales: {
        x: { ticks: { maxTicksLimit: 6, maxRotation: 0 } },
        y: { title: { display: true, text: "°C" } },
      },
    },
  });
}

// ----- draw the detail panel (right panel) -----
async function renderDetail(shipmentId) {
  const panel = document.getElementById("detail");

  // ask api.js for the incident + its history, and the readings
  let d, data;
  try {
    d = await getIncident(shipmentId);
    data = await getReadings(shipmentId);
  } catch (err) {
    panel.innerHTML = `<p class="error">Could not load ${shipmentId}: ${err.message}</p>`;
    return;
  }
  const inc = d.incident;
  if (shipmentId !== selectedShipment) return; // user clicked another incident while this loaded
  lastDetailKey = JSON.stringify([d, data]);

  // facts that depend on the issue type
  const extra = inc.issue_type === "sustained_excursion"
    ? `<div><span>Trigger reading</span><b>${inc.trigger_temp_c} °C (seq ${inc.trigger_seq_no})</b></div>`
    : `<div><span>Last reading</span><b>${formatTime(inc.last_seen_at)}</b></div>
       <div><span>Quiet for</span><b>${inc.silent_for_seconds}s (limit 90s)</b></div>`;

  panel.innerHTML = `
    <span class="badge ${esc(inc.status)}">${esc(inc.status)}</span>
    <p class="muted">${esc(ISSUE_LABEL[inc.issue_type] || inc.issue_type)}</p>
    <h2>${esc(inc.shipment_id)}</h2>
    <p class="muted">Sensor ${esc(inc.sensor_id)} · Incident ${esc(inc.incident_id)}</p>

    <div class="facts">
      <div><span>Opened</span><b>${formatTime(inc.opened_at)}</b></div>
      <div><span>Closed</span><b>${inc.closed_at ? formatTime(inc.closed_at) : "Still open"}</b></div>
      ${extra}
    </div>

    <h3>Temperature readings</h3>
    <div class="chart-box"><canvas id="temp-chart"></canvas></div>
    ${inc.issue_type === "sensor_silence" ? `<p class="muted">The sensor stopped sending after the last point.</p>` : ""}

    <div class="two-col">
      <div>
        <h3>History</h3>
        <ol class="timeline">${buildTimeline(d)}</ol>
      </div>

      <div>
        ${isReviewer ? "" : `
        <div class="box view-only">
          <b>View-only access</b>
          <p class="muted small">You can see incidents, readings and history. To add notes or override a
          status, ask a team admin to add you to the <b>reviewers</b> group, then sign out and in again.</p>
        </div>`}
        <div ${isReviewer ? "" : "hidden"}>
        <h3>Override status</h3>
        <form id="override-form" class="box">
          <p class="muted small">Use this when you know better than the automated workflow.</p>
          <select name="new_status">
            ${["RESOLVED", "ESCALATED"].filter((s) => s !== inc.status)
              .map((s) => `<option value="${s}">Set to ${s}</option>`).join("")}
          </select>
          <textarea name="reason" rows="2" placeholder="Reason (required)" required></textarea>
          <button type="submit" class="btn primary">Apply override</button>
        </form>

        <h3>Notes</h3>
        <form id="note-form" class="box">
          <textarea name="text" rows="2" placeholder="Add a note for other reviewers" required></textarea>
          <button type="submit" class="btn">Add note</button>
        </form>
        </div>
      </div>
    </div>
  `;

  // ----- add a note -----
  document.getElementById("note-form").addEventListener("submit", async (e) => {
    e.preventDefault(); // stop the page from reloading
    const text = e.target.text.value.trim();
    if (!text) return;
    const author = document.getElementById("user-name").textContent;
    try {
      await addNote(inc.incident_id, text, author); // api.js saves it
    } catch (err) { return alertError(err); }
    await renderDetail(inc.shipment_id);            // redraw so the note shows in the history
  });

  // ----- override the status -----
  document.getElementById("override-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const newStatus = e.target.new_status.value;
    const reason = e.target.reason.value.trim();
    if (!reason) return;
    const author = document.getElementById("user-name").textContent;
    try {
      await overrideStatus(inc.shipment_id, inc.incident_id, newStatus, reason, author); // api.js saves it
    } catch (err) { return alertError(err); }
    await syncIncidents({ quiet: true }); // badge on the left changes (no pop-up for your own change)
    await renderDetail(inc.shipment_id);  // badge + history on the right change
  });

  drawChart(data); // the canvas exists now, so draw the chart
}

// ----- filter buttons -----
document.getElementById("filters").addEventListener("click", (e) => {
  if (!e.target.classList.contains("chip")) return;

  currentFilter = e.target.dataset.status;

  // move the "active" style to the clicked button
  document.querySelectorAll(".chip").forEach((b) => b.classList.remove("active"));
  e.target.classList.add("active");

  renderList();
});

// ----- clicking an incident -----
document.getElementById("incident-list").addEventListener("click", (e) => {
  const item = e.target.closest(".incident");
  if (!item) return;
  openIncident(item.dataset.shipment);
});

// show an API error above the list (e.g. "Only reviewers can do this")
function alertError(err) {
  document.getElementById("incident-list").insertAdjacentHTML("beforebegin",
    `<p class="error" id="api-error">${err.message}</p>`);
  setTimeout(() => document.getElementById("api-error")?.remove(), 5000);
}

// ----- sync: load incidents, then tell the user what changed -----
const flashing = new Set(); // rows highlighted for a few seconds after a change

// quiet = update silently (first load, or right after your own override)
async function syncIncidents({ quiet = false } = {}) {
  if (syncing) return;
  syncing = true;
  const status = document.getElementById("sync-status");
  try {
    const fresh = await listIncidents();
    if (!quiet && syncIncidents.loadedOnce) announceChanges(allIncidents, fresh);
    syncIncidents.loadedOnce = true; // the first successful load is never announced
    allIncidents = fresh;
    renderList();
    status.textContent = `Updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })} · checks every ${REFRESH_SECONDS}s`;
    status.classList.remove("error-text");
    await refreshOpenIncident();
  } catch (err) {
    if (allIncidents.length === 0) {
      document.getElementById("incident-list").innerHTML = `<li class="error">${esc(err.message)}</li>`;
    }
    status.textContent = `Couldn't refresh (${err.message}). Trying again in ${REFRESH_SECONDS}s.`;
    status.classList.add("error-text");
  } finally {
    syncing = false;
  }
}

// kept for older callers
async function loadIncidents() { return syncIncidents({ quiet: true }); }

// compare the old and new lists; pop up new incidents and status changes
function announceChanges(before, after) {
  const old = new Map(before.map((i) => [i.shipment_id, i]));
  for (const inc of after) {
    const prev = old.get(inc.shipment_id);
    let message = null;
    let kind = "info";
    if (!prev || prev.incident_id !== inc.incident_id) {
      message = `New alert: ${inc.shipment_id} · ${ISSUE_LABEL[inc.issue_type] || inc.issue_type}`;
      kind = "new";
    } else if (prev.status !== inc.status) {
      message = `${inc.shipment_id}: ${prev.status} → ${inc.status}`;
      kind = inc.status === "RESOLVED" ? "good" : inc.status === "ESCALATED" ? "bad" : "info";
    }
    if (message) {
      showToast(message, kind, inc.shipment_id);
      flashing.add(inc.shipment_id);
      setTimeout(() => { flashing.delete(inc.shipment_id); renderList(); }, 6000);
    }
  }
}

// small pop-up in the corner; click it to open that incident
function showToast(message, kind, shipmentId) {
  const box = document.getElementById("toasts");
  const toast = document.createElement("button");
  toast.className = `toast ${kind}`;
  toast.textContent = message;
  toast.addEventListener("click", () => { toast.remove(); openIncident(shipmentId); });
  box.prepend(toast);
  while (box.children.length > 4) box.lastChild.remove();
  setTimeout(() => toast.remove(), 10000);
  if (document.hidden) {
    unseenAlerts += 1;
    document.title = `(${unseenAlerts}) ColdChain Sentinel`;
  }
}

// redraw the open incident if it changed, unless the user is typing a note or reason
async function refreshOpenIncident() {
  if (!selectedShipment) return;
  if (!allIncidents.some((i) => i.shipment_id === selectedShipment)) return;
  const typing = [...document.querySelectorAll("#detail textarea")].some((t) => t.value.trim() !== "");
  if (typing) return; // try again on the next sync
  let d, data;
  try {
    d = await getIncident(selectedShipment);
    data = await getReadings(selectedShipment);
  } catch { return; }
  if (JSON.stringify([d, data]) !== lastDetailKey) await renderDetail(selectedShipment);
}

function openIncident(shipmentId) {
  selectedShipment = shipmentId;
  renderList();
  renderDetail(shipmentId);
}

function startAutoRefresh() {
  stopAutoRefresh();
  refreshTimer = setInterval(() => { if (!document.hidden) syncIncidents(); }, REFRESH_SECONDS * 1000);
}
function stopAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
}

// coming back to the tab: check right away and clear the "(2)" in the tab title
document.addEventListener("visibilitychange", () => {
  if (document.hidden || document.getElementById("app").hidden) return;
  unseenAlerts = 0;
  document.title = "ColdChain Sentinel";
  syncIncidents();
});

document.getElementById("refresh-btn").addEventListener("click", () => syncIncidents());

// ----- sign-in / registration / sign-out -----
let pendingEmail = "";     // account waiting for its email code
let pendingPassword = "";  // kept in memory only, to sign in right after confirming

function showForm(id) {
  for (const f of document.querySelectorAll("#login-screen form")) {
    f.hidden = f.id !== id;
    f.querySelector("[data-error]").hidden = true;
    const ok = f.querySelector("[data-ok]");
    if (ok) ok.hidden = true;
  }
  if (id === "confirm-form") document.getElementById("confirm-email").textContent = pendingEmail;
}

function formError(form, message) {
  const box = form.querySelector("[data-error]");
  box.textContent = message;
  box.hidden = false;
}

function showLogin() {
  stopAutoRefresh();
  allIncidents = [];
  selectedShipment = null;
  syncIncidents.loadedOnce = false;
  document.getElementById("detail").innerHTML = `<p class="muted">Select an incident to see its details.</p>`;
  document.getElementById("app").hidden = true;
  document.getElementById("user-box").hidden = true;
  document.getElementById("login-screen").hidden = false;
  showForm("login-form");
}

async function showApp(email) {
  isReviewer = USE_MOCK ? true : await currentIsReviewer();
  document.getElementById("login-screen").hidden = true;
  document.getElementById("app").hidden = false;
  document.getElementById("user-box").hidden = false;
  document.getElementById("user-name").textContent = isReviewer ? email : `${email} (view-only)`;
  await syncIncidents({ quiet: true });
  startAutoRefresh();
}

// links like "Create an account" / "Sign in"
document.getElementById("login-screen").addEventListener("click", (e) => {
  const link = e.target.closest("[data-show]");
  if (!link) return;
  e.preventDefault();
  showForm(link.dataset.show);
});

document.getElementById("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const email = form.email.value.trim();
  const password = form.password.value;
  try {
    await signIn(email, password);
    form.password.value = "";
    showApp(email);
  } catch (err) {
    if (err.code === "UserNotConfirmedException") { // registered but never entered the code
      pendingEmail = email;
      pendingPassword = password;
      showForm("confirm-form");
      return;
    }
    formError(form, err.message);
  }
});

document.getElementById("register-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const email = form.email.value.trim().toLowerCase();
  const password = form.password.value;
  if (!/@(terpmail\.)?umd\.edu$/.test(email)) return formError(form, "Please use your @umd.edu or @terpmail.umd.edu email.");
  if (password !== form.password2.value) return formError(form, "The two passwords don't match.");
  if (password.length < 12 || !/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
    return formError(form, "Password needs at least 12 characters, with an upper-case letter, a lower-case letter and a number.");
  }
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    await signUp(email, password);
    pendingEmail = email;
    pendingPassword = password;
    form.reset();
    showForm("confirm-form");
  } catch (err) {
    formError(form, err.code === "UsernameExistsException"
      ? "An account with this email already exists. Sign in instead, or use “Forgot password” with the admin."
      : err.message);
  } finally {
    button.disabled = false;
  }
});

document.getElementById("confirm-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  try {
    await confirmSignUp(pendingEmail, form.code.value.trim());
  } catch (err) {
    return formError(form, err.message);
  }
  form.reset();
  try {
    await signIn(pendingEmail, pendingPassword); // sign straight in after confirming
    pendingPassword = "";
    showApp(pendingEmail);
  } catch {
    pendingPassword = "";
    showForm("login-form"); // confirmed, but sign in by hand
  }
});

document.getElementById("resend-code").addEventListener("click", async (e) => {
  e.preventDefault();
  const form = document.getElementById("confirm-form");
  form.querySelector("[data-error]").hidden = true;
  try {
    await resendCode(pendingEmail);
    const ok = form.querySelector("[data-ok]");
    ok.textContent = "A new code is on its way.";
    ok.hidden = false;
  } catch (err) {
    formError(form, err.message);
  }
});

document.getElementById("signout-btn").addEventListener("click", () => {
  if (USE_MOCK) return; // nothing to sign out of in mock mode
  signOut();
});

// ----- when the page loads -----
async function start() {
  await loadConfig();          // switches to the real API if config.json exists
  if (USE_MOCK) return showApp("reviewer@umd.edu (mock)"); // fake data, no login
  const email = await currentEmail();
  if (email) showApp(email);   // already signed in (session kept by the library)
  else showLogin();
}
start();
