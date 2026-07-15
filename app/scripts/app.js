let client;
let subdomain;

const RESOLVED_STATUS_IDS = new Set([4, 5]); // Resolved, Closed
const SEARCH_PAGE_SIZE = 30;
const SEARCH_MAX_PAGES = 10;
const SEARCH_MAX_RESULTS = SEARCH_PAGE_SIZE * SEARCH_MAX_PAGES;
const COMPANIES_PAGE_SIZE = 100;

init();

async function init() {
  client = await app.initialized();
  subdomain = await getSubdomain();

  document.getElementById('refreshBtn').addEventListener('click', loadData);
  await loadData();
}

async function getSubdomain() {
  try {
    const { freshdesk_subdomain } = await client.iparams.get('freshdesk_subdomain');
    return freshdesk_subdomain;
  } catch {
    return null;
  }
}

function showState(state) {
  ['loading', 'error', 'empty'].forEach((id) => {
    document.getElementById(id).hidden = id !== state;
  });
  document.getElementById('groups').hidden = state !== 'data';
}

function errorMessageFor(err) {
  if (err && err.status === 401) return 'Check the API key in the app settings.';
  if (err && err.status === 403) {
    return 'The configured API key does not have permission to view tickets/companies.';
  }
  return 'Something went wrong while loading tickets. Please try refreshing.';
}

function showBanner(message) {
  const banner = document.getElementById('banner');
  if (!message) {
    banner.hidden = true;
    banner.textContent = '';
    return;
  }
  banner.hidden = false;
  banner.textContent = message;
}

async function loadData() {
  showState('loading');
  showBanner(null);

  try {
    const { statusIds, statusLabels } = await getStatusInfo();
    const { tickets, truncated, total } = await fetchUnresolvedTickets(statusIds);
    const companies = await fetchCompanies();

    if (truncated) {
      showBanner(`Showing first ${SEARCH_MAX_RESULTS} of ${total} unresolved tickets.`);
    }

    if (tickets.length === 0) {
      showState('empty');
      document.getElementById('summary').textContent = '';
      return;
    }

    const groups = groupAndSort(tickets, companies);
    render(groups, statusLabels, tickets.length);
    showState('data');
  } catch (err) {
    console.error(err);
    document.getElementById('errorText').textContent = errorMessageFor(err);
    showState('error');
  }
}

async function invokeWithRetry(name, options) {
  try {
    return await client.request.invokeTemplate(name, options);
  } catch (err) {
    if (err && err.status === 429) {
      const retryAfter = Number(err.headers && err.headers['Retry-After']) || 2;
      await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000));
      return client.request.invokeTemplate(name, options);
    }
    throw err;
  }
}

async function getStatusInfo() {
  const labels = { 2: 'Open', 3: 'Pending', 4: 'Resolved', 5: 'Closed' };
  try {
    const response = await invokeWithRetry('getTicketFields', { context: {} });
    const fields = JSON.parse(response.response);
    const statusField = fields.find((f) => f.name === 'status');
    const choices = statusField && statusField.choices;
    if (!choices) throw new Error('status field not found');

    const ids = [];
    if (Array.isArray(choices)) {
      choices.forEach((c) => {
        if (c.id === undefined || c.id === null) return;
        ids.push(c.id);
        labels[c.id] = c.label || c.value || String(c.id);
      });
    } else {
      Object.entries(choices).forEach(([label, value]) => {
        const id = Array.isArray(value) ? value[0] : value;
        ids.push(id);
        labels[id] = label;
      });
    }

    const statusIds = ids.filter((id) => !RESOLVED_STATUS_IDS.has(Number(id)));
    return { statusIds: statusIds.length ? statusIds : [2, 3], statusLabels: labels };
  } catch (e) {
    console.warn('Falling back to default status IDs (2, 3):', e);
    return { statusIds: [2, 3], statusLabels: labels };
  }
}

