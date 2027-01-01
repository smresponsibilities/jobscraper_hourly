const FIELDS = ['firstName', 'lastName', 'email', 'phone', 'linkedin', 'github', 'portfolio', 'location', 'school', 'degree', 'notice', 'expectedCtc'];
const statusEl = document.getElementById('status');

function setStatus(msg) { statusEl.textContent = msg; }

function readForm() {
  const out = {};
  for (const id of FIELDS) out[id] = document.getElementById(id).value.trim();
  return out;
}

function writeForm(data = {}) {
  for (const id of FIELDS) {
    if (data[id] !== undefined) document.getElementById(id).value = String(data[id] || '');
  }
}

chrome.storage.local.get(['profile'], ({ profile }) => {
  if (profile) writeForm(profile);
});

document.getElementById('importFile').addEventListener('change', async (ev) => {
  const file = ev.target.files?.[0];
  if (!file) return;
  try {
    const raw = JSON.parse(await file.text());
    const p = raw.personal || raw;
    const edu = (Array.isArray(raw.education) ? raw.education[0] : raw.education) || {};
    const mapped = {
      firstName: p.firstName || '',
      lastName: p.lastName || '',
      email: p.email || '',
      phone: p.phone || '',
      linkedin: p.linkedinUrl || p.linkedin || '',
      github: p.githubUrl || p.github || '',
      portfolio: p.portfolioUrl || p.website || '',
      location: p.location || p.city || 'Bengaluru, Karnataka, India',
      school: edu.school || edu.university || '',
      degree: edu.degree || 'Bachelor of Engineering',
      notice: raw.professional?.noticePeriod || 'Immediate',
      expectedCtc: String(raw.compensation?.expectedSalaryInr || raw.compensation?.expectedCtcInr || ''),
    };
    writeForm(mapped);
    await chrome.storage.local.set({ profile: mapped });
    setStatus('Imported candidate.json locally.');
  } catch (e) {
    setStatus('Invalid JSON: ' + e.message);
  }
});

document.getElementById('saveBtn').addEventListener('click', async () => {
  await chrome.storage.local.set({ profile: readForm() });
  setStatus('Saved locally in chrome.storage.local.');
});

document.getElementById('fillBtn').addEventListener('click', async () => {
  const profile = readForm();
  await chrome.storage.local.set({ profile });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return setStatus('No active tab.');
  chrome.tabs.sendMessage(tab.id, { type: 'GH_AUTOFILL_RUN', profile }, (res) => {
    if (chrome.runtime.lastError) return setStatus('Reload ATS tab once and retry.');
    setStatus(`Filled ${res?.filled || 0} fields (review before submit).`);
  });
});