async function fetchUnresolvedTickets(statusIds) {
  const query = `"status:${statusIds.join(' OR status:')}"`;
  const tickets = [];
  let total = 0;

  for (let page = 1; page <= SEARCH_MAX_PAGES; page++) {
    const response = await invokeWithRetry('getUnresolvedTickets', {
      context: { query, page }
    });
    const body = JSON.parse(response.response);
    total = body.total || 0;
    const results = body.results || [];
    tickets.push(...results);

    if (results.length === 0 || tickets.length >= total) break;
  }

  return { tickets, total, truncated: total > SEARCH_MAX_RESULTS };
}

async function fetchCompanies() {
  const companies = new Map();
  let page = 1;

  while (true) {
    const response = await invokeWithRetry('getCompanies', { context: { page } });
    const results = JSON.parse(response.response);
    results.forEach((c) => companies.set(c.id, c.name));

    if (results.length < COMPANIES_PAGE_SIZE) break;
    page++;
  }

  return companies;
}

function groupAndSort(tickets, companies) {
  const groups = new Map();

  tickets.forEach((ticket) => {
    const companyId = ticket.company_id;
    const companyName =
      companyId !== undefined && companyId !== null ? companies.get(companyId) : null;
    const key = companyName || '__no_company__';

    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(ticket);
  });

  const sortedEntries = [...groups.entries()].sort(([a], [b]) => {
    if (a === '__no_company__') return 1;
    if (b === '__no_company__') return -1;
    return a.localeCompare(b, undefined, { sensitivity: 'base' });
  });

  sortedEntries.forEach(([, ticketList]) => {
    ticketList.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return new Date(a.created_at) - new Date(b.created_at);
    });
  });

  return sortedEntries.map(([name, ticketList]) => ({
    name: name === '__no_company__' ? 'No company / Unknown client' : name,
    tickets: ticketList
  }));
}

function render(groups, statusLabels, totalTickets) {
  document.getElementById('summary').textContent =
    `${totalTickets} ticket${totalTickets === 1 ? '' : 's'} across ${groups.length} client${groups.length === 1 ? '' : 's'}`;

  const container = document.getElementById('groups');
  container.innerHTML = '';

  groups.forEach((group) => {
    const accordion = document.createElement('fw-accordion');
    accordion.setAttribute('collapsed', '');

    const title = document.createElement('fw-accordion-title');
    const titleWrap = document.createElement('div');
    titleWrap.className = 'group-title';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = group.name;
    const countSpan = document.createElement('span');
    countSpan.textContent = `${group.tickets.length}`;
    titleWrap.appendChild(nameSpan);
    titleWrap.appendChild(countSpan);
    title.appendChild(titleWrap);

    const body = document.createElement('fw-accordion-body');
    group.tickets.forEach((ticket) => {
      const row = document.createElement('div');
      row.className = 'ticket-row';

      const id = document.createElement('span');
      id.className = 'ticket-id';
      id.textContent = `#${ticket.id}`;

      const subject = document.createElement('a');
      subject.className = 'ticket-subject';
      subject.textContent = ticket.subject || '(no subject)';
      subject.target = '_blank';
      subject.rel = 'noopener noreferrer';
      subject.href = subdomain
        ? `https://${subdomain}.freshdesk.com/a/tickets/${ticket.id}`
        : '#';

      const status = document.createElement('span');
      status.className = 'ticket-status';
      status.textContent = statusLabels[ticket.status] || `Status ${ticket.status}`;

      const date = document.createElement('span');
      date.className = 'ticket-date';
      date.textContent = ticket.created_at
        ? new Date(ticket.created_at).toLocaleDateString()
        : '';

      row.appendChild(id);
      row.appendChild(subject);
      row.appendChild(status);
      row.appendChild(date);
      body.appendChild(row);
    });

    accordion.appendChild(title);
    accordion.appendChild(body);
    container.appendChild(accordion);
  });
}
